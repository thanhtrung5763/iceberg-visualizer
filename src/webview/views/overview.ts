// Overview: identity, current totals, health hints, refs, recent commits, properties, metadata history and
// Puffin statistics, laid out as cards in a responsive two-column grid.
import { formatAgo, formatBytes, formatCount, formatTime } from '../../core/format';
import type { Hint, Ref, Snapshot, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, num, opBadge, refPill, shortId } from '../common';
import { badge, cardWith, contextMenu, el, emptyState, h, kindIcon, link, searchBox, skeleton, toolButton, type MenuItem } from '../ui';
import { sourceNamer } from './partitions';

interface State { propText?: string; allHistory?: boolean }

export const overviewView: ViewDef = {
  id: 'overview',
  label: 'Overview',
  create(ctx) {
    const root = el('div', 'view overview ov');
    let cur = ctx;
    // The property filter keeps focus across re-renders (hints arrive later and re-render the view).
    const props = searchBox('Filter properties', ctx.viewState<State>('overview').propText ?? '');
    props.input.addEventListener('input', () => { cur.saveViewState('overview', { propText: props.input.value }); fillProps(); });
    const propBody = el('div', 'ov-props');
    const fillProps = () => renderProps(cur, propBody, props);
    const render = (c: Ctx) => {
      cur = c;
      root.replaceChildren(...build(c, props, propBody));
      fillProps();
    };
    render(ctx);
    root.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) { e.preventDefault(); props.input.focus(); props.input.select(); }
    });
    return { el: root, update: render };
  },
};

const SEV_ORDER: Record<string, number> = { error: 0, warn: 1, info: 2 };
const SEV_ICON: Record<string, string> = { error: '✕', warn: '!', info: 'i' };
const VIEW_LABEL: Record<string, string> = { snapshots: 'Snapshots', files: 'Files', tree: 'Tree', partitions: 'Partitions', charts: 'Charts', schema: 'Schema' };

function copy(ctx: Ctx, text: string, what = 'Copied') {
  void navigator.clipboard.writeText(text).then(() => ctx.toast(what), () => ctx.toast('Could not copy to the clipboard', true));
}

/** "db.table" from the table location, used in the procedure calls the hints suggest. */
function tableIdent(m: TableMetadata) {
  const parts = m.location.replace(/\/+$/, '').split('/').filter(Boolean);
  const t = parts[parts.length - 1] ?? 'tbl', db = parts[parts.length - 2];
  return (db && !/[:]/.test(db) ? `${db.replace(/\.db$/, '')}.${t}` : t);
}

export function procedureCall(m: TableMetadata, action: string) {
  return `CALL catalog.system.${action}(table => '${tableIdent(m)}')`;
}

/** Milliseconds as a short duration: 5 d, 12 h, 30 min. */
export function formatDuration(ms: number) {
  const min = ms / 60_000, hr = min / 60, d = hr / 24;
  const r1 = (x: number) => Math.round(x * 10) / 10;
  if (d >= 1) return `${r1(d)} d`;
  if (hr >= 1) return `${r1(hr)} h`;
  if (min >= 1) return `${Math.round(min)} min`;
  return `${Math.round(ms / 1000)} s`;
}

function build(ctx: Ctx, props: ReturnType<typeof searchBox>, propBody: HTMLElement): Node[] {
  const m = ctx.meta;
  const cur = m.snapshots.find((s) => s.id === m.currentSnapshotId) ?? null;
  const tableName = ctx.label.replace(/\/metadata\/?$/, '').split('/').pop() || ctx.label;
  return [
    hero(ctx, tableName, cur),
    stats(ctx, cur),
    h('div', 'ov-grid',
      h('div', 'ov-col', tag(health(ctx), 1), tag(details(ctx, cur), 4), tag(propertiesCard(ctx, props, propBody), 7)),
      h('div', 'ov-col', tag(refs(ctx), 2), tag(recent(ctx), 3), tag(history(ctx), 5), tag(puffin(ctx), 6))),
  ];
}

