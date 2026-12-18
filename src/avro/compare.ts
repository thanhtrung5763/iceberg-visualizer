// Compares two Avro files: schema changes by column name, and rows added, removed or changed, matched
// by a key column or by row position.
import type { AvroSession } from './session';

export interface ColumnChange { column: string; kind: 'added' | 'removed' | 'retyped' | 'nullability'; from?: string; to?: string }
export interface RowChange { key: string; a: number; b: number; columns: { column: string; from: unknown; to: unknown }[] }
export interface CompareResult {
  a: string;
  b: string;
  matchedBy: string | null;
  schema: ColumnChange[];
  rowsA: number;
  rowsB: number;
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  /** Keys seen more than once in either file (only the last row per key is compared). */
  duplicateKeys: number;
  /** Samples, at most `sample` of each. */
  addedRows: { key: string; b: number }[];
  removedRows: { key: string; a: number }[];
  changedRows: RowChange[];
  /** Changed rows per column. */
  byColumn: Record<string, number>;
}

export async function compareSessions(a: AvroSession, b: AvroSession, key: string | null, opts: { sample?: number; isCancelled?: () => boolean; progress?: (done: number, total: number) => void } = {}): Promise<CompareResult> {
  const sample = opts.sample ?? 200;
  const ca = new Map(a.columns.map((c, i) => [c.name, i]));
  const cb = new Map(b.columns.map((c, i) => [c.name, i]));
  const schema: ColumnChange[] = [];
  for (const c of b.columns) {
    const old = a.columns[ca.get(c.name) ?? -1];
    if (!old) schema.push({ column: c.name, kind: 'added', to: c.type });
    else if (old.type.replace(/\?$/, '') !== c.type.replace(/\?$/, '')) schema.push({ column: c.name, kind: 'retyped', from: old.type, to: c.type });
    else if (old.nullable !== c.nullable) schema.push({ column: c.name, kind: 'nullability', from: old.nullable ? 'nullable' : 'required', to: c.nullable ? 'nullable' : 'required' });
  }
  for (const c of a.columns) if (!cb.has(c.name)) schema.push({ column: c.name, kind: 'removed', from: c.type });

  // Values are compared as JSON over the columns both files have.
  const common = b.columns.map((c) => c.name).filter((n) => ca.has(n));
  const ia = common.map((n) => ca.get(n)!), ib = common.map((n) => cb.get(n)!);
  const values = (s: AvroSession, idx: number[], r: unknown) => idx.map((c) => { const v = s.value(r, c); return v === null || v === undefined ? null : s.codecs[c].json(v); });
  const keyA = key === null ? -1 : ca.get(key) ?? -1, keyB = key === null ? -1 : cb.get(key) ?? -1;
  if (key !== null && (keyA < 0 || keyB < 0)) throw new Error(`Key column ${key} must be in both files.`);
  const keyOf = (s: AvroSession, c: number, r: unknown) => { const v = s.value(r, c); return v === null || v === undefined ? '∅' : s.codecs[c].display(v); };

  const res: CompareResult = { a: a.env.fileName, b: b.env.fileName, matchedBy: key, schema, rowsA: a.file.rowCount, rowsB: b.file.rowCount, added: 0, removed: 0, changed: 0, unchanged: 0, duplicateKeys: 0, addedRows: [], removedRows: [], changedRows: [], byColumn: {} };
  const total = a.file.rowCount + b.file.rowCount;
  const diff = (k: string, ra: number, rb: number, va: unknown[], vb: unknown[]) => {
    const cols: RowChange['columns'] = [];
    for (let j = 0; j < common.length; j++) {
      if (JSON.stringify(va[j]) !== JSON.stringify(vb[j])) cols.push({ column: common[j], from: va[j], to: vb[j] });
    }
    if (!cols.length) { res.unchanged++; return; }
    res.changed++;
    for (const c of cols) res.byColumn[c.column] = (res.byColumn[c.column] ?? 0) + 1;
    if (res.changedRows.length < sample) res.changedRows.push({ key: k, a: ra, b: rb, columns: cols });
  };

  if (key === null) {
    // By position: walk both files block by block.
    const itA = a.file.scan(opts.isCancelled), itB = b.file.scan(opts.isCancelled);
    let bufA: unknown[] = [], bufB: unknown[] = [], baseA = 0, baseB = 0, i = 0;
    const n = Math.min(a.file.rowCount, b.file.rowCount);
    while (i < n) {
      if (i - baseA >= bufA.length) { baseA += bufA.length; bufA = (await itA.next()).value!.rows; }
      if (i - baseB >= bufB.length) { baseB += bufB.length; bufB = (await itB.next()).value!.rows; }
      const ra = bufA[i - baseA], rb = bufB[i - baseB];
      diff(`#${i + 1}`, i, i, values(a, ia, ra), values(b, ib, rb));
      i++;
      if (i % 5000 === 0) opts.progress?.(i * 2, total);
    }
    for (let k = n; k < b.file.rowCount; k++) { res.added++; if (res.addedRows.length < sample) res.addedRows.push({ key: `#${k + 1}`, b: k }); }
    for (let k = n; k < a.file.rowCount; k++) { res.removed++; if (res.removedRows.length < sample) res.removedRows.push({ key: `#${k + 1}`, a: k }); }
    return res;
  }

  // By key: index the first file (key → row and its values), then stream the second.
  const left = new Map<string, { row: number; json: string }>();
  for await (const { firstRow, rows } of a.file.scan(opts.isCancelled)) {
    for (let k = 0; k < rows.length; k++) {
      const kk = keyOf(a, keyA, rows[k]);
      if (left.has(kk)) res.duplicateKeys++;
      left.set(kk, { row: firstRow + k, json: JSON.stringify(values(a, ia, rows[k])) });
    }
    opts.progress?.(firstRow + rows.length, total);
  }
  const seen = new Set<string>();
  for await (const { firstRow, rows } of b.file.scan(opts.isCancelled)) {
    for (let k = 0; k < rows.length; k++) {
      const kk = keyOf(b, keyB, rows[k]);
      if (seen.has(kk)) { res.duplicateKeys++; continue; }
      seen.add(kk);
      const l = left.get(kk);
      if (!l) { res.added++; if (res.addedRows.length < sample) res.addedRows.push({ key: kk, b: firstRow + k }); continue; }
      const vb = values(b, ib, rows[k]);
      if (JSON.stringify(vb) === l.json) res.unchanged++;
      else diff(kk, l.row, firstRow + k, JSON.parse(l.json), vb);
    }
    opts.progress?.(a.file.rowCount + firstRow + rows.length, total);
  }
  for (const [kk, l] of left) if (!seen.has(kk)) { res.removed++; if (res.removedRows.length < sample) res.removedRows.push({ key: kk, a: l.row }); }
  return res;
}

