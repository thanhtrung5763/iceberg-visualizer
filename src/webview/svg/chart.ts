// Hand-written SVG charts: line/area/step, bar (vertical, horizontal, stacked), histogram and heatmap.
// Each chart fills its host element, re-renders on resize, shows an HTML tooltip on hover and is keyboard
// focusable (arrow keys move, Enter clicks, Escape clears). Styling lives in svg.css (ivz-* classes).
import { formatBytes, formatCount, formatTime, linear, linearBins, log2Bins, niceDomain, niceTicks, timeTicks, type Bin, type Scale } from './scale';
import { htmlEl, observeSize, paint, PALETTE, svgEl, svgText, textWidth, Tooltip, truncate, type TipContent } from './dom';

export interface Handle<O> { update(opts: Partial<O>): void; destroy(): void }

// ---- shared frame ----------------------------------------------------------------------------------

interface Frame {
  plot: HTMLDivElement;
  legend: HTMLDivElement;
  svg: SVGSVGElement;
  tip: Tooltip;
  size: { w: number; h: number };
  redraw(): void;
  destroy(): void;
}

/** Sets up host > [legend, plot > svg], the tooltip and the resize hook. `draw` renders into the svg. */
function mount(host: HTMLElement, kind: string, label: string, draw: (w: number, h: number) => void): Frame {
  host.classList.add('ivz-chart', `ivz-chart-${kind}`);
  const legend = htmlEl('div', 'ivz-legend', host);
  legend.hidden = true;
  const plot = htmlEl('div', 'ivz-plot', host);
  plot.tabIndex = 0;
  plot.setAttribute('role', 'figure');
  plot.setAttribute('aria-label', label);
  const svg = svgEl('svg', { class: 'ivz-svg' }, plot);
  const tip = new Tooltip();
  const size = { w: plot.clientWidth, h: plot.clientHeight };
  const stop = observeSize(plot, (w, h) => { size.w = w; size.h = h; draw(w, h); });
  plot.addEventListener('blur', () => tip.hide());
  return {
    plot, legend, svg, tip, size,
    redraw: () => { if (size.w > 0) draw(size.w, size.h); },
    destroy: () => {
      stop();
      tip.destroy();
      legend.remove();
      plot.remove();
      host.classList.remove('ivz-chart', `ivz-chart-${kind}`);
    },
  };
}

/** Plot height: the plot div's height, or a sane default when the host was not given one. */
const plotHeight = (h: number) => (h >= 60 ? h : 220);

function emptyMessage(svg: SVGSVGElement, w: number, h: number, text = 'No data'): void {
  svgText(svg, w / 2, h / 2, text, 'ivz-empty', { 'text-anchor': 'middle' });
}

/** Horizontal grid lines and value labels on the left. */
function yGrid(parent: Element, ticks: number[], sy: Scale, x0: number, x1: number, fmt: (n: number) => string): void {
  const g = svgEl('g', { class: 'ivz-grid' }, parent);
  for (const v of ticks) {
    const y = Math.round(sy(v)) + 0.5;
    svgEl('line', { x1: x0, x2: x1, y1: y, y2: y, class: v === 0 ? 'ivz-gridline ivz-zero' : 'ivz-gridline' }, g);
    svgText(g, x0 - 6, y + 4, fmt(v), 'ivz-tick', { 'text-anchor': 'end' });
  }
}

/** Vertical grid lines and value labels at the bottom (for horizontal bars). */
function xGrid(parent: Element, ticks: number[], sx: Scale, y0: number, y1: number, fmt: (n: number) => string): void {
  const g = svgEl('g', { class: 'ivz-grid' }, parent);
  const items: { x: number; label: string }[] = [];
  for (const v of ticks) {
    const x = Math.round(sx(v)) + 0.5;
    svgEl('line', { x1: x, x2: x, y1: y0, y2: y1, class: v === 0 ? 'ivz-gridline ivz-zero' : 'ivz-gridline' }, g);
    items.push({ x, label: fmt(v) });
  }
  xLabels(g, items, y1 + 15, -Infinity, Infinity);
}

/** Bottom tick labels, centred under x, dropping labels that would overlap their neighbour. */
function xLabels(parent: Element, items: { x: number; label: string }[], y: number, minX: number, maxX: number): void {
  let lastRight = -Infinity;
  for (const it of items) {
    const w = textWidth(it.label);
    let left = it.x - w / 2;
    let anchor = 'middle';
    let tx = it.x;
    if (left < minX) { left = minX; anchor = 'start'; tx = minX; }
    if (left + w > maxX) { left = maxX - w; anchor = 'end'; tx = maxX; }
    if (left < lastRight + 8) continue;
    lastRight = left + w;
    svgText(parent, tx, y, it.label, 'ivz-tick', { 'text-anchor': anchor });
  }
}

