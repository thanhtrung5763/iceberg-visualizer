// One open metadata folder: lists versions, parses and caches metadata files, manifest lists and manifests.
// Everything but the folder listing is immutable in Iceberg, so caches never need invalidating.
import type { FileDetail, FileRow, Hint, ManifestFile, ManifestInfo, ManifestStat, PartitionStat, Snapshot, SnapshotDiff, TableMetadata, VersionInfo } from '../shared/model';
import { diffFiles, manifestHints, partitionStats } from './analysis';
import type { FilesQuery, FilesResult } from '../shared/protocol';
import { readAvro, type AvroHeader } from './avro';
import type { FileSource } from './fileSource';
import { metadataHints } from './health';
import { fileBytes, manifestContext, readManifestList, toFileDetail, toFileRow, type ManifestContext } from './manifest';
import { readMetadata } from './metadata';
import { baseNameOf, makeResolver } from './resolve';
import { compareValues } from './values';
import { currentVersion, listVersions } from './versions';

export interface VersionsResult { versions: VersionInfo[]; current: string | null; hint: string | null }

export class CancelledError extends Error { constructor() { super('cancelled'); } }

interface AvroEntry { header: AvroHeader; records: any[]; bytes: number }

export class TableSession {
  private names: Promise<string[]> | null = null;
  private meta = new Map<string, Promise<TableMetadata>>();
  private avro = new Map<string, Promise<AvroEntry>>();
  private avroBytes = 0;
  private lists = new Map<string, Promise<ManifestFile[]>>();
  private contexts = new Map<string, ManifestContext>();
  private snapshotFiles = new Map<string, Promise<FileRow[]>>();
  private lastQuery: { key: string; rows: FileRow[] } | null = null;
  private generation = 0;
  /** Reports progress while many manifests are read. */
  onProgress: (done: number, total: number) => void = () => {};

  constructor(readonly src: FileSource, readonly cacheBytes = 256 * 1024 * 1024) {}

  /** Forgets the folder listing (after the watcher saw a change). Parsed files stay cached: they never change. */
  invalidate() { this.names = null; }

  /** Stops long-running reads; each checks the generation between files. */
  cancel() { this.generation++; }

  listing(): Promise<string[]> {
    return (this.names ??= this.src.list().then((n) => n.sort()));
  }

  async resolver() { return makeResolver(await this.listing()); }

  async versions(): Promise<VersionsResult> {
    const names = await this.listing();
    const versions = listVersions(names);
    let hint: string | null = null;
    if (names.includes('version-hint.text')) hint = new TextDecoder().decode(await this.src.read('version-hint.text')).trim();
    return { versions, current: currentVersion(versions, hint)?.file ?? null, hint };
  }

  metadata(file: string): Promise<TableMetadata> {
    let p = this.meta.get(file);
    if (!p) {
      p = this.src.read(file).then((b) => readMetadata(file, b));
      p.catch(() => this.meta.delete(file));
      this.meta.set(file, p);
    }
    return p;
  }

  async health(file: string): Promise<Hint[]> {
    const [m, names] = await Promise.all([this.metadata(file), this.listing()]);
    return metadataHints(m, names, makeResolver(names));
  }

  /** Hints from the current snapshot's manifests (reads them all). */
  async deepHealth(file: string): Promise<Hint[]> {
    const m = await this.metadata(file);
    if (!m.currentSnapshotId) return [];
    const [live, list] = await Promise.all([this.liveFiles(file, m.currentSnapshotId), this.manifestList(file, m.currentSnapshotId)]);
    return manifestHints(m, live, list);
  }

  async partitions(file: string, snapshotId: string): Promise<PartitionStat[]> {
    return partitionStats(await this.liveFiles(file, snapshotId));
  }

  /** Sizes of the live data files, for the histogram. Large tables are sampled evenly. */
  async sizes(file: string, snapshotId: string, max = 200_000): Promise<{ sizes: number[]; total: number }> {
    const data = (await this.liveFiles(file, snapshotId)).filter((r) => r.content === 'data');
    const step = Math.max(1, data.length / max);
    const sizes: number[] = [];
    for (let i = 0; i < data.length; i += step) sizes.push(data[Math.floor(i)].fileSizeInBytes);
    return { sizes, total: data.length };
  }

