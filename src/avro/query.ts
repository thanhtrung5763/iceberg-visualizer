// Filter expressions for the Avro viewer: a small SQL-ish language compiled to a fast row predicate.
//
//   expr       := term (OR term)*
//   term       := factor (AND factor)*
//   factor     := NOT factor | '(' expr ')' | comparison
//   comparison := column op value                      op: = == != <> < <= > >=
//               | column [NOT] IN '(' value (',' value)* ')'
//               | column IS [NOT] EMPTY | column IS [NOT] NULL
//               | column (CONTAINS | NOT CONTAINS | STARTS WITH | ENDS WITH) value
//               | column MATCHES /regex/flags          (or a quoted string pattern)
//
// Keywords are case-insensitive. Runs in Node and browsers (no Node-only APIs).
import type { ColumnKind, SortKey } from './model';

export interface QueryColumn {
  name: string;
  kind: ColumnKind;
  /** For date/time/timestamp: what the raw key counts. Defaults: date → days, time → time-micros, timestamp → micros. */
  unit?: 'days' | 'millis' | 'micros' | 'nanos' | 'time-millis' | 'time-micros';
}

export interface Cell {
  key: SortKey;
  text: string;
}

export type Predicate = (cell: (column: number) => Cell) => boolean;

export class FilterError extends Error {
  constructor(
    message: string,
    readonly pos: number,
  ) {
    super(message);
    this.name = 'FilterError';
  }
}

// ---------------------------------------------------------------------------------------------
// Ordering

const SURR = 0xd800;

/** Compares two strings by Unicode code point (JS `<` compares UTF-16 code units). */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= SURR && y >= SURR) {
      // Surrogates (astral code points) sort above U+E000..U+FFFF.
      x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
      y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
    }
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function rank(k: SortKey): number {
  if (k === null) return 0;
  switch (typeof k) {
    case 'boolean':
      return 1;
    case 'number':
    case 'bigint':
      return 2;
    default:
      return 3;
  }
}

/** number vs bigint, exactly. NaN sorts after every other number. */
function compareNumBig(a: number, b: bigint): number {
  if (a !== a) return 1;
  if (a === Infinity) return 1;
  if (a === -Infinity) return -1;
  const fl = Math.floor(a);
  const bf = BigInt(fl);
  if (fl === a) return bf < b ? -1 : bf > b ? 1 : 0;
  return bf < b ? -1 : 1;
}

/** Total order on keys: null < boolean < numbers (number/bigint compared exactly) < strings (by code point). */
export function compareKeys(a: SortKey, b: SortKey): number {
  const ta = typeof a;
  if (ta === 'number' && typeof b === 'number') {
    const x = a as number;
    const y = b as number;
    if (x < y) return -1;
    if (x > y) return 1;
    if (x === y) return 0;
    // NaN involved
    const xn = x !== x;
    const yn = y !== y;
    return xn === yn ? 0 : xn ? 1 : -1;
  }
  if (ta === 'string' && typeof b === 'string') return compareCodePoints(a as string, b);
  if (ta === 'bigint' && typeof b === 'bigint') return (a as bigint) < b ? -1 : (a as bigint) > b ? 1 : 0;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return 0;
  if (ra === 1) return a === b ? 0 : a ? 1 : -1;
  // mixed number/bigint
  if (ta === 'number') return compareNumBig(a as number, b as bigint);
  return -compareNumBig(b as number, a as bigint);
}

// ---------------------------------------------------------------------------------------------
// Lexer

type TokType = 'word' | 'lit' | 'dq' | 'sq' | 'bt' | 'op' | 'lp' | 'rp' | 'comma' | 'eof';

interface Tok {
  type: TokType;
  /** Unescaped text (for quoted tokens), the word itself, or the operator. */
  value: string;
  pos: number;
  end: number;
}

