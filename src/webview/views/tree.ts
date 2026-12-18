// Tree: every metadata version → snapshots (and refs, schemas, specs, statistics) → manifest list →
// manifests → files. Nodes load lazily. Rows carry right-aligned columns (files, rows, size, when) with
// size bars relative to their siblings, hover actions and a breadcrumb for the active node. Selecting
// a version or snapshot drives the other views; selections made elsewhere are revealed here.
import { formatAgo, formatBytes, formatTime } from '../../core/format';
import { typeToString } from '../../core/metadata';
import type { FileRow, ManifestFile, Snapshot, TableMetadata, VersionInfo } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opBadge, opColor, reachable, refPill, refsBySnapshot, shortId } from '../common';
import { avroEmbed } from '../avroEmbed';
import { call } from '../rpc';
import { badge, contextMenu, el, h, kvTable, link, section, statCards, type MenuItem } from '../ui';
import { baseName, contentBadge, showFileDetail, statusBadge } from './fileDetail';
import { sourceNamer } from './partitions';
import { snapshotDetail } from './snapshots';

const PAGE = 100;
const INDENT = 16;

type Kind = 'root' | 'version' | 'group' | 'snapshot' | 'ref' | 'schema' | 'spec' | 'stats' | 'list' | 'manifest' | 'deletes' | 'file' | 'delete-file';
const ICON: Record<Kind, string> = {
  root: '≡', version: 'M', group: '', snapshot: 'S', ref: '⑂', schema: '{}', spec: 'P', stats: 'Σ',
  list: 'L', manifest: 'D', deletes: 'X', file: 'F', 'delete-file': '✕',
};

interface Cols { files?: number | string | null; rows?: number | string | null; size?: number | null; when?: number | null }
interface Action { icon: string; title: string; run: () => void }

interface TNode {
  key: string;
  kind: Kind;
  name: string;
  wrap: HTMLElement;
  row: HTMLElement;
  kids: HTMLElement;
  twist: HTMLElement;
  nameEl: HTMLElement;
  colEls: { files: HTMLElement; rows: HTMLElement; size: HTMLElement; when: HTMLElement };
  parent: TNode | null;
  depth: number;
  leaf: boolean;
  loaded: boolean;
  size: number | null;
  load?: (n: TNode) => Promise<void>;
  select?: () => void;
  menu?: () => (MenuItem | '-')[];
  /** Text the filter matches against (lower case). */
  text: string;
}

interface Spec {
  kind: Kind;
  name: string;
  /** Tooltip for the name (e.g. a full path). */
  title?: string;
  mono?: boolean;
  tags?: (Node | null)[];
  cols?: Cols;
  leaf?: boolean;
  dim?: boolean;
  accent?: string;
  load?: TNode['load'];
  select?: () => void;
  menu?: TNode['menu'];
  actions?: Action[];
  text?: string;
}

interface State { filter?: string; detailWidth?: number; hideUnreachable?: boolean }

const num = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? null : Number(v));

