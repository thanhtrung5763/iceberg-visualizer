// Avro Object Container File reader for the subset Iceberg writes (manifest lists and manifests).
// Web APIs only (Uint8Array, DataView, TextDecoder, DecompressionStream) so it runs in Node, browsers and web workers.
import { decompress as zstdDecompress } from 'fzstd';
// fflate inflates synchronously: PyIceberg writes one record per block, and an async
// DecompressionStream per block costs ~75 µs, which dominates large manifests.
import { inflateSync } from 'fflate';

export type AvroSchema = string | { type: string; [k: string]: any } | AvroSchema[];
export interface AvroHeader { meta: Record<string, string>; schema: AvroSchema; codec: string; sync: Uint8Array; dataStart: number }

const utf8 = new TextDecoder();

class Reader {
  pos: number;
  readonly view: DataView;
  constructor(readonly buf: Uint8Array, pos = 0) {
    this.pos = pos;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  int(): number {
    const b = this.buf;
    let n = 0, shift = 0, c: number;
    do {
      if (this.pos >= b.length) throw new Error('Avro: unexpected end of data');
      c = b[this.pos++];
      n |= (c & 0x7f) << shift;
      shift += 7;
    } while (c & 0x80 && shift < 35);
    return (n >>> 1) ^ -(n & 1);
  }
  /** Zigzag varint long: number when safe, bigint otherwise (Iceberg snapshot ids are ~4e18). */
  long(): number | bigint {
    const b = this.buf;
    let n = 0, mul = 1, c: number;
    // Up to 7 bytes (49 bits) fits exactly in a double; beyond that switch to BigInt.
    for (let i = 0; i < 7; i++) {
      if (this.pos >= b.length) throw new Error('Avro: unexpected end of data');
      c = b[this.pos++];
      n += (c & 0x7f) * mul;
      if (!(c & 0x80)) return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
      mul *= 128;
    }
    let big = BigInt(n), shift = 49n;
    do {
      if (this.pos >= b.length) throw new Error('Avro: unexpected end of data');
      c = b[this.pos++];
      big |= BigInt(c & 0x7f) << shift;
      shift += 7n;
    } while (c & 0x80);
    const v = (big >> 1n) ^ -(big & 1n);
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
  }
  /** Lengths and block counts: always small enough for a number. */
  len(): number { return Number(this.long()); }
  bytes(): Uint8Array { return this.fixed(this.len()); }
  fixed(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('Avro: unexpected end of data');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  string(): string { return utf8.decode(this.bytes()); }
}

type Decoder = (r: Reader) => unknown;

const primitives: Record<string, Decoder> = {
  null: () => null,
  boolean: (r) => r.fixed(1)[0] !== 0,
  int: (r) => r.int(),
  long: (r) => r.long(),
  float: (r) => { const v = r.view.getFloat32(r.pos, true); r.pos += 4; return v; },
  double: (r) => { const v = r.view.getFloat64(r.pos, true); r.pos += 8; return v; },
  bytes: (r) => r.bytes(),
  string: (r) => r.string(),
};

/** Reads array/map blocks; a negative count is followed by the block's byte size, which we don't need. */
function blocks(r: Reader, each: () => void) {
  for (let n = r.len(); n !== 0; n = r.len()) {
    if (n < 0) { n = -n; r.len(); }
    for (let i = 0; i < n; i++) each();
  }
}

function compile(schema: AvroSchema, named: Map<string, Decoder>, ns: string): Decoder {
  if (Array.isArray(schema)) {
    const branches = schema.map((s) => compile(s, named, ns));
    return (r) => {
      const d = branches[r.int()];
      if (!d) throw new Error('Avro: bad union index');
      return d(r);
    };
  }
  if (typeof schema === 'string') {
    const p = primitives[schema];
    if (p) return p;
    // Reference to a named type; resolved lazily so recursive records work.
    const full = schema.includes('.') || !ns ? schema : `${ns}.${schema}`;
    const ref = () => named.get(full) ?? named.get(schema);
    if (!ref()) throw new Error(`Avro: unknown type ${schema}`);
    return (r) => ref()!(r);
  }
  const { type } = schema;
  if (primitives[type]) return primitives[type]; // also covers logical types, which decode as the raw value
  if (type === 'array') {
    const item = compile(schema.items, named, ns);
    return (r) => { const out: unknown[] = []; blocks(r, () => out.push(item(r))); return out; };
  }
  if (type === 'map') {
    const value = compile(schema.values, named, ns);
    return (r) => { const out: Record<string, unknown> = {}; blocks(r, () => { const k = r.string(); out[k] = value(r); }); return out; };
  }
  if (type !== 'record' && type !== 'error' && type !== 'enum' && type !== 'fixed') {
    if (typeof type === 'string' || typeof type === 'object') return compile(type, named, ns); // {type: "r2"} or nested
    throw new Error(`Avro: unsupported schema ${JSON.stringify(schema)}`);
  }
  const name: string = schema.name;
  const space: string = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : schema.namespace ?? ns;
  const full = name.includes('.') || !space ? name : `${space}.${name}`;
  let dec: Decoder;
  const register = (d: Decoder) => {
    named.set(full, d);
    if (!named.has(name)) named.set(name, d);
    return d;
  };
  if (type === 'enum') {
    const symbols: string[] = schema.symbols;
    return register((r) => symbols[r.int()]);
  }
  if (type === 'fixed') {
    const size: number = schema.size;
    return register((r) => r.fixed(size));
  }
  // Register before compiling fields so self-references resolve.
  register((r) => dec(r));
  const fields = (schema.fields as { name: string; type: AvroSchema }[]).map((f) => ({ name: f.name, dec: compile(f.type, named, space) }));
  const n = fields.length;
  dec = (r) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) out[fields[i].name] = fields[i].dec(r);
    return out;
  };
  return register(dec);
}

