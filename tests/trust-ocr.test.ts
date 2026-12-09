import { afterEach, describe, expect, it, vi } from "vitest";
import { runPriceCheck } from "../server/graphs/index.js";
import { localGraphExecutor } from "../server/graphs/runner.js";
import { ServExecutor } from "../server/graphs/serv-executor.js";
import { trustLoopGraph, type TrustOutput } from "../server/graphs/trust-loop.js";
import { GraphExecutionError, type GraphRunLog } from "../server/graphs/types.js";
import type { PriceInput } from "../server/graphs/price-types.js";
import { getSeed, getStore } from "../server/store.js";
import { deviceHash } from "../shared/engine.js";
import { itemName as itemNameFor, itemUnit, resolveItem } from "../shared/geo.js";
import { parsePriceFromText } from "../shared/ocr.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SERV_API_KEY;
  delete process.env.REPPO_API_KEY;
  process.env.FAIRPRICE_GRAPH_EXECUTOR = "local";
});

const AS_OF = "2026-12-05T12:00:00.000Z";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function savedVerdict(id: string) {
  const seed = getSeed();
  const area = seed.areas.find((a) => a.id === "NG")!;
  const item = seed.items.find((i) => i.id === "rice-local")!;
  const input: PriceInput = {
    quote: 1905.43,
    currency: "NGN",
    item,
    area,
    itemName: itemNameFor(item, "NG"),
    unit: itemUnit(item, "NG"),
    demo: true,
    observations: [],
    refs: seed.officialRefs,
    areas: seed.areas,
    asOf: AS_OF,
  };
  const first = await runPriceCheck(input);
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

function trustInput(verdictId: string) {
  return {
    verdictId,
    itemId: "rice-local",
    areaId: "NG",
    price: 1900,
    currency: "NGN",
    unit: "1 kg",
    itemName: "Local short-grained rice",
    deviceHash: deviceHash("trust-ocr-" + verdictId),
    demo: false,
    source: "typed" as const,
    observations: [],
    refs: getSeed().officialRefs,
    areas: getSeed().areas,
    now: AS_OF,
  };
}

describe("price-tag reader text", () => {
  it("reads N 2,000 from the sample tag text, with the naira mark and comma thousands", () => {
    const text = "Oo\nLOCAL RICE\n\n1 kg\n\nN 2,000\n\nLagos\n\nNigeria\n";
    expect(parsePriceFromText(text, "NGN")).toEqual({ amount: 2000, currencyGuess: "NGN", raw: "2000" });
    expect(parsePriceFromText("O\nLOCAL RICE\n1 kg\nN 2,000\n", "NGN").amount).toBe(2000);
    expect(parsePriceFromText("N2,000", "NGN").amount).toBe(2000);
    expect(parsePriceFromText("₦ 2,000", "NGN").amount).toBe(2000);
  });

  it("does not take the end of a word for a naira mark, and a spaced N only counts for the naira", () => {
    expect(parsePriceFromText("Lemon 2500", "NGN")).toMatchObject({ amount: 2500, currencyGuess: "unknown" });
    expect(parsePriceFromText("N 2,000", "KES").currencyGuess).toBe("unknown");
  });
});

describe("free-text item matching", () => {
  it("matches Local rice to the catalog's local rice", () => {
    expect(resolveItem(getSeed().items, { text: "Local rice", country: "NG" })?.id).toBe("rice-local");
    expect(resolveItem(getSeed().items, { text: "local  Rice ", country: "NG" })?.id).toBe("rice-local");
  });
});

describe("a failed SERV attempt stays on the run log", () => {
  it("keeps the SERV error on the run when the local run fails too", async () => {
    await savedVerdict("v-trust-ocr-1");
    process.env.SERV_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: { message: "The run input does not match this graph's input schema (x: required)" } }, 400)),
    );
    const localLog: GraphRunLog = {
      id: "run-local-boom",
      graphId: "trust-loop",
      executor: "local",
      servResponseId: null,
      status: "error",
      startedAt: AS_OF,
      durationMs: 10_000,
      fallback: true,
      error: "Timed out after 10000 ms",
      promptTokens: null,
      completionTokens: null,
      estimatedCostUsd: null,
      nodes: [],
    };
    vi.spyOn(localGraphExecutor, "run").mockRejectedValue(new GraphExecutionError("Timed out after 10000 ms", localLog));
    let thrown: GraphExecutionError | null = null;
    try {
      await new ServExecutor().run<TrustOutput>(trustLoopGraph, trustInput("v-trust-ocr-1"));
    } catch (err) {
      thrown = err as GraphExecutionError;
    }
    expect(thrown).toBeInstanceOf(GraphExecutionError);
    const log = thrown!.log!;
    expect(log.id).toBe("run-local-boom");
    expect(log.executor).toBe("fallback");
    expect(log.error).toMatch(/SERV: SERV returned HTTP 400: The run input does not match/);
    expect(log.error).toMatch(/local: Timed out after 10000 ms/);
    expect(log.nodes[0]?.nodeId).toBe("serv");
    expect(log.nodes[0]?.error).toMatch(/HTTP 400/);
    const stored = (await (await getStore()).listGraphRuns(20)).find((r) => r.id === "run-local-boom");
    expect(stored?.error).toMatch(/SERV: SERV returned HTTP 400/);
  });
});

