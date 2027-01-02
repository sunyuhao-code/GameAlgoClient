import assert from "node:assert/strict";
import test from "node:test";
import { defineMultiplayerProtocol } from "./multiplayer-protocol.ts";
import {
  connectRoom,
  GameAlgoMatchmakingClient,
  GameAlgoMultiplayerError,
  type MultiplayerRoom,
} from "./multiplayer.ts";
import {
  decodeMultiplayerFrame,
  DELTA_STATE_FLAG,
  encodeMultiplayerFrame,
  KEYTABLE_STATE_FLAG,
  MULTICAST_MASK_FLAG,
  MultiplayerMessageType,
  NO_TARGET_SEAT,
  PRESENCE_CLEAR_FLAG,
  RAW_BINARY_FLAG,
  RELIABLE_INPUT_FLAG,
  seatsToBitmask,
  SERVER_HOST_SEAT,
  VOLATILE_FLAG,
} from "./multiplayer-wire.ts";

const protocol = defineMultiplayerProtocol({
  id: "multiplayer-test",
  version: 1,
  roomInit: { seed: "u32" },
  sharedState: { score: "u16" },
  seatState: { secret: "u8" },
  hostState: { score: "u16" },
  input: { actions: "u8" },
});

test("a promoted host sends a heartbeat immediately", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 1, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false }));
  socket.sent.length = 0;

  socket.receive(JSON.stringify({ type: "host_migrating", hostSeat: 1, hostEpoch: 2 }));

  const heartbeat = socket.sent.find((value): value is string => (
    typeof value === "string" && JSON.parse(value).type === "heartbeat"
  ));
  assert.ok(heartbeat, "host promotion must not wait for the first heartbeat interval");
  assert.equal(room.isHost, true);
  assert.equal(room.hostEpoch, 2);
});

test("room roster keeps connection state in sync with peer lifecycle messages", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 0, hostSeat: 0, roster: [
    { seat: 0, connected: true, canHost: true, teamIndex: 0 },
    { seat: 1, connected: true, canHost: true, teamIndex: 1 },
  ] });
  context.after(() => room.disconnect({ reconnect: false }));

  socket.receive(JSON.stringify({ type: "peer_disconnected", seat: 1 }));
  assert.equal(room.roster.find((member) => member.seat === 1)?.connected, false);
  socket.receive(JSON.stringify({ type: "peer_reconnected", seat: 1 }));
  assert.equal(room.roster.find((member) => member.seat === 1)?.connected, true);
  assert.equal(room.roster.find((member) => member.seat === 1)?.teamIndex, 1);
});

test("input queues retain paused values and reliable batches wait for acknowledgement", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 1, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false }));
  const errors: Error[] = [];
  const queue = room.createInputQueue({
    delivery: "reliable",
    intervalMs: 10_000,
    ackTimeoutMs: 10_000,
    aggregate: (values) => ({ actions: values.length }),
    onError: (error) => errors.push(error),
  });
  context.after(() => queue.close());
  socket.sent.length = 0;

  socket.receive(JSON.stringify({ type: "room_phase", phase: "host_grace" }));
  queue.push({ action: "tap" });
  queue.flush();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 0);

  socket.receive(JSON.stringify({ type: "room_phase", phase: "active" }));
  await settle();
  const first = binaryFrames(socket, MultiplayerMessageType.inputBatch);
  assert.equal(first.length, 1);
  assert.equal(first[0].flags & RELIABLE_INPUT_FLAG, RELIABLE_INPUT_FLAG);

  queue.push({ action: "tap-again" });
  queue.flush();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 1, "only one reliable batch may be in flight");

  socket.receive(JSON.stringify({ type: "room_phase", phase: "host_grace" }));
  socket.receive(JSON.stringify({ type: "room_phase", phase: "active" }));
  await settle();
  assert.equal(
    binaryFrames(socket, MultiplayerMessageType.inputBatch).length,
    2,
    "resuming must retry the in-flight batch without waiting for the acknowledgement timeout",
  );

  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.inputAck,
    flags: 0,
    targetSeat: 1,
    hostEpoch: 1,
    sequence: first[0].sequence,
    stateRevision: 0,
    payload: new Uint8Array(),
  }).buffer);
  await settle();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 3);
  assert.deepEqual(errors, []);

});

test("only one reliable input queue may exist per room", async (context) => {
  const { room } = await connectedRoom({ seat: 1, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false }));
  const options = {
    delivery: "reliable" as const,
    aggregate: (values: readonly Record<string, unknown>[]) => ({ actions: values.length }),
  };
  const first = room.createInputQueue(options);
  context.after(() => first.close());

  assert.throws(() => room.createInputQueue(options), (error: unknown) => {
    assert.ok(error instanceof GameAlgoMultiplayerError);
    assert.equal(error.code, "reliable_input_queue_exists");
    assert.equal(error.phase, "input");
    assert.equal(error.retryable, false);
    return true;
  });

  first.close();
  const replacement = room.createInputQueue(options);
  replacement.close();
});

test("a former host silently drops input already in transit", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 0, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false }));
  const inputs: number[] = [];
  const errors: Error[] = [];
  room.onInput(({ sequence }) => inputs.push(sequence));
  room.onError((error) => errors.push(error));
  socket.sent.length = 0;

  socket.receive(JSON.stringify({ type: "host_changed", hostSeat: 1, hostEpoch: 2 }));
  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.inputBatch,
    flags: RELIABLE_INPUT_FLAG,
    targetSeat: 1,
    hostEpoch: 1,
    sequence: 7,
    stateRevision: 0,
    payload: protocol.encodeInput({ actions: 1 }),
  }).buffer);
  await settle();

  assert.deepEqual(inputs, []);
  assert.deepEqual(errors, []);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputAck).length, 0);
});

test("a host acknowledges and de-duplicates reliable input", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 0, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false }));
  const inputs: number[] = [];
  room.onInput(({ sequence }) => inputs.push(sequence));
  socket.sent.length = 0;
  const input = encodeMultiplayerFrame({
    type: MultiplayerMessageType.inputBatch,
    flags: RELIABLE_INPUT_FLAG,
    targetSeat: 1,
    hostEpoch: 1,
    sequence: 7,
    stateRevision: 0,
    payload: protocol.encodeInput({ actions: 1 }),
  }).buffer;

  socket.receive(input);
  socket.receive(input);
  await settle();

  assert.deepEqual(inputs, [7]);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputAck).length, 2, "duplicates still need an acknowledgement");
});

test("room join errors expose a stable code, phase and retryability", async () => {
  const socket = new FakeSocket();
  const connecting = connectRoom("ws://relay.test/room", "bad-ticket", protocol, {
    connectRetries: 0,
    socketFactory: () => socket as unknown as WebSocket,
  });
  socket.open();
  socket.receive(JSON.stringify({ type: "error", code: "invalid_ticket" }));

  await assert.rejects(connecting, (error: unknown) => {
    assert.ok(error instanceof GameAlgoMultiplayerError);
    assert.equal(error.code, "invalid_ticket");
    assert.equal(error.phase, "room_join");
    assert.equal(error.retryable, false);
    return true;
  });
});

test("match timeout is terminal and not classified as a retryable connection failure", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.join({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    queueId: "casual_1v1",
    protocolHash: protocol.hash,
    connectionRetries: 2,
  });

  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].receive(JSON.stringify({ type: "error", code: "match_timeout" }));

  await assert.rejects(handle.waitForMatched(), (error: unknown) => {
    assert.ok(error instanceof GameAlgoMultiplayerError);
    assert.equal(error.code, "match_timeout");
    assert.equal(error.phase, "match");
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(sockets.length, 1);
});

