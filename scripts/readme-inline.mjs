// Writes dist/README.md for the .vsix: the README with every local image embedded as a data: URL.
// VS Code's extension Details page only loads https: and data: images, so relative image links
// (fine on GitHub) show as broken there. On macOS images are re-encoded as 1600px JPEG with `sips`
// to keep the README small; elsewhere the original files are embedded as they are.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const src = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-inline-'));
const hasSips = process.platform === 'darwin' && (() => { try { execFileSync('sips', ['--help'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let count = 0, bytes = 0;

const out = src.replace(/!\[([^\]]*)\]\((?!https?:|data:)([^)\s]+)\)/g, (_m, alt, rel) => {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) throw new Error(`README image not found: ${rel}`);
  let data = fs.readFileSync(file), mime = rel.endsWith('.png') ? 'image/png' : rel.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
  if (hasSips && /\.(png|jpe?g)$/i.test(rel)) {
    const jpg = path.join(tmp, `${count}.jpg`);
    execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '1600', file, '--out', jpg], { stdio: 'ignore' });
    data = fs.readFileSync(jpg);
    mime = 'image/jpeg';
  }
  count++;
  bytes += data.length;
  return `![${alt}](data:${mime};base64,${data.toString('base64')})`;
});

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist/README.md'), out);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`dist/README.md: ${count} images embedded (${(bytes / 1048576).toFixed(1)} MB)`);
