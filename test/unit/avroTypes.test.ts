import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { readAvro, readBlocks, readHeader, type AvroSchema } from '../../src/core/avro';
import { schemaToSql, type SqlDialect } from '../../src/avro/sql';
import { columnsOf, compileColumn, isNull, kindOf, namedTypes, shortType, type Codec } from '../../src/avro/types';

// Fixtures come from scripts/gen-avro-fixtures.py; the expected values below are the ones it writes.
const dir = path.resolve(__dirname, '../test/fixtures/avro');
const load = (name: string) => new Uint8Array(fs.readFileSync(path.join(dir, name)));

let schema: AvroSchema;
let rows: any[];
let named: Map<string, any>;
const codecs = new Map<string, Codec>();
const codec = (col: string) => codecs.get(col)!;
/** [display, json, key] of row `r`, column `col`. */
const cell = (col: string, r: number) => {
  const c = codec(col), v = rows[r][col];
  return [c.display(v), c.json(v), c.key(v)];
};

before(async () => {
  const { header, records } = await readAvro(load('all_types.avro'));
  schema = header.schema;
  rows = records;
  named = namedTypes(schema);
  for (const c of columnsOf(schema)) codecs.set(c.name, compileColumn(c.schema, named));
});

describe('all_types columns', () => {
  it('reads 50 rows', () => assert.equal(rows.length, 50));

  it('lists every field with short type, kind and nullability', () => {
    const got = columnsOf(schema).map((c) => `${c.name}: ${c.type} ${c.kind}${c.nullable ? ' null' : ''}`);
    assert.deepEqual(got, [
      'id: long bigint', 'flag: boolean boolean', 'i32: int number', 'i64: long bigint', 'f32: float number',
      'f64: double number', 'str: string string', 'raw: bytes bytes', 'opt_int: int? number null',
      'opt_str: string? string null', 'opt_double: double? number null', 'plan: enum Plan enum',
      'hash: fixed[16] bytes', 'tags: array<string> nested', 'attrs: map<long> nested', 'home: record Address nested',
      'work: record Address? nested null', 'billing: record Address nested', 'int_or_str: union<int, string> nested',
      'contact: union<record Email, record Phone>? nested null', 'history: array<record Event> nested',
      'day: date date', 't_ms: time-millis time', 't_us: time-micros time', 'ts_ms: timestamp-millis timestamp',
      'ts_us: timestamp-micros timestamp', 'ts_ns: timestamp-nanos timestamp',
      'lts_ms: local-timestamp-millis timestamp', 'lts_us: local-timestamp-micros timestamp',
      'lts_ns: local-timestamp-nanos timestamp', 'dec: decimal(10,2) decimal', 'dec_fixed: decimal(18,4) decimal',
      'opt_dec: decimal(10,2)? decimal null', 'uid: uuid uuid', 'uid_fixed: uuid uuid', 'dur: duration duration',
      'opt_ts: timestamp-micros? timestamp null',
    ]);
  });

  it('keeps doc, default and aliases', () => {
    const cols = new Map(columnsOf(schema).map((c) => [c.name, c]));
    assert.equal(cols.get('id')!.doc, 'Row number');
    assert.equal(cols.get('plan')!.default, '"FREE"');
    assert.equal(cols.get('opt_int')!.default, 'null');
    assert.equal(cols.get('id')!.default, undefined);
    assert.deepEqual(cols.get('opt_str')!.aliases, ['maybe_str']);
    assert.equal(cols.get('billing')!.schema, 'com.example.Address');
  });

  it('registers named types by short and full name', () => {
    for (const n of ['AllTypes', 'Plan', 'MD5', 'Address', 'Email', 'Phone', 'Event', 'Dec18', 'Uuid16', 'Duration']) {
      assert.ok(named.has(n), n);
      assert.equal(named.get(n), named.get(`com.example.${n}`), n);
    }
    assert.equal(named.get('Address').type, 'record');
  });
});

