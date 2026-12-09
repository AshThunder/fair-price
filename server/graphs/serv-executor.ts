import { confidenceFrom, readConfidence, type Confidence } from "../../shared/confidence.js";
import { codeVerdict, type Comparable } from "../../shared/engine.js";
import { localeFor, money } from "../../shared/geo.js";
import type { ServJudgment } from "../../shared/types.js";
import { servKey } from "../env.js";
import { getStore } from "../store.js";
import { newRunId, persistRun } from "./log.js";
import { setPlainAgents } from "./mode.js";
import { labelFromOutcome } from "./outcomes.js";
import type { PriceOutput } from "./price-check.js";
import type { PriceInput } from "./price-types.js";
import { localGraphExecutor } from "./runner.js";
import { designFor } from "./design.js";
import { servComparables } from "./serv-evidence.js";
import { runGate, runScore, type TrustInput, type TrustOutput } from "./trust-loop.js";
import {
  estimateServGraphCostUsd,
  type DecisionOutcome,
  GraphExecutionError,
  GraphInputError,
  type GraphDefinition,
  type GraphExecutor,
  type GraphRunLog,
  type GraphRunResult,
  type NodeKind,
  type NodeLog,
  type NodeStatus,
} from "./types.js";

const ENDPOINT = "https://inference-api.openserv.ai/v1/responses";
export const DEFAULT_PRICE_GRAPH = "gr_7b823db3542c8bb5";
export const DEFAULT_TRUST_GRAPH = "gr_aa29224be772b677";

const VERDICTS = new Set(["fair", "too_high", "suspiciously_low", "not_sure_yet"]);

export function priceGraphId(): string {
  const name = process.env.SERV_GRAPH_PRICE_CHECK?.trim();
  return name && name.length > 0 ? name : DEFAULT_PRICE_GRAPH;
}

export function trustGraphId(): string {
  const name = process.env.SERV_GRAPH_TRUST_LOOP?.trim();
  return name && name.length > 0 ? name : DEFAULT_TRUST_GRAPH;
}

export function graphTimeoutMs(): number {
  const n = Number(process.env.SERV_GRAPH_TIMEOUT_MS ?? "15000");
  return Number.isFinite(n) && n > 0 ? n : 15_000;
}

interface ServPriceBody {
  verdict: DecisionOutcome;
  /** Optional: older graph versions do not send it. */
  confidence?: Confidence;
  range: { low: number; high: number } | null;
  median: number | null;
  explanation: string;
  tip: string;
  qualityOk: boolean;
}

interface ServTrustBody {
  accepted: boolean;
  /** Null when the graph rejected the payment before scoring it. */
  reppoScore: number | null;
  oldTrust: number;
  newTrust: number;
}

interface ServCall {
  responseId: string | null;
  output: unknown;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  costBasis: "reported" | "estimate" | null;
  nodes: NodeLog[];
  durationMs: number;
}

export class ServExecutor implements GraphExecutor {
  async run<T>(graph: GraphDefinition, input: unknown): Promise<GraphRunResult<T>> {
    const started = Date.now();
    try {
      if (graph.id === "trust-loop") {
        const result = await runTrust(input as TrustInput, started);
        await persistRun(result.log);
        return result as GraphRunResult<T>;
      }
      const result = await runPrice(input as PriceInput, started);
      await persistRun(result.log);
      return result as GraphRunResult<T>;
    } catch (err) {
      return fallback(graph, input, err, started) as Promise<GraphRunResult<T>>;
    }
  }
}

async function runPrice(input: PriceInput, started: number): Promise<GraphRunResult<PriceOutput>> {
  const payload = priceGraphInput(input);
  const call = await callGraph(priceGraphId(), payload);
  const parsed = parsePrice(call.output);
  const output = toPriceOutput(input, parsed, payload.comparables);
  return { output, log: successLog("price-check", call, started, parsed.verdict) };
}

