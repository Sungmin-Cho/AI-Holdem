// #498 PR-B2b: finished preflop results of each kind, solved here on synthetic sources of three classes (light: a few solves of 20
// iterations), for the tests of what the lab reads of a result and shows of it (DESIGN §13.10 O19: a summary is made from a
// result by the product's summaryOf, not written by hand). Two seats (joint, linear prizes), three seats (joint, with clipping,
// without, and linear prizes), four seats (independent, decomposed and exact, with clipping), six seats (independent, with the caps
// table icm-v1), and the chip results of the same stacks.
import { createPreflopSolver } from '../../training/preflop-solver/solver.js';
import { decodeResult, encodeResult } from '../../training/preflop-solver/result.js';
import { independentModel, jointModel } from '../../training/preflop-solver/model.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../../training/pushfold/pf-model.js';
import { independentInput, syntheticBundle } from './preflop-sources.mjs';
import { icmSpec, syntheticEqr } from './preflop-icm.mjs';

export const PRIZES = [5000, 3000, 2000];
const C3 = 3;
export const ICM_RESULT_CLASSES = C3;

/** A spec solved to its iteration limit, its result read back from its bytes. */
export function solved({ spec, tables }, model, options = {}) {
  const solver = createPreflopSolver(spec, tables, model, options);
  solver.step(spec.maxIterations);
  return decodeResult(encodeResult(solver.result()));
}

/** The lab request a spec of these results stands for (what summaryOf reads of it besides the result). */
export const requestOf = (spec) => ({
  seats: spec.seats, stacksBb: spec.stacks.map((chips) => chips / 100), anteBbPercent: spec.ante, prizes: spec.utility?.prizes,
});

/** The results, each `{ spec, result }` (a result decoded from its bytes, as the cache gives it). */
export function icmResults() {
  const tilted = syntheticBundle(C3, 29, { tilt: 30 });
  const snapTilted = modelSnapshot(p2IndependentModel(independentInput(C3, 13, { tilt: 30 })));
  const two = icmSpec({ stacks: [1500, 2500], prizes: [6000, 4000], eqr: syntheticEqr(C3, 2), maxIterations: 20 });
  const three = icmSpec({ stacks: [1500, 2200, 1800], prizes: PRIZES, eqr: syntheticEqr(C3, 5, { clip: true }), maxIterations: 20 });
  const threeNoClip = icmSpec({ stacks: [1500, 2200, 1800], prizes: PRIZES, eqr: syntheticEqr(C3, 5), maxIterations: 20 });
  const threeLinear = icmSpec({ stacks: [1500, 2200, 1800], prizes: [6000, 2000, 2000], eqr: syntheticEqr(C3, 5, { clip: true }), maxIterations: 20 });
  const four = icmSpec({ stacks: [1500, 1700, 1500, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 4, { clip: true }), maxIterations: 20 });
  // (six seats in prize money take the caps table icm-v1, their chip twin v1: the coordinator's ruling on the B10 time targets)
  const six = icmSpec({ stacks: [1500, 1700, 1500, 1500, 1600, 1500], prizes: PRIZES, eqr: syntheticEqr(C3, 6, { clip: true }), maxIterations: 20 });
  const chipOf = (s) => icmSpec({ stacks: s.spec.stacks, eqr: s.tables.eqr, maxIterations: 20 });
  const pair = { pair: syntheticBundle(C3, 17).pair };
  return {
    two: { spec: two.spec, result: solved(two, jointModel(2, pair, null, { icm: true })) },
    three: { spec: three.spec, result: solved(three, jointModel(3, tilted, null, { icm: true })) },
    threeNoClip: { spec: threeNoClip.spec, result: solved(threeNoClip, jointModel(3, tilted, null, { icm: true })) },
    threeLinear: { spec: threeLinear.spec, result: solved(threeLinear, jointModel(3, tilted, null, { icm: true })) },
    four: { spec: four.spec, result: solved(four, independentModel(snapTilted, null, { icm: true })) },
    fourExact: { spec: four.spec, result: solved(four, independentModel(snapTilted, null, { icm: true }), { exact: true }) },
    twoChip: { spec: chipOf(two).spec, result: solved(chipOf(two), jointModel(2, pair)) },
    threeChip: { spec: chipOf(three).spec, result: solved(chipOf(three), jointModel(3, tilted)) },
    fourChip: { spec: chipOf(four).spec, result: solved(chipOf(four), independentModel(snapTilted)) },
    six: { spec: six.spec, result: solved(six, independentModel(snapTilted, null, { icm: true })) },
    sixChip: { spec: chipOf(six).spec, result: solved(chipOf(six), independentModel(snapTilted)) },
  };
}