describe('all_types values', () => {
  it('primitives', () => {
    assert.deepEqual(cell('id', 3), ['3', 3, 3]);
    assert.deepEqual(cell('flag', 0), ['true', true, true]);
    assert.deepEqual(cell('i32', 1), ['-2147483648', -2147483648, -2147483648]);
    assert.deepEqual(cell('i64', 0), ['9007199254740993', '9007199254740993', 9007199254740993n]);
    assert.deepEqual(cell('i64', 1), ['-9007199254740993', '-9007199254740993', -9007199254740993n]);
    assert.deepEqual(cell('i64', 2), ['-1', -1, -1]);
    assert.deepEqual(cell('str', 0), ['héllo, "world"', 'héllo, "world"', 'héllo, "world"']);
    assert.deepEqual(cell('str', 2), ['日本語', '日本語', '日本語']);
  });

  it('floats in shortest form, specials labelled', () => {
    assert.deepEqual(cell('f32', 0), ['0.1', 0.1, Math.fround(0.1)]);
    assert.deepEqual(cell('f32', 1).slice(0, 2), ['NaN', 'NaN']);
    assert.deepEqual(cell('f32', 2), ['Infinity', 'Infinity', Infinity]);
    assert.deepEqual(cell('f32', 3).slice(0, 2), ['-55.36', -55.36]);
    assert.deepEqual(cell('f64', 0), ['0.1', 0.1, 0.1]);
    assert.deepEqual(cell('f64', 1), ['-Infinity', '-Infinity', -Infinity]);
    assert.deepEqual(cell('f64', 2).slice(0, 2), ['-0', 0]);
    assert.deepEqual(cell('opt_double', 1), ['1e+21', 1e21, 1e21]);
    assert.deepEqual(cell('opt_double', 2).slice(0, 2), ['NaN', 'NaN']);
  });

  it('bytes and fixed as hex, display truncated after 32 bytes', () => {
    const full = '0x' + Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
    assert.deepEqual(cell('raw', 0), [full.slice(0, 66) + '…', full, full]);
    assert.deepEqual(cell('raw', 1), ['0x', '0x', '0x']);
    assert.deepEqual(cell('raw', 2), ['0xff', '0xff', '0xff']);
    assert.deepEqual(cell('hash', 0), Array(3).fill('0xd41d8cd98f00b204e9800998ecf8427e'));
  });

  it('nullable unions: null is empty text, null json, null key', () => {
    for (const col of ['opt_int', 'opt_str', 'opt_double', 'work', 'contact', 'opt_dec', 'opt_ts']) {
      assert.ok(isNull(rows[0][col]), col);
      assert.deepEqual(cell(col, 0), ['', null, null], col);
    }
    assert.deepEqual(cell('opt_int', 1), ['0', 0, 0]);
    assert.deepEqual(cell('opt_str', 1), ['', '', '']);
    assert.ok(isNull(undefined) && !isNull(0) && !isNull(''));
  });

  it('enum as its symbol', () => assert.deepEqual(cell('plan', 1), ['ENTERPRISE', 'ENTERPRISE', 'ENTERPRISE']));

  it('union<int, string> takes the branch of the value', () => {
    assert.deepEqual(cell('int_or_str', 0), ['42', 42, 42]);
    assert.deepEqual(cell('int_or_str', 1), ['forty-two', 'forty-two', 'forty-two']);
  });

  it('union of records picks the record whose fields match', () => {
    assert.deepEqual(cell('contact', 1), ['{"number":"+1-555-0100","ext":7}', { number: '+1-555-0100', ext: 7 }, '{"number":"+1-555-0100","ext":7}']);
    assert.deepEqual(cell('contact', 2)[1], { address: 'a@example.com' });
    assert.deepEqual(cell('contact', 5)[1], { number: '555-0005', ext: null });
  });

  it('nested values as compact JSON, through named references', () => {
    assert.deepEqual(cell('tags', 0), ['["a","b"]', ['a', 'b'], '["a","b"]']);
    assert.deepEqual(cell('attrs', 0), ['{"x":1,"y":-2}', { x: 1, y: -2 }, '{"x":1,"y":-2}']);
    assert.deepEqual(cell('attrs', 2)[1], { big: '9007199254740993' });
    const paris = '{"street":"1 Rue de Rivoli","city":"Paris","zip":75001}';
    assert.deepEqual(cell('home', 0), [paris, { street: '1 Rue de Rivoli', city: 'Paris', zip: 75001 }, paris]);
    assert.equal(cell('work', 1)[0], '{"street":"2 Chome","city":"Osaka","zip":5300001}');
    assert.equal(cell('billing', 0)[0], '{"street":"Main St","city":"Springfield","zip":null}');
  });

  it('nested logical types apply inside records and arrays', () => {
    assert.deepEqual(cell('history', 0)[1], [{ at: '2024-01-02T03:04:05.678Z', plan: 'FREE', amount: '9.99' }]);
    assert.equal(cell('history', 2)[0],
      '[{"at":"1960-05-06T07:08:09Z","plan":"ENTERPRISE","amount":"-0.50"},{"at":"2030-01-01T00:00:00Z","plan":"PRO","amount":"100.00"}]');
  });

  it('date', () => {
    assert.deepEqual(cell('day', 0), ['2024-02-29', '2024-02-29', 19782]);
    assert.deepEqual(cell('day', 1), ['1970-01-01', '1970-01-01', 0]);
    assert.deepEqual(cell('day', 2), ['1900-01-01', '1900-01-01', -25567]);
  });

  it('time-millis and time-micros', () => {
    assert.deepEqual(cell('t_ms', 0), ['13:45:30.123', '13:45:30.123', 49530123]);
    assert.deepEqual(cell('t_ms', 1), ['00:00:00', '00:00:00', 0]);
    assert.deepEqual(cell('t_ms', 2)[0], '23:59:59.999');
    assert.deepEqual(cell('t_us', 0), ['23:59:59.999999', '23:59:59.999999', 86399999999]);
    assert.deepEqual(cell('t_us', 1)[0], '00:00:00.500000');
    assert.deepEqual(cell('t_us', 2)[0], '12:00:00.000001');
  });

  it('timestamps (UTC, with Z)', () => {
    assert.deepEqual(cell('ts_ms', 0), ['2024-01-02T03:04:05.678Z', '2024-01-02T03:04:05.678Z', 1704164645678]);
    assert.deepEqual(cell('ts_ms', 1)[0], '1970-01-01T00:00:00Z');
    assert.deepEqual(cell('ts_ms', 2)[0], '1900-01-01T00:00:00.001Z');
    assert.deepEqual(cell('ts_us', 0), ['1969-12-31T23:59:59.999999Z', '1969-12-31T23:59:59.999999Z', -1]);
    assert.deepEqual(cell('ts_us', 1)[0], '2024-03-10T08:00:00.500000Z');
    assert.deepEqual(cell('ts_us', 2), ['9999-12-31T23:59:59.999999Z', '9999-12-31T23:59:59.999999Z', 253402300799999999n]);
    assert.deepEqual(cell('ts_ns', 0), ['2023-11-14T22:13:20.123456789Z', '2023-11-14T22:13:20.123456789Z', 1700000000123456789n]);
    assert.deepEqual(cell('ts_ns', 1)[0], '1970-01-01T00:00:00Z');
    assert.deepEqual(cell('ts_ns', 2), ['1969-12-31T23:59:59.999999999Z', '1969-12-31T23:59:59.999999999Z', -1]);
    assert.deepEqual(cell('opt_ts', 1), ['2001-09-09T01:46:40Z', '2001-09-09T01:46:40Z', 1e15]);
  });

  it('local timestamps (no Z)', () => {
    assert.deepEqual(cell('lts_ms', 0)[0], '2024-06-01T12:00:00');
    assert.deepEqual(cell('lts_ms', 1)[0], '1999-12-31T23:59:59.999');
    assert.deepEqual(cell('lts_ms', 2), ['0001-01-01T00:00:00', '0001-01-01T00:00:00', -62135596800000]);
    assert.deepEqual(cell('lts_us', 0)[0], '2000-01-01T00:00:00.000001');
    assert.deepEqual(cell('lts_us', 2)[0], '2024-02-29T12:30:45.123400');
    assert.deepEqual(cell('lts_ns', 0)[0], '1969-12-31T23:59:59.999999999');
    assert.deepEqual(cell('lts_ns', 1)[0], '1970-01-01T00:00:00.000001500');
    assert.deepEqual(cell('lts_ns', 2)[0], '1970-01-02T00:00:00');
  });

  it('decimals on bytes and fixed, exact', () => {
    assert.deepEqual(cell('dec', 0), ['-12345678.90', '-12345678.90', -12345678.9]);
    assert.deepEqual(cell('dec', 1), ['0.05', '0.05', 0.05]);
    assert.deepEqual(cell('dec', 2), ['12.00', '12.00', 12]);
    assert.deepEqual(cell('dec_fixed', 0).slice(0, 2), ['-99999999999999.9999', '-99999999999999.9999']);
    assert.deepEqual(cell('dec_fixed', 1), ['0.0001', '0.0001', 0.0001]);
    assert.deepEqual(cell('dec_fixed', 2)[0], '12345678901234.5678');
    assert.deepEqual(cell('opt_dec', 1), ['-0.01', '-0.01', -0.01]);
    assert.deepEqual(cell('opt_dec', 2)[0], '99999999.99');
  });

  it('uuid on string (lowercased) and fixed[16]', () => {
    const u = '123e4567-e89b-12d3-a456-426614174000';
    assert.deepEqual(cell('uid', 0), [u, u, u]);
    assert.deepEqual(cell('uid_fixed', 0), [u, u, u]);
    assert.equal(cell('uid', 2)[0], 'ffffffff-ffff-ffff-ffff-ffffffffffff');
    assert.equal(cell('uid_fixed', 2)[0], 'abababab-abab-abab-abab-abababababab');
  });

  it('duration', () => {
    assert.deepEqual(cell('dur', 0), ['1 mo 2 d 3.004 s', '1 mo 2 d 3.004 s', 2592000000 + 2 * 86400000 + 3004]);
    assert.deepEqual(cell('dur', 1), ['0 s', '0 s', 0]);
    assert.equal(cell('dur', 2)[0], '1000 mo 31 d 0.004 s');
  });

  it('every json value survives JSON.stringify', () => {
    for (const [name, c] of codecs) for (const r of rows) assert.doesNotThrow(() => JSON.stringify(c.json(r[name])), name);
  });
});

