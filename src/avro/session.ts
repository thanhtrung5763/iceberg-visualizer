// One Avro file open in the viewer: the table's columns, the current view (search, filter, sort) and the
// long-running jobs over every row (views, stats, exports). Free of `vscode` imports so the browser
// preview and unit tests drive the same code.
import type { AvroSchema } from '../core/avro';
import { compareSessions, compareToMarkdown, type CompareResult } from './compare';
import { AvroFile } from './file';
import type { ColumnInfo, ColumnStats, SortKey } from './model';
import type { AvroInfo, ExportFormat, PageRow, ViewQuery, ViewResult } from './protocol';
import { compareKeys, parseFilter, type Cell, type QueryColumn } from './query';
import type { ByteSource } from './source';
import { schemaToSql, type SqlDialect } from './sql';
import { StatsAccumulator, statsToCsv, statsToMarkdown } from './stats';
import { columnsOf, compileColumn, flatColumnsOf, namedTypes, type Codec } from './types';

export interface Sink { name: string; write(chunk: string): Promise<void>; close(): Promise<void> }

export interface AvroEnv {
  fileName: string;
  /** Asks where to export; null when cancelled. */
  pickExport(defaultName: string, format: ExportFormat): Promise<Sink | null>;
  openText(content: string, language: string, title: string): Promise<void>;
  progress(task: string, done: number, total: number): void;
  stats(stats: ColumnStats): void;
  /** Picks the second file for a comparison; null when cancelled. */
  pickOtherFile?(): Promise<{ src: ByteSource; name: string; ranged: boolean } | null>;
  /** Picks the key column for a comparison: a column name, null for row position, undefined when cancelled. */
  pickKey?(common: string[], suggested: string | null): Promise<string | null | undefined>;
}

export class CancelledError extends Error { constructor() { super('cancelled'); } }

/** Matches beyond this are dropped (the view says it was truncated). */
const MAX_MATCHES = 5_000_000;

export class AvroSession {
  readonly columns: ColumnInfo[];
  readonly codecs: Codec[];
  readonly queryColumns: QueryColumn[];
  readonly isRecord: boolean;
  /** File row indexes of the current view, or null for every row in file order. */
  private view: Uint32Array | null = null;
  private query: ViewQuery = {};
  private job = 0;

  /** Field path of each column when nested records are flattened (null: top-level fields only). */
  private paths: string[][] | null;

  constructor(readonly file: AvroFile, readonly env: AvroEnv, readonly ranged: boolean, opts: { flatten?: boolean } = {}) {
    const schema = file.header.schema;
    const named = namedTypes(schema);
    this.isRecord = resolve(schema, named)?.type === 'record';
    this.columns = opts.flatten && this.isRecord ? flatColumnsOf(schema) : columnsOf(schema);
    this.paths = opts.flatten && this.isRecord ? this.columns.map((c) => c.path ?? [c.name]) : null;
    this.codecs = this.columns.map((c) => compileColumn(c.schema, named));
    this.queryColumns = this.columns.map((c) => ({ name: c.name, kind: c.kind, unit: unitOf(c.schema, named) }));
  }

  static async open(src: ByteSource, env: AvroEnv, ranged: boolean, cacheBytes?: number, opts: { flatten?: boolean } = {}): Promise<AvroSession> {
    const file = await AvroFile.open(src, { cacheBytes, onProgress: (d, t) => env.progress('Indexing blocks', d, t) });
    return new AvroSession(file, env, ranged, opts);
  }

  get total() { return this.view ? this.view.length : this.file.rowCount; }

  /** The value of column c in a decoded row. */
  value(row: unknown, c: number): unknown {
    if (!this.isRecord) return row;
    if (!this.paths) return (row as Record<string, unknown> | null)?.[this.columns[c].name] ?? null;
    let v: unknown = row;
    for (const k of this.paths[c]) { if (v === null || v === undefined || typeof v !== 'object') return null; v = (v as Record<string, unknown>)[k]; }
    return v ?? null;
  }

