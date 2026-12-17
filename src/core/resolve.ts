// Maps absolute paths written in metadata (s3://…, hdfs://…, file:/…) to files in the opened folder.

export const baseNameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * Builds a resolver over the folder's file names. A path resolves when the part after its last
 * `/metadata/` (or else its base name) names a file in the folder; file names carry UUIDs, so a
 * base-name match is safe.
 */
export function makeResolver(names: Iterable<string>): (path: string) => string | null {
  const set = new Set(names);
  return (p) => {
    const i = p.lastIndexOf('/metadata/');
    if (i >= 0) {
      const rest = p.slice(i + '/metadata/'.length);
      if (set.has(rest)) return rest;
    }
    const b = baseNameOf(p);
    return set.has(b) ? b : null;
  };
}
