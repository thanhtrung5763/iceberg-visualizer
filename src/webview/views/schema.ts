// Schema: field tree for any schema id, annotated with a diff (by field id) against another schema.
// Toolbar (schema, compare-with, all/changes, search, expand/collapse), change summary cards, an
// evolution timeline of schema ids, a keyboard-driven field tree with type icons, badges and change
// markers, and a resizable details panel with the field's uses and its history across schemas.
import { flattenFields, typeToString } from '../../core/metadata';
import { changeMap, diffSchemas } from '../../core/schemaDiff';
import type { ChangeKind, Field, FieldChange, IcebergType, Schema, TableMetadata } from '../../shared/model';
import type { Ctx, ViewDef } from '../common';
import { badge, cardWith, contextMenu, detailHeader, el, emptyState, focusOnSlash, h, kindIcon, kvTable, resizableSplit, searchBox, segmented, statCards, toolButton, type MenuItem } from '../ui';
import { typeGlyph } from './fileDetail';

interface State { schemaId?: number; against?: number | null; detailWidth?: number; changesOnly?: boolean; filter?: string; field?: number | null }

const CHANGE_LABEL: Record<ChangeKind, string> = { added: 'added', removed: 'dropped', renamed: 'renamed', type: 'type changed', required: 'now required', optional: 'now optional', doc: 'doc changed', moved: 'moved', default: 'default changed' };
/** Change kinds grouped for the summary cards and the row markers. */
const GROUP: Record<ChangeKind, 'added' | 'removed' | 'renamed' | 'type' | 'null' | 'other'> = { added: 'added', removed: 'removed', renamed: 'renamed', moved: 'renamed', type: 'type', required: 'null', optional: 'null', doc: 'other', default: 'other' };
const INDENT = 18;

/** One row of the field tree: a field of the shown schema, or a field dropped since the compared one. */
interface FNode {
  id: number;
  name: string;
  path: string;
  type: IcebergType;
  required: boolean;
  doc?: string;
  initialDefault?: unknown;
  writeDefault?: unknown;
  depth: number;
  parent: FNode | null;
  kids: FNode[];
  changes: FieldChange[];
  removed: boolean;
  row?: HTMLElement;
}

