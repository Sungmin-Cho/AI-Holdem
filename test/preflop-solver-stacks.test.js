// #498 PR-B2a (DESIGN §12.2–§12.4): a stack per seat. The spec takes them and names them in its hash; the tree v2 asks
// no seat again once all its chips are in (rule 10) and ends in a showdown when a seat in the pot is all-in, whatever
// the others keep behind (rule 11: the mixed end, pots by layers, no EQR); trees of equal stacks are the trees of v1;
// chip EV adds up to zero on trees with mixed ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { capAt } from '../training/preflop-solver/caps.js';
import { familiesOf } from '../training/preflop-solver/solver.js';
import { canonicalJson, sha256Hex, specHash } from '../training/preflop-solver/identity.js';
import { tableModelIdentity, independentModel, jointModel } from '../training/preflop-solver/model.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { LOWRANK_TERMS, TREE_VERSION } from '../training/preflop-solver/versions.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';

const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
const ZERO = 1e-9;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

const resolved = (stacks, { ante = 100, ...extra } = {}) => resolveSpec({ schema: 1, seats: stacks.length, stacks, ante, ...extra });
/**
 * A tree of `stacks` built from a spec resolved with every seat on the largest stack: what the tree reads of a spec are
 * its fields, so stacks the spec does not take (below 15 BB) can be built here, as the pushfold tests of
 * test/preflop-solver-tree.test.js build per-seat stacks.
 */
const handMade = (stacks, ante = 100) => {
  const { spec, tables } = resolveSpec({ schema: 1, seats: stacks.length, stacks: new Array(stacks.length).fill(Math.max(...stacks)), ante });
  return buildTree({ ...spec, stacks: Object.freeze([...stacks]) }, tables);
};
const allInSeat = (tree, t) => t.inSeats.some((seat) => t.live[seat] === tree.live[seat]);
/** A seat asked to act with all its chips already in (its fold would give up only what it put in). */
const askedAllIn = (tree) => tree.nodes.filter((node) => node.foldPay - (node.seat === tree.seats - 1 ? tree.ante : 0) === tree.live[node.seat]);

// --- S1: the spec

test('B2a S1: the spec takes a stack per seat; the hash names the stacks and their seats', () => {
  const { spec } = resolved([10000, 10000, 10000, 1500]);
  assert.deepEqual(spec.stacks, [10000, 10000, 10000, 1500]);
  const identity = tableModelIdentity({ kind: 'independent', classes: 169, pins: PINS });
  const hashOf = (stacks) => {
    const { spec: s, tables } = resolved(stacks);
    return specHash(s, tables, identity, { exact: false, rank: LOWRANK_TERMS });
  };
  const hashes = [[10000, 10000, 10000, 1500], [1500, 10000, 10000, 10000], [10000, 10000, 10000, 10000], [10000, 10000, 10000, 1501]].map(hashOf);
  assert.equal(new Set(hashes).size, 4);
  // every stack is still from 15 to 100 big blinds
  for (const stacks of [[10000, 1499], [10001, 1500]]) assert.throws(() => resolved(stacks), { code: 'PREFLOP_SPEC_INVALID' });
});

// --- S2: the tree v2

test('B2a S2 rule 11: a short stack that calls all-in ends the betting in a showdown with a main and a side pot', () => {
  const tree = handMade([10000, 10000, 10000, 1500]);
  assert.deepEqual(tree.live, [10000, 10000, 10000, 1400]);
  const end = tree.terminals.find((t) => t.history === '0f 1r230 2r920 3c 1r3036 2c 3c');
  assert.ok(end, 'the end state exists');
  assert.equal(end.kind, 'allin');
  assert.deepEqual(end.inSeats, [1, 2, 3]);
  assert.deepEqual([...end.live], [0, 3036, 3036, 1400]);
  const state = endState(tree, end);
  assert.equal(state.flop, null, 'no EQR, no SPR');
  assert.deepEqual(state.pots.map((pot) => [[...pot.eligible], pot.size]), [[[1, 2, 3], 4300], [[1, 2], 3272]]);
  assert.deepEqual([...state.debits], [0, 3036, 3036, 1500]);
  // the deep seats keep 6964 chips that nobody bets
  assert.deepEqual([1, 2].map((seat) => tree.live[seat] - end.live[seat]), [6964, 6964]);
});