async function runTrust(input: TrustInput, started: number): Promise<GraphRunResult<TrustOutput>> {
  const store = await getStore();
  const stored = await store.getVerdict(input.verdictId);
  const device = await store.getDevice(input.deviceHash);
  // The reporter is the device that ran the check. The confirmer is the device pressing I paid this.
  const reporter = input.reporterHash || "unknown-reporter";
  const vouch = input.vouchesForOwnReport === true;
  const payload = trustGraphInput({
    paymentId: input.verdictId,
    contributorId: reporter,
    reportedPrice: stored?.quote ?? input.price,
    confirmedPaidPrice: input.price,
    currency: input.currency,
    currentTrust: device.trust,
    confirmerId: input.deviceHash,
    processedPaymentIds: input.observations.filter((o) => o.deviceHash === input.deviceHash).map((o) => o.id).slice(0, 20),
    // The hosted graph rejects a null median. With no range on file, the one price known for this check, the quote, stands in.
    medianPrice: stored?.code.range.mid ?? stored?.quote ?? input.price,
    // Required by the hosted graph (boolean or null), always sent: true only when this confirmation vouches for a price report
    // the same device made itself.
    vouchesForOwnReport: vouch,
  });
  const call = await callGraph(trustGraphId(), payload);
  const parsed = parseTrust(call.output);
  const gated = await runGate(input);
  let observation = gated.observation;
  const rejected = !parsed.accepted;
  if (observation && gated.gateStatus === "accepted") {
    const status = parsed.accepted ? "accepted" : "rejected";
    const trust = parsed.accepted ? parsed.newTrust : parsed.oldTrust;
    await store.setObservationOutcome(observation.id, status, trust);
    observation = { ...observation, status, trust };
  }
  // Reppo stays the independent judge: an accepted confirmation is still submitted to it, and its
  // score and trust change arrive through the existing Reppo sync. SERV's own score is shown only
  // when Reppo did not run (demo, no key, daily cap).
  const scored = await runScore({ ...gated, observation, gateStatus: observation?.status ?? gated.gateStatus });
  const reppoRan = scored.evalId != null;
  const effect =
    parsed.newTrust > parsed.oldTrust + 0.0001 ? "boosted" : parsed.newTrust + 0.0001 < parsed.oldTrust ? "reduced" : "unchanged";
  const output: TrustOutput = {
    ...scored,
    observation,
    gateStatus: observation?.status ?? gated.gateStatus,
    evalId: scored.evalId,
    gateReason: rejected ? (vouch || gated.gateReason === "self_confirmation" ? "self_confirmation" : "serv-rejected") : gated.gateReason,
    reppoState: reppoRan ? scored.reppoState : rejected ? "none" : "checked",
    reppoMessage: reppoRan
      ? scored.reppoMessage
      : rejected
        ? vouch
          ? "The SERV trust graph rejected this: it vouches for a price report from the same device."
          : "The SERV trust graph rejected this confirmation."
        : "SERV trust loop (Reppo did not run)",
    score: reppoRan ? scored.score : parsed.reppoScore,
    decision: reppoRan ? scored.decision : parsed.accepted ? "accept" : "reject",
    route: reppoRan ? scored.route : parsed.accepted ? "ship" : "block",
    trustEffect: effect,
    trustBefore: parsed.oldTrust,
    trustAfter: parsed.newTrust,
  };
  const why = rejected
    ? vouch
      ? "SERV trust graph rejected the confirmation: self_confirmation (vouches for a price report from the same device)."
      : "SERV trust graph rejected the confirmation (reppoScore null)."
    : null;
  return { output, log: successLog("trust-loop", call, started, parsed.accepted ? "accepted" : "rejected", why) };
}

/** Exact key set for graph gr_7b823db3542c8bb5. No other properties. */
export const PRICE_GRAPH_KEYS = [
  "itemDescription",
  "quotedPrice",
  "currency",
  "country",
  "priceTagPhotoText",
  "comparables",
] as const;

/** Exact key set for each comparable. The hosted graph uses trustWeight, not trust. */
export const PRICE_COMPARABLE_KEYS = ["price", "trustWeight"] as const;

/** Exact key set for graph gr_aa29224be772b677. No other properties. */
export const TRUST_GRAPH_KEYS = [
  "paymentId",
  "contributorId",
  "reportedPrice",
  "confirmedPaidPrice",
  "currency",
  "currentTrust",
  "confirmerId",
  "processedPaymentIds",
  "medianPrice",
  "vouchesForOwnReport",
] as const;

export interface PriceGraphComparable {
  price: number;
  trustWeight: number;
}

export interface PriceGraphInput {
  itemDescription: string;
  quotedPrice: number;
  currency: string;
  country: string;
  priceTagPhotoText: string | null;
  comparables: PriceGraphComparable[];
}

export interface TrustGraphInput {
  paymentId: string;
  contributorId: string;
  reportedPrice: number;
  confirmedPaidPrice: number;
  currency: string;
  currentTrust: number;
  confirmerId: string;
  processedPaymentIds: string[];
  medianPrice: number;
  vouchesForOwnReport?: boolean;
}

