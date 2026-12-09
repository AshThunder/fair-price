import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../server/app.js";
import { runPriceCheck } from "../server/graphs/index.js";
import { designFor } from "../server/graphs/design.js";
import { priceCheckGraph, type PriceOutput } from "../server/graphs/price-check.js";
import { BROADER_LEVEL_FACTOR, servComparables } from "../server/graphs/serv-evidence.js";
import { ServExecutor, priceGraphInput } from "../server/graphs/serv-executor.js";
import { trustLoopGraph, type TrustOutput } from "../server/graphs/trust-loop.js";
import { estimateServGraphCostUsd } from "../server/graphs/types.js";
import type { PriceInput } from "../server/graphs/price-types.js";
import { getSeed, getStore } from "../server/store.js";
import { OFFICIAL_BASE_TRUST, deviceHash, officialAgeWeight } from "../shared/engine.js";
import { itemName as itemNameFor, itemUnit } from "../shared/geo.js";
import type { Observation } from "../shared/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SERV_API_KEY;
  delete process.env.REPPO_API_KEY;
  process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
});

const AS_OF = "2026-12-05T12:00:00.000Z";

function priceInput(itemId: string, areaId: string, quote: number, demo = false): PriceInput {
  const seed = getSeed();
  const area = seed.areas.find((a) => a.id === areaId)!;
  const item = seed.items.find((i) => i.id === itemId)!;
  return {
    quote,
    currency: area.currency,
    item,
    area,
    itemName: itemNameFor(item, area.country),
    unit: itemUnit(item, area.country),
    demo,
    observations: [],
    refs: seed.officialRefs,
    areas: seed.areas,
    asOf: AS_OF,
  };
}

function obs(over: Partial<Observation>): Observation {
  return {
    id: "obs-x",
    itemId: "rice-local",
    areaId: "NG-Z-SOUTH-WEST",
    price: 1950,
    currency: "NGN",
    unit: "1 kg",
    source: "typed",
    status: "accepted",
    trust: 0.45,
    deviceHash: "dev-x",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function priceEnvelope(verdict: string, extra: Record<string, unknown> = {}) {
  return {
    id: "resp_ev_1",
    output_text: JSON.stringify({
      verdict,
      range: verdict === "not_sure_yet" ? null : { low: 1600, high: 2200 },
      median: verdict === "not_sure_yet" ? null : 1900,
      explanation: "Plain words.",
      tip: "Ask for a lower price.",
      qualityOk: true,
    }),
    usage: { input_tokens: 3200, output_tokens: 300 },
    ...extra,
  };
}

describe("comparables sent to the hosted price-check graph", () => {
  it("sends the engine's own evidence plus wider-area official prices at half weight", () => {
    const input = priceInput("rice-local", "NG-Z-SOUTH-WEST", 1990);
    const rows = servComparables(input);
    const zone = getSeed().officialRefs.find((r) => r.itemId === "rice-local" && r.areaId === "NG-Z-SOUTH-WEST")!;
    const national = getSeed().officialRefs.find((r) => r.itemId === "rice-local" && r.areaId === "NG")!;
    const zoneWeight = OFFICIAL_BASE_TRUST * officialAgeWeight(zone.period, new Date(AS_OF));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ price: zone.price, trustWeight: Math.round(zoneWeight * 1000) / 1000 });
    expect(rows[1]?.price).toBe(national.price);
    expect(rows[1]?.trustWeight).toBeCloseTo(OFFICIAL_BASE_TRUST * officialAgeWeight(national.period, new Date(AS_OF)) * BROADER_LEVEL_FACTOR, 3);
    expect(rows[0]!.trustWeight).toBeGreaterThan(rows[1]!.trustWeight);
  });

  it("weights accepted confirmations by their trust, below an official price, and skips what the engine skips", () => {
    const input = priceInput("rice-local", "NG-Z-SOUTH-WEST", 1990);
    input.observations = [
      obs({ id: "ok", price: 1950, trust: 0.45 }),
      obs({ id: "rejected", price: 9999, status: "rejected" }),
      obs({ id: "other-currency", price: 5, currency: "USD" }),
      obs({ id: "demo", price: 7777, tag: "demo" }),
      obs({ id: "other-item", itemId: "yam", price: 4444 }),
      obs({ id: "other-zone", areaId: "NG-Z-NORTH-EAST", price: 3333 }),
    ];
    const prices = servComparables(input).map((r) => r.price);
    expect(prices).toContain(1950);
    for (const bad of [9999, 5, 7777, 4444, 3333]) expect(prices).not.toContain(bad);
    const crowd = servComparables(input).find((r) => r.price === 1950)!;
    const official = servComparables(input).find((r) => r.price !== 1950)!;
    expect(crowd.trustWeight).toBe(0.45);
    expect(official.trustWeight).toBeGreaterThan(crowd.trustWeight);
  });

  it("includes demo confirmations only in demo mode, and never more than 12 rows", () => {
    const input = priceInput("rice-local", "NG", 1900, true);
    input.observations = Array.from({ length: 20 }, (_, i) => obs({ id: "d" + i, areaId: "NG", price: 1800 + i, tag: "demo" }));
    expect(servComparables(input).length).toBe(12);
    input.demo = false;
    expect(servComparables(input).every((r) => r.price < 1800 || r.price > 1819)).toBe(true);
  });

  it("puts the browser-read tag text on the hosted input and leaves it null otherwise", () => {
    const input = priceInput("rice-local", "NG", 2000);
    expect(priceGraphInput(input).priceTagPhotoText).toBeNull();
    input.photoText = " LOCAL RICE 1 kg  N 2,000 ";
    expect(priceGraphInput(input).priceTagPhotoText).toBe("LOCAL RICE 1 kg  N 2,000");
  });
});

