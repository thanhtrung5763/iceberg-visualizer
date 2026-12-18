import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SortKey } from '../../src/avro/model';
import { compareKeys, describeFilter, FilterError, parseFilter, type Cell, type QueryColumn } from '../../src/avro/query';
import { StatsAccumulator, statsToCsv, statsToMarkdown } from '../../src/avro/stats';

const COLS: QueryColumn[] = [
  { name: 'fare', kind: 'number' },
  { name: 'payment', kind: 'string' },
  { name: 'id', kind: 'bigint' },
  { name: 'paid', kind: 'boolean' },
  { name: 'Pickup Time', kind: 'timestamp', unit: 'micros' },
  { name: 'day', kind: 'date', unit: 'days' },
  { name: 'ts_ms', kind: 'timestamp', unit: 'millis' },
  { name: 'ts_ns', kind: 'timestamp', unit: 'nanos' },
  { name: 'at', kind: 'time', unit: 'time-millis' },
  { name: 'at_us', kind: 'time', unit: 'time-micros' },
  { name: 'plan', kind: 'enum' },
  { name: 'Name', kind: 'string' },
  { name: 'name', kind: 'string' },
  { name: 'price', kind: 'decimal' },
  { name: 'tags', kind: 'nested' },
];

type Row = Record<string, SortKey | [SortKey, string]>;

/** Builds a cell accessor for one row; text defaults to String(key) ('' for null). */
function rowOf(r: Row): (i: number) => Cell {
  const cells = COLS.map((c) => {
    const v = r[c.name];
    if (Array.isArray(v)) return { key: v[0], text: v[1] };
    const key = v === undefined ? null : v;
    return { key, text: key === null ? '' : String(key) };
  });
  return (i) => cells[i];
}

const ROWS: Row[] = [
  { fare: 12.5, payment: 'card', id: 1n, paid: true, plan: 'FREE', Name: 'Alice', name: 'alice', price: 9.99, tags: [1, '["a","b"]'] },
  { fare: 75, payment: 'Cash', id: 2n, paid: false, plan: 'PRO', Name: 'Bob', name: 'bob', price: 100 },
  { fare: null, payment: null, id: 3n, paid: null, plan: null, Name: '', name: '' },
  { fare: 50, payment: 'CARD', id: 9007199254740993n, paid: true, plan: 'pro', Name: 'Carol Ann', name: 'carol' },
];

function match(expr: string, rows: Row[] = ROWS): number[] {
  const { predicate } = parseFilter(expr, COLS);
  const out: number[] = [];
  rows.forEach((r, i) => {
    if (predicate(rowOf(r))) out.push(i);
  });
  return out;
}

function err(expr: string): FilterError {
  try {
    parseFilter(expr, COLS);
  } catch (e) {
    assert.ok(e instanceof FilterError, `expected FilterError, got ${e}`);
    return e;
  }
  assert.fail(`expected '${expr}' to fail`);
}

describe('compareKeys', () => {
  it('orders null < boolean < numbers < strings', () => {
    const keys: SortKey[] = ['b', 2, null, true, 1n, false, 'a', -1.5];
    keys.sort(compareKeys);
    assert.deepEqual(keys, [null, false, true, -1.5, 1n, 2, 'a', 'b']);
  });
  it('compares number and bigint exactly', () => {
    assert.equal(compareKeys(9007199254740992, 9007199254740993n), -1);
    assert.equal(compareKeys(9007199254740993n, 9007199254740992), 1);
    assert.equal(compareKeys(5, 5n), 0);
    assert.equal(compareKeys(4.5, 5n), -1);
    assert.equal(compareKeys(5.5, 5n), 1);
    assert.equal(compareKeys(-4.5, -5n), 1);
  });
  it('orders strings by code point', () => {
    // U+FF5E (BMP, above surrogates) < U+1F600 (astral) by code point, though not by UTF-16 unit.
    assert.equal(compareKeys('\uff5e', '\u{1f600}'), -1);
    assert.equal(compareKeys('B', 'a'), -1);
    assert.equal(compareKeys('ab', 'abc'), -1);
  });
});

