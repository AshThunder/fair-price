import type { PriceHint } from "../../shared/ocr.js";
import { persistRun, newRunId } from "./log.js";
import { plainPrice, priceCheckGraph, type PriceOutput } from "./price-check.js";
import type { PriceInput } from "./price-types.js";
import { localGraphExecutor } from "./runner.js";
import { ServExecutor } from "./serv-executor.js";
import { plainTrust, reppoReply, trustLoopGraph, type TrustInput, type TrustOutput } from "./trust-loop.js";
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

let executor: GraphExecutor = localGraphExecutor;

export function getGraphExecutor(): GraphExecutor {
  return executor;
}

/** Tests inject a failing executor. Pass null to restore the local runner. */
export function setGraphExecutor(next: GraphExecutor | null): void {
  executor = next ?? localGraphExecutor;
}

function selectFromEnv(): GraphExecutor {
  const choice = (process.env.FAIRPRICE_GRAPH_EXECUTOR ?? "local").toLowerCase();
  if (choice === "serv") return new ServExecutor();
  return localGraphExecutor;
}

executor = selectFromEnv();

export interface PriceCheckResult extends PriceOutput {
  runId: string;
  fallback: boolean;
  servMs: number;
}

export interface TrustLoopResult extends TrustOutput {
  runId: string;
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
    status: "error",
    startedAt: new Date().toISOString(),
    durationMs: 0,
    fallback: true,
    error: err instanceof Error ? err.message.slice(0, 500) : "Graph executor failed",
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
    const { output, log } = await getGraphExecutor().run<PriceOutput>(priceCheckGraph, input);
    return { ...output, runId: log.id, fallback: log.status !== "ok", servMs: agentMillis(log) };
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
      fallback: true,
      servMs: 0,
    };
  }
}

export async function runTrustLoop(input: TrustInput): Promise<TrustLoopResult> {
  try {
    const { output, log } = await getGraphExecutor().run<TrustOutput>(trustLoopGraph, input);
    return { ...output, runId: log.id, fallback: log.status !== "ok", reppo: reppoReply(output) };
  } catch (err) {
    let output: TrustOutput;
    try {
      output = await plainTrust(input);
    } catch {
      const log = err instanceof GraphExecutionError && err.log ? err.log : await failureLog("trust-loop", err);
      const empty = await blankTrust(input);
      return { ...empty, runId: log.id, fallback: true, reppo: null };
    }
    const log = err instanceof GraphExecutionError && err.log ? err.log : await failureLog("trust-loop", err);
    return { ...output, runId: log.id, fallback: true, reppo: reppoReply(output) };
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
