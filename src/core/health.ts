// Maintenance hints computed from metadata alone (no manifest reads). Manifest-based hints are added
// by the session once manifests have been read.
import type { Hint, TableMetadata } from '../shared/model';
import { formatBytes } from './format';

const DAY = 86_400_000;

export function metadataHints(m: TableMetadata, folderFiles: string[], resolve: (p: string) => string | null, now = Date.now()): Hint[] {
  const hints: Hint[] = [];
  const p = m.properties;
  const current = m.snapshots.find((s) => s.id === m.currentSnapshotId);
  const sum = current?.summary ?? {};
  const n = (k: string) => (sum[k] === undefined ? null : Number(sum[k]));

  // Snapshot retention
  const maxAge = Number(p['history.expire.max-snapshot-age-ms'] ?? 5 * DAY);
  const minKeep = Number(p['history.expire.min-snapshots-to-keep'] ?? 1);
  const expirable = m.snapshots.filter((s) => now - s.timestampMs > maxAge);
  if (m.snapshots.length > minKeep && expirable.length > 0) {
    hints.push({ severity: expirable.length > 100 ? 'warn' : 'info', view: 'snapshots', action: 'expire_snapshots',
      title: `${expirable.length} of ${m.snapshots.length} snapshots are older than ${Math.round(maxAge / DAY * 10) / 10} days`,
      detail: 'They are past history.expire.max-snapshot-age-ms. Running expire_snapshots removes them and lets unreferenced files be deleted.' });
  } else if (m.snapshots.length > 500) {
    hints.push({ severity: 'warn', view: 'snapshots', action: 'expire_snapshots', title: `${m.snapshots.length} snapshots`,
      detail: 'Every snapshot is kept in each metadata file, so commits get slower as the history grows.' });
  }

  // Metadata file retention
  const metaFiles = folderFiles.filter((f) => /\.metadata\.json(\.gz)?$/.test(f));
  const maxPrev = Number(p['write.metadata.previous-versions-max'] ?? 100);
  if (metaFiles.length > maxPrev + 1 && p['write.metadata.delete-after-commit.enabled'] !== 'true') {
    hints.push({ severity: 'info', view: 'overview', title: `${metaFiles.length} metadata files in the folder`,
      detail: 'Set write.metadata.delete-after-commit.enabled=true to have old metadata files removed on commit.' });
  }

  // Small files, from the snapshot summary
  const files = n('total-data-files'), size = n('total-files-size');
  const target = Number(p['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);
  if (files && size !== null && files >= 10) {
    const avg = size / files;
    if (avg < target / 8) {
      hints.push({ severity: avg < target / 64 ? 'warn' : 'info', view: 'files', action: 'rewrite_data_files',
        title: `Average data file is ${formatBytes(avg)} (target ${formatBytes(target)})`,
        detail: `${files.toLocaleString()} files. Many small files slow down planning and reads; compaction with rewrite_data_files merges them.` });
    }
  }

  // Delete files
  const del = n('total-delete-files'), pos = n('total-position-deletes'), eq = n('total-equality-deletes'), recs = n('total-records');
  if (del && del > 0) {
    const ratio = recs ? ((pos ?? 0) + (eq ?? 0)) / recs : 0;
    hints.push({ severity: ratio > 0.1 || del > (files ?? 0) ? 'warn' : 'info', view: 'files', action: 'rewrite_data_files',
      title: `${del.toLocaleString()} delete files (${(pos ?? 0).toLocaleString()} position, ${(eq ?? 0).toLocaleString()} equality deletes)`,
      detail: 'Readers apply deletes at query time (merge-on-read). Compaction rewrites data files without the deleted rows.' });
  }

  // Missing and orphan metadata files
  const referenced = new Set<string>();
  let missing = 0;
  for (const s of m.snapshots) {
    for (const path of s.manifestList ? [s.manifestList] : s.manifests ?? []) {
      const r = resolve(path);
      if (r) referenced.add(r); else missing++;
    }
  }
  if (missing) {
    hints.push({ severity: 'warn', view: 'tree', title: `${missing} manifest list${missing === 1 ? '' : 's'} missing from the folder`,
      detail: 'Snapshots point at files that are not here. Their manifests and data files cannot be shown.' });
  }
  const snapFiles = folderFiles.filter((f) => /^snap-.*\.avro$/.test(f));
  const orphans = snapFiles.filter((f) => !referenced.has(f));
  if (orphans.length) {
    hints.push({ severity: 'info', view: 'tree', action: 'remove_orphan_files',
      title: `${orphans.length} manifest list${orphans.length === 1 ? '' : 's'} not referenced by this version`,
      detail: 'Left over from expired snapshots, failed commits, or other metadata versions. remove_orphan_files cleans them up.' });
  }

  if (m.formatVersion === 1) {
    hints.push({ severity: 'info', view: 'overview', title: 'Format version 1',
      detail: 'v2 adds row-level deletes and sequence numbers; v3 adds deletion vectors, row lineage and new types. Upgrade with ALTER TABLE … SET TBLPROPERTIES (\'format-version\'=\'2\').' });
  }
  return hints;
}