describe('parseFilter grammar', () => {
  it('numeric comparisons', () => {
    assert.deepEqual(match('fare > 50'), [1]);
    assert.deepEqual(match('fare >= 50'), [1, 3]);
    assert.deepEqual(match('fare < 50'), [0]);
    assert.deepEqual(match('fare <= 50'), [0, 3]);
    assert.deepEqual(match('fare = 50'), [3]);
    assert.deepEqual(match('fare == 50'), [3]);
    assert.deepEqual(match('fare != 50'), [0, 1]);
    assert.deepEqual(match('fare <> 50'), [0, 1]);
    assert.deepEqual(match('fare>-1e3'), [0, 1, 3]);
    assert.deepEqual(match('fare = 12.5'), [0]);
    assert.deepEqual(match('fare = "75"'), [1]);
  });

  it('AND binds tighter than OR; NOT and parentheses', () => {
    assert.deepEqual(match('fare > 60 OR fare < 20 AND payment = card'), [0, 1]);
    assert.deepEqual(match('fare > 60 OR fare < 20 AND payment = cash'), [1]);
    assert.deepEqual(match('(fare > 60 OR fare < 20) AND payment = cash'), [1]);
    assert.deepEqual(match('NOT fare > 60'), [0, 2, 3]);
    assert.deepEqual(match('not (fare > 60 or fare < 20)'), [2, 3]);
    assert.deepEqual(match('NOT NOT fare = 50'), [3]);
    assert.deepEqual(match('fare = 50 or fare = 75 or fare = 12.5'), [0, 1, 3]);
    assert.deepEqual(match('fare > 1 and fare < 100 and payment = card'), [0, 3]);
  });

  it('case-insensitive keywords and columns, exact name preferred', () => {
    assert.deepEqual(match('FARE > 50 And PAYMENT = "cash"'), [1]);
    assert.deepEqual(match('Name = "Bob"'), [1]);
    assert.deepEqual(parseFilter('Name = x', COLS).columns, [11]);
    assert.deepEqual(parseFilter('name = x', COLS).columns, [12]);
    assert.deepEqual(parseFilter('NAME = x', COLS).columns, [11]); // first case-insensitive match
  });

  it('quoted column names and values with escapes', () => {
    const rows: Row[] = [{ 'Pickup Time': 1, payment: 'say "hi"' }, { payment: "it's" }];
    assert.deepEqual(match('"Pickup Time" = 1', rows), [0]);
    assert.deepEqual(match('`Pickup Time` = 1', rows), [0]);
    assert.deepEqual(match('payment = "say \\"hi\\""', rows), [0]);
    assert.deepEqual(match("payment = 'it\\'s'", rows), [1]);
    assert.deepEqual(match("payment = 'it''s'", rows), [1]);
    assert.deepEqual(match('payment = "\\u0069t\'s"', rows), [1]);
  });

  it('reports the columns used', () => {
    assert.deepEqual(parseFilter('payment = a OR fare > 1 AND fare < 3', COLS).columns, [0, 1]);
  });
});

describe('parseFilter errors', () => {
  it('unknown column suggests the closest name with its position', () => {
    const e = err('payment = card AND fair > 50');
    assert.equal(e.message, "unknown column 'fair' — did you mean 'fare'?");
    assert.equal(e.pos, 19);
    assert.equal(err('zzzzzzzz = 1').message, "unknown column 'zzzzzzzz'");
  });
  it('bad literals for the column kind', () => {
    assert.equal(err('fare > abc').pos, 7);
    assert.match(err('fare > abc').message, /expected a number/);
    assert.match(err('paid = maybe').message, /true or false/);
    assert.match(err('day > 2026-02-30').message, /expected a date/);
    assert.match(err('at > 10h').message, /expected a time/);
  });
  it('unbalanced parentheses', () => {
    const open = err('(fare > 1 AND (fare < 3)');
    assert.match(open.message, /missing '\)'/);
    assert.equal(open.pos, 0);
    const close = err('fare > 1)');
    assert.match(close.message, /unbalanced '\)'/);
    assert.equal(close.pos, 8);
    assert.equal(err('fare IN (1, 2').pos, 8);
  });
  it('other syntax errors', () => {
    assert.match(err('').message, /empty/);
    assert.match(err('fare').message, /expected an operator/);
    assert.match(err('fare >').message, /expected a value/);
    assert.match(err('payment = "abc').message, /unterminated string/);
    assert.equal(err('payment = "abc').pos, 10);
    assert.match(err('fare > 1 fare < 2').message, /expected AND, OR/);
    assert.match(err('payment MATCHES /(/').message, /bad regex/);
    assert.match(err('payment IS maybe').message, /NULL or EMPTY/);
    assert.match(err('fare > null').message, /IS NULL/);
  });
});

