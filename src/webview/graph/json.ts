// JSON → graph nodes (pure, unit-tested). An object becomes a card with one row per key: scalars show their
// value, nested objects and arrays show `{n}` / `[n]` and link to a child card. An array becomes a card whose
// rows are its scalar items and whose object or array items are child cards, titled by an obvious name field
// when there is one. Ids are JSON-pointer paths under `$` (e.g. `$/snapshots/0`), so callers can address a
// value's card without searching.
import type { GNode, GRow, Scalar } from './graph';
import { MAX_TEXT, shorten } from './layout';

export interface JsonGraphOpts {
  /** Title of the root card (default "root"). */
  rootTitle?: string;
  /** Prefix for every id, to keep several graphs apart. */
  idPrefix?: string;
  /** Items shown per array (default 100); the rest become one 'more' card. */
  maxArrayItems?: number;
  /** Cards deeper than this (root = 0) start collapsed. */
  collapseDepth?: number;
}
/** What jsonToGraph puts in GNode.data. */
export interface JsonNodeData {
  /** Path from the root value. */
  path: (string | number)[];
  /** The value the card shows (for a 'more' card, the array). */
  value: unknown;
  /** For a 'more' card: index of the first item it stands for, and how many. */
  more?: { from: number; count: number };
}

/** Decimal strings of more than 15 digits: 64-bit ids kept as strings by a lossless parser. */
export const isBigIntString = (v: unknown): boolean => typeof v === 'string' && /^-?\d{16,}$/.test(v);

const isContainer = (v: unknown): v is object => typeof v === 'object' && v !== null;
const pointer = (key: string | number) => '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1');

/** A row for a scalar value: coloured by type, long strings shortened with the full text on hover. */
export function scalarRow(key: string, v: Scalar): GRow {
  if (v === null) return { key, value: null, kind: 'null' };
  if (typeof v === 'number') return { key, value: v, kind: 'number' };
  if (typeof v === 'boolean') return { key, value: v, kind: 'boolean' };
  if (isBigIntString(v)) return { key, value: v, kind: 'number' };
  if (v.length > MAX_TEXT) return { key, value: v, display: shorten(v), kind: 'string', title: v };
  return { key, value: v, kind: 'string' };
}

/** Coerces non-JSON leaves (undefined, functions, bigint) to scalars. */
function toScalar(v: unknown): Scalar {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return v.toString();
  return v === undefined ? null : String(v);
}

const shortId = (v: unknown) => { const s = String(v); return s.length > 12 ? s.slice(0, 8) + '…' : s; };

/** A friendlier title for an array item, from an obvious name field. */
export function friendlyTitle(item: object): string | null {
  const o = item as Record<string, unknown>;
  const scalar = (k: string) => (k in o && !isContainer(o[k]) && o[k] !== null && o[k] !== '' ? o[k] : undefined);
  if (scalar('name') !== undefined) return shorten(String(o.name), 40);
  if (scalar('snapshot-id') !== undefined) return `snapshot ${shortId(o['snapshot-id'])}`;
  if (scalar('schema-id') !== undefined) return `schema ${o['schema-id']}`;
  if (scalar('spec-id') !== undefined) return `spec ${o['spec-id']}`;
  if (scalar('order-id') !== undefined) return `sort order ${o['order-id']}`;
  if (scalar('id') !== undefined) return `id ${shortId(o.id)}`;
  return null;
}

export function jsonToGraph(value: unknown, opts: JsonGraphOpts = {}): { nodes: GNode[]; root: string } {
  const prefix = opts.idPrefix ?? '';
  const max = Math.max(0, opts.maxArrayItems ?? 100);
  const collapseDepth = opts.collapseDepth ?? Infinity;
  const nodes: GNode[] = [];

  const visit = (v: object, id: string, title: string, key: string, path: (string | number)[], depth: number, badge?: string): void => {
    const node: GNode = { id, title, kind: Array.isArray(v) ? 'array' : 'object', rows: [], children: [], data: { path, value: v } satisfies JsonNodeData };
    if (badge) node.badge = badge;
    nodes.push(node);
    const later: (() => void)[] = [];
    const child = (cv: object, ck: string | number, ctitle: string, cbadge?: string) => {
      const cid = id + pointer(ck);
      node.children.push(cid);
      later.push(() => visit(cv, cid, ctitle, String(ck), [...path, ck], depth + 1, cbadge));
      return cid;
    };

    if (Array.isArray(v)) {
      const shown = Math.min(v.length, max);
      for (let i = 0; i < shown; i++) {
        const item: unknown = v[i];
        if (!isContainer(item)) { node.rows.push(scalarRow(String(i), toScalar(item))); continue; }
        const friendly = Array.isArray(item) ? null : friendlyTitle(item);
        child(item, i, friendly ?? `${key}[${i}]`, friendly ? `#${i}` : undefined);
      }
      if (v.length > shown) {
        const cid = `${id}/…${shown}`;
        node.children.push(cid);
        const count = v.length - shown;
        nodes.push({ id: cid, title: `… ${count} more`, kind: 'more', rows: [], children: [],
          data: { path, value: v, more: { from: shown, count } } satisfies JsonNodeData });
      }
    } else {
      for (const [k, cv] of Object.entries(v)) {
        if (!isContainer(cv)) { node.rows.push(scalarRow(k, toScalar(cv))); continue; }
        const arr = Array.isArray(cv);
        const n = arr ? cv.length : Object.keys(cv).length;
        if (n === 0) { node.rows.push({ key: k, display: arr ? '[]' : '{}', kind: 'muted' }); continue; }
        const cid = child(cv, k, arr ? `${k} [${n}]` : k);
        node.rows.push({ key: k, display: arr ? `[${n}]` : `{${n}}`, child: cid, kind: 'link' });
      }
    }
    if (depth > collapseDepth && node.children.length) node.collapsed = true;
    for (const f of later) f();
  };

  const root = `${prefix}$`;
  const title = opts.rootTitle ?? 'root';
  if (isContainer(value)) {
    visit(value, root, Array.isArray(value) ? `${title} [${value.length}]` : title, title, [], 0);
  } else {
    nodes.push({ id: root, title, kind: 'object', rows: [scalarRow('value', toScalar(value))], children: [], data: { path: [], value } satisfies JsonNodeData });
  }
  return { nodes, root };
}
