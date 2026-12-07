import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { GameAlgoApiError, GameAlgoRestClient, createEvent } from "./client.ts";
import { GameAlgoDDAController } from "./dda.ts";
import type { GameAlgoRestClientOptions } from "./types.ts";

const gameKey = "ga_live_test_key_0123456789abcdef";

type TestClientOptions = Omit<GameAlgoRestClientOptions, "experimentIntegrationVersion"> & {
  experimentIntegrationVersion?: number;
  autoStart?: boolean;
};

function createClient(options: TestClientOptions): GameAlgoRestClient {
  return new GameAlgoRestClient({
    experimentIntegrationVersion: 1,
    ...options,
  });
}

test("experimentIntegrationVersion must be a positive integer on init and fetchConfig override", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({
    contextId: "ctx-ver",
    gameId: "Mahjong",
    environment: "live",
    configVersion: "v1",
    ttlSeconds: 60,
    serverTime: "2026-01-01T00:00:00Z",
    experiments: [],
    configFiles: [],
  });
  for (const invalid of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
    assert.throws(
      () => new GameAlgoRestClient({
        baseUrl: "https://gamealgo.test",
        gameKey,
        experimentIntegrationVersion: invalid as never,
        fetchImpl,
      }),
      /experimentIntegrationVersion must be a positive integer/,
    );
  }
  const client = new GameAlgoRestClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    experimentIntegrationVersion: 2,
    autoStart: false,
    fetchImpl,
  } as GameAlgoRestClientOptions);
  for (const invalid of [null, 0, -1, 1.5, Number.NaN, "2"]) {
    await assert.rejects(
      client.fetchConfig({ experimentIntegrationVersion: invalid as never, forceRefresh: true }),
      /experimentIntegrationVersion must be a positive integer/,
    );
  }
  const ok = await client.fetchConfig({ experimentIntegrationVersion: 3, forceRefresh: true });
  assert.equal(ok.contextId, "ctx-ver");
  client.tracker.close();
});

function scriptHash(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

test("shared protocol fixture decodes and executes by immutable script version", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../../protocol/fixtures/config-response.json", import.meta.url), "utf8"));
  const script = readFileSync(new URL("../../protocol/fixtures/script-fixture.js", import.meta.url), "utf8");
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "fixture-user",
    sdkVersion: "fixture",
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/scripts/sv_fixture_001")) {
        return new Response(script, { headers: { "content-type": "application/javascript" } });
      }
      return jsonResponse(fixture);
    },
  });

  assert.equal(await client.waitForReady(), true);
  assert.deepEqual((await client.executor("difficulty").execute({}))?.payload, { level: 2 });
  assert.equal(client.snapshotValue().configFiles.has("script:sv_fixture_001"), true);
});

test("fetchConfig sends Protocol v1 headers and caches by ttl", async () => {
  let calls = 0;
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    sdkVersion: "1.0.0",
    experimentIntegrationVersion: 7,
    isDebug: true,
    autoStart: false,
    now: () => 1000,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      calls += 1;
      assert.equal(request.headers.get("X-GameAlgo-Key"), gameKey);
      assert.equal(request.method, "POST");
      assert.equal(request.url, "https://gamealgo.test/v1/config");
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body.userId, "u1");
      assert.equal(body.userCreatedAt, undefined);
      assert.equal(body.userCreatedLocalAt, undefined);
      assertLocalTimestamp(body.createdLocalAt);
      assert.equal(body.sessionId, client.tracker.currentSessionId());
      assert.equal(body.platform, "maker");
      assert.equal(body.sdkVersion, "1.0.0");
      assert.equal(body.experimentIntegrationVersion, 7);
      assert.equal(body.isDebug, true);
      const device = body.device as Record<string, unknown>;
      assert.equal(device.runtime, "node");
      assert.equal(typeof device.nodeVersion, "string");
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: {},
        }],
        configFiles: [],
      });
    },
  });

  const first = await client.fetchConfig({ userId: "u1" });
  const second = await client.fetchConfig({ userId: "u1" });

  assert.equal(first.gameId, "Mahjong");
  assert.equal(second.configVersion, "v1");
  assert.equal(calls, 1);
  assert.equal(requests[0].url, "https://gamealgo.test/v1/config");
  assert.equal((await client.userIdentity("u1")).userCreatedAt, "2026-05-28T10:00:00.000Z");
});

test("legacy rest input is emitted as the canonical Maker platform", async () => {
  let emittedPlatform = "";
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    platform: "rest" as never,
    autoStart: false,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as Record<string, unknown>;
      emittedPlatform = String(body.platform ?? "");
      return jsonResponse({
        contextId: "ctx-legacy-maker",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    },
  });

  await client.fetchConfig({ userId: "u1" });
  assert.equal(emittedPlatform, "maker");
});

test("base URL path prefix is preserved for Protocol v1 requests", async () => {
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://dirichlet.ai/algo_sdk/",
    gameKey,
    autoStart: false,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return jsonResponse({
        contextId: "ctx-prefixed",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    },
  });

  await client.fetchConfig({ userId: "u1" });
  assert.equal(requests[0].url, "https://dirichlet.ai/algo_sdk/v1/config");
});

test("fetchConfig can force refresh", async () => {
  let calls = 0;
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    now: () => 1000,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: `v${calls}`,
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: {},
        }],
        configFiles: [],
      });
    },
  });

  await client.fetchConfig({ userId: "u1" });
  const refreshed = await client.fetchConfig({ userId: "u1", forceRefresh: true });

  assert.equal(refreshed.configVersion, "v2");
  assert.equal(calls, 2);
});

test("fetchConfigFile returns text and etag", async () => {
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://gamealgo.test/v1/config-files/gameplay.json");
      return new Response("{\"difficulty\":\"normal\"}\n", {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag: "\"sha256:test\"",
        },
      });
    },
  });

  const file = await client.fetchConfigFile("gameplay.json");

  assert.equal(file.name, "gameplay.json");
  assert.equal(file.etag, "\"sha256:test\"");
  assert.equal(file.content, "{\"difficulty\":\"normal\"}\n");
});