/** Order of a card when the two columns collapse into one. */
function tag(card: HTMLElement | null, order: number) {
  if (card) card.style.setProperty('--ov-order', String(order));
  return card;
}

// ---- hero -------------------------------------------------------------------------------------------

function hero(ctx: Ctx, name: string, cur: Snapshot | null) {
  const m = ctx.meta;
  const isLatest = !ctx.latest || ctx.latest === m.file;
  const loc = h('div', 'ov-loc',
    el('span', 'ov-loc-text mono', m.location),
    iconButton('⎘', 'Copy location', () => copy(ctx, m.location, 'Location copied')));
  loc.title = m.location;
  const updated = el('span', 'ov-updated');
  updated.append(el('span', 'muted', 'Updated '), el('strong', '', formatAgo(m.lastUpdatedMs)));
  updated.title = formatTime(m.lastUpdatedMs);
  return h('header', 'ov-hero',
    kindIcon('version', '▦', undefined, true),
    h('div', 'ov-hero-main',
      h('div', 'ov-hero-title', el('h2', '', name),
        badge(`format v${m.formatVersion}`, `fv fv${m.formatVersion}`),
        isLatest ? badge('latest version', 'ov-ok') : badge('older version', 'warn'),
        !cur ? badge('no snapshot', 'warn') : null),
      loc,
      h('div', 'ov-hero-meta muted small',
        updated,
        el('span', 'ov-dot', '·'),
        h('span', '', 'Snapshot ', cur ? link(shortId(cur.id), () => { ctx.select(cur.id); ctx.go('snapshots'); }, cur.id) : el('span', '', 'none'), cur ? ` · ${cur.operation}` : ''),
        el('span', 'ov-dot', '·'),
        h('span', '', 'UUID ', link(m.uuid.slice(0, 8) + '…', () => copy(ctx, m.uuid, 'UUID copied'), `${m.uuid} — click to copy`)))),
    h('div', 'ov-hero-actions',
      toolButton('{ } Open JSON', `Open ${m.file}`, () => ctx.openRaw(m.file)),
      toolButton('◇ Draw in Graph', 'Draw this metadata file as a graph', () => { ctx.saveViewState('graph', { mode: 'json', jsonPath: m.file }); ctx.go('graph'); }),
      isLatest || !ctx.latest ? null : toolButton('Show latest', `Switch to ${ctx.latest}`, () => ctx.setVersion(ctx.latest!), 'primary')));
}

