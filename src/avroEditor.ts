// Read-only custom editor for *.avro files: a table of the rows with schema, stats and export.
import * as vscode from 'vscode';
import { showDecoded } from './decodedDocs';
import { createAvroHandlers, dispatchAvro, type AvroHandlers } from './avro/handlers';
import { getLocalOpener, getLocalWriter } from './avro/platform';
import type { AvroEvent, ToAvroHost, ToAvroWebview } from './avro/protocol';
import { AvroSession, CancelledError, type Sink } from './avro/session';
import { memoryByteSource, type ByteSource } from './avro/source';
import { baseName } from './vscodeSource';
import { html } from './webviewHost';

class AvroDocument implements vscode.CustomDocument {
  readonly listeners = new Set<(e: AvroEvent) => void>();
  session: Promise<AvroSession> | null = null;
  handlers: AvroHandlers | undefined;
  constructor(readonly uri: vscode.Uri, readonly src: Promise<{ src: ByteSource; ranged: boolean }>) {}
  emit(e: AvroEvent) { for (const l of this.listeners) l(e); }
  dispose() { void this.src.then(({ src }) => src.close?.(), () => {}); }
}

/** Open documents, for integration tests. */
export const avroDocs = new Set<AvroDocument>();

export class AvroEditorProvider implements vscode.CustomReadonlyEditorProvider<AvroDocument> {
  static readonly viewType = 'icebergVisualizer.avro';

  static register(context: vscode.ExtensionContext) {
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(AvroEditorProvider.viewType, new AvroEditorProvider(context), {
      supportsMultipleEditorsPerDocument: false,
      webviewOptions: { retainContextWhenHidden: true },
    }));
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): AvroDocument {
    const doc = new AvroDocument(uri, openSource(uri));
    avroDocs.add(doc);
    return doc;
  }

  resolveCustomEditor(doc: AvroDocument, panel: vscode.WebviewPanel) {
    const webview = panel.webview;
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.html = html(webview, dist, 'avro');
    const post = (m: ToAvroWebview) => webview.postMessage(m);
    const listener = (event: AvroEvent) => void post({ type: 'event', event });
    doc.listeners.add(listener);
    panel.onDidDispose(() => { doc.listeners.delete(listener); avroDocs.delete(doc); });

    const fileName = baseName(doc.uri);
    doc.session ??= doc.src.then(({ src, ranged }) => AvroSession.open(src, {
      fileName,
      progress: (task, done, total) => doc.emit({ name: 'progress', task, done, total }),
      stats: (stats) => doc.emit({ name: 'stats', stats }),
      openText: (content, language, title) => showDecoded(content, language, title),
      pickExport: (name, format) => pickExport(doc.uri, name, format),
      pickOtherFile: async () => {
        const picked = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.joinPath(doc.uri, '..'), canSelectMany: false, filters: { Avro: ['avro'] }, title: `Compare ${fileName} with…`, openLabel: 'Compare' });
        if (!picked?.[0]) return null;
        const o = await openSource(picked[0]);
        return { ...o, name: baseName(picked[0]) };
      },
      pickKey: async (common, suggested) => {
        const items = [{ label: 'Row position', description: 'Compare row 1 with row 1, row 2 with row 2, …', key: null as string | null },
          ...common.map((c) => ({ label: c, description: c === suggested ? 'looks like a key' : '', key: c as string | null }))];
        if (suggested) items.unshift(items.splice(items.findIndex((i) => i.key === suggested), 1)[0]);
        const pick = await vscode.window.showQuickPick(items, { title: 'Match rows by', placeHolder: 'A column whose values identify a row in both files' });
        return pick ? pick.key : undefined;
      },
    }, ranged, vscode.workspace.getConfiguration('icebergVisualizer').get<number>('avro.cacheMegabytes', 128) * 1024 * 1024));
    const handlers = doc.session.then((s) => (doc.handlers = createAvroHandlers(s)));

    webview.onDidReceiveMessage(async (m: ToAvroHost) => {
      if (m?.type !== 'req') return;
      try {
        const result = await dispatchAvro(await handlers, m.method, m.args);
        if (m.method === 'export' && result) exported(result as { rows: number; file: string });
        post({ type: 'res', id: m.id, result });
      } catch (e) {
        post({ type: 'res', id: m.id, error: e instanceof CancelledError ? 'cancelled' : e instanceof Error ? e.message : String(e) });
      }
    });
  }
}

/** Local files on desktop are read in byte ranges; anything else is read whole (with a size limit). */
async function openSource(uri: vscode.Uri): Promise<{ src: ByteSource; ranged: boolean }> {
  const opener = getLocalOpener();
  if (uri.scheme === 'file' && opener) return { src: await opener(uri.fsPath), ranged: true };
  const limitMb = vscode.workspace.getConfiguration('icebergVisualizer').get<number>('avro.maxInMemoryMegabytes', 512);
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.size > limitMb * 1024 * 1024) throw new Error(`${baseName(uri)} is ${Math.round(stat.size / 1048576)} MB. Files that are not on the local disk are read whole, up to ${limitMb} MB (setting icebergVisualizer.avro.maxInMemoryMegabytes).`);
  const b = await vscode.workspace.fs.readFile(uri);
  return { src: memoryByteSource(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)), ranged: false };
}

const FILTERS: Record<string, Record<string, string[]>> = { csv: { CSV: ['csv'] }, json: { JSON: ['json'] }, jsonl: { 'JSON Lines': ['jsonl', 'ndjson'] } };

async function pickExport(source: vscode.Uri, name: string, format: string): Promise<Sink | null> {
  const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(source, '..', `${name}.${format}`), filters: FILTERS[format], title: 'Export rows' });
  if (!uri) return null;
  if (uri.toString() === source.toString()) throw new Error('Choose a new file: the export never overwrites the Avro file.');
  const writer = getLocalWriter();
  if (uri.scheme === 'file' && writer) return writer(uri.fsPath, uri.toString());
  // Elsewhere: collect the text and write it once.
  const parts: string[] = [];
  return {
    name: uri.toString(),
    write: async (chunk) => { parts.push(chunk); },
    close: async () => { await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(parts.join(''))); },
  };
}

function exported(r: { rows: number; file: string }) {
  const uri = /^[a-z][\w+.-]*:/i.test(r.file) ? vscode.Uri.parse(r.file) : vscode.Uri.file(r.file);
  void vscode.window.showInformationMessage(`Exported ${r.rows.toLocaleString()} rows to ${baseName(uri)}.`, 'Open').then((a) => {
    if (a === 'Open') void vscode.commands.executeCommand('vscode.open', uri);
  });
}