/** Viewport coordinates of an svg-local point, for placing the tooltip. */
function clientPoint(svg: SVGSVGElement, x: number, y: number): [number, number] {
  const r = svg.getBoundingClientRect();
  return [r.left + x, r.top + y];
}

function localPoint(svg: SVGSVGElement, e: MouseEvent): [number, number] {
  const r = svg.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

// ---- line chart ------------------------------------------------------------------------------------

export interface Series { name: string; color?: string; points: { x: number; y: number; id?: string }[] }
export interface LinePoint { series: number; index: number; id?: string }
export interface LineChartOpts {
  series: Series[];
  xKind: 'time' | 'number' | 'index';
  xLabel?: string;
  yFormat?: (n: number) => string;
  xFormat?: (n: number) => string;
  /** Step-after lines (value holds until the next point). */
  step?: boolean;
  /** Fill under each line. */
  area?: boolean;
  onClick?(p: LinePoint): void;
  /** Drag horizontally to select an x range; double-click (or Escape) clears it with null. */
  onBrush?(range: [number, number] | null): void;
  /** Draws a vertical marker at this x (e.g. the selected snapshot). */
  highlightX?: number | null;
}

interface LP { x: number; y: number; id?: string; i: number }

function nearestIndex(pts: LP[], x: number): number {
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].x < x) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(pts[lo - 1].x - x) <= Math.abs(pts[lo].x - x)) return lo - 1;
  return lo;
}

