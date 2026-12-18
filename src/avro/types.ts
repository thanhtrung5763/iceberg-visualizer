// Avro schema helpers for the Avro viewer: column list, short type names, value kinds, and per-column codecs
// that turn decoded datums (see src/core/avro.ts) into cell text, JSON-safe values and sort keys.
// Web APIs only: runs in Node, browsers and web workers.
import type { AvroSchema } from '../core/avro';
import type { ColumnInfo, ColumnKind, SortKey } from './model';

export const isNull = (v: unknown): boolean => v === null || v === undefined;

const PRIMITIVES = new Set(['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string']);
const NAMED = new Set(['record', 'error', 'enum', 'fixed']);

// ---------------------------------------------------------------------------------------------- named types

const fullName = (name: string, ns: string) => (name.includes('.') || !ns ? name : `${ns}.${name}`);
const spaceOf = (s: any, ns: string): string => {
  const name: string = s.name ?? '';
  return name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : s.namespace ?? ns;
};

/** Every named type (record, error, enum, fixed) by full name and, when not already taken, by short name. */
export function namedTypes(schema: AvroSchema): Map<string, any> {
  const named = new Map<string, any>();
  const walk = (s: AvroSchema, ns: string) => {
    if (Array.isArray(s)) { for (const b of s) walk(b, ns); return; }
    if (typeof s !== 'object' || s === null) return;
    const { type } = s;
    if (typeof type === 'object') { walk(type, ns); return; }
    if (NAMED.has(type) && typeof s.name === 'string') {
      const space = spaceOf(s, ns);
      const short = s.name.includes('.') ? s.name.slice(s.name.lastIndexOf('.') + 1) : s.name;
      const full = fullName(short, space);
      if (named.has(full)) return; // already walked (or a duplicate definition)
      named.set(full, s);
      if (!named.has(short)) named.set(short, s);
      if (type === 'record' || type === 'error') for (const f of s.fields ?? []) walk(f.type, space);
      return;
    }
    if (type === 'array') walk(s.items, ns);
    else if (type === 'map') walk(s.values, ns);
  };
  walk(schema, '');
  return named;
}

/** Follows references and `{type: {...}}` wrappers to the schema that describes the values. */
function resolve(s: AvroSchema, named: Map<string, any> | undefined, ns = ''): AvroSchema {
  for (let i = 0; i < 64; i++) {
    if (typeof s === 'string') {
      if (PRIMITIVES.has(s) || !named) return s;
      const hit = named.get(fullName(s, ns)) ?? named.get(s);
      return hit ?? s;
    }
    if (!Array.isArray(s) && s && typeof s.type === 'object' && !s.logicalType) { s = s.type; continue; }
    return s;
  }
  return s;
}

const branchesOf = (s: AvroSchema): AvroSchema[] | null => (Array.isArray(s) ? s : null);
const isNullSchema = (s: AvroSchema) => s === 'null' || (typeof s === 'object' && !Array.isArray(s) && s.type === 'null');

/** Logical type that applies to this (resolved, non-union) schema, or ''. */
function logicalOf(s: any): string {
  if (typeof s !== 'object' || s === null || Array.isArray(s)) return '';
  const lt = s.logicalType;
  if (typeof lt !== 'string') return '';
  const t = s.type;
  switch (lt) {
    case 'date': case 'time-millis': return t === 'int' ? lt : '';
    case 'time-micros': case 'timestamp-millis': case 'timestamp-micros': case 'timestamp-nanos':
    case 'local-timestamp-millis': case 'local-timestamp-micros': case 'local-timestamp-nanos':
      return t === 'long' ? lt : '';
    case 'decimal': return (t === 'bytes' || t === 'fixed') && Number.isInteger(s.precision) ? lt : '';
    case 'uuid': return t === 'string' || (t === 'fixed' && s.size === 16) ? lt : '';
    case 'duration': return t === 'fixed' && s.size === 12 ? lt : '';
    default: return '';
  }
}

const baseType = (s: any): string => (typeof s === 'string' ? s : typeof s?.type === 'string' ? s.type : '');

// ---------------------------------------------------------------------------------------------- shortType / kindOf

