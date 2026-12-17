// Small UI primitives: element helpers, context menus, key/value tables.

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export interface MenuItem { label: string; action: () => void; disabled?: boolean; danger?: boolean }

export function contextMenu(x: number, y: number, items: (MenuItem | '-')[]) {
  document.querySelector('.menu')?.remove();
  const menu = el('div', 'menu');
  for (const it of items) {
    if (it === '-') { menu.append(el('div', 'menu-sep')); continue; }
    const b = el('button', `menu-item${it.danger ? ' danger' : ''}`, it.label);
    b.disabled = !!it.disabled;
    b.addEventListener('click', () => { menu.remove(); it.action(); });
    menu.append(b);
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 4)}px`;
  const away = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
    if (e.target instanceof Node && menu.contains(e.target)) return;
    menu.remove();
    removeEventListener('mousedown', away, true);
    removeEventListener('keydown', away, true);
    removeEventListener('blur', away);
  };
  addEventListener('mousedown', away, true);
  addEventListener('keydown', away, true);
  addEventListener('blur', away);
}

/** Element with children. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: (Node | string | null | undefined | false)[]) {
  const e = el(tag, cls);
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

/** Two-column key/value table. Values may be nodes. */
export function kvTable(rows: [string, Node | string | number | null | undefined][], cls = 'kv'): HTMLTableElement {
  const t = el('table', cls);
  for (const [k, v] of rows) {
    if (v === undefined) continue;
    const tr = el('tr');
    tr.append(el('th', '', k));
    const td = el('td');
    if (v instanceof Node) td.append(v); else td.textContent = v === null ? '—' : String(v);
    tr.append(td);
    t.append(tr);
  }
  return t;
}

/** A link-styled button. */
export function link(text: string, onClick: () => void, title?: string) {
  const b = el('button', 'link', text);
  if (title) b.title = title;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

export function section(title: string, ...children: (Node | string | null | undefined | false)[]) {
  return h('section', 'section', el('h3', '', title), ...children);
}

export function badge(text: string, cls = '') { return el('span', `badge ${cls}`.trim(), text); }

// ---- shared design components (see "shared components" in style.css) -------------------------------
// Every view uses these so the tabs look and behave alike: a toolbar with a search box and tool buttons,
// coloured kind icons, stat cards, a details panel with a header, a resizable split, empty and loading states.

/** Search box with an icon, an optional match count and `/` to focus (wire the key with `focusOnSlash`). */
export function searchBox(placeholder: string, value = '') {
  const input = el('input', 'filter');
  input.placeholder = placeholder;
  input.value = value;
  const count = el('span', 'muted small tfilter-count');
  const wrap = h('div', 'tsearch', el('span', 'tsearch-icon', '⌕'), input);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; input.dispatchEvent(new Event('input')); }
  });
  return { wrap, input, count, setCount(n: number | null, noun = 'match') { count.textContent = n === null ? '' : `${n.toLocaleString()} ${noun}${n === 1 ? '' : noun.endsWith('h') ? 'es' : 's'}`; } };
}

/** `/` anywhere in `root` (outside inputs) focuses `input`. */
export function focusOnSlash(root: HTMLElement, input: HTMLInputElement) {
  root.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (e.key !== '/' || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
}

/** Outlined toolbar button. */
export function toolButton(label: string, title: string, onClick: () => void, cls = '') {
  const b = el('button', `tbtn ${cls}`.trim(), label);
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/** Segmented control: one of several options. */
export function segmented<T extends string>(options: [T, string][], value: T, onChange: (v: T) => void) {
  const wrap = el('div', 'tseg');
  const set = (v: T) => { for (const b of wrap.children) b.classList.toggle('on', (b as HTMLElement).dataset.v === v); };
  for (const [v, label] of options) {
    const b = el('button', '', label);
    b.dataset.v = v;
    b.addEventListener('click', () => { set(v); onChange(v); });
    wrap.append(b);
  }
  set(value);
  return Object.assign(wrap, { set });
}

/**
 * Coloured kind icon. Kinds with colours: version, snapshot, list, manifest, deletes, file, delete-file,
 * ref, schema, spec, stats, partition, field, root. `accent` overrides the colour (any CSS colour).
 */
export function kindIcon(kind: string, text: string, accent?: string, big = false) {
  const s = el('span', `tk tk-${kind}${big ? ' big' : ''}`, text);
  if (accent) s.style.setProperty('--k', accent);
  return s;
}

/** Row of stat cards; null/undefined values are left out, numbers are grouped. */
export function statCards(items: [string, string | number | null | undefined, string?][]) {
  return h('div', 'tstats', ...items.filter(([, v]) => v !== undefined && v !== null).map(([k, v, sub]) =>
    h('div', 'tstat',
      el('div', 'tstat-v', typeof v === 'number' || /^-?\d+$/.test(String(v)) ? Number(v).toLocaleString() : String(v)),
      el('div', 'tstat-k', k),
      sub ? el('div', 'tstat-sub', sub) : null)));
}

/** Header of a details panel: big kind icon, title, tags. */
export function detailHeader(icon: HTMLElement, title: string, ...tags: (Node | null | undefined | false)[]) {
  icon.classList.add('big');
  return h('div', 'tdetail-head', icon, h('div', 'tdetail-title', el('h3', '', title), h('div', 'ttags', ...tags)));
}

/** Empty state with an optional table of keyboard hints. */
export function emptyState(title: string, text: string, keys: [string, string][] = []) {
  return h('div', 'tempty',
    el('div', 'tempty-title', title),
    el('div', 'muted', text),
    keys.length ? h('table', 'tkeys', ...keys.map(([k, v]) => h('tr', '', h('td', '', el('kbd', '', k)), el('td', 'muted', v)))) : null);
}

/** Shimmering placeholder rows while something loads. */
export function skeleton(rows = 3, indent = 0) {
  return h('div', 'tskeleton', ...Array.from({ length: rows }, (_, i) => {
    const r = el('div', 'tskel-row');
    r.style.paddingLeft = `${indent}px`;
    const b = el('span', 'tskel-bar');
    b.style.width = `${[62, 48, 55, 40, 58][i % 5]}%`;
    r.append(b);
    return r;
  }));
}

/**
 * Main area and a resizable side panel. The width is kept with `save`. Returns the container;
 * `main` grows, `side` keeps its width (min 260px).
 */
export function resizableSplit(main: HTMLElement, side: HTMLElement, width: number, save: (w: number) => void) {
  const handle = el('div', 'tresize');
  handle.title = 'Drag to resize';
  side.classList.add('tside');
  side.style.width = `${width}px`;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = side.offsetWidth;
    const move = (ev: PointerEvent) => { side.style.width = `${Math.max(260, Math.min(900, w0 - (ev.clientX - x0)))}px`; };
    const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); save(side.offsetWidth); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
  main.classList.add('tmain-pane');
  return h('div', 'tsplit', main, handle, side);
}

/** Card with a title row (title, optional subtitle and actions) and content. */
export function card(title: string, ...children: (Node | string | null | undefined | false)[]) {
  return h('section', 'tcard', h('div', 'tcard-head', el('h3', '', title)), ...children);
}
/** Same as `card` with actions (links/buttons) on the right of the title. */
export function cardWith(title: string, actions: (Node | null | undefined | false)[], ...children: (Node | string | null | undefined | false)[]) {
  return h('section', 'tcard', h('div', 'tcard-head', el('h3', '', title), el('span', 'spacer'), ...actions), ...children);
}
