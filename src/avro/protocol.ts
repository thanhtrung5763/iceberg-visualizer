// Messages between the Avro viewer's webview and the extension host.
import type { ColumnInfo, ColumnStats } from './model';
import type { SqlDialect } from './sql';

export interface AvroInfo {
  fileName: string;
  size: number;
  rowCount: number;
  blocks: number;
  codec: string;
  columns: ColumnInfo[];
  /** The writer schema, pretty-printed. */
  schemaJson: string;
  /** Header metadata other than avro.schema and avro.codec. */
  meta: Record<string, string>;
  sync: string;
  /** Whether the file is read in byte ranges (desktop, local disk) or loaded whole. */
  ranged: boolean;
  /** The table is a single column holding non-record values. */
  recordSchema: boolean;
}

export interface PageRow { i: number; c: (string | null)[] }
export interface ViewQuery { search?: { text: string; column: number | null } | null; filter?: string | null; sort?: { column: number; dir: 'asc' | 'desc' } | null }
export interface ViewResult { total: number; ms: number; truncated: boolean }
export type ExportFormat = 'csv' | 'json' | 'jsonl';

export interface AvroMethods {
  init: [void, AvroInfo];
  /** Rows of the current view (search, filter and sort applied). */
  page: [{ offset: number; limit: number }, PageRow[]];
  cell: [{ row: number; column: number }, { text: string; json: unknown }];
  row: [{ row: number }, unknown];
  /** Rows as JSON objects (for copying), by file row index. */
  rowsJson: [{ rows: number[] }, unknown[]];
  setView: [ViewQuery, ViewResult];
  stats: [{ column: number }, ColumnStats];
  profile: [{ format: 'markdown' | 'csv' }, ColumnStats[]];
  export: [{ format: ExportFormat; scope: 'view' | 'all' | 'page'; columns: number[]; offset?: number; limit?: number }, { rows: number; file: string } | null];
  sql: [{ dialect: SqlDialect; table: string }, string];
  /** Compares with another Avro file (picked in the host); the report opens in an editor. */
  compare: [void, { added: number; removed: number; changed: number; unchanged: number; schema: number } | null];
  /** Shows text (SQL, a report, JSON) in an editor tab. */
  openText: [{ content: string; language: string; title: string }, void];
  cancel: [void, void];
}

export type AvroEvent =
  | { name: 'progress'; task: string; done: number; total: number }
  | { name: 'stats'; stats: ColumnStats };

export type ToAvroHost = { type: 'req'; id: number; method: keyof AvroMethods; args: unknown };
export type ToAvroWebview = { type: 'res'; id: number; result?: unknown; error?: string } | { type: 'event'; event: AvroEvent };