export function shortType(schema: AvroSchema, named?: Map<string, any>): string {
  const go = (raw: AvroSchema, ns: string): string => {
    const u = branchesOf(raw);
    if (u) {
      const rest = u.filter((b) => !isNullSchema(b));
      const opt = rest.length < u.length ? '?' : '';
      if (rest.length === 0) return 'null';
      if (rest.length === 1) return go(rest[0], ns) + opt;
      return `union<${rest.map((b) => go(b, ns)).join(', ')}>${opt}`;
    }
    const s: any = resolve(raw, named, ns);
    if (typeof s === 'string') return s; // primitive, or an unresolved reference
    if (Array.isArray(s)) return go(s, ns);
    const lt = logicalOf(s);
    if (lt === 'decimal') return `decimal(${s.precision},${s.scale ?? 0})`;
    if (lt) return lt;
    const t = s.type;
    if (t === 'array') return `array<${go(s.items, ns)}>`;
    if (t === 'map') return `map<${go(s.values, ns)}>`;
    if (t === 'fixed') return `fixed[${s.size}]`;
    if (t === 'enum') return `enum ${shortName(s.name)}`;
    if (t === 'record' || t === 'error') return `record ${shortName(s.name)}`;
    return String(t);
  };
  return go(schema, '');
}

const shortName = (n: string) => (typeof n === 'string' && n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : n);

export function kindOf(schema: AvroSchema, named?: Map<string, any>): ColumnKind {
  const u = branchesOf(schema);
  if (u) {
    const rest = u.filter((b) => !isNullSchema(b));
    if (rest.length === 0) return 'null';
    if (rest.length === 1) return kindOf(rest[0], named);
    return 'nested';
  }
  const s: any = resolve(schema, named);
  if (Array.isArray(s)) return kindOf(s, named);
  switch (logicalOf(s)) {
    case 'date': return 'date';
    case 'time-millis': case 'time-micros': return 'time';
    case 'timestamp-millis': case 'timestamp-micros': case 'timestamp-nanos':
    case 'local-timestamp-millis': case 'local-timestamp-micros': case 'local-timestamp-nanos': return 'timestamp';
    case 'decimal': return 'decimal';
    case 'uuid': return 'uuid';
    case 'duration': return 'duration';
  }
  switch (baseType(s)) {
    case 'null': return 'null';
    case 'boolean': return 'boolean';
    case 'int': case 'float': case 'double': return 'number';
    case 'long': return 'bigint';
    case 'bytes': case 'fixed': return 'bytes';
    case 'string': return 'string';
    case 'enum': return 'enum';
    default: return 'nested';
  }
}

// ---------------------------------------------------------------------------------------------- columnsOf

export function columnsOf(schema: AvroSchema): ColumnInfo[] {
  const named = namedTypes(schema);
  const top: any = resolve(schema, named);
  if (top && typeof top === 'object' && !Array.isArray(top) && (top.type === 'record' || top.type === 'error')) {
    const ns = spaceOf(top, '');
    return (top.fields ?? []).map((f: any): ColumnInfo => {
      const col: ColumnInfo = {
        name: f.name,
        type: shortTypeIn(f.type, named, ns),
        kind: kindOf(qualify(f.type, named, ns), named),
        nullable: nullable(f.type, named, ns),
        schema: f.type,
      };
      if (typeof f.doc === 'string') col.doc = f.doc;
      if ('default' in f) col.default = JSON.stringify(f.default);
      if (Array.isArray(f.aliases) && f.aliases.length) col.aliases = f.aliases.slice();
      return col;
    });
  }
  return [{ name: 'value', type: shortType(schema, named), kind: kindOf(schema, named), nullable: nullable(schema, named, ''), schema }];
}

/**
 * Like columnsOf, with fields of nested records (also nullable ones) expanded into their own columns
 * named parent.child, down to `depth` levels. Each column carries its path from the top-level record.
 */
