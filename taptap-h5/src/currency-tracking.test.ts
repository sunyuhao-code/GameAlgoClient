import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoWebClient } from "./index.ts";
import type { GameAlgoStorage } from "../../rest-api/src/types.ts";

function memoryStorage(): GameAlgoStorage {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) { return map.get(key) ?? null; },
    async setItem(key: string, value: string) { map.set(key, value); },
    async removeItem(key: string) { map.delete(key); },
  };
}

test("TapTap H5 GameAlgoWebClient suppresses background currency flush while reward ad is in flight and flushes non-ad early exit without blocking session_end", async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevTap = (globalThis as any).tap;

  const docListeners = new Map<string, Set<() => void>>();
  let visibilityState: "visible" | "hidden" = "visible";
  const fakeDocument = {
    get visibilityState() { return visibilityState; },
    addEventListener(type: string, cb: () => void) {
      const set = docListeners.get(type) ?? new Set();
      set.add(cb);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, cb: () => void) {
      docListeners.get(type)?.delete(cb);
    },
  };
  const fakeWindow = {
    addEventListener() {},
    removeEventListener() {},
  };

  let closeAdCallback: ((res: { isEnded: boolean }) => void) | undefined;
  const fakeTap = {
    createRewardedVideoAd() {
      let closeCb: ((res: { isEnded: boolean }) => void) | undefined;
      return {
        onLoad() {},
        offLoad() {},
        onError() {},
        offError() {},
        onClose(cb: (res: { isEnded: boolean }) => void) { closeCb = cb; },
        offClose() { closeCb = undefined; },
        async load() {},
        async show() {
          closeAdCallback = (res) => closeCb?.(res);
        },
      };
    },
  };

  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = fakeDocument;
  (globalThis as any).tap = fakeTap;

  const uploadedBatches: Array<Array<{ eventType: string; payload?: Record<string, unknown> }>> = [];
  let now = 1_797_250_000_000;
  const storage = memoryStorage();

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return new Response(JSON.stringify({
        contextId: "ctx-h5-econ-1",
        gameId: "game-h5",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 300,
        serverTime: new Date(now).toISOString(),
        experiments: [],
        configFiles: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/events/batch")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { events: Array<{ eventType: string; payload?: Record<string, unknown> }> };
      uploadedBatches.push(parsed.events);
      return new Response(JSON.stringify({ ok: true, accepted: parsed.events.length, rejected: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const client = GameAlgoWebClient.init({
    baseUrl: "https://sdk.example.test",
    gameKey: "ga_live_h5_econ",
    userId: "h5-user-1",
    experimentIntegrationVersion: 1,
    storage,
    fetchImpl,
    now: () => now,
    autoSessionHeartbeat: false,
    eventFlushIntervalMs: 60_000,
  });

  try {
    await client.waitForReady();
    assert.equal(client.trackCurrency("gold", 400, "gameplay", 400), true);

    // Start reward ad -> adInFlight becomes true
    const adSpace = client.createAdSpace({ adUnitId: "adunit-123" });
    await adSpace.show("gap_0123456789abcdef0123456789abcdef");

    // Visibility goes hidden while ad is playing -> must NOT flush currency_summary
    now += 10_000;
    visibilityState = "hidden";
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    await new Promise((r) => setTimeout(r, 20));
    const duringAdCurrency = uploadedBatches.flat().filter((e) => e.eventType === "currency_summary");
    assert.equal(duringAdCurrency.length, 0, "currency_summary must not flush while reward ad is in flight");

    // Close ad and return to foreground
    closeAdCallback?.({ isEnded: true });
    visibilityState = "visible";
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();

    // Non-ad background after 20s -> first bucket flushes cleanly alongside session_end
    now += 20_000;
    visibilityState = "hidden";
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    await new Promise((r) => setTimeout(r, 20));

    const allEvents = uploadedBatches.flat();
    const summaries = allEvents.filter((e) => e.eventType === "currency_summary");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].payload?.currency, "gold");
    assert.equal(summaries[0].payload?.sourceTotal, 400);
    assert.equal(summaries[0].payload?.balanceBefore, 0);
    assert.equal(summaries[0].payload?.balanceAfter, 400);
    assert.ok(allEvents.some((e) => e.eventType === "session_end"));
  } finally {
    client.close();
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    (globalThis as any).tap = prevTap;
  }
});