export const treeView: ViewDef = {
  id: 'tree',
  label: 'Tree',
  create(ctx) {
    let cur = ctx;
    const st = () => cur.viewState<State>('tree');

    // ---- layout -------------------------------------------------------------------------------
    const root = el('div', 'view tree-view');
    const filter = el('input', 'filter');
    filter.placeholder = 'Filter loaded nodes  ( / )';
    filter.value = st().filter ?? '';
    const filterCount = el('span', 'muted small tfilter-count');
    const unreach = el('label', 'tcheck');
    const unreachBox = el('input');
    unreachBox.type = 'checkbox';
    unreachBox.checked = !st().hideUnreachable;
    unreach.append(unreachBox, ' Unreachable snapshots');
    unreach.title = 'Show snapshots no branch or tag can reach (kept until expire_snapshots runs)';
    const tbtn = (label: string, title: string, f: () => void) => { const b = el('button', 'tbtn', label); b.title = title; b.addEventListener('click', f); return b; };
    const crumbs = el('div', 'tcrumbs');
    const tree = el('div', 'tree2');
    tree.tabIndex = 0;
    tree.setAttribute('role', 'tree');
    const head = h('div', 'thead', el('span', 'tname-h', 'Name'), el('span', 'tcol', 'Files'), el('span', 'tcol', 'Rows'), el('span', 'tcol tcol-size', 'Size'), el('span', 'tcol tcol-when', 'When'), el('span', 'tacts-h'));
    const body = el('div', 'tbody');
    tree.append(head, body);
    const handle = el('div', 'tresize');
    handle.title = 'Drag to resize';
    const detail = el('div', 'tree-detail2');
    detail.style.width = `${st().detailWidth ?? 420}px`;
    root.append(
      h('div', 'toolbar-row tree-toolbar',
        h('div', 'tsearch', el('span', 'tsearch-icon', '⌕'), filter), filterCount, unreach, el('span', 'spacer'),
        tbtn('◎ Reveal selection', 'Expand the tree to the selected snapshot of the shown version', () => void revealSelection()),
        tbtn('⊟ Collapse all', 'Collapse every node', () => collapseAll())),
      crumbs,
      h('div', 'tree-split', tree, handle, detail),
    );

    const emptyDetail = () => detail.replaceChildren(h('div', 'tempty',
      el('div', 'tempty-title', 'Nothing selected'),
      el('div', 'muted', 'Select a node to see its details. Selecting a version or snapshot shows it in every view.'),
      h('table', 'tkeys', ...([['↑ ↓', 'move'], ['← →', 'collapse / expand'], ['Enter', 'select'], ['Home End', 'first / last'], ['/', 'filter'], ['Right-click', 'more actions']] as const)
        .map(([k, v]) => h('tr', '', h('td', '', el('kbd', '', k)), el('td', 'muted', v)))),
    ));
    emptyDetail();

    // Resizable details panel.
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const x0 = e.clientX, w0 = detail.offsetWidth;
      const move = (ev: PointerEvent) => { detail.style.width = `${Math.max(260, Math.min(900, w0 - (ev.clientX - x0)))}px`; };
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); cur.saveViewState('tree', { detailWidth: detail.offsetWidth }); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });

    // ---- nodes --------------------------------------------------------------------------------
    const nodes = new Map<string, TNode>();
    const byRow = new WeakMap<HTMLElement, TNode>();
    let active: TNode | null = null;

    const setCols = (n: TNode, c: Cols) => {
      const fmt = (v: number | string | null | undefined) => (v === null || v === undefined ? '' : typeof v === 'number' ? fmtInt(v) : v);
      if ('files' in c) n.colEls.files.textContent = fmt(c.files);
      if ('rows' in c) n.colEls.rows.textContent = fmt(c.rows);
      if ('size' in c) { n.size = c.size ?? null; n.colEls.size.firstChild!.textContent = c.size === null || c.size === undefined ? '' : formatBytes(c.size); }
      if ('when' in c) { n.colEls.when.textContent = c.when ? formatAgo(c.when) : ''; n.colEls.when.title = c.when ? formatTime(c.when) : ''; }
    };
    /** Size bars relative to the largest sibling. */
    const bars = (parent: TNode) => {
      const kids = [...parent.kids.children].map((c) => byRow.get((c as HTMLElement).firstElementChild as HTMLElement)).filter((x): x is TNode => !!x);
      const max = Math.max(0, ...kids.map((k) => k.size ?? 0));
      for (const k of kids) k.colEls.size.style.setProperty('--bar', max > 0 && k.size ? `${Math.max(2, (k.size / max) * 100)}%` : '0%');
    };

    const crumbFor = (n: TNode) => {
      const path: TNode[] = [];
      for (let x: TNode | null = n; x; x = x.parent) path.unshift(x);
      crumbs.replaceChildren(...path.flatMap((p, i) => {
        const c = h('button', `tcrumb${p === n ? ' last' : ''}`, el('span', `tk tk-${p.kind}`, ICON[p.kind]), el('span', '', p.kind === 'version' ? shortVersion(p.name) : p.name));
        c.title = p.name;
        c.addEventListener('click', () => { choose(p, true); tree.focus({ preventScroll: true }); });
        return i ? [el('span', 'tcrumb-sep', '›'), c] : [c];
      }));
    };

    const setActive = (n: TNode, scroll = false) => {
      active?.row.classList.remove('active');
      active?.row.setAttribute('aria-selected', 'false');
      active = n;
      n.row.classList.add('active');
      n.row.setAttribute('aria-selected', 'true');
      crumbFor(n);
      if (scroll) n.row.scrollIntoView({ block: 'nearest' });
    };
    const choose = (n: TNode, scroll = false) => { setActive(n, scroll); n.select?.(); };

    const skeleton = (depth: number) => h('div', 'tskeleton', ...[0.62, 0.48, 0.55].map((w) => {
      const r = el('div', 'tskel-row');
      r.style.paddingLeft = `${8 + depth * INDENT + 22}px`;
      const b = el('span', 'tskel-bar');
      b.style.width = `${w * 100}%`;
      r.append(b);
      return r;
    }));

    const expand = async (n: TNode, open = true) => {
      if (n.leaf) return;
      n.kids.hidden = !open;
      n.wrap.classList.toggle('open', open);
      n.row.setAttribute('aria-expanded', String(open));
      if (open && !n.loaded && n.load) {
        n.loaded = true;
        const sk = skeleton(n.depth + 1);
        n.kids.replaceChildren(sk);
        try {
          await n.load(n);
          sk.remove();
          bars(n);
          applyFilter();
        } catch (e) {
          n.kids.replaceChildren(h('div', 'terror', el('span', '', (e as Error).message), link('Retry', () => { n.loaded = false; void expand(n); })));
          n.kids.lastElementChild!.setAttribute('style', `padding-left:${8 + (n.depth + 1) * INDENT + 22}px`);
          n.loaded = false;
        }
      }
    };

    const add = (parent: TNode | null, s: Spec, key: string): TNode => {
      const depth = parent ? parent.depth + 1 : 0;
      const into = parent ? parent.kids : body;
      const wrap = el('div', `tnode2 ${s.dim ? 'dim' : ''}`.trim());
      const row = el('div', `trow2 kind-${s.kind}`);
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(depth + 1));
      if (!s.leaf) row.setAttribute('aria-expanded', 'false');
      const guides = el('span', 'tguides');
      guides.style.width = `${depth * INDENT}px`;
      const twist = el('span', `twist2${s.leaf ? ' leaf' : ''}`);
      const icon = el('span', `tk tk-${s.kind}`, ICON[s.kind]);
      if (s.accent) icon.style.setProperty('--k', s.accent);
      const nameEl = el('span', `tname${s.mono === false ? '' : ' mono'}`, s.name);
      nameEl.title = s.title ?? s.name;
      const tags = h('span', 'ttags', ...(s.tags ?? []));
      const sizeEl = h('span', 'tcol tcol-size', el('span', 'tsize-text'));
      const colEls = { files: el('span', 'tcol'), rows: el('span', 'tcol'), size: sizeEl, when: el('span', 'tcol tcol-when muted') };
      const acts = el('span', 'tacts');
      for (const a of s.actions ?? []) {
        const b = el('button', 'tact', a.icon);
        b.title = a.title;
        b.addEventListener('click', (e) => { e.stopPropagation(); a.run(); });
        acts.append(b);
      }
      row.append(h('span', 'tmain', guides, twist, icon, nameEl, tags), colEls.files, colEls.rows, colEls.size, colEls.when, acts);
      const kids = el('div', 'tkids2');
      kids.hidden = true;
      kids.setAttribute('role', 'group');
      wrap.append(row, kids);
      into.append(wrap);
      const n: TNode = { key, kind: s.kind, name: s.name, wrap, row, kids, twist, nameEl, colEls, parent, depth, leaf: !!s.leaf, loaded: false, size: null,
        load: s.load, select: s.select, menu: s.menu, text: `${s.text ?? ''} ${s.name}`.toLowerCase() };
      nodes.set(key, n);
      byRow.set(row, n);
      if (s.cols) setCols(n, s.cols);
      twist.addEventListener('click', (e) => { e.stopPropagation(); void expand(n, !!n.kids.hidden); });
      row.addEventListener('click', () => { tree.focus({ preventScroll: true }); choose(n); });
      row.addEventListener('dblclick', (e) => { if (!(e.target as HTMLElement).closest('.tact')) void expand(n, !!n.kids.hidden); });
      row.addEventListener('contextmenu', (e) => {
        const items = n.menu?.();
        if (!items?.length) return;
        e.preventDefault();
        setActive(n);
        contextMenu(e.clientX, e.clientY, items);
      });
      return n;
    };

    // ---- shared actions -------------------------------------------------------------------------
    const copy = (text: string, what = 'Copied') => void navigator.clipboard.writeText(text).then(() => cur.toast(what));
    const inVersion = (file: string, f: () => void) => { if (file !== cur.file) { cur.setVersion(file); setTimeout(f, 0); } else f(); };
    const toGraph = (file: string, state: object) => inVersion(file, () => { cur.saveViewState('graph', state); cur.go('graph'); });
    const metaCtx = (m: TableMetadata, s: Snapshot | null): Ctx => ({ ...cur, meta: m, file: m.file, selected: s, compare: null });

    // ---- details ------------------------------------------------------------------------------
    const headerOf = (kind: Kind, title: string, ...extra: (Node | null)[]) =>
      h('div', 'tdetail-head', el('span', `tk tk-${kind} big`, ICON[kind]), h('div', 'tdetail-title', el('h3', '', title), h('div', 'ttags', ...extra)));

    const versionDetail = (v: VersionInfo, m: TableMetadata) => {
      const shown = v.file === cur.file;
      const curSnap = m.snapshots.find((s) => s.id === m.currentSnapshotId);
      const show = el('button', 'primary', shown ? 'Shown in every view' : 'Show this version');
      show.disabled = shown;
      show.addEventListener('click', () => cur.setVersion(v.file));
      detail.replaceChildren(
        headerOf('version', v.file, shown ? badge('shown', 'shown') : null, v.file === cur.latest ? badge('current') : null, badge(`v${m.formatVersion}`)),
        h('div', 'toolbar-row', show, link('Open the JSON', () => cur.openRaw(v.file)), link('Draw in Graph', () => toGraph(v.file, { mode: 'json', jsonPath: v.file }))),
        statCards([['Records', curSnap?.summary['total-records']], ['Data files', curSnap?.summary['total-data-files']], ['Snapshots', m.snapshots.length], ['Size', curSnap?.summary['total-files-size'] ? formatBytes(Number(curSnap.summary['total-files-size'])) : null]]),
        kvTable([
          ['Written', `${formatTime(m.lastUpdatedMs)} (${formatAgo(m.lastUpdatedMs)})`],
          ['Current snapshot', curSnap ? h('span', '', el('span', 'mono', shortId(curSnap.id)), ' ', opBadge(curSnap.operation)) : 'none'],
          ['Schemas', `${m.schemas.length} (current #${m.currentSchemaId})`],
          ['Partition specs', `${m.specs.length} (default #${m.defaultSpecId})`],
          ['Refs', m.refs.length ? h('span', '', ...m.refs.map(refPill)) : 'none'],
        ]),
      );
    };

    const snapDetail = (m: TableMetadata, s: Snapshot) => {
      const shown = m.file === cur.file;
      const bar = shown ? null : (() => {
        const b = el('button', 'primary', 'Show this version and select');
        b.addEventListener('click', () => inVersion(m.file, () => cur.select(s.id)));
        return h('div', 'notice', el('span', '', `This snapshot is in ${shortVersion(m.file)}, not the shown version.`), b);
      })();
      const acts = h('div', 'toolbar-row',
        link('Focus in Graph', () => toGraph(m.file, { mode: 'table', focus: s.id })),
        link('List live files', () => inVersion(m.file, () => { cur.select(s.id); cur.saveViewState('files', { status: 'live', manifest: undefined }); cur.go('files'); })),
        link('Copy id', () => copy(s.id, 'Snapshot id copied')));
      // The snapshot detail starts with its own header; the quick links go right under it.
      const [headEl, ...rest] = snapshotDetail(metaCtx(m, s));
      detail.replaceChildren(...[bar, headEl, acts, ...rest].filter((x): x is HTMLElement => !!x));
    };

    const listDetail = (m: TableMetadata, s: Snapshot, list: ManifestFile[] | null) => {
      const path = s.manifestList;
      const files = (ms: ManifestFile[]) => ms.reduce((a, x) => a + (x.addedFiles ?? 0) + (x.existingFiles ?? 0), 0);
      const data = list?.filter((x) => x.content === 'data') ?? [], dels = list?.filter((x) => x.content === 'deletes') ?? [];
      detail.replaceChildren(
        headerOf('list', path ? baseName(path) : 'Inline manifests (v1)'),
        path ? h('div', 'toolbar-row', link('Show decoded contents', () => cur.openRaw(path)), link('Draw in Graph', () => toGraph(m.file, { mode: 'json', jsonPath: path })), link('Copy path', () => copy(path))) : '',
        list ? statCards([['Manifests', list.length], ['Data manifests', data.length], ['Delete manifests', dels.length], ['Files', files(list)]]) : el('div', 'muted', 'Open the node to read the manifest list.'),
        kvTable([['Path', path ? h('span', 'mono selectable', path) : 'listed in the metadata file (format v1)'], ['Snapshot', h('span', 'mono', s.id)],
          ['Missing manifests', list ? String(list.filter((x) => !x.local).length) : undefined]]),
        path ? avroEmbed(cur, path) : '',
      );
    };

    const schemaDetail = (m: TableMetadata, id: number) => {
      const s = m.schemas.find((x) => x.schemaId === id)!;
      const t = el('table', 'grid-table');
      t.append(h('tr', '', el('th', '', 'Field'), el('th', '', 'Type'), el('th', 'num', 'Id'), el('th', '', '')));
      for (const f of s.fields) t.append(h('tr', '', el('td', '', f.name), el('td', 'mono muted', typeToString(f.type)), el('td', 'num mono muted', String(f.id)), el('td', '', f.required ? 'required' : 'optional')));
      const open = link('Open in Schema view', () => inVersion(m.file, () => { cur.saveViewState('schema', { schemaId: id, against: undefined }); cur.go('schema'); }));
      detail.replaceChildren(headerOf('schema', `Schema #${id}`, id === m.currentSchemaId ? badge('current') : null), h('div', 'toolbar-row', open), t);
    };

    const specDetail = (m: TableMetadata, id: number) => {
      const spec = m.specs.find((x) => x.specId === id)!;
      const name = sourceNamer(m);
      const t = el('table', 'grid-table');
      t.append(h('tr', '', el('th', '', 'Field'), el('th', '', 'Transform'), el('th', '', 'Source')));
      for (const f of spec.fields) t.append(h('tr', '', el('td', 'mono', f.name), el('td', 'mono', f.transform), el('td', '', f.sourceIds.map((i) => name(i).name).join(', '))));
      detail.replaceChildren(headerOf('spec', `Partition spec #${id}`, id === m.defaultSpecId ? badge('default') : null), spec.fields.length ? t : el('div', 'muted', 'Unpartitioned'));
    };

    // ---- loaders ------------------------------------------------------------------------------
    const loadEntries = async (parent: TNode, m: TableMetadata, s: Snapshot, mf: ManifestFile, offset = 0) => {
      const page = await call('manifestEntries', { file: m.file, snapshotId: s.id, local: mf.local!, offset, limit: PAGE });
      for (const r of page.rows) {
        const del = r.content !== 'data';
        add(parent, {
          kind: del ? 'delete-file' : 'file', name: baseName(r.path), title: r.path, dim: r.status === 'deleted',
          tags: [statusBadge(r, s.id), del ? contentBadge(r) : null, r.partition ? el('span', 'tpart', r.partition) : null],
          cols: { files: null, rows: num(r.recordCount), size: r.contentSizeInBytes ?? r.fileSizeInBytes, when: null },
          leaf: true, text: `${r.path} ${r.partition} ${r.content} ${r.status}`,
          select: () => void showFileDetail(detail, metaCtx(m, s), s.id, r),
          actions: [{ icon: '⎘', title: 'Copy file path', run: () => copy(r.path, 'Path copied') }],
          menu: () => fileMenu(r),
        }, `f:${m.file}:${s.id}:${mf.local}:${r.index}`);
      }
      if (offset + PAGE < page.total) {
        const rest = page.total - offset - PAGE;
        const more = h('div', 'tmore2', el('button', 'link', `Show ${fmtInt(Math.min(PAGE, rest))} more`), el('span', 'muted small', ` of ${fmtInt(rest)} remaining`));
        more.style.paddingLeft = `${8 + (parent.depth + 1) * INDENT + 22}px`;
        more.firstElementChild!.addEventListener('click', async () => { more.remove(); await loadEntries(parent, m, s, mf, offset + PAGE); bars(parent); applyFilter(); });
        parent.kids.append(more);
      }
    };
    const fileMenu = (r: FileRow): (MenuItem | '-')[] => [
      { label: 'Copy file path', action: () => copy(r.path, 'Path copied') },
      { label: 'Show the manifest decoded', action: () => cur.openRaw(r.manifest) },
    ];

    const listCache = new Map<string, ManifestFile[]>();
    const loadList = async (parent: TNode, m: TableMetadata, s: Snapshot) => {
      const list = await call('manifestList', { file: m.file, snapshotId: s.id });
      listCache.set(`${m.file}:${s.id}`, list);
      setCols(parent, { files: list.reduce((a, x) => a + (x.addedFiles ?? 0) + (x.existingFiles ?? 0), 0), size: list.reduce((a, x) => a + (x.length ?? 0), 0) || null });
      if (active === parent) listDetail(m, s, list);
      if (!list.length) { const e = el('div', 'muted tempty-row', 'No manifests (empty snapshot).'); e.style.paddingLeft = `${8 + (parent.depth + 1) * INDENT + 22}px`; parent.kids.append(e); }
      for (const mf of list) {
        const del = mf.content === 'deletes';
        add(parent, {
          kind: del ? 'deletes' : 'manifest', name: baseName(mf.path), title: mf.path, dim: !mf.local,
          tags: [mf.local ? null : badge('missing', 'warn'), mf.addedSnapshotId === s.id ? badge('new', 'new') : null, el('span', 'tpart', `spec #${mf.specId}`),
            h('span', 'tdelta', ...[['+', mf.addedFiles, 'add'], ['~', mf.existingFiles, 'ex'], ['−', mf.deletedFiles, 'del']].filter(([, v]) => v).map(([p, v, c]) => el('span', `d-${c}`, `${p}${fmtInt(v as number)}`)))],
          cols: { files: (mf.addedFiles ?? 0) + (mf.existingFiles ?? 0), rows: (mf.addedRows ?? 0) + (mf.existingRows ?? 0), size: mf.length || null, when: null },
          leaf: !mf.local, text: `${mf.path} ${mf.content}`,
          select: () => void manifestDetail(detail, metaCtx(m, s), mf, { graph: () => toGraph(m.file, { mode: 'json', jsonPath: mf.path }) }),
          load: (n) => loadEntries(n, m, s, mf),
          actions: mf.local ? [{ icon: '{ }', title: 'Show decoded contents', run: () => cur.openRaw(mf.path) }, { icon: '⊚', title: 'Draw in Graph', run: () => toGraph(m.file, { mode: 'json', jsonPath: mf.path }) }] : [],
          menu: () => [{ label: 'Show decoded contents', action: () => cur.openRaw(mf.path), disabled: !mf.local }, { label: 'Open in Avro Viewer', action: () => cur.openAvro(mf.path), disabled: !mf.local }, { label: 'Draw in Graph', action: () => toGraph(m.file, { mode: 'json', jsonPath: mf.path }), disabled: !mf.local },
            { label: 'Copy path', action: () => copy(mf.path, 'Path copied') }, '-',
            { label: 'List these files in Files', disabled: !mf.local, action: () => inVersion(m.file, () => { cur.select(s.id); cur.saveViewState('files', { manifest: mf.local, status: 'all' }); cur.go('files'); }) }],
        }, `m:${m.file}:${s.id}:${mf.local ?? mf.path}`);
      }
    };

    const addSnapshot = (parent: TNode, m: TableMetadata, s: Snapshot, refs: Map<string, { name: string; type: 'branch' | 'tag' }[]>, live: Set<string>) => {
      const sm = s.summary;
      const n = add(parent, {
        kind: 'snapshot', name: shortId(s.id), title: s.id, accent: opColor(s.operation), dim: !live.has(s.id),
        tags: [opBadge(s.operation), el('span', 'tpart', `#${s.sequenceNumber}`), ...(refs.get(s.id) ?? []).map(refPill), s.id === m.currentSnapshotId ? badge('current') : null, live.has(s.id) ? null : badge('unreachable', 'warn')],
        cols: { files: num(sm['total-data-files']), rows: num(sm['total-records']), size: num(sm['total-files-size']), when: s.timestampMs },
        text: `${s.id} ${s.operation} ${(refs.get(s.id) ?? []).map((r) => r.name).join(' ')} #${s.sequenceNumber}`,
        select: () => { if (m.file === cur.file && cur.selected?.id !== s.id) cur.select(s.id); snapDetail(m, s); },
        load: async (sn) => {
          add(sn, {
            kind: 'list', name: s.manifestList ? baseName(s.manifestList) : `${s.manifests?.length ?? 0} inline manifests (v1)`, title: s.manifestList ?? undefined,
            tags: [el('span', 'tpart', 'manifest list')],
            select: () => listDetail(m, s, listCache.get(`${m.file}:${s.id}`) ?? null),
            load: (ln) => loadList(ln, m, s),
            actions: s.manifestList ? [{ icon: '{ }', title: 'Show decoded contents', run: () => cur.openRaw(s.manifestList!) }, { icon: '⊚', title: 'Draw in Graph', run: () => toGraph(m.file, { mode: 'json', jsonPath: s.manifestList }) }] : [],
            menu: () => s.manifestList ? [{ label: 'Show decoded contents', action: () => cur.openRaw(s.manifestList!) }, { label: 'Open in Avro Viewer', action: () => cur.openAvro(s.manifestList!) }, { label: 'Draw in Graph', action: () => toGraph(m.file, { mode: 'json', jsonPath: s.manifestList }) }, { label: 'Copy path', action: () => copy(s.manifestList!, 'Path copied') }] : [],
          }, `l:${m.file}:${s.id}`);
        },
        actions: [
          { icon: '⊚', title: 'Focus in Graph', run: () => toGraph(m.file, { mode: 'table', focus: s.id }) },
          { icon: '▤', title: 'List live files', run: () => inVersion(m.file, () => { cur.select(s.id); cur.saveViewState('files', { status: 'live', manifest: undefined }); cur.go('files'); }) },
          { icon: '⎘', title: 'Copy snapshot id', run: () => copy(s.id, 'Snapshot id copied') },
        ],
        menu: () => [{ label: 'Copy snapshot id', action: () => copy(s.id, 'Snapshot id copied') }, { label: 'Focus in Graph', action: () => toGraph(m.file, { mode: 'table', focus: s.id }) },
          { label: 'Open in Snapshots', action: () => inVersion(m.file, () => { cur.select(s.id); cur.go('snapshots'); }) },
          { label: 'Compare with selected', disabled: m.file !== cur.file || !cur.selected || cur.selected.id === s.id, action: () => { cur.select(s.id, true); cur.go('diff'); } }],
      }, `s:${m.file}:${s.id}`);
      n.wrap.classList.toggle('unreachable', !live.has(s.id));
    };

    const group = (parent: TNode, key: string, title: string, count: number, load: TNode['load']) =>
      add(parent, { kind: 'group', name: title, mono: false, tags: [el('span', 'tcount', String(count))], load, leaf: count === 0 }, key);

    const loadVersion = async (vn: TNode, v: VersionInfo) => {
      const m = await call('metadata', { file: v.file });
      const refs = refsBySnapshot(m), live = reachable(m);
      group(vn, `g:snaps:${v.file}`, 'Snapshots', m.snapshots.length, async (g) => {
        for (const s of [...m.snapshots].reverse()) addSnapshot(g, m, s, refs, live);
      });
      group(vn, `g:refs:${v.file}`, 'Branches & tags', m.refs.length, async (g) => {
        for (const r of m.refs) {
          const s = m.snapshots.find((x) => x.id === r.snapshotId);
          add(g, {
            kind: 'ref', name: r.name, mono: false, tags: [refPill(r), el('span', 'tpart', `→ ${shortId(r.snapshotId)}`)], leaf: true,
            cols: { when: s?.timestampMs ?? null },
            select: () => { if (s) { if (m.file === cur.file) cur.select(s.id); snapDetail(m, s); } },
          }, `r:${v.file}:${r.name}`);
        }
      });
      group(vn, `g:schemas:${v.file}`, 'Schemas', m.schemas.length, async (g) => {
        for (const s of [...m.schemas].reverse()) add(g, { kind: 'schema', name: `schema #${s.schemaId}`, mono: false, tags: [el('span', 'tpart', `${s.fields.length} fields`), s.schemaId === m.currentSchemaId ? badge('current') : null], leaf: true, select: () => schemaDetail(m, s.schemaId) }, `sc:${v.file}:${s.schemaId}`);
      });
      group(vn, `g:specs:${v.file}`, 'Partition specs', m.specs.length, async (g) => {
        for (const s of [...m.specs].reverse()) add(g, { kind: 'spec', name: `spec #${s.specId}`, mono: false, tags: [el('span', 'tpart mono', s.fields.map((f) => `${f.transform}(${f.name})`).join(', ') || 'unpartitioned'), s.specId === m.defaultSpecId ? badge('default') : null], leaf: true, select: () => specDetail(m, s.specId) }, `sp:${v.file}:${s.specId}`);
      });
      if (m.statistics.length) {
        group(vn, `g:stats:${v.file}`, 'Statistics files', m.statistics.length, async (g) => {
          for (const x of m.statistics) add(g, { kind: 'stats', name: baseName(x.path), title: x.path, tags: [el('span', 'tpart', `${x.blobs.length} blobs · snapshot ${shortId(x.snapshotId)}`)], cols: { size: x.fileSizeInBytes }, leaf: true, select: () => cur.openRaw(x.path) }, `st:${v.file}:${x.path}`);
        });
      }
    };

    // Version rows fill their columns when they scroll into view (metadata is parsed on demand).
    const filled = new Set<string>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const n = byRow.get(e.target as HTMLElement);
        if (!n || filled.has(n.key)) continue;
        filled.add(n.key);
        io.unobserve(e.target);
        void call('metadata', { file: n.name }).then((m) => {
          const s = m.snapshots.find((x) => x.id === m.currentSnapshotId)?.summary;
          setCols(n, { files: num(s?.['total-data-files']), rows: num(s?.['total-records']), size: num(s?.['total-files-size']), when: m.lastUpdatedMs });
          n.row.querySelector('.ttags')?.append(el('span', 'tpart', `v${m.formatVersion} · ${m.snapshots.length} snapshots`));
          if (n.parent) bars(n.parent);
        }).catch(() => undefined);
      }
    }, { root: tree });

    const versionTags = (v: VersionInfo) => [v.file === cur.latest ? badge('current') : null, v.file === cur.file ? badge('shown', 'shown') : null];
    const versionsRoot = add(null, {
      kind: 'root', name: 'Metadata versions', mono: false, tags: [el('span', 'tcount', String(ctx.versions.length))],
      load: async (n) => {
        for (const v of [...cur.versions].reverse()) {
          const vn = add(n, {
            kind: 'version', name: v.file, title: v.file, tags: versionTags(v), text: v.file,
            select: async () => versionDetail(v, await call('metadata', { file: v.file })),
            load: (x) => loadVersion(x, v),
            actions: [
              { icon: '◉', title: 'Show this version in every view', run: () => cur.setVersion(v.file) },
              { icon: '{ }', title: 'Open the JSON', run: () => cur.openRaw(v.file) },
              { icon: '⊚', title: 'Draw in Graph', run: () => toGraph(v.file, { mode: 'json', jsonPath: v.file }) },
            ],
            menu: () => [{ label: 'Show this version', action: () => cur.setVersion(v.file), disabled: v.file === cur.file }, { label: 'Open the JSON', action: () => cur.openRaw(v.file) },
              { label: 'Draw in Graph', action: () => toGraph(v.file, { mode: 'json', jsonPath: v.file }) }, { label: 'Copy file name', action: () => copy(v.file) }],
          }, `v:${v.file}`);
          vn.nameEl.replaceChildren(el('span', 'tseq', v.seq >= 0 ? `#${v.seq}` : ''), document.createTextNode(` ${v.file}`));
          vn.wrap.classList.toggle('is-shown', v.file === cur.file);
          io.observe(vn.row);
        }
      },
    }, 'versions');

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
    const collapseAll = () => { for (const n of nodes.values()) if (n !== versionsRoot) void expand(n, false); };

    const applyFilter = () => {
      const q = filter.value.trim().toLowerCase();
      const hideUnreach = !unreachBox.checked;
      let matches = 0;
      const visit = (n: TNode): boolean => {
        const self = !!q && n.text.includes(q);
        if (self) matches++;
        highlight(n, self ? q : '');
        let any = !q || self;
        for (const c of n.kids.children) {
          const child = byRow.get((c as HTMLElement).firstElementChild as HTMLElement);
          if (child && visit(child)) any = true;
        }
        const hidden = (!!q && !any) || (hideUnreach && n.wrap.classList.contains('unreachable') && !self);
        n.wrap.hidden = hidden;
        // Open loaded ancestors of matches so they can be seen.
        if (q && any && !self && n.loaded && n.kids.hidden) expand(n, true);
        return any && !hidden;
      };
      visit(versionsRoot);
      filterCount.textContent = q ? `${matches} match${matches === 1 ? '' : 'es'}` : '';
      root.classList.toggle('filtering', !!q);
    };
    const highlight = (n: TNode, q: string) => {
      const target = n.kind === 'version' ? n.nameEl.lastChild : null;
      if (target) return; // version names keep their #seq prefix; matched rows are marked by the row style
      const name = n.name;
      const i = q ? name.toLowerCase().indexOf(q) : -1;
      n.row.classList.toggle('match', !!q && n.text.includes(q));
      if (i < 0) { if (n.nameEl.childElementCount) n.nameEl.textContent = name; return; }
      n.nameEl.replaceChildren(name.slice(0, i), el('mark', '', name.slice(i, i + q.length)), name.slice(i + q.length));
    };
    filter.addEventListener('input', () => { cur.saveViewState('tree', { filter: filter.value }); applyFilter(); });
    filter.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { filter.value = ''; cur.saveViewState('tree', { filter: '' }); applyFilter(); tree.focus(); }
      if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        const first = visibleRows().map((r) => byRow.get(r)!).find((n) => n.row.classList.contains('match'));
        if (first) { tree.focus(); choose(first, true); }
      }
    });
    unreachBox.addEventListener('change', () => { cur.saveViewState('tree', { hideUnreachable: !unreachBox.checked }); applyFilter(); });

    const visibleRows = () => [...body.querySelectorAll<HTMLElement>('.trow2')].filter((r) => r.offsetParent !== null);
    tree.addEventListener('keydown', (e) => {
      if (e.key === '/') { e.preventDefault(); filter.focus(); filter.select(); return; }
      if (!active) { const first = visibleRows()[0]; if (first && /^Arrow|Home|End/.test(e.key)) { e.preventDefault(); choose(byRow.get(first)!, true); } return; }
      const rows = visibleRows();
      const i = rows.indexOf(active.row);
      const at = (r: HTMLElement | undefined) => (r ? byRow.get(r) : undefined);
      let next: TNode | undefined;
      switch (e.key) {
        case 'ArrowDown': next = at(rows[i + 1]); break;
        case 'ArrowUp': next = at(rows[i - 1]); break;
        case 'Home': next = at(rows[0]); break;
        case 'End': next = at(rows[rows.length - 1]); break;
        case 'PageDown': next = at(rows[Math.min(rows.length - 1, i + 15)]); break;
        case 'PageUp': next = at(rows[Math.max(0, i - 15)]); break;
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
      if (next) choose(next, true);
    });

    void revealSelection(false).then(async () => {
      // Open the selected snapshot's manifest list, so its manifests show straight away.
      const sid = cur.selected?.id;
      const sn = sid ? nodes.get(`s:${cur.file}:${sid}`) : undefined;
      if (sn) { await expand(sn); const ln = nodes.get(`l:${cur.file}:${sid}`); if (ln) await expand(ln); }
      applyFilter();
      active?.row.scrollIntoView({ block: 'center' });
    });

    let shownFile = ctx.file, shownSel = ctx.selected?.id;
    return {
      el: root,
      update: (c) => {
        cur = c;
        if (c.file !== shownFile) {
          for (const v of c.versions) {
            const n = nodes.get(`v:${v.file}`);
            if (!n) continue;
            const tags = n.row.querySelector('.ttags')!;
            tags.querySelectorAll('.badge').forEach((b) => b.remove());
            tags.prepend(...versionTags(v).filter((x): x is HTMLSpanElement => !!x));
            n.wrap.classList.toggle('is-shown', v.file === c.file);
          }
        }
        if (c.file !== shownFile || c.selected?.id !== shownSel) {
          shownFile = c.file; shownSel = c.selected?.id;
          void revealSelection();
        }
      },
      dispose: () => io.disconnect(),
    };
  },
};