function iconButton(text: string, title: string, onClick: () => void) {
  const b = el('button', 'ov-icon-btn', text);
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

// ---- stat cards -------------------------------------------------------------------------------------

function stats(ctx: Ctx, cur: Snapshot | null) {
  const m = ctx.meta;
  const s = cur?.summary ?? {};
  const files = num(s['total-data-files']), size = num(s['total-files-size']), recs = num(s['total-records']);
  const dels = num(s['total-delete-files']) ?? 0;
  const branches = m.refs.filter((r) => r.type === 'branch').length, tags = m.refs.length - branches;
  const added = num(s['added-records']), removed = num(s['deleted-records']);
  const target = Number(m.properties['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);
  const avg = files && size !== null ? size / files : null;
  const card = (kind: string, icon: string, label: string, value: string, sub: (Node | string)[], go: () => void, title: string, tone = '') => {
    const c = h('button', `tstat ov-stat ${tone}`.trim(),
      h('div', 'ov-stat-top', kindIcon(kind, icon), el('span', 'tstat-k', label)),
      el('div', 'tstat-v', value),
      h('div', 'tstat-sub', ...sub));
    c.title = title;
    c.addEventListener('click', go);
    return c;
  };
  const delta = added || removed ? h('span', '', added ? el('span', 'plus', `+${formatCount(added)}`) : '', added && removed ? ' ' : '', removed ? el('span', 'minus', `−${formatCount(removed)}`) : '', ' last commit') : 'no change last commit';
  return h('div', 'ov-stats',
    card('snapshot', '#', 'Records', recs === null ? '—' : fmtInt(recs), cur ? [delta] : ['no snapshot'], () => ctx.go('charts'), 'Records over time in Charts'),
    card('file', 'D', 'Data files', fmtInt(files), [avg === null ? '—' : `avg ${formatBytes(avg)}`, avg !== null && avg < target / 4 ? el('span', 'ov-warn-text', ' · small') : ''], () => { ctx.saveViewState('files', { content: 'data', status: 'live', partition: null, sizeRange: null }); ctx.go('files'); }, 'List the live data files'),
    card('delete-file', '−', 'Delete files', fmtInt(dels), [`${formatCount(num(s['total-position-deletes']) ?? 0)} pos · ${formatCount(num(s['total-equality-deletes']) ?? 0)} eq rows`], () => { ctx.saveViewState('files', { content: 'deletes', status: 'live', partition: null, sizeRange: null }); ctx.go('files'); }, 'List the live delete files', dels ? 'tone-warn' : ''),
    card('manifest', '◔', 'Total size', size === null ? '—' : formatBytes(size), [`target file ${formatBytes(target)}`], () => ctx.go('charts'), 'Table size and file size distribution in Charts'),
    card('ref', '⑂', 'Snapshots', fmtInt(m.snapshots.length), [`${branches} branch${branches === 1 ? '' : 'es'} · ${tags} tag${tags === 1 ? '' : 's'}`], () => ctx.go('snapshots'), 'Snapshot history'),
    card('schema', '{}', 'Schemas', String(m.schemas.length), [`current #${m.currentSchemaId} · ${m.lastColumnId} col ids`], () => ctx.go('schema'), 'Schema evolution'),
    card('partition', 'P', 'Partition specs', String(m.specs.length), [`default #${m.defaultSpecId} · ${m.sortOrders.length} sort order${m.sortOrders.length === 1 ? '' : 's'}`], () => ctx.go('partitions'), 'Partition specs and data layout'),
  );
}

// ---- health -----------------------------------------------------------------------------------------

function health(ctx: Ctx) {
  const hints = ctx.hints;
  const counts = (hints ?? []).reduce<Record<string, number>>((a, x) => { a[x.severity] = (a[x.severity] ?? 0) + 1; return a; }, {});
  const summary = hints === null ? null : h('span', 'ov-sev-summary',
    ...(['error', 'warn', 'info'] as const).filter((k) => counts[k]).map((k) => h('span', `ov-sev-count sev-${k}`, el('span', 'ov-sev-ico', SEV_ICON[k]), String(counts[k]))));
  let body: Node;
  if (hints === null) body = h('div', 'ov-checking', skeleton(3), el('div', 'muted small', 'Checking the metadata and the current manifests…'));
  else if (!hints.length) body = h('div', 'ov-healthy', el('span', 'ov-healthy-ico', '✓'), h('div', '', el('div', 'ov-hint-title', 'No issues found'), el('div', 'muted small', 'Snapshot retention, file sizes, manifests and deletes look fine.')));
  else body = h('ul', 'ov-hints', ...[...hints].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]).map((hi) => hintRow(ctx, hi)));
  return cardWith('Health', [summary], body);
}

function hintRow(ctx: Ctx, hi: Hint) {
  const actions: Node[] = [];
  if (hi.action) {
    const call = procedureCall(ctx.meta, hi.action);
    const code = el('code', 'ov-call', call);
    code.title = 'Spark procedure; replace catalog with your catalog name';
    actions.push(h('div', 'ov-call-row', code, iconButton('⎘', 'Copy procedure call', () => copy(ctx, call, 'Procedure call copied'))));
  }
  const li = h('li', `ov-hint sev-${hi.severity}`,
    el('span', 'ov-sev-ico', SEV_ICON[hi.severity]),
    h('div', 'ov-hint-body', el('div', 'ov-hint-title', hi.title), el('div', 'ov-hint-detail', hi.detail), ...actions),
    hi.view ? h('div', 'ov-hint-go', link(`${VIEW_LABEL[hi.view] ?? hi.view} →`, () => ctx.go(hi.view!), `Open ${VIEW_LABEL[hi.view] ?? hi.view}`)) : null);
  return li;
}

// ---- table details ----------------------------------------------------------------------------------

function details(ctx: Ctx, cur: Snapshot | null) {
  const m = ctx.meta;
  const rows: [string, Node | string][] = [
    ['UUID', h('span', 'ov-copyable mono', m.uuid, iconButton('⎘', 'Copy UUID', () => copy(ctx, m.uuid, 'UUID copied')))],
    ['Location', h('span', 'ov-copyable mono', m.location, iconButton('⎘', 'Copy location', () => copy(ctx, m.location, 'Location copied')))],
    ['Format version', h('span', '', badge(`v${m.formatVersion}`, `fv fv${m.formatVersion}`), el('span', 'muted small', m.formatVersion >= 3 ? ' row lineage, deletion vectors, defaults' : m.formatVersion === 2 ? ' row-level deletes, sequence numbers' : ' analytic tables'))],
    ['Last updated', h('span', '', formatTime(m.lastUpdatedMs), el('span', 'muted', ` · ${formatAgo(m.lastUpdatedMs)}`))],
    ['Current snapshot', cur ? h('span', '', link(shortId(cur.id), () => { ctx.select(cur.id); ctx.go('snapshots'); }, cur.id), ' ', opBadge(cur.operation), el('span', 'muted', ` #${cur.sequenceNumber} · ${formatAgo(cur.timestampMs)}`)) : el('span', 'muted', 'none')],
  ];
  if (m.formatVersion >= 2) rows.push(['Last sequence number', String(m.lastSequenceNumber)]);
  if (m.nextRowId !== null) rows.push(['Next row id', fmtInt(m.nextRowId)]);
  rows.push(['Last column / partition id', `${m.lastColumnId} / ${m.lastPartitionId}`]);
  rows.push(['Metadata file', h('span', 'ov-copyable mono', link(m.file, () => ctx.openRaw(m.file), 'Open the JSON'))]);
  const t = el('table', 'ov-kv');
  for (const [k, v] of rows) t.append(h('tr', '', el('th', '', k), h('td', '', v)));
  return cardWith('Table', [], t);
}

// ---- properties -------------------------------------------------------------------------------------

const GROUPS: [string, string, (k: string) => boolean][] = [
  ['write', 'Write', (k) => k.startsWith('write.')],
  ['read', 'Read', (k) => k.startsWith('read.')],
  ['commit', 'Commit', (k) => k.startsWith('commit.')],
  ['history', 'History & retention', (k) => k.startsWith('history.') || k.startsWith('gc.') || k.startsWith('write.metadata.')],
  ['format', 'Format', (k) => k.startsWith('format') || k.startsWith('parquet.') || k.startsWith('orc.') || k.startsWith('avro.')],
  ['other', 'Other', () => true],
];

/** Human reading of a property value: sizes and durations. */
function readable(k: string, v: string): string | null {
  const n = Number(v);
  if (!Number.isFinite(n) || v.trim() === '') return null;
  if (/bytes$/.test(k) && n >= 1024) return formatBytes(n);
  if (/-ms$/.test(k) && n >= 1000) return formatDuration(n);
  return null;
}

function propertiesCard(ctx: Ctx, props: ReturnType<typeof searchBox>, body: HTMLElement) {
  const n = Object.keys(ctx.meta.properties).length;
  return cardWith(`Properties · ${n}`, [n > 4 ? h('div', 'ov-props-tools', props.count, props.wrap) : null], body);
}

function renderProps(ctx: Ctx, body: HTMLElement, props: ReturnType<typeof searchBox>) {
  const all = Object.entries(ctx.meta.properties).sort(([a], [b]) => a.localeCompare(b));
  if (!all.length) { body.replaceChildren(el('div', 'muted small ov-pad', 'No table properties are set.')); props.setCount(null); return; }
  const q = props.input.value.trim().toLowerCase();
  const shown = q ? all.filter(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q)) : all;
  props.setCount(q ? shown.length : null);
  if (!shown.length) { body.replaceChildren(el('div', 'muted small ov-pad', `No property matches “${props.input.value}”.`)); return; }
  const left = new Map(shown);
  const out: Node[] = [];
  for (const [id, label, test] of GROUPS) {
    const items = [...left].filter(([k]) => test(k));
    if (!items.length) continue;
    for (const [k] of items) left.delete(k);
    out.push(h('div', `ov-pgroup g-${id}`, h('div', 'ov-pgroup-head', el('span', '', label), el('span', 'tcount', String(items.length))),
      ...items.map(([k, v]) => {
        const hr = readable(k, v);
        const row = h('div', 'ov-prow', el('span', 'ov-pkey mono', k), h('span', 'ov-pval mono', v, hr ? el('span', 'ov-phuman', hr) : null),
          iconButton('⎘', 'Copy value', () => copy(ctx, v, `${k} copied`)));
        row.title = `${k} = ${v}`;
        row.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, [{ label: 'Copy value', action: () => copy(ctx, v) }, { label: 'Copy key', action: () => copy(ctx, k) }, { label: 'Copy as SQL', action: () => copy(ctx, `ALTER TABLE ${tableIdent(ctx.meta)} SET TBLPROPERTIES ('${k}' = '${v}')`, 'SQL copied') }]); });
        return row;
      })));
  }
  body.replaceChildren(...out);
}

