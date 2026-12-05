import type { CodeVerdict, ServJudgment } from "../../shared/types.js";
import type { PriceHint } from "../../shared/ocr.js";
import { codeVerdict, defaultTip } from "../../shared/engine.js";
import { buildJudgeUser, completeServ, parseJudgment, ServUnavailableError, type JudgeArgs } from "../serv.js";
import { assembleVerdict, type Assembled } from "./assemble.js";
import { readPriceTag } from "./ocr-tag.js";
import { decideOutcome } from "./outcomes.js";
import {
  decidedSchema,
  explainedSchema,
  priceInputSchema,
  priceOutputSchema,
  rangedSchema,
  validatedSchema,
} from "./schemas.js";
import {
  agentTimeoutMs,
  explainerModel,
  GraphInputError,
  tipsterModel,
  type DecisionOutcome,
  type GraphDefinition,
  type GraphNode,
  type NodeRunContext,
} from "./types.js";
import { preferPlainAgents } from "./mode.js";
import type { PriceInput } from "./price-types.js";

const EXPLAINER_SYSTEM = `You are the explanation voice for Fair Price.
You receive a code-computed price band. You do not invent local prices and you do not change the verdict.
Copy the code verdict into "verdict" and the code band into range_low and range_high.
Write reasons in plain words for a shopper. Call the band "the usual range". Never say "code", "band", "evidence pack", or "sample".
If a price-tag reading is included, mention the amount you read and tell the shopper to confirm it. Photos are not proof by themselves.
If you have a specific, evidence-based reason the band is misleading, still copy the code verdict and put that reason in "note". Otherwise "note" is null.
Set "negotiation_tip" to an empty string. Another step writes the tip.
Return a single JSON object with keys: verdict (fair|high|low|uncertain), range_low, range_high, unit, confidence (low|medium|high), reasons (max 3), quotes (max 3), negotiation_tip (empty string), evidence_ids, note (string or null).
Write amounts in the given currency. Never convert currencies. If there is no local data, verdict must be "uncertain" and you may give a cautious rough range, labelled as a guess in one reason.`;

const TIPSTER_SYSTEM = `You write one short haggling tip for Fair Price, then check your own sentence.
The code verdict is final. The tip must agree with it: too high means ask for less, suspiciously low means check quantity and quality, fair means confirm the unit, not sure yet means compare two sellers.
Never say "code", "band", "evidence pack", or "sample". Call it "the usual range".
Return a single JSON object with the same keys as a judgment. Copy verdict, range_low, range_high, unit, confidence, reasons, quotes, evidence_ids and note from the user message. Put your one sentence in negotiation_tip.
No emojis.`;

export interface Explained extends PriceInput {
  code: CodeVerdict;
  outcome: DecisionOutcome;
  serv: ServJudgment | null;
  servError?: string | null;
  photoRead: PriceHint | null;
  agentFailed: boolean;
}

export interface PriceOutput extends Explained, Assembled {
  tipQuality: "pass" | "replaced" | "plain";
}

class AgentCallError extends Error {
  photoRead: PriceHint | null;
  constructor(message: string, photoRead: PriceHint | null) {
    super(message);
    this.name = "AgentCallError";
    this.photoRead = photoRead;
  }
}

function asPrice(raw: unknown): PriceInput {
  return raw as PriceInput;
}

function judgeArgs(input: PriceInput & { code: CodeVerdict }): JudgeArgs {
  return {
    item: input.item,
    area: input.area,
    quote: input.quote,
    code: input.code,
    itemName: input.itemName,
    unit: input.unit,
  };
}

