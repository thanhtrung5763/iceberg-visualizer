// Decoding and display of Iceberg values: column bounds (single-value binary serialization, spec Appendix D)
// and partition values (already Avro-decoded). Runs in Node and browsers: no Buffer, no Node imports.

/** A JS value: number | bigint | string | boolean | Uint8Array | null */
export type Value = number | bigint | string | boolean | Uint8Array | null;

const utf8 = new TextDecoder('utf-8');
const MICROS_PER_DAY = 86_400_000_000n;

export function parseTypeParams(type: string): { base: string; precision?: number; scale?: number; length?: number } {
  const t = type.trim().toLowerCase();
  const dec = /^decimal\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(t);
  if (dec) return { base: 'decimal', precision: Number(dec[1]), scale: Number(dec[2]) };
  const fx = /^fixed\s*\[\s*(\d+)\s*\]$/.exec(t);
  if (fx) return { base: 'fixed', length: Number(fx[1]) };
  const m = /^[a-z_0-9]+/.exec(t);
  return { base: m ? m[0] : t };
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

function expectLen(b: Uint8Array, ...lens: number[]): void {
  if (!lens.includes(b.length)) throw new Error(`bad bound length ${b.length}`);
}

function int64(b: Uint8Array): number | bigint {
  const v = view(b).getBigInt64(0, true);
  return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
}

/** Unscaled decimal: big-endian two's complement, any length. */
function twosComplementBE(b: Uint8Array): bigint {
  let r = 0n;
  for (const x of b) r = (r << 8n) | BigInt(x);
  if (b.length && b[0] & 0x80) r -= 1n << BigInt(8 * b.length);
  return r;
}

function toBigInt(v: Value): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`not an integer: ${String(v)}`);
}

export function decodeBound(type: string, bytes: Uint8Array): Value {
  const { base, length } = parseTypeParams(type);
  switch (base) {
    case 'boolean':
      expectLen(bytes, 1);
      return bytes[0] !== 0;
    case 'int':
    case 'date':
      expectLen(bytes, 4);
      return view(bytes).getInt32(0, true);
    case 'long':
    case 'time':
      expectLen(bytes, 4, 8);
      // A 4-byte bound on a long column was written before int→long promotion.
      return bytes.length === 4 ? view(bytes).getInt32(0, true) : int64(bytes);
    case 'timestamp':
    case 'timestamptz':
    case 'timestamp_ns':
    case 'timestamptz_ns': {
      expectLen(bytes, 4, 8);
      if (bytes.length === 8) return int64(bytes);
      // A 4-byte bound is a date written before date→timestamp promotion: days, not micros.
      const days = BigInt(view(bytes).getInt32(0, true));
      const v = days * MICROS_PER_DAY * (base.endsWith('_ns') ? 1000n : 1n);
      return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
    }
    case 'float':
      expectLen(bytes, 4);
      return view(bytes).getFloat32(0, true);
    case 'double':
      expectLen(bytes, 4, 8);
      // 4 bytes: written as float before float→double promotion.
      return bytes.length === 4 ? view(bytes).getFloat32(0, true) : view(bytes).getFloat64(0, true);
    case 'decimal':
      return twosComplementBE(bytes);
    case 'string':
      return utf8.decode(bytes);
    case 'uuid':
      expectLen(bytes, 16);
      return bytes;
    case 'fixed':
      if (length !== undefined) expectLen(bytes, length);
      return bytes;
    default: // binary, unknown, variant, geometry, geography, anything else
      return bytes;
  }
}

export function hex(b: Uint8Array, max = 64): string {
  let s = '0x';
  const n = Math.min(b.length, max);
  for (let i = 0; i < n; i++) s += b[i].toString(16).padStart(2, '0');
  return b.length > max ? s + '…' : s;
}

function pad(n: number | bigint, w: number): string {
  return String(n).padStart(w, '0');
}

/** Year as ISO 8601: 4 digits in 0–9999, otherwise signed. */
function fmtYear(y: number): string {
  if (y < 0) return '-' + pad(-y, 4);
  return y > 9999 ? '+' + y : pad(y, 4);
}

