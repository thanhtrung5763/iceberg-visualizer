// Details of one data or delete file: headline numbers, partition values, per-column statistics and,
// for delete files, what they delete. Rendered in the Files tab and in the Tree and Graph side panels,
// so it is laid out for a narrow (~400px) column and grows with it.
import { formatBytes } from '../../core/format';
import { flattenFields } from '../../core/metadata';
import type { ColumnStat, FileDetail, FileRow } from '../../shared/model';
import type { Ctx } from '../common';
import { fmtInt, shortId } from '../common';
import { call } from '../rpc';
import { badge, cardWith, detailHeader, el, h, kindIcon, kvTable, link, skeleton, statCards } from '../ui';

export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export function contentBadge(r: Pick<FileRow, 'content' | 'format'>) {
  const label = r.content === 'data' ? 'data' : r.content === 'equality-deletes' ? 'eq deletes' : r.format === 'puffin' ? 'deletion vector' : 'pos deletes';
  const b = el('span', `content content-${r.content} fbadge`, label);
  if (r.format === 'puffin') b.classList.add('content-dv');
  return b;
}

export function statusBadge(r: Pick<FileRow, 'status' | 'snapshotId'>, snapshotId?: string) {
  const s = r.status === 'added' && snapshotId && r.snapshotId !== snapshotId ? 'existing' : r.status;
  const b = el('span', `status status-${s} fbadge`, s);
  b.title = s === 'existing' ? `Carried over: added by snapshot ${r.snapshotId}` : s === 'added' ? 'Added by this snapshot' : s === 'deleted' ? 'Removed by this snapshot (still listed in its manifest)' : 'Carried over from an earlier snapshot';
  return b;
}

/** Loads and renders a file's details into `host`. */
export async function showFileDetail(host: HTMLElement, ctx: Ctx, snapshotId: string, row: FileRow) {
  host.replaceChildren(
    detailHeader(kindIcon(row.content === 'data' ? 'file' : 'delete-file', row.content === 'data' ? 'F' : '✕'), baseName(row.path), contentBadge(row), statusBadge(row, snapshotId)),
    skeleton(5));
  try {
    const d = await call('fileDetail', { file: ctx.file, snapshotId, local: row.manifest, index: row.index });
    host.replaceChildren(...renderFileDetail(ctx, d, snapshotId));
  } catch (e) {
    host.replaceChildren(h('div', 'fd-error', el('div', 'error', (e as Error).message), link('Retry', () => void showFileDetail(host, ctx, snapshotId, row))));
  }
}

const copy = (ctx: Ctx, text: string, what: string) => void navigator.clipboard.writeText(text).then(() => ctx.toast(what), () => ctx.toast('Could not copy', true));

