import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoWebClient, GamePropelTapTapH5Client } from "./index.ts";
import type { GameAlgoStorage } from "../../rest-api/src/types.ts";

const VALID_PLACEMENT_ID = "gap_0123456789abcdef0123456789abcdef";

function createHarness() {
  const stored = new Map<string, string>();
  const storage: GameAlgoStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => { stored.set(key, value); },
    removeItem: (key) => { stored.delete(key); },
  };
  const batches: Array<Array<{ eventType: string; payload?: Record<string, unknown> }>> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return new Response(JSON.stringify({
        contextId: "ctx-ad-tracking-v3",
        gameId: "game-h5-v3",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 300,
        experiments: [],
        configFiles: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/events/batch")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        events?: Array<{ eventType: string; payload?: Record<string, unknown> }>;
      };
      batches.push(parsed.events ?? []);
      return new Response(JSON.stringify({ ok: true, accepted: parsed.events?.length ?? 0, stored: parsed.events?.length ?? 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const client = GamePropelTapTapH5Client.init({
    baseUrl: "https://sdk.example.test",
    gameKey: "ga_live_h5_v3_tracking",
    userId: "h5-v3-user",
    experimentIntegrationVersion: 1,
    storage,
    fetchImpl,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    eventFlushIntervalMs: 0,
  });
  return {
    client,
    batches,
    allEvents: () => batches.flat(),
  };
}

test("TapTap H5 v3 removes playback wrappers and never touches tap.createRewardedVideoAd", async (t) => {
  const prevTap = (globalThis as Record<string, unknown>).tap;
  let nativeCreateCalls = 0;
  (globalThis as Record<string, unknown>).tap = {
    createRewardedVideoAd() {
      nativeCreateCalls += 1;
      throw new Error("SDK must never call tap.createRewardedVideoAd");
    },
  };
  const h = createHarness();
  t.after(() => {
    h.client.close();
    if (prevTap === undefined) delete (globalThis as Record<string, unknown>).tap;
    else (globalThis as Record<string, unknown>).tap = prevTap;
  });

  await h.client.waitForReady();
  assert.equal("createAdSpace" in GameAlgoWebClient.prototype, false);
  assert.equal("showRewardVideoAd" in GameAlgoWebClient.prototype, false);
  assert.equal("createAdSpace" in h.client, false);
  assert.equal("showRewardVideoAd" in h.client, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(nativeCreateCalls, 0);
});

test("trackRewardAdClose extracts trackId, sets rewarded, deduplicates trackId, and flushes pending ad_offer", async (t) => {
  const h = createHarness();
  t.after(() => h.client.close());
  await h.client.waitForReady();

  assert.equal(h.client.trackAdOffer(VALID_PLACEMENT_ID, { scene: "revive" }), true);
  const callerPayload = { scene: "revive", trackId: "stale-caller-track" };

  // 1. Completed view with JSON-encoded extra trackId
  assert.equal(
    h.client.trackRewardAdClose(
      VALID_PLACEMENT_ID,
      { isEnded: true, extra: JSON.stringify({ trackId: "tap_trk_001" }) },
      callerPayload,
    ),
    true,
  );
  // Caller object must not be mutated
  assert.equal(callerPayload.trackId, "stale-caller-track");

  // 2. Duplicate callback with the same trackId is ignored
  assert.equal(
    h.client.trackRewardAdClose(VALID_PLACEMENT_ID, { isEnded: true, trackId: "tap_trk_001" }),
    false,
  );

  // 3. Early close (isEnded=false) still tracks ad_view with rewarded=false
  assert.equal(
    h.client.trackRewardAdClose(VALID_PLACEMENT_ID, { isEnded: false, track_id: "tap_trk_002" }),
    true,
  );

  // 4. Unregistered placement ID falls back gracefully with adType="reward"
  assert.equal(
    h.client.trackRewardAdClose("revive_legacy", { isEnded: true, trackId: "tap_trk_003" }),
    true,
  );

  await h.client.flush();
  const events = h.allEvents();
  const offers = events.filter((e) => e.eventType === "ad_offer");
  const views = events.filter((e) => e.eventType === "ad_view");
  assert.equal(offers.length, 1);
  assert.equal(offers[0].payload?.offerCount, 1);
  assert.equal(views.length, 3);

  assert.equal(views[0].payload?.adPlacementId, VALID_PLACEMENT_ID);
  assert.equal(views[0].payload?.network, "taptap");
  assert.equal(views[0].payload?.revenue, 0);
  assert.equal(views[0].payload?.trackId, "tap_trk_001");
  assert.equal(views[0].payload?.rewarded, true);

  assert.equal(views[1].payload?.trackId, "tap_trk_002");
  assert.equal(views[1].payload?.rewarded, false);

  assert.equal(views[2].payload?.adPlacementUnregistered, true);
  assert.equal(views[2].payload?.adType, "reward");
  assert.equal(views[2].payload?.trackId, "tap_trk_003");
});

test("trackAdFail normalizes native error objects, Error instances, and explicit reason codes", async (t) => {
  const h = createHarness();
  t.after(() => h.client.close());
  await h.client.waitForReady();

  assert.equal(h.client.trackAdOffer(VALID_PLACEMENT_ID, { scene: "shop" }), true);
  assert.equal(
    h.client.trackAdFail(VALID_PLACEMENT_ID, { errCode: 1004, errMsg: "no suitable ad" }, { scene: "shop" }),
    true,
  );
  assert.equal(
    h.client.trackAdFail(VALID_PLACEMENT_ID, "load_failed", { errorCode: 1003, errorMessage: "network error" }),
    true,
  );
  const timeoutErr = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
  assert.equal(h.client.trackAdFail(VALID_PLACEMENT_ID, timeoutErr), true);

  await h.client.flush();
  const fails = h.allEvents().filter((e) => e.eventType === "ad_fail");
  assert.equal(fails.length, 3);

  assert.equal(fails[0].payload?.reason, "no_fill");
  assert.equal(fails[0].payload?.errorCode, 1004);
  assert.equal(fails[0].payload?.errorMessage, "no suitable ad");
  assert.equal(fails[0].payload?.scene, "shop");

  assert.equal(fails[1].payload?.reason, "load_failed");
  assert.equal(fails[1].payload?.errorCode, 1003);

  assert.equal(fails[2].payload?.reason, "load_timeout");
  assert.equal(fails[2].payload?.errorMessage, "request timed out");
});
