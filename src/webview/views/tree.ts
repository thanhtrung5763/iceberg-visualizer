// Tree: metadata file → snapshot → manifest list → manifests → files, read lazily as nodes open.
import { formatBytes } from '../../core/format';
import type { FileRow, ManifestFile } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opBadge, shortId } from '../common';
import { call } from '../rpc';
import { badge, el, h, kvTable, link, section } from '../ui';
import { baseName, contentBadge, showFileDetail, statusBadge } from './fileDetail';

const PAGE = 100;

export const treeView: ViewDef = {
  id: 'tree',
  label: 'Tree',
  key: (ctx) => `${ctx.file}|${ctx.selected?.id ?? ''}`,
  create(ctx) {
    const root = el('div', 'view tree-view');
    const s = ctx.selected;
    if (!s) { root.append(el('div', 'empty', ctx.meta.snapshots.length ? 'Select a snapshot first.' : 'This table has no snapshots.')); return { el: root }; }
    const anatomy = el('div', 'anatomy');
    const tree = el('div', 'tree');
    tree.tabIndex = 0;
    const detail = el('div', 'tree-detail');
    root.append(h('div', 'toolbar-row', el('h3', '', 'Metadata tree'), el('span', 'muted', 'of snapshot'), link(shortId(s.id), () => ctx.go('snapshots'), s.id), opBadge(s.operation), el('span', 'spacer'), el('span', 'muted small', 'Select another snapshot in Snapshots to see its tree.')), anatomy, h('div', 'split fill', tree, detail));

    let active: HTMLElement | null = null;
    const activate = (row: HTMLElement, show: () => void) => {
      active?.classList.remove('active');
      active = row;
      row.classList.add('active');
      show();
    };
    const node = (label: Node[], opts: { leaf?: boolean; load?: (into: HTMLElement) => Promise<void>; onSelect?: () => void; open?: boolean; depth: number }) => {
      const wrap = el('div', 'tnode');
      const row = el('div', 'trow');
      row.style.paddingLeft = `${6 + opts.depth * 16}px`;
      const twist = el('span', 'twist', opts.leaf ? '' : '▸');
      row.append(twist, ...label);
      const kids = el('div', 'tkids');
      kids.hidden = true;
      let loaded = false;
      const toggle = async (open?: boolean) => {
        if (opts.leaf) return;
        const want = open ?? kids.hidden;
        kids.hidden = !want;
        twist.textContent = want ? '▾' : '▸';
        if (want && !loaded && opts.load) {
          loaded = true;
          kids.append(el('div', 'muted tloading', 'Loading…'));
          try { kids.replaceChildren(); await opts.load(kids); } catch (e) { kids.replaceChildren(el('div', 'error tloading', (e as Error).message)); }
        }
      };
      twist.addEventListener('click', (e) => { e.stopPropagation(); void toggle(); });
      row.addEventListener('click', () => { if (opts.onSelect) activate(row, opts.onSelect); else void toggle(); });
      row.addEventListener('dblclick', () => void toggle());
      wrap.append(row, kids);
      if (opts.open) void toggle(true);
      return wrap;
    };

    const entriesInto = async (into: HTMLElement, m: ManifestFile, depth: number, offset = 0) => {
      const page = await call('manifestEntries', { file: ctx.file, snapshotId: s.id, local: m.local!, offset, limit: PAGE });
      for (const r of page.rows) into.append(node(fileLabel(r, s.id), { leaf: true, depth, onSelect: () => void showFileDetail(detail, ctx, s.id, r) }));
      if (offset + PAGE < page.total) {
        const more = el('button', 'link tmore', `Show ${Math.min(PAGE, page.total - offset - PAGE)} more of ${fmtInt(page.total - offset - PAGE)} remaining`);
        more.style.marginLeft = `${22 + depth * 16}px`;
        more.addEventListener('click', async () => { more.remove(); await entriesInto(into, m, depth, offset + PAGE); });
        into.append(more);
      }
    };

    const listName = s.manifestList ? baseName(s.manifestList) : `${s.manifests?.length ?? 0} inline manifests (v1)`;
    const metaNode = node([el('span', 'ticon', '{ }'), el('span', 'mono', ctx.file), el('span', 'muted', ' table metadata')], {
      depth: 0, open: true,
      onSelect: () => detail.replaceChildren(h('div', '', el('h3', '', ctx.file), kvTable([['Format version', `v${ctx.meta.formatVersion}`], ['Snapshots', String(ctx.meta.snapshots.length)], ['Schemas', String(ctx.meta.schemas.length)], ['Partition specs', String(ctx.meta.specs.length)]]), link('Open the JSON', () => ctx.openRaw(ctx.file)))),
      load: async (into) => {
        into.append(node([el('span', 'ticon', '◉'), el('span', 'mono', shortId(s.id)), opBadge(s.operation), el('span', 'muted', ` seq ${s.sequenceNumber}`)], {
          depth: 1, open: true,
          onSelect: () => { ctx.go('snapshots'); },
          load: async (into2) => {
            into2.append(node([el('span', 'ticon', '☰'), el('span', 'mono', listName), el('span', 'muted', ' manifest list')], {
              depth: 2, open: true,
              onSelect: () => detail.replaceChildren(...listDetail(ctx, s.manifestList)),
              load: async (into3) => {
                const list = await call('manifestList', { file: ctx.file, snapshotId: s.id });
                renderAnatomy(anatomy, ctx, list);
                if (!list.length) into3.append(el('div', 'muted tloading', 'No manifests (empty snapshot).'));
                for (const m of list) {
                  into3.append(node(manifestLabel(m, s.id), {
                    depth: 3, leaf: !m.local,
                    onSelect: () => void manifestDetail(detail, ctx, m),
                    load: (into4) => entriesInto(into4, m, 4),
                  }));
                }
              },
            }));
          },
        }));
      },
    });
    tree.append(metaNode);
    anatomy.append(el('span', 'muted', 'Reading the manifest list…'));
    detail.append(el('div', 'empty', 'Select a node to see its details. Manifests open to list their files.'));
    return { el: root };
  },
};