export const schemaView: ViewDef = {
  id: 'schema',
  label: 'Schema',
  create(ctx) {
    let cur = ctx;
    const st = () => cur.viewState<State>('schema');
    const save = (p: Partial<State>) => cur.saveViewState('schema', p);
    const root = el('div', 'view schema-view');
    if (!ctx.meta.schemas.length) { root.append(emptyState('No schema', 'This table metadata lists no schema.')); return { el: root }; }
    const copy = (text: string, what = 'Copied') => void navigator.clipboard.writeText(text).then(() => cur.toast(what), () => cur.toast('Could not copy', true));

    // ---- toolbar ------------------------------------------------------------------------------
    const schemaPick = el('select', 'schema-pick');
    schemaPick.title = 'Schema to show';
    schemaPick.addEventListener('change', () => { save({ schemaId: Number(schemaPick.value), against: undefined, field: null }); render(); });
    const curBadge = badge('current');
    const againstPick = el('select', 'schema-pick');
    againstPick.title = 'Schema to compare with, by field id';
    againstPick.addEventListener('change', () => { save({ against: againstPick.value === '' ? null : Number(againstPick.value) }); render(); });
    const mode = segmented<'all' | 'changes'>([['all', 'All fields'], ['changes', 'Changes only']], st().changesOnly ? 'changes' : 'all', (v) => { save({ changesOnly: v === 'changes' }); applyFilter(); });
    const search = searchBox('Name, type, id or doc  ( / )', st().filter ?? '');
    search.input.addEventListener('input', () => { save({ filter: search.input.value }); applyFilter(); });
    search.input.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); tree.focus(); if (!active) move(1); } });
    const expandBtn = toolButton('⊞ Expand all', 'Expand every nested field', () => setAll(true));
    const collapseBtn = toolButton('⊟ Collapse all', 'Collapse every nested field', () => setAll(false));
    const copyBtn = toolButton('⎘ Copy', 'Copy the schema as a struct type', () => copy(typeToString({ type: 'struct', fields: model.schema.fields }), 'Schema copied'));

    const stats = el('div', 'schema-stats');
    const timeline = el('div', 'schema-timeline');
    const tree = el('div', 'schema-tree');
    tree.tabIndex = 0;
    tree.setAttribute('role', 'tree');
    const head = h('div', 'schema-head', el('span', 'sh-name', 'Field'), el('span', '', 'Type'), el('span', '', 'Nullability'), el('span', 'num', 'Id'), el('span', '', 'Default / doc'));
    const body = el('div', 'schema-body');
    tree.append(head, body);
    const detail = el('div', 'schema-detail');

    root.append(
      h('div', 'toolbar-row schema-toolbar',
        h('div', 'schema-pickbox', kindIcon('schema', '{}'), schemaPick, curBadge),
        h('label', 'schema-vs muted', 'compare with', againstPick),
        mode, h('div', 'schema-searchbox', search.wrap, search.count), el('span', 'spacer'), expandBtn, collapseBtn, copyBtn),
      stats,
      resizableSplit(h('div', 'schema-main', h('aside', 'schema-aside', el('div', 'schema-aside-h', 'Evolution'), timeline), tree), detail, st().detailWidth ?? 380, (w) => save({ detailWidth: w })),
    );
    focusOnSlash(root, search.input);

    // ---- model --------------------------------------------------------------------------------
    let model = buildModel(cur.meta, st());
    let nodes: FNode[] = [];
    const collapsed = new Set<number>();
    let active: FNode | null = null;

    const render = () => {
      model = buildModel(cur.meta, st());
      const { m, schema, against, changes } = model;
      schemaPick.replaceChildren(...[...m.schemas].reverse().map((s) => new Option(`Schema #${s.schemaId} · ${flattenFields(s.fields).length} fields${s.schemaId === m.currentSchemaId ? '  (current)' : ''}`, String(s.schemaId))));
      schemaPick.value = String(schema.schemaId);
      curBadge.hidden = schema.schemaId !== m.currentSchemaId;
      againstPick.replaceChildren(new Option('nothing', ''), ...[...m.schemas].reverse().filter((s) => s !== schema).map((s) => new Option(`#${s.schemaId}${model.prevId === s.schemaId ? ' (previous)' : ''}`, String(s.schemaId))));
      againstPick.value = against ? String(against.schemaId) : '';
      mode.hidden = !against;
      renderStats();
      renderTimeline();

      nodes = [];
      body.replaceChildren();
      const add = (n: FNode) => {
        nodes.push(n);
        n.row = rowFor(n);
        body.append(n.row);
        for (const k of n.kids) add(k);
      };
      for (const n of model.roots) add(n);
      if (!model.roots.length) body.append(el('div', 'muted schema-none', 'This schema has no fields.'));
      body.classList.toggle('diffing', !!against);
      tree.classList.toggle('no-changes', !!against && !changes.length);
      applyFilter();
      const keep = st().field;
      const again = keep !== undefined && keep !== null ? nodes.find((n) => n.id === keep) : undefined;
      if (again) choose(again, false); else { active = null; emptyDetail(); }
    };

    const renderStats = () => {
      const { schema, against, changes, all } = model;
      const req = all.filter((e) => e.field.required).length;
      const nested = all.filter((e) => typeof e.field.type !== 'string').length;
      const base = statCards([
        ['Fields', all.length, `${schema.fields.length} top-level`],
        ['Required', req, `${all.length - req} optional`],
        ['Nested', nested, 'struct, list, map'],
        schema.identifierFieldIds.length ? ['Identifier', schema.identifierFieldIds.length, 'row key fields'] : ['Identifier', '—', 'none set'],
      ]);
      if (!against) { stats.replaceChildren(base); return; }
      const count = (g: string) => changes.filter((c) => GROUP[c.kind] === g).length;
      const diff = statCards([['Added', count('added')], ['Dropped', count('removed')], ['Renamed', count('renamed'), 'or moved'], ['Type', count('type'), 'promoted'], ['Nullability', count('null')], ['Other', count('other'), 'doc, default']]);
      const groups = ['added', 'removed', 'renamed', 'type', 'null', 'other'];
      [...diff.children].forEach((c, i) => { c.classList.add('sdiff', `sdiff-${groups[i]}`); if (!count(groups[i])) c.classList.add('zero'); });
      stats.replaceChildren(base, h('div', 'schema-diffrow', h('div', 'schema-diffhead', el('span', 'schema-diffk', 'Changes'), el('span', 'muted small', changes.length ? `${changes.length} vs #${against.schemaId}` : `none vs #${against.schemaId}`)), diff));
    };

    const renderTimeline = () => {
      const { m, schema, against } = model;
      const usage = new Map<number, number>();
      for (const s of m.snapshots) if (s.schemaId !== null) usage.set(s.schemaId, (usage.get(s.schemaId) ?? 0) + 1);
      const list = [...m.schemas].reverse();
      timeline.replaceChildren(...list.map((s) => {
        const i = m.schemas.indexOf(s);
        const d = i > 0 ? diffSchemas(m.schemas[i - 1], s) : [];
        const g = (k: string) => d.filter((c) => GROUP[c.kind] === k).length;
        const pills = [['+', g('added'), 'added'], ['−', g('removed'), 'removed'], ['~', d.length - g('added') - g('removed'), 'renamed']].filter(([, n]) => n) as [string, number, string][];
        const item = h('button', `stl-item${s === schema ? ' on' : ''}${s === against ? ' vs' : ''}`,
          el('span', 'stl-dot'),
          h('span', 'stl-body',
            h('span', 'stl-top', el('span', 'stl-id mono', `#${s.schemaId}`), s.schemaId === m.currentSchemaId ? badge('current') : null, s === against ? badge('compared', 'vsb') : null),
            el('span', 'stl-sub', `${flattenFields(s.fields).length} fields · ${usage.get(s.schemaId) ?? 0} snapshot${usage.get(s.schemaId) === 1 ? '' : 's'}`),
            pills.length ? h('span', 'stl-pills', ...pills.map(([p, n, k]) => el('span', `stl-pill p-${k}`, `${p}${n}`))) : i === 0 ? el('span', 'stl-sub', 'first schema') : el('span', 'stl-sub', 'no field changes')));
        item.title = `Schema #${s.schemaId}. Click to show, Alt-click to compare with it, right-click for more.`;
        item.addEventListener('click', (e) => {
          if (e.altKey && s !== schema) save({ against: s.schemaId }); else save({ schemaId: s.schemaId, against: undefined, field: st().field });
          render();
        });
        item.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: `Show schema #${s.schemaId}`, action: () => { save({ schemaId: s.schemaId, against: undefined }); render(); } },
            { label: `Compare #${schema.schemaId} with #${s.schemaId}`, disabled: s === schema, action: () => { save({ against: s.schemaId }); render(); } },
            { label: 'Copy as struct type', action: () => copy(typeToString({ type: 'struct', fields: s.fields }), 'Schema copied') },
          ]);
        });
        return item;
      }));
    };

    // ---- rows ---------------------------------------------------------------------------------
    const rowFor = (n: FNode): HTMLElement => {
      const { identifiers, partSources, sortSources } = model;
      const nested = typeof n.type !== 'string';
      const groups = [...new Set(n.changes.map((c) => GROUP[c.kind]))];
      const row = el('div', `srow${n.removed ? ' removed' : ''}${groups.length ? ` changed ${groups.map((g) => `g-${g}`).join(' ')}` : ''}`);
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(n.depth + 1));
      if (nested && n.kids.length) row.setAttribute('aria-expanded', String(!collapsed.has(n.id)));
      const guides = el('span', 'tguides');
      guides.style.width = `${n.depth * INDENT}px`;
      const twist = el('span', `twist2${nested && n.kids.length ? '' : ' leaf'}`);
      twist.addEventListener('click', (e) => { e.stopPropagation(); toggle(n); });
      const name = el('span', 'sname');
      name.dataset.text = n.name;
      name.textContent = n.name;
      const tags = h('span', 'ttags stags',
        identifiers.has(n.id) ? badge('identifier', 'key') : null,
        partSources.has(n.id) ? withTitle(badge(`partition: ${[...new Set(partSources.get(n.id)!.map((p) => p.transform))].join(', ')}`, 'part'), partSources.get(n.id)!.map((p) => `spec #${p.specId}: ${p.name} = ${p.transform}(${n.name})`).join('\n')) : null,
        sortSources.has(n.id) ? withTitle(badge('sort', 'sort'), sortSources.get(n.id)!.join('\n')) : null,
        ...n.changes.filter((c) => c.kind !== 'type').map(changeBadge));
      const typeEl = typeChip(n);
      const nullEl = n.removed ? el('span', '') : el('span', `snull ${n.required ? 'req' : 'opt'}`, n.required ? 'required' : 'optional');
      const def = n.writeDefault !== undefined || n.initialDefault !== undefined
        ? h('span', 'sdefault', el('span', 'sdef-k', '='), el('span', 'mono', fmtValue(n.writeDefault !== undefined ? n.writeDefault : n.initialDefault)))
        : null;
      const docEl = n.doc ? el('span', 'sdoc', n.doc) : null;
      const acts = h('span', 'tacts sacts', act('⎘', 'Copy the field path  (C)', () => copy(n.path, 'Path copied')));
      row.append(
        h('span', 'tmain', guides, twist, kindIcon(...iconOf(n.type)), name, tags),
        h('span', 'scol stype-col', typeEl), h('span', 'scol', nullEl), el('span', 'scol num sid mono', String(n.id)),
        h('span', 'scol snotes', def, docEl), acts);
      row.addEventListener('click', () => { tree.focus({ preventScroll: true }); choose(n); });
      row.addEventListener('dblclick', () => toggle(n));
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); choose(n); contextMenu(e.clientX, e.clientY, fieldMenu(n)); });
      return row;
    };
    const act = (icon: string, title: string, run: () => void) => {
      const b = el('button', 'tact', icon);
      b.title = title;
      b.addEventListener('click', (e) => { e.stopPropagation(); run(); });
      return b;
    };
    const fieldMenu = (n: FNode): (MenuItem | '-')[] => [
      { label: 'Copy field name', action: () => copy(n.name, 'Name copied') },
      { label: 'Copy field path', action: () => copy(n.path, 'Path copied') },
      { label: 'Copy field id', action: () => copy(String(n.id), 'Id copied') },
      { label: 'Copy type', action: () => copy(typeToString(n.type), 'Type copied') },
      '-',
      { label: 'Expand all below', disabled: !n.kids.length, action: () => setBelow(n, true) },
      { label: 'Collapse all below', disabled: !n.kids.length, action: () => setBelow(n, false) },
      '-',
      { label: 'Show partition specs', disabled: !model.partSources.has(n.id), action: () => cur.go('partitions') },
    ];

    // ---- expand / filter ------------------------------------------------------------------------
    const visible = (n: FNode) => !n.row!.hidden;
    const toggle = (n: FNode, open?: boolean) => {
      if (!n.kids.length) return;
      const o = open ?? collapsed.has(n.id);
      if (o) collapsed.delete(n.id); else collapsed.add(n.id);
      n.row!.setAttribute('aria-expanded', String(o));
      applyFilter();
    };
    const setAll = (open: boolean) => { collapsed.clear(); if (!open) for (const n of nodes) if (n.kids.length) collapsed.add(n.id); for (const n of nodes) if (n.kids.length) n.row!.setAttribute('aria-expanded', String(open)); applyFilter(); };
    const setBelow = (n: FNode, open: boolean) => {
      const walk = (x: FNode) => { if (x.kids.length) { if (open) collapsed.delete(x.id); else collapsed.add(x.id); x.row!.setAttribute('aria-expanded', String(open)); } x.kids.forEach(walk); };
      walk(n);
      applyFilter();
    };

    const applyFilter = () => {
      const q = search.input.value.trim().toLowerCase();
      const changesOnly = !!st().changesOnly && !!model.against;
      const hit = (n: FNode) => (!q || `${n.name} ${n.path} ${typeToString(n.type)} ${n.id} ${n.doc ?? ''}`.toLowerCase().includes(q)) && (!changesOnly || n.changes.length > 0);
      const filtering = !!q || changesOnly;
      // A node shows when it matches or a descendant matches; when filtering, collapsed state is ignored.
      const keep = new Set<FNode>();
      for (const n of nodes) if (hit(n)) for (let x: FNode | null = n; x && !keep.has(x); x = x.parent) keep.add(x);
      let matches = 0;
      for (const n of nodes) {
        let show = filtering ? keep.has(n) : true;
        if (!filtering) for (let p = n.parent; p; p = p.parent) if (collapsed.has(p.id)) { show = false; break; }
        n.row!.hidden = !show;
        n.row!.classList.toggle('open', n.kids.length > 0 && (filtering || !collapsed.has(n.id)));
        const isHit = filtering && hit(n);
        n.row!.classList.toggle('match', isHit);
        if (isHit) matches++;
        const nameEl = n.row!.querySelector<HTMLElement>('.sname')!;
        nameEl.replaceChildren(...markText(n.name, q));
      }
      tree.classList.toggle('filtering', filtering);
      search.setCount(q ? matches : null);
      const none = filtering && !matches;
      body.querySelector('.schema-nomatch')?.remove();
      if (none) body.append(h('div', 'schema-nomatch', emptyState(changesOnly && !q ? 'No changes' : 'No fields match', changesOnly && !q ? `Schema #${model.schema.schemaId} has the same fields as #${model.against!.schemaId}.` : 'Try another name, type, id or doc text.')));
      if (active && !visible(active)) { active.row!.classList.remove('active'); active = null; }
    };

    // ---- selection and keyboard -----------------------------------------------------------------
    const choose = (n: FNode, scroll = true) => {
      active?.row?.classList.remove('active');
      active?.row?.setAttribute('aria-selected', 'false');
      active = n;
      n.row!.classList.add('active');
      n.row!.setAttribute('aria-selected', 'true');
      if (scroll) n.row!.scrollIntoView({ block: 'nearest' });
      save({ field: n.id });
      showDetail(n);
    };
    const move = (d: number) => {
      const vis = nodes.filter(visible);
      if (!vis.length) return;
      const i = active ? vis.indexOf(active) : -1;
      choose(vis[Math.max(0, Math.min(vis.length - 1, i < 0 ? (d > 0 ? 0 : vis.length - 1) : i + d))]);
    };
    tree.addEventListener('keydown', (e) => {
      const page = Math.max(1, Math.floor(tree.clientHeight / 28) - 2);
      const k = e.key;
      if (k === 'ArrowDown') move(1);
      else if (k === 'ArrowUp') move(-1);
      else if (k === 'PageDown') move(page);
      else if (k === 'PageUp') move(-page);
      else if (k === 'Home') move(-1e9);
      else if (k === 'End') move(1e9);
      else if (k === 'ArrowRight' && active) { if (active.kids.length && !active.row!.classList.contains('open')) toggle(active, true); else if (active.kids.length) move(1); }
      else if (k === 'ArrowLeft' && active) { if (active.kids.length && active.row!.classList.contains('open') && !tree.classList.contains('filtering')) toggle(active, false); else if (active.parent) choose(active.parent); }
      else if (k === 'Enter' && active) toggle(active);
      else if (k === 'c' && active && !e.metaKey && !e.ctrlKey) copy(active.path, 'Path copied');
      else if ((k === 'ContextMenu' || (k === 'F10' && e.shiftKey)) && active) { const r = active.row!.getBoundingClientRect(); contextMenu(r.left + 40, r.bottom, fieldMenu(active)); }
      else return;
      e.preventDefault();
    });

    // ---- details --------------------------------------------------------------------------------
    const emptyDetail = () => {
      const { schema, m } = model;
      detail.replaceChildren(emptyState('No field selected', `Select a field of schema #${schema.schemaId} to see where it is used${m.schemas.length > 1 ? ` and how it changed across the ${m.schemas.length} schemas` : ''}.`,
        [['↑ ↓', 'move'], ['← →', 'collapse / expand'], ['Enter', 'toggle'], ['/', 'search'], ['C', 'copy path'], ['Alt-click', 'compare with a schema'], ['Right-click', 'more actions']]));
    };

    const showDetail = (n: FNode) => {
      const { m, partSources, sortSources, identifiers, schema } = model;
      const parts = partSources.get(n.id) ?? [];
      const sorts = sortSources.get(n.id) ?? [];
      const uses = [
        identifiers.has(n.id) ? h('div', 'suse', badge('identifier', 'key'), el('span', 'muted small', 'part of the row identifier (upserts, equality deletes)')) : null,
        ...parts.map((p) => h('div', 'suse', badge('partition', 'part'), el('span', 'mono', `${p.transform}(${n.name})`), el('span', 'muted small', `→ ${p.name} · spec #${p.specId}${p.specId === m.defaultSpecId ? ' (default)' : ''}`))),
        ...sorts.map((s) => h('div', 'suse', badge('sort', 'sort'), el('span', 'mono small', s))),
      ].filter((x): x is HTMLDivElement => !!x);
      const history = historyOf(m, n.id);
      detail.replaceChildren(...[
        detailHeader(kindIcon(...iconOf(n.type)), n.name, typeChip(n), n.removed ? badge('dropped', 'chg chg-removed') : el('span', `snull ${n.required ? 'req' : 'opt'}`, n.required ? 'required' : 'optional'), el('span', 'muted small mono', `id ${n.id}`)),
        n.changes.length ? h('div', 'schg-list', ...n.changes.map((c) => h('div', `schg g-${GROUP[c.kind]}`, changeBadge(c), el('span', 'muted small', changeText(c))))) : null,
        cardWith('Field', [], kvTable([
          ['Path', h('span', 'mono selectable', n.path)],
          ['Type', h('span', 'mono stype-full', typeToString(n.type))],
          ['Doc', n.doc ?? undefined],
          ['Initial default', n.initialDefault !== undefined ? h('span', 'mono', fmtValue(n.initialDefault)) : undefined],
          ['Write default', n.writeDefault !== undefined ? h('span', 'mono', fmtValue(n.writeDefault)) : undefined],
          ['Parent', n.parent ? h('span', 'mono', `${n.parent.path} #${n.parent.id}`) : undefined],
          ['Children', n.kids.length ? String(n.kids.length) : undefined],
        ])),
        cardWith('Used by', [], uses.length ? h('div', 'suses', ...uses) : el('div', 'muted small', 'Not a partition source, sort key or identifier field.')),
        cardWith(`History across schemas`, [el('span', 'muted small', `${history.filter((x) => x.f).length} of ${m.schemas.length}`)],
          h('div', 'shist', ...history.map(({ s, f, path, notes }) => {
            const on = s === schema;
            const r = h('button', `shist-row${f ? '' : ' absent'}${on ? ' on' : ''}`,
              el('span', 'shist-dot'),
              el('span', 'mono shist-id', `#${s.schemaId}`),
              f ? h('span', 'shist-main', el('span', 'shist-name', path!), el('span', 'mono shist-type', typeToString(f.type)), el('span', `snull ${f.required ? 'req' : 'opt'}`, f.required ? 'req' : 'opt')) : el('span', 'muted small', 'not present'),
              notes.length ? h('span', 'shist-notes', ...notes.map((x) => el('span', `stl-pill p-${x.g}`, x.t))) : null);
            r.title = on ? 'Shown schema' : `Show schema #${s.schemaId}`;
            r.addEventListener('click', () => { if (!on) { save({ schemaId: s.schemaId, against: undefined, field: n.id }); render(); } });
            return r;
          }))),
      ].filter((x): x is HTMLElement => !!x));
    };

    const update = (c: Ctx) => {
      const metaChanged = c.meta !== cur.meta;
      cur = c;
      if (metaChanged || st().schemaId !== model.schema.schemaId || (st().against ?? 'prev') !== (model.againstState ?? 'prev')) render();
    };
    render();
    return { el: root, update };
  },
};