const compileSchema = (schema: AvroSchema) => compile(schema, new Map(), '');

/** Compiles a schema once into a decoder for one block's records (used by the Avro viewer's block cache). */
export function blockDecoder(schema: AvroSchema): (data: Uint8Array, count: number) => unknown[] {
  const decode = compileSchema(schema);
  return (data, count) => {
    const r = new Reader(data);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = decode(r);
    return out;
  };
}

/** Decodes one datum. */
export function decodeWith(schema: AvroSchema, bytes: Uint8Array): unknown {
  return compileSchema(schema)(new Reader(bytes));
}

const MAGIC = [0x4f, 0x62, 0x6a, 0x01]; // "Obj\x01"
const metaDecoder = compileSchema({ type: 'map', values: 'bytes' });

export function readHeader(bytes: Uint8Array): AvroHeader {
  if (bytes.length < 4 || MAGIC.some((m, i) => bytes[i] !== m)) throw new Error('not an Avro file (bad magic)');
  const r = new Reader(bytes, 4);
  const raw = metaDecoder(r) as Record<string, Uint8Array>;
  const meta: Record<string, string> = {};
  for (const k in raw) meta[k] = utf8.decode(raw[k]);
  const sync = r.fixed(16);
  if (!meta['avro.schema']) throw new Error('Avro header has no schema');
  return { meta, schema: JSON.parse(meta['avro.schema']), codec: meta['avro.codec'] || 'null', sync, dataStart: r.pos };
}

export async function* readBlocks(bytes: Uint8Array, header = readHeader(bytes)): AsyncGenerator<unknown[]> {
  const decode = compileSchema(header.schema);
  const r = new Reader(bytes, header.dataStart);
  while (r.pos < bytes.length) {
    const count = r.len();
    const data = await decompress(header.codec, r.bytes());
    const sync = r.fixed(16);
    for (let i = 0; i < 16; i++) if (sync[i] !== header.sync[i]) throw new Error('Avro: sync marker mismatch (corrupt file)');
    const br = new Reader(data);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = decode(br);
    yield out;
  }
}

export async function readAvro(bytes: Uint8Array, opts: { limit?: number } = {}): Promise<{ header: AvroHeader; records: any[] }> {
  const header = readHeader(bytes);
  const limit = opts.limit ?? Infinity;
  const records: any[] = [];
  if (limit > 0) {
    for await (const block of readBlocks(bytes, header)) {
      for (const rec of block) { records.push(rec); if (records.length >= limit) break; }
      if (records.length >= limit) break;
    }
  }
  return { header, records };
}

/** Decompresses one OCF block. */
export async function decompress(codec: string, data: Uint8Array): Promise<Uint8Array> {
  switch (codec) {
    case 'null': return data;
    case 'deflate': return inflateSync(data);
    case 'snappy': {
      // Avro appends a big-endian CRC32 of the uncompressed bytes.
      if (data.length < 4) throw new Error('Avro snappy block too short');
      const out = snappyDecompress(data.subarray(0, data.length - 4));
      const t = data.length - 4;
      const want = ((data[t] << 24) | (data[t + 1] << 16) | (data[t + 2] << 8) | data[t + 3]) >>> 0;
      if (crc32(out) !== want) throw new Error('Avro snappy block CRC mismatch');
      return out;
    }
    case 'zstandard': case 'zstd': return zstdDecompress(data);
    default: throw new Error(`unsupported Avro codec: ${codec}`);
  }
}

/** Raw snappy block format (no framing). */
export function snappyDecompress(src: Uint8Array): Uint8Array {
  let pos = 0, len = 0, shift = 0, c: number;
  do { c = src[pos++]; len += (c & 0x7f) * 2 ** shift; shift += 7; } while (c & 0x80 && pos < src.length);
  const out = new Uint8Array(len);
  let o = 0;
  const bad = () => new Error('corrupt snappy data');
  while (pos < src.length) {
    const tag = src[pos++];
    const kind = tag & 3;
    if (kind === 0) { // literal
      let n = tag >>> 2;
      if (n >= 60) {
        const k = n - 59; // 1-4 little-endian length bytes
        n = 0;
        for (let i = 0; i < k; i++) n += src[pos++] * 2 ** (8 * i);
      }
      n += 1;
      if (pos + n > src.length || o + n > len) throw bad();
      out.set(src.subarray(pos, pos + n), o);
      pos += n; o += n;
      continue;
    }
    let n: number, off: number;
    if (kind === 1) { n = 4 + ((tag >>> 2) & 7); off = ((tag >>> 5) << 8) | src[pos++]; }
    else if (kind === 2) { n = (tag >>> 2) + 1; off = src[pos] | (src[pos + 1] << 8); pos += 2; }
    else { n = (tag >>> 2) + 1; off = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0; pos += 4; }
    if (off === 0 || off > o || o + n > len) throw bad();
    // Byte by byte: copies may overlap their own output (run-length style).
    for (let i = 0; i < n; i++, o++) out[o] = out[o - off];
  }
  if (o !== len) throw bad();
  return out;
}

let crcTable: Uint32Array | undefined;
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