test("lobby handles create, start and resolve the existing matched room contract", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.createLobby({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    queueId: "custom_duel",
    protocolHash: protocol.hash,
    visibility: "public",
    metadata: { map: "small" },
  });

  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  const create = JSON.parse(String(sockets[0].sent[0]));
  assert.equal(create.type, "create_lobby");
  assert.equal(create.queueId, "custom_duel");
  assert.deepEqual(create.metadata, { map: "small" });
  assert.equal(handle.snapshot, undefined);

  sockets[0].receive(JSON.stringify({
    type: "lobby_snapshot",
    lobby: {
      lobbyId: "lobby-a",
      roomCode: "ABC123",
      queueId: "custom_duel",
      protocolHash: protocol.hash,
      visibility: "public",
      launchMode: "direct",
      state: "open",
      minPlayers: 2,
      maxPlayers: 2,
      playerCount: 1,
      metadata: { map: "small" },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      selfMemberId: "member-a",
      leaderMemberId: "member-a",
      isLeader: true,
      members: [{ memberId: "member-a", userId: "user-a", isLeader: true, canHost: true }],
    },
  }));
  assert.equal((await handle.waitForLobby()).roomCode, "ABC123");
  assert.equal(handle.snapshot?.roomCode, "ABC123");
  assert.equal(handle.snapshot?.members.length, 1);

  handle.kick("member-b");
  assert.deepEqual(JSON.parse(String(sockets[0].sent.at(-1))), { type: "lobby_kick", memberId: "member-b" });
  handle.start();
  assert.equal(JSON.parse(String(sockets[0].sent.at(-1))).type, "lobby_start");
  sockets[0].receive(JSON.stringify({
    type: "matched",
    roomId: "room-a",
    relayId: "relay-a",
    relayUrl: "ws://relay.test/room",
    seat: 0,
    hostSeat: 0,
    teamIndex: 1,
    ticket: "ticket-a",
  }));
  const matched = await handle.waitForMatched();
  assert.equal(matched.roomId, "room-a");
  assert.equal(matched.teamIndex, 1);
});

test("ranked solo, leader and teammate use verified tickets and keep the assigned teams", async () => {
  const sockets: FakeSocket[] = [];
  const client = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test", gameKey: "game",
    identity: async () => ({ userId: "device", sessionId: "session" }),
    cloudSession: async () => ({ token: "managed-secret", ownerId: "owner" }),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.test/v1/multiplayer/access-token");
      assert.equal(new Headers(init?.headers).get("X-GameAlgo-Cloud-Token"), "managed-secret");
      assert.equal(JSON.parse(String(init?.body)).userId, undefined);
      return Response.json({ cloudVerified: true, accessToken: "short", controllerUrl: "wss://controller.test/match" });
    },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const auth = { useCloudToken: true, protocolHash: protocol.hash, profile: { role: "support" } };
  const queued = { ...auth, queueId: "mixed" };
  const joins = [
    ["join", () => client.join(queued)],
    ["create_lobby", () => client.createLobby(queued)],
    ["join_lobby", () => client.joinLobby({ ...auth, roomCode: "ABC123" })],
  ] as const;
  for (const [seat, [type, start]] of joins.entries()) {
    const handle = start();
    await waitFor(() => sockets.length === seat + 1);
    const socket = sockets[seat];
    socket.open();
    const frame = JSON.parse(String(socket.sent[0]));
    assert.equal(frame.type, type);
    assert.equal(frame.accessToken, "short");
    assert.equal(frame.profile.role, "support");
    assert.doesNotMatch(JSON.stringify(frame), /managed-secret|cloudToken|useCloudToken/);
    const teamIndex = seat === 0 ? 1 : 0;
    socket.receive(JSON.stringify({
      type: "matched", roomId: "arena-1", relayId: "relay", relayUrl: "wss://relay.test/room",
      hostSeat: 0, ticket: "ticket", teamIndex, seat, authority: "server",
    }));
    const matched = await handle.waitForMatched();
    assert.deepEqual([matched.roomId, matched.authority, matched.seat, matched.teamIndex],
      ["arena-1", "server", seat, teamIndex]);
  }
});

test("explicit matchmaking credentials stay on the API server and never fall back to another identity", async () => {
  const calls: Array<{ token: string | null; userId: string | undefined }> = [];
  const socket = new FakeSocket();
  let response = { status: 200, body: { accessToken: "short", controllerUrl: "wss://controller.test/match", cloudVerified: true } as Record<string, unknown> };
  const client = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test", gameKey: "game",
    identity: async () => ({ userId: "device", sessionId: "session" }),
    cloudSession: async () => { assert.fail("unexpected managed login"); },
    socketFactory: () => socket as unknown as WebSocket,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.test/v1/multiplayer/access-token");
      const token = new Headers(init?.headers).get("X-GameAlgo-Cloud-Token");
      calls.push({ token, userId: JSON.parse(String(init?.body)).userId });
      return Response.json(response.body, { status: response.status });
    },
  });
  const opts = { queueId: "duo", protocolHash: protocol.hash, cloudToken: "credential" };
  const match = client.join(opts);
  await waitFor(() => calls.length === 1);
  await settle();
  socket.open();
  const message = String(socket.sent[0]);
  assert.equal(JSON.parse(message).accessToken, "short");
  assert.doesNotMatch(message, /credential/);
  assert.deepEqual(calls, [{ token: "credential", userId: undefined }]);
  match.cancel();
  await assert.rejects(match.waitForMatched(), { code: "match_cancelled" });

  await assert.rejects(client.listLobbies({ ...opts, cloudToken: "  " }), { code: "cloud_token_invalid" });
  await assert.rejects(client.join({ ...opts, accessToken: "other" }).waitForMatched(), { code: "multiplayer_conflicting_credentials" });
  await assert.rejects(client.listLobbies({ ...opts, accessToken: "other", controllerUrl: "wss://controller.test" }), { code: "multiplayer_conflicting_credentials" });
  assert.equal(calls.length, 1);
  response = { status: 401, body: { error: "cloud_token_invalid" } };
  await assert.rejects(client.join(opts).waitForMatched(), { code: "cloud_token_invalid" });
  response = { status: 403, body: { error: "multiplayer_identity_mismatch" } };
  const lobby = client.createLobby({ ...opts, userId: "asserted" });
  await Promise.all([lobby.waitForLobby(), lobby.waitForMatched()].map(p => assert.rejects(p, { code: "multiplayer_identity_mismatch" })));
  assert.equal(calls.at(-1)?.userId, "asserted");
  response = { status: 403, body: { error: "multiplayer_player_banned" } };
  const guest = client.joinLobby({ roomCode: "guest", protocolHash: protocol.hash, cloudToken: "credential" });
  await Promise.all([guest.waitForLobby(), guest.waitForMatched()].map(p => assert.rejects(p, { code: "multiplayer_player_banned" })));
  response = { status: 200, body: { accessToken: "legacy" } };
  await assert.rejects(client.listLobbies(opts), { code: "multiplayer_cloud_unverified" });
  response = { status: 401, body: { error: "invalid_game_key" } };
  await assert.rejects(client.listLobbies({ ...opts, cloudToken: undefined }), { code: "multiplayer_access_token_failed_401" });
  assert.equal(calls.length, 6);
});

test("a transient issuance failure retries only the selected cloud account", async () => {
  let sessions = 0;
  const tokens: Array<string | null> = [];
  const client = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test", gameKey: "game",
    identity: async () => ({ userId: "device", sessionId: "session" }),
    cloudSession: async () => ({ token: "session-" + ++sessions, ownerId: "owner-" + sessions }),
    fetchImpl: async (_url, init) => {
      tokens.push(new Headers(init?.headers).get("X-GameAlgo-Cloud-Token"));
      if (tokens.length === 1) return Response.json({ error: "multiplayer_cloud_token_required" }, { status: 401 });
      if (tokens.length === 2) return new Response(null, { status: 503 });
      return Response.json({ error: "multiplayer_player_banned" }, { status: 403 });
    },
  });
  const handle = client.join({ queueId: "duo", protocolHash: protocol.hash, retryDelayMs: 50 });
  await assert.rejects(handle.waitForMatched(), { code: "multiplayer_player_banned" });
  assert.deepEqual(tokens, [null, "session-1", "session-1"]);
  assert.equal(sessions, 1);
});

