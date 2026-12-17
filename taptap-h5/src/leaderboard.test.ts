import assert from "node:assert/strict";
import test from "node:test";
import { GamePropelTapTapH5Client } from "./index.ts";
import type { GameAlgoHttpRequest, GameAlgoHttpResponse } from "../../rest-api/src/types.ts";

function jsonResp(status: number, body: unknown): GameAlgoHttpResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => text,
    json: async () => body,
  };
}

test("TapTap H5 SDK submitScore, best local deduplication, period rollover, getLeaderboard, and getMyRank", async () => {
  let now = Date.parse("2026-12-16T08:00:00.000Z");
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
  const queue: GameAlgoHttpResponse[] = [];

  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://game-algo-sdk.dictapis.cn",
    gameKey: "ga_live_h5_lb_test",
    accountUserId: "tap_user_99",
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    now: () => now,
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return jsonResp(200, { configVersion: "cfg-1", contextId: "ctx-1", assignments: {}, configFiles: {} });
      }
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const next = queue.shift();
      if (!next) throw new Error(`Unexpected fetch to ${url}`);
      return next;
    },
  });

  // 1. Submit initial best score 1500
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "endless",
    env: "live",
    playerId: "tap_user_99",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    primaryPeriod: {
      periodType: "weekly",
      periodKey: "2026-W51",
      score: 1500,
      rank: 8,
      totalPlayers: 200,
      percentile: 0.04,
      updated: true,
    },
    periods: [
      { periodType: "all_time", periodKey: "all", endsAt: null, score: 1500, updated: true },
      { periodType: "weekly", periodKey: "2026-W51", endsAt: "2026-12-20T16:00:00.000Z", score: 1500, updated: true },
    ],
  }));

  const first = await client.submitScore("endless", 1500, {
    displayName: "H5选手",
    metadata: { stage: 9 },
    returnPeriod: "weekly",
  });
  assert.equal(first.primaryPeriod?.rank, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://game-algo-sdk.dictapis.cn/v1/leaderboards/endless/submit");
  assert.equal(calls[0].headers["X-GameAlgo-Key"], "ga_live_h5_lb_test");
  assert.equal(calls[0].body?.accountUserId, "tap_user_99");
  assert.equal(calls[0].body?.displayName, "H5选手");

  // 2. Lower score 1200 with matching returnPeriod within same period is deduplicated locally without HTTP call
  const deduped = await client.submitScore("endless", 1200, { returnPeriod: "weekly" });
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.updated, false);
  assert.equal(deduped.primaryPeriod?.score, 1500);
  assert.equal(calls.length, 1);

  // 3. Explicit force=true or profile change bypasses dedupe
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "endless",
    env: "live",
    playerId: "tap_user_99",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: false,
    primaryPeriod: { periodType: "weekly", periodKey: "2026-W51", score: 1500, rank: 8, totalPlayers: 200, percentile: 0.04, updated: false },
    periods: [{ periodType: "weekly", periodKey: "2026-W51", endsAt: "2026-12-20T16:00:00.000Z", score: 1500, updated: false }],
  }));
  await client.submitScore("endless", 1200, { force: true });
  assert.equal(calls.length, 2);

  // 4. Period rollover expires dedupe cache automatically
  now = Date.parse("2026-12-20T16:00:01.000Z");
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "endless",
    env: "live",
    playerId: "tap_user_99",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    primaryPeriod: { periodType: "weekly", periodKey: "2026-W52", score: 100, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [{ periodType: "weekly", periodKey: "2026-W52", endsAt: "2026-12-27T16:00:00.000Z", score: 100, updated: true }],
  }));
  const nextWeek = await client.submitScore("endless", 100);
  assert.equal(nextWeek.primaryPeriod?.periodKey, "2026-W52");
  assert.equal(calls.length, 3);

  // 5. getLeaderboard
  queue.push(jsonResp(200, {
    board: { boardKey: "endless", name: "无尽", status: "active", unit: "分", sortOrder: "desc", updateStrategy: "best", periods: ["all_time", "weekly"], scoreScale: 0 },
    env: "live",
    period: { periodType: "weekly", periodKey: "2026-W52", startsAt: "2026-12-20T16:00:00.000Z", endsAt: "2026-12-27T16:00:00.000Z", isCurrent: true },
    totalPlayers: 1,
    maxExactRank: 10000,
    entries: [{ rank: 1, score: 100, displayName: "H5选手", metadata: {}, achievedAt: "2026-12-20T16:00:01.000Z", isMe: true }],
    me: { playerId: "tap_user_99", rank: 1, score: 100, displayName: "H5选手", metadata: {}, percentile: 1, achievedAt: "2026-12-20T16:00:01.000Z" },
    around: [],
  }));
  const board = await client.getLeaderboard("endless", { period: "weekly", limit: 30, aroundMe: 2 });
  assert.equal(board.entries.length, 1);
  assert.match(calls[3].url, /\/v1\/leaderboards\/endless\?/);
  assert.match(calls[3].url, /limit=30/);
  assert.match(calls[3].url, /aroundMe=2/);
  assert.match(calls[3].url, /accountUserId=tap_user_99/);

  // 6. getMyRank (previous period) & 403 Pro error propagation
  queue.push(jsonResp(403, { error: "forbidden", message: "Leaderboards require Pro or Enterprise plan" }));
  await assert.rejects(
    () => client.getMyRank("endless", { period: "weekly", periodKey: "previous" }),
    (err: any) => err.status === 403 && /Pro or Enterprise/.test(err.message),
  );
  assert.match(calls[4].url, /\/v1\/leaderboards\/endless\/me\?/);
  assert.match(calls[4].url, /periodKey=previous/);

  // 7. Multi-period best dedup uses the lowest period score (daily=1000 < all_time=5000),
  // so submitting 2000 still reaches the server to update daily while 800 is safely deduped.
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "multi_best",
    env: "live",
    playerId: "tap_user_99",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 5000, rank: 1, totalPlayers: 1, percentile: 1, updated: false },
    periods: [
      { periodType: "all_time", periodKey: "all", endsAt: null, score: 5000, updated: false },
      { periodType: "daily", periodKey: "2026-12-20", endsAt: "2026-12-21T00:00:00.000Z", score: 1000, updated: true },
    ],
  }));
  await client.submitScore("multi_best", 1000);
  const callsAfterFirst = calls.length;

  const dedupLow = await client.submitScore("multi_best", 800);
  assert.equal(dedupLow.deduped, true);
  assert.equal(calls.length, callsAfterFirst);

  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "multi_best",
    env: "live",
    playerId: "tap_user_99",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 5000, rank: 1, totalPlayers: 1, percentile: 1, updated: false },
    periods: [
      { periodType: "all_time", periodKey: "all", endsAt: null, score: 5000, updated: false },
      { periodType: "daily", periodKey: "2026-12-20", endsAt: "2026-12-21T00:00:00.000Z", score: 2000, updated: true },
    ],
  }));
  const beatDaily = await client.submitScore("multi_best", 2000);
  assert.equal(beatDaily.deduped, undefined);
  assert.equal(calls.length, callsAfterFirst + 1);

  client.close();
});

