// Reads the footer of a Puffin file (table statistics, v3 deletion vectors): the list of blobs and
// their properties. Blob payloads (sketches, bitmaps) are not decoded.

export interface PuffinBlob { type: string; fields: number[]; snapshotId: string; sequenceNumber: number; offset: number; length: number; compressionCodec: string | null; properties: Record<string, string> }
export interface PuffinFooter { blobs: PuffinBlob[]; properties: Record<string, string>; fileSize: number }

import { parseJsonLossless } from './json';

const MAGIC = [0x50, 0x46, 0x41, 0x31]; // "PFA1"

const isMagic = (b: Uint8Array, at: number) => MAGIC.every((m, i) => b[at + i] === m);

export function readPuffinFooter(bytes: Uint8Array): PuffinFooter {
  const n = bytes.length;
  if (n < 16 || !isMagic(bytes, 0) || !isMagic(bytes, n - 4)) throw new Error('not a Puffin file (bad magic)');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint32(n - 8, true);
  const payloadSize = view.getInt32(n - 12, true);
  const start = n - 12 - payloadSize;
  if (payloadSize < 0 || start < 8 || !isMagic(bytes, start - 4)) throw new Error('Puffin footer is damaged');
  if (flags & 1) throw new Error('Puffin footer is LZ4-compressed, which is not supported');
  const footer = parseJsonLossless(new TextDecoder().decode(bytes.subarray(start, start + payloadSize))) as { blobs?: any[]; properties?: Record<string, string> };
  return {
    fileSize: n,
    properties: footer.properties ?? {},
    blobs: (footer.blobs ?? []).map((b) => ({
      type: String(b.type), fields: b.fields ?? [], snapshotId: String(b['snapshot-id'] ?? ''), sequenceNumber: Number(b['sequence-number'] ?? 0),
      offset: Number(b.offset ?? 0), length: Number(b.length ?? 0), compressionCodec: b['compression-codec'] ?? null, properties: b.properties ?? {},
    })),
  };
}
