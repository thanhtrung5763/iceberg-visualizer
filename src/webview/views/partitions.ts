// Partition specs and sort orders, with the source column names resolved through the schemas.
import { fieldIndex } from '../../core/metadata';
import type { TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { badge, el, h, section } from '../ui';

export const partitionsView: ViewDef = {
  id: 'partitions',
  label: 'Partitions',
  create(ctx) {
    const root = el('div', 'view partitions-view');
    const render = (c: Ctx) => root.replaceChildren(...build(c));
    render(ctx);
    return { el: root, update: render };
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
    el('div', 'partition-extra'),
  ];
}
