// Overview: identity, current totals, health hints, refs, properties, metadata history.
import { formatAgo, formatBytes, formatTime } from '../../core/format';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, num, refPill, shortId } from '../common';
import { badge, el, h, kvTable, link, section } from '../ui';
import { sourceNamer } from './partitions';

export const overviewView: ViewDef = {
  id: 'overview',
  label: 'Overview',
  create(ctx) {
    const root = el('div', 'view overview');
    const render = (c: Ctx) => root.replaceChildren(...build(c));
    render(ctx);
    return { el: root, update: render };
  },
};

function build(ctx: Ctx): Node[] {
  const m = ctx.meta;
  const cur = m.snapshots.find((s) => s.id === m.currentSnapshotId) ?? null;
  const s = cur?.summary ?? {};
  const files = num(s['total-data-files']), size = num(s['total-files-size']);
  const card = (label: string, value: string, sub?: string, view?: string) => {
    const c = h('div', `card${view ? ' clickable' : ''}`, el('div', 'card-label', label), el('div', 'card-value', value), sub ? el('div', 'card-sub', sub) : null);
    if (view) c.addEventListener('click', () => ctx.go(view));
    return c;
  };
  const branches = m.refs.filter((r) => r.type === 'branch').length, tags = m.refs.length - branches;
  const cards = h('div', 'cards',
    card('Records', fmtInt(s['total-records']), cur ? `+${fmtInt(s['added-records'] ?? 0)} last commit` : 'no snapshot', 'charts'),
    card('Data files', fmtInt(files), files && size !== null ? `avg ${formatBytes(size / files)}` : undefined, 'files'),
    card('Delete files', fmtInt(s['total-delete-files'] ?? 0), `${fmtInt(s['total-position-deletes'] ?? 0)} pos · ${fmtInt(s['total-equality-deletes'] ?? 0)} eq`, 'files'),
    card('Total size', size === null ? '—' : formatBytes(size), undefined, 'charts'),
    card('Snapshots', fmtInt(m.snapshots.length), `${branches} branch${branches === 1 ? '' : 'es'} · ${tags} tag${tags === 1 ? '' : 's'}`, 'snapshots'),
    card('Schemas', String(m.schemas.length), `current #${m.currentSchemaId} · ${m.lastColumnId} column ids`, 'schema'),
    card('Partition specs', String(m.specs.length), `default #${m.defaultSpecId}`, 'partitions'),
  );

  const curLink = cur ? h('span', '', link(shortId(cur.id), () => { ctx.select(cur.id); ctx.go('snapshots'); }, cur.id), ` · ${cur.operation} · ${formatTime(cur.timestampMs)}`) : 'none';
  const identity = kvTable([
    ['Location', m.location],
    ['UUID', m.uuid],
    ['Format version', h('span', '', badge(`v${m.formatVersion}`, `fv fv${m.formatVersion}`))],
    ['Last updated', `${formatTime(m.lastUpdatedMs)} (${formatAgo(m.lastUpdatedMs)})`],
    ['Current snapshot', curLink],
    ['Last sequence number', m.formatVersion >= 2 ? String(m.lastSequenceNumber) : undefined],
    ['Next row id', m.nextRowId !== null ? fmtInt(m.nextRowId) : undefined],
    ['Metadata file', h('span', '', link(m.file, () => ctx.openRaw(m.file), 'Open the JSON'))],
  ]);

  const hints = ctx.hints === null ? el('div', 'muted', 'Checking…')
    : ctx.hints.length === 0 ? el('div', 'muted', 'No issues found from the metadata.')
    : h('ul', 'hints', ...ctx.hints.map((hi) => {
      const li = h('li', `hint ${hi.severity}`, el('div', 'hint-title', hi.title), el('div', 'hint-detail', hi.detail));
      if (hi.action) li.append(el('code', 'hint-action', `CALL system.${hi.action}(…)`));
      if (hi.view) { li.classList.add('clickable'); li.addEventListener('click', () => ctx.go(hi.view!)); }
      return li;
    }));

  const refs = el('table', 'grid-table');
  refs.append(h('tr', '', el('th', '', 'Ref'), el('th', '', 'Snapshot'), el('th', '', 'Retention')));
  for (const r of m.refs) {
    const keep = [r.minSnapshotsToKeep !== undefined && `keep ≥ ${r.minSnapshotsToKeep}`, r.maxSnapshotAgeMs !== undefined && `snapshots ≤ ${Math.round(r.maxSnapshotAgeMs / 3_600_000)} h`, r.maxRefAgeMs !== undefined && `ref ≤ ${Math.round(r.maxRefAgeMs / 3_600_000)} h`].filter(Boolean).join(', ');
    refs.append(h('tr', '', h('td', '', refPill(r)), h('td', '', link(shortId(r.snapshotId), () => { ctx.select(r.snapshotId); ctx.go('snapshots'); }, r.snapshotId)), el('td', 'muted', keep || 'table default')));
  }

  const props = Object.entries(m.properties).sort(([a], [b]) => a.localeCompare(b));
  const propTable = props.length ? kvTable(props.map(([k, v]) => [k, v]), 'kv mono') : el('div', 'muted', 'No properties.');

  const known = new Set(ctx.versions.map((v) => v.file));
  const log = el('table', 'grid-table');
  log.append(h('tr', '', el('th', '', 'Metadata version'), el('th', '', 'Written')));
  const entries = [...m.metadataLog.map((e) => ({ file: e.file.split('/').pop()!, t: e.timestampMs })), { file: m.file, t: m.lastUpdatedMs }].reverse();
  for (const e of entries) {
    const name = e.file === m.file ? h('span', '', el('strong', '', e.file), badge('shown')) : known.has(e.file) ? link(e.file, () => ctx.setVersion(e.file)) : h('span', 'muted', e.file, badge('missing', 'warn'));
    log.append(h('tr', '', h('td', 'mono', name), el('td', '', formatTime(e.t))));
  }

  const name = sourceNamer(m);
  const stats = m.statistics.length
    ? h('div', '', ...m.statistics.map((st) => {
      const t = el('table', 'grid-table');
      t.append(h('tr', '', el('th', '', 'Column'), el('th', '', 'Statistic'), el('th', 'num', 'Distinct values (NDV)')));
      for (const b of st.blobs) t.append(h('tr', '', el('td', '', b.fields.map((f) => name(f).name).join(', ')), el('td', 'mono muted', b.type), el('td', 'num', b.properties.ndv ? Number(b.properties.ndv).toLocaleString() : '—')));
      const file = st.path.split('/').pop() ?? st.path;
      return h('div', 'card-block',
        h('div', 'toolbar-row', el('span', '', 'Snapshot '), link(shortId(st.snapshotId), () => { ctx.select(st.snapshotId); ctx.go('snapshots'); }, st.snapshotId), st.snapshotId === m.currentSnapshotId ? badge('current') : null, el('span', 'spacer'), link(file, () => ctx.openRaw(st.path), `${st.path} (${formatBytes(st.fileSizeInBytes)})`)),
        t);
    }))
    : null;

  return [
    h('div', 'title-row', el('h2', '', ctx.label.replace(/\/metadata$/, '')), badge(`format v${m.formatVersion}`, `fv fv${m.formatVersion}`)),
    cards,
    h('div', 'columns',
      h('div', 'col', section('Table', identity), section('Health', hints)),
      h('div', 'col', section('Branches & tags', refs), stats ? section('Statistics (Puffin)', stats) : null, section('Metadata history', log)),
    ),
    section(`Properties (${props.length})`, propTable),
  ];
}
