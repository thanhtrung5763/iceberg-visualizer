import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { crc32, decodeWith, decompress, readAvro, readBlocks, readHeader, snappyDecompress } from '../../src/core/avro';

const fixtures = path.resolve(__dirname, '../test/fixtures');
const meta = (table: string) => path.join(fixtures, table, 'metadata');
const load = (file: string) => new Uint8Array(fs.readFileSync(file));
const avroFiles = (table: string) => fs.readdirSync(meta(table)).filter((f) => f.endsWith('.avro')).map((f) => path.join(meta(table), f));
const latestMetadata = (table: string) => path.join(meta(table), fs.readdirSync(meta(table)).filter((f) => f.endsWith('.metadata.json')).sort().at(-1)!);
const enc = (s: string) => new TextEncoder().encode(s);

/** Strips the values that legitimately differ between the codec fixtures, keeping the shape. */
const shape = (v: unknown): unknown => {
  if (v instanceof Uint8Array) return 'bytes';
  if (Array.isArray(v)) return v.map(shape);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]));
  return typeof v;
};

describe('readHeader', () => {
  it('parses magic, metadata, schema, codec and sync', () => {
    const file = avroFiles('v2_types').find((f) => f.endsWith('-m0.avro'))!;
    const h = readHeader(load(file));
    assert.equal(h.codec, 'deflate');
    assert.equal(h.meta['format-version'], '2');
    assert.equal(h.meta.content, 'data');
    for (const k of ['schema', 'partition-spec', 'partition-spec-id']) assert.ok(k in h.meta, k);
    assert.equal((h.schema as any).type, 'record');
    assert.equal((h.schema as any).name, 'manifest_entry');
    assert.equal(h.sync.length, 16);
    assert.ok(h.dataStart > 4);
  });
  it('rejects bad magic', () => {
    assert.throws(() => readHeader(enc('PAR1xxxxxxxx')), /bad magic/);
  });
});

describe('codecs', () => {
  const files = avroFiles('v2_codecs');
  const byCodec = (kind: 'm0' | 'snap') => {
    const out: Record<string, Uint8Array> = {};
    for (const f of files.filter((f) => (kind === 'snap' ? path.basename(f).startsWith('snap-') : f.endsWith('-m0.avro')))) {
      const bytes = load(f);
      out[readHeader(bytes).codec] = bytes;
    }
    return out;
  };
  for (const kind of ['m0', 'snap'] as const) {
    it(`null, deflate, snappy and zstandard ${kind === 'm0' ? 'manifests' : 'manifest lists'} decode to the same structure`, async () => {
      const files = byCodec(kind);
      assert.deepEqual(Object.keys(files).sort(), ['deflate', 'null', 'snappy', 'zstandard']);
      const shapes = await Promise.all(Object.values(files).map(async (b) => shape((await readAvro(b)).records[0])));
      for (const s of shapes) assert.deepEqual(s, shapes[0]);
      const first = (await readAvro(files.zstandard)).records[0];
      if (kind === 'm0') assert.equal(first.data_file.record_count, 10);
      else assert.match(first.manifest_path, /-m0\.avro$/);
    });
  }
  it('rejects unknown codecs', async () => {
    await assert.rejects(decompress('bzip2', new Uint8Array(1)), /unsupported Avro codec: bzip2/);
  });
});

describe('longs', () => {
  it('snapshot ids above 2^53 decode as exact bigints', async () => {
    const text = fs.readFileSync(latestMetadata('v2_codecs'), 'utf8');
    for (const file of avroFiles('v2_codecs').filter((f) => path.basename(f).startsWith('snap-'))) {
      const { records } = await readAvro(load(file));
      const id = /snap-(\d+)-/.exec(path.basename(file))![1];
      assert.ok(text.includes(`"snapshot-id":${id}`) || text.includes(`"snapshot-id": ${id}`), `id ${id} in metadata.json`);
      const own = records.find((r) => String(r.added_snapshot_id) === id);
      assert.ok(own, `manifest added by ${id}`);
      if (BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER)) assert.equal(own.added_snapshot_id, BigInt(id));
      else assert.equal(own.added_snapshot_id, Number(id));
    }
  });
  it('zigzag edge cases', () => {
    // long -1 = 0x01, 1 = 0x02, -2^63 = ten 0xff-ish bytes
    assert.equal(decodeWith('long', new Uint8Array([0x01])), -1);
    assert.equal(decodeWith('long', new Uint8Array([0x02])), 1);
    assert.equal(decodeWith('long', new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])), -(2n ** 63n));
    assert.equal(decodeWith('long', new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])), 2n ** 63n - 1n);
    // 2^53 - 1 is still a number
    assert.equal(decodeWith('long', new Uint8Array([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f])), Number.MAX_SAFE_INTEGER);
    assert.equal(decodeWith('int', new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f])), -(2 ** 31));
  });
});

