// Node-link graph view (like JSON Crack): cards laid out left to right on a pannable, zoomable canvas. Each
// card has a header (kind icon, title, badge) and `key: value` rows; a row that links to a child card sends
// a curved edge from its right end to the child. Cards collapse and expand, children can load lazily, and
// there is search, keyboard navigation, a minimap and SVG export.
//
// Rendering: HTML cards absolutely positioned in one container transformed with translate/scale, edges in an
// SVG under them in the same space. Layout (layout.ts) runs only when the structure or collapse state
// changes; panning and zooming only change the transform. Cards outside the viewport are not in the DOM, and
// below LOD_ZOOM cards are drawn without their rows.
import {
  CHAR_W, displayValue, HEADER_H, headerAnchorY, layoutTree, measureNode, PAD_X, ROW_H, rowAnchorY,
  uiTextWidth, visibleChildren, type Size, type TreeLayout,
} from './layout';

export type Scalar = string | number | boolean | null;
export interface GRow {
  key: string;
  value?: Scalar;
  /** Text shown instead of value. */
  display?: string;
  /** Child node id this row links to. */
  child?: string;
  /** Value styling. */
  kind?: 'string' | 'number' | 'boolean' | 'null' | 'link' | 'muted';
  /** Hover text. */
  title?: string;
}
export interface GNode {
  id: string;
  title: string;
  /** Icon, accent colour and CSS class `ig-kind-<kind>` (metadata, snapshot, manifest-list, manifest, file, schema, spec, ref, object, array, more…). */
  kind: string;
  badge?: string;
  /** Accent colour (any CSS colour); overrides the kind's. */
  accent?: string;
  rows: GRow[];
  /** Ordered child ids. Rows with `child` point at some of these; the others get edges from the header. */
  children: string[];
  /** Children exist but are not loaded yet. */
  lazy?: boolean;
  collapsed?: boolean;
  dim?: boolean;
  /** Free data for the caller. */
  data?: unknown;
}
export interface GraphOpts {
  /** Click on a card (row = the clicked row, if any) or keyboard selection. */
  onSelect?(node: GNode, row: GRow | null): void;
  /** Double-click or Enter. */
  onActivate?(node: GNode): void;
  /** Loads a lazy node's children; returned nodes are added, and ids not referenced by another returned node are appended to node.children. */
  loadChildren?(node: GNode): Promise<GNode[]>;
  onContextMenu?(node: GNode, x: number, y: number): void;
  /** Show the minimap (default true). */
  minimap?: boolean;
  /** Accessible label of the canvas. */
  label?: string;
}
/** Pan and zoom: screen = world × k + (x, y). */
export interface GraphViewState { x: number; y: number; k: number }

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 2.5;
/** Below this zoom cards are drawn without rows. */
export const LOD_ZOOM = 0.4;
const CULL_MARGIN = 300; // screen px kept around the viewport
const FIT_PAD = 40;

const ICONS: Record<string, string> = {
  metadata: 'M', snapshot: 'S', 'manifest-list': 'L', manifest: 'F', file: 'D', 'delete-file': 'X', schema: 'T',
  spec: 'P', 'sort-order': 'O', ref: 'R', branch: 'B', tag: 'G', object: '{}', array: '[]', more: '…',
};
/** One or two characters shown in a card's icon. */
export function kindIcon(kind: string): string {
  return ICONS[kind] ?? (kind.charAt(0).toUpperCase() || '?');
}
const kindClass = (kind: string) => 'ig-kind-' + kind.toLowerCase().replace(/[^a-z0-9-]/g, '-');

