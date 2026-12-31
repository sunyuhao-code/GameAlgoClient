export const MULTIPLAYER_WIRE_SHORT_VERSION = 2;
export const MULTIPLAYER_FRAME_HEADER_BYTES = 20;
export const DEFLATE_STREAM_HEADER_BYTES = 6;
export const NO_TARGET_SEAT = 0xff;
export const SERVER_HOST_SEAT = 0xfe;

export const MultiplayerMessageType = {
  roomInit: 1,
  sharedState: 2,
  seatState: 3,
  hostState: 4,
  inputBatch: 5,
  gameEvent: 6,
  hostRecovery: 7,
  inputAck: 8,
  presence: 9,
  chunkFull: 10,
  chunkDelta: 11,
  chunkEvict: 12,
  batch: 13,
  deflateStream: 14,
} as const;

export const DEFLATE_STREAM_WINDOW_BYTES = 16 * 1024;
export const BATCH_FRAME_MAX_COUNT = 256;

export const RELIABLE_INPUT_FLAG = 1;
export const KEYTABLE_STATE_FLAG = 2;
export const DELTA_STATE_FLAG = 4;
export const PRESENCE_CLEAR_FLAG = 8;
export const RAW_BINARY_FLAG = 16;
export const MULTICAST_MASK_FLAG = 32;
export const VOLATILE_FLAG = 64;
export const COMPRESSED_FLAG = 128;

export type MultiplayerFrame = {
  type: number;
  flags: number;
  targetSeat: number;
  targetMask?: number;
  hostEpoch: number;
  sequence: number;
  stateRevision: number;
  payload: Uint8Array;
};

export function seatsToBitmask(seats: readonly number[]): number {
  let mask = 0;
  for (const seat of seats) {
    if (Number.isInteger(seat) && seat >= 0 && seat < 8) {
      mask |= 1 << seat;
    }
  }
  return mask & 0xff;
}

export function encodeMultiplayerFrame(frame: MultiplayerFrame): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(MULTIPLAYER_FRAME_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(result.buffer);
  result[0] = 0x47;
  result[1] = 0x41;
  result[2] = 1;
  result[3] = frame.type;
  result[4] = frame.flags;
  result[5] = frame.targetSeat;
  result[6] = (frame.targetMask ?? 0) & 0xff;
  result[7] = 0;
  view.setUint32(8, frame.hostEpoch, true);
  view.setUint32(12, frame.sequence, true);
  view.setUint32(16, frame.stateRevision, true);
  result.set(frame.payload, MULTIPLAYER_FRAME_HEADER_BYTES);
  return result;
}

export function encodeDeflateStreamFrame(sequence: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(DEFLATE_STREAM_HEADER_BYTES + payload.byteLength);
  const view = new DataView(result.buffer);
  result[0] = 0x47;
  result[1] = 0x41;
  result[2] = MULTIPLAYER_WIRE_SHORT_VERSION;
  result[3] = MultiplayerMessageType.deflateStream;
  view.setUint16(4, sequence & 0xffff, true);
  result.set(payload, DEFLATE_STREAM_HEADER_BYTES);
  return result;
}

export function decodeMultiplayerFrame(value: ArrayBuffer | Uint8Array): MultiplayerFrame {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (
    bytes.byteLength >= DEFLATE_STREAM_HEADER_BYTES
    && bytes[0] === 0x47
    && bytes[1] === 0x41
    && bytes[2] === MULTIPLAYER_WIRE_SHORT_VERSION
    && bytes[3] === MultiplayerMessageType.deflateStream
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      type: MultiplayerMessageType.deflateStream,
      flags: 0,
      targetSeat: NO_TARGET_SEAT,
      hostEpoch: 0,
      sequence: view.getUint16(4, true),
      stateRevision: 0,
      payload: bytes.subarray(DEFLATE_STREAM_HEADER_BYTES),
    };
  }
  if (bytes.byteLength < MULTIPLAYER_FRAME_HEADER_BYTES || bytes[0] !== 0x47 || bytes[1] !== 0x41 || bytes[2] !== 1) {
    throw new Error("invalid multiplayer frame");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[4];
  const targetMask = bytes[6];
  return {
    type: bytes[3],
    flags,
    targetSeat: bytes[5],
    ...(targetMask !== 0 || (flags & MULTICAST_MASK_FLAG) !== 0 ? { targetMask } : {}),
    hostEpoch: view.getUint32(8, true),
    sequence: view.getUint32(12, true),
    stateRevision: view.getUint32(16, true),
    payload: bytes.subarray(MULTIPLAYER_FRAME_HEADER_BYTES),
  };
}

export function decodeChunkFramePayload(payload: Uint8Array): { chunkId: number; body: Uint8Array } {
  if (payload.byteLength < 4) throw new Error("invalid chunk payload");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    chunkId: view.getUint32(0, true),
    body: payload.subarray(4),
  };
}

export function decodeChunkEvictPayload(payload: Uint8Array): number[] {
  if (payload.byteLength < 2) throw new Error("invalid chunk evict payload");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(0, true);
  if (payload.byteLength < 2 + count * 4) throw new Error("invalid chunk evict payload");
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getUint32(2 + i * 4, true);
  }
  return out;
}

export function decodeBatchFramePayload(payload: Uint8Array): Uint8Array[] {
  if (payload.byteLength < 2) throw new Error("invalid batch payload");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(0, true);
  if (count > BATCH_FRAME_MAX_COUNT) throw new Error("batch frame limit exceeded");
  const frames: Uint8Array[] = new Array(count);
  let offset = 2;
  for (let i = 0; i < count; i++) {
    if (offset + 4 > payload.byteLength) throw new Error("invalid batch payload");
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > payload.byteLength) throw new Error("invalid batch payload");
    frames[i] = payload.subarray(offset, offset + len);
    offset += len;
  }
  if (offset !== payload.byteLength) throw new Error("invalid batch payload");
  return frames;
}

export function appendDeflateHistory(
  prev: Uint8Array,
  chunk: Uint8Array,
  windowBytes = DEFLATE_STREAM_WINDOW_BYTES,
): Uint8Array {
  if (chunk.byteLength === 0) return prev;
  if (chunk.byteLength >= windowBytes) {
    return chunk.slice(chunk.byteLength - windowBytes);
  }
  const keep = Math.min(prev.byteLength, windowBytes - chunk.byteLength);
  const out = new Uint8Array(keep + chunk.byteLength);
  if (keep > 0) {
    out.set(prev.subarray(prev.byteLength - keep), 0);
  }
  out.set(chunk, keep);
  return out;
}
