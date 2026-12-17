import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dagNodesFrom, layoutDag, reachableFromRefs, type DagLayout, type DagNode } from '../../src/webview/svg/dag';
import type { Ref, Snapshot } from '../../src/shared/model';

let seq = 0;
function node(id: string, parentId: string | null, time: number, refs: DagNode['refs'] = []): DagNode {
  return { id, parentId, time, seq: ++seq, label: id, color: 'red', refs };
}
const lane = (l: DagLayout, id: string) => l.nodes.find((n) => n.id === id)!.lane;
const xOf = (l: DagLayout, id: string) => l.nodes.find((n) => n.id === id)!.x;
const opts = { xMode: 'sequence' as const, width: 1000, laneHeight: 30 };

describe('layoutDag', () => {
  it('puts the main lineage on lane 0 and a fork on lane 1', () => {
    seq = 0;
    const ns = [
      node('a', null, 1), node('b', 'a', 2), node('c', 'b', 3), node('d', 'c', 4, [{ name: 'main', type: 'branch' }]),
      node('x', 'b', 5), node('y', 'x', 6, [{ name: 'dev', type: 'branch' }]),
    ];
    const l = layoutDag(ns, opts);
    for (const id of ['a', 'b', 'c', 'd']) assert.equal(lane(l, id), 0, id);
    assert.equal(lane(l, 'x'), 1);
    assert.equal(lane(l, 'y'), 1);
    assert.equal(l.lanes, 2);
    assert.deepEqual(l.edges.find((e) => e.to === 'x'), { from: 'b', to: 'x', lane: 1 });
    assert.equal(l.nodes.find((n) => n.id === 'y')!.y, 45);
  });

  it('main wins lane 0 even when another branch is longer or listed first', () => {
    seq = 0;
    const ns = [
      node('a', null, 1), node('f1', 'a', 2), node('f2', 'f1', 3), node('f3', 'f2', 4, [{ name: 'feature', type: 'branch' }]),
      node('m1', 'a', 5, [{ name: 'main', type: 'branch' }]),
    ];
    const l = layoutDag(ns, opts);
    assert.equal(lane(l, 'a'), 0);
    assert.equal(lane(l, 'm1'), 0);
    assert.equal(lane(l, 'f3'), 1);
    assert.equal(layoutDag(ns, { ...opts, mainBranch: 'feature' }).nodes.find((n) => n.id === 'm1')!.lane, 1);
  });

  it('reuses a lane when x-ranges do not overlap', () => {
    seq = 0;
    const ns = [node('a', null, 1), node('b', 'a', 2), node('e1', 'b', 3, [{ name: 'early', type: 'branch' }])];
    for (let i = 0; i < 6; i++) ns.push(node(`m${i}`, i ? `m${i - 1}` : 'b', 4 + i));
    ns[ns.length - 1].refs.push({ name: 'main', type: 'branch' });
    ns.push(node('l1', 'm4', 20, [{ name: 'late', type: 'branch' }]));
    const l = layoutDag(ns, opts);
    assert.equal(lane(l, 'e1'), 1);
    assert.equal(lane(l, 'l1'), 1, 'late branch reuses lane 1');
    assert.equal(l.lanes, 2);
  });

  it('uses separate lanes for overlapping branches from the same fork point', () => {
    seq = 0;
    const ns = [
      node('a', null, 1), node('m', 'a', 2, [{ name: 'main', type: 'branch' }]),
      node('p', 'a', 3, [{ name: 'p', type: 'branch' }]), node('q', 'a', 4, [{ name: 'q', type: 'tag' }]),
    ];
    const l = layoutDag(ns, opts);
    assert.deepEqual([lane(l, 'p'), lane(l, 'q')], [1, 2]);
  });

  it('places chains no ref reaches after the ref lanes', () => {
    seq = 0;
    const ns = [
      node('a', null, 1), node('b', 'a', 2), node('c', 'b', 3), node('d', 'c', 4, [{ name: 'main', type: 'branch' }]),
      node('x', 'a', 5), node('y', 'x', 6, [{ name: 'dev', type: 'branch' }]),
      node('o1', 'b', 7), node('o2', 'o1', 8), // expired branch: still has a parent on main
      node('r1', null, 9), node('r2', 'r1', 10), // parent expired entirely
    ];
    const l = layoutDag(ns, opts);
    assert.equal(lane(l, 'y'), 1);
    assert.ok(lane(l, 'o1') >= 2 && lane(l, 'o2') === lane(l, 'o1'));
    assert.ok(lane(l, 'r1') >= 2 && lane(l, 'r2') === lane(l, 'r1'));
    assert.equal(l.edges.find((e) => e.to === 'o1')!.from, 'b');
    assert.ok(!l.edges.some((e) => e.to === 'r1'));
    const live = reachableFromRefs(ns);
    assert.deepEqual([...live].sort(), ['a', 'b', 'c', 'd', 'x', 'y']);
  });

  it('falls back to the current snapshot when there is no main branch', () => {
    seq = 0;
    const ns = [node('a', null, 1), node('b', 'a', 2), node('c', 'a', 3)];
    ns[1].current = true;
    const l = layoutDag(ns, opts);
    assert.equal(lane(l, 'b'), 0);
    assert.equal(lane(l, 'c'), 1);
  });

  it('sequence mode spaces evenly in order', () => {
    seq = 0;
    const ns = [node('a', null, 100), node('b', 'a', 100), node('c', 'b', 5000), node('d', 'c', 5001)];
    const l = layoutDag(ns, { ...opts, width: 348, padding: 24 });
    assert.deepEqual(['a', 'b', 'c', 'd'].map((id) => xOf(l, id)), [24, 124, 224, 324]);
    assert.equal(l.width, 348);
  });

  it('time mode keeps order and minimum spacing for identical timestamps', () => {
    seq = 0;
    const ns: DagNode[] = [node('s0', null, 0)];
    for (let i = 1; i < 31; i++) ns.push(node(`s${i}`, `s${i - 1}`, 1_000_000)); // 30 commits in one second
    ns.push(node('s31', 's30', 2_000_000, [{ name: 'main', type: 'branch' }]));
    // Shuffle the input: order must come from time then sequence number.
    const shuffled = [...ns].reverse();
    const l = layoutDag(shuffled, { xMode: 'time', width: 800, laneHeight: 30, minSpacing: 10, padding: 20 });
    const xs = ns.map((n) => xOf(l, n.id));
    for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= 10 - 1e-9, `gap ${i}: ${xs[i] - xs[i - 1]}`);
    assert.ok(Math.abs(xs[xs.length - 1] - 780) < 1e-6, 'fills the width');
    assert.ok(Math.abs((xs[1] - xs[0]) - (xs[31] - xs[30])) < 1e-6, 'equal time gaps get equal space');
    assert.deepEqual(l.nodes.map((n) => n.id), ns.map((n) => n.id));
  });

  it('time mode is proportional when there is room', () => {
    seq = 0;
    const ns = [node('a', null, 0), node('b', 'a', 100), node('c', 'b', 400)];
    const l = layoutDag(ns, { xMode: 'time', width: 440, laneHeight: 30, minSpacing: 5, padding: 20 });
    assert.deepEqual(['a', 'b', 'c'].map((id) => Math.round(xOf(l, id))), [20, 120, 420]);
  });

  it('grows wider than requested when minimum spacing does not fit', () => {
    seq = 0;
    const ns: DagNode[] = [node('n0', null, 0)];
    for (let i = 1; i < 50; i++) ns.push(node(`n${i}`, `n${i - 1}`, 0));
    for (const mode of ['time', 'sequence'] as const) {
      const l = layoutDag(ns, { xMode: mode, width: 200, laneHeight: 30, minSpacing: 16, padding: 10 });
      assert.equal(l.width, 10 + 49 * 16 + 10, mode);
    }
  });

  it('is pure and handles empty input and unknown parents', () => {
    seq = 0;
    assert.deepEqual(layoutDag([], opts).nodes, []);
    const ns = [node('a', 'gone', 1, [{ name: 'main', type: 'branch' }])];
    const copy = JSON.parse(JSON.stringify(ns));
    const l = layoutDag(ns, opts);
    assert.equal(l.edges.length, 0);
    assert.deepEqual(ns, copy);
  });
});

describe('dagNodesFrom', () => {
  it('maps snapshots and refs and dims unreachable snapshots', () => {
    const snap = (id: string, parentId: string | null, n: number): Snapshot => ({
      id, parentId, sequenceNumber: n, timestampMs: n * 1000, operation: 'append', summary: {}, manifestList: null, manifests: null, schemaId: 0, firstRowId: null, addedRows: null,
    });
    const refs: Ref[] = [{ name: 'main', snapshotId: '2', type: 'branch' }, { name: 'v1', snapshotId: '1', type: 'tag' }];
    const ns = dagNodesFrom([snap('1', null, 1), snap('2', '1', 2), snap('3', '1', 3)], refs, '2', () => 'blue');
    assert.deepEqual(ns.map((n) => [n.id, n.dim, n.current ?? false, n.refs.map((r) => r.name).join()]), [['1', false, false, 'v1'], ['2', false, true, 'main'], ['3', true, false, '']]);
  });
});
