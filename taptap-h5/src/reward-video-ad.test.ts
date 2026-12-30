import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { GameAlgoWebClient, type GameAlgoRewardVideoAdOptions, type GameAlgoStorage, type GameAlgoWebClientOptions } from "./index.ts";
import type { GameEvent } from "../../rest-api/src/types.ts";

const placement = `gap_${"a".repeat(32)}`;
type Callback = (...values: unknown[]) => void;

function nativeAd() {
  const calls: string[] = [];
  const closes = new Set<Callback>();
  const errors = new Set<Callback>();
  const loads = new Set<Callback>();
  const closeCallbacks: Callback[] = [];
  const ad = {
    load: async () => { calls.push("load"); },
    show: async () => { calls.push("show"); },
    onLoad(callback: Callback) { calls.push("onLoad"); loads.add(callback); },
    offLoad(callback: Callback) { calls.push("offLoad"); loads.delete(callback); },
    onClose(callback: Callback) { calls.push("onClose"); closes.add(callback); closeCallbacks.push(callback); },
    onError(callback: Callback) { calls.push("onError"); errors.add(callback); },
    offClose(callback: Callback) { calls.push("offClose"); closes.delete(callback); },
    offError(callback: Callback) { calls.push("offError"); errors.delete(callback); },
    destroy() { calls.push("destroy"); },
  };
  return {
    ad, calls, closeCallbacks,
    loaded: () => { for (const callback of [...loads]) callback(); },
    close: (...values: unknown[]) => { for (const callback of [...closes]) callback(...values); },
    error: (...values: unknown[]) => { for (const callback of [...errors]) callback(...values); },
  };
}

async function harness(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "tap");
  const ads: ReturnType<typeof nativeAd>[] = [];
  const createdUnits: string[] = [];
  const host = {
    createRewardedVideoAd(options: { adUnitId: string }) {
      assert.equal(this, host);
      assert.ok(options.adUnitId);
      createdUnits.push(options.adUnitId);
      const native = nativeAd();
      ads.push(native);
      return native.ad;
    },
  };
  Object.defineProperty(globalThis, "tap", { configurable: true, value: host });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "tap", original);
    else Reflect.deleteProperty(globalThis, "tap");
  });
  const values = new Map<string, string>();
  const storage: GameAlgoStorage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
  const requests: Array<{ events: GameEvent[]; keepalive?: boolean }> = [];
  const logs: string[] = [];
  const makeClient = (overrides: Partial<GameAlgoWebClientOptions> = {}) => new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example", gameKey: "ga_live_ad_test", experimentIntegrationVersion: 1,
    autoLifecycle: false, eventFlushIntervalMs: 0, preloadConfigFiles: false,
    storage, logger: (message) => { logs.push(message); },
    fetchImpl: async (input, init = {}) => {
      const body = JSON.parse(String(init.body ?? "{}"));
      if (String(input).endsWith("/v1/config")) return Response.json({
        contextId: "ctx-ad", gameId: "ad-test", configVersion: "1",
        ttlSeconds: 60, experiments: [], configFiles: [],
      });
      if (String(input).endsWith("/v1/events/batch")) {
        requests.push({ events: body.events, keepalive: init.keepalive });
        return Response.json({ ok: true, accepted: body.events.length });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    },
    ...overrides,
  });
  const client = makeClient();
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);
  return { client, makeClient, host, ads, createdUnits, requests, logs, events: () => requests.flatMap((r) => r.events).filter((e) => e.eventType === "ad_view") };
}

test("TapTap wrapper preserves raw close arguments, reports once before game logic and flushes urgently", async (t) => {
  const h = await harness(t);
  const raw = { isEnded: false, code: 500, msg: "early close" };
  const extra = { extra: JSON.stringify({ track_id: "  original+/=  " }) };
  const payload = { source: "revive", trackId: "stale", detail: { level: 2 } };
  const order: string[] = [];
  const track = h.client.tracker.trackAdPlacement.bind(h.client.tracker);
  h.client.tracker.trackAdPlacement = (...args: Parameters<typeof track>) => {
    order.push("track");
    return track(...args);
  };
  await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose(result, second) {
    order.push("game");
    assert.equal(result, raw);
    assert.equal(second, extra);
  } }, payload);
  assert.deepEqual(h.ads[0].calls.filter((c) => c === "load" || c === "show"), ["load", "show"]);
  const retainedClose = h.ads[0].closeCallbacks[0];
  assert.equal(h.events().length, 0, "load/show are not exposure boundaries; Promise resolves before close");
  payload.source = "mutated";
  payload.detail.level = 99;
  h.ads[0].close(raw, extra);
  retainedClose({ isEnded: true, trackId: "duplicate" });
  assert.deepEqual(order, ["track", "game"]);
  // No manual flush: the critical-event path must deliver even with its timer disabled.
  for (let i = 0; i < 10 && h.events().length === 0; i++) await new Promise(setImmediate);
  assert.equal(h.events().length, 1);
  assert.deepEqual(h.events()[0].payload, {
    source: "revive", detail: '{"level":2}', trackId: "  original+/=  ",
    adPlacementId: placement, revenue: 0, network: "taptap", rewarded: false,
    adElapsedMs: h.events()[0].payload?.adElapsedMs, adElapsedSource: "show_call_to_close",
  });
  assert.ok(Number.isSafeInteger(h.events()[0].payload?.adElapsedMs));
  assert.ok(Number(h.events()[0].payload?.adElapsedMs) >= 0);
  assert.equal(h.events()[0].contextId, "ctx-ad");
  assert.equal(h.requests.find((r) => r.events.some((e) => e.eventType === "ad_view"))?.keepalive, true);
  assert.equal(h.ads[0].calls.filter((c) => c === "destroy").length, 0, "normal close preserves the reusable native ad");
});

test("missing track ID still reports without a stale ID; each playback has its own close guard", async (t) => {
  const h = await harness(t);
  let closes = 0;
  for (const result of [undefined, { isEnded: true, trackId: "real-second" }]) {
    await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose() { closes++; } }, { trackId: "stale" });
    h.ads.at(-1)!.close(result);
    h.ads.at(-1)!.close(result);
  }
  await h.client.flush();
  assert.equal(closes, 2);
  assert.equal(h.events().length, 2);
  assert.equal(h.events()[0].payload?.trackId, undefined);
  assert.equal(h.events()[1].payload?.trackId, "real-second");
  assert.ok(h.logs.some((l) => l.includes("hasTrackId=false")));
});

test("native onError is forwarded once without exposure; a queued later close still reports", async (t) => {
  const h = await harness(t);
  const errors: unknown[][] = [];
  const error = { errCode: 1001 };
  let closes = 0;
  await h.client.showRewardVideoAd(placement, {
    adUnitId: "native-unit", onError: (...args) => { errors.push(args); }, onClose() { closes++; },
  });
  h.ads[0].error(error, "raw-detail");
  h.ads[0].error({ errCode: 1002 });
  await h.client.flush();
  assert.equal(h.events().length, 0);
  assert.deepEqual(errors, [[error, "raw-detail"]]);
  h.ads[0].closeCallbacks[0]({ isEnded: false, trackId: "late-close" });
  await h.client.flush();
  assert.equal(closes, 1);
  assert.equal(h.events()[0].payload?.trackId, "late-close");
  assert.equal(h.ads[0].calls.filter((c) => c === "destroy").length, 0);
});

test("native creation/load/show failures reject without synthetic callbacks or exposure", async (t) => {
  for (const phase of ["create", "load", "show"] as const) {
    await t.test(phase, async (t) => {
      const h = await harness(t);
      const error = new Error(phase);
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        if (phase === "create") throw error;
        const ad = create.call(this, options);
        ad[phase] = async () => { throw error; };
        return ad;
      };
      const unexpected = () => { assert.fail("must not invent host callbacks"); };
      await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose: unexpected, onError: unexpected }), (e) => e === error);
      await h.client.flush();
      assert.equal(h.events().length, 0);
      if (phase !== "create") assert.equal(h.ads[0].calls.filter((c) => c === "destroy").length, 0, "a load/show rejection permits a later explicit retry");
    });
  }
});

test("a stale prepared ad reloads and retries once, ignoring the failed attempt's callbacks", async t => {
  for (const failure of ["throw", "reject"] as const) {
    await t.test(failure, async t => {
      const h = await harness(t);
      const space = h.client.createAdSpace({ adUnitId: "native-unit" });
      await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
      const native = h.ads[0];
      const error = new Error("cached ad unavailable");
      let shows = 0;
      native.ad.show = () => {
        native.calls.push("show");
        if (++shows === 1) {
          if (failure === "throw") throw error;
          native.error(error, "first-attempt");
          return Promise.reject(error);
        }
        return Promise.resolve();
      };
      let closes = 0;
      const errors: unknown[][] = [];
      const payload = { source: "supply" };
      const showing = space.show(placement, { onClose() { closes++; }, onError: (...args) => { errors.push(args); } }, payload);
      assert.equal(shows, 1, "a cached ad still starts in the click stack");
      payload.source = "changed";
      await showing;
      assert.deepEqual(native.calls.filter(c => c === "load" || c === "show"), ["load", "show", "load", "show"]);
      assert.equal(h.ads.length, 1, "recovery reuses the native object");
      assert.deepEqual(errors, [], "a recovered request does not surface an intermediate business error");
      native.closeCallbacks[0]({ trackId: "failed-attempt" });
      await h.client.flush();
      assert.equal(h.events().length, 0, "a retained callback from the failed show cannot finish the retry");
      native.close({ isEnded: false, trackId: "retry-close" });
      native.close({ isEnded: false, trackId: "retry-close" });
      await h.client.flush();
      assert.equal(closes, 1);
      assert.equal(h.events().length, 1);
      assert.equal(h.events()[0].payload?.source, "supply");
      assert.equal(h.events()[0].payload?.trackId, "retry-close");
      assert.equal(h.logs.filter(line => line.includes("reloading for one retry")).length, 1);
    });
  }
});

test("two unsuccessful shows preserve the final rejection and forward only its raw native error once", async t => {
  const h = await harness(t);
  const first = new Error("first show");
  const final = new Error("second show");
  const raw = { errCode: 1004, errMsg: "no ad" };
  const create = h.host.createRewardedVideoAd;
  let shows = 0;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.show = async () => {
      h.ads[0].calls.push("show");
      const error = ++shows === 1 ? first : final;
      h.ads[0].error(shows === 1 ? first : raw, "native-detail");
      h.ads[0].error(error, "duplicate-error");
      throw error;
    };
    return ad;
  };
  const errors: unknown[][] = [];
  await assert.rejects(h.client.showRewardVideoAd(placement, {
    adUnitId: "native-unit", onError: (...args) => { errors.push(args); }, onClose() { assert.fail("failed shows must not complete"); },
  }), error => error === final);
  assert.equal(shows, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 2);
  assert.deepEqual(errors, [[raw, "native-detail"]]);
  h.ads[0].error(first);
  await h.client.flush();
  assert.equal(errors.length, 1);
  assert.equal(h.events().length, 0);
});

test("a recovery load failure ends the request without another show or retry loop", async t => {
  for (const failure of ["reject", "event"] as const) {
    await t.test(failure, async t => {
      const h = await harness(t);
      const error = new Error("reload failed");
      const create = h.host.createRewardedVideoAd;
      let loads = 0;
      let shows = 0;
      h.host.createRewardedVideoAd = function(options) {
        const ad = create.call(this, options);
        ad.load = async () => {
          if (++loads === 1) return;
          if (failure === "event") h.ads[0].error(error, "reload-detail");
          else throw error;
        };
        ad.show = async () => { shows++; throw new Error("stale show"); };
        return ad;
      };
      const errors: unknown[][] = [];
      const showing = h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onError: (...args) => { errors.push(args); } });
      if (failure === "reject") await assert.rejects(showing, e => e === error);
      else await showing;
      assert.equal(loads, 2);
      assert.equal(shows, 1);
      assert.deepEqual(errors, failure === "event" ? [[error, "reload-detail"]] : []);
      await h.client.flush();
      assert.equal(h.events().length, 0);
    });
  }
});

