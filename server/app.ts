import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { randomUUID } from "node:crypto";
import { confidenceReason } from "../shared/confidence.js";
import { codeVerdict, deviceHash } from "../shared/engine.js";
import {
  areaFromId,
  countryArea,
  countryName,
  CURRENCY_BY_COUNTRY,
  itemName as itemNameFor,
  itemUnit,
  localeFor,
  resolveArea,
  resolveItem,
  unitOptions,
  unitSystem,
} from "../shared/geo.js";
import { runBenchmark, type BenchmarkReport } from "../shared/benchmark.js";
import { parsePriceFromText } from "../shared/ocr.js";
import type { Item, Observation, ReppoRecord, StoredVerdict } from "../shared/types.js";
import { DEMO_DEFAULT, hasReppo, hasServ, hasTelegram, reppoDailyCap, telegramWebhookSecret } from "./env.js";
import { isTerminal, refreshEval, syncEvals } from "./reppo.js";
import { demoObservations, getBenchmark, getSeed, getStore, loadDemoEvals } from "./store.js";
import { GraphExecutionError, GraphInputError, plainPrice, runPriceCheck, runTrustLoop } from "./graphs/index.js";

const app = new Hono();
app.use("/api/*", cors());

const MAX_QUOTE = 100_000_000;

function wantDemo(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return DEMO_DEFAULT;
}

function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Small per-instance rate limit so a public deploy cannot burn SERV or Reppo
// credits from one client. Serverless instances each keep their own window.
const hits = new Map<string, number[]>();
function rateLimited(c: Context, bucket: string, deviceId: string | undefined, limit: number, windowMs: number): boolean {
  const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
  const key = `${bucket}:${ip}:${deviceId ?? ""}`;
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > limit;
}

async function observationsFor(demo: boolean, itemId?: string): Promise<Observation[]> {
  const store = await getStore();
  const stored = await store.listObservations(itemId ? { itemId } : undefined);
  const live = stored.filter((o) => demo || o.tag !== "demo");
  const seeded = demo ? demoObservations().filter((o) => !itemId || o.itemId === itemId) : [];
  return [...seeded, ...live];
}

let benchCache: BenchmarkReport | null = null;
function benchmarkReport(): BenchmarkReport {
  if (!benchCache) {
    const seed = getSeed();
    benchCache = runBenchmark(getBenchmark(), seed.items, seed.areas, seed.officialRefs);
  }
  return benchCache;
}

app.get("/api/health", async (c) => {
  let store: { kind: string; durable: boolean; migrations: string[] } | { error: string };
  try {
    const s = await getStore();
    store = { kind: s.kind, durable: s.durable, migrations: await s.appliedMigrations() };
  } catch {
    store = { error: "Store is unavailable." };
  }
  return c.json({
    status: "error" in store ? "degraded" : "ok",
    service: "fair-price",
    store,
    configured: { serv: hasServ(), reppo: hasReppo(), telegram: hasTelegram() },
  });
});

app.get("/api/catalog", (c) => {
  const seed = getSeed();
  const seeded = new Set(seed.countries.map((x) => x.code));
  const countries = Object.keys(CURRENCY_BY_COUNTRY)
    .map((code) => ({
      code,
      name: countryName(code),
      currency: CURRENCY_BY_COUNTRY[code],
      locale: localeFor(code),
      units: unitSystem(code),
      seeded: seeded.has(code),
      unitOptions: unitOptions(code),
    }))
    .sort((a, b) => Number(b.seeded) - Number(a.seeded) || a.name.localeCompare(b.name));
  return c.json({
    disclaimer: seed.disclaimer,
    countries,
    // Each item lists the countries where it has a cited figure, so the form can suggest local items first.
    items: seed.items.map((i) => ({
      ...i,
      countries: [
        ...new Set(
          seed.officialRefs.filter((r) => r.itemId === i.id).map((r) => areaFromId(seed.areas, r.areaId)?.country).filter(Boolean),
        ),
      ],
    })),
    areas: seed.areas,
  });
});

