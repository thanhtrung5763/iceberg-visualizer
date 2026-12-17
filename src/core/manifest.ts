// Turns decoded Avro manifest lists and manifests into the shared model, for v1, v2 and v3 writers.
import type { ColumnStat, EntryStatus, FileContent, FileDetail, FileRow, ManifestFile, PartitionField, PartitionSummary, Schema, TableMetadata } from '../shared/model';
import type { AvroHeader } from './avro';
import { fieldIndex, parsePartitionFields, parseSchema } from './metadata';
import { parseJsonLossless } from './json';
import { decodeBound, formatBound, formatPartitionValue, transformResultType, type Value } from './values';

type R = Record<string, any>;

/** Bytes a file adds to the table: a deletion vector counts its blob, not the shared Puffin file. */
export const fileBytes = (r: FileRow) => r.contentSizeInBytes ?? r.fileSizeInBytes;

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const sid = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** Type of a field id in the table: current schema first, then older ones (dropped or renamed columns). */
export function typeLookup(schemas: Schema[], preferred?: Schema) {
  const order = [preferred, ...[...schemas].reverse()].filter((s): s is Schema => !!s);
  const idx = order.map(fieldIndex);
  return (id: number): { name: string; type: string } | null => {
    for (const i of idx) {
      const e = i.get(id);
      if (e) return { name: e.path, type: typeof e.field.type === 'string' ? e.field.type : e.field.type.type };
    }
    return null;
  };
}

export function readManifestList(records: R[], meta: TableMetadata, resolve: (p: string) => string | null): ManifestFile[] {
  const look = typeLookup(meta.schemas, meta.schemas.find((s) => s.schemaId === meta.currentSchemaId));
  return records.map((r) => {
    const specId = Number(r.partition_spec_id ?? 0);
    const spec = meta.specs.find((s) => s.specId === specId)?.fields ?? [];
    const partitions: PartitionSummary[] = (r.partitions ?? []).map((p: R, i: number) => {
      const f = spec[i];
      const src = f ? look(f.sourceIds[0])?.type ?? 'binary' : 'binary';
      const fmt = (b: Uint8Array | null) => {
        if (!b) return null;
        if (!f) return formatBound('binary', b);
        try { return formatPartitionValue(f.transform, src, decodeBound(transformResultType(f.transform, src), b)); } catch { return formatBound('binary', b); }
      };
      return { name: f?.name ?? `field ${i}`, containsNull: !!p.contains_null, containsNan: p.contains_nan ?? null, lower: fmt(p.lower_bound ?? null), upper: fmt(p.upper_bound ?? null) };
    });
    return {
      path: r.manifest_path,
      local: resolve(r.manifest_path),
      length: Number(r.manifest_length ?? 0),
      specId,
      content: r.content === 1 ? 'deletes' : 'data',
      sequenceNumber: Number(r.sequence_number ?? 0),
      minSequenceNumber: Number(r.min_sequence_number ?? 0),
      addedSnapshotId: sid(r.added_snapshot_id),
      addedFiles: n(r.added_files_count ?? r.added_data_files_count),
      existingFiles: n(r.existing_files_count ?? r.existing_data_files_count),
      deletedFiles: n(r.deleted_files_count ?? r.deleted_data_files_count),
      addedRows: n(r.added_rows_count),
      existingRows: n(r.existing_rows_count),
      deletedRows: n(r.deleted_rows_count),
      partitions,
      firstRowId: n(r.first_row_id),
    };
  });
}

/** What a manifest's header says about how to read its entries. */
export interface ManifestContext {
  local: string;
  formatVersion: number;
  content: string;
  specId: number;
  spec: PartitionField[];
  schema: Schema | null;
  /** From the manifest list row, for sequence number and snapshot id inheritance. */
  inherited: { snapshotId: string; sequenceNumber: number } | null;
  /** v3 row lineage: first row ids assigned to entries that don't carry one (index → id). */
  firstRowIds: (number | null)[] | null;
  typeOf(id: number): { name: string; type: string } | null;
}

export function manifestContext(local: string, header: AvroHeader, records: R[], meta: TableMetadata, listRow?: ManifestFile): ManifestContext {
  const h = header.meta;
  let schema: Schema | null = null;
  try { if (h.schema) schema = parseSchema(parseJsonLossless(h.schema) as R); } catch { /* use the table's */ }
  const specId = Number(h['partition-spec-id'] ?? listRow?.specId ?? 0);
  let spec: PartitionField[] = meta.specs.find((s) => s.specId === specId)?.fields ?? [];
  try {
    if (h['partition-spec']) {
      const raw = parseJsonLossless(h['partition-spec']) as R[] | R;
      spec = parsePartitionFields(Array.isArray(raw) ? raw : raw.fields ?? []);
    }
  } catch { /* keep the table's spec */ }
  const look = typeLookup(meta.schemas, schema ?? meta.schemas.find((s) => s.schemaId === meta.currentSchemaId));
  return {
    local,
    formatVersion: Number(h['format-version'] ?? meta.formatVersion),
    content: h.content ?? (listRow?.content === 'deletes' ? 'deletes' : 'data'),
    specId,
    spec,
    schema,
    inherited: listRow ? { snapshotId: listRow.addedSnapshotId, sequenceNumber: listRow.sequenceNumber } : null,
    firstRowIds: inheritRowIds(records, listRow?.firstRowId ?? null),
    typeOf: look,
  };
}

