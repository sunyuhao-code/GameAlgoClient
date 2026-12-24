import assert from "node:assert/strict";
import test from "node:test";

import { GameAlgoBrowserStorage, GameAlgoWebClient } from "./index.ts";

test("H5 client always reports the web platform and flushes events", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown>; keepalive: boolean }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    requests.push({ url, body, keepalive: init.keepalive === true });
    if (url.endsWith("/v1/config")) {
      return Response.json({
        contextId: "ctx-web",
        gameId: "web-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-09-16T00:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    }
    if (url.endsWith("/v1/events/batch")) return Response.json({ ok: true, accepted: 1 });
    throw new Error(`unexpected request: ${url}`);
  };
  const values = new Map<string, string>();
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com",
    gameKey: "ga_live_test",
    experimentIntegrationVersion: 1,
    fetchImpl,
    autoLifecycle: false,
    preloadConfigFiles: false,
    storage: {
      getItem: (key) => values.get(key),
      setItem: (key, value) => { values.set(key, value); },
      removeItem: (key) => { values.delete(key); },
    },
  });

  assert.equal(await client.waitForReady(), true);
  assert.equal(requests[0].body.platform, "web");
  assert.equal((requests[0].body.device as Record<string, unknown>).runtime, "h5");

  assert.equal(client.tracker.trackLevelStart({ levelId: "level-1" }), true);
  await client.flush();
  const eventRequest = requests.find((request) => request.url.endsWith("/v1/events/batch"));
  assert.ok(eventRequest);
  assert.equal(eventRequest.keepalive, true);
  assert.equal((eventRequest.body.events as Array<Record<string, unknown>>)[0].eventType, "level_start");
  client.close();
});

test("H5 config uses current TapTap system information and preserves explicit device overrides", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalTap = Object.getOwnPropertyDescriptor(globalThis, "tap");
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (originalTap) Object.defineProperty(globalThis, "tap", originalTap);
    else Reflect.deleteProperty(globalThis, "tap");
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)",
    platform: "iPhone", maxTouchPoints: 5,
  } });
  let info: unknown = { platform: "ios", system: "26.5" };
  let fail = false;
  let legacyCalls = 0;
  const tap = {
    getDeviceInfo() { if (fail) throw new Error("bridge unavailable"); return info; },
    getSystemInfoSync() { legacyCalls++; throw new Error("permission API must not be called"); },
  };
  Object.defineProperty(globalThis, "tap", { configurable: true, value: tap });
  const requests: Record<string, unknown>[] = [];
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com", gameKey: "ga_live_test", userId: "platform-user", experimentIntegrationVersion: 1,
    autoLifecycle: false, preloadConfigFiles: false, device: { custom: "preserved" },
    fetchImpl: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ contextId: "ctx-system", configVersion: "1", ttlSeconds: 60, experiments: [], configFiles: [] });
    },
  });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);
  let device = requests.at(-1)!.device as Record<string, unknown>;
  assert.equal(requests.at(-1)!.platform, "web");
  assert.equal(device.os, "ios");
  assert.equal(device.osVersion, "26.5", "the host version takes precedence over the compatibility UA");

  info = { platform: "android", system: "Android 15" };
  await client.fetchConfig({ forceRefresh: true });
  device = requests.at(-1)!.device as Record<string, unknown>;
  assert.deepEqual({ os: device.os, version: device.osVersion, runtime: device.runtime, custom: device.custom },
    { os: "android", version: "15", runtime: "h5", custom: "preserved" });
  await client.fetchConfig({ forceRefresh: true, device: { os: "windows", osVersion: "11" } });
  device = requests.at(-1)!.device as Record<string, unknown>;
  assert.equal(device.os, "windows");
  assert.equal(device.osVersion, "11");

  for (const unavailable of ["missing", "throws", "invalid", "rejects"] as const) {
    Object.defineProperty(globalThis, "tap", { configurable: true, value: unavailable === "missing" ? undefined : tap });
    fail = unavailable === "throws";
    info = unavailable === "rejects" ? Promise.reject(new Error("async bridge failed")) : { platform: "unknown", system: "26.5" };
    await client.fetchConfig({ forceRefresh: true });
    device = requests.at(-1)!.device as Record<string, unknown>;
    assert.equal(device.os, "ios", unavailable);
    assert.equal(device.osVersion, undefined, "a frozen UA must not manufacture an OS version");
  }
  info = { platform: "ios", system: "iOS 26.5" };
  await client.fetchConfig({ forceRefresh: true });
  device = requests.at(-1)!.device as Record<string, unknown>;
  assert.equal(device.osVersion, "26.5", "host information can recover on a later config request");
  assert.equal(legacyCalls, 0);
});

