// Streams an export to a local file with node:fs (desktop only).
import * as fs from 'node:fs';
import type { Sink } from './session';

export async function nodeWriter(fsPath: string, name: string): Promise<Sink> {
  const fh = await fs.promises.open(fsPath, 'w');
  return {
    name,
    write: async (chunk) => { await fh.write(chunk); },
    close: async () => { await fh.close(); },
  };
}