test("constructor preloads config files and exposes local executor/config readers", async () => {
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    sdkVersion: "1.0.0",
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.includes("/v1/config-files/gameplay.json")) {
        return new Response(JSON.stringify({ ads: { rewarded: { enabled: false } }, economy: { startCoins: 120 } }), {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: { difficulty: "hard", spawnRate: 0.7 },
        }],
        configFiles: [{
          name: "gameplay.json",
          url: "https://gamealgo.test/v1/config-files/gameplay.json",
          hash: "sha256:test",
        }],
      });
    },
  });

  const executor = client.executor("level_generator");
  assert.equal(executor.isReady, false);
  assert.equal(executor.variant("control"), "control");

  assert.equal(await client.waitForReady(), true);

  assert.equal(executor.isReady, true);
  assert.equal(executor.variant("control"), "variant-a");
  assert.equal(executor.string("difficulty", "normal"), "hard");
  assert.equal(executor.number("spawnRate", 0), 0.7);
  assert.equal(client.config.bool("ads.rewarded.enabled", true, "gameplay.json"), false);
  assert.equal(client.config.number("economy.startCoins", 0), 120);
  assert.equal(requests.length, 2);
});

test("executor executes preloaded script against the local snapshot", async () => {
  const script = `
function execute(input) {
  return {
    payload: { difficulty: input.config.difficulty, turn: input.state.turn },
    diagnostics: { variant: input.meta.variant, userId: input.meta.userId }
  };
}
`;
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    sdkVersion: "1.0.0",
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url === "https://gamealgo.test/v1/scripts/sv_level_generator") {
        return new Response(script, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: { difficulty: "hard" },
          script: {
            versionId: "sv_level_generator",
            name: "level-generator.js",
            url: "/v1/scripts/sv_level_generator",
            hash: await scriptHash(script),
          },
        }],
        configFiles: [],
      });
    },
  });

  assert.equal(await client.waitForReady(), true);
  const result = await client.executor("level_generator").execute({ turn: 7 });

  assert.deepEqual(result?.payload, { difficulty: "hard", turn: 7 });
  assert.deepEqual(result?.diagnostics, { variant: "variant-a", userId: "u1" });
});

test("executor preloads versioned script URLs", async () => {
  const script = `
function execute(input) {
  return {
    payload: { mode: input.config.mode, turn: input.state.turn },
    diagnostics: { variant: input.meta.variant }
  };
}
`;
  const requestedUrls: string[] = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    sdkVersion: "1.0.0",
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requestedUrls.push(request.url);
      if (request.url === "https://gamealgo.test/v1/scripts/sv_test_script") {
        return new Response(script, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      if (request.url.includes("/v1/config-files/level-generator.js")) {
        return new Response("not found", { status: 404 });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: { mode: "versioned" },
          script: {
            versionId: "sv_test_script",
            name: "level-generator.js",
            url: "https://gamealgo.test/v1/scripts/sv_test_script",
            hash: await scriptHash(script),
          },
        }],
        configFiles: [],
      });
    },
  });

  assert.equal(await client.waitForReady(), true);
  const result = await client.executor("level_generator").execute({ turn: 9 });

  assert.deepEqual(result?.payload, { mode: "versioned", turn: 9 });
  assert.deepEqual(result?.diagnostics, { variant: "variant-a" });
  assert.equal(requestedUrls.includes("https://gamealgo.test/v1/scripts/sv_test_script"), true);
  assert.equal(requestedUrls.some((url) => url.includes("/v1/config-files/level-generator.js")), false);
  assert.equal(client.snapshotValue().configFiles.has("script:sv_test_script"), true);
});

test("constructor restores persisted snapshot then still tries to refresh", async () => {
  const storage = new MapStorage();
  const first = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("/v1/config-files/gameplay.json")) {
        return new Response("{\"difficulty\":\"cached\"}\n", {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "cached-v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: { difficulty: "cached-hard" },
        }],
        configFiles: [{
          name: "gameplay.json",
          url: "https://gamealgo.test/v1/config-files/gameplay.json",
          hash: "sha256:test",
        }],
      });
    },
  });
  assert.equal(await first.waitForReady(), true);

  let refreshAttempts = 0;
  const second = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    fetchImpl: async () => {
      refreshAttempts += 1;
      throw new Error("offline");
    },
  });

  assert.equal(await second.waitForReady(), true);

  assert.equal(refreshAttempts, 1);
  assert.equal(second.executor("level_generator").variant("control"), "variant-a");
  assert.equal(second.config.string("difficulty", "", "gameplay.json"), "cached");
});

test("constructor generates and reuses anonymous user id when userId is omitted", async () => {
  const storage = new MapStorage();
  const configBodies: Array<Record<string, unknown>> = [];
  const first = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    now: () => Date.parse("2026-05-28T10:00:00.000Z"),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      configBodies.push(await request.json() as Record<string, unknown>);
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: {},
        }],
        configFiles: [],
      });
    },
  });

  assert.equal(await first.waitForReady(), true);
  const firstIdentity = await first.userIdentity();

  const second = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      configBodies.push(await request.json() as Record<string, unknown>);
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v2",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    },
  });

  assert.equal(await second.waitForReady(), true);
  const secondIdentity = await second.userIdentity();

  assert.equal(firstIdentity.userId, secondIdentity.userId);
  assert.equal(firstIdentity.userCreatedAt, "2026-05-28T10:00:00.000Z");
  assert.equal(firstIdentity.userCreatedLocalAt, secondIdentity.userCreatedLocalAt);
  assertLocalTimestamp(firstIdentity.userCreatedLocalAt);
  assert.equal(configBodies[0].userId, firstIdentity.userId);
  assert.equal(configBodies[1].userId, firstIdentity.userId);
});

