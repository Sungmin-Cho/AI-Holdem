// #626: what a hand that reaches a decision would gain if that decision alone were changed to the best action per class, all else
// by the average strategy. The solver gives the sum over the classes, weighted by their reach (`nodeLosses`), beside the result,
// whose bytes stay as they are; lab-view.js divides it by the reach. Here against the reference's enumeration, a game small enough
// to value by hand, any number of holders and orders of their answers, and answers that bring no such sums.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BB, resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver, gatherLosses, lossesRequest } from '../training/preflop-solver/solver.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { createPreflopWorkerSolver } from '../tools/lab-solver-preflop.js';
import { PAIR_RANKS } from './helpers/pushfold-fixtures.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { createReference } from './helpers/preflop-reference.mjs';
import { shuffled, splitSolve } from './helpers/preflop-split.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import {
  icmSpec, independentReference, independentTuples, jointReference, jointTuples, maxDiff, profileOf, syntheticEqr,
} from './helpers/preflop-icm.mjs';

const TOL = 1e-9;
const C = 3;
const PRIZES = [5000, 3000, 2000];
const bundle2 = syntheticBundle(C, 17);
const bundle3 = syntheticBundle(C, 29, { tilt: 30 });
const snapshot = modelSnapshot(p2IndependentModel(independentInput(C, 13, { tilt: 30 })));
const sha = (x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength).toString('hex');

/** The definition written out over the reference's enumeration: per node the sum (BB) and the reach. */
function definedLosses(ref, tree, strategy) {
  const values = ref.actionValues(strategy);
  const { ownReach, cfMass } = ref.nodeOutputs(strategy);
  const sums = new Float64Array(tree.nodes.length);
  const reach = new Float64Array(tree.nodes.length);
  for (const node of tree.nodes) {
    for (let c = 0; c < C; c += 1) {
      const own = ownReach[node.index * C + c];
      const at = node.actions.map((_, i) => values[(node.edge0 + i) * C + c]);
      const mixed = at.reduce((s, x, i) => s + x * strategy[(node.edge0 + i) * C + c], 0);
      sums[node.index] += (own * (Math.max(...at) - mixed)) / BB;
      reach[node.index] += own * cfMass[node.index * C + c];
    }
  }
  return { sums, reach };
}

const two = { model: (o) => jointModel(2, { pair: bundle2.pair }, null, o), tuples: (m) => jointTuples(m, 2), reference: (m, eqr, prizes) => jointReference(bundle2, 2, eqr, prizes) };
const three = { model: (o) => jointModel(3, bundle3, null, o), tuples: (m) => jointTuples(m, 3), reference: (m, eqr, prizes) => jointReference(bundle3, 3, eqr, prizes) };
const four = { model: (o) => independentModel(snapshot, null, o), tuples: (m) => independentTuples(m.m, 4), reference: (m, eqr, prizes) => independentReference(snapshot, eqr, prizes) };
const GAMES = [
  { label: 'two seats, 100 BB (the small blind decides twice)', ...two, stacks: [10000, 10000], eqr: null, prizes: null },
  { label: 'two seats, 15 and 25 BB in prize money', ...two, stacks: [1500, 2500], eqr: syntheticEqr(C, 2), prizes: [6000, 4000] },
  { label: 'three seats of 15, 22 and 18 BB (side pots)', ...three, stacks: [1500, 2200, 1800], eqr: syntheticEqr(C, 5), prizes: null },
  { label: 'three seats of 15, 22 and 18 BB in prize money', ...three, stacks: [1500, 2200, 1800], eqr: syntheticEqr(C, 5, { clip: true }), prizes: PRIZES },
  { label: 'four independent seats of 15 BB', ...four, stacks: [1500, 1500, 1500, 1500], eqr: syntheticEqr(C, 4), prizes: null },
  { label: 'four independent seats, one of 17 BB, in prize money', ...four, stacks: [1500, 1700, 1500, 1500], eqr: syntheticEqr(C, 4, { clip: true }), prizes: PRIZES },
];

