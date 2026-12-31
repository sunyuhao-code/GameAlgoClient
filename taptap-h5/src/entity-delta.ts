import { BinaryReader, BinaryWriter } from "./binary-codec.ts";

export const ENTITY_DELTA_MAGIC = 0xed;
const KIND_SNAPSHOT = 1;
const KIND_DELTA = 2;

export type EntityFieldType =
  | "u8"
  | "i8"
  | "u16"
  | "i16"
  | "u32"
  | "i32"
  | "f32"
  | "varint"
  | "bool"
  | "utf8"
  | { readonly kind: "q16"; readonly scale?: number };

export interface EntityFieldSpec<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: keyof T & string;
  readonly type: EntityFieldType;
  /** Minimum numeric delta required before emitting a dirty update (prevents sub-pixel jitter). */
  readonly epsilon?: number;
  /** When true, only transmitted on spawn / full snapshot (e.g. preset, maxHp, route endpoints). */
  readonly static?: boolean;
}

export interface EntityDeltaCodecOptions<T extends Record<string, unknown>> {
  /** 1-byte packet discriminator (0..255, default 1) so multiple codecs can share `room.onRaw`. */
  readonly tag?: number;
  /** Wire encoding for entity IDs (default "u16": 2 bytes, 0..65535). */
  readonly idType?: "u16" | "u32" | "varint";
  /** Ordered schema fields (at most 30 non-static fields so the change bitmask fits in a safe int32). */
  readonly fields: readonly EntityFieldSpec<T>[];
}

export type EntityCollection<T extends Record<string, unknown>> =
  | ReadonlyMap<number, T>
  | readonly (T & { readonly id: number })[];

export interface EntityDeltaEncodeInput<T extends Record<string, unknown>> {
  readonly spawned?: EntityCollection<T>;
  readonly updated?: readonly { readonly id: number; readonly patch: Partial<T> }[];
  readonly removed?: readonly number[];
}

export interface EntityDeltaPacket<T extends Record<string, unknown>> {
  readonly tag: number;
  readonly kind: "snapshot" | "delta";
  readonly tick: number;
  readonly spawned: Array<{ id: number; data: T }>;
  readonly updated: Array<{ id: number; patch: Partial<T> }>;
  readonly removed: number[];
}

export interface EntityDeltaPeek {
  readonly tag: number;
  readonly kind: "snapshot" | "delta";
  readonly tick: number;
}

export interface EntityDeltaApplyResult {
  readonly kind: "snapshot" | "delta";
  readonly tick: number;
  readonly spawned: number[];
  readonly updated: number[];
  readonly removed: number[];
}

export interface EntityDeltaTracker<T extends Record<string, unknown>> {
  /**
   * Diffs `current` against the last emitted quantized baseline.
   * Returns `null` when nothing spawned, changed beyond `epsilon`, or disappeared.
   * Pass `{ forceSnapshot: true }` for periodic safety refreshes (e.g. every 2s).
   */
  diff(
    tick: number,
    current: EntityCollection<T>,
    options?: { readonly forceSnapshot?: boolean },
  ): Uint8Array<ArrayBuffer> | null;
  /** Resets the baseline to `current` and emits a full reconciliation snapshot. */
  snapshot(tick: number, current: EntityCollection<T>): Uint8Array<ArrayBuffer>;
  /** Clears tracked baseline state. */
  reset(): void;
}

