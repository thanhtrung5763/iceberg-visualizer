import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseJsonLossless } from '../../src/core/json';
import type { GNode } from '../../src/webview/graph/graph';
import { jsonToGraph } from '../../src/webview/graph/json';
import {
  displayValue, HEADER_H, layoutTree, MAX_W, measureNode, MIN_W, orderedChildren, PAD_B, ROW_H, shorten, type Size,
} from '../../src/webview/graph/layout';

const byId = (nodes: GNode[]) => new Map(nodes.map((n) => [n.id, n]));

describe('jsonToGraph', () => {
  it('puts scalars in rows and nested values in child nodes', () => {
    const { nodes, root } = jsonToGraph({ a: 1, s: 'x', b: true, n: null, o: { k: 2 }, arr: [1, 2, 3], e: [], eo: {} }, { rootTitle: 'meta' });
    const m = byId(nodes);
    const r = m.get(root)!;
    assert.equal(root, '$');
    assert.equal(r.title, 'meta');
    assert.deepEqual(r.rows.map((x) => [x.key, displayValue(x), x.kind]), [
      ['a', '1', 'number'], ['s', 'x', 'string'], ['b', 'true', 'boolean'], ['n', 'null', 'null'],
      ['o', '{1}', 'link'], ['arr', '[3]', 'link'], ['e', '[]', 'muted'], ['eo', '{}', 'muted'],
    ]);
    assert.deepEqual(r.children, ['$/o', '$/arr']);
    assert.equal(r.rows[4].child, '$/o');
    assert.equal(m.get('$/o')!.title, 'o');
    const arr = m.get('$/arr')!;
    assert.equal(arr.title, 'arr [3]');
    assert.equal(arr.kind, 'array');
    assert.deepEqual(arr.rows.map((x) => [x.key, x.value]), [['0', 1], ['1', 2], ['2', 3]]);
    assert.deepEqual(arr.children, []);
    assert.deepEqual((m.get('$/o')!.data as { path: unknown[] }).path, ['o']);
  });

  it('makes object items of arrays children with friendly titles', () => {
    const { nodes } = jsonToGraph({
      snapshots: [{ 'snapshot-id': '4096123456789012345', x: 1 }, { 'snapshot-id': 7 }],
      schemas: [{ 'schema-id': 0 }], specs: [{ 'spec-id': 1 }], orders: [{ 'order-id': 2 }],
      fields: [{ id: 1, name: 'ts' }], things: [{ id: 9 }], plain: [{ x: 1 }, [1, 2]],
    });
    const m = byId(nodes);
    assert.equal(m.get('$/snapshots/0')!.title, 'snapshot 40961234…');
    assert.equal(m.get('$/snapshots/0')!.badge, '#0');
    assert.equal(m.get('$/snapshots/1')!.title, 'snapshot 7');
    assert.equal(m.get('$/schemas/0')!.title, 'schema 0');
    assert.equal(m.get('$/specs/0')!.title, 'spec 1');
    assert.equal(m.get('$/orders/0')!.title, 'sort order 2');
    assert.equal(m.get('$/fields/0')!.title, 'ts');
    assert.equal(m.get('$/things/0')!.title, 'id 9');
    assert.equal(m.get('$/plain/0')!.title, 'plain[0]');
    assert.equal(m.get('$/plain/1')!.title, 'plain[1]');
    assert.equal(m.get('$/plain/1')!.kind, 'array');
    assert.deepEqual(m.get('$/snapshots')!.children, ['$/snapshots/0', '$/snapshots/1']);
    assert.deepEqual(m.get('$/snapshots')!.rows, []);
  });

  it('caps arrays with a single "more" node', () => {
    const items = Array.from({ length: 250 }, (_, i) => (i % 2 ? { i } : i));
    const { nodes, root } = jsonToGraph(items, { maxArrayItems: 10, rootTitle: 'list' });
    const m = byId(nodes);
    const r = m.get(root)!;
    assert.equal(r.title, 'list [250]');
    assert.equal(r.rows.length, 5);
    assert.equal(r.children.length, 6);
    const more = m.get(r.children[5])!;
    assert.equal(more.kind, 'more');
    assert.equal(more.title, '… 240 more');
    assert.deepEqual((more.data as { more: unknown }).more, { from: 10, count: 240 });
    assert.equal(nodes.length, 1 + 5 + 1);
    assert.equal(jsonToGraph(Array.from({ length: 100 }, () => ({}))).nodes.length, 101, 'default cap is 100');
  });

  it('shortens long strings and keeps the full value on hover', () => {
    const long = 's3://bucket/warehouse/db/table/data/ts_day=2026-03-01/00000-0-0c3f6b1e-2f5d-4b8a-9e0f.parquet';
    const row = jsonToGraph({ path: long }).nodes[0].rows[0];
    assert.equal(row.value, long);
    assert.equal(row.title, long);
    assert.ok(row.display!.length <= 60);
    assert.ok(row.display!.startsWith('s3://bucket') && row.display!.endsWith('.parquet') && row.display!.includes('…'));
    assert.equal(shorten('abc', 60), 'abc');
  });

  it('renders big-integer strings as numbers', () => {
    const rows = jsonToGraph({ id: '3612347488909887341', neg: '-1234567890123456', short: '123', word: 'x' }).nodes[0].rows;
    assert.deepEqual(rows.map((r) => r.kind), ['number', 'number', 'string', 'string']);
    assert.equal(displayValue(rows[0]), '3612347488909887341');
  });

  it('collapses nodes deeper than collapseDepth and prefixes ids', () => {
    const { nodes, root } = jsonToGraph({ a: { b: { c: { d: 1 } } } }, { collapseDepth: 1, idPrefix: 'x:' });
    const m = byId(nodes);
    assert.equal(root, 'x:$');
    assert.ok(!m.get('x:$')!.collapsed);
    assert.ok(!m.get('x:$/a')!.collapsed);
    assert.equal(m.get('x:$/a/b')!.collapsed, true);
    assert.ok(!m.get('x:$/a/b/c')!.collapsed, 'leaf objects have nothing to collapse');
  });

  it('escapes keys in ids and handles scalar roots', () => {
    const { nodes } = jsonToGraph({ 'a/b': { x: 1 }, 'c~d': [{}] });
    assert.ok(byId(nodes).has('$/a~1b'));
    assert.ok(byId(nodes).has('$/c~0d'));
    const s = jsonToGraph(42);
    assert.equal(s.nodes.length, 1);
    assert.equal(s.nodes[0].rows[0].value, 42);
  });

  it('converts real table metadata', () => {
    const dir = path.join(__dirname, '../test/fixtures/v2_evolution/metadata');
    const file = fs.readdirSync(dir).filter((f) => f.endsWith('.metadata.json')).sort().pop()!;
    const meta = parseJsonLossless(fs.readFileSync(path.join(dir, file), 'utf8'));
    const { nodes, root } = jsonToGraph(meta, { rootTitle: file });
    const m = byId(nodes);
    const r = m.get(root)!;
    const cur = r.rows.find((x) => x.key === 'current-snapshot-id')!;
    assert.equal(cur.kind, 'number');
    assert.equal(typeof cur.value, 'string', 'int64 ids stay exact strings');
    const snaps = m.get('$/snapshots')!;
    assert.ok(snaps.children.length > 0);
    assert.match(m.get(snaps.children[0])!.title, /^snapshot \d/);
    assert.ok(m.has(`${snaps.children[0]}/summary`));
    for (const n of nodes) for (const row of n.rows) if (row.child) assert.ok(n.children.includes(row.child));
  });
});

