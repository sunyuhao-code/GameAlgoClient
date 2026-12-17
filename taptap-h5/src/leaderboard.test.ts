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

  // 2. Lower score 1200 within same period is deduplicated locally without HTTP call
  const deduped = await client.submitScore("endless", 1200);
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
    entries: [{ rank: 1, playerId: "tap_user_99", score: 100, displayName: "H5选手", metadata: {}, achievedAt: "2026-12-20T16:00:01.000Z" }],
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
