import assert from "node:assert/strict";
import test from "node:test";
import { GameAlgoWebClient } from "./index.ts";
import {
  createGodotTapTapH5Bridge,
  GODOT_BRIDGE_GLOBAL_NAME,
  installGodotTapTapH5Bridge,
} from "./godot-bridge.ts";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
}

function createMockFetch() {
  const requests: Array<{ url: string; method: string; body: any }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });

    if (url.includes("/v1/liveops/")) {
      return Response.json({ token: new Headers(init?.headers).get("X-GameAlgo-Cloud-Token") });
    }
    if (url.endsWith("/v1/config")) {
      return new Response(JSON.stringify({
        contextId: "ctx_godot_h5_1",
        serverTime: "2026-12-16T12:00:00.000Z",
        configFiles: [{ name: "balance.json", hash: "sha256:abc", versionId: "v1" }],
        experiments: [
          {
            key: "shop_pricing",
            experimentId: "exp_1",
            variantId: "var_b",
            variant: "treatment",
            params: { discount: 0.8 },
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/v1/config-files/balance.json")) {
      return new Response(JSON.stringify({
        name: "balance.json",
        hash: "sha256:abc",
        content: "{\"goldMultiplier\":2}",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/v1/events/batch")) {
      return new Response(JSON.stringify({ accepted: body?.events?.length ?? 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/v1/attribution")) {
      return new Response(JSON.stringify({ ok: true, attributionHash: "h_attr_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  };
  return { fetchImpl, requests };
}

function callAsyncPromise(
  bridge: ReturnType<typeof createGodotTapTapH5Bridge>,
  events: Array<{ kind: string; id: string; payload: any }>,
  reqId: string,
  method: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  return new Promise((resolve) => {
    const prevCount = events.length;
    const poll = () => {
      for (let i = prevCount; i < events.length; i++) {
        if (events[i].kind === "response" && events[i].id === reqId) {
          resolve(events[i].payload);
          return;
        }
      }
      setTimeout(poll, 5);
    };
    bridge.callAsync(reqId, method, JSON.stringify(args));
    poll();
  });
}

test("Godot TapTap H5 bridge initializes with platform=web, device.runtime=godot, tracks events/currency, and flushes", async () => {
  const { fetchImpl, requests } = createMockFetch();
  const storage = new MemoryStorage();
  const bridge = createGodotTapTapH5Bridge({
    clientFactory: (options) => GameAlgoWebClient.init({
      ...options,
      fetchImpl,
      storage,
      autoLifecycle: false,
      autoSessionHeartbeat: false,
    }),
  });

  const received: Array<{ kind: string; id: string; payload: any }> = [];
  bridge.setReceiver((kind, id, payloadJson) => {
    received.push({ kind, id, payload: JSON.parse(payloadJson) });
  });

  // Invalid init rejected cleanly with structured error
  const badInit = JSON.parse(bridge.callSync("init", JSON.stringify({ game_key: "" })));
  assert.equal(badInit.ok, false);
  assert.equal(badInit.error.code, "invalid_game_key");

  // Valid snake_case init
  const initRes = JSON.parse(bridge.callSync("init", JSON.stringify({
    game_key: "ga_live_godot_test_key",
    base_url: "https://sdk.example.test",
    experiment_integration_version: 2,
    app_version: "1.2.3",
    godot_version: "4.7.2-stable",
    preload_config_files: "none",
  })));
  assert.equal(initRes.ok, true);
  assert.equal(initRes.data.platform, "web");
  assert.equal(JSON.parse(bridge.callSync("is_initialized", "{}")).data, true);

  const readyRes = await callAsyncPromise(bridge, received, "req_ready", "wait_for_ready", { timeout_ms: 3000 });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.data.ready, true);
  assert.equal(readyRes.data.snapshot.config.contextId, "ctx_godot_h5_1");

  const claim = await callAsyncPromise(bridge, received, "req_live_ops", "claim_live_ops_mail", {
    mailId: "a/b", options: { cloudToken: "session" },
  });
  assert.equal(claim.data.token, "session");
  assert.ok(requests.some((r) => r.url.endsWith("/v1/liveops/mail/a%2Fb/claim")));

  // Verify /v1/config carried platform="web" and device.runtime="godot"
  const configReq = requests.find((r) => r.url.endsWith("/v1/config"));
  assert.ok(configReq);
  assert.equal(configReq.body.platform, "web");
  assert.equal(configReq.body.device.runtime, "godot");
  assert.equal(configReq.body.device.godotVersion, "4.7.2-stable");
  assert.equal(configReq.body.experimentIntegrationVersion, 2);

  // Lifecycle events emitted to receiver
  assert.ok(received.some((e) => e.kind === "event" && e.id === "sdk_ready" && e.payload.ready === true));
  assert.ok(received.some((e) => e.kind === "event" && e.id === "config_refreshed"));
  assert.ok(received.some((e) => e.kind === "event" && e.id === "assignment_updated" && e.payload.assignment.key === "shop_pricing"));

  // Sync reads
  const assignment = JSON.parse(bridge.callSync("assignment_for_key", JSON.stringify({ key: "shop_pricing" })));
  assert.equal(assignment.ok, true);
  assert.equal(assignment.data.variant, "treatment");
  assert.equal(JSON.parse(bridge.callSync("current_context_id", "{}")).data, "ctx_godot_h5_1");

  // Fetch config file
  const fileRes = await callAsyncPromise(bridge, received, "req_file", "fetch_config_file", { name: "balance.json" });
  assert.equal(fileRes.ok, true);
  assert.equal(fileRes.data.name, "balance.json");

  // Track standard events, page state, and currency
  assert.equal(JSON.parse(bridge.callSync("set_page", JSON.stringify({ page_name: "战斗页", phase: "gameplay" }))).data, true);
  assert.equal(JSON.parse(bridge.callSync("set_session_state", JSON.stringify({ patch: { level: 5 } }))).data, true);
  assert.equal(JSON.parse(bridge.callSync("track_level_start", JSON.stringify({ payload: { level: 5 } }))).data, true);
  assert.equal(JSON.parse(bridge.callSync("track_currency_gain", JSON.stringify({
    currency: "gold",
    amount: 200,
    source: "level_reward",
    balance_after: 500,
  }))).data, true);
  assert.equal(JSON.parse(bridge.callSync("track_currency_spend", JSON.stringify({
    currency: "gold",
    amount: 50,
    balance_after: 450,
  }))).data, true);
  // Session end flushes windowed currency_summary buckets into the event queue
  assert.equal(JSON.parse(bridge.callSync("track_session_end", JSON.stringify({
    payload: { reason: "test_exit" },
    flush_immediately: false,
  }))).data, true);

  const flushRes = await callAsyncPromise(bridge, received, "req_flush", "flush");
  assert.equal(flushRes.ok, true);
  assert.equal(flushRes.data.flushed, true);

  const eventBatches = requests.filter((r) => r.url.endsWith("/v1/events/batch"));
  const sentTypes = eventBatches.flatMap((b) => (b.body?.events ?? []).map((e: any) => e.eventType));
  assert.ok(sentTypes.includes("level_start"), `expected level_start in ${JSON.stringify(sentTypes)}`);
  assert.ok(sentTypes.includes("currency_summary"), `expected currency_summary in ${JSON.stringify(sentTypes)}`);
  assert.ok(sentTypes.includes("session_end"), `expected session_end in ${JSON.stringify(sentTypes)}`);

  // Close & reject subsequent calls cleanly
  assert.equal(JSON.parse(bridge.callSync("close", "{}")).data, true);
  const afterClose = JSON.parse(bridge.callSync("snapshot", "{}"));
  assert.equal(afterClose.ok, false);
  assert.equal(afterClose.error.code, "not_initialized");
});

test("Godot TapTap H5 bridge handles rewarded video ad playback close & error via window.tap", async () => {
  const { fetchImpl, requests } = createMockFetch();
  const storage = new MemoryStorage();
  let closeHandler: ((res: { isEnded: boolean }) => void) | null = null;
  let errorHandler: ((err: { errCode: number; errMsg: string }) => void) | null = null;
  let mode: "complete" | "fail" = "complete";
  const createdOptions: Array<Record<string, unknown>> = [];

  const prevTap = (globalThis as Record<string, unknown>).tap;
  (globalThis as Record<string, unknown>).tap = {
    createRewardedVideoAd(options: Record<string, unknown>) {
      createdOptions.push({ ...options });
      return {
        onClose(cb: (res: { isEnded: boolean }) => void) { closeHandler = cb; },
        offClose() { closeHandler = null; },
        onError(cb: (err: { errCode: number; errMsg: string }) => void) { errorHandler = cb; },
        offError() { errorHandler = null; },
        load() { return Promise.resolve(); },
        destroy() {},
        show() {
          setTimeout(() => {
            if (mode === "complete") closeHandler?.({ isEnded: true });
            else errorHandler?.({ errCode: 1004, errMsg: "no fill" });
          }, 10);
          return Promise.resolve();
        },
      };
    },
  };

  try {
    const bridge = createGodotTapTapH5Bridge({
      clientFactory: (options) => GameAlgoWebClient.init({
        ...options,
        fetchImpl,
        storage,
        autoLifecycle: false,
        autoSessionHeartbeat: false,
      }),
    });
    const received: Array<{ kind: string; id: string; payload: any }> = [];
    bridge.setReceiver((kind, id, payloadJson) => {
      received.push({ kind, id, payload: JSON.parse(payloadJson) });
    });

    bridge.callSync("init", JSON.stringify({
      game_key: "ga_live_ad_test",
      base_url: "https://sdk.example.test",
      experiment_integration_version: 1,
      preload_config_files: "none",
    }));
    await callAsyncPromise(bridge, received, "req_ad_ready", "wait_for_ready", { timeout_ms: 3000 });

    assert.equal(JSON.parse(bridge.callSync("preload_ad_space", JSON.stringify({ ad_unit_id: "unit_revive" }))).data, true);
    assert.equal(JSON.parse(bridge.callSync("preload_ad_space", JSON.stringify({ orientation: "portrait" }))).data, true);
    assert.equal(JSON.parse(bridge.callSync("preload_ad_space", JSON.stringify({ orientation: "invalid" }))).ok, false);
    assert.equal(JSON.parse(bridge.callSync("preload_ad_space", JSON.stringify({ ad_unit_id: "   " }))).ok, false);

    // 1. Successful reward video completion
    mode = "complete";
    const placementId = "gap_0123456789abcdef0123456789abcdef";
    const adOk = await callAsyncPromise(bridge, received, "req_ad_1", "show_reward_video_ad", {
      ad_placement_id: placementId,
      ad_unit_id: "unit_revive",
      payload: { level: 3 },
    });
    assert.equal(adOk.ok, true);
    assert.equal(adOk.data.closed, true);
    assert.equal(adOk.data.isEnded, true);
    assert.ok(received.some((e) => e.kind === "event" && e.id === "reward_ad_closed" && e.payload.isEnded === true));

    // 1b. Pure H5 orientation-only reward video without ad_unit_id
    const adPortrait = await callAsyncPromise(bridge, received, "req_ad_1b", "show_reward_video_ad", {
      ad_placement_id: placementId,
      orientation: "portrait",
    });
    assert.equal(adPortrait.ok, true);
    assert.equal(adPortrait.data.closed, true);
    assert.equal(adPortrait.data.isEnded, true);
    assert.ok(createdOptions.some((o) => o.orientation === "portrait" && !("adUnitId" in o)));

    // 2. Ad error (must emit reward_ad_error at most once even if both onError and rejection happen)
    const errorEventsBefore = received.filter((e) => e.kind === "event" && e.id === "reward_ad_error").length;
    mode = "fail";
    const adFail = await callAsyncPromise(bridge, received, "req_ad_2", "show_reward_video_ad", {
      ad_placement_id: placementId,
      ad_unit_id: "unit_revive",
    });
    assert.equal(adFail.ok, true);
    assert.equal(adFail.data.closed, false);
    assert.equal(adFail.data.isEnded, false);
    assert.ok(adFail.data.error);
    const errorEventsAfter = received.filter((e) => e.kind === "event" && e.id === "reward_ad_error").length;
    assert.equal(errorEventsAfter - errorEventsBefore, 1, "bridge must emit reward_ad_error exactly once per request");

    await callAsyncPromise(bridge, received, "req_ad_flush", "flush");
    const sentTypes = requests
      .filter((r) => r.url.endsWith("/v1/events/batch"))
      .flatMap((b) => (b.body?.events ?? []).map((e: any) => e.eventType));
    assert.ok(sentTypes.includes("ad_view"), `expected ad_view in ${JSON.stringify(sentTypes)}`);

    bridge.callSync("close", "{}");
  } finally {
    if (prevTap === undefined) delete (globalThis as Record<string, unknown>).tap;
    else (globalThis as Record<string, unknown>).tap = prevTap;
  }
});

test("installGodotTapTapH5Bridge mounts idempotently on target global", () => {
  const target: Record<string, unknown> = {};
  const first = installGodotTapTapH5Bridge(target);
  const second = installGodotTapTapH5Bridge(target);
  assert.equal(first, second);
  assert.equal(target[GODOT_BRIDGE_GLOBAL_NAME], first);
  assert.equal(typeof first.version, "string");
});