describe("the SERV trust graph rejecting a self-confirmation", () => {
  it("sends the reporter and the confirmer separately and keeps the hosted rejection as the answer", async () => {
    await savedVerdict("v-trust-ocr-2");
    process.env.SERV_API_KEY = "test-key";
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) =>
      jsonResponse({
        id: "resp_trust_rej",
        output_text: JSON.stringify({ accepted: false, reppoScore: null, oldTrust: 0.5, newTrust: 0.5 }),
        usage: { input_tokens: 300, output_tokens: 20 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const input = trustInput("v-trust-ocr-2");
    const same = await new ServExecutor().run<TrustOutput>(trustLoopGraph, { ...input, reporterHash: input.deviceHash });
    const sent = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
    const payload = JSON.parse(sent.input);
    expect(payload.contributorId).toBe(input.deviceHash);
    expect(payload.confirmerId).toBe(input.deviceHash);
    expect(Object.values(payload).every((v) => v !== null && v !== undefined)).toBe(true);
    expect(Array.isArray(payload.processedPaymentIds)).toBe(true);
    expect(typeof payload.medianPrice).toBe('number');
    expect(same.log.executor).toBe("serv");
    expect(same.log.status).toBe("ok");
    expect(same.log.servResponseId).toBe("resp_trust_rej");
    expect(same.log.nodes.at(-1)?.note).toMatch(/same device/);
    expect(same.output.observation?.status).toBe("rejected");
    expect(same.output.gateReason).toBe("self-confirmation");
    expect(same.output.reppoState).toBe("none");
    expect(same.output.score).toBeNull();
  });

  it("sends a different reporter id when someone else made the check", async () => {
    await savedVerdict("v-trust-ocr-4");
    process.env.SERV_API_KEY = "test-key";
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) =>
      jsonResponse({
        id: "resp_trust_ok",
        output_text: JSON.stringify({ accepted: true, reppoScore: 0.9, oldTrust: 0.45, newTrust: 0.48 }),
        usage: { input_tokens: 300, output_tokens: 20 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const input = trustInput("v-trust-ocr-4");
    const { output, log } = await new ServExecutor().run<TrustOutput>(trustLoopGraph, { ...input, reporterHash: deviceHash("someone-else") });
    const payload = JSON.parse(JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body)).input);
    expect(payload.contributorId).toBe(deviceHash("someone-else"));
    expect(payload.confirmerId).toBe(input.deviceHash);
    expect(payload.contributorId).not.toBe(payload.confirmerId);
    expect(log.executor).toBe("serv");
    expect(output.observation?.status).toBe("accepted");
    expect(output.trustAfter).toBe(0.48);
  });
});

describe("a slow Reppo submit does not fail the local trust run", () => {
  it("finishes ok after 11 seconds with the eval id recorded and the score left to the sync", async () => {
    await savedVerdict("v-trust-ocr-3");
    process.env.REPPO_API_KEY = "reppo-test";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(jsonResponse({ id: "eval-slow-1", status: "QUEUED", creditsCharged: 440 }, 201)), 11_000);
          }),
      ),
    );
    const pending = localGraphExecutor.run<TrustOutput>(trustLoopGraph, trustInput("v-trust-ocr-3"));
    await vi.advanceTimersByTimeAsync(12_000);
    const { output, log } = await pending;
    expect(log.status).toBe("ok");
    expect(log.error).toBeNull();
    expect(output.evalId).toBe("eval-slow-1");
    expect(output.reppoState).toBe("pending");
    expect(output.score).toBeNull();
  });
});
