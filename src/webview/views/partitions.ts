// Partitions: specs and sort orders with resolved source columns, and the data layout of a snapshot:
// a heatmap over the first two partition fields (or bars) and a sortable table of every partition.
import { formatBytes, formatCount } from '../../core/format';
import { fieldIndex } from '../../core/metadata';
import type { PartitionField, PartitionStat, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { fmtInt, shortId } from '../common';
import { call } from '../rpc';
import { barChart, heatmap, type Handle } from '../svg/chart';
import { badge, cardWith, contextMenu, el, emptyState, h, kindIcon, link, searchBox, segmented, skeleton, toolButton } from '../ui';

type Metric = 'records' | 'files' | 'bytes' | 'deletes';
type SortCol = 'partition' | 'spec' | 'files' | 'records' | 'bytes' | 'deletes';
interface State { metric?: Metric; sort?: { col: SortCol; dir: 'asc' | 'desc' }; text?: string; chart?: 'auto' | 'bars' }

const METRICS: [Metric, string][] = [['records', 'Records'], ['files', 'Files'], ['bytes', 'Size'], ['deletes', 'Delete files']];
const metricOf = (p: PartitionStat, m: Metric) => (m === 'records' ? p.records : m === 'files' ? p.files : m === 'bytes' ? p.bytes : p.deleteFiles);
const metricFmt = (m: Metric) => (m === 'bytes' ? formatBytes : formatCount);
const BLUE = 'var(--vscode-charts-blue, #3794ff)', YELLOW = 'var(--vscode-charts-yellow, #cca700)';
const PAGE = 200;

export const partitionsView: ViewDef = {
  id: 'partitions',
  label: 'Partitions',
  key: (ctx) => ctx.file,
  create(ctx) {
    let cur = ctx;
    const st = () => cur.viewState<State>('partitions');
    const save = (p: Partial<State>) => cur.saveViewState('partitions', p);
    const m = ctx.meta;
    const root = el('div', 'view partitions-view pt');

    let stats: PartitionStat[] | null = null;
    let chart: Handle<any> | null = null;
    let limit = PAGE;
    let token = 0;
    let shown = '';

    // ---- toolbar
    const snapPick = el('select', 'pt-snap');
    snapPick.title = 'Snapshot whose data layout is shown (selects it in every view)';
    snapPick.addEventListener('change', () => cur.select(snapPick.value));
    const fillSnaps = () => {
      snapPick.replaceChildren(...[...cur.meta.snapshots].reverse().map((s) => new Option(`${shortId(s.id)} · #${s.sequenceNumber} ${s.operation}${s.id === cur.meta.currentSnapshotId ? ' (current)' : ''}`, s.id)));
      snapPick.value = snapId() ?? '';
    };
    const metric = segmented(METRICS, st().metric ?? 'records', (v) => {
      // Sorting by a metric follows the metric; sorting by name or spec stays.
      const s = st().sort;
      save({ metric: v, sort: !s || !['partition', 'spec'].includes(s.col) ? { col: v, dir: 'desc' } : s });
      drawChart(); drawTable();
    });
    metric.title = 'Metric for the chart and the share column';
    const search = searchBox('Filter partitions', st().text ?? '');
    let debounce: ReturnType<typeof setTimeout> | undefined;
    search.input.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => { save({ text: search.input.value }); limit = PAGE; drawTable(); drawChart(); }, 120); });
    const listAll = toolButton('≡ List files', 'List the live files of this snapshot', () => toFiles(null));
    const toolbar = h('div', 'toolbar-row pt-toolbar', search.wrap, search.count,
      m.snapshots.length ? h('label', 'pt-field', el('span', 'muted small', 'Snapshot'), snapPick) : null,
      h('label', 'pt-field', el('span', 'muted small', 'Metric'), metric), el('span', 'spacer'), m.snapshots.length ? listAll : null);
    const statsHost = el('div', 'pt-stats-host');

    // ---- layout cards
    const chartHost = el('div', 'chart-host pt-chart');
    const chartNote = el('div', 'muted small pt-note');
    const chartLegend = el('div', 'pt-legend');
    const chartTitle = el('span');
    const chartCard = cardWith('Data layout', [chartLegend], chartNote, chartHost);
    chartCard.querySelector('h3')!.replaceChildren(chartTitle);
    const tableBody = el('div', 'pt-tbody');
    const tableHead = el('div', 'pt-row pt-head');
    const tableFoot = el('div', 'pt-foot');
    const tableCount = el('span', 'muted small');
    const tableEl = h('div', 'pt-table', tableHead, tableBody);
    const tableCard = cardWith('Partitions', [tableCount], tableEl, tableFoot);
    tableCard.classList.add('pt-table-card');

    root.append(toolbar, statsHost, h('div', 'pt-defs', specsCard(cur, () => stats), sortCard(cur)));
    if (m.snapshots.length) root.append(h('div', 'pt-layout', chartCard, tableCard));
    else root.append(emptyState('No snapshots yet', 'The data layout appears once the table has a snapshot with data files.'));
    // `/` focuses the filter.
    root.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) { e.preventDefault(); search.input.focus(); search.input.select(); }
    });

    const snapId = () => cur.selected?.id ?? cur.meta.currentSnapshotId;
    const toFiles = (partition: string | null, text?: string, content: 'all' | 'deletes' = 'all') => {
      cur.saveViewState('files', { partition, status: 'live', content, sizeRange: null, manifest: null, text: text ?? '' });
      cur.go('files');
    };

    const filtered = () => {
      const q = (st().text ?? '').trim().toLowerCase();
      return (stats ?? []).filter((p) => !q || (p.partition || '(unpartitioned)').toLowerCase().includes(q));
    };

    const load = async () => {
      const sid = snapId();
      if (!sid) return;
      const t = ++token;
      stats = null;
      chart?.destroy(); chart = null;
      chartHost.replaceChildren(skeleton(6));
      chartNote.textContent = 'Reading manifests…';
      tableBody.replaceChildren(skeleton(8));
      tableFoot.replaceChildren();
      statsHost.replaceChildren(statsRow(cur, null));
      try {
        const res = (await call('partitions', { file: cur.file, snapshotId: sid })).filter((p) => p.files > 0 || p.deleteFiles > 0);
        if (t !== token) return;
        stats = res;
        statsHost.replaceChildren(statsRow(cur, res));
        root.querySelector('.pt-defs')?.replaceWith(h('div', 'pt-defs', specsCard(cur, () => stats), sortCard(cur)));
        drawChart();
        drawTable();
      } catch (e) {
        if (t !== token) return;
        const retry = toolButton('Retry', 'Read the manifests again', () => void load());
        const err = h('div', 'pt-error', el('span', 'error', `Could not read the manifests: ${(e as Error).message}`), retry);
        chartHost.replaceChildren(err);
        chartNote.textContent = '';
        tableBody.replaceChildren(err.cloneNode(true));
        tableBody.querySelector('button')?.addEventListener('click', () => void load());
        statsHost.replaceChildren();
      }
    };

    // ---- chart
    const drawChart = () => {
      chart?.destroy(); chart = null;
      chartHost.replaceChildren();
      chartLegend.replaceChildren();
      chartHost.style.height = '';
      if (!stats) return;
      const met = st().metric ?? 'records';
      const fmt = metricFmt(met);
      const label = METRICS.find(([k]) => k === met)![1].toLowerCase();
      const meta = cur.meta;
      const spec = meta.specs.find((s) => s.specId === meta.defaultSpecId);
      const fields = spec?.fields.filter((f) => f.transform !== 'void') ?? [];
      if (!stats.length) { chartTitle.textContent = 'Data layout'; chartNote.textContent = ''; chartHost.append(emptyState('No data files', 'This snapshot has no live data files.')); return; }
      if (!fields.length && stats.every((p) => !p.partition)) {
        chartTitle.textContent = 'Data layout';
        chartNote.textContent = '';
        chartHost.append(emptyState('Unpartitioned', `All ${fmtInt(stats.reduce((s, p) => s + p.files, 0))} data files are in a single partition. Add a partition spec to prune reads by value.`));
        return;
      }
      const inSpec = stats.filter((p) => p.specId === meta.defaultSpecId);
      const older = stats.length - inSpec.length;
      if (fields.length >= 2 && inSpec.length > 1 && st().chart !== 'bars') {
        // Rows: values of the first field; columns: values of the second (other fields are summed).
        const [f1, f2] = [fields[0].name, fields[1].name];
        const cells = new Map<string, { v: number; files: number; records: number; bytes: number; parts: string[] }>();
        const rows = new Set<string>(), cols = new Set<string>();
        for (const p of inSpec) {
          const kv = splitPartition(p.partition);
          const r = kv[f1] ?? 'null', c = kv[f2] ?? 'null';
          rows.add(r); cols.add(c);
          const k = `${r}\u0000${c}`;
          const cell = cells.get(k) ?? { v: 0, files: 0, records: 0, bytes: 0, parts: [] };
          cell.v += metricOf(p, met); cell.files += p.files; cell.records += p.records; cell.bytes += p.bytes; cell.parts.push(p.partition);
          cells.set(k, cell);
        }
        const byNum = (x: string, y: string) => (Number(x) - Number(y)) || x.localeCompare(y);
        const R = [...rows].sort(byNum), Cs = [...cols].sort(byNum);
        chartTitle.textContent = `${capital(label)} by ${f1} × ${f2}`;
        chartNote.textContent = `Rows: ${f1}, columns: ${f2}${fields.length > 2 ? `; ${fields.slice(2).map((f) => f.name).join(', ')} summed` : ''}. Spec #${spec!.specId} only${older ? ` (${older} partition${older === 1 ? '' : 's'} of older specs not shown)` : ''}. Click a cell to list its files.`;
        chartLegend.append(toolButton('Bars', 'Show every partition as a bar instead', () => { save({ chart: 'bars' }); drawChart(); }));
        const list: { r: number; c: number; v: number; title: string }[] = [];
        for (const [k, cell] of cells) {
          const [r, c] = k.split('\u0000');
          list.push({ r: R.indexOf(r), c: Cs.indexOf(c), v: cell.v, title: `${f1}=${r}, ${f2}=${c}\n${cell.records.toLocaleString()} records · ${cell.files} files · ${formatBytes(cell.bytes)}${cell.parts.length > 1 ? ` · ${cell.parts.length} partitions` : ''}` });
        }
        chart = heatmap(chartHost, { rows: R, cols: Cs, cells: list, format: fmt, onClick: (cell) => {
          const hit = cells.get(`${R[cell.r]}\u0000${Cs[cell.c]}`);
          if (hit?.parts.length === 1) toFiles(hit.parts[0]); else toFiles(null, `${f1}=${R[cell.r]}`);
        } });
        return;
      }
      const data = [...filtered()].sort((a, b) => metricOf(b, met) - metricOf(a, met)).slice(0, 30);
      chartTitle.textContent = `Largest partitions by ${label}`;
      chartNote.textContent = `${data.length < filtered().length ? `Top ${data.length} of ${fmtInt(filtered().length)}` : `${fmtInt(data.length)}`} partition${data.length === 1 ? '' : 's'}. Click a bar to list its files.`;
      if (older) chartLegend.append(legendItem(BLUE, `spec #${meta.defaultSpecId}`), legendItem(YELLOW, 'older specs'));
      if (fields.length >= 2 && inSpec.length > 1) chartLegend.append(toolButton('Heatmap', 'Show the heatmap of the first two fields', () => { save({ chart: 'auto' }); drawChart(); }));
      if (!data.length) { chartHost.append(emptyState('No match', 'No partition matches the filter.')); return; }
      chartHost.style.height = `${Math.max(150, data.length * 26 + 50)}px`;
      chart = barChart(chartHost, {
        horizontal: true, yFormat: fmt,
        data: data.map((p) => ({ label: p.partition || '(unpartitioned)', value: metricOf(p, met), id: p.partition, color: p.specId === meta.defaultSpecId ? BLUE : YELLOW, title: `${p.partition || '(unpartitioned)'}\nspec #${p.specId} · ${p.records.toLocaleString()} records · ${p.files} files · ${formatBytes(p.bytes)}${p.deleteFiles ? ` · ${p.deleteFiles} delete files` : ''}` })),
        onClick: (d) => toFiles(d.id ?? ''),
      });
    };

    // ---- table
    const COLS: [SortCol, string, boolean][] = [['partition', 'Partition', false], ['spec', 'Spec', true], ['files', 'Files', true], ['records', 'Records', true], ['bytes', 'Size', true], ['deletes', 'Deletes', true]];
    const drawHead = () => {
      const s = st().sort ?? { col: 'records', dir: 'desc' };
      tableHead.replaceChildren(...COLS.map(([k, label, num]) => {
        const b = el('button', `pt-th${num ? ' num' : ''}${s.col === k ? ' on' : ''}`, label);
        if (s.col === k) b.append(el('span', 'pt-sort', s.dir === 'asc' ? '▲' : '▼'));
        b.title = `Sort by ${label.toLowerCase()}`;
        b.addEventListener('click', () => {
          const next = s.col === k ? { col: k, dir: s.dir === 'asc' ? 'desc' as const : 'asc' as const } : { col: k, dir: k === 'partition' || k === 'spec' ? 'asc' as const : 'desc' as const };
          save({ sort: next });
          drawTable();
        });
        return b;
      }), el('span', 'pt-th num', 'Share'));
    };
    const drawTable = () => {
      drawHead();
      if (!stats) return;
      const met = st().metric ?? 'records';
      const s = st().sort ?? { col: 'records', dir: 'desc' };
      const list = filtered();
      search.setCount((st().text ?? '').trim() ? list.length : null, 'partition');
      const val = (p: PartitionStat): number | string => s.col === 'partition' ? p.partition : s.col === 'spec' ? p.specId : s.col === 'files' ? p.files : s.col === 'records' ? p.records : s.col === 'bytes' ? p.bytes : p.deleteFiles;
      const sorted = [...list].sort((a, b) => {
        const x = val(a), y = val(b);
        const c = typeof x === 'string' ? x.localeCompare(String(y), undefined, { numeric: true }) : x - (y as number);
        return s.dir === 'asc' ? c : -c;
      });
      const total = (stats ?? []).reduce((acc, p) => acc + metricOf(p, met), 0) || 1;
      const max = Math.max(1, ...list.map((p) => metricOf(p, met)));
      tableEl.classList.toggle('no-deletes', !(stats ?? []).some((p) => p.deleteFiles > 0));
      tableCount.textContent = `${fmtInt(list.length)} with data`;
      if (!sorted.length) {
        tableBody.replaceChildren(el('div', 'muted small pt-pad', stats.length ? 'No partition matches the filter.' : 'No data files in this snapshot.'));
        tableFoot.replaceChildren();
        return;
      }
      const meta = cur.meta;
      const q = (st().text ?? '').trim().toLowerCase();
      tableBody.replaceChildren(...sorted.slice(0, limit).map((p) => {
        const v = metricOf(p, met);
        const share = el('span', 'pt-share');
        share.style.setProperty('--f', String(v / max));
        share.append(el('span', 'pt-share-v', `${((v / total) * 100).toFixed(v / total < 0.1 ? 1 : 0)}%`));
        const listBtn = el('button', 'tact', '≡');
        listBtn.title = 'List files';
        listBtn.addEventListener('click', (e) => { e.stopPropagation(); toFiles(p.partition); });
        const copyBtn = el('button', 'tact', '⎘');
        copyBtn.title = 'Copy partition';
        copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copy(cur, p.partition); });
        const row = h('div', `pt-row${p.specId !== meta.defaultSpecId ? ' older' : ''}`,
          h('span', 'pt-part', ...partitionChips(p.partition, q)),
          h('span', 'num', p.specId === meta.defaultSpecId ? el('span', 'muted', `#${p.specId}`) : badge(`#${p.specId}`, 'warn')),
          el('span', 'num', fmtInt(p.files)),
          el('span', 'num', fmtInt(p.records)),
          el('span', 'num', formatBytes(p.bytes)),
          el('span', `num${p.deleteFiles ? ' pt-del' : ' muted'}`, p.deleteFiles ? fmtInt(p.deleteFiles) : '—'),
          share,
          h('span', 'tacts', listBtn, copyBtn));
        row.tabIndex = 0;
        row.title = `${p.partition || '(unpartitioned)'}\nClick to list its files`;
        row.addEventListener('click', () => toFiles(p.partition));
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') toFiles(p.partition);
          else if (e.key === 'ArrowDown') { e.preventDefault(); (row.nextElementSibling as HTMLElement | null)?.focus(); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); (row.previousElementSibling as HTMLElement | null)?.focus(); }
        });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: 'List files', action: () => toFiles(p.partition) },
            { label: 'List delete files', action: () => toFiles(p.partition, '', 'deletes'), disabled: !p.deleteFiles },
            '-',
            { label: 'Copy partition', action: () => copy(cur, p.partition) },
            { label: 'Copy as SQL filter', action: () => copy(cur, sqlFilter(p.partition), 'Filter copied'), disabled: !p.partition },
          ]);
        });
        return row;
      }));
      tableFoot.replaceChildren();
      if (sorted.length > limit) tableFoot.append(link(`Show ${Math.min(PAGE, sorted.length - limit)} more (${fmtInt(sorted.length - limit)} hidden)`, () => { limit += PAGE; drawTable(); }));
    };

    const update = (c: Ctx) => {
      cur = c;
      fillSnaps();
      metric.set(st().metric ?? 'records');
      const key = `${snapId()}`;
      if (key !== shown) { shown = key; limit = PAGE; void load(); }
    };
    drawHead();
    update(ctx);
    return { el: root, update, dispose: () => chart?.destroy() };
  },
};