describe('measureNode', () => {
  const node = (rows: [string, string][], title = 't'): GNode => ({ id: 'n', title, kind: 'object', children: [], rows: rows.map(([key, value]) => ({ key, value })) });
  it('clamps the width', () => {
    assert.equal(measureNode(node([])).w, MIN_W);
    assert.equal(measureNode(node([['k', 'x'.repeat(500)]])).w, MAX_W);
    assert.equal(measureNode(node([], 'T'.repeat(300))).w, MAX_W);
    const mid = measureNode(node([['key', 'x'.repeat(30)]])).w;
    assert.ok(mid > MIN_W && mid < MAX_W, String(mid));
  });
  it('grows with rows and status rows', () => {
    assert.equal(measureNode(node([])).h, HEADER_H);
    assert.equal(measureNode(node([['a', '1'], ['b', '2']])).h, HEADER_H + 2 * ROW_H + PAD_B);
    assert.equal(measureNode(node([['a', '1']]), 1).h, HEADER_H + 2 * ROW_H + PAD_B);
  });
  it('is deterministic and widens for longer text', () => {
    const a = node([['key', 'value-one']]);
    assert.deepEqual(measureNode(a), measureNode(a));
    assert.ok(measureNode(node([['key', 'v'.repeat(40)]])).w > measureNode(node([['key', 'v'.repeat(20)]])).w);
  });
});

