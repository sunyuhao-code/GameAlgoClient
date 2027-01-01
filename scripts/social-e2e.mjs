// Run after build:web with GAMEALGO_SERVER and a disposable GAMEALGO_TEST_SOCIAL_REDIS_URL.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { GamePropelTapTapH5Client } from "../taptap-h5/dist/taptap-h5/src/index.js";

test("built TapTap H5 and Maker Lua exchange direct messages via a test game", { timeout: 20000 }, async (t) => {
  const { GAMEALGO_SERVER: root, GAMEALGO_TEST_SOCIAL_REDIS_URL: url } = process.env;
  assert.ok(root && url, "Supply a server checkout and an isolated test Redis");
  const load = (file) => import(pathToFileURL(resolve(root, "server", file)).href);
  const { createTestSqliteConfigStore } = await load("testing/sqlite-store.ts");
  const { createGameAlgoApp } = await load("core/app.ts");
  const { openSocialRedis } = await load("adapters/social/redis.ts");
  const { createCloudBackendServer } = await load("runtimes/cloud-backend/src/server.ts");
  const { defaults } = await load("core/social/types.ts");
  const { store, close } = createTestSqliteConfigStore();
  t.after(close);
  store.resolveEffectiveGamePolicy = async () => ({
    organizationId: "org",
    plan: "pro",
    policyVersion: 1,
    effectiveAt: new Date().toISOString(),
    ordinaryEventDailyLimit: 500,
    ordinaryDetailRetentionDays: 30,
    datasetBootstrapDays: 17,
    advancedDetailQueryDays: 30,
  });
  const cloudTokenSecret = crypto.randomUUID(),
    adminToken = crypto.randomUUID();
  const app = createGameAlgoApp({ configStore: store, managementStore: store, adminToken });
  const gameId = "social-" + crypto.randomUUID().slice(0, 8);
  const backend = createCloudBackendServer({
    configStore: store,
    cloudTokenSecret,
    socialRedis: await openSocialRedis(url),
    port: 0,
    host: "127.0.0.1",
    startBackgroundTasks: false,
  });
  await backend.listen();
  const baseUrl = "http://127.0.0.1:" + backend.server.address().port;
  let client, child;
  try {
    const admin = async (path, body, method = "POST") => {
      const r = await app.fetch(
        new Request(baseUrl + "/admin/v1/games/" + gameId + path, {
          method,
          headers: { "Content-Type": "application/json", "X-GameAlgo-Admin-Token": adminToken },
          body: JSON.stringify(body),
        }),
      );
      assert.equal(r.status, 200);
      return r.json();
    };
    await admin("", { displayName: "Social SDK" }, "PUT");
    const { rawKey: gameKey } = await admin("/keys", { environment: "live", platform: "web", name: "client" });
    const { rawKey: serverKey } = await admin("/s2s-keys", { name: "server" });
    await admin("/cloud/social?env=prod", { ...defaults, enabled: true }, "PUT");
    const session = async (playerId) => {
      const res = await fetch(baseUrl + "/v1/cloud/social/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GameAlgo-Key": gameKey,
          "X-GameAlgo-Server-Key": serverKey,
        },
        body: JSON.stringify({ playerId }),
      });
      return (await res.json()).socialToken;
    };
    const disk = new Map();
    const storage = { getItem: (k) => disk.get(k), setItem: (k, v) => disk.set(k, v) };
    client = new GamePropelTapTapH5Client({
      baseUrl,
      gameKey,
      experimentIntegrationVersion: 1,
      userId: "web",
      storage: { ...storage, getItemDurably: storage.getItem, setItemDurably: storage.setItem },
      autoLifecycle: false,
      autoSessionLifecycle: false,
      logger: false,
      fetchImpl: (input, init) =>
        String(input).endsWith("/v1/config")
          ? Promise.resolve(Response.json({ configVersion: "1", configFiles: [], experiments: [] }))
          : fetch(input, init),
    });
    const web = await client.openSocial({ name: "Web", cloudToken: await session("web") });
    const { target } = await web.send("world", undefined, "ready");
    const notified = Promise.withResolvers();
    const stop = web.watch(
      "direct",
      undefined,
      (page) => {
        if (page.messages.some((m) => m.text === "ready too")) notified.resolve();
      },
      notified.reject,
    );
    child = spawn("lua", ["lua/tests/SocialBridge.lua"], { stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "exit");
    const reply = (data) => child.stdin.write(JSON.stringify(data) + "\n");
    reply({ baseUrl, gameKey, cloudToken: await session("maker"), friend: web.profile.code, target });
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith("{")) continue;
      const req = JSON.parse(line);
      assert.ok(req.url.startsWith(baseUrl + "/v1/cloud/social/"));
      const response = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      if (req.url.endsWith("/friend")) {
        const incoming = (await web.friends()).find((c) => c.status === "incoming");
        await web.friend("accept", incoming.code);
        await web.invite(incoming.code, "ROOM-123");
      }
      reply({ status: response.status, body });
    }
    assert.equal((await exit)[0], 0);
    await notified.promise;
    stop();
    assert.equal((await web.history("direct")).length, 2);
    const billing = backend.services.cloudBillingService;
    await billing.flushUsage();
    const report = await billing.getGameUsageReport({ gameId, env: "prod" });
    assert.equal(report.summary.socialMessages, 3);
    assert.equal(report.storageSnapshot.socialBytes, 0);
    assert.ok(report.summary.socialDeliveries >= 3);
  } finally {
    child?.kill();
    client?.tracker.close();
    await backend.close();
  }
});
