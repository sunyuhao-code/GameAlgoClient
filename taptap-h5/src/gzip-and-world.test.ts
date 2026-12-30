import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { BinaryReader, BinaryWriter } from "./binary-codec.ts";
import { gunzipBytes } from "./gzip-inflate.ts";
import { defineJsonRoomProtocol } from "./multiplayer-protocol.ts";
import {
  COMPRESSED_FLAG,
  encodeMultiplayerFrame,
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
