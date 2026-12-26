// The heads-up solver gives the bytes main gave before the three-player solver existed (issue 521): a flop solve and
// tournament (ICM) solves of a turn and a river, whose storage, gains, values and memory estimate were recorded from the
// base commit. (Turn and river solves in chips are pinned the same way by solver-lock-golden.test.js, the lab's answers by
// lab-turn-river-golden.test.js.)
//
// The expected values are recorded from the base commit, never from the code under test:
//   git archive <base commit> | tar -x -C <empty folder>
//   cp test/solver-threeway-headsup.test.js <that folder>/test/
//   cd <that folder> && THREEWAY_HEADSUP_RECORD=<file> node --test test/solver-threeway-headsup.test.js
// and <file> is copied to test/fixtures/solver-threeway-headsup.json. Recorded from 5d8fc938.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createLocalSolver, estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { kernelBytes, spec } from './helpers/solver-kernel-fixtures.mjs';

const FIXTURE = new URL('./fixtures/solver-threeway-headsup.json', import.meta.url);
const RECORD = process.env.THREEWAY_HEADSUP_RECORD ?? null;
const ITERATIONS = 6;
const FLOP = ['Ks', '9d', '4c'];
const RANGES = [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1, 99: 0.25 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, JTs: 0.75 }];
const ICM = { kind: 'icm', stacks: [20, 11.5, 34, 17.5], payouts: [5000, 3000, 2000], seats: [3, 0] };
const SPOTS = {
  flop: spec({ street: 'flop', board: FLOP, pot: 5.5, stack: 17.5, ranges: RANGES, tree: { bet: [0.5], raise: [], maxRaises: 0 } }),
  'turn icm': spec({ street: 'turn', board: [...FLOP, '7h'], pot: 5.5, stack: 17.5, ranges: RANGES, tree: { bet: [0.5], raise: [0.6], maxRaises: 1 }, utility: ICM }),
  'river icm': spec({ street: 'river', board: [...FLOP, '7h', '2s'], pot: 5.5, stack: 17.5, ranges: RANGES, tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 }, utility: ICM }),
};

const sha = (...buffers) => { const hash = createHash('sha256'); for (const buffer of buffers) hash.update(buffer); return hash.digest('hex'); };
const bits = (value) => { const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return bytes.toString('hex'); };
const inBits = (value) => (typeof value === 'number' ? bits(value) : Object.fromEntries(Object.entries(value).map(([key, list]) => [key, list.map(bits)])));

/** What a solve of a spot is: its storage after a few iterations, how far it is from equilibrium, its values and its estimate. */
async function measure(description) {
  const kernelSpot = prepareKernelSpot(description);
  const local = createLocalSolver({ spot: kernelSpot });
  for (let it = 0; it < ITERATIONS; it += 1) local.solver.iterate();
  const { regrets, sums } = kernelBytes(local.pages());
  const seen = { storage: sha(regrets, sums), gap: inBits(local.solver.exploitability()), values: [0, 1].map((p) => bits(local.solver.gameValue(p))) };
  const split = await createWorkerSolver({ kernelSpot, threads: 2 });
  try {
    for (let it = 0; it < ITERATIONS; it += 1) await split.iterate();
    const gap = inBits(await split.exploitability());
    const pages = kernelBytes(await split.copyStorage());
    assert.deepEqual({ storage: sha(pages.regrets, pages.sums), gap }, { storage: seen.storage, gap: seen.gap }, 'two threads give the bytes of none');
  } finally {
    assert.deepEqual(await split.close(), { confirmed: true });
  }
  return { ...seen, memory: [0, 1, 2, 4].map((threads) => estimateKernelBytes(kernelSpot, { threads })) };
}

const recorded = {};
for (const [name, description] of Object.entries(SPOTS)) {
  test(`a heads-up solve is main's byte for byte: ${name}`, async () => {
    const golden = JSON.parse(JSON.stringify(await measure(description)));
    if (RECORD !== null) {
      recorded[name] = golden;
      fs.writeFileSync(RECORD, `${JSON.stringify({ iterations: ITERATIONS, spots: recorded }, null, 1)}\n`);
      return;
    }
    const expected = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    assert.equal(expected.iterations, ITERATIONS);
    assert.deepEqual(golden, expected.spots[name]);
  });
}

// (Imported here: the recording runs on a commit without these modules.)
test('and is the same around a three-player solve in the same process', { skip: RECORD !== null }, async () => {
  const { prepareThreewaySpot } = await import('../training/solver/threeway-spot.js');
  const { createLocalThreeway } = await import('../training/solver/threeway-split.js');
  const expected = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).spots;
  const threeway = (utility) => createLocalThreeway({ spot: prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'turn', board: [...FLOP, '7h'], pot: 5.5, stacks: [17.5, 17.5, 17.5],
    ranges: [...RANGES, { TT: 1, KJs: 1 }], tree: 'small', line: null, observed: null, ...(utility ? { utility } : {}) }) }).solver;
  const chips = threeway(null);
  const prizes = threeway({ kind: 'icm', stacks: [17.5, 17.5, 17.5, 20], starts: [19, 19, 20, 20], payouts: [5000, 3000, 2000], seats: [0, 1, 2] });
  for (const name of ['river icm', 'turn icm']) {
    // Between two iterations of theirs.
    for (const solver of [chips, prizes]) { solver.iterate(); solver.gains(); }
    assert.deepEqual(JSON.parse(JSON.stringify(await measure(SPOTS[name]))), expected[name], name);
  }
  chips.iterate();
  assert.equal(chips.iteration, 3);
});
