// Dev aid: renders the graph view with (a) the newest v2_evolution table metadata through jsonToGraph and
// (b) a hand-built Iceberg hierarchy with lazy children, plus (?perf) a ~2,000-node tree for timing.
// Build and open with: node src/webview/graph/demo-build.mjs (writes .tmp/graph-demo/index.html), which
// bundles this file with esbuild and inlines the metadata file as __METADATA_TEXT__.
import { parseJsonLossless } from '../../core/json';
import { GraphView, type GNode, type GRow } from './graph';
import { jsonToGraph } from './json';

declare const __METADATA_TEXT__: string;
declare global { interface Window { gv: GraphView; demoLog: string[]; demoPerf: Record<string, number>; demoMode: string } }

const log: string[] = (window.demoLog = []);
const say = (s: string) => { log.push(s); status.textContent = s; };

const bar = document.createElement('div');
bar.className = 'demo-bar';
document.body.appendChild(bar);
const host = document.createElement('div');
host.className = 'demo-host';
document.body.appendChild(host);
const status = document.createElement('div');
status.className = 'demo-status';
bar.appendChild(status);

const view = new GraphView(host, {
  onSelect: (n, r) => say(`select ${n.id}${r ? ` row ${r.key}` : ''}`),
  onActivate: (n) => say(`activate ${n.id}`),
  onContextMenu: (n, x, y) => say(`contextmenu ${n.id} ${Math.round(x)},${Math.round(y)}`),
  loadChildren: (n) => fakeLoad(n),
});
window.gv = view;

function button(label: string, fn: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.addEventListener('click', fn);
  bar.insertBefore(b, status);
  return b;
}
const search = document.createElement('input');
search.placeholder = 'Search';
search.className = 'demo-search';
bar.insertBefore(search, status);
search.addEventListener('input', () => say(`${view.search(search.value)} matches`));
search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { if (e.shiftKey) view.prevMatch(); else view.nextMatch(); } });
button('Metadata JSON', () => showJson());
button('Iceberg tree', () => showTree());
button('2k nodes', () => showPerf());
button('Fit', () => view.fit());
button('−', () => view.zoomBy(0.8));
button('+', () => view.zoomBy(1.25));
button('1:1', () => view.resetZoom());
button('Collapse all', () => view.collapseAll());
button('Depth 2', () => void view.expandToDepth(2));
button('Export SVG', () => { const s = view.exportSvg(); say(`svg ${s.length} chars`); (window as unknown as { demoSvg: string }).demoSvg = s; });

// ---- (a) metadata JSON ----
function showJson(): void {
  window.demoMode = 'json';
  const { nodes, root } = jsonToGraph(parseJsonLossless(__METADATA_TEXT__), { rootTitle: 'metadata.json', collapseDepth: 2 });
  view.setData(nodes, root);
}

