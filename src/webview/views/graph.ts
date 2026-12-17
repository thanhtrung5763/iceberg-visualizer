// Graph: the table as a pannable node-link diagram in the style of JSON Crack.
// "Table" mode lays out the Iceberg structure (metadata → snapshots → manifest list → manifests → files,
// loaded as nodes open); "JSON" mode draws any metadata, manifest or statistics file as written.
import { formatBytes, formatTime } from '../../core/format';
import type { FileRow, ManifestFile, Snapshot, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, opColor, reachable, refsBySnapshot, shortId } from '../common';
import { GraphView, type GNode, type GRow } from '../graph/graph';
import { jsonToGraph } from '../graph/json';
import { call } from '../rpc';
import { el, h, kvTable, link } from '../ui';
import { baseName, showFileDetail } from './fileDetail';
import { snapshotDetail } from './snapshots';
import { manifestDetail } from './tree';

const FILES_PER_MANIFEST = 50;

interface State { mode?: 'table' | 'json'; jsonPath?: string; panel?: boolean; focus?: string }

type Data =
  | { t: 'meta' }
  | { t: 'snapshot'; s: Snapshot }
  | { t: 'list'; s: Snapshot }
  | { t: 'manifest'; s: Snapshot; m: ManifestFile }
  | { t: 'file'; s: Snapshot; r: FileRow }
  | { t: 'more'; s: Snapshot; m: ManifestFile }
  | { t: 'json' };

const num = (v: number | string | null | undefined): GRow['value'] => (v === null || v === undefined ? null : typeof v === 'number' ? v : Number.isFinite(Number(v)) && String(v).length < 16 ? Number(v) : v);
const row = (key: string, value: GRow['value'] | undefined, extra: Partial<GRow> = {}): GRow | null => (value === undefined ? null : { key, value, ...extra });
const rows = (...r: (GRow | null)[]) => r.filter((x): x is GRow => !!x);
const ACCENT = {
  meta: 'var(--vscode-charts-blue, #3794ff)',
  group: 'var(--vscode-descriptionForeground, #999)',
  list: 'var(--vscode-charts-purple, #b180d7)',
  data: 'var(--vscode-charts-green, #89d185)',
  deletes: 'var(--vscode-charts-red, #f14c4c)',
  schema: 'var(--vscode-charts-yellow, #cca700)',
};

