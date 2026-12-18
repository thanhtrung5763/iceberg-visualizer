// Messages between the extension host and the webview.
import type { AvroInfo, PageRow, ViewQuery, ViewResult } from '../avro/protocol';
import type { FileContent, FileDetail, FileRow, Hint, ManifestFile, ManifestInfo, ManifestStat, PartitionStat, SnapshotDiff, TableMetadata, VersionInfo } from './model';

export interface InitResult {
  label: string; versions: VersionInfo[]; current: string | null; hint: string | null; initialFile?: string;
  /** Full path or URI of the metadata folder. */
  folder?: string;
  /** The host can show a folder picker (VS Code); otherwise the webview asks for a path (browser preview). */
  canPickFolder?: boolean;
}
export interface RecentFolder { label: string; path: string }

export type FileSortColumn = 'path' | 'partition' | 'recordCount' | 'fileSizeInBytes' | 'status' | 'content' | 'sequenceNumber' | 'fileSequenceNumber' | 'manifest' | 'format' | 'specId' | 'snapshotId';

export interface FilesQuery {
  file: string;
  snapshotId: string;
  /** live: what a reader scans; changed: added or deleted by this snapshot; all: every manifest entry. */
  status: 'live' | 'changed' | 'all';
  content?: FileContent | 'deletes' | 'all';
  text?: string;
  manifest?: string;
  partition?: string | null;
  sizeRange?: [number, number];
  sort?: { col: FileSortColumn; dir: 'asc' | 'desc' } | null;
  offset: number;
  limit: number;
}
export interface FilesResult { total: number; records: number; bytes: number; rows: FileRow[] }

/** Request methods the webview can call on the host: name -> [args, result]. */
export interface Methods {
  init: [void, InitResult];
  metadata: [{ file: string }, TableMetadata];
  health: [{ file: string }, Hint[]];
  /** Opens a file of the folder (or an absolute metadata path that resolves into it) in a VS Code editor. */
  openRaw: [{ path: string }, boolean];
  /** Shows another table in this window: picks a folder (or uses `path`), null when cancelled. */
  switchFolder: [{ path?: string }, InitResult | null];
  recentFolders: [void, RecentFolder[]];
  /** Opens a manifest or manifest list in the Avro viewer (a table of its entries). */
  openInAvroViewer: [{ path: string }, boolean];
  /** A table of an Avro file of the folder, embedded in a details panel (nested records flattened). */
  avroOpen: [{ path: string }, AvroInfo];
  avroPage: [{ path: string; offset: number; limit: number }, PageRow[]];
  avroView: [{ path: string; query: ViewQuery }, ViewResult];
  avroRow: [{ path: string; row: number }, unknown];
  /** A file of the folder as JSON: metadata as written, Avro decoded (records capped at `limit`), Puffin footer. Null when not in the folder. */
  /** Shows generated text (e.g. an exported SVG) in a new editor tab. */
  openText: [{ content: string; language: string; title: string }, void];
  rawJson: [{ path: string; limit?: number }, { name: string; json: unknown; total?: number } | null];
  manifestList: [{ file: string; snapshotId: string }, ManifestFile[]];
  manifestInfo: [{ file: string; local: string }, ManifestInfo];
  manifestEntries: [{ file: string; snapshotId: string; local: string; offset: number; limit: number }, { total: number; rows: FileRow[] }];
  fileDetail: [{ file: string; snapshotId: string; local: string; index: number }, FileDetail];
  files: [FilesQuery, FilesResult];
  cancel: [void, void];
  deepHealth: [{ file: string }, Hint[]];
  partitions: [{ file: string; snapshotId: string }, PartitionStat[]];
  sizes: [{ file: string; snapshotId: string }, { sizes: number[]; total: number }];
  diff: [{ file: string; a: string; b: string }, SnapshotDiff];
  manifestStats: [{ file: string }, ManifestStat[]];
}

export type HostEvent =
  | { name: 'versions'; versions: VersionInfo[]; current: string | null; hint: string | null } // the folder changed
  | { name: 'progress'; done: number; total: number }
  | { name: 'command'; command: string };

export type ToHost = { type: 'req'; id: number; method: keyof Methods; args: unknown };
export type ToWebview = { type: 'res'; id: number; result?: unknown; error?: string } | { type: 'event'; event: HostEvent };
