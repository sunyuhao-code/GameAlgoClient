import assert from "node:assert/strict";
import test from "node:test";
import {
  defineJsonRoomProtocol,
  GamePropelTapTapH5Client,
  MultiplayerRoom,
  SERVER_HOST_SEAT,
} from "./index.ts";
import { encodeMultiplayerFrame, MultiplayerMessageType, NO_TARGET_SEAT } from "./multiplayer-wire.ts";
import type { GameAlgoHttpRequest, GameAlgoHttpResponse } from "../../rest-api/src/types.ts";

function makeResp(status: number, body: unknown, headers: Record<string, string> = {}): GameAlgoHttpResponse {
  const map = new Map<string, string>([["content-type", "application/json"]]);
  for (const [k, v] of Object.entries(headers)) map.set(k.toLowerCase(), v);
  const text = body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
    text: async () => text,
    json: async () => {
      if (body === null) throw new SyntaxError("Empty body");
      return body;
    },
  };
}

class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  readonly url: string;
  private listeners = new Map<string, Set<(event: any) => void>>();

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatch("open", {});
    });
  }

  addEventListener(type: string, fn: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : String(data));
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.dispatch("close", { code, reason });
  }

  receiveJson(message: Record<string, unknown>): void {
    this.dispatch("message", { data: JSON.stringify(message) });
  }

  receiveBinary(bytes: Uint8Array): void {
    this.dispatch("message", { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }

  private dispatch(type: string, event: any): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

test("TapTap H5 Client exposes Cloud Backend L1+L2 end-to-end", async () => {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const queue: GameAlgoHttpResponse[] = [
    makeResp(200, { scope: "public", slot: "main", revision: 1, rawBytes: 20, encoding: "json", updatedAt: "2026-12-24T08:00:00.000Z" }),
    makeResp(200, { ok: true, action: "claimDaily", bundleId: "b_1", replayed: false, data: { reward: 50 }, durationMs: 6 }),
  ];
  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    gameKey: "ga_live_h5_cloud",
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return makeResp(200, { configVersion: "cfg-1", contextId: "ctx-1", experiments: [], configFiles: [] });
      }
      calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {} });
      return queue.shift()!;
    },
  });

  try {
    const saveRes = await client.putCloudSave("main", { level: 5 }, { expectedRevision: 0 });
    assert.equal(saveRes.revision, 1);
    const actRes = await client.invokeCloudAction<{ reward: number }>("claimDaily", {}, { requestId: "day-1" });
    assert.equal(actRes.data.reward, 50);
    assert.equal(calls[0].url, "https://gamegrowth.dirichlet.cn/v1/cloud/saves/main");
    assert.equal(calls[1].url, "https://gamegrowth.dirichlet.cn/v1/cloud/actions/claimDaily");
  } finally {
    await client.close();
  }
});

