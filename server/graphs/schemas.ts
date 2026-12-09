import { z } from "zod";
import type { Area, CodeVerdict, Item, Observation, OfficialRef, ServJudgment } from "../../shared/types.js";
import type { PriceHint } from "../../shared/ocr.js";
import { DECISION_OUTCOMES } from "./types.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export const itemSchema = z.custom<Item>((v) => {
  if (!isRecord(v)) return false;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.unit === "string" && typeof v.category === "string";
});

export const areaSchema = z.custom<Area>((v) => {
  if (!isRecord(v)) return false;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.currency === "string" && typeof v.country === "string";
});

export const observationSchema = z.custom<Observation>((v) => isRecord(v) && typeof v.id === "string" && typeof v.price === "number");

export const refSchema = z.custom<OfficialRef>((v) => isRecord(v) && typeof v.id === "string" && typeof v.price === "number");

export const codeSchema = z.custom<CodeVerdict>((v) => {
  if (!isRecord(v) || !isRecord(v.range)) return false;
  return v.label === "fair" || v.label === "high" || v.label === "low" || v.label === "uncertain";
});

export const servSchema = z.custom<ServJudgment | null>((v) => {
  if (v === null) return true;
  if (!isRecord(v)) return false;
  return v.verdict === "fair" || v.verdict === "high" || v.verdict === "low" || v.verdict === "uncertain";
});

export const photoSchema = z.custom<PriceHint | null>((v) => {
  if (v === null) return true;
  if (!isRecord(v)) return false;
  return v.amount === null || typeof v.amount === "number";
});

export const outcomeSchema = z.enum(DECISION_OUTCOMES);

const quoteFields = {
  quote: z.number().finite().positive().max(100_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  item: itemSchema,
  area: areaSchema,
  itemName: z.string().min(1),
  unit: z.string().min(1),
  demo: z.boolean(),
  observations: z.array(observationSchema),
  refs: z.array(refSchema),
  areas: z.array(areaSchema),
  asOf: z.string().min(10),
  photoPath: z.string().nullable().optional(),
  photoText: z.string().nullable().optional(),
};

/** Graph 1 input. Quote and currency are checked again by the validate node. */
export const priceInputSchema = z.object(quoteFields);

export const validatedSchema = priceInputSchema;

export const rangedSchema = validatedSchema.extend({
  code: codeSchema,
});

export const decidedSchema = rangedSchema.extend({
  outcome: outcomeSchema,
});

export const explainedSchema = decidedSchema.extend({
  serv: servSchema,
  servError: z.string().nullable().optional(),
  photoRead: photoSchema,
  agentFailed: z.boolean(),
});

export const priceOutputSchema = explainedSchema.extend({
  final: z.enum(["fair", "high", "low", "uncertain"]),
  tip: z.string().min(1),
  note: z.string().nullable(),
  reasons: z.array(z.string()),
  quotes: z.array(z.string()),
  confidence: z.enum(["none", "low", "medium", "high"]),
  guess: z.object({ low: z.number(), high: z.number() }).nullable(),
  tipQuality: z.enum(["pass", "replaced", "plain"]),
});

const simulationSchema = z
  .object({
    score: z.number().min(0).max(100),
    decision: z.string().min(1),
    route: z.string().min(1),
    reason: z.string().optional(),
  })
  .nullable()
  .optional();

export const trustInputSchema = z.object({
  verdictId: z.string().min(1),
  itemId: z.string().min(1),
  areaId: z.string().min(1),
  price: z.number().finite().positive().max(100_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  unit: z.string().min(1),
  itemName: z.string().nullable().optional(),
  deviceHash: z.string().min(1),
  reporterHash: z.string().nullable().optional(),
  vouchesForOwnReport: z.boolean().optional(),
  demo: z.boolean(),
  source: z.enum(["typed", "photo-confirmed", "demo-seed", "telegram"]),
  observations: z.array(observationSchema),
  refs: z.array(refSchema),
  areas: z.array(areaSchema),
  now: z.string().min(10),
  /** Dev-only. The HTTP handlers never set this, so a client cannot invent a score. */
  simulation: simulationSchema,
});

export const gatedSchema = trustInputSchema.extend({
  observation: observationSchema.nullable(),
  gateStatus: z.enum(["accepted", "rejected", "quarantine"]),
  gateReason: z.string(),
});

export const scoredSchema = gatedSchema.extend({
  evalId: z.string().nullable(),
  reppoState: z.enum(["pending", "checked", "failed", "skipped", "error", "none"]),
  reppoMessage: z.string().nullable(),
  score: z.number().nullable(),
  decision: z.string().nullable(),
  route: z.string().nullable(),
});

export const trustOutputSchema = scoredSchema.extend({
  trustEffect: z.enum(["boosted", "reduced", "unchanged"]).nullable(),
  trustBefore: z.number().nullable(),
  trustAfter: z.number().nullable(),
});