export interface EntityDeltaCodec<T extends Record<string, unknown>> {
  readonly tag: number;
  readonly idType: "u16" | "u32" | "varint";
  readonly fields: readonly EntityFieldSpec<T>[];
  /** Fast header check for multiplexing multiple entity streams on `room.onRaw`. */
  isPacket(bytes: Uint8Array | ArrayBuffer): boolean;
  /** Reads header metadata without decoding payloads, or returns `null` if not a packet for this codec. */
  peek(bytes: Uint8Array | ArrayBuffer): EntityDeltaPeek | null;
  /** Encodes a full entity snapshot (ideal for join, reconnect, or periodic reconciliation). */
  encodeSnapshot(tick: number, entities: EntityCollection<T>): Uint8Array<ArrayBuffer>;
  /** Encodes an explicit delta packet (zero diff overhead when server already tracks added/updated/removed). */
  encodeDelta(tick: number, input: EntityDeltaEncodeInput<T>): Uint8Array<ArrayBuffer>;
  /** Creates a stateful server-side diff tracker that emits field-masked binary patches automatically. */
  createTracker(): EntityDeltaTracker<T>;
  /** Decodes a snapshot or delta packet into structured arrays. */
  decode(bytes: Uint8Array | ArrayBuffer): EntityDeltaPacket<T>;
  /** Applies a snapshot or delta packet directly onto `targetMap` (pruning stale IDs on snapshot). */
  apply(bytes: Uint8Array | ArrayBuffer, targetMap: Map<number, T>): EntityDeltaApplyResult;
}

interface CompiledField<T extends Record<string, unknown>> {
  readonly name: keyof T & string;
  readonly type: EntityFieldType;
  readonly q16Scale: number;
  readonly epsilon: number;
  readonly isStatic: boolean;
  readonly dynamicBit: number;
}

function toBytes(value: Uint8Array | ArrayBuffer): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function clampI16(v: number): number {
  return v < -32768 ? -32768 : (v > 32767 ? 32767 : v);
}

function normalizeValue<T extends Record<string, unknown>>(field: CompiledField<T>, raw: unknown): unknown {
  const t = field.type;
  if (typeof t === "object") {
    const scale = field.q16Scale;
    return clampI16(Math.round((Number(raw) || 0) * scale)) / scale;
  }
  switch (t) {
    case "u8": return (Number(raw) || 0) & 0xff;
    case "i8": return ((Number(raw) || 0) << 24) >> 24;
    case "u16": return (Number(raw) || 0) & 0xffff;
    case "i16": return ((Number(raw) || 0) << 16) >> 16;
    case "u32": return (Number(raw) || 0) >>> 0;
    case "i32": return (Number(raw) || 0) | 0;
    case "f32": return Math.fround(Number(raw) || 0);
    case "varint": return (Number(raw) || 0) >>> 0;
    case "bool": return Boolean(raw);
    case "utf8": return typeof raw === "string" ? raw : String(raw ?? "");
  }
}

function writeField<T extends Record<string, unknown>>(w: BinaryWriter, field: CompiledField<T>, raw: unknown): void {
  const t = field.type;
  if (typeof t === "object") {
    w.q16(Number(raw) || 0, field.q16Scale);
    return;
  }
  switch (t) {
    case "u8": w.u8(Number(raw) || 0); return;
    case "i8": w.i8(Number(raw) || 0); return;
    case "u16": w.u16(Number(raw) || 0); return;
    case "i16": w.i16(Number(raw) || 0); return;
    case "u32": w.u32(Number(raw) || 0); return;
    case "i32": w.i32(Number(raw) || 0); return;
    case "f32": w.f32(Number(raw) || 0); return;
    case "varint": w.varint(Number(raw) || 0); return;
    case "bool": w.u8(raw ? 1 : 0); return;
    case "utf8": w.utf8(typeof raw === "string" ? raw : String(raw ?? "")); return;
  }
}

function readField<T extends Record<string, unknown>>(r: BinaryReader, field: CompiledField<T>): unknown {
  const t = field.type;
  if (typeof t === "object") {
    return r.q16(field.q16Scale);
  }
  switch (t) {
    case "u8": return r.u8();
    case "i8": return r.i8();
    case "u16": return r.u16();
    case "i16": return r.i16();
    case "u32": return r.u32();
    case "i32": return r.i32();
    case "f32": return r.f32();
    case "varint": return r.varint();
    case "bool": return r.u8() !== 0;
    case "utf8": return r.utf8();
  }
}

