// Pure helpers for axes and number formatting: linear scales, nice ticks, time ticks, byte and count
// formatting, and histogram bins. No DOM access, so they are unit-tested directly.

export interface Scale {
  (v: number): number;
  invert(px: number): number;
  domain: [number, number];
  range: [number, number];
}

/** A linear map from `domain` to `range`. A zero-width domain maps everything to the middle of the range. */
export function linear(domain: [number, number], range: [number, number]): Scale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0;
  const f = ((v: number) => (span === 0 ? (r0 + r1) / 2 : r0 + ((v - d0) / span) * (r1 - r0))) as Scale;
  f.invert = (px: number) => (r1 === r0 ? d0 : d0 + ((px - r0) / (r1 - r0)) * span);
  f.domain = [d0, d1];
  f.range = [r0, r1];
  return f;
}

/**
 * The 1, 2 or 5 × 10^k step that splits `span` into about `count` intervals. With `bytes`, steps are
 * powers of two × 1024^k (≥ 1 KB), so byte axes read 16 GB, 32 GB, 48 GB rather than 47 GB.
 */
export function niceStep(span: number, count: number, bytes = false): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, count);
  if (bytes && raw >= 1024) {
    const unit = 1024 ** Math.floor(Math.log(raw) / Math.log(1024));
    const norm = raw / unit;
    const m = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512].find((x) => norm <= x) ?? 1024;
    return m * unit;
  }
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

function decimals(step: number): number {
  return Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
}

/** Round tick values inside [min, max] on a 1/2/5 × 10^k grid. */
export function niceTicks(min: number, max: number, count = 5, bytes = false): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min > max) [min, max] = [max, min];
  if (min === max) return [min];
  const step = niceStep(max - min, count, bytes);
  const dec = decimals(step);
  const first = Math.ceil(min / step - 1e-9);
  const last = Math.floor(max / step + 1e-9);
  const out: number[] = [];
  for (let i = first; i <= last; i++) out.push(Number((i * step).toFixed(dec)));
  return out;
}

/** [min, max] widened outwards to the nice step, so the first and last ticks sit on the ends. */
export function niceDomain(min: number, max: number, count = 5, bytes = false): [number, number] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min > max) [min, max] = [max, min];
  if (min === max) {
    if (min === 0) return [0, 1];
    const pad = Math.abs(min);
    return min > 0 ? [0, min + pad] : [min - pad, 0];
  }
  const step = niceStep(max - min, count, bytes);
  const dec = decimals(step);
  return [Number((Math.floor(min / step + 1e-9) * step).toFixed(dec)), Number((Math.ceil(max / step - 1e-9) * step).toFixed(dec))];
}

// ---- time ------------------------------------------------------------------------------------------

export type TimeUnit = 'ms' | 's' | 'min' | 'h' | 'd' | 'mo' | 'y';
export interface TimeTick { value: number; label: string }

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Candidate steps, smallest first, with their approximate length in ms. */
const STEPS: { unit: TimeUnit; n: number; ms: number }[] = [
  ...[1, 2, 5, 10, 15, 30].map((n) => ({ unit: 's' as const, n, ms: n * SEC })),
  ...[1, 2, 5, 10, 15, 30].map((n) => ({ unit: 'min' as const, n, ms: n * MIN })),
  ...[1, 2, 3, 6, 12].map((n) => ({ unit: 'h' as const, n, ms: n * HOUR })),
  ...[1, 2, 7, 14].map((n) => ({ unit: 'd' as const, n, ms: n * DAY })),
  ...[1, 2, 3, 6].map((n) => ({ unit: 'mo' as const, n, ms: n * 30 * DAY })),
  ...[1, 2, 5, 10, 25, 50, 100].map((n) => ({ unit: 'y' as const, n, ms: n * 365 * DAY })),
];

