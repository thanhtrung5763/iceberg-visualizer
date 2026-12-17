// Files: every data and delete file of a snapshot in a virtual table, with details of the selected one.
// Toolbar (snapshot, status, content, search), removable filter chips set here or by other views
// (manifest, partition, size range), headline numbers for the current query, a sortable table with
// size bars and hover actions, and a resizable details panel.
import { formatBytes, formatTime } from '../../core/format';
import type { FileRow } from '../../shared/model';
import type { FileSortColumn, FilesQuery, FilesResult } from '../../shared/protocol';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opColor, shortId } from '../common';
import { call } from '../rpc';
import { VirtualTable, type Column } from '../table';
import { contextMenu, el, emptyState, focusOnSlash, h, kindIcon, resizableSplit, searchBox, segmented, skeleton, statCards, toolButton, type MenuItem } from '../ui';
import { baseName, contentBadge, showFileDetail, statusBadge } from './fileDetail';

type Status = FilesQuery['status'];
type Content = 'all' | 'data' | 'deletes';
interface State {
  status?: Status; content?: FilesQuery['content']; text?: string; sort?: FilesQuery['sort'];
  partition?: string | null; sizeRange?: [number, number] | null; manifest?: string | null; snapshot?: string;
  detailWidth?: number; colWidths?: Record<string, number>;
  /** Column keys not shown (defaults to DEFAULT_HIDDEN). */
  hiddenCols?: string[];
}

