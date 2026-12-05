import type { RangeResult, VerdictLabel } from "../../shared/types.js";
import { classifyQuote } from "../../shared/engine.js";
import { DECISION_OUTCOMES, type DecisionOutcome } from "./types.js";

export function outcomeFromLabel(label: VerdictLabel): DecisionOutcome {
  if (label === "high") return "too_high";
  if (label === "low") return "suspiciously_low";
  if (label === "uncertain") return "not_sure_yet";
  return "fair";
}

export function labelFromOutcome(outcome: DecisionOutcome): VerdictLabel {
  if (outcome === "too_high") return "high";
  if (outcome === "suspiciously_low") return "low";
  if (outcome === "not_sure_yet") return "uncertain";
  return "fair";
}

/**
 * Deterministic stand-in for a SERV JEV decision node.
 * The four outcomes are the only branches. Thin or missing data is not_sure_yet.
 */
export function decideOutcome(quote: number, range: RangeResult): DecisionOutcome {
  if (!(quote > 0) || !Number.isFinite(quote)) return "not_sure_yet";
  const label = range.mid == null ? "uncertain" : classifyQuote(quote, range);
  const outcome = outcomeFromLabel(label);
  if (!DECISION_OUTCOMES.includes(outcome)) return "not_sure_yet";
  return outcome;
}
