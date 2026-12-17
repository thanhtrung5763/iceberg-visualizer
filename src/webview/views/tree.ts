// Tree: every metadata version → snapshots (and schemas, specs, refs, statistics) → manifest list →
// manifests → files. Nodes load lazily. Selecting a version, snapshot or file drives the other views;
// selections made elsewhere are revealed here.
import { formatBytes, formatTime } from '../../core/format';
import { typeToString } from '../../core/metadata';
import type { FileRow, ManifestFile, Snapshot, TableMetadata, VersionInfo } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opBadge, reachable, refPill, refsBySnapshot, shortId } from '../common';
import { call } from '../rpc';
import { badge, contextMenu, el, h, kvTable, link, section, type MenuItem } from '../ui';
import { baseName, contentBadge, showFileDetail, statusBadge } from './fileDetail';
import { sourceNamer } from './partitions';
import { snapshotDetail } from './snapshots';

const PAGE = 100;

interface TNode {
  key: string;
  wrap: HTMLElement;
  row: HTMLElement;
  kids: HTMLElement;
  twist: HTMLElement;
  parent: TNode | null;
  leaf: boolean;
  loaded: boolean;
  load?: (n: TNode) => Promise<void>;
  select?: () => void;
  menu?: () => (MenuItem | '-')[];
  /** Text the filter matches against. */
  text: string;
}

interface State { filter?: string }

