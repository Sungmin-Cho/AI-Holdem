// What the lab shows of a finished preflop solve (#498 PR-B1, DESIGN §11.7–§11.8): the check a result passes before it is
// kept or read back, its summary, one node, and the decoder's refusal of a header that does not describe its bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { actionLabel, checkResult, CLAIM_GAIN_BB, MIN_REACH, nodeLossesOk, nodeOf, positionsOf, reachOf, summaryOf } from '../training/preflop-solver/lab-view.js';
import { copyResult, createPreflopSolver } from '../training/preflop-solver/solver.js';
import { decodeResult, encodeResult } from '../training/preflop-solver/result.js';
import { jointModel, tableModelIdentity } from '../training/preflop-solver/model.js';
import { labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';

const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const PINS = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const model = jointModel(2, { pair: pairSource(openAllin2(pairBytes, PINS.pair)) }, { pair: PINS.pair });
const IDENTITY = tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: PINS.pair } });
const REQUEST = preflopLabRequest({ seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null });
// A heads-up solve of 20 big blinds, run to the lab's own end (its gain target or its iteration cap).
const { spec, tables } = labSpecOf(REQUEST, { pins: PINS });
const solver = createPreflopSolver(spec, tables, model);
while (!solver.step(25).done);
const RESULT = decodeResult(encodeResult(solver.result()));
const EXPECT = { hash: RESULT.hashes.spec, identity: IDENTITY, seats: 2 };

test('a whole result of the spec, model and table asked for passes; each way of not being it fails on its own', () => {
  assert.equal(checkResult(RESULT, EXPECT), true);
  const changed = (change) => { const copy = copyResult(RESULT); change(copy); return copy; };
  const cases = {
    'another spec hash': [RESULT, { ...EXPECT, hash: 'f'.repeat(64) }],
    'another pair table': [RESULT, { ...EXPECT, identity: { ...IDENTITY, pair: 'f'.repeat(64) } }],
    'a model with one more field': [changed((r) => { r.hashes.model = { ...r.hashes.model, extra: 1 }; }), EXPECT],
    'a model with one field fewer': [changed((r) => { const { triple: _t, ...rest } = r.hashes.model; r.hashes.model = rest; }), EXPECT],
    'another table size': [RESULT, { ...EXPECT, seats: 3 }],
    'a node of a seat outside the table': [changed((r) => { r.nodes[0] = { ...r.nodes[0], seat: 2 }; }), EXPECT],
    // (its actions moved to the next node: as many edges in all, so the blocks are as long as before)
    'a node without actions': [changed((r) => { r.nodes[1] = { ...r.nodes[1], actions: [...r.nodes[0].actions, ...r.nodes[1].actions] }; r.nodes[0] = { ...r.nodes[0], actions: [] }; }), EXPECT],
    'an action that is not a word': [changed((r) => { r.nodes[0] = { ...r.nodes[0], actions: [...r.nodes[0].actions.slice(0, -1), ''] }; }), EXPECT],
    'a strategy one class short': [changed((r) => { r.strategy = r.strategy.subarray(1); }), EXPECT],
    'a class value one number long': [changed((r) => { r.classValue = new Float64Array([...r.classValue, 0]); }), EXPECT],
    'a reach that is not a number': [changed((r) => { r.ownReach[3] = Number.NaN; }), EXPECT],
    'a mass that is infinite': [changed((r) => { r.cfMass[3] = Number.POSITIVE_INFINITY; }), EXPECT],
    'a block of another kind': [changed((r) => { r.strategy = Array.from(r.strategy); }), EXPECT],
    'a gain that is not finite': [changed((r) => { r.gains = [r.gains[0], Number.NaN]; }), EXPECT],
    'an EV short of a seat': [changed((r) => { r.ev = [r.ev[0]]; }), EXPECT],
    'no iteration': [changed((r) => { r.iterations = 0; }), EXPECT],
    'another reason to stop': [changed((r) => { r.stopReason = 'deadline'; }), EXPECT],
    'labels that are not words': [changed((r) => { r.abstraction = [1]; }), EXPECT],
  };
  for (const [label, [result, expect]] of Object.entries(cases)) assert.equal(checkResult(result, expect), false, label);
  assert.equal(checkResult(null, EXPECT), false);
});

