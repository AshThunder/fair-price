import type { PriceHint } from "../../shared/ocr.js";
import { persistRun, newRunId } from "./log.js";
import { plainPrice, priceCheckGraph, type PriceOutput } from "./price-check.js";
import type { PriceInput } from "./price-types.js";
import { localGraphExecutor } from "./runner.js";
import { ServExecutor } from "./serv-executor.js";
import { plainTrust, reppoReply, trustLoopGraph, type TrustInput, type TrustOutput } from "./trust-loop.js";
import { servKey } from "../env.js";
import {
  GraphExecutionError,
  GraphInputError,
  type GraphExecutor,
  type GraphRunLog,
} from "./types.js";

export { priceCheckGraph, plainPrice } from "./price-check.js";
export { trustLoopGraph } from "./trust-loop.js";
export { decideOutcome } from "./outcomes.js";
export { DECISION_OUTCOMES, GraphExecutionError, GraphInputError } from "./types.js";
export type { DecisionOutcome, GraphExecutor, GraphRunLog, NodeLog } from "./types.js";
export type { PriceInput } from "./price-types.js";
export type { PriceOutput } from "./price-check.js";
export type { TrustInput, TrustOutput } from "./trust-loop.js";

/** A test can pin an executor. Null uses the env rule. */
let pinned: GraphExecutor | null = null;

/**
 * ServExecutor when a SERV key is set, unless FAIRPRICE_GRAPH_EXECUTOR=local.
 * FAIRPRICE_GRAPH_EXECUTOR=serv forces ServExecutor even before a request.
 * Demo checks stay on the local graph so they never spend a credit.
 */
export function chooseExecutor(): GraphExecutor {
  const choice = (process.env.FAIRPRICE_GRAPH_EXECUTOR ?? "").toLowerCase();
  if (choice === "local") return localGraphExecutor;
  if (choice === "serv" || servKey()) return new ServExecutor();
  return localGraphExecutor;
}

export function getGraphExecutor(): GraphExecutor {
  return pinned ?? chooseExecutor();
}

/** Tests inject a failing executor. Pass null to restore the env rule. */
export function setGraphExecutor(next: GraphExecutor | null): void {
  pinned = next;
}

export function executorFor(demo: boolean): GraphExecutor {
  if (pinned) return pinned;
  if (demo) return localGraphExecutor;
  return chooseExecutor();
}

export interface PriceCheckResult extends PriceOutput {
  runId: string;
  /** Who answered: the hosted SERV graph, the local graph, or the local fallback after an outage. */
  executor: GraphRunLog["executor"];
  fallback: boolean;
  servMs: number;
}

export interface TrustLoopResult extends TrustOutput {
  runId: string;
  executor: GraphRunLog["executor"];
  fallback: boolean;
  reppo: { state: string; message?: string } | null;
}

function agentMillis(log: GraphRunLog): number {
  return log.nodes.filter((n) => n.kind === "agent").reduce((sum, n) => sum + n.durationMs, 0);
}

async function failureLog(graphId: string, err: unknown): Promise<GraphRunLog> {
  const log: GraphRunLog = {
    id: newRunId(),
    graphId,
    executor: "fallback",
    servResponseId: null,
    status: "error",
    startedAt: new Date().toISOString(),
    durationMs: 0,
    fallback: true,
    error: err instanceof Error ? err.message.slice(0, 500) : "Graph executor failed",
    promptTokens: null,
    completionTokens: null,
    estimatedCostUsd: null,
    nodes: [],
  };
  await persistRun(log);
  return log;
}

function emergencyPrice(input: PriceInput): PriceOutput {
  return plainPrice(input);
}

export async function runPriceCheck(input: PriceInput): Promise<PriceCheckResult> {
  try {
    const { output, log } = await executorFor(input.demo).run<PriceOutput>(priceCheckGraph, input);
    if (output.confidence) await persistRun({ ...log, confidence: output.confidence });
    return { ...output, runId: log.id, executor: log.executor, fallback: log.status !== "ok", servMs: agentMillis(log) };
  } catch (err) {
    if (err instanceof GraphInputError) throw err;
    let output: PriceOutput;
    try {
      output = plainPrice(input);
    } catch (plainErr) {
      if (plainErr instanceof GraphInputError) throw plainErr;
      try {
        output = emergencyPrice(input);
      } catch {
        throw err;
      }
    }
    const log = err instanceof GraphExecutionError && err.log ? err.log : await failureLog("price-check", err);
    return {
      ...output,
      photoRead: (output.photoRead ?? null) as PriceHint | null,
      runId: log.id,
      executor: "fallback",
      fallback: true,
      servMs: 0,
    };
  }
}

export async function runTrustLoop(input: TrustInput): Promise<TrustLoopResult> {
  try {
    const { output, log } = await executorFor(input.demo).run<TrustOutput>(trustLoopGraph, input);
    return { ...output, runId: log.id, executor: log.executor, fallback: log.status !== "ok", reppo: reppoReply(output) };
  } catch (err) {
    let output: TrustOutput;
    try {
      output = await plainTrust(input);
    } catch {
      const log = err instanceof GraphExecutionError && err.log ? err.log : await failureLog("trust-loop", err);
      const empty = await blankTrust(input);
      return { ...empty, runId: log.id, executor: "fallback", fallback: true, reppo: null };
    }
    const log = err instanceof GraphExecutionError && err.log ? err.log : await failureLog("trust-loop", err);
    return { ...output, runId: log.id, executor: "fallback", fallback: true, reppo: reppoReply(output) };
  }
}

async function blankTrust(input: TrustInput): Promise<TrustOutput> {
  return {
    ...input,
    observation: null,
    gateStatus: "rejected",
    gateReason: "graph-down",
    evalId: null,
    reppoState: "none",
    reppoMessage: null,
    score: null,
    decision: null,
    route: null,
    trustEffect: null,
    trustBefore: null,
    trustAfter: null,
  };
}
