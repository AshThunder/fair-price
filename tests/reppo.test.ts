import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../server/app.js";
import { syncEvals } from "../server/reppo.js";
import { getStore } from "../server/store.js";
import { formatReppo, handleTelegramUpdate, MENU, setTelegramSender } from "../server/telegram.js";

// A fake Reppo: submit returns QUEUED, the first read says PROCESSING, later reads COMPLETED.
const reads = new Map<string, number>();
const realFetch = globalThis.fetch;
let submitted = 0;

beforeAll(() => {
  process.env.REPPO_API_KEY = "test-only-not-a-real-key";
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://eval.reppo.xyz/")) return realFetch(input, init);
    if (init?.method === "POST") {
      submitted += 1;
      return new Response(JSON.stringify({ id: `ev-${submitted}`, status: "QUEUED", creditsCharged: 0 }), { status: 201 });
    }
    const id = url.split("/").pop()!;
    const n = (reads.get(id) ?? 0) + 1;
    reads.set(id, n);
    const done = n >= 2;
    return new Response(
      JSON.stringify({
        id,
        status: done ? "COMPLETED" : "PROCESSING",
        score: done ? 92 : null,
        creditsCharged: done ? 440 : 0,
        createdAt: "2026-11-18T05:00:00.000Z",
        completedAt: done ? "2026-11-18T05:00:58.000Z" : null,
        result: done
          ? {
              score: 92,
              decision: "accept",
              route: "ship",
              confidence: "high",
              reason: "fair. Accurate verdict backed by dated evidence.",
              rubric_scores: { accuracy: 95, evidence: 88, precision: 90 },
            }
          : null,
      }),
      { status: 200 },
    );
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env.REPPO_API_KEY = "";
});

async function post(path: string, body: unknown) {
  const res = await app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return (await res.json()) as Record<string, any>;
}

describe("Reppo loop", () => {
  it("scores a live confirmation, syncs it without a page view, and boosts trust", async () => {
    const check = await post("/api/check", { itemId: "tomatoes", areaId: "NG-KANO", quote: 1300, deviceId: "reppo-loop", demo: false });
    const id = check.verdict.id as string;
    expect(check.verdict.reppo).toBeNull();

    const fb = await post("/api/feedback", { verdictId: id, kind: "paid", paid: 1300, deviceId: "reppo-loop", demo: false });
    expect(fb.reppo.state).toBe("pending");
    expect(submitted).toBe(1);

    const store = await getStore();
    const before = (await store.listObservations()).find((o) => o.verdictId === id)!;

    await syncEvals({ limit: 5 }); // PROCESSING
    await new Promise((r) => setTimeout(r, 5_100));
    await syncEvals({ limit: 5 }); // COMPLETED

    const done = (await store.getReppo("ev-1"))!;
    expect(done.status).toBe("COMPLETED");
    expect(done.trustEffect).toBe("boosted");
    expect(done.latencyMs).toBe(58_000);
    expect(done.confidence).toBe("high");
    expect(done.rubric).toEqual({ accuracy: 95, evidence: 88, precision: 90 });
    expect(done.trustBefore).toBeCloseTo(before.trust, 5);
    expect(done.trustAfter).toBeCloseTo(Math.min(1.2, before.trust * 1.15), 5);

    const v = (await (await app.request(`/api/verdict/${id}`)).json()) as Record<string, any>;
    expect(v.verdict.reppo.state).toBe("checked");
    expect(v.verdict.reppo.reason).toBe("Accurate verdict backed by dated evidence.");
    expect(v.verdict.reppo.impact).toContain("counts 15% more in Kano fresh tomatoes ranges");

    const feed = (await (await app.request("/api/reppo/feed?sync=0")).json()) as Record<string, any>;
    expect(feed.totals.completed).toBe(1);
    expect(feed.totals.boosted).toBe(1);
    expect(feed.totals.averageScore).toBe(92);
    const row = feed.evals[0];
    expect(row.check.itemName).toBe("Fresh tomatoes");
    expect(row.check.paid).toBe(1300);
    expect(JSON.stringify(feed)).not.toMatch(/deviceHash|reppo-loop/);

    expect(formatReppo(v.verdict.reppo)).toContain("Reppo verified this check: 92/100, accepted.");
  });

  it("explains the demo score as a would-be effect without changing anything", async () => {
    const check = await post("/api/check", { itemId: "tomatoes", areaId: "NG-KANO", quote: 1400, deviceId: "reppo-demo", demo: true });
    expect(check.verdict.reppo.state).toBe("checked");
    expect(check.verdict.reppo.impact).toContain("Demo mode changes nothing");
    expect(check.verdict.reppo.trustAfter).toBeNull();
  });

  it("answers the Telegram Reppo scores button with the live totals and a feed link", async () => {
    const sent: Array<{ method: string; body: Record<string, any> }> = [];
    setTelegramSender(async (method, body) => {
      sent.push({ method, body: body as Record<string, any> });
      return { ok: true, result: { message_id: 1 } };
    });
    await handleTelegramUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 4242, type: "private" }, from: { id: 4242, is_bot: false }, text: MENU.reppo } } as any);
    setTelegramSender(null);
    const msg = sent.filter((s) => s.method === "sendMessage").pop()!;
    expect(msg.body.text).toContain("independent judge");
    expect(msg.body.text).toContain("Scored so far: 1 check in");
    expect(JSON.stringify(msg.body.reply_markup)).toContain("/reppo");
  });
});