for (const game of GAMES) {
  test(`the sums are the definition over the reference's enumeration: ${game.label}`, () => {
    const k = 7;
    const { spec, tables } = icmSpec({ stacks: game.stacks, eqr: game.eqr, prizes: game.prizes, maxIterations: k });
    const model = game.model({ icm: game.prizes !== null });
    const tree = buildTree(spec, tables);
    if (game.stacks.length === 4) assert.ok(tree.units.some((unit) => unit.nodes.length > 0) && tree.nodes.some((node) => !tree.units.some((unit) => unit.nodes.includes(node.index))), 'decisions inside units and outside');
    const solver = createPreflopSolver(spec, tables, model, { exact: true });
    solver.step(k);
    const result = solver.result();
    const ref = createReference(tree, C, game.tuples(model), game.reference(model, game.eqr, game.prizes));
    const want = definedLosses(ref, tree, result.strategy);
    const got = solver.nodeLosses();
    assert.ok(got instanceof Float64Array);
    assert.ok(maxDiff(got, want.sums) <= TOL, `sums differ by ${maxDiff(got, want.sums)}`);
    const reach = Float64Array.from(tree.nodes, (_, k) => Array.from({ length: C }, (_x, c) => result.ownReach[k * C + c] * result.cfMass[k * C + c]).reduce((a, b) => a + b, 0));
    assert.ok(maxDiff(reach, want.reach) <= 1e-12, `reaches differ by ${maxDiff(reach, want.reach)}`);
    // (and so what a hand that comes there loses, wherever one in a thousand does)
    want.reach.forEach((x, k) => { if (x > 1e-3) assert.ok(Math.abs(got[k] / reach[k] - want.sums[k] / x) <= 1e-6, `node ${k}`); });
    assert.ok(Math.max(...want.sums) > 1e-3, 'a strategy of seven iterations loses something somewhere');
    assert.ok(got.every((x) => x >= 0));
    // the same strategy given to the evaluator: the same sums
    assert.ok(maxDiff(evaluateProfile(spec, tables, model, result.strategy, { exact: true }).nodeLosses, got) <= 1e-12);
  });
}

test('one deal, all-in or fold, valued by hand: 0.25 BB for the small blind, 3 BB per hand for the big blind that is reached half the time', () => {
  // The small blind holds class 0 and wins an all-in 4 times in 10; 15 BB each, no ante.
  const source = {
    players: 2, classes: 2, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0, weight: (a, b) => (a === 0 && b === 1 ? 1 : 0), outcomes: () => [0.4, 0, 0.6],
  };
  const { spec, tables } = resolveSpec({ schema: 1, seats: 2, stacks: [1500, 1500], ante: 0, tree: { shape: 'pushfold', caps: [2, 2, 2, 2] }, eqr: 'none', maxIterations: 1, gainTarget: 1e-12 });
  const model = jointModel(2, { pair: source });
  const tree = buildTree(spec, tables);
  assert.deepEqual(tree.nodes.map((node) => [node.seat, node.history, [...node.actions]]), [[0, '', ['f', 'a']], [1, '0a', ['f', 'c']]]);
  // the small blind goes in half the time, the big blind calls a quarter of the time
  const strategy = profileOf(tree, 2, (node, c, i) => (node.seat === 0 ? 0.5 : [0.75, 0.25][i]));
  const { nodeLosses, ownReach, cfMass } = evaluateProfile(spec, tables, model, strategy);
  // small blind: fold -0.5; all-in 0.75 x 1 + 0.25 x (0.4 x 15 - 0.6 x 15) = 0; half of each: -0.25
  // big blind: fold -1; call 0.6 x 15 - 0.4 x 15 = 3; its mix -0.75 + 0.75 = 0; it is reached with probability 0.5
  assert.ok(maxDiff(nodeLosses, Float64Array.of(0.25, 1.5)) <= 1e-12, `${[...nodeLosses]}`);
  assert.ok(Math.abs(ownReach[2 + 1] * cfMass[2 + 1] - 0.5) <= 1e-15);
  // however seldom it is reached, the big blind's decision loses a hand that comes there as much
  for (const seldom of [1e-16, 1e-300]) {
    const rare = evaluateProfile(spec, tables, model, profileOf(tree, 2, (node, c, i) => (node.seat === 0 ? [1, seldom] : [0.75, 0.25])[i]));
    const reach = rare.ownReach[2 + 1] * rare.cfMass[2 + 1];
    assert.ok(Math.abs(reach / seldom - 1) <= 1e-12);
    assert.ok(Math.abs(rare.nodeLosses[1] / reach - 3) <= 1e-9, `${seldom}: ${rare.nodeLosses[1] / reach}`);
  }
});

