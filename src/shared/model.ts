// The normalised table model shared by the host and the webview. Int64 ids travel as strings.

export interface VersionInfo {
  /** File name in the metadata folder. */
  file: string;
  /** Number from the file name (00012-… or v12), used for ordering. */
  seq: number;
}

export type IcebergType = string | StructType | ListType | MapType;
export interface StructType { type: 'struct'; fields: Field[] }
export interface ListType { type: 'list'; elementId: number; element: IcebergType; elementRequired: boolean }
export interface MapType { type: 'map'; keyId: number; key: IcebergType; valueId: number; value: IcebergType; valueRequired: boolean }
export interface Field { id: number; name: string; type: IcebergType; required: boolean; doc?: string; initialDefault?: unknown; writeDefault?: unknown }
export interface Schema { schemaId: number; fields: Field[]; identifierFieldIds: number[] }

export interface PartitionField { sourceIds: number[]; fieldId: number | null; name: string; transform: string }
export interface PartitionSpec { specId: number; fields: PartitionField[] }
export interface SortField { sourceIds: number[]; transform: string; direction: string; nullOrder: string }
export interface SortOrder { orderId: number; fields: SortField[] }

export interface Snapshot {
  id: string;
  parentId: string | null;
  sequenceNumber: number;
  timestampMs: number;
  operation: string;
  summary: Record<string, string>;
  manifestList: string | null;
  /** v1 tables may list manifests inline instead of a manifest list. */
  manifests: string[] | null;
  schemaId: number | null;
  firstRowId: number | null;
  addedRows: number | null;
}

export interface Ref { name: string; snapshotId: string; type: 'branch' | 'tag'; maxRefAgeMs?: number; maxSnapshotAgeMs?: number; minSnapshotsToKeep?: number }
export interface BlobMetadata { type: string; snapshotId: string; sequenceNumber: number; fields: number[]; properties: Record<string, string> }
export interface StatisticsFile { snapshotId: string; path: string; fileSizeInBytes: number; fileFooterSizeInBytes: number; blobs: BlobMetadata[] }
export interface PartitionStatisticsFile { snapshotId: string; path: string; fileSizeInBytes: number }

export interface TableMetadata {
  file: string;
  formatVersion: number;
  uuid: string;
  location: string;
  lastUpdatedMs: number;
  lastSequenceNumber: number;
  lastColumnId: number;
  schemas: Schema[];
  currentSchemaId: number;
  specs: PartitionSpec[];
  defaultSpecId: number;
  lastPartitionId: number;
  sortOrders: SortOrder[];
  defaultSortOrderId: number;
  properties: Record<string, string>;
  currentSnapshotId: string | null;
  snapshots: Snapshot[];
  snapshotLog: { timestampMs: number; snapshotId: string }[];
  metadataLog: { timestampMs: number; file: string }[];
  refs: Ref[];
  statistics: StatisticsFile[];
  partitionStatistics: PartitionStatisticsFile[];
  nextRowId: number | null;
}

export type ChangeKind = 'added' | 'removed' | 'renamed' | 'type' | 'required' | 'optional' | 'doc' | 'moved' | 'default';
export interface FieldChange { kind: ChangeKind; id: number; path: string; from?: string; to?: string }

export type Severity = 'info' | 'warn' | 'error';
export interface Hint { severity: Severity; title: string; detail: string; view?: string; action?: string }

// ---- Manifests (M2) ------------------------------------------------------------------------------

export interface PartitionSummary { name: string; containsNull: boolean; containsNan: boolean | null; lower: string | null; upper: string | null }

/** One row of a manifest list. */
export interface ManifestFile {
  path: string;
  /** File name in the folder, or null when the manifest is missing. */
  local: string | null;
  length: number;
  specId: number;
  content: 'data' | 'deletes';
  sequenceNumber: number;
  minSequenceNumber: number;
  addedSnapshotId: string;
  addedFiles: number | null;
  existingFiles: number | null;
  deletedFiles: number | null;
  addedRows: number | null;
  existingRows: number | null;
  deletedRows: number | null;
  partitions: PartitionSummary[];
  firstRowId: number | null;
}

export type EntryStatus = 'existing' | 'added' | 'deleted';
export type FileContent = 'data' | 'position-deletes' | 'equality-deletes';

/** A data or delete file entry of a manifest, as shown in the files grid. */
export interface FileRow {
  manifest: string;
  index: number;
  status: EntryStatus;
  snapshotId: string;
  sequenceNumber: number | null;
  fileSequenceNumber: number | null;
  content: FileContent;
  path: string;
  format: string;
  specId: number;
  /** Partition as display text, e.g. "ts_day=2026-01-01, category=books". */
  partition: string;
  recordCount: number;
  fileSizeInBytes: number;
  sortOrderId: number | null;
  /** Deletion vectors (v3) and file-scoped position deletes. */
  referencedDataFile: string | null;
  /** Deletion vectors: where the blob sits in the shared Puffin file. Totals count this, not the file size. */
  contentOffset: number | null;
  contentSizeInBytes: number | null;
  firstRowId: number | null;
}

export interface ColumnStat { fieldId: number; name: string; type: string; columnSize: number | null; valueCount: number | null; nullCount: number | null; nanCount: number | null; lower: string | null; upper: string | null }

export interface FileDetail extends FileRow {
  partitionValues: { name: string; transform: string; value: string }[];
  columns: ColumnStat[];
  splitOffsets: number[] | null;
  equalityIds: number[] | null;
  encrypted: boolean;
}

export interface ManifestInfo { local: string; formatVersion: number; content: string; specId: number; schemaId: number | null; entries: number; codec: string; meta: Record<string, string> }

// ---- Analysis (M3) -------------------------------------------------------------------------------

export interface PartitionStat { partition: string; specId: number; files: number; records: number; bytes: number; deleteFiles: number; deleteRecords: number }
export interface ManifestStat { snapshotId: string; dataManifests: number; deleteManifests: number; manifestBytes: number; missing: boolean }
export interface SnapshotDiff {
  a: string;
  b: string;
  added: FileRow[];
  removed: FileRow[];
  addedCount: number;
  removedCount: number;
  /** Files present in both. */
  unchanged: number;
  records: { added: number; removed: number };
  bytes: { added: number; removed: number };
  deletes: { added: number; removed: number };
  partitions: { partition: string; addedFiles: number; removedFiles: number; addedRecords: number; removedRecords: number }[];
  truncated: boolean;
}