// ---- branches & tags --------------------------------------------------------------------------------

function refs(ctx: Ctx) {
  const m = ctx.meta;
  const byId = new Map(m.snapshots.map((s) => [s.id, s]));
  const sorted = [...m.refs].sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.type !== b.type ? (a.type === 'branch' ? -1 : 1) : a.name.localeCompare(b.name)));
  if (!sorted.length) return cardWith('Branches & tags', [], emptyState('No refs', 'This table has no branches or tags yet.'));
  const rows = sorted.map((r) => refRow(ctx, r, byId.get(r.snapshotId)));
  const head = h('div', 'ov-row ov-ref ov-head', el('span', '', 'Ref'), el('span', '', 'Snapshot'), el('span', 'num', 'Records'), el('span', '', 'Age'), el('span', '', 'Retention'));
  const branches = m.refs.filter((r) => r.type === 'branch').length;
  return cardWith('Branches & tags', [el('span', 'muted small', `${branches} branch${branches === 1 ? '' : 'es'} · ${m.refs.length - branches} tag${m.refs.length - branches === 1 ? '' : 's'}`)], h('div', 'ov-table', head, ...rows));
}

function retention(r: Ref) {
  const parts = [
    r.minSnapshotsToKeep !== undefined ? `keep ≥ ${r.minSnapshotsToKeep}` : null,
    r.maxSnapshotAgeMs !== undefined ? `snapshots ≤ ${formatDuration(r.maxSnapshotAgeMs)}` : null,
    r.maxRefAgeMs !== undefined ? `ref ≤ ${formatDuration(r.maxRefAgeMs)}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function refRow(ctx: Ctx, r: Ref, s: Snapshot | undefined) {
  const m = ctx.meta;
  const isCur = r.snapshotId === m.currentSnapshotId;
  const keep = retention(r);
  const row = h('div', `ov-row ov-ref clickable${ctx.selected?.id === r.snapshotId ? ' selected' : ''}`,
    h('span', 'ov-ref-name', refPill(r)),
    h('span', 'mono', shortId(r.snapshotId), isCur ? badge('current') : null),
    el('span', 'num', s ? formatCount(Number(s.summary['total-records'] ?? 0)) : '—'),
    el('span', 'muted', s ? formatAgo(s.timestampMs) : 'expired'),
    el('span', keep ? '' : 'muted', keep || 'table default'));
  row.title = `${r.type} ${r.name} → ${r.snapshotId}${s ? `\n${formatTime(s.timestampMs)}` : ''}`;
  row.tabIndex = 0;
  const open = () => { ctx.select(r.snapshotId); ctx.go('snapshots'); };
  row.addEventListener('click', open);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  row.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, snapshotMenu(ctx, r.snapshotId)); });
  return row;
}

function snapshotMenu(ctx: Ctx, id: string): (MenuItem | '-')[] {
  return [
    { label: 'Select snapshot', action: () => ctx.select(id) },
    { label: 'Show in Snapshots', action: () => { ctx.select(id); ctx.go('snapshots'); } },
    { label: 'List live files', action: () => { ctx.select(id); ctx.saveViewState('files', { status: 'live', partition: null, sizeRange: null }); ctx.go('files'); } },
    { label: 'Focus in Graph', action: () => { ctx.saveViewState('graph', { mode: 'table', focus: id }); ctx.go('graph'); } },
    '-',
    { label: 'Copy snapshot id', action: () => copy(ctx, id, 'Snapshot id copied') },
  ];
}

// ---- recent commits ---------------------------------------------------------------------------------

function recent(ctx: Ctx) {
  const m = ctx.meta;
  if (!m.snapshots.length) return null;
  const list = [...m.snapshots].sort((a, b) => b.sequenceNumber - a.sequenceNumber || b.timestampMs - a.timestampMs).slice(0, 5);
  const refs = new Map<string, Ref[]>();
  for (const r of m.refs) refs.set(r.snapshotId, [...(refs.get(r.snapshotId) ?? []), r]);
  const rows = list.map((s) => {
    const add = num(s.summary['added-records']), del = num(s.summary['deleted-records']);
    const row = h('div', `ov-row ov-commit clickable${ctx.selected?.id === s.id ? ' selected' : ''}`,
      h('span', 'ov-commit-op', opBadge(s.operation)),
      h('span', 'ov-commit-id mono', shortId(s.id), el('span', 'muted', ` #${s.sequenceNumber}`), ...(refs.get(s.id) ?? []).map(refPill)),
      h('span', 'num ov-commit-delta', add ? el('span', 'plus', `+${formatCount(add)}`) : null, add && del ? ' ' : '', del ? el('span', 'minus', `−${formatCount(del)}`) : null, !add && !del ? el('span', 'muted', '±0') : null),
      el('span', 'muted num', formatAgo(s.timestampMs)));
    row.title = `${s.id}\n${formatTime(s.timestampMs)}`;
    row.tabIndex = 0;
    row.addEventListener('click', () => ctx.select(s.id));
    row.addEventListener('dblclick', () => ctx.go('snapshots'));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter') ctx.select(s.id); });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, snapshotMenu(ctx, s.id)); });
    return row;
  });
  return cardWith('Recent commits', [link('All snapshots →', () => ctx.go('snapshots'))], h('div', 'ov-table', ...rows));
}