test("TapTap H5 leaderboard review regressions: device_only isolation, dedupTtlMs, returnPeriod, env, userId non-mutation, setDebug/accountUserId sync, close, timeout, and no URLSearchParams", async () => {
  let now = Date.parse("2026-12-16T08:00:00.000Z");
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const queue: GameAlgoHttpResponse[] = [];
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };

  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://game-algo-sdk.dictapis.cn",
    gameKey: "ga_test_h5_lb_reg",
    userId: "dev_A",
    accountUserId: "shared_acc",
    storage,
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    now: () => now,
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return jsonResp(200, {
          configVersion: "cfg-1",
          contextId: "ctx-1",
          gameId: "g-1",
          environment: "test",
          ttlSeconds: 60,
          serverTime: new Date(now).toISOString(),
          experiments: [],
          configFiles: [],
        });
      }
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const next = queue.shift();
      if (!next) throw new Error(`Unexpected fetch to ${url}`);
      return next;
    },
  });
  await client.waitForReady();

  // 1. device_only board: dev_A submits 100 (ga_test_ server returns env="test" + dedupTtlMs=120_000)
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "dev_only",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    dedupTtlMs: 120_000,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 100, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 100, updated: true }],
  }));
  await client.submitScore("dev_only", 100);
  assert.equal(calls.length, 1);

  // 2. Dedup hit preserves server env="test" and resets nested primaryPeriod.updated & periods[*].updated to false
  const dedupA = await client.submitScore("dev_only", 80);
  assert.equal(dedupA.deduped, true);
  assert.equal(dedupA.env, "test");
  assert.equal(dedupA.primaryPeriod?.updated, false);
  assert.equal(dedupA.periods[0].updated, false);
  assert.equal(calls.length, 1);

  // 3. Different returnPeriod ("weekly" != cached "all_time") bypasses local dedup
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "dev_only",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: false,
    dedupTtlMs: 120_000,
    primaryPeriod: { periodType: "weekly", periodKey: "2026-W51", score: 100, rank: 1, totalPlayers: 1, percentile: 1, updated: false },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 100, updated: false }],
  }));
  const diffPeriod = await client.submitScore("dev_only", 80, { returnPeriod: "weekly" });
  assert.equal(diffPeriod.deduped, undefined);
  assert.equal(diffPeriod.primaryPeriod?.periodType, "weekly");
  assert.equal(calls.length, 2);

  // 4. Different userId ("dev_B") sharing same accountUserId MUST NOT hit dev_A's dedup cache,
  // AND passing explicit userId MUST NOT mutate the client's persisted userIdentity!
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "dev_only",
    env: "test",
    playerId: "dev_B",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    dedupTtlMs: 120_000,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 50, rank: 2, totalPlayers: 2, percentile: 0.5, updated: true },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 50, updated: true }],
  }));
  const subB = await client.submitScore("dev_only", 50, { userId: "dev_B" });
  assert.equal(subB.deduped, undefined);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body?.userId, "dev_B");
  assert.equal((await client.userIdentity()).userId, "dev_A");

  // 5. dedupTtlMs expires after 120_000ms (prevents dropping new-season scores)
  now += 120_001;
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "dev_only",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    dedupTtlMs: 60_000,
    primaryPeriod: { periodType: "season", periodKey: "s1", score: 40, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 100, updated: false }],
  }));
  const afterTtl = await client.submitScore("dev_only", 40);
  assert.equal(afterTtl.deduped, undefined);
  assert.equal(calls.length, 4);

  // 6. Untimed response WITHOUT dedupTtlMs (older server) is NOT cached infinitely
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "legacy_all_time",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 500, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 500, updated: true }],
  }));
  await client.submitScore("legacy_all_time", 500);
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "legacy_all_time",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: false,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 500, rank: 1, totalPlayers: 1, percentile: 1, updated: false },
    periods: [{ periodType: "all_time", periodKey: "all", endsAt: null, score: 500, updated: false }],
  }));
  const legacySecond = await client.submitScore("legacy_all_time", 100);
  assert.equal(legacySecond.deduped, undefined);

  // 7. tracker.setDebug(true) & fetchConfig({ accountUserId }) dynamically propagate to leaderboard calls,
  // and getLeaderboard/getMyRank work even when globalThis.URLSearchParams is absent (WeChat/Douyin VM).
  client.tracker.setDebug(true);
  await client.fetchConfig({ accountUserId: "new_acc_777", forceRefresh: true });
  const savedURLSearchParams = globalThis.URLSearchParams;
  try {
    (globalThis as any).URLSearchParams = undefined;
    queue.push(jsonResp(200, {
      board: { boardKey: "dev_only", name: "D", status: "active", unit: "", sortOrder: "desc", updateStrategy: "best", periods: ["all_time"], scoreScale: 0 },
      env: "test",
      period: { periodType: "all_time", periodKey: "all", startsAt: null, endsAt: null, isCurrent: true },
      totalPlayers: 1,
      maxExactRank: 10000,
      entries: [],
      me: null,
      around: [],
    }));
    await client.getLeaderboard("dev_only", { limit: 10 });
    const lastCall = calls[calls.length - 1];
    assert.match(lastCall.url, /accountUserId=new_acc_777/);
    assert.match(lastCall.url, /isDebug=true/);
    assert.match(lastCall.url, /userId=dev_A/);
  } finally {
    (globalThis as any).URLSearchParams = savedURLSearchParams;
  }

  // 8. Default returnPeriod after explicit returnPeriod="weekly" on an ["all_time","weekly"] board
  // MUST NOT return cached "weekly" — it must hit server for default ("all_time").
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "period_match_board",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    dedupTtlMs: 120_000,
    primaryPeriod: { periodType: "weekly", periodKey: "2026-W51", score: 200, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [
      { periodType: "all_time", periodKey: "all", endsAt: null, score: 200, updated: true },
      { periodType: "weekly", periodKey: "2026-W51", endsAt: "2026-12-20T16:00:00.000Z", score: 200, updated: true },
    ],
  }));
  await client.submitScore("period_match_board", 200, { returnPeriod: "weekly" });
  const callsAfterWeekly = calls.length;

  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "period_match_board",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: false,
    dedupTtlMs: 120_000,
    primaryPeriod: { periodType: "all_time", periodKey: "all", score: 200, rank: 1, totalPlayers: 1, percentile: 1, updated: false },
    periods: [
      { periodType: "all_time", periodKey: "all", endsAt: null, score: 200, updated: false },
      { periodType: "weekly", periodKey: "2026-W51", endsAt: "2026-12-20T16:00:00.000Z", score: 200, updated: false },
    ],
  }));
  const defaultPeriodRes = await client.submitScore("period_match_board", 150);
  assert.equal(defaultPeriodRes.deduped, undefined);
  assert.equal(defaultPeriodRes.primaryPeriod?.periodType, "all_time");
  assert.equal(calls.length, callsAfterWeekly + 1);

  // 9. Delayed cross-period response (sent at T, dedupTtlMs=1000, arrives at T+2000) MUST NOT populate stale cache
  const callsBeforeDelay = calls.length;
  queue.push({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => "",
    json: async () => {
      now += 2_000; // simulate 2s network latency crossing period rollover
      return {
        ok: true,
        boardKey: "rollover_delay",
        env: "test",
        playerId: "dev_A",
        sortOrder: "desc",
        updateStrategy: "best",
        accepted: true,
        updated: true,
        dedupTtlMs: 1_000,
        primaryPeriod: { periodType: "daily", periodKey: "2026-12-16", score: 100, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
        periods: [{ periodType: "daily", periodKey: "2026-12-16", endsAt: "2026-12-17T00:00:00.000Z", score: 100, updated: true }],
      };
    },
  });
  await client.submitScore("rollover_delay", 100);
  queue.push(jsonResp(200, {
    ok: true,
    boardKey: "rollover_delay",
    env: "test",
    playerId: "dev_A",
    sortOrder: "desc",
    updateStrategy: "best",
    accepted: true,
    updated: true,
    dedupTtlMs: 300_000,
    primaryPeriod: { periodType: "daily", periodKey: "2026-12-17", score: 50, rank: 1, totalPlayers: 1, percentile: 1, updated: true },
    periods: [{ periodType: "daily", periodKey: "2026-12-17", endsAt: "2026-12-18T00:00:00.000Z", score: 50, updated: true }],
  }));
  const nextDayRes = await client.submitScore("rollover_delay", 50);
  assert.equal(nextDayRes.deduped, undefined);
  assert.equal(nextDayRes.primaryPeriod?.periodKey, "2026-12-17");
  assert.equal(calls.length, callsBeforeDelay + 2);

  // 10. close() rejects subsequent leaderboard calls with client_closed
  client.close();
  await assert.rejects(
    () => client.submitScore("dev_only", 10),
    (err: any) => err?.code === "client_closed",
  );
  await assert.rejects(
    () => client.getLeaderboard("dev_only"),
    (err: any) => err?.code === "client_closed",
  );
  await assert.rejects(
    () => client.getMyRank("dev_only"),
    (err: any) => err?.code === "client_closed",
  );
});