test('actions worth the same, whose mix rounds above them, lose nothing: never less than 0', () => {
  // 16 BB each, no ante: the big blind's call is worth exactly its fold, -1 BB
  const source = {
    players: 2, classes: 2, rankVectors: PAIR_RANKS, cardModel: 'toy', stdErrBound: 0, weight: (a, b) => (a === 0 && b === 1 ? 1 : 0), outcomes: () => [0.53125, 0, 0.46875],
  };
  const { spec, tables } = resolveSpec({ schema: 1, seats: 2, stacks: [1600, 1600], ante: 0, tree: { shape: 'pushfold', caps: [2, 2, 2, 2] }, eqr: 'none', maxIterations: 1, gainTarget: 1e-12 });
  const model = jointModel(2, { pair: source });
  let above = 0;
  for (let k = 1; k < 97; k += 1) {
    const mix = [k / 97, 1 - k / 97];
    const { nodeLosses, edgeValues } = evaluateProfile(spec, tables, model, profileOf(buildTree(spec, tables), 2, (node, c, i) => (node.seat === 0 ? [0.3, 0.7][i] : mix[i])));
    const [fold, call] = [edgeValues[2 * 2 + 1], edgeValues[3 * 2 + 1]];
    assert.equal(fold, call);
    if (mix[0] * fold + mix[1] * call > fold) above += 1;
    // (a mix that rounds below them may leave its last bits)
    assert.ok(nodeLosses[1] >= 0 && nodeLosses[1] <= 1e-15, `${k}: ${nodeLosses[1]}`);
  }
  assert.ok(above > 0, 'some mix rounds above');
});

test('it is this decision alone: where the seat decides again, its first decision loses less than the seat would gain in all', () => {
  const { spec, tables } = icmSpec({ stacks: [10000, 10000], maxIterations: 7 });
  const solver = createPreflopSolver(spec, tables, two.model());
  solver.step(7);
  const { gains } = solver.result();
  const first = solver.nodeLosses()[0];
  assert.ok(first > 0 && first < gains[0] * 0.999, `${first} against a gain of ${gains[0]}`);
});

test('a decision nobody reaches has a sum of 0, whatever its actions are worth', () => {
  const { spec, tables } = icmSpec({ stacks: [10000, 10000] });
  const tree = buildTree(spec, tables);
  // the small blind always folds first
  const strategy = profileOf(tree, C, (node, c, i) => (node.history === '' ? Number(node.actions[i] === 'f') : undefined));
  const { nodeLosses } = evaluateProfile(spec, tables, two.model(), strategy);
  assert.ok(nodeLosses[0] > 0, 'folding everything loses');
  assert.ok(tree.nodes.length > 2);
  assert.ok(nodeLosses.slice(1).every((x) => x === 0), 'nobody comes to the others');
});

const PARTS = () => ({ ...icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C, 4), maxIterations: 30 }) });

test('the sums have the same bits with any number of holders and any order of their answers; the result has the bytes it has without them', async () => {
  const { spec, tables } = PARTS();
  const alone = createPreflopSolver(spec, tables, four.model({ icm: true }));
  assert.throws(() => alone.nodeLosses(), (error) => error.code === 'PREFLOP_NOT_DONE', 'none before the stop');
  alone.step(30);
  const want = sha(alone.nodeLosses());
  const bytes = sha(encodeResult(alone.result()));
  assert.ok(!Object.keys(alone.result()).some((key) => /loss/i.test(key)), 'the result says nothing of them: a key of it would be in its bytes');
  const given = alone.nodeLosses();
  given.fill(7);
  assert.equal(sha(alone.nodeLosses()), want, 'what is given is the caller\'s');
  for (const [threads, seed] of [[2, 3], [3, 11]]) {
    const split = splitSolve(spec, tables, four.model({ icm: true }), { threads });
    split.step(25);
    assert.throws(() => lossesRequest(split.core), (error) => error.code === 'PREFLOP_NOT_DONE');
    split.step();
    assert.deepEqual(lossesRequest(split.core), { seq: split.core.state.seq + 1, kind: 'nodeLosses', iteration: 30, units: [] }, 'of the iteration the result is of, after all the solve asked');
    const answers = split.holders.flatMap((holder) => holder.handle(lossesRequest(split.core)).units);
    assert.equal(answers.length, split.prep.tree.units.length);
    assert.equal(sha(gatherLosses(split.prep.tree, split.core, shuffled(seed)(answers))), want, `${threads} holders`);
  }
  for (const threads of [0, 1, 3]) {
    const solver = await createPreflopWorkerSolver({ spec, tables, model: four.model({ shared: threads > 0, icm: true }), threads, createWorker: fakeWorkerFactory() });
    try {
      await assert.rejects(solver.nodeLosses(), (error) => error.code === 'PREFLOP_NOT_DONE');
      await solver.step(30);
      assert.equal(sha(await solver.nodeLosses()), want, `${threads} workers`);
      assert.equal(sha(encodeResult(await solver.result())), bytes, `${threads} workers: the result`);
    } finally { await solver.close(); }
    await assert.rejects(solver.nodeLosses(), (error) => error.code === 'PREFLOP_CLOSED');
  }
});