export function flatColumnsOf(schema: AvroSchema, depth = 2): ColumnInfo[] {
  const named = namedTypes(schema);
  const top: any = resolve(schema, named);
  if (!(top && typeof top === 'object' && !Array.isArray(top) && (top.type === 'record' || top.type === 'error'))) return columnsOf(schema).map((c) => ({ ...c, path: [] }));
  const out: ColumnInfo[] = [];
  const walk = (rec: any, ns: string, prefix: string[], parentNullable: boolean, level: number) => {
    for (const f of rec.fields ?? []) {
      const path = [...prefix, f.name];
      const isNull = parentNullable || nullable(f.type, named, ns);
      // A record, or a union of null and one record, is expanded.
      const branches = Array.isArray(f.type) ? f.type.filter((b: AvroSchema) => !isNullSchema(b)) : [f.type];
      const inner: any = branches.length === 1 ? resolve(qualify(branches[0], named, ns), named, ns) : null;
      if (level < depth && inner && typeof inner === 'object' && !Array.isArray(inner) && (inner.type === 'record' || inner.type === 'error') && inner.fields?.length) {
        walk(inner, spaceOf(inner, ns), path, isNull, level + 1);
        continue;
      }
      const col: ColumnInfo = { name: path.join('.'), type: shortTypeIn(f.type, named, ns), kind: kindOf(qualify(f.type, named, ns), named), nullable: isNull, schema: qualify(f.type, named, ns), path };
      if (isNull && !col.type.endsWith('?') && !nullable(f.type, named, ns)) col.type += '?';
      if (typeof f.doc === 'string') col.doc = f.doc;
      if ('default' in f) col.default = JSON.stringify(f.default);
      out.push(col);
    }
  };
  walk(top, spaceOf(top, ''), [], false, 0);
  return out;
}

/** A short reference resolved in the record's namespace, as a schema the namespace-less helpers can resolve. */
function qualify(s: AvroSchema, named: Map<string, any>, ns: string): AvroSchema {
  if (typeof s === 'string' && !PRIMITIVES.has(s)) return named.get(fullName(s, ns)) ?? s;
  if (Array.isArray(s)) return s.map((b) => qualify(b, named, ns));
  return s;
}
const shortTypeIn = (s: AvroSchema, named: Map<string, any>, ns: string) => shortType(qualify(s, named, ns), named);
function nullable(s: AvroSchema, named: Map<string, any>, ns: string): boolean {
  if (Array.isArray(s)) return s.some(isNullSchema);
  return isNullSchema(resolve(s, named, ns));
}

// ---------------------------------------------------------------------------------------------- formatting helpers

const HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function hex(b: Uint8Array, max = Infinity): string {
  const n = Math.min(b.length, max);
  let s = '0x';
  for (let i = 0; i < n; i++) s += HEX[b[i]];
  return n < b.length ? s + '…' : s;
}

const pad2 = (n: number) => (n < 10 ? '0' + n : String(n));
const padN = (n: number, w: number) => String(n).padStart(w, '0');

/** Proleptic Gregorian civil date from days since 1970-01-01 (Howard Hinnant's algorithm). */
function civil(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const ys = y >= 0 && y <= 9999 ? padN(y, 4) : (y < 0 ? '-' : '+') + padN(Math.abs(y), 6);
  return `${ys}-${pad2(m)}-${pad2(d)}`;
}

