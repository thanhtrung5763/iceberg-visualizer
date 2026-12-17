// Charts: table growth over snapshots (from summaries), manifests per snapshot, per-commit changes,
// file size distribution and the largest partitions of the selected snapshot.
import { formatBytes, formatCount } from '../../core/format';
import type { Snapshot } from '../../shared/model';
import type { ViewDef } from '../common';
import { opColor, shortId } from '../common';
import { call } from '../rpc';
import { barChart, histogram, lineChart, type Handle, type Series } from '../svg/chart';
import { el, h } from '../ui';

interface State { x?: 'seq' | 'time' }

const C = { blue: 'var(--vscode-charts-blue, #3794ff)', orange: 'var(--vscode-charts-orange, #d18616)', green: 'var(--vscode-charts-green, #89d185)', red: 'var(--vscode-charts-red, #f14c4c)', purple: 'var(--vscode-charts-purple, #b180d7)', yellow: 'var(--vscode-charts-yellow, #cca700)' };

export const chartsView: ViewDef = {
  id: 'charts',
  label: 'Charts',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const root = el('div', 'view charts-view');
    const m = ctx.meta;
    if (!m.snapshots.length) { root.append(el('div', 'empty', 'This table has no snapshots yet.')); return { el: root }; }
    const st = () => cur.viewState<State>('charts');
    const xBtn = el('button', '', '');
    const panel = (title: string, note?: string) => {
      const host = el('div', 'chart-host');
      const p = h('div', 'chart-panel', h('div', 'chart-title', el('span', '', title), note ? el('span', 'muted small', note) : null), host);
      return { p, host };
    };
    // Main-branch lineage reads better than all snapshots interleaved across branches.
    const lineage = mainLineage(m.snapshots, m.refs.find((r) => r.name === 'main')?.snapshotId ?? m.currentSnapshotId);
    const records = panel('Records', 'total-records, main branch');
    const files = panel('Files', 'data and delete files');
    const size = panel('Table size', 'total-files-size');
    const manifests = panel('Manifests per snapshot', 'reads each manifest list');
    const commits = panel('Records added and removed per commit');
    const hist = panel('Data file sizes', 'selected snapshot · click a bar to list those files');
    const parts = panel('Largest partitions by records', 'selected snapshot · click to list files');
    root.append(
      h('div', 'toolbar-row', el('h3', '', `Growth over ${lineage.length} snapshot${lineage.length === 1 ? '' : 's'} of main`), el('span', 'spacer'), xBtn),
      h('div', 'chart-grid', records.p, files.p, size.p, manifests.p),
      commits.p,
      h('div', 'chart-grid two', hist.p, parts.p),
    );

    const xOf = (s: Snapshot) => (st().x === 'time' ? s.timestampMs : s.sequenceNumber);
    const xKind = () => (st().x === 'time' ? 'time' as const : 'number' as const);
    const xFormat = (n: number) => `#${n}`;
    const series = (name: string, key: string, color: string): Series => ({ name, color, points: lineage.filter((s) => s.summary[key] !== undefined).map((s) => ({ x: xOf(s), y: Number(s.summary[key]), id: s.id })) });
    const select = (id?: string) => { if (id) cur.select(id); };
    const handles: Handle<any>[] = [];
    const common = () => ({ xKind: xKind(), xFormat: xKind() === 'number' ? xFormat : undefined, step: true, highlightX: cur.selected ? xOf(cur.selected) : null, onClick: (p: { id?: string }) => select(p.id) });
    const drawGrowth = () => {
      for (const hd of handles.splice(0)) hd.destroy();
      handles.push(
        lineChart(records.host, { ...common(), series: [series('records', 'total-records', C.blue)], area: true, yFormat: formatCount }),
        lineChart(files.host, { ...common(), series: [series('data files', 'total-data-files', C.green), series('delete files', 'total-delete-files', C.orange)], yFormat: formatCount }),
        lineChart(size.host, { ...common(), series: [series('size', 'total-files-size', C.purple)], area: true, yFormat: formatBytes }),
      );
      xBtn.textContent = st().x === 'time' ? 'X axis: commit time' : 'X axis: sequence number';
    };
    xBtn.addEventListener('click', () => { cur.saveViewState('charts', { x: st().x === 'time' ? 'seq' : 'time' }); drawGrowth(); void drawManifests(); });

    let manifestHandle: Handle<any> | null = null;
    manifests.host.append(el('div', 'muted chart-loading', 'Reading manifest lists…'));
    const stats = call('manifestStats', { file: ctx.file });
    const drawManifests = async () => {
      try {
        const ms = new Map((await stats).map((x) => [x.snapshotId, x]));
        manifestHandle?.destroy();
        manifests.host.replaceChildren();
        const pts = (k: 'dataManifests' | 'deleteManifests') => lineage.filter((s) => ms.get(s.id) && !ms.get(s.id)!.missing).map((s) => ({ x: xOf(s), y: ms.get(s.id)![k], id: s.id }));
        manifestHandle = lineChart(manifests.host, { ...common(), series: [{ name: 'data manifests', color: C.blue, points: pts('dataManifests') }, { name: 'delete manifests', color: C.orange, points: pts('deleteManifests') }], yFormat: formatCount });
      } catch (e) { manifests.host.replaceChildren(el('div', 'error', (e as Error).message)); }
    };

    const commitHandle = barChart(commits.host, {
      data: lineage.map((s) => ({
        label: `#${s.sequenceNumber}`, value: 0, id: s.id, title: `${s.operation} · ${shortId(s.id)}`,
        stack: [{ value: Number(s.summary['added-records'] ?? 0), color: opColor('append'), name: 'added records' }, { value: Number(s.summary['deleted-records'] ?? 0), color: opColor('delete'), name: 'removed records' }],
      })),
      yFormat: formatCount,
      onClick: (d) => select(d.id),
    });

    let histHandle: Handle<any> | null = null, partHandle: Handle<any> | null = null;
    let shownFor = '';
    const drawSnapshot = async () => {
      const sid = cur.selected?.id ?? m.currentSnapshotId;
      if (!sid || sid === shownFor) return;
      shownFor = sid;
      hist.host.replaceChildren(el('div', 'muted chart-loading', 'Reading manifests…'));
      parts.host.replaceChildren(el('div', 'muted chart-loading', 'Reading manifests…'));
      try {
        const [sz, ps] = await Promise.all([call('sizes', { file: cur.file, snapshotId: sid }), call('partitions', { file: cur.file, snapshotId: sid })]);
        if (shownFor !== sid) return;
        histHandle?.destroy(); partHandle?.destroy();
        hist.host.replaceChildren(); parts.host.replaceChildren();
        const target = Number(m.properties['write.target-file-size-bytes'] ?? 512 * 1024 * 1024);
        if (!sz.sizes.length) hist.host.append(el('div', 'muted chart-loading', 'No data files.'));
        else histHandle = histogram(hist.host, {
          values: sz.sizes, log2: true, format: formatBytes, color: C.blue,
          marker: { value: target, label: `target ${formatBytes(target)}` },
          onClick: (range) => { cur.saveViewState('files', { sizeRange: range, status: 'live', content: 'data' }); cur.go('files'); },
        });
        const top = ps.filter((p) => p.files > 0).slice(0, 30);
        if (!top.length) parts.host.append(el('div', 'muted chart-loading', 'No data files.'));
        else parts.host.style.height = `${Math.max(240, top.length * 20 + 50)}px`;
        if (top.length) partHandle = barChart(parts.host, {
          horizontal: true, yFormat: formatCount,
          data: top.map((p) => ({ label: p.partition || '(unpartitioned)', value: p.records, id: p.partition, color: p.specId === m.defaultSpecId ? C.blue : C.yellow, title: `${p.partition || '(unpartitioned)'} · spec #${p.specId} · ${p.files} files · ${formatBytes(p.bytes)}${p.deleteFiles ? ` · ${p.deleteFiles} delete files` : ''}` })),
          onClick: (d) => { cur.saveViewState('files', { partition: d.id ?? '', status: 'live' }); cur.go('files'); },
        });
        if (sz.total > sz.sizes.length) hist.p.querySelector('.chart-title .muted')!.textContent = `sampled ${sz.sizes.length.toLocaleString()} of ${sz.total.toLocaleString()} files`;
      } catch (e) {
        hist.host.replaceChildren(el('div', 'error', (e as Error).message));
        parts.host.replaceChildren();
      }
    };

    drawGrowth();
    void drawManifests();
    void drawSnapshot();
    return {
      el: root,
      update: (c) => {
        cur = c;
        const hx = c.selected ? xOf(c.selected) : null;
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