test('B2a S2 rule 11: no flop end has a seat with all its chips in, no end has more than three seats, and every end state has its pots', () => {
  for (const [stacks, ante] of [
    [[10000, 10000, 1500], 100], [[10000, 10000, 10000, 1500], 100], [[1500, 10000, 10000, 10000, 10000, 10000], 100],
    [[10000, 10000, 10000, 1500, 10000, 10000], 0], [[3000, 10000, 5000, 1500, 10000, 7000, 2000, 10000, 4000], 100],
  ]) {
    const tree = handMade(stacks, ante);
    let mixed = 0;
    for (const t of tree.terminals) {
      // the kernel values an end of at most three seats, and no end has more seats than the cap of its level: a seat all-in
      // stays counted against the caps (rule 10 b)
      if (t.kind !== 'fold') {
        assert.ok(t.inSeats.length <= Math.min(3, capAt(tree.caps, t.level)), `${JSON.stringify(stacks)} "${t.history}": ${t.inSeats.length} seats in the pot at level ${t.level}`);
      }
      if (t.kind === 'flop') assert.ok(!allInSeat(tree, t), `${JSON.stringify(stacks)} "${t.history}": a flop end with a seat all-in`);
      if (t.kind === 'allin' && t.inSeats.some((seat) => t.live[seat] < tree.live[seat])) mixed += 1;
      const state = endState(tree, t);
      const total = sum(state.pots.map((pot) => pot.size));
      assert.equal(total, sum(t.live) + tree.ante, `${JSON.stringify(stacks)} "${t.history}": the pots hold every chip put in`);
    }
    assert.ok(mixed > 0, `${JSON.stringify(stacks)}: the tree has mixed ends`);
  }
});

test('B2a S2 rule 11: a mixed end of one pot (the short stack calls exactly all it has) is an all-in end, not a flop end with nothing behind', () => {
  const { spec, tables } = resolved([10000, 10000, 10000, 1687]);
  const tree = buildTree(spec, tables);
  assert.equal(tree.live[3], 1587);
  const end = tree.terminals.find((t) => t.history === '0r230 1r690 2r1587 3c 0f 1c');
  assert.ok(end, 'the end state exists');
  assert.equal(end.kind, 'allin');
  assert.deepEqual([...end.live], [230, 1587, 1587, 1587]);
  const state = endState(tree, end);
  assert.equal(state.flop, null, 'no EQR, no SPR');
  assert.deepEqual(state.pots.map((pot) => [[...pot.eligible], pot.size]), [[[1, 2, 3], 5091]]);
});

test('B2a S2 rule 11 needs two seats in the pot: a shove that is folded to is a fold end, not a showdown (what the tree-v2 sentence says)', () => {
  const { spec, tables } = resolved([2000, 1500], { ante: 0 });
  const tree = buildTree(spec, tables);
  const folded = tree.terminals.find((t) => t.history === '0a 1f');
  assert.equal(folded.kind, 'fold');
  assert.deepEqual([...folded.inSeats], [0]);
  assert.equal(folded.live[0], 2000, 'the shover has all its chips in');
  const called = tree.terminals.find((t) => t.history === '0a 1c');
  assert.equal(called.kind, 'allin');
  assert.deepEqual([...called.inSeats], [0, 1]);
});

test('B2a S2 rule 10 (b), in range: a seat all-in by a call stays counted after a shove, so the caps fold a later caller by force', () => {
  const tree = handMade([10000, 10000, 10000, 1500]);
  // 4 seats: caps 3 at every level; the big blind (1400 live) calls the four-bet all-in, the button shoves, the cutoff calls
  const shove = '0r230 1r690 2r1587 3c 0a 1c';
  assert.ok(!tree.nodes.some((node) => node.history === shove), 'nobody decides after the call: seat 2 may only fold');
  const forced = tree.forced.find((f) => f.history === shove);
  assert.ok(forced, 'a forced fold');
  const four = tree.nodes.find((node) => node.history === '0r230 1r690');
  assert.equal(forced.seat, 2);
  assert.equal(forced.edge, four.edge0 + four.actions.indexOf('r1587'), 'on the edge of its four-bet');
  assert.equal(forced.pay, 1587);
  const end = tree.terminals.find((t) => t.history === shove);
  assert.ok(end, 'the end state after the call, the big blind in without a decision');
  assert.equal(end.kind, 'allin');
  assert.deepEqual(end.inSeats, [0, 1, 3]);
  assert.deepEqual(endState(tree, end).pots.map((pot) => [[...pot.eligible], pot.size]), [[[0, 1, 3], 5700], [[0, 1], 17387]]);
  assert.ok(tree.terminals.every((t) => t.kind === 'fold' || t.inSeats.length <= 3));
});

