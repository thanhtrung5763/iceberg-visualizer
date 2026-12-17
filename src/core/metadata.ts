// Parses table metadata JSON (format versions 1, 2 and 3) into the normalised TableMetadata model.
import type { Field, IcebergType, PartitionField, PartitionSpec, Ref, Schema, Snapshot, SortOrder, TableMetadata } from '../shared/model';
import { gunzip, isGzip, parseJsonLossless } from './json';

type J = Record<string, any>;

const id = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
const optId = (v: unknown): string | null => (v === undefined || v === null || v === -1 || v === '-1' ? null : String(v));
const num = (v: unknown, d = 0): number => (v === undefined || v === null ? d : Number(v));
const optNum = (v: unknown): number | null => (v === undefined || v === null ? null : Number(v));

export async function readMetadata(file: string, bytes: Uint8Array): Promise<TableMetadata> {
  const raw = isGzip(bytes) ? gunzip(bytes) : bytes;
  return normaliseMetadata(file, parseJsonLossless(new TextDecoder().decode(raw)) as J);
}

export function parseType(t: any): IcebergType {
  if (typeof t === 'string') return t;
  switch (t.type) {
    case 'struct': return { type: 'struct', fields: (t.fields ?? []).map(parseField) };
    case 'list': return { type: 'list', elementId: t['element-id'], element: parseType(t.element), elementRequired: !!t['element-required'] };
    case 'map': return { type: 'map', keyId: t['key-id'], key: parseType(t.key), valueId: t['value-id'], value: parseType(t.value), valueRequired: !!t['value-required'] };
    default: return String(t.type ?? t);
  }
}

function parseField(f: J): Field {
  const out: Field = { id: f.id, name: f.name, type: parseType(f.type), required: !!f.required };
  if (f.doc) out.doc = f.doc;
  if ('initial-default' in f) out.initialDefault = f['initial-default'];
  if ('write-default' in f) out.writeDefault = f['write-default'];
  return out;
}

export const parseSchema = (s: J, fallbackId = 0): Schema => ({
  schemaId: num(s['schema-id'], fallbackId),
  fields: (s.fields ?? []).map(parseField),
  identifierFieldIds: s['identifier-field-ids'] ?? [],
});

const sourceIds = (f: J): number[] => (Array.isArray(f['source-ids']) ? f['source-ids'] : [f['source-id']]).map(Number);

export const parsePartitionFields = (fields: J[]): PartitionField[] =>
  fields.map((f, i) => ({ sourceIds: sourceIds(f), fieldId: f['field-id'] ?? (f['field-id'] === undefined ? 1000 + i : null), name: f.name, transform: String(f.transform) }));

function parseSnapshot(s: J): Snapshot {
  const summary: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.summary ?? {})) summary[k] = String(v);
  return {
    id: id(s['snapshot-id']),
    parentId: optId(s['parent-snapshot-id']),
    sequenceNumber: num(s['sequence-number']),
    timestampMs: num(s['timestamp-ms']),
    operation: summary.operation ?? s.operation ?? 'unknown',
    summary,
    manifestList: s['manifest-list'] ?? null,
    manifests: Array.isArray(s.manifests) ? s.manifests : null,
    schemaId: optNum(s['schema-id']),
    firstRowId: optNum(s['first-row-id']),
    addedRows: optNum(s['added-rows']),
  };
}

