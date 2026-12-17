// Charts: table growth over the snapshots of a branch (from summaries), manifests per snapshot, per-commit
// changes, the file size distribution and the largest partitions of the selected snapshot. Each chart sits
// in a card with a one-line explanation and a headline number.
import { formatBytes, formatCount } from '../../core/format';
import type { ManifestStat, Snapshot } from '../../shared/model';
import type { ViewDef } from '../common';
import { fmtInt, opColor, shortId } from '../common';
import { call } from '../rpc';
import { barChart, histogram, lineChart, type Handle, type Series } from '../svg/chart';
import { cardWith, el, emptyState, h, link, segmented, skeleton, statCards, toolButton } from '../ui';

interface State { x?: 'seq' | 'time'; branch?: string }

const C = { blue: 'var(--vscode-charts-blue, #3794ff)', orange: 'var(--vscode-charts-orange, #d18616)', green: 'var(--vscode-charts-green, #89d185)', red: 'var(--vscode-charts-red, #f14c4c)', purple: 'var(--vscode-charts-purple, #b180d7)', yellow: 'var(--vscode-charts-yellow, #cca700)' };

interface ChartCard { card: HTMLElement; host: HTMLElement; summary: HTMLElement; actions: HTMLElement }

/** A chart card: title, actions on the right, a headline number, a one-line explanation and the chart. */
function chartCard(title: string, explain: string, cls = ''): ChartCard {
  const host = el('div', 'chart-host ch-host');
  const summary = el('div', 'ch-summary');
  const actions = el('div', 'ch-actions');
  const card = cardWith(title, [actions], summary, el('div', 'ch-explain muted small', explain), host);
  card.classList.add('ch-card');
  if (cls) card.classList.add(...cls.split(' '));
  return { card, host, summary, actions };
}

function legendDot(color: string, label: string) {
  const s = el('span', 'ch-swatch');
  s.style.background = color;
  return h('span', 'ch-legend-item', s, label);
}

/** Headline: the value, a change chip and context. */
function headline(target: HTMLElement, value: string, delta?: { v: number; text: string; good?: boolean } | null, context?: string) {
  const chip = delta && delta.v !== 0 ? el('span', `ch-delta ${delta.v > 0 ? 'up' : 'down'}${delta.good === undefined ? '' : delta.good ? ' good' : ' bad'}`, `${delta.v > 0 ? '▲' : '▼'} ${delta.text}`) : null;
  target.replaceChildren(el('span', 'ch-value', value), chip ?? '', context ? el('span', 'ch-context muted', context) : '');
}

/** A ratio as a percentage with sensible precision. */
function share(r: number) {
  const p = r * 100;
  return p >= 10 ? `${Math.round(p)}%` : p >= 0.1 ? `${p.toFixed(1)}%` : '<0.1%';
}

function errorBox(host: HTMLElement, e: unknown, retry: () => void) {
  host.replaceChildren(h('div', 'ch-error', el('span', 'error', (e as Error).message), toolButton('Retry', 'Try again', retry)));
}

