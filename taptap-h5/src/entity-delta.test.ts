import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { defineEntityDeltaCodec, ENTITY_DELTA_MAGIC } from "./entity-delta.ts";

test("EntityDeltaCodec action-horde pattern: static fields only on spawn, epsilon dead-reckoning without drift, idle skip, and snapshot reconciliation", () => {
  type Mob = {
    preset: number;
    maxHp: number;
    x: number;
    z: number;
    yaw: number;
    hp: number;
    state: number;
  };

  const codec = defineEntityDeltaCodec<Mob>({
    tag: 1,
    idType: "u16",
    fields: [
      { name: "preset", type: "u8", static: true },
      { name: "maxHp", type: "u8", static: true },
      { name: "x", type: { kind: "q16", scale: 16 }, epsilon: 0.125 },
      { name: "z", type: { kind: "q16", scale: 16 }, epsilon: 0.125 },
      { name: "yaw", type: "u8" },
      { name: "hp", type: "u8" },
      { name: "state", type: "u8" },
    ],
  });

  const tracker = codec.createTracker();
  const serverWorld = new Map<number, Mob>([
    [1, { preset: 3, maxHp: 100, x: 10, z: -5, yaw: 64, hp: 100, state: 0 }],
    [2, { preset: 5, maxHp: 150, x: 20, z: 12, yaw: 128, hp: 150, state: 3 }],
  ]);
  const clientWorld = new Map<number, Mob>();

  // Tick 1: initial spawns (both entities sent in full including static fields)
  const pkt1 = tracker.diff(1, serverWorld)!;
  assert.ok(pkt1 instanceof Uint8Array);
  assert.equal(pkt1[0], ENTITY_DELTA_MAGIC);
  assert.equal(codec.isPacket(pkt1), true);
  assert.deepEqual(codec.peek(pkt1), { tag: 1, kind: "delta", tick: 1 });
  const r1 = codec.apply(pkt1, clientWorld);
  assert.deepEqual(r1.spawned, [1, 2]);
  assert.equal(clientWorld.get(1)?.preset, 3);
  assert.equal(clientWorld.get(2)?.maxHp, 150);

  // Tick 2: sub-epsilon movement on mob 1 (0.0625 < 0.125) and idle mob 2 -> returns null (0 bytes!)
  serverWorld.get(1)!.x = 10.0625;
  assert.equal(tracker.diff(2, serverWorld), null, "sub-epsilon drift must emit zero bytes");

  // Tick 3: cumulative movement crosses epsilon (10.125 - 10.0 >= 0.125) + static field mutated locally must NOT re-emit
  serverWorld.get(1)!.x = 10.125;
  serverWorld.get(1)!.preset = 99; // static field ignored on update
  const pkt3 = tracker.diff(3, serverWorld)!;
  assert.ok(pkt3.byteLength <= 14, `single-field delta must be tiny (got ${pkt3.byteLength}B)`);
  const dec3 = codec.decode(pkt3);
  assert.equal(dec3.updated.length, 1);
  assert.deepEqual(Object.keys(dec3.updated[0].patch), ["x"]);
  codec.apply(pkt3, clientWorld);
  assert.equal(clientWorld.get(1)?.x, 10.125);
  assert.equal(clientWorld.get(1)?.preset, 3, "static field must remain unchanged on delta update");

  // Tick 4: mob 2 despawns (removed) + mob 3 spawns
  serverWorld.delete(2);
  serverWorld.set(3, { preset: 7, maxHp: 80, x: -3.5, z: 4.25, yaw: 12, hp: 80, state: 1 });
  const pkt4 = tracker.diff(4, serverWorld)!;
  const r4 = codec.apply(pkt4, clientWorld);
  assert.deepEqual(r4.spawned, [3]);
  assert.deepEqual(r4.removed, [2]);
  assert.equal(clientWorld.has(2), false);
  assert.equal(clientWorld.get(3)?.x, -3.5);

  // Periodic safety snapshot reconciles ghost entities left on client
  clientWorld.set(999, { preset: 1, maxHp: 50, x: 0, z: 0, yaw: 0, hp: 10, state: 0 });
  const snap = tracker.diff(20, serverWorld, { forceSnapshot: true })!;
  assert.equal(codec.peek(snap)?.kind, "snapshot");
  const rSnap = codec.apply(snap, clientWorld);
  assert.deepEqual(rSnap.removed, [999]);
  assert.equal(clientWorld.size, 2);
});