test("H5 browser fallback distinguishes mobile systems and desktop iPad mode without inventing versions", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const cases = [
    { userAgent: "Mozilla/5.0 (Linux; Android 15)", platform: "Linux armv8l", maxTouchPoints: 5, os: "android" },
    { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32", maxTouchPoints: 0, os: "windows" },
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0, os: "macos" },
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5, os: "ios" },
    { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", platform: "Linux x86_64", maxTouchPoints: 0, os: "linux" },
    { userAgent: "Mozilla/5.0 (HarmonyOS NEXT)", platform: "unknown", maxTouchPoints: 5, os: "harmonyos" },
    { userAgent: "unknown", platform: "unknown", maxTouchPoints: 0, os: undefined },
  ];
  let device: Record<string, unknown> = {};
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com", gameKey: "ga_live_test", userId: "browser-system-user", experimentIntegrationVersion: 1,
    autoLifecycle: false, preloadConfigFiles: false,
    fetchImpl: async (_input, init) => {
      device = JSON.parse(String(init?.body)).device;
      return Response.json({ contextId: "ctx-browser-system", configVersion: "1", ttlSeconds: 60, experiments: [], configFiles: [] });
    },
  });
  t.after(() => client.close());
  assert.equal(await client.waitForReady(), true);
  for (const value of cases) {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value });
    await client.fetchConfig({ forceRefresh: true });
    assert.equal(device.os, value.os, value.userAgent);
    assert.equal(device.osVersion, undefined);
    assert.equal(device.runtime, "h5");
  }
});

test("browser storage falls back without IndexedDB", async () => {
  const values = new Map<string, string>();
  const localStorage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, value); },
  } satisfies Storage;
  const storage = new GameAlgoBrowserStorage({ localStorage });
  await storage.setItem("identity", "user-1");
  assert.equal(await storage.getItem("identity"), "user-1");
  await storage.removeItem("identity");
  assert.equal(await storage.getItem("identity"), undefined);
});

test("H5 event batches stay within the keepalive byte budget", async () => {
  const eventRequests: Array<{ events: unknown[]; keepalive: boolean }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return Response.json({
        contextId: "ctx-web-budget",
        gameId: "web-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-09-16T00:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    }
    const body = JSON.parse(String(init.body)) as { events: unknown[] };
    eventRequests.push({ events: body.events, keepalive: init.keepalive === true });
    return Response.json({ ok: true, accepted: body.events.length });
  };
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com",
    gameKey: "ga_live_test",
    userId: "web-budget-user",
    experimentIntegrationVersion: 1,
    fetchImpl,
    autoLifecycle: false,
    preloadConfigFiles: false,
  });
  assert.equal(await client.waitForReady(), true);
  const payload = { detail: "中".repeat(10_000) };
  client.tracker.track("level_start", payload);
  client.tracker.track("level_end", payload);
  await client.flush();
  assert.deepEqual(eventRequests.map((request) => request.events.length), [1, 1]);
  assert.ok(eventRequests.every((request) => request.keepalive));
  client.close();
});