test('B2a S2 rule 10: a seat with all its chips in is not asked again (stacks below the range, from a hand-made spec)', () => {
  const tree = handMade([1100, 9200, 7600, 500, 6700, 3100]);
  assert.deepEqual(askedAllIn(tree).map((node) => node.history), []);
  // seat 3 calls 690 with 500 and is all-in; after the raise it is in without a decision
  const after = '0f 1r230 2r690 3c 4f 5f 1r2277';
  assert.ok(tree.nodes.some((node) => node.history === after && node.seat === 2), 'seat 2 decides after the raise');
  const end = tree.terminals.find((t) => t.history === `${after} 2c`);
  assert.ok(end, 'the end state after seat 2 calls exists');
  assert.equal(end.kind, 'allin');
  assert.deepEqual(end.inSeats, [1, 2, 3]);
  assert.equal(end.live[3], 500);
  const fold = tree.terminals.find((t) => t.history === `${after} 2f`);
  assert.ok(fold && fold.kind === 'allin' && fold.inSeats.join() === '1,3', 'after seat 2 folds, seats 1 and 3 show down');
});

/** The tree hash of tree.js with another version: the same fields, so v1's pinned hashes check that v2 kept the tree. */
const hashWith = (tree, spec, tables, version) => sha256Hex(canonicalJson({
  version,
  shape: spec.tree.shape,
  stacks: [...tree.stacks],
  ante: spec.ante,
  antePaid: tree.ante,
  sizesHash: tables.sizesHash,
  caps: [...tree.caps],
  nodes: tree.nodes.map((node) => [node.seat, node.actions, node.prev]),
  terminals: tree.terminals.map((t) => [t.kind, t.live, t.inMask]),
  forced: tree.forced.map((f) => [f.seat, f.edge, f.pay]),
}));

test('B2a S2: equal stacks reach neither rule, and their 576 trees are the trees v1 made (their hashes under version 1)', () => {
  // the digest of the 576 tree hashes main made before v2 (tree v1, e7aa9e44), one hash a line in this order
  const digest = createHash('sha256');
  let trees = 0;
  let overCap = 0;
  for (let seats = 2; seats <= 9; seats += 1) {
    for (let bb = 15; bb <= 100; bb += 5) {
      for (const ante of [0, 10, 50, 100]) {
        const { spec, tables } = resolved(new Array(seats).fill(bb * 100), { ante });
        const tree = buildTree(spec, tables);
        const label = `${seats} seats ${bb}BB ante ${ante}`;
        assert.deepEqual(askedAllIn(tree).map((node) => node.history), [], label);
        assert.equal(tree.terminals.filter((t) => t.kind === 'flop' && allInSeat(tree, t)).length, 0, label);
        digest.update(`${hashWith(tree, spec, tables, 1)}\n`);
        overCap += tree.terminals.filter((t) => t.kind !== 'fold' && t.inSeats.length > capAt(tree.caps, t.level)).length;
        trees += 1;
      }
    }
  }
  assert.equal(trees, 576);
  assert.equal(digest.digest('hex'), '596e2ea20c2a130610de91afc8a1bd1824a8fafe75626554c066b82ef21b79aa');
  assert.equal(overCap, 0, 'no end has more seats than the cap of its level');
});

