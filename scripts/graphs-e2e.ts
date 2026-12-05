// Local graph checks always run. When a SERV key is already in the environment or .env,
// a short live pass calls the hosted graphs (kept to a few requests). Reppo is not called.
// Env for the store is set before any server import. Static imports would run too early.
process.env.FAIRPRICE_STORE = "memory";
process.env.DATABASE_URL = "";
process.env.POSTGRES_URL = "";
process.env.REPPO_API_KEY = "";

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const { default: app } = await import("../server/app.js");
const { runPriceCheck, runTrustLoop } = await import("../server/graphs/index.js");
const { ServExecutor } = await import("../server/graphs/serv-executor.js");
const { priceCheckGraph } = await import("../server/graphs/price-check.js");
const { trustLoopGraph } = await import("../server/graphs/trust-loop.js");
const { servKey } = await import("../server/env.js");
const { outcomeFromLabel } = await import("../server/graphs/outcomes.js");
const { getSeed, getStore } = await import("../server/store.js");
const { codeVerdict, deviceHash } = await import("../shared/engine.js");
const { itemName: itemNameFor, itemUnit } = await import("../shared/geo.js");

type Area = import("../shared/types.js").Area;
type Item = import("../shared/types.js").Item;

const seed = getSeed();
const asOf = new Date("2026-12-05T12:00:00.000Z");

function catalog(itemId: string, areaId: string): { item: Item; area: Area } {
  const area = seed.areas.find((a) => a.id === areaId);
  const item = seed.items.find((i) => i.id === itemId);
  if (!area || !item) throw new Error(`Missing ${itemId} in ${areaId}`);
  return { item, area };
}

function quoteFor(item: Item, area: Area, label: "fair" | "high" | "low"): number {
  const code = codeVerdict(item, area, 1, seed.officialRefs, [], seed.areas, asOf, { includeDemo: false, seedOnly: true });
  if (code.range.mid == null || code.range.low == null || code.range.high == null) {
    throw new Error(`No band for ${item.id} in ${area.id}`);
  }
  if (label === "fair") return code.range.mid;
  if (label === "high") return Math.round(code.range.high * 1.8 * 100) / 100;
  return Math.round(code.range.low * 0.45 * 100) / 100;
}

async function postCheck(body: Record<string, unknown>) {
  const res = await app.request("/api/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ demo: true, deviceId: "graphs-e2e", ...body }),
  });
  const json = (await res.json()) as {
    error?: string;
    graphRunId?: string;
    verdict?: { label: string; itemName: string; currency: string; country: string; quote: number; tip: string };
  };
  if (!res.ok || !json.verdict || !json.graphRunId) throw new Error(json.error ?? `Check failed HTTP ${res.status}`);
  return { graphRunId: json.graphRunId, verdict: json.verdict };
}

const lines: string[] = [];
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), checks: [], photo: null, trust: null };
function say(line: string) {
  lines.push(line);
  console.log(line);
}

say("Graph 1 price-check");
const checks: Array<{ graphRunId: string; label: string; country: string; currency: string }> = [];

const priced: Array<{ itemId: string; areaId: string; label: "fair" | "high" | "low" }> = [
  { itemId: "rice-local", areaId: "NG", label: "fair" },
  { itemId: "pms", areaId: "US", label: "high" },
  { itemId: "pms", areaId: "GB", label: "low" },
  { itemId: "pms", areaId: "BR", label: "fair" },
];

for (const step of priced) {
  const { item, area } = catalog(step.itemId, step.areaId);
  const quote = quoteFor(item, area, step.label);
  const body = await postCheck({ itemId: item.id, areaId: area.id, quote, deviceId: `graphs-e2e-${area.country}` });
  const outcome = outcomeFromLabel(body.verdict.label as "fair" | "high" | "low" | "uncertain");
  const expected = outcomeFromLabel(step.label);
  if (outcome !== expected) throw new Error(`Expected ${expected} for ${item.id} ${area.id}, got ${outcome}`);
  say(`  ${body.graphRunId}  ${area.country} ${area.currency}  ${body.verdict.itemName}  ${outcome}  quote ${quote}`);
  checks.push({ graphRunId: body.graphRunId, label: outcome, country: area.country, currency: area.currency });
}