describe('operators by kind', () => {
  it('strings: case-insensitive equality, code-point ordering', () => {
    assert.deepEqual(match('payment = "card"'), [0, 3]);
    assert.deepEqual(match('payment != card'), [1]);
    assert.deepEqual(match('payment < "a"'), [1, 3]); // 'Cash', 'CARD' (uppercase sorts first)
    assert.deepEqual(match('payment >= "card"'), [0]);
    assert.deepEqual(match('payment <= "CARD"'), [3]);
  });
  it('CONTAINS / STARTS WITH / ENDS WITH / NOT CONTAINS', () => {
    assert.deepEqual(match('Name CONTAINS "o"'), [1, 3]);
    assert.deepEqual(match('Name contains AN'), [3]);
    assert.deepEqual(match('Name STARTS WITH "car"'), [3]);
    assert.deepEqual(match('Name ENDS WITH "ICE"'), [0]);
    assert.deepEqual(match('Name NOT CONTAINS "o"'), [0, 2]);
    assert.deepEqual(match('payment NOT CONTAINS "a"'), []); // null excluded
    assert.deepEqual(match('fare CONTAINS "5"'), [0, 1, 3]);
  });
  it('enum, uuid, nested compare text case-insensitively', () => {
    assert.deepEqual(match('plan = pro'), [1, 3]);
    assert.deepEqual(match('plan IN ("free", "PRO")'), [0, 1, 3]);
    assert.deepEqual(match('tags CONTAINS "b"'), [0]);
    const rows: Row[] = [{ payment: 'ABCDEF01-0000-0000-0000-000000000000' }];
    const cols: QueryColumn[] = [{ name: 'u', kind: 'uuid' }];
    const p = parseFilter('u = "abcdef01-0000-0000-0000-000000000000"', cols).predicate;
    assert.equal(p(() => ({ key: rows[0].payment as string, text: rows[0].payment as string })), true);
  });
  it('booleans', () => {
    assert.deepEqual(match('paid = true'), [0, 3]);
    assert.deepEqual(match('paid = FALSE'), [1]);
    assert.deepEqual(match('paid != true'), [1]);
    assert.deepEqual(match('paid IN (false)'), [1]);
  });
  it('bigint columns compare exactly beyond 2^53', () => {
    assert.deepEqual(match('id = 9007199254740993'), [3]);
    assert.deepEqual(match('id > 9007199254740992'), [3]);
    assert.deepEqual(match('id < 2.5'), [0, 1]);
    assert.deepEqual(match('id = 2.5'), []);
    assert.deepEqual(match('id IN (2, 9007199254740993)'), [1, 3]);
  });
  it('decimal columns', () => {
    assert.deepEqual(match('price >= 9.99'), [0, 1]);
    assert.deepEqual(match('price < 10'), [0]);
  });
  it('IN / NOT IN', () => {
    assert.deepEqual(match('fare IN (50, 75)'), [1, 3]);
    assert.deepEqual(match('fare NOT IN (50, 75)'), [0]);
    assert.deepEqual(match('payment in (CASH, "nope")'), [1]);
    assert.deepEqual(match('payment not in (cash)'), [0, 3]);
    assert.deepEqual(match('payment IN (cash, null)'), [1, 2]);
  });
  it('MATCHES /regex/flags', () => {
    assert.deepEqual(match('Name MATCHES /^[ab]/i'), [0, 1]);
    assert.deepEqual(match('Name MATCHES /^[ab]/'), []);
    assert.deepEqual(match('Name MATCHES /\\s/ AND fare > 1'), [3]);
    assert.deepEqual(match('Name MATCHES /a/g'), [3]); // g ignored, no lastIndex state
    assert.deepEqual(match('Name MATCHES "^B"'), [1]);
    assert.deepEqual(match('Name MATCHES /x[/]y|Bob/'), [1]);
  });
});