const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isIdentChar = (c: number) => isIdentStart(c) || isDigit(c) || c === 46;
/** Characters of a bare literal that starts with a digit/sign: numbers, ISO dates, times, timestamps. */
const isLitChar = (c: number) => isIdentChar(c) || c === 58 || c === 43 || c === 45;

class Lexer {
  private i = 0;
  private peeked: Tok | null = null;
  constructor(readonly src: string) {}

  get offset(): number {
    return this.peeked ? this.peeked.pos : this.i;
  }

  peek(): Tok {
    if (!this.peeked) this.peeked = this.lex();
    return this.peeked;
  }

  next(): Tok {
    const t = this.peek();
    this.peeked = null;
    return t;
  }

  private skipWs(): void {
    const s = this.src;
    while (this.i < s.length) {
      const c = s.charCodeAt(this.i);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.i++;
      else break;
    }
  }

  private lex(): Tok {
    this.skipWs();
    const s = this.src;
    const start = this.i;
    if (start >= s.length) return { type: 'eof', value: '', pos: start, end: start };
    const ch = s[start];
    const c = s.charCodeAt(start);
    const tok = (type: TokType, value: string, len: number): Tok => {
      this.i = start + len;
      return { type, value, pos: start, end: this.i };
    };
    switch (ch) {
      case '(':
        return tok('lp', ch, 1);
      case ')':
        return tok('rp', ch, 1);
      case ',':
        return tok('comma', ch, 1);
      case '=':
        return s[start + 1] === '=' ? tok('op', '=', 2) : tok('op', '=', 1);
      case '!':
        if (s[start + 1] === '=') return tok('op', '!=', 2);
        throw new FilterError("unexpected '!' — did you mean '!='?", start);
      case '<':
        if (s[start + 1] === '=') return tok('op', '<=', 2);
        if (s[start + 1] === '>') return tok('op', '!=', 2);
        return tok('op', '<', 1);
      case '>':
        return s[start + 1] === '=' ? tok('op', '>=', 2) : tok('op', '>', 1);
      case '"':
        return this.quoted('dq', '"');
      case "'":
        return this.quoted('sq', "'");
      case '`':
        return this.quoted('bt', '`');
    }
    const c1 = s.charCodeAt(start + 1);
    if (isDigit(c) || ((ch === '-' || ch === '+' || ch === '.') && (isDigit(c1) || (c1 === 46 && isDigit(s.charCodeAt(start + 2)))))) {
      let j = start + 1;
      while (j < s.length && isLitChar(s.charCodeAt(j))) j++;
      return tok('lit', s.slice(start, j), j - start);
    }
    if (isIdentStart(c)) {
      let j = start + 1;
      while (j < s.length && isIdentChar(s.charCodeAt(j))) j++;
      return tok('word', s.slice(start, j), j - start);
    }
    throw new FilterError(`unexpected character '${ch}'`, start);
  }