function isChanged<T extends Record<string, unknown>>(field: CompiledField<T>, prev: unknown, next: unknown): boolean {
  if (field.epsilon > 0 && typeof prev === "number" && typeof next === "number") {
    return Math.abs(next - prev) >= field.epsilon;
  }
  return prev !== next && !(Number.isNaN(prev) && Number.isNaN(next));
}

function writeId(w: BinaryWriter, idType: "u16" | "u32" | "varint", id: number): void {
  if (idType === "u16") w.u16(id);
  else if (idType === "u32") w.u32(id);
  else w.varint(id);
}

function readId(r: BinaryReader, idType: "u16" | "u32" | "varint"): number {
  if (idType === "u16") return r.u16();
  if (idType === "u32") return r.u32();
  return r.varint();
}

function forEachEntity<T extends Record<string, unknown>>(
  collection: EntityCollection<T>,
  fn: (id: number, entity: T) => void,
): void {
  if (Array.isArray(collection)) {
    for (let i = 0; i < collection.length; i += 1) {
      const item = collection[i] as T & { readonly id: number };
      fn(item.id, item);
    }
    return;
  }
  (collection as ReadonlyMap<number, T>).forEach((entity, id) => {
    fn(id, entity);
  });
}

function entityCount<T extends Record<string, unknown>>(collection: EntityCollection<T>): number {
  return Array.isArray(collection) ? collection.length : (collection as ReadonlyMap<number, T>).size;
}

/**
 * Defines a compact, schema-driven binary entity snapshot/delta codec for high-density multiplayer rooms
 * (`sendRaw` / L3 `rawEvents`), pairing naturally with `deflate1` + `batch1`.
 *
 * - `static: true` fields are sent only on spawn / full snapshot (e.g. unit preset, maxHp, march route).
 * - Dynamic fields use a compact varint bitmask so unchanged fields cost 0 bytes.
 * - Optional `epsilon` prevents float/quantization jitter from triggering redundant updates.
 */