/** Build the hosted price-check input. Only the six allowed keys are present. */
export function priceGraphInput(input: PriceInput): PriceGraphInput {
  const comparables = servComparables(input);
  return {
    itemDescription: input.itemName,
    quotedPrice: input.quote,
    currency: input.currency,
    country: input.area.country,
    priceTagPhotoText: input.photoText?.trim() || null,
    comparables,
  };
}

/** Build the hosted trust-loop input. Only the nine allowed keys are present. */
export function trustGraphInput(fields: TrustGraphInput): TrustGraphInput {
  return {
    paymentId: fields.paymentId,
    contributorId: fields.contributorId,
    reportedPrice: fields.reportedPrice,
    confirmedPaidPrice: fields.confirmedPaidPrice,
    currency: fields.currency,
    currentTrust: fields.currentTrust,
    confirmerId: fields.confirmerId,
    processedPaymentIds: fields.processedPaymentIds,
    medianPrice: fields.medianPrice,
    vouchesForOwnReport: fields.vouchesForOwnReport === true,
  };
}

function toPriceOutput(input: PriceInput, parsed: ServPriceBody, comparables: Comparable[]): PriceOutput {
  // SERV's confidence when the graph sends one; otherwise the same tier rule applied to what we sent it.
  const confidence: Confidence =
    parsed.confidence ?? confidenceFrom(comparables.length, comparables.reduce((s, c) => s + c.trustWeight, 0));
  const base = codeVerdict(input.item, input.area, input.quote, input.refs, input.observations, input.areas, new Date(input.asOf), {
    includeDemo: input.demo,
  });
  const label = labelFromOutcome(parsed.verdict);
  const range = { ...base.range };
  range.confidence = confidence;
  if (parsed.verdict === "not_sure_yet") {
    // SERV's verdict stands. The prices we sent it stay on the card so the shopper sees what was found.
    range.thin = true;
  } else if (parsed.range && parsed.median != null) {
    range.mid = parsed.median;
    range.low = parsed.range.low;
    range.high = parsed.range.high;
  }
  const code = { ...base, label, range };
  let explanation = parsed.explanation.trim() || "The usual range comes from prices people have confirmed nearby.";
  const tip = parsed.tip.trim();
  const fmt = (n: number) => money(n, input.area.currency, localeFor(input.area.country));
  const quotes = code.range.points.slice(0, 3).map((p) => `${p.label}: ${fmt(p.price)}`);
  const serv: ServJudgment = {
    verdict: label,
    range_low: range.low,
    range_high: range.high,
    unit: input.unit,
    confidence: confidence === "none" ? "low" : confidence,
    reasons: [explanation],
    quotes,
    negotiation_tip: tip,
    evidence_ids: code.range.points.map((p) => p.id),
    note: null,
  };
  return {
    ...input,
    code,
    outcome: parsed.verdict,
    serv,
    servError: null,
    photoRead: null,
    agentFailed: false,
    final: label,
    tip: tip || explanation,
    note: null,
    reasons: [explanation],
    quotes,
    confidence,
    guess: null,
    tipQuality: parsed.qualityOk ? "pass" : "replaced",
  };
}

function successLog(graphId: string, call: ServCall, started: number, outcome: string | null, note: string | null = null): GraphRunLog {
  const nodes = call.nodes.length > 0 ? call.nodes : [summaryNode(graphId, call, outcome)];
  if (note && nodes.length > 0 && !nodes[nodes.length - 1].note) nodes[nodes.length - 1].note = note;
  if (call.nodes.length > 0 && outcome) {
    const decision = nodes.find((n) => n.kind === "decision");
    if (decision && !decision.outcome) decision.outcome = outcome;
  }
  return {
    id: newRunId(),
    graphId,
    executor: "serv",
    servResponseId: call.responseId,
    status: "ok",
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    fallback: false,
    error: null,
    promptTokens: call.promptTokens,
    completionTokens: call.completionTokens,
    estimatedCostUsd: call.costUsd,
    costBasis: call.costUsd == null ? null : call.costBasis,
    designSteps: designFor(graphId),
    nodes,
  };
}

function summaryNode(graphId: string, call: ServCall, outcome: string | null): NodeLog {
  return {
    nodeId: graphId,
    kind: "agent",
    model: graphId === "trust-loop" ? trustGraphId() : priceGraphId(),
    durationMs: call.durationMs,
    promptTokens: call.promptTokens,
    completionTokens: call.completionTokens,
    estimatedCostUsd: call.costUsd,
    status: "ok",
    error: null,
    note: null,
    outcome,
  };
}

