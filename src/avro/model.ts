// Types shared by the Avro viewer's host code and its webview.
import type { AvroSchema } from '../core/avro';

/** What a column's values are, for sorting, stats and alignment. */
export type ColumnKind = 'number' | 'bigint' | 'decimal' | 'boolean' | 'string' | 'enum' | 'bytes' | 'date' | 'time' | 'timestamp' | 'duration' | 'uuid' | 'nested' | 'null';

export interface ColumnInfo {
  /** Field name (top-level record field), or "value" when the file's schema is not a record. */
  name: string;
  /** Short type for headers: string?, array<string>, enum Plan, decimal(10,2), timestamp-micros, record Address. */
  type: string;
  kind: ColumnKind;
  /** True when null is allowed (a union with "null", or the null type). */
  nullable: boolean;
  doc?: string;
  /** The field's default, JSON-encoded as written in the schema, when there is one. */
  default?: string;
  aliases?: string[];
  /** The field's Avro schema (with named types it references inlined where first defined). */
  schema: AvroSchema;
  /** Field names from the top-level record down, when nested records are flattened into columns. */
  path?: string[];
}

/** A comparable key for one value: numbers (and bigints) order numerically, strings by code point; null first. */
export type SortKey = number | bigint | string | boolean | null;

export interface ColumnStats {
  column: string;
  kind: ColumnKind;
  /** Rows scanned so far (stats stream in while they run). */
  count: number;
  nulls: number;
  /** Exact while at most `distinctCap` values were seen; then null with distinctOver = true. */
  distinct: number | null;
  distinctOver: boolean;
  min: string | null;
  max: string | null;
  /** Numeric kinds only (number, bigint, decimal, date, time, timestamp, duration as numbers). */
  mean: number | null;
  sum: number | null;
  /** Strings, enums and bytes: lengths. */
  minLength: number | null;
  maxLength: number | null;
  meanLength: number | null;
  /** Most common values (display text) with counts, most frequent first, at most 10. Null when distinct values overflowed. */
  top: { value: string; count: number }[] | null;
  /** Numeric kinds: equal-width bins over a sample of the values. */
  histogram: { lo: number; hi: number; count: number }[] | null;
  done: boolean;
}