test("recovery keeps the shared host lock and client.close prevents the retry show", async t => {
  for (const finish of ["resume", "close"] as const) {
    await t.test(finish, async t => {
      const h = await harness(t);
      const other = h.makeClient();
      t.after(() => other.close());
      const pending = deferred();
      const create = h.host.createRewardedVideoAd;
      let loads = 0;
      let shows = 0;
      h.host.createRewardedVideoAd = function(options) {
        const ad = create.call(this, options);
        ad.load = () => ++loads === 1 ? Promise.resolve() : pending.promise;
        ad.show = async () => { if (++shows === 1) throw new Error("stale ad"); };
        return ad;
      };
      const showing = h.client.showRewardVideoAd(placement, { adUnitId: "native-unit" });
      await waitUntil(() => loads === 2);
      await assert.rejects(other.showRewardVideoAd(placement, { adUnitId: "native-unit" }), /busy/);
      await assert.rejects(other.showRewardVideoAd(placement, { adUnitId: "other-unit" }), /busy/);
      if (finish === "close") h.client.close();
      pending.resolve();
      if (finish === "close") {
        await assert.rejects(showing, /client is closed/);
        assert.equal(shows, 1);
        assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
      } else {
        await showing;
        assert.equal(shows, 2);
        h.ads[0].close({ trackId: "after-recovery" });
      }
    });
  }
});

test("a real close followed by a rejected show is still reported once without reopening the ad", async t => {
  const h = await harness(t);
  const error = new Error("late show rejection");
  const create = h.host.createRewardedVideoAd;
  let shows = 0;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.show = async () => {
      shows++;
      h.ads[0].close({ isEnded: false, trackId: "already-closed" });
      throw error;
    };
    return ad;
  };
  let closes = 0;
  await assert.rejects(h.client.showRewardVideoAd(placement, {
    adUnitId: "native-unit", onClose() { closes++; },
  }), e => e === error);
  await h.client.flush();
  assert.equal(shows, 1);
  assert.equal(closes, 1);
  assert.equal(h.events().length, 1);
  assert.equal(h.logs.some(line => line.includes("reloading for one retry")), false);
});

test("load error events skip show; cleanup-generated close never creates an exposure", async (t) => {
  const h = await harness(t);
  const create = h.host.createRewardedVideoAd;
  let errors = 0;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = async () => { h.ads[0].error("no fill"); };
    ad.destroy = () => { h.ads[0].close({ isEnded: false, trackId: "cleanup-only" }); };
    return ad;
  };
  await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onError() { errors++; } });
  await h.client.flush();
  assert.equal(errors, 1);
  assert.equal(h.ads[0].calls.includes("show"), false);
  assert.equal(h.events().length, 0);
});

test("game, telemetry and cleanup exceptions stay isolated", async (t) => {
  const h = await harness(t);
  let callbacks = 0;
  await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose() { callbacks++; throw new Error("game"); } });
  h.ads[0].ad.offClose = () => { throw new Error("offClose"); };
  h.ads[0].ad.destroy = () => { throw new Error("destroy"); };
  assert.doesNotThrow(() => h.ads[0].close({ trackId: "first" }));
  await h.client.flush();
  assert.equal(h.events().length, 1);
  h.client.tracker.trackAdPlacement = () => { throw new Error("telemetry"); };
  await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", async onClose() { callbacks++; throw new Error("async game"); } });
  assert.doesNotThrow(() => h.ads[1].close({ trackId: "second" }));
  await new Promise(setImmediate);
  assert.equal(callbacks, 2);
  assert.ok(h.logs.some((l) => l.includes("ad_view enqueue failed")));
  assert.equal(h.logs.filter((l) => l.includes("business callback failed")).length, 2);
  await h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose() { callbacks++; } });
  assert.doesNotThrow(() => h.ads.at(-1)!.close({ get trackId() { throw new Error("host result getter"); } }));
  assert.equal(callbacks, 3, "callback parsing errors must not block game cleanup");
});

test("client.close releases pending ads and makes retained host callbacks inert", async (t) => {
  const h = await harness(t);
  let resolve!: () => void;
  const loading = new Promise<void>((done) => { resolve = done; });
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = () => loading;
    return ad;
  };
  const pending = h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose() { assert.fail("closed"); } });
  h.client.close();
  h.ads[0].close({ trackId: "after-client-close" });
  resolve();
  await assert.rejects(pending, /client is closed/);
  assert.equal(h.ads[0].calls.includes("show"), false);
  assert.equal(h.ads[0].calls.filter((c) => c === "destroy").length, 1);
  assert.equal(h.events().length, 0);
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "native-unit" }), /client is closed/);
});

test("invalid arguments and missing host reject before creating an ad", async (t) => {
  const h = await harness(t);
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: " " }), /options/);
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "native-unit", onClose: true } as unknown as GameAlgoRewardVideoAdOptions), /options/);
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "native-unit" }, [] as never), /payload/);
  assert.equal(h.ads.length, 0);
  const unregisteredShow = h.client.showRewardVideoAd("name-not-id", { adUnitId: "native-unit" });
  await waitUntil(() => h.ads.length === 1 && h.ads[0].calls.includes("show"));
  h.ads[0].close({ isEnded: true, extra: JSON.stringify({ track_id: "unregistered-track" }) });
  await unregisteredShow;
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.adPlacementId, undefined);
  assert.equal(h.events()[0].payload?.adPlacementUnregistered, true);
  assert.equal(h.events()[0].payload?.placement, "name-not-id");
  assert.equal(h.events()[0].payload?.adType, "reward");
  assert.equal(h.events()[0].payload?.trackId, "unregistered-track");
  Reflect.deleteProperty(globalThis, "tap");
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "native-unit" }), /unavailable/);
});

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail("automatic ad preparation did not reach the expected state");
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("ad-space handles return before automatic preparation and early clicks still load/show", async (t) => {
  const h = await harness(t);
  const options = { adUnitId: "native-unit" };
  const space = h.client.createAdSpace(options);
  assert.equal(space, h.client.createAdSpace({ adUnitId: "native-unit" }));
  options.adUnitId = "changed-after-creation";
  assert.equal(h.ads.length, 0, "a logical handle does not request an ad");
  await space.show(placement);
  assert.deepEqual(h.createdUnits, ["native-unit"]);
  assert.deepEqual(h.ads[0].calls.filter(c => c === "load" || c === "show"), ["load", "show"]);
  h.ads[0].close({ trackId: "direct-space" });
  await h.client.flush();
  assert.equal(h.events().length, 1);
});

test("startup automatically prepares one ad without manual preload or exposure", async t => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  assert.equal("preload" in space, false);
  assert.equal("preloadRewardVideoAd" in h.client, false);
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 1);
  assert.equal(h.ads[0].calls.includes("show"), false);
  assert.equal(h.ads[0].calls.includes("onClose"), false);
  assert.equal(h.events().length, 0);
  const showing = space.show(placement);
  assert.equal(h.ads[0].calls.at(-1), "show", "a prepared ad is shown in the click stack");
  await showing;
  h.ads[0].close({ isEnded: false, trackId: "auto-first" });
  await waitUntil(() => h.ads[0].calls.filter(c => c === "load").length === 2);
  assert.equal(h.ads[0].calls.includes("destroy"), false);
  await h.client.flush();
  assert.equal(h.events().length, 1, "preparing the next ad is not an exposure");
});

test("successive business placements reuse one ad and retained callbacks keep their original context", async (t) => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  const second = `gap_${"b".repeat(32)}`;
  const callbacks: string[] = [];
  const payload = { level: 1 };
  await space.show(placement, { onClose() { callbacks.push("first"); } }, payload);
  const oldClose = h.ads[0].closeCallbacks[0];
  payload.level = 99;
  h.ads[0].close({ trackId: "space-first" });
  await space.show(second, { onClose() { callbacks.push("second"); } }, { level: 2 });
  oldClose({ trackId: "stale-first" });
  await assert.rejects(space.show(placement), /busy/, "an old callback cannot unlock a newer playback");
  h.ads[0].close({ trackId: "space-second" });
  await h.client.flush();
  assert.deepEqual(callbacks, ["first", "second"]);
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 2);
  assert.deepEqual(h.events().map(e => [e.payload?.adPlacementId, e.payload?.level]), [[placement, 1], [second, 2]]);
});

test("a click joins automatic preparation instead of issuing another native load", async t => {
  const h = await harness(t);
  const pending = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = () => { h.ads[0].calls.push("load"); return pending.promise; };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);
  const showing = space.show(placement);
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 1);
  assert.equal(h.ads[0].calls.includes("show"), false);
  pending.resolve(); await showing;
  assert.equal(h.ads[0].calls.filter(c => c === "show").length, 1);
  h.ads[0].close({ trackId: "joined-automatic-load" });
});

test("background preparation never steals another unit and explicit playback switches only while idle", async t => {
  const h = await harness(t);
  const first = h.client.createAdSpace({ adUnitId: "native-unit" });
  const second = h.client.createAdSpace({ adUnitId: "other-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  assert.deepEqual(h.createdUnits, ["native-unit"]);
  await first.show(placement);
  await assert.rejects(second.show(placement), /busy/);
  assert.equal(h.ads[0].calls.includes("destroy"), false);
  h.ads[0].close({ trackId: "before-switch" });
  await second.show(placement);
  assert.deepEqual(h.createdUnits, ["native-unit", "other-unit"]);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.equal(h.ads[1].calls.filter(c => c === "load").length, 1);
  h.ads[1].close({ trackId: "after-switch" });
});

test("an idle host's automatic next-load notification is reused without another manual load", async (t) => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await space.show(placement);
  h.ads[0].close({ trackId: "auto-first" });
  h.ads[0].loaded();
  const next = space.show(placement);
  assert.equal(h.ads[0].calls.at(-1), "show");
  await next;
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 1);
  h.ads[0].close({ trackId: "auto-second" });
});

test("failed automatic preparation does not loop and the next click retries the same instance", async t => {
  const h = await harness(t);
  let loads = 0;
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = async () => { if (++loads === 1) throw new Error("no fill"); };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload failed")));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(loads, 1);
  assert.equal(h.events().length, 0);
  await space.show(placement);
  assert.equal(loads, 2);
  assert.equal(h.ads.length, 1);
  h.ads[0].close({ trackId: "after-automatic-failure" });
});

test("native errors during automatic preparation produce neither business callbacks nor exposure", async t => {
  const h = await harness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = async () => { h.ads[0].error({ errCode: 1001 }); };
    return ad;
  };
  h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload failed")));
  assert.equal(h.events().length, 0);
  assert.equal(h.ads[0].calls.includes("onClose"), false);
  assert.equal(h.ads[0].calls.includes("show"), false);
});

test("event-only automatic preparation and a waiting click finish on native onLoad", async t => {
  const h = await harness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = (() => { h.ads[0].calls.push("load"); }) as typeof ad.load;
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);
  const showing = space.show(placement);
  assert.equal(h.ads[0].calls.includes("show"), false);
  h.ads[0].loaded(); await showing;
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 1);
  h.ads[0].close({ trackId: "event-only-auto" });
});

test("closing the client retires pending automatic preparation and prevents a later show", async t => {
  const h = await harness(t);
  const pending = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = () => { h.ads[0].calls.push("load"); return pending.promise; };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);
  h.client.close(); pending.resolve();
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.throws(() => h.client.createAdSpace({ adUnitId: "native-unit" }), /client is closed/);
  await assert.rejects(space.show(placement), /client is closed/);
  assert.equal(h.ads[0].calls.includes("show"), false);
});

test("multiple WebClients share the host lock and retain an instance while another client owns it", async (t) => {
  const h = await harness(t);
  const other = h.makeClient();
  t.after(() => other.close());
  assert.equal(await other.waitForReady(), true);
  const first = h.client.createAdSpace({ adUnitId: "native-unit" });
  const second = other.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  assert.equal(h.ads.length, 1);
  await first.show(placement);
  await assert.rejects(second.show(placement), /busy/);
  h.ads[0].close({ trackId: "owner-first" });
  h.client.close();
  assert.equal(h.ads[0].calls.includes("destroy"), false);
  await second.show(placement);
  h.ads[0].close({ trackId: "owner-second" });
  other.close();
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
});

