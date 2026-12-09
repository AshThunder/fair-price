import { OFFICIAL_BASE_TRUST, buildRange, fallbackLevels, officialAgeWeight } from "../../shared/engine.js";
import type { PriceInput } from "./price-types.js";

export interface Comparable {
  price: number;
  trustWeight: number;
}

/** Evidence from a wider area than the one the engine settled on counts for half as much. */
export const BROADER_LEVEL_FACTOR = 0.5;
export const MAX_COMPARABLES = 12;
/** The hosted price-check graph answers "not sure yet" below this many comparables (its own rule, set in the console). */
export const SERV_MIN_COMPARABLES = 3;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Every price the local engine used for this item and place, with the engine's own weights,
 * then the official prices and accepted confirmations from wider areas in the same country
 * (zone, region, national) at half weight. Nothing here is invented: each row is a stored
 * official price or an accepted confirmation.
 */
export function servComparables(input: PriceInput): Comparable[] {
  const asOf = new Date(input.asOf);
  const sameMoney = (c: string | undefined) => (c ?? input.currency) === input.currency;
  const range = buildRange(input.item.id, input.area.id, input.refs, input.observations, input.areas, asOf, { includeDemo: input.demo });
  const used = new Set(range.points.map((p) => p.id));
  const engine: Comparable[] = range.points.map((p) => ({ price: p.price, trustWeight: round3(p.weight) }));

  const areaIds = new Set(fallbackLevels(input.areas, input.area.id).map((l) => l.areaId));
  const broader: Comparable[] = [];
  for (const ref of input.refs) {
    if (ref.itemId !== input.item.id || !sameMoney(ref.currency) || !areaIds.has(ref.areaId) || used.has(ref.id)) continue;
    broader.push({ price: ref.price, trustWeight: round3(OFFICIAL_BASE_TRUST * officialAgeWeight(ref.period, asOf) * BROADER_LEVEL_FACTOR) });
  }
  for (const obs of input.observations) {
    if (obs.itemId !== input.item.id || obs.status !== "accepted" || !sameMoney(obs.currency)) continue;
    if (!input.demo && obs.tag === "demo") continue;
    if (!areaIds.has(obs.areaId) || used.has(obs.id)) continue;
    broader.push({ price: obs.price, trustWeight: round3(Math.max(0.1, Math.min(1.2, obs.trust)) * BROADER_LEVEL_FACTOR) });
  }
  broader.sort((a, b) => b.trustWeight - a.trustWeight);
  return [...engine, ...broader].slice(0, MAX_COMPARABLES);
}