// ---- model -----------------------------------------------------------------------------------------

function buildModel(m: TableMetadata, st: State) {
  const byId = new Map(m.schemas.map((s) => [s.schemaId, s]));
  const schema = byId.get(st.schemaId ?? m.currentSchemaId) ?? byId.get(m.currentSchemaId) ?? m.schemas[m.schemas.length - 1];
  const idx = m.schemas.indexOf(schema);
  const prevId = idx > 0 ? m.schemas[idx - 1].schemaId : null;
  const againstId = st.against === undefined ? prevId : st.against;
  const against: Schema | null = againstId === null ? null : byId.get(againstId) ?? null;
  const changes = against ? diffSchemas(against, schema) : [];
  const changed = changeMap(changes);

  const partSources = new Map<number, { specId: number; name: string; transform: string }[]>();
  for (const spec of m.specs) for (const f of spec.fields) for (const sid of f.sourceIds) partSources.set(sid, [...(partSources.get(sid) ?? []), { specId: spec.specId, name: f.name, transform: f.transform }]);
  const sortSources = new Map<number, string[]>();
  for (const o of m.sortOrders) for (const f of o.fields) for (const sid of f.sourceIds) sortSources.set(sid, [...(sortSources.get(sid) ?? []), `order #${o.orderId}: ${f.transform} ${f.direction} ${f.nullOrder.replace('-', ' ')}`]);
  const identifiers = new Set(schema.identifierFieldIds);

  // Field tree of the shown schema, with dropped fields put back under their old parent.
  const removedBy = new Map<number | null, ReturnType<typeof flattenFields>>();
  if (against) {
    const gone = new Set(changes.filter((c) => c.kind === 'removed').map((c) => c.id));
    for (const e of flattenFields(against.fields)) if (gone.has(e.field.id)) removedBy.set(e.parentId, [...(removedBy.get(e.parentId) ?? []), e]);
  }
  const make = (f: Field, path: string, depth: number, parent: FNode | null, removed: boolean): FNode => {
    const n: FNode = { id: f.id, name: f.name, path, type: f.type, required: f.required, doc: f.doc, initialDefault: f.initialDefault, writeDefault: f.writeDefault, depth, parent, kids: [], changes: removed ? [{ kind: 'removed', id: f.id, path }] : changed.get(f.id) ?? [], removed };
    if (!removed) n.kids = childrenOf(f.type, path, depth + 1, n);
    for (const e of removedBy.get(f.id) ?? []) if (!removed) n.kids.push(make(e.field, e.path, depth + 1, n, true));
    return n;
  };
  const childrenOf = (t: IcebergType, path: string, depth: number, parent: FNode): FNode[] => {
    if (typeof t === 'string') return [];
    if (t.type === 'struct') return t.fields.map((f) => make(f, `${path}.${f.name}`, depth, parent, false));
    if (t.type === 'list') return [make({ id: t.elementId, name: 'element', type: t.element, required: t.elementRequired }, `${path}.element`, depth, parent, false)];
    return [make({ id: t.keyId, name: 'key', type: t.key, required: true }, `${path}.key`, depth, parent, false), make({ id: t.valueId, name: 'value', type: t.value, required: t.valueRequired }, `${path}.value`, depth, parent, false)];
  };
  const roots = schema.fields.map((f) => make(f, f.name, 0, null, false));
  for (const e of removedBy.get(null) ?? []) roots.push(make(e.field, e.path, 0, null, true));

  return { m, schema, against, againstState: st.against, prevId, changes, roots, all: flattenFields(schema.fields), partSources, sortSources, identifiers };
}

