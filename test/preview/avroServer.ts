// Dev harness for the Avro viewer: serves its webview in a browser, backed by a real AvroSession.
// Usage: node dist-test-vscode/avroServer.js path/to/file.avro [port]
import * as http from 'node:http';
import * as path from 'node:path';
import { avroPreview } from './avroPreview';

const file = path.resolve(process.argv[2] ?? 'test/fixtures/avro/trips.avro');
const port = Number(process.argv[3] ?? 5179);
const docs = new Map<string, { language: string; content: string }>();
const avro = avroPreview({
  dist: path.resolve(__dirname, '../dist'),
  resolve: (name) => (name === path.basename(file) ? file : null),
  openText: (content, language, title) => { const id = `${docs.size + 1}/${encodeURIComponent(title)}`; docs.set(id, { language, content }); return `/doc/${id}`; },
});

http.createServer(async (req, res) => {
  if (req.url === '/' || req.url?.startsWith('/?')) { res.statusCode = 302; res.setHeader('location', avro.url(path.basename(file))); res.end(); return; }
  if (await avro.handle(req, res)) return;
  const d = req.url?.startsWith('/doc/') ? docs.get(req.url.slice(5)) : undefined;
  if (d) { res.setHeader('content-type', `${d.language === 'json' ? 'application/json' : 'text/plain'}; charset=utf-8`); res.end(d.content); return; }
  res.statusCode = 404;
  res.end();
}).listen(port, '127.0.0.1', () => console.log(`avro preview: http://127.0.0.1:${port}  (${file})`));
