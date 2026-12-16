import assert from "node:assert/strict";
import test from "node:test";
import { CurrencyAggregator, nextCurrencyThresholdMs } from "./currency-tracker.ts";
import { GameAlgoRestClient } from "./core-client.ts";
import type { GameAlgoStorage } from "./types.ts";

function memoryStorage(): GameAlgoStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(key: string) { return map.get(key) ?? null; },
    async setItem(key: string, value: string) { map.set(key, value); },
    async removeItem(key: string) { map.delete(key); },
  };
}

test("CurrencyAggregator enforces 1m/3m/5m/+5m schedule (14 summaries in 60m), 16-currency cap, and DOUBLE precision", () => {
  const warnings: string[] = [];
  const agg = new CurrencyAggregator((msg) => warnings.push(msg));

  // Invalid inputs are silently ignored
  assert.equal(agg.track("", 100, "gameplay", undefined, 0), false);
  assert.equal(agg.track("   ", 100, "gameplay", undefined, 0), false);
  assert.equal(agg.track("x".repeat(65), 100, "gameplay", undefined, 0), false);
  assert.equal(agg.track("gold", 0, "gameplay", undefined, 0), false);
  assert.equal(agg.track("gold", Number.NaN, "gameplay", undefined, 0), false);
  assert.equal(agg.track("gold", Number.POSITIVE_INFINITY, "gameplay", undefined, 0), false);

  // Schedule math
  assert.equal(nextCurrencyThresholdMs(0), 60_000);
  assert.equal(nextCurrencyThresholdMs(60_000), 180_000);
  assert.equal(nextCurrencyThresholdMs(180_000), 300_000);
  assert.equal(nextCurrencyThresholdMs(300_000), 600_000);
  assert.equal(nextCurrencyThresholdMs(600_000), 900_000);

  // 1,000+ rapid calls across 60 minutes -> exactly 14 emissions
  const emitted = [];
  for (let minute = 1; minute <= 60; minute++) {
    const fgMs = minute * 60_000;
    for (let i = 0; i < 20; i++) {
      assert.equal(agg.track("gold", 1e14, i % 2 === 0 ? "ad" : "gameplay", undefined, fgMs - 1000), true);
    }
    emitted.push(...agg.drainScheduledIfDue(fgMs, fgMs));
  }
  assert.equal(emitted.length, 14);
  assert.equal(emitted.reduce((sum, p) => sum + p.txCount, 0), 1200);
  assert.equal(emitted.at(-1)!.cumulativeSource, 1200 * 1e14);
  assert.equal(emitted.at(-1)!.cumulativeSourceAd, 600 * 1e14);
  assert.equal("balanceBefore" in emitted[0], false);
  assert.equal("balanceAfter" in emitted[0], false);

  // Idle window produces 0 events
  assert.deepEqual(agg.drainScheduledIfDue(65 * 60_000, 65 * 60_000), []);

  // 16-currency cap per session (gold already occupies slot 1)
  for (let i = 2; i <= 16; i++) {
    assert.equal(agg.track(`cur_${i}`, 10, "gameplay", undefined, 65 * 60_000), true);
  }
  assert.equal(agg.track("cur_17", 10, "gameplay", undefined, 65 * 60_000), false);
  assert.equal(agg.track("cur_18", 10, "gameplay", undefined, 65 * 60_000), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /session currency cap \(16\) exceeded/);
});

