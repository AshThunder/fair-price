import { reppoDailyCap, reppoKey } from "./env.js";
import { getStore } from "./store.js";
import type { ReppoRecord } from "../shared/types.js";

const BASE = "https://eval.reppo.xyz/api/v1/agents/evals";
const TERMINAL = new Set(["COMPLETED", "FAILED"]);

export class ReppoBudgetError extends Error {
  constructor() {
    super("The daily Reppo eval budget is used up.");
    this.name = "ReppoBudgetError";
  }
}

function authHeaders(): Record<string, string> {
  const key = reppoKey();
  if (!key) throw new Error("Reppo key is not configured.");
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

export function isTerminal(status: string | null | undefined): boolean {
  return Boolean(status && TERMINAL.has(status));
}

/** Submit one eval. Enforces the rolling 24-hour cap before spending credits. */
export async function submitEval(args: {
  taskType: "claim" | "response" | "action";
  input: string;
  verdictId?: string;
}): Promise<ReppoRecord> {
  const store = await getStore();
  const used = await store.countReppoSince(new Date(Date.now() - 24 * 3600_000));
  if (used >= reppoDailyCap()) throw new ReppoBudgetError();

  const response = await fetch(BASE, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ taskType: args.taskType, input: args.input.slice(0, 50_000) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 201 && !response.ok) {
    throw new Error(`Reppo submit returned HTTP ${response.status}.`);
  }
  const body = (await response.json()) as { id?: string; status?: string; creditsCharged?: number };
  if (!body.id) throw new Error("Reppo submit did not return an id.");
  const record = await store.upsertReppo({
    evalId: body.id,
    verdictId: args.verdictId ?? "",
    taskType: args.taskType,
    status: body.status ?? "QUEUED",
    score: null,
    decision: null,
    route: null,
    reason: null,
    creditsCharged: body.creditsCharged ?? null,
    createdAt: new Date().toISOString(),
  });
  if (args.verdictId) {
    await store.updateVerdict(args.verdictId, { reppoEvalId: body.id, reppoStatus: record.status });
  }
  return record;
}

export interface LiveEval {
  id: string;
  status: string;
  score: number | null;
  decision: string | null;
  route: string | null;
  reason: string | null;
  confidence: string | null;
  rubric: Record<string, number> | null;
  creditsCharged: number | null;
  createdAt: string | null;
  completedAt: string | null;
}

export async function getEval(id: string): Promise<LiveEval> {
  const response = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Reppo poll returned HTTP ${response.status}.`);
  const body = (await response.json()) as {
    id?: string;
    status?: string;
    score?: number | null;
    route?: string | null;
    creditsCharged?: number | null;
    createdAt?: string | null;
    completedAt?: string | null;
    result?: {
      decision?: string;
      route?: string;
      reason?: string;
      score?: number;
      confidence?: string;
      rubric_scores?: Record<string, unknown>;
    } | null;
  };
  const result = body.result ?? {};
  let rubric: Record<string, number> | null = null;
  if (result.rubric_scores && typeof result.rubric_scores === "object") {
    rubric = {};
    for (const [k, v] of Object.entries(result.rubric_scores)) {
      const n = Number(v);
      if (Number.isFinite(n)) rubric[k.slice(0, 40)] = Math.round(n);
    }
    if (Object.keys(rubric).length === 0) rubric = null;
  }
  return {
    id: body.id ?? id,
    status: body.status ?? "UNKNOWN",
    score: body.score ?? result.score ?? null,
    decision: result.decision ?? null,
    route: result.route ?? body.route ?? null,
    reason: result.reason ?? null,
    confidence: result.confidence ?? null,
    rubric,
    creditsCharged: body.creditsCharged ?? null,
    createdAt: body.createdAt ?? null,
    completedAt: body.completedAt ?? null,
  };
}

/**
 * Poll Reppo once and store the result. Serverless-friendly: callers (the
 * verdict endpoint, the feed sync, the e2e script) call this repeatedly instead
 * of keeping a background loop alive. Skips the network call when polled very
 * recently. With backfill, a finished eval missing detail is re-read once (free).
 */
export async function refreshEval(
  evalId: string,
  opts?: { minIntervalMs?: number; backfill?: boolean },
): Promise<ReppoRecord | undefined> {
  const store = await getStore();
  const existing = await store.getReppo(evalId);
  const needsDetail = Boolean(opts?.backfill && existing && isTerminal(existing.status) && existing.status === "COMPLETED" && !existing.confidence);
  if (existing && isTerminal(existing.status) && !needsDetail) return existing;
  const minInterval = opts?.minIntervalMs ?? 4_000;
  if (!needsDetail && existing?.lastPolledAt && Date.now() - Date.parse(existing.lastPolledAt) < minInterval) return existing;

  const live = await getEval(evalId);
  const now = new Date();
  const done = isTerminal(live.status);
  const createdAt = existing?.createdAt ?? now.toISOString();
  // Latency is Reppo's own queue-to-result time when it reports both stamps,
  // so a late poll from the app does not inflate it.
  const reppoLatency =
    live.createdAt && live.completedAt ? Date.parse(live.completedAt) - Date.parse(live.createdAt) : null;
  const latencyMs = done ? (reppoLatency != null && reppoLatency >= 0 ? reppoLatency : now.getTime() - Date.parse(createdAt)) : null;
  const record = await store.upsertReppo({
    evalId,
    verdictId: existing?.verdictId ?? "",
    taskType: existing?.taskType ?? "claim",
    status: live.status,
    score: live.score,
    decision: live.decision,
    route: live.route,
    reason: live.reason,
    confidence: live.confidence,
    rubric: live.rubric,
    creditsCharged: live.creditsCharged,
    latencyMs: needsDetail ? null : latencyMs,
    createdAt,
    completedAt: done ? (live.completedAt ?? now.toISOString()) : undefined,
    lastPolledAt: now.toISOString(),
  });
  if (needsDetail && reppoLatency != null && reppoLatency >= 0) {
    await store.setReppoLatency(evalId, reppoLatency);
  }
  if (record.verdictId) {
    await store.updateVerdict(record.verdictId, {
      reppoEvalId: evalId,
      reppoStatus: record.status,
      reppoScore: record.score,
      reppoRoute: record.route,
      reppoDecision: record.decision,
      reppoReason: record.reason ?? undefined,
    });
    if (record.status === "COMPLETED") {
      const effect = await store.applyReppoTrust(evalId, record.verdictId, record.score, record.decision);
      await store.backfillReppoTrust(evalId, record.verdictId, effect);
      return (await store.getReppo(evalId)) ?? { ...record, trustEffect: effect };
    }
  }
  return (await store.getReppo(evalId)) ?? record;
}

/**
 * Bring every unfinished eval up to date, plus a one-time detail backfill for
 * finished ones. Reading a result costs no credits, so this is safe to run from
 * page loads and a daily cron. Bounded by count and time so a request stays fast.
 */
export async function syncEvals(opts?: { limit?: number; budgetMs?: number }): Promise<{ checked: number; updated: number }> {
  if (!reppoKey()) return { checked: 0, updated: 0 };
  const store = await getStore();
  const limit = opts?.limit ?? 6;
  const budget = opts?.budgetMs ?? 6_000;
  const started = Date.now();
  const all = await store.listReppo();
  const due = all.filter(
    (r) =>
      !isTerminal(r.status) ||
      (r.status === "COMPLETED" && !r.confidence),
  );
  let checked = 0;
  let updated = 0;
  for (const r of due.slice(0, limit)) {
    if (Date.now() - started > budget) break;
    checked += 1;
    try {
      const next = await refreshEval(r.evalId, { minIntervalMs: 5_000, backfill: true });
      if (next && (next.status !== r.status || next.confidence !== r.confidence || next.trustAfter !== r.trustAfter)) updated += 1;
    } catch {
      // Leave it for the next sync.
    }
  }
  return { checked, updated };
}

export async function pollEval(evalId: string, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<ReppoRecord | undefined> {
  const timeoutMs = opts?.timeoutMs ?? 180_000;
  const intervalMs = opts?.intervalMs ?? 5_000;
  const start = Date.now();
  let last = await refreshEval(evalId, { minIntervalMs: 0 });
  while (!isTerminal(last?.status) && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await refreshEval(evalId, { minIntervalMs: 0 });
  }
  return last;
}