test("EntityDeltaCodec RTS 900-army pattern: explicit encodeSnapshot / encodeDelta achieves ~10B/spawn, 5B/clash, 2B/arrive", () => {
  type March = {
    faction: number;
    from: number;
    to: number;
    startTick: number;
    durTicks: number;
    troops: number;
  };

  const marchCodec = defineEntityDeltaCodec<March>({
    tag: 2,
    idType: "u16",
    fields: [
      { name: "faction", type: "u8", static: true },
      { name: "from", type: "u8", static: true },
      { name: "to", type: "u8", static: true },
      { name: "startTick", type: "varint", static: true },
      { name: "durTicks", type: "u8", static: true },
      { name: "troops", type: "u16" },
    ],
  });

  // Full 900-army snapshot fits easily in ~9.5 KB (< 32 KiB rawEvent cap)
  const all900 = new Map<number, March>();
  for (let i = 1; i <= 900; i += 1) {
    all900.set(i, {
      faction: i % 16,
      from: i % 100,
      to: (i * 7) % 100,
      startTick: 1200 + (i % 40),
      durTicks: 30 + (i % 30),
      troops: 10 + (i % 90),
    });
  }
  const snap = marchCodec.encodeSnapshot(1250, all900);
  assert.ok(snap.byteLength < 10 * 1024, `900-army snapshot must stay under 10 KB (got ${snap.byteLength}B)`);

  const clientMarches = new Map<number, March>();
  const applied = marchCodec.apply(snap, clientMarches);
  assert.equal(applied.spawned.length, 900);
  assert.equal(clientMarches.size, 900);
  assert.deepEqual(clientMarches.get(42), all900.get(42));

  // Realistic 100ms tick delta: 20 spawned, 8 mid-road clash updates, 20 arrived
  const spawned: Array<March & { id: number }> = [];
  for (let i = 0; i < 20; i += 1) {
    spawned.push({ id: 901 + i, faction: i % 8, from: i, to: i + 1, startTick: 1251, durTicks: 40, troops: 35 });
  }
  const updated = Array.from({ length: 8 }, (_, i) => ({ id: 100 + i, patch: { troops: 12 + i } }));
  const removed = Array.from({ length: 20 }, (_, i) => 1 + i);

  const delta = marchCodec.encodeDelta(1251, { spawned, updated, removed });
  assert.ok(delta.byteLength < 320, `20 spawn + 8 clash + 20 arrive must be < 320B raw (got ${delta.byteLength}B)`);
  const comp = deflateRawSync(delta, { level: 1, windowBits: 14 });
  assert.ok(comp.byteLength < 260, `compressed tick delta must be < 260B (got ${comp.byteLength}B)`);

  const res = marchCodec.apply(delta, clientMarches);
  assert.equal(res.spawned.length, 20);
  assert.equal(res.updated.length, 8);
  assert.equal(res.removed.length, 20);
  assert.equal(clientMarches.size, 900);
  assert.equal(clientMarches.get(100)?.troops, 12);
  assert.equal(clientMarches.has(1), false);
  assert.equal(clientMarches.get(920)?.from, 19);
});

test("EntityDeltaCodec supports all primitive types, tag multiplexing, and rejects invalid/corrupted frames", () => {
  type FullEntity = {
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
    g: number;
    h: number;
    ok: boolean;
    label: string;
  };
  const codecA = defineEntityDeltaCodec<FullEntity>({
    tag: 7,
    idType: "u32",
    fields: [
      { name: "a", type: "u8" },
      { name: "b", type: "i8" },
      { name: "c", type: "u16" },
      { name: "d", type: "i16" },
      { name: "e", type: "u32" },
      { name: "f", type: "i32" },
      { name: "g", type: "f32" },
      { name: "h", type: "varint" },
      { name: "ok", type: "bool" },
      { name: "label", type: "utf8" },
    ],
  });
  const codecB = defineEntityDeltaCodec<{ v: number }>({
    tag: 8,
    idType: "varint",
    fields: [{ name: "v", type: "u8" }],
  });

  const sample: FullEntity & { id: number } = {
    id: 0x12345678,
    a: 255,
    b: -42,
    c: 65000,
    d: -12345,
    e: 3_000_000_000,
    f: -987_654_321,
    g: 1.5,
    h: 54321,
    ok: true,
    label: "先锋营",
  };
  const buf = codecA.encodeSnapshot(99, [sample]);
  assert.equal(codecA.isPacket(buf), true);
  assert.equal(codecB.isPacket(buf), false);
  assert.equal(codecB.peek(buf), null);
  assert.throws(() => codecB.decode(buf), /entity_delta_tag_mismatch/);
  assert.throws(() => codecA.decode(new Uint8Array([0x00, 7, 1, 0])), /entity_delta_invalid_magic/);
  assert.throws(() => codecA.decode(new Uint8Array([...buf, 0x00])), /entity_delta_trailing_bytes/);

  const map = new Map<number, FullEntity>();
  codecA.apply(buf, map);
  const restored = map.get(0x12345678)!;
  assert.equal(restored.a, 255);
  assert.equal(restored.b, -42);
  assert.equal(restored.c, 65000);
  assert.equal(restored.d, -12345);
  assert.equal(restored.e, 3_000_000_000);
  assert.equal(restored.f, -987_654_321);
  assert.equal(restored.g, 1.5);
  assert.equal(restored.h, 54321);
  assert.equal(restored.ok, true);
  assert.equal(restored.label, "先锋营");
});
