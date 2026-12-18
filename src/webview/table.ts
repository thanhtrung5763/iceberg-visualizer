// Virtualised table: rows are fetched in blocks from a source; only visible rows exist in the DOM.
// Sticky header with sort indicators and resizable columns, zebra rows, hover actions pinned to the
// right edge, a placeholder (loading / empty / error) and full keyboard support.

export interface Column<T> {
  key: string;
  label: string;
  width: number;
  num?: boolean;
  sortable?: boolean;
  title?: string;
  /** Small second line in the header (e.g. the column's type). */
  sub?: string;
  /** Extra class on the cells of this column. */
  cls?: string;
  render(row: T): string | Node;
  /** Text for the hover title (defaults to the rendered text). */
  tip?(row: T): string;
  /** Share of the free width this column takes (or gives up) so the columns fill the table. */
  grow?: number;
  /** Narrowest a growing column shrinks to (default 120). */
  min?: number;
  /** `grow` to restore when the user resets the width (when `grow` is 0 because of a saved width). */
  resetGrow?: number;
}
export interface TableSource<T> { total: number; fetch(offset: number, limit: number): Promise<T[]> }
export interface RowAction { icon: string; title: string; run(): void }
export interface TableHooks<T> {
  onSelect?(row: T, index: number): void;
  onActivate?(row: T, index: number): void;
  onSort?(key: string): void;
  onContext?(row: T, index: number, x: number, y: number): void;
  onError?(e: Error): void;
  /** A column was resized by dragging its header edge. */
  onResize?(key: string, width: number): void;
  /** Buttons shown at the right edge of a row on hover and on the selected row. */
  actions?(row: T): RowAction[];
  /** Right-click (or keyboard menu) on a column header. */
  onHeaderContext?(key: string, x: number, y: number): void;
  /** A cell was pressed (column key of the cell under the pointer). */
  onCell?(row: T, index: number, key: string, e: MouseEvent): void;
  /** Keys the table does not handle itself; return true when handled. */
  onKey?(e: KeyboardEvent, row: T | undefined, index: number): boolean | void;
}

