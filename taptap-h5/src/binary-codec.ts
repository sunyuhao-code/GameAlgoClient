import { decodeUtf8, encodeUtf8 } from "../../rest-api/src/utf8.ts";

/**
 * Lightweight zero-dependency binary writer for compact multiplayer frames (`sendRaw` / L3 `rawEvents`).
 * Supports fixed-width primitives, unsigned varint, and quantized 16-bit floats (`q16`) for coordinates/angles.
 */
export class BinaryWriter {
  private buf: Uint8Array<ArrayBuffer>;
  private view: DataView;
  private offset = 0;

  constructor(initialCapacity = 128) {
    const cap = Math.max(16, Math.floor(initialCapacity));
    this.buf = new Uint8Array(new ArrayBuffer(cap));
    this.view = new DataView(this.buf.buffer);
  }

  get byteLength(): number {
    return this.offset;
  }

  reset(): this {
    this.offset = 0;
    return this;
  }

  private ensure(extra: number): void {
    const needed = this.offset + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(new ArrayBuffer(nextCap));
    grown.set(this.buf.subarray(0, this.offset));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): this {
    this.ensure(1);
    this.buf[this.offset++] = v & 0xff;
    return this;
  }

  i8(v: number): this {
    this.ensure(1);
    this.view.setInt8(this.offset++, v);
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.offset, v, true);
    this.offset += 2;
    return this;
  }

  i16(v: number): this {
    this.ensure(2);
    this.view.setInt16(this.offset, v, true);
    this.offset += 2;
    return this;
  }

  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.offset, v | 0, true);
    this.offset += 4;
    return this;
  }

  f32(v: number): this {
    this.ensure(4);
    this.view.setFloat32(this.offset, v, true);
    this.offset += 4;
    return this;
  }

  /** Write a quantized signed 16-bit fixed-point value (`round(v * scale)`, clamped to [-32768, 32767]). */
  q16(v: number, scale = 16): this {
    const scaled = Math.round(v * scale);
    const clamped = scaled < -32768 ? -32768 : (scaled > 32767 ? 32767 : scaled);
    return this.i16(clamped);
  }

  /** Unsigned LEB128 varint (1..5 bytes for uint32). */
  varint(v: number): this {
    let n = v >>> 0;
    this.ensure(5);
    while (n >= 0x80) {
      this.buf[this.offset++] = (n & 0x7f) | 0x80;
      n >>>= 7;
    }
    this.buf[this.offset++] = n;
    return this;
  }

  bytes(data: Uint8Array): this {
    this.varint(data.byteLength);
    this.ensure(data.byteLength);
    this.buf.set(data, this.offset);
    this.offset += data.byteLength;
    return this;
  }

  rawBytes(data: Uint8Array): this {
    this.ensure(data.byteLength);
    this.buf.set(data, this.offset);
    this.offset += data.byteLength;
    return this;
  }

  utf8(text: string): this {
    return this.bytes(encodeUtf8(text));
  }

  /** Returns a freshly sliced Uint8Array copy safe to send or retain across writer reuse. */
  finish(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(this.offset));
    out.set(this.buf.subarray(0, this.offset));
    return out;
  }
}

/** Companion cursor reader for frames encoded by `BinaryWriter`. */
export class BinaryReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(data: Uint8Array | ArrayBuffer) {
    this.buf = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  get remaining(): number {
    return this.buf.byteLength - this.offset;
  }

  get position(): number {
    return this.offset;
  }

  private assertAvailable(n: number): void {
    if (this.offset + n > this.buf.byteLength) {
      throw new RangeError("binary_reader_eof");
    }
  }

  u8(): number {
    this.assertAvailable(1);
    return this.buf[this.offset++];
  }

  i8(): number {
    this.assertAvailable(1);
    return this.view.getInt8(this.offset++);
  }

  u16(): number {
    this.assertAvailable(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.assertAvailable(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.assertAvailable(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.assertAvailable(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f32(): number {
    this.assertAvailable(4);
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  q16(scale = 16): number {
    return this.i16() / scale;
  }

  varint(): number {
    let result = 0;
    let shift = 0;
    while (shift < 35) {
      const b = this.u8();
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new RangeError("binary_reader_varint_overflow");
  }

  bytes(): Uint8Array {
    const len = this.varint();
    this.assertAvailable(len);
    const slice = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  rawBytes(len: number): Uint8Array {
    this.assertAvailable(len);
    const slice = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  utf8(): string {
    return decodeUtf8(this.bytes());
  }
}