/** The field with `id` in every schema, oldest first, with what changed from the schema before. */
function historyOf(m: TableMetadata, id: number) {
  let prev: { f: Field; path: string } | null = null;
  return m.schemas.map((s) => {
    const e = flattenFields(s.fields).find((x) => x.field.id === id);
    const notes: { t: string; g: string }[] = [];
    if (e && !prev && s !== m.schemas[0]) notes.push({ t: 'added', g: 'added' });
    if (e && prev) {
      if (prev.f.name !== e.field.name) notes.push({ t: `was ${prev.f.name}`, g: 'renamed' });
      if (typeToString(prev.f.type) !== typeToString(e.field.type)) notes.push({ t: `was ${typeToString(prev.f.type)}`, g: 'type' });
      if (prev.f.required !== e.field.required) notes.push({ t: e.field.required ? 'now required' : 'now optional', g: 'null' });
    }
    if (!e && prev) notes.push({ t: 'dropped', g: 'removed' });
    const out = { s, f: e?.field ?? null, path: e?.path ?? null, notes };
    prev = e ? { f: e.field, path: e.path } : null;
    return out;
  }).reverse();
}

// ---- small renderers ----------------------------------------------------------------------------------

function iconOf(t: IcebergType): [string, string, string?] {
  if (typeof t === 'string') return ['field', typeGlyph(t)];
  if (t.type === 'struct') return ['field', '{}', 'var(--vscode-charts-purple, #b180d7)'];
  if (t.type === 'list') return ['field', '[]', 'var(--vscode-charts-green, #89d185)'];
  return ['field', '⇢', 'var(--vscode-charts-orange, #d18616)'];
}

