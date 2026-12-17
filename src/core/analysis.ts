// Aggregations over the files of a snapshot: partitions, diffs between snapshots, and maintenance hints.
import type { FileRow, Hint, ManifestFile, PartitionStat, SnapshotDiff, TableMetadata } from '../shared/model';
import { formatBytes } from './format';
import { fileBytes } from './manifest';

export function partitionStats(live: FileRow[]): PartitionStat[] {
  const m = new Map<string, PartitionStat>();
  for (const r of live) {
    const key = `${r.specId}\u0000${r.partition}`;
    let s = m.get(key);
    if (!s) m.set(key, (s = { partition: r.partition, specId: r.specId, files: 0, records: 0, bytes: 0, deleteFiles: 0, deleteRecords: 0 }));
    if (r.content === 'data') { s.files++; s.records += r.recordCount; s.bytes += r.fileSizeInBytes; }
    else { s.deleteFiles++; s.deleteRecords += r.recordCount; }
  }
  return [...m.values()].sort((a, b) => b.records - a.records || a.partition.localeCompare(b.partition));
}

/** Identity of a file across snapshots. Deletion vectors share a Puffin file, so their data file is part of it. */
const fileKey = (r: FileRow) => (r.referencedDataFile && r.contentOffset !== null ? `${r.path}#${r.contentOffset}` : r.path);

export function diffFiles(aId: string, a: FileRow[], bId: string, b: FileRow[], cap = 5000): SnapshotDiff {
  const inA = new Map(a.map((r) => [fileKey(r), r]));
  const inB = new Map(b.map((r) => [fileKey(r), r]));
  const added = b.filter((r) => !inA.has(fileKey(r)));
  const removed = a.filter((r) => !inB.has(fileKey(r)));
  const parts = new Map<string, SnapshotDiff['partitions'][number]>();
  const part = (p: string) => {
    let x = parts.get(p);
    if (!x) parts.set(p, (x = { partition: p, addedFiles: 0, removedFiles: 0, addedRecords: 0, removedRecords: 0 }));
    return x;
  };
  const d: SnapshotDiff = {
    a: aId, b: bId, added: added.slice(0, cap), removed: removed.slice(0, cap), addedCount: added.length, removedCount: removed.length,
    unchanged: b.length - added.length, records: { added: 0, removed: 0 }, bytes: { added: 0, removed: 0 }, deletes: { added: 0, removed: 0 }, partitions: [],
    truncated: added.length > cap || removed.length > cap,
  };
  for (const r of added) {
    d.bytes.added += fileBytes(r);
    if (r.content === 'data') { d.records.added += r.recordCount; const p = part(r.partition); p.addedFiles++; p.addedRecords += r.recordCount; } else d.deletes.added++;
  }
  for (const r of removed) {
    d.bytes.removed += fileBytes(r);
    if (r.content === 'data') { d.records.removed += r.recordCount; const p = part(r.partition); p.removedFiles++; p.removedRecords += r.recordCount; } else d.deletes.removed++;
  }
  d.partitions = [...parts.values()].sort((x, y) => (y.addedFiles + y.removedFiles) - (x.addedFiles + x.removedFiles));
  return d;
}

/** Hints that need the manifests of the current snapshot. */
export function manifestHints(m: TableMetadata, live: FileRow[], list: ManifestFile[]): Hint[] {
  const hints: Hint[] = [];
  const data = live.filter((r) => r.content === 'data');
  const deletes = live.filter((r) => r.content !== 'data');
  const target = Number(m.properties['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);

  const small = data.filter((r) => r.fileSizeInBytes < target / 4);
  if (data.length >= 20 && small.length / data.length > 0.5) {
    hints.push({ severity: small.length / data.length > 0.9 ? 'warn' : 'info', view: 'charts', action: 'rewrite_data_files',
      title: `${Math.round((small.length / data.length) * 100)}% of data files are under ${formatBytes(target / 4)}`,
      detail: `${small.length.toLocaleString()} of ${data.length.toLocaleString()} files are smaller than a quarter of the target size. The file size histogram in Charts shows the spread.` });
  }

  const dataManifests = list.filter((x) => x.content === 'data');
  const targetManifest = Number(m.properties['commit.manifest.target-size-bytes'] ?? 8 * 1024 * 1024);
  const smallManifests = dataManifests.filter((x) => x.length && x.length < targetManifest / 8);
  if (dataManifests.length > 50 || (dataManifests.length >= 10 && smallManifests.length / dataManifests.length > 0.8)) {
    hints.push({ severity: dataManifests.length > 500 ? 'warn' : 'info', view: 'tree', action: 'rewrite_manifests',
      title: `${dataManifests.length.toLocaleString()} data manifests in the current snapshot`,
      detail: `${smallManifests.length.toLocaleString()} are under ${formatBytes(targetManifest / 8)}. Query planning reads every manifest; rewrite_manifests merges them${m.properties['commit.manifest-merge.enabled'] === 'false' ? ' (commit.manifest-merge.enabled is false, so commits never merge them)' : ''}.` });
  }

  // Delete files per data file: with merge-on-read, readers open each of them.
  if (deletes.length && data.length) {
    const ratio = deletes.length / data.length;
    const eq = deletes.filter((r) => r.content === 'equality-deletes').length;
    if (ratio > 0.5 || eq > 0) {
      hints.push({ severity: ratio > 1 || eq > 100 ? 'warn' : 'info', view: 'files', action: 'rewrite_position_delete_files',
        title: `${deletes.length.toLocaleString()} delete files for ${data.length.toLocaleString()} data files`,
        detail: `${eq ? `${eq.toLocaleString()} equality delete files must be checked against every data file written before them. ` : ''}Compaction (rewrite_data_files with delete-file-threshold) applies them.` });
    }
  }

  // Files still written under an old partition spec
  const oldSpec = data.filter((r) => r.specId !== m.defaultSpecId);
  if (oldSpec.length && m.specs.length > 1) {
    hints.push({ severity: 'info', view: 'partitions',
      title: `${oldSpec.length.toLocaleString()} data files use an older partition spec`,
      detail: `They keep the layout of spec ${[...new Set(oldSpec.map((r) => `#${r.specId}`))].join(', ')}. Queries on the new partition fields can't prune them until they are rewritten.` });
  }

  // Partition skew
  const parts = partitionStats(data);
  if (parts.length >= 5) {
    const top = parts[0], total = data.reduce((a, r) => a + r.recordCount, 0);
    if (top.records / total > 0.5) {
      hints.push({ severity: 'info', view: 'partitions', title: `One partition holds ${Math.round((top.records / total) * 100)}% of the records`,
        detail: `${top.partition || '(unpartitioned)'} has ${top.records.toLocaleString()} of ${total.toLocaleString()} records. Skewed partitions limit parallelism.` });
    }
  }
  return hints;
}