async function callGraph(model: string, payload: unknown): Promise<ServCall> {
  const key = servKey();
  if (!key) throw new Error("SERV is not configured.");
  const instructions = JSON.stringify(payload);
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      signal: AbortSignal.timeout(graphTimeoutMs()),
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        // The console passes the graph input as instructions. input is required by the responses API.
        instructions,
        input: instructions,
        stream: false,
      }),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(`SERV timed out after ${graphTimeoutMs()} ms.`);
    }
    throw new Error("SERV was unavailable.");
  }
  const raw = await response.text();
  if (!response.ok) {
    const message = /"message"\s*:\s*"([^"]{0,1200})/.exec(raw)?.[1];
    throw new Error(message ? `SERV returned HTTP ${response.status}: ${message}` : `SERV returned HTTP ${response.status}.`);
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("SERV returned malformed output.");
  }
  const text = outputText(body);
  if (!text.trim()) throw new Error("SERV returned malformed output.");
  let output: unknown;
  try {
    output = extractJson(text);
  } catch {
    throw new Error("SERV returned malformed output.");
  }
  const promptTokens = token(usageField(body, "input_tokens"));
  const completionTokens = token(usageField(body, "output_tokens"));
  const reported = readCost(body);
  const graphId = model === trustGraphId() ? "trust-loop" : "price-check";
  const costUsd = reported ?? estimateServGraphCostUsd(graphId, promptTokens, completionTokens);
  const costBasis = costUsd == null ? null : reported != null ? "reported" : "estimate";
  return {
    responseId: typeof body.id === "string" ? body.id : null,
    output,
    promptTokens,
    completionTokens,
    costUsd,
    costBasis,
    nodes: readSteps(body, costUsd),
    durationMs: Date.now() - started,
  };
}

function outputText(body: Record<string, unknown>): string {
  if (typeof body.output_text === "string") return body.output_text;
  const output = body.output;
  if (!Array.isArray(output)) return "";
  const bits: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (typeof content === "string") bits.push(content);
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        bits.push((part as { text: string }).text);
      }
    }
  }
  return bits.join("\n");
}

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no json");
  return JSON.parse(text.slice(start, end + 1));
}

function parsePrice(value: unknown): ServPriceBody {
  if (!value || typeof value !== "object") throw new Error("SERV returned malformed output.");
  const row = value as Record<string, unknown>;
  if (typeof row.verdict !== "string" || !VERDICTS.has(row.verdict)) throw new Error("SERV returned malformed output.");
  const range = row.range;
  let band: { low: number; high: number } | null = null;
  if (range && typeof range === "object") {
    const low = (range as { low?: unknown }).low;
    const high = (range as { high?: unknown }).high;
    if (typeof low === "number" && typeof high === "number") band = { low, high };
  }
  return {
    verdict: row.verdict as DecisionOutcome,
    confidence: readConfidence(row.confidence),
    range: band,
    median: typeof row.median === "number" ? row.median : null,
    explanation: typeof row.explanation === "string" ? row.explanation : "",
    tip: typeof row.tip === "string" ? row.tip : "",
    qualityOk: row.qualityOk === true,
  };
}

function parseTrust(value: unknown): ServTrustBody {
  if (!value || typeof value !== "object") throw new Error("SERV returned malformed output.");
  const row = value as Record<string, unknown>;
  const excerpt = JSON.stringify(row).slice(0, 300);
  if (typeof row.accepted !== "boolean") throw new Error("SERV returned malformed output: " + excerpt);
  // A payment the graph rejects comes back with reppoScore null. That is an answer, not a failure.
  if (row.reppoScore != null && typeof row.reppoScore !== "number") throw new Error("SERV returned malformed output: " + excerpt);
  if (typeof row.oldTrust !== "number" || typeof row.newTrust !== "number") throw new Error("SERV returned malformed output.");
  return { accepted: row.accepted, reppoScore: typeof row.reppoScore === "number" ? row.reppoScore : null, oldTrust: row.oldTrust, newTrust: row.newTrust };
}

function usageField(body: Record<string, unknown>, key: string): unknown {
  const usage = body.usage;
  if (!usage || typeof usage !== "object") return undefined;
  return (usage as Record<string, unknown>)[key];
}