/**
 * Row lineage (v3): data files without a first_row_id get one from the manifest's first_row_id plus
 * the record counts of the earlier such files in the manifest. Existing and deleted entries keep theirs.
 */
function inheritRowIds(records: R[], start: number | null): (number | null)[] | null {
  if (start === null) return null;
  let next = start;
  return records.map((e) => {
    const d = e.data_file ?? {};
    if (d.first_row_id !== null && d.first_row_id !== undefined) return Number(d.first_row_id);
    if (Number(d.content ?? 0) !== 0 || Number(e.status) === 2) return null;
    const id = next;
    next += Number(d.record_count ?? 0);
    return id;
  });
}

const STATUS: EntryStatus[] = ['existing', 'added', 'deleted'];
const CONTENT: FileContent[] = ['data', 'position-deletes', 'equality-deletes'];

function partitionValues(ctx: ManifestContext, p: R | null) {
  if (!p) return [];
  return ctx.spec.map((f, i) => {
    const key = f.name in p ? f.name : Object.keys(p)[i];
    const src = ctx.typeOf(f.sourceIds[0])?.type ?? 'string';
    return { name: f.name, transform: f.transform, value: formatPartitionValue(f.transform, src, (p[key] ?? null) as Value) };
  });
}

export function toFileRow(ctx: ManifestContext, e: R, index: number): FileRow {
  const d = e.data_file ?? {};
  const status = STATUS[Number(e.status)] ?? 'existing';
  // v2: null snapshot id / sequence numbers on ADDED entries are inherited from the manifest list.
  const inheritSeq = (v: unknown) => (v !== null && v !== undefined ? Number(v) : ctx.formatVersion >= 2 && status === 'added' && ctx.inherited ? ctx.inherited.sequenceNumber : ctx.formatVersion < 2 ? 0 : null);
  return {
    manifest: ctx.local,
    index,
    status,
    snapshotId: e.snapshot_id !== null && e.snapshot_id !== undefined ? String(e.snapshot_id) : ctx.inherited?.snapshotId ?? '',
    sequenceNumber: inheritSeq(e.sequence_number),
    fileSequenceNumber: inheritSeq(e.file_sequence_number),
    content: CONTENT[Number(d.content ?? 0)] ?? 'data',
    path: d.file_path ?? '',
    format: String(d.file_format ?? '').toLowerCase(),
    specId: ctx.specId,
    partition: partitionValues(ctx, d.partition ?? null).map((p) => `${p.name}=${p.value}`).join(', '),
    recordCount: Number(d.record_count ?? 0),
    fileSizeInBytes: Number(d.file_size_in_bytes ?? 0),
    sortOrderId: n(d.sort_order_id),
    referencedDataFile: d.referenced_data_file ?? null,
    contentOffset: n(d.content_offset),
    contentSizeInBytes: n(d.content_size_in_bytes),
    firstRowId: n(d.first_row_id) ?? ctx.firstRowIds?.[index] ?? null,
  };
}

const kvMap = (arr: { key: number; value: unknown }[] | null | undefined) => new Map((arr ?? []).map((x) => [Number(x.key), x.value]));

export function toFileDetail(ctx: ManifestContext, e: R, index: number): FileDetail {
  const row = toFileRow(ctx, e, index);
  const d = e.data_file ?? {};
  const sizes = kvMap(d.column_sizes), values = kvMap(d.value_counts), nulls = kvMap(d.null_value_counts), nans = kvMap(d.nan_value_counts);
  const lows = kvMap(d.lower_bounds), highs = kvMap(d.upper_bounds);
  const ids = new Set<number>([...sizes.keys(), ...values.keys(), ...nulls.keys(), ...nans.keys(), ...lows.keys(), ...highs.keys()]);
  const columns: ColumnStat[] = [...ids].sort((a, b) => a - b).map((id) => {
    const t = ctx.typeOf(id);
    const type = t?.type ?? 'binary';
    const b = (m: Map<number, unknown>) => (m.has(id) ? formatBound(type, m.get(id) as Uint8Array) : null);
    return { fieldId: id, name: t?.name ?? `#${id}`, type, columnSize: n(sizes.get(id)), valueCount: n(values.get(id)), nullCount: n(nulls.get(id)), nanCount: n(nans.get(id)), lower: b(lows), upper: b(highs) };
  });
  return {
    ...row,
    partitionValues: partitionValues(ctx, d.partition ?? null),
    columns,
    splitOffsets: Array.isArray(d.split_offsets) ? d.split_offsets.map(Number) : null,
    equalityIds: Array.isArray(d.equality_ids) ? d.equality_ids.map(Number) : null,
    encrypted: !!d.key_metadata,
  };
}
