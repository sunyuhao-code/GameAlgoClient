/** UTF-8 without a browser TextEncoder dependency; isolated surrogates become U+FFFD. */
export function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(value);
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index++) {
    let code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + low - 0xdc00;
        index++;
      } else code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return new Uint8Array(bytes);
}

/** UTF-8 decoding without a browser TextDecoder dependency (e.g. WeChat / Douyin mini-games). */
export function decodeUtf8(bytes: Uint8Array, fatal = true): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8", { fatal }).decode(bytes);
  }
  const chunks: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      chunks.push(String.fromCharCode(b0));
      continue;
    }
    if ((b0 & 0xe0) === 0xc0) {
      if (i >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        break;
      }
      const b1 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        continue;
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) {
        if (fatal) throw new TypeError("Overlong UTF-8 sequence");
        chunks.push("\ufffd");
        continue;
      }
      chunks.push(String.fromCharCode(cp));
      continue;
    }
    if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        break;
      }
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        continue;
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        chunks.push("\ufffd");
        continue;
      }
      chunks.push(String.fromCharCode(cp));
      continue;
    }
    if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        break;
      }
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        chunks.push("\ufffd");
        continue;
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        chunks.push("\ufffd");
        continue;
      }
      const offset = cp - 0x10000;
      chunks.push(String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff)));
      continue;
    }
    if (fatal) throw new TypeError("Invalid UTF-8 lead byte");
    chunks.push("\ufffd");
  }
  return chunks.join("");
}
