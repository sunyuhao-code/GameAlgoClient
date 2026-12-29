import { decodeUtf8 } from "../../rest-api/src/utf8.ts";

const MAX_CODEC_DEPTH = 32;

const TAG_NULL = 0xc0;
const TAG_DELTA_DELETE = 0xc1;
const TAG_FALSE = 0xc2;
const TAG_TRUE = 0xc3;
const TAG_SCALED10_I16 = 0xc4;
const TAG_DELTA_SPARSE_ARRAY = 0xc5;
const TAG_FLOAT64 = 0xcb;
const TAG_UINT8 = 0xcc;
const TAG_UINT16 = 0xcd;
const TAG_UINT32 = 0xce;
const TAG_INT8 = 0xd0;
const TAG_INT16 = 0xd1;
const TAG_INT32 = 0xd2;
const TAG_STR8 = 0xd9;
const TAG_STR16 = 0xda;
const TAG_STR32 = 0xdb;
const TAG_ARRAY16 = 0xdc;
const TAG_ARRAY32 = 0xdd;
const TAG_MAP16 = 0xde;
const TAG_MAP32 = 0xdf;

const KEY_INLINE_U8 = 0xfe;

const STATE_DELETE_SENTINEL = Symbol("state_delete_sentinel");

export type StateSparseArrayPatch = {
  readonly __sparseArrayPatch: true;
  readonly entries: ReadonlyArray<readonly [number, unknown]>;
};

// Uses portable decodeUtf8 so mini-game runtimes without global TextDecoder can load safely.

function isSparseArrayPatch(value: unknown): value is StateSparseArrayPatch {
  return (
    typeof value === "object"
    && value !== null
    && (value as { __sparseArrayPatch?: unknown }).__sparseArrayPatch === true
    && Array.isArray((value as { entries?: unknown }).entries)
  );
}

function setOwnProperty(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isSparseArrayPatch(value);
}

function clonePlainValue(value: unknown, depth: number): unknown {
  if (depth > MAX_CODEC_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => clonePlainValue(item, depth + 1));
  const src = value as Record<string, unknown>;
  const dst: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (src[key] !== undefined) setOwnProperty(dst, key, clonePlainValue(src[key], depth + 1));
  }
  return dst;
}

export function applyStatePatch(prev: unknown, patch: unknown, depth = 0): unknown {
  if (depth > MAX_CODEC_DEPTH) return patch;
  if (patch === STATE_DELETE_SENTINEL) return undefined;
  if (patch === null || typeof patch !== "object") return patch;
  if (Array.isArray(patch)) {
    return patch.map((item) => clonePlainValue(item, depth + 1));
  }
  if (isSparseArrayPatch(patch)) {
    if (!Array.isArray(prev)) throw new Error("invalid_sparse_array_patch");
    const out = prev.slice();
    for (const [idx, itemPatch] of patch.entries) {
      if (idx < 0 || idx >= out.length) throw new Error("sparse_array_index_out_of_bounds");
      out[idx] = applyStatePatch(prev[idx], itemPatch, depth + 1);
    }
    return out;
  }
  const patchObj = patch as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (isPlainObject(prev)) {
    for (const key of Object.keys(prev)) {
      setOwnProperty(out, key, prev[key]);
    }
  }
  for (const key of Object.keys(patchObj)) {
    const val = patchObj[key];
    if (val === STATE_DELETE_SENTINEL) {
      delete out[key];
    } else {
      const existing = hasOwn(out, key) ? out[key] : undefined;
      setOwnProperty(out, key, applyStatePatch(existing, val, depth + 1));
    }
  }
  return out;
}