test("constructor backfills createdAt for persisted legacy user id", async () => {
  const storage = new MapStorage();
  storage.setItem("gamealgo_user_id", "legacy-user");
  let configRequest: Record<string, unknown> = {};
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    eventFlushIntervalMs: 0,
    now: () => Date.parse("2026-05-28T10:00:00.000Z"),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/events/batch")) {
        const body = await request.json() as { events: Array<Record<string, unknown>> };
        return jsonResponse({ ok: true, accepted: body.events.length });
      }
      configRequest = await request.json() as Record<string, unknown>;
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [],
        configFiles: [],
      });
    },
  });

  assert.equal(await client.waitForReady(), true);
  const identity = await client.userIdentity();
  assert.equal(identity.userId, "legacy-user");
  assert.equal(identity.userCreatedAt, "2026-05-28T10:00:00.000Z");
  assertLocalTimestamp(identity.userCreatedLocalAt);
  const identityPrefix = `gamealgo:v1:identity:https://gamealgo.test:${createHash("sha256").update(gameKey).digest("hex")}`;
  assert.equal(storage.getItem(`${identityPrefix}:created-at`), "2026-05-28T10:00:00.000Z");
  assert.equal(storage.getItem(`${identityPrefix}:created-local-at`), identity.userCreatedLocalAt);
  assert.equal(storage.getItem("gamealgo_user_id"), undefined);
  assert.equal(configRequest.userId, "legacy-user");
  assert.equal(configRequest.userCreatedAt, undefined);
  assert.equal(configRequest.userCreatedLocalAt, undefined);
  assertLocalTimestamp(configRequest.createdLocalAt);
  client.tracker.close();
});

test("first-init registration calibrates from serverTime, ignores tampered device clocks, and defers while offline", async () => {
  const storage = new MapStorage();
  const configBodies: Array<Record<string, unknown>> = [];
  let offline = true;
  let serverTime = "2026-12-03T08:00:00.000Z";
  const brokenClock = () => Date.parse("2008-01-01T00:00:00.000Z");

  const first = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    eventFlushIntervalMs: 0,
    now: brokenClock,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      configBodies.push(await request.json() as Record<string, unknown>);
      if (offline) throw new Error("network unavailable");
      return jsonResponse({
        contextId: "ctx-calibrated",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime,
        experiments: [],
        configFiles: [],
      });
    },
  });

  // Offline first init does not persist broken device clock as registration time.
  assert.equal(await first.waitForReady(), false);
  const offlineIdentity = await first.userIdentity();
  assert.equal(offlineIdentity.userCreatedAt, "");
  assert.equal(offlineIdentity.userCreatedLocalAt, "");
  assert.equal(configBodies[0].userCreatedAt, undefined);
  assert.equal(configBodies[0].userCreatedLocalAt, undefined);

  const preAdjustParams: Record<string, string> = {};
  await first.configureAdjustServerCallbackParams((key, value) => { preAdjustParams[key] = value; });
  assert.equal(preAdjustParams.gamealgo_user_id, offlineIdentity.userId);
  assert.equal(preAdjustParams.gamealgo_user_created_at, undefined);
  first.tracker.close();

  // Next launch online calibrates registration from serverTime (not 2008 device clock).
  offline = false;
  const second = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    eventFlushIntervalMs: 0,
    now: brokenClock,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      configBodies.push(await request.json() as Record<string, unknown>);
      return jsonResponse({
        contextId: "ctx-calibrated-2",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v2",
        ttlSeconds: 60,
        serverTime,
        experiments: [],
        configFiles: [],
      });
    },
  });
  assert.equal(await second.waitForReady(), true);
  assert.equal(configBodies[1].userCreatedAt, undefined);
  const calibrated = await second.userIdentity();
  assert.equal(calibrated.userId, offlineIdentity.userId);
  assert.equal(calibrated.userCreatedAt, "2026-12-03T08:00:00.000Z");
  assertLocalTimestamp(calibrated.userCreatedLocalAt);
  assert.equal(Date.parse(calibrated.userCreatedLocalAt), Date.parse("2026-12-03T08:00:00.000Z"));

  const postAdjustParams: Record<string, string> = {};
  await second.configureAdjustServerCallbackParams((key, value) => { postAdjustParams[key] = value; });
  assert.equal(postAdjustParams.gamealgo_user_created_at, "2026-12-03T08:00:00.000Z");
  second.tracker.close();

  // Third launch sends persisted calibrated registration and keeps it unchanged.
  serverTime = "2026-12-04T09:00:00.000Z";
  const third = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    eventFlushIntervalMs: 0,
    now: brokenClock,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      configBodies.push(await request.json() as Record<string, unknown>);
      return jsonResponse({
        contextId: "ctx-calibrated-3",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v3",
        ttlSeconds: 60,
        serverTime,
        experiments: [],
        configFiles: [],
      });
    },
  });
  assert.equal(await third.waitForReady(), true);
  assert.equal(configBodies[2].userCreatedAt, "2026-12-03T08:00:00.000Z");
  assert.equal(configBodies[2].userCreatedLocalAt, calibrated.userCreatedLocalAt);
  assert.equal((await third.userIdentity()).userCreatedAt, "2026-12-03T08:00:00.000Z");
  third.tracker.close();
});

test("configureAdjustServerCallbackParams uses GameAlgo identity", async () => {
  const storage = new MapStorage();
  storage.setItem("gamealgo_user_id", "u1");
  storage.setItem("gamealgo_user_created_at", "2026-05-28T10:00:00.000Z");
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    autoStart: false,
  });

  const params: Record<string, string> = {};
  await client.configureAdjustServerCallbackParams((key, value) => {
    params[key] = value;
  });

  assert.equal(params.gamealgo_user_id, "u1");
  assert.equal(params.gamealgo_user_created_at, "2026-05-28T10:00:00.000Z");
  client.tracker.close();
});