test('the summary: the request it was solved for, the gains, the EV, the claim only for a converged solve within 0.01 BB, the positions', () => {
  const summary = summaryOf(RESULT, REQUEST);
  // (#498 PR-B2b: and the utility, chip EV here)
  assert.deepEqual(Object.keys(summary).sort(), ['abstraction', 'anteBbPercent', 'claim', 'converged', 'ev', 'exploitability', 'gainTarget', 'gains', 'iterations', 'positions', 'root', 'seats', 'specHash', 'stacksBb', 'stopReason', 'utility']);
  assert.deepEqual(summary.utility, { kind: 'chip' });
  assert.equal(summary.specHash, RESULT.hashes.spec);
  assert.deepEqual([summary.seats, summary.stacksBb, summary.anteBbPercent], [2, [20, 20], 0]);
  assert.deepEqual([summary.gains, summary.ev], [RESULT.gains, RESULT.ev]);
  assert.equal(summary.exploitability, (RESULT.gains[0] + RESULT.gains[1]) / 2);
  assert.deepEqual(summary.positions, ['SB', 'BB']);
  assert.deepEqual(summary.abstraction, RESULT.abstraction);
  assert.equal(summary.claim, RESULT.converged && RESULT.gains.every((gain) => gain <= CLAIM_GAIN_BB));
  // the claim follows convergence and the gains, nothing else
  assert.equal(summaryOf({ ...RESULT, converged: true, gains: [0.01, 0.0099] }, REQUEST).claim, true);
  assert.equal(summaryOf({ ...RESULT, converged: true, gains: [0.0101, 0] }, REQUEST).claim, false);
  assert.equal(summaryOf({ ...RESULT, converged: false, gains: [0, 0] }, REQUEST).claim, false);
  // above two seats there is no exploitability: the gains are each seat's own
  const three = summaryOf({ ...RESULT, gains: [0.1, 0.2, 0.3], ev: [0, 0, 0] }, { ...REQUEST, seats: 3, stacksBb: [20, 20, 20] });
  assert.equal(three.exploitability, null);
  assert.deepEqual(three.positions, ['BTN', 'SB', 'BB']);
  assert.deepEqual(positionsOf(9), ['UTG', 'UTG1', 'UTG2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB']);
});

test('action words: the tree\'s codes, a raise in big blinds, anything else as it is', () => {
  assert.deepEqual(['f', 'c', 'k', 'l', 'a', 'r250', 'r1000', 'r0', 'x'].map(actionLabel), ['폴드', '콜', '체크', '림프', '올인', '레이즈 2.5BB', '레이즈 10BB', 'r0', 'x']);
});

