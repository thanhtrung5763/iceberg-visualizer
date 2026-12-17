// Dev aid: bundles src/webview/graph/demo.ts into .tmp/graph-demo/ with the newest v2_evolution metadata file
// inlined, and writes index.html (dark theme variables from test/preview/server.ts, style.css + graph.css).
// Usage: node src/webview/graph/demo-build.mjs   then open .tmp/graph-demo/index.html (?mode=tree|perf).
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
const out = path.join(root, '.tmp/graph-demo');
const metaDir = path.join(root, 'test/fixtures/v2_evolution/metadata');
const newest = fs.readdirSync(metaDir).filter((f) => f.endsWith('.metadata.json')).sort().pop();
const text = fs.readFileSync(path.join(metaDir, newest), 'utf8');
fs.mkdirSync(out, { recursive: true });
await esbuild.build({
  entryPoints: [path.join(root, 'src/webview/graph/demo.ts')], bundle: true, outfile: path.join(out, 'demo.js'),
  format: 'iife', target: 'es2022', sourcemap: true, logLevel: 'warning', define: { __METADATA_TEXT__: JSON.stringify(text) },
});
const server = fs.readFileSync(path.join(root, 'test/preview/server.ts'), 'utf8');
const theme = /export const THEME = `([^`]*)`/.exec(server)[1];
const rel = (f) => path.relative(out, path.join(root, f));
fs.writeFileSync(path.join(out, 'index.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>graph demo</title>
<link rel="stylesheet" href="${rel('src/webview/style.css')}"><link rel="stylesheet" href="${rel('src/webview/graph/graph.css')}">
<style>:root{${theme}}
body { display: flex; flex-direction: column; }
.demo-bar { display: flex; gap: 6px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--border); flex: none; }
.demo-search { width: 200px; }
.demo-status { margin-left: auto; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 40vw; }
.demo-host { flex: 1; min-height: 0; }
</style></head><body class="vscode-dark"><script src="demo.js"></script></body></html>`);
console.log(`${path.relative(root, out)}/index.html  (metadata: ${newest})`);