interface Parts { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number }
function parts(t: number, utc: boolean): Parts {
  const x = new Date(t);
  return utc
    ? { y: x.getUTCFullYear(), mo: x.getUTCMonth(), d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), s: x.getUTCSeconds(), ms: x.getUTCMilliseconds() }
    : { y: x.getFullYear(), mo: x.getMonth(), d: x.getDate(), h: x.getHours(), mi: x.getMinutes(), s: x.getSeconds(), ms: x.getMilliseconds() };
}
function make(p: Parts, utc: boolean): number {
  return utc ? Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s, p.ms) : new Date(p.y, p.mo, p.d, p.h, p.mi, p.s, p.ms).getTime();
}
const pad2 = (n: number) => String(n).padStart(2, '0');

/** Start of the unit containing t. */
function floorUnit(t: number, unit: TimeUnit, utc: boolean): number {
  const p = parts(t, utc);
  const z = { ...p, ms: 0 };
  if (unit === 's') return make(z, utc);
  z.s = 0;
  if (unit === 'min') return make(z, utc);
  z.mi = 0;
  if (unit === 'h') return make(z, utc);
  z.h = 0;
  if (unit === 'd') return make(z, utc);
  z.d = 1;
  if (unit === 'mo') return make(z, utc);
  z.mo = 0;
  return make(z, utc);
}
function addUnit(t: number, unit: TimeUnit, utc: boolean): number {
  const p = parts(t, utc);
  if (unit === 's') p.s++;
  else if (unit === 'min') p.mi++;
  else if (unit === 'h') p.h++;
  else if (unit === 'd') p.d++;
  else if (unit === 'mo') p.mo++;
  else p.y++;
  return make(p, utc);
}
function aligned(t: number, unit: TimeUnit, n: number, utc: boolean): boolean {
  if (n === 1) return true;
  const p = parts(t, utc);
  const v = unit === 's' ? p.s : unit === 'min' ? p.mi : unit === 'h' ? p.h : unit === 'd' ? p.d - 1 : unit === 'mo' ? p.mo : p.y;
  if (unit === 'd' && p.d > 28) return false; // avoid a tick on the 29th right before the 1st
  return v % n === 0;
}

/** A label for a tick of the given unit: precise enough to tell neighbours apart, no more. */
export function timeLabel(t: number, unit: TimeUnit, utc = false): string {
  const p = parts(t, utc);
  const hm = `${pad2(p.h)}:${pad2(p.mi)}`;
  switch (unit) {
    case 'ms': return `${hm}:${pad2(p.s)}.${String(p.ms).padStart(3, '0')}`;
    case 's': return `${hm}:${pad2(p.s)}`;
    case 'min':
    case 'h': return p.h === 0 && p.mi === 0 ? `${MONTHS[p.mo]} ${p.d}` : hm;
    case 'd': return p.d === 1 && p.mo === 0 ? String(p.y) : `${MONTHS[p.mo]} ${p.d}`;
    case 'mo': return p.mo === 0 ? String(p.y) : `${MONTHS[p.mo]} ${p.y}`;
    default: return String(p.y);
  }
}

/** Pick the unit and step for a span, so there are at most `count` ticks. */
export function timeStep(span: number, count: number): { unit: TimeUnit; n: number; ms: number } {
  for (const s of STEPS) if (span / s.ms <= count) return s;
  const last = STEPS[STEPS.length - 1];
  const n = Math.ceil(span / count / (365 * DAY) / 100) * 100;
  return n > last.n ? { unit: 'y', n, ms: n * 365 * DAY } : last;
}

/** Ticks for a millisecond-timestamp axis, aligned to calendar units (local time unless `utc`). */
export function timeTicks(min: number, max: number, count = 6, utc = false): TimeTick[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min > max) [min, max] = [max, min];
  count = Math.max(1, count);
  if (min === max) return [{ value: min, label: timeLabel(min, 's', utc) }];
  const span = max - min;
  if (span < count * SEC) {
    return niceTicks(min, max, count).map((v) => ({ value: v, label: timeLabel(v, 'ms', utc) }));
  }
  const { unit, n } = timeStep(span, count);
  const out: TimeTick[] = [];
  let t = floorUnit(min, unit, utc);
  for (let guard = 0; t <= max && guard < 10000; guard++) {
    if (t >= min && aligned(t, unit, n, utc)) out.push({ value: t, label: timeLabel(t, unit, utc) });
    t = addUnit(t, unit, utc);
  }
  return out;
}