export function decodeKeyTableValue(data: Uint8Array, keyTable: readonly string[]): unknown {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const end = data.byteLength;
  let pos = 0;

  const need = (n: number) => {
    if (n < 0 || pos + n > end) throw new Error("invalid_keytable_payload");
  };
  const readU8 = () => { need(1); return data[pos++]!; };
  const readU16 = () => { need(2); const v = view.getUint16(pos, false); pos += 2; return v; };
  const readU32 = () => { need(4); const v = view.getUint32(pos, false); pos += 4; return v; };
  const readI8 = () => { need(1); const v = view.getInt8(pos); pos += 1; return v; };
  const readI16 = () => { need(2); const v = view.getInt16(pos, false); pos += 2; return v; };
  const readI32 = () => { need(4); const v = view.getInt32(pos, false); pos += 4; return v; };
  const readF64 = () => { need(8); const v = view.getFloat64(pos, false); pos += 8; return v; };
  const readStr = (len: number) => {
    need(len);
    const s = decodeUtf8(data.subarray(pos, pos + len), true);
    pos += len;
    return s;
  };
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const b = readU8();
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new Error("invalid_keytable_varint");
  };

  const readKey = (): string => {
    const id = readU8();
    if (id < KEY_INLINE_U8) {
      if (id >= keyTable.length) throw new Error("key_table_out_of_sync");
      return keyTable[id]!;
    }
    if (id === KEY_INLINE_U8) return readStr(readU8());
    return readStr(readU16());
  };

  const readVal = (depth: number): unknown => {
    if (depth > MAX_CODEC_DEPTH) throw new Error("state_max_depth_exceeded");
    const tag = readU8();
    if (tag <= 0x7f) return tag;
    if (tag >= 0xe0) return tag - 256;
    if ((tag & 0xe0) === 0xa0) return readStr(tag & 0x1f);
    if ((tag & 0xf0) === 0x90) {
      const len = tag & 0x0f;
      const arr = new Array<unknown>(len);
      for (let i = 0; i < len; i += 1) arr[i] = readVal(depth + 1);
      return arr;
    }
    if ((tag & 0xf0) === 0x80) {
      const len = tag & 0x0f;
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < len; i += 1) {
        const k = readKey();
        setOwnProperty(obj, k, readVal(depth + 1));
      }
      return obj;
    }
    switch (tag) {
      case TAG_NULL: return null;
      case TAG_DELTA_DELETE: return STATE_DELETE_SENTINEL;
      case TAG_FALSE: return false;
      case TAG_TRUE: return true;
      case TAG_SCALED10_I16: return readI16() / 10;
      case TAG_DELTA_SPARSE_ARRAY: {
        const count = readVarint();
        const entries: Array<readonly [number, unknown]> = new Array(count);
        for (let i = 0; i < count; i += 1) {
          const idx = readVarint();
          entries[i] = [idx, readVal(depth + 1)];
        }
        return { __sparseArrayPatch: true, entries } satisfies StateSparseArrayPatch;
      }
      case TAG_FLOAT64: return readF64();
      case TAG_UINT8: return readU8();
      case TAG_UINT16: return readU16();
      case TAG_UINT32: return readU32();
      case TAG_INT8: return readI8();
      case TAG_INT16: return readI16();
      case TAG_INT32: return readI32();
      case TAG_STR8: return readStr(readU8());
      case TAG_STR16: return readStr(readU16());
      case TAG_STR32: return readStr(readU32());
      case TAG_ARRAY16: {
        const len = readU16();
        const arr = new Array<unknown>(len);
        for (let i = 0; i < len; i += 1) arr[i] = readVal(depth + 1);
        return arr;
      }
      case TAG_ARRAY32: {
        const len = readU32();
        const arr = new Array<unknown>(len);
        for (let i = 0; i < len; i += 1) arr[i] = readVal(depth + 1);
        return arr;
      }
      case TAG_MAP16: {
        const len = readU16();
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < len; i += 1) {
          const k = readKey();
          setOwnProperty(obj, k, readVal(depth + 1));
        }
        return obj;
      }
      case TAG_MAP32: {
        const len = readU32();
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < len; i += 1) {
          const k = readKey();
          setOwnProperty(obj, k, readVal(depth + 1));
        }
        return obj;
      }
      default:
        throw new Error(`unsupported_keytable_tag_${tag}`);
    }
  };

  return readVal(0);
}
