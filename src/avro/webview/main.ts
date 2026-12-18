// Avro viewer webview: Data (table, search, filter, sort, details, stats), Schema and Metadata tabs.
import { formatBytes } from '../../core/format';
import type { ColumnInfo, ColumnStats } from '../model';
import type { AvroInfo, ExportFormat, PageRow, ViewQuery } from '../protocol';
import type { SqlDialect } from '../sql';
import { VirtualTable, type Column } from '../../webview/table';
import { badge, card, cardWith, contextMenu, el, emptyState, h, kvTable, resizableSplit, searchBox, segmented, statCards, toolButton, type MenuItem } from '../../webview/ui';
import { call, onEvent, vscode } from './rpc';

type Tab = 'data' | 'schema' | 'meta';
interface Saved {
  tab?: Tab;
  hidden?: string[];
  order?: string[];
  widths?: Record<string, number>;
  search?: string;
  searchColumn?: number | null;
  filter?: string;
  sort?: ViewQuery['sort'];
  side?: boolean;
  sideWidth?: number;
  dialect?: SqlDialect;
}

const fmt = (n: number) => n.toLocaleString();

class App {
  saved: Saved = vscode.getState<Saved>() ?? {};
  info!: AvroInfo;
  tab: Tab = this.saved.tab ?? 'data';
  total = 0;
  busy = false;

  readonly root = el('div', 'app avro-app');
  readonly tabs = el('nav', 'tabs');
  readonly content = el('div', 'content');
  readonly progress = el('div', 'progress');
  readonly toasts = el('div', 'toast');

  // Data tab
  readonly status = el('span', 'avro-status muted');
  readonly cancelBtn = toolButton('Cancel', 'Stop the running search, sort, stats or export', () => void call('cancel'), 'small');
  readonly search = searchBox('Search rows…  ( / )');
  readonly searchCol = el('select', 'avro-search-col');
  readonly filter = el('input', 'avro-filter');
  readonly filterErr = el('div', 'avro-filter-err');
  readonly side = el('aside', 'avro-side');
  table!: VirtualTable<PageRow>;
  dataView: HTMLElement | null = null;
  selected: { row: PageRow; index: number; column: number | null } | null = null;
  statsColumn: number | null = null;

  constructor() {
    this.progress.hidden = true;
    this.cancelBtn.hidden = true;
    this.root.append(this.progress, h('header', 'topbar', el('span', 'avro-logo', '{ }'), el('span', 'app-title', 'Loading…'), el('span', 'spacer')), this.tabs, this.content, this.toasts);
    document.getElementById('app')!.append(this.root);
    onEvent((e) => {
      if (e.name === 'progress') this.setProgress(e.task, e.done, e.total);
      else if (e.name === 'stats' && this.statsColumn !== null && e.stats.column === this.info.columns[this.statsColumn].name) this.renderStats(e.stats);
    });
    addEventListener('keydown', (e) => this.onKey(e));
  }

  async start() {
    try {
      this.info = await call('init');
    } catch (e) {
      this.content.replaceChildren(emptyState('Could not open this file', (e as Error).message));
      this.root.querySelector('.app-title')!.textContent = 'Avro Viewer';
      return;
    }
    const i = this.info;
    this.total = i.rowCount;
    const title = this.root.querySelector('.app-title')!;
    title.textContent = i.fileName;
    title.after(badge(`${fmt(i.rowCount)} rows`), badge(`${fmt(i.columns.length)} columns`), badge(i.codec), el('span', 'muted small', `${formatBytes(i.size)} · ${fmt(i.blocks)} blocks`));
    for (const [id, label] of [['data', 'Data'], ['schema', 'Schema'], ['meta', 'Metadata']] as [Tab, string][]) {
      const b = el('button', 'tab', label);
      b.dataset.tab = id;
      b.addEventListener('click', () => this.go(id));
      this.tabs.append(b);
    }
    this.go(this.tab);
    // Restore a saved search, filter or sort.
    if (this.saved.search || this.saved.filter || this.saved.sort) void this.apply();
  }

  save(patch: Partial<Saved>) { this.saved = { ...this.saved, ...patch }; vscode.setState(this.saved); }

