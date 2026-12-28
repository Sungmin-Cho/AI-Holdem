// #498 PR-C2 (DESIGN §14.3.8, §14.5.3 and §14.5.7): the calibrated table in a request, in a result's labels, in what a result is held to and in the estimate of a
// solve. (What an end of the hand pays by it: preflop-eqr-offset-kernel.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PRODUCT_EQR, buildEqrTable } from '../training/preflop-solver/eqr.js';
import { LAB_EQR, labExpects, labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { decodeResult, encodeResult } from '../training/preflop-solver/result.js';
import { checkResult, summaryOf } from '../training/preflop-solver/lab-view.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { clipKeysOf, clipLists } from '../training/preflop-solver/icm-prep.js';
import { createPreflopWorkerSolver } from '../tools/lab-solver-preflop.js';
import { readCachedResult, writeCachedResult } from '../tools/preflop-cache.js';
import { icmUtility } from './helpers/preflop-icm.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';

const snapshotOf = (C, seed) => modelSnapshot(p2IndependentModel(independentInput(C, seed)));
/** v1's rule for C classes, and an additive table beside it: a base and the side of the raiser, `size` thousandths up and down. */
const old = (C) => buildEqrTable({ id: `v1-${C}`, status: 'uncalibrated', position: 0.1, classes: C, playByClass: new Array(C).fill(0) });
const added = (C, size = 60) => buildEqrTable({ id: `added-${C}`, status: 'calibrated', rule: 'offset', position: 0.1, classes: C, playByClass: new Array(C).fill(0),
  effects: ['base', 'raiser'].map((name, k) => ({ name, oop: Array.from({ length: C }, (_, c) => (c % 2 === 0 ? size : -size) - 5 * k), ip: Array.from({ length: C }, (_, c) => (c % 2 === 0 ? -size : size) + 7 * k) })) });
const specOf = (table, extra) => resolveSpec({ schema: 1, eqr: { id: table.id, hash: table.hash }, gainTarget: 1e-9, maxIterations: 50, ...extra }, { eqrTable: table });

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
  const { definition } = PRODUCT_EQR.v2();
  assert.deepEqual([definition.rule, definition.normalize], ['offset', { two: 'offset', three: 'additive' }]);
  for (const eqr of ['v3', 'none', '', null, 2]) assert.throws(() => preflopLabRequest({ ...ask, eqr }), { code: 'PREFLOP_SPEC_INVALID' }, `${eqr}`);
  assert.deepEqual(resolveSpec({ schema: 1, seats: 2, stacks: [4000, 4000] }).spec.eqr, { id: 'v1', hash: PRODUCT_EQR.v1().hash }, 'a spec that names none');
});

test('E10: what a result says of its table: calibrated; of three seats what v1\'s says, whose numbers they are', () => {
  const C = 2;
  const labels = (table, extra, input) => {
    const { spec, tables } = specOf(table, { maxIterations: 1, ...extra });
    const solver = createPreflopSolver(spec, tables, input, { exact: true });
    solver.step(1);
    return solver.result().abstraction.filter((label) => /eqr/.test(label));
  };
  const two = jointModel(2, { pair: syntheticBundle(C, 3).pair });
  const three = jointModel(3, syntheticBundle(C, 3));
  assert.deepEqual(labels(added(C), { seats: 2, stacks: [2500, 2500], ante: 100 }, two), ['eqr-added-2-calibrated']);
  assert.deepEqual(labels(added(C), { seats: 3, stacks: [2000, 2000, 2000], ante: 0 }, three), ['eqr-added-2-calibrated', 'eqr-three-additive']);
  assert.deepEqual(labels(old(C), { seats: 3, stacks: [2000, 2000, 2000], ante: 0 }, three), ['eqr-v1-2-uncalibrated', 'eqr-three-additive']);
  assert.deepEqual(labels(added(C), { seats: 2, stacks: [1500, 1500], ante: 100, tree: { shape: 'pushfold', caps: [2, 2, 2, 2] }, eqr: 'none' }, two), []);
});

