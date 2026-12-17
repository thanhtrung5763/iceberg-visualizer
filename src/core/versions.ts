// Finds the metadata versions in a folder and which one is current.
import type { VersionInfo } from '../shared/model';

const PATTERNS = [
  /^(\d+)-[0-9a-fA-F-]+(?:\.gz)?\.metadata\.json(?:\.gz)?$/, // 00012-<uuid>.metadata.json (catalog tables)
  /^v(\d+)(?:\.gz)?\.metadata\.json(?:\.gz)?$/,              // v12.metadata.json (Hadoop tables)
];

export const isMetadataFile = (name: string) => /\.metadata\.json(\.gz)?$/.test(name);

export function versionOf(name: string): number | null {
  for (const p of PATTERNS) {
    const m = p.exec(name);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Metadata files sorted oldest first. Files with no number in their name sort first, by name. */
export function listVersions(names: string[]): VersionInfo[] {
  return names
    .filter(isMetadataFile)
    .map((file) => ({ file, seq: versionOf(file) ?? -1 }))
    .sort((a, b) => a.seq - b.seq || a.file.localeCompare(b.file));
}

/**
 * The current version: the one version-hint.text names (a number or a file name), else the newest.
 * `hint` is the text of version-hint.text, if the folder has one.
 */
export function currentVersion(versions: VersionInfo[], hint?: string | null): VersionInfo | null {
  const h = hint?.trim();
  if (h) {
    const byName = versions.find((v) => v.file === h || v.file === h.split('/').pop());
    if (byName) return byName;
    if (/^\d+$/.test(h)) {
      const n = Number(h);
      const byNum = versions.filter((v) => v.seq === n);
      if (byNum.length) return byNum[byNum.length - 1];
    }
  }
  return versions[versions.length - 1] ?? null;
}