export function renderFileDetail(ctx: Ctx, d: FileDetail, snapshotId: string): Node[] {
  const isData = d.content === 'data';
  const isDv = d.format === 'puffin';
  const shownBytes = d.contentSizeInBytes ?? d.fileSizeInBytes;
  const nulls = d.columns.reduce((a, c) => a + (c.nullCount ?? 0), 0);
  const hasNulls = d.columns.some((c) => c.nullCount !== null);

  const head = detailHeader(
    kindIcon(isData ? 'file' : 'delete-file', isData ? 'F' : '✕'), baseName(d.path),
    contentBadge(d), statusBadge(d, snapshotId), el('span', 'fd-fmt', d.format), d.encrypted ? badge('encrypted', 'warn') : null);
  head.title = d.path;

  const actions = h('div', 'fd-actions',
    link('Copy path', () => copy(ctx, d.path, 'Path copied')),
    link('Show manifest decoded', () => ctx.openRaw(d.manifest), `Open ${d.manifest} decoded`),
    d.snapshotId ? link(`Added by ${shortId(d.snapshotId)}`, () => { ctx.select(d.snapshotId); ctx.go('snapshots'); }, `Open snapshot ${d.snapshotId}`) : null);

  type Stat = [string, string | number | null | undefined, string?];
  const stats = statCards(([
    [isData ? 'Records' : isDv ? 'Rows deleted' : 'Delete rows', d.recordCount],
    [isDv ? 'Blob' : 'Size', formatBytes(shownBytes), isDv ? `in ${formatBytes(d.fileSizeInBytes)} Puffin` : `${d.fileSizeInBytes.toLocaleString()} B`],
    isData && d.recordCount > 0 ? ['Avg row', `${formatBytes(Math.round(d.fileSizeInBytes / d.recordCount))}`] : null,
    d.columns.length ? ['Nulls', hasNulls ? nulls : '—', `${d.columns.length} column${d.columns.length === 1 ? '' : 's'} with stats`] : null,
  ] as (Stat | null)[]).filter((x): x is Stat => !!x));

  const out: Node[] = [head, actions, stats];

  // What a delete file deletes.
  if (!isData) {
    const names = fieldNames(ctx);
    out.push(cardWith(isDv ? 'Deletion vector' : d.content === 'equality-deletes' ? 'Equality deletes' : 'Position deletes', [],
      kvTable([
        ['Deletes', isDv ? `${fmtInt(d.recordCount)} row positions of one data file` : d.content === 'equality-deletes' ? `rows matching ${fmtInt(d.recordCount)} key tuple${d.recordCount === 1 ? '' : 's'}` : `${fmtInt(d.recordCount)} row position${d.recordCount === 1 ? '' : 's'}`],
        ['Data file', d.referencedDataFile ? h('span', 'fd-ref', kindIcon('file', 'F'), el('span', 'mono fd-ellipsis', baseName(d.referencedDataFile)), copyBtn(ctx, d.referencedDataFile)) : isDv ? undefined : 'any data file with a lower sequence number'],
        ['Equality on', d.equalityIds ? h('span', 'fd-chips', ...d.equalityIds.map((id) => el('span', 'fchip', `${names.get(id) ?? '?'} #${id}`))) : undefined],
        ['Blob', d.contentSizeInBytes !== null ? `${formatBytes(d.contentSizeInBytes)} at offset ${fmtInt(d.contentOffset)}` : undefined],
        ['Applies to', d.sequenceNumber !== null ? `data files with sequence number ${d.content === 'equality-deletes' ? '<' : '≤'} ${d.sequenceNumber}` : undefined],
      ])));
  }

  // Partition values as chips.
  out.push(cardWith(`Partition`, [el('span', 'muted small', `spec #${d.specId}`)],
    d.partitionValues.length
      ? h('div', 'fd-parts', ...d.partitionValues.map((p) => {
        const c = h('span', 'fpart', el('span', 'fpart-k', p.name), el('span', 'fpart-v mono', p.value), p.transform !== 'identity' ? el('span', 'fpart-t', p.transform) : null);
        c.title = `${p.name} = ${p.value} (${p.transform})`;
        return c;
      }))
      : el('div', 'muted small', 'Unpartitioned')));

  // Column statistics.
  if (d.columns.length) out.push(columnStats(d.columns, d.recordCount));
  else out.push(cardWith('Column statistics', [], el('div', 'muted small', 'This entry has no column statistics.')));

  // Everything else about the entry.
  out.push(cardWith('Entry', [],
    kvTable([
      ['Path', h('span', 'mono selectable fd-path', d.path)],
      ['Manifest', h('span', 'fd-ref', kindIcon(isData ? 'manifest' : 'deletes', isData ? 'D' : 'X'), withTitle(el('span', 'mono fd-ellipsis', d.manifest), `${d.manifest}, entry #${d.index}`))],
      ['Status', h('span', '', statusBadge(d, snapshotId), el('span', 'muted small', d.status === 'added' && d.snapshotId === snapshotId ? '  added by this snapshot' : ''))],
      ['Sequence', d.sequenceNumber === null ? undefined : `data ${d.sequenceNumber} · file ${d.fileSequenceNumber ?? '—'}`],
      ['Sort order', d.sortOrderId === null ? undefined : `#${d.sortOrderId}`],
      ['First row id', d.firstRowId === null ? undefined : fmtInt(d.firstRowId)],
      ['Split offsets', d.splitOffsets?.length ? h('span', 'mono small', d.splitOffsets.map((x) => x.toLocaleString()).join(', ')) : undefined],
      ['Encrypted', d.encrypted ? 'yes (key metadata present)' : undefined],
    ])));
  return out;
}