app.post("/api/check", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    itemId?: string;
    /** Free-text item, used when itemId is not a catalog id. */
    itemText?: string;
    unit?: string;
    areaId?: string;
    /** ISO 3166-1 alpha-2 country, with an optional free-text city or region. */
    country?: string;
    place?: string;
    quote?: number;
    deviceId?: string;
    demo?: boolean | string;
    source?: "typed" | "photo-confirmed" | "telegram";
    /** Text the browser read off a price tag. Optional; forwarded to the price-check graph. */
    priceTagPhotoText?: string;
  };
  if (rateLimited(c, "check", body.deviceId, 30, 10 * 60_000)) {
    return c.json({ error: "Too many checks in a short time. Try again in a few minutes." }, 429);
  }
  const seed = getSeed();
  const area = resolveArea(seed.areas, { areaId: body.areaId, country: body.country, place: body.place });
  const item = area ? resolveItem(seed.items, { itemId: body.itemId, text: body.itemText, unit: body.unit, country: area.country }) : undefined;
  const quote = Number(body.quote);
  if (!item || !area || !Number.isFinite(quote) || quote <= 0 || quote > MAX_QUOTE) {
    return c.json({ error: "Choose a country, say what you are buying, and enter a price greater than zero." }, 400);
  }
  const shownName = itemNameFor(item, area.country);
  const unit = itemUnit(item, area.country);
  const demo = wantDemo(body.demo);
  const asOf = new Date();
  const observations = await observationsFor(demo, item.id);
  const graphInput = {
    quote,
    currency: area.currency,
    item,
    area,
    itemName: shownName,
    unit,
    demo,
    observations,
    refs: seed.officialRefs,
    areas: seed.areas,
    asOf: asOf.toISOString(),
    photoText: typeof body.priceTagPhotoText === "string" ? body.priceTagPhotoText.replace(/\s+/g, " ").trim().slice(0, 500) || null : null,
  };
  // Graph 1. If the executor throws, runPriceCheck serves the plain-code band and rule verdict.
  let result: Awaited<ReturnType<typeof runPriceCheck>>;
  try {
    result = await runPriceCheck(graphInput);
  } catch (err) {
    if (err instanceof GraphInputError) {
      return c.json({ error: "Choose a country, say what you are buying, and enter a price greater than zero." }, 400);
    }
    const plain = plainPrice(graphInput);
    result = {
      ...plain,
      runId: err instanceof GraphExecutionError && err.log ? err.log.id : "run-plain",
      executor: "fallback" as const,
      fallback: true,
      servMs: 0,
    };
  }

  const stored: StoredVerdict = {
    id: `v-${randomUUID()}`,
    itemId: item.id,
    areaId: area.id,
    quote: quote,
    currency: area.currency,
    country: area.country,
    unit,
    itemName: shownName,
    areaName: area.name,
    guess: result.guess,
    code: result.code,
    serv: result.serv,
    servError: result.servError || undefined,
    final: result.final,
    tip: result.tip,
    note: result.note,
    reasons: result.reasons,
    quotes: result.quotes,
    confidence: result.confidence,
    reporterHash: deviceHash(body.deviceId || "anonymous"),
    priceReport: result.confidence === "none",
    graphRunId: result.runId,
    executor: result.executor,
    createdAt: new Date().toISOString(),
    demo,
  };

  if (demo) {
    const pack = fixtureEvalFor(item.id, area.id, quote);
    if (pack) {
      stored.reppoEvalId = pack.evalId;
      stored.reppoStatus = pack.status;
      stored.reppoScore = pack.score;
      stored.reppoRoute = pack.route;
      stored.reppoDecision = pack.decision;
      stored.reppoReason = pack.reason ?? null;
    }
  }

  const store = await getStore();
  await store.addVerdict(stored);
  return c.json({
    verdict: publicVerdict(stored, await reppoRecordFor(stored)),
    timing: { servMs: result.servMs },
    graphRunId: result.runId,
  });
});

function fixtureEvalFor(itemId: string, areaId: string, quote: number) {
  return (
    loadDemoEvals().find((e) => {
      if (e.verdictId === "demo-rice-fair") return itemId === "rice-local" && areaId === "NG" && Math.abs(quote - 1905.43) < 2;
      if (e.verdictId === "demo-tomatoes-feedback") return itemId === "tomatoes" && areaId === "NG-KANO" && Math.abs(quote - 1400) < 2;
      return false;
    }) ?? null
  );
}

/** The trust rule Reppo scores drive, shared by the live store and the demo read-out. */
export function trustRule(score: number | null, decision: string | null): "boosted" | "reduced" | "unchanged" {
  if (decision === "reject" || (score != null && score < 60)) return "reduced";
  if (score != null && score >= 85) return "boosted";
  return "unchanged";
}

function cleanReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason.replace(/^(fair|high|low|uncertain)\.\s+/i, "").trim() || null;
}

/** One plain sentence on what a finished Reppo score did to future ranges. */
export function reppoImpact(effect: string | null | undefined, itemName: string, areaName: string, demo: boolean): string | null {
  if (!effect) return null;
  const where = `${areaName} ${itemName.toLowerCase()} ranges`;
  if (demo) {
    if (effect === "boosted") return `On a live check, this score would make the confirmation count 15% more in ${where}. Demo mode changes nothing.`;
    if (effect === "reduced") return `On a live check, this score would halve how much the confirmation counts in ${where}. Demo mode changes nothing.`;
    return `On a live check, this score would keep the confirmation at its normal weight in ${where}. Demo mode changes nothing.`;
  }
  if (effect === "boosted") return `This confirmation now counts 15% more in ${where}.`;
  if (effect === "reduced") return `This confirmation now counts half as much in ${where}, so a weak check cannot drag the range.`;
  return `This confirmation keeps its normal weight in ${where}.`;
}

function reppoSummary(stored: StoredVerdict, rec?: ReppoRecord | null) {
  if (!stored.reppoEvalId) return null;
  const status = stored.reppoStatus ?? null;
  const score = stored.reppoScore ?? null;
  const decision = stored.reppoDecision ?? null;
  const checked = status === "COMPLETED";
  const effect = checked ? (stored.demo ? trustRule(score, decision) : (rec?.trustEffect ?? null)) : null;
  return {
    evalId: stored.reppoEvalId,
    status,
    state: checked ? "checked" : status === "FAILED" ? "failed" : "pending",
    score,
    route: stored.reppoRoute ?? null,
    decision,
    reason: cleanReason(stored.reppoReason),
    confidence: rec?.confidence ?? null,
    rubric: rec?.rubric ?? null,
    latencyMs: rec?.latencyMs ?? null,
    trustEffect: effect,
    trustBefore: stored.demo ? null : (rec?.trustBefore ?? null),
    trustAfter: stored.demo ? null : (rec?.trustAfter ?? null),
    impact: checked ? reppoImpact(effect, stored.itemName ?? stored.itemId, stored.areaName ?? stored.areaId, stored.demo) : null,
    submittedAt: rec?.createdAt ?? null,
  };
}

async function reppoRecordFor(stored: StoredVerdict): Promise<ReppoRecord | null> {
  if (!stored.reppoEvalId) return null;
  if (stored.demo) return loadDemoEvals().find((e) => e.evalId === stored.reppoEvalId) ?? null;
  const store = await getStore();
  return (await store.getReppo(stored.reppoEvalId)) ?? null;
}

function publicVerdict(stored: StoredVerdict, rec?: ReppoRecord | null) {
  const seed = getSeed();
  const country = stored.country ?? "NG";
  const item = resolveItem(seed.items, { itemId: stored.itemId });
  const area = areaFromId(seed.areas, stored.areaId);
  return {
    id: stored.id,
    itemId: stored.itemId,
    itemName: stored.itemName ?? (item ? itemNameFor(item, country) : stored.itemId),
    custom: Boolean(item?.custom),
    areaId: stored.areaId,
    areaName: stored.areaName ?? area?.name ?? stored.areaId,
    country,
    countryName: countryName(country),
    currency: stored.currency ?? "NGN",
    locale: localeFor(country),
    quote: stored.quote,
    unit: stored.unit,
    guess: stored.guess ?? null,
    label: stored.final,
    mid: stored.code.range.mid,
    low: stored.code.range.low,
    high: stored.code.range.high,
    fallback: stored.code.range.fallback,
    sampleSize: stored.code.range.sampleSize,
    officialCount: stored.code.range.officialCount,
    observationCount: stored.code.range.observationCount,
    thin: stored.code.range.thin,
    reasons: stored.reasons,
    quotes: stored.quotes,
    tip: stored.tip,
    note: stored.note ?? null,
    confidence: stored.confidence,
    confidenceReason: confidenceReason(stored.confidence, stored.code.range.comparables ?? stored.code.range.sampleSize, {
      widened: stored.code.range.widened,
    }),
    comparables: stored.code.range.comparables ?? stored.code.range.sampleSize,
    graphRunId: stored.graphRunId ?? null,
    executor: stored.executor ?? null,
    servAvailable: Boolean(stored.serv),
    servError: stored.servError ?? null,
    demo: stored.demo,
    reppo: reppoSummary(stored, rec),
    createdAt: stored.createdAt,
  };
}

