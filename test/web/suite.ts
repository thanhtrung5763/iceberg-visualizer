// Runs inside VS Code for the Web (extension host in a web worker): activates the browser bundle,
// opens fixtures from the mounted workspace through vscode.workspace.fs and calls the webview handlers.
// No Node APIs here: this file is bundled for the browser.
import * as vscode from 'vscode';
import type { Api } from '../../src/activate';

const ok = (msg: string) => console.log(`  ✓ ${msg}`);
function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(`assertion failed: ${msg}`); }
function equal<T>(actual: T, expected: T, msg: string) { if (actual !== expected) throw new Error(`${msg}: expected ${String(expected)}, got ${String(actual)}`); }

export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'iceberg-visualizer');
  check(ext, 'extension present');
  const api = (await ext.activate()) as Api;
  check(api && typeof api.open === 'function', 'activate returned the Api');
  const ws = vscode.workspace.workspaceFolders?.[0]?.uri;
  check(ws, 'fixtures mounted as the workspace');
  ok(`web extension activated (workspace ${ws.toString()})`);

  // Opens a table, checks live data records add up to the current snapshot's total-records, returns the view.
  const table = async (name: string, target: vscode.Uri = vscode.Uri.joinPath(ws, name)) => {
    const view = await api.open(target);
    check(view, `panel opened for ${name}`);
    const init = await view.handlers.init();
    check(init.current, `${name} has a current version`);
    const meta = await view.handlers.metadata({ file: init.current });
    const cur = meta.snapshots.find((s) => s.id === meta.currentSnapshotId);
    check(cur, `${name} current snapshot found`);
    const manifests = await view.handlers.manifestList({ file: init.current, snapshotId: cur.id });
    check(manifests.length > 0, `${name} has manifests`);
    const files = await view.handlers.files({ file: init.current, snapshotId: cur.id, status: 'live', content: 'data', offset: 0, limit: 1000 });
    check(files.total > 0, `${name} has live data files`);
    const expected = Number(cur.summary['total-records']);
    equal(files.records, expected, `${name} live records vs total-records`);
    equal(files.rows.filter((r) => r.content === 'data').reduce((n, r) => n + r.recordCount, 0), expected, `${name} row record counts`);
    return { view, init, meta, cur, manifests, files };
  };

  // 1. Avro manifests in every codec (null, deflate/fflate, snappy, zstd/fzstd): every snapshot's files load.
  const codecs = await table('v2_codecs');
  check(codecs.meta.snapshots.length >= 4, 'v2_codecs has a snapshot per codec');
  const codecNames = new Set<string>();
  for (const s of codecs.meta.snapshots) {
    const ml = await codecs.view.handlers.manifestList({ file: codecs.init.current!, snapshotId: s.id });
    check(ml.length > 0 && ml.every((m) => m.local), `snapshot ${s.id} manifests resolve`);
    for (const m of ml) codecNames.add((await codecs.view.handlers.manifestInfo({ file: codecs.init.current!, local: m.local! })).codec);
    const f = await codecs.view.handlers.files({ file: codecs.init.current!, snapshotId: s.id, status: 'live', content: 'data', offset: 0, limit: 1000 });
    equal(f.records, Number(s.summary['total-records']), `snapshot ${s.id} records`);
  }
  for (const c of ['deflate', 'snappy', 'zstandard']) check(codecNames.has(c), `a manifest uses ${c}`);
  ok(`v2_codecs: ${codecs.meta.snapshots.length} snapshots, all manifests decode (codecs: ${[...codecNames].sort().join(', ')}), ${codecs.files.records} live records`);

  // 2. Lossless int64: snapshot ids are strings equal to the digits in the raw JSON (beyond 2^53).
  const raw = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(ws, 'v2_codecs/metadata', codecs.init.current!)));
  const rawIds = new Set([...raw.matchAll(/"snapshot-id"\s*:\s*(-?\d+)/g)].map((m) => m[1]));
  for (const s of codecs.meta.snapshots) {
    equal(typeof s.id, 'string', 'snapshot id type');
    check(rawIds.has(s.id), `snapshot id ${s.id} appears verbatim in the raw metadata`);
  }
  check(codecs.meta.snapshots.some((s) => BigInt(s.id) > BigInt(Number.MAX_SAFE_INTEGER)), 'fixture has an id beyond 2^53');
  check(codecs.meta.snapshots.some((s) => String(Number(s.id)) !== s.id), 'an id would lose precision as a JS number');
  ok(`snapshot ids keep full int64 precision (e.g. ${codecs.meta.snapshots.map((s) => s.id).find((id) => String(Number(id)) !== id)})`);

  // 3. Gzip-compressed metadata JSON.
  const gz = await table('gzip_metadata');
  check(/\.gz\.metadata\.json$|\.metadata\.json\.gz$/.test(gz.init.current!), 'current version is gzip metadata');
  ok(`gzip_metadata: ${gz.init.versions.length} versions, ${gz.files.total} live files, ${gz.files.records} records`);

  // 4. v3 table with deletion vectors.
  const dv = await table('v3_dv');
  equal(dv.meta.formatVersion, 3, 'v3_dv format version');
  const dvDeletes = await dv.view.handlers.files({ file: dv.init.current!, snapshotId: dv.cur.id, status: 'live', content: 'deletes', offset: 0, limit: 1000 });
  ok(`v3_dv: format v3, ${dv.files.total} data files, ${dvDeletes.total} delete files, ${dv.files.records} records`);

  // 5. Hadoop-style table opened through version-hint.text.
  const mor = await table('v2_mor', vscode.Uri.joinPath(ws, 'v2_mor/metadata/version-hint.text'));
  equal(mor.init.current, `v${mor.init.hint}.metadata.json`, 'version-hint picks the current version');
  ok(`v2_mor: version-hint.text -> ${mor.init.current}, ${mor.files.records} records`);

  // 6. Decoded Avro: the manifest list and a manifest open as named, read-only JSON documents.
  for (const path of [codecs.cur.manifestList!, codecs.manifests[0].path]) {
    let opened: boolean;
    try { opened = await codecs.view.handlers.openRaw({ path }); } catch (e) { throw new Error(`openRaw(${path}) threw: ${(e as Error).stack}`); }
    equal(opened, true, `openRaw ${path}`);
    await new Promise((r) => setTimeout(r, 500));
    const doc = vscode.window.activeTextEditor?.document;
    check(doc, `an editor opened for ${path}`);
    equal(doc.uri.scheme, 'iceberg-decoded', 'decoded document scheme');
    equal(doc.languageId, 'json', 'decoded document language');
    const json = JSON.parse(doc.getText());
    check(json.records.length > 0, 'decoded records');
    ok(`decoded ${doc.uri.path.split('/').pop()}: ${json.records.length} records`);
  }

  // 7. Avro viewer on the web: the file is read whole (no node:fs) and every feature still works.
  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(ws, 'avro/trips.avro'), 'icebergVisualizer.avro');
  let avro: { handlers?: import('../../src/avro/handlers').AvroHandlers } | undefined;
  for (let i = 0; i < 60 && !avro?.handlers; i++) { await new Promise((r) => setTimeout(r, 100)); avro = [...api.avroDocs()].find((d) => d.uri.path.endsWith('trips.avro')); }
  check(avro?.handlers, 'avro viewer opened on the web');
  const ai = await avro.handlers.init();
  equal(ai.rowCount, 20000, 'avro rows');
  equal(ai.ranged, false, 'read whole on the web');
  const v = await avro.handlers.setView({ filter: 'fare > 50', sort: { column: 0, dir: 'desc' } });
  check(v.total > 0, 'avro filter matches');
  const page = await avro.handlers.page({ offset: 0, limit: 5 });
  check(page.length === Math.min(5, v.total), 'avro page');
  ok(`avro viewer on the web: ${ai.rowCount} rows, filter → ${v.total}`);

  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}