export const treeView: ViewDef = {
  id: 'tree',
  label: 'Tree',
  create(ctx) {
    let cur = ctx;
    const root = el('div', 'view tree-view');
    const filter = el('input', 'filter');
    filter.placeholder = 'Filter loaded nodes: snapshot id, operation, ref, file…';
    filter.value = ctx.viewState<State>('tree').filter ?? '';
    const anatomy = el('div', 'anatomy');
    const tree = el('div', 'tree');
    tree.tabIndex = 0;
    const detail = el('div', 'tree-detail');
    const expandBtn = el('button', '', 'Reveal selection');
    expandBtn.title = 'Expand the tree to the selected snapshot of the shown version';
    const collapseBtn = el('button', '', 'Collapse all');
    root.append(h('div', 'toolbar-row', el('h3', '', 'Metadata tree'), filter, el('span', 'spacer'), expandBtn, collapseBtn), anatomy, h('div', 'split fill', tree, detail));
    detail.append(el('div', 'empty', 'Select a node. Versions and snapshots you select become the shown version and selected snapshot in every view.'));

    const nodes = new Map<string, TNode>();
    let active: TNode | null = null;

    const setActive = (n: TNode, scroll = false) => {
      active?.row.classList.remove('active');
      active = n;
      n.row.classList.add('active');
      if (scroll) n.row.scrollIntoView({ block: 'nearest' });
    };
    const choose = (n: TNode) => { setActive(n); n.select?.(); };

    const expand = async (n: TNode, open = true) => {
      if (n.leaf) return;
      n.kids.hidden = !open;
      n.twist.textContent = open ? '▾' : '▸';
      n.wrap.classList.toggle('open', open);
      if (open && !n.loaded && n.load) {
        n.loaded = true;
        n.kids.replaceChildren(el('div', 'muted tloading', 'Loading…'));
        try {
          const loading = n.kids.firstChild!;
          await n.load(n);
          loading.remove();
          applyFilter();
        } catch (e) {
          n.kids.replaceChildren(el('div', 'error tloading', (e as Error).message));
          n.loaded = false;
        }
      }
    };

    const add = (parent: TNode | null, into: HTMLElement, key: string, label: (Node | null)[], o: { leaf?: boolean; load?: TNode['load']; select?: () => void; menu?: TNode['menu']; text?: string; cls?: string }): TNode => {
      const depth = parent ? Number(parent.wrap.dataset.depth) + 1 : 0;
      const wrap = el('div', `tnode ${o.cls ?? ''}`.trim());
      wrap.dataset.depth = String(depth);
      const row = el('div', 'trow');
      row.style.paddingLeft = `${6 + depth * 16}px`;
      const twist = el('span', 'twist', o.leaf ? '' : '▸');
      row.append(twist, ...label.filter((x): x is Node => x !== null));
      const kids = el('div', 'tkids');
      kids.hidden = true;
      wrap.append(row, kids);
      into.append(wrap);
      const n: TNode = { key, wrap, row, kids, twist, parent, leaf: !!o.leaf, loaded: false, load: o.load, select: o.select, menu: o.menu, text: (o.text ?? row.textContent ?? '').toLowerCase() };
      nodes.set(key, n);
      twist.addEventListener('click', (e) => { e.stopPropagation(); void expand(n, !!n.kids.hidden); });
      row.addEventListener('click', () => { tree.focus({ preventScroll: true }); choose(n); });
      row.addEventListener('dblclick', () => void expand(n, !!n.kids.hidden));
      row.addEventListener('contextmenu', (e) => {
        const items = n.menu?.();
        if (!items?.length) return;
        e.preventDefault();
        setActive(n);
        contextMenu(e.clientX, e.clientY, items);
      });
      return n;
    };

    // ---- details --------------------------------------------------------------------------------
    const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => cur.toast('Copied'));
    const metaCtx = (m: TableMetadata, s: Snapshot | null): Ctx => ({ ...cur, meta: m, file: m.file, selected: s, compare: null });

    const versionDetail = (v: VersionInfo, m: TableMetadata) => {
      const shown = v.file === cur.file;
      const curSnap = m.snapshots.find((s) => s.id === m.currentSnapshotId);
      const show = el('button', 'primary', 'Show this version');
      show.disabled = shown;
      show.addEventListener('click', () => cur.setVersion(v.file));
      detail.replaceChildren(
        h('div', 'toolbar-row', el('h3', '', v.file), shown ? badge('shown') : null, v.file === cur.latest ? badge('current') : null),
        h('div', 'toolbar-row', show, link('Open the JSON', () => cur.openRaw(v.file))),
        kvTable([
          ['Format version', `v${m.formatVersion}`],
          ['Written', formatTime(m.lastUpdatedMs)],
          ['Current snapshot', curSnap ? h('span', '', el('span', 'mono', shortId(curSnap.id)), ' ', opBadge(curSnap.operation)) : 'none'],
          ['Snapshots', String(m.snapshots.length)],
          ['Records', fmtInt(curSnap?.summary['total-records'])],
          ['Data files', fmtInt(curSnap?.summary['total-data-files'])],
          ['Schemas', `${m.schemas.length} (current #${m.currentSchemaId})`],
          ['Partition specs', `${m.specs.length} (default #${m.defaultSpecId})`],
          ['Refs', h('span', '', ...m.refs.map(refPill))],
        ]),
      );
    };

    const snapDetail = (m: TableMetadata, s: Snapshot) => {
      const shown = m.file === cur.file;
      const bar = shown ? null : (() => {
        const b = el('button', 'primary', 'Show this version and select');
        b.addEventListener('click', () => { cur.setVersion(m.file); setTimeout(() => cur.select(s.id), 0); });
        return h('div', 'notice', el('span', '', `This snapshot is in ${m.file}, not the shown version.`), b);
      })();
      detail.replaceChildren(...[bar, ...snapshotDetail(metaCtx(m, s))].filter((x): x is HTMLElement => !!x));
    };

    const listDetail = (m: TableMetadata, s: Snapshot, list: ManifestFile[] | null) => {
      const path = s.manifestList;
      detail.replaceChildren(
        h('div', 'toolbar-row', el('h3', '', path ? baseName(path) : 'Inline manifests (v1)')),
        path ? kvTable([['Path', h('span', 'mono selectable', path)], ['Snapshot', h('span', 'mono', s.id)], ['Manifests', list ? String(list.length) : '…'],
          ['Data manifests', list ? String(list.filter((x) => x.content === 'data').length) : undefined], ['Delete manifests', list ? String(list.filter((x) => x.content === 'deletes').length) : undefined]]) : el('div', 'muted', 'Format v1 snapshot with its manifests listed in the metadata file.'),
        path ? h('div', 'toolbar-row', link('Show decoded contents', () => cur.openRaw(path))) : '',
      );
      if (list) renderAnatomy(anatomy, m, s, list);
    };

    const schemaDetail = (m: TableMetadata, id: number) => {
      const s = m.schemas.find((x) => x.schemaId === id)!;
      const t = el('table', 'grid-table');
      t.append(h('tr', '', el('th', '', 'Field'), el('th', '', 'Type'), el('th', 'num', 'Id'), el('th', '', '')));
      for (const f of s.fields) t.append(h('tr', '', el('td', '', f.name), el('td', 'mono muted', typeToString(f.type)), el('td', 'num mono muted', String(f.id)), el('td', '', f.required ? 'required' : 'optional')));
      const open = link('Open in Schema view', () => { if (m.file !== cur.file) cur.setVersion(m.file); cur.saveViewState('schema', { schemaId: id, against: undefined }); cur.go('schema'); });
      detail.replaceChildren(h('div', 'toolbar-row', el('h3', '', `Schema #${id}`), id === m.currentSchemaId ? badge('current') : null), h('div', 'toolbar-row', open), t);
    };

    const specDetail = (m: TableMetadata, id: number) => {
      const spec = m.specs.find((x) => x.specId === id)!;
      const name = sourceNamer(m);
      const t = el('table', 'grid-table');
      t.append(h('tr', '', el('th', '', 'Field'), el('th', '', 'Transform'), el('th', '', 'Source')));
      for (const f of spec.fields) t.append(h('tr', '', el('td', 'mono', f.name), el('td', 'mono', f.transform), el('td', '', f.sourceIds.map((i) => name(i).name).join(', '))));
      detail.replaceChildren(h('div', 'toolbar-row', el('h3', '', `Partition spec #${id}`), id === m.defaultSpecId ? badge('default') : null), spec.fields.length ? t : el('div', 'muted', 'Unpartitioned'));
    };

    // ---- loaders ------------------------------------------------------------------------------
    const fileMenu = (r: FileRow): (MenuItem | '-')[] => [
      { label: 'Copy file path', action: () => copy(r.path) },
      { label: 'Show the manifest decoded', action: () => cur.openRaw(r.manifest) },
    ];

    const loadEntries = async (parent: TNode, m: TableMetadata, s: Snapshot, mf: ManifestFile, offset = 0) => {
      const page = await call('manifestEntries', { file: m.file, snapshotId: s.id, local: mf.local!, offset, limit: PAGE });
      for (const r of page.rows) {
        add(parent, parent.kids, `f:${m.file}:${s.id}:${mf.local}:${r.index}`, fileLabel(r, s.id), {
          leaf: true, text: `${r.path} ${r.partition} ${r.content}`,
          select: () => void showFileDetail(detail, metaCtx(m, s), s.id, r),
          menu: () => fileMenu(r),
        });
      }
      if (offset + PAGE < page.total) {
        const more = el('button', 'link tmore', `Show ${Math.min(PAGE, page.total - offset - PAGE)} more of ${fmtInt(page.total - offset - PAGE)} remaining`);
        more.style.marginLeft = `${22 + (Number(parent.wrap.dataset.depth) + 1) * 16}px`;
        more.addEventListener('click', async () => { more.remove(); await loadEntries(parent, m, s, mf, offset + PAGE); applyFilter(); });
        parent.kids.append(more);
      }
    };

    const loadList = async (parent: TNode, m: TableMetadata, s: Snapshot) => {
      const list = await call('manifestList', { file: m.file, snapshotId: s.id });
      listDetailCache.set(`${m.file}:${s.id}`, list);
      if (active === parent) listDetail(m, s, list);
      if (m.file === cur.file && s.id === cur.selected?.id) renderAnatomy(anatomy, m, s, list);
      if (!list.length) parent.kids.append(el('div', 'muted tloading', 'No manifests (empty snapshot).'));
      for (const mf of list) {
        add(parent, parent.kids, `m:${m.file}:${s.id}:${mf.local ?? mf.path}`, manifestLabel(mf, s.id), {
          leaf: !mf.local, text: `${mf.path} ${mf.content}`,
          select: () => void manifestDetail(detail, metaCtx(m, s), mf),
          load: (n) => loadEntries(n, m, s, mf),
          menu: () => [{ label: 'Show decoded contents', action: () => cur.openRaw(mf.path), disabled: !mf.local }, { label: 'Copy path', action: () => copy(mf.path) },
            { label: 'List these files in Files', disabled: !mf.local, action: () => { if (m.file !== cur.file) cur.setVersion(m.file); cur.select(s.id); cur.saveViewState('files', { manifest: mf.local, status: 'all' }); cur.go('files'); } }],
        });
      }
    };
    const listDetailCache = new Map<string, ManifestFile[]>();

    const addSnapshot = (parent: TNode, m: TableMetadata, s: Snapshot, refs: Map<string, { name: string; type: 'branch' | 'tag' }[]>, live: Set<string>) => {
      const label = [el('span', 'ticon', '◉'), el('span', 'mono', shortId(s.id)), opBadge(s.operation), el('span', 'muted small', ` #${s.sequenceNumber} · ${formatTime(s.timestampMs)}`),
        ...(refs.get(s.id) ?? []).map(refPill), s.id === m.currentSnapshotId ? badge('current') : null, live.has(s.id) ? null : badge('unreachable', 'warn')];
      const n = add(parent, parent.kids, `s:${m.file}:${s.id}`, label, {
        text: `${s.id} ${s.operation} ${(refs.get(s.id) ?? []).map((r) => r.name).join(' ')} #${s.sequenceNumber}`,
        select: () => { if (m.file === cur.file) cur.select(s.id); snapDetail(m, s); },
        load: async (sn) => {
          const listName = s.manifestList ? baseName(s.manifestList) : `${s.manifests?.length ?? 0} inline manifests (v1)`;
          add(sn, sn.kids, `l:${m.file}:${s.id}`, [el('span', 'ticon', '☰'), el('span', 'mono', listName), el('span', 'muted small', ' manifest list')], {
            select: () => listDetail(m, s, listDetailCache.get(`${m.file}:${s.id}`) ?? null),
            load: (ln) => loadList(ln, m, s),
            menu: () => s.manifestList ? [{ label: 'Show decoded contents', action: () => cur.openRaw(s.manifestList!) }, { label: 'Copy path', action: () => copy(s.manifestList!) }] : [],
          });
        },
        menu: () => [{ label: 'Copy snapshot id', action: () => copy(s.id) }, { label: 'Open in Snapshots', action: () => { if (m.file !== cur.file) cur.setVersion(m.file); cur.select(s.id); cur.go('snapshots'); } },
          { label: 'Compare with selected', disabled: m.file !== cur.file || !cur.selected || cur.selected.id === s.id, action: () => { cur.select(s.id, true); cur.go('diff'); } }],
      });
      n.wrap.classList.toggle('dim', !live.has(s.id));
    };

    const group = (parent: TNode, key: string, title: string, count: number, load: TNode['load']) =>
      add(parent, parent.kids, key, [el('span', 'ticon', '▦'), el('span', 'tgroup', title), el('span', 'muted small', ` ${count}`)], { load, leaf: count === 0 });

    const loadVersion = async (vn: TNode, v: VersionInfo) => {
      const m = await call('metadata', { file: v.file });
      const refs = refsBySnapshot(m), live = reachable(m);
      group(vn, `g:snaps:${v.file}`, 'Snapshots', m.snapshots.length, async (g) => {
        for (const s of [...m.snapshots].reverse()) addSnapshot(g, m, s, refs, live);
      });
      group(vn, `g:refs:${v.file}`, 'Branches & tags', m.refs.length, async (g) => {
        for (const r of m.refs) {
          add(g, g.kids, `r:${v.file}:${r.name}`, [refPill(r), el('span', 'muted small', ` → ${shortId(r.snapshotId)}`)], {
            leaf: true, select: () => { const s = m.snapshots.find((x) => x.id === r.snapshotId); if (s) { if (m.file === cur.file) cur.select(s.id); snapDetail(m, s); } },
          });
        }
      });
      group(vn, `g:schemas:${v.file}`, 'Schemas', m.schemas.length, async (g) => {
        for (const s of [...m.schemas].reverse()) add(g, g.kids, `sc:${v.file}:${s.schemaId}`, [el('span', 'mono', `#${s.schemaId}`), el('span', 'muted small', ` ${s.fields.length} fields`), s.schemaId === m.currentSchemaId ? badge('current') : null], { leaf: true, select: () => schemaDetail(m, s.schemaId) });
      });
      group(vn, `g:specs:${v.file}`, 'Partition specs', m.specs.length, async (g) => {
        for (const s of [...m.specs].reverse()) add(g, g.kids, `sp:${v.file}:${s.specId}`, [el('span', 'mono', `#${s.specId}`), el('span', 'muted small', ` ${s.fields.map((f) => `${f.transform}(${f.name})`).join(', ') || 'unpartitioned'}`), s.specId === m.defaultSpecId ? badge('default') : null], { leaf: true, select: () => specDetail(m, s.specId) });
      });
      if (m.statistics.length) {
        group(vn, `g:stats:${v.file}`, 'Statistics files', m.statistics.length, async (g) => {
          for (const st of m.statistics) add(g, g.kids, `st:${v.file}:${st.path}`, [el('span', 'ticon', '∑'), el('span', 'mono', baseName(st.path)), el('span', 'muted small', ` ${st.blobs.length} blobs · ${formatBytes(st.fileSizeInBytes)}`)], { leaf: true, select: () => cur.openRaw(st.path) });
        });
      }
    };

    const versionsRoot = add(null, tree, 'versions', [el('span', 'ticon', '{ }'), el('span', 'tgroup', 'Metadata versions'), el('span', 'muted small', ` ${ctx.versions.length}`)], {
      load: async (n) => {
        for (const v of [...cur.versions].reverse()) {
          add(n, n.kids, `v:${v.file}`, versionLabel(v), {
            text: v.file,
            select: async () => {
              const m = await call('metadata', { file: v.file });
              versionDetail(v, m);
            },
            load: (vn) => loadVersion(vn, v),
            menu: () => [{ label: 'Show this version', action: () => cur.setVersion(v.file), disabled: v.file === cur.file }, { label: 'Open the JSON', action: () => cur.openRaw(v.file) }, { label: 'Copy file name', action: () => copy(v.file) }],
          });
        }
      },
    });
    const versionLabel = (v: VersionInfo) => {
      const parts: (Node | null)[] = [el('span', 'ticon', '{ }'), el('span', 'mono', v.file), v.seq >= 0 ? el('span', 'muted small', ` #${v.seq}`) : null];
      if (v.file === cur.latest) parts.push(badge('current'));
      if (v.file === cur.file) parts.push(badge('shown', 'shown'));
      return parts;
    };

    // ---- reveal, filter, keyboard ----------------------------------------------------------------
    const revealSelection = async (scroll = true) => {
      await expand(versionsRoot);
      const vn = nodes.get(`v:${cur.file}`);
      if (!vn) return;
      await expand(vn);
      const sid = cur.selected?.id;
      if (!sid) { setActive(vn, scroll); return; }
      const g = nodes.get(`g:snaps:${cur.file}`);
      if (!g) return;
      await expand(g);
      const sn = nodes.get(`s:${cur.file}:${sid}`);
      if (sn) { setActive(sn, scroll); snapDetail(cur.meta, cur.selected!); }
    };
    expandBtn.addEventListener('click', () => void revealSelection());
    collapseBtn.addEventListener('click', () => {
      for (const n of nodes.values()) if (n !== versionsRoot) void expand(n, false);
    });

    const applyFilter = () => {
      const q = filter.value.trim().toLowerCase();
      const visit = (n: TNode): boolean => {
        let any = !q || n.text.includes(q);
        for (const c of n.kids.children) {
          const child = nodes.get((c as HTMLElement).dataset.key ?? '');
          if (child && visit(child)) any = true;
        }
        n.wrap.hidden = !!q && !any;
        return any;
      };
      for (const n of nodes.values()) n.wrap.dataset.key = n.key;
      visit(versionsRoot);
    };
    filter.addEventListener('input', () => { cur.saveViewState('tree', { filter: filter.value }); applyFilter(); });

    tree.addEventListener('keydown', (e) => {
      if (!active) return;
      const rows = [...tree.querySelectorAll<HTMLElement>('.trow')].filter((r) => r.offsetParent !== null);
      const i = rows.indexOf(active.row);
      const at = (r: HTMLElement | undefined) => [...nodes.values()].find((n) => n.row === r);
      let next: TNode | undefined;
      switch (e.key) {
        case 'ArrowDown': next = at(rows[i + 1]); break;
        case 'ArrowUp': next = at(rows[i - 1]); break;
        case 'ArrowRight':
          if (!active.leaf && active.kids.hidden) void expand(active);
          else next = at(rows[i + 1]);
          break;
        case 'ArrowLeft':
          if (!active.leaf && !active.kids.hidden) void expand(active, false);
          else next = active.parent ?? undefined;
          break;
        case 'Enter': case ' ': active.select?.(); break;
        default: return;
      }
      e.preventDefault();
      if (next) { setActive(next, true); if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') next.select?.(); }
    });

    anatomy.append(el('span', 'muted', 'Select a snapshot to see its layers.'));
    void revealSelection(false).then(async () => {
      // Open the selected snapshot's manifest list, so its manifests show straight away.
      const sid = cur.selected?.id;
      const sn = sid ? nodes.get(`s:${cur.file}:${sid}`) : undefined;
      if (sn) { await expand(sn); const ln = nodes.get(`l:${cur.file}:${sid}`); if (ln) await expand(ln); }
      applyFilter();
    });

    let shownFile = ctx.file, shownSel = ctx.selected?.id;
    return {
      el: root,
      update: (c) => {
        cur = c;
        if (c.file !== shownFile) {
          // Move the "shown" badge to the new version.
          for (const v of c.versions) {
            const n = nodes.get(`v:${v.file}`);
            if (n) n.row.replaceChildren(n.twist, ...versionLabel(v).filter((x): x is Node => x !== null));
          }
        }
        if (c.file !== shownFile || c.selected?.id !== shownSel) {
          shownFile = c.file; shownSel = c.selected?.id;
          void revealSelection();
          const list = c.selected ? listDetailCache.get(`${c.file}:${c.selected.id}`) : undefined;
          if (list && c.selected) renderAnatomy(anatomy, c.meta, c.selected, list);
        }
      },
    };
  },
};

