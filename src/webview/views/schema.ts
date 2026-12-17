// Schema: field tree for any schema id, with a diff against another schema by field id.
import { flattenFields, typeToString } from '../../core/metadata';
import { changeMap, diffSchemas } from '../../core/schemaDiff';
import type { Field, IcebergType, Schema } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { badge, el, h, section } from '../ui';

interface State { schemaId?: number; against?: number | null }

export const schemaView: ViewDef = {
  id: 'schema',
  label: 'Schema',
  create(ctx) {
    const root = el('div', 'view schema-view');
    const render = (c: Ctx) => root.replaceChildren(...build(c, () => render(c)));
    render(ctx);
    return { el: root, update: render };
  },
};

const CHANGE_LABEL: Record<string, string> = { added: 'added', removed: 'dropped', renamed: 'renamed', type: 'type changed', required: 'now required', optional: 'now optional', doc: 'doc changed', moved: 'moved', default: 'default changed' };

function build(ctx: Ctx, rerender: () => void): Node[] {
  const m = ctx.meta;
  const st = ctx.viewState<State>('schema');
  const byId = new Map(m.schemas.map((s) => [s.schemaId, s]));
  const schema = byId.get(st.schemaId ?? m.currentSchemaId) ?? byId.get(m.currentSchemaId) ?? m.schemas[m.schemas.length - 1];
  if (!schema) return [el('div', 'empty', 'This table has no schema.')];
  const idx = m.schemas.indexOf(schema);
  const againstId = st.against === undefined ? (idx > 0 ? m.schemas[idx - 1].schemaId : null) : st.against;
  const against = againstId === null ? null : byId.get(againstId) ?? null;
  const changes = against ? diffSchemas(against, schema) : [];
  const changed = changeMap(changes);

  // Which snapshots were written with each schema
  const usage = new Map<number, number>();
  for (const s of m.snapshots) if (s.schemaId !== null) usage.set(s.schemaId, (usage.get(s.schemaId) ?? 0) + 1);

  const list = h('ul', 'schema-list', ...m.schemas.map((s, i) => {
    const li = h('li', s === schema ? 'active' : '', el('span', 'mono', `#${s.schemaId}`), el('span', 'muted', ` ${s.fields.length} fields`),
      s.schemaId === m.currentSchemaId ? badge('current') : null,
      usage.get(s.schemaId) ? el('span', 'muted small', ` · ${usage.get(s.schemaId)} snapshot${usage.get(s.schemaId) === 1 ? '' : 's'}`) : null);
    if (i > 0) {
      const d = diffSchemas(m.schemas[i - 1], s);
      if (d.length) li.append(el('div', 'small muted', summarize(d.map((c) => c.kind))));
    }
    li.addEventListener('click', () => { ctx.saveViewState('schema', { schemaId: s.schemaId, against: undefined }); rerender(); });
    return li;
  }));

  const select = el('select');
  select.append(new Option('(no diff)', ''));
  for (const s of m.schemas) if (s !== schema) select.append(new Option(`schema #${s.schemaId}`, String(s.schemaId)));
  select.value = againstId === null ? '' : String(againstId);
  select.addEventListener('change', () => { ctx.saveViewState('schema', { against: select.value === '' ? null : Number(select.value) }); rerender(); });

  // Fields used by partition specs / sort orders / identifier fields
  const partSources = new Map<number, string[]>();
  for (const spec of m.specs) for (const f of spec.fields) for (const sid of f.sourceIds) partSources.set(sid, [...(partSources.get(sid) ?? []), `spec ${spec.specId}: ${f.transform}`]);
  const sortSources = new Set(m.sortOrders.flatMap((o) => o.fields.flatMap((f) => f.sourceIds)));
  const identifiers = new Set(schema.identifierFieldIds);

  const table = el('table', 'grid-table schema-table');
  table.append(h('tr', '', el('th', '', 'Field'), el('th', '', 'Type'), el('th', 'num', 'Id'), el('th', '', ''), el('th', '', 'Notes')));
  const addRows = (fields: Field[], depth: number) => {
    for (const f of fields) row(f, f.name, depth);
  };
  const row = (f: Field, name: string, depth: number) => {
    const ch = changed.get(f.id) ?? [];
    const tr = h('tr', ch.length ? `changed ${ch.map((c) => c.kind).join(' ')}` : '');
    const nameTd = el('td', 'field-name');
    nameTd.style.paddingLeft = `${8 + depth * 18}px`;
    nameTd.append(el('span', '', name));
    if (identifiers.has(f.id)) nameTd.append(badge('identifier', 'key'));
    tr.append(nameTd, el('td', 'mono type', typeof f.type === 'string' ? f.type : f.type.type), el('td', 'num mono muted', String(f.id)), el('td', '', f.required ? 'required' : 'optional'));
    const notes = el('td', 'notes');
    for (const c of ch) notes.append(badge(c.kind === 'renamed' || c.kind === 'type' || c.kind === 'moved' ? `${CHANGE_LABEL[c.kind]}: ${c.from} → ${c.to}` : CHANGE_LABEL[c.kind], `chg chg-${c.kind}`));
    if (partSources.has(f.id)) notes.append(badge(`partition (${partSources.get(f.id)!.join('; ')})`, 'part'));
    if (sortSources.has(f.id)) notes.append(badge('sort key', 'sort'));
    if (f.doc) notes.append(el('span', 'doc', f.doc));
    if (f.initialDefault !== undefined) notes.append(el('span', 'muted small', ` initial-default=${JSON.stringify(f.initialDefault)}`));
    if (f.writeDefault !== undefined) notes.append(el('span', 'muted small', ` write-default=${JSON.stringify(f.writeDefault)}`));
    tr.append(notes);
    table.append(tr);
    nested(f.type, depth + 1);
  };
  const nested = (t: IcebergType, depth: number) => {
    if (typeof t === 'string') return;
    if (t.type === 'struct') addRows(t.fields, depth);
    else if (t.type === 'list') row({ id: t.elementId, name: 'element', type: t.element, required: t.elementRequired }, 'element', depth);
    else {
      row({ id: t.keyId, name: 'key', type: t.key, required: true }, 'key', depth);
      row({ id: t.valueId, name: 'value', type: t.value, required: t.valueRequired }, 'value', depth);
    }
  };
  addRows(schema.fields, 0);
  for (const c of changes.filter((c) => c.kind === 'removed')) {
    table.append(h('tr', 'changed removed', el('td', 'field-name', c.path), el('td', 'mono type', c.from ?? ''), el('td', 'num mono muted', String(c.id)), el('td', '', ''), h('td', 'notes', badge('dropped', 'chg chg-removed'))));
  }

  const summary = against ? (changes.length ? el('span', 'muted', `${changes.length} change${changes.length === 1 ? '' : 's'}: ${summarize(changes.map((c) => c.kind))}`) : el('span', 'muted', 'identical')) : null;
  return [
    h('div', 'split',
      h('aside', 'side', section(`Schemas (${m.schemas.length})`, list)),
      h('div', 'main-col',
        h('div', 'toolbar-row', el('h3', '', `Schema #${schema.schemaId}`), schema.schemaId === m.currentSchemaId ? badge('current') : null, el('span', 'spacer'), el('label', 'muted', 'Compare with '), select, summary),
        table,
        el('div', 'muted small', `Struct: ${typeToString({ type: 'struct', fields: schema.fields }).length > 400 ? `${flattenFields(schema.fields).length} fields in total` : typeToString({ type: 'struct', fields: schema.fields })}`),
      ),
    ),
  ];
}

function summarize(kinds: string[]): string {
  const counts = new Map<string, number>();
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${n} ${CHANGE_LABEL[k]}`).join(', ');
}

export function schemaFor(ctx: Ctx, id: number | null): Schema | undefined {
  return ctx.meta.schemas.find((s) => s.schemaId === (id ?? ctx.meta.currentSchemaId));
}
