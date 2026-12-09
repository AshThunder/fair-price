import type { ZodType } from "zod";

/** Four branches a later SERV JEV decision node will switch on. */
export const DECISION_OUTCOMES = ["fair", "too_high", "suspiciously_low", "not_sure_yet"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export type NodeKind = "script" | "decision" | "agent";
export type NodeStatus = "ok" | "fallback" | "error" | "skipped";
export type RunStatus = "ok" | "fallback" | "error";

export interface NodeRunContext {
  signal: AbortSignal;
  recordUsage(usage: { promptTokens: number | null; completionTokens: number | null }): void;
  /** The node did its job without calling a model (demo, or nothing left to ask). */
  skip(reason: string): void;
  note(text: string): void;
  /** Decision nodes record which outcome they chose. */
  outcome(value: string): void;
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  /** Agent nodes resolve the model at run time so env overrides apply in tests. */
  getModel?: () => string;
  input: ZodType;
  output: ZodType;
  /** Decision nodes name every branch. Local rules pick one today; a JEV node will later. */
  outcomes?: readonly string[];
  timeoutMs?: number;
  run: (input: unknown, ctx: NodeRunContext) => Promise<unknown>;
  /** Agent nodes only. Called when the model throws or times out. Must satisfy `output`. */
  fallback?: (input: unknown, error: unknown) => unknown | Promise<unknown>;
}

export interface GraphDefinition {
  id: string;
  description: string;
  input: ZodType;
  output: ZodType;
  nodes: GraphNode[];
}

export interface NodeLog {
  nodeId: string;
  kind: NodeKind;
  model: string | null;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Local rate-card estimate. Null when the provider did not report tokens. */
  estimatedCostUsd: number | null;
  status: NodeStatus;
  error: string | null;
  note: string | null;
  outcome: string | null;
}

export type GraphExecutorKind = "serv" | "local" | "fallback";

export interface GraphRunLog {
  id: string;
  graphId: string;
  /** serv: hosted graph answered. local: this process ran the nodes. fallback: SERV failed and the local graph answered. */
  executor: GraphExecutorKind;
  /** Responses API id, when SERV returned one. */
  servResponseId: string | null;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  fallback: boolean;
  error: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Provider cost when SERV reports one, otherwise the sum of step estimates. */
  estimatedCostUsd: number | null;
  /** reported: SERV sent a cost. estimate: tokens times the model rate card. */
  costBasis?: "reported" | "estimate" | null;
  /** The hosted graph's step list from our definitions. Not measured per run. */
  designSteps?: GraphDesignStep[];
  /** Price checks: the confidence tier that answered, so /metrics can show it next to the run. */
  confidence?: string | null;
  nodes: NodeLog[];
}

export interface GraphDesignStep {
  nodeId: string;
  kind: NodeKind;
  model: string | null;
}

export interface GraphRunResult<T> {
  output: T;
  log: GraphRunLog;
}

/**
 * Seam for OpenServ SERV. LocalGraphExecutor runs the nodes in this process.
 * ServExecutor (not wired) will submit the same definitions once console access exists.
 */
export interface GraphExecutor {
  run<T>(graph: GraphDefinition, input: unknown): Promise<GraphRunResult<T>>;
}

/** A shopper's quote failed the script gate. The HTTP layer answers 400. Not a graph outage. */
export class GraphInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphInputError";
  }
}

/** The executor or a non-agent node failed. Callers serve the plain-code answer. */
export class GraphExecutionError extends Error {
  log?: GraphRunLog;
  constructor(message: string, log?: GraphRunLog) {
    super(message);
    this.name = "GraphExecutionError";
    this.log = log;
  }
}

/**
 * Illustrative USD per 1M tokens, used only to label a run. Not an invoice.
 * Unknown models stay null so we do not invent a price.
 */
const USD_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gpt-5.4": { input: 2.5, output: 15 },
  "gpt-5.4-mini": { input: 0.25, output: 2 },
};

export function estimateCostUsd(model: string | null, prompt: number | null, completion: number | null): number | null {
  if (!model || prompt == null || completion == null) return null;
  const rate = USD_PER_MILLION[model];
  if (!rate) return null;
  return Math.round(((prompt * rate.input + completion * rate.output) / 1_000_000) * 1e6) / 1e6;
}

/**
 * USD per 1M tokens for the models inside the hosted graphs. SERV returns one token total per
 * run, so the price-check graph is priced at the higher of its two models (GPT-5.4 Nano,
 * $0.20 in / $1.25 out; GPT-6-Luna is $0.13 / $0.65). That makes the estimate an upper bound.
 */
const SERV_GRAPH_RATES: Record<string, { input: number; output: number }> = {
  "price-check": { input: 0.2, output: 1.25 },
  "trust-loop": { input: 0.2, output: 1.25 },
};

export function estimateServGraphCostUsd(graphId: string, prompt: number | null, completion: number | null): number | null {
  const rate = SERV_GRAPH_RATES[graphId];
  if (!rate || prompt == null || completion == null) return null;
  return Math.round(((prompt * rate.input + completion * rate.output) / 1_000_000) * 1e7) / 1e7;
}

export function agentTimeoutMs(): number {
  const n = Number(process.env.FAIRPRICE_AGENT_TIMEOUT_MS ?? process.env.SERV_TIMEOUT_MS ?? "30000");
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

export function explainerModel(): string {
  const name = process.env.FAIRPRICE_EXPLAINER_MODEL?.trim();
  return name && name.length > 0 ? name : "gpt-5.4";
}

export function tipsterModel(): string {
  const name = process.env.FAIRPRICE_TIPSTER_MODEL?.trim();
  return name && name.length > 0 ? name : "gpt-5.4-mini";
}