  go(tab: Tab) {
    this.tab = tab;
    this.save({ tab });
    for (const b of this.tabs.querySelectorAll<HTMLElement>('.tab')) b.classList.toggle('active', b.dataset.tab === tab);
    if (tab === 'data') this.content.replaceChildren(this.dataView ??= this.buildData());
    else if (tab === 'schema') this.content.replaceChildren(this.buildSchema());
    else this.content.replaceChildren(this.buildMeta());
    if (tab === 'data') this.table.layout();
  }

  toast(message: string, error = false) {
    const t = el('div', `toast-item${error ? ' error' : ''}`, message);
    t.addEventListener('click', () => t.remove());
    this.toasts.append(t);
    setTimeout(() => t.remove(), error ? 8000 : 4000);
  }

  setProgress(task: string, done: number, total: number) {
    if (!this.busy) return;
    const p = total ? Math.min(100, (done / total) * 100) : 0;
    this.progress.hidden = false;
    this.progress.style.setProperty('--p', `${p}%`);
    this.status.textContent = `${task}… ${Math.floor(p)}%`;
  }

  /** Runs a long job with the progress bar and Cancel button. */
  async job<T>(f: () => Promise<T>): Promise<T | null> {
    this.busy = true;
    this.cancelBtn.hidden = false;
    try {
      return await f();
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== 'cancelled') this.toast(msg, true); else this.toast('Cancelled');
      return null;
    } finally {
      this.busy = false;
      this.progress.hidden = true;
      this.cancelBtn.hidden = true;
      this.updateStatus();
    }
  }

  // ---- Data tab ---------------------------------------------------------------------------------

  /** Columns in display order (saved reordering), with hidden ones left out. */
  visibleColumns(): number[] {
    const cols = this.info.columns.map((_, i) => i);
    const order = this.saved.order;
    if (order?.length) cols.sort((a, b) => (order.indexOf(this.info.columns[a].name) + 1 || 1e9) - (order.indexOf(this.info.columns[b].name) + 1 || 1e9));
    const hidden = new Set(this.saved.hidden ?? []);
    return cols.filter((i) => !hidden.has(this.info.columns[i].name));
  }

  tableColumns(): Column<PageRow>[] {
    const widths = this.saved.widths ?? {};
    const numeric = new Set(['number', 'bigint', 'decimal', 'duration']);
    const cols: Column<PageRow>[] = [{ key: '#', label: '#', width: Math.max(56, String(this.info.rowCount).length * 8 + 22), num: true, cls: 'avro-rownum', render: (r) => fmt(r.i + 1), title: 'Row number in the file' }];
    for (const c of this.visibleColumns()) {
      const info = this.info.columns[c];
      const width = widths[info.name] ?? defaultWidth(info);
      cols.push({
        key: String(c), label: info.name, sub: info.type, width, num: numeric.has(info.kind), sortable: true, cls: `k-${info.kind}`,
        title: `${info.name}: ${info.type}${info.doc ? `\n${info.doc}` : ''}\nClick to sort · right-click for more`,
        render: (r) => { const v = r.c[c]; return v === null ? el('span', 'avro-null', 'null') : v; },
        tip: (r) => { const v = r.c[c]; return v && v.length > 30 ? (v.length > 2000 ? `${v.slice(0, 2000)}…` : v) : ''; },
      });
    }
    return cols;
  }

  buildData(): HTMLElement {
    const view = el('div', 'view avro-data');
    this.search.input.value = this.saved.search ?? '';
    this.searchCol.append(new Option('All columns', ''));
    this.info.columns.forEach((c, i) => this.searchCol.append(new Option(c.name, String(i))));
    this.searchCol.value = this.saved.searchColumn === null || this.saved.searchColumn === undefined ? '' : String(this.saved.searchColumn);
    this.searchCol.title = 'Search in one column or all';
    this.search.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void this.apply(); } });
    this.search.input.addEventListener('input', () => { if (!this.search.input.value && this.saved.search) void this.apply(); });
    this.searchCol.addEventListener('change', () => { if (this.search.input.value) void this.apply(); });

    this.filter.placeholder = `Filter: ${exampleFilter(this.info.columns)}   (Enter)`;
    this.filter.value = this.saved.filter ?? '';
    this.filter.spellcheck = false;
    this.filter.title = 'Conditions: = != < <= > >= contains, starts with, ends with, in (…), is empty, is null, matches /re/ — joined with and / or / not and parentheses';
    this.filter.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void this.apply(); }
      if (e.key === 'Escape' && this.filter.value) { this.filter.value = ''; void this.apply(); }
    });
    this.filterErr.hidden = true;

    const jump = el('input', 'avro-jump');
    jump.placeholder = 'Row #';
    jump.title = 'Go to a row (Ctrl/Cmd+G)';
    jump.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const n = Number(jump.value.replace(/[,_\s]/g, ''));
      if (!Number.isFinite(n) || n < 1) return;
      this.table.setSelected(Math.min(this.total, Math.floor(n)) - 1, true);
      this.table.focus();
    });

    const clear = toolButton('Clear', 'Clear search, filter and sort', () => {
      this.search.input.value = ''; this.filter.value = ''; this.save({ sort: null });
      void this.apply();
    }, 'small');

    this.table = new VirtualTable<PageRow>(this.tableColumns(), {
      onSort: (key) => {
        const c = Number(key);
        const s = this.saved.sort;
        const next: ViewQuery['sort'] = s?.column !== c ? { column: c, dir: 'asc' } : s.dir === 'asc' ? { column: c, dir: 'desc' } : null;
        this.save({ sort: next });
        void this.apply();
      },
      onResize: (key, w) => {
        const name = this.info.columns[Number(key)]?.name;
        if (!name) return;
        const widths = { ...(this.saved.widths ?? {}) };
        if (w < 0) delete widths[name]; else widths[name] = w;
        this.save({ widths });
      },
      onHeaderContext: (key, x, y) => { if (key !== '#') this.columnMenu(Number(key), x, y); },
      onCell: (row, index, key) => { this.selected = { row, index, column: key === '#' ? null : Number(key) }; this.showSelection(); },
      onSelect: (row, index) => { if (this.selected?.index !== index) { this.selected = { row, index, column: this.selected?.column ?? null }; this.showSelection(); } },
      onContext: (row, index, x, y) => this.rowMenu(row, index, x, y),
      onError: (e) => this.toast(e.message, true),
      onKey: (e, row) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && row) { void (e.shiftKey ? this.copyRow(row) : this.copyCell(row, this.selected?.column ?? null)); return true; }
        return false;
      },
    });
    this.setSource();

    this.side.hidden = this.saved.side === false;
    const detailsBtn = toolButton('Details', 'Show or hide the details panel', () => { this.side.hidden = !this.side.hidden; this.save({ side: !this.side.hidden }); this.table.layout(); }, 'small');
    const columnsBtn = toolButton('Columns ▾', 'Show, hide and reorder columns', () => this.columnsMenu(columnsBtn), 'small');
    const exportBtn = toolButton('Export ▾', 'Export rows to CSV, JSON or JSON Lines', () => this.exportMenu(exportBtn), 'small');
    const profileBtn = toolButton('Profile ▾', 'Statistics of every column (of the matching rows), as a report', () => {
      const r = profileBtn.getBoundingClientRect();
      contextMenu(r.left, r.bottom + 2, [
        { label: 'Profile all columns — Markdown report', action: () => void this.job(() => call('profile', { format: 'markdown' })) },
        { label: 'Profile all columns — CSV', action: () => void this.job(() => call('profile', { format: 'csv' })) },
      ]);
    }, 'small');
    const compareBtn = toolButton('Compare…', 'Compare with another Avro file: schema changes and rows added, removed or changed', () => void this.job(async () => {
      const r = await call('compare');
      if (r) this.toast(`${fmt(r.added)} added · ${fmt(r.removed)} removed · ${fmt(r.changed)} changed · ${fmt(r.unchanged)} unchanged${r.schema ? ` · ${r.schema} column change${r.schema === 1 ? '' : 's'}` : ''}`);
    }), 'small');
    this.showSelection();
    view.append(
      h('div', 'toolbar-row avro-toolbar', this.search.wrap, this.searchCol, h('div', 'avro-filter-wrap', el('span', 'avro-filter-icon', 'ƒ'), this.filter), clear, el('span', 'spacer'), jump, columnsBtn, exportBtn, profileBtn, compareBtn, detailsBtn),
      this.filterErr,
      h('div', 'toolbar-row avro-statusbar', this.status, this.cancelBtn),
      resizableSplit(h('div', 'avro-main', this.table.root), this.side, this.saved.sideWidth ?? 380, (w) => { this.save({ sideWidth: w }); this.table.layout(); }),
    );
    this.updateStatus();
    return view;
  }

  setSource(keep = false) {
    this.table.setSource({ total: this.total, fetch: (o, l) => call('page', { offset: o, limit: l }) }, { keepPosition: keep, emptyText: this.info.rowCount ? 'No rows match.' : 'This file has no rows.' });
    this.table.setSort(this.saved.sort ? { key: String(this.saved.sort.column), dir: this.saved.sort.dir } : null);
  }

  refreshColumns() {
    this.table.setColumns(this.tableColumns());
    this.table.setSort(this.saved.sort ? { key: String(this.saved.sort.column), dir: this.saved.sort.dir } : null);
  }

  async apply() {
    const text = this.search.input.value.trim();
    const column = this.searchCol.value === '' ? null : Number(this.searchCol.value);
    const filter = this.filter.value.trim();
    this.save({ search: text, searchColumn: column, filter });
    this.filterErr.hidden = true;
    this.filter.classList.remove('invalid');
    const q: ViewQuery = { search: text ? { text, column } : null, filter: filter || null, sort: this.saved.sort ?? null };
    const r = await this.job(async () => {
      try { return await call('setView', q); } catch (e) {
        const msg = (e as Error).message;
        if (filter && msg !== 'cancelled' && !/^(Avro|no block)/.test(msg)) {
          this.filterErr.textContent = msg; this.filterErr.hidden = false; this.filter.classList.add('invalid');
          return null;
        }
        throw e;
      }
    });
    if (!r) return;
    this.total = r.total;
    this.lastMs = r.ms;
    this.truncated = r.truncated;
    this.setSource();
    this.updateStatus();
  }

  lastMs = 0;
  truncated = false;

  updateStatus() {
    if (!this.info || this.busy) return;
    const s = this.saved;
    const parts: string[] = [];
    const filtered = !!(s.search || s.filter);
    parts.push(filtered ? `${fmt(this.total)} of ${fmt(this.info.rowCount)} rows match` : `${fmt(this.info.rowCount)} rows`);
    if (this.truncated) parts.push('first 5,000,000 matches');
    if (s.sort) parts.push(`sorted by ${this.info.columns[s.sort.column]?.name} ${s.sort.dir === 'asc' ? '↑' : '↓'}`);
    if (filtered || s.sort) parts.push(`${fmt(this.lastMs)} ms`);
    const hidden = this.info.columns.length - this.visibleColumns().length;
    if (hidden) parts.push(`${hidden} hidden column${hidden === 1 ? '' : 's'}`);
    if (!this.info.ranged && this.info.size > 64 << 20) parts.push('loaded into memory');
    this.status.textContent = parts.join(' · ');
  }

  columnMenu(c: number, x: number, y: number) {
    const name = this.info.columns[c].name;
    const quoted = /^[A-Za-z_][\w.$]*$/.test(name) ? name : `\`${name}\``;
    const addFilter = (cond: string) => { this.filter.value = this.filter.value.trim() ? `(${this.filter.value.trim()}) and ${cond}` : cond; void this.apply(); };
    const order = this.visibleColumns();
    const pos = order.indexOf(c);
    contextMenu(x, y, [
      { label: 'Sort ascending', action: () => { this.save({ sort: { column: c, dir: 'asc' } }); void this.apply(); } },
      { label: 'Sort descending', action: () => { this.save({ sort: { column: c, dir: 'desc' } }); void this.apply(); } },
      { label: 'Clear sort', action: () => { this.save({ sort: null }); void this.apply(); }, disabled: !this.saved.sort },
      '-',
      { label: 'Column statistics', action: () => void this.showStats(c) },
      { label: 'Search in this column', action: () => { this.searchCol.value = String(c); this.search.input.focus(); } },
      { label: 'Filter: is not empty', action: () => addFilter(`${quoted} is not empty`) },
      { label: 'Filter: is empty', action: () => addFilter(`${quoted} is empty`) },
      '-',
      { label: 'Move left', action: () => this.move(c, -1), disabled: pos <= 0 },
      { label: 'Move right', action: () => this.move(c, 1), disabled: pos === order.length - 1 },
      { label: 'Hide column', action: () => this.setHidden(name, true), disabled: order.length <= 1 },
      { label: 'Copy column name', action: () => void navigator.clipboard.writeText(name).then(() => this.toast('Copied')) },
    ]);
  }

  move(c: number, delta: number) {
    const all = this.info.columns.map((_, i) => i);
    const order = this.saved.order?.length ? [...all].sort((a, b) => this.saved.order!.indexOf(this.info.columns[a].name) - this.saved.order!.indexOf(this.info.columns[b].name)) : all;
    const vis = this.visibleColumns();
    const target = vis[vis.indexOf(c) + delta];
    if (target === undefined) return;
    const i = order.indexOf(c), j = order.indexOf(target);
    [order[i], order[j]] = [order[j], order[i]];
    this.save({ order: order.map((k) => this.info.columns[k].name) });
    this.refreshColumns();
  }

  setHidden(name: string, hide: boolean) {
    const hidden = new Set(this.saved.hidden ?? []);
    if (hide) hidden.add(name); else hidden.delete(name);
    this.save({ hidden: [...hidden] });
    this.refreshColumns();
    this.updateStatus();
  }

  columnsMenu(anchor: HTMLElement) {
    const r = anchor.getBoundingClientRect();
    const hidden = new Set(this.saved.hidden ?? []);
    const items: (MenuItem | '-')[] = [
      { label: 'Show all columns', action: () => { this.save({ hidden: [] }); this.refreshColumns(); this.updateStatus(); }, disabled: !hidden.size },
      { label: 'Reset order and widths', action: () => { this.save({ order: [], widths: {} }); this.refreshColumns(); } },
      '-',
      ...this.info.columns.map((c) => ({ label: `${hidden.has(c.name) ? '☐' : '☑'}  ${c.name}`, action: () => this.setHidden(c.name, !hidden.has(c.name)) })),
    ];
    contextMenu(r.left, r.bottom + 2, items);
  }

  exportMenu(anchor: HTMLElement) {
    const r = anchor.getBoundingClientRect();
    const filtered = !!(this.saved.search || this.saved.filter || this.saved.sort);
    const run = (format: ExportFormat, scope: 'view' | 'all' | 'page') => void this.job(() => call('export', { format, scope, columns: this.visibleColumns(), offset: Math.max(0, this.table.selected), limit: 1000 }));
    const scopeLabel = filtered ? `${fmt(this.total)} matching rows` : `all ${fmt(this.info.rowCount)} rows`;
    contextMenu(r.left, r.bottom + 2, [
      { label: `CSV — ${scopeLabel}`, action: () => run('csv', 'view') },
      { label: `JSON — ${scopeLabel}`, action: () => run('json', 'view') },
      { label: `JSON Lines — ${scopeLabel}`, action: () => run('jsonl', 'view') },
      '-',
      { label: 'CSV — 1,000 rows from the selected row', action: () => run('csv', 'page') },
      { label: 'JSON — 1,000 rows from the selected row', action: () => run('json', 'page') },
      ...(filtered ? ['-' as const, { label: `CSV — whole file (${fmt(this.info.rowCount)} rows)`, action: () => run('csv', 'all') }, { label: 'JSON Lines — whole file', action: () => run('jsonl', 'all') }] : []),
    ]);
  }

  rowMenu(row: PageRow, index: number, x: number, y: number) {
    const c = this.selected?.index === index ? this.selected.column : null;
    contextMenu(x, y, [
      { label: 'Copy cell', action: () => void this.copyCell(row, c), disabled: c === null },
      { label: 'Copy row as JSON', action: () => void this.copyRow(row) },
      { label: 'Copy row as TSV', action: () => void navigator.clipboard.writeText(this.visibleColumns().map((k) => (row.c[k] ?? '').replace(/[\t\n]/g, ' ')).join('\t')).then(() => this.toast('Copied')) },
      { label: 'Open row in an editor', action: () => void call('row', { row: row.i }).then((json) => call('openText', { content: JSON.stringify(json, null, 2), language: 'json', title: `row-${row.i + 1}` })) },
      '-',
      { label: 'Filter: equal to this value', action: () => this.filterOnValue(row, c), disabled: c === null || row.c[c] === null },
      { label: 'Column statistics', action: () => void this.showStats(c!), disabled: c === null },
    ]);
  }

  filterOnValue(row: PageRow, c: number | null) {
    if (c === null) return;
    const name = this.info.columns[c].name;
    const v = row.c[c];
    const quoted = /^[A-Za-z_][\w.$]*$/.test(name) ? name : `\`${name}\``;
    const lit = v === null ? null : /^-?\d+(\.\d+)?$/.test(v) && ['number', 'bigint', 'decimal'].includes(this.info.columns[c].kind) ? v : JSON.stringify(v);
    const cond = lit === null ? `${quoted} is null` : `${quoted} = ${lit}`;
    this.filter.value = this.filter.value.trim() ? `(${this.filter.value.trim()}) and ${cond}` : cond;
    void this.apply();
  }

  async copyCell(row: PageRow, c: number | null) {
    if (c === null) return this.copyRow(row);
    const { text } = await call('cell', { row: row.i, column: c });
    await navigator.clipboard.writeText(text);
    this.toast('Cell copied');
  }

  async copyRow(row: PageRow) {
    await navigator.clipboard.writeText(JSON.stringify(await call('row', { row: row.i }), null, 2));
    this.toast('Row copied as JSON');
  }

  // ---- Details panel ------------------------------------------------------------------------------

  async showSelection() {
    if (this.statsColumn !== null) return;
    const sel = this.selected;
    if (!sel) {
      this.side.replaceChildren(emptyState('Nothing selected', 'Click a cell to see its full value and the whole row. Right-click a column header for statistics.', [['↑ ↓', 'move'], ['⌘/Ctrl+C', 'copy cell'], ['⌘/Ctrl+Shift+C', 'copy row'], ['/', 'search'], ['⌘/Ctrl+G', 'go to row']]));
      return;
    }
    const want = sel;
    const [cell, row] = await Promise.all([sel.column === null ? null : call('cell', { row: sel.row.i, column: sel.column }), call('row', { row: sel.row.i })]);
    if (this.selected !== want || this.statsColumn !== null) return;
    const parts: Node[] = [h('div', 'avro-side-head', el('h3', '', `Row ${fmt(sel.row.i + 1)}`), el('span', 'spacer'), toolButton('Copy row', 'Copy the row as JSON', () => void this.copyRow(sel.row), 'small'))];
    if (cell && sel.column !== null) {
      const info = this.info.columns[sel.column];
      const isNull = sel.row.c[sel.column] === null;
      parts.push(cardWith(info.name, [badge(info.type), toolButton('Copy', 'Copy the value', () => void navigator.clipboard.writeText(cell.text).then(() => this.toast('Copied')), 'small'),
        toolButton('Stats', 'Statistics of this column', () => void this.showStats(sel.column!), 'small')],
        isNull ? el('div', 'avro-null', 'null') : el('pre', `avro-value${typeof cell.json === 'object' ? ' json' : ''}`, cell.text)));
    }
    parts.push(card('Whole row', el('pre', 'avro-value json', JSON.stringify(row, null, 2))));
    this.side.replaceChildren(...parts);
  }

  async showStats(c: number) {
    this.statsColumn = c;
    this.side.hidden = false;
    this.save({ side: true });
    this.renderStats(null);
    const s = await this.job(() => call('stats', { column: c }));
    if (s && this.statsColumn === c) this.renderStats(s);
  }

  renderStats(s: ColumnStats | null) {
    const c = this.statsColumn!;
    const info = this.info.columns[c];
    const close = toolButton('×', 'Back to the selection', () => { this.statsColumn = null; void this.showSelection(); }, 'small');
    const head = h('div', 'avro-side-head', el('h3', '', `Statistics · ${info.name}`), badge(info.type), el('span', 'spacer'), close);
    if (!s) { this.side.replaceChildren(head, el('div', 'muted', 'Reading every row…')); return; }
    const pct = (n: number) => (s.count ? `${((n / s.count) * 100).toFixed(n && n < s.count / 1000 ? 2 : 1)}%` : '');
    const scope = this.saved.search || this.saved.filter ? 'matching rows' : 'rows';
    const parts: Node[] = [head, el('div', 'muted small', `${s.done ? '' : 'Running · '}${fmt(s.count)} ${scope} scanned`),
      statCards([['Rows', s.count], ['Nulls', s.nulls, pct(s.nulls)], ['Distinct', s.distinctOver ? '> 100,000' : s.distinct], ['Mean', s.mean === null ? null : fmtNum(s.mean, info.kind)], ['Sum', s.sum === null || !['number', 'bigint', 'decimal'].includes(info.kind) ? null : fmtNum(s.sum, info.kind)]]),
      kvTable([['Min', s.min ?? '—'], ['Max', s.max ?? '—'], ['Length', s.minLength === null ? undefined : `${s.minLength} – ${s.maxLength} (mean ${s.meanLength?.toFixed(1)})`]])];
    if (s.top?.length) {
      const max = s.top[0].count;
      parts.push(card('Most common values', h('div', 'avro-bars', ...s.top.map((t) => {
        const b = h('button', 'avro-bar', h('span', 'avro-bar-fill'), el('span', 'avro-bar-label', t.value || '(empty)'), el('span', 'avro-bar-count', `${fmt(t.count)} · ${pct(t.count)}`));
        (b.firstChild as HTMLElement).style.width = `${(t.count / max) * 100}%`;
        b.title = `Filter rows where ${info.name} = ${t.value}`;
        b.addEventListener('click', () => this.filterOnValue({ i: -1, c: this.info.columns.map((_, k) => (k === c ? t.value : null)) }, c));
        return b;
      }))));
    }
    if (s.histogram?.length) {
      const max = Math.max(...s.histogram.map((b) => b.count));
      parts.push(card('Distribution (sample)', h('div', 'avro-hist', ...s.histogram.map((b) => {
        const bar = el('div', 'avro-hist-bar');
        bar.style.height = `${Math.max(2, (b.count / max) * 100)}%`;
        bar.title = `${fmtNum(b.lo, info.kind)} – ${fmtNum(b.hi, info.kind)}: ${fmt(b.count)}`;
        return bar;
      })), h('div', 'avro-hist-axis muted small', el('span', '', fmtNum(s.histogram[0].lo, info.kind)), el('span', '', fmtNum(s.histogram[s.histogram.length - 1].hi, info.kind)))));
    }
    this.side.replaceChildren(...parts);
  }

  // ---- Schema tab -------------------------------------------------------------------------------

  buildSchema(): HTMLElement {
    const t = el('table', 'grid-table avro-fields');
    t.append(h('tr', '', ...['#', 'Field', 'Type', 'Null', 'Default', 'Doc'].map((x) => el('th', '', x))));
    this.info.columns.forEach((c, i) => t.append(h('tr', '', el('td', 'muted', String(i + 1)), h('td', 'mono', c.name, c.aliases?.length ? el('span', 'muted small', `  aka ${c.aliases.join(', ')}`) : ''), el('td', `mono avro-type k-${c.kind}`, c.type),
      el('td', '', c.nullable ? 'yes' : ''), el('td', 'mono muted', c.default ?? ''), el('td', 'muted', c.doc ?? ''))));
    const copySchema = toolButton('Copy', 'Copy the schema JSON', () => void navigator.clipboard.writeText(this.info.schemaJson).then(() => this.toast('Schema copied')), 'small');
    const openSchema = toolButton('Open in editor', 'Open the schema in an editor tab', () => void call('openText', { content: this.info.schemaJson, language: 'json', title: this.info.fileName.replace(/\.avro$/i, '.avsc') }), 'small');

    const out = el('pre', 'avro-sql mono');
    const table = el('input', 'avro-table-name');
    table.value = this.info.fileName.replace(/\.avro$/i, '').replace(/[^\w]+/g, '_');
    table.title = 'Table name';
    let dialect: SqlDialect = this.saved.dialect ?? 'postgres';
    const render = async () => {
      try { out.textContent = await call('sql', { dialect, table: table.value || 'avro_table' }); } catch (e) { out.textContent = (e as Error).message; }
    };
    const seg = segmented<SqlDialect>([['postgres', 'PostgreSQL'], ['duckdb', 'DuckDB'], ['bigquery', 'BigQuery'], ['spark', 'Spark SQL'], ['snowflake', 'Snowflake']], dialect, (d) => { dialect = d; this.save({ dialect: d }); void render(); });
    table.addEventListener('input', () => void render());
    void render();
    const sqlCard = cardWith('CREATE TABLE', [toolButton('Copy', 'Copy the SQL', () => void navigator.clipboard.writeText(out.textContent ?? '').then(() => this.toast('SQL copied')), 'small'),
      toolButton('Open in editor', 'Open the SQL in an editor tab', () => void call('openText', { content: out.textContent ?? '', language: 'sql', title: `${table.value || 'table'}.sql` }), 'small')],
      h('div', 'toolbar-row', seg, el('span', 'muted', 'Table'), table), out);
    return h('div', 'view avro-schema',
      card(`Fields (${this.info.columns.length})${this.info.recordSchema ? '' : ' — values are not records, shown as one column'}`, t),
      h('div', 'columns', sqlCard, cardWith('Schema JSON', [copySchema, openSchema], el('pre', 'avro-schema-json mono', this.info.schemaJson))));
  }

  // ---- Metadata tab -------------------------------------------------------------------------------

  buildMeta(): HTMLElement {
    const i = this.info;
    const metaRows = Object.entries(i.meta).map(([k, v]) => {
      let node: Node = el('span', 'mono selectable', v);
      if (/^[[{]/.test(v.trim())) { try { node = el('pre', 'avro-value json', JSON.stringify(JSON.parse(v), null, 2)); } catch { /* not JSON */ } }
      return [k, node] as [string, Node];
    });
    return h('div', 'view avro-meta',
      statCards([['Rows', i.rowCount], ['Columns', i.columns.length], ['Blocks', i.blocks], ['Codec', i.codec], ['File size', formatBytes(i.size)],
        ['Rows / block', i.blocks ? Math.round(i.rowCount / i.blocks) : 0], ['Block size', i.blocks ? formatBytes(i.size / i.blocks) : '—']]),
      card('Container', kvTable([['File', i.fileName], ['Codec', i.codec], ['Sync marker', h('span', 'mono selectable', i.sync)], ['Reading', i.ranged ? 'In byte ranges from disk (only the blocks on screen are decoded)' : 'Whole file in memory']])),
      card(`Header metadata (${metaRows.length})`, metaRows.length ? kvTable(metaRows) : el('div', 'muted', 'Only avro.schema and avro.codec.')));
  }

  onKey(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    if (this.tab !== 'data') return;
    const t = e.target as HTMLElement;
    const inInput = /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
    if (e.key === '/' && !inInput) { e.preventDefault(); this.search.input.focus(); this.search.input.select(); }
    else if (mod && e.key.toLowerCase() === 'g') { e.preventDefault(); const j = this.root.querySelector<HTMLInputElement>('.avro-jump'); j?.focus(); j?.select(); }
    else if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); this.search.input.focus(); this.search.input.select(); }
    else if (e.key === 'Escape' && this.busy) void call('cancel');
  }
}