describe('null semantics', () => {
  it('null never satisfies comparisons', () => {
    assert.deepEqual(match('fare != 1'), [0, 1, 3]);
    assert.deepEqual(match('payment != "zzz"'), [0, 1, 3]);
    assert.deepEqual(match('paid != true'), [1]);
    assert.deepEqual(match('payment < "zzz"'), [0, 1, 3]);
  });
  it('IS NULL / IS NOT NULL / IS EMPTY / IS NOT EMPTY / = null', () => {
    assert.deepEqual(match('fare IS NULL'), [2]);
    assert.deepEqual(match('fare is not null'), [0, 1, 3]);
    assert.deepEqual(match('fare = null'), [2]);
    assert.deepEqual(match('fare != null'), [0, 1, 3]);
    const rows: Row[] = [{ Name: null }, { Name: '' }, { Name: 'x' }];
    assert.deepEqual(match('Name IS EMPTY', rows), [0, 1]);
    assert.deepEqual(match('Name IS NOT EMPTY', rows), [2]);
    assert.deepEqual(match('Name IS NULL', rows), [0]);
  });
});

describe('date / time / timestamp literals', () => {
  const T = Date.UTC(2026, 2, 1, 10, 0, 0); // 2026-03-01T10:00:00Z in millis
  const DAY = Date.UTC(2026, 2, 1) / 86_400_000;

  it('dates → days since epoch', () => {
    const rows: Row[] = [{ day: DAY - 1 }, { day: DAY }, { day: DAY + 1 }];
    assert.deepEqual(match('day = 2026-03-01', rows), [1]);
    assert.deepEqual(match('day >= 2026-03-01', rows), [1, 2]);
    assert.deepEqual(match(`day < ${DAY}`, rows), [0]);
    assert.deepEqual(match('day = "2026-03-01"', rows), [1]);
    assert.deepEqual(match('day IN (2026-02-28, 2026-03-02)', rows), [0, 2]);
    assert.deepEqual(match('day > 2026-03-01T12:00:00Z', rows), [2]);
  });

  it('timestamps in millis', () => {
    const rows: Row[] = [{ ts_ms: T - 1 }, { ts_ms: T }, { ts_ms: T + 500 }];
    assert.deepEqual(match('ts_ms = 2026-03-01T10:00:00Z', rows), [1]);
    assert.deepEqual(match('ts_ms = 2026-03-01T10:00:00.5Z', rows), [2]);
    assert.deepEqual(match('ts_ms >= 2026-03-01T10:00:00', rows), [1, 2]);
    assert.deepEqual(match('ts_ms < 2026-03-01T12:00:00+02:00', rows), [0]);
    assert.deepEqual(match('ts_ms > 2026-03-01', rows), [0, 1, 2]);
  });

  it('timestamps in micros (bigint and number keys)', () => {
    const us = BigInt(T) * 1000n;
    const rows: Row[] = [{ 'Pickup Time': us - 1n }, { 'Pickup Time': us }, { 'Pickup Time': Number(us) + 1 }];
    assert.deepEqual(match('"Pickup Time" = 2026-03-01T10:00:00Z', rows), [1]);
    assert.deepEqual(match('"Pickup Time" > 2026-03-01T10:00:00Z', rows), [2]);
    assert.deepEqual(match('`pickup time` < 2026-03-01T10:00:00.000000001Z', rows), [0, 1]);
    assert.deepEqual(match('"Pickup Time" = 2026-03-01T10:00:00.000001Z', rows), [2]);
  });

  it('timestamps in nanos are bigint-exact', () => {
    const ns = BigInt(T) * 1_000_000n + 123_456_789n;
    const rows: Row[] = [{ ts_ns: ns - 1n }, { ts_ns: ns }, { ts_ns: ns + 1n }];
    assert.deepEqual(match('ts_ns = 2026-03-01T10:00:00.123456789Z', rows), [1]);
    assert.deepEqual(match('ts_ns > 2026-03-01T10:00:00.123456789Z', rows), [2]);
    assert.deepEqual(match('ts_ns <= 2026-03-01T10:00:00.123456789Z', rows), [0, 1]);
    assert.deepEqual(match(`ts_ns = ${ns}`, rows), [1]);
    assert.deepEqual(match('ts_ns IN (2026-03-01T10:00:00.12345679Z)', rows), [2]);
  });

  it('times since midnight', () => {
    const rows: Row[] = [{ at: 36_000_000, at_us: 36_000_000_000n }, { at: 36_000_500, at_us: 36_000_000_001n }];
    assert.deepEqual(match('at = 10:00', rows), [0]);
    assert.deepEqual(match('at = 10:00:00.5', rows), [1]);
    assert.deepEqual(match('at_us > 10:00:00', rows), [1]);
    assert.deepEqual(match('at_us = 10:00:00.000001', rows), [1]);
  });

  it('pre-epoch timestamps floor correctly', () => {
    const rows: Row[] = [{ ts_ms: -1 }, { ts_ms: 0 }];
    assert.deepEqual(match('ts_ms < 1970-01-01T00:00:00Z', rows), [0]);
    assert.deepEqual(match('ts_ms < 1970-01-01T00:00:00.0005Z', rows), [0, 1]);
    assert.deepEqual(match('ts_ms > 1969-12-31T23:59:59.9995Z', rows), [1]);
  });
});

