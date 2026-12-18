// Streaming per-column statistics for the Avro viewer ("profile column" / "profile all columns").
import type { ColumnKind, ColumnStats, SortKey } from './model';
import { compareKeys } from './query';

const NUMERIC = new Set<ColumnKind>(['number', 'bigint', 'decimal', 'date', 'time', 'timestamp', 'duration']);
const LENGTH = new Set<ColumnKind>(['string', 'enum', 'uuid', 'bytes']);

const TOP_N = 10;
const BINS = 20;

interface Entry {
  text: string;
  count: number;
}

export class StatsAccumulator {
  private readonly numeric: boolean;
  private readonly lengths: boolean;
  private readonly bytes: boolean;
  private readonly nested: boolean;
  private readonly distinctCap: number;
  private readonly sampleSize: number;

  private count = 0;
  private nulls = 0;
  private hasMin = false;
  private minKey: SortKey = null;
  private minText = '';
  private maxKey: SortKey = null;
  private maxText = '';

  private counts: Map<unknown, Entry> | null = new Map();

  private numCount = 0;
  private sum = 0;

  private lenCount = 0;
  private lenSum = 0;
  private lenMin = Infinity;
  private lenMax = -Infinity;

  private readonly sample: Float64Array;
  private seen = 0;
  private rng = 0x9e3779b9;

  constructor(
    private readonly column: string,
    private readonly kind: ColumnKind,
    opts?: { distinctCap?: number; sampleSize?: number },
  ) {
    this.numeric = NUMERIC.has(kind);
    this.lengths = LENGTH.has(kind);
    this.bytes = kind === 'bytes';
    this.nested = kind === 'nested';
    this.distinctCap = opts?.distinctCap ?? 100_000;
    this.sampleSize = Math.max(1, opts?.sampleSize ?? 10_000);
    this.sample = new Float64Array(this.numeric ? this.sampleSize : 0);
  }