test("H5 client supports parameter experiments without QuickJS and rejects remote scripts by default", async () => {
  const { createHash } = await import("node:crypto");
  const scriptSource = `function execute(input) { return { payload: { level: input.state.level }, diagnostics: {} }; }`;
  const scriptHash = `sha256:${createHash("sha256").update(scriptSource).digest("hex")}`;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return Response.json({
        contextId: "ctx-web-experiments",
        gameId: "web-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-09-16T00:00:00.000Z",
        experiments: [
          {
            key: "difficulty_param",
            experimentId: "exp-param",
            variant: "treatment",
            config: { adjustment: "keep", difficulty: "hard" },
          },
          {
            key: "remote_script",
            experimentId: "exp-script",
            variant: "treatment",
            config: { difficulty: "hard" },
            script: {
              versionId: "v1",
              name: "remote.js",
              url: "/v1/scripts/remote",
              hash: scriptHash,
            },
          },
        ],
        configFiles: [],
      });
    }
    if (url.endsWith("/v1/scripts/remote")) return new Response(scriptSource);
    return Response.json({ ok: true, accepted: 1 });
  };
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com",
    gameKey: "ga_live_test",
    userId: "web-experiment-user",
    experimentIntegrationVersion: 1,
    fetchImpl,
    autoLifecycle: false,
    preloadConfigFiles: true,
  });
  try {
    assert.equal(await client.waitForReady(), true);
    const paramExecution = await client.executor("difficulty_param").execute({ level: 3 });
    assert.deepEqual(paramExecution?.payload, { adjustment: "keep", difficulty: "hard" });
    const ddaDecision = await client.dda("difficulty_param").decide({ level: 3 });
    assert.equal(ddaDecision.adjustment, "keep");
    assert.equal(ddaDecision.isFallback, false);

    await assert.rejects(
      client.executor("remote_script").execute({ level: 3 }),
      /TapTap H5 SDK .* does not support remote scripts/,
    );
    const scriptDda = await client.dda("remote_script").decide({ level: 3 });
    assert.equal(scriptDda.isFallback, true);
  } finally {
    client.close();
  }
});

test("H5 client allows opting into a custom scriptRuntime", async () => {
  const { createHash } = await import("node:crypto");
  const scriptSource = "function execute() { return { payload: { custom: true } }; }";
  const scriptHash = `sha256:${createHash("sha256").update(scriptSource).digest("hex")}`;
  let executedInput: unknown;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/config")) {
      return Response.json({
        contextId: "ctx-web-custom-runtime",
        gameId: "web-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-09-16T00:00:00.000Z",
        experiments: [{
          key: "custom_script",
          experimentId: "exp-custom",
          variant: "treatment",
          config: { difficulty: "hard" },
          script: { versionId: "v1", name: "custom.js", url: "/v1/scripts/custom", hash: scriptHash },
        }],
        configFiles: [],
      });
    }
    if (url.endsWith("/v1/scripts/custom")) return new Response(scriptSource);
    return Response.json({ ok: true, accepted: 1 });
  };
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com",
    gameKey: "ga_live_test",
    userId: "web-custom-runtime-user",
    experimentIntegrationVersion: 1,
    fetchImpl,
    autoLifecycle: false,
    preloadConfigFiles: true,
    scriptRuntime: {
      async execute(_script, input) {
        executedInput = input;
        return { payload: { custom: true, level: (input.state as { level: number }).level }, diagnostics: {} };
      },
    },
  });
  try {
    assert.equal(await client.waitForReady(), true);
    const execution = await client.executor("custom_script").execute({ level: 9 });
    assert.deepEqual(execution?.payload, { custom: true, level: 9 });
    assert.ok(executedInput);
  } finally {
    client.close();
  }
});