test('nothing of the sums is computed or answered before they are asked for, once the result was given; an answer that is not them costs the sums alone', async () => {
  const { spec, tables } = PARTS();
  const alone = createPreflopSolver(spec, tables, four.model({ icm: true }));
  alone.step(30);
  const bytes = sha(encodeResult(alone.result()));
  const first = (reply) => reply.units.find((unit) => unit.nodeLoss.length > 0);
  const changes = {
    'a thread file of before, which knows no such request': (message) => ({ ...message, type: 'error', code: 'PREFLOP_INTERNAL', message: 'no request kind nodeLosses' }),
    none: (message) => { delete first(message.reply).nodeLoss; return message; },
    'one short': (message) => { const unit = first(message.reply); unit.nodeLoss = new Float64Array(unit.nodeLoss.length - 1); return message; },
    'one long': (message) => { const unit = first(message.reply); unit.nodeLoss = new Float64Array(unit.nodeLoss.length + 1); return message; },
    'not doubles': (message) => { const unit = first(message.reply); unit.nodeLoss = new Float32Array(unit.nodeLoss.length); return message; },
    'a unit missing': (message) => { message.reply.units = message.reply.units.filter((unit) => unit !== first(message.reply)); return message; },
  };
  for (const [name, change] of Object.entries(changes)) {
    let asked = 0;
    const createWorker = fakeWorkerFactory({
      answer(message) {
        if (message.reply?.kind !== 'nodeLosses') { assert.ok(!(message.reply?.units ?? []).some((unit) => 'nodeLoss' in unit), 'not in an answer of the solve'); return message; }
        asked += 1;
        return asked === 1 ? change(message) : message;
      },
    });
    // (a short round trip: a change that fails in the worker's place is then a failure soon, not a wait of two minutes)
    const solver = await createPreflopWorkerSolver({ spec, tables, model: four.model({ shared: true, icm: true }), threads: 2, createWorker, roundTripMs: 5_000 });
    try {
      await solver.step(30);
      assert.equal(sha(encodeResult(await solver.result())), bytes, name);
      assert.equal(asked, 0, `${name}: the solve asks for none`);
      await assert.rejects(solver.nodeLosses(), (error) => error.code === 'PREFLOP_INTERNAL', name);
      assert.ok(asked > 0, name);
      assert.equal(solver.state, 'broken', name);
    } finally { await solver.close(); }
  }
});

test('the sums are asked for one operation at a time, as the result is: while the workers compute they are refused, and the solve goes on', async () => {
  const { spec, tables } = PARTS();
  const solver = await createPreflopWorkerSolver({ spec, tables, model: four.model({ shared: true, icm: true }), threads: 2, createWorker: fakeWorkerFactory() });
  try {
    const stepping = solver.step(30);
    await assert.rejects(solver.nodeLosses(), (error) => error.code === 'PREFLOP_BUSY');
    await stepping;
    const asking = solver.nodeLosses();
    await assert.rejects(solver.result(), (error) => error.code === 'PREFLOP_BUSY', 'nor is anything else while they are asked for');
    assert.ok(await asking instanceof Float64Array);
    assert.equal(solver.state, 'ready');
  } finally { await solver.close(); }
  const given = new AbortController();
  const local = await createPreflopWorkerSolver({ spec, tables, model: four.model({ icm: true }), threads: 0, signal: given.signal });
  await local.step(30);
  given.abort();
  await assert.rejects(local.nodeLosses(), (error) => error.code === 'PREFLOP_CLOSED');
  // (a failure of theirs ends a solver without workers too)
  const short = await createPreflopWorkerSolver({ spec, tables, model: four.model({ icm: true }), threads: 0 });
  await short.step(30);
  const Doubles = globalThis.Float64Array;
  let failing;
  try {
    globalThis.Float64Array = class { constructor() { throw new RangeError('Array buffer allocation failed'); } };
    failing = short.nodeLosses();
  } finally { globalThis.Float64Array = Doubles; }
  await assert.rejects(failing, /Array buffer allocation failed/);
  assert.equal(short.state, 'broken');
  // (closed before it stopped: closed, as its result says)
  for (const threads of [0, 2]) {
    const early = await createPreflopWorkerSolver({ spec, tables, model: four.model({ shared: threads > 0, icm: true }), threads, createWorker: fakeWorkerFactory() });
    await early.close();
    for (const asked of ['result', 'nodeLosses']) await assert.rejects(early[asked](), (error) => error.code === 'PREFLOP_CLOSED', `${threads} workers: ${asked}`);
  }
});

test('a solver that broke gives the failure it broke with, not that it has not stopped', () => {
  const { spec, tables } = PARTS();
  const solver = createPreflopSolver(spec, tables, four.model({ icm: true }), { trace: () => { throw new Error('the trace broke'); } });
  const broke = (error) => error.code === 'PREFLOP_INTERNAL' && /the trace broke/.test(error.message);
  assert.throws(() => solver.step(1), broke);
  assert.throws(() => solver.nodeLosses(), broke);
});
