// Times the Avro viewer's host operations on a large file. Usage:
//   npx esbuild bench/avro-perf.ts --bundle --platform=node --outfile=bench/avro-perf.js && node bench/avro-perf.js <file.avro>
// Use any large Avro file (the README numbers come from a 1M-row, 7-column deflate file).
import { nodeByteSource } from '../src/avro/nodeByteSource';
import { AvroSession } from '../src/avro/session';

const file = process.argv[2];
const t = async <T>(label: string, f: () => Promise<T>) => { const t0 = performance.now(); const r = await f(); console.log(`${label.padEnd(34)} ${(performance.now() - t0).toFixed(0).padStart(6)} ms`); return r; };
(async () => {
  const env = { fileName: file, pickExport: async () => null, openText: async () => {}, progress: () => {}, stats: () => {} };
  const s = await t('open (header + block index)', async () => AvroSession.open(await nodeByteSource(file), env, true));
  console.log(`  ${s.file.rowCount.toLocaleString()} rows, ${s.file.blocks.length} blocks, ${(s.file.size / 1048576).toFixed(1)} MB`);
  await t('first page (200 rows)', () => s.page(0, 200));
  await t('page at the end', () => s.page(s.file.rowCount - 200, 200));
  await t('page in the middle (cached block)', () => s.page(s.file.rowCount / 2, 200));
  const cols = s.info().columns;
  const c = (n: string) => cols.findIndex((x) => x.name === n);
  const f = await t('filter amount > 50000 and country = VN', () => s.setView({ filter: 'amount > 50000 and country = VN' }));
  console.log(`  ${f.total.toLocaleString()} matches`);
  await t('search "user4242" in user', () => s.setView({ search: { text: 'user4242', column: c('user') } }));
  await t('sort all rows by score desc', () => s.setView({ sort: { column: c('score'), dir: 'desc' } }));
  await t('page of the sorted view', () => s.page(500_000, 200));
  await s.setView({});
  await t('stats: user (string, 50k distinct)', () => s.stats(c('user')));
  await t('stats: amount (decimal)', () => s.stats(c('amount')));
  console.log(`  memory: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB rss`);
})();