test("lobby listing uses the controller HTTP endpoint and bearer access token", async () => {
  let requestedUrl = "";
  let authorization = "";
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({
        items: [{
          lobbyId: "lobby-a",
          queueId: "custom_duel",
          protocolHash: protocol.hash,
          visibility: "public",
          launchMode: "direct",
          state: "open",
          minPlayers: 2,
          maxPlayers: 2,
          playerCount: 1,
          metadata: {},
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const page = await matchmaking.listLobbies({
    accessToken: "access-token",
    controllerUrl: "wss://controller.test/match",
    queueId: "custom_duel",
    protocolHash: protocol.hash,
    limit: 20,
  });

  const url = new URL(requestedUrl);
  assert.equal(url.protocol, "https:");
  assert.equal(url.pathname, "/match/lobbies");
  assert.equal(url.searchParams.get("queueId"), "custom_duel");
  assert.equal(authorization, "Bearer access-token");
  assert.equal(page.items[0].lobbyId, "lobby-a");
});

test("matchmaking retries a transient controller connection with the same identity", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.join({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    queueId: "casual_1v1",
    protocolHash: protocol.hash,
    connectionRetries: 1,
    retryDelayMs: 50,
  });

  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].error();
  await waitFor(() => sockets.length === 2);
  sockets[1].open();
  sockets[1].receive(JSON.stringify({
    type: "matched",
    roomId: "room-a",
    relayId: "relay-a",
    relayUrl: "ws://relay.test/room",
    seat: 0,
    hostSeat: 0,
    ticket: "ticket-a",
  }));

  assert.equal((await handle.waitForMatched()).roomId, "room-a");
  const join = JSON.parse(String(sockets[1].sent[0]));
  assert.equal(join.accessToken, "access-token");
  assert.equal(join.queueId, "casual_1v1");
});

test("room computes EWMA rttMs from heartbeat_ack, forwards rttMs in heartbeats, and parses roster userId/profile", async (context) => {
  const { room, socket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    roster: [
      { seat: 0, userId: "user-0", connected: true, canHost: true, profile: { name: "Alpha" } },
      { seat: 1, userId: "user-1", connected: true, canHost: true, profile: { name: "Beta" } },
    ],
  });
  context.after(() => room.disconnect({ reconnect: false }));

  assert.equal(room.roster[0].userId, "user-0");
  assert.deepEqual(room.roster[0].profile, { name: "Alpha" });
  assert.equal(room.rttMs, undefined);

  const firstHb = JSON.parse(String(socket.sent.find((v) => typeof v === "string" && JSON.parse(v).type === "heartbeat")));
  socket.receive(JSON.stringify({ type: "heartbeat_ack", sentAt: Date.now() - 40 }));
  assert.ok(room.rttMs !== undefined && room.rttMs >= 30 && room.rttMs <= 200, `expected initial rttMs ~40, got ${room.rttMs}`);
  const firstRtt = room.rttMs!;
  socket.receive(JSON.stringify({ type: "heartbeat_ack", sentAt: Date.now() - 100 }));
  assert.ok(room.rttMs! > firstRtt && room.rttMs! < 120, `expected smoothed EWMA rttMs, got ${room.rttMs}`);

  // Trigger an immediate heartbeat via host_changed and ensure rttMs is reported
  socket.sent.length = 0;
  assert.ok(typeof firstHb.sentAt === "number");
  socket.receive(JSON.stringify({ type: "host_changed", hostSeat: 0, hostEpoch: 2 }));
  const nextHb = JSON.parse(String(socket.sent.find((v) => typeof v === "string" && JSON.parse(v).type === "heartbeat")));
  assert.equal(nextHb.rttMs, room.rttMs);
});

test("stale socket close does not disrupt active reconnected room and disconnect clears pending timers", async () => {
  const sockets: FakeSocket[] = [];
  const connecting = connectRoom("ws://relay.test/room", "ticket-1", protocol, {
    connectRetries: 0,
    reconnect: true,
    reconnectWindowMs: 5_000,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-stale",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-stale",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));
  const room = await connecting;

  // Simulate abnormal disconnect triggering reconnect
  sockets[0].close(1006, "drop");
  await waitFor(() => sockets.length === 2, 1_500);
  sockets[1].open();
  sockets[1].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-stale",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-stale",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));

  // Schedule throttled state & hostState timers, then fire stale close on sockets[0] (must be ignored)
  let closedEvents = 0;
  room.onClosed(() => { closedEvents += 1; });
  sockets[0].dispatchCloseForTest(1006, "late_close");
  assert.equal(closedEvents, 0);

  room.publishState({ sharedState: { score: 1 } });
  room.publishState({ sharedState: { score: 2 } }); // schedules stateTimer
  room.commitHostState({ score: 1 });
  room.commitHostState({ score: 2 }); // schedules hostStateTimer
  room.disconnect({ reconnect: false });
  const sentAfterDisconnect = sockets[1].sent.length;

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sockets[1].sent.length, sentAfterDisconnect, "cleared state timers must not fire after disconnect");
});

test("visibilitychange debounces host yield and skips when no other connected canHost peer exists", async () => {
  const docListeners = new Map<string, Set<() => void>>();
  let visibilityState = "visible";
  const previousDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    get visibilityState() { return visibilityState; },
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const triggerVisibility = (next: string) => {
    visibilityState = next;
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
  };

  try {
    // 1. Debounce cancels yield if user returns to visible quickly
    const s1 = new FakeSocket();
    const p1 = connectRoom("ws://relay.test/room", "t1", protocol, {
      connectRetries: 0,
      hostYieldDelayMs: 60,
      socketFactory: () => s1 as unknown as WebSocket,
    });
    s1.open();
    s1.receive(JSON.stringify({
      type: "welcome",
      roomId: "room-vis",
      seat: 0,
      hostSeat: 0,
      hostEpoch: 1,
      phase: "active",
      sessionToken: "sess-vis",
      roster: [
        { seat: 0, connected: true, canHost: true },
        { seat: 1, connected: true, canHost: true },
      ],
    }));
    const room1 = await p1;
    s1.sent.length = 0;

    triggerVisibility("hidden");
    await new Promise((resolve) => setTimeout(resolve, 20));
    triggerVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      s1.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "host_yield"),
      false,
      "quick hide->show must cancel debounced host_yield",
    );

    // Stay hidden past hostYieldDelayMs -> yields host
    triggerVisibility("hidden");
    await waitFor(() => s1.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "host_yield"), 500);
    room1.disconnect({ reconnect: false });

    // 2. No other connected canHost peer -> skips host_yield even when hidden
    visibilityState = "visible";
    const s2 = new FakeSocket();
    const p2 = connectRoom("ws://relay.test/room", "t2", protocol, {
      connectRetries: 0,
      hostYieldDelayMs: 20,
      socketFactory: () => s2 as unknown as WebSocket,
    });
    s2.open();
    s2.receive(JSON.stringify({
      type: "welcome",
      roomId: "room-vis-2",
      seat: 0,
      hostSeat: 0,
      hostEpoch: 1,
      phase: "active",
      sessionToken: "sess-vis-2",
      roster: [
        { seat: 0, connected: true, canHost: true },
        { seat: 1, connected: true, canHost: false },
      ],
    }));
    const room2 = await p2;
    s2.sent.length = 0;
    triggerVisibility("hidden");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      s2.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "host_yield"),
      false,
      "must not yieldHost when no other connected canHost peer exists",
    );
    room2.disconnect({ reconnect: false });
  } finally {
    if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = previousDocument;
  }
});

test("LobbyHandle retries initial connect, auto-rejoins on abnormal close, sends heartbeats and forwards profile", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.createLobby({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    queueId: "custom_duel",
    protocolHash: protocol.hash,
    profile: { nick: "LeaderA" },
    connectionRetries: 1,
    retryDelayMs: 50,
    lobbyReconnectWindowMs: 2_000,
    heartbeatIntervalMs: 50,
  });

  // First connect attempt fails -> retries cleanly
  await waitFor(() => sockets.length === 1);
  sockets[0].error();
  await waitFor(() => sockets.length === 2);
  sockets[1].open();
  const createMsg = JSON.parse(String(sockets[1].sent[0]));
  assert.equal(createMsg.type, "create_lobby");
  assert.deepEqual(createMsg.profile, { nick: "LeaderA" });

  // Wait for heartbeat & reply with heartbeat_ack
  await waitFor(() => sockets[1].sent.some((v) => typeof v === "string" && JSON.parse(v).type === "heartbeat"), 500);
  sockets[1].receive(JSON.stringify({ type: "heartbeat_ack", sentAt: Date.now() - 35 }));
  assert.ok(handle.rttMs !== undefined && handle.rttMs >= 25);

  const snapshot = {
    lobbyId: "lobby-rejoin",
    roomCode: "REJOIN",
    queueId: "custom_duel",
    protocolHash: protocol.hash,
    visibility: "unlisted",
    launchMode: "direct",
    state: "open",
    minPlayers: 2,
    maxPlayers: 2,
    playerCount: 1,
    metadata: {},
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    selfMemberId: "member-a",
    leaderMemberId: "member-a",
    isLeader: true,
    members: [{ memberId: "member-a", userId: "user-a", isLeader: true, canHost: true, connected: true, profile: { nick: "LeaderA" } }],
  };
  sockets[1].receive(JSON.stringify({ type: "lobby_snapshot", lobby: snapshot }));
  const initial = await handle.waitForLobby();
  assert.equal(initial.lobbyId, "lobby-rejoin");
  assert.deepEqual(initial.members[0].profile, { nick: "LeaderA" });

  // Abnormal disconnect inside lobby -> auto-rejoins with type: join_lobby and lobbyId
  sockets[1].close(1006, "network_drop");
  await waitFor(() => sockets.length === 3, 1_500);
  sockets[2].open();
  const rejoinMsg = JSON.parse(String(sockets[2].sent[0]));
  assert.equal(rejoinMsg.type, "join_lobby");
  assert.equal(rejoinMsg.lobbyId, "lobby-rejoin");
  assert.deepEqual(rejoinMsg.profile, { nick: "LeaderA" });

  sockets[2].receive(JSON.stringify({ type: "lobby_snapshot", lobby: snapshot }));
  handle.leave();
});

