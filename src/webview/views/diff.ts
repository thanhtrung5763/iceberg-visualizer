// Diff: what changed from snapshot A to snapshot B. A header with both pickers and a swap button; stat cards
// with signed deltas; the commits between them as a timeline; schema changes; per-partition deltas with
// diverging bars; and the added and removed files with a search.
import { formatBytes } from '../../core/format';
import { diffSchemas } from '../../core/schemaDiff';
import type { FieldChange, FileRow, Snapshot, SnapshotDiff, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, num, opBadge, opColor, refPill, refsBySnapshot, shortId } from '../common';
import { call } from '../rpc';
import {
  card, cardWith, contextMenu, el, emptyState, h, kindIcon, link, searchBox, segmented, skeleton, toolButton,
} from '../ui';
import { baseName, contentBadge } from './fileDetail';
import { deltaPair, relTime, signed } from './snapshots';

interface State { reversed?: boolean; files?: 'added' | 'removed'; fileQ?: string; partQ?: string; allParts?: boolean }

const FILE_LIMIT = 500;
const PART_LIMIT = 60;

export const diffView: ViewDef = {
  id: 'diff',
  label: 'Diff',
  key: (ctx) => `${ctx.file}|${ctx.selected?.id}|${ctx.compare?.id}`,
  create(ctx) {
    const root = el('div', 'view diff-view');
    let cur = ctx;
    const st = () => cur.viewState<State>('diff');
    let disposed = false;

    const build = () => {
      const m = cur.meta;
      const sel = cur.selected;
      if (!sel) {
        root.replaceChildren(h('div', 'diff-empty',
          emptyState('Nothing to compare yet', 'Select a snapshot in Snapshots to see what its commit changed, then shift-click a second snapshot to compare any two.', [
            ['Click', 'select snapshot B (compared with its parent)'], ['Shift-click', 'choose snapshot A to compare with'], ['⇄', 'swap A and B here'],
          ]),
          h('div', 'center', toolButton('Open Snapshots', 'Pick snapshots in the history graph', () => cur.go('snapshots')))));
        return;
      }
      const parent = sel.parentId ? m.snapshots.find((s) => s.id === sel.parentId) ?? null : null;
      const usingParent = !cur.compare;
      let a: Snapshot | null = cur.compare ?? parent;
      let b: Snapshot = sel;
      // Older on the left by default; the swap button flips it.
      if (a && a.sequenceNumber > b.sequenceNumber) [a, b] = [b, a];
      if (a && st().reversed) [a, b] = [b, a];
      const A = a, B = b;

      root.replaceChildren(header(cur, A, B, usingParent, () => { cur.saveViewState('diff', { reversed: !st().reversed }); build(); }));
      if (!A) {
        root.append(card('Nothing to compare with', emptyState('This is the first snapshot', 'It has no parent. Pick snapshot A above, or shift-click another snapshot in Snapshots.')));
        return;
      }
      if (A.id === B.id) {
        root.append(card('Same snapshot', emptyState('A and B are the same snapshot', 'Pick a different snapshot on either side.')));
        return;
      }
      const body = h('div', 'diff-body',
        h('div', 'tstats diff-stats', ...Array.from({ length: 5 }, () => h('div', 'tstat', skeleton(2)))),
        commitsCard(cur, A, B),
        card('Reading manifests…', skeleton(5)));
      root.append(body);
      const load = () => {
        void call('diff', { file: cur.file, a: A.id, b: B.id }).then(
          (d) => { if (!disposed) body.replaceChildren(...renderDiff(cur, d, A, B)); },
          (e) => {
            if (disposed) return;
            body.replaceChildren(commitsCard(cur, A, B), card('Could not compare', h('div', 'diff-error', el('div', 'error', (e as Error).message),
              toolButton('Retry', 'Read the manifests again', () => { body.replaceChildren(card('Reading manifests…', skeleton(5))); load(); }))));
          });
      };
      load();
    };
    build();
    // `/` focuses the file filter (it is re-created with the results, so look it up each time).
    root.addEventListener('keydown', (e) => {
      if (e.key !== '/' || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
      const f = root.querySelector<HTMLInputElement>('.diff-files-card .filter');
      if (!f) return;
      e.preventDefault();
      f.focus();
      f.select();
    });
    return { el: root, update: (c) => { cur = c; }, dispose: () => { disposed = true; } };
  },
};

// ---- header ----------------------------------------------------------------------------------------------

function header(ctx: Ctx, A: Snapshot | null, B: Snapshot, usingParent: boolean, swap: () => void) {
  const m = ctx.meta;
  const refs = refsBySnapshot(m);
  const choose = (side: 'a' | 'b', id: string) => {
    if (side === 'a') {
      if (id === B.id) return;
      ctx.select(B.id);
      ctx.select(id, true);
    } else {
      if (A && id === A.id) return;
      const keepA = !usingParent && A ? A.id : null;
      ctx.select(id);
      if (keepA) ctx.select(keepA, true);
    }
  };
  const side = (which: 'a' | 'b', s: Snapshot | null) => {
    const sel = el('select', 'diff-pick');
    if (!s) sel.append(new Option('Choose a snapshot…', ''));
    for (const x of [...m.snapshots].reverse()) {
      sel.append(new Option(`#${x.sequenceNumber}  ${shortId(x.id)}  ${x.operation}${x.id === m.currentSnapshotId ? '  (current)' : ''}${(refs.get(x.id) ?? []).map((r) => `  ${r.type === 'tag' ? '◆' : '⑂'}${r.name}`).join('')}`, x.id));
    }
    sel.value = s?.id ?? '';
    sel.title = which === 'a' ? 'Snapshot A: compare from' : 'Snapshot B: compare to';
    sel.addEventListener('change', () => sel.value && choose(which, sel.value));
    const icon = s ? kindIcon('snapshot', 'S', opColor(s.operation)) : kindIcon('snapshot', '?');
    icon.classList.add('big');
    const meta = s
      ? h('div', 'diff-side-meta', opBadge(s.operation), el('span', 'muted', `#${s.sequenceNumber}`), relTime(s.timestampMs), ...(refs.get(s.id) ?? []).map(refPill),
        s.id === m.currentSnapshotId ? el('span', 'badge cur', 'current') : null,
        which === 'a' && usingParent ? el('span', 'badge', 'parent of B') : null)
      : h('div', 'diff-side-meta', el('span', 'muted', 'no parent'));
    return h('div', `diff-side side-${which}`, el('div', 'diff-side-label', which === 'a' ? 'A · from' : 'B · to'), h('div', 'diff-side-row', icon, h('div', 'diff-side-main', sel, meta)));
  };
  const swapBtn = toolButton('⇄', 'Swap A and B', swap, 'diff-swap');
  swapBtn.disabled = !A;
  const vsParent = toolButton('vs parent', 'Compare B with its parent snapshot', () => {
    const c = ctx.compare?.id;
    ctx.select(B.id);
    if (c && c !== B.id) ctx.select(c, true);
  });
  vsParent.disabled = usingParent || !B.parentId;
  return h('section', 'tcard diff-head',
    side('a', A), h('div', 'diff-arrow', el('span', 'diff-arrow-line'), swapBtn, el('span', 'diff-arrow-line')), side('b', B),
    el('span', 'diff-head-gap'),
    h('div', 'diff-head-acts', vsParent, toolButton('Snapshots', 'Open the Snapshots view (shift-click there to choose A)', () => ctx.go('snapshots')),
      el('span', 'muted small diff-hint', 'Shift-click in Snapshots picks A')));
}

// ---- commits between --------------------------------------------------------------------------------------

/** Ancestors of `id` (itself first). */
function ancestry(m: TableMetadata, id: string): Snapshot[] {
  const byId = new Map(m.snapshots.map((s) => [s.id, s]));
  const out: Snapshot[] = [];
  const seen = new Set<string>();
  for (let s = byId.get(id); s && !seen.has(s.id); s = s.parentId ? byId.get(s.parentId) : undefined) { seen.add(s.id); out.push(s); }
  return out;
}

function commitsCard(ctx: Ctx, A: Snapshot, B: Snapshot) {
  const m = ctx.meta;
  const upB = ancestry(m, B.id), upA = ancestry(m, A.id);
  const iA = upB.findIndex((s) => s.id === A.id);
  const iB = upA.findIndex((s) => s.id === B.id);
  let title: string, note: string, lanes: { label: string; path: Snapshot[]; start: Snapshot | null }[];
  if (iA >= 0) {
    const path = upB.slice(0, iA).reverse();
    title = `${path.length} commit${path.length === 1 ? '' : 's'} from A to B`;
    note = 'B descends from A: these commits turned A into B.';
    lanes = [{ label: '', path, start: A }];
  } else if (iB >= 0) {
    const path = upA.slice(0, iB).reverse();
    title = `${path.length} commit${path.length === 1 ? '' : 's'} from B to A`;
    note = 'A is newer than B, so the diff shows these commits undone.';
    lanes = [{ label: '', path, start: B }];
  } else {
    const inA = new Set(upA.map((s) => s.id));
    const base = upB.find((s) => inA.has(s.id)) ?? null;
    const cut = (up: Snapshot[]) => (base ? up.slice(0, up.findIndex((s) => s.id === base.id)) : up).reverse();
    title = 'A and B are on different lineages';
    note = base ? `They share snapshot #${base.sequenceNumber} (${shortId(base.id)}); each side's commits since then are below.` : 'They share no ancestor that is still in the metadata.';
    lanes = [{ label: 'to A', path: cut(upA), start: base }, { label: 'to B', path: cut(upB), start: base }];
  }
  const schemaChanges = schemaDiff(m, A, B);
  const schemaNote = A.schemaId !== null && B.schemaId !== null
    ? (A.schemaId === B.schemaId ? el('span', 'muted small', `Schema unchanged (#${B.schemaId})`)
      : el('span', 'small', `Schema #${A.schemaId} → #${B.schemaId} · ${schemaChanges.length} change${schemaChanges.length === 1 ? '' : 's'}`))
    : null;
  return cardWith(title, [schemaNote], el('div', 'muted small diff-note', note), ...lanes.map((l) => timeline(ctx, l.label, l.start, l.path, A, B)));
}

function timeline(ctx: Ctx, label: string, start: Snapshot | null, path: Snapshot[], A: Snapshot, B: Snapshot) {
  const MAX = 40;
  const shown: (Snapshot | 'gap')[] = path.length > MAX ? [...path.slice(0, MAX / 2), 'gap', ...path.slice(-MAX / 2)] : path;
  const node = (s: Snapshot, isStart = false) => {
    const tag = s.id === A.id ? 'A' : s.id === B.id ? 'B' : null;
    const sm = s.summary;
    const b = h('button', `tl-node${isStart ? ' start' : ''}${tag ? ` is-${tag.toLowerCase()}` : ''}`,
      h('span', 'tl-dot-wrap', el('span', 'tl-dot')),
      h('span', 'tl-label', tag ? el('span', `tl-tag tag-${tag.toLowerCase()}`, tag) : null, el('span', 'tl-op', s.operation)),
      el('span', 'tl-seq muted', `#${s.sequenceNumber}`),
      h('span', 'tl-delta', isStart ? el('span', 'muted', 'start') : deltaPair(num(sm['added-records']), num(sm['deleted-records']))));
    (b.querySelector('.tl-dot') as HTMLElement).style.setProperty('--op', opColor(s.operation));
    b.title = `${s.operation} ${s.id}\n#${s.sequenceNumber} · ${new Date(s.timestampMs).toLocaleString()}\nrecords +${fmtInt(sm['added-records'] ?? 0)} / −${fmtInt(sm['deleted-records'] ?? 0)}\nClick to open in Snapshots`;
    b.addEventListener('click', () => { ctx.select(s.id); ctx.go('snapshots'); });
    return b;
  };
  const items = [
    start ? node(start, true) : null,
    ...shown.map((x) => (x === 'gap' ? h('span', 'tl-gap muted', `… ${path.length - MAX} more …`) : node(x))),
  ];
  return h('div', 'tl-lane', label ? el('div', 'tl-lane-label muted', label) : null,
    path.length || start ? h('div', 'tl-track', ...items) : el('div', 'muted small', 'No commits.'));
}

// ---- schema ---------------------------------------------------------------------------------------------

function schemaDiff(m: TableMetadata, A: Snapshot, B: Snapshot): FieldChange[] {
  if (A.schemaId === null || B.schemaId === null || A.schemaId === B.schemaId) return [];
  const sa = m.schemas.find((s) => s.schemaId === A.schemaId), sb = m.schemas.find((s) => s.schemaId === B.schemaId);
  return sa && sb ? diffSchemas(sa, sb) : [];
}

const CHANGE_ICON: Record<string, [string, string]> = {
  added: ['+', 'var(--vscode-charts-green, #89d185)'], removed: ['−', 'var(--vscode-charts-red, #f14c4c)'],
  renamed: ['✎', 'var(--vscode-charts-blue, #3794ff)'], moved: ['↦', 'var(--vscode-charts-blue, #3794ff)'],
  type: ['T', 'var(--vscode-charts-orange, #d18616)'], required: ['!', 'var(--vscode-charts-orange, #d18616)'], optional: ['?', 'var(--vscode-charts-orange, #d18616)'],
  default: ['=', 'var(--vscode-charts-purple, #b180d7)'], doc: ['¶', 'var(--vscode-charts-purple, #b180d7)'],
};

function schemaCard(ctx: Ctx, A: Snapshot, B: Snapshot, changes: FieldChange[]) {
  const open = link('Open in Schema →', () => { ctx.saveViewState('schema', { schemaId: B.schemaId, against: A.schemaId }); ctx.go('schema'); });
  return cardWith(`Schema #${A.schemaId} → #${B.schemaId} · ${changes.length} change${changes.length === 1 ? '' : 's'}`, [open],
    h('div', 'schema-changes', ...changes.map((c) => {
      const [sym, color] = CHANGE_ICON[c.kind] ?? ['•', ''];
      const detail = c.kind === 'renamed' || c.kind === 'moved' ? `from ${c.from}` : c.from !== undefined && c.to !== undefined ? `${c.from || '∅'} → ${c.to || '∅'}` : c.to ?? c.from ?? '';
      return h('div', `sc-row sc-${c.kind}`, kindIcon('field', sym, color || undefined), el('span', 'mono sc-path', c.path), el('span', 'sc-kind muted', c.kind), el('span', 'mono muted sc-detail', detail));
    })));
}

// ---- results ---------------------------------------------------------------------------------------------

function renderDiff(ctx: Ctx, d: SnapshotDiff, A: Snapshot, B: Snapshot): HTMLElement[] {
  const m = ctx.meta;
  const count = (n: number) => n.toLocaleString();
  const stat = (label: string, value: Node, sub: Node | string) => h('div', 'tstat', h('div', 'tstat-v', value), el('div', 'tstat-k', label), h('div', 'tstat-sub', sub));
  const addRem = (add: number, rem: number, fmt: (n: number) => string) => h('span', 'dpair', el('span', add ? 'd-plus' : 'muted', `+${fmt(add)}`), el('span', rem ? 'd-minus' : 'muted', `−${fmt(rem)}`));
  const iA = ancestry(m, B.id).findIndex((s) => s.id === A.id);
  const iB = ancestry(m, A.id).findIndex((s) => s.id === B.id);
  const between = iA >= 0 ? iA : iB;
  const stats = h('div', 'tstats diff-stats',
    stat('Data & delete files', addRem(d.addedCount, d.removedCount, count), `${count(d.unchanged)} unchanged`),
    stat('Records', signed(d.records.added - d.records.removed), addRem(d.records.added, d.records.removed, count)),
    stat('Size', signed(d.bytes.added - d.bytes.removed, formatBytes), addRem(d.bytes.added, d.bytes.removed, formatBytes)),
    stat('Delete files', addRem(d.deletes.added, d.deletes.removed, count), 'position, equality, DVs'),
    stat('Commits between', el('span', '', between >= 0 ? String(between) : '—'), iA >= 0 ? 'B descends from A' : iB >= 0 ? 'reversed: A descends from B' : 'different lineages'));

  const changes = schemaDiff(m, A, B);
  const nothing = !d.addedCount && !d.removedCount;
  return [
    stats,
    h('div', changes.length ? 'diff-row' : '', commitsCard(ctx, A, B), changes.length ? schemaCard(ctx, A, B, changes) : null),
    ...(nothing ? [card('Files', emptyState('No file changes', 'A and B read exactly the same data and delete files.'))] : [partitionsCard(ctx, d), filesCard(ctx, d)]),
  ].filter((x): x is HTMLElement => !!x);
}

function partitionsCard(ctx: Ctx, d: SnapshotDiff) {
  const st = () => ctx.viewState<State>('diff');
  const search = searchBox('Filter partitions', st().partQ ?? '');
  const rows = [...d.partitions].sort((x, y) => Math.abs(y.addedRecords - y.removedRecords) - Math.abs(x.addedRecords - x.removedRecords) || (y.addedFiles + y.removedFiles) - (x.addedFiles + x.removedFiles));
  const max = Math.max(1, ...rows.map((p) => Math.max(p.addedRecords, p.removedRecords)));
  const host = el('div', 'diff-parts');
  const render = () => {
    const q = search.input.value.trim().toLowerCase();
    const match = rows.filter((p) => !q || (p.partition || '(unpartitioned)').toLowerCase().includes(q));
    search.setCount(q ? match.length : null);
    const list = st().allParts ? match : match.slice(0, PART_LIMIT);
    const t = h('table', 'diff-grid',
      h('thead', '', h('tr', '', el('th', '', 'Partition'), el('th', 'num', 'Files Δ'), el('th', 'num', 'Records Δ'), el('th', 'c-bars', 'Removed ◂ ▸ Added'), el('th', 'num', 'Net records'))),
      h('tbody', '', ...list.map((p) => {
        const bars = h('td', 'c-bars', h('span', 'dbar', h('span', 'dbar-l', el('span', 'dbar-fill')), h('span', 'dbar-r', el('span', 'dbar-fill'))));
        (bars.querySelector('.dbar-l .dbar-fill') as HTMLElement).style.width = `${(p.removedRecords / max) * 100}%`;
        (bars.querySelector('.dbar-r .dbar-fill') as HTMLElement).style.width = `${(p.addedRecords / max) * 100}%`;
        const name = el('td', 'mono c-part', p.partition || '(unpartitioned)');
        name.title = `${p.partition || '(unpartitioned)'}\nClick to show this partition's files`;
        const tr = h('tr', '', name, h('td', 'num', deltaPair(p.addedFiles, p.removedFiles)), h('td', 'num', deltaPair(p.addedRecords, p.removedRecords)), bars,
          h('td', 'num', signed(p.addedRecords - p.removedRecords)));
        tr.addEventListener('click', () => {
          const f = document.querySelector<HTMLInputElement>('.diff-files-card .filter');
          if (!f) return;
          const card = f.closest('.diff-files-card')!;
          const tab = p.addedFiles ? 'added' : 'removed';
          card.querySelector<HTMLElement>(`.tseg button[data-v="${tab}"]`)?.click();
          f.value = p.partition;
          f.dispatchEvent(new Event('input'));
          card.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        });
        tr.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: 'Copy partition', action: () => void navigator.clipboard.writeText(p.partition).then(() => ctx.toast('Partition copied')) },
          ]);
        });
        return tr;
      })));
    const more = match.length > list.length
      ? h('div', 'diff-more', link(`Show all ${match.length.toLocaleString()} partitions`, () => { ctx.saveViewState('diff', { allParts: true }); render(); }))
      : null;
    host.replaceChildren(match.length ? t : el('div', 'muted diff-none', 'No partitions match.'), ...(more ? [more] : []));
  };
  search.input.addEventListener('input', () => { ctx.saveViewState('diff', { partQ: search.input.value }); render(); });
  render();
  return cardWith(`Partitions changed · ${d.partitions.length.toLocaleString()}`, [search.wrap, search.count], host);
}