test("uploadEvents fills timestamp and preserves payload fields", async () => {
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    sdkVersion: "1.2.3",
    appVersion: "4.5.6",
    autoStart: false,
    now: () => Date.parse("2026-05-28T10:00:00.000Z"),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, "POST");
      assert.equal(request.url, "https://gamealgo.test/v1/events/batch");
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      assert.equal(body.events[0].contextId, "ctx-1");
      assert.equal(body.events[0].timestamp, "2026-05-28T10:00:00.000Z");
      assertLocalTimestamp(body.events[0].createdLocalAt);
      assert.equal(Date.parse(body.events[0].createdLocalAt as string), Date.parse(body.events[0].timestamp as string));
      assert.deepEqual(body.events[0].payload, { reason: "manual" });
      return jsonResponse({ ok: true, accepted: 1 });
    },
  });

  const result = await client.uploadEvents([{
    eventId: "event-1",
    contextId: "ctx-1",
    userId: "u1",
    sessionId: "s1",
    eventType: "session_start",
    payload: { reason: "manual" },
  }]);

  assert.equal(result.accepted, 1);
});

test("setAttribution posts user attribution once until it changes", async () => {
  const storage = new MapStorage();
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    autoStart: false,
    now: () => Date.parse("2026-05-28T10:00:00.000Z"),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      assert.equal(request.headers.get("X-GameAlgo-Key"), gameKey);
      assert.equal(request.url, "https://gamealgo.test/v1/attribution");
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body.userId, "u1");
      assert.equal(body.userCreatedAt, undefined);
      assert.equal(body.platform, "maker");
      assert.equal(body.provider, "adjust");
      assert.equal((body.attribution as Record<string, unknown>).network, "facebook");
      return jsonResponse({ ok: true, accepted: 1, attributionHash: body.attributionHash });
    },
  });

  const first = await client.setAttribution({
    userId: "u1",
    provider: "adjust",
    attribution: { network: "facebook", campaign: "launch" },
    attributedAt: "2026-05-28T09:59:00.000Z",
  });
  const second = await client.setAttribution({
    userId: "u1",
    provider: "adjust",
    attribution: { campaign: "launch", network: "facebook" },
    attributedAt: "2026-05-28T09:59:00.000Z",
  });

  assert.equal(first.accepted, 1);
  assert.equal(second.accepted, 0);
  assert.equal(first.attributionHash, second.attributionHash);
  assert.equal(requests.length, 1);
});

test("setAttribution normalizes Adjust no-consent attribution as unknown", async () => {
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    autoStart: false,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      const body = await request.json() as Record<string, unknown>;
      assert.equal(body.status, "unknown");
      return jsonResponse({ ok: true, accepted: 1, attributionHash: body.attributionHash });
    },
  });

  await client.setAttribution({
    provider: "adjust",
    status: "attributed",
    attribution: {
      tracker_token: "unattr",
      network: "No User Consent",
      tracker_name: "No User Consent",
    },
  });

  assert.equal(requests.length, 1);
});

test("context identifier setters upload every update independently", async () => {
  const storage = new MapStorage();
  const identifiers: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    autoStart: false,
    now: () => Date.parse("2026-05-28T10:00:00.000Z"),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/config")) {
        return jsonResponse({
          contextId: "ctx-1",
          gameId: "Mahjong",
          environment: "live",
          configVersion: "v1",
          ttlSeconds: 60,
          serverTime: "2026-05-28T10:00:00.000Z",
          experiments: [],
          configFiles: [],
        });
      }
      assert.equal(request.url, "https://gamealgo.test/v1/context-identifiers");
      const body = await request.json() as Record<string, unknown>;
      identifiers.push(body);
      return jsonResponse({ ok: true, accepted: 1, identifierHash: body.identifierHash });
    },
  });

  await client.fetchConfig({ userId: "u1" });
  const first = await client.setAdjustAdid("adjust-1");
  const duplicate = await client.setAdjustAdid("adjust-1");
  await client.setFirebaseAppInstanceId("firebase-1");
  await client.setGoogleAdvertisingId("00000000-0000-0000-0000-000000000000");
  await client.setIdfa("00000000-0000-0000-0000-000000000000");
  await client.setIdfv("vendor-1");

  assert.equal(first.accepted, 1);
  assert.equal(duplicate.accepted, 1);
  assert.equal(identifiers.length, 6);
  assert.deepEqual(identifiers.map((item) => item.identifierType), [
    "adjust_adid",
    "adjust_adid",
    "firebase_app_instance_id",
    "gaid",
    "idfa",
    "idfv",
  ]);
  assert.equal(identifiers[3].identifierValue, null);
  assert.equal(identifiers[4].identifierValue, null);
  assert.equal(identifiers[5].identifierValue, "vendor-1");
  assert.equal(identifiers[0].contextId, "ctx-1");
  assert.equal(identifiers[0].userId, "u1");
});

test("tracker buffers events until context is ready", async () => {
  let uploadedEvents: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://gamealgo.test/v1/events/batch");
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploadedEvents = body.events;
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });

  client.tracker.identify("u1", "s1", "2026-05-28T10:00:00.000Z");
  assert.equal(client.tracker.trackLevelEnd({ level: 3 }), true);
  assert.deepEqual(await client.tracker.flush(), []);
  assert.equal(uploadedEvents.length, 0);

  client.tracker.setContextId("ctx-1");
  const responses = await client.tracker.flush();

  assert.equal(responses[0].accepted, 1);
  assert.equal(uploadedEvents[0].contextId, "ctx-1");
  assert.equal(uploadedEvents[0].eventType, "level_end");
  client.tracker.close();
});

