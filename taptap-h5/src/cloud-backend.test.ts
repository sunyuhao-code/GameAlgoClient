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
