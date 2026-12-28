// #498 PR-C2 (DESIGN §14.3.8, §14.3.10 E1, E6, E9, E10, E11, E12): a calibrated table in the preflop solver — what an end of the hand pays by it,
// what a result says of it, and that v1, its specs and its results are what they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PRODUCT_EQR, buildEqrTable } from '../training/preflop-solver/eqr.js';
import { labSpecOf, LAB_EQR, preflopLabRequest } from '../training/preflop-solver/request.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { CLIP_CELLS_MAX, clipKeysOf, clipLists } from '../training/preflop-solver/icm-prep.js';
import { estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { startPreflopSolve } from '../tools/lab-solver-preflop.js';
import { icmUtility, profileOf } from './helpers/preflop-icm.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';

const snapshotOf = (C, seed) => modelSnapshot(p2IndependentModel(independentInput(C, seed)));

const POTS = ['limped', 'raised', '3bet', '4bet'];
/** A grid in which every row of every measured cell is its own: a row read at another place gives another share. */
const grid = (C, bands = [4, 3, 3, 2]) => bands.map((band, potType) => ({ potType, band,
  two: [0, 1].map((p) => Array.from({ length: C }, (_, c) => 700 + 160 * potType + 330 * p + 13 * c)),
  three: [0, 1].map((p) => Array.from({ length: C }, (_, c) => 520 + 70 * potType + 240 * p + 11 * c)) }));
const small = (C, bands) => buildEqrTable({ id: `grid-${C}`, status: 'calibrated', rule: 'grid', classes: C, grid: grid(C, bands) });
const specOf = (table, extra) => resolveSpec({ schema: 1, eqr: { id: table.id, hash: table.hash }, gainTarget: 1e-9, maxIterations: 50, ...extra }, { eqrTable: table });

test('E6: at a flop end each player is paid by its own row, the pot type\'s and the band\'s: two seats, worked out by hand', () => {
  const C = 3;
  const { pair } = syntheticBundle(C, 11);
  const model = jointModel(2, { pair });
  const table = small(C);
  const rowOf = (potType, p, c) => (700 + 160 * potType + 330 * p + 13 * c) / 1000;
  // the hand goes one way: a limp and a check; a raise and a call; a re-raise and a call. The band of each end is a measured one.
  for (const [potType, history, stack] of [[0, '0l 1k', 1500], [1, '0r250 1c', 2500], [2, '0r300 1r1200 0c', 10000]]) {
    const { spec, tables } = specOf(table, { seats: 2, stacks: [stack, stack], ante: 100 });
    const tree = buildTree(spec, tables);
    const end = tree.terminals.find((t) => t.history === history);
    const { flop } = endState(tree, end);
    assert.deepEqual([flop.potType, flop.band], [potType, grid(C)[potType].band], `${history} is of the ${POTS[potType]} cell`);
    const steps = history.split(' ');
    const strategy = profileOf(tree, C, (node, c, i) => {
      const at = node.history === '' ? 0 : node.history.split(' ').length;
      return node.history === steps.slice(0, at).join(' ') && at < steps.length ? Number(`${node.seat}${node.actions[i]}` === steps[at]) : undefined;
    });
    const { ev } = evaluateProfile(spec, tables, model, strategy);
    // the big blind (seat 1) is out of position; its equity is what the small blind's leaves
    let small_ = 0;
    let all = 0;
    for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) {
      const w = pair.weight(a, b);
      if (!(w > 0)) continue;
      const [win, tie] = pair.outcomes(a, b);
      const e = win + tie / 2;
      const [mine, other] = [rowOf(potType, 1, a), rowOf(potType, 0, b)];
      small_ += w * ((e * mine) / (e * mine + (1 - e) * other));
      all += w;
    }
    const share = small_ / all;
    const paid = end.live[0];
    assert.ok(Math.abs(ev[0] - (share * flop.pot - paid) / 100) < 1e-9, `${history}: ${ev[0]} and ${(share * flop.pot - paid) / 100}`);
    assert.ok(Math.abs(ev[0] + ev[1]) < 1e-9);
  }
});

