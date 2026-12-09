import { afterEach, describe, expect, it, vi } from "vitest";
import { priceCheckGraph, type PriceOutput } from "../server/graphs/price-check.js";
import { localGraphExecutor } from "../server/graphs/runner.js";
import type { PriceInput } from "../server/graphs/price-types.js";
import { ServExecutor, priceGraphInput } from "../server/graphs/serv-executor.js";
import { getSeed } from "../server/store.js";
import { confidenceFrom, readConfidence } from "../shared/confidence.js";
import { codeVerdict } from "../shared/engine.js";
import { itemName as itemNameFor, itemUnit } from "../shared/geo.js";
import type { Observation, OfficialRef } from "../shared/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SERV_API_KEY;
  process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
});

const AS_OF = "2026-12-05T12:00:00.000Z";

function ref(id: string, areaId: string, price: number): OfficialRef {
  return {
    id, itemId: "pms", areaId, price, currency: "KES", grain: areaId === "KE" ? "country" : "city", period: "2026-11",
    source: "Test", series: "Test series", sourceUrl: "https://example.test", retrieved: "2026-12-01", licenceNote: "test",
  };
}

function obs(id: string, price: number, trust: number, areaId = "KE-NAIROBI"): Observation {
  return {
    id, itemId: "pms", areaId, price, currency: "KES", source: "typed", status: "accepted", trust,
    deviceHash: "d-" + id, createdAt: "2026-12-01T00:00:00.000Z",
  };
}

function input(refs: OfficialRef[], observations: Observation[], quote = 227, areaId = "KE-NAIROBI"): PriceInput {
  const seed = getSeed();
  const area = seed.areas.find((a) => a.id === areaId)!;
  const item = seed.items.find((i) => i.id === "pms")!;
  return {
    quote, currency: "KES", item, area, itemName: itemNameFor(item, "KE"), unit: itemUnit(item, "KE"), demo: false,
    observations, refs, areas: seed.areas, asOf: AS_OF,
  };
}

function code(i: PriceInput) {
  return codeVerdict(i.item, i.area, i.quote, i.refs, i.observations, i.areas, new Date(i.asOf), { includeDemo: false });
}

describe("confidence tiers", () => {
  it("follow the rule: 3 or more with weight 1.5 is high, 2 or 3 light ones medium, 1 low, 0 none", () => {
    expect(confidenceFrom(0, 0)).toBe("none");
    expect(confidenceFrom(1, 0.9)).toBe("low");
    expect(confidenceFrom(2, 1.9)).toBe("medium");
    expect(confidenceFrom(3, 1.5)).toBe("high");
    expect(confidenceFrom(3, 1.35)).toBe("medium");
    expect(confidenceFrom(5, 4)).toBe("high");
  });

  it("reads a confidence word tolerantly", () => {
    expect(readConfidence(" High ")).toBe("high");
    expect(readConfidence("NONE")).toBe("none");
    expect(readConfidence("very")).toBeUndefined();
    expect(readConfidence(undefined)).toBeUndefined();
  });
});

describe("the local engine mirrors the tiers", () => {
  it("three official prices are high confidence", () => {
    const v = code(input([ref("a", "KE-NAIROBI", 227), ref("b", "KE-NAIROBI", 229), ref("c", "KE-NAIROBI", 228)], []));
    expect(v.range.confidence).toBe("high");
    expect(v.range.comparables).toBe(3);
  });

  it("two prices are medium with a band of at least 12 percent", () => {
    const v = code(input([ref("a", "KE-NAIROBI", 227)], [obs("o1", 229, 0.9)]));
    expect(v.range.confidence).toBe("medium");
    const { mid, low, high } = v.range;
    expect(low!).toBeLessThanOrEqual(mid! * 0.88);
    expect(high!).toBeGreaterThanOrEqual(mid! * 1.12);
  });

  it("three light confirmations stay medium", () => {
    const v = code(input([], [obs("o1", 227, 0.45), obs("o2", 228, 0.45), obs("o3", 229, 0.45)]));
    expect(v.range.confidence).toBe("medium");
  });

  it("one price is low with a band of at least 20 percent, and still gives a verdict", () => {
    const v = code(input([ref("a", "KE-NAIROBI", 200)], [], 245));
    expect(v.range.confidence).toBe("low");
    const { mid, low, high } = v.range;
    expect(low!).toBeLessThanOrEqual(mid! * 0.8 + 1e-9);
    expect(high!).toBeGreaterThanOrEqual(mid! * 1.2 - 1e-9);
    expect(v.label).toBe("high");
    expect(code(input([ref("a", "KE-NAIROBI", 200)], [], 230)).label).toBe("fair");
  });

  it("no prices is none", () => {
    const v = code(input([], []));
    expect(v.range.confidence).toBe("none");
    expect(v.label).toBe("uncertain");
  });
});

