import { afterEach, describe, expect, it, vi } from "vitest";
// fetch is stubbed per test; the real one is restored by unstub.
import { chooseExecutor } from "../server/graphs/index.js";
import { priceCheckGraph, type PriceOutput } from "../server/graphs/price-check.js";
import { ServExecutor, priceGraphId, trustGraphId } from "../server/graphs/serv-executor.js";
import { trustLoopGraph, type TrustOutput } from "../server/graphs/trust-loop.js";
import { getSeed } from "../server/store.js";
import { itemName as itemNameFor, itemUnit } from "../shared/geo.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SERV_GRAPH_TIMEOUT_MS;
  delete process.env.SERV_API_KEY;
  process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
});

function priceInput(quote = 1905.43) {
  const seed = getSeed();
  const area = seed.areas.find((a) => a.id === "NG")!;
  const item = seed.items.find((i) => i.id === "rice-local")!;
  return {
    quote,
    currency: area.currency,
    item,
    area,
    itemName: itemNameFor(item, area.country),
    unit: itemUnit(item, area.country),
    demo: true,
    observations: [],
    refs: seed.officialRefs,
    areas: seed.areas,
    asOf: "2026-12-05T12:00:00.000Z",
  };
}

function trustInput() {
  const seed = getSeed();
  return {
    verdictId: "v-serv-exec",
    itemId: "rice-local",
    areaId: "NG",
    price: 1900,
    currency: "NGN",
    unit: "1 kg",
    itemName: "Local short-grained rice",
    deviceHash: `serv-${Date.now()}-${Math.random()}`,
    demo: true,
    source: "typed" as const,
    observations: [],
    refs: seed.officialRefs,
    areas: seed.areas,
    now: "2026-12-05T12:00:00.000Z",
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function priceEnvelope(text: string, extra: Record<string, unknown> = {}) {
  return {
    id: "resp_price_1",
    object: "response",
    model: priceGraphId(),
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 120, output_tokens: 40, cost: 0.001 },
    steps: [
      { id: "assign_verdict", kind: "decision", model: "SERV JEV", durationMs: 30, outcome: "fair" },
      { id: "explainer", kind: "agent", model: "GPT-6-Luna", durationMs: 900, cost: 0.0008 },
      { id: "tipster", kind: "agent", model: "GPT-5.4 Nano", durationMs: 200, cost: 0.0002 },
    ],
    ...extra,
  };
}

describe("ServExecutor", () => {
  it("posts the graph id and maps a price-check response", async () => {
    process.env.SERV_API_KEY = "test-key";
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("gr_7b823db3542c8bb5");
      expect(body.stream).toBe(false);
      expect(JSON.parse(body.instructions).itemDescription).toBe("Local short-grained rice");
      expect(String(init.headers && (init.headers as Record<string, string>).Authorization)).toBe("Bearer test-key");
      const text = JSON.stringify({
        verdict: "fair",
        range: { low: 1600, high: 2200 },
        median: 1905,
        explanation: "The quote sits in the usual range.",
        tip: "Confirm the unit before you pay.",
        qualityOk: true,
      });
      return jsonResponse(priceEnvelope(text));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { output, log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://inference-api.openserv.ai/v1/responses");
    expect(output.outcome).toBe("fair");
    expect(output.final).toBe("fair");
    expect(output.tip).toMatch(/Confirm the unit/);
    expect(output.code.range.mid).toBe(1905);
    expect(log.executor).toBe("serv");
    expect(log.servResponseId).toBe("resp_price_1");
    expect(log.estimatedCostUsd).toBe(0.001);
    expect(log.promptTokens).toBe(120);
    expect(log.nodes.map((n) => n.nodeId)).toEqual(["assign_verdict", "explainer", "tipster"]);
    expect(log.nodes[1]?.model).toBe("GPT-6-Luna");
  });

  it("maps a trust-loop response onto the saved confirmation", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      id: "resp_trust_1",
      output_text: JSON.stringify({ accepted: true, reppoScore: 0.988, oldTrust: 0.5, newTrust: 0.5305 }),
      usage: { input_tokens: 40, output_tokens: 10, cost: 0.0003 },
    })));
    const { output, log } = await new ServExecutor().run<TrustOutput>(trustLoopGraph, trustInput());
    expect(output.reppoState).toBe("checked");
    expect(output.score).toBe(0.988);
    expect(output.trustBefore).toBe(0.5);
    expect(output.trustAfter).toBe(0.5305);
    expect(output.trustEffect).toBe("boosted");
    expect(output.observation?.trust).toBe(0.5305);
    expect(log.executor).toBe("serv");
    expect(log.servResponseId).toBe("resp_trust_1");
    expect(log.estimatedCostUsd).toBe(0.0003);
  });

  it("falls back to the local graph on HTTP 400", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: { message: "unknown model" } }, 400)));
    const { output, log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput());
    expect(output.final).toBe("fair");
    expect(log.executor).toBe("fallback");
    expect(log.fallback).toBe(true);
    expect(log.error).toMatch(/HTTP 400/);
    expect(log.nodes[0]?.nodeId).toBe("serv");
    expect(log.nodes.some((n) => n.nodeId === "verdict")).toBe(true);
  });

  it("falls back to the local graph on HTTP 500", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 502 })));
    const { log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput());
    expect(log.executor).toBe("fallback");
    expect(log.error).toMatch(/HTTP 502/);
  });

  it("falls back when SERV times out", async () => {
    process.env.SERV_API_KEY = "test-key";
    process.env.SERV_GRAPH_TIMEOUT_MS = "40";
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("timed out");
        err.name = "TimeoutError";
        reject(err);
      });
    }));
    const { output, log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput());
    expect(output.final).toBe("fair");
    expect(log.executor).toBe("fallback");
    expect(log.error).toMatch(/timed out/i);
  });

  it("falls back when the output is not the graph JSON", async () => {
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ id: "resp_bad", output_text: "not json at all" })));
    const { log } = await new ServExecutor().run<PriceOutput>(priceCheckGraph, priceInput());
    expect(log.executor).toBe("fallback");
    expect(log.error).toMatch(/malformed/);
  });

  it("uses ServExecutor when a key is present and the local override is unset", () => {
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "";
    process.env.OPENSERV_API_KEY = "test-key";
    expect(chooseExecutor()).toBeInstanceOf(ServExecutor);
    expect(trustGraphId()).toBe("gr_aa29224be772b677");
    process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
    delete process.env.OPENSERV_API_KEY;
    expect(chooseExecutor().constructor.name).toBe("LocalGraphExecutor");
  });
});