test("tracker binds context once and preserves it across same-session refreshes", async () => {
  let uploadedEvents: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploadedEvents = body.events;
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });

  client.tracker.identify("u1", "s1");
  client.tracker.trackLevelStart({ level: 1 });
  client.tracker.setContextId("ctx-1");
  client.tracker.setContextId("ctx-2");
  client.tracker.trackLevelEnd({ level: 1 });
  await client.tracker.flush();

  assert.deepEqual(uploadedEvents.map((event) => event.contextId), ["ctx-1", "ctx-2"]);
  client.tracker.close();
});

test("tracker applies the downloaded ordinary-event limit per context and exempts revenue", async () => {
  const diagnostics: Array<Record<string, unknown>> = [];
  const uploaded: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/config")) {
        return jsonResponse({
          contextId: "ctx-quota",
          gameId: "Mahjong",
          environment: "live",
          configVersion: "quota-v1",
          ttlSeconds: 60,
          serverTime: "2026-10-15T10:00:00.000Z",
          eventQuota: {
            mode: "enforce",
            policyVersion: 4,
            ordinaryEventLimit: 2,
            quotaDate: "2026-10-15",
            resetAt: "2026-10-16T00:00:00.000Z",
            exemptEventTypes: ["purchase", "ad_view"],
          },
          experiments: [],
          configFiles: [],
        });
      }
      if (request.url.endsWith("/v1/diagnostics/sdk")) {
        diagnostics.push(await request.json() as Record<string, unknown>);
        return jsonResponse({ ok: true, accepted: 1 });
      }
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploaded.push(...body.events);
      return jsonResponse({ ok: true, accepted: body.events.length, rejected: [] });
    },
  });

  await client.fetchConfig({ userId: "u1" });
  assert.equal(client.tracker.trackLevelStart({ level: 1 }), true);
  assert.equal(client.tracker.trackLevelEnd({ level: 1 }), true);
  assert.equal(client.tracker.trackEvent("overflow"), false);
  assert.equal(client.tracker.trackEvent("overflow"), false);
  assert.equal(client.tracker.trackPurchase("sku", 1, "USD"), true);
  assert.equal(client.tracker.trackAdPlacement("gap_0123456789abcdef0123456789abcdef", 1), true);
  await client.tracker.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(uploaded.map((event) => event.eventType), ["level_start", "level_end", "purchase", "ad_view"]);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].reasonCode, "context_event_quota_exceeded");
  assert.match(String(diagnostics[0].reasonDetail), /limit=2;observed=3;policyVersion=4/);
  client.tracker.close();
});

test("tracker limits custom events per context and reports one guard diagnostic", async () => {
  const diagnostics: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    eventQueueLimit: 6000,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/diagnostics/sdk")) {
        diagnostics.push(await request.json() as Record<string, unknown>);
        return jsonResponse({ ok: true, accepted: 1 });
      }
      throw new Error("event upload is not expected without a context");
    },
  });
  client.tracker.identify("u1", "s1");
  for (let index = 0; index < 1000; index += 1) assert.equal(client.tracker.trackEvent("frame_sample"), true);
  assert.equal(client.tracker.trackEvent("frame_sample"), false);
  assert.equal(client.tracker.trackEvent("frame_sample"), false);
  for (let index = 0; index < 1200; index += 1) assert.equal(client.tracker.trackLevelEnd({ level: index }), true);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].stage, "event_guard");
  assert.equal(diagnostics[0].reasonCode, "custom_event_quota_exceeded");
  assert.match(String(diagnostics[0].reasonDetail), /eventType=_frame_sample;scope=context_event_type;limit=1000/);
  client.tracker.close();
});

test("legacy session and game events use custom-event quotas without SDK helpers", async () => {
  const diagnostics: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    eventQueueLimit: 4000,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/diagnostics/sdk")) {
        diagnostics.push(await request.json() as Record<string, unknown>);
        return jsonResponse({ ok: true, accepted: 1 });
      }
      throw new Error("event upload is not expected without a context");
    },
  });
  client.tracker.identify("u1", "legacy-events-session");

  for (const eventType of ["session_start", "game_start", "game_over"]) {
    for (let index = 0; index < 1000; index += 1) {
      assert.equal(client.tracker.track(eventType, {}), true);
    }
    assert.equal(client.tracker.track(eventType, {}), false);
  }
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal("gameStart" in client.tracker, false);
  assert.equal("gameOver" in client.tracker, false);
  assert.equal("move" in client.tracker, false);
  assert.equal("replay" in client.tracker, false);
  assert.equal("quit" in client.tracker, false);
  assert.deepEqual(
    diagnostics.map((diagnostic) => String(diagnostic.reasonDetail).match(/eventType=([^;]+)/)?.[1]),
    ["session_start", "game_start", "game_over"],
  );
  client.tracker.close();
});

test("tracker limits custom event cardinality and total volume per context", async () => {
  const diagnostics: Array<Record<string, unknown>> = [];
  const createQuotaClient = () => createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    eventQueueLimit: 6000,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/diagnostics/sdk")) {
        diagnostics.push(await request.json() as Record<string, unknown>);
        return jsonResponse({ ok: true, accepted: 1 });
      }
      throw new Error("event upload is not expected without a context");
    },
  });

  const cardinalityClient = createQuotaClient();
  cardinalityClient.tracker.identify("u1", "cardinality-session");
  for (let index = 0; index < 100; index += 1) {
    assert.equal(cardinalityClient.tracker.trackEvent(`event_${index}`), true);
  }
  assert.equal(cardinalityClient.tracker.trackEvent("event_100"), false);

  const totalClient = createQuotaClient();
  totalClient.tracker.identify("u1", "total-session");
  for (let type = 0; type < 5; type += 1) {
    for (let index = 0; index < 1000; index += 1) {
      assert.equal(totalClient.tracker.trackEvent(`volume_${type}`), true);
    }
  }
  assert.equal(totalClient.tracker.trackEvent("volume_5"), false);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(diagnostics.length, 2);
  assert.match(String(diagnostics[0].reasonDetail), /scope=distinct_event_types;limit=100;observed=101/);
  assert.match(String(diagnostics[1].reasonDetail), /scope=context_total;limit=5000;observed=5001/);
  cardinalityClient.tracker.close();
  totalClient.tracker.close();
});

