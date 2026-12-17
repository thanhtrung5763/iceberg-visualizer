import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileBytes } from '../../src/core/manifest';
import { currentMetadata } from './helpers';

const total = (s: Record<string, string>, k: string) => Number(s[k] ?? 0);

describe('manifests', () => {
  for (const name of ['v1_simple', 'v2_evolution', 'v2_codecs', 'v2_types', 'v2_mor', 'v3_dv']) {
    it(`${name}: live files and records match the snapshot summary for every snapshot`, async () => {
      const { session, meta } = await currentMetadata(name);
      for (const s of meta.snapshots) {
        const live = await session.liveFiles(meta.file, s.id);
        const data = live.filter((f) => f.content === 'data');
        assert.equal(data.length, total(s.summary, 'total-data-files'), `${s.id} data files`);
        assert.equal(data.reduce((a, f) => a + f.recordCount, 0), total(s.summary, 'total-records'), `${s.id} records`);
        assert.equal(live.length - data.length, total(s.summary, 'total-delete-files'), `${s.id} delete files`);
        if (s.summary['total-files-size']) assert.equal(live.reduce((a, f) => a + fileBytes(f), 0), total(s.summary, 'total-files-size'), `${s.id} bytes`);
      }
    });
  }

  it('inherits snapshot ids and sequence numbers from the manifest list', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const rows = await session.snapshotEntries(meta.file, meta.currentSnapshotId!);
    assert.ok(rows.every((r) => r.snapshotId !== '' && r.sequenceNumber !== null), 'no unresolved inheritance');
    const added = rows.filter((r) => r.status === 'added' && r.snapshotId === meta.currentSnapshotId);
    const cur = meta.snapshots.find((s) => s.id === meta.currentSnapshotId)!;
    assert.ok(added.length > 0 && added.every((r) => r.sequenceNumber === cur.sequenceNumber));
  });

  it('formats partitions through the spec of each manifest', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const live = await session.liveFiles(meta.file, meta.currentSnapshotId!);
    assert.ok(live.some((f) => f.specId === 0 && /^ts_day=2026-01-\d\d$/.test(f.partition)), 'spec 0 files');
    assert.ok(live.some((f) => f.specId === 1 && /^ts_day=2026-01-\d\d, id_bucket=\d, category=(books|games|music|film)$/.test(f.partition)), live.map((f) => f.partition).join('\n'));
  });

  it('decodes manifest list partition summaries', async () => {
    const { session, meta } = await currentMetadata('v2_types');
    const [m] = await session.manifestList(meta.file, meta.currentSnapshotId!);
    const by = Object.fromEntries(m.partitions.map((p) => [p.name, p]));
    assert.equal(by.dt_year.lower, '2020');
    assert.equal(by.dt_year.upper, '2022');
    assert.equal(by.s_trunc.lower, 'al');
    assert.equal(by.b.lower, 'false');
    assert.equal(by.b.upper, 'true');
  });

  it('decodes column stats with names and types', async () => {
    const { session, meta } = await currentMetadata('v2_types');
    const [m] = await session.manifestList(meta.file, meta.currentSnapshotId!);
    const d = await session.fileDetail(meta.file, meta.currentSnapshotId!, m.local!, 0);
    const col = (n: string) => d.columns.find((c) => c.name === n)!;
    assert.equal(col('i').type, 'int');
    assert.equal(col('s').lower, col('s').upper);
    assert.ok(col('addr.city'), 'nested struct field');
    assert.equal(col('i').nullCount, 0);
    assert.equal(d.partitionValues.length, 7);
  });

  it('shows position deletes and v3 deletion vectors', async () => {
    const mor = await currentMetadata('v2_mor');
    const morLive = await mor.session.liveFiles(mor.meta.file, mor.meta.currentSnapshotId!);
    assert.ok(morLive.some((f) => f.content === 'position-deletes' && f.format === 'parquet'), JSON.stringify(morLive.map((f) => [f.content, f.format])));
    const v3 = await currentMetadata('v3_dv');
    const v3Live = await v3.session.liveFiles(v3.meta.file, v3.meta.currentSnapshotId!);
    const dvs = v3Live.filter((f) => f.content === 'position-deletes');
    assert.ok(dvs.length > 0 && dvs.every((f) => f.format === 'puffin' && f.referencedDataFile), 'deletion vectors reference data files');
    assert.ok(v3Live.filter((f) => f.content === 'data').every((f) => f.firstRowId !== null), 'v3 row lineage');
    const d = await v3.session.fileDetail(v3.meta.file, v3.meta.currentSnapshotId!, dvs[0].manifest, dvs[0].index);
    assert.ok(d.contentOffset !== null && d.contentSizeInBytes !== null);
  });

  it('filters, sorts and pages files', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const base = { file: meta.file, snapshotId: meta.currentSnapshotId!, status: 'live' as const, offset: 0, limit: 5 };
    const all = await session.files({ ...base, limit: 1000 });
    const sorted = await session.files({ ...base, sort: { col: 'fileSizeInBytes', dir: 'desc' } });
    assert.equal(sorted.rows.length, 5);
    assert.equal(sorted.total, all.total);
    assert.ok(sorted.rows[0].fileSizeInBytes >= sorted.rows[4].fileSizeInBytes);
    assert.equal(sorted.rows[0].fileSizeInBytes, Math.max(...all.rows.map((r) => r.fileSizeInBytes)));
    const books = await session.files({ ...base, text: 'category=books', limit: 1000 });
    assert.ok(books.total > 0 && books.rows.every((r) => r.partition.includes('category=books')));
    const changed = await session.files({ ...base, status: 'changed', limit: 1000 });
    assert.ok(changed.rows.every((r) => r.status !== 'existing'));
  });
});
