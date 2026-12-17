// Pure layout for the node-link graph (no DOM, unit-tested). measureNode estimates a card's size from its
// text, so layout never has to measure the DOM; the card CSS (graph.css) uses the same fixed metrics:
// 12px monospace rows of ROW_H, a HEADER_H header and widths clamped to MIN_W..MAX_W (text past that is
// cut with an ellipsis). layoutTree is a left-to-right tidy tree over the visible nodes: one column per
// depth, as wide as its widest card, with sibling subtrees packed by per-depth contours and every parent
// centred on its children.
import type { GNode, GRow } from './graph';

export interface Size { w: number; h: number }
export interface Point { x: number; y: number }
export interface TreeLayout {
  /** Top-left corner of each visible card. */
  pos: Map<string, Point>;
  width: number;
  height: number;
  /** Visible ids in pre-order (root first, children in display order). */
  order: string[];
  /** Visible parent of each visible id except the root. */
  parent: Map<string, string>;
  /** Visible children of each visible id, in display order. */
  kids: Map<string, string[]>;
  /** Depth of each visible id (root 0). */
  depth: Map<string, number>;
}
export interface LayoutOpts {
  /** Horizontal gap between columns (default 72). */
  gapX?: number;
  /** Vertical gap between neighbouring cards in a column (default 16). */
  gapY?: number;
  /** Child ids hidden from their parent (a collapsed row), with their subtrees. */
  hidden?: ReadonlySet<string>;
}

// Card metrics shared with graph.css.
export const HEADER_H = 30;
export const ROW_H = 20;
/** Space under the last row. */
export const PAD_B = 5;
export const PAD_X = 10;
export const MIN_W = 180;
export const MAX_W = 420;
/** Width of one character of the 12px monospace row font (Menlo/Consolas/SF Mono are 7.0–7.25). */
export const CHAR_W = 7.25;
/** Space for a row's or header's chevron. */
export const CHEV_W = 18;
/** Strings longer than this are shortened by default (see shorten). */
export const MAX_TEXT = 60;

/** Text a row shows for its value. */
export function displayValue(row: GRow): string {
  if (row.display !== undefined) return row.display;
  const v = row.value;
  if (v === undefined) return '';
  if (v === null) return 'null';
  return String(v);
}

/** Middle ellipsis: keeps both ends, which matter for paths and ids. */
export function shorten(s: string, max = MAX_TEXT): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) * 0.5);
  return s.slice(0, head) + '…' + s.slice(s.length - (max - 1 - head));
}