app.get("/api/verdict/:id", async (c) => {
  const store = await getStore();
  let stored = await store.getVerdict(c.req.param("id"));
  if (!stored) return c.json({ error: "That check was not found." }, 404);
  // Lazy poll: serverless functions cannot keep a background loop, so each read
  // of a pending eval refreshes it from Reppo at most every few seconds.
  if (stored.reppoEvalId && !stored.demo && !isTerminal(stored.reppoStatus) && hasReppo()) {
    try {
      await refreshEval(stored.reppoEvalId);
      stored = (await store.getVerdict(stored.id)) ?? stored;
    } catch {
      // Keep the last known status; the next read will try again.
    }
  }
  return c.json({ verdict: publicVerdict(stored, await reppoRecordFor(stored)) });
});

/** Shown when the trust graph rejects a confirmation that vouches for the confirmer's own earlier price report. */
export const SELF_VOUCH_MESSAGE =
  "The trust graph did not count this: it vouches for a price report from the same device. A price report counts when someone else confirms it.";

export const SERV_REJECT_MESSAGE =
  "The trust graph did not count this confirmation. It holds back duplicates, incomplete records, and prices far from the usual range.";

/**
 * True only when this confirmation vouches for a price report the same device submitted earlier: the check found no
 * prices (the "Report a price" path), the same device ran it, and that device already has an earlier confirmation on
 * this same check. A first confirmation of a price report, and any purchase check confirmation, is false.
 */
async function vouchesForOwnReport(stored: StoredVerdict, hash: string, demo: boolean): Promise<boolean> {
  if (!stored.priceReport || !stored.reporterHash || stored.reporterHash !== hash) return false;
  const earlier = (await observationsFor(demo, stored.itemId)).some((o) => o.verdictId === stored.id && o.deviceHash === hash);
  return earlier;
}

app.post("/api/feedback", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    verdictId?: string;
    kind?: "paid" | "fair" | "not-fair";
    paid?: number;
    deviceId?: string;
    demo?: boolean | string;
  };
  if (rateLimited(c, "feedback", body.deviceId, 20, 10 * 60_000)) {
    return c.json({ error: "Too many confirmations in a short time. Try again later." }, 429);
  }
  const store = await getStore();
  const stored = body.verdictId ? await store.getVerdict(body.verdictId) : undefined;
  if (!stored) return c.json({ error: "That check was not found." }, 404);
  if (body.kind !== "paid" && body.kind !== "fair" && body.kind !== "not-fair") {
    return c.json({ error: "Choose a feedback type." }, 400);
  }
  const paid = body.kind === "paid" ? Number(body.paid ?? stored.quote) : undefined;
  if (paid !== undefined && (!Number.isFinite(paid) || paid <= 0 || paid > MAX_QUOTE)) {
    return c.json({ error: "Enter the amount you paid, in the local currency." }, 400);
  }
  const seed = getSeed();
  const hash = deviceHash(body.deviceId || "anonymous");
  const demo = stored.demo || wantDemo(body.demo);
  const currency = stored.currency ?? "NGN";
  const feedback = await store.addFeedback({ verdictId: stored.id, kind: body.kind, paid, currency, deviceHash: hash });

  let observation: Observation | null = null;
  let reppo: { state: string; message?: string } | null = null;
  let graphRunId: string | undefined;
  let gateReason: string | null = null;
  let loopExecutor: string | null = null;
  if (paid !== undefined) {
    // Graph 2. A thrown executor still saves the confirmation through the plain gate.
    const loop = await runTrustLoop({
      verdictId: stored.id,
      itemId: stored.itemId,
      areaId: stored.areaId,
      price: paid,
      currency,
      unit: stored.unit,
      itemName: stored.itemName,
      deviceHash: hash,
      reporterHash: stored.reporterHash ?? null,
      // A purchase check confirmation counts even from the device that ran the check. Only a confirmation that
      // vouches for a price report the same device made itself (the "Report a price" path, no prices found) is rejected.
      vouchesForOwnReport: await vouchesForOwnReport(stored, hash, demo),
      demo,
      source: "typed",
      observations: (await observationsFor(demo, stored.itemId)).filter((o) => (o.currency ?? currency) === currency),
      refs: seed.officialRefs,
      areas: seed.areas,
      now: new Date().toISOString(),
    });
    observation = loop.observation;
    reppo = loop.reppo;
    graphRunId = loop.runId;
    gateReason = loop.gateReason;
    loopExecutor = loop.executor;
  }

  return c.json({
    ok: true,
    feedbackId: feedback.id,
    observation: observation ? { id: observation.id, status: observation.status, reason: gateReason ?? observation.note ?? null } : null,
    reppo,
    graphRunId,
    executor: loopExecutor,
    message: gateReason === "self_confirmation" ? SELF_VOUCH_MESSAGE : gateReason === "serv-rejected" ? SERV_REJECT_MESSAGE : null,
  });
});

