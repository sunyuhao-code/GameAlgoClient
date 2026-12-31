/**
 * Zero-dependency pure-TypeScript RFC 1952 (gzip) + RFC 1951 (DEFLATE) synchronous decompressor.
 * Runs identically in Web browsers, WeChat MiniGame, Douyin MiniGame, Cocos Creator, and Node.js
 * without relying on DecompressionStream or node:zlib.
 */

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LEN_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

type HuffTree = {
  counts: Uint16Array;
  symbols: Uint16Array;
  maxBits: number;
};

function buildHuffmanTree(lengths: Uint8Array, count: number): HuffTree {
  const counts = new Uint16Array(16);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths[i];
    if (len > 0) {
      counts[len] += 1;
      if (len > maxBits) maxBits = len;
    }
  }
  const offsets = new Uint16Array(16);
  let sum = 0;
  for (let bits = 1; bits <= 15; bits++) {
    offsets[bits] = sum;
    sum += counts[bits];
  }
  const symbols = new Uint16Array(sum);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_LENGTHS = new Uint8Array(288);
for (let i = 0; i <= 143; i++) FIXED_LIT_LENGTHS[i] = 8;
for (let i = 144; i <= 255; i++) FIXED_LIT_LENGTHS[i] = 9;
for (let i = 256; i <= 279; i++) FIXED_LIT_LENGTHS[i] = 7;
for (let i = 280; i <= 287; i++) FIXED_LIT_LENGTHS[i] = 8;
const FIXED_LIT_TREE = buildHuffmanTree(FIXED_LIT_LENGTHS, 288);

const FIXED_DIST_LENGTHS = new Uint8Array(32);
FIXED_DIST_LENGTHS.fill(5);
const FIXED_DIST_TREE = buildHuffmanTree(FIXED_DIST_LENGTHS, 32);

let crcTable: Uint32Array | null = null;
function computeCrc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

class BitReader {
  private readonly data: Uint8Array;
  bytePos: number;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(data: Uint8Array, startOffset: number) {
    this.data = data;
    this.bytePos = startOffset;
  }

  readBits(n: number): number {
    while (this.bitCount < n) {
      if (this.bytePos >= this.data.length) throw new Error("gzip_truncated");
      this.bitBuf |= this.data[this.bytePos++] << this.bitCount;
      this.bitCount += 8;
    }
    const out = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return out;
  }