export const chartsView: ViewDef = {
  id: 'charts',
  label: 'Charts',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const root = el('div', 'view charts-view ch');
    const m = ctx.meta;
    if (!m.snapshots.length) {
      root.append(emptyState('No snapshots yet', 'Charts show how the table grows from commit to commit. This table has no snapshots.'));
      return { el: root };
    }
    const st = () => cur.viewState<State>('charts');
    const branches = m.refs.filter((r) => r.type === 'branch');
    const headOf = (name?: string) => branches.find((b) => b.name === (name ?? 'main'))?.snapshotId ?? m.refs.find((r) => r.name === 'main')?.snapshotId ?? m.currentSnapshotId;
    let branchName = branches.some((b) => b.name === st().branch) ? st().branch! : branches.some((b) => b.name === 'main') ? 'main' : branches[0]?.name;
    // A branch lineage reads better than all snapshots interleaved across branches.
    let lineage = mainLineage(m.snapshots, headOf(branchName));

    // ---- toolbar
    const title = el('h3', 'ch-title');
    const xSeg = segmented<'seq' | 'time'>([['seq', 'Sequence'], ['time', 'Commit time']], st().x ?? 'seq', (v) => { cur.saveViewState('charts', { x: v }); drawGrowth(); void drawManifests(); });
    xSeg.title = 'X axis of the growth charts';
    const branchPick = el('select', 'ch-branch');
    for (const b of branches) branchPick.append(new Option(`⑂ ${b.name}`, b.name));
    if (branchName) branchPick.value = branchName;
    branchPick.addEventListener('change', () => {
      branchName = branchPick.value;
      cur.saveViewState('charts', { branch: branchName });
      lineage = mainLineage(m.snapshots, headOf(branchName));
      pos = new Map(lineage.map((s, i) => [s.id, i + 1]));
      xSeg.querySelector<HTMLElement>('[data-v="seq"]')!.textContent = byIndex() ? 'Commit order' : 'Sequence';
      drawAll();
    });
    root.append(h('div', 'toolbar-row ch-toolbar', title,
      branches.length > 1 ? h('label', 'ch-field', el('span', 'muted small', 'Branch'), branchPick) : null,
      el('span', 'spacer'), h('label', 'ch-field', el('span', 'muted small', 'X axis'), xSeg)));

    // ---- cards
    const records = chartCard('Records', 'total-records after each commit', 'ch-single');
    const size = chartCard('Table size', 'total-files-size: bytes of live data and delete files', 'ch-single');
    const files = chartCard('Files', 'Live data files and delete files');
    const avg = chartCard('Average data file size', 'total-files-size ÷ total-data-files; low values mean many small files', 'ch-single');
    const deletes = chartCard('Deleted rows pending', 'Rows marked deleted by position and equality delete files, applied at read time');
    const manifests = chartCard('Manifests per snapshot', 'Manifest files each snapshot reads, from its manifest list');
    const commits = chartCard('Records added and removed per commit', 'From each snapshot summary; click a bar to select that snapshot', 'ch-wide');
    commits.actions.append(legendDot(C.green, 'added'), legendDot(C.red, 'removed'));
    const hist = chartCard('Data file sizes', 'Live data files of the selected snapshot in power-of-two buckets; click a bar to list them', 'ch-tall');
    const parts = chartCard('Largest partitions', 'By records in the selected snapshot; yellow bars are older specs; click to list files', 'ch-tall');
    parts.actions.append(link('All partitions →', () => cur.go('partitions')));

    const growthGrid = h('div', 'ch-grid', records.card, size.card, files.card, avg.card, deletes.card, manifests.card);
    const growthEmpty = el('div', 'ch-few');
    const snapHead = el('div', 'ch-section');
    root.append(growthEmpty, growthGrid, commits.card, snapHead, h('div', 'ch-grid two', hist.card, parts.card));

    // ---- growth charts
    // v1 tables have no sequence numbers (all 0): number the commits of the lineage instead.
    const byIndex = () => lineage.some((s, i) => i > 0 && s.sequenceNumber <= lineage[i - 1].sequenceNumber);
    let pos = new Map(lineage.map((s, i) => [s.id, i + 1]));
    const ord = (s: Snapshot) => (byIndex() ? pos.get(s.id) ?? null : s.sequenceNumber);
    const tag = (s: Snapshot) => `#${ord(s) ?? s.sequenceNumber}`;
    const xOf = (s: Snapshot) => (st().x === 'time' ? s.timestampMs : ord(s) ?? s.sequenceNumber);
    const xKind = () => (st().x === 'time' ? 'time' as const : 'number' as const);
    const val = (s: Snapshot, key: string) => (s.summary[key] === undefined ? null : Number(s.summary[key]));
    const series = (name: string, color: string, f: (s: Snapshot) => number | null): Series => ({ name, color, points: lineage.flatMap((s) => { const y = f(s); return y === null || !Number.isFinite(y) ? [] : [{ x: xOf(s), y, id: s.id }]; }) });
    const handles: Handle<any>[] = [];
    const common = () => ({ xKind: xKind(), xFormat: xKind() === 'number' ? (n: number) => (Number.isInteger(n) ? `#${n}` : '') : undefined, step: true, highlightX: cur.selected && (st().x === 'time' || pos.has(cur.selected.id)) ? xOf(cur.selected) : null, onClick: (p: { id?: string }) => { if (p.id) cur.select(p.id); } });
    const pct = (a: number, b: number) => {
      if (!a) return '';
      const r = b / a;
      if (r >= 3) return `×${r < 10 ? r.toFixed(1) : Math.round(r).toLocaleString()}`;
      const p = Math.abs((b - a) / a);
      return `${(p * 100).toFixed(p < 0.1 ? 1 : 0)}%`;
    };
    const growthHeadline = (card: ChartCard, s: Series, fmt: (n: number) => string, goodUp?: boolean) => {
      const pts = s.points;
      if (!pts.length) { headline(card.summary, '—', null, 'not in the snapshot summaries'); return; }
      const first = pts[0].y, last = pts[pts.length - 1].y;
      const d = last - first;
      headline(card.summary, fmt(last), pts.length > 1 ? { v: d, text: `${fmt(Math.abs(d))}${first ? ` · ${pct(first, last)}` : ''}`, good: goodUp === undefined ? undefined : (d > 0) === goodUp } : null, pts.length > 1 ? `since ${tag(lineage[0])}` : 'one snapshot');
    };

    const drawGrowth = () => {
      for (const hd of handles.splice(0)) hd.destroy();
      deletes.host.replaceChildren();
      const label = branchName ?? 'main';
      title.replaceChildren(el('span', '', `Growth over ${lineage.length} snapshot${lineage.length === 1 ? '' : 's'}`), branches.length > 1 ? '' : el('span', 'ch-ref', `⑂ ${label}`));
      const few = lineage.length < 2;
      growthGrid.hidden = few;
      growthEmpty.replaceChildren();
      if (few) {
        const s = lineage[lineage.length - 1];
        growthEmpty.append(cardWith('Growth', [],
          emptyState('Only one snapshot so far', 'Growth charts need at least two snapshots on this branch. Current totals:'),
          s ? statCards([['Records', val(s, 'total-records')], ['Data files', val(s, 'total-data-files')], ['Delete files', val(s, 'total-delete-files')], ['Size', val(s, 'total-files-size') === null ? null : formatBytes(val(s, 'total-files-size')!)]]) : null));
        return;
      }
      const rec = series('records', C.blue, (s) => val(s, 'total-records'));
      const sz = series('size', C.purple, (s) => val(s, 'total-files-size'));
      const df = series('data files', C.green, (s) => val(s, 'total-data-files'));
      const dl = series('delete files', C.orange, (s) => val(s, 'total-delete-files') ?? (val(s, 'total-data-files') !== null ? 0 : null));
      const av = series('avg file size', C.yellow, (s) => { const n = val(s, 'total-data-files'), b = val(s, 'total-files-size'); return n && b !== null ? b / n : null; });
      const pos = series('position deletes', C.orange, (s) => val(s, 'total-position-deletes'));
      const eq = series('equality deletes', C.red, (s) => val(s, 'total-equality-deletes'));
      growthHeadline(records, rec, formatCount);
      growthHeadline(size, sz, formatBytes);
      growthHeadline(files, df, formatCount);
      const lastDel = dl.points[dl.points.length - 1]?.y ?? 0;
      if (lastDel) files.summary.append(el('span', 'ch-context muted', `· ${formatCount(lastDel)} delete files`));
      const target = Number(m.properties['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);
      const lastAvg = av.points[av.points.length - 1]?.y;
      headline(avg.summary, lastAvg === undefined ? '—' : formatBytes(lastAvg), null, lastAvg === undefined ? undefined : `${share(lastAvg / target)} of the ${formatBytes(target)} target`);
      avg.summary.classList.toggle('warn', lastAvg !== undefined && lastAvg < target / 4);
      const lastPos = pos.points[pos.points.length - 1]?.y ?? 0, lastEq = eq.points[eq.points.length - 1]?.y ?? 0;
      const anyDeletes = [...pos.points, ...eq.points].some((p) => p.y > 0);
      headline(deletes.summary, formatCount(lastPos + lastEq), null, anyDeletes ? `${formatCount(lastPos)} position · ${formatCount(lastEq)} equality` : 'copy-on-write history: no delete files');
      handles.push(
        lineChart(records.host, { ...common(), series: [rec], area: true, yFormat: formatCount }),
        lineChart(size.host, { ...common(), series: [sz], area: true, yFormat: formatBytes }),
        lineChart(files.host, { ...common(), series: [df, dl], yFormat: formatCount }),
        lineChart(avg.host, { ...common(), series: [av], area: true, yFormat: formatBytes }),
      );
      if (anyDeletes) handles.push(lineChart(deletes.host, { ...common(), series: [pos, eq], yFormat: formatCount }));
      else deletes.host.replaceChildren(h('div', 'ch-none', el('span', 'ch-none-ico', '✓'), el('span', 'muted', 'No row-level deletes on this branch')));
    };

    // ---- manifests (reads every manifest list)
    let manifestHandle: Handle<any> | null = null;
    let stats: Promise<ManifestStat[]> | null = null;
    const drawManifests = async () => {
      if (lineage.length < 2) return;
      manifestHandle?.destroy(); manifestHandle = null;
      if (!stats) { manifests.host.replaceChildren(skeleton(5)); headline(manifests.summary, '…', null, 'reading manifest lists'); }
      stats ??= call('manifestStats', { file: cur.file });
      try {
        const ms = new Map((await stats).map((x) => [x.snapshotId, x]));
        (manifestHandle as Handle<any> | null)?.destroy();
        manifests.host.replaceChildren();
        const ok = lineage.filter((s) => ms.get(s.id) && !ms.get(s.id)!.missing);
        const pts = (k: 'dataManifests' | 'deleteManifests') => ok.map((s) => ({ x: xOf(s), y: ms.get(s.id)![k], id: s.id }));
        const last = ok.length ? ms.get(ok[ok.length - 1].id)! : null;
        const missing = lineage.length - ok.length;
        headline(manifests.summary, last ? fmtInt(last.dataManifests + last.deleteManifests) : '—', null,
          last ? `${formatBytes(last.manifestBytes)} of manifests${missing ? ` · ${missing} manifest list${missing === 1 ? '' : 's'} missing` : ''}` : 'no manifest lists in the folder');
        manifestHandle = lineChart(manifests.host, { ...common(), series: [{ name: 'data manifests', color: C.blue, points: pts('dataManifests') }, { name: 'delete manifests', color: C.orange, points: pts('deleteManifests') }], yFormat: formatCount });
      } catch (e) {
        stats = null;
        headline(manifests.summary, '—');
        errorBox(manifests.host, e, () => void drawManifests());
      }
    };

    // ---- commits
    let commitHandle: Handle<any> | null = null;
    const drawCommits = () => {
      commitHandle?.destroy(); commitHandle = null;
      const added = lineage.reduce((s, x) => s + Number(x.summary['added-records'] ?? 0), 0);
      const removed = lineage.reduce((s, x) => s + Number(x.summary['deleted-records'] ?? 0), 0);
      commits.summary.replaceChildren(el('span', 'ch-value', fmtInt(lineage.length)), el('span', 'ch-context muted', `commit${lineage.length === 1 ? '' : 's'}`),
        added ? el('span', 'ch-delta up good', `+${formatCount(added)}`) : '', removed ? el('span', 'ch-delta down bad', `−${formatCount(removed)}`) : '', el('span', 'ch-context muted', added || removed ? 'records' : 'no records added or removed'));
      commitHandle = barChart(commits.host, {
        data: lineage.map((s) => ({
          label: tag(s), value: 0, id: s.id, title: `${tag(s)} ${s.operation} · ${shortId(s.id)}`,
          stack: [{ value: Number(s.summary['added-records'] ?? 0), color: opColor('append'), name: 'added records' }, { value: Number(s.summary['deleted-records'] ?? 0), color: opColor('delete'), name: 'removed records' }],
        })),
        yFormat: formatCount,
        onClick: (d) => { if (d.id) cur.select(d.id); },
      });
    };

    // ---- selected snapshot: file sizes and partitions
    let histHandle: Handle<any> | null = null, partHandle: Handle<any> | null = null;
    let shownFor = '';
    const drawSnapshot = async (force = false) => {
      const sid = cur.selected?.id ?? m.currentSnapshotId;
      if (!sid || (sid === shownFor && !force)) return;
      shownFor = sid;
      const snap = m.snapshots.find((s) => s.id === sid);
      snapHead.replaceChildren(el('span', 'ch-section-title', 'Selected snapshot'),
        link(shortId(sid), () => cur.go('snapshots'), sid),
        snap ? el('span', 'muted', `#${snap.sequenceNumber} · ${snap.operation}${sid === m.currentSnapshotId ? ' · current' : ''}`) : '',
        el('span', 'muted small ch-section-hint', 'select another snapshot by clicking a point or bar above'));
      histHandle?.destroy(); partHandle?.destroy(); histHandle = partHandle = null;
      hist.host.replaceChildren(skeleton(6)); parts.host.replaceChildren(skeleton(6));
      headline(hist.summary, '…'); headline(parts.summary, '…');
      try {
        const [sz, ps] = await Promise.all([call('sizes', { file: cur.file, snapshotId: sid }), call('partitions', { file: cur.file, snapshotId: sid })]);
        if (shownFor !== sid) return;
        hist.host.replaceChildren(); parts.host.replaceChildren();
        const target = Number(m.properties['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);
        if (!sz.sizes.length) { headline(hist.summary, '0', null, 'data files'); hist.host.append(emptyState('No data files', 'This snapshot has no live data files.')); }
        else {
          const sorted = [...sz.sizes].sort((a, b) => a - b);
          const median = sorted[Math.floor(sorted.length / 2)];
          const small = sorted.filter((v) => v < target / 4).length / sorted.length;
          headline(hist.summary, formatBytes(median), null, `median of ${fmtInt(sz.total)} files${sz.total > sz.sizes.length ? ` (sampled ${fmtInt(sz.sizes.length)})` : ''} · ${Math.round(small * 100)}% under ${formatBytes(target / 4)}`);
          hist.summary.classList.toggle('warn', small > 0.5);
          histHandle = histogram(hist.host, {
            values: sz.sizes, log2: true, format: formatBytes, color: C.blue,
            marker: { value: target, label: `target ${formatBytes(target)}` },
            onClick: (range) => { cur.saveViewState('files', { sizeRange: range, status: 'live', content: 'data', partition: null }); cur.go('files'); },
          });
        }
        const withData = ps.filter((p) => p.files > 0);
        const top = [...withData].sort((a, b) => b.records - a.records).slice(0, 12);
        const total = withData.reduce((s, p) => s + p.records, 0);
        if (!top.length) { headline(parts.summary, '0', null, 'partitions'); parts.host.append(emptyState('No data files', 'This snapshot has no live data files.')); }
        else if (withData.length === 1 && !withData[0].partition) { headline(parts.summary, '1', null, 'unpartitioned'); parts.host.append(emptyState('Unpartitioned', 'Every data file is in one partition.')); }
        else {
          const topShare = total ? top[0].records / total : 0;
          headline(parts.summary, fmtInt(withData.length), null, `partitions · largest holds ${share(topShare)} of records`);
          parts.summary.classList.toggle('warn', withData.length > 1 && topShare > 4 / withData.length);
          partHandle = barChart(parts.host, {
            horizontal: true, yFormat: formatCount,
            data: top.map((p) => ({ label: p.partition || '(unpartitioned)', value: p.records, id: p.partition, color: p.specId === m.defaultSpecId ? C.blue : C.yellow, title: `${p.partition || '(unpartitioned)'} · spec #${p.specId} · ${p.files} files · ${formatBytes(p.bytes)}${p.deleteFiles ? ` · ${p.deleteFiles} delete files` : ''}` })),
            onClick: (d) => { cur.saveViewState('files', { partition: d.id ?? '', status: 'live', sizeRange: null }); cur.go('files'); },
          });
        }
      } catch (e) {
        if (shownFor !== sid) return;
        headline(hist.summary, '—'); headline(parts.summary, '—');
        errorBox(hist.host, e, () => void drawSnapshot(true));
        parts.host.replaceChildren();
      }
    };

    if (byIndex()) xSeg.querySelector<HTMLElement>('[data-v="seq"]')!.textContent = 'Commit order';
    const drawAll = () => { drawGrowth(); drawCommits(); void drawManifests(); };
    drawAll();
    void drawSnapshot();
    return {
      el: root,
      update: (c) => {
        cur = c;
        const hx = c.selected && (st().x === 'time' || pos.has(c.selected.id)) ? xOf(c.selected) : null;
        for (const hd of handles) hd.update({ highlightX: hx });
        manifestHandle?.update({ highlightX: hx });
        void drawSnapshot();
      },
      dispose: () => { for (const hd of [...handles, manifestHandle, commitHandle, histHandle, partHandle]) hd?.destroy(); },
    };
  },
};

/** Ancestors of `head`, oldest first. Falls back to all snapshots when there is no head. */
export function mainLineage(snapshots: Snapshot[], head: string | null): Snapshot[] {
  if (!head) return snapshots;
  const byId = new Map(snapshots.map((s) => [s.id, s]));
  const out: Snapshot[] = [];
  for (let s = byId.get(head); s; s = s.parentId ? byId.get(s.parentId) : undefined) out.push(s);
  return out.reverse();
}