// ---- layoutTree ------------------------------------------------------------------------------------

function mk(id: string, children: string[] = [], extra: Partial<GNode> = {}): GNode {
  return { id, title: id, kind: 'object', rows: [], children, ...extra };
}
function sizesFor(nodes: Map<string, GNode>, h: (id: string) => number = () => 40, w: (id: string) => number = () => 200): Map<string, Size> {
  return new Map([...nodes.keys()].map((id) => [id, { w: w(id), h: h(id) }]));
}
function assertNoOverlap(pos: Map<string, { x: number; y: number }>, sizes: Map<string, Size>, gap = 0): void {
  const ids = [...pos.keys()];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = pos.get(ids[i])!, b = pos.get(ids[j])!, sa = sizes.get(ids[i])!, sb = sizes.get(ids[j])!;
      const overlapX = a.x < b.x + sb.w && b.x < a.x + sa.w;
      const overlapY = a.y < b.y + sb.h + gap && b.y < a.y + sa.h + gap;
      assert.ok(!(overlapX && overlapY), `${ids[i]} overlaps ${ids[j]}`);
    }
  }
}
const centre = (pos: Map<string, { x: number; y: number }>, sizes: Map<string, Size>, id: string) => pos.get(id)!.y + sizes.get(id)!.h / 2;

/** Random tree with variable heights. */
function randomTree(seed: number, count: number): Map<string, GNode> {
  let s = seed;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  const nodes = new Map<string, GNode>([['n0', mk('n0')]]);
  for (let i = 1; i < count; i++) {
    const parent = `n${Math.floor(rand() * i)}`;
    nodes.set(`n${i}`, mk(`n${i}`));
    nodes.get(parent)!.children.push(`n${i}`);
  }
  return nodes;
}

