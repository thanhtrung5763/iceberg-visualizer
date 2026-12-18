// Connects a webview (custom editor or panel) to a TableSession: HTML, RPC and folder-change events.
import * as vscode from 'vscode';
import { showDecoded } from './decodedDocs';
import { TableSession } from './core/session';
import { createHandlers, dispatch, type Handlers } from './host/handlers';
import type { HostEvent, ToHost, ToWebview } from './shared/protocol';
import { vscodeSource } from './vscodeSource';

interface Entry { session: TableSession; refs: number; listeners: Set<(e: HostEvent) => void>; watcher: vscode.Disposable }
const sessions = new Map<string, Entry>();

/** Shares one session (and its caches and watcher) between every view of the same folder. */
function acquire(folder: vscode.Uri): Entry {
  const key = folder.toString();
  let e = sessions.get(key);
  if (!e) {
    const mb = vscode.workspace.getConfiguration('icebergVisualizer').get<number>('cacheMegabytes', 256);
    const session = new TableSession(vscodeSource(folder), Math.max(16, mb) * 1024 * 1024);
    const listeners = new Set<(e: HostEvent) => void>();
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '*'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        session.invalidate();
        const v = await session.versions().catch(() => null);
        if (v) for (const l of listeners) l({ name: 'versions', ...v });
      }, 300);
    };
    session.onProgress = (done, total) => { for (const l of listeners) l({ name: 'progress', done, total }); };
    watcher.onDidCreate(changed);
    watcher.onDidDelete(changed);
    watcher.onDidChange((u) => { if (u.path.endsWith('version-hint.text')) changed(); });
    // Watchers outside the workspace, and on some remote or virtual file systems, may never fire:
    // also compare the folder listing every few seconds (one readDirectory call).
    let last = '';
    void session.listing().then((n) => { last = n.join('\n'); });
    const poll = setInterval(async () => {
      const names = (await session.src.list().catch(() => null))?.sort().join('\n');
      if (names !== undefined && names !== last) { last = names; changed(); }
    }, 3000);
    e = { session, refs: 0, listeners, watcher: { dispose: () => { clearInterval(poll); clearTimeout(timer); watcher.dispose(); } } };
    sessions.set(key, e);
  }
  e.refs++;
  return e;
}

function release(folder: vscode.Uri) {
  const key = folder.toString();
  const e = sessions.get(key);
  if (e && --e.refs === 0) { e.watcher.dispose(); sessions.delete(key); }
}

export interface AttachedView { folder: vscode.Uri; panel: vscode.WebviewPanel; handlers: Handlers; session: TableSession; send(e: HostEvent): void; /** Recent events sent to the webview (for tests). */ events: HostEvent[] }

/** Views by panel, for commands and integration tests. */
export const views = new Set<AttachedView>();
export let activeView: AttachedView | undefined;

export function attach(context: vscode.ExtensionContext, panel: vscode.WebviewPanel, folder: vscode.Uri, initialFile?: string): AttachedView {
  const webview = panel.webview;
  const dist = vscode.Uri.joinPath(context.extensionUri, 'dist');
  webview.options = { enableScripts: true, localResourceRoots: [dist] };
  webview.html = html(webview, dist);

  const entry = acquire(folder);
  const post = (m: ToWebview) => webview.postMessage(m);
  const events: HostEvent[] = [];
  const listener = (event: HostEvent) => {
    events.push(event);
    if (events.length > 50) events.shift();
    void post({ type: 'event', event });
  };
  entry.listeners.add(listener);

  const handlers = createHandlers(entry.session, {
    initialFile,
    openFile: async (name) => {
      const uri = vscode.Uri.joinPath(folder, name);
      if (/\.metadata\.json$/.test(name) || name.endsWith('.text')) {
        await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      } else {
        await vscode.commands.executeCommand('vscode.open', uri, vscode.ViewColumn.Beside);
      }
    },
    openText: (content, language, title) => showDecoded(content, language, title),
    openAvro: async (name) => { await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, name), 'icebergVisualizer.avro', vscode.ViewColumn.Beside); },
  });
  const view: AttachedView = { folder, panel, handlers, session: entry.session, send: listener, events };
  views.add(view);
  const track = () => { if (panel.active) activeView = view; };
  panel.onDidChangeViewState(track);
  track();
  panel.onDidDispose(() => {
    entry.listeners.delete(listener);
    views.delete(view);
    if (activeView === view) activeView = undefined;
    release(folder);
  });

  webview.onDidReceiveMessage(async (m: ToHost) => {
    if (m?.type !== 'req') return;
    try {
      post({ type: 'res', id: m.id, result: await dispatch(handlers, m.method, m.args) });
    } catch (e) {
      post({ type: 'res', id: m.id, error: e instanceof Error ? e.message : String(e) });
    }
  });
  return view;
}

/** Webview page loading dist/<name>.js and dist/<name>.css under a strict CSP. */
export function html(webview: vscode.Webview, dist: vscode.Uri, name = 'webview'): string {
  const nonce = Array.from({ length: 32 }, () => Math.random().toString(36)[2]).join('');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, `${name}.js`));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, `${name}.css`));
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${script}"></script></body></html>`;
}