// ---- (b) Iceberg hierarchy with lazy children ----
const ID = (i: number) => String(3612347488909887341n + BigInt(i) * 7919133n);
function showTree(): void {
  window.demoMode = 'tree';
  const snaps: GNode[] = [];
  for (let i = 0; i < 6; i++) {
    const op = ['append', 'append', 'overwrite', 'append', 'delete', 'append'][i];
    snaps.push({
      id: `snap-${i}`, title: `snapshot ${ID(i).slice(0, 8)}…`, kind: 'snapshot', badge: op, lazy: true, children: [], dim: i === 1,
      rows: [
        { key: 'snapshot-id', value: ID(i), kind: 'number' },
        { key: 'sequence-number', value: i + 1, kind: 'number' },
        { key: 'timestamp', value: `2026-03-0${i + 1} 10:2${i}:00`, kind: 'string' },
        { key: 'added-records', value: 1000 * (i + 1), kind: 'number' },
        { key: 'manifest-list', display: `snap-${ID(i)}-1-a738db8f.avro`, kind: 'link', child: `ml-${i}` },
      ],
    });
  }
  const meta: GNode = {
    id: 'meta', title: '00014-14e78e7f.metadata.json', kind: 'metadata', badge: 'v2', children: ['schemas', ...snaps.map((s) => s.id), 'refs'],
    rows: [
      { key: 'format-version', value: 2, kind: 'number' },
      { key: 'table-uuid', value: 'b2e08e88-7add-4824-92d1-47bbb78c1cea' },
      { key: 'location', value: 's3://warehouse/db/v2_evolution' },
      { key: 'current-snapshot-id', value: ID(5), kind: 'number' },
      { key: 'schemas', display: '[2]', kind: 'link', child: 'schemas' },
      { key: 'refs', display: '{2}', kind: 'link', child: 'refs' },
      { key: 'last-updated', value: null, kind: 'null' },
      { key: 'gc.enabled', value: true, kind: 'boolean' },
    ],
  };
  const schemas: GNode = { id: 'schemas', title: 'schemas [2]', kind: 'array', children: ['schema-0', 'schema-1'], rows: [] };
  const schema = (i: number): GNode => ({ id: `schema-${i}`, title: `schema ${i}`, kind: 'schema', children: [], rows: [
    { key: '1', display: 'id: long (required)' }, { key: '2', display: 'ts: timestamptz' }, { key: '3', display: 'category: string' },
  ] });
  const refs: GNode = { id: 'refs', title: 'refs', kind: 'ref', children: [], rows: [
    { key: 'main', value: ID(5), kind: 'number' }, { key: 'audit', value: ID(3), kind: 'number' },
  ] };
  view.setData([meta, schemas, schema(0), schema(1), refs, ...snaps], 'meta');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function fakeLoad(n: GNode): Promise<GNode[]> {
  await sleep(700);
  if (n.id === 'snap-4' && !log.some((l) => l === 'retry')) { log.push('retry'); throw new Error('manifest list not found in folder'); }
  const m = /^snap-(\d+)$/.exec(n.id);
  if (m) {
    const i = Number(m[1]);
    return [{ id: `ml-${i}`, title: `snap-${ID(i)}-1-a738db8f.avro`, kind: 'manifest-list', lazy: true, children: [], rows: [
      { key: 'manifests', value: 3, kind: 'number' }, { key: 'codec', value: 'deflate' }, { key: 'size', display: '4.2 KiB', kind: 'muted' },
    ] }];
  }
  if (/^ml-\d+$/.test(n.id)) {
    return [0, 1, 2].map((j): GNode => ({
      id: `${n.id}-m${j}`, title: `a738db8f-m${j}.avro`, kind: 'manifest', badge: j === 2 ? 'deletes' : 'data', lazy: true, children: [],
      accent: j === 2 ? 'var(--vscode-charts-red, #f14c4c)' : undefined,
      rows: [
        { key: 'added-files', value: 40 + j, kind: 'number' }, { key: 'partition-spec-id', value: 1, kind: 'number' },
        { key: 'ts_day', display: '2026-03-01 … 2026-03-04', kind: 'string' },
      ],
    }));
  }
  if (/-m\d$/.test(n.id)) {
    const files: GNode[] = [];
    for (let f = 0; f < 5; f++) {
      const rows: GRow[] = [
        { key: 'content', value: 'DATA' }, { key: 'record-count', value: 1200 + f * 37, kind: 'number' },
        { key: 'file-size', display: `${(1.2 + f * 0.3).toFixed(1)} MiB`, kind: 'muted' },
        { key: 'path', value: `s3://warehouse/db/v2_evolution/data/ts_day=2026-03-0${f + 1}/00000-${f}-0c3f6b1e-2f5d-4b8a-9e0f-1a2b3c4d5e6f-00001.parquet`, display: `…/ts_day=2026-03-0${f + 1}/00000-${f}-0c3f….parquet`, title: 'full path' },
      ];
      files.push({ id: `${n.id}-f${f}`, title: `00000-${f}-0c3f6b1e.parquet`, kind: 'file', children: [], rows });
    }
    files.push({ id: `${n.id}-more`, title: '… 35 more', kind: 'more', children: [], rows: [] });
    return files;
  }
  return [];
}

// ---- (?perf) ~2,000 visible nodes ----
function showPerf(): void {
  window.demoMode = 'perf';
  const nodes: GNode[] = [];
  let count = 0;
  const make = (id: string, depth: number): void => {
    count++;
    const kids: string[] = [];
    const fan = depth === 0 ? 8 : depth === 1 ? 6 : depth === 2 ? 6 : depth === 3 ? 7 : 0;
    for (let i = 0; i < fan; i++) kids.push(`${id}.${i}`);
    const rows: GRow[] = [
      { key: 'depth', value: depth, kind: 'number' }, { key: 'name', value: `node ${id}` }, { key: 'ok', value: depth % 2 === 0, kind: 'boolean' },
    ];
    if (kids.length) rows.push({ key: 'children', display: `[${kids.length}]`, kind: 'link', child: kids[0] });
    nodes.push({ id, title: `node ${id}`, kind: ['metadata', 'snapshot', 'manifest-list', 'manifest', 'file'][depth], children: kids, rows });
    for (const k of kids) make(k, depth + 1);
  };
  make('r', 0);
  const t0 = performance.now();
  view.setData(nodes, 'r');
  const t1 = performance.now();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const t2 = performance.now();
    window.demoPerf = { nodes: count, setData: t1 - t0, firstFrame: t2 - t0 };
    say(`perf ${count} nodes: setData ${(t1 - t0).toFixed(1)}ms, first frame ${(t2 - t0).toFixed(1)}ms`);
  }));
}

const mode = new URLSearchParams(location.search).get('mode');
if (mode === 'perf') showPerf(); else if (mode === 'tree') showTree(); else showJson();
view.focus();