  private quoted(type: TokType, q: string): Tok {
    const s = this.src;
    const start = this.i;
    let out = '';
    let j = start + 1;
    while (j < s.length) {
      const ch = s[j];
      if (ch === q) {
        if (s[j + 1] === q) {
          // doubled quote = literal quote (SQL style)
          out += q;
          j += 2;
          continue;
        }
        this.i = j + 1;
        return { type, value: out, pos: start, end: this.i };
      }
      if (ch === '\\' && j + 1 < s.length) {
        const e = s[j + 1];
        j += 2;
        switch (e) {
          case 'n':
            out += '\n';
            break;
          case 't':
            out += '\t';
            break;
          case 'r':
            out += '\r';
            break;
          case '0':
            out += '\0';
            break;
          case 'u': {
            const m = /^(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/.exec(s.slice(j));
            if (!m) throw new FilterError('bad \\u escape', j - 2);
            out += String.fromCodePoint(parseInt(m[1] ?? m[2], 16));
            j += m[0].length;
            break;
          }
          default:
            out += e;
        }
        continue;
      }
      out += ch;
      j++;
    }
    throw new FilterError(`unterminated ${q === '`' ? 'backticked name' : 'string'} (missing ${q})`, start);
  }

  /** The next non-space character, without lexing it. */
  peekChar(): string {
    if (this.peeked) return this.src[this.peeked.pos];
    this.skipWs();
    return this.src[this.i] ?? '';
  }

  /** Reads /pattern/flags at the current position (called right after MATCHES). */
  regex(): { source: string; flags: string; pos: number } {
    if (this.peeked) throw new Error('regex() after peek()');
    this.skipWs();
    const s = this.src;
    const start = this.i;
    if (s[start] !== '/') throw new FilterError('expected /regex/ after MATCHES', start);
    let j = start + 1;
    let inClass = false;
    while (j < s.length) {
      const ch = s[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) break;
      j++;
    }
    if (j >= s.length) throw new FilterError('unterminated regex (missing /)', start);
    const source = s.slice(start + 1, j);
    j++;
    const fs = j;
    while (j < s.length && /[a-z]/i.test(s[j])) j++;
    this.i = j;
    return { source, flags: s.slice(fs, j), pos: start };
  }
}

// ---------------------------------------------------------------------------------------------
// Literals

interface Literal {
  /** How it was written: 'string' (quoted), 'word' (bare identifier), 'lit' (bare number/date). */
  form: 'string' | 'word' | 'lit';
  raw: string;
  pos: number;
}

/** A numeric literal in the column's units: `num` approximates it; `big`/`frac` describe it exactly as floor + fraction. */
interface NumLit {
  num: number;
  big: bigint;
  frac: boolean;
}

const NUM_RE = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const INT_RE = /^[-+]?\d+$/;
const DATE_RE = /^(\d{4,})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|[-+]\d{2}(?::?\d{2})?)?$/i;
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?$/;

/** a / b (b > 0) as floor + fraction. */
function floorDiv(a: bigint, b: bigint): NumLit {
  let q = a / b;
  let r = a % b;
  if (r < 0n) {
    q -= 1n;
    r += b;
  }
  return { num: Number(q) + Number(r) / Number(b), big: q, frac: r !== 0n };
}

function fromBig(b: bigint): NumLit {
  return { num: Number(b), big: b, frac: false };
}

function parseNumber(raw: string): NumLit | null {
  if (!NUM_RE.test(raw)) return null;
  if (INT_RE.test(raw)) return fromBig(BigInt(raw));
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const fl = Math.floor(num);
  return { num, big: BigInt(fl), frac: fl !== num };
}

const NS_PER_DAY = 86_400_000_000_000n;

function fracNanos(f: string | undefined): bigint {
  return f ? BigInt((f + '000000000').slice(0, 9)) : 0n;
}

/** Parses an ISO date/timestamp into nanoseconds since the epoch (UTC unless an offset is given). */
function parseIsoNanos(raw: string): { nanos: bigint; hasTime: boolean } | null {
  const m = DATE_RE.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  if (dt.getUTCDate() !== d) return null; // e.g. 2026-02-30
  const days = Math.round(dt.getTime() / 86_400_000);
  let nanos = BigInt(days) * NS_PER_DAY;
  const hasTime = m[4] !== undefined;
  if (hasTime) {
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const s = Number(m[6] ?? 0);
    if (h > 24 || mi > 59 || s > 60) return null;
    nanos += BigInt(h * 3600 + mi * 60 + s) * 1_000_000_000n + fracNanos(m[7]);
  }
  const off = m[8];
  if (off && off.toUpperCase() !== 'Z') {
    const sign = off[0] === '-' ? -1n : 1n;
    const digits = off.slice(1).replace(':', '');
    const oh = BigInt(digits.slice(0, 2));
    const om = BigInt(digits.slice(2) || '0');
    nanos -= sign * (oh * 3600n + om * 60n) * 1_000_000_000n;
  }
  return { nanos, hasTime };
}

function parseTimeNanos(raw: string): bigint | null {
  const m = TIME_RE.exec(raw);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3] ?? 0);
  if (h > 24 || mi > 59 || s > 60) return null;
  return BigInt(h * 3600 + mi * 60 + s) * 1_000_000_000n + fracNanos(m[4]);
}