const unsure = await postCheck({
  country: "KE",
  itemText: "Hammock repair",
  unit: "1 job",
  place: "Eldoret",
  quote: 2500,
  deviceId: "graphs-e2e-KE",
});
if (unsure.verdict.label !== "uncertain") throw new Error(`Expected not_sure_yet, got ${unsure.verdict.label}`);
say(`  ${unsure.graphRunId}  KE ${unsure.verdict.currency}  ${unsure.verdict.itemName}  not_sure_yet`);
checks.push({ graphRunId: unsure.graphRunId, label: "not_sure_yet", country: unsure.verdict.country, currency: unsure.verdict.currency });
report.checks = checks;

const countries = new Set(checks.map((c) => c.country));
const outcomes = new Set(checks.map((c) => c.label));
if (countries.size < 4) throw new Error(`Expected at least 4 countries, saw ${[...countries].join(",")}`);
for (const name of ["fair", "too_high", "suspiciously_low", "not_sure_yet"]) {
  if (!outcomes.has(name)) throw new Error(`Missing verdict ${name}`);
}

say("Price-tag photo");
const tomatoes = catalog("tomatoes", "NG-KANO");
const photo = await runPriceCheck({
  quote: 1400,
  currency: tomatoes.area.currency,
  item: tomatoes.item,
  area: tomatoes.area,
  itemName: itemNameFor(tomatoes.item, tomatoes.area.country),
  unit: itemUnit(tomatoes.item, tomatoes.area.country),
  demo: true,
  observations: [],
  refs: seed.officialRefs,
  areas: seed.areas,
  asOf: asOf.toISOString(),
  photoPath: resolve("tests/fixtures/tag-tomatoes-synthetic.png"),
});
if (photo.photoRead?.amount == null) throw new Error(`Price tag was not read (run ${photo.runId})`);
say(`  ${photo.runId}  read ${photo.photoRead.amount} ${photo.photoRead.currencyGuess} from tests/fixtures/tag-tomatoes-synthetic.png`);
report.photo = { graphRunId: photo.runId, amount: photo.photoRead.amount, currencyGuess: photo.photoRead.currencyGuess };

say("Graph 2 trust-loop, simulated Reppo score");
const rice = catalog("rice-local", "NG");
const anchorQuote = quoteFor(rice.item, rice.area, "fair");
const anchor = await runPriceCheck({
  quote: anchorQuote,
  currency: rice.area.currency,
  item: rice.item,
  area: rice.area,
  itemName: itemNameFor(rice.item, rice.area.country),
  unit: itemUnit(rice.item, rice.area.country),
  demo: false,
  observations: [],
  refs: seed.officialRefs,
  areas: seed.areas,
  asOf: asOf.toISOString(),
});
const store = await getStore();
const verdictId = "v-graphs-e2e";
await store.addVerdict({
  id: verdictId,
  itemId: rice.item.id,
  areaId: rice.area.id,
  quote: anchorQuote,
  currency: rice.area.currency,
  country: rice.area.country,
  unit: anchor.unit,
  itemName: anchor.itemName,
  areaName: rice.area.name,
  code: anchor.code,
  serv: null,
  final: anchor.final,
  tip: anchor.tip,
  reasons: anchor.reasons,
  quotes: anchor.quotes,
  confidence: anchor.confidence,
  createdAt: asOf.toISOString(),
  demo: false,
});
const loop = await runTrustLoop({
  verdictId,
  itemId: rice.item.id,
  areaId: rice.area.id,
  price: anchorQuote,
  currency: rice.area.currency,
  unit: anchor.unit,
  itemName: anchor.itemName,
  deviceHash: deviceHash("graphs-e2e-payer"),
  demo: false,
  source: "typed",
  observations: [],
  refs: seed.officialRefs,
  areas: seed.areas,
  now: asOf.toISOString(),
  simulation: { score: 92, decision: "accept", route: "ship", reason: "Simulated score for the local graph run." },
});
if (loop.trustEffect !== "boosted" || loop.trustAfter == null || loop.trustBefore == null) {
  throw new Error(`Trust did not move: ${JSON.stringify({ effect: loop.trustEffect, before: loop.trustBefore, after: loop.trustAfter })}`);
}
const observations = (await store.listObservations({ itemId: rice.item.id })).filter((o) => o.verdictId === verdictId);
const again = await runPriceCheck({
  quote: anchorQuote,
  currency: rice.area.currency,
  item: rice.item,
  area: rice.area,
  itemName: anchor.itemName,
  unit: anchor.unit,
  demo: false,
  observations,
  refs: seed.officialRefs,
  areas: seed.areas,
  asOf: asOf.toISOString(),
});
const point = again.code.range.points.find((p) => p.id === observations[0]?.id);
if (!point || Math.abs(point.weight - loop.trustAfter) > 1e-6) {
  throw new Error(`Graph 1 did not pick up trust ${loop.trustAfter}, saw weight ${point?.weight}`);
}
say(`  ${loop.runId}  Reppo ${loop.score} accept  trust ${loop.trustBefore} -> ${loop.trustAfter} (${loop.trustEffect})`);
say(`  ${again.runId}  next price-check weight ${point.weight}`);
report.trust = {
  graphRunId: loop.runId,
  score: loop.score,
  decision: loop.decision,
  trustBefore: loop.trustBefore,
  trustAfter: loop.trustAfter,
  trustEffect: loop.trustEffect,
  nextRunId: again.runId,
  nextWeight: point.weight,
};

