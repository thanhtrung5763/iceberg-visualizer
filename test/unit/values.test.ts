import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compareValues, decodeBound, formatBound, formatPartitionValue, formatValue, parseTypeParams, transformResultType,
} from '../../src/core/values';

const h = (s: string) => new Uint8Array(s.match(/../g)?.map((x) => parseInt(x, 16)) ?? []);

describe('parseTypeParams', () => {
  it('reads decimal precision/scale and fixed length', () => {
    assert.deepEqual(parseTypeParams('decimal(10, 2)'), { base: 'decimal', precision: 10, scale: 2 });
    assert.deepEqual(parseTypeParams('decimal(38,0)'), { base: 'decimal', precision: 38, scale: 0 });
    assert.deepEqual(parseTypeParams('fixed[16]'), { base: 'fixed', length: 16 });
    assert.deepEqual(parseTypeParams('timestamptz_ns'), { base: 'timestamptz_ns' });
    assert.deepEqual(parseTypeParams('geometry(srid:4326)'), { base: 'geometry' });
  });
});

// Bounds dumped (fastavro) from test/fixtures/v2_types/metadata/*-m0.avro; rows from scripts/gen-fixtures.py v2_types.
describe('formatBound on the v2_types fixture', () => {
  const types: Record<number, string> = {
    1: 'boolean', 2: 'int', 3: 'long', 4: 'float', 5: 'double', 6: 'decimal(10, 2)', 7: 'date', 8: 'time',
    9: 'timestamp', 10: 'timestamptz', 11: 'string', 12: 'binary', 13: 'fixed[4]',
  };
  const check = (bounds: Record<number, string>, expected: Record<number, string>) => {
    for (const id of Object.keys(types).map(Number)) assert.equal(formatBound(types[id], h(bounds[id])), expected[id], `field ${id}`);
  };
  it('row k=0 (lower bounds)', () => {
    check(
      { 1: '01', 2: '78ecffff', 3: '0000000000000000', 4: '00000080', 5: '0000000000000080', 6: '00', 7: '56470000', 8: 'c0b32e6c00000000',
        9: '80e04662c52a0600', 10: '0040204648470600', 11: '616c706861', 12: '00ff', 13: '00000000' },
      { 1: 'true', 2: '-5000', 3: '0', 4: '-0', 5: '-0', 6: '0.00', 7: '2020-01-01', 8: '00:30:15', 9: '2025-01-03T04:05:06',
        10: '2026-01-01T00:00:00Z', 11: 'alpha', 12: '0x00ff', 13: '0x00000000' },
    );
  });
  it('row k=3 (ångström)', () => {
    check(
      { 1: '00', 2: '30f8ffff', 3: '00ac23fc06000000', 4: '0000803f', 5: '00000000000012c0', 6: '0e76', 7: 'b1470000', 8: 'c09fe9ef02000000',
        9: '80a0fedfd7310600', 10: '0040204648470600', 11: 'c3a56e67737472c3b66d', 12: '03fc', 13: '03030303' },
      { 1: 'false', 2: '-2000', 3: '30000000000', 4: '1', 5: '-4.5', 6: '37.02', 7: '2020-04-01', 8: '03:30:15', 9: '2025-04-03T04:05:06',
        10: '2026-01-01T00:00:00Z', 11: 'ångström', 12: '0x03fc', 13: '0x03030303' },
    );
  });
  it('row k=23', () => {
    check(
      { 1: '00', 2: '50460000', 3: '007c118d35000000', 4: '5555f540', 5: '00000000004041c0', 6: '6ede', 7: '7f4b0000', 8: 'c06f72b313000000',
        9: '8020465104450600', 10: '008847f349470600', 11: 'c3a56e67737472c3b66d', 12: '17e8', 13: '17171717' },
      { 1: 'false', 2: '18000', 3: '230000000000', 4: '7.6666665', 5: '-34.5', 6: '283.82', 7: '2022-12-01', 8: '23:30:15',
        9: '2025-12-03T04:05:06', 10: '2026-01-01T02:00:00Z', 11: 'ångström', 12: '0x17e8', 13: '0x17171717' },
    );
  });
  it('manifest-list partition summaries (serialized with the transform result type)', () => {
    const spec: [string, string, string, string, string, string][] = [
      ['year', 'date', '32000000', '34000000', '2020', '2022'],
      ['month', 'timestamp', '94020000', '9f020000', '2025-01', '2025-12'],
      ['hour', 'timestamptz', '907d0700', '927d0700', '2026-01-01-00', '2026-01-01-02'],
      ['truncate[2]', 'string', '616c', 'c3a56e', 'al', 'ån'],
      ['bucket[4]', 'int', '00000000', '03000000', '0', '3'],
      ['identity', 'boolean', '00', '01', 'false', 'true'],
      ['identity', 'decimal(10, 2)', '00', '6ede', '0.00', '283.82'],
    ];
    for (const [tr, src, lo, hi, elo, ehi] of spec) {
      const rt = transformResultType(tr, src);
      assert.equal(formatPartitionValue(tr, src, decodeBound(rt, h(lo))), elo, tr);
      assert.equal(formatPartitionValue(tr, src, decodeBound(rt, h(hi))), ehi, tr);
    }
  });
});

