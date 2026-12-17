// Times the session over a large table: npm run bench (after scripts/gen-fixtures.py --big N).
import * as path from 'node:path';
import { nodeSource } from '../src/core/nodeSource';
import { TableSession } from '../src/core/session';

const dir = path.resolve(process.argv[2] ?? 'bench/big/metadata');
const t = async <T>(label: string, f: () => Promise<T>) => {
  const t0 = performance.now();
  const r = await f();
  console.log(`${label.padEnd(36)} ${(performance.now() - t0).toFixed(1).padStart(8)} ms`);
  return r;
};

(async () => {
  const s = new TableSession(nodeSource(dir));
  const v = await t('list versions', () => s.versions());
  const m = await t(`parse ${v.current}`, () => s.metadata(v.current!));
  console.log(`  ${m.snapshots.length} snapshots, ${v.versions.length} versions`);
  const cur = m.currentSnapshotId!;
  const list = await t('manifest list (current)', () => s.manifestList(m.file, cur));
  console.log(`  ${list.length} manifests`);
  const live = await t('all manifests → live files (cold)', () => s.liveFiles(m.file, cur));
  console.log(`  ${live.length} files`);
  await t('files query: sort by size, page 1', () => s.files({ file: m.file, snapshotId: cur, status: 'live', sort: { col: 'fileSizeInBytes', dir: 'desc' }, offset: 0, limit: 200 }));
  await t('files query: filter text', () => s.files({ file: m.file, snapshotId: cur, status: 'live', text: 'k=p7', offset: 0, limit: 200 }));
  await t('partitions', () => s.partitions(m.file, cur));
  await t('diff first → current (warm-ish)', () => s.diff(m.file, m.snapshots[Math.floor(m.snapshots.length / 2)].id, cur));
  await t('manifest stats (every manifest list)', () => s.manifestStats(m.file));
  await t('deep health', () => s.deepHealth(m.file));
  console.log(`  rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
})();