test("L3 Server-Authoritative Room: defineJsonRoomProtocol, SERVER_HOST_SEAT, 4KB input, and dynamic mid-game roster", async () => {
  const protocol = defineJsonRoomProtocol({ id: "doudizhu-l3", version: 1 });
  assert.match(protocol.hash, /^ga1_[0-9a-f]+$/);

  let fakeSocket!: FakeWebSocket;
  const room = new MultiplayerRoom(
    "wss://gamegrowth.dirichlet.cn/room",
    "ticket-l3",
    protocol,
    {
      socketFactory: (url) => {
        fakeSocket = new FakeWebSocket(url);
        return fakeSocket as unknown as WebSocket;
      },
    },
  );

  const states: Array<{ sharedState?: Record<string, unknown>; seatState?: Record<string, unknown> }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  room.onState((s) => states.push({ sharedState: s.sharedState, seatState: s.seatState }));
  room.onEvent((e) => events.push(e));

  const connectPromise = room.connect();
  await new Promise((r) => setTimeout(r, 10));
  fakeSocket.receiveJson({
    type: "welcome",
    roomId: "room_l3_1",
    seat: 1,
    hostSeat: SERVER_HOST_SEAT,
    authority: "server",
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-l3-1",
    roster: [
      { seat: 0, connected: true, canHost: false },
      { seat: 1, connected: true, canHost: false },
    ],
  });
  await connectPromise;
  try {
    assert.equal(room.authority, "server");
    assert.equal(room.isServerAuthoritative, true);
    assert.equal(room.isHost, false);

    // Server pushes sharedState, private seatState, and targeted JSON gameEvent
    const enc = new TextEncoder();
    fakeSocket.receiveBinary(encodeMultiplayerFrame({
      type: MultiplayerMessageType.sharedState,
      flags: 0,
      targetSeat: NO_TARGET_SEAT,
      hostEpoch: 1,
      sequence: 1,
      stateRevision: 1,
      payload: enc.encode(JSON.stringify({ turn: 1, pot: 300 })),
    }));
    fakeSocket.receiveBinary(encodeMultiplayerFrame({
      type: MultiplayerMessageType.seatState,
      flags: 0,
      targetSeat: 1,
      hostEpoch: 1,
      sequence: 2,
      stateRevision: 1,
      payload: enc.encode(JSON.stringify({ hand: ["AS", "KH", "QD"] })),
    }));
    fakeSocket.receiveBinary(encodeMultiplayerFrame({
      type: MultiplayerMessageType.gameEvent,
      flags: 0,
      targetSeat: 1,
      hostEpoch: 1,
      sequence: 3,
      stateRevision: 1,
      payload: enc.encode(JSON.stringify({ type: "seer_check", targetSeat: 0, role: "wolf" })),
    }));

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(states.length, 2);
    assert.deepEqual(states[1].sharedState, { turn: 1, pot: 300 });
    assert.deepEqual(states[1].seatState, { hand: ["AS", "KH", "QD"] });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "seer_check");
    assert.equal(events[0].payload.role, "wolf");

    // Server-authoritative room allows >512B input (up to 4KB) via direct sendInput()
    const bigMove = { action: "play", memo: "x".repeat(1200) };
    const seq = room.sendInput(bigMove, { reliable: true });
    assert.equal(seq, 1);
    const binarySent = fakeSocket.sent.filter((item): item is Uint8Array => item instanceof Uint8Array);
    assert.equal(binarySent.length, 1);
    assert.ok(binarySent[0].byteLength > 1200);

    // Mid-game joiner (allowMidGameJoin) dynamically appends to roster
    fakeSocket.receiveJson({ type: "peer_joined", seat: 2, canHost: false });
    assert.equal(room.roster.length, 3);
    assert.deepEqual(room.roster[2], { seat: 2, connected: true, canHost: false });
  } finally {
    room.disconnect();
  }
});

test("matchmaking is anonymous by default and handles only the explicit cloud challenge with same-account refresh", async (t) => {
  const host = globalThis as { tap?: unknown };
  const previous = host.tap;
  let logins = 0;
  host.tap = {
    getAccountInfoSync: () => ({ miniProgram: { appId: "tapmcmatchtest" } }),
    login: ({ success }: { success: (res: { code: string }) => void }) => success({ code: "login-" + ++logins }),
  };
  t.after(() => { host.tap = previous; });
  const calls: Array<{ token?: string; userId?: string }> = [];
  let challenge = false;
  let rejectToken = "";
  let ownerId = "tap_h5:owner";
  const data = new Map<string, string>();
  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://api.test", gameKey: "game", experimentIntegrationVersion: 1,
    autoLifecycle: false, autoSessionLifecycle: false, autoSessionHeartbeat: false, autoUrlAttribution: false,
    storage: {
      getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); },
      removeItem: (key) => { data.delete(key); },
    },
    fetchImpl: async (url, init) => {
      const token = init?.headers?.["X-GameAlgo-Cloud-Token"];
      if (url.endsWith("/v1/cloud/auth/taptap")) {
        return makeResp(200, { configured: true, ownerId, cloudToken: "token-" + logins, expiresAt: new Date(Date.now() + 3600000).toISOString() });
      }
      if (url.endsWith("/v1/multiplayer/access-token")) {
        const body = JSON.parse(init?.body ?? "{}");
        assert.ok(body.sessionId);
        calls.push({ token, userId: body.userId });
        if (!token && challenge) return makeResp(401, { error: "multiplayer_cloud_token_required" });
        if (token === rejectToken) return makeResp(401, { error: "cloud_token_invalid" });
        return makeResp(200, { accessToken: "short", controllerUrl: "wss://controller.test/match", cloudVerified: !!token });
      }
      assert.ok(url.startsWith("https://controller.test/match/lobbies?"));
      assert.equal(token, undefined);
      assert.equal(init?.headers?.authorization, "Bearer short");
      return makeResp(200, { items: [] });
    },
  });
  t.after(() => client.close());
  const opts = { queueId: "duo", protocolHash: "v1" };
  await client.matchmaking.listLobbies(opts);
  assert.equal(logins, 0);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].userId);
  challenge = true;
  await assert.rejects(client.matchmaking.listLobbies({ ...opts, useCloudToken: false }), { code: "multiplayer_cloud_token_required" });
  assert.equal(logins, 0);
  await client.matchmaking.listLobbies(opts);
  assert.equal(logins, 1);
  assert.deepEqual(calls.at(-1), { token: "token-1", userId: undefined });
  rejectToken = "token-1";
  await client.matchmaking.listLobbies({ ...opts, useCloudToken: true });
  assert.deepEqual(calls.slice(-2).map(item => item.token), ["token-1", "token-2"]);
  assert.equal(logins, 2);
  ownerId = "tap_h5:other";
  rejectToken = "token-2";
  await assert.rejects(client.matchmaking.listLobbies({ ...opts, useCloudToken: true }), { code: "cloud_token_invalid" });
  assert.equal(logins, 3);
  assert.equal(calls.at(-1)?.token, "token-2");
});