// the six tree-v1 hashes test/preflop-solver-tree.test.js pinned before v2 (#498 PR-A)
const TREE_V1_HASHES = [
  [2, 15, '8f0456afdbf3af5a51601421f38889ca2011e4c95c39bd1b0d9b6f1ebedb6f92'],
  [2, 100, '361f33e24e810cb645b770c60f3fe3ad689bbea18eeccdf81902c6e9e39d8566'],
  [6, 15, '7550b18cfff278b73b6f5989d9d8d9405a497d87f2244c356bb177e932449cc2'],
  [6, 100, '71e1e4ef4502d9ec75c0656fb3ca7f1f12f64fbef7b59aa6deef7f2ad2e91f72'],
  [9, 15, '47798ad90e2d2add0fc209e1138de96787bd061c7fd0663614d8077fdeb0aaf0'],
  [9, 100, '292b30326dec0ee3c2ecf7f835614753ebeb4cd258f5bf57d13805e7a909a220'],
];

test('B2a S2: the tree is version 2, and a tree of equal stacks is the tree v1 made (its hash under version 1)', () => {
  assert.equal(TREE_VERSION, 2);
  for (const [seats, bb, v1] of TREE_V1_HASHES) {
    const { spec, tables } = resolved(new Array(seats).fill(bb * 100));
    const tree = buildTree(spec, tables);
    assert.equal(tree.version, 2);
    assert.equal(hashWith(tree, spec, tables, 1), v1, `${seats} seats ${bb}BB: the v1 tree`);
    assert.equal(tree.hash, hashWith(tree, spec, tables, 2), `${seats} seats ${bb}BB: the hash names version 2`);
  }
});

// --- S3: chip EV adds up to zero with mixed ends

const C20 = independentModel(modelSnapshot(p2IndependentModel(independentInput(20, 9))));

test('B2a S3: the 16-term path is pinned: a per-seat four-seat solve on 20 classes (rank 16, mixed ends) gives the blocks it gave', () => {
  // (B5's independent case has five classes, rank 5: a change to the 16th term alone passes it; this one does not)
  const model = independentModel(modelSnapshot(p2IndependentModel(independentInput(20, 7))));
  const { spec, tables } = resolved([10000, 10000, 10000, 1500], { maxIterations: 12, gainTarget: 1e-12, eqr: 'none' });
  const solver = createPreflopSolver(spec, tables, model, { exact: false });
  while (!solver.step(4).done);
  const bytes = encodeResult(solver.result());
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  assert.ok(header.abstraction.includes('three-way-rank-16'), header.abstraction.join(','));
  assert.equal(header.iterations, 12);
  assert.equal(createHash('sha256').update(bytes.subarray(12 + length)).digest('hex'), '3a019f74e543f89c1bd0e00c3be9799e3b66e92108a74d657e9cc372dcd61917');
});

test('B2a S3: chip EV adds up to zero and every gain is at least zero on per-seat trees with mixed ends (exact and 16 terms)', () => {
  const joint3 = jointModel(3, syntheticBundle(6, 21));
  for (const [stacks, model, modes] of [
    [[10000, 10000, 1500], joint3, [true]],
    [[10000, 10000, 10000, 1500], C20, [true, false]],
    [[1500, 10000, 10000, 10000, 10000, 10000], C20, [true, false]],
  ]) {
    const { spec, tables } = resolved(stacks, { maxIterations: 3, gainTarget: 1e-12, eqr: 'none' });
    const tree = buildTree(spec, tables);
    assert.ok(tree.terminals.some((t) => t.kind === 'allin' && t.inSeats.length === 3 && t.inSeats.some((seat) => t.live[seat] < tree.live[seat])
      && new Set(t.inSeats.map((seat) => t.live[seat])).size > 1), `${JSON.stringify(stacks)}: a three-seat mixed end with a side pot`);
    for (const exact of modes) {
      const label = `${JSON.stringify(stacks)} ${exact ? 'exact' : '16 terms'}`;
      const sigmas = [];
      const solver = createPreflopSolver(spec, tables, model, { exact, trace: ({ sigma }) => sigmas.push(sigma) });
      solver.step(3);
      assert.ok(Math.abs(sum(solver.result().ev)) <= ZERO, `${label}: the average's EV sum`);
      sigmas.forEach((sigma, i) => {
        const { ev, gains } = evaluateProfile(spec, tables, model, sigma, { exact });
        assert.ok(Math.abs(sum(ev)) <= ZERO, `${label}: iteration ${i + 1}'s EV sum ${sum(ev)}`);
        for (const g of gains) assert.ok(g >= -ZERO, `${label}: iteration ${i + 1}'s gain ${g}`);
      });
    }
  }
});
