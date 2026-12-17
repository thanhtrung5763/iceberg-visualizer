// Snapshots: the history graph, a table of every snapshot, and details of the selected one.
import { formatBytes, formatTime } from '../../core/format';
import type { Snapshot } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, num, opBadge, opColor, reachable, refPill, refsBySnapshot, shortId } from '../common';
import { renderDag, type DagNode } from '../svg/dag';
import { badge, el, h, kvTable, link, section } from '../ui';

interface State { xMode?: 'time' | 'sequence'; filter?: string }

export const snapshotsView: ViewDef = {
  id: 'snapshots',
  label: 'Snapshots',
  key: (ctx) => ctx.file,
  create(ctx) {
    const root = el('div', 'view snapshots-view');
    const st = () => ctx.viewState<State>('snapshots');
    const graphHost = el('div', 'dag-host');
    const modeBtn = el('button', '', '');
    const filter = el('input', 'filter');
    filter.placeholder = 'Filter by id, operation, ref…';
    filter.value = st().filter ?? '';
    const tableHost = el('div', 'snap-table-host');
    const detail = el('div', 'snap-detail');
    root.append(
      h('div', 'toolbar-row', el('h3', '', `History (${ctx.meta.snapshots.length} snapshots)`), legend(ctx), el('span', 'spacer'), modeBtn),
      graphHost,
      h('div', 'split bottom', h('div', 'main-col', h('div', 'toolbar-row', filter), tableHost), detail),
    );
    let cur = ctx;
    const nodes = (c: Ctx): DagNode[] => {
      const refs = refsBySnapshot(c.meta), live = reachable(c.meta);
      return c.meta.snapshots.map((s) => ({ id: s.id, parentId: s.parentId, time: s.timestampMs, seq: s.sequenceNumber, label: s.operation, color: opColor(s.operation), refs: refs.get(s.id) ?? [], current: s.id === c.meta.currentSnapshotId, dim: !live.has(s.id) }));
    };
    const xMode = () => st().xMode ?? 'sequence';
    const dag = renderDag(graphHost, nodes(ctx), {
      xMode: xMode(),
      selected: ctx.selected?.id ?? null,
      compare: ctx.compare?.id ?? null,
      onSelect: (id, additive) => cur.select(id, additive),
      tooltip: (id) => tooltip(cur, id),
    });
    const setModeLabel = () => { modeBtn.textContent = xMode() === 'time' ? 'Spacing: by time' : 'Spacing: by order'; };
    setModeLabel();
    modeBtn.title = 'Space snapshots evenly, or by commit time';
    modeBtn.addEventListener('click', () => {
      cur.saveViewState('snapshots', { xMode: xMode() === 'time' ? 'sequence' : 'time' });
      setModeLabel();
      dag.update({ xMode: xMode() });
    });
    filter.addEventListener('input', () => { cur.saveViewState('snapshots', { filter: filter.value }); renderTable(cur); });

    const renderTable = (c: Ctx) => {
      const q = filter.value.trim().toLowerCase();
      const refs = refsBySnapshot(c.meta), live = reachable(c.meta);
      const t = el('table', 'grid-table snap-table');
      t.append(h('tr', '', ...['Seq', 'Committed', 'Snapshot', 'Operation', 'Refs', '+ files', '− files', '+ records', '− records', 'Total records', 'Total size', 'Schema'].map((x, i) => el('th', i >= 5 && i <= 10 ? 'num' : '', x))));
      const rows = [...c.meta.snapshots].reverse().filter((s) => !q || s.id.includes(q) || s.operation.includes(q) || (refs.get(s.id) ?? []).some((r) => r.name.toLowerCase().includes(q)) || String(s.sequenceNumber) === q);
      for (const s of rows) {
        const sm = s.summary;
        const tr = h('tr', `${s.id === c.selected?.id ? 'selected' : ''} ${s.id === c.compare?.id ? 'compare' : ''} ${live.has(s.id) ? '' : 'dangling'}`,
          el('td', 'mono muted', String(s.sequenceNumber)), el('td', 'mono', formatTime(s.timestampMs)),
          h('td', 'mono', shortId(s.id), s.id === c.meta.currentSnapshotId ? badge('current') : null),
          h('td', '', opBadge(s.operation)), h('td', '', ...(refs.get(s.id) ?? []).map(refPill)),
          el('td', 'num', fmtInt(sum(sm, 'added-data-files', 'added-delete-files'))), el('td', 'num', fmtInt(sum(sm, 'deleted-data-files', 'removed-delete-files'))),
          el('td', 'num', fmtInt(sm['added-records'])), el('td', 'num', fmtInt(sm['deleted-records'])),
          el('td', 'num', fmtInt(sm['total-records'])), el('td', 'num', sm['total-files-size'] ? formatBytes(Number(sm['total-files-size'])) : '—'),
          el('td', 'mono muted', s.schemaId === null ? '—' : `#${s.schemaId}`));
        tr.title = s.id;
        tr.addEventListener('click', (e) => c.select(s.id, e.shiftKey || e.metaKey || e.ctrlKey));
        t.append(tr);
      }
      if (!rows.length) t.append(h('tr', '', el('td', 'muted', 'No snapshots match.')));
      tableHost.replaceChildren(t);
      tableHost.querySelector('tr.selected')?.scrollIntoView({ block: 'nearest' });
    };
    const render = (c: Ctx) => {
      cur = c;
      dag.update({ selected: c.selected?.id ?? null, compare: c.compare?.id ?? null });
      renderTable(c);
      detail.replaceChildren(...snapshotDetail(c));
    };
    render(ctx);
    return { el: root, update: render, dispose: () => dag.destroy() };
  },
};