test("hosts without offClose retire safely instead of accumulating playback listeners", async (t) => {
  const h = await harness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    Reflect.deleteProperty(ad, "offClose");
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await space.show(placement);
  h.ads[0].close({ trackId: "no-off-first" });
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  await space.show(placement);
  h.ads[1].close({ trackId: "no-off-second" });
  await h.client.flush();
  assert.equal(h.events().length, 2);
});

test("invalid ad-space input fails before creating an ad", async (t) => {
  const h = await harness(t);
  assert.throws(() => h.client.createAdSpace({ adUnitId: " " }), /options/);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await assert.rejects(space.show(placement, null as never), /options/);
  await assert.rejects(space.show(placement, [] as never), /options/);
  assert.equal(h.ads.length, 0);
});

test("a close received before native show is not an exposure or a game completion", async (t) => {
  const h = await harness(t);
  const pending = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = () => pending.promise;
    return ad;
  };
  let closes = 0;
  const showing = h.client.createAdSpace({ adUnitId: "native-unit" }).show(placement, { onClose() { closes++; } });
  h.ads[0].close({ trackId: "before-show" });
  assert.equal(closes, 0);
  pending.resolve();
  await showing;
  h.ads[0].close({ trackId: "after-show" });
  await h.client.flush();
  assert.equal(closes, 1);
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-show"]);
});

test("a prior close redelivered to the current listener cannot complete the next playback", async (t) => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  let closes = 0;
  await space.show(placement, { onClose() { closes++; } });
  h.ads[0].close({ trackId: "replayed-track" });
  await space.show(placement, { onClose() { closes++; } });
  h.ads[0].close({ trackId: "replayed-track" });
  assert.equal(closes, 1);
  await assert.rejects(space.show(placement), /busy/);
  h.ads[0].close({ trackId: "new-track" });
  await h.client.flush();
  assert.equal(closes, 2);
  assert.equal(h.events().length, 2);
});

test("closing an active owner retires the host instance even when another client preloaded it", async (t) => {
  const h = await harness(t);
  const other = h.makeClient();
  t.after(() => other.close());
  await other.waitForReady();
  other.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  await h.client.createAdSpace({ adUnitId: "native-unit" }).show(placement);
  h.client.close();
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  await other.createAdSpace({ adUnitId: "native-unit" }).show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[0].closeCallbacks[0]({ trackId: "closed-owner" });
  h.ads[1].close({ trackId: "new-owner" });
  await other.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["new-owner"]);
});

test("closing one owner preserves another owner's automatic preparation", async t => {
  const h = await harness(t);
  const other = h.makeClient(); t.after(() => other.close()); await other.waitForReady();
  const pending = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = () => { h.ads[0].calls.push("load"); return pending.promise; };
    return ad;
  };
  h.client.createAdSpace({ adUnitId: "native-unit" });
  const space = other.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);
  h.client.close();
  assert.equal(h.ads[0].calls.includes("destroy"), false);
  pending.resolve();
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  await space.show(placement);
  assert.equal(h.ads.length, 1);
  h.ads[0].close({ trackId: "remaining-automatic-owner" });
});

test("a missing track ID remains reportable on every playback even if the host reuses its result object", async (t) => {
  const h = await harness(t);
  const result = { isEnded: true };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  for (let i = 0; i < 2; i++) {
    await space.show(placement);
    h.ads[0].close(result);
  }
  await h.client.flush();
  assert.equal(h.events().length, 2);
});

test("a timed-out load releases the slot and permits a later explicit retry", async (t) => {
  const h = await harness(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => new Promise<void>(() => {});
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  const pending = assert.rejects(space.show(placement), /load timed out/);
  t.mock.timers.tick(30_000);
  await pending;
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ trackId: "after-timeout" });
});

test("a real close before identity hydration stays queued with its original timestamp until identity/context arrive", async (t) => {
  const h = await harness(t);
  const identity = deferred();
  let now = Date.parse("2026-11-11T05:00:00.000Z");
  const values = new Map();
  const sdk = h.makeClient({
    now: () => now,
    storage: {
      async getItem(key) {
        await identity.promise;
        if (key.endsWith(":user-id")) return "hydrated-real-user";
        return values.get(key);
      },
      setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); },
    },
  });
  t.after(() => sdk.close());
  const session = sdk.tracker.currentSessionId();
  let closes = 0;
  await sdk.createAdSpace({ adUnitId: "native-unit" }).show(placement, { onClose() { closes++; } });
  h.ads[0].close({ trackId: "before-identity" });
  h.ads[0].closeCallbacks[0]({ trackId: "duplicate-before-identity" });
  assert.equal(closes, 1);
  assert.ok(h.logs.some(line => line.includes("closed queued=true")));
  assert.equal(h.events().length, 0, "no fake user or context may be uploaded");
  now += 20_000;
  identity.resolve();
  await sdk.waitForReady();
  await sdk.tracker.flushUrgent();
  await sdk.tracker.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].userId, "hydrated-real-user");
  assert.equal(h.events()[0].sessionId, session);
  assert.equal(h.events()[0].contextId, "ctx-ad");
  assert.equal(h.events()[0].timestamp, "2026-11-11T05:00:00.000Z");
  assert.equal(h.events()[0].payload.trackId, "before-identity");
});

test("closing the client after a real cold-start close does not discard its buffered exposure", async t => {
  const h = await harness(t);
  const identity = deferred();
  const sdk = h.makeClient({
    storage: {
      async getItem() { await identity.promise; return undefined; },
      setItem() {}, removeItem() {},
    },
  });
  t.after(() => sdk.close());
  await sdk.createAdSpace({ adUnitId: "native-unit" }).show(placement);
  h.ads[0].close({ trackId: "completed-before-close" });
  sdk.close();
  identity.resolve();
  await sdk.waitForReady();
  await sdk.tracker.flushUrgent();
  await sdk.tracker.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload.trackId, "completed-before-close");
  assert.ok(h.logs.some(line => line.includes("ad_view identity buffered: count=1")));
  assert.ok(h.logs.some(line => line.includes("ad_view identity released: count=1")));
  assert.ok(h.logs.some(line => line.includes("ad_view upload ack: accepted=1")));
});

test("identity restoration failures report their stage without exposing stored values", async t => {
  const h = await harness(t);
  const sdk = h.makeClient({
    storage: {
      getItem(key) { if (key.endsWith(":user-id")) throw new TypeError("private-storage-detail"); return undefined; },
      setItem() {}, removeItem() {},
    },
  });
  t.after(() => sdk.close());
  assert.equal(await sdk.waitForReady(), false);
  assert.ok(h.logs.some(line => line.includes("initialization failed: stage=identity errorType=TypeError")));
  assert.ok(h.logs.every(line => !line.includes("private-storage-detail")));
  assert.equal(h.events().length, 0);
});

test("each real close prepares the next ad once without replaying or creating another native object", async t => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "native-unit" });
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  for (let i = 1; i <= 2; i++) {
    const showing = space.show(placement);
    assert.equal(h.ads[0].calls.at(-1), "show"); await showing;
    const result = { isEnded: i === 2, trackId: `automatic-next-${i}` };
    h.ads[0].close(result); h.ads[0].closeCallbacks[i-1](result);
    await waitUntil(() => h.ads[0].calls.filter(c => c === "load").length === i+1);
  }
  await h.client.flush();
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "show").length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "load").length, 3);
  assert.equal(h.events().length, 2);
});

test("closing before scheduled startup preparation never creates a native ad", async t => {
  const h = await harness(t);
  h.client.createAdSpace({ adUnitId: "native-unit" }); h.client.close();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.ads.length, 0);
});

test("late host injection is discovered for automatic preparation without a click", async t => {
  const h = await harness(t);
  const host = h.host;
  Reflect.deleteProperty(globalThis, "tap");
  h.client.createAdSpace({ adUnitId: "native-unit" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.ads.length, 0);
  Object.defineProperty(globalThis, "tap", {configurable:true,value:host});
  await waitUntil(() => h.logs.some(line => line.includes("automatic preload ready")));
  assert.equal(h.ads[0].calls.includes("show"), false);
  assert.equal(h.events().length, 0);
});

test("automatic preparation timeout is logged once and does not retry until a click", async t => {
  const h = await harness(t);
  t.mock.timers.enable({apis:["setTimeout"]});
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => new Promise<void>(() => {});
    return ad;
  };
  const space = h.client.createAdSpace({adUnitId:"native-unit"});
  t.mock.timers.tick(0);
  assert.equal(h.ads.length,1);
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(h.logs.filter(line=>line.includes("automatic preload failed")).length,1);
  assert.equal(h.ads[0].calls.filter(c=>c==="destroy").length,1);
  t.mock.timers.tick(60_000);
  assert.equal(h.ads.length,1);
  await space.show(placement);
  assert.equal(h.ads.length,2);
  h.ads[1].close({trackId:"after-automatic-timeout"});
});

async function timedHarness(t: TestContext) {
  const h = await harness(t);
  h.client.close();
  const clock = { now: 1000 };
  const client = h.makeClient({ now: () => clock.now });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);
  return { ...h, client, clock };
}

async function timedLifecycleHarness(t: TestContext) {
  const h = await timedHarness(t);
  h.client.close();
  const hideListeners = new Set<() => void>();
  const showListeners = new Set<() => void>();
  Object.assign(h.host, {
    onHide(cb: () => void) { hideListeners.add(cb); },
    offHide(cb: () => void) { hideListeners.delete(cb); },
    onShow(cb: () => void) { showListeners.add(cb); },
    offShow(cb: () => void) { showListeners.delete(cb); },
  });
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);
  return {
    ...h, client,
    hide: () => { for (const cb of hideListeners) cb(); },
    foreground: () => { for (const cb of showListeners) cb(); },
  };
}

test("TapTap ad elapsed excludes preload and business work, overrides stale fields and reports once", async t => {
  const h = await timedHarness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = async () => { h.clock.now += 5000; };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "timed-unit" });
  const payload = { adElapsedMs: 999999, adElapsedSource: "stale", source: "revive" };
  await space.show(placement, { onClose() { h.clock.now += 90_000; } }, payload);
  h.clock.now += 6250;
  h.ads[0].close({ isEnded: false, trackId: "timed-close" });
  h.ads[0].closeCallbacks[0]({ isEnded: true, trackId: "duplicate" });
  await h.client.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.adElapsedMs, 6250);
  assert.equal(h.events()[0].payload?.adElapsedSource, "show_call_to_close");
  assert.equal(h.events()[0].payload?.trackId, "timed-close");
  assert.deepEqual(payload, { adElapsedMs: 999999, adElapsedSource: "stale", source: "revive" });
});

test("TapTap ad elapsed restarts at the successful native show attempt after reload", async t => {
  const h = await timedHarness(t);
  let attempts = 0;
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.load = async () => { h.clock.now += 3000; };
    ad.show = async () => {
      if (++attempts === 1) { h.clock.now += 1000; throw new Error("stale ad"); }
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "retry-timed-unit" });
  await space.show(placement);
  assert.equal(attempts, 2);
  h.clock.now += 2000;
  h.ads[0].close({ trackId: "retry-timed-close" });
  await h.client.flush();
  assert.equal(h.events()[0].payload?.adElapsedMs, 2000, "failed attempt and recovery load are excluded");
});

test("TapTap synchronous close freezes elapsed time before native show returns", async t => {
  const h = await timedHarness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    ad.show = async () => {
      h.clock.now += 250;
      h.ads[0].close({ trackId: "sync-timed-close" });
      h.clock.now += 10_000;
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "sync-timed-unit" });
  await space.show(placement); await h.client.flush();
  assert.equal(h.events()[0].payload?.adElapsedMs, 250);
});

test("TapTap reused ad playbacks each start a new elapsed measurement", async t => {
  const h = await timedHarness(t);
  const space = h.client.createAdSpace({ adUnitId: "reused-timed-unit" });
  for (const elapsed of [1200, 3456]) {
    await space.show(placement);
    h.clock.now += elapsed;
    h.ads[0].close({ trackId: `reused-${elapsed}` });
    await h.client.flush();
  }
  assert.deepEqual(h.events().map(event => event.payload?.adElapsedMs), [1200, 3456]);
});