say(servKey() ? "SERV live graphs" : "SERV key is not set, so this run stayed on the local executor.");
const live: unknown[] = [];
if (servKey()) {
  const exec = new ServExecutor();
  const phone = catalog("rice-local", "NG");
  const samsung = {
    quote: 180000,
    currency: phone.area.currency,
    item: phone.item,
    area: phone.area,
    itemName: "Samsung A15",
    unit: itemUnit(phone.item, phone.area.country),
    demo: false,
    observations: [150000, 160000, 170000, 175000].map((price, i) => ({
      id: `cmp-${i}`,
      itemId: phone.item.id,
      areaId: phone.area.id,
      price,
      currency: "NGN",
      source: "typed" as const,
      status: "accepted" as const,
      trust: 0.8,
      deviceHash: "e2e",
      createdAt: asOf.toISOString(),
    })),
    refs: [],
    areas: seed.areas,
    asOf: asOf.toISOString(),
    photoText: null,
  };
  const first = await exec.run(priceCheckGraph, samsung);
  if (first.log.executor !== "serv") throw new Error(`SERV price check fell back: ${first.log.error ?? "unknown"}`);
  say(`  ${first.log.servResponseId ?? first.log.id}  ${first.output.final}  cost ${first.log.estimatedCostUsd ?? "n/a"}  ${first.log.durationMs} ms`);
  live.push({ responseId: first.log.servResponseId, graph: "price-check", cost: first.log.estimatedCostUsd, durationMs: first.log.durationMs, verdict: first.output.outcome });

  const servLoop = await exec.run(trustLoopGraph, {
    verdictId: verdictId,
    itemId: rice.item.id,
    areaId: rice.area.id,
    price: anchorQuote,
    currency: rice.area.currency,
    unit: anchor.unit,
    itemName: anchor.itemName,
    deviceHash: deviceHash("graphs-e2e-serv"),
    demo: false,
    source: "typed" as const,
    observations: [],
    refs: seed.officialRefs,
    areas: seed.areas,
    now: asOf.toISOString(),
  });
  if (servLoop.log.executor !== "serv") throw new Error(`SERV trust loop fell back: ${servLoop.log.error ?? "unknown"}`);
  say(`  ${servLoop.log.servResponseId ?? servLoop.log.id}  score ${servLoop.output.score}  trust ${servLoop.output.trustBefore} -> ${servLoop.output.trustAfter}  cost ${servLoop.log.estimatedCostUsd ?? "n/a"}`);
  live.push({ responseId: servLoop.log.servResponseId, graph: "trust-loop", cost: servLoop.log.estimatedCostUsd, durationMs: servLoop.log.durationMs, score: servLoop.output.score, trustBefore: servLoop.output.trustBefore, trustAfter: servLoop.output.trustAfter });
}
report.serv = live;

report.finishedAt = new Date().toISOString();
report.log = lines;
mkdirSync("reports", { recursive: true });
writeFileSync("reports/graphs-e2e.json", JSON.stringify(report, null, 2));
say("Wrote reports/graphs-e2e.json");