const ROW_H = 26, HEAD_H = 30, OVERSCAN = 8, BLOCK = 200;
/** Browsers cap element heights (~33M px in Chrome); taller tables map their scroll range onto this. */
const MAX_BODY_H = 8_000_000;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export class VirtualTable<T> {
  readonly root = el('div', 'vtable');
  private scroller = el('div', 'vtable-scroll');
  private header = el('div', 'vtable-head');
  private body = el('div', 'vtable-body');
  private empty = el('div', 'vtable-empty');
  private source: TableSource<T> | null = null;
  private blocks = new Map<number, T[]>();
  private loading = new Set<number>();
  private generation = 0;
  private frame = 0;
  private sort: { key: string; dir: 'asc' | 'desc' } | null = null;
  private defaults: number[];
  /** Widths before fitting: the column's own or the one the user dragged to. */
  private base: number[];
  selected = -1;

  constructor(private columns: Column<T>[], private hooks: TableHooks<T> = {}, defaults?: number[]) {
    this.columns = columns.map((c) => ({ ...c }));
    this.defaults = defaults ?? columns.map((c) => c.width);
    this.base = columns.map((c) => c.width);
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'grid');
    this.scroller.append(this.header, this.body);
    this.root.append(this.scroller, this.empty);
    this.empty.hidden = true;
    this.scroller.addEventListener('scroll', () => { this.schedule(); this.edges(); });
    new ResizeObserver(() => { if (this.fit()) { this.renderHeader(); } this.schedule(); this.edges(); }).observe(this.scroller);
    this.scroller.addEventListener('keydown', (e) => this.onKey(e));
    this.body.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('.vact')) return;
      const i = this.hitRow(e);
      if (i < 0) return;
      this.setSelected(i);
      const cell = (e.target as HTMLElement).closest('.vcell');
      const rowEl = cell?.parentElement;
      const r = this.row(i);
      if (cell && rowEl && r && this.hooks.onCell) {
        const c = this.columns[Array.prototype.indexOf.call(rowEl.children, cell)];
        if (c) this.hooks.onCell(r, i, c.key, e);
      }
      if (e.detail === 2 && r) this.hooks.onActivate?.(r, i);
    });
    this.body.addEventListener('contextmenu', (e) => {
      const i = this.hitRow(e);
      const r = i >= 0 ? this.row(i) : undefined;
      if (r && this.hooks.onContext) { e.preventDefault(); this.setSelected(i); this.hooks.onContext(r, i, e.clientX, e.clientY); }
    });
    this.renderHeader();
  }

  setSource(source: TableSource<T>, opts: { keepPosition?: boolean; emptyText?: string | Node } = {}) {
    this.source = source;
    this.generation++;
    this.blocks.clear();
    this.loading.clear();
    if (!opts.keepPosition) { this.scroller.scrollTop = 0; this.selected = -1; }
    else if (this.selected >= source.total) this.selected = source.total - 1;
    const e = opts.emptyText ?? 'No rows';
    this.empty.replaceChildren(typeof e === 'string' ? el('div', 'muted', e) : e);
    this.empty.hidden = source.total !== 0;
    this.root.classList.toggle('is-empty', source.total === 0);
    this.schedule();
  }

  /** Covers the rows with `node` (loading, error); null removes it. */
  setPlaceholder(node: Node | null) {
    this.root.classList.toggle('is-placeholder', !!node);
    if (node) { this.empty.replaceChildren(node); this.empty.hidden = false; this.body.replaceChildren(); this.body.style.height = '0'; }
    else this.empty.hidden = (this.source?.total ?? 0) !== 0;
  }

  setSort(sort: { key: string; dir: 'asc' | 'desc' } | null) { this.sort = sort; this.renderHeader(); }

  get total() { return this.source?.total ?? 0; }

  row(i: number): T | undefined { return this.blocks.get(Math.floor(i / BLOCK))?.[i % BLOCK]; }

  /** Rows loaded so far (for scale hints such as size bars). */
  loadedRows(): T[] { return [...this.blocks.values()].flat(); }

  focus() { this.scroller.focus({ preventScroll: true }); }

  /** Re-renders the visible rows (e.g. after a scale used by a renderer changed). */
  refresh() { this.schedule(); }

  /** Replaces the columns (e.g. to show or hide some); keeps sort and rows. */
  setColumns(columns: Column<T>[], defaults?: number[]) {
    this.columns = columns.map((c) => ({ ...c }));
    this.defaults = defaults ?? columns.map((c) => c.width);
    this.base = columns.map((c) => c.width);
    this.fit();
    this.renderHeader();
    this.body.replaceChildren();
    this.schedule();
    this.edges();
  }

  /**
   * Growing columns take the free width, or give it up down to their minimum, so the columns fill the
   * visible width when they can. Returns whether any width changed.
   */
  private fit(): boolean {
    const avail = this.scroller.clientWidth;
    const grow = this.columns.map((c) => c.grow ?? 0);
    const totalGrow = grow.reduce((a, b) => a + b, 0);
    let changed = false;
    const set = (i: number, w: number) => { w = Math.round(w); if (this.columns[i].width !== w) { this.columns[i].width = w; changed = true; } };
    if (!avail || !totalGrow) { this.base.forEach((w, i) => set(i, w)); return changed; }
    const fixed = this.base.reduce((a, w, i) => a + (grow[i] ? 0 : w), 0);
    let free = avail - fixed;
    // Share the room by grow weight, then give back what columns clamped at their minimum could not take.
    const active = new Set(grow.map((g, i) => (g ? i : -1)).filter((i) => i >= 0));
    const out = new Map<number, number>();
    for (let pass = 0; pass < 4 && active.size; pass++) {
      const weight = [...active].reduce((a, i) => a + grow[i], 0);
      let clamped = false;
      for (const i of [...active]) {
        const w = (free * grow[i]) / weight;
        const min = this.columns[i].min ?? 120;
        if (w < min) { out.set(i, min); free -= min; active.delete(i); clamped = true; }
      }
      if (!clamped) { for (const i of active) out.set(i, (free * grow[i]) / weight); break; }
    }
    this.base.forEach((w, i) => set(i, grow[i] ? out.get(i) ?? w : w));
    return changed;
  }

  /** Marks the edges with more columns to scroll to. */
  private edges() {
    const sc = this.scroller;
    this.root.classList.toggle('more-right', sc.scrollLeft + sc.clientWidth < sc.scrollWidth - 1);
    this.root.classList.toggle('more-left', sc.scrollLeft > 1);
  }

  private renderHeader() {
    const width = this.columns.reduce((a, c) => a + c.width, 0);
    this.header.style.width = this.body.style.width = `${width}px`;
    this.header.setAttribute('role', 'row');
    this.header.replaceChildren(...this.columns.map((c, i) => {
      const sorted = this.sort?.key === c.key;
      const h = el('div', `vcell head${c.num ? ' num' : ''}${c.sortable ? ' sortable' : ''}${sorted ? ' sorted' : ''}${c.cls ? ` ${c.cls}` : ''}`);
      h.setAttribute('role', 'columnheader');
      if (c.sortable) h.setAttribute('aria-sort', sorted ? (this.sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      h.style.width = `${c.width}px`;
      if (c.sub) h.append(h2('span', 'head-stack', el('span', 'head-name', c.label), el('span', 'head-sub', c.sub)));
      else h.append(el('span', 'head-name', c.label));
      if (this.hooks.onHeaderContext) h.addEventListener('contextmenu', (e) => { e.preventDefault(); this.hooks.onHeaderContext!(c.key, e.clientX, e.clientY); });
      if (c.sortable) h.append(el('span', 'head-sort', sorted ? (this.sort!.dir === 'asc' ? '▲' : '▼') : '▲'));
      h.title = c.title ?? (c.sortable ? `${c.label}: click to sort` : c.label);
      if (c.sortable) h.addEventListener('click', (e) => { if (!(e.target as HTMLElement).classList.contains('resize')) this.hooks.onSort?.(c.key); });
      const grip = el('div', 'resize');
      grip.title = 'Drag to resize, double-click to reset';
      grip.addEventListener('mousedown', (e) => {
        e.preventDefault(); e.stopPropagation();
        const x0 = e.clientX, w0 = c.width;
        grip.classList.add('active');
        const move = (ev: MouseEvent) => { this.columns[i].width = Math.max(40, w0 + ev.clientX - x0); this.applyWidths(); };
        const up = () => {
          removeEventListener('mousemove', move); removeEventListener('mouseup', up);
          this.base[i] = this.columns[i].width;
          this.columns[i].grow = 0;
          this.fit();
          this.renderHeader(); this.schedule(); this.edges(); this.hooks.onResize?.(c.key, this.columns[i].width);
        };
        addEventListener('mousemove', move);
        addEventListener('mouseup', up);
      });
      grip.addEventListener('click', (e) => e.stopPropagation());
      grip.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.base[i] = this.defaults[i];
        this.columns[i].grow = this.columns[i].resetGrow ?? this.columns[i].grow;
        this.fit();
        this.renderHeader(); this.schedule(); this.edges(); this.hooks.onResize?.(c.key, -1);
      });
      h.append(grip);
      return h;
    }));
  }

  /** Called by the owner after the table is attached, so growing columns fit at once. */
  layout() { if (this.fit()) this.renderHeader(); this.schedule(); this.edges(); }

  /** Cheap width update while dragging a column edge. */
  private applyWidths() {
    const width = this.columns.reduce((a, c) => a + c.width, 0);
    this.header.style.width = this.body.style.width = `${width}px`;
    this.columns.forEach((c, i) => { (this.header.children[i] as HTMLElement).style.width = `${c.width}px`; });
    for (const r of this.body.children) this.columns.forEach((c, i) => { const cell = r.children[i] as HTMLElement | undefined; if (cell) cell.style.width = `${c.width}px`; });
  }

  schedule() { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); }); }

  /** Visible height, body height and how many virtual pixels one scrolled pixel covers. */
  private metrics() {
    const vh = Math.max(0, this.scroller.clientHeight - HEAD_H);
    const fullH = this.total * ROW_H;
    const bodyH = Math.min(fullH, MAX_BODY_H);
    const ratio = bodyH < fullH && bodyH > vh ? (fullH - vh) / (bodyH - vh) : 1;
    return { vh, bodyH, ratio };
  }

  /** Body-coordinate y of row i at the current scroll position. */
  private rowY(i: number, ratio: number) {
    const s = this.scroller.scrollTop;
    return s - (s * ratio - i * ROW_H);
  }

  private render() {
    const src = this.source;
    if (!src || this.root.classList.contains('is-placeholder')) return;
    const { vh, bodyH, ratio } = this.metrics();
    this.body.style.height = `${bodyH}px`;
    const top = this.scroller.scrollTop * ratio;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(src.total, Math.ceil((top + vh) / ROW_H) + OVERSCAN);
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const r = el('div', `vrow${i % 2 ? ' odd' : ''}${i === this.selected ? ' selected' : ''}`);
      r.style.transform = `translateY(${this.rowY(i, ratio)}px)`;
      r.dataset.row = String(i);
      r.setAttribute('role', 'row');
      r.setAttribute('aria-rowindex', String(i + 2));
      if (i === this.selected) r.setAttribute('aria-selected', 'true');
      const data = this.row(i);
      if (!data) this.ensure(Math.floor(i / BLOCK));
      for (const c of this.columns) {
        const cell = el('div', `vcell${c.num ? ' num' : ''}${c.cls ? ` ${c.cls}` : ''}`);
        cell.setAttribute('role', 'gridcell');
        cell.style.width = `${c.width}px`;
        if (data) {
          const v = c.render(data);
          if (typeof v === 'string') cell.textContent = v; else cell.append(v);
          const tip = c.tip?.(data) ?? (typeof v === 'string' && v.length > 24 ? v : '');
          if (tip) cell.title = tip;
        } else cell.classList.add('loading');
        r.append(cell);
      }
      const acts = data ? this.hooks.actions?.(data) : undefined;
      if (acts?.length) {
        const bar = el('div', 'vacts');
        for (const a of acts) {
          const b = el('button', 'vact', a.icon);
          b.title = a.title;
          b.tabIndex = -1;
          b.addEventListener('mousedown', (e) => e.stopPropagation());
          b.addEventListener('click', (e) => { e.stopPropagation(); a.run(); });
          bar.append(b);
        }
        r.append(h('div', 'vacts-pin', bar));
      }
      frag.append(r);
    }
    this.body.replaceChildren(frag);
  }

  private ensure(b: number) {
    if (this.blocks.has(b) || this.loading.has(b) || !this.source) return;
    const gen = this.generation;
    this.loading.add(b);
    this.source.fetch(b * BLOCK, BLOCK).then(
      (rows) => {
        if (gen !== this.generation) return;
        this.loading.delete(b);
        this.blocks.set(b, rows);
        this.schedule();
        if (this.selected >= b * BLOCK && this.selected < (b + 1) * BLOCK) { const r = this.row(this.selected); if (r) this.hooks.onSelect?.(r, this.selected); }
      },
      (e: Error) => { if (gen === this.generation) { this.loading.delete(b); this.hooks.onError?.(e); } },
    );
  }

  private hitRow(e: MouseEvent) {
    const r = (e.target as HTMLElement).closest('.vrow') as HTMLElement | null;
    return r?.dataset.row ? Number(r.dataset.row) : -1;
  }

  setSelected(i: number, scroll = false) {
    if (!this.total) return;
    i = Math.max(0, Math.min(this.total - 1, i));
    this.selected = i;
    if (scroll) {
      const { vh, ratio } = this.metrics();
      const y = i * ROW_H, top = this.scroller.scrollTop * ratio;
      if (y < top) this.scroller.scrollTop = y / ratio;
      else if (y + ROW_H > top + vh) this.scroller.scrollTop = (y + ROW_H - vh) / ratio;
    }
    this.schedule();
    const r = this.row(i);
    if (r) this.hooks.onSelect?.(r, i);
    else this.ensure(Math.floor(i / BLOCK));
  }

  private onKey(e: KeyboardEvent) {
    const page = Math.max(1, Math.floor((this.scroller.clientHeight - HEAD_H) / ROW_H) - 1);
    const map: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
    if (e.key in map) { this.setSelected((this.selected < 0 ? -1 : this.selected) + map[e.key], true); e.preventDefault(); }
    else if (e.key === 'Home') { this.setSelected(0, true); e.preventDefault(); }
    else if (e.key === 'End') { this.setSelected(this.total - 1, true); e.preventDefault(); }
    else if (e.key === 'Enter') { const r = this.row(this.selected); if (r) this.hooks.onActivate?.(r, this.selected); }
    else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const r = this.row(this.selected);
      const rowEl = this.body.querySelector<HTMLElement>(`.vrow[data-row="${this.selected}"]`);
      if (r && rowEl && this.hooks.onContext) { e.preventDefault(); const b = rowEl.getBoundingClientRect(); const s = this.scroller.getBoundingClientRect(); this.hooks.onContext(r, this.selected, s.left + 40, b.bottom); }
    } else if (this.hooks.onKey?.(e, this.row(this.selected), this.selected)) e.preventDefault();
  }
}

function h(tag: 'div', cls: string, ...kids: Node[]) { const e = el(tag, cls); e.append(...kids); return e; }
function h2(tag: 'span', cls: string, ...kids: Node[]) { const e = el(tag, cls); e.append(...kids); return e; }
