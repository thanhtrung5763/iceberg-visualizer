// Snapshots: the history graph (one lane per branch, coloured by operation) in a card with a legend, lane
// labels, spacing and zoom controls; a filterable table of every snapshot with record/file deltas, hover
// actions and keyboard navigation; and a resizable details panel for the selected snapshot.
// `snapshotDetail` is also rendered by the Tree and Graph views inside their own side panels.
import { formatAgo, formatBytes, formatTime } from '../../core/format';
import type { Snapshot, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, num, opBadge, opColor, reachable, refPill, refsBySnapshot, shortId } from '../common';
import { renderDag, type DagNode } from '../svg/dag';
import {
  badge, cardWith, contextMenu, detailHeader, el, emptyState, focusOnSlash, h, kindIcon, kvTable, link, resizableSplit,
  searchBox, segmented, toolButton, type MenuItem,
} from '../ui';

interface State { xMode?: 'time' | 'sequence'; filter?: string; op?: string; ref?: string; detailWidth?: number }

type RefInfo = { name: string; type: 'branch' | 'tag' };

// ---- small shared helpers (also used by the Diff view) -------------------------------------------

/** Sum of summary fields; null when none is present. */
export const sumOf = (s: Record<string, string>, ...keys: string[]) => {
  const vals = keys.map((k) => num(s[k])).filter((v): v is number => v !== null && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

/** "+12 −3" with colours; a muted dash when both are zero or unknown. */
export function deltaPair(add: number | null, rem: number | null, fmt: (n: number) => string = (n) => n.toLocaleString()) {
  const parts: HTMLElement[] = [];
  if (add) parts.push(el('span', 'd-plus', `+${fmt(add)}`));
  if (rem) parts.push(el('span', 'd-minus', `−${fmt(rem)}`));
  return parts.length ? h('span', 'dpair', ...parts) : el('span', 'muted', '—');
}

/** Signed number with a colour class. */
export function signed(n: number, fmt: (n: number) => string = (x) => x.toLocaleString()) {
  return el('span', n > 0 ? 'd-plus' : n < 0 ? 'd-minus' : 'muted', n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(-n)}` : '±0');
}

/** Relative time with the absolute time as a tooltip. */
export function relTime(ms: number, cls = 'muted') {
  const s = el('span', cls, formatAgo(ms));
  s.title = formatTime(ms);
  return s;
}

/** Coloured snapshot icon. */
export const snapIcon = (s: Snapshot) => kindIcon('snapshot', 'S', opColor(s.operation));

const copy = (ctx: Ctx, text: string, what: string) => void navigator.clipboard.writeText(text).then(() => ctx.toast(what), () => ctx.toast('Could not copy', true));

/** Snapshots on a ref's lineage (the ref target and its ancestors). */
function lineage(m: TableMetadata, id: string): Set<string> {
  const byId = new Map(m.snapshots.map((s) => [s.id, s]));
  const out = new Set<string>();
  for (let s = byId.get(id); s && !out.has(s.id); s = s.parentId ? byId.get(s.parentId) : undefined) out.add(s.id);
  return out;
}

/** Shared snapshot actions: one place for the hover buttons, the context menu and the details panel. */
function actions(ctx: Ctx, s: Snapshot) {
  const graph = () => { ctx.saveViewState('graph', { mode: 'table', focus: s.id }); ctx.go('graph'); };
  const files = (status: 'live' | 'changed') => { if (ctx.selected?.id !== s.id) ctx.select(s.id); ctx.saveViewState('files', { status, manifest: undefined }); ctx.go('files'); };
  const compare = () => { ctx.select(s.id, true); ctx.go('diff'); };
  const diffParent = () => {
    const c = ctx.compare?.id;
    ctx.select(s.id);
    if (c && c !== s.id) ctx.select(c, true); // toggles the compare snapshot off: Diff then uses the parent
    ctx.go('diff');
  };
  return { graph, files, compare, diffParent, copyId: () => copy(ctx, s.id, 'Snapshot id copied') };
}

function menuFor(ctx: Ctx, s: Snapshot): (MenuItem | '-')[] {
  const a = actions(ctx, s);
  const canCompare = !!ctx.selected && ctx.selected.id !== s.id;
  return [
    { label: 'Select', action: () => ctx.select(s.id), disabled: ctx.selected?.id === s.id },
    { label: canCompare ? `Compare with ${shortId(ctx.selected!.id)}` : 'Compare with selected', action: a.compare, disabled: !canCompare },
    { label: 'Diff with parent', action: a.diffParent, disabled: !s.parentId },
    '-',
    { label: 'Focus in Graph', action: a.graph },
    { label: 'List live files', action: () => a.files('live') },
    { label: 'List files changed by this commit', action: () => a.files('changed') },
    { label: 'Show manifest list in Tree', action: () => { ctx.select(s.id); ctx.go('tree'); } },
    '-',
    { label: 'Copy snapshot id', action: a.copyId },
    { label: 'Copy manifest list path', action: () => copy(ctx, s.manifestList!, 'Path copied'), disabled: !s.manifestList },
  ];
}

// ---- view ---------------------------------------------------------------------------------------------

export const snapshotsView: ViewDef = {
  id: 'snapshots',
  label: 'Snapshots',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const st = () => cur.viewState<State>('snapshots');
    const m = ctx.meta;
    const refs = refsBySnapshot(m), live = reachable(m);
    const byId = new Map(m.snapshots.map((s) => [s.id, s]));
    const root = el('div', 'view snapshots-view');

    if (!m.snapshots.length) {
      root.append(emptyState('No snapshots yet', 'This table has no commits in this metadata version. Snapshots appear here after the first write.'));
      return { el: root };
    }

    // ---- graph card ---------------------------------------------------------------------------------
    const dagHost = el('div', 'dag-host');
    const gutter = el('div', 'dag-gutter');
    const xMode = () => st().xMode ?? 'sequence';
    const nodes = (): DagNode[] => m.snapshots.map((s) => ({
      id: s.id, parentId: s.parentId, time: s.timestampMs, seq: s.sequenceNumber, label: s.operation, color: opColor(s.operation),
      refs: refs.get(s.id) ?? [], current: s.id === m.currentSnapshotId, dim: !live.has(s.id),
    }));
    const dag = renderDag(dagHost, nodes(), {
      xMode: xMode(),
      selected: ctx.selected?.id ?? null,
      compare: ctx.compare?.id ?? null,
      onSelect: (id, additive) => cur.select(id, additive),
      tooltip: (id) => tooltip(cur, id),
    });
    const dagScroll = () => dagHost.querySelector<HTMLElement>('.ivz-dag-scroll');
    const zoomKey = (key: string) => { const s = dagScroll(); s?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); };
    const spacing = segmented<'sequence' | 'time'>([['sequence', 'Order'], ['time', 'Time']], xMode(), (v) => {
      cur.saveViewState('snapshots', { xMode: v });
      dag.update({ xMode: v });
    });
    spacing.title = 'Space snapshots evenly (order) or by commit time';
    const zoom = h('div', 'tseg zoom-seg',
      toolButton('−', 'Zoom out  ( − )', () => zoomKey('-')),
      toolButton('1:1', 'Reset zoom  ( 0 )', () => zoomKey('0')),
      toolButton('+', 'Zoom in  ( + , or Ctrl/⌘ + wheel )', () => zoomKey('+')));

    // Lane labels: read where the renderer put each lane and label it with its branch.
    const drawGutter = () => {
      const lanes = new Map<number, string[]>();
      for (const dot of dagHost.querySelectorAll<SVGCircleElement>('.ivz-dag-dot')) {
        const id = dot.parentElement?.getAttribute('data-id');
        const y = Number(dot.getAttribute('cy'));
        if (id) lanes.set(y, [...(lanes.get(y) ?? []), id]);
      }
      gutter.replaceChildren(...[...lanes.entries()].map(([y, ids]) => {
        const snaps = ids.map((i) => byId.get(i)!).filter(Boolean).sort((a, b) => b.sequenceNumber - a.sequenceNumber);
        const branch = snaps.flatMap((s) => (refs.get(s.id) ?? []).filter((r) => r.type === 'branch'))[0];
        const tag = snaps.flatMap((s) => (refs.get(s.id) ?? []).filter((r) => r.type === 'tag'))[0];
        const dim = snaps.every((s) => !live.has(s.id));
        const label = branch ? `⑂ ${branch.name}` : tag ? `◆ ${tag.name}` : dim ? 'unreachable' : 'detached';
        const l = el('div', `dag-lane-label${branch ? ' branch' : ''}${dim ? ' dim' : ''}`, label);
        l.style.top = `${y}px`;
        l.title = `${label} · ${snaps.length} snapshot${snaps.length === 1 ? '' : 's'} in this lane`;
        return l;
      }));
    };
    let gutterFrame = 0;
    const mo = new MutationObserver(() => { cancelAnimationFrame(gutterFrame); gutterFrame = requestAnimationFrame(drawGutter); });
    mo.observe(dagHost, { childList: true, subtree: true });
    drawGutter();

    dagHost.addEventListener('contextmenu', (e) => {
      const id = (e.target as Element).closest?.('[data-id]')?.getAttribute('data-id');
      const s = id ? byId.get(id) : undefined;
      if (!s) return;
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, menuFor(cur, s));
    });

    const branches = m.refs.filter((r) => r.type === 'branch').length, tags = m.refs.length - branches;
    const t0 = Math.min(...m.snapshots.map((s) => s.timestampMs)), t1 = Math.max(...m.snapshots.map((s) => s.timestampMs));
    const unreachable = m.snapshots.filter((s) => !live.has(s.id)).length;
    const sub = el('span', 'muted small', [
      `${m.snapshots.length} snapshot${m.snapshots.length === 1 ? '' : 's'}`,
      `${branches} branch${branches === 1 ? '' : 'es'}`, tags ? `${tags} tag${tags === 1 ? '' : 's'}` : '',
      unreachable ? `${unreachable} unreachable` : '', t1 > t0 ? `${formatAgo(t0).replace(' ago', '')} of history` : '',
    ].filter(Boolean).join(' · '));
    const graphCard = cardWith('History', [spacing, zoom], legend(m, unreachable > 0), h('div', 'dag-wrap', gutter, dagHost));
    graphCard.classList.add('snap-graph-card');
    graphCard.querySelector('.tcard-head h3')!.after(sub);

    // ---- table card ---------------------------------------------------------------------------------
    const search = searchBox('Search id, operation, ref, #seq  ( / )', st().filter ?? '');
    const ops = [...new Set(m.snapshots.map((s) => s.operation))];
    const opCount = (o: string) => m.snapshots.filter((s) => s.operation === o).length;
    const opSeg = segmented<string>([['', 'All'], ...ops.map((o) => [o, o] as [string, string])], ops.includes(st().op ?? '') ? st().op! : '', (v) => {
      cur.saveViewState('snapshots', { op: v || undefined });
      renderTable(true);
    });
    for (const b of opSeg.querySelectorAll<HTMLElement>('button')) {
      const o = b.dataset.v!;
      if (!o) continue;
      const dot = el('span', 'op-dot');
      dot.style.background = opColor(o);
      b.prepend(dot);
      b.append(el('span', 'seg-count', String(opCount(o))));
      b.title = `Only ${o} snapshots`;
    }
    const refSel = el('select', 'ref-filter');
    refSel.title = 'Only snapshots on a branch or tag lineage';
    refSel.append(new Option('All refs', ''));
    for (const r of m.refs) refSel.append(new Option(`${r.type === 'tag' ? '◆' : '⑂'} ${r.name}`, `${r.type}:${r.name}`));
    if (unreachable) refSel.append(new Option('Unreachable', 'unreachable'));
    refSel.value = [...refSel.options].some((o) => o.value === st().ref) ? st().ref! : '';
    refSel.addEventListener('change', () => { cur.saveViewState('snapshots', { ref: refSel.value || undefined }); renderTable(true); });
    if (m.refs.length < 2 && !unreachable) refSel.hidden = true;
    if (ops.length < 2) opSeg.hidden = true;

    const tableHost = el('div', 'snap-table-host');
    tableHost.tabIndex = 0;
    tableHost.setAttribute('role', 'grid');
    tableHost.setAttribute('aria-label', 'Snapshots');
    const tableCard = cardWith('Snapshots', [search.wrap, search.count, opSeg, refSel], tableHost);
    tableCard.classList.add('snap-table-card');

    const detail = el('div', 'snap-detail');
    const main = h('div', 'snap-main', graphCard, tableCard);
    const width = st().detailWidth ?? Math.min(400, Math.max(300, Math.round(innerWidth * 0.3)));
    root.append(resizableSplit(main, detail, width, (w) => cur.saveViewState('snapshots', { detailWidth: w })));
    focusOnSlash(root, search.input);

    // ---- table rendering ----------------------------------------------------------------------------
    const maxTotal = Math.max(0, ...m.snapshots.map((s) => num(s.summary['total-records']) ?? 0));
    let visible: Snapshot[] = [];
    const filtered = () => {
      const q = search.input.value.trim().toLowerCase().replace(/^#/, '');
      const op = st().op ?? '';
      const ref = st().ref ?? '';
      const lin = ref === 'unreachable' ? null : ref ? lineage(m, m.refs.find((r) => `${r.type}:${r.name}` === ref)?.snapshotId ?? '') : null;
      return [...m.snapshots].reverse().filter((s) =>
        (!op || s.operation === op)
        && (!ref || (ref === 'unreachable' ? !live.has(s.id) : lin!.has(s.id)))
        && (!q || s.id.includes(q) || s.operation.includes(q) || String(s.sequenceNumber) === q
          || (refs.get(s.id) ?? []).some((r) => r.name.toLowerCase().includes(q))));
    };

    const head = h('tr', '',
      el('th', 'c-icon', ''), el('th', 'num c-seq', '#'), el('th', 'c-id', 'Snapshot'), el('th', 'c-op', 'Operation'), el('th', 'c-when', 'Committed'),
      el('th', 'num c-rec', 'Records Δ'), el('th', 'num c-files', 'Files Δ'), el('th', 'num c-total', 'Total records'), el('th', 'num c-size', 'Size'),
      el('th', 'c-schema', 'Schema'), el('th', 'c-acts', ''));

    let lastSel: string | undefined;
    const renderTable = (filterChanged = false) => {
      const c = cur;
      visible = filtered();
      const active = !!(search.input.value.trim() || st().op || st().ref);
      search.count.textContent = active ? `${visible.length} of ${m.snapshots.length}` : '';
      const t = el('table', `snap-grid${m.formatVersion < 2 ? ' no-seq' : ''}`);
      const thead = el('thead');
      thead.append(head);
      const tbody = el('tbody');
      for (const s of visible) tbody.append(row(c, s));
      t.append(thead, tbody);
      if (!visible.length) {
        tableHost.replaceChildren(t, h('div', 'snap-none', emptyState('No snapshots match', 'Change the search or the filters.'),
          h('div', 'center', toolButton('Clear filters', 'Show every snapshot', () => {
            search.input.value = ''; refSel.value = ''; opSeg.set('');
            cur.saveViewState('snapshots', { filter: '', op: undefined, ref: undefined });
            renderTable(true);
          }))));
        return;
      }
      tableHost.replaceChildren(t);
      const sel = c.selected?.id;
      if (sel !== lastSel || filterChanged) tbody.querySelector('tr.selected')?.scrollIntoView({ block: 'nearest' });
      lastSel = sel;
    };

    const row = (c: Ctx, s: Snapshot) => {
      const sm = s.summary;
      const rs = refs.get(s.id) ?? [];
      const a = actions(c, s);
      const total = num(sm['total-records']);
      const tr = h('tr', [s.id === c.selected?.id && 'selected', s.id === c.compare?.id && 'compare', !live.has(s.id) && 'dangling', s.id === m.currentSnapshotId && 'is-current'].filter(Boolean).join(' '),
        h('td', 'c-icon', snapIcon(s)),
        el('td', 'num c-seq muted', String(s.sequenceNumber)),
        h('td', 'c-id', h('span', 'snap-id-cell', el('span', 'mono', shortId(s.id)),
          s.id === m.currentSnapshotId ? badge('current', 'cur') : null, ...rs.map(refPill), live.has(s.id) ? null : badge('unreachable', 'warn'),
          s.id === c.compare?.id ? badge('compare', 'cmp') : null)),
        h('td', 'c-op', opBadge(s.operation)),
        h('td', 'c-when', relTime(s.timestampMs, '')),
        h('td', 'num c-rec', deltaPair(num(sm['added-records']), num(sm['deleted-records']))),
        h('td', 'num c-files', deltaPair(sumOf(sm, 'added-data-files', 'added-delete-files'), sumOf(sm, 'deleted-data-files', 'removed-delete-files'))),
        h('td', 'num c-total bar-cell', el('span', 'bar-text', fmtInt(total))),
        el('td', 'num c-size', sm['total-files-size'] ? formatBytes(Number(sm['total-files-size'])) : '—'),
        el('td', 'c-schema muted mono', s.schemaId === null ? '—' : `#${s.schemaId}`),
        h('td', 'c-acts', h('span', 'tacts',
          act('⊚', 'Focus in Graph', a.graph), act('▤', 'List live files', () => a.files('live')),
          act('⇄', c.selected && c.selected.id !== s.id ? `Compare with ${shortId(c.selected.id)}` : 'Diff with parent', () => (c.selected && c.selected.id !== s.id ? a.compare() : a.diffParent())),
          act('⎘', 'Copy snapshot id', a.copyId))));
      const bar = tr.querySelector<HTMLElement>('.bar-cell')!;
      bar.style.setProperty('--bar', maxTotal > 0 && total ? `${Math.max(2, (total / maxTotal) * 100)}%` : '0%');
      tr.title = `${s.id}\nShift-click to compare with the selected snapshot. Right-click for more.`;
      tr.dataset.id = s.id;
      tr.addEventListener('click', (e) => { tableHost.focus({ preventScroll: true }); c.select(s.id, e.shiftKey || e.metaKey || e.ctrlKey); });
      tr.addEventListener('dblclick', () => a.graph());
      tr.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, menuFor(c, s)); });
      return tr;
    };

    search.input.addEventListener('input', () => { cur.saveViewState('snapshots', { filter: search.input.value }); renderTable(true); });
    search.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter') {
        e.preventDefault();
        if (visible[0]) { tableHost.focus(); cur.select(visible[0].id); }
      }
    });
    tableHost.addEventListener('keydown', (e) => {
      if (!visible.length) return;
      // Shift moves the compare marker instead of the selection.
      const base = e.shiftKey && cur.compare ? cur.compare.id : cur.selected?.id;
      const i = visible.findIndex((s) => s.id === base);
      const s = i >= 0 ? visible[i] : undefined;
      let next: Snapshot | undefined;
      switch (e.key) {
        case 'ArrowDown': next = visible[Math.min(visible.length - 1, i + 1)]; break;
        case 'ArrowUp': next = visible[Math.max(0, i - 1)]; break;
        case 'Home': next = visible[0]; break;
        case 'End': next = visible[visible.length - 1]; break;
        case 'PageDown': next = visible[Math.min(visible.length - 1, i + 12)]; break;
        case 'PageUp': next = visible[Math.max(0, i - 12)]; break;
        case 'ArrowLeft': next = s?.parentId ? byId.get(s.parentId) : undefined; break;
        case 'Enter': if (s) actions(cur, s).diffParent(); break;
        case 'g': if (s) actions(cur, s).graph(); break;
        case 'c': if (s) actions(cur, s).copyId(); break;
        case 'ContextMenu': {
          if (!s) return;
          const r = tableHost.querySelector('tr.selected')?.getBoundingClientRect();
          if (r) contextMenu(r.left + 40, r.bottom, menuFor(cur, s));
          break;
        }
        default: return;
      }
      e.preventDefault();
      if (next && next.id !== base) cur.select(next.id, e.shiftKey && !!cur.selected && next.id !== cur.selected.id);
    });

    const render = (c: Ctx) => {
      cur = c;
      dag.update({ selected: c.selected?.id ?? null, compare: c.compare?.id ?? null });
      renderTable();
      const kids = snapshotDetail(c);
      if (c.selected) {
        const a = actions(c, c.selected);
        kids.splice(1, 0, h('div', 'snap-detail-acts',
          toolButton('⊚ Graph', 'Focus this snapshot in the Graph view', a.graph),
          toolButton('▤ Files', 'List the live files of this snapshot', () => a.files('live')),
          toolButton('⇄ Diff', c.compare ? `Open the diff with ${shortId(c.compare.id)}` : 'Diff with the parent snapshot', () => (c.compare ? c.go('diff') : a.diffParent())),
          toolButton('⎘ Copy id', 'Copy the snapshot id', a.copyId)));
      } else {
        kids.splice(0, kids.length, emptyState('No snapshot selected', 'Select a snapshot in the graph or the table to see its summary. Shift-click a second one to compare the two.', [
          ['↑ ↓', 'move through the table'], ['←', 'parent'], ['Shift-click', 'choose a snapshot to compare'], ['Enter', 'open the diff'], ['/', 'search'], ['Right-click', 'more actions'],
        ]));
      }
      detail.replaceChildren(...kids);
    };
    render(ctx);
    return { el: root, update: render, dispose: () => { mo.disconnect(); cancelAnimationFrame(gutterFrame); dag.destroy(); } };
  },
};