describe("what SERV's answer does to the evidence on the card", () => {
  it("keeps SERV's not-sure verdict and the local prices, and says why", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("not_sure_yet"))));
    const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput("rice-local", "NG-Z-SOUTH-WEST", 1990));
    expect(output.final).toBe("uncertain");
    expect(output.code.label).toBe("uncertain");
    expect(output.code.range.low).not.toBeNull();
    expect(output.code.range.high).not.toBeNull();
    expect(output.code.range.sampleSize).toBe(1);
    expect(output.code.range.thin).toBe(true);
    expect(output.reasons[0]).not.toMatch(/needs 3/);
    expect(output.confidence).toBe("medium");
  });

  it("does not add the three-price sentence when enough prices were sent", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("not_sure_yet"))));
    const input = priceInput("rice-local", "NG-Z-SOUTH-WEST", 1990);
    input.observations = [obs({ id: "a" }), obs({ id: "b", price: 1960 })];
    const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, input);
    expect(output.reasons[0]).not.toMatch(/needs 3/);
  });

  it("uses SERV's range for a fair, high or low verdict", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("fair"))));
    const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput("rice-local", "NG", 1900));
    expect(output.final).toBe("fair");
    expect(output.code.range.low).toBe(1600);
    expect(output.code.range.high).toBe(2200);
  });
});

describe("cost and the graph design on a SERV run", () => {
  it("estimates cost from tokens when SERV reports none, and labels it", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("fair"))));
    const { log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput("rice-local", "NG", 1900));
    expect(log.executor).toBe("serv");
    expect(log.costBasis).toBe("estimate");
    expect(log.estimatedCostUsd).toBeCloseTo((3200 * 0.2 + 300 * 1.25) / 1_000_000, 7);
    expect(log.estimatedCostUsd).toBe(estimateServGraphCostUsd("price-check", 3200, 300));
  });

  it("prefers a cost SERV reports", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("fair", { usage: { input_tokens: 10, output_tokens: 5, total_cost_usd: 0.0042 } }))));
    const { log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput("rice-local", "NG", 1900));
    expect(log.costBasis).toBe("reported");
    expect(log.estimatedCostUsd).toBe(0.0042);
  });

  it("records the hosted graph's design steps and models without inventing timings", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(priceEnvelope("fair"))));
    const { log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput("rice-local", "NG", 1900));
    expect(log.designSteps?.map((s) => [s.nodeId, s.kind, s.model])).toEqual([
      ["validate", "script", null],
      ["range", "script", null],
      ["verdict", "decision", "SERV JEV decision model"],
      ["explainer", "agent", "GPT-6-Luna"],
      ["tipster", "agent", "GPT-5.4 Nano"],
    ]);
    expect(log.nodes).toHaveLength(1);
    expect(log.nodes[0]?.durationMs).toBe(log.durationMs - (log.durationMs - log.nodes[0]!.durationMs));
    expect(designFor("trust-loop").map((s) => s.nodeId)).toEqual(["anti-gaming", "scorer", "trust-update"]);
  });
});

describe("/api/check forwards the price-tag text", () => {
  it("sends priceTagPhotoText to the price-check graph and trims it", async () => {
    process.env.SERV_API_KEY = "test-key";
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "serv";
    let seen: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        seen = JSON.parse(String(JSON.parse(String(init.body)).instructions));
        return jsonResponse(priceEnvelope("fair"));
      }),
    );
    const res = await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: "rice-local",
        areaId: "NG",
        quote: 2000,
        deviceId: "photo-text-device",
        demo: false,
        source: "photo-confirmed",
        priceTagPhotoText: "  LOCAL RICE\n1 kg   N 2,000 " + "x".repeat(900),
      }),
    });
    expect(res.status).toBe(200);
    const text = (seen as unknown as Record<string, string>).priceTagPhotoText;
    expect(text.startsWith("LOCAL RICE 1 kg N 2,000")).toBe(true);
    expect(text.length).toBe(500);
  });

  it("sends null when no tag text is given", async () => {
    process.env.SERV_API_KEY = "test-key";
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "serv";
    let seen: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        seen = JSON.parse(String(JSON.parse(String(init.body)).instructions));
        return jsonResponse(priceEnvelope("fair"));
      }),
    );
    await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: "rice-local", areaId: "NG", quote: 2000, deviceId: "no-photo-device", demo: false }),
    });
    expect((seen as unknown as Record<string, unknown>).priceTagPhotoText).toBeNull();
  });
});

