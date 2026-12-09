import { randomUUID } from "node:crypto";
import type { Observation, StoredVerdict } from "../../shared/types.js";
import { applyAntiGaming, DUPLICATE_WINDOW_MS } from "../../shared/engine.js";
import { countryName } from "../../shared/geo.js";
import { evidencePackText } from "../../shared/sanitize.js";
import { getStore } from "../store.js";
import { ReppoBudgetError, submitEval } from "../reppo.js";
import { hasReppo } from "../env.js";
import { gatedSchema, scoredSchema, trustInputSchema, trustOutputSchema } from "./schemas.js";
import type { GraphDefinition, GraphNode } from "./types.js";

export interface TrustInput {
  verdictId: string;
  itemId: string;
  areaId: string;
  price: number;
  currency: string;
  unit: string;
  itemName?: string | null;
  /** The confirming device: whoever pressed I paid this. */
  deviceHash: string;
  /** The device that ran the check, the original reporter of the quote. */
  reporterHash?: string | null;
  /** True when the confirming device vouches for a price report it submitted itself. Rejected as self_confirmation. */
  vouchesForOwnReport?: boolean;
  demo: boolean;
  source: Observation["source"];
  observations: Observation[];
  refs: TrustInputRefs;
  areas: TrustInputAreas;
  now: string;
  simulation?: { score: number; decision: string; route: string; reason?: string } | null;
}

type TrustInputRefs = Parameters<typeof applyAntiGaming>[0]["refs"];
type TrustInputAreas = Parameters<typeof applyAntiGaming>[0]["areas"];

interface Gated extends TrustInput {
  observation: Observation | null;
  gateStatus: Observation["status"];
  gateReason: string;
}

interface Scored extends Gated {
  evalId: string | null;
  reppoState: "pending" | "checked" | "failed" | "skipped" | "error" | "none";
  reppoMessage: string | null;
  score: number | null;
  decision: string | null;
  route: string | null;
}

export interface TrustOutput extends Scored {
  trustEffect: "boosted" | "reduced" | "unchanged" | null;
  trustBefore: number | null;
  trustAfter: number | null;
}

function asTrust(raw: unknown): TrustInput {
  return raw as TrustInput;
}

function packFor(stored: StoredVerdict, paid: number): string {
  const country = stored.country ?? "NG";
  const areaName = stored.areaName ?? stored.areaId;
  const countryLabel = countryName(country);
  const place = areaName === countryLabel ? countryLabel : `${areaName}, ${countryLabel}`;
  return evidencePackText({
    itemName: stored.itemName ?? stored.itemId,
    areaName: place,
    currency: stored.currency,
    unit: stored.unit,
    quote: stored.quote,
    mid: stored.code.range.mid,
    low: stored.code.range.low,
    high: stored.code.range.high,
    fallback: stored.code.range.fallback,
    points: stored.code.range.points,
    reasons: stored.reasons,
    verdict: stored.final,
    tip: stored.tip,
    paid,
  });
}

export async function runGate(input: TrustInput): Promise<Gated> {
  const store = await getStore();
  const now = new Date(input.now);
  const device = await store.getDevice(input.deviceHash);
  let gate = applyAntiGaming({
    itemId: input.itemId,
    areaId: input.areaId,
    price: input.price,
    deviceHash: input.deviceHash,
    now,
    observations: input.observations,
    refs: input.refs,
    areas: input.areas,
    device,
  });
  // Self-report vouch: the confirming device is vouching for a price report it made itself. Checked after
  // the unverified and duplicate checks above and before the outlier check, as the SERV trust graph does.
  if (input.vouchesForOwnReport && gate.reason !== "invalid-price" && gate.reason !== "duplicate-device-window") {
    gate = { status: "rejected", trust: 0, reason: "self_confirmation" };
  }
  if (gate.status !== "rejected") {
    const fresh = await store.claimDeviceKey({
      deviceHash: input.deviceHash,
      itemId: input.itemId,
      areaId: input.areaId,
      now,
      windowMs: DUPLICATE_WINDOW_MS,
    });
    if (!fresh) gate = { status: "rejected", trust: 0, reason: "duplicate-device-window" };
  }
  const outcome = gate.status === "accepted" || gate.status === "quarantine" || gate.status === "rejected" ? gate.status : "rejected";
  await store.recordDeviceOutcome(input.deviceHash, outcome);
  const observation = await store.addObservation({
    itemId: input.itemId,
    areaId: input.areaId,
    price: input.price,
    currency: input.currency,
    unit: input.unit,
    itemName: input.itemName ?? undefined,
    verdictId: input.verdictId,
    source: input.source,
    status: gate.status,
    trust: gate.trust,
    deviceHash: input.deviceHash,
    tag: input.demo ? "demo" : "live",
    note: gate.reason,
  });
  return { ...input, observation, gateStatus: observation.status, gateReason: gate.reason };
}