test('a node: who acts after what, where each action leads, and per class the mass, the strategy and the conditional value there', () => {
  const C = HAND_CLASSES.length;
  let edges = 0;
  const starts = RESULT.nodes.map((node) => { const at = edges; edges += node.actions.length; return at; });
  for (let index = 0; index < RESULT.nodes.length; index += 1) {
    const view = nodeOf(RESULT, index, 2);
    const node = RESULT.nodes[index];
    assert.deepEqual([view.index, view.seat, view.position, view.history], [index, node.seat, ['SB', 'BB'][node.seat], node.history]);
    assert.deepEqual(view.actions.map((a) => a.code), node.actions);
    for (const action of view.actions) {
      if (action.child === null) continue;
      assert.equal(RESULT.nodes[action.child].history, `${node.history}${node.history ? ' ' : ''}${node.seat}${action.code}`);
    }
    // (by name: a pair's name, 22 to 99, is an integer key and comes first in an object's own order)
    assert.deepEqual(Object.keys(view.classes).sort(), [...HAND_CLASSES].sort());
    HAND_CLASSES.forEach((name, c) => {
      const cell = view.classes[name];
      const cf = RESULT.cfMass[index * C + c];
      assert.equal(cell.mass, RESULT.ownReach[index * C + c] * cf);
      assert.equal(cell.value, cf > 0 ? RESULT.classValue[index * C + c] / cf : null);
      assert.deepEqual(cell.strategy, node.actions.map((_, i) => RESULT.strategy[(starts[index] + i) * C + c]));
      assert.ok(Math.abs(cell.strategy.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    });
  }
  // the root: the small blind first, every hand there
  const root = nodeOf(RESULT, 0, 2);
  assert.deepEqual([root.position, root.history], ['SB', '']);
  assert.ok(root.actions.some((action) => action.child !== null));
  // a class that cannot be there (no counterfactual mass) has no value there, and a mass of 0
  const none = copyResult(RESULT);
  none.cfMass[1 * C + 5] = 0;
  const cell = nodeOf(none, 1, 2).classes[HAND_CLASSES[5]];
  assert.deepEqual([cell.value, cell.mass], [null, 0]);
  assert.notEqual(nodeOf(RESULT, 1, 2).classes[HAND_CLASSES[5]].value, null);
  for (const bad of [-1, RESULT.nodes.length, 0.5, '0']) assert.throws(() => nodeOf(RESULT, bad, 2), RangeError, String(bad));
});

test('decoding checks that the blocks a header names are its bytes before it allocates any', () => {
  const bytes = encodeResult(RESULT);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  const withHeader = (change) => {
    const next = structuredClone(header);
    change(next);
    const text = new TextEncoder().encode(JSON.stringify(next));
    const out = new Uint8Array(12 + text.length + bytes.length - 12 - length);
    out.set(bytes.subarray(0, 8), 0);
    new DataView(out.buffer).setUint32(8, text.length, true);
    out.set(text, 12);
    out.set(bytes.subarray(12 + length), 12 + text.length);
    return out;
  };
  const refused = (label, input) => assert.throws(() => decodeResult(input), (error) => error.code === 'PREFLOP_INTERNAL', label);
  refused('a block of 2^40 numbers', withHeader((h) => { h.blocks[0][1] = 2 ** 40; }));
  refused('a block one number longer', withHeader((h) => { h.blocks[0][1] += 1; }));
  refused('a block of another name', withHeader((h) => { h.blocks[0][0] = 'other'; }));
  refused('a count that is not whole', withHeader((h) => { h.blocks[0][1] = 0.5; }));
  refused('no blocks', withHeader((h) => { delete h.blocks; }));
  refused('a header longer than the bytes', (() => { const out = bytes.slice(); new DataView(out.buffer).setUint32(8, bytes.length, true); return out; })());
  refused('one byte more', (() => { const out = new Uint8Array(bytes.length + 1); out.set(bytes); return out; })());
  // the control: the same rewriting that changes nothing decodes as before
  assert.equal(checkResult(decodeResult(withHeader(() => {})), EXPECT), true);
});

test('#626: with the losses of its nodes a node says how likely it is come to and what a hand that comes there loses; without them it says neither', () => {
  const losses = solver.nodeLosses();
  assert.equal(nodeLossesOk(losses, RESULT.nodes.length), true);
  RESULT.nodes.forEach((node, k) => {
    const plain = nodeOf(RESULT, k, 2);
    assert.ok(!('reach' in plain) && !('loss' in plain));
    const { reach, loss, ...rest } = nodeOf(RESULT, k, 2, { nodeLosses: losses });
    assert.deepEqual(rest, plain, 'nothing else of the node changes');
    assert.ok(Math.abs(reach - Object.values(plain.classes).reduce((sum, { mass }) => sum + mass, 0)) <= 1e-12, 'the masses of its classes, added up');
    assert.equal(reach, reachOf(RESULT, k));
    assert.equal(loss, losses[k] / reach);
  });
  assert.ok(Math.abs(reachOf(RESULT, 0) - 1) <= 1e-12, 'every hand comes to the first decision');
  // (a strategy that stopped at a gain of 0.009 BB a hand: the first decision alone cannot lose more than that seat would gain in all)
  assert.ok(losses[0] > 0 && losses[0] <= RESULT.gains[RESULT.nodes[0].seat] + 1e-12);
});

test('#626: no number where no average can be had: nobody comes there, next to nobody, or the quotient is beyond the doubles', () => {
  const C = HAND_CLASSES.length;
  const at = (own, cf, loss) => {
    const copy = copyResult(RESULT);
    copy.ownReach.fill(0, C, 2 * C);
    copy.cfMass.fill(0, C, 2 * C);
    copy.ownReach[C + 7] = own;
    copy.cfMass[C + 7] = cf;
    const losses = new Float64Array(copy.nodes.length);
    losses[1] = loss;
    const node = nodeOf(copy, 1, 2, { nodeLosses: losses });
    return [node.reach, node.loss];
  };
  assert.equal(MIN_REACH, 2.2250738585072014e-308);
  assert.deepEqual(at(0, 0.5, 0), [0, null]);
  assert.deepEqual(at(1, MIN_REACH - Number.MIN_VALUE, MIN_REACH), [MIN_REACH - Number.MIN_VALUE, null], 'the double below the smallest normal one');
  assert.deepEqual(at(1, MIN_REACH, MIN_REACH * 3), [MIN_REACH, 3]);
  assert.deepEqual(at(1, MIN_REACH, 1e10), [MIN_REACH, null], 'beyond the doubles');
  assert.deepEqual(at(0.5, 0.5, 0.75), [0.25, 3]);
  assert.deepEqual(at(1, 0.5, 0), [0.5, 0], 'nothing lost is a number');
});

test('#626: losses are a double for each node, finite and none below 0', () => {
  assert.equal(nodeLossesOk(Float64Array.of(0, 0.5), 2), true);
  for (const [bad, nodes] of [[Float64Array.of(0, 0.5), 3], [Float64Array.of(0, 0.5), 1], [Float64Array.of(0, 0.5), undefined], [Float64Array.of(0, NaN), 2], [Float64Array.of(0, -1e-9), 2], [Float64Array.of(0, Infinity), 2], [[0, 0.5], 2], [Float32Array.of(0, 0.5), 2], [null, 0], [undefined, undefined]]) {
    assert.equal(nodeLossesOk(bad, nodes), false, `${bad} ${nodes}`);
  }
});
