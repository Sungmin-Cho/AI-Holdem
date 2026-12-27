// #498 PR-B2b (DESIGN §13.1, §13.2, §13.5; O3a and the request part of O11): the ICM utility of a preflop spec, the
// request that makes it, and the spec hash that names it. Winner-take-all is chip EV, the same spec, hash and bytes;
// prizes that pay every seat the same are refused (PREFLOP_UNSUPPORTED, reason icm-flat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { canonicalJson, specHash } from '../training/preflop-solver/identity.js';
import { labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import {
  ENCODING_VERSION, KERNEL_VERSION, LOWRANK_ICM_VERSION, LOWRANK_VERSION, RESULT_SCHEMA, TREE_VERSION,
} from '../training/preflop-solver/versions.js';

const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code ?? String(error); } };
const reasonOf = (fn) => { try { fn(); return null; } catch (error) { return [error.code, error.reason ?? null]; } };
const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
const icm = (prizes) => ({ kind: 'icm', prizes, outcome: 'icm-outcome-v1' });
const base = (over = {}) => ({ schema: 1, seats: 3, stacks: [3000, 2000, 1500], ante: 100, ...over });

test('an ICM utility is { kind: icm, prizes, outcome: icm-outcome-v1 } in the normal form; chip EV stays { kind: chip }', () => {
  const { spec } = resolveSpec(base({ utility: icm([5000, 3000, 2000]) }));
  assert.deepEqual(spec.utility, icm([5000, 3000, 2000]));
  assert.ok(Object.isFrozen(spec.utility) && Object.isFrozen(spec.utility.prizes));
  // resolving the normal form gives it back
  assert.deepEqual(resolveSpec({ ...spec }).spec, spec);
  // chip EV: the same normal form as before B2b, given or left out
  assert.deepEqual(resolveSpec(base()).spec.utility, { kind: 'chip' });
  assert.deepEqual(resolveSpec(base({ utility: { kind: 'chip' } })).spec, resolveSpec(base()).spec);
  // the spec layer takes [10000] as ICM (a test forces the ICM kernel with it, O3b); the request layer never makes it
  assert.deepEqual(resolveSpec(base({ utility: icm([10000]) })).spec.utility, icm([10000]));
  assert.deepEqual(resolveSpec(base({ seats: 2, stacks: [3000, 2000], utility: icm([6000, 4000]) })).spec.utility, icm([6000, 4000]));
});

test('an ICM utility outside the normal form is refused', () => {
  for (const utility of [
    { kind: 'icm', prizes: [5000, 3000, 2000] }, // no outcome model
    { kind: 'icm', prizes: [5000, 3000, 2000], outcome: 'icm-outcome-v2' },
    { kind: 'icm', prizes: [5000, 3000, 2000], outcome: 'icm-outcome-v1', extra: 1 },
    icm([5000, 3000, 1000]), // does not add up to 10000
    icm([3000, 5000, 2000]), // a lower place pays more
    icm([5000, 3000, 1000, 1000]), // more places than seats
    icm([5000, 3000, 2000, 0]),
    icm([5000.5, 2999.5, 2000]),
    icm([]),
    icm('sng-50-30-20'),
    { kind: 'icm-outcome-v1' },
    { kind: 'ICM', prizes: [5000, 3000, 2000], outcome: 'icm-outcome-v1' }, // only kind icm is ICM
    { kind: 'chip', prizes: [10000] },
    null,
  ]) assert.equal(codeOf(() => resolveSpec(base({ utility }))), 'PREFLOP_SPEC_INVALID', JSON.stringify(utility));
});

test('the spec hash of an ICM spec names the ICM decomposition version; a chip spec\'s options are those of B2a', () => {
  const { spec, tables } = resolveSpec(base({ utility: icm([5000, 3000, 2000]) }));
  const chip = resolveSpec(base());
  const identity = { kind: 'tables', players: 3, classes: 169, builder: 1, pair: PINS.pair, triple: PINS.triple };
  const expected = (s, lowrank) => createHash('sha256').update(canonicalJson({
    result: RESULT_SCHEMA, encoding: ENCODING_VERSION, spec: s, tree: TREE_VERSION, sizes: tables.sizesHash, model: identity, options: { exact: false, kernel: KERNEL_VERSION, lowrank },
  }), 'utf8').digest('hex');
  assert.equal(LOWRANK_ICM_VERSION, 1);
  assert.equal(specHash(spec, tables, identity, { exact: false, rank: 16 }), expected(spec, { version: LOWRANK_VERSION, rank: 16, icm: LOWRANK_ICM_VERSION }));
  assert.equal(specHash(chip.spec, chip.tables, identity, { exact: false, rank: 16 }), expected(chip.spec, { version: LOWRANK_VERSION, rank: 16 }));
  // the exact mode has no decomposition, ICM or not
  assert.notEqual(specHash(spec, tables, identity, { exact: true, rank: 16 }), specHash(spec, tables, identity, { exact: false, rank: 16 }));
  // two prize structures, and ICM against chip, are different hashes
  const other = resolveSpec(base({ utility: icm([6000, 4000]) }));
  const hashes = [spec, chip.spec, other.spec].map((s) => specHash(s, tables, identity, { exact: false, rank: 16 }));
  assert.equal(new Set(hashes).size, 3);
});

const ask = (over = {}) => ({ seats: 3, stacksBb: [40, 30, 20], anteBbPercent: 100, payouts: null, ...over });

