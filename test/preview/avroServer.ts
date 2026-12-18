// Dev harness for the Avro viewer: serves its webview in a browser, backed by a real AvroSession.
// Usage: node dist-test-vscode/avroServer.js path/to/file.avro [port]
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { createAvroHandlers, dispatchAvro } from '../../src/avro/handlers';
import { nodeByteSource } from '../../src/avro/nodeByteSource';
import { nodeWriter } from '../../src/avro/nodeWriter';
import type { AvroEvent } from '../../src/avro/protocol';
import { AvroSession } from '../../src/avro/session';
import { THEME } from './theme';

const file = path.resolve(process.argv[2] ?? 'test/fixtures/avro/trips.avro');
const port = Number(process.argv[3] ?? 5179);
const dist = path.resolve(__dirname, '../dist');
const events: AvroEvent[] = [];
const docs = new Map<string, { language: string; content: string }>();
let opened: string[] = [];

const SHIM = `
window.acquireVsCodeApi = () => ({
  getState: () => JSON.parse(sessionStorage.getItem('avro-state') || 'null') ?? undefined,
  setState: (s) => sessionStorage.setItem('avro-state', JSON.stringify(s)),
  postMessage: async (m) => {
    const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(m) });
    for (const url of (r.headers.get('x-open') || '').split(',').filter(Boolean)) window.open(url, '_blank');
    window.postMessage(JSON.parse(await r.text()), '*');
  },
});
setInterval(async () => { for (const event of (await (await fetch('/events')).json())) window.postMessage({ type: 'event', event }, '*'); }, 1000);`;

(async () => {
  const session = await AvroSession.open(await nodeByteSource(file), {
    fileName: path.basename(file),
    progress: (task, done, total) => events.push({ name: 'progress', task, done, total }),
    stats: (stats) => events.push({ name: 'stats', stats }),
    openText: async (content, language, title) => { const id = `${docs.size + 1}/${encodeURIComponent(title)}`; docs.set(id, { language, content }); opened.push(`/doc/${id}`); },
    // Exports go next to the file with a fixed name (no save dialog in a browser).
    pickExport: async (name, format) => nodeWriter(path.join(path.dirname(file), `${name}.preview-export.${format}`), `${name}.preview-export.${format}`),
  }, true);
  const handlers = createAvroHandlers(session);
  http.createServer(async (req, res) => {
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.setHeader('content-type', 'text/html');
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/avro.css"><style>:root{${THEME}}</style></head>
<body><div id="app"></div><script>${SHIM}</script><script src="/avro.js"></script></body></html>`);
    } else if (req.url === '/avro.js' || req.url === '/avro.css') {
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
      opened = [];
      try {
        const result = await dispatchAvro(handlers, m.method, m.args);
        if (opened.length) res.setHeader('x-open', opened.join(','));
        res.end(JSON.stringify({ type: 'res', id: m.id, result }));
      } catch (e) {
        res.end(JSON.stringify({ type: 'res', id: m.id, error: (e as Error).message }));
      }
    } else if (req.url?.startsWith('/doc/') && docs.has(req.url.slice(5))) {
      const d = docs.get(req.url.slice(5))!;
      res.setHeader('content-type', `${d.language === 'json' ? 'application/json' : 'text/plain'}; charset=utf-8`);
      res.end(d.content);
    } else { res.statusCode = 404; res.end(); }
  }).listen(port, '127.0.0.1', () => console.log(`avro preview: http://127.0.0.1:${port}  (${file})`));
})();