function filesCard(ctx: Ctx, d: SnapshotDiff) {
  const st = () => ctx.viewState<State>('diff');
  const initial = st().files ?? (d.addedCount || !d.removedCount ? 'added' : 'removed');
  let tab: 'added' | 'removed' = initial;
  const seg = segmented<'added' | 'removed'>([['added', `Added · ${d.addedCount.toLocaleString()}`], ['removed', `Removed · ${d.removedCount.toLocaleString()}`]], tab, (v) => {
    tab = v; ctx.saveViewState('diff', { files: v }); render();
  });
  seg.querySelector('[data-v="added"]')?.classList.add('seg-add');
  seg.querySelector('[data-v="removed"]')?.classList.add('seg-rem');
  const search = searchBox('Filter by name or partition  ( / )', st().fileQ ?? '');
  const host = el('div', 'diff-files');
  const copy = (text: string, what: string) => void navigator.clipboard.writeText(text).then(() => ctx.toast(what));
  const render = () => {
    const rows = tab === 'added' ? d.added : d.removed;
    const total = tab === 'added' ? d.addedCount : d.removedCount;
    const q = search.input.value.trim().toLowerCase();
    const match = q ? rows.filter((r) => r.path.toLowerCase().includes(q) || r.partition.toLowerCase().includes(q)) : rows;
    search.setCount(q ? match.length : null, 'file');
    if (!rows.length) { host.replaceChildren(emptyState(`No ${tab} files`, tab === 'added' ? 'B has no files that A does not.' : 'Every file of A is still in B.')); return; }
    const maxSize = Math.max(1, ...match.map(size));
    const t = h('table', 'diff-grid files',
      h('thead', '', h('tr', '', el('th', '', 'File'), el('th', 'c-ppart', 'Partition'), el('th', 'num', 'Records'), el('th', 'num c-size', 'Size'), el('th', 'c-acts', ''))),
      h('tbody', '', ...match.slice(0, FILE_LIMIT).map((r) => fileRow(r, tab, maxSize, copy, ctx))));
    const notes = [
      match.length > FILE_LIMIT ? `Showing ${FILE_LIMIT.toLocaleString()} of ${match.length.toLocaleString()}.` : '',
      rows.length < total ? `The comparison listed the first ${rows.length.toLocaleString()} of ${total.toLocaleString()} ${tab} files.` : '',
    ].filter(Boolean).join(' ');
    host.replaceChildren(match.length ? t : el('div', 'muted diff-none', 'No files match.'), ...(notes ? [el('div', 'muted small diff-more', notes)] : []));
  };
  search.input.addEventListener('input', () => { ctx.saveViewState('diff', { fileQ: search.input.value }); render(); });
  render();
  const c = cardWith('Files', [seg, search.wrap, search.count], host);
  c.classList.add('diff-files-card');
  return c;
}