export function lineChart(host: HTMLElement, opts: LineChartOpts): Handle<LineChartOpts> {
  let o: LineChartOpts = { ...opts };
  let ser: { name: string; color: string; pts: LP[] }[] = [];
  const hidden = new Set<number>();
  let brush: [number, number] | null = null;
  let focusX: number | null = null;
  let geo: { sx: Scale; sy: Scale; left: number; top: number; pw: number; ph: number; vis: number[]; xs: number[] } | null = null;
  let cross: SVGLineElement | null = null;
  let hoverG: SVGGElement | null = null;
  let brushRect: SVGRectElement | null = null;

  const prep = () => {
    ser = o.series.map((s, k) => ({
      name: s.name,
      color: s.color ?? PALETTE[k % PALETTE.length],
      pts: s.points.map((p, i) => ({ ...p, i })).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).sort((a, b) => a.x - b.x || a.i - b.i),
    }));
  };
  const fmtY = () => o.yFormat ?? formatCount;
  const fmtX = (v: number) => (o.xFormat ? o.xFormat(v) : o.xKind === 'time' ? formatTime(v) : formatCount(v));

  const draw = (w: number, hRaw: number) => {
    const h = plotHeight(hRaw);
    const svg = f.svg;
    svg.replaceChildren();
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    geo = null;
    const vis = ser.map((_, k) => k).filter((k) => !hidden.has(k) && ser[k].pts.length);
    if (!vis.length) return emptyMessage(svg, w, h);

    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (const k of vis) for (const p of ser[k].pts) {
      if (p.x < xmin) xmin = p.x;
      if (p.x > xmax) xmax = p.x;
      if (p.y < ymin) ymin = p.y;
      if (p.y > ymax) ymax = p.y;
    }
    if (xmin === xmax) { const pad = o.xKind === 'time' ? 60_000 : 1; xmin -= pad; xmax += pad; }
    const top = 10, right = 16, bottom = 24 + (o.xLabel ? 16 : 0);
    const yCount = Math.max(2, Math.floor((h - top - bottom) / 36));
    const bytes = o.yFormat === formatBytes;
    const [y0, y1] = niceDomain(Math.min(0, ymin), Math.max(0, ymax), yCount, bytes);
    const yt = niceTicks(y0, y1, yCount, bytes);
    const left = Math.ceil(Math.max(...yt.map((v) => textWidth(fmtY()(v))))) + 14;
    const pw = Math.max(10, w - left - right);
    const ph = Math.max(10, h - top - bottom);
    const sx = linear([xmin, xmax], [left, left + pw]);
    const sy = linear([y0, y1], [top + ph, top]);

    yGrid(svg, yt, sy, left, left + pw, fmtY());
    const axisY = top + ph + 0.5;
    svgEl('line', { x1: left, x2: left + pw, y1: axisY, y2: axisY, class: 'ivz-axis' }, svg);
    const xCount = Math.max(2, Math.floor(pw / 90));
    const xt = o.xKind === 'time'
      ? timeTicks(xmin, xmax, xCount).map((t) => ({ x: sx(t.value), label: o.xFormat ? o.xFormat(t.value) : t.label }))
      : niceTicks(xmin, xmax, xCount).filter((v) => o.xKind !== 'index' || Number.isInteger(v)).map((v) => ({ x: sx(v), label: (o.xFormat ?? formatCount)(v) }));
    const tg = svgEl('g', {}, svg);
    for (const t of xt) svgEl('line', { x1: Math.round(t.x) + 0.5, x2: Math.round(t.x) + 0.5, y1: axisY, y2: axisY + 4, class: 'ivz-axis' }, tg);
    xLabels(tg, xt, axisY + 15, 0, w - 2);
    if (o.xLabel) svgText(svg, left + pw / 2, h - 4, o.xLabel, 'ivz-axis-label', { 'text-anchor': 'middle' });

    brushRect = svgEl('rect', { class: 'ivz-brush', y: top, height: ph, x: 0, width: 0, visibility: 'hidden' }, svg);
    if (brush) showBrush(sx(brush[0]), sx(brush[1]));
    if (o.highlightX != null && o.highlightX >= xmin && o.highlightX <= xmax) {
      const x = Math.round(sx(o.highlightX)) + 0.5;
      svgEl('line', { x1: x, x2: x, y1: top, y2: top + ph, class: 'ivz-highlight' }, svg);
    }

    const base = sy(y0 <= 0 && y1 >= 0 ? 0 : y0);
    for (const k of vis) {
      const s = ser[k];
      const g = svgEl('g', { class: 'ivz-series' }, svg);
      let d = '';
      s.pts.forEach((p, i) => {
        const x = sx(p.x).toFixed(1), y = sy(p.y).toFixed(1);
        d += i === 0 ? `M${x},${y}` : o.step ? `H${x}V${y}` : `L${x},${y}`;
      });
      if (o.area) {
        const first = sx(s.pts[0].x).toFixed(1), last = sx(s.pts[s.pts.length - 1].x).toFixed(1);
        paint(svgEl('path', { d: `${d}L${last},${base.toFixed(1)}L${first},${base.toFixed(1)}Z`, class: 'ivz-area' }, g), 'fill', s.color);
      }
      paint(svgEl('path', { d, class: 'ivz-line' }, g), 'stroke', s.color);
      if (s.pts.length <= 60) for (const p of s.pts) paint(svgEl('circle', { cx: sx(p.x), cy: sy(p.y), r: 2.5, class: 'ivz-dot' }, g), 'fill', s.color);
    }

    cross = svgEl('line', { class: 'ivz-cross', y1: top, y2: top + ph, visibility: 'hidden' }, svg);
    hoverG = svgEl('g', { class: 'ivz-hover' }, svg);
    svgEl('rect', { class: 'ivz-overlay', x: left, y: top, width: pw, height: ph }, svg);
    const xs = [...new Set(vis.flatMap((k) => ser[k].pts.map((p) => p.x)))].sort((a, b) => a - b);
    geo = { sx, sy, left, top, pw, ph, vis, xs };
  };

  const showBrush = (a: number, b: number) => {
    if (!brushRect || !geo) return;
    const x0 = Math.max(geo.left, Math.min(a, b)), x1 = Math.min(geo.left + geo.pw, Math.max(a, b));
    brushRect.setAttribute('x', String(x0));
    brushRect.setAttribute('width', String(Math.max(0, x1 - x0)));
    brushRect.setAttribute('visibility', 'visible');
  };

  /** Points of every visible series nearest to data x. */
  const hitsAt = (x: number) => geo ? geo.vis.map((k) => { const p = ser[k].pts[nearestIndex(ser[k].pts, x)]; return { k, p }; }) : [];

  const hover = (px: number, py: number | null) => {
    if (!geo || !cross || !hoverG) return null;
    const { sx, sy } = geo;
    let bx = 0, bd = Infinity;
    for (const k of geo.vis) {
      const p = ser[k].pts[nearestIndex(ser[k].pts, sx.invert(px))];
      const d = Math.abs(sx(p.x) - px);
      if (d < bd) { bd = d; bx = p.x; }
    }
    const hits = hitsAt(bx);
    const cx = sx(bx);
    cross.setAttribute('x1', String(cx));
    cross.setAttribute('x2', String(cx));
    cross.setAttribute('visibility', 'visible');
    hoverG.replaceChildren();
    for (const { k, p } of hits) paint(svgEl('circle', { cx: sx(p.x), cy: sy(p.y), r: 4.5, class: 'ivz-hover-dot' }, hoverG), 'fill', ser[k].color);
    const tip: TipContent = { title: fmtX(bx), rows: hits.map(({ k, p }) => ({ label: ser[k].name, value: fmtY()(p.y), color: ser[k].color })) };
    const ty = py ?? Math.min(...hits.map((h) => sy(h.p.y)));
    f.tip.show(tip, ...clientPoint(f.svg, cx, ty));
    // The hit closest to the pointer vertically is the one a click selects.
    const target = py == null ? hits[0] : hits.reduce((a, b) => (Math.abs(sy(b.p.y) - py) < Math.abs(sy(a.p.y) - py) ? b : a));
    return { x: bx, target };
  };

  const unhover = () => {
    cross?.setAttribute('visibility', 'hidden');
    hoverG?.replaceChildren();
    f.tip.hide();
  };

  const click = (t: { k: number; p: LP } | undefined) => {
    if (t && o.onClick) o.onClick({ series: t.k, index: t.p.i, id: t.p.id });
  };

  const drawLegend = () => {
    const lg = f.legend;
    lg.replaceChildren();
    lg.hidden = ser.length < 2;
    ser.forEach((s, k) => {
      const b = htmlEl('button', 'ivz-legend-item', lg);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(!hidden.has(k)));
      paint(htmlEl('span', 'ivz-swatch', b), 'background', s.color);
      b.append(s.name);
      b.addEventListener('click', () => {
        if (hidden.has(k)) hidden.delete(k); else hidden.add(k);
        drawLegend();
        f.redraw();
      });
    });
  };

  const f = mount(host, 'line', o.series.map((s) => s.name).join(', ') || 'Line chart', draw);
  const svg = f.svg;
  let drag: { start: number; id: number; moved: boolean } | null = null;

  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !geo) return;
    const [px] = localPoint(svg, e);
    if (px < geo.left || px > geo.left + geo.pw) return;
    drag = { start: px, id: e.pointerId, moved: false };
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener('pointermove', (e) => {
    if (!geo) return;
    const [px, py] = localPoint(svg, e);
    if (drag && o.onBrush) {
      if (Math.abs(px - drag.start) > 3) drag.moved = true;
      if (drag.moved) { showBrush(drag.start, px); unhover(); return; }
    }
    if (px < geo.left || px > geo.left + geo.pw || py < geo.top || py > geo.top + geo.ph) { if (!drag) unhover(); return; }
    hover(px, py);
  });
  svg.addEventListener('pointerup', (e) => {
    if (!drag || !geo) return;
    const [px, py] = localPoint(svg, e);
    const d = drag;
    drag = null;
    if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
    if (d.moved && o.onBrush) {
      const a = geo.sx.invert(Math.max(geo.left, Math.min(d.start, px)));
      const b = geo.sx.invert(Math.min(geo.left + geo.pw, Math.max(d.start, px)));
      brush = [a, b];
      o.onBrush(brush);
    } else {
      click(hover(px, py)?.target);
    }
  });
  svg.addEventListener('pointerleave', () => { if (!drag) unhover(); });
  svg.addEventListener('dblclick', () => {
    if (!brush) return;
    brush = null;
    brushRect?.setAttribute('visibility', 'hidden');
    o.onBrush?.(null);
  });
  f.plot.addEventListener('keydown', (e) => {
    if (!geo || !geo.xs.length) return;
    const xs = geo.xs;
    let i = focusX == null ? -1 : nearestIndex(xs.map((x, j) => ({ x, y: 0, i: j })), focusX);
    if (e.key === 'ArrowRight') i = Math.min(xs.length - 1, i + 1);
    else if (e.key === 'ArrowLeft') i = i < 0 ? xs.length - 1 : Math.max(0, i - 1);
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = xs.length - 1;
    else if ((e.key === 'Enter' || e.key === ' ') && focusX != null) { e.preventDefault(); click(hitsAt(focusX)[0]); return; }
    else if (e.key === 'Escape') {
      unhover();
      focusX = null;
      if (brush) { brush = null; brushRect?.setAttribute('visibility', 'hidden'); o.onBrush?.(null); }
      return;
    } else return;
    e.preventDefault();
    focusX = xs[i];
    hover(geo.sx(focusX), null);
  });

  prep();
  drawLegend();
  f.redraw();
  return {
    update(p) {
      o = { ...o, ...p };
      if (p.series) { prep(); for (const k of [...hidden]) if (k >= ser.length) hidden.delete(k); drawLegend(); }
      f.redraw();
    },
    destroy: () => f.destroy(),
  };
}

