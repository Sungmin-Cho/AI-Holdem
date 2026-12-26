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

// (#498 PR-B2a raised the tree version: the header's spec and tree hashes and the label `tree-v2` changed these, and only
// the header — B5_BLOCKS keeps the blocks as the tree v1 gave them)
export const B5_PINNED = {
  'two seats 15 BB on the real pair table': '13031fafdf4cd6428355804c7fe1229c3cd08c346763253de388c07514d00955',
  'three seats synthetic': '86814501a457e74f1125aa8750569e05b2cc6233edad065e934b47c9cfa55661',
  'six seats synthetic with an ante': 'f20a84e37fb480e8539f024a2fe9081aa2a7bdd74f00b0eed676f53a866e0936',
};

/** The SHA-256 of a result's blocks (every byte after the header), pinned when the tree was v1 (#498 PR-A): the numbers. */
export const B5_BLOCKS = {
  'two seats 15 BB on the real pair table': '95901c49e8e8a5d034e368c006c3ac4b6e2867e25b40debc609f280f8848793c',
  'three seats synthetic': 'f680f54716e0e37d06ed31506faeb8bdc213c0ccc72f91a5365c23668a0d55ad',
  'six seats synthetic with an ante': '3e3038ae79c19127e816c273a97f9df05fc1404e65b59f6d15136575fc7ee933',
};
/** The blocks of a result's bytes: what follows the 12-byte prefix and the header it gives the length of. */
export const blocksOf = (bytes) => bytes.subarray(12 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true));
/** The header of a result's bytes without what the tree version names (the spec and tree hashes, the label `tree-v…`), as JSON:
 * its EVs, gains, iterations and the other hashes. */
export function headerRestOf(bytes) {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  const { hashes: { spec, tree, ...hashes }, abstraction, ...rest } = header;
  return JSON.stringify({ ...rest, hashes, abstraction: abstraction.filter((label) => !/^tree-v/.test(label)) });
}
/** The SHA-256 of headerRestOf, pinned when the tree was v1 (#498 PR-A). */
export const B5_HEADER_REST = {
  'two seats 15 BB on the real pair table': 'b63f98779c475bc1b22a78646ccc20df7d9d925679ee2e2a3f821e80862af240',
  'three seats synthetic': '11ea098533cf493276f6bd8a053df0077ce2797a15f485c4e5d777d9ea4af835',
  'six seats synthetic with an ante': '1fab6466cc774a258dca4b9d4518793f8ac0675cb2c1d3fcbf41d3139907ca10',
};