// ---- metadata history -------------------------------------------------------------------------------

function history(ctx: Ctx) {
  const m = ctx.meta;
  const known = new Map(ctx.versions.map((v) => [v.file, v]));
  const all = [...m.metadataLog.map((e) => ({ file: e.file.split('/').pop()!, t: e.timestampMs })), { file: m.file, t: m.lastUpdatedMs }].reverse();
  const st = ctx.viewState<State>('overview');
  const limit = 6;
  const entries = st.allHistory ? all : all.slice(0, limit);
  const items = entries.map((e, i) => {
    const v = known.get(e.file);
    const shown = e.file === m.file, missing = !v, latest = e.file === ctx.latest;
    const seq = v?.seq ?? Number(/^v?(\d+)/.exec(e.file)?.[1] ?? NaN);
    const short = e.file.replace(/^(\d+)-([0-9a-f]{8})[0-9a-f-]*(\..*)$/, '$1-$2…$3');
    const li = h('li', `ov-tl-item${shown ? ' shown' : ''}${missing ? ' missing' : ''}${i === entries.length - 1 && entries.length === all.length ? ' last' : ''}`,
      el('span', 'ov-tl-dot'),
      h('div', 'ov-tl-body',
        h('div', 'ov-tl-name', Number.isFinite(seq) ? el('span', 'ov-tl-seq', `#${seq}`) : null, el('span', 'mono ov-tl-file', short),
          shown ? badge('shown', 'shown') : null, latest ? badge('current') : null, missing ? badge('missing', 'warn') : null),
        el('span', 'muted small ov-tl-when', formatAgo(e.t))));
    li.title = `${e.file}\n${formatTime(e.t)}`;
    if (!missing && !shown) {
      li.classList.add('clickable');
      li.tabIndex = 0;
      li.addEventListener('click', () => ctx.setVersion(e.file));
      li.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ctx.setVersion(e.file); });
    }
    if (!missing) li.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      contextMenu(ev.clientX, ev.clientY, [
        { label: 'Show this version', action: () => ctx.setVersion(e.file), disabled: shown },
        { label: 'Open the JSON', action: () => ctx.openRaw(e.file) },
        { label: 'Draw in Graph', action: () => { ctx.saveViewState('graph', { mode: 'json', jsonPath: e.file }); ctx.go('graph'); } },
        '-', { label: 'Copy file name', action: () => copy(ctx, e.file) },
      ]);
    });
    return li;
  });
  const more = all.length > limit ? link(st.allHistory ? 'Show fewer' : `Show all ${all.length}`, () => { ctx.saveViewState('overview', { allHistory: !st.allHistory }); ctx.go('overview'); }) : null;
  return cardWith(`Metadata history · ${all.length}`, [link('Open in Tree →', () => ctx.go('tree'))], h('ol', 'ov-timeline', ...items), more ? h('div', 'ov-more', more) : null);
}