const NUMERIC_KINDS = new Set<ColumnKind>(['number', 'bigint', 'decimal', 'date', 'time', 'timestamp', 'duration']);

function unitDivisor(col: QueryColumn): bigint {
  switch (col.kind) {
    case 'date':
      return NS_PER_DAY;
    case 'time':
      return col.unit === 'time-millis' || col.unit === 'millis' ? 1_000_000n : 1_000n;
    default:
      return col.unit === 'millis' ? 1_000_000n : col.unit === 'nanos' ? 1n : col.unit === 'days' ? NS_PER_DAY : 1_000n;
  }
}

/** Converts a literal to the column's numeric units, or throws a FilterError. */
function numericLiteral(lit: Literal, col: QueryColumn): NumLit {
  const n = parseNumber(lit.raw);
  if (n) return n;
  if (col.kind === 'date' || col.kind === 'timestamp') {
    const iso = parseIsoNanos(lit.raw);
    if (iso) return floorDiv(iso.nanos, unitDivisor(col));
    throw new FilterError(`expected a date${col.kind === 'timestamp' ? ' or timestamp (2026-03-01T10:00:00Z)' : ' (2026-03-01)'} or a number for column '${col.name}', got '${lit.raw}'`, lit.pos);
  }
  if (col.kind === 'time') {
    const t = parseTimeNanos(lit.raw);
    if (t !== null) return floorDiv(t, unitDivisor(col));
    throw new FilterError(`expected a time (10:30:00) or a number for column '${col.name}', got '${lit.raw}'`, lit.pos);
  }
  throw new FilterError(`expected a number for column '${col.name}' (${col.kind}), got '${lit.raw}'`, lit.pos);
}

function booleanLiteral(lit: Literal, col: QueryColumn): boolean {
  const r = lit.raw.toLowerCase();
  if (r === 'true' || r === '1') return true;
  if (r === 'false' || r === '0') return false;
  throw new FilterError(`expected true or false for column '${col.name}', got '${lit.raw}'`, lit.pos);
}

/** Exact comparison of a key (number, bigint or numeric string) with a numeric literal; NaN when not comparable. */
function cmpNum(key: SortKey, lit: NumLit): number {
  if (typeof key === 'number') return key < lit.num ? -1 : key > lit.num ? 1 : key === lit.num ? 0 : NaN;
  if (typeof key === 'bigint') return key < lit.big ? -1 : key > lit.big ? 1 : lit.frac ? -1 : 0;
  if (typeof key === 'string') {
    const n = Number(key);
    return n < lit.num ? -1 : n > lit.num ? 1 : n === lit.num ? 0 : NaN;
  }
  if (typeof key === 'boolean') {
    const n = key ? 1 : 0;
    return n < lit.num ? -1 : n > lit.num ? 1 : 0;
  }
  return NaN;
}

// ---------------------------------------------------------------------------------------------
// Parser / compiler

type Op = '=' | '!=' | '<' | '<=' | '>' | '>=';

interface Node {
  pred: Predicate;
  text: string;
  /** 0 = OR, 1 = AND, 2 = atom/NOT (for minimal parentheses in describe()). */
  prec: number;
}

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'is', 'empty', 'null', 'contains', 'starts', 'ends', 'with', 'matches', 'true', 'false']);

