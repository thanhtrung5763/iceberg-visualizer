// Compares two schemas by field id, the way Iceberg tracks columns across renames and moves.
import type { FieldChange, Schema } from '../shared/model';
import { flattenFields, typeToString } from './metadata';

const primitive = (t: unknown) => (typeof t === 'string' ? t : (t as { type: string }).type);

export function diffSchemas(a: Schema, b: Schema): FieldChange[] {
  const before = new Map(flattenFields(a.fields).map((e) => [e.field.id, e]));
  const after = new Map(flattenFields(b.fields).map((e) => [e.field.id, e]));
  const out: FieldChange[] = [];
  for (const [id, e] of after) {
    const old = before.get(id);
    if (!old) { out.push({ kind: 'added', id, path: e.path, to: typeToString(e.field.type) }); continue; }
    if (old.field.name !== e.field.name) out.push({ kind: 'renamed', id, path: e.path, from: old.path, to: e.path });
    else if (old.parentId !== e.parentId) out.push({ kind: 'moved', id, path: e.path, from: old.path, to: e.path });
    const ta = primitive(old.field.type), tb = primitive(e.field.type);
    // Nested types compare by kind only: their children are diffed as fields of their own.
    if (ta !== tb)
      out.push({ kind: 'type', id, path: e.path, from: typeToString(old.field.type), to: typeToString(e.field.type) });
    if (old.field.required !== e.field.required) out.push({ kind: e.field.required ? 'required' : 'optional', id, path: e.path });
    if ((old.field.doc ?? '') !== (e.field.doc ?? '')) out.push({ kind: 'doc', id, path: e.path, from: old.field.doc ?? '', to: e.field.doc ?? '' });
    if (JSON.stringify(old.field.writeDefault) !== JSON.stringify(e.field.writeDefault))
      out.push({ kind: 'default', id, path: e.path, from: JSON.stringify(old.field.writeDefault ?? null), to: JSON.stringify(e.field.writeDefault ?? null) });
  }
  for (const [id, e] of before) if (!after.has(id)) out.push({ kind: 'removed', id, path: e.path, from: typeToString(e.field.type) });
  return out;
}

/** Field ids that changed between two schemas, by kind; used to colour the schema tree. */
export function changeMap(changes: FieldChange[]): Map<number, FieldChange[]> {
  const m = new Map<number, FieldChange[]>();
  for (const c of changes) m.set(c.id, [...(m.get(c.id) ?? []), c]);
  return m;
}