describe('schemas without fixtures', () => {
  it('shortType and kindOf for unions and wrappers', () => {
    assert.equal(shortType(['null', 'int', 'string']), 'union<int, string>?');
    assert.equal(kindOf(['null', 'int', 'string']), 'nested');
    assert.equal(shortType('null'), 'null');
    assert.equal(kindOf(['null']), 'null');
    assert.equal(shortType({ type: 'map', values: ['null', 'long'] }), 'map<long?>');
    assert.equal(shortType({ type: { type: 'array', items: 'int' } } as any), 'array<int>');
    assert.equal(shortType({ type: 'fixed', name: 'U', size: 16, logicalType: 'uuid' }), 'uuid');
    assert.equal(shortType({ type: 'int', logicalType: 'unknown-thing' }), 'int');
    assert.equal(kindOf({ type: 'string', logicalType: 'uuid' }), 'uuid');
  });

  it('a non-record top level schema gives one "value" column', () => {
    assert.deepEqual(columnsOf('long').map((c) => [c.name, c.type, c.kind, c.nullable]), [['value', 'long', 'bigint', false]]);
    assert.deepEqual(columnsOf(['null', 'string']).map((c) => [c.name, c.type, c.nullable]), [['value', 'string?', true]]);
  });

  it('recursive records compile and render', () => {
    const node: AvroSchema = { type: 'record', name: 'Node', namespace: 'x', fields: [
      { name: 'v', type: 'int' }, { name: 'next', type: ['null', 'Node'] }] };
    const c = compileColumn(node, namedTypes(node));
    assert.equal(c.display({ v: 1, next: { v: 2, next: null } }), '{"v":1,"next":{"v":2,"next":null}}');
    assert.match(schemaToSql({ type: 'record', name: 'T', fields: [{ name: 'n', type: node }] }, 't', 'duckdb'), /"next" JSON/);
  });

  it('union of a record and a map', () => {
    const u: AvroSchema = ['null', { type: 'map', values: 'int' },
      { type: 'record', name: 'P', fields: [{ name: 'at', type: { type: 'int', logicalType: 'date' } }] }];
    const c = compileColumn(u, namedTypes(u));
    assert.deepEqual(c.json({ at: 0 }), { at: '1970-01-01' });
    assert.deepEqual(c.json({ a: 1, b: 2 }), { a: 1, b: 2 });
  });

  it('union picks long vs double and fixed by size', () => {
    const c = compileColumn(['long', 'double'], new Map());
    assert.equal(c.display(5), '5');
    assert.equal(c.display(2.5), '2.5');
    assert.equal(c.json(2 ** 60), 2 ** 60);
    const f: AvroSchema = [{ type: 'fixed', name: 'U', size: 16, logicalType: 'uuid' }, 'bytes'];
    const cf = compileColumn(f, namedTypes(f));
    assert.equal(cf.display(new Uint8Array(16)), '00000000-0000-0000-0000-000000000000');
    assert.equal(cf.display(new Uint8Array([1, 2])), '0x0102');
  });

  it('long nested display is truncated', () => {
    const c = compileColumn({ type: 'array', items: 'string' }, new Map());
    const s = c.display(Array.from({ length: 100 }, (_, i) => `item-${i}`));
    assert.equal(s.length, 201);
    assert.ok(s.endsWith('…'));
  });

  it('decimal with zero scale and short negatives', () => {
    const c = compileColumn({ type: 'bytes', logicalType: 'decimal', precision: 5, scale: 0 }, new Map());
    assert.equal(c.display(new Uint8Array([0xff])), '-1');
    assert.equal(c.display(new Uint8Array([])), '0');
    const c3 = compileColumn({ type: 'bytes', logicalType: 'decimal', precision: 5, scale: 3 }, new Map());
    assert.equal(c3.display(new Uint8Array([0xff, 0x85])), '-0.123');
  });
});