test('E6: a three-seat flop end reads the three-seat rows, the middle seat the mean', () => {
  const C = 3;
  const model = independentModel(snapshotOf(C, 5));
  const table = small(C);
  const { spec, tables } = specOf(table, { seats: 4, stacks: [3000, 3000, 3000, 3000], ante: 100 });
  const tree = buildTree(spec, tables);
  const history = tree.terminals.filter((t) => t.kind === 'flop' && t.inSeats.length === 3).map((t) => t.history).find((h) => endState(tree, tree.terminals.find((t) => t.history === h)).flop.potType === 1);
  const end = tree.terminals.find((t) => t.history === history);
  const { flop } = endState(tree, end);
  assert.equal(flop.band, 3);
  const steps = history.split(' ');
  const strategy = profileOf(tree, C, (node, c, i) => {
    const at = node.history === '' ? 0 : node.history.split(' ').length;
    return node.history === steps.slice(0, at).join(' ') && at < steps.length ? Number(`${node.seat}${node.actions[i]}` === steps[at]) : undefined;
  });
  const { ev } = evaluateProfile(spec, tables, model, strategy, { exact: true });
  const row = (rel, c) => { const [o, i] = [520 + 70 + 11 * c, 520 + 70 + 240 + 11 * c]; return [o, Math.floor((o + i) / 2 + 0.5), i][rel] / 1000; };
  const want = [0, 0, 0];
  const seats = end.inSeats;
  for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) for (let c = 0; c < C; c += 1) {
    const cls = [a, b, c];
    const w = model.m[a] * model.m[b] * model.m[c];
    const equity = [0, 1, 2].map((i) => { const [x, y] = [0, 1, 2].filter((j) => j !== i); return (model.S[(cls[i] * C + cls[x]) * C + cls[y]] + model.S[(cls[i] * C + cls[y]) * C + cls[x]]) / 2; });
    const realized = equity.map((e, i) => e * row(flop.rels[i], cls[i]));
    const rest = (1 - realized.reduce((x, y) => x + y, 0)) / 3;
    realized.forEach((x, i) => { want[i] += w * (x + rest); });
  }
  seats.forEach((seat, i) => assert.ok(Math.abs(ev[seat] - (want[i] * flop.pot - end.live[seat] - (seat === 3 ? 100 : 0)) / 100) < 1e-9, `seat ${seat}: ${ev[seat]}`));
});

test('E1, E9: a request that names no table is v1\'s, field for field and hash for hash; v2 is another spec; another name is none', () => {
  const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
  const ask = { seats: 2, stacksBb: [40, 40], anteBbPercent: 100, payouts: null };
  const [none, first, second] = [ask, { ...ask, eqr: 'v1' }, { ...ask, eqr: 'v2' }].map((one) => preflopLabRequest(one));
  assert.deepEqual(first, none);
  assert.equal(Object.hasOwn(none, 'eqr'), false);
  assert.equal(second.eqr, 'v2');
  const [a, b] = [none, second].map((one) => labSpecOf(one, { pins: PINS }));
  assert.deepEqual(a.spec.eqr, { id: 'v1', hash: PRODUCT_EQR.v1().hash });
  assert.deepEqual(b.spec.eqr, { id: 'v2', hash: PRODUCT_EQR.v2().hash });
  assert.notEqual(a.hash, b.hash);
  assert.deepEqual({ ...b.spec, eqr: null }, { ...a.spec, eqr: null });
  assert.deepEqual([...LAB_EQR], ['v1', 'v2']);
  for (const eqr of ['v3', 'none', '', null, 2]) assert.throws(() => preflopLabRequest({ ...ask, eqr }), { code: 'PREFLOP_SPEC_INVALID' }, `${eqr}`);
  assert.deepEqual(resolveSpec({ schema: 1, seats: 2, stacks: [4000, 4000] }).spec.eqr, { id: 'v1', hash: PRODUCT_EQR.v1().hash }, 'a spec that names none');
});

test('E10: what a result says of its table: calibrated, a band that was filled in (at an end of two seats or of three), three seats carried over', () => {
  const C = 2;
  const labels = (table, extra, input) => {
    const { spec, tables } = specOf(table, { maxIterations: 1, ...extra });
    const solver = createPreflopSolver(spec, tables, input, { exact: true });
    solver.step(1);
    return solver.result().abstraction.filter((label) => /eqr|bands|realization/.test(label));
  };
  const two = jointModel(2, { pair: syntheticBundle(C, 3).pair });
  // every end of 15 big blinds is of a measured band (limped b4, raised b2); of 17.51 one is not
  const measured = small(C, [4, 2, 0, 2]);
  assert.deepEqual(labels(measured, { seats: 2, stacks: [1500, 1500], ante: 100 }, two), [`eqr-${measured.id}-calibrated`]);
  assert.deepEqual(labels(measured, { seats: 2, stacks: [2500, 2500], ante: 100 }, two), [`eqr-${measured.id}-calibrated`, 'flop-bands-filled']);
  assert.deepEqual(labels(measured, { seats: 2, stacks: [1500, 1500], ante: 100, tree: { shape: 'pushfold', caps: [2, 2, 2, 2] }, eqr: 'none' }, two), []);
  // Three seats, 20 big blinds, no ante: `0r200 1r600 2c 0c` has three seats in a three-bet pot of b1; every end of two seats is of another band.
  const three = jointModel(3, syntheticBundle(C, 3));
  const tree = (() => { const { spec, tables } = specOf(measured, { seats: 3, stacks: [2000, 2000, 2000], ante: 0 }); return buildTree(spec, tables); })();
  const ends = tree.terminals.filter((t) => t.kind === 'flop').map((t) => ({ k: t.inSeats.length, ...endState(tree, t).flop }));
  const cells = (k) => [...new Set(ends.filter((end) => end.k === k).map(({ potType, band }) => `${potType}/${band}`))].sort();
  assert.ok(cells(3).includes('2/1') && !cells(2).includes('2/1'), `two seats: ${cells(2)}, three: ${cells(3)}`);
  // (a table that measured every band two seats reach here, so only the three-seat end reads a filled one)
  const all = buildEqrTable({ id: 'two-seats-whole', status: 'calibrated', rule: 'grid', classes: C, grid: [...cells(2).map((cell) => cell.split('/').map(Number)), [3, 2]].map(([potType, band]) => ({ ...grid(C)[potType], band })) });
  assert.deepEqual(labels(all, { seats: 3, stacks: [2000, 2000, 2000], ante: 0 }, three), ['eqr-two-seats-whole-calibrated', 'flop-bands-filled', 'three-seat-realization-carried']);
  // v1 says what it said
  const { spec, tables } = resolveSpec({ schema: 1, seats: 2, stacks: [1500, 1500], ante: 100, maxIterations: 1, gainTarget: 1e-9, eqr: 'none' });
  assert.equal(tables.eqr, null);
  assert.equal(spec.eqr.id, 'none');
});

