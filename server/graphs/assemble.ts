import type { Area, CodeVerdict, Item, ServJudgment, VerdictLabel } from "../../shared/types.js";
import { defaultTip, reconcileVerdict } from "../../shared/engine.js";
import { countryName, localeFor, money } from "../../shared/geo.js";
import type { DecisionOutcome } from "./types.js";
import { labelFromOutcome, outcomeFromLabel } from "./outcomes.js";

export function composeReasons(
  label: VerdictLabel,
  itemName: string,
  area: Area,
  code: CodeVerdict,
  servReasons: string[],
  hardReasons: string[],
): string[] {
  const reasons = [...hardReasons, ...servReasons];
  const m = (n: number) => money(n, area.currency, localeFor(area.country));
  if (reasons.length === 0) {
    const mid = code.range.mid != null ? m(code.range.mid) : "an unknown midpoint";
    if (label === "fair") reasons.push(`The quote sits inside the recent ${area.name} range for ${itemName}, around ${mid}.`);
    else if (label === "high") reasons.push(`The quote is above the recent ${area.name} range for ${itemName}, which centres near ${mid}.`);
    else if (label === "low") reasons.push(`The quote is below the recent ${area.name} range for ${itemName}, which centres near ${mid}.`);
    else reasons.push(`Nobody has confirmed a price for ${itemName} in ${area.name} yet.`);
  }
  if (code.reasonCodes.includes("region-fallback") && area.kind !== "region") {
    reasons.push(`No figure for ${area.name} itself was on file, so the dated regional average was used as the anchor.`);
  } else if (code.reasonCodes.includes("region-fallback")) {
    reasons.push("No figure for this exact area was on file, so a wider regional average was used as the anchor.");
  }
  if (code.reasonCodes.includes("national-fallback") && area.kind !== "country") {
    reasons.push(`No closer figure was on file, so the dated ${countryName(area.country)} national average was used as the anchor.`);
  }
  const seen = new Set<string>();
  return reasons
    .filter((r) => {
      const k = r.toLowerCase().replace(/[^a-z]/g, "").slice(0, 60);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 3);
}

export interface Assembled {
  final: VerdictLabel;
  outcome: DecisionOutcome;
  tip: string;
  note: string | null;
  reasons: string[];
  quotes: string[];
  confidence: "low" | "medium" | "high";
  guess: { low: number; high: number } | null;
}

/** Same assembly the check route used before the graph: the band wins, text follows it. */
export function assembleVerdict(args: {
  item: Item;
  area: Area;
  itemName: string;
  quote: number;
  unit: string;
  code: CodeVerdict;
  serv: ServJudgment | null;
}): Assembled {
  const { item, area, itemName, quote, code, serv } = args;
  const rec = reconcileVerdict(quote, code.range, serv);
  const final = rec.label;
  const servText = rec.useServText ? serv : null;
  const tip = (servText?.negotiation_tip && servText.negotiation_tip.trim()) || defaultTip(final, item, code.range, quote, area.country);
  const reasons = composeReasons(final, itemName, area, code, servText?.reasons ?? [], rec.reasons);
  const quotes = servText?.quotes?.length
    ? servText.quotes
    : code.range.points.slice(0, 3).map((p) => `${p.label}: ${money(p.price, area.currency, localeFor(area.country))}`);
  const guess =
    code.range.mid == null && servText && typeof serv?.range_low === "number" && typeof serv?.range_high === "number" && serv.range_low > 0 && serv.range_high >= serv.range_low
      ? { low: serv.range_low, high: serv.range_high }
      : null;
  return {
    final,
    outcome: outcomeFromLabel(final),
    tip,
    note: rec.note,
    reasons,
    quotes,
    confidence: servText?.confidence ?? (code.label === "uncertain" ? "low" : "medium"),
    guess,
  };
}

export { labelFromOutcome, outcomeFromLabel };
