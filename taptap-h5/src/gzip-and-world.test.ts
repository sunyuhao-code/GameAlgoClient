import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { BinaryReader, BinaryWriter } from "./binary-codec.ts";
import { gunzipBytes, inflateRawWithDictionary } from "./gzip-inflate.ts";
import { defineJsonRoomProtocol } from "./multiplayer-protocol.ts";
import {
  appendDeflateHistory,
  COMPRESSED_FLAG,
  decodeMultiplayerFrame,
  DEFLATE_STREAM_HEADER_BYTES,
  DEFLATE_STREAM_WINDOW_BYTES,
  DELTA_STATE_FLAG,
  encodeDeflateStreamFrame,
  encodeMultiplayerFrame,
  KEYTABLE_STATE_FLAG,
  MULTIPLAYER_WIRE_SHORT_VERSION,
  MultiplayerMessageType,
  NO_TARGET_SEAT,
  RAW_BINARY_FLAG,
  VOLATILE_FLAG,
} from "./multiplayer-wire.ts";
import { connectRoom, type MultiplayerChunkEvent } from "./multiplayer.ts";

test("gunzipBytes matches Node zlib.gzipSync across compression levels, stored/fixed/dynamic blocks, and rejects corrupted/oversized streams", () => {
  const samples = [
    new Uint8Array(0),
    new TextEncoder().encode("hello world"),
    new TextEncoder().encode(JSON.stringify({ msg: "僵尸潮来袭 🧟", entities: Array.from({ length: 120 }, (_, i) => ({ id: i, x: i * 1.5, y: -i * 0.75, hp: 100, tag: "walker" })) })),
    Uint8Array.from({ length: 8192 }, (_, i) => (i * 31 + (i >> 4)) & 0xff),
  ];

  for (const level of [0, 1, 6, 9] as const) {
    for (const sample of samples) {
      const gz = new Uint8Array(gzipSync(sample, { level }));
      const restored = gunzipBytes(gz);
      assert.deepEqual(restored, sample, `Mismatch at level=${level} len=${sample.length}`);
    }
  }

  // Corrupted CRC rejected
  const gz = new Uint8Array(gzipSync(Buffer.from("integrity check payload repeated repeated repeated")));
  gz[gz.length - 6] ^= 0xff;
  assert.throws(() => gunzipBytes(gz), /gzip_crc_mismatch|gzip_size_mismatch/);

  // Zip-bomb guard (maxOutputBytes)
  const big = new Uint8Array(gzipSync(Buffer.alloc(32 * 1024, 0x41)));
  assert.throws(() => gunzipBytes(big, 4096), /gzip_output_limit_exceeded/);
});

test("BinaryWriter and BinaryReader round-trip primitives, varints, q16 quantization, bytes, and UTF-8", () => {
  const w = new BinaryWriter(16);
  w.u8(255)
    .i8(-42)
    .u16(65535)
    .i16(-12345)
    .u32(0xdeadbeef)
    .i32(-987654321)
    .f32(3.5)
    .q16(123.75, 16)
    .q16(99999, 16) // clamped to 32767/16
    .varint(0)
    .varint(300)
    .varint(1_000_000)
    .bytes(new Uint8Array([1, 2, 3, 4]))
    .utf8("大地图分块AOI");

  const encoded = w.finish();
  const r = new BinaryReader(encoded);
  assert.equal(r.u8(), 255);
  assert.equal(r.i8(), -42);
  assert.equal(r.u16(), 65535);
  assert.equal(r.i16(), -12345);
  assert.equal(r.u32(), 0xdeadbeef);
  assert.equal(r.i32(), -987654321);
  assert.equal(r.f32(), 3.5);
  assert.equal(r.q16(16), 123.75);
  assert.equal(r.q16(16), 32767 / 16);
  assert.equal(r.varint(), 0);
  assert.equal(r.varint(), 300);
  assert.equal(r.varint(), 1_000_000);
  assert.deepEqual([...r.bytes()], [1, 2, 3, 4]);
  assert.equal(r.utf8(), "大地图分块AOI");
  assert.equal(r.remaining, 0);
  assert.throws(() => r.u8(), /binary_reader_eof/);
});