describe('decodeBound / formatValue per type', () => {
  it('integers, promotion and 64-bit range', () => {
    assert.equal(decodeBound('int', h('ffffffff')), -1);
    assert.equal(decodeBound('long', h('78ecffff')), -5000); // 4-byte bound on a long column (int→long promotion)
    assert.equal(decodeBound('long', h('ffffffffffffff7f')), 9223372036854775807n);
    assert.equal(formatBound('long', h('0000000000000080')), '-9223372036854775808');
    assert.equal(formatValue('long', 2n ** 60n), '1152921504606846976');
  });
  it('floats keep NaN/Infinity and promote float→double', () => {
    assert.equal(formatBound('float', h('0000c07f')), 'NaN');
    assert.equal(formatBound('float', h('000080ff')), '-Infinity');
    assert.equal(formatBound('double', h('000000000000f07f')), 'Infinity');
    assert.equal(formatBound('double', h('0000c03f')), '1.5'); // 4-byte float bound on a double column
    assert.equal(formatBound('double', h('9a9999999999b93f')), '0.1');
    assert.equal(formatValue('float', 0.1), '0.1');
  });
  it('decimals: sign, sign extension, scale', () => {
    assert.equal(formatBound('decimal(10, 2)', h('fb2e')), '-12.34'); // -1234
    assert.equal(formatBound('decimal(10, 2)', h('ff')), '-0.01');
    assert.equal(formatBound('decimal(10, 2)', h('80')), '-1.28');
    assert.equal(formatBound('decimal(10, 2)', h('0080')), '1.28'); // leading 00 keeps it positive
    assert.equal(formatBound('decimal(10, 2)', h('ff7f')), '-1.29');
    assert.equal(formatBound('decimal(5, 0)', h('ff85')), '-123');
    assert.equal(formatBound('decimal(9, 4)', h('05')), '0.0005');
    assert.equal(formatBound('decimal(9, 4)', h('fb')), '-0.0005');
    assert.equal(formatValue('decimal(38, 10)', 10n ** 38n - 1n), '9999999999999999999999999999.9999999999');
    assert.equal(formatValue('decimal(10, 2)', -1234), '-12.34');
    assert.equal(formatValue('decimal(10, 2)', h('fb2e')), '-12.34'); // Avro bytes form (partition values)
  });
  it('dates, including before 1970 and outside 0–9999', () => {
    assert.equal(formatValue('date', 0), '1970-01-01');
    assert.equal(formatValue('date', -1), '1969-12-31');
    assert.equal(formatValue('date', -719528), '0000-01-01');
    assert.equal(formatValue('date', -719529), '-0001-12-31');
    assert.equal(formatValue('date', 2932897), '+10000-01-01');
    assert.equal(formatValue('date', 11016), '2000-02-29');
    assert.equal(formatBound('date', h('ffffffff')), '1969-12-31');
  });
  it('time and timestamps exact to the microsecond / nanosecond', () => {
    assert.equal(formatValue('time', 0), '00:00:00');
    assert.equal(formatValue('time', 86399999999), '23:59:59.999999');
    assert.equal(formatValue('time', 1000001), '00:00:01.000001');
    assert.equal(formatValue('timestamp', 1), '1970-01-01T00:00:00.000001');
    assert.equal(formatValue('timestamp', -1), '1969-12-31T23:59:59.999999');
    assert.equal(formatValue('timestamptz', 1767225600123456), '2026-01-01T00:00:00.123456Z');
    assert.equal(formatValue('timestamp', 9007199254740991), '2255-06-05T23:47:34.740991');
    assert.equal(formatValue('timestamp_ns', 1767225600123456789n), '2026-01-01T00:00:00.123456789');
    assert.equal(formatValue('timestamptz_ns', -1n), '1969-12-31T23:59:59.999999999Z');
    assert.equal(formatBound('timestamptz_ns', h('15cd5b0700000000')), '1970-01-01T00:00:00.123456789Z');
    assert.equal(formatBound('timestamptz_ns', h('15cd55f551728618')), '2026-01-01T00:00:00.123456789Z');
    // 4-byte bound on a timestamp column: a date written before date→timestamp promotion.
    assert.equal(formatBound('timestamp', h('56470000')), '2020-01-01T00:00:00');
    assert.equal(formatBound('timestamp_ns', h('56470000')), '2020-01-01T00:00:00');
  });
  it('strings, uuid, binary, fixed', () => {
    assert.equal(formatBound('string', h('')), '');
    assert.equal(formatBound('uuid', h('f79c3e09677c4bbda479a82e8ed6b3c4')), 'f79c3e09-677c-4bbd-a479-a82e8ed6b3c4');
    assert.equal(formatValue('uuid', 'F79C3E09-677C-4BBD-A479-A82E8ED6B3C4'), 'f79c3e09-677c-4bbd-a479-a82e8ed6b3c4');
    assert.equal(formatBound('binary', h('')), '0x');
    assert.equal(formatBound('fixed[2]', h('abcd')), '0xabcd');
    assert.equal(formatBound('binary', new Uint8Array(65).fill(0xaa)), '0x' + 'aa'.repeat(64) + '…');
    assert.equal(formatValue('boolean', true), 'true');
    assert.equal(formatValue('int', null), 'null');
  });
  it('v3 types and non-primitives degrade to hex', () => {
    for (const t of ['unknown', 'variant', 'geometry(srid:4326)', 'geography(srid:4326, spherical)', 'struct']) {
      assert.equal(formatBound(t, h('0102')), '0x0102');
    }
  });
});