test("TapTap H5 cloud saves silently exchange tap.login() token, cache it, and refresh on 401 cloud_token_invalid", async () => {
  const prevTap = (globalThis as { tap?: unknown }).tap;
  let loginCalls = 0;
  let authCalls = 0;
  let saveGets = 0;
  const seenSaveHeaders: Array<Record<string, string>> = [];
  const storeMap = new Map<string, string>();

  (globalThis as { tap?: unknown }).tap = {
    getAccountInfoSync: () => ({ miniProgram: { appId: "tapmcrzvxeomuoithh" } }),
    login: ({ success }: { success?: (res: { code: string }) => void }) => {
      loginCalls += 1;
      success?.({ code: `tap_code_${loginCalls}` });
    },
  };

  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    gameKey: "ga_live_h5_tap_auth",
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    storage: {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => { storeMap.set(k, v); },
      removeItem: (k) => { storeMap.delete(k); },
    },
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return makeResp(200, { configVersion: "cfg-1", contextId: "ctx-1", experiments: [], configFiles: [] });
      }
      if (url.includes("/v1/cloud/auth/taptap")) {
        authCalls += 1;
        const body = JSON.parse(init?.body ?? "{}") as { code: string; miniappId: string };
        assert.equal(body.miniappId, "tapmcrzvxeomuoithh");
        return makeResp(200, {
          configured: true,
          openid: "tap_openid_1",
          ownerId: "tap_h5:tap_openid_1",
          cloudToken: `gct1.token_${authCalls}.sig`,
          expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        });
      }
      if (url.includes("/v1/cloud/saves/main")) {
        saveGets += 1;
        const headers = init?.headers ?? {};
        seenSaveHeaders.push({ ...headers });
        if (saveGets === 3 && headers["X-GameAlgo-Cloud-Token"] === "gct1.token_1.sig") {
          return makeResp(401, { error: "cloud_token_invalid", message: "Cloud session token is invalid or expired" });
        }
        return makeResp(200, {
          scope: "public",
          slot: "main",
          exists: true,
          data: { level: 7 },
          revision: 1,
          rawBytes: 12,
          encoding: "json",
          deletedAt: null,
          updatedAt: "2026-12-28T10:00:00.000Z",
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  try {
    // 1. Concurrent reads coalesce into 1 tap.login() + 1 /v1/cloud/auth/taptap call
    const [r1, r2] = await Promise.all([
      client.getCloudSave("main", { bypassCache: true }),
      client.getCloudSave("main", { bypassCache: true }),
    ]);
    assert.equal(r1.exists, true);
    assert.equal(r2.exists, true);
    assert.equal(loginCalls, 1);
    assert.equal(authCalls, 1);
    assert.equal(seenSaveHeaders[0]["X-GameAlgo-Cloud-Token"], "gct1.token_1.sig");
    assert.equal(seenSaveHeaders[1]["X-GameAlgo-Cloud-Token"], "gct1.token_1.sig");
    assert.ok(seenSaveHeaders[0]["X-GameAlgo-User-Id"]);

    // 2. Subsequent 401 cloud_token_invalid automatically invalidates, re-logs in, and retries with token_2
    const rRefresh = await client.getCloudSave("main", { bypassCache: true });
    assert.equal(rRefresh.exists, true);
    assert.equal(loginCalls, 2);
    assert.equal(authCalls, 2);
    assert.equal(seenSaveHeaders[seenSaveHeaders.length - 1]["X-GameAlgo-Cloud-Token"], "gct1.token_2.sig");

    // 3. Explicit options.userId bypasses cloud token
    const r3 = await client.getCloudSave("main", { userId: "explicit_custom_user", bypassCache: true });
    assert.equal(r3.exists, true);
    assert.equal(seenSaveHeaders[seenSaveHeaders.length - 1]["X-GameAlgo-Cloud-Token"], undefined);
    assert.equal(seenSaveHeaders[seenSaveHeaders.length - 1]["X-GameAlgo-User-Id"], "explicit_custom_user");
  } finally {
    await client.close();
    if (prevTap === undefined) delete (globalThis as { tap?: unknown }).tap;
    else (globalThis as { tap?: unknown }).tap = prevTap;
  }
});

test("TapTap H5 cloud saves fall back gracefully to anonymous userId when server returns configured:false", async () => {
  const prevTap = (globalThis as { tap?: unknown }).tap;
  let loginCalls = 0;
  let authCalls = 0;
  const seenSaveHeaders: Array<Record<string, string>> = [];

  (globalThis as { tap?: unknown }).tap = {
    getAccountInfoSync: () => ({ miniProgram: { appId: "tapmcunconfigured1" } }),
    login: ({ success }: { success?: (res: { code: string }) => void }) => {
      loginCalls += 1;
      success?.({ code: "code_unconfigured" });
    },
  };

  const client = new GamePropelTapTapH5Client({
    baseUrl: "https://gamegrowth.dirichlet.cn",
    gameKey: "ga_live_h5_unconfigured",
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetchImpl: async (url: string, init?: GameAlgoHttpRequest) => {
      if (url.includes("/v1/config")) {
        return makeResp(200, { configVersion: "cfg-1", contextId: "ctx-1", experiments: [], configFiles: [] });
      }
      if (url.includes("/v1/cloud/auth/taptap")) {
        authCalls += 1;
        return makeResp(200, { configured: false });
      }
      if (url.includes("/v1/cloud/saves")) {
        seenSaveHeaders.push({ ...(init?.headers ?? {}) });
        return makeResp(200, { env: "prod", userId: "anon", saves: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  try {
    await client.listCloudSaves();
    await client.listCloudSaves();
    assert.equal(loginCalls, 1);
    assert.equal(authCalls, 1);
    assert.equal(seenSaveHeaders.length, 2);
    assert.equal(seenSaveHeaders[0]["X-GameAlgo-Cloud-Token"], undefined);
    assert.ok(seenSaveHeaders[0]["X-GameAlgo-User-Id"]);
  } finally {
    await client.close();
    if (prevTap === undefined) delete (globalThis as { tap?: unknown }).tap;
    else (globalThis as { tap?: unknown }).tap = prevTap;
  }
});

test("ranked API keeps credentials out of URLs, refuses anonymous access and refreshes only for the same owner", async () => {
  let owner = "A",
    token = "",
    refreshed = "A";
  const calls: string[] = [];
  class RankedTestClient extends GamePropelTapTapH5Client {
    protected override async resolveCloudAuthContext() {
      return { headers: { "X-GameAlgo-Cloud-Token": token }, cacheIdentity: owner };
    }
    protected override invalidateCloudAuthContext() {
      owner = refreshed;
      token = "new-session";
    }
  }
  const client = new RankedTestClient({
    gameKey: "ga_live_test",
    baseUrl: "https://game.test",
    cloudBaseUrl: "https://cloud.test",
    experimentIntegrationVersion: 1,
    autoLifecycle: false,
    autoSessionLifecycle: false,
    autoSessionHeartbeat: false,
    autoUrlAttribution: false,
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.method, "GET");
      const sent = (init?.headers as Record<string, string>)["X-GameAlgo-Cloud-Token"];
      assert.ok(sent && !String(url).includes(sent));
      if (sent === "expired") return makeResp(401, { error: "cloud_token_invalid" });
      return makeResp(200, { rating: 1010, items: [], status: "settled" });
    },
  });
  try {
    const season = { ladderId: "duo", seasonId: "s1" };
    await assert.rejects(client.ranked.getMyRank(season), { code: "multiplayer_cloud_token_required" });
    assert.equal(calls.length, 0);
    await client.ranked.getMatch("room-id", { cloudToken: "explicit" });
    await client.ranked.listMyMatches({ mode: "ranked", cursor: "0:end", cloudToken: "explicit" });
    await client.ranked.getLeaderboard({ ...season, cloudToken: "explicit" });
    token = "expired";
    assert.equal((await client.ranked.getMyRank(season)).rating, 1010);
    assert.deepEqual(
      calls.map((url) => url.replace("https://cloud.test/v1/cloud/ranked/", "")),
      [
        "match?matchId=room-id",
        "matches?mode=ranked&cursor=0%3Aend",
        "board?ladderId=duo&seasonId=s1",
        "rank?ladderId=duo&seasonId=s1",
        "rank?ladderId=duo&seasonId=s1",
      ],
    );
    token = "expired";
    refreshed = "B";
    await assert.rejects(client.ranked.getMyRank(season), { code: "cloud_token_invalid" });
    assert.equal(calls.length, 6);
  } finally {
    await client.close();
  }
});

test("ranked details and paged history distinguish teams, parties, solos and legacy rows", async (t) => {
  const record = {
    matchId: "duel-1", status: "settled", mode: "ranked", modeId: "arena",
    seat: 2, teamIndex: 0, result: "win", delta: 25, ratingBefore: 1000, ratingAfter: 1025,
    roster: [0, 0, null, 1, 1, null].map((partyIndex, seat) => ({
      seat, partyIndex, teamIndex: seat < 3 ? 0 : 1, publicUserId: "alias-" + seat,
      result: seat < 3 ? "win" : "loss",
    })),
  };
  const client = new GamePropelTapTapH5Client({
    gameKey: "game", baseUrl: "https://api.test", experimentIntegrationVersion: 1,
    autoLifecycle: false, autoSessionLifecycle: false, autoSessionHeartbeat: false, autoUrlAttribution: false,
    fetchImpl: async (url, init) => {
      assert.equal(init?.headers?.["X-GameAlgo-Cloud-Token"], "test-session");
      const path = new URL(url);
      if (path.pathname.endsWith("/match")) {
        assert.equal(path.searchParams.get("matchId"), "duel-1");
        return makeResp(200, record);
      }
      assert.equal(path.pathname, "/v1/cloud/ranked/matches");
      assert.equal(path.searchParams.get("mode"), "ranked");
      if (path.searchParams.has("cursor")) {
        assert.equal(path.searchParams.get("cursor"), "123:duel-1");
        return makeResp(200, { items: [{ matchId: "old", roster: [{ seat: 0, teamIndex: 0 }] }], nextCursor: null });
      }
      return makeResp(200, { items: [record], nextCursor: "123:duel-1" });
    },
  });
  t.after(() => client.close());
  const options = { cloudToken: "test-session", mode: "ranked" } as const;
  const details = await client.ranked.getMatch("duel-1", options);
  assert.deepEqual(details.roster?.map(p => p.partyIndex), [0, 0, null, 1, 1, null]);
  assert.equal(details.roster?.find(p => p.seat === details.seat)?.partyIndex, null);
  const page = await client.ranked.listMyMatches(options);
  assert.deepEqual(page.items, [details]);
  assert.ok(page.nextCursor);
  const older = await client.ranked.listMyMatches({ ...options, cursor: page.nextCursor });
  assert.equal(older.items[0].matchId, "old");
  assert.equal(older.items[0].roster?.[0].partyIndex, undefined);
  assert.equal(older.nextCursor, null);
});
