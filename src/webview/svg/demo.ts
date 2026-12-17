// Dev aid: renders every SVG component with synthetic data for visual checks in a browser.
// Bundle: npx esbuild src/webview/svg/demo.ts --bundle --outfile=<dir>/demo.js and open a page that links
// dist/webview.css (or style.css + svg.css), defines the --vscode-* theme variables and loads demo.js.
import { barChart, heatmap, histogram, lineChart, type BarDatum } from './chart';
import { reachableFromRefs, renderDag, type DagNode } from './dag';
import { formatBytes, formatCount, formatTime } from './scale';

const OP_COLOR: Record<string, string> = {
  append: 'var(--vscode-charts-blue, #3794ff)',
  overwrite: 'var(--vscode-charts-orange, #d18616)',
  replace: 'var(--vscode-charts-purple, #b180d7)',
  delete: 'var(--vscode-charts-red, #f14c4c)',
};

/** Deterministic pseudo-random numbers so screenshots are stable. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function demoDag(): DagNode[] {
  const rand = rng(7);
  const t0 = Date.UTC(2024, 2, 1, 9, 0, 0);
  const burst = Date.UTC(2024, 2, 12, 14, 30, 5); // 30 commits in this one second
  const nodes: DagNode[] = [];
  let seq = 0;
  const ops = ['append', 'append', 'append', 'overwrite', 'replace', 'delete'];
  const add = (parent: string | null, time: number, refs: DagNode['refs'] = []): string => {
    seq++;
    const id = String(4000000000000 + seq * 7919);
    const op = seq === 1 ? 'append' : ops[Math.floor(rand() * ops.length)];
    nodes.push({ id, parentId: parent, time, seq, label: `${op} #${seq}`, color: OP_COLOR[op], refs });
    return id;
  };
  // Main: 10 commits over 11 days, then 17 within the burst second.
  const main: string[] = [];
  for (let i = 0; i < 10; i++) main.push(add(main[i - 1] ?? null, t0 + i * 26 * 3600_000 + Math.floor(rand() * 3600_000)));
  // Orphan chain from an expired branch, forked early (no ref reaches it).
  let o = main[3];
  for (let i = 0; i < 3; i++) o = add(o, t0 + (3 * 26 + 5 + i * 7) * 3600_000);
  for (let i = 0; i < 17; i++) main.push(add(main[main.length - 1], burst));
  // Branch "dev" forks at main[12] and "audit" at main[20], all inside the same second.
  let dev = main[12];
  for (let i = 0; i < 6; i++) dev = add(dev, burst);
  let audit = main[20];
  for (let i = 0; i < 4; i++) audit = add(audit, burst);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  byId.get(main[main.length - 1])!.refs.push({ name: 'main', type: 'branch' });
  byId.get(main[main.length - 1])!.current = true;
  byId.get(dev)!.refs.push({ name: 'dev', type: 'branch' }, { name: 'rc-2', type: 'tag' });
  byId.get(audit)!.refs.push({ name: 'audit-2024-03', type: 'branch' });
  byId.get(main[5])!.refs.push({ name: 'v1.0', type: 'tag' });
  const live = reachableFromRefs(nodes);
  for (const n of nodes) n.dim = !live.has(n.id);
  return nodes;
}

function section(root: HTMLElement, title: string, cls = ''): HTMLElement {
  const s = document.createElement('section');
  s.className = 'demo-section';
  const h = document.createElement('h3');
  h.textContent = title;
  s.appendChild(h);
  const box = document.createElement('div');
  box.className = `demo-box ${cls}`;
  s.appendChild(box);
  root.appendChild(s);
  return box;
}

function main(): void {
  const root = document.getElementById('app') ?? document.body;
  const status = document.createElement('div');
  status.id = 'status';
  status.textContent = 'ready';
  root.appendChild(status);
  const log = (s: string) => { status.textContent = s; };

  const nodes = demoDag();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const tooltip = (id: string) => {
    const n = byId.get(id)!;
    const el = document.createElement('div');
    const t = document.createElement('div');
    t.className = 'ivz-tip-title';
    t.textContent = `${n.label}`;
    el.appendChild(t);
    el.append(`id ${n.id}\nseq ${n.seq} · ${formatTime(n.time)}${n.refs.length ? `\nrefs: ${n.refs.map((r) => r.name).join(', ')}` : ''}${n.dim ? '\n(unreachable)' : ''}`);
    return el;
  };
  const dagTime = renderDag(section(root, 'Snapshot graph — time'), nodes, {
    xMode: 'time', selected: nodes[nodes.length - 12].id, tooltip,
    onSelect: (id, additive) => log(`dag-time select ${id} additive=${additive}`),
  });
  renderDag(section(root, 'Snapshot graph — sequence'), nodes, {
    xMode: 'sequence', tooltip, compare: nodes[4].id,
    onSelect: (id, additive) => log(`dag-seq select ${id} additive=${additive}`),
  });
  void dagTime;

  // Line chart: cumulative metrics over time.
  const rand = rng(3);
  const t0 = Date.UTC(2024, 2, 1);
  let recs = 0, files = 0, bytes = 0;
  const pts = Array.from({ length: 40 }, (_, i) => {
    recs += Math.floor(rand() * 2e6);
    files += Math.floor(rand() * 40) - (i % 9 === 8 ? 120 : 0);
    files = Math.max(5, files);
    bytes += rand() * 4e9;
    return { x: t0 + i * 9 * 3600_000 + Math.floor(rand() * 3600_000), recs, files, bytes, id: `s${i}` };
  });
  lineChart(section(root, 'Line chart — total records and data files (area, brush)'), {
    xKind: 'time',
    series: [
      { name: 'total-records', points: pts.map((p) => ({ x: p.x, y: p.recs, id: p.id })) },
      { name: 'total-data-files ×100k', points: pts.map((p) => ({ x: p.x, y: p.files * 1e5, id: p.id })) },
      { name: 'deleted (×1M)', points: pts.map((p, i) => ({ x: p.x, y: (i % 5) * 1e6, id: p.id })) },
    ],
    area: true,
    highlightX: pts[25].x,
    onClick: (p) => log(`line click series=${p.series} index=${p.index} id=${p.id}`),
    onBrush: (r) => log(r ? `line brush ${formatTime(r[0])} … ${formatTime(r[1])}` : 'line brush cleared'),
  });
  lineChart(section(root, 'Line chart — total size (step, single series)'), {
    xKind: 'index', xLabel: 'snapshot #', step: true,
    series: [{ name: 'total-files-size', points: pts.map((p, i) => ({ x: i + 1, y: p.bytes })) }],
    yFormat: formatBytes,
    onClick: (p) => log(`step click index=${p.index}`),
  });

  // Bars.
  const bars: BarDatum[] = pts.slice(0, 24).map((p, i) => ({ label: `snap ${String(p.id).slice(1)}`, value: 1 + Math.floor(rand() * 30), id: p.id, color: i === 7 ? 'var(--vscode-charts-orange)' : undefined }));
  barChart(section(root, 'Bar chart — manifests per snapshot'), { data: bars, markerX: { value: 20, label: 'warn: 20' }, onClick: (d) => log(`bar click ${d.label}`) });
  const parts: BarDatum[] = ['event_date=2024-03-01', 'event_date=2024-03-02', 'event_date=2024-03-03/region=eu-west-1', 'event_date=2024-03-04', 'event_date=2024-03-05', '__HIVE_DEFAULT_PARTITION__'].map((label) => {
    const data = Math.floor(rand() * 80), pos = Math.floor(rand() * 20), eq = Math.floor(rand() * 8);
    return {
      label, value: data + pos + eq,
      stack: [
        { name: 'data', value: data, color: 'var(--vscode-charts-blue)' },
        { name: 'position deletes', value: pos, color: 'var(--vscode-charts-orange)' },
        { name: 'equality deletes', value: eq, color: 'var(--vscode-charts-red)' },
      ],
    };
  });
  barChart(section(root, 'Horizontal stacked bars — files per partition'), { data: parts, horizontal: true, onClick: (d) => log(`hbar click ${d.label}`) });

  // Histogram of file sizes (log2) with the target size.
  const sizes = Array.from({ length: 800 }, () => Math.floor(2 ** (10 + rand() * 19)));
  sizes.push(0, 0);
  histogram(section(root, 'Histogram — data file sizes (log2 bins), target 128 MB'), {
    values: sizes, log2: true, format: formatBytes, marker: { value: 128 * 1024 * 1024, label: 'target 128 MB' },
    onClick: (r) => log(`hist click ${formatBytes(r[0])}–${formatBytes(r[1])}`),
  });
  histogram(section(root, 'Histogram — records per file (linear)'), { values: Array.from({ length: 500 }, () => Math.floor(rand() * rand() * 1e6)), format: formatCount });

  // Heatmap: files per partition value and day.
  const rows = ['us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-2', 'sa-east-1'];
  const cols = Array.from({ length: 31 }, (_, i) => `2024-03-${String(i + 1).padStart(2, '0')}`);
  const cells = rows.flatMap((_, r) => cols.map((_, c) => ({ r, c, v: Math.floor(rand() * rand() * 400 * (r === 2 ? 2 : 1)) })));
  heatmap(section(root, 'Heatmap — files per partition', 'demo-auto'), { rows, cols, cells, onClick: (c) => log(`heat click ${rows[c.r]} ${cols[c.c]} ${c.v}`) });
}

main();
