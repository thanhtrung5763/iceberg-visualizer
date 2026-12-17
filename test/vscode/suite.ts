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
  assert.equal(init.versions.length, 15);
  const meta = await view.handlers.metadata({ file: init.current! });
  assert.equal(meta.formatVersion, 2);
  assert.equal(meta.snapshots.length, 10);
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iceberg-vis-'));
  const src = path.join(fixtures, 'v1_simple', 'metadata');
  fs.mkdirSync(path.join(tmp, 'metadata'));
  const files = fs.readdirSync(src);
  const metas = files.filter((f) => f.endsWith('.metadata.json')).sort();
  for (const f of files) if (f !== metas[metas.length - 1]) fs.copyFileSync(path.join(src, f), path.join(tmp, 'metadata', f));
  const live = await api.open(vscode.Uri.file(tmp));
  assert.ok(live);
  const before = (await live.handlers.init()).versions.length;
  fs.copyFileSync(path.join(src, metas[metas.length - 1]), path.join(tmp, 'metadata', metas[metas.length - 1]));
  let after = before;
  for (let i = 0; i < 30 && after === before; i++) { await sleep(200); after = (await live.handlers.init()).versions.length; }
  assert.equal(after, before + 1, 'session sees the new version after the watcher fires');
  ok('file watcher picks up a new commit');

  // 5. openRaw resolves absolute paths into the folder
  assert.equal(await view.handlers.openRaw({ path: `s3://nowhere/x/metadata/${init.current}` }), true);
  assert.equal(await view.handlers.openRaw({ path: 's3://nowhere/x/metadata/missing.avro' }), false);
  ok('openRaw resolves metadata paths');

  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.rmSync(tmp, { recursive: true, force: true });
}
