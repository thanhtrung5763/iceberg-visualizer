// Runs inside VS Code's extension host: opens fixtures through each entry point and calls the
// handlers the webview uses.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../../src/activate';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (msg: string) => console.log(`  ✓ ${msg}`);

export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'iceberg-visualizer');
  assert.ok(ext, 'extension present');
  const api = (await ext.activate()) as Api;
  const fixtures = path.resolve(ext.extensionPath, 'test/fixtures');

  // 1. Command on a table folder (holds metadata/)
  const view = await api.open(vscode.Uri.file(path.join(fixtures, 'v2_evolution')));
  assert.ok(view, 'panel opened for a table folder');
  assert.ok(view.folder.path.endsWith('v2_evolution/metadata'));
  const init = await view.handlers.init();
  assert.ok(init.versions.length > 10);
  assert.equal(init.current, init.versions[init.versions.length - 1].file);
  const meta = await view.handlers.metadata({ file: init.current! });
  assert.equal(meta.formatVersion, 2);
  assert.equal(meta.refs.length, 3);
  ok(`command opens a table folder (${init.versions.length} versions, ${meta.snapshots.length} snapshots)`);

  // Same folder again reuses the panel
  const again = await api.open(vscode.Uri.file(path.join(fixtures, 'v2_evolution', 'metadata')));
  assert.equal(again, view, 'reuses the open panel');
  ok('reopening the same folder reveals the existing panel');

  // 2. Custom editor on a metadata file starts at that version
  const first = path.join(fixtures, 'v2_evolution', 'metadata', init.versions[2].file);
  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(first), 'icebergVisualizer.metadata');
  await sleep(800);
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(tab?.input instanceof vscode.TabInputCustom, 'custom editor tab opened');
  const editorView = api.active();
  assert.ok(editorView && editorView !== view);
  assert.equal((await editorView.handlers.init()).initialFile, init.versions[2].file);
  ok('custom editor opens a *.metadata.json at its version');

  // 3. Hadoop-style table with version-hint.text
  const mor = await api.open(vscode.Uri.file(path.join(fixtures, 'v2_mor', 'metadata', 'version-hint.text')));
  assert.ok(mor);
  const morInit = await mor.handlers.init();
  assert.equal(morInit.current, `v${morInit.hint}.metadata.json`);
  ok('version-hint.text picks the current version');

  // 4. Watcher: a new metadata file appears in a copy of a table
  // Real path: on macOS the temp dir is behind a symlink, and watcher events use the resolved path.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iceberg-vis-')));
  const src = path.join(fixtures, 'v1_simple', 'metadata');
  fs.mkdirSync(path.join(tmp, 'metadata'));
  const files = fs.readdirSync(src);
  const metas = files.filter((f) => f.endsWith('.metadata.json')).sort();
  for (const f of files) if (f !== metas[metas.length - 1]) fs.copyFileSync(path.join(src, f), path.join(tmp, 'metadata', f));
  const live = await api.open(vscode.Uri.file(tmp));
  assert.ok(live);
  const before = (await live.handlers.init()).versions.length;
  fs.copyFileSync(path.join(src, metas[metas.length - 1]), path.join(tmp, 'metadata', metas[metas.length - 1]));
  let event: string | null = null;
  for (let i = 0; i < 40 && !event; i++) {
    await sleep(200);
    const e = live.events.find((x) => x.name === 'versions');
    if (e && e.name === 'versions') event = e.current;
  }
  assert.equal(event, metas[metas.length - 1], 'watcher sent the new current version');
  assert.equal((await live.handlers.init()).versions.length, before + 1);
  ok('file watcher picks up a new commit');

  // 5. openRaw resolves absolute paths into the folder
  assert.equal(await view.handlers.openRaw({ path: `s3://nowhere/x/metadata/${init.current}` }), true);
  assert.equal(await view.handlers.openRaw({ path: 's3://nowhere/x/metadata/missing.avro' }), false);
  ok('openRaw resolves metadata paths');

  // 6. Decoded Avro: manifest list and manifest open as JSON documents
  const cur = meta.snapshots.find((x) => x.id === meta.currentSnapshotId)!;
  assert.equal(await view.handlers.openRaw({ path: cur.manifestList! }), true);
  await sleep(500);
  const doc = vscode.window.activeTextEditor?.document;
  assert.equal(doc?.languageId, 'json', 'decoded manifest list opened as JSON');
  assert.equal(doc!.uri.scheme, 'iceberg-decoded');
  assert.ok(doc!.uri.path.endsWith(`${cur.manifestList!.split('/').pop()}.json`), doc!.uri.path);
  const decoded = JSON.parse(doc!.getText());
  assert.ok(decoded.records.length > 0);
  assert.doesNotMatch(doc!.getText(), /"type": "Buffer"/, 'bytes are hex, not Buffer JSON');
  const [mf] = await view.handlers.manifestList({ file: init.current!, snapshotId: cur.id });
  assert.equal(await view.handlers.openRaw({ path: mf.path }), true);
  ok('manifest list and manifest open decoded as JSON');

  // 7. Avro viewer: *.avro opens in the custom editor by default, read in byte ranges on desktop.
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(fixtures, 'avro', 'trips.avro')));
  let avro: { handlers?: import('../../src/avro/handlers').AvroHandlers } | undefined;
  for (let i = 0; i < 40 && !avro?.handlers; i++) { await sleep(100); avro = [...api.avroDocs()].find((d) => d.uri.path.endsWith('trips.avro')); }
  assert.ok(avro?.handlers, 'avro viewer opened');
  const tabNow = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.equal((tabNow?.input as vscode.TabInputCustom).viewType, 'icebergVisualizer.avro');
  const ai = await avro.handlers.init();
  assert.equal(ai.rowCount, 20000);
  assert.equal(ai.ranged, true);
  const av = await avro.handlers.setView({ filter: 'payment = card and passengers > 2' });
  assert.ok(av.total > 0 && av.total < 20000);
  const st = await avro.handlers.stats({ column: ai.columns.findIndex((c) => c.name === 'payment') });
  assert.equal(st.distinct, 1);
  ok(`avro viewer: ${ai.rowCount} rows in ${ai.blocks} blocks, filter → ${av.total} rows`);

  // 8. From the Iceberg view, a manifest list opens in the Avro viewer.
  assert.equal(await view.handlers.openInAvroViewer({ path: cur.manifestList! }), true);
  let ml: { handlers?: import('../../src/avro/handlers').AvroHandlers } | undefined;
  for (let i = 0; i < 40 && !ml?.handlers; i++) { await sleep(100); ml = [...api.avroDocs()].find((d) => d.uri.path.endsWith(cur.manifestList!.split('/').pop()!)); }
  assert.ok(ml?.handlers, 'manifest list opened in the avro viewer');
  const mlInfo = await ml.handlers.init();
  assert.ok(mlInfo.columns.some((c) => c.name === 'manifest_path'));
  ok(`iceberg → avro viewer: ${mlInfo.fileName} (${mlInfo.rowCount} manifests)`);

  // 9. Open table…: the same panel switches to another table (given as a path here) and remembers the last one.
  const before9 = view.folder.toString();
  const switched = await view.handlers.switchFolder({ path: path.join(fixtures, 'v1_simple') });
  assert.ok(switched && switched.label.endsWith('v1_simple/metadata'), JSON.stringify(switched?.label));
  assert.ok(view.folder.path.endsWith('v1_simple/metadata'));
  assert.equal((await view.handlers.metadata({ file: switched.current! })).formatVersion, 1);
  assert.equal(view.panel.title, 'Iceberg: v1_simple');
  assert.ok((await view.handlers.recentFolders()).some((r) => r.path === before9), 'previous table is in the recent list');
  await assert.rejects(async () => view.handlers.switchFolder({ path: path.join(fixtures, 'avro') }), /no Iceberg metadata/);
  ok('Open table… switches the panel to another table');

  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.rmSync(tmp, { recursive: true, force: true });
}