test("MatchHandle sends periodic heartbeats, tracks rttMs from heartbeat_ack, and forwards profile", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "user-a", sessionId: "session-a" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.join({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    queueId: "casual_1v1",
    protocolHash: protocol.hash,
    profile: { badge: "vip" },
    heartbeatIntervalMs: 50,
  });

  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  const joinMsg = JSON.parse(String(sockets[0].sent[0]));
  assert.deepEqual(joinMsg.profile, { badge: "vip" });

  await waitFor(() => sockets[0].sent.some((v) => typeof v === "string" && JSON.parse(v).type === "heartbeat"), 500);
  sockets[0].receive(JSON.stringify({ type: "heartbeat_ack", sentAt: Date.now() - 50 }));
  assert.ok(handle.rttMs !== undefined && handle.rttMs >= 40);
  handle.cancel();
});

test("room enforces Phase C payload limits (64KB sharedState/seatState, 128KB hostState, 16KB input, 32KB gameEvent)", async (context) => {
  const bigProtocol = defineMultiplayerProtocol({
    id: "big-state-test",
    version: 1,
    roomInit: { seed: "u32" },
    sharedState: { blob: { type: "bytes", maxBytes: 40000 } },
    seatState: { blob: { type: "bytes", maxBytes: 30000 } },
    hostState: { blob: { type: "bytes", maxBytes: 60000 }, extra: { type: "bytes", maxBytes: 40000 } },
    input: { blob: { type: "bytes", maxBytes: 12000 } },
    events: { big: { blob: { type: "bytes", maxBytes: 25000 } } },
  });
  const socket = new FakeSocket();
  const connecting = connectRoom("ws://relay.test/room", "ticket", bigProtocol, {
    connectRetries: 0,
    socketFactory: () => socket as unknown as WebSocket,
  });
  socket.open();
  socket.receive(JSON.stringify({
    type: "welcome",
    roomId: "room-big",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-big",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));
  const room = await connecting;
  context.after(() => room.disconnect({ reconnect: false }));

  room.publishState({
    sharedState: { blob: new Uint8Array(36000) },
    seatStates: { 0: { blob: new Uint8Array(28000) } },
  });
  room.commitHostState({ blob: new Uint8Array(55000), extra: new Uint8Array(35000) });
  room.sendInput({ blob: new Uint8Array(10000) });
  room.sendEvent("big", { blob: new Uint8Array(24000) });
  assert.equal(binaryFrames(socket, MultiplayerMessageType.sharedState).length, 1);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.seatState).length, 1);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.hostState).length, 1);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 1);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.gameEvent).length, 1);
});

test("room disconnect({ reconnect: false }) flushes hostState and sends leave; setHostEligibility and onExpiring work", async (context) => {
  const { room, socket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 1, connected: true, canHost: true },
    ],
  });
  context.after(() => room.disconnect({ reconnect: false }));

  let expiringMs = -1;
  room.onExpiring(({ remainingMs }) => { expiringMs = remainingMs; });
  socket.receive(JSON.stringify({ type: "room_expiring", remainingMs: 60_000 }));
  assert.equal(expiringMs, 60_000);

  // setHostEligibility(false) while host with another connected canHost peer -> sends host_eligibility + host_yield
  socket.sent.length = 0;
  room.setHostEligibility(false);
  const controlTypes = socket.sent
    .filter((v): v is string => typeof v === "string")
    .map((v) => JSON.parse(v));
  assert.ok(controlTypes.some((m) => m.type === "host_eligibility" && m.canHost === false));
  assert.ok(controlTypes.some((m) => m.type === "host_yield"));

  // Explicit disconnect({ reconnect: false }) on an active host flushes throttled hostState and sends leave
  const { room: activeHostRoom, socket: activeHostSocket } = await connectedRoom({ seat: 0, hostSeat: 0 });
  context.after(() => activeHostRoom.disconnect({ reconnect: false }));
  activeHostRoom.commitHostState({ score: 10 });
  activeHostRoom.commitHostState({ score: 20 }); // throttled in pendingHostState
  activeHostSocket.sent.length = 0;
  activeHostRoom.disconnect({ reconnect: false });
  assert.equal(binaryFrames(activeHostSocket, MultiplayerMessageType.hostState).length, 1, "must flush pendingHostState before leave");
  assert.ok(
    activeHostSocket.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "leave"),
    "must send leave control message before closing",
  );
});

test("window pagehide sends immediate leave on unload and host_yield on bfcache persist", async () => {
  const winListeners = new Map<string, Set<(event?: unknown) => void>>();
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener(type: string, fn: (event?: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event?: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
  };
  try {
    const { room, socket } = await connectedRoom({
      seat: 0,
      hostSeat: 0,
      roster: [
        { seat: 0, connected: true, canHost: true },
        { seat: 1, connected: true, canHost: true },
      ],
    });
    socket.sent.length = 0;
    for (const fn of winListeners.get("pagehide") ?? []) fn({ persisted: true });
    assert.ok(socket.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "host_yield"));

    socket.sent.length = 0;
    for (const fn of winListeners.get("pagehide") ?? []) fn({ persisted: false });
    assert.ok(socket.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "leave"));
    room.disconnect({ reconnect: false });
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});

test("yieldHost suppresses in-flight host writes until migration resolves and recovers on no_host_candidate; MatchmakingClient defaults fetchImpl", async (context) => {
  const defaultClient = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_test_key",
    identity: async () => ({ userId: "u1", sessionId: "s1" }),
  });
  assert.ok(defaultClient);

  const { room, socket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    roster: [
      { seat: 0, userId: "u0", connected: true, canHost: true },
      { seat: 1, userId: "u1", connected: true, canHost: true },
    ],
  });
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));

  room.publishState({ sharedState: { score: 1 } });
  room.publishState({ sharedState: { score: 2 } });
  room.yieldHost();
  const sentRightAfterYield = socket.sent.length;

  room.publishState({ sharedState: { score: 3 } });
  room.commitHostState({ score: 3 });
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(socket.sent.length, sentRightAfterYield, "no host frames should be sent while host_yield is in flight");

  socket.receive(JSON.stringify({ type: "error", code: "no_host_candidate" }));
  room.publishState({ sharedState: { score: 4 } });
  assert.ok(socket.sent.length > sentRightAfterYield, "host should resume publishing after no_host_candidate");
});