  /** Mulberry32: a small deterministic PRNG, so the histogram is reproducible. */
  private random(): number {
    let t = (this.rng = (this.rng + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Records one row's value; a null key is a null value. */
  add(key: SortKey, text: string): void {
    this.count++;
    if (key === null) {
      this.nulls++;
      return;
    }

    // min / max
    if (!this.hasMin) {
      this.hasMin = true;
      this.minKey = this.maxKey = key;
      this.minText = this.maxText = text;
    } else if (typeof key === 'number' && typeof this.minKey === 'number' && typeof this.maxKey === 'number') {
      if (key < this.minKey) {
        this.minKey = key;
        this.minText = text;
      } else if (key > this.maxKey) {
        this.maxKey = key;
        this.maxText = text;
      }
    } else if (compareKeys(key, this.minKey) < 0) {
      this.minKey = key;
      this.minText = text;
    } else if (compareKeys(key, this.maxKey) > 0) {
      this.maxKey = key;
      this.maxText = text;
    }

    // distinct / top values
    const counts = this.counts;
    if (counts) {
      const k: unknown = this.nested ? text : key;
      const e = counts.get(k);
      if (e) e.count++;
      else if (counts.size >= this.distinctCap) this.counts = null;
      else counts.set(k, { text, count: 1 });
    }

    if (this.numeric) {
      const v = typeof key === 'number' ? key : typeof key === 'bigint' || typeof key === 'string' ? Number(key) : key ? 1 : 0;
      if (v === v) {
        this.numCount++;
        this.sum += v;
        // reservoir sample (Algorithm R)
        const n = ++this.seen;
        if (n <= this.sampleSize) this.sample[n - 1] = v;
        else {
          const j = Math.floor(this.random() * n);
          if (j < this.sampleSize) this.sample[j] = v;
        }
      }
    }

    if (this.lengths) {
      let len = text.length;
      if (this.bytes && len >= 2 && text.charCodeAt(0) === 48 && (text.charCodeAt(1) | 32) === 120) len = (len - 2) >> 1;
      this.lenCount++;
      this.lenSum += len;
      if (len < this.lenMin) this.lenMin = len;
      if (len > this.lenMax) this.lenMax = len;
    }
  }

  private topValues(): { value: string; count: number }[] | null {
    if (!this.counts) return null;
    // Linear selection of the N most frequent (ties: smaller text first).
    const top: Entry[] = [];
    const better = (a: Entry, b: Entry) => a.count > b.count || (a.count === b.count && a.text < b.text);
    for (const e of this.counts.values()) {
      if (top.length === TOP_N && !better(e, top[TOP_N - 1])) continue;
      let i = top.length < TOP_N ? top.length : TOP_N - 1;
      top[i] = e;
      while (i > 0 && better(top[i], top[i - 1])) {
        const t = top[i];
        top[i] = top[i - 1];
        top[i - 1] = t;
        i--;
      }
    }
    return top.map((e) => ({ value: e.text, count: e.count }));
  }

  private histogram(): { lo: number; hi: number; count: number }[] | null {
    const n = Math.min(this.seen, this.sampleSize);
    if (n < 2) return null;
    const s = this.sample;
    let lo = Infinity;
    let hi = -Infinity;
    let ints = true;
    for (let i = 0; i < n; i++) {
      const v = s[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
      if (ints && !Number.isInteger(v)) ints = false;
    }
    if (!(hi > lo) || !Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    // Small integer ranges get one bin per value instead of fractional bins.
    const unit = ints && hi - lo < BINS;
    const bins = unit ? hi - lo + 1 : BINS;
    const width = unit ? 1 : (hi - lo) / BINS;
    const counts = new Array<number>(bins).fill(0);
    for (let i = 0; i < n; i++) {
      let b = Math.floor((s[i] - lo) / width);
      if (b >= bins) b = bins - 1;
      counts[b]++;
    }
    return counts.map((count, i) => ({ lo: lo + i * width, hi: i === bins - 1 && !unit ? hi : lo + (i + 1) * width, count }));
  }

  /** The statistics so far; cheap enough to call while streaming. */
  snapshot(done = false): ColumnStats {
    const over = this.counts === null;
    return {
      column: this.column,
      kind: this.kind,
      count: this.count,
      nulls: this.nulls,
      distinct: over ? null : this.counts!.size,
      distinctOver: over,
      min: this.hasMin ? this.minText : null,
      max: this.hasMin ? this.maxText : null,
      mean: this.numeric && this.numCount > 0 ? this.sum / this.numCount : null,
      sum: this.numeric && this.numCount > 0 ? this.sum : null,
      minLength: this.lengths && this.lenCount > 0 ? this.lenMin : null,
      maxLength: this.lengths && this.lenCount > 0 ? this.lenMax : null,
      meanLength: this.lengths && this.lenCount > 0 ? this.lenSum / this.lenCount : null,
      top: this.topValues(),
      histogram: this.numeric ? this.histogram() : null,
      done,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Reports

function fmtNum(n: number | null): string {
  if (n === null) return '';
  if (Number.isInteger(n)) return String(n);
  const a = Math.abs(n);
  if (a !== 0 && (a >= 1e15 || a < 1e-4)) return n.toExponential(4);
  return String(Number(n.toFixed(4)));
}

function pct(part: number, whole: number): string {
  if (whole === 0) return '';
  const p = (part / whole) * 100;
  return (p === 0 || p === 100 ? String(p) : p < 0.1 ? '<0.1' : p.toFixed(1)) + '%';
}

function md(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/`/g, '\\`');
}

function clip(s: string, max = 60): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** A Markdown "profile all columns" report: one table row per column, then the top values of each. */
export function statsToMarkdown(stats: ColumnStats[], title: string): string {
  const rows = stats.length ? stats[0].count : 0;
  const out: string[] = [`# ${md(title)}`, ''];
  const partial = stats.some((s) => !s.done);
  out.push(`${rows.toLocaleString('en-US')} rows · ${stats.length} columns${partial ? ' · partial (still scanning)' : ''}`, '');
  out.push('| Column | Kind | Count | Nulls | Null % | Distinct | Min | Max | Mean | Length (min / mean / max) |');
  out.push('| --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |');
  for (const s of stats) {
    const distinct = s.distinctOver ? '> cap' : s.distinct === null ? '' : String(s.distinct);
    const len = s.minLength === null ? '' : `${s.minLength} / ${fmtNum(s.meanLength)} / ${s.maxLength}`;
    out.push(
      `| ${md(s.column)} | ${s.kind} | ${s.count} | ${s.nulls} | ${pct(s.nulls, s.count)} | ${distinct} | ${md(clip(s.min ?? ''))} | ${md(clip(s.max ?? ''))} | ${fmtNum(s.mean)} | ${len} |`,
    );
  }
  out.push('', '## Top values', '');
  for (const s of stats) {
    out.push(`### ${md(s.column)}`, '');
    if (s.top === null) out.push('_Too many distinct values to count._', '');
    else if (s.top.length === 0) out.push('_No non-null values._', '');
    else {
      out.push('| Value | Count | % |', '| --- | ---: | ---: |');
      for (const t of s.top) out.push(`| ${md(clip(t.value)) || '_(empty)_'} | ${t.count} | ${pct(t.count, s.count)} |`);
      out.push('');
    }
  }
  return out.join('\n');
}

function csvCell(v: string | number | boolean | null): string {
  if (v === null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** One CSV row per column. `top` is "value (count); value (count); …". */
export function statsToCsv(stats: ColumnStats[]): string {
  const header = ['column', 'kind', 'count', 'nulls', 'distinct', 'distinct_over', 'min', 'max', 'mean', 'sum', 'min_length', 'max_length', 'mean_length', 'top'];
  const lines = [header.join(',')];
  for (const s of stats) {
    const top = s.top ? s.top.map((t) => `${t.value} (${t.count})`).join('; ') : null;
    lines.push(
      [s.column, s.kind, s.count, s.nulls, s.distinct, s.distinctOver, s.min, s.max, s.mean, s.sum, s.minLength, s.maxLength, s.meanLength, top].map(csvCell).join(','),
    );
  }
  return lines.join('\n') + '\n';
}
