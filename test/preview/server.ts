// Dev harness: serves the webview in a normal browser, backed by the real TableSession over HTTP.
// Usage: npm run preview -- path/to/metadata [port]
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { findMetadataDir, nodeSource } from '../../src/core/nodeSource';
import { TableSession } from '../../src/core/session';
import { createHandlers, dispatch, type Handlers } from '../../src/host/handlers';
import type { HostEvent, RecentFolder } from '../../src/shared/protocol';
import { avroPreview } from './avroPreview';
import { THEME } from './theme';

let dir = findMetadataDir(path.resolve(expandHome(process.argv[2] ?? 'test/fixtures/v2_evolution')));
const port = Number(process.argv[3] ?? 5178);
const dist = path.resolve(__dirname, '../dist');
let session = new TableSession(nodeSource(dir));
const events: HostEvent[] = [];
const recent: RecentFolder[] = [];

function expandHome(p: string) { return p.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'); }
// What VS Code would open in an editor tab (a metadata file, decoded Avro) is served at /doc/<id>;
// the /rpc response names it in an x-open header and the shim opens it in a new browser tab.
const docs = new Map<string, { title: string; language: string; content: string | Uint8Array }>();
let opened: string[] = [];
const addDoc = (title: string, language: string, content: string | Uint8Array) => {
  const id = `${docs.size + 1}/${encodeURIComponent(title)}`;
  docs.set(id, { title, language, content });
  opened.push(`/doc/${id}`);
};
// Manifests and manifest lists open in the Avro viewer at /avro/<name> (a new tab).
const avro = avroPreview({
  dist,
  resolve: (name) => (path.basename(name) === name && name.endsWith('.avro') && fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null),
  openText: (content, language, title) => { addDoc(title, language, content); return opened.pop()!; },
});
/** Handlers for the current folder; switching folders (the webview's Open table… button) replaces them. */
const makeHandlers = (): Handlers => createHandlers(session, {
  folderPath: dir,
  canPickFolder: false, // no native dialog in a browser: the webview asks for a path
  openAvro: async (name) => { opened.push(avro.url(name)); },
  openFile: async (name) => addDoc(name, name.endsWith('.json') ? 'json' : 'plaintext', await session.src.read(name)),
  openText: async (content, language, title) => addDoc(`${title}${language === 'json' && !title.endsWith('.json') ? '.json' : ''}`, language, content),
  recentFolders: async () => recent.filter((r) => r.path !== dir),
  switchFolder: async (p) => {
    if (!p) return null;
    const abs = path.resolve(expandHome(p.trim()));
    if (!fs.existsSync(abs)) throw new Error(`${abs} does not exist`);
    const next = findMetadataDir(abs);
    if (!fs.readdirSync(next).some((n) => /\.metadata\.json(\.gz)?$/.test(n))) throw new Error(`${abs} has no Iceberg metadata (*.metadata.json) and no metadata/ folder`);
    remember(dir);
    dir = next;
    session = new TableSession(nodeSource(dir));
    handlers = makeHandlers();
    last = '';
    console.log(`switched to ${dir}`);
    return handlers.init();
  },
});
let handlers: Handlers = makeHandlers();
function remember(d: string) {
  const i = recent.findIndex((r) => r.path === d);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift({ label: `${path.basename(path.dirname(d))}/${path.basename(d)}`, path: d });
  recent.length = Math.min(recent.length, 10);
}

// Poll the folder like the VS Code watcher would.
let last = '';
setInterval(async () => {
  const names = fs.readdirSync(dir).sort().join('\n');
  if (last && names !== last) { session.invalidate(); events.push({ name: 'versions', ...(await session.versions()) }); }
  last = names;
}, 1000);


const SHIM = `
window.acquireVsCodeApi = () => ({
  getState: () => JSON.parse(sessionStorage.getItem('state') || 'null') ?? undefined,
  setState: (s) => sessionStorage.setItem('state', JSON.stringify(s)),
  postMessage: async (m) => {
    const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(m) });
    for (const url of (r.headers.get('x-open') || '').split(',').filter(Boolean)) openDoc(url);
    window.postMessage(JSON.parse(await r.text()), '*');
  },
});
// Opens a document in a new tab; if the browser blocks the popup, shows a link to it instead.
function openDoc(url) {
  if (window.open(url, '_blank')) return;
  const a = Object.assign(document.createElement('a'), { href: url, target: '_blank', textContent: 'Open ' + decodeURIComponent(url.split('/').pop()) });
  const box = Object.assign(document.createElement('div'), { className: 'toast-item' });
  box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:99';
  box.append(a);
  a.addEventListener('click', () => box.remove());
  document.body.append(box);
}
setInterval(async () => { for (const event of (await (await fetch('/events')).json())) window.postMessage({ type: 'event', event }, '*'); }, 1000);`;

http.createServer(async (req, res) => {
  if (await avro.handle(req, res)) return;
  if (req.url === '/' || req.url?.startsWith('/?')) {
    res.setHeader('content-type', 'text/html');
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/webview.css"><style>:root{${THEME}}</style></head>
<body><div id="app"></div><script>${SHIM}</script><script src="/webview.js"></script></body></html>`);
  } else if (req.url === '/webview.js' || req.url === '/webview.css') {
    res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
    res.end(fs.readFileSync(path.join(dist, req.url)));
  } else if (req.url === '/events') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(events.splice(0)));
  } else if (req.url === '/rpc') {
    let body = '';
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    try {
      opened = [];
      const result = await dispatch(handlers, m.method, m.args);
      if (opened.length) res.setHeader('x-open', opened.join(','));
      res.end(JSON.stringify({ type: 'res', id: m.id, result }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    } catch (e) {
      res.end(JSON.stringify({ type: 'res', id: m.id, error: (e as Error).message }));
    }
  } else if (req.url?.startsWith('/doc/') && docs.has(req.url.slice(5))) {
    const d = docs.get(req.url.slice(5))!;
    res.setHeader('content-type', `${d.language === 'json' ? 'application/json' : 'text/plain'}; charset=utf-8`);
    res.end(d.content);
  } else { res.statusCode = 404; res.end(); }
}).listen(port, '127.0.0.1', () => console.log(`preview: http://127.0.0.1:${port}  (${dir})`));