const FIRST = 200;
/** Columns off by default; the Columns menu turns them on. */
const DEFAULT_HIDDEN = ['specId', 'format', 'manifest'];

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
    if (!ctx.meta.snapshots.length) {
      root.append(emptyState('No files', 'This table has no snapshots yet, so it has no data or delete files.'));
      return { el: root };
    }
    const copy = (text: string, what = 'Copied') => void navigator.clipboard.writeText(text).then(() => cur.toast(what), () => cur.toast('Could not copy', true));

    // ---- toolbar ------------------------------------------------------------------------------
    const snapIcon = kindIcon('snapshot', 'S');
    const snapPick = el('select', 'files-snap');
    snapPick.title = 'Snapshot whose files are listed (selects it in every view)';
    snapPick.addEventListener('change', () => cur.select(snapPick.value));
    const fillSnaps = () => {
      const m = cur.meta;
      snapPick.replaceChildren(...[...m.snapshots].reverse().map((s) =>
        new Option(`#${s.sequenceNumber} · ${s.operation} · ${shortId(s.id)} · ${formatTime(s.timestampMs)}${s.id === m.currentSnapshotId ? '  (current)' : ''}`, s.id)));
      snapPick.value = snapId() ?? '';
      const s = m.snapshots.find((x) => x.id === snapId());
      snapIcon.style.setProperty('--k', s ? opColor(s.operation) : '');
      snapCurrent.hidden = snapId() !== m.currentSnapshotId;
    };
    const snapCurrent = el('span', 'badge files-cur', 'current');

    const status = segmented<Status>([['live', 'Live'], ['changed', 'Changed'], ['all', 'All entries']], st().status ?? 'live', (v) => { save({ status: v }); void reload(); });
    status.title = 'Live: what a reader scans · Changed: added or removed by this snapshot · All entries: every manifest entry, removed ones included';
    const content = segmented<Content>([['all', 'All'], ['data', 'Data'], ['deletes', 'Deletes']], contentOf(st()), (v) => { save({ content: v }); void reload(); });
    content.title = 'Data files, delete files (position, equality, deletion vectors) or both';
    const search = searchBox('Path or partition  ( / )', st().text ?? '');
    let debounce: ReturnType<typeof setTimeout> | undefined;
    search.input.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => { save({ text: search.input.value }); void reload(); }, 180); });
    search.input.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); table.focus(); if (table.selected < 0) table.setSelected(0); } });
    const clearBtn = toolButton('✕ Clear filters', 'Remove every filter (search, manifest, partition, size) and show live files', () => {
      search.input.value = '';
      save({ text: '', manifest: null, partition: null, sizeRange: null, status: 'live', content: 'all' });
      status.set('live'); content.set('all');
      void reload();
    });
    const colsBtn = toolButton('▥ Columns', 'Show or hide columns', () => {
      const r = colsBtn.getBoundingClientRect();
      const hidden = new Set(st().hiddenCols ?? DEFAULT_HIDDEN);
      contextMenu(r.left, r.bottom + 2, [
        ...defaults.filter((c) => c.key !== 'path').map((c) => ({
          label: `${hidden.has(c.key) ? '\u2003 ' : '✓ '}${c.label}`,
          action: () => {
            if (hidden.has(c.key)) hidden.delete(c.key); else hidden.add(c.key);
            save({ hiddenCols: [...hidden] });
            const v = visibleColumns();
            table.setColumns(v.cols, v.defaults);
          },
        })),
        '-',
        { label: 'Reset columns', action: () => { save({ hiddenCols: undefined, colWidths: undefined }); for (const k of Object.keys(widths)) delete widths[k]; const v = visibleColumns(); table.setColumns(v.cols, v.defaults); } },
      ]);
    });
    const copyBtn = toolButton('⎘ Copy paths', 'Copy the paths of every file that matches, one per line', () => void copyAll());

    const chips = el('div', 'files-chips');
    const stats = el('div', 'files-stats');

    // ---- table --------------------------------------------------------------------------------
    let maxBytes = 0;
    const shownBytes = (r: FileRow) => r.contentSizeInBytes ?? r.fileSizeInBytes;
    const hl = (text: string) => highlight(text, st().text ?? '');
    const widths = st().colWidths ?? {};
    const defaults: Column<FileRow>[] = [
      { key: 'path', label: 'File', width: 290, grow: 3, min: 200, sortable: true, cls: 'fc-name',
        render: (r) => h('span', 'fname', kindIcon(r.content === 'data' ? 'file' : 'delete-file', r.content === 'data' ? 'F' : '✕'), h('span', 'fname-t mono', ...hl(baseName(r.path)))), tip: (r) => r.path },
      { key: 'status', label: 'Status', width: 82, sortable: true, render: (r) => statusBadge(r, snapId() ?? undefined) },
      { key: 'content', label: 'Content', width: 118, sortable: true, render: (r) => contentBadge(r) },
      { key: 'partition', label: 'Partition', width: 290, grow: 2, min: 150, sortable: true, cls: 'fc-part', render: (r) => partitionChips(r.partition, st().text ?? ''), tip: (r) => r.partition || 'unpartitioned' },
      { key: 'recordCount', label: 'Records', width: 86, num: true, sortable: true, render: (r) => fmtInt(r.recordCount), tip: (r) => r.content === 'data' ? `${r.recordCount.toLocaleString()} rows` : `${r.recordCount.toLocaleString()} deleted rows` },
      { key: 'fileSizeInBytes', label: 'Size', width: 112, num: true, sortable: true, cls: 'fc-size',
        render: (r) => sizeCell(shownBytes(r), maxBytes),
        tip: (r) => r.contentSizeInBytes !== null ? `Blob ${r.contentSizeInBytes.toLocaleString()} B in a ${r.fileSizeInBytes.toLocaleString()} B Puffin file` : `${r.fileSizeInBytes.toLocaleString()} bytes` },
      { key: 'sequenceNumber', label: 'Seq', width: 60, num: true, sortable: true, render: (r) => r.sequenceNumber === null ? '—' : String(r.sequenceNumber), title: 'Data sequence number' },
      { key: 'snapshotId', label: 'Added by', width: 112, sortable: true, cls: 'fc-mono', render: (r) => shortId(r.snapshotId), tip: (r) => `Snapshot ${r.snapshotId}` },
      { key: 'specId', label: 'Spec', width: 56, num: true, sortable: true, render: (r) => `#${r.specId}`, title: 'Partition spec id' },
      { key: 'format', label: 'Format', width: 76, sortable: true, cls: 'fc-muted', render: (r) => r.format.toLowerCase() },
      { key: 'manifest', label: 'Manifest', width: 280, sortable: true, cls: 'fc-mono fc-muted', render: (r) => r.manifest },
    ];
    /** Visible columns: a saved width fixes a growing column until it is reset (double-click its edge). */
    const visibleColumns = () => {
      const hidden = new Set(st().hiddenCols ?? DEFAULT_HIDDEN);
      const cols = defaults.filter((c) => !hidden.has(c.key));
      return {
        cols: cols.map((c) => (widths[c.key] ? { ...c, width: widths[c.key], grow: 0, resetGrow: c.grow } : { ...c })),
        defaults: cols.map((c) => c.width),
      };
    };
    const vc = visibleColumns();
    const columns = vc.cols;
    const fileMenu = (r: FileRow): (MenuItem | '-')[] => [
      { label: 'Copy file path', action: () => copy(r.path, 'Path copied') },
      { label: 'Copy file name', action: () => copy(baseName(r.path), 'Name copied') },
      { label: 'Show the manifest decoded', action: () => cur.openRaw(r.manifest) },
      '-',
      { label: r.partition ? `Only partition ${trim(r.partition, 40)}` : 'Only unpartitioned files', action: () => setFilter({ partition: r.partition }) },
      { label: `Only files in manifest ${trim(r.manifest, 30)}`, action: () => setFilter({ manifest: r.manifest }) },
      '-',
      { label: `Open snapshot ${shortId(r.snapshotId)} (added it)`, action: () => { cur.select(r.snapshotId); cur.go('snapshots'); } },
    ];
    const table = new VirtualTable<FileRow>(columns, {
      onSelect: (r) => void showFileDetail(detail, cur, snapId()!, r),
      onSort: (key) => {
        const s = st().sort;
        const next = s?.col === key ? (s.dir === 'asc' ? { col: key as FileSortColumn, dir: 'desc' as const } : null) : { col: key as FileSortColumn, dir: (key === 'recordCount' || key === 'fileSizeInBytes' ? 'desc' : 'asc') as 'asc' | 'desc' };
        save({ sort: next });
        void reload();
      },
      onError: (e) => cur.toast(e.message, true),
      onContext: (r, _i, x, y) => contextMenu(x, y, fileMenu(r)),
      onResize: (key, w) => {
        const next = { ...(st().colWidths ?? {}) };
        if (w < 0) delete next[key]; else next[key] = w;
        save({ colWidths: next });
        Object.assign(widths, next);
        if (w < 0) delete widths[key];
      },
      actions: (r) => [
        { icon: '⎘', title: 'Copy file path  (C)', run: () => copy(r.path, 'Path copied') },
        { icon: '{ }', title: 'Show the manifest decoded  (M)', run: () => cur.openRaw(r.manifest) },
        { icon: '⊜', title: r.partition ? `Only partition ${r.partition}  (P)` : 'Only unpartitioned files  (P)', run: () => setFilter({ partition: r.partition }) },
      ],
      onKey: (e, r) => {
        if (!r || e.metaKey || e.ctrlKey || e.altKey) return false;
        if (e.key === 'c') { copy(r.path, 'Path copied'); return true; }
        if (e.key === 'm') { cur.openRaw(r.manifest); return true; }
        if (e.key === 'p') { setFilter({ partition: r.partition }); return true; }
        return false;
      },
    }, defaults.map((c) => c.width));

    // ---- details panel ------------------------------------------------------------------------
    const detail = el('div', 'files-detail');
    const emptyDetail = () => detail.replaceChildren(emptyState('No file selected', 'Select a file to see its partition values, column statistics and bounds.',
      [['↑ ↓', 'move'], ['PgUp PgDn', 'page'], ['/', 'search'], ['C', 'copy path'], ['M', 'manifest decoded'], ['P', 'only this partition'], ['Right-click', 'more actions']]));
    emptyDetail();

    root.append(
      h('div', 'toolbar-row files-toolbar',
        h('div', 'files-snapbox', snapIcon, snapPick, snapCurrent),
        status, content, h('div', 'files-searchbox', search.wrap, search.count), el('span', 'spacer'), colsBtn, copyBtn, clearBtn),
      chips,
      stats,
      resizableSplit(h('div', 'files-main', table.root), detail, st().detailWidth ?? 420, (w) => save({ detailWidth: w })),
    );
    focusOnSlash(root, search.input);

    // ---- loading ------------------------------------------------------------------------------
    let token = 0;
    let last: FilesResult | null = null;
    const query = (offset: number, limit: number): FilesQuery => {
      const s = st();
      return { file: cur.file, snapshotId: snapId()!, status: s.status ?? 'live', content: s.content ?? 'all', text: s.text ?? '', partition: s.partition ?? null, sizeRange: s.sizeRange ?? undefined, manifest: s.manifest ?? undefined, sort: s.sort ?? null, offset, limit };
    };
    const hasFilters = () => { const s = st(); return !!(s.text || s.manifest || (s.partition !== undefined && s.partition !== null) || s.sizeRange || (s.status ?? 'live') !== 'live' || (s.content ?? 'all') !== 'all'); };

    const reload = async () => {
      const t = ++token;
      const s = st();
      table.setSort(s.sort ? { key: s.sort.col, dir: s.sort.dir } : null);
      renderChips();
      clearBtn.disabled = !hasFilters();
      stats.replaceChildren(statCards([['Files', '…'], ['Records', '…'], ['Size', '…'], ['Avg file', '…']]));
      stats.classList.add('loading');
      table.setPlaceholder(skeleton(10));
      search.setCount(null);
      try {
        // Largest matching file first (scale of the size bars), then the first page of the real query.
        const top = await call('files', { ...query(0, 1), sort: { col: 'fileSizeInBytes', dir: 'desc' } });
        if (t !== token) return;
        maxBytes = top.rows[0] ? shownBytes(top.rows[0]) : 0;
        const first = await call('files', query(0, FIRST));
        if (t !== token) return;
        last = first;
        stats.classList.remove('loading');
        stats.replaceChildren(statCards([
          ['Files', first.total, statusNote(st())],
          ['Records', first.records, 'in data files'],
          ['Size', formatBytes(first.bytes), `${first.bytes.toLocaleString()} B`],
          ['Avg file', first.total ? formatBytes(Math.round(first.bytes / first.total)) : '—', maxBytes ? `largest ${formatBytes(maxBytes)}` : undefined],
        ]));
        search.setCount(st().text ? first.total : null, 'file');
        copyBtn.disabled = first.total === 0;
        table.setPlaceholder(null);
        const empty = emptyState('No files match', hasFilters() ? 'Nothing in this snapshot matches the filters.' : 'This snapshot has no files of this kind.');
        if (hasFilters()) empty.append(h('div', 'files-empty-acts', toolButton('✕ Clear filters', 'Remove every filter', () => clearBtn.click())));
        table.setSource({ total: first.total, fetch: (o, l) => (o === 0 && l === FIRST ? Promise.resolve(first.rows) : call('files', query(o, l)).then((r) => r.rows)) }, { emptyText: empty });
        emptyDetail();
      } catch (e) {
        if (t !== token) return;
        last = null;
        stats.replaceChildren();
        table.setPlaceholder(h('div', 'files-error', emptyState('Could not read the manifests', (e as Error).message), toolButton('↻ Retry', 'Read the manifests again', () => void reload())));
      }
    };

    const copyAll = async () => {
      if (!last?.total) return;
      try {
        const all = last.total <= FIRST && last.rows.length === last.total ? last.rows : (await call('files', query(0, last.total))).rows;
        copy(all.map((r) => r.path).join('\n'), `${fmtInt(all.length)} path${all.length === 1 ? '' : 's'} copied`);
      } catch (e) { cur.toast((e as Error).message, true); }
    };

    const setFilter = (p: Partial<State>) => { save(p); void reload(); };

    const renderChips = () => {
      const s = st();
      const chip = (kind: string, label: string, value: string, clear: Partial<State>, title?: string) => {
        const x = el('button', 'files-chip-x', '×');
        x.title = `Remove the ${label.toLowerCase()} filter`;
        x.addEventListener('click', () => { save(clear); if ('text' in clear) search.input.value = ''; void reload(); });
        const c = h('span', `files-chip chip-${kind}`, el('span', 'files-chip-k', label), el('span', 'files-chip-v', value), x);
        c.title = title ?? `${label}: ${value}`;
        return c;
      };
      const list = [
        s.manifest ? chip('manifest', 'Manifest', trim(s.manifest, 46), { manifest: null }, s.manifest) : null,
        s.partition !== undefined && s.partition !== null ? chip('partition', 'Partition', s.partition || '(unpartitioned)', { partition: null }) : null,
        s.sizeRange ? chip('size', 'Size', `${formatBytes(s.sizeRange[0])} – ${formatBytes(s.sizeRange[1])}`, { sizeRange: null }) : null,
        s.text ? chip('text', 'Search', `“${s.text}”`, { text: '' }) : null,
      ].filter((x): x is HTMLElement => !!x);
      chips.replaceChildren(...(list.length ? [el('span', 'files-chips-label', 'Filters'), ...list] : []));
      chips.hidden = !list.length;
    };

    let shown = '';
    const update = (c: Ctx) => {
      cur = c;
      fillSnaps();
      const s = st();
      status.set(s.status ?? 'live');
      content.set(contentOf(s));
      if (document.activeElement !== search.input) search.input.value = s.text ?? '';
      const key = `${snapId()}|${JSON.stringify([s.status, s.content, s.text, s.sort, s.partition, s.sizeRange, s.manifest])}`;
      if (key !== shown) { shown = key; void reload(); }
    };
    update(ctx);
    return { el: root, update };
  },
};

