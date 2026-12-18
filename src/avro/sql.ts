// CREATE TABLE statements from an Avro schema, for a few SQL dialects.
import type { AvroSchema } from '../core/avro';
import { columnsOf, namedTypes } from './types';

export type SqlDialect = 'postgres' | 'duckdb' | 'bigquery' | 'spark' | 'snowflake';

type Row = [postgres: string, duckdb: string, bigquery: string, spark: string, snowflake: string];
const IDX: Record<SqlDialect, number> = { postgres: 0, duckdb: 1, bigquery: 2, spark: 3, snowflake: 4 };

const SIMPLE: Record<string, Row> = {
  null: ['TEXT', 'VARCHAR', 'STRING', 'STRING', 'VARCHAR'],
  boolean: ['BOOLEAN', 'BOOLEAN', 'BOOL', 'BOOLEAN', 'BOOLEAN'],
  int: ['INTEGER', 'INTEGER', 'INT64', 'INT', 'INTEGER'],
  long: ['BIGINT', 'BIGINT', 'INT64', 'BIGINT', 'BIGINT'],
  float: ['REAL', 'FLOAT', 'FLOAT64', 'FLOAT', 'FLOAT'],
  double: ['DOUBLE PRECISION', 'DOUBLE', 'FLOAT64', 'DOUBLE', 'DOUBLE'],
  bytes: ['BYTEA', 'BLOB', 'BYTES', 'BINARY', 'BINARY'],
  string: ['TEXT', 'VARCHAR', 'STRING', 'STRING', 'VARCHAR'],
  enum: ['TEXT', 'VARCHAR', 'STRING', 'STRING', 'VARCHAR'],
  date: ['DATE', 'DATE', 'DATE', 'DATE', 'DATE'],
  time: ['TIME', 'TIME', 'TIME', 'STRING', 'TIME'],
  timestamp: ['TIMESTAMPTZ', 'TIMESTAMPTZ', 'TIMESTAMP', 'TIMESTAMP', 'TIMESTAMP_TZ'],
  local: ['TIMESTAMP', 'TIMESTAMP', 'DATETIME', 'TIMESTAMP_NTZ', 'TIMESTAMP_NTZ'],
  uuid: ['UUID', 'UUID', 'STRING', 'STRING', 'VARCHAR'],
  duration: ['INTERVAL', 'INTERVAL', 'INTERVAL', 'STRING', 'VARCHAR'],
  json: ['JSONB', 'JSON', 'JSON', 'STRING', 'VARIANT'],
};

const PRIMITIVES = new Set(['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string']);

