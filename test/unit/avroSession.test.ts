import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { readAvro } from '../../src/core/avro';
import { nodeByteSource } from '../../src/avro/nodeByteSource';
import { AvroSession, type AvroEnv, type Sink } from '../../src/avro/session';
import { FIXTURES } from './helpers';

const fx = (n: string) => path.join(FIXTURES, 'avro', n);

function env(name: string) {
  const out = { exports: [] as { name: string; text: string }[], opened: [] as { title: string; content: string }[], progress: 0 };
  const e: AvroEnv = {
    fileName: name,
    pickExport: async (base, format): Promise<Sink> => {
      const rec = { name: `${base}.${format}`, text: '' };
      out.exports.push(rec);
      return { name: rec.name, write: async (c) => { rec.text += c; }, close: async () => {} };
    },
    openText: async (content, _l, title) => { out.opened.push({ title, content }); },
    progress: () => { out.progress++; },
    stats: () => {},
  };
  return { e, out };
}

const open = async (name: string) => { const { e, out } = env(name); return { s: await AvroSession.open(await nodeByteSource(fx(name)), e, true), out }; };
const all = async (s: AvroSession) => s.page(0, s.total);

describe('AvroSession', () => {
  it('pages rows and cells', async () => {
    const { s } = await open('trips.avro');
    const info = s.info();
    assert.equal(info.rowCount, 20000);
    assert.equal(info.columns[0].name, 'trip_id');
    const page = await s.page(19990, 50);
    assert.equal(page.length, 10);
    assert.equal(page[0].i, 19990);
    const c = info.columns.findIndex((x) => x.name === 'driver');
    const cell = await s.cell(5, c);
    assert.equal(typeof cell.json, 'object');
    assert.ok(cell.text.includes('"name"'));
    const row = await s.row(5) as Record<string, unknown>;
    assert.equal(typeof row.pickup, 'string');
  });

  it('filters, searches and sorts like a brute-force pass', async () => {
    const { s } = await open('trips.avro');
    const cols = s.info().columns;
    const fare = cols.findIndex((c) => c.name === 'fare'), pay = cols.findIndex((c) => c.name === 'payment'), zone = cols.findIndex((c) => c.name === 'zone'), dist = cols.findIndex((c) => c.name === 'distance_km');
    const rows = await all(s);
    const want = rows.filter((r) => Number(r.c[fare]) > 50 && r.c[pay] === 'card').map((r) => r.i);
    const v = await s.setView({ filter: 'fare > 50 and payment = card' });
    assert.equal(v.total, want.length);
    assert.deepEqual((await all(s)).map((r) => r.i), want);

    await s.setView({ search: { text: 'AIRPORT', column: zone } });
    assert.deepEqual((await all(s)).map((r) => r.i), rows.filter((r) => r.c[zone]!.toLowerCase().includes('airport')).map((r) => r.i));

    await s.setView({ sort: { column: dist, dir: 'desc' } });
    const sorted = (await all(s)).map((r) => Number(r.c[dist]));
    assert.equal(sorted.length, 20000);
    for (let k = 1; k < sorted.length; k++) assert.ok(sorted[k - 1] >= sorted[k]);

    await s.setView({ filter: 'payment = cash', sort: { column: fare, dir: 'asc' } });
    const f = (await all(s)).map((r) => Number(r.c[fare]));
    for (let k = 1; k < f.length; k++) assert.ok(f[k - 1] <= f[k]);
    await assert.rejects(s.setView({ filter: 'fair > 5' }), /did you mean 'fare'/);
    await s.setView({});
    assert.equal(s.total, 20000);
  });

  it('puts nulls last and keeps file order for ties', async () => {
    const { s } = await open('trips.avro');
    const notes = s.info().columns.findIndex((c) => c.name === 'notes');
    for (const dir of ['asc', 'desc'] as const) {
      await s.setView({ sort: { column: notes, dir } });
      const r = await all(s);
      const firstNull = r.findIndex((x) => x.c[notes] === null);
      assert.ok(firstNull > 0 && r.slice(firstNull).every((x) => x.c[notes] === null), dir);
      const nullIdx = r.slice(firstNull).map((x) => x.i);
      assert.deepEqual(nullIdx, [...nullIdx].sort((a, b) => a - b));
    }
  });

  it('computes stats over the view and profiles every column', async () => {
    const { s, out } = await open('trips.avro');
    const pay = s.info().columns.findIndex((c) => c.name === 'payment');
    const st = await s.stats(pay);
    assert.equal(st.count, 20000);
    assert.equal(st.distinct, 3);
    assert.equal(st.top!.reduce((a, t) => a + t.count, 0), 20000);
    await s.setView({ filter: 'payment = app' });
    const app = await s.stats(pay);
    assert.equal(app.distinct, 1);
    assert.equal(app.count, s.total);
    const prof = await s.profile();
    assert.equal(prof.length, s.info().columns.length);
    assert.match(out.opened[0].content, /trip_id/);
  });

  it('exports CSV, JSON and JSON Lines of the view, all rows and a page', async () => {
    const { s, out } = await open('trips.avro');
    await s.setView({ filter: 'passengers >= 4' });
    const cols = [0, 1, 9];
    await s.export('csv', 'view', cols);
    const csv = out.exports[0].text.trim().split('\r\n');
    assert.equal(csv[0], 'trip_id,pickup,driver');
    assert.equal(csv.length - 1, s.total);
    assert.match(csv[1], /^\d+,\d{4}-\d\d-\d\dT[^,]+Z,"\{""id"":/);
    await s.export('json', 'view', cols);
    const json = JSON.parse(out.exports[1].text);
    assert.equal(json.length, s.total);
    assert.deepEqual(Object.keys(json[0]), ['trip_id', 'pickup', 'driver']);
    await s.export('jsonl', 'all', cols);
    assert.equal(out.exports[2].text.trim().split('\n').length, 20000);
    await s.export('json', 'page', cols, 3, 7);
    assert.equal(JSON.parse(out.exports[3].text).length, 7);
  });

  it('handles non-record, empty and big-id files', async () => {
    const nr = await open('not_record.avro');
    assert.equal(nr.s.info().columns.length, 1);
    assert.equal(nr.s.info().recordSchema, false);
    const whole = await readAvro(new Uint8Array(fs.readFileSync(fx('not_record.avro'))));
    assert.deepEqual((await all(nr.s)).map((r) => r.c[0]), whole.records.map((v) => String(v)));
    const empty = await open('empty.avro');
    assert.equal(empty.s.total, 0);
    assert.deepEqual(await empty.s.page(0, 10), []);
    const big = await open('big_ids.avro');
    const raw = fs.readFileSync(fx('big_ids.avro'));
    assert.ok(raw.length > 0);
    const cells = (await all(big.s)).flatMap((r) => r.c);
    assert.ok(cells.some((c) => c === '9223372036854775807'), JSON.stringify(cells));
  });

  it('generates SQL and cancels long jobs', async () => {
    const { s } = await open('trips.avro');
    assert.match(s.sql('postgres', 'trips'), /CREATE TABLE "trips"/);
    const p = s.setView({ sort: { column: 1, dir: 'asc' } });
    s.cancel();
    await assert.rejects(p, /cancelled/);
  });
});