test('O3a: winner-take-all is chip EV: the request, the spec and its hash are those of no prizes at all', () => {
  const chip = preflopLabRequest(ask());
  assert.equal(Object.hasOwn(chip, 'prizes'), false, 'a chip request carries no prizes');
  const chipSpec = labSpecOf(chip, { pins: PINS });
  for (const payouts of [null, 'winner-take-all', [10000], { presetId: 'winner-take-all', shares: [10000] }]) {
    const request = preflopLabRequest(ask({ payouts }));
    assert.deepEqual(request, chip, JSON.stringify(payouts));
    const made = labSpecOf(request, { pins: PINS });
    assert.deepEqual(made.spec, chipSpec.spec);
    assert.equal(made.hash, chipSpec.hash);
    assert.deepEqual(made.spec.utility, { kind: 'chip' });
  }
});

// (implementation review r1) the encoded result, too: each winner-take-all form solves to the bytes of no prizes at all (a
// heads-up table on the committed pair table, the service's model choice: ICM only for a request with prizes)
test('O3a: each winner-take-all form solves to the encoded bytes of no prizes at all; prizes below first place do not', () => {
  const pinOf = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
  const pins = { pair: pinOf('allin2-v1.sha256'), triple: pinOf('allin3-v1.sha256') };
  const pair = pairSource(openAllin2(fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url)), pins.pair));
  const bytesOf = (payouts) => {
    const request = preflopLabRequest({ seats: 2, stacksBb: [40, 30], anteBbPercent: 0, payouts });
    const { spec, tables } = labSpecOf(request, { pins });
    const solver = createPreflopSolver({ ...spec, maxIterations: 25 }, tables, jointModel(2, { pair }, { pair: pins.pair }, { icm: request.prizes !== undefined }));
    solver.step(25);
    return encodeResult(solver.result());
  };
  const chip = bytesOf(null);
  for (const payouts of ['winner-take-all', [10000], { presetId: 'winner-take-all', shares: [10000] }]) {
    assert.deepEqual(bytesOf(payouts), chip, JSON.stringify(payouts));
  }
  assert.notDeepEqual(bytesOf([6000, 4000]), chip, 'the control: prizes below first place');
});

test('prizes below first place are an ICM request: its spec carries the normalized shares, its hash is its own', () => {
  const sng = preflopLabRequest(ask({ payouts: 'sng-50-30-20' }));
  assert.deepEqual(sng.prizes, [5000, 3000, 2000]);
  const made = labSpecOf(sng, { pins: PINS });
  assert.deepEqual(made.spec.utility, icm([5000, 3000, 2000]));
  // the same structure as a list is the same request
  assert.deepEqual(preflopLabRequest(ask({ payouts: [5000, 3000, 2000] })), sng);
  const two = preflopLabRequest({ seats: 2, stacksBb: [40, 30], anteBbPercent: 0, payouts: [6000, 4000] });
  assert.deepEqual(labSpecOf(two, { pins: PINS }).spec.utility, icm([6000, 4000]));
  // a list shorter than the seats pays nothing below its last place: not flat
  assert.deepEqual(preflopLabRequest(ask({ payouts: [5000, 5000] })).prizes, [5000, 5000]);
  const hashes = [ask(), ask({ payouts: 'sng-50-30-20' }), ask({ payouts: [6000, 4000] }), ask({ payouts: [5000, 5000] })]
    .map((one) => labSpecOf(preflopLabRequest(one), { pins: PINS }).hash);
  assert.equal(new Set(hashes).size, 4);
});

test('O11 (request): every seat paid the same is PREFLOP_UNSUPPORTED icm-flat; a preset for more seats is PAYOUTS_INVALID', () => {
  assert.deepEqual(reasonOf(() => preflopLabRequest({ seats: 2, stacksBb: [40, 30], anteBbPercent: 0, payouts: [5000, 5000] })), ['PREFLOP_UNSUPPORTED', 'icm-flat']);
  assert.deepEqual(reasonOf(() => preflopLabRequest({ seats: 4, stacksBb: [40, 30, 20, 20], anteBbPercent: 0, payouts: [2500, 2500, 2500, 2500] })), ['PREFLOP_UNSUPPORTED', 'icm-flat']);
  // the reason payouts of B1 and B2a is no longer told
  for (const payouts of ['sng-50-30-20', [7000, 3000], 'mtt-ft-9']) {
    const seats = payouts === 'mtt-ft-9' ? 9 : 3;
    assert.equal(codeOf(() => preflopLabRequest({ seats, stacksBb: Array(seats).fill(30), anteBbPercent: 0, payouts })), null, JSON.stringify(payouts));
  }
  assert.equal(codeOf(() => preflopLabRequest({ seats: 2, stacksBb: [40, 30], anteBbPercent: 0, payouts: 'sng-50-30-20' })), 'PAYOUTS_INVALID');
  assert.equal(codeOf(() => preflopLabRequest({ seats: 8, stacksBb: Array(8).fill(30), anteBbPercent: 0, payouts: 'mtt-ft-9' })), 'PAYOUTS_INVALID');
  // an invalid request is invalid before it is unsupported
  assert.equal(codeOf(() => preflopLabRequest({ seats: 2, stacksBb: [40, 14], anteBbPercent: 0, payouts: [5000, 5000] })), 'PREFLOP_SPEC_INVALID');
});