function act(icon: string, title: string, run: () => void) {
  const b = el('button', 'tact', icon);
  b.title = title;
  b.addEventListener('click', (e) => { e.stopPropagation(); run(); });
  return b;
}

function legend(m: TableMetadata, hasUnreachable: boolean) {
  const ops = [...new Set(m.snapshots.map((s) => s.operation))];
  const item = (mark: HTMLElement, text: string, title?: string) => { const x = h('span', 'lg-item', mark, el('span', '', text)); if (title) x.title = title; return x; };
  const dot = (color: string, cls = '') => { const d = el('span', `lg-dot ${cls}`.trim()); d.style.background = color; return d; };
  return h('div', 'snap-legend',
    ...ops.map((o) => item(dot(opColor(o)), o)),
    el('span', 'lg-sep'),
    item(el('span', 'lg-pill branch', '⑂'), 'branch'),
    m.refs.some((r) => r.type === 'tag') ? item(el('span', 'lg-pill tag', '◆'), 'tag') : null,
    item(el('span', 'lg-ring current'), 'current', 'The snapshot the table reads now'),
    item(el('span', 'lg-ring selected'), 'selected'),
    item(el('span', 'lg-ring compare'), 'compare', 'Shift-click a second snapshot'),
    hasUnreachable ? item(el('span', 'lg-dash'), 'unreachable', 'No branch or tag reaches it; removed by expire_snapshots') : null);
}