function errorText(err: unknown): string {
  if (err instanceof ServUnavailableError || err instanceof AgentCallError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "SERV was unavailable.";
}

/** Reject a tip that is empty, full of jargon, or that argues with the decision. */
export function tipQuality(tip: string, outcome: DecisionOutcome): "pass" | "replaced" {
  const t = tip.trim();
  if (t.length < 8) return "replaced";
  if (/\b(evidence pack|code band|code verdict|computed band)\b/i.test(t)) return "replaced";
  if (outcome === "too_high" && /\b(perfectly fair|pay it|good price|fair price)\b/i.test(t)) return "replaced";
  if (outcome === "suspiciously_low" && /\b(perfectly fair|pay it|great deal)\b/i.test(t)) return "replaced";
  if (outcome === "fair" && /\b(far too high|do not pay|don't pay)\b/i.test(t)) return "replaced";
  return "pass";
}

async function callModel(args: {
  model: string;
  system: string;
  user: string;
  input: PriceInput & { code: CodeVerdict };
  ctx: NodeRunContext;
}): Promise<ServJudgment> {
  const timeout = agentTimeoutMs();
  let prompt = 0;
  let completion = 0;
  let sawTokens = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const done = await completeServ({
      model: args.model,
      system: args.system,
      user: args.user,
      timeoutMs: timeout,
      signal: args.ctx.signal,
    });
    if (done.promptTokens != null || done.completionTokens != null) {
      sawTokens = true;
      prompt += done.promptTokens ?? 0;
      completion += done.completionTokens ?? 0;
    }
    const parsed = parseJudgment(done.content, args.input.code, args.input.item);
    if (parsed) {
      args.ctx.recordUsage({
        promptTokens: sawTokens ? prompt : null,
        completionTokens: sawTokens ? completion : null,
      });
      return parsed;
    }
  }
  throw new ServUnavailableError("SERV returned an unreadable judgment.");
}

function syntheticServ(input: PriceInput & { code: CodeVerdict }): ServJudgment {
  return {
    verdict: input.code.label,
    range_low: input.code.range.low,
    range_high: input.code.range.high,
    unit: input.unit,
    confidence: input.code.label === "uncertain" ? "low" : "medium",
    reasons: [],
    quotes: [],
    negotiation_tip: "",
    evidence_ids: input.code.range.points.map((p) => p.id),
  };
}

function finish(input: Explained, serv: ServJudgment | null, tipQualityValue: PriceOutput["tipQuality"]): PriceOutput {
  const assembled = assembleVerdict({
    item: input.item,
    area: input.area,
    itemName: input.itemName,
    quote: input.quote,
    unit: input.unit,
    code: input.code,
    serv,
  });
  return {
    ...input,
    serv,
    ...assembled,
    tipQuality: tipQualityValue,
  };
}

const validateNode: GraphNode = {
  id: "validate",
  kind: "script",
  input: priceInputSchema,
  output: validatedSchema,
  async run(raw) {
    const input = asPrice(raw);
    if (!Number.isFinite(input.quote) || input.quote <= 0 || input.quote > 100_000_000) {
      throw new GraphInputError("Enter a price greater than zero.");
    }
    if (!/^[A-Z]{3}$/.test(input.currency) || input.currency !== input.area.currency) {
      throw new GraphInputError("Enter the price in the local currency.");
    }
    return input;
  },
};

const rangeNode: GraphNode = {
  id: "range",
  kind: "script",
  input: validatedSchema,
  output: rangedSchema,
  async run(raw) {
    const input = asPrice(raw);
    const code = codeVerdict(input.item, input.area, input.quote, input.refs, input.observations, input.areas, new Date(input.asOf), {
      includeDemo: input.demo,
    });
    return { ...input, code };
  },
};

const decisionNode: GraphNode = {
  id: "verdict",
  kind: "decision",
  outcomes: ["fair", "too_high", "suspiciously_low", "not_sure_yet"],
  input: rangedSchema,
  output: decidedSchema,
  async run(raw, ctx) {
    const input = raw as PriceInput & { code: CodeVerdict };
    const outcome = decideOutcome(input.quote, input.code.range);
    ctx.outcome(outcome);
    return { ...input, outcome };
  },
};

const explainerNode: GraphNode = {
  id: "explainer",
  kind: "agent",
  getModel: explainerModel,
  input: decidedSchema,
  output: explainedSchema,
  async run(raw, ctx) {
    const input = raw as PriceInput & { code: CodeVerdict; outcome: DecisionOutcome };
    let photoRead: PriceHint | null = null;
    try {
      photoRead = await readPriceTag({ photoPath: input.photoPath, photoText: input.photoText, currency: input.currency });
    } catch (err) {
      ctx.note(err instanceof Error ? `Price-tag read failed: ${err.message}` : "Price-tag read failed.");
      photoRead = null;
    }
    if (input.demo || preferPlainAgents()) {
      ctx.skip(input.demo ? "Demo mode does not call a model." : "SERV failed, so this step stays on the plain-code text.");
      return { ...input, serv: syntheticServ(input), servError: null, photoRead, agentFailed: false };
    }
    const photoLine =
      photoRead?.amount != null
        ? `\nPrice-tag read: ${photoRead.amount} ${photoRead.currencyGuess}. The shopper still confirms the number.`
        : "";
    try {
      const judgment = await callModel({
        model: explainerModel(),
        system: EXPLAINER_SYSTEM,
        user: buildJudgeUser(judgeArgs(input)) + photoLine,
        input,
        ctx,
      });
      return {
        ...input,
        serv: { ...judgment, negotiation_tip: "" },
        servError: null,
        photoRead,
        agentFailed: false,
      };
    } catch (err) {
      throw new AgentCallError(errorText(err), photoRead);
    }
  },
  fallback(raw, err) {
    const input = raw as PriceInput & { code: CodeVerdict; outcome: DecisionOutcome };
    const photoRead = err instanceof AgentCallError ? err.photoRead : null;
    return {
      ...input,
      serv: null,
      servError: errorText(err),
      photoRead,
      agentFailed: true,
    };
  },
};

const tipsterNode: GraphNode = {
  id: "tipster",
  kind: "agent",
  getModel: tipsterModel,
  input: explainedSchema,
  output: priceOutputSchema,
  async run(raw, ctx) {
    const input = raw as Explained;
    const plainTip = () => defaultTip(input.code.label, input.item, input.code.range, input.quote, input.area.country);
    if (input.demo || preferPlainAgents() || input.agentFailed || !input.serv) {
      ctx.skip(
        input.demo
          ? "Demo mode does not call a model."
          : preferPlainAgents()
            ? "SERV failed, so this step stays on the plain-code tip."
            : "Plain-code tip, because the explainer did not run.",
      );
      const tip = plainTip();
      const serv = input.serv && !input.agentFailed ? { ...input.serv, negotiation_tip: tip } : null;
      return finish({ ...input, serv }, serv, "plain");
    }
    const user = [
      buildJudgeUser(judgeArgs(input)),
      `Decision outcome: ${input.outcome}.`,
      `Explainer reasons: ${(input.serv.reasons ?? []).join(" ") || "none"}.`,
      `Note: ${input.serv.note ?? "null"}.`,
    ].join("\n");
    try {
      const judged = await callModel({
        model: tipsterModel(),
        system: TIPSTER_SYSTEM,
        user,
        input,
        ctx,
      });
      let quality: PriceOutput["tipQuality"] = tipQuality(judged.negotiation_tip, input.outcome);
      let tip = judged.negotiation_tip.trim();
      if (quality === "replaced") {
        tip = plainTip();
        ctx.note("The tip failed the quality check and was replaced with the plain tip.");
      }
      const serv: ServJudgment = { ...input.serv, negotiation_tip: tip };
      return finish(input, serv, quality);
    } catch (err) {
      throw new AgentCallError(errorText(err), input.photoRead);
    }
  },
  fallback(raw, err) {
    const input = raw as Explained;
    // Any agent failure drops model text. The shopper still gets the band and the rule verdict.
    const base: Explained = {
      ...input,
      serv: null,
      servError: input.servError || errorText(err),
      agentFailed: true,
    };
    return finish(base, null, "plain");
  },
};

export const priceCheckGraph: GraphDefinition = {
  id: "price-check",
  description: "Validate the quote, compute the weighted-median range, decide one of four outcomes, then explain and tip.",
  input: priceInputSchema,
  output: priceOutputSchema,
  nodes: [validateNode, rangeNode, decisionNode, explainerNode, tipsterNode],
};

export function plainPrice(input: PriceInput, servError = "SERV was unavailable."): PriceOutput {
  const code = codeVerdict(input.item, input.area, input.quote, input.refs, input.observations, input.areas, new Date(input.asOf), {
    includeDemo: input.demo,
  });
  const outcome = decideOutcome(input.quote, code.range);
  const base: Explained = {
    ...input,
    code,
    outcome,
    serv: null,
    servError,
    photoRead: null,
    agentFailed: true,
  };
  return finish(base, null, "plain");
}