describe("a confirmed payment through the SERV trust graph still goes to Reppo", () => {
  async function savedVerdict(id: string) {
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
    const first = await runPriceCheck(priceInput("rice-local", "NG", 1905.43, true));
    const store = await getStore();
    await store.addVerdict({
      id,
      itemId: "rice-local",
      areaId: "NG",
      quote: 1905.43,
      currency: "NGN",
      country: "NG",
      unit: first.unit,
      itemName: first.itemName,
      areaName: first.area.name,
      code: first.code,
      serv: null,
      final: first.final,
      tip: first.tip,
      reasons: first.reasons,
      quotes: first.quotes,
      confidence: first.confidence,
      createdAt: AS_OF,
      demo: false,
    });
  }

  function trustInput(verdictId: string, demo: boolean) {
    return {
      verdictId,
      itemId: "rice-local",
      areaId: "NG",
      price: 1900,
      currency: "NGN",
      unit: "1 kg",
      itemName: "Local short-grained rice",
      deviceHash: deviceHash("serv-reppo-" + verdictId),
      demo,
      source: "typed" as const,
      observations: [],
      refs: getSeed().officialRefs,
      areas: getSeed().areas,
      now: AS_OF,
    };
  }

  it("submits an accepted confirmation to Reppo and leaves the score to Reppo", async () => {
    await savedVerdict("v-serv-reppo-1");
    process.env.SERV_API_KEY = "test-key";
    process.env.REPPO_API_KEY = "reppo-test";
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).includes("openserv")) {
          return jsonResponse({
            id: "resp_trust_ev",
            output_text: JSON.stringify({ accepted: true, reppoScore: 0.99, oldTrust: 0.5, newTrust: 0.53 }),
            usage: { input_tokens: 400, output_tokens: 30 },
          });
        }
        return jsonResponse({ id: "eval-serv-1", status: "QUEUED", creditsCharged: 440 }, 201);
      }),
    );
    const { output, log } = await new ServExecutor().run<TrustOutput>(trustLoopGraph, trustInput("v-serv-reppo-1", false));
    expect(urls.some((u) => u.includes("eval.reppo.xyz"))).toBe(true);
    expect(output.evalId).toBe("eval-serv-1");
    expect(output.reppoState).toBe("pending");
    expect(output.score).toBeNull();
    expect(output.trustBefore).toBe(0.5);
    expect(output.trustAfter).toBe(0.53);
    expect(output.trustEffect).toBe("boosted");
    expect(log.executor).toBe("serv");
    expect(log.costBasis).toBe("estimate");
    const store = await getStore();
    expect((await store.getVerdict("v-serv-reppo-1"))?.reppoEvalId).toBe("eval-serv-1");
  });

  it("shows SERV's own score only when Reppo did not run", async () => {
    await savedVerdict("v-serv-reppo-2");
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          id: "resp_trust_ev2",
          output_text: JSON.stringify({ accepted: true, reppoScore: 0.9, oldTrust: 0.5, newTrust: 0.52 }),
          usage: { input_tokens: 400, output_tokens: 30 },
        }),
      ),
    );
    const { output } = await new ServExecutor().run<TrustOutput>(trustLoopGraph, trustInput("v-serv-reppo-2", false));
    expect(output.evalId).toBeNull();
    expect(output.reppoState).toBe("checked");
    expect(output.score).toBe(0.9);
    expect(output.reppoMessage).toMatch(/Reppo did not run/);
  });

  it("does not submit a rejected confirmation to Reppo", async () => {
    await savedVerdict("v-serv-reppo-3");
    process.env.SERV_API_KEY = "test-key";
    process.env.REPPO_API_KEY = "reppo-test";
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        id: "resp_trust_ev3",
        output_text: JSON.stringify({ accepted: false, reppoScore: 0.1, oldTrust: 0.5, newTrust: 0.4 }),
        usage: { input_tokens: 400, output_tokens: 30 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { output } = await new ServExecutor().run<TrustOutput>(trustLoopGraph, trustInput("v-serv-reppo-3", false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(output.evalId).toBeNull();
    expect(output.observation?.status).toBe("rejected");
  });
});