export async function runScore(input: Gated): Promise<Scored> {
  const blank: Scored = {
    ...input,
    evalId: null,
    reppoState: "none",
    reppoMessage: null,
    score: null,
    decision: null,
    route: null,
  };
  if (input.demo || input.observation?.status === "rejected" || !input.observation) return blank;
  const store = await getStore();
  const stored = await store.getVerdict(input.verdictId);
  if (!stored || stored.reppoEvalId) return blank;

  if (input.simulation) {
    const evalId = `sim-${randomUUID()}`;
    const reason = input.simulation.reason ?? "Simulated score for a local graph run.";
    await store.upsertReppo({
      evalId,
      verdictId: input.verdictId,
      taskType: "claim",
      status: "COMPLETED",
      score: input.simulation.score,
      decision: input.simulation.decision,
      route: input.simulation.route,
      reason,
      creditsCharged: null,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    await store.updateVerdict(input.verdictId, {
      reppoEvalId: evalId,
      reppoStatus: "COMPLETED",
      reppoScore: input.simulation.score,
      reppoRoute: input.simulation.route,
      reppoDecision: input.simulation.decision,
      reppoReason: reason,
    });
    return {
      ...blank,
      evalId,
      reppoState: "checked",
      reppoMessage: "COMPLETED",
      score: input.simulation.score,
      decision: input.simulation.decision,
      route: input.simulation.route,
    };
  }

  if (!hasReppo()) return blank;
  try {
    const rec = await submitEval({ taskType: "claim", input: packFor(stored, input.price), verdictId: stored.id });
    return { ...blank, evalId: rec.evalId, reppoState: "pending", reppoMessage: rec.status };
  } catch (err) {
    return {
      ...blank,
      reppoState: err instanceof ReppoBudgetError ? "skipped" : "error",
      reppoMessage: err instanceof Error ? err.message : "Reppo did not accept the eval.",
    };
  }
}

async function runTrust(input: Scored): Promise<TrustOutput> {
  const base: TrustOutput = { ...input, trustEffect: null, trustBefore: null, trustAfter: null };
  if (!input.evalId || input.score == null || input.reppoState !== "checked" || !input.observation) return base;
  const store = await getStore();
  const before = input.observation.trust;
  try {
    const effect = await store.applyReppoTrust(input.evalId, input.verdictId, input.score, input.decision);
    const saved = await store.getReppo(input.evalId);
    const effectName = effect === "boosted" || effect === "reduced" || effect === "unchanged" ? effect : null;
    return {
      ...base,
      trustEffect: effectName,
      trustBefore: saved?.trustBefore ?? before,
      trustAfter: saved?.trustAfter ?? null,
    };
  } catch {
    return base;
  }
}

const antiGamingNode: GraphNode = {
  id: "anti-gaming",
  kind: "script",
  input: trustInputSchema,
  output: gatedSchema,
  async run(raw) {
    return runGate(asTrust(raw));
  },
};

const reppoNode: GraphNode = {
  id: "reppo-score",
  kind: "script",
  // Submitting is quick but Reppo's endpoint can take over 10 seconds to answer. The score itself
  // arrives later through the sync, so waiting a little longer must not fail the run.
  timeoutMs: 25_000,
  input: gatedSchema,
  output: scoredSchema,
  async run(raw) {
    return runScore(raw as Gated);
  },
};

const trustNode: GraphNode = {
  id: "trust-update",
  kind: "script",
  input: scoredSchema,
  output: trustOutputSchema,
  async run(raw) {
    return runTrust(raw as Scored);
  },
};

export const trustLoopGraph: GraphDefinition = {
  id: "trust-loop",
  description: "Confirmed payment, anti-gaming gate, Reppo score, then a trust update that later price checks read as a weight.",
  input: trustInputSchema,
  output: trustOutputSchema,
  nodes: [antiGamingNode, reppoNode, trustNode],
};

/** Used when the executor itself throws, before or instead of the nodes. */
export async function plainTrust(input: TrustInput): Promise<TrustOutput> {
  const store = await getStore();
  const existing = (await store.listObservations({ itemId: input.itemId })).find((o) => o.verdictId === input.verdictId);
  if (existing) {
    const gated: Gated = { ...input, observation: existing, gateStatus: existing.status, gateReason: existing.note ?? "ok" };
    const scored = await runScore(gated);
    return runTrust(scored);
  }
  const gated = await runGate(input);
  const scored = await runScore(gated);
  return runTrust(scored);
}

export function reppoReply(output: TrustOutput): { state: string; message?: string } | null {
  if (output.reppoState === "none") return null;
  if (output.reppoState === "pending") return { state: "pending", message: output.reppoMessage ?? undefined };
  if (output.reppoState === "checked") return { state: "checked", message: output.reppoMessage ?? undefined };
  if (output.reppoState === "skipped") return { state: "skipped", message: output.reppoMessage ?? undefined };
  if (output.reppoState === "error" || output.reppoState === "failed") return { state: "error", message: output.reppoMessage ?? undefined };
  return null;
}