function quoteIdent(name: string, d: SqlDialect): string {
  if (d === 'bigquery') return '`' + name.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
  if (d === 'spark') return '`' + name.replace(/`/g, '``') + '`';
  return '"' + name.replace(/"/g, '""') + '"';
}
const quoteTable = (table: string, d: SqlDialect) => table.split('.').map((p) => quoteIdent(p, d)).join('.');
function literal(text: string, d: SqlDialect): string {
  if (d === 'bigquery' || d === 'spark') return "'" + text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";
  return "'" + text.replace(/'/g, "''") + "'";
}

function decimalType(p: number, s: number, d: SqlDialect): string {
  switch (d) {
    case 'postgres': return `NUMERIC(${p},${s})`;
    case 'duckdb': return p <= 38 ? `DECIMAL(${p},${s})` : 'DOUBLE';
    case 'bigquery': return p - s <= 29 && s <= 9 && p <= 38 ? `NUMERIC(${p},${s})` : `BIGNUMERIC(${Math.min(p, 76)},${Math.min(s, 38)})`;
    case 'spark': return p <= 38 ? `DECIMAL(${p},${s})` : 'DOUBLE';
    case 'snowflake': return p <= 38 ? `NUMBER(${p},${s})` : 'DOUBLE';
  }
}

/** SQL type for one Avro schema (nullability is handled by the caller). */
function sqlType(schema: AvroSchema, d: SqlDialect, named: Map<string, any>, ns: string, stack: Set<any>): string {
  const i = IDX[d];
  if (Array.isArray(schema)) {
    const rest = schema.filter((b) => !(b === 'null' || (typeof b === 'object' && !Array.isArray(b) && b.type === 'null')));
    if (rest.length === 0) return SIMPLE.null[i];
    if (rest.length === 1) return sqlType(rest[0], d, named, ns, stack);
    return SIMPLE.json[i];
  }
  let s: any = schema;
  if (typeof s === 'string') {
    if (PRIMITIVES.has(s)) return SIMPLE[s][i];
    s = named.get(s.includes('.') || !ns ? s : `${ns}.${s}`) ?? named.get(s);
    if (!s) return SIMPLE.json[i];
  }
  if (typeof s.type === 'object' && !s.logicalType) return sqlType(s.type, d, named, ns, stack);
  const t: string = s.type;
  switch (s.logicalType) {
    case 'date': if (t === 'int') return SIMPLE.date[i]; break;
    case 'time-millis': case 'time-micros': if (t === 'int' || t === 'long') return SIMPLE.time[i]; break;
    case 'timestamp-millis': case 'timestamp-micros': case 'timestamp-nanos': if (t === 'long') return SIMPLE.timestamp[i]; break;
    case 'local-timestamp-millis': case 'local-timestamp-micros': case 'local-timestamp-nanos': if (t === 'long') return SIMPLE.local[i]; break;
    case 'decimal':
      if ((t === 'bytes' || t === 'fixed') && Number.isInteger(s.precision)) return decimalType(s.precision, Number.isInteger(s.scale) ? s.scale : 0, d);
      break;
    case 'uuid': if (t === 'string' || (t === 'fixed' && s.size === 16)) return SIMPLE.uuid[i]; break;
    case 'duration': if (t === 'fixed' && s.size === 12) return SIMPLE.duration[i]; break;
  }
  if (PRIMITIVES.has(t)) return SIMPLE[t][i];
  if (t === 'enum') return SIMPLE.enum[i];
  if (t === 'fixed') return SIMPLE.bytes[i];
  if (t === 'array') {
    const item = sqlType(s.items, d, named, ns, stack);
    if (d === 'postgres') return item === 'JSONB' ? 'JSONB' : `${item}[]`;
    if (d === 'duckdb') return `${item}[]`;
    if (d === 'snowflake') return 'ARRAY';
    return `ARRAY<${item}>`;
  }
  if (t === 'map') {
    if (d === 'postgres') return 'JSONB';
    if (d === 'snowflake') return 'OBJECT';
    if (d === 'bigquery') return 'JSON';
    const value = sqlType(s.values, d, named, ns, stack);
    return d === 'duckdb' ? `MAP(VARCHAR, ${value})` : `MAP<STRING, ${value}>`;
  }
  if (t === 'record' || t === 'error') {
    if (d === 'postgres') return 'JSONB';
    if (d === 'snowflake') return 'OBJECT';
    if (stack.has(s)) return SIMPLE.json[i]; // recursive record: no finite STRUCT
    const name: string = s.name ?? '';
    const space = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : s.namespace ?? ns;
    stack.add(s);
    const fields = (s.fields ?? []).map((f: any) => {
      const ft = sqlType(f.type, d, named, space, stack);
      return d === 'spark' ? `${quoteIdent(f.name, d)}: ${ft}` : `${quoteIdent(f.name, d)} ${ft}`;
    });
    stack.delete(s);
    return d === 'duckdb' ? `STRUCT(${fields.join(', ')})` : `STRUCT<${fields.join(', ')}>`;
  }
  return SIMPLE.json[i];
}

/** CREATE TABLE with one column per top-level field; NOT NULL unless nullable; docs as comments where supported. */
export function schemaToSql(schema: AvroSchema, table: string, dialect: SqlDialect): string {
  const named = namedTypes(schema);
  const top: any = typeof schema === 'string' && !PRIMITIVES.has(schema) ? named.get(schema) ?? schema : schema;
  const isRecord = top && typeof top === 'object' && !Array.isArray(top) && (top.type === 'record' || top.type === 'error');
  const ns = isRecord ? (top.name?.includes('.') ? top.name.slice(0, top.name.lastIndexOf('.')) : top.namespace ?? '') : '';
  const fieldTypes: AvroSchema[] = isRecord ? (top.fields ?? []).map((f: any) => f.type) : [schema];
  const cols = columnsOf(schema);
  const t = quoteTable(table, dialect);
  const lines = cols.map((c, k) => {
    const type = sqlType(fieldTypes[k], dialect, named, ns, new Set());
    let line = `  ${quoteIdent(c.name, dialect)} ${type}`;
    // BigQuery arrays (REPEATED) can't be NOT NULL; an absent array reads as empty.
    if (!c.nullable && !(dialect === 'bigquery' && type.startsWith('ARRAY<'))) line += ' NOT NULL';
    if (c.doc) {
      if (dialect === 'bigquery') line += ` OPTIONS(description=${literal(c.doc, dialect)})`;
      else if (dialect === 'spark' || dialect === 'snowflake') line += ` COMMENT ${literal(c.doc, dialect)}`;
    }
    return line;
  });
  const tableDoc: string | undefined = isRecord && typeof top.doc === 'string' ? top.doc : undefined;
  let sql = `CREATE TABLE ${t} (\n${lines.join(',\n')}\n)`;
  if (tableDoc) {
    if (dialect === 'bigquery') sql += `\nOPTIONS(description=${literal(tableDoc, dialect)})`;
    else if (dialect === 'spark') sql += `\nCOMMENT ${literal(tableDoc, dialect)}`;
    else if (dialect === 'snowflake') sql += `\nCOMMENT = ${literal(tableDoc, dialect)}`;
  }
  sql += ';';
  if (dialect === 'postgres' || dialect === 'duckdb') {
    if (tableDoc) sql += `\nCOMMENT ON TABLE ${t} IS ${literal(tableDoc, dialect)};`;
    for (const c of cols) if (c.doc) sql += `\nCOMMENT ON COLUMN ${t}.${quoteIdent(c.name, dialect)} IS ${literal(c.doc, dialect)};`;
  }
  return sql + '\n';
}