/** HH:MM:SS plus a fixed-width fraction (digits of the unit) when it is non-zero. */
function clock(units: number, perSec: number, digits: number): string {
  let sec = Math.floor(units / perSec);
  let frac = units - sec * perSec;
  if (frac < 0) { sec--; frac += perSec; } else if (frac >= perSec) { sec++; frac -= perSec; }
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const base = `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  return frac ? `${base}.${padN(frac, digits)}` : base;
}

/** Splits an epoch value in `perSec` units into whole days and the remaining units (0 <= rem < perDay), exactly. */
function splitDays(v: number | bigint, perSec: number): [number, number] {
  const perDay = perSec * 86400;
  if (typeof v === 'bigint') {
    const pd = BigInt(perDay);
    let d = v / pd, r = v % pd;
    if (r < 0n) { d -= 1n; r += pd; }
    return [Number(d), Number(r)];
  }
  let d = Math.floor(v / perDay);
  let r = v - d * perDay;
  if (r < 0) { d--; r += perDay; } else if (r >= perDay) { d++; r -= perDay; }
  return [d, r];
}

function timestamp(v: number | bigint, perSec: number, digits: number, z: string): string {
  if (typeof v === 'number' && !Number.isSafeInteger(v)) return String(v);
  const [d, r] = splitDays(v, perSec);
  return `${civil(d)}T${clock(r, perSec, digits)}${z}`;
}

const timeOf = (v: number | bigint, perSec: number, digits: number) => clock(Number(v), perSec, digits);

/** Shortest decimal text that reads back as the same float32. */
function float32Text(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return Object.is(v, -0) ? '-0' : '0';
  for (let p = 1; p <= 9; p++) {
    const t = Number(v.toPrecision(p));
    if (Math.fround(t) === v) return String(t);
  }
  return String(v);
}
const doubleText = (v: number) => (Object.is(v, -0) ? '-0' : String(v));
const jsonNumber = (v: number): number | string => (Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : String(v));

/** Two's complement big-endian unscaled integer, as a decimal string with `scale` fraction digits. */
function decimalText(b: Uint8Array, scale: number): string {
  let neg = false, digits: string;
  if (b.length === 0) digits = '0';
  else if (b.length <= 6) {
    let n = 0;
    for (let i = 0; i < b.length; i++) n = n * 256 + b[i];
    if (b[0] & 0x80) n -= 2 ** (8 * b.length);
    neg = n < 0;
    digits = String(Math.abs(n));
  } else {
    let n = 0n;
    for (let i = 0; i < b.length; i++) n = (n << 8n) | BigInt(b[i]);
    if (b[0] & 0x80) n -= 1n << BigInt(8 * b.length);
    neg = n < 0n;
    digits = (neg ? -n : n).toString();
  }
  if (scale > 0) {
    if (digits.length <= scale) digits = digits.padStart(scale + 1, '0');
    digits = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  } else if (scale < 0 && digits !== '0') digits += '0'.repeat(-scale);
  return neg ? '-' + digits : digits;
}

function uuidText(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < 16; i++) { s += HEX[b[i]]; if (i === 3 || i === 5 || i === 7 || i === 9) s += '-'; }
  return s;
}

function durationParts(b: Uint8Array): [number, number, number] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return [dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true)];
}
function durationText(b: Uint8Array): string {
  if (b.length !== 12) return hex(b, 32);
  const [mo, d, ms] = durationParts(b);
  const parts: string[] = [];
  if (mo) parts.push(`${mo} mo`);
  if (d) parts.push(`${d} d`);
  if (ms || parts.length === 0) {
    const frac = ms % 1000;
    parts.push(`${Math.floor(ms / 1000)}${frac ? '.' + padN(frac, 3).replace(/0+$/, '') : ''} s`);
  }
  return parts.join(' ');
}

const NESTED_MAX = 200;
const clip = (s: string) => (s.length > NESTED_MAX ? s.slice(0, NESTED_MAX) + '…' : s);

// ---------------------------------------------------------------------------------------------- codecs

export interface Codec { display(v: unknown): string; json(v: unknown): unknown; key(v: unknown): SortKey }

/** Value classes a union branch can be told apart by. */
type Klass = 'null' | 'boolean' | 'number' | 'bigint' | 'string' | 'bytes' | 'array' | 'object';
interface Node extends Codec {
  klass: Klass[];
  /** For record branches: field names, used to pick among several record branches. */
  fields?: string[];
  isMap?: boolean;
  /** For number branches: true when integral (int/long based). */
  integral?: boolean;
  fixedSize?: number;
}

const NULL_NODE: Node = { klass: ['null'], display: () => '', json: () => null, key: () => null };

export function compileColumn(schema: AvroSchema, named: Map<string, any>): Codec {
  const cache = new Map<any, Node>();
  const nodeOf = (raw: AvroSchema, ns: string): Node => {
    if (Array.isArray(raw)) return unionNode(raw.map((b) => nodeOf(b, ns)));
    const s: any = resolve(raw, named, ns);
    if (typeof s === 'string') return primitiveNode(s);
    if (Array.isArray(s)) return nodeOf(s, ns);
    const cached = cache.get(s);
    if (cached) return cached;
    const lt = logicalOf(s);
    if (lt) return logicalNode(s, lt);
    switch (s.type) {
      case 'array': {
        const item = nodeOf(s.items, ns);
        const json = (v: unknown) => (v as unknown[]).map(item.json);
        return nestedNode(['array'], json);
      }
      case 'map': {
        const val = nodeOf(s.values, ns);
        const json = (v: unknown) => {
          const o = v as Record<string, unknown>, out: Record<string, unknown> = {};
          for (const k in o) out[k] = val.json(o[k]);
          return out;
        };
        const n = nestedNode(['object'], json);
        n.isMap = true;
        return n;
      }
      case 'enum': {
        const n: Node = { klass: ['string'], display: (v) => v as string, json: (v) => v, key: (v) => v as string };
        cache.set(s, n);
        return n;
      }
      case 'fixed': {
        const n = primitiveNode('bytes');
        const fn: Node = { ...n, fixedSize: s.size };
        cache.set(s, fn);
        return fn;
      }
      case 'record': case 'error': {
        // Placeholder first so recursive references resolve to this node.
        const fields: { name: string; node: Node }[] = [];
        const json = (v: unknown) => {
          const o = v as Record<string, unknown>, out: Record<string, unknown> = {};
          for (let i = 0; i < fields.length; i++) out[fields[i].name] = fields[i].node.json(o[fields[i].name]);
          return out;
        };
        const n = nestedNode(['object'], json);
        n.fields = (s.fields ?? []).map((f: any) => f.name);
        cache.set(s, n);
        const space = spaceOf(s, ns);
        for (const f of s.fields ?? []) fields.push({ name: f.name, node: nodeOf(f.type, space) });
        return n;
      }
      default:
        return primitiveNode(baseType(s));
    }
  };
  const top = nodeOf(schema, '');
  return { display: top.display, json: top.json, key: top.key };
}

function nestedNode(klass: Klass[], json: (v: unknown) => unknown): Node {
  return {
    klass,
    json,
    display: (v) => clip(JSON.stringify(json(v))),
    key: (v) => JSON.stringify(json(v)),
  };
}

const str = (v: unknown) => String(v);

function primitiveNode(t: string): Node {
  switch (t) {
    case 'null': return NULL_NODE;
    case 'boolean': return { klass: ['boolean'], display: str, json: (v) => v, key: (v) => v as boolean };
    case 'int': return { klass: ['number'], integral: true, display: str, json: (v) => v, key: (v) => v as number };
    case 'long': return {
      klass: ['number', 'bigint'], integral: true, display: str,
      json: (v) => (typeof v === 'bigint' ? v.toString() : v), key: (v) => v as number | bigint,
    };
    case 'float': return {
      klass: ['number'], display: (v) => float32Text(v as number),
      json: (v) => (Number.isFinite(v) ? Number(float32Text(v as number)) : String(v)), key: (v) => v as number,
    };
    case 'double': return { klass: ['number'], display: (v) => doubleText(v as number), json: (v) => jsonNumber(v as number), key: (v) => v as number };
    case 'bytes': return { klass: ['bytes'], display: (v) => hex(v as Uint8Array, 32), json: (v) => hex(v as Uint8Array), key: (v) => hex(v as Uint8Array) };
    case 'string': return { klass: ['string'], display: (v) => v as string, json: (v) => v, key: (v) => v as string };
    default: // unresolved reference or unknown type: show what we can
      return { klass: ['null', 'boolean', 'number', 'bigint', 'string', 'bytes', 'array', 'object'], display: genericDisplay, json: genericJson, key: (v) => genericKey(v) };
  }
}

function genericJson(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return jsonNumber(v);
  if (v instanceof Uint8Array) return hex(v);
  if (Array.isArray(v)) return v.map(genericJson);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k in v as object) out[k] = genericJson((v as any)[k]);
    return out;
  }
  return v;
}
function genericDisplay(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Uint8Array) return hex(v, 32);
  if (typeof v === 'object') return clip(JSON.stringify(genericJson(v)));
  return String(v);
}
function genericKey(v: unknown): SortKey {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string' || typeof v === 'boolean') return v;
  if (v instanceof Uint8Array) return hex(v);
  return JSON.stringify(genericJson(v));
}

function logicalNode(s: any, lt: string): Node {
  const integral = true;
  const raw = (v: unknown) => v as number | bigint;
  const ts = (perSec: number, digits: number, z: string): Node => {
    const f = (v: unknown) => timestamp(v as number | bigint, perSec, digits, z);
    return { klass: ['number', 'bigint'], integral, display: f, json: f, key: raw };
  };
  switch (lt) {
    case 'date': {
      const f = (v: unknown) => civil(v as number);
      return { klass: ['number'], integral, display: f, json: f, key: raw };
    }
    case 'time-millis': {
      const f = (v: unknown) => timeOf(v as number, 1000, 3);
      return { klass: ['number'], integral, display: f, json: f, key: raw };
    }
    case 'time-micros': {
      const f = (v: unknown) => timeOf(v as number, 1e6, 6);
      return { klass: ['number', 'bigint'], integral, display: f, json: f, key: raw };
    }
    case 'timestamp-millis': return ts(1000, 3, 'Z');
    case 'timestamp-micros': return ts(1e6, 6, 'Z');
    case 'timestamp-nanos': return ts(1e9, 9, 'Z');
    case 'local-timestamp-millis': return ts(1000, 3, '');
    case 'local-timestamp-micros': return ts(1e6, 6, '');
    case 'local-timestamp-nanos': return ts(1e9, 9, '');
    case 'decimal': {
      const scale: number = Number.isInteger(s.scale) ? s.scale : 0;
      const f = (v: unknown) => decimalText(v as Uint8Array, scale);
      return { klass: ['bytes'], fixedSize: s.type === 'fixed' ? s.size : undefined, display: f, json: f, key: (v) => parseFloat(f(v)) };
    }
    case 'uuid': {
      if (s.type === 'fixed') {
        const f = (v: unknown) => uuidText(v as Uint8Array);
        return { klass: ['bytes'], fixedSize: 16, display: f, json: f, key: f };
      }
      const f = (v: unknown) => (v as string).toLowerCase();
      return { klass: ['string'], display: f, json: f, key: f };
    }
    case 'duration': {
      const f = (v: unknown) => durationText(v as Uint8Array);
      const key = (v: unknown) => {
        const b = v as Uint8Array;
        if (b.length !== 12) return hex(b);
        const [mo, d, ms] = durationParts(b);
        return mo * 2592000000 + d * 86400000 + ms; // 30-day months: ordering only
      };
      return { klass: ['bytes'], fixedSize: 12, display: f, json: f, key };
    }
  }
  return primitiveNode(baseType(s));
}

function klassOf(v: unknown): Klass {
  if (v === null || v === undefined) return 'null';
  switch (typeof v) {
    case 'boolean': return 'boolean';
    case 'number': return 'number';
    case 'bigint': return 'bigint';
    case 'string': return 'string';
  }
  if (v instanceof Uint8Array) return 'bytes';
  if (Array.isArray(v)) return 'array';
  return 'object';
}

/** A union: the decoder unwraps the branch, so pick one from the JS value's class (and shape, for objects). */
function unionNode(branches: Node[]): Node {
  const byKlass = new Map<Klass, Node[]>();
  for (const b of branches) for (const k of b.klass) {
    const list = byKlass.get(k) ?? [];
    if (!list.includes(b)) list.push(b);
    byKlass.set(k, list);
  }
  const fallback = primitiveNode('');
  const pick = (v: unknown): Node => {
    const k = klassOf(v);
    if (k === 'null') return NULL_NODE;
    const list = byKlass.get(k);
    if (!list) return fallback;
    if (list.length === 1) return list[0];
    if (k === 'number') {
      const int = Number.isInteger(v);
      return list.find((b) => !!b.integral === int) ?? list[0];
    }
    if (k === 'bytes') {
      const n = (v as Uint8Array).length;
      return list.find((b) => b.fixedSize === n) ?? list.find((b) => b.fixedSize === undefined) ?? list[0];
    }
    if (k === 'object') return pickObject(list, v as Record<string, unknown>);
    return list[0];
  };
  const kl = Array.from(byKlass.keys());
  if (!kl.includes('null')) kl.push('null');
  return {
    klass: kl,
    display: (v) => pick(v).display(v),
    json: (v) => pick(v).json(v),
    key: (v) => pick(v).key(v),
  };
}

function pickObject(list: Node[], o: Record<string, unknown>): Node {
  const keys = Object.keys(o);
  let best: Node | undefined, bestScore = -Infinity;
  for (const b of list) {
    if (!b.fields) continue;
    let hit = 0;
    for (const k of keys) if (b.fields.includes(k)) hit++;
    const exact = hit === keys.length && hit === b.fields.length;
    const score = exact ? 1e9 : hit * 2 - (keys.length - hit) - (b.fields.length - hit);
    if (score > bestScore) { bestScore = score; best = b; }
  }
  if (best && bestScore === 1e9) return best;
  return list.find((b) => b.isMap) ?? best ?? list[0];
}
