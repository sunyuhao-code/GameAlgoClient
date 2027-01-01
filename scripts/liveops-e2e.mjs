// Run after build:taptap-h5 with GAMEALGO_SERVER pointing to a server checkout.
// All game and credential writes are confined to a disposable SQLite database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { GamePropelTapTapH5Client } from "../taptap-h5/dist/taptap-h5/src/index.js";

test("Mini Tanks: built H5 SDK -> GameAlgo app -> SQLite", async (t) => {
  const server = process.env.GAMEALGO_SERVER;
  assert.ok(server, "Set GAMEALGO_SERVER to a GameAlgoServer checkout with Live Ops");
  const load = (file) => import(pathToFileURL(resolve(server, file)).href);
  const { createGameAlgoApp } = await load("server/core/app.ts");
  const { createTestSqliteConfigStore } = await load("server/testing/sqlite-store.ts");
  const { issueGameAccessToken, verifyMultiplayerToken } = await load("server/multiplayer/tokens.ts");
  const matchSecret = randomBytes(32).toString("hex");
  const matched = [];
  const pack = JSON.parse(await readFile(resolve(server, "docs/examples/mini-tanks-liveops-pack.v1.json"), "utf8"));
  const secret = () => randomBytes(32).toString("hex");
  const { store, close } = createTestSqliteConfigStore({ taptapCredentialEncryptionKey: secret() });
  const adminToken = secret();
  const baseUrl = "https://mini-tanks.test";
  const gameId = "mini-tanks-sdk";
  const miniappId = "tapmcrzvxeomuoithh";
  const now = Date.now();
  const time = (hours) => new Date(now + hours * 3600000).toISOString();
  const previousTap = globalThis.tap;
  let logins = 0;
  let client;
  try {
    // Simulate only the host, the upstream OpenID exchange and the game's Pro entitlement.
    store.resolveEffectiveGamePolicy = async () => ({
      organizationId: "acct_default", plan: "pro", policyVersion: 1, effectiveAt: time(-24),
      ordinaryEventDailyLimit: 100000, ordinaryDetailRetentionDays: 30,
      datasetBootstrapDays: 30, advancedDetailQueryDays: 30,
    });
    const app = createGameAlgoApp({
      configStore: store, managementStore: store, adminToken, cloudTokenSecret: secret(),
      now: () => new Date(now),
      taptapAuthFetch: async () => Response.json({ openid: "test_pilot", errcode: 0 }),
      multiplayerAccessTokenIssuer: {
        issue: input => ({
          ...issueGameAccessToken(matchSecret, { ...input, region: "test" }),
          controllerUrl: "wss://controller.test/match",
        }),
      },
    });
    async function request(path, headers, body, method = body ? "POST" : "GET", status = 200) {
      const response = await app.fetch(new Request(baseUrl + path, {
        method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
      }));
      const data = await response.json();
      assert.equal(response.status, status, path + " " + (data.message ?? ""));
      return data;
    }
    const admin = (path, body, method) => request("/admin/v1/games/" + gameId + path,
      { "X-GameAlgo-Admin-Token": adminToken }, body, method);
    const ops = (path, body, method) => admin("/liveops/" + path, body, method);
    await admin("", { displayName: "Mini Tanks SDK" }, "PUT");
    const { rawKey: gameKey } = await admin("/keys", { name: "H5", environment: "live", platform: "web" });
    const { rawKey: serverKey } = await admin("/s2s-keys", { name: "Game server" });
    await store.taptapLogin.save(gameId, { miniappId, appSecret: secret(), enabled: true });
    globalThis.tap = {
      getAccountInfoSync: () => ({ miniProgram: { appId: miniappId } }),
      login: ({ success }) => success({ code: "test_code_" + ++logins }),
    };
    client = new GamePropelTapTapH5Client({
      gameKey, baseUrl, appVersion: "2.1", experimentIntegrationVersion: 1,
      autoLifecycle: false, autoSessionLifecycle: false, autoSessionHeartbeat: false, autoUrlAttribution: false,
      logger: false, storage: { getItem: () => null, setItem: () => {} },
      fetchImpl: async (url, init) => {
        if (new URL(url).origin === "https://controller.test") {
          const headers = new Headers(init.headers);
          assert.equal(headers.has("X-GameAlgo-Cloud-Token"), false);
          const token = headers.get("authorization").slice("Bearer ".length);
          matched.push(verifyMultiplayerToken(matchSecret, token, "game_access"));
          return Response.json({ items: [] });
        }
        assert.equal(new URL(url).origin, baseUrl);
        const req = new Request(url, init);
        assert.equal(req.headers.has("X-GameAlgo-Server-Key"), false);
        return app.fetch(req);
      },
    });

    await t.test("Pack publish, config file delivery and rollback", async () => {
      assert.equal((await ops("bootstrap")).isDefault, true);
      await ops("pack/publish", { pack, comment: "test" });
      assert.equal((await ops("bootstrap")).pack.tabs.length, pack.tabs.length);
      const name = "mt_runtime_switches.json";
      await admin("/config-files/" + name, { content: JSON.stringify({ textChatEnabled: false }) }, "PUT");
      const flag = async () => JSON.parse((await client.fetchConfigFile(name)).content).textChatEnabled;
      assert.equal(await flag(), false);
      await ops("custom/chat_switch/apply", { value: true });
      assert.equal(await flag(), true);
      await ops("custom/chat_switch/rollback", {});
      assert.equal(await flag(), false);
    });

    await t.test("public bootstrap, schedule, gate, announcements and event recall", async () => {
      await ops("maintenance", { enabled: false, message: "QA", scheduledStartAt: time(1), scheduledEndAt: time(2) }, "PUT");
      await ops("release-gates", { platform: "web", minBuild: "2.0", latestBuild: "2.1" }, "PUT");
      await ops("announcements", { title: "Welcome", body: "QA" });
      const { event } = await ops("events", { title: "Boost", startAt: time(-1), endAt: time(1), payload: { multiplier: 2 } });
      const state = await client.getLiveOpsState({ publicOnly: true });
      assert.equal(state.maintenance.upcoming.startAt, time(1));
      assert.equal(state.releaseGate.minBuild, "2.0");
      assert.ok(state.announcements.some((a) => a.title === "Welcome"));
      assert.equal(state.activeEvents[0].payload.multiplier, 2);
      await ops("events/" + event.id + "/recall", {});
      assert.deepEqual((await client.getLiveOpsState({ publicOnly: true })).activeEvents, []);
      assert.equal(logins, 0);
    });

    const playerId = "tap_h5:test_pilot";
    const listLobbies = () => client.matchmaking.listLobbies({ queueId: "duo", protocolHash: "demo" });
    await t.test("game-wide cloud opt-in switches from device to account identity", async () => {
      await listLobbies();
      assert.equal(logins, 0);
      assert.notEqual(matched[0].userId, playerId);
      assert.equal(matched[0].publicUserId, undefined);
      await admin("/multiplayer/auth", { requireCloudToken: true }, "PUT");
      await listLobbies();
      assert.equal(logins, 1);
      assert.equal(matched[1].userId, playerId);
      assert.ok(matched[1].publicUserId && !matched[1].publicUserId.includes("test_pilot"));
    });

    await t.test("login, profile, per-player ban, anonymous state and unban", async () => {
      const { player } = await client.syncLiveOpsPlayer({ nickname: "Pilot", metadata: { tank: "T1" } });
      assert.equal(player.playerId, playerId);
      assert.equal(player.clientBuild, "2.1");
      assert.equal(player.platform, "web");
      const ban = "players/" + encodeURIComponent(playerId) + "/ban";
      await ops(ban, { banned: true, reason: "internal only" });
      const { banned } = await client.getLiveOpsState();
      assert.equal(banned.banned, true);
      assert.notEqual(banned.reason, "internal only");
      assert.equal((await client.getLiveOpsState({ publicOnly: true })).banned.banned, false);
      assert.equal((await client.syncLiveOpsPlayer()).player.banned, true);
      await assert.rejects(listLobbies(), { code: "multiplayer_player_banned" });
      assert.equal(matched.length, 2);
      await ops(ban, { banned: false, reason: "QA complete" });
      await listLobbies();
      assert.equal(matched[2].userId, playerId);
      await admin("/multiplayer/auth", { requireCloudToken: false }, "PUT");
      await listLobbies();
      assert.equal(matched[3].userId, matched[0].userId);
      assert.equal((await client.getLiveOpsState()).banned.banned, false);
      await assert.rejects(client.listLiveOpsMail({ cloudToken: "invalid" }), { status: 401 });
    });

    await t.test("active audience, idempotent mail, single-use code and ledger readback", async () => {
      const rewards = [{ key: "coins", amount: 10 }];
      assert.equal((await ops("mails/recipients-estimate?audienceType=active_days&audienceDays=1")).count, 1);
      const { mail } = await ops("mails", { title: "Gift", body: "QA", audienceType: "active_days", audienceDays: 1, rewards });
      assert.equal((await client.listLiveOpsMail()).mails[0].claimed, false);
      const first = await client.claimLiveOpsMail(mail.id);
      assert.equal(first.alreadyClaimed, false);
      assert.equal(first.rewards[0].amount, 10);
      assert.equal((await client.claimLiveOpsMail(mail.id)).alreadyClaimed, true);
      assert.equal((await client.listLiveOpsMail()).mails[0].claimed, true);
      await ops("mails/" + mail.id + "/revoke", {});
      await assert.rejects(client.claimLiveOpsMail(mail.id), { status: 409 });
      const { codes: [{ code }] } = await ops("redeem-codes", { prefix: "QA", count: 1, maxUses: 1, rewards });
      assert.equal((await client.redeemLiveOpsCode(code)).rewards[0].amount, 10);
      await assert.rejects(client.redeemLiveOpsCode(code), { status: 409 });
      const { entry } = await client.recordLiveOpsLedger({ currencyKey: "coins", delta: 20, balanceAfter: 20 });
      assert.equal((await ops("players/" + encodeURIComponent(playerId) + "/ledger")).ledger[0].id, entry.id);
    });

    await t.test("feedback resolution, crash aggregation and audit", async () => {
      const { item } = await client.submitLiveOpsFeedback({ content: "Test feedback" });
      assert.equal(item.playerId, playerId);
      assert.equal((await ops("feedback/" + item.id, { status: "resolved" }, "PATCH")).item.status, "resolved");
      const crash = { build: "2.1", signature: "test-1", message: "simulated" };
      await client.reportLiveOpsCrash(crash);
      assert.equal((await client.reportLiveOpsCrash(crash)).crash.totalCount, 2);
      assert.equal((await ops("crashes")).crashes[0].totalCount, 2);
      assert.ok((await ops("audits")).audits.length > 0);
      assert.equal(logins, 1);
    });

    await t.test("server-only endpoints reject the game key and accept S2S", async () => {
      const send = (path, data) => request("/v1/liveops/" + path, { "X-GameAlgo-Server-Key": serverKey }, data);
      for (const path of ["heartbeat", "counters/incr", "alerts"]) {
        await request("/v1/liveops/" + path, { "X-GameAlgo-Key": gameKey }, {}, "POST", 403);
      }
      assert.equal((await send("heartbeat", { online: 3 })).heartbeat.online, 3);
      assert.equal((await send("counters/incr", { key: "matches", delta: 3 })).counter.value, 3);
      const alert = { title: "Test", body: "QA", dedupKey: "test" };
      assert.equal((await send("alerts", alert)).deduplicated, false);
      assert.equal((await send("alerts", alert)).deduplicated, true);
    });
  } finally {
    client?.close();
    if (previousTap === undefined) delete globalThis.tap;
    else globalThis.tap = previousTap;
    close();
  }
});
