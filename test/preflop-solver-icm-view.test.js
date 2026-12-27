// #498 PR-B2b (DESIGN §13.8, §13.10 O4 and O19, pure part): what the lab reads of an ICM result. Its labels name the
// outcome model (icm-outcome-v1) beside the chip labels, which keep their conditions; its summary carries the utility (chip
// for a result without one) and the clipping figures; the check a result passes before it is kept or read back takes the
// utility of the spec asked for and the clipping figures' shape, and refuses either key on a chip result.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkResult, summaryOf } from '../training/preflop-solver/lab-view.js';
import { CLIP_CELLS_MAX } from '../training/preflop-solver/icm-prep.js';
import { abstractionOf } from '../training/preflop-solver/labels.js';
import { copyResult } from '../training/preflop-solver/solver.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { syntheticBundle } from './helpers/preflop-sources.mjs';
import { icmSpec, icmUtility } from './helpers/preflop-icm.mjs';
import {
  ICM_RESULT_CLASSES as C3, icmResults, PRIZES, requestOf, solved,
} from './helpers/preflop-icm-results.mjs';

// Results of each kind, solved here: two seats, three seats (joint, clipping), four seats (independent, decomposed and
// exact, clipping), and the chip results of the same stacks (test/helpers/preflop-icm-results.mjs; the lab page's tests
// read the same).
const { threeNoClip: _n, threeLinear: _l, ...RESULTS } = icmResults();

test('labels: an ICM result names icm-outcome-v1 first; the chip labels keep their conditions; a chip result has no ICM label', () => {
  const { two, three, four, fourExact, twoChip, threeChip, fourChip } = RESULTS;
  assert.equal(two.result.abstraction[0], 'icm-outcome-v1');
  assert.deepEqual(two.result.abstraction.slice(1), twoChip.result.abstraction, 'two seats: the chip labels, no equilibrium label');
  assert.ok(!two.result.abstraction.includes('no-equilibrium-guarantee'));
  for (const [icm, chip] of [[three, threeChip], [four, fourChip]]) {
    assert.deepEqual(icm.result.abstraction, ['icm-outcome-v1', ...chip.result.abstraction], `${icm.spec.seats} seats`);
    assert.ok(icm.result.abstraction.includes('eqr-three-additive') && icm.result.abstraction.includes('no-equilibrium-guarantee'));
  }
  assert.ok(four.result.abstraction.includes(`three-way-rank-${C3}`), 'the decomposed path names its rank');
  assert.ok(!fourExact.result.abstraction.some((label) => label.startsWith('three-way-rank-')), 'the exact mode does not');
  assert.ok(!three.result.abstraction.some((label) => label.startsWith('three-way-rank-')), 'nor the joint model');
  for (const chip of [twoChip, threeChip, fourChip]) assert.ok(!chip.result.abstraction.includes('icm-outcome-v1'));
  // the label function: the ICM label only when the descriptor says ICM, whatever else it says
  const descriptor = {
    seats: 2, shape: 'standard', caps: [2, 2, 2, 2], mode: 'joint2', sampledTriple: false, exact: false, rank: 3, eqr: null,
  };
  const usage = {
    three: false, triple: false, flop: true, flop3: false, flopAfterFold3: false,
  };
  assert.deepEqual(abstractionOf(descriptor, usage), []);
  assert.deepEqual(abstractionOf({ ...descriptor, utility: 'icm' }, usage), ['icm-outcome-v1']);
});

test('O19 summary: the utility of the result (chip for one without), and for ICM the clipping figures; nothing else is added', () => {
  const chipKeys = ['abstraction', 'anteBbPercent', 'claim', 'converged', 'ev', 'exploitability', 'gainTarget', 'gains', 'iterations', 'positions', 'root', 'seats', 'specHash', 'stacksBb', 'stopReason', 'utility'];
  for (const [name, { spec, result }] of Object.entries(RESULTS)) {
    const summary = summaryOf(result, requestOf(spec));
    if (spec.utility?.kind === 'icm') {
      assert.deepEqual(Object.keys(summary).sort(), [...chipKeys, 'icmClip'].sort(), name);
      assert.deepEqual(summary.utility, icmUtility(spec.utility.prizes), `${name}: the utility`);
      const { cells, flopMass, clippedMass, clippedShare, correction } = result.icmClip;
      assert.deepEqual(summary.icmClip, {
        cells, flopMass, clippedMass, clippedShare, correction,
      }, `${name}: the clipping figures, without the lists`);
    } else {
      assert.deepEqual(Object.keys(summary).sort(), chipKeys, name);
      assert.deepEqual(summary.utility, { kind: 'chip' }, name);
    }
  }
  // the summary is a projection: a change to the result after it was made does not reach it
  const { spec, result } = RESULTS.three;
  const summary = summaryOf(result, requestOf(spec));
  assert.ok(summary.icmClip.clippedShare > 0, 'a clipping fixture');
  result.utility.prizes[0] = 1;
  result.icmClip.flopMass = -1;
  assert.deepEqual(summary.utility.prizes, PRIZES);
  assert.ok(summary.icmClip.flopMass > 0);
  result.utility.prizes[0] = PRIZES[0];
  result.icmClip.flopMass = summary.icmClip.flopMass;
  // a result without the key (B1, B2a) is chip EV
  const { utility: _u, ...old } = RESULTS.twoChip.result;
  assert.deepEqual(summaryOf(old, requestOf(RESULTS.twoChip.spec)).utility, { kind: 'chip' });
  // a two-seat ICM summary keeps its exploitability (zero-sum); none above two seats
  assert.equal(summaryOf(RESULTS.two.result, requestOf(RESULTS.two.spec)).exploitability, (RESULTS.two.result.gains[0] + RESULTS.two.result.gains[1]) / 2);
});