test('E11: a table whose rows are the pot type\'s own has a clipping list for each, and the estimate counts them all', () => {
  const C = 3;
  const table = small(C);
  const flat = buildEqrTable({ id: 'flat', status: 'calibrated', rule: 'grid', classes: C, grid: grid(C, [3, 3, 3, 3]).map((cell) => ({ ...cell, three: grid(C)[0].three })) });
  const of = (one) => specOf(one, { seats: 4, stacks: [2000, 10000, 10000, 10000], ante: 100, utility: icmUtility([5000, 3000, 2000]) });
  // (with these stacks three seats see a flop of the same band in pots of two types: v1 and the flat table have one list for both)
  const keys = [table, flat].map((one) => { const { spec, tables } = of(one); return clipKeysOf(buildTree(spec, tables), tables); });
  assert.ok(keys[0].length > keys[1].length, `${keys.map((list) => list.length)}`);
  const model = independentModel(snapshotOf(C, 9), null, { icm: true });
  for (const one of [table, flat]) {
    const { spec, tables } = of(one);
    const lists = clipLists(buildTree(spec, tables), tables, model);
    assert.ok(lists.keys.every(({ count }) => count <= CLIP_CELLS_MAX));
  }
  const descriptor = { kind: 'independent', classes: C, source: 'snapshot', triple: true, icm: true };
  const bytes = [table, flat].map((one) => { const { spec, tables } = of(one); return estimatePreflopBytes(spec, tables, descriptor, { threads: 1 }); });
  assert.ok(bytes[0].arrays.clip > bytes[1].arrays.clip);
  assert.equal(bytes[0].arrays.clip / keys[0].length, bytes[1].arrays.clip / keys[1].length);
});

test('E12: a solve on a grid gives the same bytes in one thread as on three workers, and reads the table', async () => {
  const C = 4;
  const table = small(C);
  const other = buildEqrTable({ id: 'other', status: 'calibrated', rule: 'grid', classes: C, grid: grid(C).map((cell) => ({ ...cell, two: [cell.two[1], cell.two[0]] })) });
  const input = snapshotOf(C, 21);
  const solve = async (one, threads) => {
    const { spec, tables } = specOf(one, { seats: 4, stacks: [4000, 4000, 4000, 4000], ante: 100, maxIterations: 50 });
    const solver = await startPreflopSolve({ spec, tables, descriptor: { kind: 'independent', classes: C, source: 'snapshot', triple: true }, maxBytes: 2 ** 32, threads, loadModel: async () => independentModel(input, null, { shared: threads > 0 }) });
    try {
      for (let state = await solver.step(25); !state.done;) state = await solver.step(25);
      const result = await solver.result();
      return { threads: solver.threads, bytes: Buffer.from(encodeResult(result)), strategy: result.strategy };
    } finally { await solver.close(); }
  };
  const [one, three, swapped] = [await solve(table, 1), await solve(table, 3), await solve(other, 1)];
  assert.deepEqual([one.threads, three.threads], [1, 3]);
  assert.ok(one.bytes.equals(three.bytes));
  // (another table has another hash, and so other bytes, whatever it does to the play)
  const apart = one.strategy.reduce((most, x, k) => Math.max(most, Math.abs(x - swapped.strategy[k])), 0);
  assert.ok(apart > 0.01, `the rows of the two positions are not the same to the play: ${apart}`);
});
