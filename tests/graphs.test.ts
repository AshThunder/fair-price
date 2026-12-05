import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import app from "../server/app.js";
import { DECISION_OUTCOMES, decideOutcome, priceCheckGraph, runPriceCheck, runTrustLoop, setGraphExecutor, trustLoopGraph } from "../server/graphs/index.js";
import { LocalGraphExecutor } from "../server/graphs/runner.js";
import { getSeed, getStore } from "../server/store.js";
import { deviceHash } from "../shared/engine.js";
import { itemName as itemNameFor, itemUnit } from "../shared/geo.js";
import type { Observation, RangeResult } from "../shared/types.js";

afterEach(() => {
  setGraphExecutor(null);
  vi.unstubAllGlobals();
  delete process.env.OPENSERV_API_KEY;
  delete process.env.FAIRPRICE_EXPLAINER_MODEL;
  delete process.env.FAIRPRICE_TIPSTER_MODEL;
});

function range(mid: number | null): RangeResult {
  return {
    mid,
    low: mid == null ? null : mid * 0.85,
    high: mid == null ? null : mid * 1.15,
    sampleSize: mid == null ? 0 : 2,
    officialCount: mid == null ? 0 : 1,
    observationCount: 0,
    thin: mid == null,
    fallback: mid == null ? "none" : "national",
    currency: "NGN",
    points: [],
    method: "test",
  };
}

function priceInput(itemId: string, areaId: string, quote: number, demo = true) {
  const seed = getSeed();
  const area = seed.areas.find((a) => a.id === areaId);
  const item = seed.items.find((i) => i.id === itemId);
  if (!area || !item) throw new Error(`missing ${itemId} ${areaId}`);
  return {
    quote,
    currency: area.currency,
    item,
    area,
    itemName: itemNameFor(item, area.country),
    unit: itemUnit(item, area.country),
    demo,
    observations: [] as Observation[],
    refs: seed.officialRefs,
    areas: seed.areas,
    asOf: "2026-12-05T12:00:00.000Z",
  };
}

async function outcomeOf(itemId: string, areaId: string, quote: number) {
  const result = await runPriceCheck(priceInput(itemId, areaId, quote));
  const store = await getStore();
  const run = (await store.listGraphRuns(30)).find((r) => r.id === result.runId);
  return { result, outcome: run?.nodes.find((n) => n.nodeId === "verdict")?.outcome, run };
}

describe("price-check decision node", () => {
  it("has exactly four outcomes", () => {
    const node = priceCheckGraph.nodes.find((n) => n.id === "verdict");
    expect(node?.kind).toBe("decision");
    expect(node?.outcomes).toEqual([...DECISION_OUTCOMES]);
    expect(decideOutcome(100, range(100))).toBe("fair");
    expect(decideOutcome(200, range(100))).toBe("too_high");
    expect(decideOutcome(10, range(100))).toBe("suspiciously_low");
    expect(decideOutcome(50, range(null))).toBe("not_sure_yet");
  });

  it("records each outcome when the graph runs", async () => {
    const fair = await outcomeOf("rice-local", "NG", 1905.43);
    expect(fair.result.final).toBe("fair");
    expect(fair.outcome).toBe("fair");

    const high = await outcomeOf("pms", "US", 12);
    expect(high.result.final).toBe("high");
    expect(high.outcome).toBe("too_high");

    const low = await outcomeOf("pms", "GB", 0.4);
    expect(low.result.final).toBe("low");
    expect(low.outcome).toBe("suspiciously_low");

    const unsure = await outcomeOf("barbing", "NG-BAUCHI", 1000);
    expect(unsure.result.final).toBe("uncertain");
    expect(unsure.outcome).toBe("not_sure_yet");
  });
});

describe("graph runner", () => {
  it("rejects an output that misses the next schema and logs the failed step", async () => {
    const graph = {
      id: "schema-probe",
      description: "probe",
      input: z.object({ n: z.number() }),
      output: z.object({ n: z.number() }),
      nodes: [
        {
          id: "bad-edge",
          kind: "script" as const,
          input: z.object({ n: z.number() }),
          output: z.object({ n: z.number() }),
          async run() {
            return { n: "nope" };
          },
        },
      ],
    };
    const exec = new LocalGraphExecutor();
    await expect(exec.run(graph, { n: 1 })).rejects.toThrow(/schema/i);
    const store = await getStore();
    const run = (await store.listGraphRuns(5)).find((r) => r.graphId === "schema-probe");
    expect(run?.status).toBe("error");
    expect(run?.nodes[0]?.nodeId).toBe("bad-edge");
    expect(run?.nodes[0]?.status).toBe("error");
  });

  it("falls back when an agent times out and still returns the plain output", async () => {
    const graph = {
      id: "timeout-probe",
      description: "probe",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      nodes: [
        {
          id: "slow",
          kind: "agent" as const,
          getModel: () => "gpt-5.4-mini",
          timeoutMs: 40,
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
          run: () => new Promise(() => undefined),
          fallback: () => ({ ok: true }),
        },
      ],
    };
    const { output, log } = await new LocalGraphExecutor().run<{ ok: boolean }>(graph, {});
    expect(output.ok).toBe(true);
    expect(log.status).toBe("fallback");
    expect(log.nodes[0]?.status).toBe("fallback");
    expect(log.nodes[0]?.model).toBe("gpt-5.4-mini");
    expect(log.nodes[0]?.error).toMatch(/Timed out/);
    expect(log.nodes[0]?.estimatedCostUsd).toBeNull();
  });

  it("names a larger explainer model and a small tipster model", () => {
    expect(priceCheckGraph.nodes.map((n) => [n.id, n.kind])).toEqual([
      ["validate", "script"],
      ["range", "script"],
      ["verdict", "decision"],
      ["explainer", "agent"],
      ["tipster", "agent"],
    ]);
    expect(trustLoopGraph.nodes.map((n) => [n.id, n.kind])).toEqual([
      ["anti-gaming", "script"],
      ["reppo-score", "script"],
      ["trust-update", "script"],
    ]);
    expect(priceCheckGraph.nodes.find((n) => n.id === "explainer")?.getModel?.()).toBe("gpt-5.4");
    expect(priceCheckGraph.nodes.find((n) => n.id === "tipster")?.getModel?.()).toBe("gpt-5.4-mini");
  });
});

