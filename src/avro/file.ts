// An Avro container file opened for viewing: the header and an index of its blocks are read up front
// (block payloads are skipped), and blocks are decoded only when their rows are needed.
import { blockDecoder, decompress, readHeader, type AvroHeader } from '../core/avro';
import { Cursor, type ByteSource } from './source';

const SUPPORTED_CODECS = new Set(['null', 'deflate', 'snappy', 'zstandard', 'zstd']);

export interface BlockInfo {
  /** Offset of the block's payload (after its count and size). */
  offset: number;
  size: number;
  count: number;
  firstRow: number;
}

export interface OpenOptions {
  /** Decoded blocks kept in memory, by estimated size. */
  cacheBytes?: number;
  onProgress?(done: number, total: number): void;
  isCancelled?(): boolean;
}

export class AvroFile {
  readonly decode: (data: Uint8Array, count: number) => unknown[];
  private cache = new Map<number, { rows: unknown[]; bytes: number }>();
  private pending = new Map<number, Promise<unknown[]>>();
  private cached = 0;
  /** Blocks decoded so far (for tests and the status line). */
  decodedBlocks = 0;

  private constructor(readonly src: ByteSource, readonly header: AvroHeader, readonly blocks: BlockInfo[], readonly rowCount: number, private cacheBytes: number) {
    this.decode = blockDecoder(header.schema);
  }

  get size() { return this.src.size; }

  static async open(src: ByteSource, opts: OpenOptions = {}): Promise<AvroFile> {
    const header = await readHeaderFrom(src);
    if (!SUPPORTED_CODECS.has(header.codec)) throw new Error(`This file uses the ${header.codec} codec, which the viewer can't decompress (supported: null, deflate, snappy, zstandard).`);
    const blocks: BlockInfo[] = [];
    const c = new Cursor(src, header.dataStart);
    let rows = 0, lastReport = 0;
    while (!c.eof) {
      const count = await c.long();
      const size = await c.long();
      if (count < 0 || size < 0 || c.pos + size + 16 > src.size) throw new Error(`Avro: corrupt block header at byte ${c.pos.toLocaleString()}`);
      blocks.push({ offset: c.pos, size, count, firstRow: rows });
      rows += count;
      c.skip(size);
      const sync = await c.bytes(16);
      for (let i = 0; i < 16; i++) if (sync[i] !== header.sync[i]) throw new Error(`Avro: sync marker mismatch after block ${blocks.length} (corrupt file)`);
      if (c.pos - lastReport > 32 << 20) {
        lastReport = c.pos;
        opts.onProgress?.(c.pos, src.size);
        if (opts.isCancelled?.()) throw new Error('cancelled');
      }
    }
    opts.onProgress?.(src.size, src.size);
    return new AvroFile(src, header, blocks, rows, opts.cacheBytes ?? 128 << 20);
  }

  /** Index of the block holding a row. */
  blockOf(row: number): number {
    let lo = 0, hi = this.blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.blocks[mid].firstRow <= row) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /** Decoded rows of one block, cached (least recently used evicted first). */
  block(i: number, cache = true): Promise<unknown[]> {
    const hit = this.cache.get(i);
    if (hit) { this.cache.delete(i); this.cache.set(i, hit); return Promise.resolve(hit.rows); }
    const p = this.pending.get(i);
    if (p) return p;
    const b = this.blocks[i];
    if (!b) return Promise.reject(new Error(`no block ${i}`));
    const job = (async () => {
      const raw = await this.src.read(b.offset, b.size);
      const data = await decompress(this.header.codec, raw);
      const rows = this.decode(data, b.count);
      this.decodedBlocks++;
      if (cache) {
        // Decoded JS values take several times their encoded size; the estimate only drives eviction.
        const bytes = data.length * 4 + b.count * 64;
        this.cache.set(i, { rows, bytes });
        this.cached += bytes;
        for (const [k, v] of this.cache) {
          if (this.cached <= this.cacheBytes || k === i) break;
          this.cache.delete(k);
          this.cached -= v.bytes;
        }
      }
      return rows;
    })();
    this.pending.set(i, job);
    job.finally(() => this.pending.delete(i)).catch(() => {});
    return job;
  }

  /** Rows [start, start + count) in file order. */
  async rows(start: number, count: number): Promise<unknown[]> {
    const end = Math.min(this.rowCount, start + count);
    const out: unknown[] = [];
    for (let i = start < end ? this.blockOf(start) : this.blocks.length; i < this.blocks.length && this.blocks[i].firstRow < end; i++) {
      const b = this.blocks[i];
      const rows = await this.block(i);
      const from = Math.max(0, start - b.firstRow), to = Math.min(b.count, end - b.firstRow);
      for (let k = from; k < to; k++) out.push(rows[k]);
    }
    return out;
  }

  /** One row by file index. */
  async row(index: number): Promise<unknown> {
    const i = this.blockOf(index);
    return (await this.block(i))[index - this.blocks[i].firstRow];
  }

  /**
   * Every row in file order, a block at a time. Blocks already cached are reused; the rest are decoded
   * without caching, so a full scan doesn't evict what the table is showing.
   */
  async *scan(isCancelled?: () => boolean): AsyncGenerator<{ firstRow: number; rows: unknown[] }> {
    for (let i = 0; i < this.blocks.length; i++) {
      if (isCancelled?.()) throw new Error('cancelled');
      const rows = this.cache.get(i)?.rows ?? (await this.block(i, false));
      yield { firstRow: this.blocks[i].firstRow, rows };
    }
  }
}

/** Reads the header, growing the read until the whole header (schema can be large) fits. */
async function readHeaderFrom(src: ByteSource): Promise<AvroHeader> {
  for (let n = 64 << 10; ; n *= 4) {
    const head = await src.read(0, Math.min(n, src.size));
    try {
      return readHeader(head);
    } catch (e) {
      if (n >= src.size || !/unexpected end/.test((e as Error).message)) throw e;
    }
  }
}