test("TapTap elapsed time is frozen at close before deferred identity hydration", async t => {
  const h = await harness(t);
  const identity = deferred();
  let now = 1000;
  const client = h.makeClient({ now: () => now, storage: {
    async getItem() { await identity.promise; return undefined; }, setItem() {}, removeItem() {},
  } });
  t.after(() => client.close());
  await client.createAdSpace({ adUnitId: "cold-timed-unit" }).show(placement);
  now = 6200; h.ads[0].close({ trackId: "cold-timed-close" });
  now = 100_000; identity.resolve();
  await client.waitForReady(); await client.flush();
  assert.equal(h.events()[0].payload?.adElapsedMs, 5200);
});

test("TapTap clock rollback omits elapsed fields without suppressing a real close", async t => {
  const h = await timedHarness(t);
  const space = h.client.createAdSpace({ adUnitId: "rollback-timed-unit" });
  h.clock.now = 10_000;
  await space.show(placement, {}, { adElapsedMs: 999, adElapsedSource: "stale" });
  h.clock.now = 9000; h.ads[0].close({ trackId: "rollback-close" });
  await h.client.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.adElapsedMs, undefined);
  assert.equal(h.events()[0].payload?.adElapsedSource, undefined);
});

test("TapTap a broken optional elapsed clock cannot break native close reporting", async t => {
  const h = await harness(t);
  t.mock.method(globalThis.performance, "now", () => { throw new Error("clock unavailable"); });
  await h.client.createAdSpace({ adUnitId: "bad-clock-unit" }).show(placement, {}, {
    adElapsedMs: 999, adElapsedSource: "stale",
  });
  h.ads[0].close({ trackId: "bad-clock-close" });
  await h.client.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.adElapsedMs, undefined);
});

test("trackAdOffer debounces rapid redraws, aggregates offerCount per flush, and flushes on session switch and close", async t => {
  const h = await timedHarness(t);
  const offers = () => h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_offer");

  // 20 rapid calls within < 1000ms -> debounced to 1, buffered in memory
  h.clock.now = 10_000;
  for (let i = 0; i < 20; i++) {
    h.clock.now = 10_000 + i * 40;
    assert.equal(h.client.trackAdOffer(placement, { scene: "lobby" }), true);
  }
  assert.equal(offers().length, 0, "offers stay aggregated in memory until flush");

  // Two more offers >= 1000ms apart in the same flush cycle -> offerCount=3
  h.clock.now = 11_500;
  assert.equal(h.client.trackAdOffer(placement, { scene: "lobby" }), true);
  h.clock.now = 13_000;
  assert.equal(h.client.trackAdOffer(placement, { scene: "lobby" }), true);

  // Separate placement tracked independently in same flush cycle
  const placement2 = "gap_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  assert.equal(h.client.trackAdOffer(placement2), true);

  // Invalid offerCount rejected
  assert.equal(h.client.trackAdOffer(placement, { offerCount: 0 }), false);
  assert.equal(h.client.trackAdOffer(placement, { offerCount: 10001 }), false);

  await h.client.flush();
  assert.equal(offers().length, 2);
  assert.equal(offers()[0].payload?.adPlacementId, placement);
  assert.equal(offers()[0].payload?.offerCount, 3);
  assert.equal(offers()[0].payload?.scene, "lobby");
  assert.equal(offers()[1].payload?.adPlacementId, placement2);
  assert.equal(offers()[1].payload?.offerCount, 1);

  // Session switch flushes pending offers under previous session
  const prevSession = h.client.tracker.currentSessionId();
  h.clock.now = 20_000;
  assert.equal(h.client.trackAdOffer(placement), true);
  h.clock.now = 21_500;
  assert.equal(h.client.trackAdOffer(placement), true);
  h.client.tracker.newSession("next-offer-session");
  await h.client.flush();
  assert.equal(offers().length, 3);
  assert.equal(offers()[2].sessionId, prevSession);
  assert.equal(offers()[2].payload?.offerCount, 2);

  // close() flushes pending offers into queue before stopping timers
  h.client.tracker.setContextId("ctx-next");
  h.clock.now = 30_000;
  assert.equal(h.client.trackAdOffer(placement), true);
  h.client.close();
  await h.client.flush();
  assert.equal(offers().length, 4);
  assert.equal(offers()[3].contextId, "ctx-next");
  assert.equal(offers()[3].payload?.offerCount, 1);
});

test("trackAdOffer uses 120s independent aggregation window and flushes clicked placement immediately on ad playback", async t => {
  const h = await timedHarness(t);
  const offers = () => h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_offer");
  const placement2 = "gap_cccccccccccccccccccccccccccccccc";

  h.clock.now = 100_000;
  assert.equal(h.client.trackAdOffer(placement), true);
  assert.equal(h.client.trackAdOffer(placement2), true);

  // Within < 120s, flushPendingAdOffers(false) keeps both offers aggregated in memory
  h.clock.now = 160_000;
  assert.equal(h.client.trackAdOffer(placement), true);
  h.client.tracker.flushPendingAdOffers(false);
  assert.equal(offers().length, 0, "offers < 120s must not flush on periodic tick");

  // Playing an ad for `placement` immediately flushes `placement`'s buffered offer alongside ad_view,
  // while leaving `placement2` buffered in its 120s window.
  await h.client.createAdSpace({ adUnitId: "offer-pair-unit" }).show(placement);
  h.ads.at(-1)!.close({ isEnded: true, trackId: "offer-pair-track" });
  for (let i = 0; i < 20 && offers().length === 0; i++) await new Promise(setImmediate);
  assert.equal(offers().length, 1);
  assert.equal(offers()[0].payload?.adPlacementId, placement);
  assert.equal(offers()[0].payload?.offerCount, 2);

  // Once >= 120s elapsed since placement2's first offer (100_000 + 120_000 = 220_000), periodic flush releases it.
  h.clock.now = 221_000;
  h.client.tracker.flushPendingAdOffers(false);
  await h.client.flush();
  assert.equal(offers().length, 2);
  assert.equal(offers()[1].payload?.adPlacementId, placement2);
  assert.equal(offers()[1].payload?.offerCount, 1);
});

test("H5 ad_fail guardrails: preload never reports, recovered retry never reports, final failure reports once, rewarded tracks isEnded", async t => {
  const h = await timedHarness(t);
  const fails = () => h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");

  // 1. Background preload failure must NEVER emit ad_fail
  const baseCreate = h.host.createRewardedVideoAd;
  let mode: "preload_fail" | "retry_recover" | "final_fail" | "on_error_then_close" = "preload_fail";
  let showCalls = 0;
  h.host.createRewardedVideoAd = function (options) {
    const ad = baseCreate.call(this, options);
    const record = h.ads.at(-1)!;
    ad.load = async () => {
      if (mode === "preload_fail") {
        record.error({ errCode: 1004, errMsg: "preload no fill" });
        return;
      }
      record.calls.push("load");
    };
    ad.show = async () => {
      showCalls += 1;
      record.calls.push("show");
      if (mode === "retry_recover" && showCalls === 1) {
        record.error({ errCode: 1005, errMsg: "transient show err" });
        throw new Error("transient show failure");
      }
      if (mode === "final_fail") {
        const err = Object.assign(new Error("final show failure " + "z".repeat(300)), { errCode: 2002 });
        record.error({ errCode: 2002, errMsg: "final native err" });
        throw err;
      }
    };
    return ad;
  };

  const space = h.client.createAdSpace({ adUnitId: "funnel-unit" });
  await new Promise(resolve => setTimeout(resolve, 25));
  await h.client.flush();
  assert.equal(fails().length, 0, "background preload failure must never emit ad_fail");

  // 2. First show fails, reloads and succeeds on retry -> 0 ad_fail, 1 ad_view with rewarded=true
  mode = "retry_recover";
  showCalls = 0;
  h.clock.now = 50_000;
  await space.show(placement, {}, { source: "retry-ok" });
  h.clock.now = 54_000;
  h.ads.at(-1)!.close({ isEnded: true, trackId: "retry-ok-track" });
  await h.client.flush();
  assert.equal(fails().length, 0, "recovered retry must never emit ad_fail");
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.rewarded, true);

  // 3. Final show failure (after retry) -> exactly 1 ad_fail with reason, errorCode, errorMessage<=256, adElapsedMs
  mode = "final_fail";
  showCalls = 0;
  h.clock.now = 60_000;
  await assert.rejects(space.show(placement, {}, { source: "final-fail" }));
  h.clock.now = 61_200;
  await h.client.flush();
  assert.equal(fails().length, 1, "final failure must emit exactly 1 ad_fail");
  assert.equal(fails()[0].payload?.adPlacementId, placement);
  assert.equal(fails()[0].payload?.reason, "show_failed");
  assert.equal(fails()[0].payload?.errorCode, 2002);
  assert.ok(typeof fails()[0].payload?.errorMessage === "string" && (fails()[0].payload.errorMessage as string).length <= 256);
  assert.equal(fails()[0].payload?.source, "final-fail");

  // 4. onError followed by real onClose still emits ad_view with rewarded=false
  mode = "on_error_then_close";
  showCalls = 0;
  h.clock.now = 70_000;
  await space.show(placement);
  h.clock.now = 70_500;
  h.ads.at(-1)!.error({ errCode: 3003, errMsg: "late error" });
  h.ads.at(-1)!.closeCallbacks.at(-1)!({ isEnded: false, trackId: "late-close-after-error" });
  await h.client.flush();
  assert.equal(fails().length, 2);
  assert.equal(fails()[1].payload?.errorCode, 3003);
  assert.equal(h.events().length, 2);
  assert.equal(h.events()[1].payload?.trackId, "late-close-after-error");
  assert.equal(h.events()[1].payload?.rewarded, false);
});

test("TapTap H5 urgent ad lane uploads flushed ad_offer together with ad_view and ad_fail in one ordered batch", async t => {
  const h = await timedHarness(t);
  let failShow = false;
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function(options) {
    const ad = create.call(this, options);
    const origShow = ad.show.bind(ad);
    ad.show = async () => {
      if (failShow) {
        const err = { errCode: 1004, errMsg: "no fill" };
        ad.error(err);
        throw err;
      }
      return origShow();
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "urgent-order-unit" });

  // Buffer ad_offer, then trigger playback -> single urgent batch [ad_offer, ad_view] WITHOUT explicit flush()
  h.clock.now = 10_000;
  h.client.trackAdOffer(placement, { scene: "urgent_view" });
  h.clock.now = 11_500;
  h.client.trackAdOffer(placement, { scene: "urgent_view" });
  const beforeView = h.requests.length;
  await space.show(placement);
  h.ads.at(-1)!.close({ isEnded: true, trackId: "urgent-view-track" });
  await h.client.tracker.flushUrgent();
  const viewBatches = h.requests.slice(beforeView);
  assert.equal(viewBatches.length, 1, "ad_offer and ad_view must ship together in one urgent batch");
  assert.deepEqual(viewBatches[0].events.map(e => e.eventType), ["ad_offer", "ad_view"]);
  assert.equal(viewBatches[0].events[0].payload?.offerCount, 2);
  assert.equal(viewBatches[0].events[1].payload?.rewarded, true);

  // Buffer ad_offer, then trigger failing playback -> single urgent batch [ad_offer, ad_fail] WITHOUT explicit flush()
  h.clock.now = 20_000;
  h.client.trackAdOffer(placement, { scene: "urgent_fail" });
  failShow = true;
  const beforeFail = h.requests.length;
  await assert.rejects(space.show(placement));
  await h.client.tracker.flushUrgent();
  const failBatches = h.requests.slice(beforeFail);
  assert.equal(failBatches.length, 1, "ad_offer and ad_fail must ship together in one urgent batch");
  assert.deepEqual(failBatches[0].events.map(e => e.eventType), ["ad_offer", "ad_fail"]);
  assert.equal(failBatches[0].events[0].payload?.offerCount, 1);
  assert.equal(failBatches[0].events[1].payload?.reason, "show_failed");
});

test("trackAdOffer caps distinct pending placements at 128 to prevent memory and queue explosion", async t => {
  const h = await timedHarness(t);
  h.clock.now = 10_000;
  for (let i = 1; i <= 200; i += 1) {
    const id = `gap_${i.toString(16).padStart(32, "0")}`;
    assert.equal(h.client.trackAdOffer(id, { scene: "cap_test" }), i <= 128);
  }
  const before = h.requests.length;
  await h.client.flush();
  const flushedOffers = h.requests.slice(before).flatMap(r => r.events).filter(e => e.eventType === "ad_offer");
  assert.equal(flushedOffers.length, 128);
});

