// Snapshot graph: snapshots form a tree through parentId; refs (branches and tags) point at snapshots.
// layoutDag is pure (unit-tested): it puts the main branch lineage on lane 0, every other ref's exclusive
// lineage on its own lane and chains no ref reaches on further lanes, reusing lanes where x-ranges do not
// overlap. renderDag draws it as SVG with ref pills, selection rings, zoom, keyboard navigation and a time axis.
import type { Ref, Snapshot } from '../../shared/model';
import { htmlEl, observeSize, paint, svgEl, svgText, textWidth, Tooltip } from './dom';
import { formatTime, timeStep, timeTicks } from './scale';

export interface DagRef { name: string; type: 'branch' | 'tag' }
export interface DagNode {
  id: string;
  parentId: string | null;
  /** Commit time in ms. */
  time: number;
  /** Sequence number (orders snapshots that share a timestamp). */
  seq: number;
  label: string;
  /** Fill colour (any CSS colour, including var(...)). */
  color: string;
  refs: DagRef[];
  current?: boolean;
  /** Drawn faded, e.g. snapshots no ref can reach. */
  dim?: boolean;
}
export type LaidOutNode = DagNode & { lane: number; x: number; y: number };
export interface DagLayout {
  nodes: LaidOutNode[];
  /** Parent → child, drawn in the child's lane. */
  edges: { from: string; to: string; lane: number }[];
  lanes: number;
  /** Rightmost x plus padding: the width the drawing needs. */
  width: number;
}
export interface DagLayoutOpts {
  xMode: 'time' | 'sequence';
  /** Width to spread the nodes over; nodes never get closer than `minSpacing`, so the result may be wider. */
  width: number;
  laneHeight: number;
  /** Branch whose lineage takes lane 0 (default "main"). */
  mainBranch?: string;
  /** Minimum horizontal distance between consecutive snapshots (default 16). */
  minSpacing?: number;
  /** Space left and right of the outermost nodes (default 24). */
  padding?: number;
}

/** Order used for x: by time then sequence number in time mode, by sequence number then time otherwise. */
function orderNodes(nodes: DagNode[], xMode: 'time' | 'sequence'): DagNode[] {
  const idx = new Map(nodes.map((n, i) => [n.id, i]));
  return [...nodes].sort((a, b) =>
    (xMode === 'time' ? a.time - b.time || a.seq - b.seq : a.seq - b.seq || a.time - b.time) || idx.get(a.id)! - idx.get(b.id)!);
}

/**
 * Gaps between consecutive nodes in time mode: proportional to elapsed time, but at least `min`. The factor
 * is chosen (by bisection) so the gaps fill `usable` when possible; when even minimum gaps do not fit, every
 * gap is the minimum.
 */
function timeGaps(times: number[], usable: number, min: number): number[] {
  const raw = times.slice(1).map((t, i) => Math.max(0, t - times[i]));
  if (!raw.length) return [];
  const total = (k: number) => raw.reduce((s, g) => s + Math.max(min, g * k), 0);
  if (total(0) >= usable || raw.every((g) => g === 0)) return raw.map(() => min);
  let lo = 0;
  let hi = 1;
  while (total(hi) < usable && hi < 1e300) hi *= 2;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (total(mid) < usable) lo = mid; else hi = mid;
  }
  return raw.map((g) => Math.max(min, g * lo));
}