describe('schema features', () => {
  it('decodes unions, enums, maps with negative block counts and named references', () => {
    const schema = {
      type: 'record', name: 'outer', namespace: 'ns', fields: [
        { name: 'e', type: { type: 'enum', name: 'color', symbols: ['red', 'green'] } },
        { name: 'u', type: ['null', 'string'] },
        { name: 'm', type: { type: 'map', values: 'int' } },
        { name: 'again', type: 'ns.color' },
        { name: 'f', type: { type: 'fixed', name: 'f2', size: 2 } },
        { name: 'd', type: 'double' },
      ],
    };
    const d = new Uint8Array(8);
    new DataView(d.buffer).setFloat64(0, 1.5, true);
    // map block: count -1 (zigzag 0x01), byte size 3 (0x06), key "a", value 7 (0x0e), then end 0
    const bytes = new Uint8Array([0x02, 0x02, 0x04, 0x68, 0x69, 0x01, 0x06, 0x02, 0x61, 0x0e, 0x00, 0x00, 9, 8, ...d]);
    assert.deepEqual(decodeWith(schema, bytes), { e: 'green', u: 'hi', m: { a: 7 }, again: 'red', f: new Uint8Array([9, 8]), d: 1.5 });
  });
});

describe('snappy', () => {
  it('decodes literals and copies', () => {
    // "abcd" literal, copy1 len 8 offset 4, "X" literal, copy2 len 3 offset 1
    const block = new Uint8Array([16, 0x0c, ...enc('abcd'), 0x11, 0x04, 0x00, ...enc('X'), 0x0a, 0x01, 0x00]);
    assert.equal(new TextDecoder().decode(snappyDecompress(block)), 'abcdabcdabcdXXXX');
  });
  it('checks the CRC', async () => {
    const block = new Uint8Array([3, 0x08, ...enc('abc')]);
    const crc = crc32(enc('abc'));
    assert.equal(crc, 0x352441c2);
    const good = new Uint8Array([...block, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]);
    assert.deepEqual(await decompress('snappy', good), enc('abc'));
    const bad = good.slice();
    bad[bad.length - 1] ^= 1;
    await assert.rejects(decompress('snappy', bad), /CRC mismatch/);
  });
  it('CRC mismatch in a real file throws', async () => {
    const file = avroFiles('v2_codecs').find((f) => f.endsWith('-m0.avro') && readHeader(load(f)).codec === 'snappy')!;
    const bytes = load(file);
    bytes[bytes.length - 17] ^= 0xff; // single block: CRC sits just before the trailing 16-byte sync marker
    await assert.rejects(readAvro(bytes), /CRC mismatch/);
  });
});

describe('readAvro', () => {
  const types = () => load(avroFiles('v2_types').find((f) => f.endsWith('-m0.avro'))!);
  it('honours limit', async () => {
    assert.equal((await readAvro(types())).records.length, 24);
    assert.equal((await readAvro(types(), { limit: 5 })).records.length, 5);
    assert.equal((await readAvro(types(), { limit: 0 })).records.length, 0);
  });
  it('readBlocks yields record batches', async () => {
    let n = 0;
    for await (const block of readBlocks(types())) n += block.length;
    assert.equal(n, 24);
  });
  it('decodes partition tuples of many types', async () => {
    const { records } = await readAvro(types());
    const p = records[0].data_file.partition;
    assert.deepEqual(Object.keys(p), ['dt_year', 'ts_month', 'tstz_hour', 's_trunc', 'i_bucket', 'b', 'dec']);
    assert.equal(typeof p.dt_year, 'number');
    assert.equal(typeof p.b, 'boolean');
    assert.ok(p.dec instanceof Uint8Array);
  });
  it('decodes v1 manifests and manifest lists', async () => {
    const files = avroFiles('v1_simple');
    for (const f of files) {
      const { header, records } = await readAvro(load(f));
      assert.equal(header.meta['format-version'], '1');
      assert.ok(records.length > 0);
      if (path.basename(f).startsWith('snap-')) assert.equal(typeof records[0].manifest_path, 'string');
      else {
        assert.equal(typeof records[0].data_file.file_path, 'string');
        assert.equal(records[0].data_file.block_size_in_bytes, 67108864); // v1-only field
        assert.ok(Array.isArray(records[0].data_file.lower_bounds));
      }
    }
  });
  it("live data files of v2_evolution's current snapshot add up to total-records", async () => {
    const text = fs.readFileSync(latestMetadata('v2_evolution'), 'utf8');
    const current = /"current-snapshot-id"\s*:\s*(\d+)/.exec(text)![1];
    const list = avroFiles('v2_evolution').find((f) => path.basename(f).startsWith(`snap-${current}-`))!;
    const snap = text.slice(text.indexOf(`"snapshot-id":${current}`) >= 0 ? text.indexOf(`"snapshot-id":${current}`) : text.indexOf(`"snapshot-id": ${current}`));
    const total = Number(/"total-records"\s*:\s*"(\d+)"/.exec(snap)![1]);
    let sum = 0;
    for (const m of (await readAvro(load(list))).records) {
      if (m.content !== 0) continue; // data manifests only
      for (const e of (await readAvro(load(path.join(meta('v2_evolution'), path.basename(m.manifest_path))))).records) {
        if (e.status !== 2) sum += Number(e.data_file.record_count);
      }
    }
    assert.equal(sum, total);
  });
  it('reads every .avro fixture (smoke test)', async () => {
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.avro') ? [path.join(dir, e.name)] : []));
    const all = walk(fixtures);
    assert.ok(all.length > 30);
    for (const f of all) {
      const { header, records } = await readAvro(load(f));
      assert.ok(records.length > 0 || header.meta['avro.schema'], f);
    }
  });
});
