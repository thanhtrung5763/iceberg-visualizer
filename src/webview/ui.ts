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
