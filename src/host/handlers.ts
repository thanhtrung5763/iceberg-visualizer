// RPC handlers for one webview. Kept free of `vscode` imports so the browser preview harness
// (test/preview) serves the exact same API.
import { gunzip, isGzip, parseJsonLossless } from '../core/json';
import { readPuffinFooter } from '../core/puffin';
import { AvroSession } from '../avro/session';
import { memoryByteSource } from '../avro/source';
import type { TableSession } from '../core/session';
import type { InitResult, Methods, RecentFolder } from '../shared/protocol';

export type Handlers = { [K in keyof Methods]: (args: Methods[K][0]) => Promise<Methods[K][1]> | Methods[K][1] };

export interface HostEnv {
  /** File name the user opened, to start on that version. */
  initialFile?: string;
  /** Opens a file of the folder in an editor. */
  openFile(name: string): Promise<void>;
  /** Full path or URI of the folder, for display. */
  folderPath?: string;
  /** Re-binds the view to another folder (picked when `path` is empty); the new view's init, or null when cancelled. */
  switchFolder?(path?: string): Promise<InitResult | null>;
  canPickFolder?: boolean;
  recentFolders?(): Promise<RecentFolder[]>;
  /** Opens an Avro file of the folder in the Avro viewer. */
  openAvro?(name: string): Promise<void>;
  /** Shows generated text (decoded Avro) in an editor tab. */
  openText(content: string, language: string, title: string): Promise<void>;
}

/**
 * Makes decoded Avro JSON-safe: bytes as hex, longs beyond 2^53 as strings. This walks the value instead
 * of using a JSON.stringify replacer, because Node Buffers (what VS Code's file reader returns on desktop)
 * have a toJSON that runs before any replacer and would print bytes as {"type":"Buffer","data":[…]}.
 */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `0x${Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = jsonSafe(x);
    return o;
  }
  return v;
}

/** Decoded Avro as readable JSON: the header (with its JSON values parsed) and every record. */
export function avroToJson(meta: Record<string, string>, records: unknown[]): string {
  const header: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    try { header[k] = /^[[{]/.test(v) ? JSON.parse(v) : v; } catch { header[k] = v; }
  }
  return JSON.stringify({ header, records: jsonSafe(records) }, null, 2);
}

/** JSON can't carry bigint (Avro longs beyond 2^53): stringify them before posting. */
export function toWire<T>(v: T): T {
  if (typeof v === 'bigint') return v.toString() as T;
  if (Array.isArray(v)) return v.map(toWire) as T;
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = toWire(x);
    return o as T;
  }
  return v;
}

export function createHandlers(s: TableSession, env: HostEnv): Handlers {
  // Embedded Avro tables: one session per file of the folder, read whole (manifests are small).
  const avroSessions = new Map<string, Promise<AvroSession>>();
  const avro = async (path: string) => {
    const name = (await s.resolver())(path) ?? ((await s.listing()).includes(path) ? path : null);
    if (!name) throw new Error(`${path.split('/').pop()} is not in this folder`);
    let p = avroSessions.get(name);
    if (!p) {
      p = s.src.read(name).then((bytes) => AvroSession.open(memoryByteSource(bytes), {
        fileName: name, pickExport: async () => null, openText: (c, l, t) => env.openText(c, l, t), progress: () => {}, stats: () => {},
      }, false, undefined, { flatten: true }));
      p.catch(() => avroSessions.delete(name));
      avroSessions.set(name, p);
    }
    return p;
  };
  return {
    // Re-list on init so a reload sees new files even where no watcher events arrive.
    init: async () => { s.invalidate(); return { label: s.src.label, ...(await s.versions()), initialFile: env.initialFile, folder: env.folderPath, canPickFolder: !!env.canPickFolder }; },
    switchFolder: ({ path }) => {
      if (!env.switchFolder) throw new Error('Switching folders is not available here');
      return env.switchFolder(path);
    },
    recentFolders: async () => (await env.recentFolders?.()) ?? [],
    metadata: ({ file }) => s.metadata(file),
    health: ({ file }) => s.health(file),
    openRaw: async ({ path }) => {
      const name = (await s.resolver())(path) ?? ((await s.listing()).includes(path) ? path : null);
      if (!name) return false;
      if (name.endsWith('.avro')) {
        const { header, records } = await s.readAvroFile(name);
        await env.openText(avroToJson(header.meta, records), 'json', name);
      } else if (/\.(stats|puffin)$/.test(name)) {
        const footer = readPuffinFooter(await s.src.read(name));
        await env.openText(JSON.stringify(footer, null, 2), 'json', name);
      } else await env.openFile(name);
      return true;
    },
    openText: ({ content, language, title }) => env.openText(content, language, title),
    openInAvroViewer: async ({ path }) => {
      const name = (await s.resolver())(path) ?? ((await s.listing()).includes(path) ? path : null);
      if (!name) return false;
      if (!name.endsWith('.avro')) throw new Error(`${name} is not an Avro file`);
      if (!env.openAvro) throw new Error('the Avro viewer is not available here');
      await env.openAvro(name);
      return true;
    },
    avroOpen: async ({ path }) => (await avro(path)).info(),
    avroPage: async ({ path, offset, limit }) => (await avro(path)).page(offset, limit),
    avroView: async ({ path, query }) => (await avro(path)).setView(query),
    avroRow: async ({ path, row }) => (await avro(path)).row(row),
    rawJson: async ({ path, limit = 500 }) => {
      const name = (await s.resolver())(path) ?? ((await s.listing()).includes(path) ? path : null);
      if (!name) return null;
      if (name.endsWith('.avro')) {
        const { header, records } = await s.readAvroFile(name);
        return { name, json: JSON.parse(avroToJson(header.meta, records.slice(0, limit))), total: records.length };
      }
      const bytes = await s.src.read(name);
      if (/\.(stats|puffin)$/.test(name)) return { name, json: readPuffinFooter(bytes) };
      const raw = isGzip(bytes) ? gunzip(bytes) : bytes;
      return { name, json: parseJsonLossless(new TextDecoder().decode(raw)) };
    },
    manifestList: ({ file, snapshotId }) => s.manifestList(file, snapshotId),
    manifestInfo: ({ file, local }) => s.manifestInfo(file, local),
    manifestEntries: ({ file, snapshotId, local, offset, limit }) => s.manifestEntries(file, snapshotId, local, offset, limit),
    fileDetail: ({ file, snapshotId, local, index }) => s.fileDetail(file, snapshotId, local, index),
    files: (q) => s.files(q),
    cancel: () => s.cancel(),
    deepHealth: ({ file }) => s.deepHealth(file),
    partitions: ({ file, snapshotId }) => s.partitions(file, snapshotId),
    sizes: ({ file, snapshotId }) => s.sizes(file, snapshotId),
    diff: ({ file, a, b }) => s.diff(file, a, b),
    manifestStats: ({ file }) => s.manifestStats(file),
  };
}

export async function dispatch(h: Handlers, method: string, args: unknown): Promise<unknown> {
  const fn = (h as Record<string, (a: unknown) => unknown>)[method];
  if (!fn) throw new Error(`unknown method ${method}`);
  return toWire(await fn(args));
}