function tooltip(ctx: Ctx, id: string): HTMLElement {
  const s = ctx.meta.snapshots.find((x) => x.id === id);
  if (!s) return el('div', '', id);
  const sm = s.summary;
  const refs = refsBySnapshot(ctx.meta).get(s.id) ?? [];
  const row = (k: string, v: Node | string) => [el('span', 'muted', k), typeof v === 'string' ? el('span', 'num', v) : v];
  return h('div', 'snap-tip',
    h('div', 'snap-tip-head', opBadge(s.operation), el('span', 'mono', shortId(s.id)), el('span', 'muted', `#${s.sequenceNumber}`), ...refs.map(refPill)),
    h('div', 'snap-tip-grid',
      ...row('Committed', `${formatTime(s.timestampMs).slice(0, 19)} · ${formatAgo(s.timestampMs)}`),
      ...row('Records', h('span', 'num', deltaPair(num(sm['added-records']), num(sm['deleted-records'])), el('span', 'muted', ` → ${fmtInt(sm['total-records'])}`))),
      ...row('Data files', h('span', 'num', deltaPair(num(sm['added-data-files']), num(sm['deleted-data-files'])), el('span', 'muted', ` → ${fmtInt(sm['total-data-files'])}`))),
      ...(sm['total-files-size'] ? row('Size', formatBytes(Number(sm['total-files-size']))) : [])),
    el('div', 'muted small', 'Click to select · Shift-click to compare · Right-click for more'));
}