function contentOf(s: State): Content {
  return s.content === 'data' ? 'data' : s.content === 'deletes' || s.content === 'position-deletes' || s.content === 'equality-deletes' ? 'deletes' : 'all';
}

function statusNote(s: State) {
  return s.status === 'changed' ? 'changed by this snapshot' : s.status === 'all' ? 'manifest entries' : 'live';
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Text split around case-insensitive matches of `q`, matches wrapped in <mark>. */
function highlight(text: string, q: string): (string | Node)[] {
  q = q.trim().toLowerCase();
  if (!q) return [text];
  const out: (string | Node)[] = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (let j = lower.indexOf(q); j >= 0; j = lower.indexOf(q, i)) {
    if (j > i) out.push(text.slice(i, j));
    out.push(el('mark', '', text.slice(j, j + q.length)));
    i = j + q.length;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}

function partitionChips(partition: string, q: string) {
  if (!partition) return el('span', 'muted', '—');
  q = q.trim().toLowerCase();
  return h('span', 'pchips', ...partition.split(', ').map((p) => {
    const eq = p.indexOf('=');
    const c = eq < 0 ? h('span', 'pchip', ...highlight(p, q)) : h('span', 'pchip', el('span', 'pchip-k', p.slice(0, eq)), h('span', 'pchip-v', ...highlight(p.slice(eq + 1), q)));
    if (q && p.toLowerCase().includes(q)) c.classList.add('hit');
    return c;
  }));
}

function sizeCell(bytes: number, max: number) {
  const s = h('span', 'fsize', el('span', 'fsize-t', formatBytes(bytes)));
  s.style.setProperty('--bar', max > 0 ? `${Math.min(100, Math.max(2, (bytes / max) * 100))}%` : '0%');
  return s;
}
