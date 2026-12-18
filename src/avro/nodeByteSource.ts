// Byte ranges of a local file with node:fs. Desktop only: the web bundle never imports this.
import * as fs from 'node:fs';
import type { ByteSource } from './source';

export async function nodeByteSource(path: string): Promise<ByteSource> {
  const fh = await fs.promises.open(path, 'r');
  const { size } = await fh.stat();
  return {
    size,
    async read(offset, length) {
      const n = Math.max(0, Math.min(length, size - offset));
      const buf = new Uint8Array(n);
      let done = 0;
      while (done < n) {
        const { bytesRead } = await fh.read(buf, done, n - done, offset + done);
        if (!bytesRead) break;
        done += bytesRead;
      }
      return done === n ? buf : buf.subarray(0, done);
    },
    close: () => void fh.close().catch(() => {}),
  };
}