  alignByte(): void {
    const drop = this.bitCount & 7;
    if (drop > 0) {
      this.bitBuf >>>= drop;
      this.bitCount -= drop;
    }
    // Rewind any whole buffered bytes back into bytePos.
    while (this.bitCount >= 8) {
      this.bytePos -= 1;
      this.bitCount -= 8;
    }
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  decodeSymbol(tree: HuffTree): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxBits; len++) {
      code |= this.readBits(1);
      const count = tree.counts[len];
      if (code - count < first) {
        return tree.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("gzip_invalid_huffman");
  }
}

/** Inflate raw RFC 1951 DEFLATE stream, optionally seeded with a preset LZ77 history dictionary. */
export function inflateRawBytes(
  input: Uint8Array,
  startOffset = 0,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  dictionary?: Uint8Array,
): { bytes: Uint8Array; nextOffset: number } {
  const reader = new BitReader(input, startOffset);
  const dictLen = dictionary ? dictionary.byteLength : 0;
  const maxTotal = dictLen + maxOutputBytes;
  let out = new Uint8Array(Math.min(maxTotal, dictLen + Math.max(256, input.byteLength * 3)));
  if (dictLen > 0 && dictionary) {
    out.set(dictionary, 0);
  }
  let outLen = dictLen;

  const ensureCapacity = (extra: number) => {
    const needed = outLen + extra;
    if (needed > maxTotal) throw new Error("gzip_output_limit_exceeded");
    if (needed <= out.length) return;
    let nextCap = out.length;
    while (nextCap < needed) nextCap = Math.min(maxTotal, nextCap * 2);
    const grown = new Uint8Array(nextCap);
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = reader.readBits(1);
    const btype = reader.readBits(2);
    if (btype === 0) {
      reader.alignByte();
      if (reader.bytePos + 4 > input.length) throw new Error("gzip_truncated");
      const len = input[reader.bytePos] | (input[reader.bytePos + 1] << 8);
      const nlen = input[reader.bytePos + 2] | (input[reader.bytePos + 3] << 8);
      reader.bytePos += 4;
      if (((len ^ 0xffff) & 0xffff) !== nlen) throw new Error("gzip_invalid_stored_block");
      if (reader.bytePos + len > input.length) throw new Error("gzip_truncated");
      ensureCapacity(len);
      out.set(input.subarray(reader.bytePos, reader.bytePos + len), outLen);
      reader.bytePos += len;
      outLen += len;
      continue;
    }

    let litTree: HuffTree;
    let distTree: HuffTree;
    if (btype === 1) {
      litTree = FIXED_LIT_TREE;
      distTree = FIXED_DIST_TREE;
    } else if (btype === 2) {
      const hlit = reader.readBits(5) + 257;
      const hdist = reader.readBits(5) + 1;
      const hclen = reader.readBits(4) + 4;
      const codeLenLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        codeLenLengths[CODE_LEN_ORDER[i]] = reader.readBits(3);
      }
      const codeLenTree = buildHuffmanTree(codeLenLengths, 19);
      const combined = new Uint8Array(hlit + hdist);
      let idx = 0;
      while (idx < combined.length) {
        const sym = reader.decodeSymbol(codeLenTree);
        if (sym < 16) {
          combined[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) throw new Error("gzip_invalid_rle");
          const rep = reader.readBits(2) + 3;
          const prev = combined[idx - 1];
          for (let r = 0; r < rep && idx < combined.length; r++) combined[idx++] = prev;
        } else if (sym === 17) {
          const rep = reader.readBits(3) + 3;
          for (let r = 0; r < rep && idx < combined.length; r++) combined[idx++] = 0;
        } else if (sym === 18) {
          const rep = reader.readBits(7) + 11;
          for (let r = 0; r < rep && idx < combined.length; r++) combined[idx++] = 0;
        } else {
          throw new Error("gzip_invalid_rle");
        }
      }
      litTree = buildHuffmanTree(combined.subarray(0, hlit), hlit);
      distTree = buildHuffmanTree(combined.subarray(hlit, hlit + hdist), hdist);
    } else {
      throw new Error("gzip_invalid_block_type");
    }

    while (true) {
      const sym = reader.decodeSymbol(litTree);
      if (sym < 256) {
        ensureCapacity(1);
        out[outLen++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx >= LEN_BASE.length) throw new Error("gzip_invalid_length");
        const length = LEN_BASE[lenIdx] + (LEN_EXTRA[lenIdx] > 0 ? reader.readBits(LEN_EXTRA[lenIdx]) : 0);
        const distSym = reader.decodeSymbol(distTree);
        if (distSym >= DIST_BASE.length) throw new Error("gzip_invalid_distance");
        const distance = DIST_BASE[distSym] + (DIST_EXTRA[distSym] > 0 ? reader.readBits(DIST_EXTRA[distSym]) : 0);
        if (distance > outLen) throw new Error("gzip_invalid_backref");
        ensureCapacity(length);
        for (let k = 0; k < length; k++) {
          out[outLen] = out[outLen - distance];
          outLen += 1;
        }
      }
    }
  }

  reader.alignByte();
  const decoded = dictLen > 0 ? out.slice(dictLen, outLen) : out.subarray(0, outLen);
  return { bytes: decoded, nextOffset: reader.bytePos };
}

/** Synchronously decompress an RFC 1951 raw-DEFLATE payload using an optional preset LZ77 dictionary. */
export function inflateRawWithDictionary(
  input: Uint8Array,
  dictionary?: Uint8Array,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
): Uint8Array {
  return inflateRawBytes(input, 0, maxOutputBytes, dictionary).bytes;
}

/** Decompress an RFC 1952 gzip byte buffer synchronously across all JS runtimes. */
export function gunzipBytes(input: Uint8Array, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES): Uint8Array {
  if (input.byteLength < 18 || input[0] !== 0x1f || input[1] !== 0x8b || input[2] !== 8) {
    throw new Error("gzip_invalid_header");
  }
  const flg = input[3];
  let pos = 10;
  if ((flg & 0x04) !== 0) {
    if (pos + 2 > input.byteLength) throw new Error("gzip_truncated");
    const xlen = input[pos] | (input[pos + 1] << 8);
    pos += 2 + xlen;
  }
  if ((flg & 0x08) !== 0) {
    while (pos < input.byteLength && input[pos] !== 0) pos += 1;
    pos += 1;
  }
  if ((flg & 0x10) !== 0) {
    while (pos < input.byteLength && input[pos] !== 0) pos += 1;
    pos += 1;
  }
  if ((flg & 0x02) !== 0) {
    pos += 2;
  }
  if (pos >= input.byteLength - 8) throw new Error("gzip_truncated");

  const { bytes, nextOffset } = inflateRawBytes(input, pos, maxOutputBytes);
  const trailerOffset = Math.min(nextOffset, input.byteLength - 8);
  if (trailerOffset + 8 > input.byteLength) throw new Error("gzip_truncated");
  const view = new DataView(input.buffer, input.byteOffset + trailerOffset, 8);
  const expectedCrc = view.getUint32(0, true);
  const expectedSize = view.getUint32(4, true);
  if ((bytes.byteLength >>> 0) !== expectedSize) {
    throw new Error("gzip_size_mismatch");
  }
  if (computeCrc32(bytes) !== expectedCrc) {
    throw new Error("gzip_crc_mismatch");
  }
  return bytes;
}