describe('layoutTree', () => {
  it('places columns by depth and centres parents on their children', () => {
    const nodes = byId([mk('r', ['a', 'b', 'c']), mk('a'), mk('b'), mk('c')]);
    const sizes = sizesFor(nodes, () => 40, (id) => (id === 'b' ? 300 : 200));
    const l = layoutTree(nodes, 'r', sizes, { gapX: 50, gapY: 10 });
    assert.equal(l.pos.get('r')!.x, 0);
    for (const id of ['a', 'b', 'c']) assert.equal(l.pos.get(id)!.x, 250);
    assert.deepEqual(['a', 'b', 'c'].map((id) => l.pos.get(id)!.y), [0, 50, 100]);
    assert.equal(centre(l.pos, sizes, 'r'), 70);
    assert.equal(l.width, 250 + 300);
    assert.equal(l.height, 140);
    assert.deepEqual(l.order, ['r', 'a', 'b', 'c']);
    assert.equal(l.parent.get('b'), 'r');
  });

  it('handles variable heights without overlaps and keeps parents centred', () => {
    const nodes = randomTree(42, 300);
    const sizes = sizesFor(nodes, (id) => 30 + (Number(id.slice(1)) * 37) % 200);
    const l = layoutTree(nodes, 'n0', sizes, { gapY: 12 });
    assert.equal(l.pos.size, 300);
    assertNoOverlap(l.pos, sizes, 11);
    for (const [id, kids] of l.kids) {
      if (!kids.length) continue;
      const top = l.pos.get(kids[0])!.y;
      const last = kids[kids.length - 1];
      const bottom = l.pos.get(last)!.y + sizes.get(last)!.h;
      assert.ok(Math.abs(centre(l.pos, sizes, id) - (top + bottom) / 2) <= 1, `${id} centred`);
    }
    for (const [id, p] of l.pos) assert.ok(p.y >= 0 && p.y + sizes.get(id)!.h <= l.height, `${id} inside`);
  });

  it('packs subtrees by contour, not by bounding box', () => {
    // a has a tall deep subtree, b is a single leaf: b may sit beside a's grandchildren.
    const nodes = byId([mk('r', ['a', 'b']), mk('a', ['a1', 'a2', 'a3', 'a4']), mk('a1'), mk('a2'), mk('a3'), mk('a4'), mk('b')]);
    const sizes = sizesFor(nodes);
    const l = layoutTree(nodes, 'r', sizes, { gapY: 10 });
    assertNoOverlap(l.pos, sizes);
    assert.equal(l.pos.get('b')!.y - (l.pos.get('a')!.y + 40), 10, 'b directly below a');
  });

  it('hides descendants of collapsed nodes and hidden rows', () => {
    const nodes = byId([mk('r', ['a', 'b']), mk('a', ['a1'], { collapsed: true }), mk('a1', ['a2']), mk('a2'), mk('b', ['b1']), mk('b1')]);
    const sizes = sizesFor(nodes);
    let l = layoutTree(nodes, 'r', sizes);
    assert.deepEqual([...l.pos.keys()].sort(), ['a', 'b', 'b1', 'r']);
    l = layoutTree(nodes, 'r', sizes, { hidden: new Set(['b']) });
    assert.deepEqual([...l.pos.keys()].sort(), ['a', 'r']);
    nodes.get('r')!.collapsed = true;
    l = layoutTree(nodes, 'r', sizes);
    assert.deepEqual([...l.pos.keys()], ['r']);
    assert.equal(l.height, 40);
  });

  it('is deterministic and skips missing children and cycles', () => {
    const nodes = byId([mk('r', ['a', 'zz']), mk('a', ['r', 'b']), mk('b', ['a'])]);
    const sizes = sizesFor(nodes);
    const l1 = layoutTree(nodes, 'r', sizes);
    const l2 = layoutTree(nodes, 'r', sizes);
    assert.deepEqual([...l1.pos], [...l2.pos]);
    assert.deepEqual(l1.order, ['r', 'a', 'b']);
    assert.equal(layoutTree(nodes, 'nope', sizes).order.length, 0);
  });

  it('orders header-linked children before row-linked ones, rows in row order', () => {
    const p = mk('p', ['x', 'y', 'z', 'w'], { rows: [{ key: 'z', child: 'z' }, { key: 'x', child: 'x' }] });
    const nodes = byId([p, mk('x'), mk('y'), mk('z'), mk('w')]);
    assert.deepEqual(orderedChildren(p, nodes), ['y', 'w', 'z', 'x']);
  });

  it('measures nodes without given sizes and lays out 2,000 nodes quickly', () => {
    const nodes = randomTree(7, 2000);
    const t0 = performance.now();
    const l = layoutTree(nodes, 'n0', new Map());
    const ms = performance.now() - t0;
    assert.equal(l.order.length, 2000);
    assert.ok(ms < 500, `${ms}ms`);
    const sizes = new Map([...nodes.values()].map((n) => [n.id, measureNode(n)]));
    assertNoOverlap(l.pos, sizes);
  });
});