// ---- bar chart -------------------------------------------------------------------------------------

export interface BarDatum {
  label: string;
  value: number;
  color?: string;
  id?: string;
  /** Tooltip heading; defaults to the label. */
  title?: string;
  /** Stacked segments; when present their sum is the bar length. */
  stack?: { value: number; color: string; name: string }[];
}
export interface BarChartOpts {
  data: BarDatum[];
  horizontal?: boolean;
  yFormat?: (n: number) => string;
  onClick?(d: BarDatum): void;
  /** A reference line across the value axis, e.g. the target file size. */
  markerX?: { value: number; label: string };
}

const barTotal = (d: BarDatum) => (d.stack ? d.stack.reduce((s, x) => s + x.value, 0) : d.value);

/** Keyboard/hover wiring shared by bar-like charts: items are `.ivz-item[data-i]` groups. */
function wireItems(f: Frame, count: () => number, tipFor: (i: number) => TipContent, anchor: (i: number) => [number, number], activate: (i: number) => void): void {
  let focus = -1;
  const mark = (i: number) => {
    for (const e of f.svg.querySelectorAll('.ivz-item.ivz-active')) e.classList.remove('ivz-active');
    if (i >= 0) f.svg.querySelector(`.ivz-item[data-i="${i}"]`)?.classList.add('ivz-active');
  };
  const itemOf = (e: Event) => {
    const g = (e.target as Element).closest?.('.ivz-item');
    return g ? Number(g.getAttribute('data-i')) : -1;
  };
  f.svg.addEventListener('pointermove', (e) => {
    const i = itemOf(e);
    mark(i);
    if (i < 0) f.tip.hide(); else f.tip.show(tipFor(i), e.clientX, e.clientY);
  });
  f.svg.addEventListener('pointerleave', () => { mark(-1); f.tip.hide(); });
  f.svg.addEventListener('click', (e) => { const i = itemOf(e); if (i >= 0) activate(i); });
  f.plot.addEventListener('keydown', (e) => {
    const n = count();
    if (!n) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') focus = Math.min(n - 1, focus + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') focus = focus < 0 ? n - 1 : Math.max(0, focus - 1);
    else if (e.key === 'Home') focus = 0;
    else if (e.key === 'End') focus = n - 1;
    else if ((e.key === 'Enter' || e.key === ' ') && focus >= 0) { e.preventDefault(); activate(focus); return; }
    else if (e.key === 'Escape') { focus = -1; mark(-1); f.tip.hide(); return; }
    else return;
    e.preventDefault();
    mark(focus);
    const [x, y] = anchor(focus);
    f.tip.show(tipFor(focus), ...clientPoint(f.svg, x, y));
    f.svg.querySelector(`.ivz-item[data-i="${focus}"]`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });
}

