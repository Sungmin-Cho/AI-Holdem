// The three fixed cases of B5 (#498 PR-A, DESIGN §4.10) and the SHA-256 of their result bytes: the solve in this
// thread (test/preflop-solver-solve.test.js) and the thread runner with any number of workers
// (test/preflop-solver-runner.test.js) must both give these bytes. A change of a pin is a change of every answer of
// this solver.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { resolveSpec } from '../../training/preflop-solver/spec.js';
import { independentModel, jointModel } from '../../training/preflop-solver/model.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../../training/pushfold/pf-model.js';
import { pairSource } from '../../training/pushfold/pf-source.js';
import { openAllin2 } from '../../training/pushfold/allin-tables.js';
import { independentInput, syntheticBundle } from './preflop-sources.mjs';

const specOf = ({
  seats, stack, ante = 0, caps, eqr = 'none', maxIterations,
}) => resolveSpec({
  schema: 1, seats, stacks: new Array(seats).fill(stack), ante, tree: caps === undefined ? {} : { caps }, eqr, maxIterations, gainTarget: 1e-12,
});

let realPair = null;
function realPairModel() {
  if (realPair === null) {
    const bytes = fs.readFileSync(new URL('../../training/data/allin2-v1.bin', import.meta.url));
    const sha = createHash('sha256').update(bytes).digest('hex');
    realPair = jointModel(2, { pair: pairSource(openAllin2(bytes, sha)) }, { pair: sha });
  }
  return realPair;
}

/** Each case: ({ shared }) => { spec, tables, model }, the model's big arrays on shared memory when `shared`. */
export const B5_CASES = {
  'two seats 15 BB on the real pair table': () => ({
    ...specOf({ seats: 2, stack: 1500, maxIterations: 100, eqr: 'v1' }), model: realPairModel(),
  }),
  'three seats synthetic': ({ shared = false } = {}) => ({
    ...specOf({ seats: 3, stack: 2500, ante: 100, maxIterations: 75 }), model: jointModel(3, syntheticBundle(5, 33), null, { shared }),
  }),
  'six seats synthetic with an ante': ({ shared = false } = {}) => ({
    ...specOf({
      seats: 6, stack: 1500, ante: 100, caps: { table: null, tableHash: null, values: [3, 3, 2, 2] }, maxIterations: 50,
    }),
    model: independentModel(modelSnapshot(p2IndependentModel(independentInput(5, 41))), null, { shared }),
  }),
};

export const B5_PINNED = {
  'two seats 15 BB on the real pair table': 'b0e4e4229904c9a4397a9d18ea52836849affecce90b6932bdce1bb3d7f3f2ce',
  'three seats synthetic': '5a05a26612a12ae5bc076d8105d1043a6a15b377d1a28d42cd0d56cb3f4b9821',
  'six seats synthetic with an ante': '1b982eadb1c5e4bb1bcadf5e384cd05834b79ca4f212cd0c62501d8359c9985d',
};
