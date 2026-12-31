import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import {
  COCOS_ANDROID_BRIDGE_CLASS,
  COCOS_IOS_BRIDGE_CLASS,
  COCOS_JSB_REPLY_CHANNEL,
  GamePropelCocosClient,
  GAMEPROPEL_COCOS_SDK_VERSION,
  connectRoom,
  createMiniGameSocketFactory,
  defineJsonRoomProtocol,
  detectCocosTarget,
  initGamePropelCocos,
  type CocosJsbBridgeLike,
  type CocosReflectionLike,
} from "./index.ts";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

async function startMockServer() {
  const requests: RecordedRequest[] = [];
  const cloudSaves = new Map<string, { version: number; data: unknown }>();
  const scores = new Map<string, number>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body: Record<string, unknown> = {};
    if (raw) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { raw };
      }
    }
    const url = req.url ?? "/";
    requests.push({ method: req.method ?? "GET", url, headers: req.headers, body });
    res.setHeader("content-type", "application/json");

    if (url.endsWith("/v1/config")) {
      res.end(JSON.stringify({
        contextId: "ctx-cocos-test",
        gameId: "game-cocos-test",
        environment: "live",
        configVersion: "2",
        ttlSeconds: 60,
        configFiles: [],
        experiments: [
          { key: "difficulty", experimentId: "exp-1", variant: "b", config: { speed: 1.5, enableBoss: true } },
        ],
      }));
      return;
    }

    if (url.endsWith("/v1/liveops/redeem")) {
      if (req.headers["x-gamealgo-cloud-token"] !== "test-session" || body.playerId || body.cloudToken) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.end(JSON.stringify({ ok: true, code: body.code, rewards: [] }));
      return;
    }
    if (url.includes("/v1/cloud/saves/")) {
      const slot = decodeURIComponent(url.split("/v1/cloud/saves/")[1].split("?")[0]);
      if (req.method === "PUT") {
        const nextVersion = (cloudSaves.get(slot)?.version ?? 0) + 1;
        cloudSaves.set(slot, { version: nextVersion, data: body.data });
        res.end(JSON.stringify({
          ok: true,
          slot,
          revision: nextVersion,
          updatedAt: new Date().toISOString(),
          sizeBytes: JSON.stringify(body.data ?? null).length,
        }));
        return;
      }
      if (req.method === "GET") {
        const existing = cloudSaves.get(slot);
        if (!existing) {
          res.end(JSON.stringify({
            exists: false,
            revision: 0,
            data: null,
            deletedAt: null,
            updatedAt: null,
          }));
          return;
        }
        res.end(JSON.stringify({
          exists: true,
          slot,
          revision: existing.version,
          data: existing.data,
          deletedAt: null,
          updatedAt: new Date().toISOString(),
          sizeBytes: JSON.stringify(existing.data ?? null).length,
        }));
        return;
      }
    }

    if (url.includes("/v1/leaderboards/")) {
      const rest = url.split("/v1/leaderboards/")[1];
      const boardKey = decodeURIComponent(rest.split("/")[0].split("?")[0]);
      if (rest.includes("/submit") && req.method === "POST") {
        const score = Number(body.score ?? 0);
        scores.set(boardKey, score);
        res.end(JSON.stringify({
          ok: true,
          boardKey,
          periods: [{ period: "all_time", periodKey: "all_time", updated: true, score, rank: 1 }],
        }));
        return;
      }
      if (req.method === "GET") {
        res.end(JSON.stringify({
          boardKey,
          period: "all_time",
          periodKey: "all_time",
          sortOrder: "desc",
          total: scores.has(boardKey) ? 1 : 0,
          entries: scores.has(boardKey)
            ? [{ rank: 1, userId: "u-top", score: scores.get(boardKey)!, updatedAt: new Date().toISOString() }]
            : [],
        }));
        return;
      }
    }

    if (url.endsWith("/v1/multiplayer/access-token")) {
      res.end(JSON.stringify({
        accessToken: "mp-token-cocos",
        controllerUrl: "wss://match.test/match",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }));
      return;
    }

    res.end(JSON.stringify({ ok: true, accepted: Array.isArray(body.events) ? body.events.length : 1, rejected: [] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeMiniGameHost(nativeFetch: typeof fetch) {
  const storage = new Map<string, string>();
  const hide = new Set<() => void>();
  const show = new Set<() => void>();
  const socketUrls: string[] = [];

  const host = {
    request(options: {
      url: string;
      method?: string;
      header?: Record<string, string>;
      data?: unknown;
      success?: (res: { statusCode: number; data: string; header: Record<string, string> }) => void;
      fail?: (err: unknown) => void;
    }) {
      const controller = new AbortController();
      void nativeFetch(options.url, {
        method: options.method ?? "GET",
        headers: options.header,
        body: options.method === "POST" || options.method === "PUT"
          ? (typeof options.data === "string" ? options.data : JSON.stringify(options.data))
          : undefined,
        signal: controller.signal,
      })
        .then(async (result) => {
          options.success?.({
            statusCode: result.status,
            data: await result.text(),
            header: Object.fromEntries(result.headers),
          });
        })
        .catch((error) => options.fail?.(error));
      return { abort: () => controller.abort() };
    },
    getStorageSync: (key: string) => storage.get(key) ?? "",
    setStorageSync: (key: string, value: string) => { storage.set(key, value); },
    removeStorageSync: (key: string) => { storage.delete(key); },
    onHide: (cb: () => void) => { hide.add(cb); },
    offHide: (cb: () => void) => { hide.delete(cb); },
    onShow: (cb: () => void) => { show.add(cb); },
    offShow: (cb: () => void) => { show.delete(cb); },
    connectSocket(options: { url: string }) {
      socketUrls.push(options.url);
      const handlers: Record<string, Array<(e?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
      const sent: Array<string | ArrayBuffer> = [];
      const task = {
        sent,
        send(req: { data: string | ArrayBuffer }) { sent.push(req.data); },
        close(req?: { code?: number; reason?: string }) {
          for (const fn of handlers.close) fn({ code: req?.code ?? 1000, reason: req?.reason ?? "" });
        },
        onOpen(fn: (e?: unknown) => void) { handlers.open.push(fn); },
        onMessage(fn: (e?: unknown) => void) { handlers.message.push(fn); },
        onError(fn: (e?: unknown) => void) { handlers.error.push(fn); },
        onClose(fn: (e?: unknown) => void) { handlers.close.push(fn); },
        emitOpen() { for (const fn of handlers.open) fn({}); },
        emitMessage(data: string | ArrayBuffer) { for (const fn of handlers.message) fn({ data }); },
      };
      queueMicrotask(() => task.emitOpen());
      return task;
    },
  };
  return { host, storage, hide, show, socketUrls };
}

test("detectCocosTarget identifies Android, iOS, WeChat, Douyin, TapTap H5, and Web targets", () => {
  assert.equal(detectCocosTarget({ target: "ios" }), "ios");
  assert.equal(detectCocosTarget({ cocos: { sys: { isNative: true, os: "Android", platform: "ANDROID" } } }), "android");
  assert.equal(detectCocosTarget({ cocos: { sys: { isNative: true, os: "iOS", platform: "IOS" } } }), "ios");
  assert.equal(detectCocosTarget({ cocos: { sys: { platform: "WECHAT_GAME" } } }), "wechat");
  assert.equal(detectCocosTarget({ cocos: { sys: { platform: "BYTEDANCE_MINI_GAME" } } }), "douyin");
  assert.equal(detectCocosTarget({ cocos: { sys: { isBrowser: true, platform: "DESKTOP_BROWSER" } } }), "web");
  assert.equal(GAMEPROPEL_COCOS_SDK_VERSION, "2.2.0");
});

test("Cocos Web / TapTap H5 target tags device.runtime=cocos and supports config, events, cloud saves, leaderboards, and lifecycle flush", async (context) => {
  const server = await startMockServer();
  context.after(() => server.close());

  const hideListeners = new Set<() => void>();
  const showListeners = new Set<() => void>();
  const sdk = initGamePropelCocos({
    target: "web",
    baseUrl: server.baseUrl,
    gameKey: "ga_live_cocos_web",
    experimentIntegrationVersion: 1,
    eventFlushIntervalMs: 0,
    cocos: {
      version: "3.8.5",
      sys: { isBrowser: true, platform: "MOBILE_BROWSER", osVersion: "17.4" },
      game: {
        EVENT_HIDE: "game_on_hide",
        EVENT_SHOW: "game_on_show",
        on: (event, cb) => {
          if (event === "game_on_hide") hideListeners.add(cb);
          if (event === "game_on_show") showListeners.add(cb);
        },
        off: (event, cb) => {
          hideListeners.delete(cb);
          showListeners.delete(cb);
        },
      },
    },
  });
  context.after(() => sdk.close());

  assert.equal(sdk.target, "web");
  assert.equal(sdk.capabilities.cloudSave, true);
  assert.throws(() => sdk.createAdSpace({ adUnitId: "unit-1" }), /tap\.createRewardedVideoAd/);
  assert.equal(sdk.trackAdOffer("gap_0123456789abcdef0123456789abcdef", { scene: "shop" }), true);
  assert.equal(sdk.trackRewardAdClose("gap_0123456789abcdef0123456789abcdef", { isEnded: true, trackId: "tap_trk_cocos_1" }), true);
  assert.equal(sdk.trackAdFail("gap_0123456789abcdef0123456789abcdef", { errCode: 1004, errMsg: "no ad" }), true);
  assert.equal(sdk.capabilities.leaderboards, true);
  assert.equal(sdk.capabilities.multiplayer, true);
  assert.equal(sdk.capabilities.nativeBridge, false);

  assert.equal(await sdk.waitForReady(3_000), true);
  assert.equal(sdk.executor("difficulty").number("speed"), 1.5);
  assert.equal(sdk.executor("difficulty").bool("enableBoss"), true);

  sdk.tracker.trackLevelStart({ level_id: "lv_1" });
  sdk.trackCurrencyGain("gold", 50, "gameplay", 150);
  // Trigger Cocos hide event -> flushes queued events
  for (const fn of hideListeners) fn();
  await sdk.flush();

  const put = await sdk.putCloudSave("main", { level: 3, coins: 200 });
  assert.equal(put.revision, 1);
  assert.equal(sdk.capabilities.liveOps, true);
  assert.equal((await sdk.redeemLiveOpsCode("gift", { cloudToken: "test-session" })).code, "gift");
  const read = await sdk.getCloudSave("main");
  assert.equal(read.exists, true);
  assert.deepEqual(read.data, { level: 3, coins: 200 });

  const submitted = await sdk.submitScore("high_score", 999);
  assert.equal(submitted.boardKey, "high_score");
  const board = await sdk.getLeaderboard("high_score");
  assert.equal(board.entries[0]?.score, 999);

  const configReq = server.requests.find((r) => r.url.endsWith("/v1/config"));
  assert.ok(configReq);
  assert.equal(configReq.body.platform, "web");
  assert.equal((configReq.body.device as Record<string, unknown>)?.runtime, "cocos");
  assert.equal((configReq.body.device as Record<string, unknown>)?.cocosVersion, "3.8.5");
  assert.equal(typeof connectRoom, "function");
  assert.equal(typeof defineJsonRoomProtocol, "function");
});

test("Cocos WeChat and Douyin targets route through wx/tt hosts and support mini-game SocketTask multiplayer adapter", async (context) => {
  const server = await startMockServer();
  context.after(() => server.close());

  // 1. WeChat target
  const wxMock = makeMiniGameHost(globalThis.fetch);
  const wxSdk = GamePropelCocosClient.init({
    baseUrl: server.baseUrl,
    gameKey: "ga_live_cocos_wx",
    experimentIntegrationVersion: 1,
    eventFlushIntervalMs: 0,
    cocos: { sys: { platform: "WECHAT_GAME" }, version: "3.8.4" },
    wx: wxMock.host as never,
  });
  context.after(() => wxSdk.close());

  assert.equal(wxSdk.target, "wechat");
  assert.equal(await wxSdk.waitForReady(3_000), true);
  assert.equal(wxSdk.executor("difficulty").number("speed"), 1.5);
  assert.equal(wxSdk.capabilities.liveOps, true);
  assert.equal((await wxSdk.redeemLiveOpsCode("gift", { cloudToken: "test-session" })).code, "gift");
  await wxSdk.putCloudSave("wx_slot", { stage: 2 });
  assert.deepEqual((await wxSdk.getCloudSave("wx_slot")).data, { stage: 2 });

  const wxConfigReq = server.requests.find((r) => r.url.endsWith("/v1/config") && r.headers["x-gamealgo-key"] === "ga_live_cocos_wx");
  assert.equal(wxConfigReq?.body.platform, "wechat");
  assert.equal((wxConfigReq?.body.device as Record<string, unknown>)?.runtime, "wechat");
  assert.equal((wxConfigReq?.body.device as Record<string, unknown>)?.engine, "cocos");
  assert.equal((wxConfigReq?.body.device as Record<string, unknown>)?.cocosVersion, "3.8.4");

  // 2. Douyin target
  const ttMock = makeMiniGameHost(globalThis.fetch);
  const ttSdk = GamePropelCocosClient.init({
    baseUrl: server.baseUrl,
    gameKey: "ga_live_cocos_tt",
    experimentIntegrationVersion: 1,
    eventFlushIntervalMs: 0,
    cocos: { sys: { platform: "BYTEDANCE_MINI_GAME" }, version: "3.8.4" },
    tt: ttMock.host as never,
  });
  context.after(() => ttSdk.close());

  assert.equal(ttSdk.target, "douyin");
  assert.equal(await ttSdk.waitForReady(3_000), true);
  assert.equal(ttSdk.capabilities.liveOps, true);
  assert.equal((await ttSdk.redeemLiveOpsCode("gift", { cloudToken: "test-session" })).code, "gift");
  await ttSdk.submitScore("tt_board", 420);
  assert.equal((await ttSdk.getLeaderboard("tt_board")).entries[0]?.score, 420);

  // 3. Mini-game SocketTask adapter works for WebSocket multiplayer
  const factory = createMiniGameSocketFactory(wxMock.host);
  const ws = factory("wss://relay.test/room");
  let opened = false;
  ws.addEventListener("open", () => { opened = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opened, true);
  ws.send(JSON.stringify({ type: "ping" }));
  ws.send(new Uint8Array([1, 2, 3]));
  ws.close(1000, "bye");
  assert.deepEqual(wxMock.socketUrls, ["wss://relay.test/room"]);
});

test("Cocos Native Android JSB bridge chains native.bridge.onNative, runs telemetry/config/DDA, and syncs native userId to Cloud Save & Leaderboards", async (context) => {
  const server = await startMockServer();
  context.after(() => server.close());

  const calls: Array<{ className: string; method: string; args: unknown[] }> = [];
  const otherBridgeMessages: Array<[string, string | undefined]> = [];
  const bridge: CocosJsbBridgeLike = {
    onNative(arg0, arg1) {
      otherBridgeMessages.push([arg0, arg1]);
    },
  };

  let initPayload: Record<string, unknown> | undefined;
  const nativeEvents: Array<{ name: string; payload: unknown }> = [];
  const reflection: CocosReflectionLike = {
    callStaticMethod(className: string, methodName: string, ...args: unknown[]) {
      calls.push({ className, method: methodName, args });
      assert.equal(className, COCOS_ANDROID_BRIDGE_CLASS);
      if (methodName === "initialize") {
        initPayload = JSON.parse(String(args[1])) as Record<string, unknown>;
        return JSON.stringify({
          ok: true,
          result: { userId: "android-user-42", sessionId: "android-sess-1", isReady: false, nativeSdkVersion: "2.1.0" },
        });
      }
      if (methodName === "getForegroundTimeMs") {
        return "12345";
      }
      if (methodName === "read") {
        const req = JSON.parse(String(args[1])) as { method: string; args: Record<string, unknown> };
        if (req.method === "identity") {
          return JSON.stringify({
            ok: true,
            result: { userId: "android-user-42", sessionId: "android-sess-1", isReady: true, nativeSdkVersion: "2.1.0" },
          });
        }
        if (req.method === "config") {
          return JSON.stringify({ ok: true, result: req.args.path === "shop.enabled" ? true : req.args.fallback });
        }
        if (req.method === "assignment") {
          return JSON.stringify({
            ok: true,
            result: { key: "diff", experimentId: "exp-native", variant: "v2", config: { mult: 2.25 } },
          });
        }
        if (req.method === "strategyConfig") {
          return JSON.stringify({ ok: true, result: 2.25 });
        }
      }
      if (methodName === "send") {
        const req = JSON.parse(String(args[1])) as { id: string; method: string; args: Record<string, unknown> };
        let result: unknown = null;
        if (req.method === "ready") result = true;
        else if (req.method === "event") {
          nativeEvents.push({ name: String(req.args.name), payload: req.args.payload });
          result = true;
        } else if (req.method === "identifier") {
          result = { accepted: true, identifierHash: "hash-gaid" };
        } else if (req.method === "ddaDecide") {
          result = { adjustment: "easier", payload: { hpScale: 0.85 }, diagnostics: {}, isFallback: false, assignment: null };
        }
        queueMicrotask(() => {
          bridge.onNative?.(COCOS_JSB_REPLY_CHANNEL, JSON.stringify({ id: req.id, ok: true, result }));
        });
        return undefined;
      }
      throw new Error(`Unexpected Android method: ${methodName}`);
    },
  };

  let adCloseCb: ((res?: { isEnded?: boolean }) => void) | undefined;
  const sdk = GamePropelCocosClient.init({
    baseUrl: server.baseUrl,
    gameKey: "ga_live_cocos_android",
    experimentIntegrationVersion: 2,
    appVersion: "1.2.0",
    cocos: {
      sys: { isNative: true, os: "Android", platform: "ANDROID" },
      native: { reflection, bridge },
      version: "3.8.5",
    },
    nativeAdAdapter: {
      createRewardedVideoAd() {
        return {
          show: async () => {
            queueMicrotask(() => adCloseCb?.({ isEnded: true }));
          },
          onClose(cb) { adCloseCb = cb; },
          offClose() { adCloseCb = undefined; },
        };
      },
    },
  });

  assert.equal(sdk.target, "android");
  assert.equal(sdk.capabilities.nativeBridge, true);
  assert.equal(sdk.capabilities.remoteScripts, true);
  assert.equal(sdk.capabilities.rewardedAds, true);
  assert.equal((initPayload?.device as Record<string, unknown>)?.runtime, "cocos");
  assert.equal((initPayload?.device as Record<string, unknown>)?.cocosVersion, "3.8.5");

  // Non-GamePropel native.bridge messages must still forward to the game's original handler
  bridge.onNative?.("custom_game_event", "payload-1");
  assert.deepEqual(otherBridgeMessages, [["custom_game_event", "payload-1"]]);

  assert.equal(await sdk.waitForReady(3_000), true);
  assert.equal(sdk.getForegroundTimeMs(), 12345);
  assert.equal(sdk.config.bool("shop.enabled", false), true);
  assert.equal(sdk.executor("diff").variant(), "v2");
  assert.equal(sdk.executor("diff").number("mult"), 2.25);

  const decision = await sdk.dda("diff").decide({ deaths: 3 });
  assert.equal(decision.adjustment, "easier");

  const gaid = await sdk.setGoogleAdvertisingId("gaid-123");
  assert.equal(gaid.accepted, true);

  // Rewarded ad via nativeAdAdapter
  let rewarded = false;
  const space = sdk.createAdSpace({ adUnitId: "android-reward-1" });
  await space.show("revive", {
    onClose: (result) => { rewarded = result?.isEnded === true; },
  });
  assert.equal(rewarded, true);

  // Currency tracking aggregates and flushes into native durable tracker
  sdk.trackCurrencyGain("gem", 25, "ad_reward", 125);
  await sdk.flush();
  assert.ok(nativeEvents.some((e) => e.name === "currency_summary"));

  // Cloud Save + Leaderboard on native reuse native userId
  assert.equal(sdk.capabilities.liveOps, true);
  assert.equal((await sdk.redeemLiveOpsCode("gift", { cloudToken: "test-session" })).code, "gift");
  await sdk.putCloudSave("native_slot", { progress: 77 });
  const loaded = await sdk.getCloudSave("native_slot");
  assert.deepEqual(loaded.data, { progress: 77 });
  const cloudPutReq = server.requests.find((r) => r.url.includes("/v1/cloud/saves/native_slot") && r.method === "PUT");
  assert.ok(cloudPutReq);
  assert.equal(cloudPutReq.headers["x-gamealgo-user-id"] ?? cloudPutReq.body.userId, "android-user-42");

  await sdk.submitScore("native_board", 777);
  assert.equal((await sdk.getLeaderboard("native_board")).entries[0]?.score, 777);

  sdk.close();
  // Restored original bridge handler after close()
  bridge.onNative?.("after_close", "ok");
  assert.deepEqual(otherBridgeMessages[1], ["after_close", "ok"]);
});

test("Cocos Native iOS JSB bridge dispatches ObjC selectors, supports CAID, and rejects missing nativeAdAdapter cleanly", async () => {
  const bridge: CocosJsbBridgeLike = {};
  const iosCalls: Array<{ className: string; selector: string }> = [];

  const reflection: CocosReflectionLike = {
    callStaticMethod(className: string, selector: string, arg?: unknown) {
      iosCalls.push({ className, selector });
      assert.equal(className, COCOS_IOS_BRIDGE_CLASS);
      if (selector === "initialize:") {
        return JSON.stringify({
          ok: true,
          result: { userId: "ios-user-9", sessionId: "ios-sess-1", isReady: true, nativeSdkVersion: "2.1.0" },
        });
      }
      if (selector === "getForegroundTimeMs") {
        return "4567";
      }
      if (selector === "read:") {
        return JSON.stringify({
          ok: true,
          result: { userId: "ios-user-9", sessionId: "ios-sess-1", isReady: true, nativeSdkVersion: "2.1.0" },
        });
      }
      if (selector === "send:") {
        const req = JSON.parse(String(arg)) as { id: string; method: string };
        queueMicrotask(() => {
          bridge.onNative?.(
            COCOS_JSB_REPLY_CHANNEL,
            JSON.stringify({ id: req.id, ok: true, result: { accepted: true, identifierHash: "caid-hash" } }),
          );
        });
        return undefined;
      }
      throw new Error(`Unexpected iOS selector: ${selector}`);
    },
  };

  const sdk = GamePropelCocosClient.init({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    gameKey: "ga_live_cocos_ios",
    experimentIntegrationVersion: 1,
    cocos: {
      sys: { isNative: true, os: "iOS", platform: "IOS" },
      native: { reflection, bridge },
    },
  });

  assert.equal(sdk.target, "ios");
  assert.equal(sdk.capabilities.rewardedAds, false);
  assert.equal(sdk.getForegroundTimeMs(), 4567);

  const caidRes = await sdk.setCaid([{ caid: "abc", version: "20230330" }]);
  assert.equal(caidRes.accepted, true);
  assert.throws(() => sdk.createAdSpace({ adUnitId: "ad-1" }), /nativeAdAdapter/);
  assert.ok(iosCalls.some((c) => c.selector === "initialize:"));
  assert.ok(iosCalls.some((c) => c.selector === "send:"));

  sdk.close();
});