const size = (r: FileRow) => r.contentSizeInBytes ?? r.fileSizeInBytes;

function fileRow(r: FileRow, tab: 'added' | 'removed', maxSize: number, copy: (t: string, w: string) => void, ctx: Ctx) {
  const name = h('td', 'c-file', h('div', 'c-file-in', kindIcon(r.content === 'data' ? 'file' : 'delete-file', tab === 'added' ? '+' : '−', tab === 'added' ? 'var(--vscode-charts-green, #89d185)' : 'var(--vscode-charts-red, #f14c4c)'),
    contentBadge(r), el('span', 'mono fname', baseName(r.path))));
  name.title = r.path;
  const sz = h('td', 'num c-size bar-cell', el('span', 'bar-text', formatBytes(size(r))));
  sz.style.setProperty('--bar', `${Math.max(2, (size(r) / maxSize) * 100)}%`);
  const cp = el('button', 'tact', '⎘');
  cp.title = 'Copy file path';
  cp.addEventListener('click', (e) => { e.stopPropagation(); copy(r.path, 'Path copied'); });
  const tr = h('tr', '', name, el('td', 'mono muted c-ppart', r.partition || '—'), el('td', 'num', fmtInt(r.recordCount)), sz, h('td', 'c-acts', h('span', 'tacts', cp)));
  tr.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: 'Copy file path', action: () => copy(r.path, 'Path copied') },
      { label: 'Copy file name', action: () => copy(baseName(r.path), 'Name copied') },
      { label: 'Copy partition', action: () => copy(r.partition, 'Partition copied'), disabled: !r.partition },
      '-',
      { label: 'Show its manifest decoded', action: () => ctx.openRaw(r.manifest) },
    ]);
  });
  return tr;
}