function markerLine(svg: SVGSVGElement, horizontalAxis: boolean, pos: number, from: number, to: number, label: string, maxX = Infinity): void {
  const p = Math.round(pos) + 0.5;
  if (horizontalAxis) {
    svgEl('line', { x1: p, x2: p, y1: from, y2: to, class: 'ivz-marker' }, svg);
    const flip = p + 4 + textWidth(label, 10.5) > maxX;
    svgText(svg, flip ? p - 4 : p + 4, from + 10, label, 'ivz-marker-label', { 'text-anchor': flip ? 'end' : 'start' });
  } else {
    svgEl('line', { x1: from, x2: to, y1: p, y2: p, class: 'ivz-marker' }, svg);
    svgText(svg, to - 2, p - 4, label, 'ivz-marker-label', { 'text-anchor': 'end' });
  }
}

export function barChart(host: HTMLElement, opts: BarChartOpts): Handle<BarChartOpts> {
  let o: BarChartOpts = { ...opts };
  let anchors: [number, number][] = [];
  const fmt = () => o.yFormat ?? formatCount;

  const draw = (w: number, hRaw: number) => {
    const svg = f.svg;
    svg.replaceChildren();
    anchors = [];
    const data = o.data;
    let h = plotHeight(hRaw);
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    if (!data.length) return emptyMessage(svg, w, h);
    const totals = data.map(barTotal);
    const lo = Math.min(0, ...totals, o.markerX?.value ?? 0);
    const hi = Math.max(0, ...totals, o.markerX?.value ?? 0);
    const top = 10, right = 16;

    if (o.horizontal) {
      const n = data.length;
      const bottom = 24;
      const band = Math.max(20, (h - top - bottom) / n);
      h = Math.max(h, Math.ceil(top + bottom + band * n));
      if (h > plotHeight(hRaw)) w = Math.max(10, w - 12); // leave room for the vertical scrollbar
      svg.setAttribute('width', String(w));
      svg.setAttribute('height', String(h));
      const labelMax = Math.max(40, w * 0.35);
      const labels = data.map((d) => truncate(d.label, labelMax));
      const left = Math.ceil(Math.max(...labels.map((l) => textWidth(l)))) + 14;
      const valueRoom = 48;
      const pw = Math.max(10, w - left - right - valueRoom);
      const ph = band * n;
      const count = Math.max(2, Math.floor(pw / 80));
      const [d0, d1] = niceDomain(lo, hi, count, fmt() === formatBytes);
      const sv = linear([d0, d1], [left, left + pw]);
      xGrid(svg, niceTicks(d0, d1, count, fmt() === formatBytes), sv, top, top + ph, fmt());
      const bh = Math.min(22, band * 0.7);
      data.forEach((d, i) => {
        const y = top + i * band;
        const g = svgEl('g', { class: 'ivz-item ivz-bar', 'data-i': i }, svg);
        svgEl('rect', { class: 'ivz-hit', x: 0, y, width: w, height: band }, g);
        svgText(g, left - 8, y + band / 2 + 4, labels[i], 'ivz-tick ivz-bar-label', { 'text-anchor': 'end' });
        const by = y + (band - bh) / 2;
        segments(d).forEach((s) => {
          const x0 = sv(s.from), x1 = sv(s.from + s.value);
          paint(svgEl('rect', { class: 'ivz-bar-rect', x: Math.min(x0, x1), y: by, width: Math.max(1, Math.abs(x1 - x0)), height: bh }, g), 'fill', s.color);
        });
        const end = sv(totals[i]);
        svgText(g, Math.max(end, sv(0)) + 4, by + bh / 2 + 4, fmt()(totals[i]), 'ivz-tick ivz-value');
        anchors.push([end, by]);
      });
      if (o.markerX) markerLine(svg, true, sv(o.markerX.value), top, top + ph, o.markerX.label, w - 2);
      return;
    }

    const n = data.length;
    const yCount = Math.max(2, Math.floor((h - 60) / 36));
    const [d0, d1] = niceDomain(lo, hi, yCount, fmt() === formatBytes);
    const yt = niceTicks(d0, d1, yCount, fmt() === formatBytes);
    const left = Math.ceil(Math.max(...yt.map((v) => textWidth(fmt()(v))))) + 14;
    const pw = Math.max(10, w - left - right);
    const band = pw / n;
    const fullW = Math.max(...data.map((d) => textWidth(d.label)));
    const rotate = fullW > band - 6;
    const labels = data.map((d) => (rotate ? truncate(d.label, 110) : d.label));
    const labW = Math.max(...labels.map((l) => textWidth(l)));
    const bottom = rotate ? Math.ceil(labW * 0.71) + 18 : 24;
    const every = rotate ? Math.max(1, Math.ceil(13 / (band * 0.71))) : 1; // 45° labels need ~13px between baselines
    const ph = Math.max(10, h - top - bottom);
    const sv = linear([d0, d1], [top + ph, top]);
    yGrid(svg, yt, sv, left, left + pw, fmt());
    const bw = Math.max(1, Math.min(band * 0.72, 56));
    data.forEach((d, i) => {
      const cx = left + band * (i + 0.5);
      const g = svgEl('g', { class: 'ivz-item ivz-bar', 'data-i': i }, svg);
      svgEl('rect', { class: 'ivz-hit', x: left + band * i, y: top, width: band, height: ph + bottom }, g);
      segments(d).forEach((s) => {
        const y0 = sv(s.from), y1 = sv(s.from + s.value);
        paint(svgEl('rect', { class: 'ivz-bar-rect', x: cx - bw / 2, y: Math.min(y0, y1), width: bw, height: Math.max(1, Math.abs(y1 - y0)) }, g), 'fill', s.color);
      });
      if (i % every === 0) {
        const ly = top + ph + 14;
        if (rotate) svgText(g, cx + 3, ly - 4, labels[i], 'ivz-tick ivz-bar-label', { 'text-anchor': 'end', transform: `rotate(-45 ${cx + 3} ${ly - 4})` });
        else svgText(g, cx, ly, labels[i], 'ivz-tick ivz-bar-label', { 'text-anchor': 'middle' });
      }
      anchors.push([cx, sv(totals[i])]);
    });
    svgEl('line', { x1: left, x2: left + pw, y1: top + ph + 0.5, y2: top + ph + 0.5, class: 'ivz-axis' }, svg);
    if (o.markerX) markerLine(svg, false, sv(o.markerX.value), left, left + pw, o.markerX.label);
  };

  const segments = (d: BarDatum) => {
    if (!d.stack) return [{ from: 0, value: d.value, color: d.color ?? PALETTE[0] }];
    let acc = 0;
    return d.stack.map((s) => { const r = { from: acc, value: s.value, color: s.color }; acc += s.value; return r; });
  };

  const tipFor = (i: number): TipContent => {
    const d = o.data[i];
    const rows = d.stack
      ? [...d.stack.map((s) => ({ label: s.name, value: fmt()(s.value), color: s.color })), { label: 'Total', value: fmt()(barTotal(d)) }]
      : [{ label: d.title ? d.label : 'Value', value: fmt()(d.value), color: d.color ?? PALETTE[0] }];
    return { title: d.title ?? d.label, rows };
  };

  const f = mount(host, 'bar', 'Bar chart', draw);
  wireItems(f, () => o.data.length, tipFor, (i) => anchors[i] ?? [0, 0], (i) => o.onClick?.(o.data[i]));
  f.redraw();
  return { update(p) { o = { ...o, ...p }; f.redraw(); }, destroy: () => f.destroy() };
}

