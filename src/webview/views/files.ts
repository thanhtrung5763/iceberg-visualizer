// Files: every data and delete file of a snapshot in a virtual table, with details of the selected one.
import { formatBytes } from '../../core/format';
import type { FileRow } from '../../shared/model';
import type { FileSortColumn, FilesQuery } from '../../shared/protocol';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, shortId } from '../common';
import { call } from '../rpc';
import { VirtualTable, type Column } from '../table';
import { badge, el, h, link } from '../ui';
import { baseName, contentBadge, showFileDetail, statusBadge } from './fileDetail';

interface State { status?: FilesQuery['status']; content?: FilesQuery['content']; text?: string; sort?: FilesQuery['sort']; partition?: string | null; sizeRange?: [number, number] | null; manifest?: string | null; snapshot?: string }

export const filesView: ViewDef = {
  id: 'files',
  label: 'Files',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const st = () => cur.viewState<State>('files');
    const save = (p: Partial<State>) => cur.saveViewState('files', p);
    const snapId = () => cur.selected?.id ?? cur.meta.currentSnapshotId;
    const root = el('div', 'view files-view');
    if (!ctx.meta.snapshots.length) { root.append(el('div', 'empty', 'This table has no snapshots, so it has no files.')); return { el: root }; }

    const title = el('h3');
    const status = select([['live', 'Live files'], ['changed', 'Changed in this snapshot'], ['all', 'All manifest entries']], st().status ?? 'live');
    const content = select([['all', 'Data and deletes'], ['data', 'Data files'], ['deletes', 'Delete files']], st().content ?? 'all');
    const text = el('input', 'filter');
    text.placeholder = 'Filter path or partition…';
    text.value = st().text ?? '';
    const chips = el('span', 'chips');
    const totals = el('span', 'muted totals');
    const detail = el('div', 'file-detail');
    detail.append(el('div', 'empty', 'Select a file to see its column statistics.'));

    const columns: Column<FileRow>[] = [
      { key: 'status', label: 'Status', width: 80, sortable: true, render: (r) => statusBadge(r, snapId() ?? undefined) },
      { key: 'content', label: 'Content', width: 110, sortable: true, render: (r) => contentBadge(r) },
      { key: 'path', label: 'File', width: 340, sortable: true, render: (r) => baseName(r.path), tip: (r) => r.path },
      { key: 'partition', label: 'Partition', width: 260, sortable: true, render: (r) => r.partition || '—' },
      { key: 'recordCount', label: 'Records', width: 90, num: true, sortable: true, render: (r) => fmtInt(r.recordCount) },
      { key: 'fileSizeInBytes', label: 'Size', width: 90, num: true, sortable: true, render: (r) => formatBytes(r.contentSizeInBytes ?? r.fileSizeInBytes), tip: (r) => `${r.fileSizeInBytes.toLocaleString()} bytes` },
      { key: 'sequenceNumber', label: 'Seq', width: 60, num: true, sortable: true, render: (r) => r.sequenceNumber === null ? '—' : String(r.sequenceNumber), title: 'Data sequence number' },
      { key: 'snapshotId', label: 'Added by', width: 110, sortable: true, render: (r) => shortId(r.snapshotId), tip: (r) => r.snapshotId },
      { key: 'specId', label: 'Spec', width: 50, num: true, sortable: true, render: (r) => `#${r.specId}` },
      { key: 'format', label: 'Format', width: 70, sortable: true, render: (r) => r.format },
      { key: 'manifest', label: 'Manifest', width: 260, sortable: true, render: (r) => r.manifest },
    ];
    const table = new VirtualTable<FileRow>(columns, {
      onSelect: (r) => void showFileDetail(detail, cur, snapId()!, r),
      onSort: (key) => {
        const s = st().sort;
        const next = s?.col === key ? (s.dir === 'asc' ? { col: key as FileSortColumn, dir: 'desc' as const } : null) : { col: key as FileSortColumn, dir: 'asc' as const };
        save({ sort: next });
        reload();
      },
      onError: (e) => cur.toast(e.message, true),
      onContext: (r) => cur.openRaw(r.manifest),
    });

    const snapPick = el('select', 'snap-pick');
    const fillSnaps = () => {
      snapPick.replaceChildren(...[...cur.meta.snapshots].reverse().map((s) => new Option(`${shortId(s.id)} · #${s.sequenceNumber} ${s.operation}${s.id === cur.meta.currentSnapshotId ? ' (current)' : ''}`, s.id)));
      snapPick.value = snapId() ?? '';
    };
    snapPick.addEventListener('change', () => cur.select(snapPick.value));

    let token = 0;
    const query = (offset: number, limit: number): FilesQuery => {
      const s = st();
      return { file: cur.file, snapshotId: snapId()!, status: s.status ?? 'live', content: s.content ?? 'all', text: s.text ?? '', partition: s.partition ?? null, sizeRange: s.sizeRange ?? undefined, manifest: s.manifest ?? undefined, sort: s.sort ?? null, offset, limit };
    };
    const reload = async () => {
      const t = ++token;
      table.setSort(st().sort ? { key: st().sort!.col, dir: st().sort!.dir } : null);
      renderChips();
      totals.textContent = 'Reading manifests…';
      try {
        const first = await call('files', query(0, 200));
        if (t !== token) return;
        totals.textContent = `${fmtInt(first.total)} files · ${fmtInt(first.records)} records · ${formatBytes(first.bytes)}`;
        table.setSource({ total: first.total, fetch: (o, l) => (o === 0 && l === 200 ? Promise.resolve(first.rows) : call('files', query(o, l)).then((r) => r.rows)) }, { emptyText: 'No files match.' });
      } catch (e) {
        if (t !== token) return;
        totals.textContent = '';
        table.setSource({ total: 0, fetch: async () => [] }, { emptyText: (e as Error).message });
      }
    };
    const renderChips = () => {
      const s = st();
      const chip = (label: string, clear: Partial<State>) => {
        const c = h('span', 'chip', label);
        const x = el('button', 'icon', '×');
        x.addEventListener('click', () => { save(clear); reload(); });
        c.append(x);
        return c;
      };
      chips.replaceChildren(
        ...(s.partition !== undefined && s.partition !== null ? [chip(`partition: ${s.partition || '(none)'}`, { partition: null })] : []),
        ...(s.sizeRange ? [chip(`size ${formatBytes(s.sizeRange[0])}–${formatBytes(s.sizeRange[1])}`, { sizeRange: null })] : []),
        ...(s.manifest ? [chip(`manifest ${s.manifest.slice(0, 12)}…`, { manifest: null })] : []),
      );
    };
    status.addEventListener('change', () => { save({ status: status.value as State['status'] }); reload(); });
    content.addEventListener('change', () => { save({ content: content.value as State['content'] }); reload(); });
    let debounce: ReturnType<typeof setTimeout> | undefined;
    text.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => { save({ text: text.value }); reload(); }, 200); });

    root.append(
      h('div', 'toolbar-row', title, snapPick, status, content, text, chips, el('span', 'spacer'), totals),
      h('div', 'split fill', h('div', 'main-col', table.root), detail),
    );
    let shown = '';
    const update = (c: Ctx) => {
      cur = c;
      fillSnaps();
      title.replaceChildren('Files of ', c.selected?.id === c.meta.currentSnapshotId ? badge('current snapshot') : link(shortId(snapId() ?? ''), () => c.go('snapshots')));
      const key = `${snapId()}|${JSON.stringify(st())}`;
      if (key !== shown) { shown = key; void reload(); }
    };
    update(ctx);
    return { el: root, update };
  },
};

function select(options: [string, string][], value: string) {
  const s = el('select');
  for (const [v, l] of options) s.append(new Option(l, v));
  s.value = value;
  return s;
}