/** Nodes for the table structure of one metadata version. */
function tableGraph(m: TableMetadata, focus: string | null = null): { nodes: GNode[]; root: string } {
  const nodes: GNode[] = [];
  const refs = refsBySnapshot(m), live = reachable(m);
  const cur = m.snapshots.find((s) => s.id === m.currentSnapshotId);
  const n = (x: GNode) => (nodes.push(x), x.id);

  const shown = focus ? m.snapshots.filter((s) => s.id === focus) : [...m.snapshots].reverse();
  const snapIds = shown.map((s) => {
    const refNames = (refs.get(s.id) ?? []).map((r) => (r.type === 'tag' ? `◆ ${r.name}` : `⑂ ${r.name}`)).join(' ');
    const list = n({
      id: `l:${s.id}`, kind: 'manifest-list', accent: ACCENT.list, lazy: true, children: [],
      title: s.manifestList ? baseName(s.manifestList) : 'inline manifests (v1)',
      rows: rows(row('manifests', s.manifests ? s.manifests.length : null, { display: s.manifests ? undefined : 'open to read', kind: s.manifests ? 'number' : 'muted' })),
      data: { t: 'list', s } satisfies Data,
    });
    return n({
      id: `s:${s.id}`, kind: 'snapshot', title: shortId(s.id), badge: s.operation, accent: opColor(s.operation),
      dim: !live.has(s.id), children: [list], collapsed: !focus,
      rows: rows(
        row('snapshot-id', s.id, { kind: 'number' }),
        refNames ? row('refs', refNames, { kind: 'string' }) : null,
        row('sequence-number', s.sequenceNumber),
        row('timestamp', formatTime(s.timestampMs)),
        row('parent', s.parentId ? shortId(s.parentId) : null, { kind: s.parentId ? 'link' : 'null', title: s.parentId ?? undefined }),
        row('total-records', num(s.summary['total-records'])),
        row('total-data-files', num(s.summary['total-data-files'])),
        s.summary['total-delete-files'] && s.summary['total-delete-files'] !== '0' ? row('total-delete-files', num(s.summary['total-delete-files'])) : null,
        row('total-files-size', s.summary['total-files-size'] ? formatBytes(Number(s.summary['total-files-size'])) : undefined),
        { key: 'manifest-list', display: s.manifestList ? baseName(s.manifestList) : 'inline', child: list, kind: 'link', title: s.manifestList ?? undefined },
      ),
      data: { t: 'snapshot', s } satisfies Data,
    });
  });
  const snaps = n({ id: 'snaps', kind: 'array', title: focus ? `snapshots [1 of ${m.snapshots.length}]` : `snapshots [${m.snapshots.length}]`, accent: ACCENT.group, children: snapIds, rows: [] });

  const schemaIds = [...m.schemas].reverse().map((sc) => n({
    id: `sc:${sc.schemaId}`, kind: 'schema', title: `schema #${sc.schemaId}`, badge: sc.schemaId === m.currentSchemaId ? 'current' : undefined, accent: ACCENT.schema, children: [],
    rows: sc.fields.map((f) => ({ key: f.name, display: `${typeof f.type === 'string' ? f.type : f.type.type}${f.required ? '' : '?'}`, kind: 'string' as const, title: `field id ${f.id}${f.doc ? ` · ${f.doc}` : ''}` })),
  }));
  const schemas = n({ id: 'schemas', kind: 'array', title: `schemas [${m.schemas.length}]`, accent: ACCENT.group, children: schemaIds, rows: [], collapsed: true });

  const specIds = [...m.specs].reverse().map((sp) => n({
    id: `sp:${sp.specId}`, kind: 'spec', title: `spec #${sp.specId}`, badge: sp.specId === m.defaultSpecId ? 'default' : undefined, accent: ACCENT.schema, children: [],
    rows: sp.fields.length ? sp.fields.map((f) => ({ key: f.name, display: f.transform, kind: 'string' as const })) : [{ key: 'fields', display: 'unpartitioned', kind: 'muted' as const }],
  }));
  const specs = n({ id: 'specs', kind: 'array', title: `partition-specs [${m.specs.length}]`, accent: ACCENT.group, children: specIds, rows: [], collapsed: true });

  const refNode = n({
    id: 'refs', kind: 'ref', title: `refs {${m.refs.length}}`, accent: ACCENT.group, children: [], collapsed: !!focus,
    rows: m.refs.map((r) => ({ key: `${r.type === 'tag' ? '◆' : '⑂'} ${r.name}`, display: shortId(r.snapshotId), kind: 'link' as const, title: r.snapshotId })),
  });
  const propEntries = Object.entries(m.properties);
  const props = n({
    id: 'props', kind: 'object', title: `properties {${propEntries.length}}`, accent: ACCENT.group, children: [], collapsed: true,
    rows: propEntries.map(([k, v]) => ({ key: k, value: v, kind: 'string' as const })),
  });

  const root = n({
    id: 'meta', kind: 'metadata', title: m.file, badge: `v${m.formatVersion}`, accent: ACCENT.meta,
    children: [refNode, snaps, schemas, specs, props],
    rows: rows(
      row('location', m.location, { kind: 'string' }),
      row('table-uuid', m.uuid, { kind: 'string' }),
      row('last-updated', formatTime(m.lastUpdatedMs)),
      row('last-sequence-number', m.lastSequenceNumber),
      row('current-snapshot-id', cur ? shortId(cur.id) : null, { kind: cur ? 'link' : 'null', title: cur?.id }),
      row('total-records', num(cur?.summary['total-records'])),
      { key: 'refs', display: `{${m.refs.length}}`, child: refNode, kind: 'muted' },
      { key: 'snapshots', display: `[${m.snapshots.length}]`, child: snaps, kind: 'muted' },
      { key: 'schemas', display: `[${m.schemas.length}]`, child: schemas, kind: 'muted' },
      { key: 'partition-specs', display: `[${m.specs.length}]`, child: specs, kind: 'muted' },
      { key: 'properties', display: `{${propEntries.length}}`, child: props, kind: 'muted' },
    ),
    data: { t: 'meta' } satisfies Data,
  });
  return { nodes, root };
}