function token(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readCost(body: Record<string, unknown>): number | null {
  const direct = numberOrNull(body.cost) ?? numberOrNull(body.total_cost) ?? numberOrNull(body.cost_usd) ?? numberOrNull(body.total_cost_usd);
  if (direct != null) return direct;
  const usage = body.usage;
  if (usage && typeof usage === "object") {
    const row = usage as Record<string, unknown>;
    return numberOrNull(row.cost) ?? numberOrNull(row.total_cost) ?? numberOrNull(row.cost_usd) ?? numberOrNull(row.total_cost_usd);
  }
  return null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readSteps(body: Record<string, unknown>, totalCost: number | null): NodeLog[] {
  const raw = body.steps ?? body.trace ?? (body.metadata && typeof body.metadata === "object" ? (body.metadata as { steps?: unknown }).steps : undefined);
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 24).map((step, index) => {
    const row = step && typeof step === "object" ? (step as Record<string, unknown>) : {};
    const kind = stepKind(row.kind ?? row.type);
    const cost = numberOrNull(row.cost) ?? numberOrNull(row.estimatedCostUsd);
    return {
      nodeId: typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : `step-${index + 1}`,
      kind,
      model: typeof row.model === "string" ? row.model : null,
      durationMs: Math.max(0, Math.round(numberOrNull(row.durationMs) ?? numberOrNull(row.duration_ms) ?? 0)),
      promptTokens: token(row.promptTokens ?? row.prompt_tokens),
      completionTokens: token(row.completionTokens ?? row.completion_tokens),
      estimatedCostUsd: cost,
      status: stepStatus(row.status),
      error: typeof row.error === "string" ? row.error.slice(0, 300) : null,
      note: null,
      outcome: typeof row.outcome === "string" ? row.outcome : null,
    };
  }).map((step, index, all) => {
    if (step.estimatedCostUsd == null && totalCost != null && index === all.length - 1 && all.every((s) => s.estimatedCostUsd == null)) {
      return { ...step, estimatedCostUsd: totalCost };
    }
    return step;
  });
}

function stepKind(value: unknown): NodeKind {
  if (value === "decision" || value === "agent" || value === "script") return value;
  return "script";
}

function stepStatus(value: unknown): NodeStatus {
  if (value === "ok" || value === "fallback" || value === "error" || value === "skipped") return value;
  return "ok";
}

async function fallback<T>(graph: GraphDefinition, input: unknown, err: unknown, started: number): Promise<GraphRunResult<T>> {
  const message = err instanceof Error && err.message ? err.message.slice(0, 1500) : "SERV was unavailable.";
  setPlainAgents(true);
  const servNode = (): NodeLog => ({
    nodeId: "serv",
    kind: "agent",
    model: graph.id === "trust-loop" ? trustGraphId() : priceGraphId(),
    durationMs: Math.max(0, Date.now() - started),
    promptTokens: null,
    completionTokens: null,
    estimatedCostUsd: null,
    status: "error",
    error: message,
    note: "SERV attempt failed first.",
    outcome: null,
  });
  try {
    let local: GraphRunResult<T>;
    try {
      local = await localGraphExecutor.run<T>(graph, input);
    } catch (localErr) {
      if (localErr instanceof GraphInputError) throw localErr;
      // Keep the SERV failure on the same run id the local executor stored, so the log shows both.
      const base = localErr instanceof GraphExecutionError ? localErr.log : undefined;
      const localMessage = localErr instanceof Error ? localErr.message.slice(0, 600) : "Local graph failed.";
      const merged: GraphRunLog = {
        ...(base ?? {
          id: newRunId(),
          graphId: graph.id,
          servResponseId: null,
          startedAt: new Date(started).toISOString(),
          promptTokens: null,
          completionTokens: null,
          estimatedCostUsd: null,
          nodes: [],
        }),
        executor: "fallback",
        status: "error",
        fallback: true,
        error: ("SERV: " + message + " | local: " + localMessage).slice(0, 1500),
        durationMs: Date.now() - started,
        nodes: [servNode(), ...(base?.nodes ?? [])],
      };
      await persistRun(merged);
      throw new GraphExecutionError(localMessage, merged);
    }
    const log: GraphRunLog = {
      ...local.log,
      executor: "fallback",
      status: "fallback",
      fallback: true,
      error: message,
      durationMs: Date.now() - started,
      nodes: [{ ...servNode(), durationMs: Math.max(0, Date.now() - started - local.log.durationMs), note: "Local graph answered instead." }, ...local.log.nodes],
    };
    await persistRun(log);
    return { output: local.output, log };
  } finally {
    setPlainAgents(false);
  }
}
