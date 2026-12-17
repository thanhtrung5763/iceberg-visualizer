import { gunzipSync } from 'fflate';
// JSON parsing that keeps 64-bit integers exact. Iceberg ids (snapshot ids, row ids) often exceed
// Number.MAX_SAFE_INTEGER, which plain JSON.parse would round. Integer literals that are too big become
// strings before parsing; every other value parses as usual.

export function parseJsonLossless(text: string): unknown {
  let out = '';
  let last = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 34 /* " */) {
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 92 /* \ */) i += 2;
        else if (d === 34) { i++; break; }
        else i++;
      }
    } else if (c === 45 /* - */ || (c >= 48 && c <= 57)) {
      const start = i;
      i++;
      while (i < n && isNumChar(text.charCodeAt(i))) i++;
      const tok = text.slice(start, i);
      if (/^-?\d{16,}$/.test(tok) && !Number.isSafeInteger(Number(tok))) {
        out += text.slice(last, start) + '"' + tok + '"';
        last = i;
      }
    } else i++;
  }
  return JSON.parse(last ? out + text.slice(last) : text);
}

const isNumChar = (c: number) => (c >= 48 && c <= 57) || c === 46 || c === 101 || c === 69 || c === 43 || c === 45;

/** Decompresses gzip (metadata files written with write.metadata.compression-codec=gzip). */
export function gunzip(bytes: Uint8Array): Uint8Array { return gunzipSync(bytes); }

export const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
