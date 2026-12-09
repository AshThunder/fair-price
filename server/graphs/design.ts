import { priceCheckGraph } from "./price-check.js";
import { trustLoopGraph } from "./trust-loop.js";
import type { GraphDefinition, GraphDesignStep } from "./types.js";

/**
 * Models each step uses inside the hosted SERV graphs (README table). The step list comes from
 * the local graph definitions so the two stay in step; SERV returns one total per run, not
 * per-step timings, so this is the graph's design, not a measurement.
 */
const HOSTED_MODEL: Record<string, string | null> = {
  validate: null,
  range: null,
  verdict: "SERV JEV decision model",
  explainer: "GPT-6-Luna",
  tipster: "GPT-5.4 Nano",
  "anti-gaming": null,
  "reppo-score": "GPT-5.4 Nano",
  "trust-update": null,
};

export function designSteps(graph: GraphDefinition): GraphDesignStep[] {
  return graph.nodes.map((n) => {
    // The hosted trust graph scores with an agent where the local graph submits to Reppo.
    if (n.id === "reppo-score") return { nodeId: "scorer", kind: "agent", model: HOSTED_MODEL[n.id] ?? null };
    return { nodeId: n.id, kind: n.kind, model: HOSTED_MODEL[n.id] ?? null };
  });
}

export function designFor(graphId: string): GraphDesignStep[] {
  if (graphId === "trust-loop") return designSteps(trustLoopGraph);
  if (graphId === "price-check") return designSteps(priceCheckGraph);
  return [];
}