/** An example filter built from the file's own columns, for the placeholder. */
function exampleFilter(cols: ColumnInfo[]): string {
  const q = (n: string) => (/^[A-Za-z_][\w.$]*$/.test(n) ? n : `\`${n}\``);
  const num = cols.find((c) => ['number', 'bigint', 'decimal'].includes(c.kind));
  const text = cols.find((c) => ['string', 'enum'].includes(c.kind));
  const parts = [num && `${q(num.name)} > 10`, text && (text.kind === 'enum' ? `${q(text.name)} = …` : `${q(text.name)} contains "…"`)].filter(Boolean);
  return parts.length ? parts.join(' and ') : `${q(cols[0]?.name ?? 'column')} is not null`;
}

function defaultWidth(c: ColumnInfo): number {
  const byKind: Record<string, number> = { number: 110, bigint: 170, decimal: 120, boolean: 80, date: 110, time: 110, timestamp: 230, uuid: 300, enum: 110, nested: 280, bytes: 200, duration: 140 };
  return Math.max(byKind[c.kind] ?? 180, Math.min(320, Math.max(c.name.length, c.type.length) * 7.5 + 36));
}

function fmtNum(n: number, kind: string): string {
  if (!Number.isFinite(n)) return String(n);
  if (kind === 'date') return new Date(Math.round(n) * 86_400_000).toISOString().slice(0, 10);
  return Math.abs(n) >= 1e15 || Number.isInteger(n) ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

void new App().start();