test('O19 check: an ICM result passes only for the ICM utility of its spec; a chip result carries neither key; the clipping figures are whole', () => {
  const expect = ({ spec, result }) => ({
    hash: result.hashes.spec, identity: result.hashes.model, seats: spec.seats, ...(spec.utility ? { utility: spec.utility } : {}),
  });
  for (const [name, entry] of Object.entries(RESULTS)) assert.equal(checkResult(entry.result, expect(entry)), true, name);
  const { three, threeChip } = RESULTS;
  const want = expect(three);
  const changed = (change) => { const copy = copyResult(three.result); change(copy); return copy; };
  const refused = {
    'asked as chip EV': [three.result, { ...want, utility: undefined }],
    'asked with the chip utility': [three.result, { ...want, utility: { kind: 'chip' } }],
    'asked with a utility of another kind': [three.result, { ...want, utility: { ...want.utility, kind: 'other' } }],
    'asked with other prizes': [three.result, { ...want, utility: icmUtility([6000, 4000]) }],
    'another outcome model': [three.result, { ...want, utility: { ...want.utility, outcome: 'icm-outcome-v2' } }],
    'a utility of other prizes': [changed((r) => { r.utility = icmUtility([6000, 4000]); }), want],
    'a utility with one more field': [changed((r) => { r.utility = { ...r.utility, extra: 1 }; }), want],
    'no clipping figures': [changed((r) => { delete r.icmClip; }), want],
    'a negative cell count': [changed((r) => { r.icmClip.cells = -1; }), want],
    'a fractional cell count': [changed((r) => { r.icmClip.cells = 0.5; }), want],
    'a list of no key': [changed((r) => { r.icmClip.keys = [{ cells: 0, weight: 0 }]; }), want],
    'lists whose cells are not the count': [changed((r) => { r.icmClip.keys = r.icmClip.keys.map((k) => ({ ...k, cells: k.cells + 1 })); }), want],
    'a share without a flop mass': [changed((r) => { r.icmClip.flopMass = 0; }), want],
    'no share with a flop mass': [changed((r) => { r.icmClip.clippedShare = null; }), want],
    'a share that is not the masses\'': [changed((r) => { r.icmClip.clippedShare /= 2; }), want],
    // (implementation review r2: the share said with the masses, so that only the share's bound refuses it)
    'a clipped mass above the flop mass': [changed((r) => { r.icmClip.clippedMass = 2 * r.icmClip.flopMass; r.icmClip.clippedShare = r.icmClip.clippedMass / r.icmClip.flopMass; }), want],
    'a correction that is not a number': [changed((r) => { r.icmClip.correction = null; }), want],
    'one more field': [changed((r) => { r.icmClip.extra = 0; }), want],
    // (implementation review r1) the figures' own relations: a list holds at most CLIP_CELLS_MAX cells and has weight exactly
    // when it has cells; masses and correction are not below 0; no flop mass means no clipped mass and no correction
    'a list longer than CLIP_CELLS_MAX': [changed((r) => { r.icmClip.keys = [{ key: 'k', cells: CLIP_CELLS_MAX + 1, weight: 0.5 }]; r.icmClip.cells = CLIP_CELLS_MAX + 1; }), want],
    'a list of cells and no weight': [changed((r) => { r.icmClip.keys = [{ key: 'k', cells: 2, weight: 0 }]; r.icmClip.cells = 2; }), want],
    'a list of weight and no cells': [changed((r) => { r.icmClip.keys = [{ key: 'k', cells: 0, weight: 0.5 }]; r.icmClip.cells = 0; }), want],
    'a list of a negative weight': [changed((r) => { r.icmClip.keys = [{ key: 'k', cells: 2, weight: -0.5 }]; r.icmClip.cells = 2; }), want],
    'a correction below 0': [changed((r) => { r.icmClip.correction = -1e-12; }), want],
    'a clipped mass and a correction with no flop mass': [changed((r) => {
      Object.assign(r.icmClip, { flopMass: 0, clippedMass: 0.125, clippedShare: null, correction: 0.05 });
    }), want],
    'a correction with no flop mass': [changed((r) => { Object.assign(r.icmClip, { flopMass: 0, clippedMass: 0, clippedShare: null, correction: 0.05 }); }), want],
    // (implementation review r2) a flop mass is a reach probability; the lists' cells are the cells that clip; a correction is
    // below 4 per unit of clipped mass (each with its share said with its masses)
    'a flop mass above one': [changed((r) => { r.icmClip.flopMass = 1 + 1e-8; r.icmClip.clippedShare = r.icmClip.clippedMass / r.icmClip.flopMass; }), want],
    'a clipped mass with no cell in the lists': [changed((r) => {
      r.icmClip.keys = r.icmClip.keys.map((k) => ({ ...k, cells: 0, weight: 0 }));
      r.icmClip.cells = 0;
    }), want],
    'a correction above 4 per unit of clipped mass': [changed((r) => { r.icmClip.correction = 4.01 * r.icmClip.clippedMass; }), want],
    'a chip result asked as ICM': [threeChip.result, { ...expect(threeChip), utility: three.spec.utility }],
    'a chip result with a utility': [(() => { const copy = copyResult(threeChip.result); copy.utility = { kind: 'chip' }; return copy; })(), expect(threeChip)],
    'a chip result with clipping figures': [(() => { const copy = copyResult(threeChip.result); copy.icmClip = three.result.icmClip; return copy; })(), expect(threeChip)],
  };
  for (const [name, [result, asked]] of Object.entries(refused)) assert.equal(checkResult(result, asked), false, name);
  // their controls: a list of exactly CLIP_CELLS_MAX cells; no flop mass with nothing clipped and no correction
  assert.equal(checkResult(changed((r) => { r.icmClip.keys = [{ key: 'k', cells: CLIP_CELLS_MAX, weight: 0.5 }]; r.icmClip.cells = CLIP_CELLS_MAX; }), want), true, 'a list of CLIP_CELLS_MAX cells');
  // (with nothing clipped: no cell in the lists, r2)
  assert.equal(checkResult(changed((r) => {
    r.icmClip.keys = [{ key: 'k', cells: 0, weight: 0 }];
    Object.assign(r.icmClip, { cells: 0, clippedMass: 0, clippedShare: 0, correction: 0 });
  }), want), true, 'a list of no cell and no weight');
  assert.equal(checkResult(changed((r) => { Object.assign(r.icmClip, { flopMass: 0, clippedMass: 0, clippedShare: null, correction: 0 }); }), want), true, 'no flop mass, nothing clipped');
  // (r2) a flop mass of one; no cell in the lists with nothing clipped and no correction; a correction of 4 per unit
  assert.equal(checkResult(changed((r) => { r.icmClip.flopMass = 1; r.icmClip.clippedShare = r.icmClip.clippedMass; }), want), true, 'a flop mass of one');
  assert.equal(checkResult(changed((r) => {
    r.icmClip.keys = r.icmClip.keys.map((k) => ({ ...k, cells: 0, weight: 0 }));
    Object.assign(r.icmClip, { cells: 0, clippedMass: 0, clippedShare: 0, correction: 0 });
  }), want), true, 'no cell in the lists, nothing clipped');
  assert.equal(checkResult(changed((r) => { r.icmClip.correction = 4 * r.icmClip.clippedMass; }), want), true, 'a correction of 4 per unit of clipped mass');
  assert.ok(three.result.icmClip.cells > 0 && three.result.icmClip.clippedMass > 0 && three.result.icmClip.flopMass < 1, 'the fixture clips, below a flop mass of one');
  // a result that reaches no three-seat flop end: no share, and a flop mass of 0
  const { spec, tables } = icmSpec({ stacks: [1500, 2500], prizes: [6000, 4000], maxIterations: 5 });
  const two = solved({ spec, tables }, jointModel(2, { pair: syntheticBundle(C3, 17).pair }, null, { icm: true }));
  assert.deepEqual(two.icmClip, {
    cells: 0, keys: [], flopMass: 0, clippedMass: 0, clippedShare: null, correction: 0,
  });
  assert.equal(checkResult(two, expect({ spec, result: two })), true);
  // the spec layer's winner-take-all ICM spec (tests only) is an ICM result as any other
  const wta = resolveSpec({
    schema: 1, seats: 2, stacks: [1500, 2500], ante: 100, eqr: 'none', maxIterations: 5, gainTarget: 1e-12, utility: icmUtility([10000]),
  });
  const forced = solved(wta, jointModel(2, { pair: syntheticBundle(C3, 17).pair }, null, { icm: true }));
  assert.equal(checkResult(forced, expect({ spec: wta.spec, result: forced })), true);
});
