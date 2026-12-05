import type { GraphDefinition, GraphExecutor, GraphRunResult } from "./types.js";

/**
 * Drop-in once the SERV console is available. The graph definitions in this
 * folder are the contract: node ids, kinds, models, and zod schemas stay put.
 * Wiring means submitting that definition and mapping SERV's run log back to GraphRunResult.
 */
export class ServExecutor implements GraphExecutor {
  async run<T>(_graph: GraphDefinition, _input: unknown): Promise<GraphRunResult<T>> {
    throw new Error("ServExecutor is not wired. SERV console access is not available yet, so runs stay on LocalGraphExecutor.");
  }
}