describe('formatBound never throws', () => {
  it('falls back to hex on wrong lengths', () => {
    assert.equal(formatBound('int', h('0102')), '0x0102');
    assert.equal(formatBound('long', h('010203')), '0x010203');
    assert.equal(formatBound('uuid', h('01')), '0x01');
    assert.equal(formatBound('fixed[4]', h('01')), '0x01');
    assert.equal(formatBound('boolean', h('')), '0x');
    assert.equal(formatBound('float', h('0102030405')), '0x0102030405');
  });
  it('survives garbage of every length for every type', () => {
    const types = ['boolean', 'int', 'long', 'float', 'double', 'decimal(9, 3)', 'date', 'time', 'timestamp', 'timestamptz',
      'timestamp_ns', 'timestamptz_ns', 'string', 'uuid', 'fixed[3]', 'binary', 'variant', '', '???'];
    for (const t of types) for (let n = 0; n < 20; n++) {
      const b = new Uint8Array(n).map((_, i) => (i * 97 + n * 31) & 0xff);
      assert.equal(typeof formatBound(t, b), 'string');
    }
    assert.equal(formatBound('string', h('ff80')), '\ufffd\ufffd'); // invalid UTF-8 → replacement chars
    assert.equal(typeof formatBound('int', null as unknown as Uint8Array), 'string');
  });
});