app.get("/api/board", async (c) => {
  const seed = getSeed();
  const country = (c.req.query("country") || "").toUpperCase() || areaFromId(seed.areas, c.req.query("areaId") || "NG")?.country || "NG";
  const area =
    (c.req.query("areaId") ? areaFromId(seed.areas, c.req.query("areaId")!) : undefined) ?? countryArea(seed.areas, country);
  if (!area || area.country !== country) return c.json({ error: "Unknown area." }, 404);
  const demo = wantDemo(c.req.query("demo"));
  const asOf = new Date();
  const obs = (await observationsFor(demo)).filter((o) => (o.currency ?? "NGN") === area.currency);
  // Catalog items with any data in this country, plus free-text items people confirmed here.
  const countryAreaIds = new Set(seed.areas.filter((a) => a.country === country).map((a) => a.id));
  const inCountry = (id: string) => countryAreaIds.has(id) || id === country || id.startsWith(`${country}:`);
  const catalog = seed.items.filter(
    (i) => seed.officialRefs.some((r) => r.itemId === i.id && inCountry(r.areaId)) || obs.some((o) => o.itemId === i.id && inCountry(o.areaId)),
  );
  const customIds = [...new Set(obs.filter((o) => o.itemId.startsWith("x-") && inCountry(o.areaId)).map((o) => o.itemId))];
  const custom: Item[] = customIds.map((id) => {
    const named = obs.find((o) => o.itemId === id && o.itemName);
    const base = resolveItem(seed.items, { itemId: id })!;
    return { ...base, name: named?.itemName ?? base.name, unit: named?.unit ?? base.unit };
  });
  const rows = [...catalog, ...custom].map((item) => {
    const v = codeVerdict(item, area, 0, seed.officialRefs, obs, seed.areas, asOf, { includeDemo: demo });
    return {
      itemId: item.id,
      itemName: itemNameFor(item, country),
      unit: itemUnit(item, country),
      category: item.category,
      mid: v.range.mid,
      low: v.range.low,
      high: v.range.high,
      fallback: v.range.fallback,
      officialCount: v.range.officialCount,
      observationCount: v.range.observationCount,
      sampleSize: v.range.sampleSize,
    };
  });
  return c.json({
    area: { id: area.id, name: area.name, kind: area.kind, country, currency: area.currency, locale: localeFor(country) },
    areas: seed.areas.filter((a) => a.country === country),
    countries: seed.countries,
    rows,
  });
});

