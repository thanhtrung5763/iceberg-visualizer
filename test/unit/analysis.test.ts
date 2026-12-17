import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { currentMetadata } from './helpers';

const n = (s: Record<string, string>, ...keys: string[]) => keys.reduce((a, k) => a + Number(s[k] ?? 0), 0);

describe('analysis', () => {
  for (const name of ['v2_evolution', 'v2_mor', 'v3_dv']) {
    it(`${name}: parent → child diffs match each snapshot summary`, async () => {
      const { session, meta } = await currentMetadata(name);
      for (const s of meta.snapshots) {
        if (!s.parentId) continue;
        const d = await session.diff(meta.file, s.parentId, s.id);
        const sm = s.summary;
        assert.equal(d.addedCount, n(sm, 'added-data-files', 'added-delete-files'), `${s.operation} ${s.id} added files`);
        assert.equal(d.removedCount, n(sm, 'deleted-data-files', 'removed-delete-files'), `${s.operation} ${s.id} removed files`);
        assert.equal(d.records.added, n(sm, 'added-records'), `${s.id} added records`);
        assert.equal(d.records.removed, n(sm, 'deleted-records'), `${s.id} removed records`);
      }
    });
  }

  it('partition stats add up to the snapshot totals', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const cur = meta.snapshots.find((s) => s.id === meta.currentSnapshotId)!;
    const parts = await session.partitions(meta.file, cur.id);
    assert.equal(parts.reduce((a, p) => a + p.records, 0), Number(cur.summary['total-records']));
    assert.equal(parts.reduce((a, p) => a + p.files, 0), Number(cur.summary['total-data-files']));
    assert.ok(parts.some((p) => p.specId === 0) && parts.some((p) => p.specId === 1));
  });

  it('manifest hints: old partition specs and small files', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const hints = await session.deepHealth(meta.file);
    assert.ok(hints.some((h) => /older partition spec/.test(h.title)), JSON.stringify(hints.map((h) => h.title)));
    assert.ok(hints.some((h) => /% of data files are under/.test(h.title)));
  });

  it('manifest stats cover every snapshot', async () => {
    const { session, meta } = await currentMetadata('v2_mor');
    const stats = await session.manifestStats(meta.file);
    assert.equal(stats.length, meta.snapshots.length);
    assert.ok(stats.some((s) => s.deleteManifests > 0));
  });

  it('sizes are sampled for large tables', async () => {
    const { session, meta } = await currentMetadata('v2_evolution');
    const all = await session.sizes(meta.file, meta.currentSnapshotId!);
    const sampled = await session.sizes(meta.file, meta.currentSnapshotId!, 10);
    assert.equal(sampled.total, all.total);
    assert.ok(sampled.sizes.length <= 11);
  });
});