test("missed onClose recovers after returning to foreground past grace period without fabricating ad_view", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const hideListeners = new Set<() => void>();
  const showListeners = new Set<() => void>();
  Object.assign(h.host, {
    onHide(cb: () => void) { hideListeners.add(cb); },
    offHide(cb: () => void) { hideListeners.delete(cb); },
    onShow(cb: () => void) { showListeners.add(cb); },
    offShow(cb: () => void) { showListeners.delete(cb); },
  });
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const space = client.createAdSpace({ adUnitId: "stale-fg-unit" });
  let staleCloses = 0;
  let freshCloses = 0;
  h.clock.now = 10_000;
  await space.show(placement, { onClose() { staleCloses++; } });
  const orphanedClose = h.ads[0].closeCallbacks[0];

  // App goes background during ad, returns to foreground, goes background again, then returns.
  h.clock.now = 15_000;
  for (const cb of hideListeners) cb();
  h.clock.now = 40_000;
  for (const cb of showListeners) cb();
  // Within 5s grace window, busy is preserved so a slightly delayed onClose still wins.
  h.clock.now = 43_000;
  await assert.rejects(space.show(placement), /busy/);
  // Re-backgrounding resets the foreground grace timer.
  for (const cb of hideListeners) cb();
  h.clock.now = 50_000;
  for (const cb of showListeners) cb();
  h.clock.now = 54_000;
  await assert.rejects(space.show(placement), /busy/);

  // Past 5s foreground grace (55_000 - 50_000 = 5_000ms), next show() self-heals.
  h.clock.now = 55_000;
  await space.show(placement, { onClose() { freshCloses++; } });
  assert.equal(h.ads.length, 2, "stale recovery must retire the orphaned ad and create a fresh instance");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("stale playback recovered reason=foreground_grace(5000ms)")));

  // A late onClose on the orphaned ad must NEVER fabricate ad_view or invoke old callbacks.
  orphanedClose({ isEnded: true, trackId: "orphaned-late-close" });
  assert.equal(staleCloses, 0);

  // The recovered playback closes and reports normally.
  h.clock.now = 60_000;
  h.ads[1].close({ isEnded: true, trackId: "fresh-after-stale" });
  await client.flush();
  assert.equal(freshCloses, 1);
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.trackId, "fresh-after-stale");
});

test("foreground recovery retains lifecycle events before native show resolves", async t => {
  for (const hideAgain of [false, true]) {
    await t.test(hideAgain ? "background resets grace while show is pending" : "foreground arrives while show is pending", async t => {
      const h = await timedLifecycleHarness(t);
      const pendingShow = deferred();
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        const ad = create.call(this, options);
        if (h.ads.length === 1) ad.show = () => {
          h.ads[0].calls.push("show");
          return pendingShow.promise;
        };
        return ad;
      };
      const space = h.client.createAdSpace({ adUnitId: "pending-show-unit" });
      let staleCloses = 0;
      const showing = space.show(placement, { onClose() { staleCloses++; } });
      await waitUntil(() => h.ads[0]?.calls.includes("show") === true);
      const orphanedClose = h.ads[0].closeCallbacks[0];

      h.clock.now = 15_000;
      h.hide();
      h.clock.now = 40_000;
      h.foreground();
      h.clock.now = 46_000;
      // Even an elapsed foreground grace cannot retire an unresolved show.
      await assert.rejects(space.show(placement), /busy/);
      if (hideAgain) h.hide();
      pendingShow.resolve();
      await showing;

      if (hideAgain) {
        // The earlier foreground timestamp must have been cleared by hide.
        await assert.rejects(space.show(placement), /busy/);
        h.clock.now = 50_000;
        h.foreground();
        h.clock.now = 54_999;
        await assert.rejects(space.show(placement), /busy/);
        h.clock.now = 55_000;
      }
      await space.show(placement);
      assert.equal(h.ads.length, 2);
      assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
      orphanedClose({ isEnded: true, trackId: "pending-show-late-close" });
      assert.equal(staleCloses, 0);
      h.ads[1].close({ isEnded: true, trackId: "pending-show-recovered" });
      await h.client.flush();
      assert.deepEqual(h.events().map(event => event.payload?.trackId), ["pending-show-recovered"]);
    });
  }
});

test("foreground events during load do not make a newly shown ad stale", async t => {
  const h = await timedLifecycleHarness(t);
  const pendingLoad = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = () => pendingLoad.promise;
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "load-lifecycle-unit" });
  const showing = space.show(placement);
  h.clock.now = 15_000;
  h.hide();
  h.clock.now = 40_000;
  h.foreground();
  h.clock.now = 46_000;
  pendingLoad.resolve();
  await showing;

  h.clock.now = 52_000;
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);
  h.ads[0].close({ isEnded: true, trackId: "load-lifecycle-close" });
  await h.client.flush();
  assert.equal(h.events()[0].payload?.trackId, "load-lifecycle-close");
});

test("foreground events from a rejected show do not make its retry stale", async t => {
  const h = await timedLifecycleHarness(t);
  const create = h.host.createRewardedVideoAd;
  let shows = 0;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.show = async () => {
      if (++shows === 1) {
        h.clock.now = 15_000;
        h.hide();
        h.clock.now = 40_000;
        h.foreground();
        throw new Error("cached ad unavailable");
      }
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "retry-lifecycle-unit" });
  await space.show(placement);
  assert.equal(shows, 2);
  h.clock.now = 46_000;
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);
  h.ads[0].close({ isEnded: true, trackId: "retry-lifecycle-close" });
  await h.client.flush();
  assert.equal(h.events()[0].payload?.trackId, "retry-lifecycle-close");
});

test("missed onClose without lifecycle signals preserves active ads under 120s and self-heals at 120s across ad units", async t => {
  const h = await timedHarness(t);
  const first = h.client.createAdSpace({ adUnitId: "stale-hard-unit-1" });
  const second = h.client.createAdSpace({ adUnitId: "stale-hard-unit-2" });

  h.clock.now = 10_000;
  await first.show(placement);
  const orphanedClose = h.ads[0].closeCallbacks[0];

  // Active 60s playable ad must NOT be interrupted.
  h.clock.now = 70_000;
  await assert.rejects(first.show(placement), /busy/);
  await assert.rejects(second.show(placement), /busy/);

  // At 120s ceiling (10_000 + 120_000 = 130_000), next show() recovers even on a different adUnitId.
  h.clock.now = 130_000;
  await second.show(placement);
  assert.equal(h.ads.length, 2);
  assert.equal(h.createdUnits[1], "stale-hard-unit-2");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("stale playback recovered reason=hard_timeout(120000ms)")));

  orphanedClose({ isEnded: true, trackId: "orphaned-hard-timeout" });
  h.clock.now = 135_000;
  h.ads[1].close({ isEnded: true, trackId: "recovered-hard-timeout" });
  await h.client.flush();
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.trackId, "recovered-hard-timeout");
});

test("custom loadTimeoutMs overrides in-flight preload timeout, emits load_timeout ad_fail, and allows immediate retry", async t => {
  const h = await harness(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => new Promise<void>(() => {});
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "custom-timeout-unit" });
  // Start automatic background preload (30s preload timer).
  t.mock.timers.tick(0);
  assert.equal(h.ads.length, 1);
  t.mock.timers.tick(2_000);

  // Foreground show asks for 10s loadTimeoutMs.
  let rejected: unknown;
  const pending = space.show(placement, { loadTimeoutMs: 10_000 }).catch(err => { rejected = err; });
  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(rejected, undefined, "must not time out before requested 10s loadTimeoutMs");

  t.mock.timers.tick(1);
  await pending;
  assert.match(String(rejected), /load timed out/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);

  // Immediate retry succeeds on a fresh native ad without hitting busy.
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-custom-timeout" });
  await h.client.flush();
  const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].payload?.reason, "load_timeout");
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.trackId, "after-custom-timeout");
});

test("default foreground load timeout is tightened to 15s", async t => {
  const h = await harness(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => new Promise<void>(() => {});
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "default-15s-unit" });
  let rejected: unknown;
  const pending = space.show(placement).catch(err => { rejected = err; });
  t.mock.timers.tick(14_999);
  await Promise.resolve();
  assert.equal(rejected, undefined);
  t.mock.timers.tick(1);
  await pending;
  assert.match(String(rejected), /load timed out/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
});

test("AbortSignal cancels pre-aborted and mid-load requests, releases lock immediately, and validates options", async t => {
  const h = await harness(t);
  const space = h.client.createAdSpace({ adUnitId: "abort-unit" });

  // Invalid loadTimeoutMs / signal rejected cleanly
  await assert.rejects(space.show(placement, { loadTimeoutMs: 0 }), /Invalid Host rewarded ad options/);
  await assert.rejects(space.show(placement, { loadTimeoutMs: -5 }), /Invalid Host rewarded ad options/);
  await assert.rejects(space.show(placement, { loadTimeoutMs: Number.NaN }), /Invalid Host rewarded ad options/);
  await assert.rejects(space.show(placement, { signal: {} as AbortSignal }), /Invalid Host rewarded ad options/);

  // 1. Pre-aborted signal emits cancelled ad_fail without creating or destroying a slot
  const preAborted = new AbortController();
  preAborted.abort("already_closed");
  await assert.rejects(
    space.show(placement, { signal: preAborted.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  assert.equal(h.ads.length, 0);

  // 2. Mid-load abort immediately tears down hung load & permits immediate retry
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => new Promise<void>(() => {});
    return ad;
  };
  const controller = new AbortController();
  const inFlight = space.show(placement, { signal: controller.signal });
  await Promise.resolve();
  assert.equal(h.ads.length, 1);
  controller.abort("ui_timeout");
  await assert.rejects(inFlight, (err: unknown) => err instanceof Error && err.name === "AbortError");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);

  // Immediate retry succeeds cleanly
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-abort-retry" });
  await h.client.flush();
  const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
  assert.equal(fails.length, 2);
  assert.deepEqual(fails.map(f => f.payload?.reason), ["cancelled", "cancelled"]);
  assert.equal(h.events().length, 1);
  assert.equal(h.events()[0].payload?.trackId, "after-abort-retry");
});

test("pending native show() times out while in foreground, retires the stuck instance, and permits immediate retry", async t => {
  const h = await harness(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => {
        h.ads[0].calls.push("show");
        return new Promise<void>(() => {});
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "show-timeout-unit" });
  let staleCloses = 0;
  let rejected: unknown;
  const pending = space.show(placement, { loadTimeoutMs: 10_000, onClose() { staleCloses++; } }).catch(err => { rejected = err; });
  for (let i = 0; i < 10 && !h.ads[0]?.calls.includes("show"); i++) await Promise.resolve();
  assert.equal(h.ads[0].calls.includes("show"), true);
  const abandonedClose = h.ads[0].closeCallbacks[0];

  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(rejected, undefined);

  t.mock.timers.tick(1);
  await pending;
  assert.match(String(rejected), /show timed out/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);

  // Late close from the abandoned hung show() must be ignored.
  abandonedClose({ isEnded: true, trackId: "abandoned-show-close" });
  assert.equal(staleCloses, 0);

  // Immediate retry creates a fresh native instance instead of reusing the hung one.
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-show-timeout" });
  await h.client.flush();
  const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].payload?.reason, "load_timeout");
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-show-timeout"]);
});

test("AbortSignal cancels a pending native show(), retires the stuck instance, and permits immediate retry", async t => {
  const h = await harness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => {
        h.ads[0].calls.push("show");
        return new Promise<void>(() => {});
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "show-abort-unit" });
  const controller = new AbortController();
  let staleCloses = 0;
  const pending = space.show(placement, { signal: controller.signal, onClose() { staleCloses++; } });
  await waitUntil(() => h.ads[0]?.calls.includes("show") === true);
  const abandonedClose = h.ads[0].closeCallbacks[0];

  controller.abort("user_cancelled");
  await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === "AbortError");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  abandonedClose({ isEnded: true, trackId: "abandoned-abort-close" });
  assert.equal(staleCloses, 0);

  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-show-abort" });
  await h.client.flush();
  const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].payload?.reason, "cancelled");
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-show-abort"]);
});