function typeChip(n: FNode) {
  const t = n.type;
  const text = typeof t === 'string' ? t : t.type === 'struct' ? `struct · ${t.fields.length}` : typeToString(t);
  const kind = typeof t === 'string' ? 'prim' : t.type;
  const type = n.changes.find((c) => c.kind === 'type');
  const chip = h('span', `stype st-${kind}`, type?.from ? h('span', 'stype-from', type.from) : null, type?.from ? el('span', 'stype-arrow', '→') : null, el('span', '', text));
  chip.title = typeToString(t);
  return chip;
}

function changeBadge(c: FieldChange) {
  const text = c.kind === 'renamed' || c.kind === 'moved' ? `${CHANGE_LABEL[c.kind]} from ${c.from?.split('.').pop()}` : c.kind === 'type' ? `${c.from} → ${c.to}` : CHANGE_LABEL[c.kind];
  const b = badge(text, `chg chg-${c.kind}`);
  b.title = changeText(c);
  return b;
}

function changeText(c: FieldChange) {
  switch (c.kind) {
    case 'added': return `Added as ${c.path}${c.to ? ` (${c.to})` : ''}`;
    case 'removed': return `Dropped: ${c.path}${c.from ? ` (${c.from})` : ''}`;
    case 'renamed': return `Renamed from ${c.from} to ${c.to}`;
    case 'moved': return `Moved from ${c.from} to ${c.to}`;
    case 'type': return `Type promoted from ${c.from} to ${c.to}`;
    case 'required': return 'Was optional, now required';
    case 'optional': return 'Was required, now optional';
    case 'doc': return `Doc changed from “${c.from}” to “${c.to}”`;
    case 'default': return `Write default changed from ${c.from} to ${c.to}`;
  }
}

function fmtValue(v: unknown) { return typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v); }

function withTitle<T extends HTMLElement>(e: T, title: string) { e.title = title; return e; }

function markText(text: string, q: string): (string | globalThis.Node)[] {
  if (!q) return [text];
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return [text];
  return [text.slice(0, i), el('mark', '', text.slice(i, i + q.length)), text.slice(i + q.length)];
}

export function schemaFor(ctx: Ctx, id: number | null): Schema | undefined {
  return ctx.meta.schemas.find((s) => s.schemaId === (id ?? ctx.meta.currentSchemaId));
}