export function normaliseMetadata(file: string, m: J): TableMetadata {
  const formatVersion = num(m['format-version'], 1);
  const schemas: Schema[] = Array.isArray(m.schemas) ? m.schemas.map((s: J) => parseSchema(s)) : m.schema ? [parseSchema(m.schema)] : [];
  const currentSchemaId = num(m['current-schema-id'], schemas[0]?.schemaId ?? 0);
  const specs: PartitionSpec[] = Array.isArray(m['partition-specs'])
    ? m['partition-specs'].map((s: J) => ({ specId: num(s['spec-id']), fields: parsePartitionFields(s.fields ?? []) }))
    : [{ specId: 0, fields: parsePartitionFields(m['partition-spec'] ?? []) }];
  const sortOrders: SortOrder[] = (m['sort-orders'] ?? []).map((o: J) => ({
    orderId: num(o['order-id']),
    fields: (o.fields ?? []).map((f: J) => ({ sourceIds: sourceIds(f), transform: String(f.transform), direction: f.direction ?? 'asc', nullOrder: f['null-order'] ?? 'nulls-first' })),
  }));
  const snapshots = (m.snapshots ?? []).map(parseSnapshot).sort((a: Snapshot, b: Snapshot) => a.sequenceNumber - b.sequenceNumber || a.timestampMs - b.timestampMs);
  const currentSnapshotId = optId(m['current-snapshot-id']);
  const refs: Ref[] = Object.entries((m.refs ?? {}) as Record<string, J>).map(([name, r]) => {
    const ref: Ref = { name, snapshotId: id(r['snapshot-id']), type: r.type === 'tag' ? 'tag' : 'branch' };
    if (r['max-ref-age-ms'] !== undefined) ref.maxRefAgeMs = num(r['max-ref-age-ms']);
    if (r['max-snapshot-age-ms'] !== undefined) ref.maxSnapshotAgeMs = num(r['max-snapshot-age-ms']);
    if (r['min-snapshots-to-keep'] !== undefined) ref.minSnapshotsToKeep = num(r['min-snapshots-to-keep']);
    return ref;
  });
  // v1 tables (and old writers) have no refs: the current snapshot is the implicit main branch.
  if (!refs.some((r) => r.name === 'main') && currentSnapshotId) refs.unshift({ name: 'main', snapshotId: currentSnapshotId, type: 'branch' });
  const properties: Record<string, string> = {};
  for (const [k, v] of Object.entries(m.properties ?? {})) properties[k] = String(v);
  return {
    file,
    formatVersion,
    uuid: m['table-uuid'] ?? '',
    location: m.location ?? '',
    lastUpdatedMs: num(m['last-updated-ms']),
    lastSequenceNumber: num(m['last-sequence-number']),
    lastColumnId: num(m['last-column-id']),
    schemas,
    currentSchemaId,
    specs,
    defaultSpecId: num(m['default-spec-id'], specs[0]?.specId ?? 0),
    lastPartitionId: num(m['last-partition-id']),
    sortOrders,
    defaultSortOrderId: num(m['default-sort-order-id']),
    properties,
    currentSnapshotId,
    snapshots,
    snapshotLog: (m['snapshot-log'] ?? []).map((e: J) => ({ timestampMs: num(e['timestamp-ms']), snapshotId: id(e['snapshot-id']) })),
    metadataLog: (m['metadata-log'] ?? []).map((e: J) => ({ timestampMs: num(e['timestamp-ms']), file: String(e['metadata-file']) })),
    refs,
    statistics: (m.statistics ?? []).map((s: J) => ({
      snapshotId: id(s['snapshot-id']), path: s['statistics-path'], fileSizeInBytes: num(s['file-size-in-bytes']), fileFooterSizeInBytes: num(s['file-footer-size-in-bytes']),
      blobs: (s['blob-metadata'] ?? []).map((b: J) => ({ type: b.type, snapshotId: id(b['snapshot-id']), sequenceNumber: num(b['sequence-number']), fields: b.fields ?? [], properties: b.properties ?? {} })),
    })),
    partitionStatistics: (m['partition-statistics'] ?? []).map((s: J) => ({ snapshotId: id(s['snapshot-id']), path: s['statistics-path'], fileSizeInBytes: num(s['file-size-in-bytes']) })),
    nextRowId: optNum(m['next-row-id']),
  };
}

/** Renders a type the way Iceberg's spec writes it: list<string>, map<string, long>, struct<…>. */
export function typeToString(t: IcebergType): string {
  if (typeof t === 'string') return t;
  if (t.type === 'list') return `list<${typeToString(t.element)}>`;
  if (t.type === 'map') return `map<${typeToString(t.key)}, ${typeToString(t.value)}>`;
  return `struct<${t.fields.map((f) => `${f.name}: ${typeToString(f.type)}`).join(', ')}>`;
}

/** Every field in a schema, nested ones included, with its dotted path. */
export function flattenFields(fields: Field[], prefix = ''): { path: string; field: Field; parentId: number | null }[] {
  const out: { path: string; field: Field; parentId: number | null }[] = [];
  const walk = (fs: Field[], pre: string, parentId: number | null) => {
    for (const f of fs) {
      const p = pre ? `${pre}.${f.name}` : f.name;
      out.push({ path: p, field: f, parentId });
      walkType(f.type, p, f.id);
    }
  };
  const walkType = (t: IcebergType, p: string, pid: number) => {
    if (typeof t === 'string') return;
    if (t.type === 'struct') walk(t.fields, p, pid);
    else if (t.type === 'list') {
      const el: Field = { id: t.elementId, name: 'element', type: t.element, required: t.elementRequired };
      out.push({ path: `${p}.element`, field: el, parentId: pid });
      walkType(t.element, `${p}.element`, t.elementId);
    } else {
      out.push({ path: `${p}.key`, field: { id: t.keyId, name: 'key', type: t.key, required: true }, parentId: pid });
      walkType(t.key, `${p}.key`, t.keyId);
      out.push({ path: `${p}.value`, field: { id: t.valueId, name: 'value', type: t.value, required: t.valueRequired }, parentId: pid });
      walkType(t.value, `${p}.value`, t.valueId);
    }
  };
  walk(fields, prefix, null);
  return out;
}

/** Map of field id → field (and its path) for a schema. */
export function fieldIndex(schema: Schema): Map<number, { path: string; field: Field }> {
  return new Map(flattenFields(schema.fields).map((e) => [e.field.id, e]));
}