test("permanently pending native show() after backgrounding is not killed early and self-heals at 120s hard ceiling", async t => {
  const h = await timedLifecycleHarness(t);
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => {
        h.ads[0].calls.push("show");
        return new Promise<void>(() => {});
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "pending-hard-ceiling-unit" });
  h.clock.now = 10_000;
  const firstShow = space.show(placement);
  await waitUntil(() => h.ads[0]?.calls.includes("show") === true);
  const orphanedClose = h.ads[0].closeCallbacks[0];

  // App backgrounds (fullscreen ad may have opened while host never resolves show()).
  h.clock.now = 12_000;
  h.hide();
  h.clock.now = 70_000;
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);

  // At 120s hard ceiling (10_000 + 120_000 = 130_000), next show() self-heals cleanly.
  h.clock.now = 130_000;
  await space.show(placement);
  await firstShow;
  assert.equal(h.ads.length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("show_pending_hard_timeout(120000ms)")));

  orphanedClose({ isEnded: true, trackId: "orphaned-pending-hard-close" });
  h.ads[1].close({ isEnded: true, trackId: "recovered-pending-hard-close" });
  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["recovered-pending-hard-close"]);
});

test("native 1003 already pending/showing skips retry on the poisoned instance and destroys it for next click", async t => {
  const h = await harness(t);
  let firstShowAttempts = 0;
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = async () => {
        firstShowAttempts += 1;
        h.ads[0].calls.push("show");
        throw { errCode: 1003, errMsg: "1003 ad show already pending or showing" };
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "native-1003-unit" });
  let staleCloses = 0;
  await assert.rejects(space.show(placement, { onClose() { staleCloses++; } }), (err: unknown) =>
    typeof err === "object" && err !== null && (err as { errCode?: number }).errCode === 1003);
  assert.equal(firstShowAttempts, 1, "must NOT retry show() on the same poisoned 1003 instance");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1, "poisoned 1003 instance must be destroyed");
  h.ads[0].closeCallbacks[0]({ isEnded: true, trackId: "retired-1003-close" });
  assert.equal(staleCloses, 0, "retired 1003 callbacks must be inert");

  // Next click gets a brand-new native ad instance and succeeds.
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-1003-destroy" });
  await h.client.flush();
  const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].payload?.errorCode, 1003);
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-1003-destroy"]);
});

test("native 1003 error events release pending shows immediately and invalidate abandoned callbacks", async t => {
  for (const timing of ["synchronous", "foreground", "background", "resolved"] as const) {
    await t.test(timing, async t => {
      const h = await timedLifecycleHarness(t);
      const pendingShow = deferred();
      const started = deferred();
      const nativeError = { errCode: 1003, errMsg: "already pending or showing" };
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        const ad = create.call(this, options);
        if (h.ads.length === 1) ad.show = () => {
          started.resolve();
          if (timing === "synchronous") h.ads[0].error(nativeError, "native detail");
          return timing === "resolved" ? Promise.resolve() : pendingShow.promise;
        };
        return ad;
      };
      const space = h.client.createAdSpace({ adUnitId: `native-1003-event-${timing}` });
      let staleCloses = 0;
      let requestSettled = false;
      let retry: Promise<void> | undefined;
      const errors: unknown[][] = [];
      const request = space.show(placement, {
        onClose() { staleCloses++; },
        onError(...values) {
          errors.push(values);
          // Reentrant business retries must see a fresh, unlocked native instance.
          retry = space.show(placement);
        },
      }).then(() => { requestSettled = true; });
      await started.promise;
      if (timing === "resolved") await request;
      if (timing === "background") h.hide();
      if (timing !== "synchronous") h.ads[0].error(nativeError, "native detail");
      h.ads[0].error(nativeError, "duplicate error");
      assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
      assert.deepEqual(errors, [[nativeError, "native detail"]]);
      for (let i = 0; i < 20 && !requestSettled; i++) await Promise.resolve();
      assert.equal(requestSettled, true, "1003 must settle without waiting for a timer or native Promise");
      await request;
      assert.ok(retry);
      await retry;
      assert.equal(h.ads.length, 2);
      // Both a queued close and a delayed Promise rejection from the retired host are harmless.
      h.ads[0].closeCallbacks[0]({ isEnded: true, trackId: "abandoned-1003-event" });
      if (timing !== "resolved") pendingShow.reject(nativeError);
      assert.equal(staleCloses, 0);
      h.ads[1].close({ isEnded: true, trackId: "after-1003-event" });
      await h.client.flush();
      const fails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail");
      assert.equal(fails.length, 1);
      assert.equal(fails[0].payload?.errorCode, 1003);
      assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-1003-event"]);
    });
  }
});

test("a pending native error cannot bypass instance retirement on show timeout or abort", async t => {
  for (const terminal of ["timeout", "abort"] as const) {
    await t.test(terminal, async t => {
      const h = await harness(t);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const started = deferred();
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        const ad = create.call(this, options);
        if (h.ads.length === 1) ad.show = () => {
          started.resolve();
          return new Promise<void>(() => {});
        };
        return ad;
      };
      const controller = new AbortController();
      const errors: unknown[][] = [];
      let staleCloses = 0;
      const space = h.client.createAdSpace({ adUnitId: `pending-error-${terminal}` });
      const pending = space.show(placement, {
        loadTimeoutMs: 10_000, signal: controller.signal,
        onClose() { staleCloses++; }, onError(...values) { errors.push(values); },
      });
      const rejection = assert.rejects(pending, terminal === "timeout" ? /show timed out/ : /aborted/);
      await started.promise;
      const nativeError = { errCode: 1004, errMsg: "temporary native error" };
      h.ads[0].error(nativeError);
      if (terminal === "timeout") t.mock.timers.tick(10_000);
      else controller.abort();
      await rejection;
      assert.deepEqual(errors, [[nativeError]]);
      assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
      h.ads[0].closeCallbacks[0]({ isEnded: true, trackId: "abandoned-after-native-error" });
      assert.equal(staleCloses, 0);
      await space.show(placement);
      assert.equal(h.ads.length, 2);
      h.ads[1].close({ isEnded: true, trackId: "after-native-error-retirement" });
      await h.client.flush();
      assert.equal(h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail").length, 1);
      assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-native-error-retirement"]);
    });
  }
});

test("a retry load cannot inherit the failed show's 120-second recovery deadline", async t => {
  const h = await timedLifecycleHarness(t);
  const pendingShow = deferred();
  const pendingReload = deferred();
  const showStarted = deferred();
  const reloadStarted = deferred();
  const create = h.host.createRewardedVideoAd;
  let loads = 0;
  let shows = 0;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = () => {
      if (++loads === 1) return Promise.resolve();
      reloadStarted.resolve();
      return pendingReload.promise;
    };
    ad.show = () => {
      showStarted.resolve();
      return ++shows === 1 ? pendingShow.promise : Promise.resolve();
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "late-show-retry-load" });
  h.clock.now = 10_000;
  const request = space.show(placement);
  await showStarted.promise;
  h.hide();
  h.clock.now = 129_000;
  pendingShow.reject(new Error("cached ad unavailable"));
  await reloadStarted.promise;
  h.clock.now = 130_000;
  const concurrent = space.show(placement);
  // Reject within microtasks; an incorrectly started replacement load must not hang the test.
  let concurrentError: unknown;
  let concurrentSettled = false;
  const observed = concurrent.then(() => { concurrentSettled = true; }, error => {
    concurrentError = error;
    concurrentSettled = true;
  });
  for (let i = 0; i < 20 && !concurrentSettled; i++) await Promise.resolve();
  pendingReload.resolve();
  const [originalResult] = await Promise.allSettled([request, observed]);
  assert.equal(originalResult.status, "fulfilled");
  assert.match(String(concurrentError), /busy/);
  assert.equal(h.ads.length, 1);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);
  assert.equal(shows, 2);
  h.ads[0].close({ isEnded: true, trackId: "after-late-show-retry" });
  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-late-show-retry"]);
});

test("unresolved show after background -> foreground self-heals at 15s grace instead of waiting 120s", async t => {
  const h = await timedLifecycleHarness(t);
  const pendingShow = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => {
        h.ads[0].calls.push("show");
        return pendingShow.promise;
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "pending-fg-grace-unit" });
  let staleCloses = 0;
  const showing = space.show(placement, { onClose() { staleCloses++; } });
  await waitUntil(() => h.ads[0]?.calls.includes("show") === true);
  const orphanedClose = h.ads[0].closeCallbacks[0];

  h.clock.now = 10_000;
  h.hide();
  h.clock.now = 35_000;
  h.foreground();
  // Before 15s pending-show foreground grace elapses, still protected against premature eviction.
  h.clock.now = 49_999;
  await assert.rejects(space.show(placement), /busy/);
  // At 15s after foreground return (well before 120s hard timeout), stale pending show self-heals cleanly.
  h.clock.now = 50_000;
  await space.show(placement);
  await showing;
  assert.equal(h.ads.length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("stale playback recovered reason=show_pending_foreground_grace(15000ms)")));
  orphanedClose({ isEnded: true, trackId: "orphaned-pending-fg-close" });
  assert.equal(staleCloses, 0);
  h.ads[1].close({ isEnded: true, trackId: "recovered-pending-fg-close" });
  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["recovered-pending-fg-close"]);
});

test("paired window blur -> focus recovers missed onClose without session side effects, while stray focus is ignored", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    addEventListener(type: string, cb: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      winListeners.get(type)?.delete(cb);
    },
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: () => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      docListeners.get(type)?.delete(cb);
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });

  const emitWin = (type: string) => { for (const cb of winListeners.get(type) ?? []) cb(); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const space = client.createAdSpace({ adUnitId: "blur-focus-unit" });
  await space.show(placement);

  // Stray focus without prior blur must NOT start foreground recovery grace.
  h.clock.now = 10_000;
  emitWin("focus");
  h.clock.now = 20_000;
  await assert.rejects(space.show(placement), /busy/);

  // Paired blur -> focus (typical Android WebView native ad overlay) starts 5s grace recovery.
  emitWin("blur");
  h.clock.now = 25_000;
  emitWin("focus");
  h.clock.now = 29_999;
  await assert.rejects(space.show(placement), /busy/);
  h.clock.now = 30_000;
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  h.ads[1].close({ isEnded: true, trackId: "after-blur-focus" });
  await client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["after-blur-focus"]);
  assert.equal(
    h.requests.flatMap((r) => r.events).some((e) => e.eventType === "session_end"),
    false,
    "window blur must not end the game session",
  );
});

test("switching adUnitId retires an in-flight background preload instead of throwing busy", async t => {
  const h = await harness(t);
  const slowPreload = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (options.adUnitId === "unit-a") {
      ad.load = () => {
        h.ads[0].calls.push("load");
        return slowPreload.promise;
      };
    }
    return ad;
  };
  h.client.createAdSpace({ adUnitId: "unit-a" });
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);

  // Player clicks unit-b while unit-a is only doing automatic background preload -> must switch cleanly!
  const spaceB = h.client.createAdSpace({ adUnitId: "unit-b" });
  await spaceB.show(placement);
  assert.deepEqual(h.createdUnits, ["unit-a", "unit-b"]);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  h.ads[1].close({ isEnded: true, trackId: "switched-over-bg-preload" });
  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["switched-over-bg-preload"]);
});

test("non-busy 1003 errors (such as ad expired or invalid) still perform reload and retry", async t => {
  const h = await harness(t);
  let showCalls = 0;
  let loadCalls = 0;
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    ad.load = () => {
      loadCalls++;
      return Promise.resolve();
    };
    ad.show = () => {
      showCalls++;
      if (showCalls === 1) {
        return Promise.reject({ errCode: 1003, errMsg: "ad expired or invalid" });
      }
      return Promise.resolve();
    };
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "non-busy-1003-unit" });
  await space.show(placement);
  assert.equal(showCalls, 2, "retryable 1003 ad expired error must recreate, reload, and retry once");
  assert.equal(loadCalls, 2);
  assert.equal(h.ads.length, 2, "retryable 1003 must recreate the native instance");
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  h.ads[1].close({ isEnded: true, trackId: "recovered-from-1003-expired" });
  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["recovered-from-1003-expired"]);
});