/** Approximate width of UI-font text (proportional, `px` size, semibold when `bold`). */
export function uiTextWidth(s: string, px = 12, bold = false): number {
  let w = 0;
  for (const ch of s) w += /[\sil.,:;'|!()[\]]/.test(ch) ? 0.3 : /[A-Z0-9mwMW_#…]/.test(ch) ? 0.7 : 0.57;
  return w * px * (bold ? 1.06 : 1);
}

/** Vertical middle of row `i` relative to the card top: where that row's edge leaves. */
export const rowAnchorY = (i: number): number => HEADER_H + i * ROW_H + ROW_H / 2;
/** Vertical middle of the header relative to the card top: where incoming edges end. */
export const headerAnchorY = (): number => HEADER_H / 2;

/**
 * Deterministic size estimate: header plus `rows (+ extraRows) × ROW_H`. `extraRows` makes room for status
 * rows (loading, error). Width fits the longest row or the header, clamped to MIN_W..MAX_W.
 */
export function measureNode(node: GNode, extraRows = 0, countPill = ''): Size {
  let w = PAD_X + 22 /* icon + gap */ + uiTextWidth(node.title, 12, true) + PAD_X;
  if (node.badge) w += 8 + uiTextWidth(node.badge, 10.5) + 12;
  if (countPill) w += 6 + uiTextWidth(countPill, 10.5) + 12;
  if (node.children.length || node.lazy) w += CHEV_W;
  for (const r of node.rows) {
    const chars = r.key.length + 1 /* colon */ + 1 + displayValue(r).length;
    const rw = PAD_X * 2 + chars * CHAR_W + (r.child ? CHEV_W : 0) + 8 /* key/value gap */;
    if (rw > w) w = rw;
  }
  const rows = node.rows.length + extraRows;
  const h = HEADER_H + (rows ? rows * ROW_H + PAD_B : 0);
  return { w: Math.round(Math.min(MAX_W, Math.max(MIN_W, w))), h };
}

/**
 * Children in display order: those no row points at (their edges start at the header) first, then those
 * linked from rows in row order, so edges do not cross inside a family. Unknown ids are skipped.
 */
export function orderedChildren(node: GNode, nodes: ReadonlyMap<string, GNode>): string[] {
  const linked = new Set<string>();
  for (const r of node.rows) if (r.child) linked.add(r.child);
  const kids = node.children.filter((c) => nodes.has(c));
  const own = new Set(kids);
  const out = kids.filter((c) => !linked.has(c));
  const placed = new Set(out);
  for (const r of node.rows) if (r.child && own.has(r.child) && !placed.has(r.child)) { out.push(r.child); placed.add(r.child); }
  return out;
}

/** Children shown under `id`: none when it is collapsed, otherwise those not hidden. */
export function visibleChildren(nodes: ReadonlyMap<string, GNode>, id: string, hidden?: ReadonlySet<string>): string[] {
  const n = nodes.get(id);
  if (!n || n.collapsed) return [];
  const kids = orderedChildren(n, nodes);
  return hidden?.size ? kids.filter((c) => !hidden.has(c)) : kids;
}

type Contour = [top: number, bottom: number][];

/** `sizes` may be a Map or anything with a `get` (e.g. a lazy cache); missing sizes are measured. */
export function layoutTree(nodes: ReadonlyMap<string, GNode>, root: string, sizes: Pick<ReadonlyMap<string, Size>, 'get'>,
  opts: LayoutOpts = {}): TreeLayout {
  const gapX = opts.gapX ?? 72;
  const gapY = opts.gapY ?? 16;
  const out: TreeLayout = { pos: new Map(), width: 0, height: 0, order: [], parent: new Map(), kids: new Map(), depth: new Map() };
  if (!nodes.has(root)) return out;
  const size = (id: string): Size => sizes.get(id) ?? measureNode(nodes.get(id)!);

  // Visible tree, pre-order; a node reachable twice (or through a cycle) is placed once.
  const seen = new Set<string>([root]);
  const stack: string[] = [root];
  out.depth.set(root, 0);
  while (stack.length) {
    const id = stack.pop()!;
    out.order.push(id);
    const kids = visibleChildren(nodes, id, opts.hidden).filter((c) => !seen.has(c));
    for (const c of kids) { seen.add(c); out.parent.set(c, id); out.depth.set(c, out.depth.get(id)! + 1); }
    out.kids.set(id, kids);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }

  // Columns.
  const colW: number[] = [];
  for (const id of out.order) {
    const d = out.depth.get(id)!;
    colW[d] = Math.max(colW[d] ?? 0, size(id).w);
  }
  const colX: number[] = [];
  let x = 0;
  for (let d = 0; d < colW.length; d++) { colX.push(x); x += colW[d] + gapX; }

  // Post-order: each subtree's contour (per depth, relative to its root's top) and children's offsets.
  const rel = new Map<string, number>();
  const contour = new Map<string, Contour>();
  for (let i = out.order.length - 1; i >= 0; i--) {
    const id = out.order[i];
    const h = size(id).h;
    const kids = out.kids.get(id)!;
    if (!kids.length) { contour.set(id, [[0, h]]); continue; }
    const merged: Contour = [];
    const offs: number[] = [];
    kids.forEach((c, k) => {
      const cc = contour.get(c)!;
      let o = 0;
      if (k > 0) {
        o = -Infinity;
        for (let d = 0; d < cc.length && d < merged.length; d++) o = Math.max(o, merged[d][1] + gapY - cc[d][0]);
        if (o === -Infinity) o = 0;
      }
      offs.push(o);
      for (let d = 0; d < cc.length; d++) {
        const t = o + cc[d][0], b = o + cc[d][1];
        if (merged[d]) { merged[d][0] = Math.min(merged[d][0], t); merged[d][1] = Math.max(merged[d][1], b); } else merged[d] = [t, b];
      }
      contour.delete(c);
    });
    // Centre the parent on the block from the first child's top to the last child's bottom.
    const blockTop = offs[0];
    const blockBottom = offs[offs.length - 1] + size(kids[kids.length - 1]).h;
    const top = (blockTop + blockBottom) / 2 - h / 2;
    kids.forEach((c, k) => rel.set(c, offs[k] - top));
    const own: Contour = [[0, h]];
    for (const [t, b] of merged) own.push([t - top, b - top]);
    contour.set(id, own);
  }

  // Absolute positions, then shift so the topmost card is at y = 0.
  const ys = new Map<string, number>([[root, 0]]);
  let minY = 0, maxY = 0;
  for (const id of out.order) {
    const p = out.parent.get(id);
    const y = p === undefined ? 0 : ys.get(p)! + rel.get(id)!;
    ys.set(id, y);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y + size(id).h);
  }
  for (const id of out.order) {
    out.pos.set(id, { x: colX[out.depth.get(id)!], y: Math.round(ys.get(id)! - minY) });
  }
  out.width = colX[colX.length - 1] + colW[colW.length - 1];
  out.height = Math.round(maxY - minY);
  return out;
}