function manifestNode(s: Snapshot, mf: ManifestFile): GNode {
  const del = mf.content === 'deletes';
  return {
    id: `m:${s.id}:${mf.local ?? mf.path}`, kind: 'manifest', title: baseName(mf.path), accent: del ? ACCENT.deletes : ACCENT.data,
    badge: !mf.local ? 'missing' : del ? 'deletes' : mf.addedSnapshotId === s.id ? 'new' : undefined,
    lazy: !!mf.local, children: [], dim: !mf.local,
    rows: rows(
      row('content', mf.content, { kind: 'string' }),
      row('partition-spec-id', mf.specId),
      row('added-files', num(mf.addedFiles)), row('existing-files', num(mf.existingFiles)), row('deleted-files', num(mf.deletedFiles)),
      row('rows', num((mf.addedRows ?? 0) + (mf.existingRows ?? 0))),
      row('length', mf.length ? formatBytes(mf.length) : undefined),
      ...mf.partitions.map((p) => row(p.name, `${p.lower ?? '∅'} … ${p.upper ?? '∅'}`, { kind: 'string' })),
    ),
    data: { t: 'manifest', s, m: mf } satisfies Data,
  };
}

function fileNode(s: Snapshot, mf: ManifestFile, r: FileRow): GNode {
  const del = r.content !== 'data';
  return {
    id: `f:${s.id}:${mf.local}:${r.index}`, kind: 'file', title: baseName(r.path), accent: del ? ACCENT.deletes : ACCENT.data,
    badge: r.status === 'existing' ? undefined : r.status, dim: r.status === 'deleted', children: [],
    rows: rows(
      row('content', r.content, { kind: 'string' }),
      r.partition ? row('partition', r.partition, { kind: 'string' }) : null,
      row('record-count', num(r.recordCount)),
      row('file-size', formatBytes(r.contentSizeInBytes ?? r.fileSizeInBytes)),
      row('format', r.format, { kind: 'string' }),
    ),
    data: { t: 'file', s, r } satisfies Data,
  };
}