  async diff(file: string, a: string, b: string): Promise<SnapshotDiff> {
    const [fa, fb] = await Promise.all([this.liveFiles(file, a), this.liveFiles(file, b)]);
    return diffFiles(a, fa, b, fb);
  }

  /** Manifest counts per snapshot (reads every manifest list, not the manifests). */
  async manifestStats(file: string): Promise<ManifestStat[]> {
    const m = await this.metadata(file);
    const out: ManifestStat[] = [];
    for (const s of m.snapshots) {
      try {
        const list = await this.manifestList(file, s.id);
        out.push({ snapshotId: s.id, dataManifests: list.filter((x) => x.content === 'data').length, deleteManifests: list.filter((x) => x.content === 'deletes').length, manifestBytes: list.reduce((a, x) => a + x.length, 0), missing: false });
      } catch {
        out.push({ snapshotId: s.id, dataManifests: 0, deleteManifests: 0, manifestBytes: 0, missing: true });
      }
    }
    return out;
  }

  // ---- Avro files --------------------------------------------------------------------------------

  /** Reads and decodes an Avro file of the folder, with a byte-bounded cache (oldest evicted first). */
  readAvroFile(local: string): Promise<AvroEntry> {
    let p = this.avro.get(local);
    if (p) {
      this.avro.delete(local);
      this.avro.set(local, p); // most recently used last
      return p;
    }
    p = this.src.read(local).then(async (bytes) => {
      const { header, records } = await readAvro(bytes);
      // Decoded records take roughly 6× the compressed size; the estimate only drives eviction.
      const entry = { header, records, bytes: bytes.length * 6 };
      this.avroBytes += entry.bytes;
      for (const [k, v] of this.avro) {
        if (this.avroBytes <= this.cacheBytes || k === local) break;
        this.avro.delete(k);
        void v.then((e) => { this.avroBytes -= e.bytes; }, () => {});
      }
      return entry;
    });
    p.catch(() => this.avro.delete(local));
    this.avro.set(local, p);
    return p;
  }

  private snapshot(m: TableMetadata, id: string): Snapshot {
    const s = m.snapshots.find((x) => x.id === id);
    if (!s) throw new Error(`snapshot ${id} is not in ${m.file}`);
    return s;
  }

  /** Manifests of a snapshot. v1 snapshots without a manifest list get rows built from their manifests' headers. */
  async manifestList(file: string, snapshotId: string): Promise<ManifestFile[]> {
    const m = await this.metadata(file);
    const s = this.snapshot(m, snapshotId);
    const key = s.manifestList ?? `inline:${s.id}`;
    let p = this.lists.get(key);
    if (!p) {
      p = (async () => {
        const resolve = await this.resolver();
        if (s.manifestList) {
          const local = resolve(s.manifestList);
          if (!local) throw new Error(`The manifest list ${baseNameOf(s.manifestList)} is not in this folder.`);
          return readManifestList((await this.readAvroFile(local)).records, m, resolve);
        }
        return (s.manifests ?? []).map((path) => ({
          path, local: resolve(path), length: 0, specId: m.defaultSpecId, content: 'data' as const, sequenceNumber: 0, minSequenceNumber: 0,
          addedSnapshotId: s.id, addedFiles: null, existingFiles: null, deletedFiles: null, addedRows: null, existingRows: null, deletedRows: null, partitions: [], firstRowId: null,
        }));
      })();
      p.catch(() => this.lists.delete(key));
      this.lists.set(key, p);
    }
    return p;
  }

  private async context(file: string, local: string, listRow?: ManifestFile): Promise<{ ctx: ManifestContext; records: any[] }> {
    const [m, entry] = await Promise.all([this.metadata(file), this.readAvroFile(local)]);
    let ctx = this.contexts.get(local);
    if (!ctx || (listRow && !ctx.inherited)) {
      ctx = manifestContext(local, entry.header, entry.records, m, listRow);
      this.contexts.set(local, ctx);
    }
    return { ctx, records: entry.records };
  }