describe('other fixtures', () => {
  it('not_record: one value column of longs', async () => {
    const { header, records } = await readAvro(load('not_record.avro'));
    const cols = columnsOf(header.schema);
    assert.deepEqual(cols.map((c) => [c.name, c.type, c.kind]), [['value', 'long', 'bigint']]);
    assert.equal(records.length, 100);
    const c = compileColumn(cols[0].schema, namedTypes(header.schema));
    assert.equal(c.display(records[0]), '-50');
    assert.equal(c.display(records[99]), String(99 * 99 - 50));
  });

  it('empty: header only', async () => {
    const { header, records } = await readAvro(load('empty.avro'));
    assert.equal(records.length, 0);
    assert.deepEqual(columnsOf(header.schema).map((c) => c.type), ['long', 'string', 'double?', 'array<string>']);
  });

  it('big_ids: exact beyond 2^53', async () => {
    const { header, records } = await readAvro(load('big_ids.avro'));
    const c = compileColumn(columnsOf(header.schema)[0].schema, namedTypes(header.schema));
    for (const r of records) assert.equal(c.display(r.id), r.label);
    const keys = records.map((r) => c.key(r.id));
    assert.equal(keys[5], 9007199254740993n);
    assert.equal(keys[7], 9223372036854775807n);
    assert.equal(keys[8], -9223372036854775808n);
    assert.equal(c.json(records[7].id), '9223372036854775807');
    assert.equal(c.json(records[3].id), 9007199254740991);
  });

  it('codec files decode to the same 1,000 rows in 40 blocks', async () => {
    let first: string | undefined;
    for (const codecName of ['null', 'deflate', 'snappy', 'zstandard']) {
      const bytes = load(`codec_${codecName}.avro`);
      const header = readHeader(bytes);
      assert.equal(header.codec, codecName);
      let blocks = 0;
      const all: unknown[] = [];
      for await (const b of readBlocks(bytes, header)) { blocks++; all.push(...b); }
      assert.equal(all.length, 1000);
      assert.equal(blocks, 40);
      const cols = columnsOf(header.schema);
      const cs = cols.map((c) => compileColumn(c.schema, namedTypes(header.schema)));
      const text = JSON.stringify(all.map((r: any) => cols.map((c, i) => cs[i].json(r[c.name]))));
      if (first === undefined) first = text; else assert.equal(text, first, codecName);
    }
  });

  it('trips: realistic dataset shape', async () => {
    const { header, records } = await readAvro(load('trips.avro'));
    assert.equal(records.length, 20000);
    assert.deepEqual(columnsOf(header.schema).map((c) => `${c.name}: ${c.type}`), [
      'trip_id: long', 'pickup: timestamp-micros', 'dropoff: timestamp-micros', 'passengers: int', 'distance_km: double',
      'fare: decimal(10,2)', 'payment: enum Payment', 'zone: string', 'tags: array<string>', 'driver: record Driver',
      'notes: string?',
    ]);
    const nt = namedTypes(header.schema);
    const cols = columnsOf(header.schema);
    const pickup = compileColumn(cols[1].schema, nt);
    assert.match(pickup.display(records[0].pickup), /^2024-01-01T00:0\d:\d\d(\.\d{6})?Z$/);
    const driver = compileColumn(cols[9].schema, nt);
    assert.match(driver.display(records[0].driver), /^\{"id":\d+,"name":"[^"]+","rating":(null|\d(\.\d)?)\}$/);
  });
});

describe('schemaToSql', () => {
  const sql = (d: SqlDialect) => schemaToSql(schema, 'db.all_types', d);
  const has = (text: string, lines: string[]) => { for (const l of lines) assert.ok(text.includes(l), `missing: ${l}\n${text}`); };

  it('postgres', () => {
    const s = sql('postgres');
    assert.ok(s.startsWith('CREATE TABLE "db"."all_types" (\n  "id" BIGINT NOT NULL,\n'));
    has(s, ['"f64" DOUBLE PRECISION NOT NULL,', '"raw" BYTEA NOT NULL,', '"opt_int" INTEGER,', '"plan" TEXT NOT NULL,',
      '"tags" TEXT[] NOT NULL,', '"attrs" JSONB NOT NULL,', '"home" JSONB NOT NULL,', '"history" JSONB NOT NULL,',
      '"ts_us" TIMESTAMPTZ NOT NULL,', '"lts_us" TIMESTAMP NOT NULL,', '"t_ms" TIME NOT NULL,', '"dec" NUMERIC(10,2) NOT NULL,',
      '"dec_fixed" NUMERIC(18,4) NOT NULL,', '"uid" UUID NOT NULL,', '"dur" INTERVAL NOT NULL,', '"opt_ts" TIMESTAMPTZ\n);',
      `COMMENT ON TABLE "db"."all_types" IS 'Every Avro type';`,
      `COMMENT ON COLUMN "db"."all_types"."str" IS 'It''s a string';`]);
  });

  it('duckdb', () => {
    has(sql('duckdb'), ['"f32" FLOAT NOT NULL,', '"raw" BLOB NOT NULL,', '"tags" VARCHAR[] NOT NULL,',
      '"attrs" MAP(VARCHAR, BIGINT) NOT NULL,', '"home" STRUCT("street" VARCHAR, "city" VARCHAR, "zip" INTEGER) NOT NULL,',
      '"work" STRUCT("street" VARCHAR, "city" VARCHAR, "zip" INTEGER),',
      '"history" STRUCT("at" TIMESTAMPTZ, "plan" VARCHAR, "amount" DECIMAL(10,2))[] NOT NULL,',
      '"int_or_str" JSON NOT NULL,', '"dec" DECIMAL(10,2) NOT NULL,', '"uid" UUID NOT NULL,',
      `COMMENT ON COLUMN "db"."all_types"."id" IS 'Row number';`]);
  });

  it('bigquery', () => {
    has(sql('bigquery'), ['CREATE TABLE `db`.`all_types` (', "`id` INT64 NOT NULL OPTIONS(description='Row number'),",
      '`i32` INT64 NOT NULL,', '`f32` FLOAT64 NOT NULL,', '`flag` BOOL NOT NULL,', '`raw` BYTES NOT NULL,',
      '`tags` ARRAY<STRING>,', '`attrs` JSON NOT NULL,', '`home` STRUCT<`street` STRING, `city` STRING, `zip` INT64> NOT NULL,',
      '`ts_us` TIMESTAMP NOT NULL,', '`lts_us` DATETIME NOT NULL,', '`dec` NUMERIC(10,2) NOT NULL,', '`uid` STRING NOT NULL,',
      "`str` STRING NOT NULL OPTIONS(description='It\\'s a string'),", "OPTIONS(description='Every Avro type');"]);
  });

  it('spark', () => {
    has(sql('spark'), ['`i32` INT NOT NULL,', '`raw` BINARY NOT NULL,', '`tags` ARRAY<STRING> NOT NULL,',
      '`attrs` MAP<STRING, BIGINT> NOT NULL,', '`home` STRUCT<`street`: STRING, `city`: STRING, `zip`: INT> NOT NULL,',
      '`lts_us` TIMESTAMP_NTZ NOT NULL,', '`ts_us` TIMESTAMP NOT NULL,', '`dec_fixed` DECIMAL(18,4) NOT NULL,',
      "`id` BIGINT NOT NULL COMMENT 'Row number',", "COMMENT 'Every Avro type';"]);
  });

  it('snowflake', () => {
    has(sql('snowflake'), ['"str" VARCHAR NOT NULL COMMENT \'It\'\'s a string\',', '"raw" BINARY NOT NULL,',
      '"tags" ARRAY NOT NULL,', '"attrs" OBJECT NOT NULL,', '"home" OBJECT NOT NULL,', '"contact" VARIANT,',
      '"ts_us" TIMESTAMP_TZ NOT NULL,', '"lts_us" TIMESTAMP_NTZ NOT NULL,', '"dec" NUMBER(10,2) NOT NULL,',
      '"uid" VARCHAR NOT NULL,', "COMMENT = 'Every Avro type';"]);
  });

  it('non-record schema and identifier quoting', () => {
    assert.equal(schemaToSql('long', 'v', 'postgres'), 'CREATE TABLE "v" (\n  "value" BIGINT NOT NULL\n);\n');
    const s: AvroSchema = { type: 'record', name: 'Q', fields: [{ name: 'we"ird', type: 'int' }, { name: 'b`t', type: 'int' }] };
    assert.ok(schemaToSql(s, 't', 'postgres').includes('"we""ird" INTEGER NOT NULL'));
    assert.ok(schemaToSql(s, 't', 'spark').includes('`b``t` INT NOT NULL'));
    assert.ok(schemaToSql({ type: 'record', name: 'D', fields: [{ name: 'x', type: { type: 'bytes', logicalType: 'decimal', precision: 40, scale: 2 } }] }, 't', 'bigquery')
      .includes('`x` BIGNUMERIC(40,2) NOT NULL'));
  });
});