test("ConnectRoomOptions.statePublishIntervalMs supports 30Hz host publish and InputQueue leadingEdge flushes immediately with sub-50ms floor", async (context) => {
  const { room: hostRoom, socket: hostSocket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    statePublishIntervalMs: 33,
  });
  context.after(() => hostRoom.disconnect({ reconnect: false, skipLeaveMessage: true }));
  hostSocket.sent.length = 0;

  hostRoom.publishState({ sharedState: { score: 1 } });
  assert.equal(binaryFrames(hostSocket, MultiplayerMessageType.sharedState).length, 1, "first publishState sends immediately");
  hostRoom.publishState({ sharedState: { score: 2 } });
  assert.equal(binaryFrames(hostSocket, MultiplayerMessageType.sharedState).length, 1, "second immediate publishState coalesces");
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(
    binaryFrames(hostSocket, MultiplayerMessageType.sharedState).length,
    2,
    "statePublishIntervalMs: 33 flushes trailing state before legacy 100ms throttle",
  );

  const { room: peerRoom, socket: peerSocket } = await connectedRoom({ seat: 1, hostSeat: 0 });
  context.after(() => peerRoom.disconnect({ reconnect: false, skipLeaveMessage: true }));
  peerSocket.sent.length = 0;

  const queue = peerRoom.createInputQueue({
    intervalMs: 20,
    leadingEdge: true,
    aggregate: (items) => items[items.length - 1],
  });
  context.after(() => queue.close());

  queue.push({ actions: 1 });
  assert.equal(
    binaryFrames(peerSocket, MultiplayerMessageType.inputBatch).length,
    1,
    "leadingEdge flushes idle input synchronously on push()",
  );

  queue.push({ actions: 2 });
  assert.equal(
    binaryFrames(peerSocket, MultiplayerMessageType.inputBatch).length,
    1,
    "burst input within intervalMs waits for trailing throttle edge",
  );

  await new Promise((r) => setTimeout(r, 38));
  assert.equal(
    binaryFrames(peerSocket, MultiplayerMessageType.inputBatch).length,
    2,
    "trailing input flushes at sub-50ms intervalMs (20ms)",
  );
});

test("L3 room negotiates kt1/delta1 features, decodes key-table full/delta sharedState, and auto-resyncs on mismatch", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 0, hostSeat: SERVER_HOST_SEAT });
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));

  const joinMsg = JSON.parse(socket.sent[0] as string) as { type: string; features?: string[] };
  assert.equal(joinMsg.type, "join");
  assert.deepEqual(joinMsg.features, ["kt1", "delta1", "sdelta1", "presence1", "binary1", "gzip1", "world1", "batch1", "deflate1"]);

  const states: Array<{ sharedState?: Record<string, unknown>; stateRevision: number }> = [];
  room.onState((st) => states.push(st));

  // Server sends initial key_table(reset: true) + kt1 full frame: { tick: 1, players: [{ x: 10.5, score: 0 }] }
  socket.receive(JSON.stringify({ type: "key_table", reset: true, keys: ["tick", "players", "x", "score"] }));
  // fixmap(2): key0(tick)->1, key1(players)->fixarray(1)[fixmap(2): key2(x)->scaled10(105), key3(score)->0]
  const fullPayload = new Uint8Array([0x82, 0x00, 0x01, 0x01, 0x91, 0x82, 0x02, 0xc4, 0x00, 0x69, 0x03, 0x00]);
  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.sharedState,
    flags: KEYTABLE_STATE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 1,
    stateRevision: 1,
    payload: fullPayload,
  }).buffer);
  assert.equal(states.length, 1);
  assert.deepEqual(states[0]?.sharedState, { tick: 1, players: [{ x: 10.5, score: 0 }] });

  // Server appends new key "winner" (ID 4) and sends delta frame against baseRev=1 -> rev=2:
  // { tick: 2, players: sparseArray([0 -> { x: 12.0 }]), winner: 0 }
  socket.receive(JSON.stringify({ type: "key_table", from: 4, keys: ["winner"] }));
  const deltaPayload = new Uint8Array([
    0x83,
    0x00, 0x02, // tick: 2
    0x01, 0xc5, 0x01, 0x00, 0x81, 0x02, 0x0c, // players: sparse[1]: idx=0 -> { x: 12 }
    0x04, 0x00, // winner: 0
  ]);
  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.sharedState,
    flags: KEYTABLE_STATE_FLAG | DELTA_STATE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 1, // baseRevision
    stateRevision: 2,
    payload: deltaPayload,
  }).buffer);
  assert.equal(states.length, 2);
  assert.deepEqual(states[1]?.sharedState, { tick: 2, players: [{ x: 12, score: 0 }], winner: 0 });

  // Stale/gapped delta (baseRevision=99 !== 2) must NOT corrupt state and must send { type: "resync" }
  socket.sent.length = 0;
  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.sharedState,
    flags: KEYTABLE_STATE_FLAG | DELTA_STATE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 99,
    stateRevision: 100,
    payload: deltaPayload,
  }).buffer);
  assert.equal(states.length, 2, "mismatched delta must be ignored");
  assert.ok(
    socket.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "resync"),
    "client must send resync when delta baseRevision mismatches",
  );

  // __proto__ as an own key must be decoded/patched as an own enumerable property without mutating prototype
  socket.receive(JSON.stringify({ type: "key_table", reset: true, keys: ["__proto__", "polluted", "a"] }));
  // fixmap(2): key0(__proto__) -> fixmap(1){ key1(polluted): 1 }, key2(a): 1
  const protoFull = new Uint8Array([0x82, 0x00, 0x81, 0x01, 0x01, 0x02, 0x01]);
  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.sharedState,
    flags: KEYTABLE_STATE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 3,
    stateRevision: 3,
    payload: protoFull,
  }).buffer);
  const protoDecoded = states[states.length - 1]?.sharedState as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(protoDecoded), Object.prototype);
  assert.deepEqual(Object.keys(protoDecoded), ["__proto__", "a"]);
  assert.equal("polluted" in protoDecoded, false);
  assert.deepEqual(Object.getOwnPropertyDescriptor(protoDecoded, "__proto__")?.value, { polluted: 1 });
});

test("room.setPresence deduplicates unchanged payloads, throttles leading+trailing, receives peer presence, and clears on leave", async (context) => {
  const { room, socket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 1, connected: true, canHost: false },
    ],
  });
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));
  const joinPayload = JSON.parse(String(socket.sent[0])) as { type: string; features?: string[] };
  assert.equal(joinPayload.type, "join");
  assert.ok(joinPayload.features?.includes("presence1"), "join handshake must advertise presence1 capability");
  socket.sent.length = 0;

  // 1. Leading edge sends immediately; identical payload (even with different key order) sends 0 extra frames
  room.setPresence({ x: 10, y: 20, act: "idle" }, { intervalMs: 60 });
  room.setPresence({ act: "idle", y: 20, x: 10 }, { intervalMs: 60 });
  room.setPresence({ x: 10, y: 20, act: "idle" }, { intervalMs: 60 });
  let frames = binaryFrames(socket, MultiplayerMessageType.presence);
  assert.equal(frames.length, 1);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(frames[0].payload)), { act: "idle", x: 10, y: 20 });
  assert.deepEqual(room.presence.get(0), { x: 10, y: 20, act: "idle" });

  // 2. Rapid changes inside throttle window coalesce into one trailing frame
  room.setPresence({ x: 11, y: 20, act: "walk" }, { intervalMs: 60 });
  room.setPresence({ x: 15, y: 22, act: "walk" }, { intervalMs: 60 });
  assert.equal(binaryFrames(socket, MultiplayerMessageType.presence).length, 1);
  await waitFor(() => binaryFrames(socket, MultiplayerMessageType.presence).length === 2, 500);
  frames = binaryFrames(socket, MultiplayerMessageType.presence);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(frames[1].payload)), { act: "walk", x: 15, y: 22 });

  // 3. Returning to already-sent state inside throttle window cancels pending flush
  room.setPresence({ x: 16, y: 22, act: "walk" }, { intervalMs: 60 });
  room.setPresence({ x: 15, y: 22, act: "walk" }, { intervalMs: 60 });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(binaryFrames(socket, MultiplayerMessageType.presence).length, 2);

  // 4. clearPresence sends PRESENCE_CLEAR_FLAG immediately
  room.clearPresence();
  frames = binaryFrames(socket, MultiplayerMessageType.presence);
  assert.equal(frames.length, 3);
  assert.equal(frames[2].flags & PRESENCE_CLEAR_FLAG, PRESENCE_CLEAR_FLAG);
  assert.equal(frames[2].payload.byteLength, 0);
  assert.equal(room.presence.has(0), false);

  // 5. Receiving remote peer presence & clear / peer leave
  const events: Array<{ seat: number; presence: Record<string, unknown> | null }> = [];
  room.onPresence(({ seat, presence }) => events.push({ seat, presence }));
  const peerFrame = encodeMultiplayerFrame({
    type: MultiplayerMessageType.presence,
    flags: 0,
    targetSeat: 1,
    hostEpoch: 1,
    sequence: 1,
    stateRevision: 0,
    payload: new TextEncoder().encode(JSON.stringify({ x: 50, y: 80, zone: "forest" })),
  });
  socket.receive(peerFrame.buffer.slice(peerFrame.byteOffset, peerFrame.byteOffset + peerFrame.byteLength));
  await settle();
  assert.deepEqual(room.presence.get(1), { x: 50, y: 80, zone: "forest" });
  assert.equal(events.length, 1);
  assert.equal(events[0].seat, 1);

  // Peer explicit leave clears its presence
  socket.receive(JSON.stringify({ type: "peer_disconnected", seat: 1, reason: "left" }));
  await settle();
  assert.equal(room.presence.has(1), false);
  assert.equal(events.length, 2);
  assert.equal(events[1].presence, null);
});