describe('describeFilter', () => {
  it('normalises keywords, operators, names and values', () => {
    assert.equal(describeFilter("FARE>50 and payment=='card'", COLS), 'fare > 50 AND payment = "card"');
    assert.equal(describeFilter('`pickup time` <> 1 or not name is not null', COLS), '"Pickup Time" != 1 OR NOT name IS NOT NULL');
    assert.equal(describeFilter('(fare > 1 or fare < 0) and plan in (pro, "a b")', COLS), '(fare > 1 OR fare < 0) AND plan IN ("pro", "a b")');
    assert.equal(describeFilter('not (fare > 1 and fare < 2)', COLS), 'NOT (fare > 1 AND fare < 2)');
    assert.equal(describeFilter('Name starts with x', COLS), 'Name STARTS WITH "x"');
    assert.equal(describeFilter('Name matches /a+/gi', COLS), 'Name MATCHES /a+/i');
    assert.equal(describeFilter('day >= 2026-03-01 and paid = TRUE', COLS), 'day >= 2026-03-01 AND paid = true');
    // re-parsing the description gives the same description
    const d = describeFilter('(fare > 1 or fare < 0) and plan in (pro, "a b")', COLS);
    assert.equal(describeFilter(d, COLS), d);
  });
});

describe('predicate performance', () => {
  it('filters 1,000,000 rows in well under a second', () => {
    const N = 1_000_000;
    const fares = new Float64Array(N);
    const pays: string[] = ['card', 'cash', 'Card', 'voucher'];
    const payIdx = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      fares[i] = (i * 7919) % 200;
      payIdx[i] = i % 4;
    }
    const { predicate } = parseFilter('fare > 50 AND (payment = "card" OR payment CONTAINS "vouch") AND NOT fare IN (60, 70)', COLS);
    const fareCell: Cell = { key: 0, text: '' };
    const payCell: Cell = { key: '', text: '' };
    let row = 0;
    const cell = (c: number): Cell => {
      if (c === 0) {
        fareCell.key = fares[row];
        return fareCell;
      }
      const p = pays[payIdx[row]];
      payCell.key = p;
      payCell.text = p;
      return payCell;
    };
    const t0 = performance.now();
    let hits = 0;
    for (row = 0; row < N; row++) if (predicate(cell)) hits++;
    const ms = performance.now() - t0;
    console.log(`  1M-row predicate: ${ms.toFixed(1)} ms (${hits} hits)`);
    assert.ok(hits > 0 && hits < N);
    assert.ok(ms < 1000, `took ${ms} ms`);
  });
});

