// FileSource on the local disk with node:fs (tests and the preview harness).
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileSource } from './fileSource';

export function nodeSource(dir: string): FileSource {
  return {
    label: path.basename(path.dirname(dir)) + '/' + path.basename(dir),
    list: async () => (await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => d.isFile()).map((d) => d.name),
    read: async (name) => new Uint8Array(await fs.promises.readFile(path.join(dir, name))),
  };
}

/** Accepts a metadata folder, a table folder holding metadata/, or a file inside the metadata folder. */
export function findMetadataDir(p: string): string {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return path.dirname(p);
  const names = fs.readdirSync(p);
  if (names.some((n) => /\.metadata\.json(\.gz)?$/.test(n) || n === 'version-hint.text')) return p;
  if (names.includes('metadata')) return path.join(p, 'metadata');
  return p;
}