app.get("/api/metrics", async (c) => {
  const demo = wantDemo(c.req.query("demo"));
  if (hasReppo()) await syncEvals({ limit: 4, budgetMs: 4_000 }).catch(() => undefined);
  const store = await getStore();
  const bench = benchmarkReport();
  const demoEvals = demo ? loadDemoEvals() : [];
  const live = await store.listReppo();
  const all: Array<ReppoRecord & { source: "demo" | "live" }> = [
    ...live.map((r) => ({ ...r, source: "live" as const })),
    ...demoEvals.filter((d) => !live.some((l) => l.evalId === d.evalId)).map((r) => ({ ...r, source: "demo" as const })),
  ];
  const completed = all.filter((r) => r.status === "COMPLETED" && r.score != null);
  const feedback = await store.listFeedback();
  const liveObs = (await store.listObservations()).filter((o) => o.tag !== "demo");
  return c.json({
    generatedAt: new Date().toISOString(),
    demo,
    benchmark: {
      version: bench.version,
      asOf: bench.asOf,
      totalCases: bench.totalCases,
      splits: bench.splits,
      byCategory: bench.byCategory,
      byCountry: bench.byCountry,
      feedback: bench.feedback,
      labelRule: bench.labelRule,
      method: bench.method,
      sources: bench.sources,
      results: bench.results.map((r) => ({
        id: r.id,
        itemId: r.itemId,
        areaId: r.areaId,
        country: r.country,
        currency: r.currency,
        category: r.category,
        split: r.split,
        quote: r.quote,
        expected: r.expected,
        seedOnly: r.seedOnly.label,
        afterFeedback: r.afterFeedback.label,
      })),
    },
    reppo: {
      completed: completed.length,
      medianScore: median(completed.map((r) => r.score as number)),
      dailyCap: reppoDailyCap(),
      trustEffects: {
        boosted: live.filter((r) => r.trustEffect === "boosted").length,
        reduced: live.filter((r) => r.trustEffect === "reduced").length,
        unchanged: live.filter((r) => r.trustEffect === "unchanged").length,
      },
      evals: all.map((e) => ({
        evalId: e.evalId,
        status: e.status,
        score: e.score,
        decision: e.decision,
        route: e.route,
        reason: cleanReason(e.reason),
        creditsCharged: e.creditsCharged,
        latencyMs: e.latencyMs ?? null,
        trustEffect: e.trustEffect ?? null,
        createdAt: e.createdAt,
        source: e.source,
      })),
    },
    live: {
      checks: await store.countVerdicts(),
      paidConfirms: feedback.filter((f) => f.kind === "paid").length,
      acceptedConfirms: liveObs.filter((o) => o.status === "accepted").length,
      quarantined: liveObs.filter((o) => o.status === "quarantine").length,
      rejected: liveObs.filter((o) => o.status === "rejected").length,
    },
    graphRuns: await store.listGraphRuns(12),
  });
});

// Public Reppo feed: every live eval, what it scored, and what it changed.
// No device hashes, no raw evidence packs, only the item, place and amounts.
// One graph run by id, for the "Checked by SERV graph" link on a result card.
app.get("/api/graph-run/:id", async (c) => {
  const run = await (await getStore()).getGraphRun(c.req.param("id"));
  if (!run) return c.json({ error: "That graph run was not found." }, 404);
  return c.json({ run });
});

