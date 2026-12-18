// Bundles the extension host code, the webview and the tests with esbuild.
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const argv = new Set(process.argv.slice(2));
const prod = argv.has('--production');
const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'warning', absWorkingDir: root };

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
  { ...common, entryPoints: ['src/webview/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022' },
  { ...common, entryPoints: ['src/avro/webview/main.ts'], outfile: 'dist/avro.js', platform: 'browser', format: 'iife', target: 'es2022' },
  // VS Code for the Web runs extensions in a web worker (CommonJS, no Node APIs). The core only uses web APIs.
  { ...common, entryPoints: ['src/web/extension.ts'], outfile: 'dist/web/extension.js', platform: 'browser', format: 'cjs', target: 'es2022', external: ['vscode'] },
];
if (argv.has('--tests')) {
  const tests = fs.readdirSync(path.join(root, 'test/unit')).filter((f) => f.endsWith('.test.ts'));
  builds.push({ ...common, entryPoints: tests.map((t) => `test/unit/${t}`), outdir: 'dist-test', platform: 'node', format: 'cjs', target: 'node20' });
} else {
  builds.push({ ...common, entryPoints: [{ in: 'test/vscode/runTests.ts', out: 'runTests' }, { in: 'test/vscode/suite.ts', out: 'suite' }, { in: 'test/preview/server.ts', out: 'server' }, { in: 'test/preview/avroServer.ts', out: 'avroServer' }],
    outdir: 'dist-test-vscode', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode', '@vscode/test-electron'] });
  // VS Code for the Web smoke test: a node launcher and a browser (web worker) suite.
  builds.push({ ...common, entryPoints: [{ in: 'test/web/runWebTests.ts', out: 'runWebTests' }], outdir: 'dist-test-vscode', platform: 'node', format: 'cjs', target: 'node20', external: ['@vscode/test-web'] });
  builds.push({ ...common, entryPoints: [{ in: 'test/web/suite.ts', out: 'webSuite' }], outdir: 'dist-test-vscode', platform: 'browser', format: 'cjs', target: 'es2022', external: ['vscode'] });
}

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
// One stylesheet: the base styles plus any component styles next to them.
const viewCss = fs.readdirSync(path.join(root, 'src/webview/views')).filter((f) => f.endsWith('.css')).sort().map((f) => `src/webview/views/${f}`);
const css = ['src/webview/style.css', 'src/webview/svg/svg.css', 'src/webview/graph/graph.css', ...viewCss].filter((f) => fs.existsSync(path.join(root, f))).map((f) => fs.readFileSync(path.join(root, f), 'utf8'));
fs.writeFileSync(path.join(root, 'dist/webview.css'), css.join('\n'));
// The Avro viewer: base styles plus its own.
const avroCss = ['src/webview/style.css', 'src/avro/webview/avro.css'].filter((f) => fs.existsSync(path.join(root, f))).map((f) => fs.readFileSync(path.join(root, f), 'utf8'));
fs.writeFileSync(path.join(root, 'dist/avro.css'), avroCss.join('\n'));

if (argv.has('--watch')) {
  for (const b of builds) (await esbuild.context(b)).watch();
  console.log('watching…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