function manifestLabel(m: ManifestFile, snapshotId: string): Node[] {
  const counts = `+${fmtInt(m.addedFiles)} ~${fmtInt(m.existingFiles)} −${fmtInt(m.deletedFiles)}`;
  return [
    el('span', 'ticon', m.content === 'deletes' ? '⊖' : '▤'),
    el('span', `mono${m.local ? '' : ' missing'}`, baseName(m.path)),
    m.content === 'deletes' ? badge('deletes', 'warn') : null,
    m.local ? null : badge('missing', 'warn'),
    m.addedSnapshotId === snapshotId ? badge('new in this snapshot') : null,
    el('span', 'muted small', `  spec #${m.specId} · files ${counts} · ${fmtInt((m.addedRows ?? 0) + (m.existingRows ?? 0))} rows`),
  ].filter((x): x is HTMLElement => x !== null);
}

function fileLabel(r: FileRow, snapshotId: string): Node[] {
  return [statusBadge(r, snapshotId), contentBadge(r), el('span', 'mono', baseName(r.path)), el('span', 'muted small', `  ${r.partition ? `${r.partition} · ` : ''}${fmtInt(r.recordCount)} rows · ${formatBytes(r.contentSizeInBytes ?? r.fileSizeInBytes)}`)];
}

function listDetail(ctx: Ctx, path: string | null): Node[] {
  if (!path) return [el('div', 'muted', 'Format v1 snapshot with its manifests listed in the metadata file.')];
  return [el('h3', '', baseName(path)), kvTable([['Path', h('span', 'mono selectable', path)]]), h('div', 'toolbar-row', link('Show decoded contents', () => ctx.openRaw(path)))];
}