// ---- histogram -------------------------------------------------------------------------------------

export interface HistogramOpts {
  values: number[];
  /** Power-of-two bins (good for file sizes); otherwise about 20 equal-width bins. */
  log2?: boolean;
  format?: (n: number) => string;
  marker?: { value: number; label: string };
  color?: string;
  onClick?(range: [number, number]): void;
}

export function histogram(host: HTMLElement, opts: HistogramOpts): Handle<HistogramOpts> {
  let o: HistogramOpts = { ...opts };
  let bins: Bin[] = [];
  let anchors: [number, number][] = [];
  const fmt = () => o.format ?? formatCount;
  const binIt = () => {
    bins = o.log2 ? log2Bins(o.values) : linearBins(o.values, 20);
    // Extend power-of-two bins (empty) up to the marker, so a far-away target shows how far off the files are.
    const mk = o.marker?.value;
    if (o.log2 && mk && bins.length) {
      while (bins[bins.length - 1].hi <= mk && bins.length < 48) { const last = bins[bins.length - 1]; bins.push({ lo: last.hi, hi: last.hi * 2, count: 0 }); }
    }
  };

  /** Position of a value in bin-index space (bins are equal width on screen). */
  const binPos = (v: number): number => {
    if (!bins.length) return 0;
    for (let i = 0; i < bins.length; i++) {
      const b = bins[i];
      if (v < b.hi || i === bins.length - 1) {
        if (v < b.lo) return i;
        const frac = o.log2 && b.lo > 0 ? Math.log2(v / b.lo) / Math.log2(b.hi / b.lo) : (v - b.lo) / (b.hi - b.lo);
        return i + Math.min(1, Math.max(0, frac));
      }
    }
    return bins.length;
  };

  const draw = (w: number, hRaw: number) => {
    const h = plotHeight(hRaw);
    const svg = f.svg;
    svg.replaceChildren();
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    anchors = [];
    if (!bins.length) return emptyMessage(svg, w, h);
    const top = 16, right = 16, bottom = 24;
    const yCount = Math.max(2, Math.floor((h - top - bottom) / 36));
    const [, d1] = niceDomain(0, Math.max(1, ...bins.map((b) => b.count)), yCount);
    const yt = niceTicks(0, d1, yCount);
    const left = Math.ceil(Math.max(...yt.map((v) => textWidth(formatCount(v))))) + 14;
    const pw = Math.max(10, w - left - right);
    const ph = Math.max(10, h - top - bottom);
    const sx = linear([0, bins.length], [left, left + pw]);
    const sy = linear([0, d1], [top + ph, top]);
    yGrid(svg, yt, sy, left, left + pw, formatCount);
    const color = o.color ?? PALETTE[0];
    bins.forEach((b, i) => {
      const x0 = sx(i), x1 = sx(i + 1);
      const g = svgEl('g', { class: 'ivz-item ivz-bin', 'data-i': i }, svg);
      svgEl('rect', { class: 'ivz-hit', x: x0, y: top, width: x1 - x0, height: ph }, g);
      const y = sy(b.count);
      if (b.count > 0) paint(svgEl('rect', { class: 'ivz-bar-rect', x: x0 + 0.5, y, width: Math.max(1, x1 - x0 - 1), height: Math.max(1, top + ph - y) }, g), 'fill', color);
      anchors.push([(x0 + x1) / 2, y]);
    });
    const axisY = top + ph + 0.5;
    svgEl('line', { x1: left, x2: left + pw, y1: axisY, y2: axisY, class: 'ivz-axis' }, svg);
    const edges = [...bins.map((b, i) => ({ x: sx(i), label: fmt()(b.lo) })), { x: sx(bins.length), label: fmt()(bins[bins.length - 1].hi) }];
    xLabels(svg, edges, axisY + 15, 0, w - 2);
    if (o.marker) markerLine(svg, true, sx(binPos(o.marker.value)), top - 6, top + ph, o.marker.label, w - 2);
  };

  const tipFor = (i: number): TipContent => {
    const b = bins[i];
    const total = bins.reduce((s, x) => s + x.count, 0) || 1;
    return { title: `${fmt()(b.lo)} – ${fmt()(b.hi)}`, rows: [{ label: 'Count', value: formatCount(b.count) }, { label: 'Share', value: `${((b.count / total) * 100).toFixed(1)}%` }] };
  };

  const f = mount(host, 'histogram', 'Histogram', draw);
  wireItems(f, () => bins.length, tipFor, (i) => anchors[i] ?? [0, 0], (i) => o.onClick?.([bins[i].lo, bins[i].hi]));
  binIt();
  f.redraw();
  return {
    update(p) { o = { ...o, ...p }; if (p.values || p.log2 !== undefined) binIt(); f.redraw(); },
    destroy: () => f.destroy(),
  };
}