  async manifestInfo(file: string, local: string): Promise<ManifestInfo> {
    const { ctx, records } = await this.context(file, local);
    const h = (await this.readAvroFile(local)).header;
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(h.meta)) if (k !== 'avro.schema' && k !== 'schema' && k !== 'iceberg.schema') meta[k] = v.length > 400 ? `${v.slice(0, 400)}…` : v;
    return { local, formatVersion: ctx.formatVersion, content: ctx.content, specId: ctx.specId, schemaId: ctx.schema?.schemaId ?? null, entries: records.length, codec: h.codec, meta };
  }

  /** Entries of one manifest, for the tree view. */
  async manifestEntries(file: string, snapshotId: string, local: string, offset: number, limit: number): Promise<{ total: number; rows: FileRow[] }> {
    const row = (await this.manifestList(file, snapshotId)).find((r) => r.local === local);
    const { ctx, records } = await this.context(file, local, row);
    return { total: records.length, rows: records.slice(offset, offset + limit).map((e, i) => toFileRow(ctx, e, offset + i)) };
  }

  async fileDetail(file: string, snapshotId: string, local: string, index: number): Promise<FileDetail> {
    const row = (await this.manifestList(file, snapshotId).catch(() => [])).find((r) => r.local === local);
    const { ctx, records } = await this.context(file, local, row);
    const e = records[index];
    if (!e) throw new Error(`entry ${index} is not in ${local}`);
    return toFileDetail(ctx, e, index);
  }

  /** Every entry in every manifest of a snapshot (live, added and deleted). Missing manifests are skipped. */
  snapshotEntries(file: string, snapshotId: string): Promise<FileRow[]> {
    let p = this.snapshotFiles.get(snapshotId);
    if (!p) {
      p = (async () => {
        const gen = this.generation;
        const list = await this.manifestList(file, snapshotId);
        const present = list.filter((r) => r.local);
        const out: FileRow[] = [];
        let done = 0;
        for (const r of present) {
          if (gen !== this.generation) throw new CancelledError();
          const { ctx, records } = await this.context(file, r.local!, r);
          for (let i = 0; i < records.length; i++) out.push(toFileRow(ctx, records[i], i));
          if (++done % 8 === 0 || done === present.length) this.onProgress(done, present.length);
        }
        return out;
      })();
      p.catch(() => this.snapshotFiles.delete(snapshotId));
      this.snapshotFiles.set(snapshotId, p);
    }
    return p;
  }

  /** Live files of a snapshot (what a reader would scan): entries that are not deleted. */
  async liveFiles(file: string, snapshotId: string): Promise<FileRow[]> {
    return (await this.snapshotEntries(file, snapshotId)).filter((r) => r.status !== 'deleted');
  }

  /** Filtered, sorted and paged files of a snapshot for the grid. */
  async files(q: FilesQuery): Promise<FilesResult> {
    const all = await this.snapshotEntries(q.file, q.snapshotId);
    const key = JSON.stringify({ ...q, offset: 0, limit: 0 });
    let rows: FileRow[];
    if (this.lastQuery?.key === key) rows = this.lastQuery.rows;
    else {
      const text = (q.text ?? '').trim().toLowerCase();
      rows = all.filter((r) => {
        if (q.status === 'live' && r.status === 'deleted') return false;
        if (q.status === 'changed' && !(r.status === 'deleted' || (r.status === 'added' && r.snapshotId === q.snapshotId))) return false;
        if (q.content && q.content !== 'all' && (q.content === 'deletes' ? r.content === 'data' : r.content !== q.content)) return false;
        if (q.manifest && r.manifest !== q.manifest) return false;
        if (q.partition !== undefined && q.partition !== null && r.partition !== q.partition) return false;
        if (q.sizeRange && (r.fileSizeInBytes < q.sizeRange[0] || r.fileSizeInBytes >= q.sizeRange[1])) return false;
        if (text && !r.path.toLowerCase().includes(text) && !r.partition.toLowerCase().includes(text)) return false;
        return true;
      });
      if (q.sort) {
        const { col, dir } = q.sort;
        const sign = dir === 'desc' ? -1 : 1;
        rows = [...rows].sort((a, b) => sign * compareValues(a[col] as never, b[col] as never));
      }
      this.lastQuery = { key, rows };
    }
    let records = 0, bytes = 0;
    for (const r of rows) { if (r.content === 'data') records += r.recordCount; bytes += fileBytes(r); }
    return { total: rows.length, records, bytes, rows: rows.slice(q.offset, q.offset + q.limit) };
  }
}