describe("graph down fallback", () => {
  it("still answers a price check when the executor throws", async () => {
    setGraphExecutor({
      async run() {
        throw new Error("executor down");
      },
    });
    const res = await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: "rice-local", areaId: "NG", quote: 1905.43, deviceId: "graph-down-price", demo: true }),
    });
    const body = (await res.json()) as { verdict: { label: string }; graphRunId: string };
    expect(res.status).toBe(200);
    expect(body.verdict.label).toBe("fair");
    const store = await getStore();
    const run = (await store.listGraphRuns(10)).find((r) => r.id === body.graphRunId);
    expect(run?.graphId).toBe("price-check");
    expect(run?.fallback).toBe(true);
    expect(run?.error).toMatch(/executor down/);
  });

  it("still saves a payment when the trust-loop executor throws", async () => {
    const check = await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: "garri-white", areaId: "NG", quote: 900, deviceId: "graph-down-trust", demo: true }),
    });
    const verdict = (await check.json()) as { verdict: { id: string } };
    setGraphExecutor({
      async run() {
        throw new Error("executor down");
      },
    });
    const res = await app.request("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verdictId: verdict.verdict.id, kind: "paid", paid: 900, deviceId: "graph-down-trust", demo: true }),
    });
    const body = (await res.json()) as { ok: boolean; observation: { status: string }; graphRunId: string };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.observation.status).toBe("accepted");
    const store = await getStore();
    const run = (await store.listGraphRuns(10)).find((r) => r.id === body.graphRunId);
    expect(run?.graphId).toBe("trust-loop");
    expect(run?.fallback).toBe(true);
    expect(run?.error).toMatch(/executor down/);
  });

  it("returns the rule verdict when an agent call fails", async () => {
    process.env.OPENSERV_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await app.request("/api/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: "pms", areaId: "US", quote: 12, deviceId: "graph-agent-down", demo: false }),
    });
    const body = (await res.json()) as { verdict: { label: string; servAvailable: boolean; tip: string }; graphRunId: string };
    expect(res.status).toBe(200);
    expect(body.verdict.label).toBe("high");
    expect(body.verdict.servAvailable).toBe(false);
    expect(body.verdict.tip.length).toBeGreaterThan(8);
    const store = await getStore();
    const run = (await store.listGraphRuns(10)).find((r) => r.id === body.graphRunId);
    expect(run?.status).toBe("fallback");
    expect(run?.nodes.find((n) => n.nodeId === "explainer")?.status).toBe("fallback");
    expect(run?.nodes.find((n) => n.nodeId === "explainer")?.model).toBe("gpt-5.4");
  });
});

describe("trust loop feeds the next price check", () => {
  it("applies a simulated Reppo score and the next range uses the new weight", async () => {
    const first = await runPriceCheck(priceInput("rice-local", "NG", 1905.43, false));
    const store = await getStore();
    await store.addVerdict({
      id: "v-graph-feed",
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
      createdAt: "2026-12-05T12:00:00.000Z",
      demo: false,
    });
    const loop = await runTrustLoop({
      verdictId: "v-graph-feed",
      itemId: "rice-local",
      areaId: "NG",
      price: 1905.43,
      currency: "NGN",
      unit: first.unit,
      itemName: first.itemName,
      deviceHash: deviceHash("graph-feed-device"),
      demo: false,
      source: "typed",
      observations: [],
      refs: getSeed().officialRefs,
      areas: getSeed().areas,
      now: "2026-12-05T12:00:00.000Z",
      simulation: { score: 92, decision: "accept", route: "ship", reason: "Simulated high score." },
    });
    expect(loop.reppo?.state).toBe("checked");
    expect(loop.score).toBe(92);
    expect(loop.trustEffect).toBe("boosted");
    expect(loop.trustBefore).not.toBeNull();
    expect(loop.trustAfter).toBeGreaterThan(loop.trustBefore as number);

    const observations = (await store.listObservations({ itemId: "rice-local" })).filter((o) => o.verdictId === "v-graph-feed");
    const again = await runPriceCheck({ ...priceInput("rice-local", "NG", 1905.43, false), observations });
    const point = again.code.range.points.find((p) => p.id === observations[0]?.id);
    expect(point?.kind).toBe("observation");
    expect(point?.weight).toBeCloseTo(loop.trustAfter as number, 5);
  });

  it("reads a price tag from text inside the explainer", async () => {
    const result = await runPriceCheck({ ...priceInput("tomatoes", "NG-KANO", 1400), photoText: "TOMATOES 1KG §1,400" });
    expect(result.photoRead?.amount).toBe(1400);
    expect(result.photoRead?.currencyGuess).toBe("NGN");
  });
});
