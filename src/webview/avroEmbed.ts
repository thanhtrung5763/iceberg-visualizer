// An Avro file's rows as a compact table inside a details panel (manifest lists and manifests): search,
// filter, sort, row details, and a button for the full Avro viewer. Nested records are flattened into
// columns (data_file.file_path, data_file.record_count, …).
import type { ColumnInfo } from '../avro/model';
import type { AvroInfo, PageRow, ViewQuery } from '../avro/protocol';
import type { Ctx } from './common';
import { call } from './rpc';
import { VirtualTable, type Column } from './table';
import { contextMenu, el, h, toolButton } from './ui';

interface State { hidden?: Record<string, string[]>; sort?: Record<string, ViewQuery['sort']> }

/** Iceberg's per-column statistics maps: long and noisy, hidden until asked for. */
const BULKY = /(^|\.)(column_sizes|value_counts|null_value_counts|nan_value_counts|lower_bounds|upper_bounds|key_metadata|split_offsets|equality_ids)$/;

const fmt = (n: number) => n.toLocaleString();

export function avroEmbed(ctx: Ctx, path: string): HTMLElement {
  const root = el('section', 'tcard avro-embed');
  const count = el('span', 'muted small');
  const full = toolButton('Full viewer ↗', 'Open this file in the Avro viewer (stats, export, schema)', () => ctx.openAvro(path), 'small');
  const colsBtn = toolButton('Columns ▾', 'Show or hide columns', () => columnsMenu(), 'small');
  root.append(h('div', 'tcard-head', el('h3', '', 'Contents'), count, el('span', 'spacer'), colsBtn, full));
  const search = el('input', 'avro-embed-search');
  search.placeholder = 'Search…';
  const filter = el('input', 'avro-embed-filter');
  filter.placeholder = 'Filter, e.g. status = 1';
  filter.spellcheck = false;
  const err = el('div', 'avro-embed-err');
  err.hidden = true;
  const wrap = el('div', 'avro-embed-table');
  const rowBox = el('div', 'avro-embed-row');
  rowBox.hidden = true;
  root.append(h('div', 'avro-embed-tools', search, filter), err, wrap, rowBox);
  wrap.append(el('div', 'muted small avro-embed-loading', 'Reading…'));

  let info: AvroInfo | null = null;
  let table: VirtualTable<PageRow> | null = null;
  let total = 0;
  const st = () => ctx.viewState<State>('avroEmbed');
  // Settings are kept per kind of file (manifest list vs manifest), so they carry over between files.
  const kindKey = () => (info?.columns.some((c) => c.name === 'manifest_path') ? 'list' : 'manifest');
  const hidden = () => new Set(st().hidden?.[kindKey()] ?? info!.columns.filter((c) => BULKY.test(c.name)).map((c) => c.name));
  const sort = () => st().sort?.[kindKey()] ?? null;

  const columns = (): Column<PageRow>[] => {
    const hid = hidden();
    const cols: Column<PageRow>[] = [{ key: '#', label: '#', width: Math.max(44, String(info!.rowCount).length * 8 + 18), num: true, cls: 'avro-rownum', render: (r) => fmt(r.i + 1) }];
    // The columns that say what a row is come first; the rest keep the file's order.
    const order = info!.columns.map((c, i) => ({ c, i, w: priority(c.name) })).sort((x, y) => x.w - y.w || x.i - y.i);
    for (const { c, i } of order) {
      if (hid.has(c.name)) continue;
      const isPath = PATH.test(c.name);
      cols.push({ key: String(i), label: c.name, sub: c.type, width: widthOf(c), num: ['number', 'bigint', 'decimal'].includes(c.kind), sortable: true, cls: `k-${c.kind}`,
        title: `${c.name}: ${c.type}\nClick to sort`,
        // Paths show the file name; the whole path is in the tooltip and the row details.
        render: (r) => { const v = r.c[i]; return v === null ? el('span', 'avro-null', 'null') : isPath ? v.slice(v.lastIndexOf('/') + 1) : v; },
        tip: (r) => r.c[i] ?? '' });
    }
    return cols;
  };

  const setSource = () => {
    table!.setSource({ total, fetch: (offset, limit) => call('avroPage', { path, offset, limit }) }, { emptyText: info!.rowCount ? 'No rows match.' : 'No rows.' });
    const s = sort();
    table!.setSort(s ? { key: String(s.column), dir: s.dir } : null);
    count.textContent = total === info!.rowCount ? `${fmt(total)} row${total === 1 ? '' : 's'}` : `${fmt(total)} of ${fmt(info!.rowCount)} rows`;
  };

  let token = 0;
  const apply = async () => {
    const t = ++token;
    err.hidden = true;
    filter.classList.remove('invalid');
    const text = search.value.trim();
    try {
      const r = await call('avroView', { path, query: { search: text ? { text, column: null } : null, filter: filter.value.trim() || null, sort: sort() } });
      if (t !== token) return;
      total = r.total;
      setSource();
    } catch (e) {
      if (t !== token) return;
      err.textContent = (e as Error).message;
      err.hidden = false;
      filter.classList.add('invalid');
    }
  };

  const showRow = async (row: PageRow) => {
    const json = JSON.stringify(await call('avroRow', { path, row: row.i }), null, 2);
    const copy = toolButton('Copy', 'Copy the row as JSON', () => void navigator.clipboard.writeText(json).then(() => ctx.toast('Row copied')), 'small');
    const close = toolButton('×', 'Close', () => { rowBox.hidden = true; fit(); }, 'small');
    rowBox.replaceChildren(h('div', 'avro-embed-row-head', el('strong', '', `Row ${fmt(row.i + 1)}`), el('span', 'spacer'), copy, close), el('pre', 'avro-value json', json));
    rowBox.hidden = false;
    fit();
  };

  const columnsMenu = () => {
    if (!info) return;
    const r = colsBtn.getBoundingClientRect();
    const hid = hidden();
    const save = (names: Set<string>) => { ctx.saveViewState('avroEmbed', { hidden: { ...(st().hidden ?? {}), [kindKey()]: [...names] } }); table?.setColumns(columns()); };
    contextMenu(r.left, r.bottom + 2, [
      { label: 'Show all columns', action: () => save(new Set()), disabled: !hid.size },
      { label: 'Hide the statistics maps', action: () => save(new Set(info!.columns.filter((c) => BULKY.test(c.name)).map((c) => c.name))) },
      '-',
      ...info.columns.map((c) => ({ label: `${hid.has(c.name) ? '☐' : '☑'}  ${c.name}`, action: () => { const n = new Set(hid); if (n.has(c.name)) n.delete(c.name); else n.add(c.name); save(n); } })),
    ]);
  };

  // The table takes the panel's remaining height (at least 340px; the panel scrolls when there's less), so the empty space below the details is used.
  const fit = () => {
    if (!wrap.isConnected) return;
    const panel = scrollParent(root);
    let avail = panel ? panel.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top + panel.scrollTop - 16 : 420;
    // An open row takes up to 45% of the room below the table.
    if (!rowBox.hidden) avail -= Math.min(rowBox.scrollHeight + 8, Math.max(160, avail * 0.45));
    wrap.style.height = `${Math.max(rowBox.hidden ? 340 : 260, Math.min(avail, innerHeight - 80))}px`;
    table?.layout();
  };

  void (async () => {
    try {
      info = await call('avroOpen', { path });
    } catch (e) {
      wrap.replaceChildren(el('div', 'muted small', `Can't read this file: ${(e as Error).message}`));
      wrap.style.height = 'auto';
      full.hidden = colsBtn.hidden = search.hidden = filter.hidden = true;
      return;
    }
    total = info.rowCount;
    filter.placeholder = `Filter, e.g. ${exampleFilter(info.columns)}`;
    table = new VirtualTable<PageRow>(columns(), {
      onSort: (key) => {
        const c = Number(key), s = sort();
        const next: ViewQuery['sort'] = s?.column !== c ? { column: c, dir: 'asc' } : s.dir === 'asc' ? { column: c, dir: 'desc' } : null;
        ctx.saveViewState('avroEmbed', { sort: { ...(st().sort ?? {}), [kindKey()]: next } });
        void apply();
      },
      onSelect: (row) => void showRow(row),
      onError: (e) => ctx.toast(e.message, true),
    });
    wrap.replaceChildren(table.root);
    setSource();
    if (sort()) void apply();
    requestAnimationFrame(fit);
  })();

  let debounce: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => void apply(), 200); });
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void apply(); }
    if (e.key === 'Escape' && filter.value) { filter.value = ''; void apply(); }
  });
  const ro = new ResizeObserver(() => fit());
  requestAnimationFrame(() => { const p = scrollParent(root); if (p) ro.observe(p); });
  return root;
}