function manifestLabel(m: ManifestFile, snapshotId: string): (Node | null)[] {
  const counts = `+${fmtInt(m.addedFiles)} ~${fmtInt(m.existingFiles)} −${fmtInt(m.deletedFiles)}`;
  return [
    el('span', 'ticon', m.content === 'deletes' ? '⊖' : '▤'),
    el('span', `mono${m.local ? '' : ' missing'}`, baseName(m.path)),
    m.content === 'deletes' ? badge('deletes', 'warn') : null,
    m.local ? null : badge('missing', 'warn'),
    m.addedSnapshotId === snapshotId ? badge('new in this snapshot') : null,
    el('span', 'muted small', `  spec #${m.specId} · files ${counts} · ${fmtInt((m.addedRows ?? 0) + (m.existingRows ?? 0))} rows`),
  ];
}

function fileLabel(r: FileRow, snapshotId: string): Node[] {
  return [statusBadge(r, snapshotId), contentBadge(r), el('span', 'mono', baseName(r.path)), el('span', 'muted small', `  ${r.partition ? `${r.partition} · ` : ''}${fmtInt(r.recordCount)} rows · ${formatBytes(r.contentSizeInBytes ?? r.fileSizeInBytes)}`)];
}

export async function manifestDetail(host: HTMLElement, ctx: Ctx, m: ManifestFile) {
  const info = kvTable([
    ['Path', h('span', 'mono selectable', m.path)],
    ['Content', m.content],
    ['Partition spec', `#${m.specId}`],
    ['Added by snapshot', h('span', 'mono', m.addedSnapshotId)],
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
  host.replaceChildren(h('div', 'toolbar-row', el('h3', '', baseName(m.path)), m.local ? null : badge('missing', 'warn')), h('div', 'toolbar-row', m.local ? link('Show decoded contents', () => ctx.openRaw(m.path)) : null), info, section('Partition summary (from the manifest list)', parts));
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

function renderAnatomy(host: HTMLElement, meta: TableMetadata, s: Snapshot, list: ManifestFile[]) {
  const data = list.filter((m) => m.content === 'data'), dels = list.filter((m) => m.content === 'deletes');
  const files = (ms: ManifestFile[]) => ms.reduce((a, m) => a + (m.addedFiles ?? 0) + (m.existingFiles ?? 0), 0);
  const missing = list.filter((m) => !m.local).length;
  const box = (title: string, sub: string, cls = '') => h('div', `abox ${cls}`, el('div', 'abox-title', title), el('div', 'abox-sub', sub));
  const arrow = () => el('div', 'aarrow', '→');
  host.replaceChildren(
    box('metadata.json', meta.file.length > 28 ? `${meta.file.slice(0, 26)}…` : meta.file),
    arrow(), box('snapshot', `${shortId(s.id)} · ${s.operation}`),
    arrow(), box('manifest list', `${list.length} manifest${list.length === 1 ? '' : 's'}`),
    arrow(), h('div', 'astack', box('data manifests', `${data.length} → ${fmtInt(files(data))} files`, 'data'), dels.length ? box('delete manifests', `${dels.length} → ${fmtInt(files(dels))} files`, 'deletes') : null),
    missing ? box('missing', `${missing} manifest${missing === 1 ? '' : 's'} not in folder`, 'missing') : el('span'),
  );
}