test("MultiplayerRoom advertises gzip1 + world1, transparently decompresses COMPRESSED_FLAG frames, and dispatches onChunk full/delta/evict", async () => {
  const sentJson: Array<Record<string, unknown>> = [];
  let onMessageCb: ((ev: { data: unknown }) => void) | undefined;
  let onOpenCb: (() => void) | undefined;

  class FakeSocket {
    readyState = 1;
    binaryType = "arraybuffer";
    addEventListener(type: string, fn: any) {
      if (type === "open") {
        onOpenCb = fn;
        queueMicrotask(() => fn());
      } else if (type === "message") {
        onMessageCb = fn;
      }
    }
    removeEventListener() {}
    send(data: unknown) {
      if (typeof data === "string") {
        const msg = JSON.parse(data) as Record<string, unknown>;
        sentJson.push(msg);
        if (msg.type === "join") {
          queueMicrotask(() => {
            onMessageCb?.({
              data: JSON.stringify({
                type: "welcome",
                roomId: "r-world",
                relayId: "relay-1",
                authority: "server",
                seat: 0,
                hostSeat: 0xfe,
                hostEpoch: 1,
                phase: "active",
                protocolHash: "v1",
                sessionToken: "sess-tok",
                features: ["kt1", "delta1", "presence1", "binary1", "gzip1", "world1"],
                roster: [{ seat: 0, userId: "u0", connected: true, canHost: false, approved: true }],
              }),
            });
          });
        }
      }
    }
    close() {
      this.readyState = 3;
    }
  }

  const protocol = defineJsonRoomProtocol({ version: 1 });
  const room = await connectRoom("ws://fake.local/room", "ticket-1", protocol, {
    socketFactory: () => new FakeSocket() as unknown as WebSocket,
    reconnect: false,
  });

  // 1. Verify join advertised gzip1 & world1
  const joinMsg = sentJson.find((m) => m.type === "join");
  assert.ok(Array.isArray(joinMsg?.features));
  assert.ok((joinMsg!.features as string[]).includes("gzip1"));
  assert.ok((joinMsg!.features as string[]).includes("world1"));

  // 2. Receive gzip-compressed sharedState frame
  let receivedState: Record<string, unknown> | undefined;
  room.onState((s) => { receivedState = s.sharedState; });
  const bigSharedJson = Buffer.from(JSON.stringify({ tick: 42, pad: "Z".repeat(2048) }), "utf8");
  const gzShared = gzipSync(bigSharedJson, { level: 1 });
  const sharedFrame = encodeMultiplayerFrame({
    type: MultiplayerMessageType.sharedState,
    flags: COMPRESSED_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 1,
    stateRevision: 7,
    payload: new Uint8Array(gzShared),
  });
  onMessageCb?.({ data: sharedFrame.buffer.slice(sharedFrame.byteOffset, sharedFrame.byteOffset + sharedFrame.byteLength) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(receivedState?.tick, 42);
  assert.equal((receivedState?.pad as string)?.length, 2048);

  // 3. Receive compressed JSON chunkFull, raw binary chunkDelta, and chunkEvict
  const chunkEvents: MultiplayerChunkEvent[] = [];
  room.onChunk((ev) => chunkEvents.push(ev));

  const chunkJsonBody = Buffer.from(JSON.stringify({ zombies: 15, biome: "forest", pad: "x".repeat(1024) }), "utf8");
  const chunkFullRaw = new Uint8Array(4 + chunkJsonBody.byteLength);
  new DataView(chunkFullRaw.buffer).setUint32(0, 77, true);
  chunkFullRaw.set(chunkJsonBody, 4);
  const chunkFullFrame = encodeMultiplayerFrame({
    type: MultiplayerMessageType.chunkFull,
    flags: COMPRESSED_FLAG,
    targetSeat: 0,
    hostEpoch: 1,
    sequence: 2,
    stateRevision: 3,
    payload: new Uint8Array(gzipSync(chunkFullRaw, { level: 1 })),
  });
  onMessageCb?.({ data: chunkFullFrame.buffer.slice(chunkFullFrame.byteOffset, chunkFullFrame.byteOffset + chunkFullFrame.byteLength) });

  const deltaRaw = new Uint8Array(4 + 3);
  new DataView(deltaRaw.buffer).setUint32(0, 77, true);
  deltaRaw.set([0x10, 0x20, 0x30], 4);
  const chunkDeltaFrame = encodeMultiplayerFrame({
    type: MultiplayerMessageType.chunkDelta,
    flags: RAW_BINARY_FLAG | VOLATILE_FLAG,
    targetSeat: NO_TARGET_SEAT,
    hostEpoch: 1,
    sequence: 3,
    stateRevision: 4,
    payload: deltaRaw,
  });
  onMessageCb?.({ data: chunkDeltaFrame.buffer.slice(chunkDeltaFrame.byteOffset, chunkDeltaFrame.byteOffset + chunkDeltaFrame.byteLength) });

  const evictRaw = new Uint8Array(2 + 8);
  const evictView = new DataView(evictRaw.buffer);
  evictView.setUint16(0, 2, true);
  evictView.setUint32(2, 77, true);
  evictView.setUint32(6, 78, true);
  const chunkEvictFrame = encodeMultiplayerFrame({
    type: MultiplayerMessageType.chunkEvict,
    flags: 0,
    targetSeat: 0,
    hostEpoch: 1,
    sequence: 4,
    stateRevision: 4,
    payload: evictRaw,
  });
  onMessageCb?.({ data: chunkEvictFrame.buffer.slice(chunkEvictFrame.byteOffset, chunkEvictFrame.byteOffset + chunkEvictFrame.byteLength) });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(chunkEvents.length, 3);
  assert.equal(chunkEvents[0].type, "full");
  if (chunkEvents[0].type === "full") {
    assert.equal(chunkEvents[0].chunkId, 77);
    assert.equal(chunkEvents[0].revision, 3);
    assert.equal(chunkEvents[0].rawBinary, false);
    assert.equal((chunkEvents[0].data as { zombies: number }).zombies, 15);
  }
  assert.equal(chunkEvents[1].type, "delta");
  if (chunkEvents[1].type === "delta") {
    assert.equal(chunkEvents[1].chunkId, 77);
    assert.equal(chunkEvents[1].revision, 4);
    assert.equal(chunkEvents[1].rawBinary, true);
    assert.equal(chunkEvents[1].volatile, true);
    assert.deepEqual([...(chunkEvents[1].data as Uint8Array)], [0x10, 0x20, 0x30]);
  }
  assert.deepEqual(chunkEvents[2], { type: "evict", evictedIds: [77, 78] });

  room.disconnect();
  void onOpenCb;
});

test("inflateRawWithDictionary matches Node deflateRawSync across 25 frames with 16 KiB sliding history rollover", () => {
  let encHist: Uint8Array = new Uint8Array(0);
  let decHist: Uint8Array = new Uint8Array(0);
  let totalRaw = 0;
  let totalCompressed = 0;
  for (let tick = 1; tick <= 25; tick++) {
    const payload = Buffer.from(JSON.stringify({
      tick,
      actors: Array.from({ length: 40 }, (_, i) => [1000 + i, i * 100 + tick * 3, i * 50 - tick * 2, 100]),
    }), "utf8");
    const compressed = deflateRawSync(payload, {
      level: 1,
      windowBits: 14,
      ...(encHist.byteLength > 0 ? { dictionary: Buffer.from(encHist) } : {}),
    });
    const decoded = inflateRawWithDictionary(new Uint8Array(compressed), decHist);
    assert.deepEqual(Buffer.from(decoded), payload, `mismatch at tick ${tick}`);
    encHist = appendDeflateHistory(encHist, payload, DEFLATE_STREAM_WINDOW_BYTES);
    decHist = appendDeflateHistory(decHist, decoded, DEFLATE_STREAM_WINDOW_BYTES);
    assert.ok(decHist.byteLength <= DEFLATE_STREAM_WINDOW_BYTES);
    if (tick >= 5) {
      totalRaw += payload.byteLength;
      totalCompressed += compressed.byteLength;
    }
  }
  assert.ok(
    totalCompressed < totalRaw * 0.45,
    `expected >55% cross-frame savings, got raw=${totalRaw}, comp=${totalCompressed}`,
  );
});

test("MultiplayerRoom decodes deflateStream wrapping batch frames and resets dictionary on desync/resume", async () => {
  type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;
  const sockets: Array<{
    sent: string[];
    closed?: { code?: number; reason?: string };
    emit: (type: string, ev?: { data?: unknown; code?: number; reason?: string }) => void;
  }> = [];

  const room = await connectRoom("ws://relay.test/room", "ticket-d1", defineJsonRoomProtocol({ id: "d1-test", version: 1 }), {
    connectRetries: 0,
    reconnect: true,
    retryDelayMs: 50,
    socketFactory: () => {
      const listeners = new Map<string, Set<Listener>>();
      const sock = {
        sent: [] as string[],
        closed: undefined as { code?: number; reason?: string } | undefined,
        emit(type: string, ev: { data?: unknown; code?: number; reason?: string } = {}) {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
      };
      sockets.push(sock);
      const fakeWs = {
        readyState: 1,
        binaryType: "arraybuffer",
        addEventListener(type: string, fn: Listener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        send(data: string | Uint8Array) {
          if (typeof data === "string") {
            sock.sent.push(data);
            const parsed = JSON.parse(data);
            if (parsed.type === "join" || parsed.type === "resume") {
              setTimeout(() => {
                sock.emit("message", {
                  data: JSON.stringify({
                    type: "welcome",
                    roomId: "r-d1",
                    seat: 0,
                    hostSeat: 0xfe,
                    hostEpoch: 1,
                    phase: "active",
                    sessionToken: "sess-d1",
                    features: ["binary1", "gzip1", "batch1", "deflate1"],
                    roster: [{ seat: 0, connected: true, canHost: false }],
                  }),
                });
              }, 0);
            }
          }
        },
        close(code?: number, reason?: string) {
          fakeWs.readyState = 3;
          sock.closed = { code, reason };
          setTimeout(() => sock.emit("close", { code: code ?? 1000, reason: reason ?? "" }), 0);
        },
      };
      setTimeout(() => sock.emit("open"), 0);
      return fakeWs as unknown as WebSocket;
    },
  });

  try {
    const joinMsg = JSON.parse(sockets[0].sent[0]);
    assert.ok(joinMsg.features.includes("batch1"));
    assert.ok(joinMsg.features.includes("deflate1"));

    const states: Array<{ shared?: Record<string, unknown>; seat?: Record<string, unknown> }> = [];
    const raws: Uint8Array[] = [];
    const errors: Error[] = [];
    room.onState((s) => states.push({ shared: s.sharedState, seat: s.seatState }));
    room.onRaw((ev) => raws.push(ev.data));
    room.onError((err) => errors.push(err));

    const encodeBatch = (frames: Uint8Array[]) => {
      let total = 2;
      for (const f of frames) total += 4 + f.byteLength;
      const out = new Uint8Array(total);
      const dv = new DataView(out.buffer);
      dv.setUint16(0, frames.length, true);
      let off = 2;
      for (const f of frames) {
        dv.setUint32(off, f.byteLength, true);
        off += 4;
        out.set(f, off);
        off += f.byteLength;
      }
      return out;
    };

    let srvHist: Buffer = Buffer.alloc(0);
    const sendDeflatedBatch = (sockIdx: number, seq: number, frames: Uint8Array[]) => {
      const batchFrame = encodeMultiplayerFrame({
        type: MultiplayerMessageType.batch,
        flags: 0,
        targetSeat: NO_TARGET_SEAT,
        hostEpoch: 1,
        sequence: 0,
        stateRevision: seq,
        payload: encodeBatch(frames),
      });
      const comp = deflateRawSync(batchFrame, {
        level: 1,
        windowBits: 14,
        ...(srvHist.byteLength > 0 ? { dictionary: srvHist } : {}),
      });
      srvHist = Buffer.from(appendDeflateHistory(srvHist, batchFrame));
      const outer = encodeDeflateStreamFrame(seq, new Uint8Array(comp));
      assert.equal(outer.byteLength, DEFLATE_STREAM_HEADER_BYTES + comp.byteLength);
      assert.equal(outer[2], MULTIPLAYER_WIRE_SHORT_VERSION);
      sockets[sockIdx].emit("message", {
        data: outer.buffer.slice(outer.byteOffset, outer.byteOffset + outer.byteLength),
      });
    };

    for (let seq = 1; seq <= 2; seq++) {
      const f1 = encodeMultiplayerFrame({
        type: MultiplayerMessageType.sharedState,
        flags: 0,
        targetSeat: NO_TARGET_SEAT,
        hostEpoch: 1,
        sequence: seq,
        stateRevision: seq,
        payload: Buffer.from(JSON.stringify({ tick: seq, actors: Array.from({ length: 12 }, (_, i) => [i, i * 10 + seq]) }), "utf8"),
      });
      const f2 = encodeMultiplayerFrame({
        type: MultiplayerMessageType.seatState,
        flags: 0,
        targetSeat: 0,
        hostEpoch: 1,
        sequence: seq,
        stateRevision: seq,
        payload: Buffer.from(JSON.stringify({ hp: 100 - seq }), "utf8"),
      });
      const f3 = encodeMultiplayerFrame({
        type: MultiplayerMessageType.gameEvent,
        flags: RAW_BINARY_FLAG | VOLATILE_FLAG,
        targetSeat: NO_TARGET_SEAT,
        hostEpoch: 1,
        sequence: seq,
        stateRevision: seq,
        payload: new Uint8Array([seq, 0xaa, 0xbb]),
      });
      sendDeflatedBatch(0, seq, [f1, f2, f3]);
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(errors.length, 0);
    assert.equal(raws.length, 2);
    assert.equal(raws[1][0], 2);
    assert.equal(states[states.length - 1].shared?.tick, 2);
    assert.equal(states[states.length - 1].seat?.hp, 98);

    const badOuter = encodeDeflateStreamFrame(99, new Uint8Array([1, 2, 3]));
    sockets[0].emit("message", {
      data: badOuter.buffer.slice(badOuter.byteOffset, badOuter.byteOffset + badOuter.byteLength),
    });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(sockets[0].closed?.code, 4008);
    assert.equal(sockets[0].closed?.reason, "deflate_desync");
    assert.equal(sockets.length, 2, "expected automatic resume onto a fresh socket");

    srvHist = Buffer.alloc(0);
    sendDeflatedBatch(1, 1, [
      encodeMultiplayerFrame({
        type: MultiplayerMessageType.sharedState,
        flags: 0,
        targetSeat: NO_TARGET_SEAT,
        hostEpoch: 1,
        sequence: 10,
        stateRevision: 10,
        payload: Buffer.from(JSON.stringify({ tick: 10, recovered: true }), "utf8"),
      }),
    ]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(states[states.length - 1].shared?.tick, 10);
    assert.equal(states[states.length - 1].shared?.recovered, true);
  } finally {
    room.disconnect({ reconnect: false });
  }
});

test("encodeDeflateStreamFrame 6-byte header round-trips u16le wraparound cleanly", () => {
  for (const seq of [1, 255, 65535, 65536, 65537]) {
    const encoded = encodeDeflateStreamFrame(seq, new Uint8Array([0xde, 0xad, 0xbe]));
    assert.equal(encoded.byteLength, DEFLATE_STREAM_HEADER_BYTES + 3);
    const decoded = decodeMultiplayerFrame(encoded);
    assert.equal(decoded.type, MultiplayerMessageType.deflateStream);
    assert.equal(decoded.sequence, seq & 0xffff);
    assert.deepEqual([...decoded.payload], [0xde, 0xad, 0xbe]);
  }
});

test("MultiplayerRoom decodes sdelta1 kt1/delta1 seatState and auto-resyncs on revision mismatch", async () => {
  type Listener = (event: { data?: unknown }) => void;
  const sent: string[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const emit = (type: string, ev: { data?: unknown } = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  const room = await connectRoom("ws://relay.test/room", "ticket-sd1", defineJsonRoomProtocol({ id: "sd1-test", version: 1 }), {
    connectRetries: 0,
    reconnect: false,
    socketFactory: () => {
      const fakeWs = {
        readyState: 1,
        binaryType: "arraybuffer",
        addEventListener(type: string, fn: Listener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        send(data: string | Uint8Array) {
          if (typeof data === "string") {
            sent.push(data);
            const parsed = JSON.parse(data);
            if (parsed.type === "join") {
              setTimeout(() => {
                emit("message", {
                  data: JSON.stringify({
                    type: "welcome",
                    roomId: "r-sd1",
                    seat: 0,
                    hostSeat: 0xfe,
                    hostEpoch: 1,
                    phase: "active",
                    sessionToken: "sess-sd1",
                    features: ["kt1", "delta1", "sdelta1"],
                    roster: [{ seat: 0, connected: true, canHost: false }],
                  }),
                });
              }, 0);
            }
          }
        },
        close() {
          fakeWs.readyState = 3;
        },
      };
      setTimeout(() => emit("open"), 0);
      return fakeWs as unknown as WebSocket;
    },
  });

  try {
    const joinMsg = JSON.parse(sent[0]);
    assert.ok(joinMsg.features.includes("sdelta1"));

    const seatSnapshots: Array<Record<string, unknown> | undefined> = [];
    room.onState((s) => seatSnapshots.push(s.seatState));

    // Seed key table: 0="hp", 1="ammo", 2="perks"
    emit("message", {
      data: JSON.stringify({ type: "key_table", reset: true, keys: ["hp", "ammo", "perks"] }),
    });

    // Full kt1 seatState: fixmap(3): key0(hp)->100 (0x64), key1(ammo)->30 (0x1e), key2(perks)->fixarray(2)[1, 2]
    const fullSeatPayload = new Uint8Array([0x83, 0x00, 0x64, 0x01, 0x1e, 0x02, 0x92, 0x01, 0x02]);
    const fullFrame = encodeMultiplayerFrame({
      type: MultiplayerMessageType.seatState,
      flags: KEYTABLE_STATE_FLAG,
      targetSeat: 0,
      hostEpoch: 1,
      sequence: 1,
      stateRevision: 1,
      payload: fullSeatPayload,
    });
    emit("message", { data: fullFrame.buffer.slice(fullFrame.byteOffset, fullFrame.byteOffset + fullFrame.byteLength) });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seatSnapshots.length, 1);
    assert.deepEqual(seatSnapshots[0], { hp: 100, ammo: 30, perks: [1, 2] });

    // Delta kt1 seatState (baseRev=1 -> rev=2): fixmap(1): key1(ammo)->29 (0x1d)
    const deltaSeatPayload = new Uint8Array([0x81, 0x01, 0x1d]);
    const deltaFrame = encodeMultiplayerFrame({
      type: MultiplayerMessageType.seatState,
      flags: KEYTABLE_STATE_FLAG | DELTA_STATE_FLAG,
      targetSeat: 0,
      hostEpoch: 1,
      sequence: 1,
      stateRevision: 2,
      payload: deltaSeatPayload,
    });
    emit("message", { data: deltaFrame.buffer.slice(deltaFrame.byteOffset, deltaFrame.byteOffset + deltaFrame.byteLength) });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seatSnapshots.length, 2);
    assert.deepEqual(seatSnapshots[1], { hp: 100, ammo: 29, perks: [1, 2] });

    // Stale/gapped delta (baseRev=99 !== 2) must be ignored and trigger { type: "resync" }
    sent.length = 0;
    const staleDelta = encodeMultiplayerFrame({
      type: MultiplayerMessageType.seatState,
      flags: KEYTABLE_STATE_FLAG | DELTA_STATE_FLAG,
      targetSeat: 0,
      hostEpoch: 1,
      sequence: 99,
      stateRevision: 100,
      payload: deltaSeatPayload,
    });
    emit("message", { data: staleDelta.buffer.slice(staleDelta.byteOffset, staleDelta.byteOffset + staleDelta.byteLength) });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seatSnapshots.length, 2, "stale seatState delta must not corrupt seatState");
    assert.ok(
      sent.some((v) => JSON.parse(v).type === "resync"),
      "client must send resync on seatState delta baseRevision mismatch",
    );

    // Resync reply with full kt1 seatState (rev=10) recovers cleanly
    const resyncFull = encodeMultiplayerFrame({
      type: MultiplayerMessageType.seatState,
      flags: KEYTABLE_STATE_FLAG,
      targetSeat: 0,
      hostEpoch: 1,
      sequence: 10,
      stateRevision: 10,
      payload: new Uint8Array([0x83, 0x00, 0x50, 0x01, 0x0f, 0x02, 0x92, 0x01, 0x02]),
    });
    emit("message", { data: resyncFull.buffer.slice(resyncFull.byteOffset, resyncFull.byteOffset + resyncFull.byteLength) });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seatSnapshots.length, 3);
    assert.deepEqual(seatSnapshots[2], { hp: 80, ammo: 15, perks: [1, 2] });
  } finally {
    room.disconnect({ reconnect: false });
  }
});