function scrollParent(e: HTMLElement): HTMLElement | null {
  for (let p = e.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === 'auto' || o === 'scroll') return p;
  }
  return null;
}

const PATH = /(^|\.)(file_path|manifest_path|referenced_data_file|statistics_path)$/;

/** Iceberg manifests and manifest lists: what identifies a row first, then counts and sizes. */
function priority(name: string): number {
  const rules: [RegExp, number][] = [
    [/^status$/, 0], [/(^|\.)content$/, 1], [PATH, 2], [/^data_file\.partition\./, 3], [/(^|\.)record_count$/, 4], [/(^|\.)file_size_in_bytes$/, 5],
    [/^added_snapshot_id$/, 3], [/^partition_spec_id$/, 3], [/_files_count$/, 4], [/_rows_count$/, 5], [/^manifest_length$/, 6],
  ];
  for (const [re, w] of rules) if (re.test(name)) return w;
  return 10;
}

function widthOf(c: ColumnInfo): number {
  const byKind: Record<string, number> = { number: 90, bigint: 160, decimal: 100, boolean: 70, enum: 90, timestamp: 210, date: 100, nested: 220, bytes: 160 };
  const base = PATH.test(c.name) ? 230 : byKind[c.kind] ?? 150;
  return Math.max(base, Math.min(260, c.name.length * 7 + 28));
}

function exampleFilter(cols: ColumnInfo[]): string {
  const q = (n: string) => (/^[A-Za-z_][\w.$]*$/.test(n) ? n : `\`${n}\``);
  const pick = cols.find((c) => /record_count|added_files_count|status/.test(c.name)) ?? cols.find((c) => ['number', 'bigint'].includes(c.kind));
  return pick ? `${q(pick.name)} > 0` : `${q(cols[0]?.name ?? 'column')} is not null`;
}