async function manifestDetail(host: HTMLElement, ctx: Ctx, m: ManifestFile) {
  const info = kvTable([
    ['Path', h('span', 'mono selectable', m.path)],
    ['Content', m.content],
    ['Partition spec', `#${m.specId}`],
    ['Added by snapshot', link(shortId(m.addedSnapshotId), () => { ctx.select(m.addedSnapshotId); ctx.go('snapshots'); }, m.addedSnapshotId)],
    ['Sequence numbers', ctx.meta.formatVersion >= 2 ? `${m.sequenceNumber} (min ${m.minSequenceNumber})` : undefined],
    ['Files', `${fmtInt(m.addedFiles)} added · ${fmtInt(m.existingFiles)} existing · ${fmtInt(m.deletedFiles)} deleted`],
    ['Rows', `${fmtInt(m.addedRows)} added · ${fmtInt(m.existingRows)} existing · ${fmtInt(m.deletedRows)} deleted`],
    ['Length', m.length ? formatBytes(m.length) : undefined],
    ['First row id', m.firstRowId === null ? undefined : fmtInt(m.firstRowId)],
  ]);
  const parts = m.partitions.length ? (() => {
    const t = el('table', 'grid-table');
    t.append(h('tr', '', el('th', '', 'Partition field'), el('th', '', 'Lower'), el('th', '', 'Upper'), el('th', '', 'Nulls'), el('th', '', 'NaNs')));
    for (const p of m.partitions) t.append(h('tr', '', el('td', 'mono', p.name), el('td', 'mono', p.lower ?? '—'), el('td', 'mono', p.upper ?? '—'), el('td', '', p.containsNull ? 'yes' : 'no'), el('td', '', p.containsNan === null ? '—' : p.containsNan ? 'yes' : 'no')));
    return t;
  })() : el('div', 'muted', 'Unpartitioned');
  const actions = h('div', 'toolbar-row', m.local ? link('Show decoded contents', () => ctx.openRaw(m.path)) : null, m.local ? link('Show these files in Files', () => { ctx.saveViewState('files', { manifest: m.local, status: 'all' }); ctx.go('files'); }) : null);
  host.replaceChildren(h('div', 'toolbar-row', el('h3', '', baseName(m.path)), m.local ? null : badge('missing', 'warn')), actions, info, section('Partition summary (from the manifest list)', parts));
  if (!m.local) return;
  const header = el('div', 'muted', 'Reading header…');
  host.append(section('Avro header', header));
  try {
    const mi = await call('manifestInfo', { file: ctx.file, local: m.local });
    header.replaceWith(kvTable([['Entries', fmtInt(mi.entries)], ['Codec', mi.codec], ['Format version', String(mi.formatVersion)], ['Schema id', mi.schemaId === null ? undefined : `#${mi.schemaId}`], ...Object.entries(mi.meta).map(([k, v]) => [k, v] as [string, string])], 'kv small mono'));
  } catch (e) {
    header.replaceWith(el('div', 'error', (e as Error).message));
  }
}

function renderAnatomy(host: HTMLElement, ctx: Ctx, list: ManifestFile[]) {
  const data = list.filter((m) => m.content === 'data'), del = list.length - data.length;
  const files = (ms: ManifestFile[]) => ms.reduce((a, m) => a + (m.addedFiles ?? 0) + (m.existingFiles ?? 0), 0);
  const missing = list.filter((m) => !m.local).length;
  const box = (title: string, sub: string, cls = '') => h('div', `abox ${cls}`, el('div', 'abox-title', title), el('div', 'abox-sub', sub));
  const arrow = () => el('div', 'aarrow', '→');
  const s = ctx.selected!;
  host.replaceChildren(
    box('metadata.json', ctx.file.length > 28 ? `${ctx.file.slice(0, 26)}…` : ctx.file),
    arrow(), box('snapshot', `${shortId(s.id)} · ${s.operation}`),
    arrow(), box('manifest list', `${list.length} manifest${list.length === 1 ? '' : 's'}`),
    arrow(), h('div', 'astack', box('data manifests', `${data.length} → ${fmtInt(files(data))} files`, 'data'), del ? box('delete manifests', `${del} → ${fmtInt(files(list.filter((m) => m.content === 'deletes')))} files`, 'deletes') : null),
    missing ? box('missing', `${missing} manifest${missing === 1 ? '' : 's'} not in folder`, 'missing') : el('span'),
  );
}