/** Name of a field id, looked up in the current schema first, then older ones (dropped columns). */
export function sourceNamer(m: TableMetadata) {
  const schemas = [m.schemas.find((s) => s.schemaId === m.currentSchemaId), ...[...m.schemas].reverse()].filter((s) => s !== undefined);
  const idx = schemas.map(fieldIndex);
  return (id: number) => {
    for (let i = 0; i < idx.length; i++) {
      const e = idx[i].get(id);
      if (e) return { name: e.path, type: typeof e.field.type === 'string' ? e.field.type : e.field.type.type, dropped: i > 0 && !idx[0].has(id) };
    }
    return { name: `#${id}`, type: '?', dropped: true };
  };
}

// ---- helpers ----------------------------------------------------------------------------------------

function copy(ctx: Ctx, text: string, what = 'Copied') {
  void navigator.clipboard.writeText(text).then(() => ctx.toast(what), () => ctx.toast('Could not copy to the clipboard', true));
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function splitPartition(p: string): Record<string, string> {
  if (!p) return {};
  return Object.fromEntries(p.split(', ').map((kv) => { const i = kv.indexOf('='); return i < 0 ? [kv, ''] : [kv.slice(0, i), kv.slice(i + 1)]; }));
}

function sqlFilter(p: string) {
  return Object.entries(splitPartition(p)).map(([k, v]) => (v === 'null' ? `${k} IS NULL` : `${k} = '${v.replace(/'/g, "''")}'`)).join(' AND ');
}

function partitionChips(p: string, q: string): Node[] {
  if (!p) return [el('span', 'muted', '(unpartitioned)')];
  return p.split(', ').map((kv) => {
    const i = kv.indexOf('=');
    const chip = h('span', `pt-kv${q && kv.toLowerCase().includes(q) ? ' hit' : ''}`, el('span', 'pt-k', i < 0 ? '' : kv.slice(0, i)), el('span', 'pt-eq', i < 0 ? '' : '='), el('span', 'pt-v', i < 0 ? kv : kv.slice(i + 1)));
    return chip;
  });
}

function legendItem(color: string, label: string) {
  const sw = el('span', 'pt-swatch');
  sw.style.background = color;
  return h('span', 'pt-legend-item', sw, label);
}

/** Transform family, for the chip colour. */
function transformKind(t: string) {
  if (t === 'identity') return 'identity';
  if (t.startsWith('bucket')) return 'bucket';
  if (t.startsWith('truncate')) return 'truncate';
  if (/^(year|month|day|hour)s?$/.test(t)) return 'time';
  if (t === 'void') return 'void';
  return 'other';
}

function transformChip(t: string) {
  const c = el('span', `pt-tx tx-${transformKind(t)}`, t);
  c.title = TX_HELP[transformKind(t)] ?? t;
  return c;
}

const TX_HELP: Record<string, string> = {
  identity: 'identity: one partition per source value',
  bucket: 'bucket[N]: hash of the value modulo N',
  truncate: 'truncate[W]: value truncated to width W',
  time: 'time transform: one partition per year / month / day / hour',
  void: 'void: always null (a dropped partition field in v1 tables)',
};

function statsRow(ctx: Ctx, stats: PartitionStat[] | null) {
  const cell = (label: string, value: string | null, sub?: string, tone = '') => h('div', `tstat pt-stat ${tone}`.trim(), el('div', 'tstat-v', value ?? '…'), el('div', 'tstat-k', label), sub ? el('div', 'tstat-sub', sub) : el('div', 'tstat-sub', '\u00a0'));
  if (!stats) return h('div', 'tstats pt-stats loading', cell('Partitions', null), cell('Data files', null), cell('Records', null), cell('Size', null), cell('Delete files', null), cell('Largest partition', null));
  const sum = (f: (p: PartitionStat) => number) => stats.reduce((s, p) => s + f(p), 0);
  const recs = sum((p) => p.records), files = sum((p) => p.files), bytes = sum((p) => p.bytes), dels = sum((p) => p.deleteFiles);
  const older = stats.filter((p) => p.specId !== ctx.meta.defaultSpecId);
  const top = stats.reduce<PartitionStat | null>((a, p) => (!a || p.records > a.records ? p : a), null);
  const share = top && recs ? top.records / recs : 0;
  const even = stats.length ? 1 / stats.length : 0;
  return h('div', 'tstats pt-stats',
    cell('Partitions', fmtInt(stats.length), older.length ? `${older.length} in older specs` : 'all in the default spec', older.length ? 'tone-warn' : ''),
    cell('Data files', fmtInt(files), stats.length ? `${(files / stats.length).toFixed(1)} per partition` : undefined),
    cell('Records', formatCount(recs), stats.length ? `${formatCount(Math.round(recs / stats.length))} per partition` : undefined),
    cell('Size', formatBytes(bytes), files ? `avg file ${formatBytes(bytes / files)}` : undefined),
    cell('Delete files', fmtInt(dels), dels ? `${formatCount(sum((p) => p.deleteRecords))} deleted rows` : 'none', dels ? 'tone-warn' : ''),
    cell('Largest partition', `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`, top ? `${stats.length > 1 && share > even * 4 ? 'skewed · ' : ''}${top.partition || '(unpartitioned)'}` : undefined, stats.length > 1 && share > even * 4 ? 'tone-warn' : ''),
  );
}

function specsCard(ctx: Ctx, stats: () => PartitionStat[] | null) {
  const m = ctx.meta;
  const name = sourceNamer(m);
  const s = stats();
  const filesBySpec = new Map<number, number>();
  for (const p of s ?? []) filesBySpec.set(p.specId, (filesBySpec.get(p.specId) ?? 0) + p.files);
  const blocks = [...m.specs].reverse().map((spec) => {
    const isDefault = spec.specId === m.defaultSpecId;
    const n = filesBySpec.get(spec.specId);
    const head = h('div', 'pt-def-head',
      kindIcon('spec', `#${spec.specId}`),
      el('span', 'pt-def-title', `Spec #${spec.specId}`),
      isDefault ? badge('default', 'shown') : null,
      spec.fields.length === 0 ? badge('unpartitioned') : el('span', 'muted small', `${spec.fields.length} field${spec.fields.length === 1 ? '' : 's'}`),
      el('span', 'spacer'),
      s ? el('span', `small ${n ? '' : 'muted'}`, n ? `${fmtInt(n)} live file${n === 1 ? '' : 's'}` : 'no live files') : null);
    return h('div', `pt-def${isDefault ? ' default' : ''}`, head, ...spec.fields.map((f) => fieldRow(f, name)));
  });
  return cardWith(`Partition specs · ${m.specs.length}`, [el('span', 'muted small pt-help', 'New data uses the default spec; older files keep theirs')], ...blocks);
}

function fieldRow(f: PartitionField, name: ReturnType<typeof sourceNamer>) {
  const src = f.sourceIds.map(name);
  const row = h('div', `pt-frow${f.transform === 'void' ? ' void' : ''}`,
    h('span', 'pt-fname', kindIcon('partition', 'p'), el('span', 'mono', f.name)),
    h('span', '', transformChip(f.transform)),
    h('span', 'pt-src', el('span', 'pt-arrow', '←'), ...src.flatMap((s, i) => [i ? ', ' : '', el('span', 'pt-src-name', s.name), el('span', 'pt-src-type mono', s.type), s.dropped ? badge('dropped', 'warn') : null])),
    el('span', 'num mono muted small', f.fieldId === null ? '' : String(f.fieldId)));
  row.title = `${f.name} = ${f.transform}(${src.map((s) => s.name).join(', ')})${f.fieldId !== null ? `\nfield id ${f.fieldId}` : ''}`;
  return row;
}

function sortCard(ctx: Ctx) {
  const m = ctx.meta;
  const name = sourceNamer(m);
  if (!m.sortOrders.length) return cardWith('Sort orders', [], el('div', 'muted small pt-pad', 'None (format v1 tables have no sort orders).'));
  const blocks = [...m.sortOrders].reverse().map((o) => {
    const isDefault = o.orderId === m.defaultSortOrderId;
    const head = h('div', 'pt-def-head', kindIcon('stats', `#${o.orderId}`, 'var(--vscode-charts-green, #89d185)'), el('span', 'pt-def-title', `Sort order #${o.orderId}`),
      isDefault ? badge('default', 'shown') : null, o.fields.length === 0 ? badge('unsorted') : el('span', 'muted small', `${o.fields.length} field${o.fields.length === 1 ? '' : 's'}`));
    return h('div', `pt-def${isDefault ? ' default' : ''}`, head, ...o.fields.map((f) => {
      const src = f.sourceIds.map(name);
      const asc = f.direction === 'asc';
      return h('div', 'pt-frow pt-srow',
        h('span', 'pt-fname', el('span', `pt-dir ${asc ? 'asc' : 'desc'}`, asc ? '↑' : '↓'), el('span', '', src.map((s) => s.name).join(', ')), el('span', 'pt-src-type mono', src.map((s) => s.type).join(', '))),
        h('span', '', transformChip(f.transform)),
        el('span', 'muted small', `${f.direction} · ${f.nullOrder.replace('nulls-', 'nulls ')}`));
    }));
  });
  return cardWith(`Sort orders · ${m.sortOrders.length}`, [], ...blocks);
}