const shortVersion = (file: string) => {
  const m = /^(\d+)-([0-9a-f]{8})/.exec(file);
  return m ? `${m[1]}-${m[2]}…` : file;
};

export async function manifestDetail(host: HTMLElement, ctx: Ctx, m: ManifestFile, opts: { graph?: () => void } = {}) {
  const del = m.content === 'deletes';
  const info = kvTable([
    ['Path', h('span', 'mono selectable', m.path)],
    ['Content', m.content],
    ['Partition spec', `#${m.specId}`],
    ['Added by snapshot', h('span', 'mono', m.addedSnapshotId)],
    ['Sequence numbers', ctx.meta.formatVersion >= 2 ? `${m.sequenceNumber} (min ${m.minSequenceNumber})` : undefined],
    ['Rows', `${fmtInt(m.addedRows)} added · ${fmtInt(m.existingRows)} existing · ${fmtInt(m.deletedRows)} deleted`],
    ['First row id', m.firstRowId === null ? undefined : fmtInt(m.firstRowId)],
  ]);
  const parts = m.partitions.length ? (() => {
    const t = el('table', 'grid-table');
    t.append(h('tr', '', el('th', '', 'Partition field'), el('th', '', 'Lower'), el('th', '', 'Upper'), el('th', '', 'Nulls'), el('th', '', 'NaNs')));
    for (const p of m.partitions) t.append(h('tr', '', el('td', 'mono', p.name), el('td', 'mono', p.lower ?? '—'), el('td', 'mono', p.upper ?? '—'), el('td', '', p.containsNull ? 'yes' : 'no'), el('td', '', p.containsNan === null ? '—' : p.containsNan ? 'yes' : 'no')));
    return t;
  })() : el('div', 'muted', 'Unpartitioned');
  host.replaceChildren(
    h('div', 'tdetail-head', el('span', `tk tk-${del ? 'deletes' : 'manifest'} big`, del ? 'X' : 'D'), h('div', 'tdetail-title', el('h3', '', baseName(m.path)), h('div', 'ttags', badge(m.content, del ? 'warn' : ''), m.local ? null : badge('missing', 'warn')))),
    h('div', 'toolbar-row', m.local ? link('Show decoded contents', () => ctx.openRaw(m.path)) : null, m.local && opts.graph ? link('Draw in Graph', opts.graph) : null, link('Copy path', () => void navigator.clipboard.writeText(m.path).then(() => ctx.toast('Path copied')))),
    statCards([['Added files', m.addedFiles], ['Existing files', m.existingFiles], ['Deleted files', m.deletedFiles], ['Length', m.length ? formatBytes(m.length) : null]]),
    info, section('Partition summary (from the manifest list)', parts));
  if (!m.local) return;
  const header = el('div', 'muted', 'Reading header…');
  const headerSection = h('details', 'avro-header-details', el('summary', '', 'Avro header'), header);
  host.append(headerSection, avroEmbed(ctx, m.path));
  try {
    const mi = await call('manifestInfo', { file: ctx.file, local: m.local });
    header.replaceWith(kvTable([['Entries', fmtInt(mi.entries)], ['Codec', mi.codec], ['Format version', String(mi.formatVersion)], ['Schema id', mi.schemaId === null ? undefined : `#${mi.schemaId}`], ...Object.entries(mi.meta).map(([k, v]) => [k, v] as [string, string])], 'kv small mono'));
  } catch (e) {
    header.replaceWith(el('div', 'error', (e as Error).message));
  }
}