// ---- details panel (also used by Tree and Graph) ------------------------------------------------------

const DELTA_ROWS: [string, string, string, boolean?][] = [
  ['Data files', 'added-data-files', 'deleted-data-files'],
  ['Delete files', 'added-delete-files', 'removed-delete-files'],
  ['Position delete files', 'added-position-delete-files', 'removed-position-delete-files'],
  ['Equality delete files', 'added-equality-delete-files', 'removed-equality-delete-files'],
  ['Deletion vectors', 'added-dvs', 'removed-dvs'],
  ['Records', 'added-records', 'deleted-records'],
  ['Position deletes', 'added-position-deletes', 'removed-position-deletes'],
  ['Equality deletes', 'added-equality-deletes', 'removed-equality-deletes'],
  ['File size', 'added-files-size', 'removed-files-size', true],
];
const TOTAL_ROWS: [string, string, boolean?][] = [
  ['Records', 'total-records'], ['Data files', 'total-data-files'], ['Delete files', 'total-delete-files'],
  ['Position deletes', 'total-position-deletes'], ['Equality deletes', 'total-equality-deletes'], ['Size', 'total-files-size', true],
];

export function snapshotDetail(ctx: Ctx): HTMLElement[] {
  const s = ctx.selected;
  if (!s) return [emptyState('No snapshot selected', 'Select a snapshot in the graph or the table. Shift-click a second one to compare.')];
  const m = ctx.meta;
  const sm = s.summary;
  const parent = s.parentId ? m.snapshots.find((x) => x.id === s.parentId) : null;
  const children = m.snapshots.filter((x) => x.parentId === s.id);
  const refs: RefInfo[] = refsBySnapshot(m).get(s.id) ?? [];
  const live = reachable(m);
  const used = new Set<string>(['operation']);
  const val = (k: string) => { used.add(k); return num(sm[k]); };
  const bytes = (n: number) => formatBytes(n);

  // Headline numbers with this commit's change underneath.
  const stat = (label: string, total: number | null, add: number | null, rem: number | null, fmt = (n: number) => n.toLocaleString()) =>
    total === null && add === null && rem === null ? null
      : h('div', 'tstat', el('div', 'tstat-v', total === null ? '—' : fmt(total)), el('div', 'tstat-k', label),
        h('div', 'tstat-sub', add || rem ? deltaPair(add, rem, fmt) : el('span', 'muted', 'no change')));
  const stats = h('div', 'tstats snap-stats',
    stat('Records', val('total-records'), val('added-records'), val('deleted-records')),
    stat('Data files', val('total-data-files'), val('added-data-files'), val('deleted-data-files')),
    stat('Size', val('total-files-size'), val('added-files-size'), val('removed-files-size'), bytes),
    stat('Delete files', val('total-delete-files'), val('added-delete-files'), val('removed-delete-files')));

  const snapRow = (x: Snapshot, rel: string) => {
    const b = h('button', 'lin-row', el('span', 'lin-rel muted', rel), kindIcon('snapshot', 'S', opColor(x.operation)), el('span', 'mono', shortId(x.id)),
      opBadge(x.operation), m.formatVersion >= 2 ? el('span', 'muted small', `#${x.sequenceNumber}`) : null, el('span', 'spacer'), relTime(x.timestampMs, 'muted small'));
    b.title = `Select ${x.id}`;
    b.addEventListener('click', () => ctx.select(x.id));
    return b;
  };
  const lineageBox = h('div', 'lineage',
    parent ? snapRow(parent, 'parent') : h('div', 'lin-row static', el('span', 'lin-rel muted', 'parent'), el('span', 'muted', s.parentId ? `${shortId(s.parentId)} (expired)` : 'none — first snapshot')),
    h('div', 'lin-row self', el('span', 'lin-rel muted', 'this'), kindIcon('snapshot', 'S', opColor(s.operation)), el('span', 'mono', shortId(s.id)), opBadge(s.operation), m.formatVersion >= 2 ? el('span', 'muted small', `#${s.sequenceNumber}`) : null),
    ...(children.length ? children.map((c) => snapRow(c, 'child')) : [h('div', 'lin-row static', el('span', 'lin-rel muted', 'child'), el('span', 'muted', 'none'))]));

  const compare = ctx.compare && ctx.compare.id !== s.id
    ? h('div', 'compare-box', kindIcon('snapshot', 'S', opColor(ctx.compare.operation)),
      h('span', '', 'Comparing with ', link(shortId(ctx.compare.id), () => ctx.select(ctx.compare!.id), ctx.compare.id)), el('span', 'spacer'), link('Open diff →', () => ctx.go('diff')))
    : null;

  const info = kvTable([
    ['Snapshot id', h('span', 'mono selectable', s.id)],
    ['Committed', h('span', '', formatTime(s.timestampMs), el('span', 'muted', ` · ${formatAgo(s.timestampMs)}`))],
    ['Sequence number', m.formatVersion >= 2 ? String(s.sequenceNumber) : undefined],
    ['Schema', s.schemaId === null ? undefined : link(`#${s.schemaId}${s.schemaId === m.currentSchemaId ? ' (current)' : ''}`, () => { ctx.saveViewState('schema', { schemaId: s.schemaId, against: undefined }); ctx.go('schema'); })],
    ['First row id', s.firstRowId !== null ? fmtInt(s.firstRowId) : undefined],
    ['Added rows', s.addedRows !== null ? fmtInt(s.addedRows) : undefined],
    ['Manifest list', s.manifestList ? link(s.manifestList.split('/').pop()!, () => ctx.go('tree', { snapshot: s.id }), s.manifestList) : s.manifests ? `${s.manifests.length} inline manifests` : 'none'],
  ]);

  // This commit: added vs removed side by side.
  const deltaRows = DELTA_ROWS.filter(([, a, r]) => sm[a] !== undefined || sm[r] !== undefined);
  const deltaTable = deltaRows.length ? h('table', 'snap-dtable',
    h('tr', '', el('th', '', ''), el('th', 'num', 'Added'), el('th', 'num', 'Removed')),
    ...deltaRows.map(([label, a, r, isBytes]) => {
      const av = val(a), rv = val(r);
      const f = (v: number | null, cls: string) => el('td', `num ${v ? cls : 'muted'}`, v === null ? '—' : v === 0 ? '0' : `${cls === 'd-plus' ? '+' : '−'}${isBytes ? formatBytes(v) : v.toLocaleString()}`);
      return h('tr', '', el('th', '', label), f(av, 'd-plus'), f(rv, 'd-minus'));
    })) : null;
  const totals = TOTAL_ROWS.filter(([, k]) => sm[k] !== undefined);
  const totalTable = totals.length ? kvTable(totals.map(([label, k, isBytes]) => { const v = val(k); return [label, v === null ? sm[k] : isBytes ? `${formatBytes(v)}  (${v.toLocaleString()} B)` : v.toLocaleString()]; }), 'kv small snap-totals') : null;
  const changed = Object.entries(sm).filter(([k]) => /^changed-/.test(k));
  changed.forEach(([k]) => used.add(k));
  const other = Object.entries(sm).filter(([k]) => !used.has(k) && !/^(added|deleted|removed|total)-/.test(k));
  const leftovers = Object.entries(sm).filter(([k]) => !used.has(k) && /^(added|deleted|removed|total)-/.test(k));

  const group = (title: string, ...kids: (Node | null)[]) => h('div', 'snap-group', el('h4', '', title), ...kids);
  return [
    detailHeader(kindIcon('snapshot', 'S', opColor(s.operation)), `Snapshot ${shortId(s.id)}`,
      opBadge(s.operation), s.id === m.currentSnapshotId ? badge('current', 'cur') : null, ...refs.map(refPill), live.has(s.id) ? null : badge('unreachable', 'warn')),
    ...(compare ? [compare] : []),
    stats,
    group('Lineage', lineageBox),
    group('Details', info),
    ...(deltaTable ? [group('This commit', deltaTable)] : []),
    ...(totalTable ? [group('Table totals after it', totalTable)] : []),
    ...(changed.length || leftovers.length ? [group('Other counts', kvTable([...changed, ...leftovers].map(([k, v]) => [k, fmtSummary(k, v)]), 'kv small'))] : []),
    ...(other.length ? [group('Engine and properties', kvTable(other.map(([k, v]) => [k, v]), 'kv small mono'))] : []),
  ];
}

function fmtSummary(k: string, v: string) {
  if (/size|bytes/.test(k) && /^\d+$/.test(v)) return `${formatBytes(Number(v))} (${Number(v).toLocaleString()})`;
  if (/^\d+$/.test(v)) return Number(v).toLocaleString();
  return v;
}