interface Match { id: string; title: boolean; rows: number[] }
interface Card { el: HTMLElement; lite: boolean }
const EMPTY: TreeLayout = { pos: new Map(), width: 0, height: 0, order: [], parent: new Map(), kids: new Map(), depth: new Map() };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: Element, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export class GraphView {
  private readonly host: HTMLElement;
  private readonly o: GraphOpts;
  private readonly vp: HTMLDivElement;
  private readonly world: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly layer: HTMLDivElement;
  private readonly empty: HTMLDivElement;
  private readonly mini: HTMLCanvasElement | null;
  private readonly ro: ResizeObserver;

  private nodes = new Map<string, GNode>();
  private parentOf = new Map<string, string>();
  private root = '';
  /** Child ids hidden through their row's chevron. */
  private hidden = new Set<string>();
  private loading = new Map<string, Promise<void>>();
  private errors = new Map<string, string>();
  private sizes = new Map<string, Size>();
  private descCount = new Map<string, number>();
  private lay: TreeLayout = EMPTY;
  /** Row index each visible child's edge leaves from (-1: the header). */
  private port = new Map<string, number>();
  /** Right edge of each column (by depth): edges run straight to it, then curve. */
  private colRight: number[] = [];
  private cards = new Map<string, Card>();
  private attached = new Set<string>();
  private edges = new Map<string, SVGPathElement>();
  private sel: string | null = null;
  private selRow: number | null = null;
  private path = new Set<string>();
  private matches: Match[] = [];
  private matchAt = new Map<string, Match>();
  private cur = -1;
  private tx = 0;
  private ty = 0;
  private k = 1;
  private lite = false;
  private frame = 0;
  private anim = 0;
  private miniBase: HTMLCanvasElement | null = null;
  private miniMap = { s: 1, ox: 0, oy: 0 };
  private drag: { id: number; x: number; y: number; moved: boolean } | null = null;
  private suppressClick = false;
  private destroyed = false;

  constructor(host: HTMLElement, opts: GraphOpts = {}) {
    this.host = host;
    this.o = opts;
    host.classList.add('ig-graph');
    this.vp = el('div', 'ig-viewport', host);
    this.vp.tabIndex = 0;
    this.vp.setAttribute('role', 'application');
    this.vp.setAttribute('aria-label', opts.label ?? 'Graph. Arrow keys move the selection, Space expands or collapses, Enter opens, F fits.');
    this.world = el('div', 'ig-world', this.vp);
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.setAttribute('class', 'ig-edges');
    this.world.appendChild(this.svg);
    this.layer = el('div', 'ig-cards', this.world);
    this.empty = el('div', 'ig-empty', this.vp, 'Nothing to show');
    this.mini = opts.minimap === false ? null : el('canvas', 'ig-minimap', host);
    this.mini?.setAttribute('aria-hidden', 'true');

    this.vp.addEventListener('pointerdown', this.onPointerDown);
    this.vp.addEventListener('pointermove', this.onPointerMove);
    this.vp.addEventListener('pointerup', this.onPointerUp);
    this.vp.addEventListener('pointercancel', this.onPointerUp);
    this.vp.addEventListener('click', this.onClick);
    this.vp.addEventListener('dblclick', this.onDblClick);
    this.vp.addEventListener('contextmenu', this.onContextMenu);
    this.vp.addEventListener('wheel', this.onWheel, { passive: false });
    this.vp.addEventListener('keydown', this.onKey);
    this.mini?.addEventListener('pointerdown', this.onMiniDown);
    this.mini?.addEventListener('pointermove', this.onMiniMove);
    this.mini?.addEventListener('pointerup', this.onMiniUp);
    this.ro = new ResizeObserver(() => this.schedule(true));
    this.ro.observe(this.vp);
    this.apply();
  }

  // ---- data ----------------------------------------------------------------------------------------

  setData(nodes: GNode[], rootId: string, opts: { keepView?: boolean } = {}): void {
    this.nodes = new Map(nodes.map((n) => [n.id, n]));
    this.root = rootId;
    this.rebuildParents();
    this.sizes.clear();
    this.dropCards();
    this.loading.clear();
    this.errors.clear();
    if (!opts.keepView) {
      this.hidden.clear();
      this.sel = null;
      this.selRow = null;
      this.matches = [];
      this.matchAt.clear();
      this.cur = -1;
    } else {
      for (const h of [...this.hidden]) if (!this.nodes.has(h)) this.hidden.delete(h);
      if (this.sel && !this.nodes.has(this.sel)) { this.sel = null; this.selRow = null; }
      this.matches = this.matches.filter((m) => this.nodes.has(m.id));
      this.matchAt = new Map(this.matches.map((m) => [m.id, m]));
      this.cur = Math.min(this.cur, this.matches.length - 1);
    }
    this.updatePath();
    this.relayout();
    if (!opts.keepView) this.home();
  }

  addNodes(parentId: string, nodes: GNode[]): void {
    this.insert(parentId, nodes);
    this.dirty(parentId);
    this.relayout(parentId);
  }

  updateNode(id: string, patch: Partial<GNode>): void {
    const n = this.nodes.get(id);
    if (!n) return;
    Object.assign(n, patch, { id });
    if (patch.children) for (const c of n.children) if (!this.parentOf.has(c)) this.parentOf.set(c, id);
    this.dirty(id);
    this.relayout(id);
  }

  node(id: string): GNode | undefined { return this.nodes.get(id); }
  /** Visible node ids in display order (pre-order). */
  visibleIds(): string[] { return [...this.lay.order]; }
  /** Parent of a node (structural, whether or not it is visible). */
  parent(id: string): string | undefined { return this.parentOf.get(id); }

  // ---- expand / collapse ---------------------------------------------------------------------------

  expand(id: string): Promise<void> {
    const n = this.nodes.get(id);
    if (!n) return Promise.resolve();
    if (n.lazy && this.o.loadChildren) return this.load(n);
    let changed = !!n.collapsed;
    n.collapsed = false;
    for (const c of n.children) if (this.hidden.delete(c)) changed = true;
    if (changed) { this.dirty(id); this.relayout(id); }
    return Promise.resolve();
  }

  collapse(id: string): void {
    const n = this.nodes.get(id);
    if (!n || n.collapsed || (!n.children.length && !n.lazy)) return;
    n.collapsed = true;
    this.dirty(id);
    if (this.sel && this.sel !== id && this.isAncestor(id, this.sel)) this.setSelection(id, null);
    this.relayout(id);
  }

  toggle(id: string): Promise<void> {
    if (this.isOpen(id)) { this.collapse(id); return Promise.resolve(); }
    return this.expand(id);
  }

  /** Shows or hides the child that row `row` of `id` links to. */
  toggleRow(id: string, row: number): Promise<void> {
    const n = this.nodes.get(id);
    const child = n?.rows[row]?.child;
    if (!n || !child) return Promise.resolve();
    if (n.lazy) return this.expand(id);
    if (n.collapsed) {
      // Open just this row's child.
      n.collapsed = false;
      for (const c of n.children) if (c !== child) this.hidden.add(c);
      this.hidden.delete(child);
    } else if (this.hidden.has(child)) this.hidden.delete(child);
    else {
      this.hidden.add(child);
      if (this.sel && (this.sel === child || this.isAncestor(child, this.sel))) this.setSelection(id, row);
    }
    this.dirty(id);
    this.relayout(id);
    return Promise.resolve();
  }

  collapseAll(): void {
    for (const n of this.nodes.values()) if (n.children.length || n.lazy) n.collapsed = true;
    this.hidden.clear();
    this.dropCards();
    if (this.sel && this.sel !== this.root) this.setSelection(this.root, null);
    this.relayout(this.root);
  }

  /** Expands loaded nodes above `depth` (root = 0) and collapses the rest. Never loads lazy children. */
  expandToDepth(depth: number): Promise<void> {
    this.hidden.clear();
    const seen = new Set<string>();
    const walk = (id: string, d: number) => {
      const n = this.nodes.get(id);
      if (!n || seen.has(id)) return;
      seen.add(id);
      if (n.children.length || n.lazy) n.collapsed = d >= depth || !!n.lazy;
      for (const c of n.children) walk(c, d + 1);
    };
    walk(this.root, 0);
    this.dropCards();
    if (this.sel && !this.isVisibleAfter(this.sel)) this.setSelection(this.root, null);
    this.relayout(this.root);
    return Promise.resolve();
  }

  /** Expands ancestors as needed, then selects (default) and scrolls to the node (centred with `center`). */
  async reveal(id: string, opts: { select?: boolean; center?: boolean } = {}): Promise<void> {
    if (!this.nodes.has(id)) return;
    if (this.openAncestors(id)) this.relayout();
    if (opts.select ?? true) this.setSelection(id, null);
    if (opts.center) this.centerOn(id); else this.ensureVisible(id);
  }

  // ---- selection and search ------------------------------------------------------------------------

  select(id: string | null): void {
    this.setSelection(id && this.nodes.has(id) ? id : null, null);
  }
  selected(): string | null { return this.sel; }

  /** Highlights nodes whose title, keys or values contain `text` (case-insensitive); returns the count and pans to the first. */
  search(text: string): number {
    const q = text.trim().toLowerCase();
    const old = this.matches.map((m) => m.id);
    this.matches = [];
    this.cur = -1;
    if (q) {
      for (const id of this.fullOrder()) {
        const n = this.nodes.get(id)!;
        const rows: number[] = [];
        n.rows.forEach((r, i) => {
          if (r.key.toLowerCase().includes(q) || displayValue(r).toLowerCase().includes(q)
            || (r.value != null && String(r.value).toLowerCase().includes(q)) || (r.title ?? '').toLowerCase().includes(q)) rows.push(i);
        });
        const title = n.title.toLowerCase().includes(q) || (n.badge ?? '').toLowerCase().includes(q);
        if (title || rows.length) this.matches.push({ id, title, rows });
      }
    }
    this.matchAt = new Map(this.matches.map((m) => [m.id, m]));
    for (const id of old) this.decorate(id);
    if (this.matches.length) this.goMatch(0);
    else this.drawMiniBase();
    return this.matches.length;
  }
  nextMatch(): void { if (this.matches.length) this.goMatch((this.cur + 1) % this.matches.length); }
  prevMatch(): void { if (this.matches.length) this.goMatch((this.cur - 1 + this.matches.length) % this.matches.length); }
  /** Index of the current match (-1 when none) and the number of matches. */
  matchInfo(): { index: number; count: number } { return { index: this.cur, count: this.matches.length }; }

  // ---- view ----------------------------------------------------------------------------------------

  fit(): void {
    const { w, h } = this.vpSize();
    if (!this.lay.order.length || !w) return;
    const k = this.clampK(Math.min(1, (w - 2 * FIT_PAD) / this.lay.width, (h - 2 * FIT_PAD) / this.lay.height));
    this.animateTo((w - this.lay.width * k) / 2, (h - this.lay.height * k) / 2, k);
  }
  zoomBy(f: number): void {
    const { w, h } = this.vpSize();
    this.zoomAt(this.k * f, w / 2, h / 2, true);
  }
  resetZoom(): void {
    const { w, h } = this.vpSize();
    this.zoomAt(1, w / 2, h / 2, true);
  }
  view(): GraphViewState { return { x: this.tx, y: this.ty, k: this.k }; }
  setView(v: GraphViewState): void {
    this.stopAnim();
    this.tx = v.x; this.ty = v.y; this.k = this.clampK(v.k);
    this.apply();
  }
  /** Keyboard focus to the canvas. */
  focus(): void { this.vp.focus({ preventScroll: true }); }

  // ---- export --------------------------------------------------------------------------------------

  /** Standalone SVG of the visible graph, with colours and fonts resolved from the current theme. */
  exportSvg(): string {
    const L = this.lay;
    const pad = 24;
    const W = Math.ceil(L.width + 2 * pad), H = Math.ceil(L.height + 2 * pad);
    const probeHost = el('div', 'ig-probe', this.host);
    const color = (scope: Element, css: string) => {
      const s = el('span', '', scope);
      s.style.color = css;
      const c = getComputedStyle(s).color;
      s.remove();
      return c;
    };
    const styleCache = new Map<string, ReturnType<typeof readStyle>>();
    const readStyle = (n: GNode) => {
      const card = this.buildCard(n.id, false);
      probeHost.appendChild(card);
      const q = (sel: string) => card.querySelector(sel);
      const cs = (e: Element | null) => (e ? getComputedStyle(e) : null);
      const row = el('div', 'ig-row', card);
      const vals: Record<string, string> = {};
      for (const kind of ['string', 'number', 'boolean', 'null', 'link', 'muted']) vals[kind] = cs(el('span', `ig-val ig-v-${kind}`, row))!.color;
      const key = el('span', 'ig-key', row);
      const out = {
        bg: cs(card)!.backgroundColor,
        border: color(card, 'var(--ig-border)'),
        accent: color(card, 'var(--ig-accent)'),
        head: cs(q('.ig-head'))!.backgroundColor,
        title: cs(q('.ig-title'))!.color,
        iconFg: cs(q('.ig-icon'))!.color,
        badgeBg: color(card, 'var(--ig-badge-bg)'),
        badgeFg: color(card, 'var(--ig-badge-fg)'),
        key: cs(key)!.color,
        vals,
        uiFont: cs(q('.ig-title'))!.fontFamily,
        monoFont: cs(row)!.fontFamily,
      };
      card.remove();
      return out;
    };
    const bg = color(this.host, 'var(--ig-bg)');
    const edgeColor = color(this.host, 'var(--ig-edge)');
    const fitText = (s: string, maxW: number, w: (t: string) => number) => {
      if (w(s) <= maxW) return s;
      let t = s;
      while (t.length > 1 && w(t + '…') > maxW) t = t.slice(0, -1);
      return t + '…';
    };
    const mono = (t: string) => t.length * CHAR_W;
    const parts: string[] = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
    parts.push(`<rect width="${W}" height="${H}" fill="${bg}"/>`);
    parts.push(`<g fill="none" stroke="${edgeColor}" stroke-width="1.5">`);
    for (const id of L.order) {
      const d = this.edgePath(id);
      if (d) parts.push(`<path d="${d}" transform="translate(${pad} ${pad})"${this.nodes.get(id)!.dim ? ' opacity="0.5"' : ''}/>`);
    }
    parts.push('</g>');
    for (const id of L.order) {
      const n = this.nodes.get(id)!;
      const key = n.kind + '|' + (n.accent ?? '');
      let st = styleCache.get(key);
      if (!st) { st = readStyle(n); styleCache.set(key, st); }
      const p = L.pos.get(id)!;
      const sz = this.sizeOf(id);
      const x = p.x + pad, y = p.y + pad;
      parts.push(`<g${n.dim ? ' opacity="0.5"' : ''}>`);
      parts.push(`<rect x="${x}" y="${y}" width="${sz.w}" height="${sz.h}" rx="6" fill="${st.bg}" stroke="${st.border}"/>`);
      parts.push(`<path d="M${x},${y + HEADER_H}V${y + 6}a6,6 0 0 1 6,-6H${x + sz.w - 6}a6,6 0 0 1 6,6V${y + HEADER_H}Z" fill="${st.head}"/>`);
      if (n.rows.length) parts.push(`<line x1="${x}" x2="${x + sz.w}" y1="${y + HEADER_H + 0.5}" y2="${y + HEADER_H + 0.5}" stroke="${st.border}"/>`);
      const ix = x + PAD_X, iy = y + (HEADER_H - 16) / 2;
      parts.push(`<rect x="${ix}" y="${iy}" width="16" height="16" rx="3" fill="${st.accent}"/>`);
      parts.push(`<text x="${ix + 8}" y="${iy + 11.5}" text-anchor="middle" font-family="${esc(st.uiFont)}" font-size="9.5" font-weight="700" fill="${st.iconFg}">${esc(kindIcon(n.kind))}</text>`);
      let right = x + sz.w - PAD_X;
      const pill = this.countPill(id);
      const tags: string[] = [];
      for (const [text, cls] of [[pill, 'accent'], [n.badge ?? '', 'badge']] as const) {
        if (!text) continue;
        const bw = uiTextWidth(text, 10.5) + 12;
        right -= bw;
        const fill = cls === 'accent' ? st.accent : st.badgeBg;
        tags.push(`<rect x="${right}" y="${y + 7}" width="${bw}" height="16" rx="8" fill="${fill}"${cls === 'accent' ? ' fill-opacity="0.35"' : ''}/>`
          + `<text x="${right + bw / 2}" y="${y + 19}" text-anchor="middle" font-family="${esc(st.uiFont)}" font-size="10.5" fill="${cls === 'accent' ? st.title : st.badgeFg}">${esc(text)}</text>`);
        right -= 6;
      }
      const tx = ix + 22;
      const title = fitText(n.title, right - tx, (t) => uiTextWidth(t, 12, true));
      parts.push(`<text x="${tx}" y="${y + HEADER_H / 2 + 4}" font-family="${esc(st.uiFont)}" font-size="12" font-weight="600" fill="${st.title}">${esc(title)}</text>`);
      parts.push(...tags);
      n.rows.forEach((r, i) => {
        const by = y + HEADER_H + i * ROW_H + 14;
        const k = fitText(r.key, sz.w * 0.6, mono);
        const kx = x + PAD_X;
        const vx = kx + (k.length + 1) * CHAR_W + 8;
        const v = fitText(displayValue(r), x + sz.w - PAD_X - (r.child ? 14 : 0) - vx, mono);
        parts.push(`<text y="${by}" font-family="${esc(st.monoFont)}" font-size="12"><tspan x="${kx}" fill="${st.key}">${esc(k)}:</tspan>`
          + `<tspan x="${vx}" fill="${st.vals[r.kind ?? 'string'] ?? st.vals.string}">${esc(v)}</tspan></text>`);
      });
      const status = this.loading.has(id) ? 'Loading…' : this.errors.has(id) ? `⚠ ${this.errors.get(id)}` : '';
      if (status) {
        const by = y + HEADER_H + n.rows.length * ROW_H + 14;
        parts.push(`<text x="${x + PAD_X}" y="${by}" font-family="${esc(st.uiFont)}" font-size="12" fill="${st.vals.muted}">${esc(fitText(status, sz.w - 2 * PAD_X, (t) => uiTextWidth(t)))}</text>`);
      }
      parts.push('</g>');
    }
    parts.push('</svg>');
    probeHost.remove();
    return parts.join('');
  }

  destroy(): void {
    this.destroyed = true;
    this.ro.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.stopAnim();
    this.vp.remove();
    this.mini?.remove();
    this.host.classList.remove('ig-graph');
  }

  // ---- internals: structure ------------------------------------------------------------------------

  private rebuildParents(): void {
    this.parentOf.clear();
    for (const n of this.nodes.values()) for (const c of n.children) if (!this.parentOf.has(c) && c !== n.id) this.parentOf.set(c, n.id);
    this.parentOf.delete(this.root);
  }

  private insert(parentId: string, nodes: GNode[]): void {
    const parent = this.nodes.get(parentId);
    const referenced = new Set<string>();
    for (const n of nodes) for (const c of n.children) referenced.add(c);
    for (const n of nodes) {
      if (this.nodes.has(n.id)) this.dirty(n.id);
      this.nodes.set(n.id, n);
      for (const c of n.children) if (!this.parentOf.has(c)) this.parentOf.set(c, n.id);
      if (parent && !referenced.has(n.id) && !parent.children.includes(n.id)) parent.children.push(n.id);
    }
    if (parent) for (const c of parent.children) if (!this.parentOf.has(c)) this.parentOf.set(c, parentId);
  }

  private load(n: GNode): Promise<void> {
    const pending = this.loading.get(n.id);
    if (pending) return pending;
    this.errors.delete(n.id);
    const p = (async () => {
      try {
        const kids = await this.o.loadChildren!(n);
        if (this.destroyed || this.nodes.get(n.id) !== n) return;
        this.insert(n.id, kids);
        n.lazy = false;
        n.collapsed = false;
        for (const c of n.children) this.hidden.delete(c);
      } catch (e) {
        if (this.destroyed) return;
        this.errors.set(n.id, e instanceof Error ? e.message : String(e));
      } finally {
        this.loading.delete(n.id);
      }
      this.dirty(n.id);
      this.relayout(n.id);
    })();
    this.loading.set(n.id, p);
    this.dirty(n.id);
    this.relayout(n.id);
    return p;
  }

  private isOpen(id: string): boolean {
    const n = this.nodes.get(id);
    if (!n || n.collapsed || n.lazy) return false;
    return visibleChildren(this.nodes, id, this.hidden).length > 0;
  }

  private isAncestor(a: string, b: string): boolean {
    for (let p = this.parentOf.get(b); p !== undefined; p = this.parentOf.get(p)) if (p === a) return true;
    return false;
  }

  /** Whether `id` would be visible given the current collapse state (without a layout). */
  private isVisibleAfter(id: string): boolean {
    for (let c = id, p = this.parentOf.get(id); p !== undefined; c = p, p = this.parentOf.get(p)) {
      if (this.nodes.get(p)?.collapsed || this.hidden.has(c)) return false;
    }
    return true;
  }

  /** Uncollapses every ancestor of `id` and unhides the rows on the way; true when something changed. */
  private openAncestors(id: string): boolean {
    let changed = false;
    for (let c = id, p = this.parentOf.get(id); p !== undefined; c = p, p = this.parentOf.get(p)) {
      const n = this.nodes.get(p)!;
      if (n.collapsed) { n.collapsed = false; changed = true; this.dirty(p); }
      if (this.hidden.delete(c)) { changed = true; this.dirty(p); }
    }
    return changed;
  }

  /** Every loaded node reachable from the root, pre-order (search order). */
  private fullOrder(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const stack = [this.root];
    while (stack.length) {
      const id = stack.pop()!;
      const n = this.nodes.get(id);
      if (!n || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      const kids = [...n.children];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }

  private countPill(id: string): string {
    const n = this.nodes.get(id);
    if (!n || !n.collapsed || n.lazy || !n.children.length) return '';
    let c = this.descCount.get(id);
    if (c === undefined) {
      c = 0;
      const seen = new Set<string>([id]);
      const stack = [...n.children];
      while (stack.length) {
        const k = stack.pop()!;
        const kn = this.nodes.get(k);
        if (!kn || seen.has(k)) continue;
        seen.add(k);
        c++;
        stack.push(...kn.children);
      }
      this.descCount.set(id, c);
    }
    return `+${c}`;
  }

  private sizeOf(id: string): Size {
    let s = this.sizes.get(id);
    if (!s) {
      const n = this.nodes.get(id)!;
      const extra = this.loading.has(id) || this.errors.has(id) ? 1 : 0;
      s = measureNode(n, extra, this.countPill(id));
      this.sizes.set(id, s);
    }
    return s;
  }

  // ---- internals: layout and rendering -------------------------------------------------------------

  /** Forget a node's card and size so they are rebuilt. */
  private dirty(id: string): void {
    this.sizes.delete(id);
    const c = this.cards.get(id);
    if (c) { c.el.remove(); this.cards.delete(id); this.attached.delete(id); }
  }

  private dropCards(): void {
    this.cards.clear();
    this.attached.clear();
    this.layer.replaceChildren();
    this.sizes.clear();
  }

  /** Lays out the visible tree; with `anchor`, keeps that node where it is on screen. */
  private relayout(anchor?: string): void {
    const before = anchor ? this.lay.pos.get(anchor) : undefined;
    this.descCount.clear();
    const lay = layoutTree(this.nodes, this.root, { get: (id: string) => this.sizeOf(id) }, { hidden: this.hidden });
    this.lay = lay;
    this.colRight = [];
    for (const id of lay.order) {
      const d = lay.depth.get(id)!;
      this.colRight[d] = Math.max(this.colRight[d] ?? 0, lay.pos.get(id)!.x + this.sizeOf(id).w);
    }
    // Ports: which row each child's edge leaves from.
    this.port.clear();
    for (const id of lay.order) {
      const n = this.nodes.get(id)!;
      const kids = lay.kids.get(id)!;
      if (!kids.length) continue;
      const rowOf = new Map<string, number>();
      n.rows.forEach((r, i) => { if (r.child && !rowOf.has(r.child)) rowOf.set(r.child, i); });
      for (const c of kids) this.port.set(c, rowOf.get(c) ?? -1);
    }
    // Drop cards that are no longer visible; move the rest.
    for (const id of [...this.attached]) {
      if (!lay.pos.has(id)) { this.cards.get(id)?.el.remove(); this.attached.delete(id); } else this.place(id);
    }
    for (const id of [...this.cards.keys()]) if (!lay.pos.has(id)) this.cards.delete(id);
    this.drawEdges();
    this.svg.setAttribute('width', String(Math.max(1, lay.width)));
    this.svg.setAttribute('height', String(Math.max(1, lay.height)));
    this.empty.hidden = lay.order.length > 0;
    const after = anchor ? lay.pos.get(anchor) : undefined;
    if (before && after) {
      this.stopAnim();
      this.tx += (before.x - after.x) * this.k;
      this.ty += (before.y - after.y) * this.k;
    }
    this.drawMiniBase();
    this.apply();
    this.cull();
  }

  private edgePath(id: string): string | null {
    const p = this.lay.parent.get(id);
    if (p === undefined) return null;
    const a = this.lay.pos.get(p)!, b = this.lay.pos.get(id)!;
    const row = this.port.get(id) ?? -1;
    const x0 = a.x + this.sizeOf(p).w;
    const x1 = Math.max(x0, this.colRight[this.lay.depth.get(p)!] ?? x0);
    const y1 = a.y + (row >= 0 ? rowAnchorY(row) : headerAnchorY());
    const x2 = b.x, y2 = b.y + headerAnchorY();
    const dx = Math.max(16, (x2 - x1) / 2);
    return `M${x0},${y1}${x1 > x0 ? `H${x1}` : ''}C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
  }

  private drawEdges(): void {
    const keep = new Set<string>();
    for (const id of this.lay.order) {
      const d = this.edgePath(id);
      if (!d) continue;
      keep.add(id);
      let e = this.edges.get(id);
      if (!e) {
        e = document.createElementNS(SVG_NS, 'path');
        this.edges.set(id, e);
        this.svg.appendChild(e);
      }
      e.setAttribute('d', d);
      e.setAttribute('class', this.edgeClass(id));
    }
    for (const [id, e] of this.edges) if (!keep.has(id)) { e.remove(); this.edges.delete(id); }
  }

  private edgeClass(id: string): string {
    let c = 'ig-edge';
    if (this.path.has(id)) c += ' ig-edge-path';
    if (this.nodes.get(id)?.dim) c += ' ig-edge-dim';
    return c;
  }

  private place(id: string): void {
    const c = this.cards.get(id);
    const p = this.lay.pos.get(id);
    if (!c || !p) return;
    const s = this.sizeOf(id);
    c.el.style.transform = `translate(${p.x}px,${p.y}px)`;
    c.el.style.width = `${s.w}px`;
    c.el.style.height = `${s.h}px`;
  }

  private buildCard(id: string, lite: boolean): HTMLElement {
    const n = this.nodes.get(id)!;
    const card = el('div', `ig-card ${kindClass(n.kind)}`);
    card.dataset.id = id;
    if (n.accent) card.style.setProperty('--ig-accent', n.accent);
    if (n.dim) card.classList.add('ig-dim');
    if (lite) card.classList.add('ig-lite');
    const head = el('div', 'ig-head', card);
    el('span', 'ig-icon', head, kindIcon(n.kind));
    const t = el('span', 'ig-title', head, n.title);
    t.title = n.title;
    if (n.badge) el('span', 'ig-badge', head, n.badge);
    const pill = this.countPill(id);
    if (pill) el('span', 'ig-count', head, pill).title = `${pill.slice(1)} hidden`;
    if (n.children.length || n.lazy) {
      const open = this.isOpen(id);
      const chev = el('span', `ig-chev${open ? ' ig-open' : ''}${n.lazy ? ' ig-lazy' : ''}`, head);
      chev.dataset.act = 'toggle';
      chev.title = n.lazy ? 'Load children' : open ? 'Collapse' : 'Expand';
    }
    if (lite) return card;
    const closed = n.collapsed || n.lazy;
    n.rows.forEach((r, i) => {
      const row = el('div', 'ig-row', card);
      row.dataset.row = String(i);
      el('span', 'ig-key', row, r.key);
      const v = el('span', `ig-val ig-v-${r.kind ?? 'string'}`, row, displayValue(r));
      const tip = r.title ?? (r.value != null && String(r.value) !== displayValue(r) ? String(r.value) : undefined);
      if (tip) v.title = tip;
      if (r.child) {
        const open = !closed && !this.hidden.has(r.child) && this.nodes.has(r.child);
        if (!open) row.classList.add('ig-row-closed');
        const chev = el('span', `ig-chev${open ? ' ig-open' : ''}${n.lazy ? ' ig-lazy' : ''}`, row);
        chev.dataset.act = 'row';
        chev.title = open ? 'Hide' : 'Show';
      }
    });
    if (this.loading.has(id)) {
      const row = el('div', 'ig-row ig-row-status', card);
      el('span', 'ig-spinner', row);
      el('span', 'ig-status-text', row, 'Loading…');
    } else if (this.errors.has(id)) {
      const row = el('div', 'ig-row ig-row-status ig-row-error', card);
      const msg = this.errors.get(id)!;
      el('span', 'ig-status-text', row, `⚠ ${msg}`).title = msg;
    }
    return card;
  }

  /** Selection, path and search classes of one card (when it is in the DOM) and its edge. */
  private decorate(id: string): void {
    const e = this.edges.get(id);
    if (e) e.setAttribute('class', this.edgeClass(id));
    const c = this.cards.get(id);
    if (!c) return;
    const m = this.matchAt.get(id);
    const cl = c.el.classList;
    cl.toggle('ig-selected', id === this.sel);
    cl.toggle('ig-on-path', this.path.has(id) && id !== this.sel);
    cl.toggle('ig-match', !!m);
    cl.toggle('ig-match-current', !!m && this.matches[this.cur] === m);
    cl.toggle('ig-title-match', !!m?.title);
    if (c.lite) return;
    for (const r of c.el.querySelectorAll<HTMLElement>('.ig-row[data-row]')) {
      const i = Number(r.dataset.row);
      r.classList.toggle('ig-row-selected', id === this.sel && i === this.selRow);
      r.classList.toggle('ig-row-match', !!m && m.rows.includes(i));
    }
  }

  /** Adds cards that intersect the viewport (plus a margin) and removes the others. */
  private cull(): void {
    const { w, h } = this.vpSize();
    const m = CULL_MARGIN;
    const x0 = (-m - this.tx) / this.k, y0 = (-m - this.ty) / this.k;
    const x1 = (w + m - this.tx) / this.k, y1 = (h + m - this.ty) / this.k;
    const lite = this.k < LOD_ZOOM;
    if (lite !== this.lite) {
      this.lite = lite;
      this.cards.clear();
      this.attached.clear();
      this.layer.replaceChildren();
    }
    const frag = document.createDocumentFragment();
    for (const id of this.lay.order) {
      const p = this.lay.pos.get(id)!;
      const s = this.sizeOf(id);
      const inside = p.x < x1 && p.x + s.w > x0 && p.y < y1 && p.y + s.h > y0;
      if (inside && !this.attached.has(id)) {
        let c = this.cards.get(id);
        if (!c) { c = { el: this.buildCard(id, lite), lite }; this.cards.set(id, c); }
        frag.appendChild(c.el);
        this.attached.add(id);
        this.place(id);
        this.decorate(id);
      } else if (!inside && this.attached.has(id)) {
        this.cards.get(id)?.el.remove();
        this.attached.delete(id);
      }
    }
    if (frag.childNodes.length) this.layer.appendChild(frag);
  }

  private apply(): void {
    this.world.style.transform = `translate(${this.tx}px,${this.ty}px) scale(${this.k})`;
    let step = 20 * this.k;
    while (step < 12) step *= 2;
    this.vp.style.backgroundSize = `${step}px ${step}px`;
    this.vp.style.backgroundPosition = `${this.tx}px ${this.ty}px`;
    this.schedule(false);
  }

  private resized = false;
  private schedule(resized: boolean): void {
    if (resized) this.resized = true;
    if (this.frame || this.destroyed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.resized) { this.resized = false; this.drawMiniBase(); }
      this.cull();
      this.drawMini();
    });
  }

  private vpSize() { return { w: this.vp.clientWidth, h: this.vp.clientHeight }; }
  private clampK(k: number) { return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, k)); }

  private zoomAt(k: number, sx: number, sy: number, animate = false): void {
    const nk = this.clampK(k);
    const wx = (sx - this.tx) / this.k, wy = (sy - this.ty) / this.k;
    const tx = sx - wx * nk, ty = sy - wy * nk;
    if (animate) this.animateTo(tx, ty, nk);
    else { this.stopAnim(); this.tx = tx; this.ty = ty; this.k = nk; this.apply(); }
  }

  private animateTo(tx: number, ty: number, k: number): void {
    this.stopAnim();
    if (reducedMotion()) { this.tx = tx; this.ty = ty; this.k = k; this.apply(); return; }
    const from = { tx: this.tx, ty: this.ty, k: this.k };
    const t0 = performance.now();
    const dur = 220;
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - (1 - t) ** 3;
      this.tx = from.tx + (tx - from.tx) * e;
      this.ty = from.ty + (ty - from.ty) * e;
      this.k = from.k + (k - from.k) * e;
      this.apply();
      this.anim = t < 1 ? requestAnimationFrame(step) : 0;
    };
    this.anim = requestAnimationFrame(step);
    // Land on the target right away for callers that read the view synchronously.
    this.target = { tx, ty, k };
  }
  private target: { tx: number; ty: number; k: number } | null = null;
  private stopAnim(): void {
    if (this.anim) {
      cancelAnimationFrame(this.anim);
      this.anim = 0;
      if (this.target) { this.tx = this.target.tx; this.ty = this.target.ty; this.k = this.target.k; }
    }
    this.target = null;
  }

  /** Initial view: fit when the graph is readable that way, otherwise the root at the left edge. */
  private home(): void {
    const { w, h } = this.vpSize();
    const rp = this.lay.pos.get(this.root);
    if (!rp || !w) return;
    const kFit = Math.min((w - 2 * FIT_PAD) / this.lay.width, (h - 2 * FIT_PAD) / this.lay.height);
    this.stopAnim();
    if (kFit >= 0.6) {
      this.k = Math.min(1, kFit);
      this.tx = (w - this.lay.width * this.k) / 2;
      this.ty = (h - this.lay.height * this.k) / 2;
    } else {
      this.k = 0.8;
      this.tx = FIT_PAD;
      this.ty = h / 2 - (rp.y + this.sizeOf(this.root).h / 2) * this.k;
    }
    this.apply();
  }

  private centerOn(id: string, row = -1): void {
    const p = this.lay.pos.get(id);
    if (!p) return;
    const { w, h } = this.vpSize();
    const s = this.sizeOf(id);
    const cy = p.y + (row >= 0 ? rowAnchorY(row) : Math.min(s.h / 2, h / this.k / 2 - 20));
    const k = Math.max(this.k, 0.6);
    this.animateTo(w / 2 - (p.x + s.w / 2) * k, h / 2 - cy * k, k);
  }

  private ensureVisible(id: string): void {
    const p = this.lay.pos.get(id);
    if (!p) return;
    const { w, h } = this.vpSize();
    const s = this.sizeOf(id);
    const m = 24;
    const sx0 = p.x * this.k + this.tx, sy0 = p.y * this.k + this.ty;
    const sx1 = sx0 + s.w * this.k, sy1 = sy0 + Math.min(s.h, 240) * this.k;
    let dx = 0, dy = 0;
    if (sx1 - sx0 > w - 2 * m || sx0 < m) dx = m - sx0; else if (sx1 > w - m) dx = w - m - sx1;
    if (sy1 - sy0 > h - 2 * m || sy0 < m) dy = m - sy0; else if (sy1 > h - m) dy = h - m - sy1;
    if (dx || dy) this.animateTo(this.tx + dx, this.ty + dy, this.k);
  }

  private setSelection(id: string | null, row: number | null): void {
    const prev = this.sel;
    const prevPath = this.path;
    this.sel = id;
    this.selRow = row;
    this.updatePath();
    for (const p of prevPath) this.decorate(p);
    if (prev) this.decorate(prev);
    for (const p of this.path) this.decorate(p);
    this.drawMiniBase();
    this.drawMini();
  }

  private updatePath(): void {
    this.path = new Set();
    if (!this.sel) return;
    for (let c: string | undefined = this.sel; c !== undefined; c = this.parentOf.get(c)) {
      if (this.path.has(c)) break;
      this.path.add(c);
    }
  }

  private goMatch(i: number): void {
    const prev = this.matches[this.cur];
    this.cur = i;
    const m = this.matches[i];
    if (this.openAncestors(m.id)) this.relayout();
    for (const x of this.matches) this.decorate(x.id);
    if (prev) this.decorate(prev.id);
    this.drawMiniBase();
    this.centerOn(m.id, m.title ? -1 : m.rows[0] ?? -1);
  }

  // ---- internals: minimap --------------------------------------------------------------------------

  private resolve(css: string): string {
    const s = el('span', '', this.host);
    s.style.color = css;
    const c = getComputedStyle(s).color;
    s.remove();
    return c;
  }

  private drawMiniBase(): void {
    const c = this.mini;
    if (!c) return;
    const cw = c.clientWidth, ch = c.clientHeight;
    const L = this.lay;
    if (!cw || !ch) return;
    const dpr = window.devicePixelRatio || 1;
    const base = (this.miniBase ??= document.createElement('canvas'));
    base.width = Math.round(cw * dpr);
    base.height = Math.round(ch * dpr);
    const g = base.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cw, ch);
    c.hidden = !L.order.length;
    if (!L.order.length) return;
    const pad = 6;
    const s = Math.min((cw - 2 * pad) / L.width, (ch - 2 * pad) / L.height, 0.12);
    const ox = (cw - L.width * s) / 2, oy = (ch - L.height * s) / 2;
    this.miniMap = { s, ox, oy };
    const node = this.resolve('var(--ig-mini-node)');
    const sel = this.resolve('var(--ig-focus)');
    const hit = this.resolve('var(--ig-match)');
    for (const id of L.order) {
      const p = L.pos.get(id)!;
      const z = this.sizeOf(id);
      g.fillStyle = id === this.sel ? sel : this.matchAt.has(id) ? hit : node;
      g.fillRect(ox + p.x * s, oy + p.y * s, Math.max(1, z.w * s), Math.max(1, z.h * s));
    }
  }

  private drawMini(): void {
    const c = this.mini;
    if (!c || !this.miniBase || c.hidden) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = c.clientWidth, ch = c.clientHeight;
    if (c.width !== Math.round(cw * dpr) || c.height !== Math.round(ch * dpr)) { c.width = Math.round(cw * dpr); c.height = Math.round(ch * dpr); }
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    g.drawImage(this.miniBase, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const { s, ox, oy } = this.miniMap;
    const { w, h } = this.vpSize();
    const x = ox + (-this.tx / this.k) * s, y = oy + (-this.ty / this.k) * s;
    g.strokeStyle = this.resolve('var(--ig-focus)');
    g.lineWidth = 1.5;
    g.strokeRect(x, y, (w / this.k) * s, (h / this.k) * s);
  }

  private miniDrag = false;
  private miniPan(e: PointerEvent): void {
    const r = this.mini!.getBoundingClientRect();
    const { s, ox, oy } = this.miniMap;
    const wx = (e.clientX - r.left - ox) / s, wy = (e.clientY - r.top - oy) / s;
    const { w, h } = this.vpSize();
    this.stopAnim();
    this.tx = w / 2 - wx * this.k;
    this.ty = h / 2 - wy * this.k;
    this.apply();
  }
  private onMiniDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    this.miniDrag = true;
    this.mini!.setPointerCapture(e.pointerId);
    this.miniPan(e);
  };
  private onMiniMove = (e: PointerEvent) => { if (this.miniDrag) this.miniPan(e); };
  private onMiniUp = (e: PointerEvent) => {
    this.miniDrag = false;
    if (this.mini!.hasPointerCapture(e.pointerId)) this.mini!.releasePointerCapture(e.pointerId);
    this.focus();
  };

  // ---- internals: input ----------------------------------------------------------------------------

  private cardOf(t: EventTarget | null): { id: string; card: HTMLElement } | null {
    const card = t instanceof Element ? t.closest<HTMLElement>('.ig-card') : null;
    return card?.dataset.id ? { id: card.dataset.id, card } : null;
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.button === 1) e.preventDefault();
    this.focus();
    this.stopAnim();
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  };
  private onPointerMove = (e: PointerEvent) => {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      d.moved = true;
      this.vp.setPointerCapture(e.pointerId);
      this.vp.classList.add('ig-panning');
    }
    d.x = e.clientX; d.y = e.clientY;
    this.tx += dx; this.ty += dy;
    this.apply();
  };
  private onPointerUp = (e: PointerEvent) => {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    this.drag = null;
    if (d.moved) {
      this.suppressClick = true;
      setTimeout(() => { this.suppressClick = false; }, 0);
      this.vp.classList.remove('ig-panning');
      if (this.vp.hasPointerCapture(e.pointerId)) this.vp.releasePointerCapture(e.pointerId);
    }
  };

  private onClick = (e: MouseEvent) => {
    if (this.suppressClick) return;
    const hit = this.cardOf(e.target);
    if (!hit) return;
    const act = (e.target as Element).closest<HTMLElement>('[data-act]');
    const rowEl = (e.target as Element).closest<HTMLElement>('.ig-row[data-row]');
    const row = rowEl ? Number(rowEl.dataset.row) : null;
    if (act?.dataset.act === 'toggle') { void this.toggle(hit.id); return; }
    if (act?.dataset.act === 'row' && row !== null) { void this.toggleRow(hit.id, row); return; }
    if (hit.card.querySelector('.ig-row-error') && (e.target as Element).closest('.ig-row-error')) { void this.expand(hit.id); return; }
    this.userSelect(hit.id, row);
  };
  private onDblClick = (e: MouseEvent) => {
    const hit = this.cardOf(e.target);
    if (!hit || (e.target as Element).closest('[data-act]')) return;
    this.o.onActivate?.(this.nodes.get(hit.id)!);
  };
  private onContextMenu = (e: MouseEvent) => {
    const hit = this.cardOf(e.target);
    if (!hit || !this.o.onContextMenu) return;
    e.preventDefault();
    if (this.sel !== hit.id) this.userSelect(hit.id, null);
    this.o.onContextMenu(this.nodes.get(hit.id)!, e.clientX, e.clientY);
  };

  private userSelect(id: string, row: number | null): void {
    this.setSelection(id, row);
    const n = this.nodes.get(id)!;
    this.o.onSelect?.(n, row !== null ? n.rows[row] ?? null : null);
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.vpSize().h : 1;
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.ctrlKey || e.metaKey) {
      const r = this.vp.getBoundingClientRect();
      this.zoomAt(this.k * Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.006), e.clientX - r.left, e.clientY - r.top);
      return;
    }
    this.stopAnim();
    if (e.shiftKey && !dx) this.tx -= dy;
    else { this.tx -= dx; this.ty -= dy; }
    this.apply();
  };

  private onKey = (e: KeyboardEvent) => {
    if (isTyping(e.target) || e.altKey || e.ctrlKey || e.metaKey) return;
    const L = this.lay;
    if (!L.order.length) return;
    const key = e.key;
    if (key === 'f' || key === 'F') { e.preventDefault(); this.fit(); return; }
    if (key === '+' || key === '=') { e.preventDefault(); this.zoomBy(1.25); return; }
    if (key === '-' || key === '_') { e.preventDefault(); this.zoomBy(0.8); return; }
    if (key === '0') { e.preventDefault(); this.resetZoom(); return; }
    const cur = this.sel && L.pos.has(this.sel) ? this.sel : null;
    if (!cur) {
      if (/^Arrow|^Home$/.test(key)) { e.preventDefault(); this.moveTo(this.root); }
      return;
    }
    const parent = L.parent.get(cur);
    const sibs = parent !== undefined ? L.kids.get(parent)! : [cur];
    const i = sibs.indexOf(cur);
    switch (key) {
      case 'ArrowLeft': e.preventDefault(); if (parent !== undefined) this.moveTo(parent); break;
      case 'ArrowRight': {
        e.preventDefault();
        const kids = L.kids.get(cur)!;
        if (kids.length) this.moveTo(kids[0]);
        else {
          const n = this.nodes.get(cur)!;
          if (n.children.length || n.lazy) {
            void this.expand(cur).then(() => { const k = this.lay.kids.get(cur); if (k?.length && this.sel === cur) this.moveTo(k[0]); });
          }
        }
        break;
      }
      case 'ArrowUp': e.preventDefault(); if (i > 0) this.moveTo(sibs[i - 1]); break;
      case 'ArrowDown': e.preventDefault(); if (i < sibs.length - 1) this.moveTo(sibs[i + 1]); break;
      case 'Home': e.preventDefault(); this.moveTo(this.root); break;
      case 'Enter': e.preventDefault(); this.o.onActivate?.(this.nodes.get(cur)!); break;
      case ' ': e.preventDefault(); void this.toggle(cur); break;
      default: return;
    }
  };

  private moveTo(id: string): void {
    this.userSelect(id, null);
    this.ensureVisible(id);
  }
}