test("H5 URL attribution uploads only allow-listed campaign fields", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    requests.push({ url, body });
    if (url.endsWith("/v1/config")) {
      return Response.json({
        contextId: "ctx-web-attribution",
        gameId: "web-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-09-16T00:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    }
    if (url.endsWith("/v1/attribution")) {
      return Response.json({ ok: true, accepted: 1, attributionHash: body.attributionHash });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const client = new GameAlgoWebClient({
    baseUrl: "https://gamealgo.example.com",
    gameKey: "ga_live_test",
    userId: "web-attribution-user",
    experimentIntegrationVersion: 1,
    fetchImpl,
    autoLifecycle: false,
    preloadConfigFiles: false,
  });
  assert.equal(await client.waitForReady(), true);
  await client.syncUrlAttribution({
    url: "https://game.example/play?utm_source=taptap&utm_campaign=launch&secret=omit&gclid=click-1",
    referrer: "https://www.taptap.cn/app/1?private=value",
  });
  const body = requests.find((request) => request.url.endsWith("/v1/attribution"))?.body;
  assert.ok(body);
  assert.deepEqual(body.attribution, {
    utm_source: "taptap",
    utm_campaign: "launch",
    gclid: "click-1",
    referrerHost: "www.taptap.cn",
  });
  client.close();
});

test("H5 client requires a positive integer experimentIntegrationVersion", () => {
  const fetchImpl: typeof fetch = async () => Response.json({});
  for (const invalid of [undefined, 0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => new GameAlgoWebClient({
        baseUrl: "https://gamealgo.example.com",
        gameKey: "ga_live_test",
        experimentIntegrationVersion: invalid as never,
        fetchImpl,
        autoLifecycle: false,
      }),
      /experimentIntegrationVersion must be a positive integer/,
    );
  }
});

test("H5 client works with custom fetchImpl and storage when Response, TextEncoder and AbortController are absent", async () => {
  const originalResponse = globalThis.Response;
  const originalTextEncoder = globalThis.TextEncoder;
  const originalAbortController = globalThis.AbortController;
  const store = new Map<string, string>();
  const uploaded: Array<{ url: string; events?: Array<{ eventType: string }> }> = [];
  const customStorage = {
    async getItem(key: string) { return store.get(key) ?? null; },
    async setItem(key: string, value: string) { store.set(key, value); },
    async removeItem(key: string) { store.delete(key); },
  };
  const customFetch = async (url: string, init?: { body?: string }) => {
    if (url.endsWith("/v1/config")) {
      const body = JSON.stringify({
        contextId: "ctx-instant-no-globals",
        gameId: "instant-game",
        environment: "live",
        configVersion: "1",
        ttlSeconds: 60,
        serverTime: "2026-12-24T00:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => body,
        json: async () => JSON.parse(body),
      };
    }
    if (url.endsWith("/v1/events/batch")) {
      const parsed = JSON.parse(init?.body ?? "{}") as { events?: Array<{ eventType: string }> };
      uploaded.push({ url, events: parsed.events });
      const body = JSON.stringify({ ok: true, accepted: parsed.events?.length ?? 0, rejected: [] });
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => body,
        json: async () => JSON.parse(body),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  Object.defineProperty(globalThis, "Response", { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, "TextEncoder", { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, "AbortController", { value: undefined, configurable: true, writable: true });
  try {
    const client = new GameAlgoWebClient({
      baseUrl: "https://gamealgo.example.com",
      gameKey: "ga_live_instant",
      experimentIntegrationVersion: 1,
      fetchImpl: customFetch,
      storage: customStorage,
      autoLifecycle: false,
      preloadConfigFiles: false,
    });
    assert.equal(await client.waitForReady(2_000), true);
    assert.equal(client.tracker.trackMilestone("new_user", "进入第一关"), true);
    await client.tracker.flush();
    assert.ok(uploaded.some((req) => req.events?.some((event) => event.eventType === "milestone")));
    client.close();
  } finally {
    Object.defineProperty(globalThis, "Response", { value: originalResponse, configurable: true, writable: true });
    Object.defineProperty(globalThis, "TextEncoder", { value: originalTextEncoder, configurable: true, writable: true });
    Object.defineProperty(globalThis, "AbortController", { value: originalAbortController, configurable: true, writable: true });
  }
});