test('E11: in prize money the three-seat shares that are cut are v1\'s, list for list; what a table of corrections allocates, in chips and in prize money, is what the estimate says', async () => {
  const C = 3;
  const of = (one, prizes) => specOf(one, { seats: 4, stacks: [2000, 10000, 10000, 10000], ante: 100, maxIterations: 1, ...(prizes ? { utility: icmUtility([5000, 3000, 2000]) } : {}) });
  const snapshot = snapshotOf(C, 9);
  const [mine, before] = [added(C), old(C)].map((one) => { const { spec, tables } = of(one, true); const tree = buildTree(spec, tables); return { keys: clipKeysOf(tree, tables), lists: clipLists(tree, tables, independentModel(snapshot, null, { icm: true })) }; });
  assert.ok(before.keys.length > 0);
  assert.deepEqual(mine, before);
  const typed = {};
  for (const icm of [false, true]) for (const [name, table] of [['added', added(C)], ['old', old(C)]]) {
    const { spec, tables } = of(table, icm);
    const solver = await createPreflopWorkerSolver({ spec, tables, model: independentModel(snapshot, null, { icm }), threads: 0 });
    await solver.step(1);
    assert.deepEqual([solver.coordinatorBytes()], solver.estimate.typed, `${name}, ${icm ? 'prizes' : 'chips'}`);
    typed[`${name} ${icm}`] = solver.estimate.typed[0];
    await solver.close();
  }
  assert.ok(typed['added false'] > typed['old false'], 'what is won apart from what was paid, and the figures');
});

test('a result is held to what its request asks for: how much was given up is told on table v2 in chips, and nowhere else; the cache asks the same', (t) => {
  const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
  const ask = { seats: 2, stacksBb: [25, 25], anteBbPercent: 100, payouts: null };
  const requests = [ask, { ...ask, eqr: 'v2' }, { ...ask, seats: 3, stacksBb: [25, 25, 25], payouts: [5000, 3000, 2000], eqr: 'v2' }].map((one) => preflopLabRequest(one));
  assert.deepEqual(requests.map((one) => { const { seats, utility, floor } = labExpects(one); return [seats, utility?.kind, floor]; }), [[2, undefined, false], [2, undefined, true], [3, 'icm', false]]);
  // a small result on an additive table, and the same without its figures, held to each
  const C = 3;
  const table = added(C, 400);
  const { spec, tables } = specOf(table, { seats: 2, stacks: [2500, 2500], ante: 100, maxIterations: 25 });
  const solver = createPreflopSolver(spec, tables, jointModel(2, { pair: syntheticBundle(C, 4).pair }));
  solver.step(25);
  const result = solver.result();
  const held = { hash: result.hashes.spec, identity: result.hashes.model, seats: 2, utility: undefined };
  assert.ok(result.flopFloor.flopMass > 0 && result.flopFloor.flooredMass > 0, JSON.stringify(result.flopFloor));
  const { flopFloor, ...plain } = result;
  const verdicts = (one) => [true, false].map((floor) => checkResult(one, { ...held, floor }));
  assert.deepEqual([verdicts(result), verdicts(plain)], [[true, false], [false, true]]);
  for (const wrong of [{ ...flopFloor, flooredShare: 0 }, { ...flopFloor, flooredMass: flopFloor.flopMass * 2 }, { ...flopFloor, flopMass: NaN }, { flopMass: 1 }, null]) assert.equal(checkResult({ ...result, flopFloor: wrong }, { ...held, floor: true }), false, JSON.stringify(wrong));
  assert.deepEqual(summaryOf(result, requests[1]).flopFloor, flopFloor);
  assert.equal(Object.hasOwn(summaryOf(plain, requests[0]), 'flopFloor'), false);
  assert.deepEqual(decodeResult(encodeResult(result)).flopFloor, flopFloor);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqr-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { hash, ...expect } = held;
  writeCachedResult(hash, encodeResult(result), { dir });
  assert.deepEqual(readCachedResult(hash, { expect: { ...expect, floor: true }, dir }).flopFloor, flopFloor);
  assert.equal(readCachedResult(hash, { expect: { ...expect, floor: false }, dir }), null);
  // (PINS: what the hashes of the requests above would be made with; two of them are two specs)
  assert.notEqual(labSpecOf(requests[0], { pins: PINS }).hash, labSpecOf(requests[1], { pins: PINS }).hash);
});