test("Group B: 15s + fresh visible isTrusted interaction recovers silent missed onClose without false positives", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const fakeWindow = {
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: (event?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event?: unknown) => void) {
      docListeners.get(type)?.delete(cb);
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });

  const emitDoc = (type: string, event: unknown) => { for (const cb of docListeners.get(type) ?? []) cb(event); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const space = client.createAdSpace({ adUnitId: "interaction-grace-unit" });
  h.clock.now = 10_000;
  let staleCloses = 0;
  await space.show(placement, { onClose() { staleCloses++; } });
  const orphanedClose = h.ads[0].closeCallbacks[0];

  // 1. Before 15s grace, even a trusted tap must NOT evict the active playback.
  h.clock.now = 24_999;
  emitDoc("pointerdown", { isTrusted: true });
  await assert.rejects(space.show(placement), /busy/);

  // 2. After 15s grace, an untrusted synthetic click must NOT evict.
  h.clock.now = 26_000;
  emitDoc("pointerdown", { isTrusted: false });
  await assert.rejects(space.show(placement), /busy/);

  // 3. After 15s grace, a trusted tap while document is hidden must NOT evict.
  fakeDocument.visibilityState = "hidden";
  emitDoc("pointerdown", { isTrusted: true });
  await assert.rejects(space.show(placement), /busy/);
  fakeDocument.visibilityState = "visible";

  // 4. A trusted tap that is older than the 2s freshness window must NOT allow a later timer call to evict.
  h.clock.now = 26_000;
  emitDoc("pointerdown", { isTrusted: true });
  h.clock.now = 28_001;
  await assert.rejects(space.show(placement), /busy/);

  // 4b. An untrusted synthetic click after 15s must NOT evict, even if pointerdown happened earlier.
  h.clock.now = 29_000;
  emitDoc("click", { isTrusted: false });
  await assert.rejects(space.show(placement), /busy/);

  // 5. A fresh visible isTrusted click (e.g. long-press release across 15s boundary or accessibility click)
  // immediately recovers the orphaned lock!
  h.clock.now = 30_000;
  emitDoc("click", { isTrusted: true });
  h.clock.now = 30_050;
  await space.show(placement);
  assert.equal(h.ads.length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("stale playback recovered reason=interaction_grace(")));

  // Orphaned close cannot fire or report after recovery.
  orphanedClose({ isEnded: true, trackId: "orphaned-interaction-close" });
  assert.equal(staleCloses, 0);

  h.ads[1].close({ isEnded: true, trackId: "recovered-via-interaction" });
  await client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["recovered-via-interaction"]);
});

test("Group B: trusted taps never interrupt an in-flight slow load and busy ad_fail carries diagnostics", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const fakeWindow = { addEventListener() {}, removeEventListener() {} };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: (event?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event?: unknown) => void) {
      docListeners.get(type)?.delete(cb);
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });
  const emitDoc = (type: string, event: unknown) => { for (const cb of docListeners.get(type) ?? []) cb(event); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const slowLoad = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.load = () => {
        h.ads[0].calls.push("load");
        return slowLoad.promise;
      };
    }
    return ad;
  };
  const space = client.createAdSpace({ adUnitId: "diag-unit-a" });
  const otherSpace = client.createAdSpace({ adUnitId: "diag-unit-b" });

  h.clock.now = 1_000;
  const firstShow = space.show(placement);
  await waitUntil(() => h.ads[0]?.calls.includes("load") === true);

  // Real trusted tap during slow load (even past 15s? Here at 6s and via trusted click)
  // reports busyPhase="load" and MUST NOT destroy/rebuild the loading instance.
  h.clock.now = 6_000;
  emitDoc("pointerdown", { isTrusted: true });
  emitDoc("click", { isTrusted: true });
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);

  // Finish loading and resolve show(), then background and trigger busy + unit_switch busy.
  slowLoad.resolve();
  await firstShow;
  h.clock.now = 9_000;
  fakeDocument.visibilityState = "hidden";
  emitDoc("visibilitychange", {});
  h.clock.now = 12_000;
  await assert.rejects(space.show(placement), /busy/);
  await assert.rejects(otherSpace.show(placement), /busy/);

  h.ads[0].close({ isEnded: true, trackId: "diag-ok" });
  await client.flush();

  const busyFails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail" && e.payload?.reason === "busy");
  assert.equal(busyFails.length, 3);
  assert.equal(busyFails[0].payload?.busyPhase, "load");
  assert.equal(busyFails[0].payload?.lockAgeMs, 5000);
  assert.equal(busyFails[0].payload?.sawBackground, false);
  assert.equal(busyFails[0].payload?.sawForeground, false);

  assert.equal(busyFails[1].payload?.busyPhase, "show_resolved");
  assert.equal(busyFails[1].payload?.lockAgeMs, 11000);
  assert.equal(busyFails[1].payload?.sawBackground, true);
  assert.equal(busyFails[1].payload?.sawForeground, false);

  assert.equal(busyFails[2].payload?.busyPhase, "unit_switch");
  assert.equal(busyFails[2].payload?.sawBackground, true);
});

test("Review P1 #1: interaction_grace never bypasses 5s foreground grace and notifyBackground clears stale interaction", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const fakeWindow = {
    addEventListener(type: string, cb: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) { winListeners.get(type)?.delete(cb); },
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: (event?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event?: unknown) => void) { docListeners.get(type)?.delete(cb); },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });
  const emitWin = (type: string) => { for (const cb of winListeners.get(type) ?? []) cb(); };
  const emitDoc = (type: string, event: unknown) => { for (const cb of docListeners.get(type) ?? []) cb(event); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const space = client.createAdSpace({ adUnitId: "p1-1-unit" });
  let rewarded = 0;
  h.clock.now = 10_000;
  await space.show(placement, { onClose(r) { if (r?.isEnded) rewarded++; } });

  // Case A: trusted interaction at 26s, then immediately background -> 500ms later timer calls show() -> MUST NOT evict!
  h.clock.now = 26_000;
  emitDoc("pointerdown", { isTrusted: true });
  emitWin("blur");
  h.clock.now = 26_500;
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);

  // Case B: ad finishes 20s playback -> focus returns -> 50ms later user taps button ->
  // MUST NOT bypass 5s foreground grace and swallow real onClose reward!
  h.clock.now = 30_000;
  emitWin("focus");
  h.clock.now = 30_050;
  emitDoc("pointerdown", { isTrusted: true });
  emitDoc("click", { isTrusted: true });
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);

  // Real onClose arrives shortly after focus and grants reward!
  h.ads[0].close({ isEnded: true, trackId: "p1-1-real-reward" });
  await client.flush();
  assert.equal(rewarded, 1);
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["p1-1-real-reward"]);
});

test("Review P1 #2: blur during load() followed by focus after show() cannot arm 5s foreground grace", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const fakeWindow = {
    addEventListener(type: string, cb: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) { winListeners.get(type)?.delete(cb); },
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: (event?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event?: unknown) => void) { docListeners.get(type)?.delete(cb); },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });
  const emitWin = (type: string) => { for (const cb of winListeners.get(type) ?? []) cb(); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const pendingLoad = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) ad.load = () => pendingLoad.promise;
    return ad;
  };
  const space = client.createAdSpace({ adUnitId: "p1-2-unit" });
  h.clock.now = 1_000;
  const showing = space.show(placement);
  await waitUntil(() => h.ads.length === 1);

  // Blur occurs during load() before show() starts.
  emitWin("blur");
  pendingLoad.resolve();
  await showing;

  // Focus arrives after show() started — ad never actually backgrounded during show!
  h.clock.now = 2_000;
  emitWin("focus");
  h.clock.now = 8_000; // 6s after focus (> 5s foreground grace, < 15s interaction grace)
  await assert.rejects(space.show(placement), /busy/);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);

  h.ads[0].close({ isEnded: true, trackId: "p1-2-survived" });
  await client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["p1-2-survived"]);
});

test("Review P1 #3 & P2 #6: retryable 1003 via onError while show() hangs + blurred recreates instance and recovers without deadlocking", async t => {
  const h = await timedLifecycleHarness(t);
  const pendingShow = deferred();
  const showStarted = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => {
        h.ads[0].calls.push("show");
        showStarted.resolve();
        return pendingShow.promise;
      };
    }
    return ad;
  };
  const space = h.client.createAdSpace({ adUnitId: "p1-3-unit" });
  const errors: unknown[][] = [];
  const request = space.show(placement, { onError: (...args) => { errors.push(args); } });
  await showStarted.promise;

  // Backgrounded during pending show, then host fires retryable 1003 via onError only (never settling show Promise).
  h.hide();
  h.ads[0].error({ errCode: 1003, errMsg: "ad expired or invalid" });
  await request;

  // Must have destroyed the poisoned first instance and recreated a fresh second instance!
  assert.equal(h.ads.length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.deepEqual(errors, [], "recovered retryable 1003 must not invoke business onError");

  // A delayed error from the destroyed first instance must not disrupt the live second instance.
  h.ads[0].error({ errCode: 1003, errMsg: "late error from old instance" });
  h.ads[1].close({ isEnded: true, trackId: "p1-3-recreated-ok" });
  await h.client.flush();
  assert.equal((h.client as unknown as { rewardVideos: { isAdInFlight(): boolean } }).rewardVideos.isAdInFlight(), false);
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["p1-3-recreated-ok"]);
});

test("Review P2 #5: bare '1003' Error string and { errCode: 1003, errMsg: '1003' } are treated as native busy without retry", async t => {
  for (const raw of [new Error("1003"), { errCode: 1003, errMsg: "1003" }, new Error("Error: 1003")] as const) {
    await t.test(String(raw instanceof Error ? raw.message : raw.errMsg), async t => {
      const h = await harness(t);
      let shows = 0;
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        const ad = create.call(this, options);
        if (h.ads.length === 1) {
          ad.show = async () => { shows++; throw raw; };
        }
        return ad;
      };
      const space = h.client.createAdSpace({ adUnitId: "bare-1003-unit" });
      await assert.rejects(space.show(placement));
      assert.equal(shows, 1, "bare 1003 must NOT blind-retry");
      assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1, "bare 1003 must destroy poisoned instance");
    });
  }
});

test("Review P1 #4 & P2 #8: show_pending with dropped focus self-heals at 15s trusted interaction and notifies stale caller with ad_stale", async t => {
  const h = await timedHarness(t);
  h.client.close();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const fakeWindow = {
    addEventListener(type: string, cb: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) { winListeners.get(type)?.delete(cb); },
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener(type: string, cb: (event?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event?: unknown) => void) { docListeners.get(type)?.delete(cb); },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  t.after(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });
  const emitWin = (type: string) => { for (const cb of winListeners.get(type) ?? []) cb(); };
  const emitDoc = (type: string, event: unknown) => { for (const cb of docListeners.get(type) ?? []) cb(event); };
  const client = h.makeClient({ now: () => h.clock.now, autoLifecycle: true });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);

  const pendingShow = deferred();
  const showStarted = deferred();
  const create = h.host.createRewardedVideoAd;
  h.host.createRewardedVideoAd = function (options) {
    const ad = create.call(this, options);
    if (h.ads.length === 1) {
      ad.show = () => { showStarted.resolve(); return pendingShow.promise; };
    }
    return ad;
  };
  const space = client.createAdSpace({ adUnitId: "p2-8-unit" });
  const staleErrors: unknown[][] = [];
  h.clock.now = 10_000;
  const firstShow = space.show(placement, { onError: (...args) => { staleErrors.push(args); } });
  await showStarted.promise;

  // Host fires blur (disabling waitShowPromise 15s timer) and drops focus + onClose.
  emitWin("blur");
  h.clock.now = 26_000; // 16s since showStartedAt, no focus event received
  emitDoc("click", { isTrusted: true });
  await space.show(placement);
  await firstShow;
  await Promise.resolve(); // allow deferred stale onError microtask

  assert.equal(h.ads.length, 2);
  assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1);
  assert.ok(h.logs.some(line => line.includes("show_pending_interaction_grace(16000ms)")));
  assert.equal(staleErrors.length, 1);
  assert.equal((staleErrors[0][0] as { errCode?: string })?.errCode, "ad_stale");

  h.ads[1].close({ isEnded: true, trackId: "p2-8-recovered" });
  await client.flush();
  const staleFails = h.requests.flatMap(r => r.events).filter(e => e.eventType === "ad_fail" && e.payload?.reason === "ad_stale");
  assert.equal(staleFails.length, 1);
  assert.match(String(staleFails[0].payload?.errorMessage ?? ""), /show_pending_interaction_grace/);
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["p2-8-recovered"]);
});