const cellText = (v: unknown) => { const s = v === null ? 'null' : typeof v === 'string' ? v : JSON.stringify(v); return (s.length > 80 ? `${s.slice(0, 80)}…` : s).replace(/\|/g, '\\|'); };

export function compareToMarkdown(r: CompareResult): string {
  const L: string[] = [`# Compare ${r.a} → ${r.b}`, ''];
  L.push(`Rows matched by ${r.matchedBy ? `key column \`${r.matchedBy}\`` : 'row position'}.`, '');
  L.push('| | Rows |', '|---|---:|', `| In ${r.a} | ${r.rowsA.toLocaleString()} |`, `| In ${r.b} | ${r.rowsB.toLocaleString()} |`,
    `| Added | ${r.added.toLocaleString()} |`, `| Removed | ${r.removed.toLocaleString()} |`, `| Changed | ${r.changed.toLocaleString()} |`, `| Unchanged | ${r.unchanged.toLocaleString()} |`);
  if (r.duplicateKeys) L.push('', `> ${r.duplicateKeys.toLocaleString()} duplicate keys: only one row per key was compared.`);
  L.push('', '## Schema', '');
  if (!r.schema.length) L.push('No column changes.');
  else { L.push('| Column | Change | From | To |', '|---|---|---|---|'); for (const c of r.schema) L.push(`| \`${c.column}\` | ${c.kind} | ${c.from ?? ''} | ${c.to ?? ''} |`); }
  if (Object.keys(r.byColumn).length) {
    L.push('', '## Changed values by column', '', '| Column | Rows changed |', '|---|---:|');
    for (const [c, n] of Object.entries(r.byColumn).sort((x, y) => y[1] - x[1])) L.push(`| \`${c}\` | ${n.toLocaleString()} |`);
  }
  if (r.changedRows.length) {
    L.push('', `## Changed rows${r.changed > r.changedRows.length ? ` (first ${r.changedRows.length})` : ''}`, '', '| Key | Column | From | To |', '|---|---|---|---|');
    for (const row of r.changedRows) for (const c of row.columns) L.push(`| ${cellText(row.key)} | \`${c.column}\` | ${cellText(c.from)} | ${cellText(c.to)} |`);
  }
  const list = (title: string, rows: { key: string }[], n: number) => {
    if (!rows.length) return;
    L.push('', `## ${title}${n > rows.length ? ` (first ${rows.length} of ${n.toLocaleString()})` : ` (${n.toLocaleString()})`}`, '', rows.map((x) => `\`${x.key}\``).join(', '));
  };
  list('Added rows', r.addedRows, r.added);
  list('Removed rows', r.removedRows, r.removed);
  return `${L.join('\n')}\n`;
}