/** Full timestamp for tooltips: 2024-03-05 12:34:56.789 (milliseconds only when non-zero). */
export function formatTime(t: number, utc = false): string {
  if (!Number.isFinite(t)) return '—';
  const p = parts(t, utc);
  const ms = p.ms ? `.${String(p.ms).padStart(3, '0')}` : '';
  return `${p.y}-${pad2(p.mo + 1)}-${pad2(p.d)} ${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}${ms}`;
}

// ---- numbers ---------------------------------------------------------------------------------------

function scaled(n: number, base: number, units: string[], sep: string): string {
  const sign = n < 0 ? '-' : '';
  let v = Math.abs(n);
  let i = 0;
  while (v >= base && i < units.length - 1) { v /= base; i++; }
  let s = v < 10 ? v.toFixed(1) : String(Math.round(v));
  if (Number(s) >= base && i < units.length - 1) { v /= base; i++; s = v.toFixed(1); }
  return `${sign}${s}${sep}${units[i]}`;
}

/** 512 B, 1.5 KB, 12 MB, 3.0 GB (1024 base, one decimal below 10). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) < 1024) return `${Math.round(n)} B`;
  return scaled(n, 1024, ['B', 'KB', 'MB', 'GB', 'TB', 'PB'], ' ');
}

/** 999, 1.2k, 34k, 3.4M, 1.0B. Small non-integers keep up to two decimals. */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) < 1000) return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
  return scaled(n, 1000, ['', 'k', 'M', 'B', 'T'], '');
}

// ---- bins ------------------------------------------------------------------------------------------

export interface Bin { lo: number; hi: number; count: number }

/**
 * Power-of-two bins [2^k, 2^(k+1)) from the smallest to the largest value, empty bins included.
 * Values ≤ 0 go to a leading [0, 1) bin when present.
 */
export function log2Bins(values: number[]): Bin[] {
  const pos = values.filter((v) => v > 0 && Number.isFinite(v));
  const zeros = values.filter((v) => v <= 0).length;
  const out: Bin[] = [];
  if (zeros) out.push({ lo: 0, hi: 1, count: zeros });
  if (!pos.length) return out;
  const k = (v: number) => {
    let e = Math.floor(Math.log2(v));
    while (2 ** e > v) e--;
    while (2 ** (e + 1) <= v) e++;
    return e;
  };
  let kmin = Infinity;
  let kmax = -Infinity;
  for (const v of pos) { const e = k(v); if (e < kmin) kmin = e; if (e > kmax) kmax = e; }
  const base = out.length;
  for (let e = kmin; e <= kmax; e++) out.push({ lo: 2 ** e, hi: 2 ** (e + 1), count: 0 });
  for (const v of pos) out[base + k(v) - kmin].count++;
  return out;
}

/** Equal-width bins on a nice step covering all values (about `count` bins). */
export function linearBins(values: number[], count = 20): Bin[] {
  const vs = values.filter(Number.isFinite);
  if (!vs.length) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const v of vs) { if (v < min) min = v; if (v > max) max = v; }
  if (min === max) return [{ lo: min, hi: min + 1, count: vs.length }];
  const step = niceStep(max - min, count);
  const start = Math.floor(min / step) * step;
  const n = Math.max(1, Math.floor((max - start) / step) + 1);
  const out: Bin[] = Array.from({ length: n }, (_, i) => ({ lo: start + i * step, hi: start + (i + 1) * step, count: 0 }));
  for (const v of vs) out[Math.min(n - 1, Math.floor((v - start) / step))].count++;
  return out;
}
