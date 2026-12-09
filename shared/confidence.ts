/**
 * How much evidence stands behind a verdict. One rule for the local engine and the hosted SERV graph.
 *   high:   3 or more comparables and their trust weights add up to at least 1.5
 *   medium: 2 comparables, or 3 or more that carry less weight. The band is at least +/-12 percent.
 *   low:    1 comparable. The band is at least +/-20 percent.
 *   none:   no comparables. There is no verdict to give, only an invitation to report a price.
 */
export type Confidence = "high" | "medium" | "low" | "none";

export const HIGH_MIN_COMPARABLES = 3;
export const HIGH_MIN_WEIGHT = 1.5;

/** The narrowest band, as a share of the middle price, each tier may show. High uses the engine's own formula. */
export const MIN_BAND: Record<Confidence, number> = { high: 0, medium: 0.12, low: 0.2, none: 0 };

export function confidenceFrom(count: number, totalWeight: number): Confidence {
  if (!(count > 0)) return "none";
  if (count >= HIGH_MIN_COMPARABLES && totalWeight >= HIGH_MIN_WEIGHT) return "high";
  if (count >= 2) return "medium";
  return "low";
}

export const CONFIDENCE_LABEL: Record<Confidence, string> = {
  high: "High confidence",
  medium: "Medium confidence",
  low: "Low confidence",
  none: "No prices yet",
};

/** Tolerant read of a confidence word from an outside source. Anything else is undefined. */
export function readConfidence(value: unknown): Confidence | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  return v === "high" || v === "medium" || v === "low" || v === "none" ? v : undefined;
}

/** One line that says why the badge reads as it does. */
export function confidenceReason(confidence: Confidence, count: number, opts?: { widened?: boolean; estimate?: boolean }): string {
  if (opts?.estimate) return "Estimate, no local prices yet";
  const prices = count === 1 ? "1 price" : `${count} prices`;
  const wide = opts?.widened ? ", from other places in the country" : "";
  if (confidence === "none") return "No prices for this item here yet";
  if (confidence === "high") return `Based on ${prices}${wide}`;
  if (confidence === "medium") return count >= HIGH_MIN_COMPARABLES ? `Based on ${prices}${wide}, some with less weight` : `Based on ${prices}${wide}`;
  return `Based on ${prices}${wide}, so the range is wide`;
}