test("CurrencyAggregator handles balanceBefore/After, first-bucket 30s background exemption, adInFlight skip, and totals restore merge", () => {
  const agg = new CurrencyAggregator();
  assert.equal(agg.track("gold", 500, "ad", 1500, 5_000), true);
  assert.equal(agg.track("gold", -200, "gameplay", 1300, 12_000), true);

  // Skipped while ad is in flight
  assert.deepEqual(
    agg.drainForLifecycle("background", { totalForegroundMs: 15_000, nowMs: 20_000, adInFlight: true }),
    [],
  );

  // First bucket at 20s is exempt from 30s cooldown
  const first = agg.drainForLifecycle("background", { totalForegroundMs: 20_000, nowMs: 20_000, adInFlight: false });
  assert.equal(first.length, 1);
  assert.equal(first[0].balanceBefore, 1000);
  assert.equal(first[0].balanceAfter, 1300);
  assert.equal(first[0].sourceAd, 500);
  assert.equal(first[0].sinkTotal, 200);
  assert.equal(first[0].windowDurationMs, 15_000);

  // Second background within 30s is throttled
  assert.equal(agg.track("gold", 100, "gameplay", 1400, 25_000), true);
  assert.deepEqual(
    agg.drainForLifecycle("background", { totalForegroundMs: 25_000, nowMs: 35_000, adInFlight: false }),
    [],
  );

  // Background after 30s cooldown flushes
  const second = agg.drainForLifecycle("background", { totalForegroundMs: 55_000, nowMs: 55_000, adInFlight: false });
  assert.equal(second.length, 1);
  assert.equal(second[0].sourceTotal, 100);
  assert.equal(second[0].cumulativeSource, 600);

  // Persist & merge on restart with pre-restore delta
  const exported = agg.exportTotalsJson();
  const restarted = new CurrencyAggregator();
  restarted.track("gold", 50, "iap", 1450, 1_000);
  assert.equal(restarted.mergeRestoredTotalsJson(exported), true);
  const flushed = restarted.drainForLifecycle("session_end", { totalForegroundMs: 2_000, nowMs: 2_000, force: true });
  assert.equal(flushed[0].cumulativeSource, 650);
  assert.equal(flushed[0].cumulativeSourceAd, 500);
  assert.equal(flushed[0].cumulativeSpent, 200);
  assert.equal(flushed[0].sourceIap, 50);
});

test("GameAlgoRestClient persists currency totals across restarts and isolates live vs debug namespaces", async () => {
  const storage = memoryStorage();
  const uploaded: Array<{ eventType: string; isDebug?: boolean; payload?: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return new Response(JSON.stringify({
        contextId: "ctx-rest-1",
        gameId: "game-1",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 300,
        serverTime: "2026-12-15T00:00:00.000Z",
        experiments: [],
        configFiles: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/events/batch")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { events: typeof uploaded };
      uploaded.push(...parsed.events);
      return new Response(JSON.stringify({ ok: true, accepted: parsed.events.length, rejected: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // Live session 1
  const client1 = new GameAlgoRestClient({
    baseUrl: "https://sdk.example.test",
    gameKey: "ga_live_econ",
    userId: "user-1",
    experimentIntegrationVersion: 1,
    isDebug: false,
    storage,
    fetchImpl,
  });
  await client1.waitForReady();
  assert.equal(client1.trackCurrencyGain("gold", 1e16, "ad", 1e16), true);
  assert.equal(client1.trackCurrencySpend("gold", 2e15, 8e15), true);
  client1.tracker.trackSessionEnd();
  await client1.tracker.flush();
  client1.tracker.close();

  // Live session 2 (restarted client sharing storage) -> lifetime totals continue
  const client2 = new GameAlgoRestClient({
    baseUrl: "https://sdk.example.test",
    gameKey: "ga_live_econ",
    userId: "user-1",
    experimentIntegrationVersion: 1,
    isDebug: false,
    storage,
    fetchImpl,
  });
  await client2.waitForReady();
  assert.equal(client2.trackCurrency("gold", 5e15, "gameplay", 1.3e16), true);
  client2.tracker.trackSessionEnd();
  await client2.tracker.flush();
  client2.tracker.close();

  // Debug client for SAME user -> isolated totals starting from 0
  const debugClient = new GameAlgoRestClient({
    baseUrl: "https://sdk.example.test",
    gameKey: "ga_live_econ",
    userId: "user-1",
    experimentIntegrationVersion: 1,
    isDebug: true,
    storage,
    fetchImpl,
  });
  await debugClient.waitForReady();
  assert.equal(debugClient.trackCurrency("gold", 99, "ad", 99), true);
  debugClient.tracker.trackSessionEnd();
  await debugClient.tracker.flush();
  debugClient.tracker.close();

  const summaries = uploaded.filter((e) => e.eventType === "currency_summary");
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0].payload?.cumulativeSource, 1e16);
  assert.equal(summaries[0].payload?.cumulativeSpent, 2e15);
  assert.equal(summaries[1].payload?.cumulativeSource, 1.5e16);
  assert.equal(summaries[1].payload?.cumulativeSourceAd, 1e16);
  assert.equal(summaries[1].payload?.cumulativeSpent, 2e15);
  assert.equal(summaries[2].isDebug, true);
  assert.equal(summaries[2].payload?.cumulativeSource, 99);
  assert.equal(summaries[2].payload?.cumulativeSpent, 0);
});