  info(): AvroInfo {
    const h = this.file.header;
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(h.meta)) if (k !== 'avro.schema' && k !== 'avro.codec') meta[k] = v;
    return {
      fileName: this.env.fileName, size: this.file.size, rowCount: this.file.rowCount, blocks: this.file.blocks.length, codec: h.codec,
      columns: this.columns, schemaJson: JSON.stringify(h.schema, null, 2), meta,
      sync: Array.from(h.sync, (b) => b.toString(16).padStart(2, '0')).join(''), ranged: this.ranged, recordSchema: this.isRecord,
    };
  }

  /** Cells of rows [offset, offset + limit) of the view. */
  async page(offset: number, limit: number): Promise<PageRow[]> {
    const end = Math.min(this.total, offset + limit);
    if (offset >= end) return [];
    const toRow = (i: number, r: unknown): PageRow => ({ i, c: this.codecs.map((codec, c) => { const v = this.value(r, c); return v === null || v === undefined ? null : codec.display(v); }) });
    if (!this.view) return (await this.file.rows(offset, end - offset)).map((r, k) => toRow(offset + k, r));
    const out: PageRow[] = [];
    for (let k = offset; k < end; k++) out.push(toRow(this.view[k], await this.file.row(this.view[k])));
    return out;
  }

  async cell(row: number, column: number) {
    const v = this.value(await this.file.row(row), column);
    const codec = this.codecs[column];
    const json = v === null || v === undefined ? null : codec.json(v);
    return { text: v === null || v === undefined ? '' : typeof json === 'string' ? json : JSON.stringify(json, null, 2), json };
  }

  /** A row as a JSON object (column name → JSON-safe value), or the value itself for non-record files. */
  rowJson(r: unknown, columns?: number[]): unknown {
    if (!this.isRecord) return r === null || r === undefined ? null : this.codecs[0].json(r);
    const o: Record<string, unknown> = {};
    for (const c of columns ?? this.columns.map((_, i) => i)) {
      const v = this.value(r, c);
      o[this.columns[c].name] = v === null || v === undefined ? null : this.codecs[c].json(v);
    }
    return o;
  }

  async row(index: number) { return this.rowJson(await this.file.row(index)); }

  async rowsJson(rows: number[]) {
    const out: unknown[] = [];
    for (const r of rows.slice(0, 100_000)) out.push(this.rowJson(await this.file.row(r)));
    return out;
  }

  cancel() { this.job++; }

  private startJob() {
    const id = ++this.job;
    return () => id !== this.job;
  }

  /** Cell accessor for one decoded row, computing keys and text lazily. */
  private cells(r: unknown): (c: number) => Cell {
    const cache = new Map<number, Cell>();
    return (c) => {
      let x = cache.get(c);
      if (!x) {
        const v = this.value(r, c);
        x = v === null || v === undefined ? { key: null, text: '' } : { key: this.codecs[c].key(v), text: this.codecs[c].display(v) };
        cache.set(c, x);
      }
      return x;
    };
  }

  /** Applies search, filter and sort over every row. Replaces the current view. */
  async setView(q: ViewQuery): Promise<ViewResult> {
    const cancelled = this.startJob();
    const t0 = Date.now();
    const filter = q.filter?.trim() ? parseFilter(q.filter, this.queryColumns).predicate : null;
    const needle = q.search?.text.trim().toLowerCase() ?? '';
    const searchCols = needle ? (q.search!.column === null ? this.columns.map((_, i) => i) : [q.search!.column]) : [];
    let truncated = false;
    let rows: Uint32Array | null = null;
    let keys: SortKey[] | null = null;
    const sort = q.sort ?? null;

    if (filter || needle) {
      let buf = new Uint32Array(1024);
      let n = 0;
      const sk: SortKey[] = [];
      for await (const { firstRow, rows: block } of this.file.scan(cancelled)) {
        for (let k = 0; k < block.length; k++) {
          const cell = this.cells(block[k]);
          if (filter && !filter(cell)) continue;
          if (needle && !searchCols.some((c) => cell(c).text.toLowerCase().includes(needle))) continue;
          if (n === MAX_MATCHES) { truncated = true; break; }
          if (n === buf.length) { const b = new Uint32Array(buf.length * 2); b.set(buf); buf = b; }
          buf[n++] = firstRow + k;
          if (sort) sk.push(cell(sort.column).key);
        }
        this.env.progress(needle ? 'Searching' : 'Filtering', firstRow + block.length, this.file.rowCount);
        if (truncated) break;
      }
      if (cancelled()) throw new CancelledError();
      rows = buf.slice(0, n);
      keys = sort ? sk : null;
    } else if (sort) {
      keys = new Array(this.file.rowCount);
      for await (const { firstRow, rows: block } of this.file.scan(cancelled)) {
        const codec = this.codecs[sort.column];
        for (let k = 0; k < block.length; k++) {
          const v = this.value(block[k], sort.column);
          keys[firstRow + k] = v === null || v === undefined ? null : codec.key(v);
        }
        this.env.progress('Sorting', firstRow + block.length, this.file.rowCount);
      }
      rows = new Uint32Array(this.file.rowCount);
      for (let i = 0; i < rows.length; i++) rows[i] = i;
    }
    if (rows && sort && keys) {
      const ks = keys;
      const pos = new Uint32Array(rows.length);
      for (let i = 0; i < pos.length; i++) pos[i] = i;
      const sign = sort.dir === 'desc' ? -1 : 1;
      // Nulls last in both directions; ties keep file order.
      pos.sort((a, b) => {
        const ka = ks[a], kb = ks[b];
        if (ka === null || kb === null) return ka === kb ? a - b : ka === null ? 1 : -1;
        return sign * compareKeys(ka, kb) || a - b;
      });
      const sorted = new Uint32Array(rows.length);
      for (let i = 0; i < pos.length; i++) sorted[i] = rows[pos[i]];
      rows = sorted;
    }
    if (cancelled()) throw new CancelledError();
    this.view = rows;
    this.query = q;
    return { total: this.total, ms: Date.now() - t0, truncated };
  }

  /** Statistics of one column over the current view, streamed through env.stats while running. */
  async stats(column: number): Promise<ColumnStats> {
    const cancelled = this.startJob();
    const acc = new StatsAccumulator(this.columns[column].name, this.columns[column].kind);
    await this.eachRow(cancelled, 'Computing stats', (r) => {
      const v = this.value(r, column);
      if (v === null || v === undefined) acc.add(null, '');
      else acc.add(this.codecs[column].key(v), this.codecs[column].display(v));
    }, () => this.env.stats(acc.snapshot()));
    const s = acc.snapshot(true);
    this.env.stats(s);
    return s;
  }

  /** Stats of every column in one pass, opened as a Markdown (or CSV) report. */
  async profile(format: 'markdown' | 'csv' = 'markdown'): Promise<ColumnStats[]> {
    const cancelled = this.startJob();
    const accs = this.columns.map((c) => new StatsAccumulator(c.name, c.kind));
    await this.eachRow(cancelled, 'Profiling columns', (r) => {
      for (let c = 0; c < accs.length; c++) {
        const v = this.value(r, c);
        if (v === null || v === undefined) accs[c].add(null, '');
        else accs[c].add(this.codecs[c].key(v), this.codecs[c].display(v));
      }
    });
    const stats = accs.map((a) => a.snapshot(true));
    if (format === 'csv') await this.env.openText(statsToCsv(stats), 'csv', `${this.env.fileName}.profile.csv`);
    else await this.env.openText(statsToMarkdown(stats, `Profile of ${this.env.fileName}${this.viewNote()}`), 'markdown', `${this.env.fileName}.profile.md`);
    return stats;
  }

  private viewNote() {
    const parts = [this.query.search?.text ? `search "${this.query.search.text}"` : '', this.query.filter?.trim() ? `filter ${this.query.filter.trim()}` : ''].filter(Boolean);
    return parts.length ? ` (${this.total.toLocaleString()} rows matching ${parts.join(', ')})` : '';
  }

  /** Calls f for every row of the view, in view order for sorted views and file order otherwise. */
  private async eachRow(cancelled: () => boolean, task: string, f: (row: unknown) => void, tick?: () => void) {
    let last = Date.now();
    const report = (done: number) => {
      this.env.progress(task, done, this.total);
      if (tick && Date.now() - last > 250) { last = Date.now(); tick(); }
    };
    if (!this.view) {
      for await (const { firstRow, rows } of this.file.scan(cancelled)) {
        for (const r of rows) f(r);
        report(firstRow + rows.length);
      }
    } else {
      // Order doesn't matter for stats: visit the view's rows block by block.
      const sorted = Uint32Array.from(this.view).sort();
      let k = 0;
      while (k < sorted.length) {
        if (cancelled()) throw new CancelledError();
        const b = this.file.blockOf(sorted[k]);
        const info = this.file.blocks[b];
        const rows = await this.file.block(b, false);
        while (k < sorted.length && sorted[k] < info.firstRow + info.count) f(rows[sorted[k++] - info.firstRow]);
        report(k);
      }
    }
    if (cancelled()) throw new CancelledError();
  }

  /** Writes the view (or all rows, or one page) as CSV, JSON or JSON Lines. */
  async export(format: ExportFormat, scope: 'view' | 'all' | 'page', columns: number[], offset = 0, limit = 1000): Promise<{ rows: number; file: string } | null> {
    const base = this.env.fileName.replace(/\.avro$/i, '');
    const sink = await this.env.pickExport(scope === 'all' ? base : `${base}.view`, format);
    if (!sink) return null;
    const cancelled = this.startJob();
    const cols = this.isRecord ? columns : [0];
    let n = 0, chunk = '';
    const flush = async (force = false) => { if (force || chunk.length > 1 << 20) { await sink.write(chunk); chunk = ''; } };
    const csvCell = (v: unknown) => {
      if (v === null || v === undefined) return '';
      const s = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const emit = (r: unknown) => {
      if (format === 'csv') chunk += cols.map((c) => { const v = this.value(r, c); return csvCell(v === null || v === undefined ? null : this.codecs[c].json(v)); }).join(',') + '\r\n';
      else {
        const s = JSON.stringify(this.rowJson(r, cols));
        chunk += format === 'json' ? `${n ? ',\n' : ''}  ${s}` : `${s}\n`;
      }
      n++;
    };
    try {
      if (format === 'csv') chunk += cols.map((c) => csvCell(this.columns[c].name)).join(',') + '\r\n';
      if (format === 'json') chunk += '[\n';
      if (scope === 'page') {
        const end = Math.min(this.total, offset + limit);
        for (let k = offset; k < end; k++) { emit(await this.file.row(this.view ? this.view[k] : k)); await flush(); }
      } else if (scope === 'all' || !this.view) {
        for await (const { firstRow, rows } of this.file.scan(cancelled)) {
          for (const r of rows) emit(r);
          await flush();
          this.env.progress('Exporting', firstRow + rows.length, this.file.rowCount);
        }
      } else {
        for (let k = 0; k < this.view.length; k++) {
          if (cancelled()) throw new CancelledError();
          emit(await this.file.row(this.view[k]));
          if (k % 1000 === 0) { await flush(); this.env.progress('Exporting', k, this.view.length); }
        }
      }
      if (format === 'json') chunk += n ? '\n]\n' : ']\n';
      await flush(true);
    } finally {
      await sink.close();
    }
    return { rows: n, file: sink.name };
  }

  /** Compares this file with another one the user picks; the report opens as Markdown. */
  async compare(): Promise<CompareResult | null> {
    const other = await this.env.pickOtherFile?.();
    if (!other) return null;
    const cancelled = this.startJob();
    try {
      const b = await AvroSession.open(other.src, { ...this.env, fileName: other.name }, other.ranged);
      const common = b.columns.map((c) => c.name).filter((n) => this.columns.some((c) => c.name === n));
      const suggested = common.find((n) => /(^|_)(id|key|uuid)$/i.test(n)) ?? null;
      const key = await this.env.pickKey?.(common, suggested);
      if (key === undefined) return null;
      const res = await compareSessions(this, b, key, { isCancelled: cancelled, progress: (d, t) => this.env.progress('Comparing', d, t) });
      if (cancelled()) throw new CancelledError();
      await this.env.openText(compareToMarkdown(res), 'markdown', `compare-${this.env.fileName}-${other.name}.md`);
      return res;
    } finally {
      other.src.close?.();
    }
  }

  sql(dialect: SqlDialect, table: string) { return schemaToSql(this.file.header.schema, table, dialect); }
}

/** Follows named-type references (and unions with null) to the schema object. */
function resolve(schema: AvroSchema, named: Map<string, any>): { type: string; [k: string]: any } | null {
  if (Array.isArray(schema)) { const nn = schema.filter((s) => s !== 'null'); return nn.length === 1 ? resolve(nn[0], named) : null; }
  if (typeof schema === 'string') return named.get(schema) ?? { type: schema };
  if (typeof schema.type === 'object') return resolve(schema.type, named);
  return schema;
}

/** What a date/time column's raw key counts, for filter literals. */
function unitOf(schema: AvroSchema, named: Map<string, any>): QueryColumn['unit'] {
  const s = resolve(schema, named);
  switch (s?.logicalType) {
    case 'date': return 'days';
    case 'time-millis': return 'time-millis';
    case 'time-micros': return 'time-micros';
    case 'timestamp-millis': case 'local-timestamp-millis': return 'millis';
    case 'timestamp-micros': case 'local-timestamp-micros': return 'micros';
    case 'timestamp-nanos': case 'local-timestamp-nanos': return 'nanos';
    default: return undefined;
  }
}