export function defineEntityDeltaCodec<T extends Record<string, unknown>>(
  options: EntityDeltaCodecOptions<T>,
): EntityDeltaCodec<T> {
  const tag = options.tag === undefined ? 1 : options.tag;
  if (!Number.isInteger(tag) || tag < 0 || tag > 255) {
    throw new RangeError("entity_delta_invalid_tag");
  }
  const idType = options.idType ?? "u16";
  if (idType !== "u16" && idType !== "u32" && idType !== "varint") {
    throw new RangeError("entity_delta_invalid_id_type");
  }
  if (!Array.isArray(options.fields) || options.fields.length === 0) {
    throw new RangeError("entity_delta_empty_fields");
  }

  const seenNames = new Set<string>();
  const compiled: CompiledField<T>[] = [];
  const dynamicFields: CompiledField<T>[] = [];

  for (let i = 0; i < options.fields.length; i += 1) {
    const spec = options.fields[i];
    if (!spec || typeof spec.name !== "string" || spec.name.length === 0) {
      throw new RangeError("entity_delta_invalid_field_name");
    }
    if (seenNames.has(spec.name)) {
      throw new RangeError(`entity_delta_duplicate_field:${spec.name}`);
    }
    seenNames.add(spec.name);

    let q16Scale = 16;
    if (typeof spec.type === "object") {
      if (!spec.type || spec.type.kind !== "q16") {
        throw new RangeError(`entity_delta_invalid_field_type:${spec.name}`);
      }
      q16Scale = spec.type.scale === undefined ? 16 : spec.type.scale;
      if (!Number.isFinite(q16Scale) || q16Scale <= 0) {
        throw new RangeError(`entity_delta_invalid_q16_scale:${spec.name}`);
      }
    }

    const isStatic = spec.static === true;
    const dynamicBit = isStatic ? -1 : dynamicFields.length;
    if (!isStatic && dynamicBit >= 30) {
      throw new RangeError("entity_delta_too_many_dynamic_fields");
    }
    const cf: CompiledField<T> = {
      name: spec.name,
      type: spec.type,
      q16Scale,
      epsilon: typeof spec.epsilon === "number" && Number.isFinite(spec.epsilon) && spec.epsilon > 0 ? spec.epsilon : 0,
      isStatic,
      dynamicBit,
    };
    compiled.push(cf);
    if (!isStatic) dynamicFields.push(cf);
  }

  const writer = new BinaryWriter(256);

  function writeHeader(kind: number, tick: number): void {
    writer.reset();
    writer.u8(ENTITY_DELTA_MAGIC);
    writer.u8(tag);
    writer.u8(kind);
    writer.varint(tick >>> 0);
  }

  function writeAllFields(entity: T): void {
    for (let i = 0; i < compiled.length; i += 1) {
      const f = compiled[i];
      writeField(writer, f, entity[f.name]);
    }
  }

  function readAllFields(reader: BinaryReader): T {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < compiled.length; i += 1) {
      const f = compiled[i];
      out[f.name] = readField(reader, f);
    }
    return out as T;
  }

  function isPacket(bytes: Uint8Array | ArrayBuffer): boolean {
    const u8 = toBytes(bytes);
    return u8.byteLength >= 4
      && u8[0] === ENTITY_DELTA_MAGIC
      && u8[1] === tag
      && (u8[2] === KIND_SNAPSHOT || u8[2] === KIND_DELTA);
  }

  function peek(bytes: Uint8Array | ArrayBuffer): EntityDeltaPeek | null {
    const u8 = toBytes(bytes);
    if (!isPacket(u8)) return null;
    try {
      const reader = new BinaryReader(u8);
      reader.u8(); // magic
      const pTag = reader.u8();
      const kindByte = reader.u8();
      const tick = reader.varint();
      return {
        tag: pTag,
        kind: kindByte === KIND_SNAPSHOT ? "snapshot" : "delta",
        tick,
      };
    } catch {
      return null;
    }
  }

  function encodeSnapshot(tick: number, entities: EntityCollection<T>): Uint8Array<ArrayBuffer> {
    writeHeader(KIND_SNAPSHOT, tick);
    writer.varint(entityCount(entities));
    forEachEntity(entities, (id, entity) => {
      writeId(writer, idType, id);
      writeAllFields(entity);
    });
    return writer.finish();
  }

  function encodeDelta(tick: number, input: EntityDeltaEncodeInput<T>): Uint8Array<ArrayBuffer> {
    writeHeader(KIND_DELTA, tick);

    if (input.spawned) {
      writer.varint(entityCount(input.spawned));
      forEachEntity(input.spawned, (id, entity) => {
        writeId(writer, idType, id);
        writeAllFields(entity);
      });
    } else {
      writer.varint(0);
    }

    // Pre-filter updated entries with non-zero bitmask
    const preparedUpdates: Array<{ id: number; mask: number; patch: Partial<T> }> = [];
    if (input.updated) {
      for (let i = 0; i < input.updated.length; i += 1) {
        const entry = input.updated[i];
        let mask = 0;
        for (let b = 0; b < dynamicFields.length; b += 1) {
          const f = dynamicFields[b];
          if (Object.prototype.hasOwnProperty.call(entry.patch, f.name) && entry.patch[f.name] !== undefined) {
            mask |= 1 << b;
          }
        }
        if (mask !== 0) {
          preparedUpdates.push({ id: entry.id, mask, patch: entry.patch });
        }
      }
    }
    writer.varint(preparedUpdates.length);
    for (let i = 0; i < preparedUpdates.length; i += 1) {
      const u = preparedUpdates[i];
      writeId(writer, idType, u.id);
      writer.varint(u.mask);
      for (let b = 0; b < dynamicFields.length; b += 1) {
        if ((u.mask & (1 << b)) !== 0) {
          const f = dynamicFields[b];
          writeField(writer, f, u.patch[f.name]);
        }
      }
    }

    const removed = input.removed;
    if (removed && removed.length > 0) {
      writer.varint(removed.length);
      for (let i = 0; i < removed.length; i += 1) {
        writeId(writer, idType, removed[i]);
      }
    } else {
      writer.varint(0);
    }

    return writer.finish();
  }

  function decode(bytes: Uint8Array | ArrayBuffer): EntityDeltaPacket<T> {
    const u8 = toBytes(bytes);
    if (u8.byteLength < 4 || u8[0] !== ENTITY_DELTA_MAGIC) {
      throw new Error("entity_delta_invalid_magic");
    }
    if (u8[1] !== tag) {
      throw new Error(`entity_delta_tag_mismatch:${u8[1]}:${tag}`);
    }
    const reader = new BinaryReader(u8);
    reader.u8(); // magic
    const pTag = reader.u8();
    const kindByte = reader.u8();
    const tick = reader.varint();

    if (kindByte === KIND_SNAPSHOT) {
      const count = reader.varint();
      const spawned: Array<{ id: number; data: T }> = new Array(count);
      for (let i = 0; i < count; i += 1) {
        const id = readId(reader, idType);
        spawned[i] = { id, data: readAllFields(reader) };
      }
      if (reader.remaining !== 0) throw new Error("entity_delta_trailing_bytes");
      return { tag: pTag, kind: "snapshot", tick, spawned, updated: [], removed: [] };
    }

    if (kindByte !== KIND_DELTA) {
      throw new Error(`entity_delta_invalid_kind:${kindByte}`);
    }

    const spawnCount = reader.varint();
    const spawned: Array<{ id: number; data: T }> = new Array(spawnCount);
    for (let i = 0; i < spawnCount; i += 1) {
      const id = readId(reader, idType);
      spawned[i] = { id, data: readAllFields(reader) };
    }

    const updateCount = reader.varint();
    const updated: Array<{ id: number; patch: Partial<T> }> = new Array(updateCount);
    for (let i = 0; i < updateCount; i += 1) {
      const id = readId(reader, idType);
      const mask = reader.varint();
      const patch: Record<string, unknown> = {};
      for (let b = 0; b < dynamicFields.length; b += 1) {
        if ((mask & (1 << b)) !== 0) {
          const f = dynamicFields[b];
          patch[f.name] = readField(reader, f);
        }
      }
      updated[i] = { id, patch: patch as Partial<T> };
    }

    const removeCount = reader.varint();
    const removed: number[] = new Array(removeCount);
    for (let i = 0; i < removeCount; i += 1) {
      removed[i] = readId(reader, idType);
    }

    if (reader.remaining !== 0) throw new Error("entity_delta_trailing_bytes");
    return { tag: pTag, kind: "delta", tick, spawned, updated, removed };
  }

  function apply(bytes: Uint8Array | ArrayBuffer, targetMap: Map<number, T>): EntityDeltaApplyResult {
    const packet = decode(bytes);
    const spawnedIds: number[] = [];
    const updatedIds: number[] = [];
    const removedIds: number[] = [];

    if (packet.kind === "snapshot") {
      const liveIds = new Set<number>();
      for (let i = 0; i < packet.spawned.length; i += 1) {
        const item = packet.spawned[i];
        liveIds.add(item.id);
        if (targetMap.has(item.id)) updatedIds.push(item.id);
        else spawnedIds.push(item.id);
        targetMap.set(item.id, item.data);
      }
      targetMap.forEach((_val, existingId) => {
        if (!liveIds.has(existingId)) {
          targetMap.delete(existingId);
          removedIds.push(existingId);
        }
      });
      return { kind: "snapshot", tick: packet.tick, spawned: spawnedIds, updated: updatedIds, removed: removedIds };
    }

    for (let i = 0; i < packet.spawned.length; i += 1) {
      const item = packet.spawned[i];
      targetMap.set(item.id, item.data);
      spawnedIds.push(item.id);
    }
    for (let i = 0; i < packet.updated.length; i += 1) {
      const item = packet.updated[i];
      const existing = targetMap.get(item.id);
      if (!existing) continue;
      Object.assign(existing, item.patch);
      updatedIds.push(item.id);
    }
    for (let i = 0; i < packet.removed.length; i += 1) {
      const id = packet.removed[i];
      if (targetMap.delete(id)) removedIds.push(id);
    }

    return { kind: "delta", tick: packet.tick, spawned: spawnedIds, updated: updatedIds, removed: removedIds };
  }

  function createTracker(): EntityDeltaTracker<T> {
    // Baseline holds normalized values of ONLY dynamic fields per entity ID.
    const baseline = new Map<number, unknown[]>();

    function recordBaseline(id: number, entity: T): void {
      const vals: unknown[] = new Array(dynamicFields.length);
      for (let b = 0; b < dynamicFields.length; b += 1) {
        const f = dynamicFields[b];
        vals[b] = normalizeValue(f, entity[f.name]);
      }
      baseline.set(id, vals);
    }

    function snapshot(tick: number, current: EntityCollection<T>): Uint8Array<ArrayBuffer> {
      baseline.clear();
      forEachEntity(current, (id, entity) => {
        recordBaseline(id, entity);
      });
      return encodeSnapshot(tick, current);
    }

    function diff(
      tick: number,
      current: EntityCollection<T>,
      diffOptions?: { readonly forceSnapshot?: boolean },
    ): Uint8Array<ArrayBuffer> | null {
      if (diffOptions?.forceSnapshot) {
        return snapshot(tick, current);
      }

      const seen = new Set<number>();
      const spawnedMap = new Map<number, T>();
      const updates: Array<{ id: number; mask: number; values: unknown[] }> = [];

      forEachEntity(current, (id, entity) => {
        seen.add(id);
        const prev = baseline.get(id);
        if (!prev) {
          recordBaseline(id, entity);
          spawnedMap.set(id, entity);
          return;
        }
        let mask = 0;
        let vals: unknown[] | undefined;
        for (let b = 0; b < dynamicFields.length; b += 1) {
          const f = dynamicFields[b];
          const nextNorm = normalizeValue(f, entity[f.name]);
          if (isChanged(f, prev[b], nextNorm)) {
            mask |= 1 << b;
            if (!vals) vals = [];
            vals.push(nextNorm);
            prev[b] = nextNorm;
          }
        }
        if (mask !== 0 && vals) {
          updates.push({ id, mask, values: vals });
        }
      });

      const removed: number[] = [];
      baseline.forEach((_prev, existingId) => {
        if (!seen.has(existingId)) {
          baseline.delete(existingId);
          removed.push(existingId);
        }
      });

      if (spawnedMap.size === 0 && updates.length === 0 && removed.length === 0) {
        return null;
      }

      writeHeader(KIND_DELTA, tick);
      writer.varint(spawnedMap.size);
      spawnedMap.forEach((entity, id) => {
        writeId(writer, idType, id);
        writeAllFields(entity);
      });

      writer.varint(updates.length);
      for (let i = 0; i < updates.length; i += 1) {
        const u = updates[i];
        writeId(writer, idType, u.id);
        writer.varint(u.mask);
        let vi = 0;
        for (let b = 0; b < dynamicFields.length; b += 1) {
          if ((u.mask & (1 << b)) !== 0) {
            writeField(writer, dynamicFields[b], u.values[vi++]);
          }
        }
      }

      writer.varint(removed.length);
      for (let i = 0; i < removed.length; i += 1) {
        writeId(writer, idType, removed[i]);
      }

      return writer.finish();
    }

    return {
      diff,
      snapshot,
      reset() {
        baseline.clear();
      },
    };
  }

  return {
    tag,
    idType,
    fields: options.fields,
    isPacket,
    peek,
    encodeSnapshot,
    encodeDelta,
    createTracker,
    decode,
    apply,
  };
}