// ---- Puffin statistics ------------------------------------------------------------------------------

function puffin(ctx: Ctx) {
  const m = ctx.meta;
  if (!m.statistics.length) return null;
  const name = sourceNamer(m);
  const cards = [...m.statistics].reverse().map((st) => {
    const file = st.path.split('/').pop() ?? st.path;
    const max = Math.max(1, ...st.blobs.map((b) => Number(b.properties.ndv ?? 0)));
    const recs = Number(m.snapshots.find((s) => s.id === st.snapshotId)?.summary['total-records'] ?? 0);
    const rows = st.blobs.map((b) => {
      const ndv = b.properties.ndv !== undefined ? Number(b.properties.ndv) : null;
      const cols = b.fields.map((f) => name(f));
      const bar = el('span', 'ov-ndv-bar');
      bar.style.setProperty('--f', String(ndv === null ? 0 : ndv / max));
      const row = h('div', 'ov-row ov-blob',
        h('span', 'ov-blob-col', kindIcon('field', 'c'), el('span', '', cols.map((c) => c.name).join(', ')), ...cols.filter((c) => c.dropped).map(() => badge('dropped', 'warn'))),
        el('span', 'mono muted small ov-blob-type', b.type.replace(/^apache-datasketches-/, '')),
        h('span', 'num ov-ndv', bar, el('span', 'ov-ndv-v', ndv === null ? '—' : ndv.toLocaleString())));
      row.title = `${cols.map((c) => `${c.name} (${c.type})`).join(', ')}\n${b.type}${ndv !== null && recs ? `\nNDV ${ndv.toLocaleString()} of ${recs.toLocaleString()} records (${((ndv / recs) * 100).toFixed(1)}%)` : ''}`;
      return row;
    });
    return h('div', 'ov-puffin',
      h('div', 'ov-puffin-head', kindIcon('stats', 'ST'),
        h('span', '', 'Snapshot ', link(shortId(st.snapshotId), () => { ctx.select(st.snapshotId); ctx.go('snapshots'); }, st.snapshotId)),
        st.snapshotId === m.currentSnapshotId ? badge('current') : null,
        el('span', 'spacer'),
        link(file.length > 28 ? `${file.slice(0, 14)}…${file.slice(-12)}` : file, () => ctx.openRaw(st.path), st.path),
        el('span', 'muted small', formatBytes(st.fileSizeInBytes))),
      h('div', 'ov-row ov-blob ov-head', el('span', '', 'Column'), el('span', '', 'Sketch'), el('span', 'num', 'Distinct values')),
      ...rows);
  });
  return cardWith(`Statistics (Puffin) · ${m.statistics.length}`, [], ...cards);
}