const sum = (s: Record<string, string>, ...keys: string[]) => {
  const vals = keys.map((k) => num(s[k])).filter((v) => v !== null) as number[];
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

function legend(ctx: Ctx) {
  const ops = [...new Set(ctx.meta.snapshots.map((s) => s.operation))];
  return h('span', 'legend', ...ops.map((o) => opBadge(o)));
}

function tooltip(ctx: Ctx, id: string): HTMLElement {
  const s = ctx.meta.snapshots.find((x) => x.id === id);
  if (!s) return el('div', '', id);
  const sm = s.summary;
  return h('div', 'tip', h('div', 'tip-title', opBadge(s.operation), ` #${s.sequenceNumber} · ${formatTime(s.timestampMs)}`), el('div', 'mono small', s.id),
    el('div', '', `+${fmtInt(sm['added-data-files'] ?? 0)} / −${fmtInt(sm['deleted-data-files'] ?? 0)} files · +${fmtInt(sm['added-records'] ?? 0)} / −${fmtInt(sm['deleted-records'] ?? 0)} records`),
    el('div', 'muted', `total ${fmtInt(sm['total-records'])} records in ${fmtInt(sm['total-data-files'])} files`));
}

const GROUPS: [string, RegExp][] = [
  ['Added', /^added-/],
  ['Removed', /^(deleted|removed)-/],
  ['Totals', /^total-/],
  ['Changed', /^changed-/],
];

export function snapshotDetail(ctx: Ctx): Node[] {
  const s = ctx.selected;
  if (!s) return [el('div', 'empty', 'Select a snapshot in the graph or the table. Shift-click a second one to compare.')];
  const m = ctx.meta;
  const parent = s.parentId ? m.snapshots.find((x) => x.id === s.parentId) : null;
  const children = m.snapshots.filter((x) => x.parentId === s.id);
  const refs = refsBySnapshot(m).get(s.id) ?? [];
  const goSnap = (x: Snapshot) => link(shortId(x.id), () => ctx.select(x.id), x.id);
  const info = kvTable([
    ['Snapshot id', h('span', 'mono selectable', s.id)],
    ['Operation', h('span', '', opBadge(s.operation))],
    ['Committed', formatTime(s.timestampMs)],
    ['Sequence number', m.formatVersion >= 2 ? String(s.sequenceNumber) : undefined],
    ['Parent', parent ? goSnap(parent) : s.parentId ? h('span', 'muted', `${shortId(s.parentId)} (expired)`) : 'none (first snapshot)'],
    ['Children', children.length ? h('span', '', ...children.flatMap((c, i) => [i ? ', ' : '', goSnap(c)])) : 'none'],
    ['Refs', refs.length ? h('span', '', ...refs.map(refPill)) : undefined],
    ['Schema', s.schemaId === null ? undefined : link(`#${s.schemaId}`, () => { ctx.saveViewState('schema', { schemaId: s.schemaId, against: undefined }); ctx.go('schema'); })],
    ['First row id', s.firstRowId !== null ? fmtInt(s.firstRowId) : undefined],
    ['Added rows', s.addedRows !== null ? fmtInt(s.addedRows) : undefined],
    ['Manifest list', s.manifestList ? link(s.manifestList.split('/').pop()!, () => ctx.go('tree', { snapshot: s.id }), s.manifestList) : s.manifests ? `${s.manifests.length} inline manifests` : 'none'],
  ]);
  const used = new Set<string>(['operation']);
  const groups = GROUPS.map(([title, re]) => {
    const rows = Object.entries(s.summary).filter(([k]) => re.test(k));
    rows.forEach(([k]) => used.add(k));
    return rows.length ? h('div', '', el('h4', '', title), kvTable(rows.map(([k, v]) => [k, fmtSummary(k, v)]), 'kv small')) : null;
  });
  const other = Object.entries(s.summary).filter(([k]) => !used.has(k));
  const compare = ctx.compare && ctx.compare.id !== s.id
    ? h('div', 'compare-box', 'Comparing with ', link(shortId(ctx.compare.id), () => ctx.select(ctx.compare!.id)), ' · ', link('Open diff', () => ctx.go('diff')))
    : null;
  return [
    h('div', 'toolbar-row', el('h3', '', `Snapshot ${shortId(s.id)}`), s.id === m.currentSnapshotId ? badge('current') : null),
    compare,
    info,
    h('div', '', ...groups),
    other.length ? section('Other summary fields', kvTable(other.map(([k, v]) => [k, v]), 'kv small mono')) : null,
  ].filter((x): x is HTMLElement => x !== null);
}

function fmtSummary(k: string, v: string) {
  if (/size|bytes/.test(k) && /^\d+$/.test(v)) return `${formatBytes(Number(v))} (${Number(v).toLocaleString()})`;
  if (/^\d+$/.test(v)) return Number(v).toLocaleString();
  return v;
}