export function layoutDag(nodes: DagNode[], opts: DagLayoutOpts): DagLayout {
  const pad = opts.padding ?? 24;
  const min = opts.minSpacing ?? 16;
  const byId = new Map<string, DagNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const order = orderNodes([...byId.values()], opts.xMode);
  if (!order.length) return { nodes: [], edges: [], lanes: 0, width: pad * 2 };

  // x positions
  const x = new Map<string, number>();
  const pos = new Map<string, number>();
  order.forEach((n, i) => pos.set(n.id, i));
  const usable = Math.max(0, opts.width - 2 * pad);
  if (opts.xMode === 'sequence') {
    const step = order.length > 1 ? Math.max(min, usable / (order.length - 1)) : 0;
    order.forEach((n, i) => x.set(n.id, pad + i * step));
  } else {
    const gaps = timeGaps(order.map((n) => n.time), usable, min);
    let cur = pad;
    order.forEach((n, i) => { if (i > 0) cur += gaps[i - 1]; x.set(n.id, cur); });
  }

  // lanes
  const lane = new Map<string, number>();
  const parentOf = (id: string) => { const p = byId.get(id)?.parentId; return p != null && byId.has(p) ? p : null; };
  /** Unassigned nodes from `tip` up to (not including) the first assigned ancestor, oldest first. */
  const chainFrom = (tip: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (let id: string | null = tip; id != null && !lane.has(id) && !seen.has(id); id = parentOf(id)) { out.push(id); seen.add(id); }
    return out.reverse();
  };
  const intervals: [number, number][][] = [];
  const gap = min;
  const place = (chain: string[], minLane: number): number => {
    if (!chain.length) return -1;
    const p = parentOf(chain[0]);
    const start = p != null ? x.get(p)! : x.get(chain[0])!;
    const end = x.get(chain[chain.length - 1])!;
    let l = minLane;
    for (; ; l++) {
      const used = intervals[l] ?? [];
      if (!used.some(([a, b]) => start < b + gap && a < end + gap)) break;
    }
    (intervals[l] ??= []).push([start, end]);
    for (const id of chain) lane.set(id, l);
    return l;
  };

  const mainName = opts.mainBranch ?? 'main';
  const mainTip = order.find((n) => n.refs.some((r) => r.type === 'branch' && r.name === mainName))
    ?? order.find((n) => n.current)
    ?? order[order.length - 1];
  const mainChain = chainFrom(mainTip.id);
  for (const id of mainChain) lane.set(id, 0);
  intervals[0] = [[x.get(mainChain[0])!, x.get(mainChain[mainChain.length - 1])!]];

  // Other refs: branches before tags, earlier tips first.
  const refTips = order
    .filter((n) => n.refs.length)
    .map((n) => ({ n, branch: n.refs.some((r) => r.type === 'branch') }))
    .sort((a, b) => Number(b.branch) - Number(a.branch) || pos.get(a.n.id)! - pos.get(b.n.id)!);
  let refLanes = 0;
  for (const { n } of refTips) refLanes = Math.max(refLanes, place(chainFrom(n.id), 1));

  // Chains no ref reaches, latest first, on lanes after the ref lanes.
  for (let i = order.length - 1; i >= 0; i--) {
    if (!lane.has(order[i].id)) place(chainFrom(order[i].id), refLanes + 1);
  }

  const laid: LaidOutNode[] = order.map((n) => {
    const l = lane.get(n.id)!;
    return { ...n, lane: l, x: x.get(n.id)!, y: l * opts.laneHeight + opts.laneHeight / 2 };
  });
  const edges = laid.filter((n) => parentOf(n.id) != null).map((n) => ({ from: parentOf(n.id)!, to: n.id, lane: n.lane }));
  const lanes = Math.max(...laid.map((n) => n.lane)) + 1;
  return { nodes: laid, edges, lanes, width: Math.max(...laid.map((n) => n.x)) + pad };
}

/** Ids of snapshots reachable from any ref (the ref targets and all their ancestors). */
export function reachableFromRefs(nodes: DagNode[]): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Set<string>();
  for (const n of nodes) {
    if (!n.refs.length) continue;
    for (let id: string | null = n.id; id != null && !out.has(id) && byId.has(id); id = byId.get(id)!.parentId) out.add(id);
  }
  return out;
}

/** Build DAG nodes from the table model; snapshots no ref reaches are dimmed. */
export function dagNodesFrom(snapshots: Snapshot[], refs: Ref[], currentId: string | null, color: (s: Snapshot) => string): DagNode[] {
  const refMap = new Map<string, DagRef[]>();
  for (const r of refs) {
    const list = refMap.get(r.snapshotId) ?? [];
    list.push({ name: r.name, type: r.type });
    refMap.set(r.snapshotId, list);
  }
  const nodes: DagNode[] = snapshots.map((s) => ({
    id: s.id,
    parentId: s.parentId,
    time: s.timestampMs,
    seq: s.sequenceNumber,
    label: `${s.operation} ${s.id}`,
    color: color(s),
    refs: (refMap.get(s.id) ?? []).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'branch' ? -1 : 1)),
    current: s.id === currentId,
  }));
  const live = reachableFromRefs(nodes);
  if (live.size) for (const n of nodes) n.dim = !live.has(n.id);
  return nodes;
}

// ---- rendering -------------------------------------------------------------------------------------

export interface DagRenderOpts {
  xMode: 'time' | 'sequence';
  selected?: string | null;
  /** Second selection (shift/cmd/ctrl-click), e.g. for a diff. */
  compare?: string | null;
  onSelect(id: string, additive: boolean): void;
  /** Hover content for a snapshot. */
  tooltip?: (id: string) => HTMLElement | string;
  mainBranch?: string;
}
export interface DagHandle { update(p: Partial<DagRenderOpts> & { nodes?: DagNode[] }): void; destroy(): void }

