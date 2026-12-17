// Small DOM helpers shared by the SVG components: element factories, a hover tooltip and a resize hook.

const NS = 'http://www.w3.org/2000/svg';
type Attrs = Record<string, string | number | undefined>;

/** Create an SVG element with attributes, optionally appended to `parent`. */
export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs = {}, parent?: Element): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
}

/** Create an HTML element with a class, optionally appended to `parent`. */
export function htmlEl<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', parent?: Element, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
}

/** Text element; `cls` picks the styling (see svg.css). */
export function svgText(parent: Element, x: number, y: number, text: string, cls: string, attrs: Attrs = {}): SVGTextElement {
  const t = svgEl('text', { x, y, class: cls, ...attrs }, parent);
  t.textContent = text;
  return t;
}

/**
 * Colours go through the style object rather than attributes: presentation attributes do not accept var(),
 * and CSSOM writes are allowed under the webview CSP.
 */
export function paint(e: SVGElement | HTMLElement, prop: 'fill' | 'stroke' | 'background' | 'color', color: string): void {
  e.style.setProperty(prop, color);
}

/** Approximate rendered width of a label (11px UI font), used for layout without measuring. */
export function textWidth(s: string, px = 11): number {
  let w = 0;
  for (const ch of s) w += /[\sil.,:;'|!]/.test(ch) ? 0.3 : /[A-Z0-9mwMW_]/.test(ch) ? 0.68 : 0.56;
  return w * px;
}

/** Shorten to fit `maxPx`, with an ellipsis. */
export function truncate(s: string, maxPx: number, px = 11): string {
  if (textWidth(s, px) <= maxPx) return s;
  let out = s;
  while (out.length > 1 && textWidth(out + '…', px) > maxPx) out = out.slice(0, -1);
  return out + '…';
}

/**
 * Calls `cb(width, height)` whenever the element's size changes, at most once per frame. The size at the
 * time of the call counts as seen, so callers draw the first frame themselves.
 */
export function observeSize(e: HTMLElement, cb: (w: number, h: number) => void): () => void {
  let w = e.clientWidth;
  let h = e.clientHeight;
  let frame = 0;
  const check = () => {
    frame = 0;
    const nw = e.clientWidth;
    const nh = e.clientHeight;
    if (nw === w && nh === h) return;
    w = nw;
    h = nh;
    if (w > 0) cb(w, h);
  };
  const ro = new ResizeObserver(() => { if (!frame) frame = requestAnimationFrame(check); });
  ro.observe(e);
  return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
}

/** Rich tooltip content: a heading and label/value rows with optional colour swatches. */
export interface TipContent { title?: string; rows?: { label: string; value?: string; color?: string }[]; note?: string }

/** A floating tooltip div (position: fixed, so scroll containers do not clip it). */
export class Tooltip {
  readonly el: HTMLDivElement;
  constructor() {
    this.el = htmlEl('div', 'ivz-tooltip');
    this.el.setAttribute('role', 'tooltip');
    this.el.hidden = true;
    document.body.appendChild(this.el);
  }

  /** Show `content` near the viewport point (x, y), flipping to stay on screen. */
  show(content: string | Node | TipContent, x: number, y: number): void {
    this.el.replaceChildren();
    if (typeof content === 'string') this.el.textContent = content;
    else if (content instanceof Node) this.el.appendChild(content);
    else this.el.appendChild(renderTip(content));
    this.el.hidden = false;
    const r = this.el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let left = x + 14;
    let top = y + 14;
    if (left + r.width > vw - 4) left = Math.max(4, x - 14 - r.width);
    if (top + r.height > vh - 4) top = Math.max(4, y - 14 - r.height);
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  hide(): void { this.el.hidden = true; }
  destroy(): void { this.el.remove(); }
}

function renderTip(c: TipContent): HTMLElement {
  const root = htmlEl('div');
  if (c.title) htmlEl('div', 'ivz-tip-title', root, c.title);
  if (c.rows?.length) {
    const table = htmlEl('div', 'ivz-tip-rows', root);
    for (const r of c.rows) {
      const label = htmlEl('span', 'ivz-tip-label', table);
      if (r.color) paint(htmlEl('span', 'ivz-swatch', label), 'background', r.color);
      label.append(r.label);
      htmlEl('span', 'ivz-tip-value', table, r.value ?? '');
    }
  }
  if (c.note) htmlEl('div', 'ivz-tip-note', root, c.note);
  return root;
}

/** Default series colours, resolved through CSS variables defined in svg.css. */
export const PALETTE = ['var(--ivz-c0)', 'var(--ivz-c1)', 'var(--ivz-c2)', 'var(--ivz-c3)', 'var(--ivz-c4)', 'var(--ivz-c5)'];