function quoteName(name: string): string {
  if (/^[A-Za-z_$][\w.$]*$/.test(name) && !KEYWORDS.has(name.toLowerCase())) return name;
  return '"' + name.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function quoteString(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r') + '"';
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

class Parser {
  private lx: Lexer;
  readonly used = new Set<number>();

  constructor(
    src: string,
    private readonly columns: QueryColumn[],
  ) {
    this.lx = new Lexer(src);
  }

  parse(): Node {
    if (this.lx.peek().type === 'eof') throw new FilterError('empty filter', 0);
    const node = this.expr();
    const t = this.lx.peek();
    if (t.type === 'rp') throw new FilterError("unbalanced ')' — no matching '('", t.pos);
    if (t.type !== 'eof') throw new FilterError(`expected AND, OR or the end of the filter, got '${this.lx.src.slice(t.pos, t.end)}'`, t.pos);
    return node;
  }

  private isWord(t: Tok, w: string): boolean {
    return t.type === 'word' && t.value.toLowerCase() === w;
  }

  private expectWord(w: string): Tok {
    const t = this.lx.next();
    if (!this.isWord(t, w)) throw new FilterError(`expected ${w.toUpperCase()}, got ${this.show(t)}`, t.pos);
    return t;
  }

  private show(t: Tok): string {
    return t.type === 'eof' ? 'the end of the filter' : `'${this.lx.src.slice(t.pos, t.end)}'`;
  }

  private expr(): Node {
    const parts = [this.term()];
    while (this.isWord(this.lx.peek(), 'or')) {
      this.lx.next();
      parts.push(this.term());
    }
    if (parts.length === 1) return parts[0];
    const preds = parts.map((p) => p.pred);
    let pred: Predicate;
    if (preds.length === 2) {
      const [a, b] = preds;
      pred = (c) => a(c) || b(c);
    } else {
      pred = (c) => {
        for (let i = 0; i < preds.length; i++) if (preds[i](c)) return true;
        return false;
      };
    }
    return { pred, text: parts.map((p) => p.text).join(' OR '), prec: 0 };
  }

  private term(): Node {
    const parts = [this.factor()];
    while (this.isWord(this.lx.peek(), 'and')) {
      this.lx.next();
      parts.push(this.factor());
    }
    if (parts.length === 1) return parts[0];
    const preds = parts.map((p) => p.pred);
    let pred: Predicate;
    if (preds.length === 2) {
      const [a, b] = preds;
      pred = (c) => a(c) && b(c);
    } else {
      pred = (c) => {
        for (let i = 0; i < preds.length; i++) if (!preds[i](c)) return false;
        return true;
      };
    }
    return { pred, text: parts.map((p) => (p.prec < 1 ? `(${p.text})` : p.text)).join(' AND '), prec: 1 };
  }

  private factor(): Node {
    const t = this.lx.peek();
    if (this.isWord(t, 'not')) {
      this.lx.next();
      const inner = this.factor();
      const p = inner.pred;
      return { pred: (c) => !p(c), text: `NOT ${inner.prec < 2 || inner.text.startsWith('NOT ') ? `(${inner.text})` : inner.text}`, prec: 2 };
    }
    if (t.type === 'lp') {
      this.lx.next();
      const inner = this.expr();
      const close = this.lx.next();
      if (close.type !== 'rp') {
        if (close.type === 'eof') throw new FilterError("unbalanced '(' — missing ')'", t.pos);
        throw new FilterError(`expected ')' or AND/OR, got ${this.show(close)}`, close.pos);
      }
      return inner;
    }
    return this.comparison();
  }

  private resolveColumn(t: Tok): number {
    const name = t.value;
    const cols = this.columns;
    for (let i = 0; i < cols.length; i++) if (cols[i].name === name) return i;
    const lower = name.toLowerCase();
    for (let i = 0; i < cols.length; i++) if (cols[i].name.toLowerCase() === lower) return i;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < cols.length; i++) {
      const d = levenshtein(lower, cols[i].name.toLowerCase());
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const limit = Math.max(2, Math.floor(name.length / 2));
    const hint = best >= 0 && bestD <= limit ? ` — did you mean '${cols[best].name}'?` : '';
    throw new FilterError(`unknown column '${name}'${hint}`, t.pos);
  }

  private value(): Literal {
    const t = this.lx.next();
    switch (t.type) {
      case 'dq':
      case 'sq':
        return { form: 'string', raw: t.value, pos: t.pos };
      case 'word':
        return { form: 'word', raw: t.value, pos: t.pos };
      case 'lit':
        return { form: 'lit', raw: t.value, pos: t.pos };
      default:
        throw new FilterError(`expected a value, got ${this.show(t)}`, t.pos);
    }
  }

  private showValue(lit: Literal, col: QueryColumn): string {
    if (lit.form === 'string') {
      if (NUMERIC_KINDS.has(col.kind) && parseNumber(lit.raw)) return lit.raw;
      return quoteString(lit.raw);
    }
    if (lit.form === 'word') {
      const l = lit.raw.toLowerCase();
      if (l === 'true' || l === 'false' || l === 'null') return l;
      return quoteString(lit.raw);
    }
    return lit.raw;
  }

  private comparison(): Node {
    const ct = this.lx.next();
    if (ct.type !== 'word' && ct.type !== 'dq' && ct.type !== 'bt') {
      if (ct.type === 'rp') throw new FilterError("unbalanced ')' — no matching '('", ct.pos);
      throw new FilterError(`expected a column name, got ${this.show(ct)}`, ct.pos);
    }
    if (ct.type === 'word' && KEYWORDS.has(ct.value.toLowerCase()) && !this.columns.some((c) => c.name.toLowerCase() === ct.value.toLowerCase())) {
      throw new FilterError(`expected a column name, got keyword '${ct.value}'`, ct.pos);
    }
    const idx = this.resolveColumn(ct);
    this.used.add(idx);
    const col = this.columns[idx];
    const cname = quoteName(col.name);
    const t = this.lx.next();
    if (t.type === 'op') {
      const lit = this.value();
      return { pred: compileCompare(idx, col, t.value as Op, lit), text: `${cname} ${t.value} ${this.showValue(lit, col)}`, prec: 2 };
    }
    if (t.type === 'word') {
      const w = t.value.toLowerCase();
      switch (w) {
        case 'in':
          return this.inList(idx, col, cname, false);
        case 'not': {
          const n = this.lx.next();
          if (this.isWord(n, 'in')) return this.inList(idx, col, cname, true);
          if (this.isWord(n, 'contains')) {
            const lit = this.value();
            const p = compileText(idx, 'contains', lit.raw);
            return { pred: (c) => c(idx).key !== null && !p(c), text: `${cname} NOT CONTAINS ${quoteString(lit.raw)}`, prec: 2 };
          }
          throw new FilterError(`expected IN or CONTAINS after NOT, got ${this.show(n)}`, n.pos);
        }
        case 'is': {
          let neg = false;
          let n = this.lx.next();
          if (this.isWord(n, 'not')) {
            neg = true;
            n = this.lx.next();
          }
          const kw = n.type === 'word' ? n.value.toLowerCase() : '';
          let pred: Predicate;
          if (kw === 'null') {
            pred = neg ? (c) => c(idx).key !== null : (c) => c(idx).key === null;
          } else if (kw === 'empty') {
            pred = neg
              ? (c) => {
                  const v = c(idx);
                  return v.key !== null && v.text !== '';
                }
              : (c) => {
                  const v = c(idx);
                  return v.key === null || v.text === '';
                };
          } else throw new FilterError(`expected NULL or EMPTY after IS${neg ? ' NOT' : ''}, got ${this.show(n)}`, n.pos);
          return { pred, text: `${cname} IS ${neg ? 'NOT ' : ''}${kw.toUpperCase()}`, prec: 2 };
        }
        case 'contains': {
          const lit = this.value();
          return { pred: compileText(idx, 'contains', lit.raw), text: `${cname} CONTAINS ${quoteString(lit.raw)}`, prec: 2 };
        }
        case 'starts':
        case 'ends': {
          this.expectWord('with');
          const lit = this.value();
          return { pred: compileText(idx, w, lit.raw), text: `${cname} ${w.toUpperCase()} WITH ${quoteString(lit.raw)}`, prec: 2 };
        }
        case 'matches': {
          let source: string;
          let flags: string;
          let pos: number;
          const ch = this.lx.peekChar();
          if (ch === '"' || ch === "'") {
            const pk = this.lx.next();
            source = pk.value;
            flags = '';
            pos = pk.pos;
          } else {
            ({ source, flags, pos } = this.lx.regex());
          }
          const clean = flags.replace(/[gy]/g, '');
          let re: RegExp;
          try {
            re = new RegExp(source, clean);
          } catch (e) {
            throw new FilterError(`bad regex: ${(e as Error).message}`, pos);
          }
          const pred: Predicate = (c) => {
            const v = c(idx);
            return v.key !== null && re.test(v.text);
          };
          return { pred, text: `${cname} MATCHES /${source}/${clean}`, prec: 2 };
        }
      }
    }
    throw new FilterError(`expected an operator after column '${col.name}' (=, !=, <, >, IN, IS, CONTAINS, STARTS WITH, ENDS WITH, MATCHES), got ${this.show(t)}`, t.pos);
  }

  private inList(idx: number, col: QueryColumn, cname: string, neg: boolean): Node {
    const lp = this.lx.next();
    if (lp.type !== 'lp') throw new FilterError(`expected '(' after IN, got ${this.show(lp)}`, lp.pos);
    const lits: Literal[] = [this.value()];
    for (;;) {
      const t = this.lx.next();
      if (t.type === 'rp') break;
      if (t.type === 'comma') {
        lits.push(this.value());
        continue;
      }
      if (t.type === 'eof') throw new FilterError("unbalanced '(' — missing ')'", lp.pos);
      throw new FilterError(`expected ',' or ')' in IN list, got ${this.show(t)}`, t.pos);
    }
    const inner = compileIn(idx, col, lits);
    const pred: Predicate = neg ? (c) => c(idx).key !== null && !inner(c) : inner;
    return { pred, text: `${cname} ${neg ? 'NOT IN' : 'IN'} (${lits.map((l) => this.showValue(l, col)).join(', ')})`, prec: 2 };
  }
}

const isNullLit = (lit: Literal) => lit.form === 'word' && lit.raw.toLowerCase() === 'null';

function compileCompare(idx: number, col: QueryColumn, op: Op, lit: Literal): Predicate {
  if (isNullLit(lit)) {
    if (op === '=') return (c) => c(idx).key === null;
    if (op === '!=') return (c) => c(idx).key !== null;
    throw new FilterError(`'${op} null' never matches — use IS NULL / IS NOT NULL`, lit.pos);
  }
  if (NUMERIC_KINDS.has(col.kind)) {
    const n = numericLiteral(lit, col);
    switch (op) {
      case '=':
        return (c) => cmpNum(c(idx).key, n) === 0;
      case '!=':
        return (c) => {
          const k = c(idx).key;
          if (k === null) return false;
          const r = cmpNum(k, n);
          return r === r && r !== 0;
        };
      case '<':
        return (c) => cmpNum(c(idx).key, n) < 0;
      case '<=':
        return (c) => cmpNum(c(idx).key, n) <= 0;
      case '>':
        return (c) => cmpNum(c(idx).key, n) > 0;
      case '>=':
        return (c) => cmpNum(c(idx).key, n) >= 0;
    }
  }
  if (col.kind === 'boolean') {
    const b = booleanLiteral(lit, col);
    const bn = b ? 1 : 0;
    const cmp = (k: SortKey): number => (k === null ? NaN : (k === true || k === 1 || k === 'true' ? 1 : 0) - bn);
    switch (op) {
      case '=':
        return (c) => cmp(c(idx).key) === 0;
      case '!=':
        return (c) => {
          const r = cmp(c(idx).key);
          return r === r && r !== 0;
        };
      case '<':
        return (c) => cmp(c(idx).key) < 0;
      case '<=':
        return (c) => cmp(c(idx).key) <= 0;
      case '>':
        return (c) => cmp(c(idx).key) > 0;
      case '>=':
        return (c) => cmp(c(idx).key) >= 0;
    }
  }
  // text kinds
  const s = lit.raw;
  const low = s.toLowerCase();
  switch (op) {
    case '=':
      return (c) => {
        const v = c(idx);
        return v.key !== null && (v.text === s || v.text.toLowerCase() === low);
      };
    case '!=':
      return (c) => {
        const v = c(idx);
        return v.key !== null && v.text !== s && v.text.toLowerCase() !== low;
      };
    case '<':
      return (c) => {
        const v = c(idx);
        return v.key !== null && compareCodePoints(v.text, s) < 0;
      };
    case '<=':
      return (c) => {
        const v = c(idx);
        return v.key !== null && compareCodePoints(v.text, s) <= 0;
      };
    case '>':
      return (c) => {
        const v = c(idx);
        return v.key !== null && compareCodePoints(v.text, s) > 0;
      };
    case '>=':
      return (c) => {
        const v = c(idx);
        return v.key !== null && compareCodePoints(v.text, s) >= 0;
      };
  }
}

function compileText(idx: number, how: string, needle: string): Predicate {
  const low = needle.toLowerCase();
  switch (how) {
    case 'contains':
      return (c) => {
        const v = c(idx);
        return v.key !== null && (v.text.includes(needle) || v.text.toLowerCase().includes(low));
      };
    case 'starts':
      return (c) => {
        const v = c(idx);
        return v.key !== null && (v.text.startsWith(needle) || v.text.toLowerCase().startsWith(low));
      };
    default:
      return (c) => {
        const v = c(idx);
        return v.key !== null && (v.text.endsWith(needle) || v.text.toLowerCase().endsWith(low));
      };
  }
}

function compileIn(idx: number, col: QueryColumn, lits: Literal[]): Predicate {
  const hasNull = lits.some(isNullLit);
  const vals = lits.filter((l) => !isNullLit(l));
  let inner: Predicate;
  if (NUMERIC_KINDS.has(col.kind)) {
    const nums = new Set<number>();
    const bigs = new Set<bigint>();
    for (const l of vals) {
      const n = numericLiteral(l, col);
      nums.add(n.num);
      if (!n.frac) bigs.add(n.big);
    }
    inner = (c) => {
      const k = c(idx).key;
      if (typeof k === 'number') return nums.has(k);
      if (typeof k === 'bigint') return bigs.has(k);
      if (typeof k === 'string') return nums.has(Number(k));
      return false;
    };
  } else if (col.kind === 'boolean') {
    const set = new Set(vals.map((l) => booleanLiteral(l, col)));
    inner = (c) => {
      const k = c(idx).key;
      return k !== null && set.has(k === true || k === 1 || k === 'true');
    };
  } else {
    const set = new Set(vals.map((l) => l.raw.toLowerCase()));
    inner = (c) => {
      const v = c(idx);
      return v.key !== null && (set.has(v.text) || set.has(v.text.toLowerCase()));
    };
  }
  if (!hasNull) return inner;
  return (c) => c(idx).key === null || inner(c);
}

/** Parses and compiles a filter. Throws FilterError (with a character position) on bad input. */
export function parseFilter(expr: string, columns: QueryColumn[]): { predicate: Predicate; columns: number[] } {
  const p = new Parser(expr, columns);
  const node = p.parse();
  return { predicate: node.pred, columns: [...p.used].sort((a, b) => a - b) };
}

/** Normalised text of a filter for display: canonical keywords/operators, resolved column names, quoted strings. */
export function describeFilter(expr: string, columns: QueryColumn[]): string {
  return new Parser(expr, columns).parse().text;
}