test("pure TapTap H5 createAdSpace supports omitted adUnitId with orientation or empty options, caching, switching, and 1003 recreate", async (t) => {
  const h = await harness(t);
  const createdOptions: Array<Record<string, unknown>> = [];
  let fail1003Once = false;
  h.host.createRewardedVideoAd = function (options: Record<string, unknown>) {
    assert.equal(this, h.host);
    createdOptions.push({ ...options });
    // Mutating the passed object must not corrupt cached SDK spec.
    options.mutatedByHost = true;
    const native = nativeAd();
    if (fail1003Once && createdOptions.length === 1) {
      native.ad.show = () => Promise.reject({ errCode: 1003, errMsg: "ad expired or invalid" });
    }
    h.ads.push(native);
    return native.ad;
  } as unknown as typeof h.host.createRewardedVideoAd;

  // 1. Omitted adUnitId with orientation="portrait": same handle cached, auto-preloaded, forwards only { orientation }
  fail1003Once = true;
  const portrait1 = h.client.createAdSpace({ orientation: "portrait" });
  const portrait2 = h.client.createAdSpace({ orientation: "portrait" });
  assert.equal(portrait1, portrait2, "identical orientation-only options must return the same cached handle");

  let closedResult: unknown;
  // Extra adUnitId/orientation on callbacks must never override the bound space spec.
  await portrait1.show(placement, {
    onClose(result) { closedResult = result; },
    ...({ adUnitId: "ignored-override", orientation: "landscape" } as Record<string, unknown>),
  });
  // First show hit retryable 1003 -> recreated with exact same { orientation: "portrait" } (no adUnitId key).
  assert.equal(createdOptions.length, 2);
  assert.deepEqual(createdOptions[0], { orientation: "portrait" });
  assert.deepEqual(createdOptions[1], { orientation: "portrait" });
  assert.equal("adUnitId" in createdOptions[0], false);
  assert.equal("adUnitId" in createdOptions[1], false);

  h.ads[1].close({ isEnded: true, trackId: "pure-h5-portrait-1" });
  await h.client.flush();
  assert.deepEqual(closedResult, { isEnded: true, trackId: "pure-h5-portrait-1" });
  assert.deepEqual(h.events().map(e => e.payload?.trackId), ["pure-h5-portrait-1"]);

  // 2. Switching to orientation="landscape" destroys portrait slot and creates landscape slot
  fail1003Once = false;
  const landscape = h.client.createAdSpace({ orientation: "landscape" });
  assert.notEqual(landscape, portrait1);
  await landscape.show(placement);
  assert.equal(h.ads[1].calls.filter(c => c === "destroy").length, 1);
  assert.deepEqual(createdOptions[2], { orientation: "landscape" });
  assert.equal("adUnitId" in createdOptions[2], false);
  h.ads[2].close({ isEnded: true, trackId: "pure-h5-landscape-1" });

  // 3. Default omitted options () and ({}) share one handle and forward {}
  const defaultSpace1 = h.client.createAdSpace();
  const defaultSpace2 = h.client.createAdSpace({});
  assert.equal(defaultSpace1, defaultSpace2);
  await defaultSpace1.show(placement);
  assert.deepEqual(createdOptions[3], {});
  assert.equal("adUnitId" in createdOptions[3], false);
  assert.equal("orientation" in createdOptions[3], false);
  h.ads[3].close({ isEnded: true, trackId: "pure-h5-default-1" });

  // 4. Combined adUnitId + orientation forwards both fields
  const combined = h.client.createAdSpace({ adUnitId: "unit-oriented", orientation: "portrait" });
  await combined.show(placement);
  assert.deepEqual(createdOptions[4], { adUnitId: "unit-oriented", orientation: "portrait" });
  h.ads[4].close({ isEnded: true, trackId: "combined-1" });

  // 5. Compatibility shortcut showRewardVideoAd also supports omitted adUnitId
  await h.client.showRewardVideoAd(placement, { orientation: "landscape" });
  assert.deepEqual(createdOptions[5], { orientation: "landscape" });
  h.ads[5].close({ isEnded: true, trackId: "shortcut-landscape-1" });

  await h.client.flush();
  assert.deepEqual(h.events().map(e => e.payload?.trackId), [
    "pure-h5-portrait-1",
    "pure-h5-landscape-1",
    "pure-h5-default-1",
    "combined-1",
    "shortcut-landscape-1",
  ]);
});

test("TapTap H5 still rejects explicit empty/whitespace adUnitId and invalid orientation", async (t) => {
  const h = await harness(t);
  assert.throws(() => h.client.createAdSpace({ adUnitId: "" }), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace({ adUnitId: "   " }), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace({ adUnitId: "", orientation: "portrait" }), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace({ orientation: "auto" as never }), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace({ orientation: "" as never }), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace(null as never), /Invalid Host rewarded ad options/);
  assert.throws(() => h.client.createAdSpace([] as never), /Invalid Host rewarded ad options/);
  await assert.rejects(h.client.showRewardVideoAd(placement, { adUnitId: "" }), /Invalid Host rewarded ad options/);
  await assert.rejects(h.client.showRewardVideoAd(placement, { orientation: "square" as never }), /Invalid Host rewarded ad options/);
  assert.equal(h.ads.length, 0);
});

test("TapTap 2004 (广告正在加载) from redundant ad.load() waits for host onLoad instead of failing or destroying the ad", async (t) => {
  for (const mode of ["reject_promise", "on_error_and_reject", "sync_throw"] as const) {
    await t.test(mode, async (st) => {
      const h = await harness(st);
      const create = h.host.createRewardedVideoAd;
      h.host.createRewardedVideoAd = function (options) {
        const ad = create.call(this, options);
        const native = h.ads[h.ads.length - 1];
        const err2004 = { errCode: 2004, errMsg: "广告正在加载" };
        ad.load = () => {
          native.calls.push("load");
          setTimeout(() => native.loaded(), 20);
          if (mode === "sync_throw") throw err2004;
          if (mode === "on_error_and_reject") {
            setTimeout(() => native.error(err2004), 5);
            return new Promise<void>((_, reject) => setTimeout(() => reject(err2004), 10));
          }
          return new Promise<void>((_, reject) => setTimeout(() => reject(err2004), 10));
        };
        return ad;
      };

      const errors: unknown[] = [];
      let closed: unknown;
      await h.client.showRewardVideoAd(placement, {
        adUnitId: `unit-2004-${mode}`,
        onClose: (result) => { closed = result; },
        onError: (err) => { errors.push(err); },
      });

      assert.equal(h.ads.length, 1, "must NOT destroy and recreate instance on 2004");
      assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 0);
      assert.equal(h.ads[0].calls.filter(c => c === "show").length, 1, "must proceed to show once onLoad fires");
      assert.deepEqual(errors, [], "2004 during load must NOT invoke business onError");
      assert.deepEqual(
        h.requests.flatMap((r) => r.events).filter((e) => e.eventType === "ad_fail"),
        [],
        "2004 during load must NOT emit ad_fail",
      );

      h.ads[0].close({ isEnded: true, trackId: `track-2004-${mode}` });
      await h.client.flush();
      assert.deepEqual(closed, { isEnded: true, trackId: `track-2004-${mode}` });
      assert.deepEqual(h.events().map(e => e.payload?.trackId), [`track-2004-${mode}`]);
    });
  }
});

test("after 2004 (广告正在加载), a real terminal onError fails immediately and a hung host still respects loadTimeoutMs", async (t) => {
  // 1. Real terminal error (e.g. 1004) after 2004 fails immediately without waiting for timeout
  {
    const h = await harness(t);
    const create = h.host.createRewardedVideoAd;
    h.host.createRewardedVideoAd = function (options) {
      const ad = create.call(this, options);
      const native = h.ads[h.ads.length - 1];
      ad.load = () => {
        native.calls.push("load");
        setTimeout(() => native.error({ errCode: 1004, errMsg: "no fill" }), 20);
        return Promise.reject({ errCode: 2004, errMsg: "广告正在加载" });
      };
      return ad;
    };
    const errors: unknown[] = [];
    const started = Date.now();
    await h.client.showRewardVideoAd(placement, {
      adUnitId: "unit-2004-then-1004",
      loadTimeoutMs: 5_000,
      onError: (err) => { errors.push(err); },
    });
    assert.ok(Date.now() - started < 1_000, "real terminal error after 2004 must settle immediately");
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as { errCode?: number }).errCode, 1004);
    assert.equal(h.ads[0].calls.filter(c => c === "show").length, 0);
  }

  // 2. Truly hung auto-load after 2004 still times out at loadTimeoutMs, destroys wedged slot, and recovers on next click
  {
    const h = await harness(t);
    const create = h.host.createRewardedVideoAd;
    h.host.createRewardedVideoAd = function (options) {
      const ad = create.call(this, options);
      const native = h.ads[h.ads.length - 1];
      if (h.ads.length === 1) {
        ad.load = () => {
          native.calls.push("load");
          return Promise.reject({ errCode: 2004, errMsg: "广告正在加载" });
        };
      }
      return ad;
    };
    await assert.rejects(
      h.client.showRewardVideoAd(placement, { adUnitId: "unit-2004-hang", loadTimeoutMs: 60 }),
      /timed out/i,
    );
    assert.equal(h.ads[0].calls.filter(c => c === "destroy").length, 1, "timed-out wedged slot must be destroyed");
    await h.client.showRewardVideoAd(placement, { adUnitId: "unit-2004-hang" });
    assert.equal(h.ads.length, 2);
    h.ads[1].close({ isEnded: true, trackId: "recovered-after-2004-timeout" });
    await h.client.flush();
    assert.deepEqual(h.events().map(e => e.payload?.trackId), ["recovered-after-2004-timeout"]);
  }

  // 3. Background preload (createAdSpace -> prepare) hitting 2004 waits for onLoad and becomes ready for instant show
  {
    const h = await harness(t);
    const create = h.host.createRewardedVideoAd;
    h.host.createRewardedVideoAd = function (options) {
      const ad = create.call(this, options);
      const native = h.ads[h.ads.length - 1];
      ad.load = () => {
        native.calls.push("load");
        setTimeout(() => native.loaded(), 20);
        return Promise.reject({ errCode: 2004, errMsg: "广告正在加载" });
      };
      return ad;
    };
    const space = h.client.createAdSpace({ adUnitId: "unit-2004-preload" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const loadsBeforeShow = h.ads[0].calls.filter(c => c === "load").length;
    await space.show(placement);
    assert.equal(h.ads.length, 1);
    assert.equal(h.ads[0].calls.filter(c => c === "load").length, loadsBeforeShow, "preloaded slot should show immediately without another load");
    assert.equal(h.ads[0].calls.filter(c => c === "show").length, 1);
    h.ads[0].close({ isEnded: true, trackId: "track-2004-preload" });
    await h.client.flush();
    assert.deepEqual(h.events().map(e => e.payload?.trackId), ["track-2004-preload"]);
  }

  // 4. Host without onLoad rejecting with 2004 fails immediately instead of hanging until timeout
  {
    const h = await harness(t);
    const create = h.host.createRewardedVideoAd;
    h.host.createRewardedVideoAd = function (options) {
      const ad = create.call(this, options);
      delete ad.onLoad;
      ad.load = () => Promise.reject({ errCode: 2004, errMsg: "广告正在加载" });
      return ad;
    };
    await assert.rejects(
      h.client.showRewardVideoAd(placement, { adUnitId: "unit-2004-no-onload", loadTimeoutMs: 5_000 }),
      (err: unknown) => typeof err === "object" && err !== null && (err as { errCode?: number }).errCode === 2004,
    );
  }
});
