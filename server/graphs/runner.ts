import {
  agentTimeoutMs,
  estimateCostUsd,
  GraphExecutionError,
  GraphInputError,
  type GraphDefinition,
  type GraphExecutor,
  type GraphNode,
  type GraphRunLog,
  type GraphRunResult,
  type NodeLog,
  type NodeRunContext,
  type NodeStatus,
} from "./types.js";
import { newRunId, persistRun } from "./log.js";

function issue(error: { message?: string }): string {
  return (error.message ?? "Schema check failed.").slice(0, 500);
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message.slice(0, 500);
  return "The node failed.";
}

interface Bag {
  promptTokens: number | null;
  completionTokens: number | null;
  skipReason: string | null;
  note: string | null;
  outcome: string | null;
  ctx: (signal: AbortSignal) => NodeRunContext;
}

function bag(): Bag {
  const state: Bag = {
    promptTokens: null,
    completionTokens: null,
    skipReason: null,
    note: null,
    outcome: null,
    ctx(signal) {
      return {
        signal,
        recordUsage(usage) {
          state.promptTokens = usage.promptTokens;
          state.completionTokens = usage.completionTokens;
        },
        skip(reason) {
          state.skipReason = reason;
        },
        note(text) {
          state.note = text;
        },
        outcome(value) {
          state.outcome = value;
        },
      };
    },
  };
  return state;
}

function nodeLog(node: GraphNode, ms: number, status: NodeStatus, state: Bag, err?: unknown): NodeLog {
  const model = node.kind === "agent" ? (node.getModel?.() ?? null) : null;
  return {
    nodeId: node.id,
    kind: node.kind,
    model,
    durationMs: ms,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
    estimatedCostUsd: estimateCostUsd(model, state.promptTokens, state.completionTokens),
    status,
    error: err ? errorText(err) : null,
    note: state.note ?? state.skipReason,
    outcome: state.outcome,
  };
}

function raceTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Runs each node in order. Every edge is parsed with the next node's input schema
 * and the previous node's output schema. Agent failures use the node's plain-code fallback.
 */
export class LocalGraphExecutor implements GraphExecutor {
  async run<T>(graph: GraphDefinition, input: unknown): Promise<GraphRunResult<T>> {
    const started = Date.now();
    const log: GraphRunLog = {
      id: newRunId(),
      graphId: graph.id,
      executor: "local",
      servResponseId: null,
      status: "ok",
      startedAt: new Date(started).toISOString(),
      durationMs: 0,
      fallback: false,
      error: null,
      promptTokens: null,
      completionTokens: null,
      estimatedCostUsd: null,
      nodes: [],
    };
    let current: unknown = input;
    try {
      const graphIn = graph.input.safeParse(input);
      if (!graphIn.success) throw new GraphExecutionError(`Input to ${graph.id} did not match the graph schema: ${issue(graphIn.error)}`);
      current = graphIn.data;
      for (const node of graph.nodes) {
        const t0 = Date.now();
        const state = bag();
        const timeout = node.timeoutMs ?? (node.kind === "agent" ? agentTimeoutMs() : 10_000);
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), timeout);
        try {
          const parsedIn = node.input.safeParse(current);
          if (!parsedIn.success) {
            throw new GraphExecutionError(`Edge into ${node.id} failed schema check: ${issue(parsedIn.error)}`);
          }
          const work = Promise.resolve(node.run(parsedIn.data, state.ctx(controller.signal)));
          work.catch(() => undefined);
          const output = await raceTimeout(work, timeout);
          const parsedOut = node.output.safeParse(output);
          if (!parsedOut.success) {
            throw new GraphExecutionError(`Output of ${node.id} failed schema check: ${issue(parsedOut.error)}`);
          }
          current = parsedOut.data;
          const status: NodeStatus = state.skipReason ? "skipped" : "ok";
          log.nodes.push(nodeLog(node, Date.now() - t0, status, state));
        } catch (err) {
          if (err instanceof GraphInputError) {
            log.nodes.push(nodeLog(node, Date.now() - t0, "error", state, err));
            throw err;
          }
          if (node.kind === "agent" && node.fallback) {
            const recovered = await node.fallback(current, err);
            const parsedOut = node.output.safeParse(recovered);
            if (!parsedOut.success) {
              log.nodes.push(nodeLog(node, Date.now() - t0, "error", state, err));
              throw new GraphExecutionError(`Fallback for ${node.id} failed schema check: ${issue(parsedOut.error)}`);
            }
            current = parsedOut.data;
            log.fallback = true;
            log.nodes.push(nodeLog(node, Date.now() - t0, "fallback", state, err));
            continue;
          }
          log.nodes.push(nodeLog(node, Date.now() - t0, "error", state, err));
          throw err;
        } finally {
          clearTimeout(abortTimer);
        }
      }
      const parsedFinal = graph.output.safeParse(current);
      if (!parsedFinal.success) {
        throw new GraphExecutionError(`Output of ${graph.id} did not match the graph schema: ${issue(parsedFinal.error)}`);
      }
      log.status = log.fallback ? "fallback" : "ok";
      log.durationMs = Date.now() - started;
      await persistRun(log);
      return { output: parsedFinal.data as T, log };
    } catch (err) {
      log.status = "error";
      log.fallback = true;
      log.error = errorText(err);
      log.durationMs = Date.now() - started;
      await persistRun(log);
      if (err instanceof GraphInputError) throw err;
      if (err instanceof GraphExecutionError) {
        err.log = log;
        throw err;
      }
      throw new GraphExecutionError(log.error ?? "Graph failed", log);
    }
  }
}

export const localGraphExecutor = new LocalGraphExecutor();
