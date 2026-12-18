// Random-access reads of a file. On desktop a file on disk is read in byte ranges (node:fs, injected by
// the desktop entry point); elsewhere (web, virtual file systems) the whole file is read once.

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  close?(): void;
}

export function memoryByteSource(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (o, n) => bytes.subarray(o, Math.min(bytes.length, o + n)) };
}

/** Reads sequentially through a window, so scanning many small blocks doesn't cost one read each. */
export class Cursor {
  private buf: Uint8Array = new Uint8Array(0);
  private start = 0;
  constructor(private src: ByteSource, public pos: number, private window = 1 << 20) {}

  get eof() { return this.pos >= this.src.size; }

  /** Makes at least n bytes from pos available (fewer at the end of the file). */
  async ensure(n: number) {
    if (this.pos >= this.start && this.pos + n <= this.start + this.buf.length) return;
    const len = Math.min(Math.max(this.window, n), this.src.size - this.pos);
    this.buf = await this.src.read(this.pos, len);
    this.start = this.pos;
  }

  private byte(): number {
    const i = this.pos - this.start;
    if (i >= this.buf.length) throw new Error('Avro: unexpected end of file');
    this.pos++;
    return this.buf[i];
  }

  /** Zigzag varint (block counts and sizes: always below 2^53). */
  async long(): Promise<number> {
    await this.ensure(10);
    let n = 0, mul = 1, c: number;
    do { c = this.byte(); n += (c & 0x7f) * mul; mul *= 128; } while (c & 0x80);
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }

  async bytes(n: number): Promise<Uint8Array> {
    if (n > this.window) { const out = await this.src.read(this.pos, n); this.pos += n; return out; }
    await this.ensure(n);
    const i = this.pos - this.start;
    if (i + n > this.buf.length) throw new Error('Avro: unexpected end of file');
    this.pos += n;
    return this.buf.subarray(i, i + n);
  }

  skip(n: number) { this.pos += n; }
}