describe('partition values', () => {
  it('transform result types', () => {
    assert.equal(transformResultType('bucket[16]', 'string'), 'int');
    assert.equal(transformResultType('day', 'timestamp'), 'date');
    assert.equal(transformResultType('year', 'date'), 'int');
    assert.equal(transformResultType('month', 'timestamptz'), 'int');
    assert.equal(transformResultType('hour', 'timestamp'), 'int');
    assert.equal(transformResultType('identity', 'decimal(10, 2)'), 'decimal(10, 2)');
    assert.equal(transformResultType('truncate[4]', 'string'), 'string');
    assert.equal(transformResultType('void', 'long'), 'long');
  });
  it('Iceberg human forms for time transforms, including pre-1970', () => {
    assert.equal(formatPartitionValue('year', 'date', 56), '2026');
    assert.equal(formatPartitionValue('year', 'date', -1), '1969');
    assert.equal(formatPartitionValue('month', 'timestamp', 674), '2026-03');
    assert.equal(formatPartitionValue('month', 'timestamp', -1), '1969-12');
    assert.equal(formatPartitionValue('day', 'timestamptz', 20513), '2026-03-01');
    assert.equal(formatPartitionValue('day', 'date', -1), '1969-12-31');
    assert.equal(formatPartitionValue('hour', 'timestamp', 20513 * 24 + 5), '2026-03-01-05');
    assert.equal(formatPartitionValue('hour', 'timestamp', -1), '1969-12-31-23');
  });
  it('bucket, identity, truncate, void and null', () => {
    assert.equal(formatPartitionValue('bucket[16]', 'string', 3), '3');
    assert.equal(formatPartitionValue('identity', 'decimal(10, 2)', h('fb2e')), '-12.34');
    assert.equal(formatPartitionValue('identity', 'date', 18262), '2020-01-01');
    assert.equal(formatPartitionValue('identity', 'timestamptz', 1767225600000001), '2026-01-01T00:00:00.000001Z');
    assert.equal(formatPartitionValue('identity', 'uuid', h('f79c3e09677c4bbda479a82e8ed6b3c4')), 'f79c3e09-677c-4bbd-a479-a82e8ed6b3c4');
    assert.equal(formatPartitionValue('identity', 'binary', h('00ff')), '0x00ff');
    assert.equal(formatPartitionValue('identity', 'long', 2n ** 62n), '4611686018427387904');
    assert.equal(formatPartitionValue('truncate[2]', 'string', 'ån'), 'ån');
    assert.equal(formatPartitionValue('truncate[10]', 'decimal(10, 2)', h('04d2')), '12.34');
    assert.equal(formatPartitionValue('void', 'string', null), 'null');
    assert.equal(formatPartitionValue('identity', 'string', null), 'null');
    assert.equal(formatPartitionValue('identity', 'date', 'garbage'), 'garbage'); // never throws
  });
});

describe('compareValues', () => {
  it('orders mixed numbers and bigints exactly', () => {
    assert.ok(compareValues(1, 2n) < 0);
    assert.equal(compareValues(2n ** 60n, 2 ** 60), 0);
    assert.ok(compareValues(2n ** 60n + 1n, 2 ** 60) > 0);
    assert.ok(compareValues(1.5, 1n) > 0);
    assert.ok(compareValues(-1n, -0.5) < 0);
    assert.ok(compareValues(Number.NaN, 1) > 0);
  });
  it('null first, then booleans, numbers, strings, bytes', () => {
    const sorted = ['b', 3, null, h('01'), true, 'a', 2n, false, h('0001'), h('00')].sort(compareValues);
    assert.deepEqual(sorted, [null, false, true, 2n, 3, 'a', 'b', h('00'), h('0001'), h('01')]);
  });
});