describe("evidence widening is what gets sent to SERV", () => {
  it("sends another place's price at half weight when this place and its parents have none", () => {
    const i = input([ref("mombasa", "KE-MOMBASA", 230)], [], 230, "KE-NAIROBI");
    const sent = priceGraphInput(i).comparables;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.trustWeight).toBeLessThanOrEqual(0.5);
    expect(code(i).range.confidence).toBe("low");
    expect(code(i).range.widened).toBe(true);
  });

  it("sends nothing for an item with no prices anywhere in the country", () => {
    expect(priceGraphInput(input([], [])).comparables).toEqual([]);
  });
});

function envelope(over: Record<string, unknown>) {
  return new Response(
    JSON.stringify({
      id: "resp_conf_1",
      output_text: JSON.stringify({ verdict: "fair", range: { low: 200, high: 260 }, median: 230, explanation: "Plain words.", tip: "Ask once.", qualityOk: true, ...over }),
      usage: { input_tokens: 1000, output_tokens: 100 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("SERV's confidence is the one shown", () => {
  it("uses the confidence the hosted graph sends", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => envelope({ confidence: "low" })));
    const i = input([ref("a", "KE-NAIROBI", 227), ref("b", "KE-NAIROBI", 229), ref("c", "KE-NAIROBI", 228)], []);
    const { output, log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, i);
    expect(log.executor).toBe("serv");
    expect(output.confidence).toBe("low");
  });

  it("derives it from what was sent when the graph sends none, matching the local engine", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => envelope({})));
    for (const [refs, expected] of [
      [[ref("a", "KE-NAIROBI", 227)], "low"],
      [[ref("a", "KE-NAIROBI", 227), ref("b", "KE-NAIROBI", 229)], "medium"],
      [[ref("a", "KE-NAIROBI", 227), ref("b", "KE-NAIROBI", 229), ref("c", "KE-NAIROBI", 228)], "high"],
    ] as const) {
      const i = input([...refs], []);
      const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, i);
      expect(output.confidence).toBe(expected);
      const local = await localGraphExecutor.run<PriceOutput>(priceCheckGraph, { ...i, demo: true });
      expect(local.output.confidence).toBe(expected);
    }
  });

  it("shows no prices yet when SERV says none, and keeps no guessed range", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => envelope({ verdict: "not_sure_yet", confidence: "none", range: null, median: null })));
    const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, input([], []));
    expect(output.confidence).toBe("none");
    expect(output.final).toBe("uncertain");
    expect(output.guess).toBeNull();
    expect(output.code.range.mid).toBeNull();
  });

  it("does not compute a verdict app-side when SERV answered", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => envelope({ verdict: "too_high", range: { low: 100, high: 150 }, median: 120 })));
    const { output } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, input([ref("a", "KE-NAIROBI", 227)], [], 227));
    expect(output.final).toBe("high");
    expect(output.code.range.mid).toBe(120);
  });
});

describe("the API tells the card who answered, and says why a self-confirmation did not count", () => {
  it("returns confidence, the run id and executor, then the self-confirmation message when the trust graph rejects", async () => {
    process.env.SERV_API_KEY = "test-key";
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "serv";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const model = JSON.parse(String(init?.body ?? "{}")).model as string;
        calls.push(model);
        if (model === "gr_aa29224be772b677") {
          return envelope({ accepted: false, reppoScore: null, oldTrust: 0.45, newTrust: 0.45, verdict: undefined });
        }
        return envelope({ verdict: "fair", confidence: "medium" });
      }),
    );
    const { default: app } = await import("../server/app.js");
    const check = await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ country: "KE", areaId: "KE-NAIROBI", itemId: "pms", quote: 227, deviceId: "same-device-1" }),
    });
    const body = (await check.json()) as { verdict: { id: string; confidence: string; confidenceReason: string; executor: string; graphRunId: string } };
    expect(body.verdict.executor).toBe("serv");
    expect(body.verdict.confidence).toBe("medium");
    expect(body.verdict.confidenceReason).toMatch(/^Based on \d+ prices?/);
    expect(body.verdict.graphRunId).toMatch(/^run-/);
    const run = await app.request("/api/graph-run/" + body.verdict.graphRunId);
    expect(run.status).toBe(200);
    expect(((await run.json()) as { run: { executor: string; confidence: string } }).run).toMatchObject({ executor: "serv", confidence: "medium" });
    expect((await app.request("/api/graph-run/run-nope")).status).toBe(404);

    const fb = await app.request("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdictId: body.verdict.id, kind: "paid", paid: 227, deviceId: "same-device-1" }),
    });
    const out = (await fb.json()) as { observation: { status: string; reason: string }; message: string | null; executor: string };
    expect(out.executor).toBe("serv");
    expect(out.observation.status).toBe("rejected");
    expect(out.observation.reason).toBe("self-confirmation");
    expect(out.message).toMatch(/same device checked the price and confirmed it/);
    expect(calls).toEqual(["gr_7b823db3542c8bb5", "gr_aa29224be772b677"]);
  });
});
