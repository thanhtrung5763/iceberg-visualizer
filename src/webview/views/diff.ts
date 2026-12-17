// Diff: what changed between two snapshots: files, records, bytes, partitions, schema and spec.
import { formatBytes } from '../../core/format';
import { diffSchemas } from '../../core/schemaDiff';
import type { FileRow, SnapshotDiff } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opBadge, shortId } from '../common';
import { call } from '../rpc';
import { badge, el, h, section } from '../ui';
import { baseName, contentBadge } from './fileDetail';

export const diffView: ViewDef = {
  id: 'diff',
  label: 'Diff',
  key: (ctx) => `${ctx.file}|${ctx.selected?.id}|${ctx.compare?.id}`,
  create(ctx) {
    const root = el('div', 'view diff-view');
    const m = ctx.meta;
    const b = ctx.selected;
    if (!b) { root.append(el('div', 'empty', 'Select a snapshot first.')); return { el: root }; }
    const parent = b.parentId ? m.snapshots.find((s) => s.id === b.parentId) ?? null : null;
    let a = ctx.compare ?? parent;
    // Show the older snapshot on the left.
    let right = b;
    if (a && a.sequenceNumber > right.sequenceNumber) [a, right] = [right, a];
    const pick = (value: string | null, onChange: (id: string) => void) => {
      const s = el('select');
      for (const x of [...m.snapshots].reverse()) s.append(new Option(`${shortId(x.id)} · #${x.sequenceNumber} ${x.operation}${x.id === m.currentSnapshotId ? ' (current)' : ''}`, x.id));
      if (value) s.value = value;
      s.addEventListener('change', () => onChange(s.value));
      return s;
    };
    const left = a;
    const head = h('div', 'toolbar-row', el('h3', '', 'Compare'), pick(left?.id ?? null, (id) => { ctx.select(right.id); ctx.select(id, true); }), el('span', 'muted', '→'),
      pick(right.id, (id) => { const keep = left?.id; ctx.select(id); if (keep) ctx.select(keep, true); }),
      el('span', 'muted small', 'Shift-click snapshots in the graph to choose them.'));
    root.append(head);
    if (!left) { root.append(el('div', 'empty', 'This is the first snapshot. Pick another one to compare with.')); return { el: root }; }
    const body = el('div', '', 'Reading manifests…');
    body.className = 'muted';
    root.append(body);
    void call('diff', { file: ctx.file, a: left.id, b: right.id }).then(
      (d) => { body.className = ''; body.replaceChildren(...renderDiff(ctx, d)); },
      (e) => { body.className = 'error'; body.textContent = (e as Error).message; },
    );
    return { el: root };
  },
};

function renderDiff(ctx: Ctx, d: SnapshotDiff): Node[] {
  const m = ctx.meta;
  const A = m.snapshots.find((s) => s.id === d.a)!, B = m.snapshots.find((s) => s.id === d.b)!;
  const delta = (add: number, rem: number, fmt: (n: number) => string) => h('div', 'card-value delta', el('span', 'plus', `+${fmt(add)}`), ' ', el('span', 'minus', `−${fmt(rem)}`));
  const card = (label: string, v: Node, sub: string) => h('div', 'card', el('div', 'card-label', label), v, el('div', 'card-sub', sub));
  const count = (n: number) => n.toLocaleString();
  // Path of commits between them, when B descends from A
  const byId = new Map(m.snapshots.map((s) => [s.id, s]));
  const path = [];
  for (let s = byId.get(d.b); s && s.id !== d.a; s = s.parentId ? byId.get(s.parentId) : undefined) path.push(s);
  const linear = path.length && path[path.length - 1].parentId === d.a;
  const schemaChanges = A.schemaId !== null && B.schemaId !== null && A.schemaId !== B.schemaId
    ? diffSchemas(m.schemas.find((s) => s.schemaId === A.schemaId)!, m.schemas.find((s) => s.schemaId === B.schemaId)!) : [];

  const parts = el('table', 'grid-table');
  parts.append(h('tr', '', el('th', '', 'Partition'), el('th', 'num', '+ files'), el('th', 'num', '− files'), el('th', 'num', '+ records'), el('th', 'num', '− records')));
  for (const p of d.partitions.slice(0, 200)) {
    const tr = h('tr', 'clickable', el('td', 'mono', p.partition || '(unpartitioned)'), el('td', 'num plus', fmtInt(p.addedFiles || null)), el('td', 'num minus', fmtInt(p.removedFiles || null)), el('td', 'num plus', fmtInt(p.addedRecords || null)), el('td', 'num minus', fmtInt(p.removedRecords || null)));
    parts.append(tr);
  }
  return [
    h('div', 'cards',
      card('Files', delta(d.addedCount, d.removedCount, count), `${count(d.unchanged)} unchanged`),
      card('Records', delta(d.records.added, d.records.removed, count), `net ${(d.records.added - d.records.removed).toLocaleString()}`),
      card('Bytes', delta(d.bytes.added, d.bytes.removed, formatBytes), `net ${formatBytes(d.bytes.added - d.bytes.removed)}`),
      card('Delete files', delta(d.deletes.added, d.deletes.removed, count), 'position, equality and DVs'),
      card('Commits between', el('div', 'card-value', linear ? String(path.length) : '—'), linear ? path.map((s) => s.operation).reverse().join(' → ') : 'not on one lineage'),
    ),
    linear && path.length <= 30 ? h('div', 'commit-path', ...path.reverse().map((s) => h('span', '', opBadge(s.operation), el('span', 'muted small', ` #${s.sequenceNumber} `)))) : null,
    schemaChanges.length ? section(`Schema #${A.schemaId} → #${B.schemaId}`, h('div', '', ...schemaChanges.map((c) => badge(`${c.kind} ${c.path}${c.from && c.to ? `: ${c.from} → ${c.to}` : ''}`, `chg chg-${c.kind}`)))) : null,
    d.partitions.length ? section(`Partitions changed (${d.partitions.length})`, parts) : null,
    h('div', 'columns',
      section(`Added files (${count(d.addedCount)})`, fileList(d.added, d.addedCount)),
      section(`Removed files (${count(d.removedCount)})`, fileList(d.removed, d.removedCount))),
  ].filter((x): x is HTMLElement => x !== null);
}

function fileList(rows: FileRow[], total: number) {
  if (!rows.length) return el('div', 'muted', 'None');
  const t = el('table', 'grid-table');
  t.append(h('tr', '', el('th', '', 'File'), el('th', '', 'Partition'), el('th', 'num', 'Records'), el('th', 'num', 'Size')));
  for (const r of rows.slice(0, 500)) {
    const name = el('td', 'mono', baseName(r.path));
    name.title = r.path;
    name.prepend(contentBadge(r), ' ');
    t.append(h('tr', '', name, el('td', 'mono muted', r.partition || '—'), el('td', 'num', fmtInt(r.recordCount)), el('td', 'num', formatBytes(r.contentSizeInBytes ?? r.fileSizeInBytes))));
  }
  return h('div', 'scroll-box', t, total > 500 ? el('div', 'muted small', `Showing 500 of ${total.toLocaleString()}.`) : null);
}