app.get("/api/reppo/feed", async (c) => {
  if (hasReppo() && c.req.query("sync") !== "0") await syncEvals({ limit: 4, budgetMs: 4_000 }).catch(() => undefined);
  const store = await getStore();
  const seed = getSeed();
  const evals = await store.listReppo();
  const obs = (await store.listObservations()).filter((o) => o.tag !== "demo");
  const asOf = new Date();
  const items = [];
  for (const r of evals.slice(0, 40)) {
    const v = r.verdictId ? await store.getVerdict(r.verdictId) : undefined;
    const ob = obs.find((o) => o.verdictId && o.verdictId === r.verdictId);
    let range: { before: number | null; after: number | null } | null = null;
    if (v && ob && r.trustBefore != null && r.trustAfter != null) {
      const item = resolveItem(seed.items, { itemId: v.itemId });
      const area = areaFromId(seed.areas, v.areaId);
      if (item && area) {
        const same = obs.filter((o) => o.itemId === v.itemId && (o.currency ?? "NGN") === (v.currency ?? "NGN"));
        const now = codeVerdict(item, area, v.quote, seed.officialRefs, same, seed.areas, asOf, { includeDemo: false });
        const without = codeVerdict(
          item,
          area,
          v.quote,
          seed.officialRefs,
          same.map((o) => (o.id === ob.id ? { ...o, trust: r.trustBefore as number } : o)),
          seed.areas,
          asOf,
          { includeDemo: false },
        );
        range = { before: without.range.mid, after: now.range.mid };
      }
    }
    items.push({
      evalId: r.evalId,
      status: r.status,
      score: r.score,
      decision: r.decision,
      route: r.route,
      confidence: r.confidence ?? null,
      rubric: r.rubric ?? null,
      reason: cleanReason(r.reason),
      latencyMs: r.latencyMs ?? null,
      creditsCharged: r.creditsCharged,
      trustEffect: r.trustEffect ?? null,
      trustBefore: r.trustBefore ?? null,
      trustAfter: r.trustAfter ?? null,
      createdAt: r.createdAt,
      completedAt: r.completedAt ?? null,
      check: v
        ? {
            itemName: v.itemName ?? v.itemId,
            areaName: v.areaName ?? v.areaId,
            country: v.country ?? "NG",
            countryName: countryName(v.country ?? "NG"),
            currency: v.currency ?? "NGN",
            locale: localeFor(v.country ?? "NG"),
            quote: v.quote,
            paid: ob?.price ?? null,
            label: v.final,
            observationStatus: ob?.status ?? null,
          }
        : null,
      midBefore: range?.before ?? null,
      midAfter: range?.after ?? null,
      impact:
        r.status === "COMPLETED" && v
          ? reppoImpact(r.trustEffect ?? null, v.itemName ?? v.itemId, v.areaName ?? v.areaId, false)
          : null,
    });
  }
  const done = items.filter((e) => e.status === "COMPLETED" && e.score != null);
  const scores = done.map((e) => e.score as number);
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  return c.json({
    generatedAt: asOf.toISOString(),
    rule: { boostAt: 85, boostBy: 0.15, cutBelow: 60, cutTo: 0.5, cutOnReject: true },
    totals: {
      submitted: items.length,
      completed: done.length,
      pending: items.filter((e) => !isTerminal(e.status)).length,
      failed: items.filter((e) => e.status === "FAILED").length,
      accepted: done.filter((e) => e.decision === "accept").length,
      rejected: done.filter((e) => e.decision === "reject").length,
      averageScore: avg == null ? null : Math.round(avg * 10) / 10,
      medianScore: median(scores),
      bestScore: scores.length ? Math.max(...scores) : null,
      boosted: done.filter((e) => e.trustEffect === "boosted").length,
      unchanged: done.filter((e) => e.trustEffect === "unchanged").length,
      reduced: done.filter((e) => e.trustEffect === "reduced").length,
      routes: {
        ship: done.filter((e) => e.route === "ship").length,
        review: done.filter((e) => e.route === "review").length,
        block: done.filter((e) => e.route === "block").length,
      },
      creditsCharged: done.reduce((a, e) => a + (e.creditsCharged ?? 0), 0),
      countries: [...new Set(done.map((e) => e.check?.country).filter(Boolean))].length,
    },
    evals: items,
    graphRuns: await store.listGraphRuns(12),
  });
});

// Daily cron (and safe to call any time): reading Reppo results costs no credits.
app.get("/api/cron/reppo-sync", async (c) => {
  if (!hasReppo()) return c.json({ ok: false, reason: "Reppo is not configured." });
  if (rateLimited(c, "sync", undefined, 6, 60_000)) return c.json({ error: "Too many syncs." }, 429);
  const result = await syncEvals({ limit: 12, budgetMs: 8_000 });
  return c.json({ ok: true, ...result });
});

app.get("/api/reppo/:id", async (c) => {
  const id = c.req.param("id");
  const store = await getStore();
  const stored = await store.getReppo(id);
  if (stored) return c.json({ eval: { ...stored, reason: cleanReason(stored.reason) }, source: "live" });
  const demo = loadDemoEvals().find((e) => e.evalId === id);
  if (demo) return c.json({ eval: demo, source: "demo" });
  return c.json({ error: "Eval was not found." }, 404);
});

app.post("/api/ocr-hint", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { text?: string; currency?: string };
  const text = String(body.text ?? "").slice(0, 5000);
  const currency = /^[A-Z]{3}$/.test(String(body.currency ?? "")) ? String(body.currency) : "NGN";
  return c.json({ hint: parsePriceFromText(text, currency) });
});

app.post("/api/telegram", async (c) => {
  const secret = telegramWebhookSecret();
  if (secret && c.req.header("x-telegram-bot-api-secret-token") !== secret) {
    return c.json({ ok: false }, 401);
  }
  const update = await c.req.json().catch(() => null);
  if (!update) return c.json({ ok: false }, 400);
  const { handleTelegramUpdate } = await import("./telegram.js");
  try {
    await handleTelegramUpdate(update);
  } catch {
    // Always 200 so Telegram does not retry a poison update forever.
  }
  return c.json({ ok: true });
});

app.onError((_err, c) => c.json({ error: "Something went wrong on our side. Try again." }, 500));

export default app;