describe('StatsAccumulator', () => {
  it('numbers: min/max/mean/sum/distinct/top/histogram', () => {
    const a = new StatsAccumulator('fare', 'number');
    for (let i = 1; i <= 100; i++) a.add(i, `$${i}`);
    a.add(null, '');
    a.add(5, '$5');
    const s = a.snapshot(true);
    assert.equal(s.count, 102);
    assert.equal(s.nulls, 1);
    assert.equal(s.distinct, 100);
    assert.equal(s.distinctOver, false);
    assert.equal(s.min, '$1');
    assert.equal(s.max, '$100');
    assert.equal(s.sum, 5055);
    assert.equal(s.mean, 5055 / 101);
    assert.deepEqual(s.top![0], { value: '$5', count: 2 });
    assert.equal(s.top!.length, 10);
    assert.equal(s.minLength, null);
    assert.equal(s.done, true);
    assert.ok(s.histogram);
    assert.equal(s.histogram.length, 20);
    assert.equal(s.histogram.reduce((x, b) => x + b.count, 0), 101);
    assert.equal(s.histogram[0].lo, 1);
    assert.equal(s.histogram[19].hi, 100);
  });

  it('strings: lengths, case-sensitive distinct, no histogram', () => {
    const a = new StatsAccumulator('payment', 'string');
    for (const v of ['card', 'cash', 'card', 'Card', '', 'voucher']) a.add(v, v);
    a.add(null, '');
    const s = a.snapshot();
    assert.equal(s.distinct, 5);
    assert.equal(s.min, '');
    assert.equal(s.max, 'voucher');
    assert.equal(s.minLength, 0);
    assert.equal(s.maxLength, 7);
    assert.equal(s.meanLength, 23 / 6);
    assert.equal(s.mean, null);
    assert.equal(s.histogram, null);
    assert.deepEqual(s.top![0], { value: 'card', count: 2 });
    assert.equal(s.done, false);
  });

  it('bytes count byte lengths', () => {
    const a = new StatsAccumulator('b', 'bytes');
    a.add('0x00ff', '0x00ff');
    a.add('0x', '0x');
    const s = a.snapshot();
    assert.equal(s.minLength, 0);
    assert.equal(s.maxLength, 2);
  });

  it('bigints: exact min/max, numeric mean', () => {
    const a = new StatsAccumulator('id', 'bigint');
    a.add(9007199254740993n, '9007199254740993');
    a.add(9007199254740992n, '9007199254740992');
    a.add(-3n, '-3');
    const s = a.snapshot();
    assert.equal(s.min, '-3');
    assert.equal(s.max, '9007199254740993');
    assert.equal(s.distinct, 3);
    assert.ok(s.mean! > 6e15);
    assert.ok(s.histogram);
  });

  it('all nulls and a single value', () => {
    const a = new StatsAccumulator('x', 'number');
    a.add(null, '');
    let s = a.snapshot();
    assert.equal(s.min, null);
    assert.equal(s.mean, null);
    assert.equal(s.distinct, 0);
    assert.deepEqual(s.top, []);
    assert.equal(s.histogram, null);
    a.add(3, '3');
    a.add(3, '3');
    s = a.snapshot();
    assert.equal(s.histogram, null); // fewer than 2 distinct values
  });

  it('small integer ranges get one bin per value', () => {
    const a = new StatsAccumulator('n', 'number');
    for (let i = 0; i < 1000; i++) a.add(i % 3, String(i % 3));
    const h = a.snapshot().histogram!;
    assert.deepEqual(
      h.map((b) => b.count),
      [334, 333, 333],
    );
  });

  it('distinct overflow stops tracking', () => {
    const a = new StatsAccumulator('k', 'string', { distinctCap: 100 });
    for (let i = 0; i < 100; i++) a.add(`v${i}`, `v${i}`);
    assert.equal(a.snapshot().distinct, 100);
    a.add('v0', 'v0');
    assert.equal(a.snapshot().distinct, 100);
    a.add('new', 'new');
    const s = a.snapshot();
    assert.equal(s.distinct, null);
    assert.equal(s.distinctOver, true);
    assert.equal(s.top, null);
    assert.equal(s.count, 102);
    assert.equal(s.max, 'v99');
  });

  it('nested columns count distinct by text', () => {
    const a = new StatsAccumulator('tags', 'nested');
    a.add(1, '["a"]');
    a.add(1, '["b"]');
    a.add(1, '["a"]');
    assert.equal(a.snapshot().distinct, 2);
  });

  it('reservoir sampling is deterministic and bounded', () => {
    const run = () => {
      const a = new StatsAccumulator('n', 'number', { sampleSize: 100 });
      for (let i = 0; i < 10_000; i++) a.add(i, String(i));
      return a.snapshot().histogram!;
    };
    const h = run();
    assert.deepEqual(h, run());
    assert.equal(
      h.reduce((x, b) => x + b.count, 0),
      100,
    );
  });

  it('handles millions of add() calls quickly', () => {
    const N = 2_000_000;
    const texts = Array.from({ length: 1000 }, (_, i) => String(i));
    const a = new StatsAccumulator('n', 'number');
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const v = (i * 31) % 1000;
      a.add(v, texts[v]);
    }
    const ms = performance.now() - t0;
    const s = a.snapshot(true);
    console.log(`  2M-row number stats: ${ms.toFixed(1)} ms`);
    assert.equal(s.distinct, 1000);
    assert.ok(ms < 2000, `took ${ms} ms`);

    const b = new StatsAccumulator('s', 'string');
    const t1 = performance.now();
    for (let i = 0; i < N; i++) {
      const v = texts[(i * 31) % 1000];
      b.add(v, v);
    }
    const ms2 = performance.now() - t1;
    console.log(`  2M-row string stats: ${ms2.toFixed(1)} ms`);
    assert.equal(b.snapshot().distinct, 1000);
    assert.ok(ms2 < 2000, `took ${ms2} ms`);
  });
});

