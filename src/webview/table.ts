// Virtualised table: rows are fetched in blocks from a source; only visible rows exist in the DOM.

export interface Column<T> {
  key: string;
  label: string;
  width: number;
  num?: boolean;
  sortable?: boolean;
  title?: string;
  render(row: T): string | Node;
  /** Text for the hover title (defaults to the rendered text). */
  tip?(row: T): string;
}
export interface TableSource<T> { total: number; fetch(offset: number, limit: number): Promise<T[]> }
export interface TableHooks<T> {
  onSelect?(row: T, index: number): void;
  onActivate?(row: T, index: number): void;
  onSort?(key: string): void;
  onContext?(row: T, index: number, x: number, y: number): void;
  onError?(e: Error): void;
}

const ROW_H = 24, HEAD_H = 28, OVERSCAN = 8, BLOCK = 200;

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
  selected = -1;

  constructor(private columns: Column<T>[], private hooks: TableHooks<T> = {}) {
    this.scroller.tabIndex = 0;
    this.scroller.append(this.header, this.body);
    this.root.append(this.scroller, this.empty);
    this.scroller.addEventListener('scroll', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.scroller);
    this.scroller.addEventListener('keydown', (e) => this.onKey(e));
    this.body.addEventListener('mousedown', (e) => {
      const i = this.hitRow(e);
      if (i < 0) return;
      this.setSelected(i);
      if (e.detail === 2) { const r = this.row(i); if (r) this.hooks.onActivate?.(r, i); }
    });
    this.body.addEventListener('contextmenu', (e) => {
      const i = this.hitRow(e);
      const r = i >= 0 ? this.row(i) : undefined;
      if (r && this.hooks.onContext) { e.preventDefault(); this.setSelected(i); this.hooks.onContext(r, i, e.clientX, e.clientY); }
    });
    this.renderHeader();
  }

  setSource(source: TableSource<T>, opts: { keepPosition?: boolean; emptyText?: string } = {}) {
    this.source = source;
    this.generation++;
    this.blocks.clear();
    this.loading.clear();
    if (!opts.keepPosition) { this.scroller.scrollTop = 0; this.selected = -1; }
    else if (this.selected >= source.total) this.selected = source.total - 1;
    this.empty.textContent = opts.emptyText ?? 'No rows';
    this.empty.hidden = source.total !== 0;
    this.schedule();
  }

  setSort(sort: { key: string; dir: 'asc' | 'desc' } | null) { this.sort = sort; this.renderHeader(); }

  get total() { return this.source?.total ?? 0; }

  row(i: number): T | undefined { return this.blocks.get(Math.floor(i / BLOCK))?.[i % BLOCK]; }

  focus() { this.scroller.focus({ preventScroll: true }); }

  private renderHeader() {
    const width = this.columns.reduce((a, c) => a + c.width, 0);
    this.header.style.width = this.body.style.width = `${width}px`;
    this.header.replaceChildren(...this.columns.map((c, i) => {
      const h = el('div', `vcell head${c.num ? ' num' : ''}${c.sortable ? ' sortable' : ''}`);
      h.style.width = `${c.width}px`;
      h.append(el('span', 'head-name', c.label));
      if (this.sort?.key === c.key) h.append(el('span', 'head-sort', this.sort.dir === 'asc' ? '▲' : '▼'));
      h.title = c.title ?? (c.sortable ? `${c.label}: click to sort` : c.label);
      if (c.sortable) h.addEventListener('click', (e) => { if (!(e.target as HTMLElement).classList.contains('resize')) this.hooks.onSort?.(c.key); });
      const grip = el('div', 'resize');
      grip.addEventListener('mousedown', (e) => {
        e.preventDefault(); e.stopPropagation();
        const x0 = e.clientX, w0 = c.width;
        const move = (ev: MouseEvent) => { this.columns[i].width = Math.max(40, w0 + ev.clientX - x0); this.renderHeader(); this.schedule(); };
        const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
        addEventListener('mousemove', move);
        addEventListener('mouseup', up);
      });
      h.append(grip);
      return h;
    }));
  }

  schedule() { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); }); }

  private render() {
    const src = this.source;
    if (!src) return;
    const vh = Math.max(0, this.scroller.clientHeight - HEAD_H);
    this.body.style.height = `${src.total * ROW_H}px`;
    const top = this.scroller.scrollTop;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(src.total, Math.ceil((top + vh) / ROW_H) + OVERSCAN);
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const r = el('div', `vrow${i === this.selected ? ' selected' : ''}`);
      r.style.transform = `translateY(${i * ROW_H}px)`;
      r.dataset.row = String(i);
      const data = this.row(i);
      if (!data) this.ensure(Math.floor(i / BLOCK));
      for (const c of this.columns) {
        const cell = el('div', `vcell${c.num ? ' num' : ''}`);
        cell.style.width = `${c.width}px`;
        if (data) {
          const v = c.render(data);
          if (typeof v === 'string') cell.textContent = v; else cell.append(v);
          const tip = c.tip?.(data) ?? (typeof v === 'string' && v.length > 24 ? v : '');
          if (tip) cell.title = tip;
        } else cell.classList.add('loading');
        r.append(cell);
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
      const vh = this.scroller.clientHeight - HEAD_H, y = i * ROW_H, top = this.scroller.scrollTop;
      if (y < top) this.scroller.scrollTop = y;
      else if (y + ROW_H > top + vh) this.scroller.scrollTop = y + ROW_H - vh;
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
  }
}