export const graphView: ViewDef = {
  id: 'graph',
  label: 'Graph',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const st = (): State => cur.viewState<State>('graph');
    const root = el('div', 'view graph-view');
    const modeTable = el('button', '', 'Table');
    const modeJson = el('button', '', 'JSON');
    modeTable.title = 'The table structure: metadata, snapshots, manifests and files';
    modeJson.title = 'A file as written, in the style of JSON Crack';
    const fileSel = el('select', 'graph-file');
    fileSel.title = 'File to draw';
    const verSel = el('select', 'graph-version');
    verSel.title = 'Metadata version to draw';
    const snapSel = el('select', 'graph-snapshot');
    snapSel.title = 'Snapshot to draw: all, or one with its manifests opened';
    const search = el('input', 'filter graph-search');
    search.placeholder = 'Search nodes  ( / )';
    const count = el('span', 'muted small graph-count');
    const btn = (label: string, title: string, f: () => void) => { const b = el('button', 'icon-btn', label); b.title = title; b.addEventListener('click', f); return b; };
    const panelBtn = btn('◨', 'Show or hide the details panel', () => { cur.saveViewState('graph', { panel: !(st().panel ?? true) }); applyPanel(); });
    const canvas = el('div', 'graph-canvas');
    const detail = el('div', 'graph-detail');
    root.append(
      h('div', 'toolbar-row graph-toolbar',
        h('div', 'seg', modeTable, modeJson),
        h('label', 'graph-pick', el('span', 'muted small', 'Metadata'), verSel),
        h('label', 'graph-pick', el('span', 'muted small', 'Snapshot'), snapSel),
        h('label', 'graph-pick graph-file-pick', el('span', 'muted small', 'File'), fileSel),
        el('span', 'spacer'), panelBtn),
      h('div', 'toolbar-row graph-toolbar',
        search, count,
        btn('↑', 'Previous match (Shift+Enter)', () => graph.prevMatch()), btn('↓', 'Next match (Enter)', () => graph.nextMatch()),
        el('span', 'spacer'),
        btn('−', 'Zoom out', () => graph.zoomBy(1 / 1.25)), btn('+', 'Zoom in', () => graph.zoomBy(1.25)), btn('⤢', 'Fit to view (F)', () => graph.fit()),
        btn('1:1', 'Reset zoom', () => graph.resetZoom()),
        btn('⊟', 'Collapse all', () => graph.collapseAll()), btn('⊞', 'Expand loaded nodes two levels', () => void graph.expandToDepth(2)),
        btn('⇩ SVG', 'Open the graph as an SVG document', () => void call('openText', { content: graph.exportSvg(), language: 'xml', title: 'graph.svg' }))),
      h('div', 'graph-body', canvas, detail),
    );
    const applyPanel = () => { const on = st().panel ?? true; detail.hidden = !on; panelBtn.classList.toggle('on', on); };
    applyPanel();

    // The graph can draw any version, independently of the version shown in the other views.
    let file = ctx.file;
    let meta = ctx.meta;
    /** 'all' or a snapshot id to focus on. */
    let focus: string = st().focus ?? 'all';
    const sameVersion = () => file === cur.file;
    const metaCtx = (s: Snapshot | null): Ctx => ({ ...cur, file, meta, selected: s, compare: null });
    const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => cur.toast('Copied'));
    const placeholder = () => detail.replaceChildren(el('div', 'empty', 'Click a node to see its details. Double-click opens it; drag to pan; Ctrl/⌘+wheel to zoom.'));

    const showDetail = (node: GNode, r: GRow | null) => {
      const d = node.data as Data | undefined;
      if (!d || d.t === 'json') {
        detail.replaceChildren(
          h('div', 'toolbar-row', el('h3', '', node.title)),
          r ? h('div', 'graph-row-detail', el('div', 'muted small', r.key), el('div', 'mono selectable', r.title ?? (r.value === undefined ? r.display ?? '' : String(r.value)))) : '',
          kvTable(node.rows.filter((x) => !x.child).map((x) => [x.key, h('span', 'mono selectable', x.title ?? (x.value === undefined ? x.display ?? '' : String(x.value)))] as [string, HTMLElement])),
        );
        return;
      }
      switch (d.t) {
        case 'meta': {
          const m = meta;
          detail.replaceChildren(h('div', 'toolbar-row', el('h3', '', m.file)), h('div', 'toolbar-row', link('Open the JSON', () => cur.openRaw(m.file)), link('Draw as JSON graph', () => openJson(m.file))),
            kvTable([['Format version', `v${m.formatVersion}`], ['Location', h('span', 'mono selectable', m.location)], ['Snapshots', String(m.snapshots.length)], ['Schemas', String(m.schemas.length)], ['Specs', String(m.specs.length)]]));
          return;
        }
        case 'snapshot': case 'list':
          if (d.t === 'list') {
            const lp = d.s.manifestList;
            detail.replaceChildren(h('div', 'toolbar-row', el('h3', '', lp ? baseName(lp) : 'Inline manifests')),
              lp ? h('div', 'toolbar-row', link('Show decoded contents', () => cur.openRaw(lp)), link('Draw as JSON graph', () => openJson(lp))) : '',
              kvTable([['Path', lp ? h('span', 'mono selectable', lp) : undefined], ['Snapshot', h('span', 'mono', d.s.id)]]));
          } else detail.replaceChildren(...snapshotDetail(metaCtx(d.s)));
          if (sameVersion() && cur.selected?.id !== d.s.id) cur.select(d.s.id);
          return;
        case 'manifest': {
          void manifestDetail(detail, metaCtx(d.s), d.m).then(() => {
            if (d.m.local) detail.querySelector('.toolbar-row:nth-of-type(2)')?.append(link('Draw as JSON graph', () => openJson(d.m.path)));
          });
          return;
        }
        case 'file': return void showFileDetail(detail, metaCtx(d.s), d.s.id, d.r);
        case 'more':
          detail.replaceChildren(el('div', 'muted', 'Double-click to list every file of this manifest in the Files view.'));
          return;
      }
    };

    const graph = new GraphView(canvas, {
      onSelect: showDetail,
      onActivate: (node) => {
        const d = node.data as Data | undefined;
        if (d?.t === 'more') { if (!sameVersion()) cur.setVersion(file); cur.select(d.s.id); cur.saveViewState('files', { manifest: d.m.local, status: 'all' }); cur.go('files'); }
        else if (d?.t === 'manifest' && d.m.local) cur.openRaw(d.m.path);
        else if (d?.t === 'list' && d.s.manifestList) cur.openRaw(d.s.manifestList);
        else if (d?.t === 'meta') cur.openRaw(file);
        else void graph.toggle(node.id);
      },
      onContextMenu: (node, x, y) => {
        const d = node.data as Data | undefined;
        const path = d?.t === 'manifest' ? d.m.path : d?.t === 'list' ? d.s.manifestList : d?.t === 'file' ? d.r.path : d?.t === 'meta' ? file : null;
        const items = [
          { label: 'Copy title', action: () => copy(node.title) },
          ...(d?.t === 'snapshot' ? [{ label: 'Copy snapshot id', action: () => copy(d.s.id) }, { label: 'Focus on this snapshot', action: () => setFocus(d.s.id) }, { label: 'Open in Snapshots', action: () => { if (!sameVersion()) cur.setVersion(file); cur.select(d.s.id); cur.go('snapshots'); } }] : []),
          ...(path ? [{ label: 'Copy path', action: () => copy(path) }] : []),
          ...(path && d?.t !== 'file' ? [{ label: 'Draw as JSON graph', action: () => openJson(path) }] : []),
        ];
        void import('../ui').then(({ contextMenu }) => contextMenu(x, y, items));
      },
      loadChildren: async (node) => {
        const d = node.data as Data;
        if (d.t === 'list') {
          const list = await call('manifestList', { file, snapshotId: d.s.id });
          graph.updateNode(node.id, { rows: [{ key: 'manifests', value: list.length, kind: 'number' }, { key: 'data', value: list.filter((x) => x.content === 'data').length, kind: 'number' }, { key: 'deletes', value: list.filter((x) => x.content === 'deletes').length, kind: 'number' }] });
          return list.map((mf) => manifestNode(d.s, mf));
        }
        if (d.t === 'manifest' && d.m.local) {
          const page = await call('manifestEntries', { file, snapshotId: d.s.id, local: d.m.local, offset: 0, limit: FILES_PER_MANIFEST });
          const out = page.rows.map((r) => fileNode(d.s, d.m, r));
          if (page.total > page.rows.length) {
            out.push({ id: `more:${d.s.id}:${d.m.local}`, kind: 'more', title: `… ${fmtInt(page.total - page.rows.length)} more files`, children: [], rows: [{ key: 'open', display: 'double-click: list in Files', kind: 'muted' }], data: { t: 'more', s: d.s, m: d.m } satisfies Data });
          }
          return out;
        }
        return [];
      },
    });

    // ---- pickers --------------------------------------------------------------------------------
    const option = (value: string, label: string, selected: boolean) => { const o = el('option', '', label); o.value = value; o.selected = selected; return o; };
    const group = (label: string, opts: HTMLOptionElement[]) => { const g = el('optgroup'); g.label = label; g.append(...opts); return g; };
    const focusSnap = (): Snapshot | null => (focus === 'all' ? null : meta.snapshots.find((x) => x.id === focus) ?? null);

    const fillVersions = () => {
      verSel.replaceChildren(...[...cur.versions].reverse().map((v) => option(v.file,
        `${v.seq >= 0 ? `#${v.seq} ` : ''}${v.file}${v.file === cur.latest ? ' (current)' : ''}${v.file === cur.file ? ' · shown' : ''}`, v.file === file)));
    };
    const fillSnapshots = () => {
      const refs = refsBySnapshot(meta);
      snapSel.replaceChildren(
        option('all', `All snapshots (${meta.snapshots.length})`, focus === 'all'),
        ...[...meta.snapshots].reverse().map((x) => option(x.id,
          `${shortId(x.id)} · ${x.operation} · #${x.sequenceNumber}${(refs.get(x.id) ?? []).map((r) => ` ${r.type === 'tag' ? '◆' : '⑂'}${r.name}`).join('')}${x.id === meta.currentSnapshotId ? ' (current)' : ''}`, x.id === focus)),
      );
    };
    /** Files JSON mode can draw: every metadata version, the chosen snapshot's manifest list and manifests, statistics files. */
    const fillFiles = async () => {
      const want = st().jsonPath ?? file;
      const s = focusSnap() ?? (sameVersion() ? cur.selected : null) ?? meta.snapshots.find((x) => x.id === meta.currentSnapshotId) ?? null;
      const groups: HTMLOptGroupElement[] = [group('Metadata files', [...cur.versions].reverse().map((v) => option(v.file, v.file, v.file === want)))];
      if (s?.manifestList) {
        const opts = [option(s.manifestList, `manifest list · ${baseName(s.manifestList)}`, s.manifestList === want)];
        try {
          const list = await call('manifestList', { file, snapshotId: s.id });
          for (const mf of list) if (mf.local) opts.push(option(mf.path, `${mf.content === 'deletes' ? 'delete manifest' : 'manifest'} · ${baseName(mf.path)}`, mf.path === want));
        } catch { /* listed without manifests */ }
        groups.push(group(`Snapshot ${shortId(s.id)} · ${s.operation}`, opts));
      }
      if (meta.statistics.length) groups.push(group('Statistics files', meta.statistics.map((x) => option(x.path, baseName(x.path), x.path === want))));
      const listed = groups.some((g) => [...g.querySelectorAll('option')].some((o) => o.value === want));
      if (!listed) groups.push(group('Other', [option(want, baseName(want), true)]));
      fileSel.replaceChildren(...groups);
    };

    const setVersion = async (f: string) => {
      if (f === file) return;
      meta = await call('metadata', { file: f });
      file = f;
      if (focus !== 'all' && !meta.snapshots.some((x) => x.id === focus)) focus = 'all';
      cur.saveViewState('graph', { focus, jsonPath: undefined });
      fillVersions(); fillSnapshots();
      void render();
    };
    const setFocus = (id: string) => {
      focus = id;
      cur.saveViewState('graph', { focus: id });
      fillSnapshots();
      if (id !== 'all' && sameVersion() && cur.selected?.id !== id) cur.select(id);
      // In JSON mode a new snapshot means its manifest list is the natural file to draw.
      const s = focusSnap();
      if ((st().mode ?? 'table') === 'json' && s?.manifestList) cur.saveViewState('graph', { jsonPath: s.manifestList });
      void render();
    };
    verSel.addEventListener('change', () => void setVersion(verSel.value));
    snapSel.addEventListener('change', () => setFocus(snapSel.value));

    let token = 0;
    const render = async () => {
      const mode = st().mode ?? 'table';
      modeTable.classList.toggle('on', mode === 'table');
      modeJson.classList.toggle('on', mode === 'json');
      (fileSel.parentElement as HTMLElement).hidden = mode !== 'json';
      placeholder();
      const my = ++token;
      if (mode === 'table') {
        const fs = focusSnap();
        const g = tableGraph(meta, fs?.id ?? null);
        graph.setData(g.nodes, g.root);
        if (fs) {
          // Focused: open the manifest list so its manifests show straight away.
          await graph.expand(`l:${fs.id}`).catch(() => undefined);
          if (my !== token) return;
        }
        // Start readable (not fitted): centred on the focused or selected snapshot.
        const target = fs ?? (sameVersion() ? cur.selected : null);
        if (target) {
          const id = `s:${target.id}`;
          await graph.reveal(id, { select: true, center: true });
          const n = graph.node(id);
          if (n) showDetail(n, null);
        }
        return;
      }
      void fillFiles();
      const path = st().jsonPath ?? file;
      canvas.classList.add('loading');
      try {
        const r = await call('rawJson', { path, limit: 200 });
        if (my !== token) return;
        if (!r) { cur.toast(`${baseName(path)} is not in this folder`, true); return; }
        const g = jsonToGraph(r.json, { rootTitle: r.name + (r.total && r.total > 200 ? ` (first 200 of ${fmtInt(r.total)} records)` : ''), collapseDepth: 2 });
        for (const n of g.nodes) n.data = { t: 'json' } satisfies Data;
        graph.setData(g.nodes, g.root);
      } catch (e) {
        cur.toast((e as Error).message, true);
      } finally { canvas.classList.remove('loading'); }
    };
    const openJson = (path: string) => { cur.saveViewState('graph', { mode: 'json', jsonPath: path }); void render(); };
    modeTable.addEventListener('click', () => { cur.saveViewState('graph', { mode: 'table' }); void render(); });
    modeJson.addEventListener('click', () => { cur.saveViewState('graph', { mode: 'json' }); void render(); });
    fileSel.addEventListener('change', () => openJson(fileSel.value));
    fillVersions(); fillSnapshots();

    search.addEventListener('input', () => {
      const n = graph.search(search.value);
      count.textContent = search.value ? `${n} match${n === 1 ? '' : 'es'}` : '';
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) graph.prevMatch(); else graph.nextMatch(); }
      if (e.key === 'Escape') { search.value = ''; graph.search(''); count.textContent = ''; canvas.focus(); }
    });
    root.addEventListener('keydown', (e) => {
      if (e.key === '/' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) { e.preventDefault(); search.focus(); search.select(); }
    });

    // Wait until the canvas is in the document and has a size, so centring works.
    requestAnimationFrame(() => requestAnimationFrame(() => void render()));
    let shownSel = ctx.selected?.id;
    return {
      el: root,
      update: (c) => {
        cur = c;
        if (c.selected?.id !== shownSel) {
          shownSel = c.selected?.id;
          if (c.selected && sameVersion() && focus !== 'all' && focus !== c.selected.id) { setFocus(c.selected.id); return; }
          if ((st().mode ?? 'table') === 'table' && sameVersion() && c.selected && graph.selected() !== `s:${c.selected.id}`) { const id = `s:${c.selected.id}`; void graph.reveal(id, { select: true, center: true }).then(() => { const n = graph.node(id); if (n) showDetail(n, null); }); }
          if (st().mode === 'json') void fillFiles();
        }
      },
      dispose: () => graph.destroy(),
    };
  },
};