test("new session preserves unbound old events without rebinding them to the new context", async () => {
  let uploadedEvents: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploadedEvents.push(...body.events);
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });

  client.tracker.identify("u1", "s1");
  client.tracker.trackEvent("unbound");
  client.tracker.setContextId("ctx-1");
  client.tracker.trackEvent("bound");
  client.tracker.setContextId("");
  client.tracker.trackEvent("drop_me");
  client.tracker.newSession("s2");
  client.tracker.setContextId("ctx-2");
  client.tracker.trackEvent("new_session");
  await client.tracker.flush();

  assert.deepEqual(uploadedEvents.map((event) => event.eventType), ["_unbound", "_bound", "_new_session"]);
  assert.deepEqual(uploadedEvents.map((event) => event.contextId), ["ctx-1", "ctx-1", "ctx-2"]);
  client.tracker.bindSessionContext("s1", "ctx-1");
  await client.tracker.flush();
  assert.deepEqual(uploadedEvents.slice(3).map(event => event.eventType), ["_drop_me", "session_end"]);
  assert.ok(uploadedEvents.slice(3).every(event => event.sessionId === "s1" && event.contextId === "ctx-1"));
  client.tracker.close();
});

test("milestones add registration elapsed time and stay deduplicated across data versions", async () => {
  const storage = new MapStorage();
  const uploaded: Array<Record<string, unknown>> = [];
  const createMilestoneClient = (now: number) => createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    autoStart: false,
    eventFlushIntervalMs: 0,
    now: () => now,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploaded.push(...body.events);
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });

  const first = createMilestoneClient(Date.parse("2026-09-15T10:00:05.000Z"));
  first.tracker.identify("u1", "s1", "2026-09-15T10:00:00.000Z");
  first.tracker.setContextId("ctx-v1");
  assert.equal(first.tracker.trackMilestone("new_user", "完成引导", {
    milestoneType: "ignored",
    milestonePoint: "ignored",
    elapsedSinceRegistrationMs: 999_999,
  }), true);
  assert.equal(first.tracker.trackMilestone("new_user", "完成引导"), false);
  assert.equal(first.tracker.trackMilestone("global", "完成引导"), true);
  await first.tracker.flush();

  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[0].eventType, "milestone");
  assert.equal((uploaded[0].payload as Record<string, unknown>).milestoneType, "new_user");
  assert.equal((uploaded[0].payload as Record<string, unknown>).milestonePoint, "完成引导");
  assert.equal((uploaded[0].payload as Record<string, unknown>).elapsedSinceRegistrationMs, 5_000);
  assert.ok(storage.keys().some((key) => key.endsWith(":milestones")));
  first.tracker.close();

  const restored = createMilestoneClient(Date.parse("2026-09-15T10:00:10.000Z"));
  await restored.tracker.flush();
  restored.tracker.identify("u1", "s2", "2026-09-15T10:00:00.000Z");
  restored.tracker.setContextId("ctx-v1-restored");
  assert.equal(restored.tracker.trackMilestone("new_user", "完成引导"), false);

  restored.tracker.newSession("s3");
  restored.tracker.setContextId("ctx-v2");
  assert.equal(restored.tracker.trackMilestone("new_user", "完成引导"), false);
  restored.tracker.close();
});

test("tracker persists the full queue after three failures and restores it until ack", async () => {
  const storage = new MapStorage();
  let attempts = 0;
  const first = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async () => {
      attempts += 1;
      throw new Error("offline");
    },
  });
  first.tracker.identify("u1", "s1");
  first.tracker.setContextId("ctx-1");
  first.tracker.trackLevelEnd({ level: 2 });
  for (let index = 0; index < 3; index += 1) {
    await assert.rejects(first.tracker.flush(), /offline/);
  }
  assert.equal(attempts, 3);
  const persistenceKey = storage.keys().find((key) => key.includes(":event-queue:"));
  assert.ok(persistenceKey);
  assert.match(storage.getItem(persistenceKey!) ?? "", /"eventType":"level_end"/);
  first.tracker.close();

  let restoredEvents: Array<Record<string, unknown>> = [];
  const second = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    storage,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      restoredEvents = body.events;
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });
  await second.tracker.flush();
  assert.equal(restoredEvents.length, 1);
  assert.equal(restoredEvents[0].contextId, "ctx-1");
  assert.equal(storage.getItem(persistenceKey!), undefined);
  second.tracker.close();
});

test("tracker queues and flushes events after ready identifies user", async () => {
  let now = Date.parse("2026-05-28T10:00:00.000Z");
  const requests: Request[] = [];
  let uploadedEvents: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    sdkVersion: "1.2.3",
    appVersion: "4.5.6",
    isDebug: true,
    eventFlushIntervalMs: 0,
    now: () => now,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith("/v1/events/batch")) {
        const body = await request.json() as { events: Array<Record<string, unknown>> };
        uploadedEvents = body.events;
        return jsonResponse({ ok: true, accepted: body.events.length });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: {},
        }],
        configFiles: [],
      });
    },
  });

  assert.equal(await client.waitForReady(), true);
  now += 1500;
  assert.equal(client.tracker.trackLevelEnd({ level: 3 }), true);
  now += 500;
  assert.equal(client.tracker.trackSessionEnd({ reason: "background" }), true);
  const responses = await client.tracker.flush();

  assert.equal(responses[0].accepted, 2);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "https://gamealgo.test/v1/events/batch");
  assert.equal(uploadedEvents.length, 2);
  assert.equal(uploadedEvents[0].userId, "u1");
  assert.equal(uploadedEvents[0].contextId, "ctx-1");
  assert.equal(uploadedEvents[0].sessionId, uploadedEvents[1].sessionId);
  assert.equal(uploadedEvents[0].eventType, "level_end");
  assert.equal(uploadedEvents[0].timestamp, "2026-05-28T10:00:01.500Z");
  assertLocalTimestamp(uploadedEvents[0].createdLocalAt);
  assert.equal(Date.parse(uploadedEvents[0].createdLocalAt as string), Date.parse(uploadedEvents[0].timestamp as string));
  assert.equal(uploadedEvents[0].isDebug, true);
  assert.deepEqual(uploadedEvents[0].payload, { level: 3 });
  assert.equal(uploadedEvents[1].eventType, "session_end");
  assert.equal((uploadedEvents[1].payload as Record<string, unknown>).sessionDurationMs, 2000);
  client.tracker.close();
});