describe('reports', () => {
  const stats = (() => {
    const f = new StatsAccumulator('fare', 'number');
    const p = new StatsAccumulator('pay|ment', 'string');
    for (const [fare, pay] of [
      [1, 'card'],
      [2, 'cash'],
      [null, 'card, "x"'],
    ] as const) {
      f.add(fare, fare === null ? '' : String(fare));
      p.add(pay, pay);
    }
    return [f.snapshot(true), p.snapshot(true)];
  })();

  it('markdown has a table row per column and a top-values section', () => {
    const md = statsToMarkdown(stats, 'trips.avro');
    const lines = md.split('\n');
    assert.equal(lines[0], '# trips.avro');
    const header = lines.findIndex((l) => l.startsWith('| Column |'));
    assert.ok(header > 0);
    assert.ok(lines[header + 2].startsWith('| fare | number | 3 | 1 | 33.3% | 2 | 1 | 2 | 1.5 |'));
    assert.ok(lines[header + 3].startsWith('| pay\\|ment | string | 3 | 0 |'));
    assert.ok(md.includes('## Top values'));
    assert.ok(md.includes('### fare'));
    assert.ok(md.includes('### pay\\|ment'));
  });

  it('csv has a header and one quoted row per column', () => {
    const csv = statsToCsv(stats);
    const lines = csv.trimEnd().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], 'column,kind,count,nulls,distinct,distinct_over,min,max,mean,sum,min_length,max_length,mean_length,top');
    assert.ok(lines[1].startsWith('fare,number,3,1,2,false,1,2,1.5,3,,,,'));
    assert.ok(lines[2].startsWith('pay|ment,string,3,0,3,false,card,cash,,,4,9,'));
    assert.ok(lines[2].endsWith(',"card (1); card, ""x"" (1); cash (1)"'));
  });
});