// ---- heatmap ---------------------------------------------------------------------------------------

export interface HeatCell { r: number; c: number; v: number; title?: string }
export interface HeatmapOpts {
  rows: string[];
  cols: string[];
  cells: HeatCell[];
  format?: (n: number) => string;
  /** Cell colour at full intensity (opacity scales with the value). */
  color?: string;
  onClick?(cell: HeatCell): void;
}

export function heatmap(host: HTMLElement, opts: HeatmapOpts): Handle<HeatmapOpts> {
  let o: HeatmapOpts = { ...opts };
  let anchors: [number, number][] = [];
  const fmt = () => o.format ?? formatCount;

  const draw = (w: number, hRaw: number) => {
    const svg = f.svg;
    svg.replaceChildren();
    anchors = [];
    const { rows, cols, cells } = o;
    if (!rows.length || !cols.length) {
      svg.setAttribute('width', String(w));
      svg.setAttribute('height', String(plotHeight(hRaw)));
      return emptyMessage(svg, w, plotHeight(hRaw));
    }
    const rowLabels = rows.map((r) => truncate(r, Math.max(60, w * 0.3)));
    const colLabels = cols.map((c) => truncate(c, 110));
    // Rotated column labels lean left over the row labels; keep room for the first one.
    const left = Math.ceil(Math.max(...rowLabels.map((l) => textWidth(l)), Math.max(...colLabels.map((l) => textWidth(l))) * 0.71 - 8)) + 12;
    const cw = Math.max(14, Math.min(64, (w - left - 12) / cols.length));
    const rotate = Math.max(...colLabels.map((l) => textWidth(l))) > cw - 4;
    const top = (rotate ? Math.ceil(Math.max(...colLabels.map((l) => textWidth(l))) * 0.71) + 14 : 22) + 4;
    const ch = Math.max(14, Math.min(28, cw));
    const width = Math.max(w - 12, left + cw * cols.length + 12);
    const height = top + ch * rows.length + 22;
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    let max = 0;
    for (const c of cells) if (c.v > max) max = c.v;
    const color = o.color ?? 'var(--ivz-heat)';

    rowLabels.forEach((l, r) => svgText(svg, left - 6, top + ch * r + ch / 2 + 4, l, 'ivz-tick', { 'text-anchor': 'end' }));
    const every = rotate ? Math.max(1, Math.ceil(13 / (cw * 0.71))) : 1;
    colLabels.forEach((l, c) => {
      if (c % every) return;
      const x = left + cw * c + cw / 2;
      if (rotate) svgText(svg, x, top - 6, l, 'ivz-tick', { 'text-anchor': 'end', transform: `rotate(45 ${x} ${top - 6})` });
      else svgText(svg, x, top - 8, l, 'ivz-tick', { 'text-anchor': 'middle' });
    });
    svgEl('rect', { class: 'ivz-heat-bg', x: left, y: top, width: cw * cols.length, height: ch * rows.length }, svg);
    cells.forEach((cell, i) => {
      const x = left + cell.c * cw, y = top + cell.r * ch;
      const g = svgEl('g', { class: 'ivz-item ivz-cell', 'data-i': i }, svg);
      const rect = svgEl('rect', { class: 'ivz-cell-rect', x: x + 0.5, y: y + 0.5, width: cw - 1, height: ch - 1 }, g);
      paint(rect, 'fill', color);
      rect.style.setProperty('fill-opacity', String(max > 0 ? 0.08 + 0.92 * Math.sqrt(Math.max(0, cell.v) / max) : 0.08));
      anchors.push([x + cw / 2, y]);
    });
    // Scale key under the grid.
    const ky = top + ch * rows.length + 14;
    svgText(svg, left, ky, `0`, 'ivz-tick');
    const steps = 5;
    for (let s = 0; s < steps; s++) {
      const r = svgEl('rect', { class: 'ivz-cell-rect', x: left + 14 + s * 14, y: ky - 9, width: 13, height: 10 }, svg);
      paint(r, 'fill', color);
      r.style.setProperty('fill-opacity', String(0.08 + 0.92 * Math.sqrt((s + 1) / steps)));
    }
    svgText(svg, left + 18 + steps * 14, ky, fmt()(max), 'ivz-tick');
  };

  const tipFor = (i: number): TipContent => {
    const c = o.cells[i];
    return { title: c.title ?? `${o.rows[c.r]} · ${o.cols[c.c]}`, rows: [{ label: 'Value', value: fmt()(c.v) }] };
  };

  const f = mount(host, 'heatmap', 'Heatmap', draw);
  wireItems(f, () => o.cells.length, tipFor, (i) => anchors[i] ?? [0, 0], (i) => o.onClick?.(o.cells[i]));
  f.redraw();
  return { update(p) { o = { ...o, ...p }; f.redraw(); }, destroy: () => f.destroy() };
}