function columnStats(cols: ColumnStat[], records: number): HTMLElement {
  const filter = el('input', 'filter fd-colfilter');
  filter.placeholder = 'Filter columns';
  const list = el('div', 'fcols');
  const maxSize = Math.max(0, ...cols.map((c) => c.columnSize ?? 0));
  const rows = cols.map((c) => {
    const total = c.valueCount ?? records;
    const pct = c.nullCount !== null && total ? c.nullCount / total : null;
    const bar = el('span', 'fnull-bar');
    bar.style.setProperty('--p', pct === null ? '0%' : `${Math.max(pct > 0 ? 2 : 0, pct * 100)}%`);
    const sizeBar = el('span', 'fsize-mini');
    sizeBar.style.setProperty('--p', maxSize && c.columnSize ? `${Math.max(3, (c.columnSize / maxSize) * 100)}%` : '0%');
    const same = c.lower !== null && c.lower === c.upper;
    const bounds = c.lower === null && c.upper === null
      ? el('span', 'muted small', 'no bounds')
      : same ? h('span', 'fbounds', el('span', 'fb-eq', '='), boundEl(c.lower))
        : h('span', 'fbounds', boundEl(c.lower), el('span', 'fb-sep', '→'), boundEl(c.upper));
    const row = h('div', 'fcol',
      h('div', 'fcol-top',
        kindIcon('field', typeGlyph(c.type)),
        el('span', 'fcol-name', c.name),
        el('span', 'fcol-id', `#${c.fieldId}`),
        el('span', 'fcol-type mono', c.type),
        el('span', 'spacer'),
        el('span', 'fcol-num', c.valueCount === null ? '—' : `${fmtInt(c.valueCount)} val`),
        h('span', 'fcol-size', sizeBar, el('span', '', c.columnSize === null ? '—' : formatBytes(c.columnSize)))),
      h('div', 'fcol-bottom',
        h('span', `fnull${pct ? ' has' : ''}`, bar, el('span', 'fnull-t', pct === null ? 'nulls ?' : `${fmtPct(pct)} null`)),
        c.nanCount ? el('span', 'fnan', `${fmtInt(c.nanCount)} NaN`) : null,
        bounds));
    row.title = [`${c.name} (#${c.fieldId}, ${c.type})`, `values ${fmtInt(c.valueCount)}`, `nulls ${fmtInt(c.nullCount)}`, c.nanCount !== null ? `NaNs ${fmtInt(c.nanCount)}` : '', `size ${c.columnSize === null ? '—' : formatBytes(c.columnSize)}`,
      c.lower !== null ? `lower ${c.lower}` : '', c.upper !== null ? `upper ${c.upper}` : ''].filter(Boolean).join('\n');
    list.append(row);
    return { row, text: `${c.name} ${c.fieldId} ${c.type}`.toLowerCase() };
  });
  const count = el('span', 'muted small');
  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    let n = 0;
    for (const r of rows) { const on = !q || r.text.includes(q); r.row.hidden = !on; if (on) n++; }
    count.textContent = q ? `${n} of ${cols.length}` : '';
  });
  filter.addEventListener('keydown', (e) => { if (e.key === 'Escape' && filter.value) { e.stopPropagation(); filter.value = ''; filter.dispatchEvent(new Event('input')); } });
  return cardWith(`Column statistics (${cols.length})`, [count, cols.length > 6 ? filter : null], list);
}

const fmtPct = (p: number) => (p === 0 ? '0%' : p < 0.001 ? '<0.1%' : p < 0.1 ? `${(p * 100).toFixed(1)}%` : `${Math.round(p * 100)}%`);

function boundEl(v: string | null) {
  const s = el('span', 'fb mono', v ?? '—');
  if (v) s.title = v;
  return s;
}

/** A short glyph for a column type, shown in its kind icon. */
export function typeGlyph(type: string): string {
  const t = type.toLowerCase();
  if (/^(int|long)/.test(t)) return '#';
  if (/^(float|double|decimal)/.test(t)) return '.#';
  if (t.startsWith('bool')) return '?';
  if (t.startsWith('string') || t === 'uuid') return 'a';
  if (t.startsWith('timestamp') || t === 'time') return '◷';
  if (t === 'date') return 'd';
  if (t.startsWith('binary') || t.startsWith('fixed')) return '01';
  if (t.startsWith('struct')) return '{}';
  if (t.startsWith('list')) return '[]';
  if (t.startsWith('map')) return '⇢';
  return '·';
}

function copyBtn(ctx: Ctx, text: string) {
  const b = el('button', 'fd-copy', '⎘');
  b.title = 'Copy path';
  b.addEventListener('click', (e) => { e.stopPropagation(); copy(ctx, text, 'Path copied'); });
  return b;
}

function fieldNames(ctx: Ctx): Map<number, string> {
  const m = new Map<number, string>();
  for (const s of ctx.meta.schemas) for (const f of flattenFields(s.fields)) if (!m.has(f.field.id) || s.schemaId === ctx.meta.currentSchemaId) m.set(f.field.id, f.path);
  return m;
}

function withTitle<T extends HTMLElement>(e: T, title: string) { e.title = title; return e; }
