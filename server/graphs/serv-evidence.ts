import { BROADER_LEVEL_FACTOR, MAX_COMPARABLES, comparablesFor, type Comparable } from "../../shared/engine.js";
import type { PriceInput } from "./price-types.js";

export { BROADER_LEVEL_FACTOR, MAX_COMPARABLES, type Comparable };

/**
 * Every price the local engine used for this item and place, with the engine's own weights, then the
 * wider areas of the same country at half weight. The hosted graph and the local engine read the same list.
 */
export function servComparables(input: PriceInput): Comparable[] {
  return comparablesFor(input.item.id, input.area.id, input.refs, input.observations, input.areas, new Date(input.asOf), {
    includeDemo: input.demo,
  });
}