/** Days since 1970-01-01 → civil date (proleptic Gregorian, H. Hinnant's algorithm). */
function civil(days: number): [number, number, number] {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

function toInt(v: Value): number {
  const n = typeof v === 'bigint' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new Error(`not an integer: ${String(v)}`);
  return n;
}

function fmtDate(days: number): string {
  if (!Number.isSafeInteger(days)) throw new Error(`bad date: ${days}`);
  const [y, m, d] = civil(days);
  return `${fmtYear(y)}-${pad(m, 2)}-${pad(d, 2)}`;
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

/** Time of day from a non-negative offset in `unit`s per second; fraction only when non-zero. */
function fmtTimeOfDay(t: bigint, unit: bigint, digits: number): string {
  const secs = t / unit;
  const frac = t % unit;
  const s = `${pad(secs / 3600n, 2)}:${pad((secs / 60n) % 60n, 2)}:${pad(secs % 60n, 2)}`;
  return frac === 0n ? s : `${s}.${pad(frac, digits)}`;
}

function fmtTimestamp(v: Value, nanos: boolean): string {
  const unit = nanos ? 1_000_000_000n : 1_000_000n;
  const t = toBigInt(v);
  const days = floorDiv(t, 86400n * unit);
  return `${fmtDate(Number(days))}T${fmtTimeOfDay(t - days * 86400n * unit, unit, nanos ? 9 : 6)}`;
}

function fmtDecimal(unscaled: bigint, scale: number): string {
  const neg = unscaled < 0n;
  let digits = String(neg ? -unscaled : unscaled);
  if (scale > 0) {
    digits = digits.padStart(scale + 1, '0');
    digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  }
  return neg ? '-' + digits : digits;
}

function fmtNumber(v: number, single: boolean): string {
  if (Object.is(v, -0)) return '-0';
  if (!Number.isFinite(v)) return String(v); // NaN, Infinity, -Infinity
  if (single) {
    // Shortest decimal that rounds to the same float32 (23/3 → 7.6666665, not 7.666666507720947).
    const f = Math.fround(v);
    for (let p = 1; p <= 9; p++) {
      const n = Number(v.toPrecision(p));
      if (Math.fround(n) === f) return String(n);
    }
  }
  return String(v);
}

function fmtUuid(b: Uint8Array): string {
  const h = hex(b).slice(2);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Never throws: a value that does not fit the type is shown raw. */
export function formatValue(type: string, v: Value): string {
  if (v === null || v === undefined) return 'null';
  try {
    return formatTyped(type, v);
  } catch {
    return v instanceof Uint8Array ? hex(v) : String(v);
  }
}

function formatTyped(type: string, v: NonNullable<Value>): string {
  const { base, scale } = parseTypeParams(type);
  switch (base) {
    case 'boolean':
      return String(v);
    case 'int':
    case 'long':
      return typeof v === 'number' ? fmtNumber(v, false) : String(v);
    case 'float':
    case 'double':
      return typeof v === 'number' ? fmtNumber(v, base === 'float') : String(v);
    case 'decimal':
      return fmtDecimal(v instanceof Uint8Array ? twosComplementBE(v) : toBigInt(v), scale ?? 0);
    case 'date':
      return fmtDate(toInt(v));
    case 'time':
      return fmtTimeOfDay(toBigInt(v), 1_000_000n, 6);
    case 'timestamp':
      return fmtTimestamp(v, false);
    case 'timestamptz':
      return fmtTimestamp(v, false) + 'Z';
    case 'timestamp_ns':
      return fmtTimestamp(v, true);
    case 'timestamptz_ns':
      return fmtTimestamp(v, true) + 'Z';
    case 'string':
      return v instanceof Uint8Array ? utf8.decode(v) : String(v);
    case 'uuid':
      return v instanceof Uint8Array && v.length === 16 ? fmtUuid(v) : v instanceof Uint8Array ? hex(v) : String(v).toLowerCase();
    default:
      return v instanceof Uint8Array ? hex(v) : String(v);
  }
}

export function formatBound(type: string, bytes: Uint8Array): string {
  try {
    return formatValue(type, decodeBound(type, bytes));
  } catch {
    try {
      return hex(bytes);
    } catch {
      return '(binary)';
    }
  }
}

export function transformResultType(transform: string, sourceType: string): string {
  const t = transform.trim().toLowerCase();
  if (t.startsWith('bucket')) return 'int';
  if (t === 'year' || t === 'month' || t === 'hour') return 'int';
  if (t === 'day') return 'date';
  return sourceType; // identity, truncate[W], void, unknown transforms
}

export function formatPartitionValue(transform: string, sourceType: string, v: Value): string {
  if (v === null || v === undefined) return 'null';
  try {
    const t = transform.trim().toLowerCase();
    switch (t) {
      case 'year':
        return fmtYear(1970 + toInt(v));
      case 'month': {
        const n = toInt(v);
        const y = Math.floor(n / 12);
        return `${fmtYear(1970 + y)}-${pad(n - y * 12 + 1, 2)}`;
      }
      case 'day':
        return fmtDate(toInt(v));
      case 'hour': {
        const n = toInt(v);
        const d = Math.floor(n / 24);
        return `${fmtDate(d)}-${pad(n - d * 24, 2)}`;
      }
      case 'void':
        return 'null';
    }
    if (t.startsWith('bucket')) return String(v);
    return formatValue(sourceType, v); // identity, truncate[W]
  } catch {
    return v instanceof Uint8Array ? hex(v) : String(v);
  }
}

function rank(v: Value): number {
  if (v === null || v === undefined) return 0;
  switch (typeof v) {
    case 'boolean': return 1;
    case 'number': case 'bigint': return 2;
    case 'string': return 3;
    default: return 4;
  }
}

function cmpNumeric(a: number | bigint, b: number | bigint): number {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) ? (Number.isNaN(b) ? 0 : 1) : -1; // NaN last
    return a < b ? -1 : a > b ? 1 : 0;
  }
  // Mixed or both bigint: exact when the number is an integer, else via the (approximate) number line.
  if (typeof a === 'number' && !Number.isInteger(a)) return cmpNumeric(a, Number(b));
  if (typeof b === 'number' && !Number.isInteger(b)) return cmpNumeric(Number(a), b);
  const x = BigInt(a), y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function compareValues(a: Value, b: Value): number {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return Number(a) - Number(b);
  if (ra === 2) return cmpNumeric(a as number | bigint, b as number | bigint);
  if (ra === 3) return a! < b! ? -1 : a! > b! ? 1 : 0;
  const x = a as Uint8Array, y = b as Uint8Array;
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}