test("InputQueue latest defaults to dedupe=true while reliable defaults to dedupe=false; sendInput supports opt-in dedupe", async (context) => {
  const { room, socket } = await connectedRoom({ seat: 1, hostSeat: 0 });
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));
  socket.sent.length = 0;

  // 1. latest queue defaults to dedupe: true -> identical consecutive aggregates are skipped
  const latestQueue = room.createInputQueue({
    delivery: "latest",
    intervalMs: 10_000,
    aggregate: (items) => items[items.length - 1],
  });
  context.after(() => latestQueue.close());
  latestQueue.push({ actions: 1 });
  latestQueue.flush();
  latestQueue.push({ actions: 1 });
  latestQueue.flush();
  latestQueue.push({ actions: 2 });
  latestQueue.flush();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 2);

  // 2. reliable queue defaults to dedupe: false -> identical consecutive discrete actions are all delivered
  socket.sent.length = 0;
  const reliableQueue = room.createInputQueue({
    delivery: "reliable",
    intervalMs: 10_000,
    aggregate: (items) => items[items.length - 1],
  });
  context.after(() => reliableQueue.close());
  reliableQueue.push({ actions: 1 });
  reliableQueue.flush();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 1);
  // ACK first batch
  const ack = encodeMultiplayerFrame({
    type: MultiplayerMessageType.inputAck,
    flags: 0,
    targetSeat: 1,
    hostEpoch: 1,
    sequence: 1,
    stateRevision: 0,
    payload: new Uint8Array(),
  });
  socket.receive(ack.buffer.slice(ack.byteOffset, ack.byteOffset + ack.byteLength));
  await settle();
  reliableQueue.push({ actions: 1 });
  reliableQueue.flush();
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 2);

  // 3. sendInput defaults to dedupe=false, and skips identical payloads when dedupe: true
  socket.sent.length = 0;
  room.sendInput({ actions: 3 });
  room.sendInput({ actions: 3 });
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 2);

  socket.sent.length = 0;
  room.sendInput({ actions: 4 }, { dedupe: true });
  room.sendInput({ actions: 4 }, { dedupe: true });
  room.sendInput({ actions: 5 }, { dedupe: true });
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputBatch).length, 2);
});

test("throttled publishState and commitHostState survive 4012 relay_relocating reconnect without throwing and flush on resume", async (context) => {
  const sockets: FakeSocket[] = [];
  const connecting = connectRoom("ws://relay.test/room", "ticket-reloc", protocol, {
    connectRetries: 0,
    statePublishIntervalMs: 40,
    socketFactory: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
  });
  sockets[0].open();
  sockets[0].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-reloc",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-reloc",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));
  const room = await connecting;
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));
  const errors: Error[] = [];
  room.onError((error) => errors.push(error));

  // Initial calls send immediately; second calls schedule throttled timers (stateTimer + hostStateTimer).
  room.publishState({ sharedState: { score: 10 } });
  room.publishState({ sharedState: { score: 11 } });
  room.commitHostState({ score: 10 });
  room.commitHostState({ score: 11 });

  // Server closes with 4012 relay_relocating while throttled timers are pending.
  sockets[0].close(4012, "relay_relocating");

  // Even calling publishState/commitHostState while disconnected during reconnect must buffer cleanly without throwing.
  room.publishState({ sharedState: { score: 12 } });
  room.commitHostState({ score: 12 });

  // Wait past stateTimer/hostStateTimer window before reconnecting to ensure no uncaught timer errors fire.
  await waitFor(() => sockets.length === 2, 1_500);
  sockets[1].open();
  sockets[1].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-reloc",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-reloc",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));

  const resumedShared = binaryFrames(sockets[1], MultiplayerMessageType.sharedState);
  const resumedHost = binaryFrames(sockets[1], MultiplayerMessageType.hostState);
  assert.equal(resumedShared.length, 1, "buffered sharedState must flush automatically upon welcome");
  assert.deepEqual(protocol.decodeSharedState(resumedShared[0].payload), { score: 12 });
  assert.equal(resumedHost.length, 1, "buffered hostState must flush automatically upon welcome");
  assert.deepEqual(protocol.decodeHostState(resumedHost[0].payload), { score: 12 });
  assert.deepEqual(errors, []);
});

test("buffered host state is discarded if host ownership migrated while disconnected", async (context) => {
  const sockets: FakeSocket[] = [];
  const connecting = connectRoom("ws://relay.test/room", "ticket-demote", protocol, {
    connectRetries: 0,
    statePublishIntervalMs: 50,
    socketFactory: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
  });
  sockets[0].open();
  sockets[0].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-demote",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-demote",
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 1, connected: true, canHost: true },
    ],
  }));
  const room = await connecting;
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));

  room.publishState({ sharedState: { score: 1 } });
  room.publishState({ sharedState: { score: 2 } });
  room.commitHostState({ score: 1 });
  room.commitHostState({ score: 2 });
  sockets[0].close(1006, "drop");

  await waitFor(() => sockets.length === 2, 1_500);
  sockets[1].open();
  // Reconnected as non-host (seat 1 took over hostEpoch 2)
  sockets[1].receive(JSON.stringify({
    type: "welcome",
    roomId: "room-demote",
    seat: 0,
    hostSeat: 1,
    hostEpoch: 2,
    phase: "active",
    sessionToken: "sess-demote",
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 1, connected: true, canHost: true },
    ],
  }));

  assert.equal(room.isHost, false);
  assert.equal(binaryFrames(sockets[1], MultiplayerMessageType.sharedState).length, 0);
  assert.equal(binaryFrames(sockets[1], MultiplayerMessageType.hostState).length, 0);
});