test("custom events preserve payload", async () => {
  let uploadedEvents: Array<Record<string, unknown>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/events/batch")) {
        const body = await request.json() as { events: Array<Record<string, unknown>> };
        uploadedEvents = body.events;
        return jsonResponse({ ok: true, accepted: body.events.length });
      }
      return jsonResponse({
        contextId: "ctx-1",
        gameId: "Mahjong",
        environment: "live",
        configVersion: "v1",
        ttlSeconds: 60,
        serverTime: "2026-05-28T10:00:00.000Z",
        experiments: [{
          key: "level_generator",
          experimentId: "exp-level-generator-001",
          variant: "variant-a",
          config: {},
        }],
        configFiles: [],
      });
    },
  });

  assert.equal(await client.waitForReady(), true);
  assert.equal(client.tracker.trackEvent("custom_action", { button: "start", value: 2 }), true);
  await client.tracker.flush();

  assert.equal(uploadedEvents[0].eventType, "_custom_action");
  assert.deepEqual(uploadedEvents[0].payload, { button: "start", value: 2 });
  client.tracker.close();
});

test("trackAdPlacement sends the shared ID-only contract, rejects invalid input and leaves caller payload intact", async () => {
  const fixture = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../../protocol/fixtures/ad-placement-event.json", import.meta.url), "utf8"));
  const uploaded: Array<Record<string, any>> = [];
  let failures = 1;
  const attempts: Array<Record<string, any>[]> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test", gameKey, userId: "u1", eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/events/batch")) {
        const body = await request.json() as { events: Array<Record<string, any>> };
        attempts.push(body.events);
        if (failures-- > 0) return jsonResponse({ error: "ad_placement_unavailable" }, 503);
        uploaded.push(...body.events);
        return jsonResponse({ ok: true, accepted: body.events.length });
      }
      return jsonResponse({ contextId: "ctx-placement", gameId: "Mahjong", environment: "live", configVersion: "v1", ttlSeconds: 60, serverTime: "2026-10-28T00:00:00Z", experiments: [], configFiles: [] });
    },
  });
  try {
    assert.equal(await client.waitForReady(), true);
    assert.equal("trackAd" in client.tracker, false, "new SDK exposes only the registered placement API");
    for (const value of [NaN, Infinity, -Infinity]) assert.equal(client.tracker.trackAdPlacement(fixture.adPlacementId, value), false);
    assert.equal(client.tracker.trackAdPlacement(fixture.adPlacementId, fixture.revenue, fixture.network, fixture.payload), true);
    assert.equal(client.tracker.trackAdPlacement(fixture.adPlacementId, 0, { trackId: "zero" }), true);
    assert.equal(client.tracker.trackAdPlacement(fixture.adPlacementId, 0), true);
    for (const id of fixture.invalidIds) assert.equal(client.tracker.trackAdPlacement(id, 0, { trackId: "fallback" }), true, JSON.stringify(id));
    await assert.rejects(client.tracker.flush());
    await client.tracker.flush();
    assert.equal(uploaded.length, 3 + fixture.invalidIds.length);
    assert.equal(uploaded[0].eventType, "ad_view");
    assert.deepEqual(uploaded[0].payload, fixture.expectedPayload);
    assert.deepEqual(uploaded[1].payload, { adPlacementId: fixture.adPlacementId, revenue: 0, trackId: "zero" });
    assert.deepEqual(uploaded[2].payload, { adPlacementId: fixture.adPlacementId, revenue: 0 });
    assert.equal(uploaded[3].payload.adPlacementId, undefined);
    assert.equal(uploaded[3].payload.adPlacementUnregistered, true);
    assert.equal(uploaded[3].payload.placement, "未登记广告位");
    assert.equal(uploaded[3].payload.adType, "unknown");
    assert.equal(uploaded[3].payload.trackId, "fallback");
    assert.equal(uploaded[4].payload.placement, "revive");
    assert.equal(uploaded[4].payload.invalidAdPlacementId, "revive");
    assert.equal(attempts[0][0].eventId, attempts[1][0].eventId);
    assert.equal(fixture.payload.placement, "legacy-name");
    assert.equal(fixture.payload.revenue, 999);
  } finally { client.tracker.close(); }
});

test("DDA controller persists rolling behavior windows and executes decisions", async () => {
  const storage = new MapStorage();
  let scriptState: unknown;
  const assignment = {
    key: "level_dda",
    experimentId: "exp-dda",
    variant: "assist",
    config: {},
  };
  const executor = {
    async execute(state: unknown) {
      scriptState = state;
      return {
        payload: { adjustment: "decrease", difficultyBand: "easy" },
        diagnostics: { score: 4 },
        assignment,
      } as const;
    },
  };
  const dda = new GameAlgoDDAController(executor, storage, "dda:test", { recentWindowSize: 2 });

  await dda.recordBehavior("level_failed");
  await dda.recordBehavior("item_used", 2);
  await dda.completeStep("level-1");
  await dda.completeStep("level-2");
  await dda.recordBehavior("mistake");

  const decision = await dda.decide({ level: 3 });
  assert.equal(decision.adjustment, "decrease");
  assert.equal(decision.isFallback, false);
  assert.deepEqual(scriptState, {
    context: { level: 3 },
    behavior: {
      current: { mistake: 1 },
      recent: { level_failed: 1, item_used: 2 },
      lifetime: { level_failed: 1, item_used: 2, mistake: 1 },
      recentSteps: [
        { stepId: "level-1", behaviors: { level_failed: 1, item_used: 2 } },
        { stepId: "level-2", behaviors: {} },
      ],
      completedSteps: 2,
      windowSize: 2,
    },
  });

  const restored = new GameAlgoDDAController(executor, storage, "dda:test", { recentWindowSize: 2 });
  assert.deepEqual((await restored.snapshot()).behavior.lifetime, { level_failed: 1, item_used: 2, mistake: 1 });
});

