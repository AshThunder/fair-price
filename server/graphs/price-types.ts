import type { Area, Item, Observation, OfficialRef } from "../../shared/types.js";

/** Fields the price-check graph reads. Schemas in schemas.ts check the same shape at each edge. */
export interface PriceInput {
  quote: number;
  currency: string;
  item: Item;
  area: Area;
  itemName: string;
  unit: string;
  demo: boolean;
  observations: Observation[];
  refs: OfficialRef[];
  areas: Area[];
  asOf: string;
  photoPath?: string | null;
  photoText?: string | null;
}