test("joinLobby automatically retries on retryable room_not_active error", async () => {
  const sockets: FakeSocket[] = [];
  const matchmaking = new GameAlgoMatchmakingClient({
    apiBaseUrl: "https://api.test",
    gameKey: "ga_live_test",
    fetchImpl: fetch,
    identity: async () => ({ userId: "guest-1", sessionId: "sess-1" }),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const handle = matchmaking.joinLobby({
    accessToken: "access-token",
    controllerUrl: "ws://controller.test/match",
    roomCode: "ABC123",
    protocolHash: protocol.hash,
    connectionRetries: 2,
    retryDelayMs: 50,
  });

  await waitFor(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].receive(JSON.stringify({ type: "error", code: "room_not_active" }));

  await waitFor(() => sockets.length === 2, 1_000);
  sockets[1].open();
  sockets[1].receive(JSON.stringify({
    type: "matched",
    roomId: "room-coop-1",
    relayId: "relay-1",
    relayUrl: "ws://relay.test/room",
    seat: 1,
    hostSeat: 0,
    ticket: "ticket-midgame",
    authority: "host",
    roomCode: "ABC123",
    midGameJoin: true,
  }));

  const matched = await handle.waitForMatched();
  assert.equal(matched.roomId, "room-coop-1");
  assert.equal(matched.midGameJoin, true);
  assert.equal(matched.authority, "host");
  assert.equal(sockets.length, 2);
});

test("Phase 1: unified payload limits, sendRaw/onRaw multicast & volatile frames, structured rate_limited details, and getStats", async (context) => {
  const { room, socket } = await connectedRoom({
    seat: 0,
    hostSeat: 0,
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 1, connected: true, canHost: false },
      { seat: 2, connected: true, canHost: false },
      { seat: 3, connected: true, canHost: false },
    ],
  });
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));

  const { room: peerRoom, socket: peerSocket } = await connectedRoom({
    seat: 2,
    hostSeat: 0,
    roster: [
      { seat: 0, connected: true, canHost: true },
      { seat: 2, connected: true, canHost: false },
    ],
  });
  context.after(() => peerRoom.disconnect({ reconnect: false, skipLeaveMessage: true }));

  const joinMsg = JSON.parse(socket.sent.find((v): v is string => typeof v === "string" && v.includes('"type":"join"'))!);
  assert.ok(joinMsg.features.includes("binary1"), "join handshake must negotiate binary1");
  socket.sent.length = 0;
  peerSocket.sent.length = 0;

  // Non-host peer sends 2 KiB raw binary input via sendRaw (> old 512 B host limit, <= new 4 KiB unified limit)
  const bigInput = new Uint8Array(2048);
  bigInput.fill(0x5a);
  peerRoom.sendRaw(bigInput, { reliable: true, volatile: true });
  const inputFrames = binaryFrames(peerSocket, MultiplayerMessageType.inputBatch);
  assert.equal(inputFrames.length, 1);
  assert.equal(inputFrames[0].payload.byteLength, 2048);
  assert.equal(inputFrames[0].flags & RAW_BINARY_FLAG, RAW_BINARY_FLAG);
  assert.equal(inputFrames[0].flags & RELIABLE_INPUT_FLAG, RELIABLE_INPUT_FLAG);
  assert.equal(inputFrames[0].flags & VOLATILE_FLAG, VOLATILE_FLAG);

  // Host sends multicast + volatile raw binary event via sendRaw (6 KiB > old 512 B host limit, <= new 8 KiB unified limit)
  const bigEvent = new Uint8Array(6144);
  bigEvent[0] = 0xab;
  bigEvent[6143] = 0xcd;
  room.sendRaw(bigEvent, { to: { seats: [1, 3] }, volatile: true });
  // Empty seats is a safe no-op
  room.sendRaw(new Uint8Array([1, 2, 3]), { to: { seats: [] } });
  const eventFrames = binaryFrames(socket, MultiplayerMessageType.gameEvent);
  assert.equal(eventFrames.length, 1);
  assert.equal(eventFrames[0].payload.byteLength, 6144);
  assert.equal(eventFrames[0].targetMask, seatsToBitmask([1, 3]));
  assert.equal(eventFrames[0].flags & MULTICAST_MASK_FLAG, MULTICAST_MASK_FLAG);
  assert.equal(eventFrames[0].flags & VOLATILE_FLAG, VOLATILE_FLAG);
  assert.equal(eventFrames[0].flags & RAW_BINARY_FLAG, RAW_BINARY_FLAG);

  // Receive raw binary input (on Host) & raw binary event (on Peer) via unified onRaw
  const hostRaw: Array<{ seat: number; len: number; reliable: boolean; volatile: boolean }> = [];
  const peerRaw: Array<{ seat: number; len: number; reliable: boolean; volatile: boolean }> = [];
  room.onRaw((ev) => hostRaw.push({ seat: ev.seat, len: ev.data.byteLength, reliable: ev.reliable, volatile: ev.volatile }));
  peerRoom.onRaw((ev) => peerRaw.push({ seat: ev.seat, len: ev.data.byteLength, reliable: ev.reliable, volatile: ev.volatile }));

  socket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.inputBatch,
    flags: RAW_BINARY_FLAG | RELIABLE_INPUT_FLAG,
    targetSeat: 2,
    hostEpoch: 1,
    sequence: 11,
    stateRevision: 0,
    payload: new Uint8Array([1, 2, 3, 4]),
  }).buffer);
  peerSocket.receive(encodeMultiplayerFrame({
    type: MultiplayerMessageType.gameEvent,
    flags: RAW_BINARY_FLAG | VOLATILE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 12,
    stateRevision: 0,
    payload: new Uint8Array([9, 8, 7]),
  }).buffer);
  await settle();

  assert.deepEqual(hostRaw, [{ seat: 2, len: 4, reliable: true, volatile: false }]);
  assert.deepEqual(peerRaw, [{ seat: 0, len: 3, reliable: false, volatile: true }]);
  assert.equal(binaryFrames(socket, MultiplayerMessageType.inputAck).length, 1);

  // Structured rate_limited error exposes error.details.category & updates getStats()
  const errors: Error[] = [];
  room.onError((err) => errors.push(err));
  socket.receive(JSON.stringify({ type: "error", code: "rate_limited", category: "events" }));
  socket.receive(JSON.stringify({ type: "error", code: "rate_limited", category: "input" }));
  await settle();

  assert.equal(errors.length, 2);
  assert.ok(errors[0] instanceof GameAlgoMultiplayerError);
  assert.equal((errors[0] as GameAlgoMultiplayerError).details?.category, "events");
  const stats = room.getStats();
  assert.ok(stats.txBytes > 6000);
  assert.ok(stats.rxBytes > 0);
  assert.equal(stats.txFrames, 2); // raw event + inputAck
  assert.equal(stats.rxFrames, 1);
  assert.equal(stats.rateLimitedCount, 2);
  assert.deepEqual(stats.rateLimitedByCategory, { events: 1, input: 1 });
});

test("Phase 2: host approval (joinRequest/admit/kick) and allowHostMigration: false", async (context) => {
  const hostSocket = new FakeSocket();
  const hostConnecting = connectRoom("ws://relay.test/room", "host-ticket", protocol, {
    connectRetries: 0,
    socketFactory: () => hostSocket as unknown as WebSocket,
  });
  hostSocket.open();
  hostSocket.receive(JSON.stringify({
    type: "welcome",
    roomId: "room-coop-approval",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    approved: true,
    requireHostApproval: true,
    allowHostMigration: false,
    features: ["presence1", "binary1"],
    sessionToken: "host-session",
    roster: [{ seat: 0, userId: "host-u", connected: true, canHost: true, approved: true }],
  }));
  const hostRoom = await hostConnecting;
  context.after(() => hostRoom.disconnect({ reconnect: false, skipLeaveMessage: true }));

  assert.equal(hostRoom.requireHostApproval, true);
  assert.equal(hostRoom.allowHostMigration, false);
  assert.equal(hostRoom.approved, true);
  assert.deepEqual(hostRoom.features, ["presence1", "binary1"]);

  // setHostEligibility(false) must NOT auto-yield when allowHostMigration is false
  hostSocket.sent.length = 0;
  hostRoom.setHostEligibility(false);
  assert.equal(
    hostSocket.sent.some((v) => typeof v === "string" && JSON.parse(v).type === "host_yield"),
    false,
  );

  const joinRequests: Array<{ seat: number; userId?: string }> = [];
  const admitted: number[] = [];
  const peerChanges: Array<{ type: string; seat: number; reason?: string }> = [];
  hostRoom.onJoinRequest((req) => joinRequests.push({ seat: req.seat, userId: req.userId }));
  hostRoom.onMemberAdmitted((ev) => admitted.push(ev.seat));
  hostRoom.onPeerChanged((ev) => peerChanges.push(ev));

  hostSocket.receive(JSON.stringify({ type: "join_request", seat: 1, userId: "guest-u", profile: { nick: "Bob" } }));
  assert.deepEqual(joinRequests, [{ seat: 1, userId: "guest-u" }]);
  assert.equal(hostRoom.roster.find((m) => m.seat === 1)?.approved, false);

  hostRoom.admit(1);
  assert.ok(hostSocket.sent.some((v) => typeof v === "string" && v === JSON.stringify({ type: "admit", seat: 1, hostEpoch: 1 })));
  hostSocket.receive(JSON.stringify({ type: "member_admitted", seat: 1, userId: "guest-u" }));
  assert.deepEqual(admitted, [1]);
  assert.equal(hostRoom.roster.find((m) => m.seat === 1)?.approved, true);

  hostRoom.kick(1, "afk");
  assert.ok(hostSocket.sent.some((v) => typeof v === "string" && v === JSON.stringify({ type: "kick", seat: 1, hostEpoch: 1, reason: "afk" })));
  hostSocket.receive(JSON.stringify({ type: "peer_kicked", seat: 1, reason: "afk" }));
  assert.equal(hostRoom.roster.some((m) => m.seat === 1), false);
  assert.deepEqual(peerChanges, [{ type: "peer_kicked", seat: 1, reason: "afk" }]);

  // Guest perspective: starts unapproved, buffers presence until admitted, then receives kicked
  const guestSocket = new FakeSocket();
  const guestConnecting = connectRoom("ws://relay.test/room", "guest-ticket", protocol, {
    connectRetries: 0,
    socketFactory: () => guestSocket as unknown as WebSocket,
  });
  guestSocket.open();
  guestSocket.receive(JSON.stringify({
    type: "welcome",
    roomId: "room-coop-approval",
    seat: 1,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    approved: false,
    requireHostApproval: true,
    allowHostMigration: false,
    sessionToken: "guest-session",
    roster: [
      { seat: 0, connected: true, canHost: true, approved: true },
      { seat: 1, connected: true, canHost: false, approved: false },
    ],
  }));
  const guestRoom = await guestConnecting;
  context.after(() => guestRoom.disconnect({ reconnect: false, skipLeaveMessage: true }));

  assert.equal(guestRoom.approved, false);
  guestSocket.sent.length = 0;
  guestRoom.setPresence({ x: 10, y: 20 }, { immediate: true });
  assert.equal(binaryFrames(guestSocket, MultiplayerMessageType.presence).length, 0, "presence waits until admitted");

  guestSocket.receive(JSON.stringify({
    type: "member_admitted",
    seat: 1,
    roster: [
      { seat: 0, connected: true, canHost: true, approved: true },
      { seat: 1, connected: true, canHost: false, approved: true },
      { seat: 2, userId: "earlier-peer", connected: true, canHost: false, approved: true },
    ],
  }));
  assert.equal(guestRoom.approved, true);
  assert.equal(guestRoom.roster.some((m) => m.seat === 2 && m.userId === "earlier-peer"), true, "member_admitted roster sync restores earlier-admitted peers");
  assert.equal(binaryFrames(guestSocket, MultiplayerMessageType.presence).length, 1, "buffered presence flushes on admit");

  const kickedReasons: string[] = [];
  const closedReasons: string[] = [];
  guestRoom.onKicked(({ reason }) => kickedReasons.push(reason));
  guestRoom.onClosed(({ reason }) => closedReasons.push(reason));
  guestSocket.receive(JSON.stringify({ type: "kicked", reason: "wrong_password" }));
  assert.deepEqual(kickedReasons, ["wrong_password"]);
  assert.deepEqual(closedReasons, ["wrong_password"]);
});