test("DDA controller falls back to keep for invalid script output", async () => {
  const dda = new GameAlgoDDAController({
    async execute() {
      return {
        payload: { adjustment: "unexpected" },
        diagnostics: {},
        assignment: { key: "level_dda", experimentId: "exp-dda", variant: "bad", config: {} },
      };
    },
  }, undefined, "dda:test");

  const decision = await dda.decide();
  assert.equal(decision.adjustment, "keep");
  assert.equal(decision.isFallback, true);
});

test("throws structured API errors", async () => {
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    autoStart: false,
    fetchImpl: async () => jsonResponse({ error: "invalid_game_key", message: "Unknown key" }, 403),
  });

  await assert.rejects(
    () => client.fetchConfig({ userId: "u1" }),
    (error) => {
      assert.ok(error instanceof GameAlgoApiError);
      assert.equal(error.status, 403);
      assert.equal(error.code, "invalid_game_key");
      return true;
    },
  );
});

test("createEvent fills eventId and timestamp", () => {
  const event = createEvent({
    contextId: "ctx-1",
    userId: "u1",
    sessionId: "s1",
    eventType: "session_start",
    payload: {},
  });

  assert.equal(typeof event.eventId, "string");
  assert.equal(event.contextId, "ctx-1");
  assert.equal(typeof event.timestamp, "string");
  assertLocalTimestamp(event.createdLocalAt);
  assert.equal(Date.parse(event.createdLocalAt as string), Date.parse(event.timestamp as string));
});

test("tracker drops terminal 4xx poison-pill batches and backs off auto-flushes on transient failures", async () => {
  let now = 1_000_000;
  let mode: "400" | "503" | "200" = "400";
  const uploaded: Array<Array<Record<string, unknown>>> = [];
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    userId: "u1",
    autoStart: false,
    eventFlushIntervalMs: 0,
    eventMaxBatchSize: 2,
    now: () => now,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as { events: Array<Record<string, unknown>> };
      uploaded.push(body.events);
      if (mode === "400") return jsonResponse({ error: "invalid_request", message: "bad payload" }, 400);
      if (mode === "503") return jsonResponse({ error: "server_error", message: "unavailable" }, 503);
      return jsonResponse({ ok: true, accepted: body.events.length });
    },
  });
  client.tracker.identify("u1", "s1");
  client.tracker.setContextId("ctx-1");

  client.tracker.trackLevelStart({ level: "poison" });
  await assert.rejects(client.tracker.flush(), /bad payload/);
  assert.equal(uploaded.length, 1);

  mode = "200";
  client.tracker.trackLevelEnd({ level: "valid" });
  await client.tracker.flush();
  assert.equal(uploaded.length, 2);
  assert.deepEqual(uploaded[1].map((event) => event.eventType), ["level_end"]);

  mode = "503";
  client.tracker.trackLevelStart({ level: "retry-1" });
  await assert.rejects(client.tracker.flush(), /unavailable/);
  assert.equal(uploaded.length, 3);

  // Within backoff window (1000ms), hitting maxBatchSize must not trigger another automatic upload storm.
  client.tracker.trackLevelStart({ level: "retry-2" });
  client.tracker.trackLevelStart({ level: "retry-3" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(uploaded.length, 3);

  now += 2_000;
  mode = "200";
  await client.tracker.flush();
  assert.ok(uploaded.length >= 4);
  client.tracker.close();
});

test("concurrent anonymous userIdentity calls share one generated ID and config file fetch supports 304", async () => {
  const storage = new MapStorage();
  let fileRequests = 0;
  const client = createClient({
    baseUrl: "https://gamealgo.test",
    gameKey,
    storage,
    autoStart: false,
    eventFlushIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/config-files/gameplay.json")) {
        fileRequests += 1;
        if (request.headers.get("if-none-match") === '"sha256:abc"') {
          return new Response(null, { status: 304, headers: { etag: '"sha256:abc"' } });
        }
        return new Response('{"hp":100}', {
          status: 200,
          headers: { "content-type": "application/json", etag: '"sha256:abc"' },
        });
      }
      throw new Error(`Unexpected URL: ${request.url}`);
    },
  });

  const [a, b, c] = await Promise.all([client.userIdentity(), client.userIdentity(), client.userIdentity()]);
  assert.equal(a.userId, b.userId);
  assert.equal(b.userId, c.userId);

  const first = await client.fetchConfigFile("gameplay.json");
  assert.equal(first.content, '{"hp":100}');
  assert.equal(client.config.number("hp", 0, "gameplay.json"), 100);
  const cachedByHash = await client.fetchConfigFile("gameplay.json", { expectedHash: "sha256:abc" });
  assert.equal(cachedByHash.content, '{"hp":100}');
  assert.equal(fileRequests, 1);

  const revalidated = await client.fetchConfigFile("gameplay.json");
  assert.equal(revalidated.content, '{"hp":100}');
  assert.equal(fileRequests, 2);
  client.tracker.close();
});

function assertLocalTimestamp(value: unknown): asserts value is string {
  assert.equal(typeof value, "string");
  assert.match(value as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function testTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

class MapStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | undefined {
    return this.values.get(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  keys(): string[] {
    return [...this.values.keys()];
  }
}