const PILL_H = 14;
const ROW_H = 17;
const BASE_LANE = 34;
const AXIS_H = 26;
const pillWidth = (name: string) => Math.ceil(textWidth(name, 10)) + 14;

export function renderDag(host: HTMLElement, initialNodes: DagNode[], initialOpts: DagRenderOpts): DagHandle {
  let nodes = initialNodes;
  let o: DagRenderOpts = { ...initialOpts };
  let zoom = 1;
  let layout: DagLayout | null = null;
  let ys = new Map<string, number>();
  let first = true;

  host.classList.add('ivz-dag');
  const scroll = htmlEl('div', 'ivz-dag-scroll', host);
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'application');
  scroll.setAttribute('aria-label', 'Snapshot graph. Arrow keys move along the history, plus and minus zoom.');
  const svg = svgEl('svg', { class: 'ivz-svg' }, scroll);
  const tip = new Tooltip();

  const draw = () => {
    const base = scroll.clientWidth;
    if (base <= 0) return;
    svg.replaceChildren();
    const minSpacing = Math.max(2, 16 * zoom);
    const l = layoutDag(nodes, { xMode: o.xMode, width: base * Math.max(1, zoom), laneHeight: 1, mainBranch: o.mainBranch, minSpacing, padding: 28 });
    layout = l;
    if (!l.nodes.length) {
      svg.setAttribute('width', String(base));
      svg.setAttribute('height', '60');
      svgText(svg, base / 2, 34, 'No snapshots', 'ivz-empty', { 'text-anchor': 'middle' });
      return;
    }

    // Ref pills: stack in rows above their node where they would collide within a lane.
    const pills: { node: LaidOutNode; ref: DagRef; x0: number; w: number; row: number }[] = [];
    const rowsUsed: { x0: number; x1: number }[][][] = Array.from({ length: l.lanes }, () => []);
    const right = Math.max(base, Math.ceil(l.width)) - 2;
    for (const n of l.nodes) {
      for (const ref of n.refs) {
        const w = pillWidth(ref.name);
        const x0 = Math.max(2, Math.min(n.x - w / 2, right - w));
        const lanes = rowsUsed[n.lane];
        let row = 0;
        while ((lanes[row] ?? []).some((r) => x0 < r.x1 + 4 && r.x0 < x0 + w + 4)) row++;
        (lanes[row] ??= []).push({ x0, x1: x0 + w });
        pills.push({ node: n, ref, x0, w, row });
      }
    }
    const laneTop: number[] = [];
    const nodeY: number[] = [];
    let yAcc = 6;
    for (let i = 0; i < l.lanes; i++) {
      const rows = rowsUsed[i].length;
      laneTop.push(yAcc);
      nodeY.push(yAcc + rows * ROW_H + BASE_LANE / 2);
      yAcc += rows * ROW_H + BASE_LANE;
    }
    const lanesBottom = yAcc;
    const width = Math.max(base, Math.ceil(l.width));
    const height = lanesBottom + AXIS_H;
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    ys = new Map(l.nodes.map((n) => [n.id, nodeY[n.lane]]));
    const at = new Map(l.nodes.map((n) => [n.id, n]));

    for (let i = 1; i < l.lanes; i += 2) svgEl('rect', { class: 'ivz-dag-lane', x: 0, y: laneTop[i], width, height: (laneTop[i + 1] ?? lanesBottom) - laneTop[i] }, svg);
    drawAxis(l, width, lanesBottom);

    const eg = svgEl('g', { class: 'ivz-dag-edges' }, svg);
    for (const e of l.edges) {
      const a = at.get(e.from)!, b = at.get(e.to)!;
      const y1 = nodeY[a.lane], y2 = nodeY[b.lane];
      let d: string;
      if (y1 === y2) d = `M${a.x},${y1}H${b.x}`;
      else {
        const span = Math.min(b.x - a.x, 36);
        const xm = a.x + span;
        d = `M${a.x},${y1}C${a.x + span * 0.6},${y1} ${xm - span * 0.6},${y2} ${xm},${y2}H${b.x}`;
      }
      svgEl('path', { d, class: b.dim ? 'ivz-dag-edge ivz-dim' : 'ivz-dag-edge' }, eg);
    }

    const pg = svgEl('g', { class: 'ivz-dag-pills' }, svg);
    for (const p of pills) {
      const ny = nodeY[p.node.lane];
      const cy = ny - 15 - p.row * ROW_H;
      const g = svgEl('g', { class: `ivz-pill ivz-pill-${p.ref.type}${p.node.dim ? ' ivz-dim' : ''}`, 'data-id': p.node.id }, pg);
      if (p.row > 0) svgEl('line', { class: 'ivz-pill-stem', x1: p.node.x, x2: p.node.x, y1: cy + PILL_H / 2, y2: ny - 7 }, g);
      svgEl('rect', { x: p.x0, y: cy - PILL_H / 2, width: p.w, height: PILL_H, rx: p.ref.type === 'branch' ? PILL_H / 2 : 2 }, g);
      svgText(g, p.x0 + p.w / 2, cy + 3.5, p.ref.name, 'ivz-pill-text', { 'text-anchor': 'middle' });
    }

    const ng = svgEl('g', { class: 'ivz-dag-nodes' }, svg);
    const hitR = Math.max(5, Math.min(10, minSpacing / 2 + 1));
    for (const n of l.nodes) {
      const y = nodeY[n.lane];
      const cls = ['ivz-dag-node', n.dim && 'ivz-dim', n.current && 'ivz-current', n.id === o.selected && 'ivz-selected', n.id === o.compare && 'ivz-compare'].filter(Boolean).join(' ');
      const g = svgEl('g', { class: cls, 'data-id': n.id }, ng);
      svgEl('circle', { class: 'ivz-hit', cx: n.x, cy: y, r: hitR }, g);
      if (n.id === o.compare) svgEl('circle', { class: 'ivz-dag-cmp', cx: n.x, cy: y, r: 10 }, g);
      if (n.id === o.selected) svgEl('circle', { class: 'ivz-dag-sel', cx: n.x, cy: y, r: 10 }, g);
      if (n.current) svgEl('circle', { class: 'ivz-dag-cur', cx: n.x, cy: y, r: 7.5 }, g);
      paint(svgEl('circle', { class: 'ivz-dag-dot', cx: n.x, cy: y, r: n.current ? 5.5 : 4.5 }, g), 'fill', n.color);
    }

    if (first) {
      first = false;
      const target = l.nodes.find((n) => n.id === o.selected) ?? l.nodes.find((n) => n.current) ?? l.nodes[l.nodes.length - 1];
      reveal(target.x, true);
    }
  };

  /** Maps a timestamp to x along the laid-out nodes (piecewise linear between neighbouring snapshots). */
  const timeToX = (sorted: LaidOutNode[], t: number): number | null => {
    if (t < sorted[0].time || t > sorted[sorted.length - 1].time) return null;
    let lo = 0, hi = sorted.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m].time < t) lo = m + 1; else hi = m; }
    const b = sorted[lo];
    if (b.time === t || lo === 0) return b.x;
    const a = sorted[lo - 1];
    return a.x + ((t - a.time) / (b.time - a.time)) * (b.x - a.x);
  };

  const drawAxis = (l: DagLayout, width: number, y0: number) => {
    const g = svgEl('g', { class: 'ivz-dag-axis' }, svg);
    svgEl('line', { class: 'ivz-axis', x1: 0, x2: width, y1: y0 + 0.5, y2: y0 + 0.5 }, g);
    const items: { x: number; label: string }[] = [];
    if (o.xMode === 'time') {
      const sorted = [...l.nodes].sort((a, b) => a.time - b.time || a.x - b.x);
      const t0 = sorted[0].time, t1 = sorted[sorted.length - 1].time;
      const ticks = timeTicks(t0, t1, Math.max(2, Math.floor(width / 70)));
      // When everything sits inside one tick interval, label the first snapshot instead.
      if (!ticks.length || t0 === t1) items.push({ x: sorted[0].x, label: formatTime(t0) });
      for (const t of ticks) { const x = timeToX(sorted, t.value); if (x != null) items.push({ x, label: t.label }); }
      if (ticks.length && t1 - t0 > 0 && timeStep(t1 - t0, Math.max(2, Math.floor(width / 70))).unit !== 'y') {
        // Anchor the start with a full date so hour/minute ticks have context.
        items.unshift({ x: sorted[0].x, label: formatTime(t0).slice(0, 16) });
      }
    } else {
      for (const n of l.nodes) items.push({ x: n.x, label: `#${n.seq}` });
    }
    let lastRight = -Infinity;
    for (const it of items.sort((a, b) => a.x - b.x)) {
      const w = textWidth(it.label);
      const left = Math.max(2, it.x - w / 2);
      if (left < lastRight + 10) continue;
      lastRight = left + w;
      svgEl('line', { class: 'ivz-axis', x1: it.x, x2: it.x, y1: y0, y2: y0 + 4 }, g);
      svgText(g, left + w / 2, y0 + 16, it.label, 'ivz-tick', { 'text-anchor': 'middle' });
    }
  };

  /** Scroll horizontally so x is visible (centred when `center`). */
  const reveal = (x: number, center = false) => {
    const w = scroll.clientWidth;
    if (center) scroll.scrollLeft = Math.max(0, x - w / 2);
    else if (x < scroll.scrollLeft + 24) scroll.scrollLeft = Math.max(0, x - 48);
    else if (x > scroll.scrollLeft + w - 24) scroll.scrollLeft = x - w + 48;
  };

  const select = (id: string, additive: boolean) => {
    if (additive) o.compare = o.compare === id ? null : id;
    else o.selected = id;
    draw();
    o.onSelect(id, additive);
  };

  const showTip = (id: string, cx: number, cy: number) => {
    if (!o.tooltip) return;
    tip.show(o.tooltip(id), cx, cy);
  };

  const nodeOf = (e: Event) => (e.target as Element).closest?.('[data-id]')?.getAttribute('data-id') ?? null;
  svg.addEventListener('click', (e) => {
    const id = nodeOf(e);
    if (id) select(id, e.shiftKey || e.metaKey || e.ctrlKey);
  });
  svg.addEventListener('pointermove', (e) => {
    const id = nodeOf(e);
    if (id) showTip(id, e.clientX, e.clientY); else tip.hide();
  });
  svg.addEventListener('pointerleave', () => tip.hide());
  scroll.addEventListener('scroll', () => tip.hide());
  scroll.addEventListener('blur', () => tip.hide());

  const setZoom = (z: number, anchorPx: number) => {
    const nz = Math.min(64, Math.max(0.02, z));
    if (nz === zoom) return;
    const oldW = Number(svg.getAttribute('width')) || 1;
    const ratio = (scroll.scrollLeft + anchorPx) / oldW;
    zoom = nz;
    draw();
    const newW = Number(svg.getAttribute('width')) || 1;
    scroll.scrollLeft = ratio * newW - anchorPx;
  };
  scroll.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) * 0.008), e.clientX - scroll.getBoundingClientRect().left);
  }, { passive: false });

  scroll.addEventListener('keydown', (e) => {
    if (!layout || !layout.nodes.length) return;
    const ns = layout.nodes;
    const byId = new Map(ns.map((n) => [n.id, n]));
    if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(zoom * 1.5, scroll.clientWidth / 2); return; }
    if (e.key === '-') { e.preventDefault(); setZoom(zoom / 1.5, scroll.clientWidth / 2); return; }
    if (e.key === '0') { e.preventDefault(); setZoom(1, scroll.clientWidth / 2); return; }
    const cur = (o.selected && byId.get(o.selected)) || ns.find((n) => n.current) || ns[ns.length - 1];
    let next: LaidOutNode | undefined;
    if (e.key === 'ArrowLeft') next = cur.parentId ? byId.get(cur.parentId) : undefined;
    else if (e.key === 'ArrowRight') {
      const kids = ns.filter((n) => n.parentId === cur.id);
      next = kids.find((k) => k.lane === cur.lane) ?? kids[0];
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const lane = cur.lane + (e.key === 'ArrowUp' ? -1 : 1);
      const inLane = ns.filter((n) => n.lane === lane);
      next = inLane.reduce<LaidOutNode | undefined>((best, n) => (!best || Math.abs(n.x - cur.x) < Math.abs(best.x - cur.x) ? n : best), undefined);
    } else if (e.key === 'Home') next = ns[0];
    else if (e.key === 'End') next = ns[ns.length - 1];
    else if (e.key === 'Enter' || e.key === ' ') next = cur;
    else return;
    e.preventDefault();
    if (!next) return;
    select(next.id, e.shiftKey && e.key === 'Enter');
    reveal(next.x);
    const r = svg.getBoundingClientRect();
    showTip(next.id, r.left + next.x, r.top + (ys.get(next.id) ?? 0));
  });

  const stop = observeSize(scroll, () => draw());
  draw();

  return {
    update(p) {
      if (p.nodes) nodes = p.nodes;
      const { nodes: _ignored, ...rest } = p;
      void _ignored;
      o = { ...o, ...rest };
      draw();
    },
    destroy() {
      stop();
      tip.destroy();
      scroll.remove();
      host.classList.remove('ivz-dag');
    },
  };
}