test("Phase 3: HTTP ephemeral join snapshots upload, snapshot_ready, and download", async (context) => {
  const requests: Array<{ url: string; method: string; headers: Record<string, string>; bodyLen?: number }> = [];
  const storedPayload = new Uint8Array(64 * 1024);
  for (let i = 0; i < storedPayload.length; i += 1) storedPayload[i] = i % 251;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (method === "POST") {
      const body = init?.body as Uint8Array;
      requests.push({ url, method, headers, bodyLen: body.byteLength });
      return new Response(JSON.stringify({
        snapshotId: "snap-world-01",
        sizeBytes: body.byteLength,
        expiresAt: "2027-01-01T00:01:00.000Z",
        targetSeat: 1,
      }), { status: 201, headers: { "content-type": "application/json" } });
    }
    requests.push({ url, method, headers });
    return new Response(storedPayload, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-snapshot-encoding": "gzip",
        "x-snapshot-expires-at": "2027-01-01T00:01:00.000Z",
      },
    });
  }) as typeof fetch;

  const socket = new FakeSocket();
  const connecting = connectRoom("wss://relay.example.com/room", "ticket-snap", protocol, {
    connectRetries: 0,
    fetchImpl: mockFetch,
    socketFactory: () => socket as unknown as WebSocket,
  });
  socket.open();
  socket.receive(JSON.stringify({
    type: "welcome",
    roomId: "room-snap",
    seat: 0,
    hostSeat: 0,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "sess-snap-token",
    roster: [{ seat: 0, connected: true, canHost: true }],
  }));
  const room = await connecting;
  context.after(() => room.disconnect({ reconnect: false, skipLeaveMessage: true }));

  const uploaded = await room.uploadSnapshot(storedPayload, {
    targetSeat: 1,
    ttlMs: 45_000,
    contentEncoding: "gzip",
  });
  assert.equal(uploaded.snapshotId, "snap-world-01");
  assert.equal(uploaded.sizeBytes, storedPayload.byteLength);
  assert.equal(uploaded.targetSeat, 1);
  assert.equal(requests[0].url, "https://relay.example.com/room/snapshots?targetSeat=1&ttlMs=45000&encoding=gzip");
  assert.equal(requests[0].headers.authorization, "Bearer sess-snap-token");
  assert.equal(requests[0].headers["x-target-seat"], undefined, "must not send custom X-* headers to stay browser CORS-safe");
  assert.equal(requests[0].headers["x-snapshot-ttl-ms"], undefined);
  assert.equal(requests[0].headers["x-snapshot-encoding"], undefined);

  const readyEvents: Array<{ snapshotId: string; sizeBytes: number; contentEncoding?: string }> = [];
  room.onSnapshotReady((ev) => readyEvents.push({
    snapshotId: ev.snapshotId,
    sizeBytes: ev.sizeBytes,
    contentEncoding: ev.contentEncoding,
  }));
  socket.receive(JSON.stringify({
    type: "snapshot_ready",
    snapshotId: "snap-world-01",
    fromSeat: 0,
    targetSeat: 1,
    sizeBytes: storedPayload.byteLength,
    expiresAt: "2027-01-01T00:01:00.000Z",
    contentEncoding: "gzip",
  }));
  assert.deepEqual(readyEvents, [{ snapshotId: "snap-world-01", sizeBytes: storedPayload.byteLength, contentEncoding: "gzip" }]);

  const downloaded = await room.downloadSnapshot("snap-world-01");
  assert.equal(requests[1].url, "https://relay.example.com/room/snapshots/snap-world-01");
  assert.equal(requests[1].headers.authorization, "Bearer sess-snap-token");
  assert.equal(downloaded.contentEncoding, "gzip");
  assert.equal(downloaded.expiresAt, "2027-01-01T00:01:00.000Z");
  assert.deepEqual(downloaded.data, storedPayload);
});

async function connectedRoom(input: {
  seat: number;
  hostSeat: number;
  statePublishIntervalMs?: number;
  roster?: Array<{ seat: number; userId?: string; connected: boolean; canHost: boolean; teamIndex?: number; profile?: Record<string, string | number | boolean> }>;
}): Promise<{ room: MultiplayerRoom; socket: FakeSocket }> {
  const socket = new FakeSocket();
  const connecting = connectRoom("ws://relay.test/room", "ticket", protocol, {
    connectRetries: 0,
    statePublishIntervalMs: input.statePublishIntervalMs,
    socketFactory: () => socket as unknown as WebSocket,
  });
  socket.open();
  socket.receive(JSON.stringify({
    type: "welcome",
    roomId: "room-test",
    seat: input.seat,
    hostSeat: input.hostSeat,
    hostEpoch: 1,
    phase: "active",
    sessionToken: "session-token",
    roster: input.roster,
  }));
  return { room: await connecting, socket };
}

function binaryFrames(socket: FakeSocket, type: number) {
  return socket.sent
    .filter((value): value is Uint8Array => value instanceof Uint8Array)
    .map((value) => decodeMultiplayerFrame(value))
    .filter((frame) => frame.type === type);
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("condition_timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeSocket {
  readyState = 0;
  binaryType = "blob";
  readonly sent: Array<string | Uint8Array> = [];
  private readonly listeners = new Map<string, Set<(event: never) => void>>();

  addEventListener(type: string, listener: (event: never) => void): void {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  send(value: string | ArrayBufferLike | ArrayBufferView): void {
    if (typeof value === "string") this.sent.push(value);
    else if (ArrayBuffer.isView(value)) this.sent.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    else this.sent.push(new Uint8Array(value));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", { code, reason });
  }

  dispatchCloseForTest(code = 1006, reason = ""): void {
    this.dispatch("close", { code, reason });
  }

  open(): void {
    this.readyState = 1;
    this.dispatch("open", {});
  }

  receive(data: string | ArrayBuffer): void {
    this.dispatch("message", { data });
  }

  error(): void {
    this.dispatch("error", {});
  }

  private dispatch(type: string, event: object): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}
