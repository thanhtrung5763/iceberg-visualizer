// Partition specs and sort orders, with the source column names resolved through the schemas.
import { fieldIndex } from '../../core/metadata';
import type { TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { formatBytes, formatCount } from '../../core/format';
import { call } from '../rpc';
import { barChart, heatmap, type Handle } from '../svg/chart';
import { badge, el, h, section } from '../ui';

export const partitionsView: ViewDef = {
  id: 'partitions',
  label: 'Partitions',
  create(ctx) {
    const root = el('div', 'view partitions-view');
    const extra = el('div', 'partition-extra');
    let shown = '';
    let handle: Handle<any> | null = null;
    const render = (c: Ctx) => {
      root.replaceChildren(...build(c), extra);
      const sid = c.selected?.id ?? c.meta.currentSnapshotId;
      if (sid && sid + c.file !== shown) { shown = sid + c.file; handle?.destroy(); handle = null; void layout(c, sid, extra).then((hd) => { handle = hd; }); }
    };
    render(ctx);
    return { el: root, update: render, dispose: () => handle?.destroy() };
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

function build(ctx: Ctx): Node[] {
  const m = ctx.meta;
  const name = sourceNamer(m);
  const specs = m.specs.map((spec) => {
    const t = el('table', 'grid-table');
    t.append(h('tr', '', el('th', '', 'Partition field'), el('th', '', 'Transform'), el('th', '', 'Source column'), el('th', '', 'Source type'), el('th', 'num', 'Field id')));
    for (const f of spec.fields) {
      const src = f.sourceIds.map(name);
      t.append(h('tr', f.transform === 'void' ? 'muted' : '',
        el('td', 'mono', f.name), el('td', 'mono', f.transform),
        h('td', '', ...src.map((s) => h('span', '', s.name, s.dropped ? badge('dropped', 'warn') : null))),
        el('td', 'mono muted', src.map((s) => s.type).join(', ')), el('td', 'num mono muted', f.fieldId === null ? '—' : String(f.fieldId))));
    }
    const head = h('div', 'toolbar-row', el('h3', '', `Spec #${spec.specId}`), spec.specId === m.defaultSpecId ? badge('default') : null,
      spec.fields.length === 0 ? badge('unpartitioned') : el('span', 'muted', `${spec.fields.length} field${spec.fields.length === 1 ? '' : 's'}`));
    return h('div', 'card-block', head, spec.fields.length ? t : null);
  });
  const orders = m.sortOrders.map((o) => {
    const head = h('div', 'toolbar-row', el('h3', '', `Sort order #${o.orderId}`), o.orderId === m.defaultSortOrderId ? badge('default') : null, o.fields.length === 0 ? badge('unsorted') : null);
    if (!o.fields.length) return h('div', 'card-block', head);
    const t = el('table', 'grid-table');
    t.append(h('tr', '', el('th', '', 'Column'), el('th', '', 'Transform'), el('th', '', 'Direction'), el('th', '', 'Nulls')));
    for (const f of o.fields) t.append(h('tr', '', el('td', '', f.sourceIds.map((i) => name(i).name).join(', ')), el('td', 'mono', f.transform), el('td', '', f.direction), el('td', '', f.nullOrder)));
    return h('div', 'card-block', head, t);
  });
  return [
    section(`Partition specs (${m.specs.length})`, el('p', 'muted small', 'Every spec stays in the metadata after partition evolution: files written under an older spec keep its layout. New data is written with the default spec.'), ...[...specs].reverse()),
    section(`Sort orders (${m.sortOrders.length})`, ...(orders.length ? orders : [el('div', 'muted', 'None (format v1).')])),
  ];
}

/** Records per partition of a snapshot: a heatmap over the first two fields of the default spec, else bars. */
async function layout(ctx: Ctx, snapshotId: string, host: HTMLElement): Promise<Handle<any> | null> {
  host.replaceChildren(section('Data layout of the selected snapshot', el('div', 'muted', 'Reading manifests…')));
  try {
    const stats = (await call('partitions', { file: ctx.file, snapshotId })).filter((p) => p.files > 0);
    const spec = ctx.meta.specs.find((s) => s.specId === ctx.meta.defaultSpecId);
    const chart = el('div', 'chart-host tall');
    const note = el('p', 'muted small');
    host.replaceChildren(section('Data layout of the selected snapshot', note, chart));
    if (!stats.length) { note.textContent = 'No data files.'; return null; }
    const inSpec = stats.filter((p) => p.specId === ctx.meta.defaultSpecId);
    const fields = spec?.fields.filter((f) => f.transform !== 'void') ?? [];
    const go = (partition: string) => { ctx.saveViewState('files', { partition, status: 'live' }); ctx.go('files'); };
    if (fields.length >= 2 && inSpec.length > 1) {
      // Rows: values of the first field; columns: values of the second (other fields are summed).
      const split = (p: string) => Object.fromEntries(p.split(', ').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
      const [f1, f2] = [fields[0].name, fields[1].name];
      const cells = new Map<string, { v: number; files: number; bytes: number; parts: string[] }>();
      const rows = new Set<string>(), cols = new Set<string>();
      for (const p of inSpec) {
        const kv = split(p.partition);
        const r = kv[f1] ?? 'null', c = kv[f2] ?? 'null';
        rows.add(r); cols.add(c);
        const k = `${r}\u0000${c}`;
        const cell = cells.get(k) ?? { v: 0, files: 0, bytes: 0, parts: [] };
        cell.v += p.records; cell.files += p.files; cell.bytes += p.bytes; cell.parts.push(p.partition);
        cells.set(k, cell);
      }
      const R = [...rows].sort(), Cs = [...cols].sort((x, y) => (Number(x) - Number(y)) || x.localeCompare(y));
      note.textContent = `Records by ${f1} (rows) and ${f2} (columns) in spec #${spec!.specId}${fields.length > 2 ? `; other fields (${fields.slice(2).map((f) => f.name).join(', ')}) are summed` : ''}. ${stats.length - inSpec.length ? `${stats.length - inSpec.length} partitions of older specs are not shown.` : ''} Click a cell to list its files.`;
      const list: { r: number; c: number; v: number; title: string }[] = [];
      for (const [k, cell] of cells) {
        const [r, c] = k.split('\u0000');
        list.push({ r: R.indexOf(r), c: Cs.indexOf(c), v: cell.v, title: `${f1}=${r}, ${f2}=${c}\n${cell.v.toLocaleString()} records · ${cell.files} files · ${formatBytes(cell.bytes)}` });
      }
      return heatmap(chart, { rows: R, cols: Cs, cells: list, format: formatCount, onClick: (cell) => {
        const hit = cells.get(`${R[cell.r]}\u0000${Cs[cell.c]}`);
        if (hit?.parts.length === 1) go(hit.parts[0]); else { ctx.saveViewState('files', { text: `${f1}=${R[cell.r]}`, status: 'live', partition: null }); ctx.go('files'); }
      } });
    }
    chart.style.height = `${Math.max(240, Math.min(40, stats.length) * 20 + 50)}px`;
    note.textContent = `${stats.length.toLocaleString()} partitions with data${stats.length > 40 ? ', largest 40 shown' : ''}. Yellow bars are partitions of older specs. Click one to list its files.`;
    return barChart(chart, {
      horizontal: true, yFormat: formatCount,
      data: stats.slice(0, 40).map((p) => ({ label: p.partition || '(unpartitioned)', value: p.records, id: p.partition, color: p.specId === ctx.meta.defaultSpecId ? 'var(--vscode-charts-blue, #3794ff)' : 'var(--vscode-charts-yellow, #cca700)', title: `${p.files} files · ${formatBytes(p.bytes)}` })),
      onClick: (d) => go(d.id ?? ''),
    });
  } catch (e) {
    host.replaceChildren(section('Data layout of the selected snapshot', el('div', 'error', (e as Error).message)));
    return null;
  }
}
