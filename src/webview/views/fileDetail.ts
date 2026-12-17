// Details of one data or delete file: partition values and per-column statistics.
import { formatBytes } from '../../core/format';
import type { FileDetail, FileRow } from '../../shared/model';
import type { Ctx } from '../common';
import { fmtInt, shortId } from '../common';
import { call } from '../rpc';
import { badge, el, h, kvTable, link, section } from '../ui';

export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export function contentBadge(r: Pick<FileRow, 'content' | 'format'>) {
  const label = r.content === 'data' ? 'data' : r.content === 'equality-deletes' ? 'eq deletes' : r.format === 'puffin' ? 'deletion vector' : 'pos deletes';
  return el('span', `content content-${r.content}`, label);
}

export function statusBadge(r: Pick<FileRow, 'status' | 'snapshotId'>, snapshotId?: string) {
  const s = r.status === 'added' && snapshotId && r.snapshotId !== snapshotId ? 'existing' : r.status;
  const b = el('span', `status status-${s}`, s);
  if (r.status === 'added' && s === 'existing') b.title = `Added by snapshot ${r.snapshotId}`;
  return b;
}

/** Loads and renders a file's details into `host`. */
export async function showFileDetail(host: HTMLElement, ctx: Ctx, snapshotId: string, row: FileRow) {
  host.replaceChildren(el('div', 'muted', 'Loading…'));
  try {
    const d = await call('fileDetail', { file: ctx.file, snapshotId, local: row.manifest, index: row.index });
    host.replaceChildren(...renderFileDetail(ctx, d, snapshotId));
  } catch (e) {
    host.replaceChildren(el('div', 'error', (e as Error).message));
  }
}

export function renderFileDetail(ctx: Ctx, d: FileDetail, snapshotId: string): Node[] {
  const info = kvTable([
    ['Path', h('span', 'mono selectable', d.path)],
    ['Content', h('span', '', contentBadge(d), d.equalityIds ? el('span', 'muted', ` on field ids ${d.equalityIds.join(', ')}`) : null)],
    ['Status', h('span', '', statusBadge(d, snapshotId), el('span', 'muted', ` in ${d.manifest}`))],
    ['Added by', d.snapshotId ? link(shortId(d.snapshotId), () => { ctx.select(d.snapshotId); ctx.go('snapshots'); }, d.snapshotId) : '—'],
    ['Format', d.format],
    ['Records', fmtInt(d.recordCount)],
    ['File size', `${formatBytes(d.fileSizeInBytes)} (${d.fileSizeInBytes.toLocaleString()} B)`],
    ['Blob', d.contentSizeInBytes !== null ? `${formatBytes(d.contentSizeInBytes)} at offset ${fmtInt(d.contentOffset)}` : undefined],
    ['Referenced data file', d.referencedDataFile ? h('span', 'mono', baseName(d.referencedDataFile)) : undefined],
    ['Sequence number', d.sequenceNumber === null ? undefined : `${d.sequenceNumber} (file ${d.fileSequenceNumber ?? '—'})`],
    ['Partition spec', `#${d.specId}`],
    ['Sort order', d.sortOrderId === null ? undefined : `#${d.sortOrderId}`],
    ['First row id', d.firstRowId === null ? undefined : fmtInt(d.firstRowId)],
    ['Split offsets', d.splitOffsets?.length ? d.splitOffsets.map((x) => x.toLocaleString()).join(', ') : undefined],
    ['Encrypted', d.encrypted ? 'yes (key metadata present)' : undefined],
  ]);
  const part = d.partitionValues.length
    ? kvTable(d.partitionValues.map((p) => [p.name, h('span', '', el('span', 'mono', p.value), el('span', 'muted small', `  ${p.transform}`))]))
    : el('div', 'muted', 'Unpartitioned');
  let cols: Node = el('div', 'muted', 'No column statistics in this entry.');
  if (d.columns.length) {
    const t = el('table', 'grid-table stats-table');
    t.append(h('tr', '', ...['Column', 'Type', 'Values', 'Nulls', 'NaNs', 'Size', 'Lower bound', 'Upper bound'].map((x, i) => el('th', i >= 2 && i <= 5 ? 'num' : '', x))));
    for (const c of d.columns) {
      const nullPct = c.nullCount !== null && c.valueCount ? ` (${Math.round((c.nullCount / c.valueCount) * 100)}%)` : '';
      t.append(h('tr', '', h('td', '', c.name, el('span', 'muted small', ` #${c.fieldId}`)), el('td', 'mono muted', c.type),
        el('td', 'num', fmtInt(c.valueCount)), el('td', 'num', c.nullCount === null ? '—' : `${c.nullCount.toLocaleString()}${nullPct}`), el('td', 'num', fmtInt(c.nanCount)),
        el('td', 'num', c.columnSize === null ? '—' : formatBytes(c.columnSize)), boundCell(c.lower), boundCell(c.upper)));
    }
    cols = t;
  }
  return [h('div', 'toolbar-row', el('h3', '', baseName(d.path)), contentBadge(d), d.status === 'deleted' ? badge('deleted', 'warn') : null), info, section('Partition', part), section(`Column statistics (${d.columns.length})`, cols)];
}

function boundCell(v: string | null) {
  const td = el('td', 'mono bound', v ?? '—');
  if (v && v.length > 30) td.title = v;
  return td;
}
