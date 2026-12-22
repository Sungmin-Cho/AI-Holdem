// A solve without locks (issue 487) gives the bytes main gave before node locking existed: the storage after a few
// iterations, the exploitability and the game values, whatever the thread count and the lanes, the storage of cfr.js,
// and every number of the memory estimate.
//
// The expected values are recorded from the base commit, never from the code under test:
//   git archive <base commit> | tar -x -C <empty folder>
//   cp test/solver-lock-golden.test.js <that folder>/test/
//   cd <that folder> && LOCK_GOLDEN_RECORD=<file> node --test test/solver-lock-golden.test.js
// and <file> is copied to test/fixtures/solver-lock-golden.json. A change of the kernel that is meant to change a solve
// records it again in the same way, from the commit that made the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { LANES } from '../training/solver/kernel.js';
import { createLocalSolver, estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createWorkerSolver } from '../tools/solver-workers.js';
import { kernelBytes, presetSpec, referenceBytes, referenceFor, spec } from './helpers/solver-kernel-fixtures.mjs';

const FIXTURE = new URL('./fixtures/solver-lock-golden.json', import.meta.url);
const RECORD = process.env.LOCK_GOLDEN_RECORD ?? null;
const ITERATIONS = 12;
const THREADS = [0, 1, 2];
const LANE_CHOICES = [null, 0, LANES];

// Every kind of block and part: a turn with a river below (an upper part, entries, blocks walked in lanes), with one
// size and with several; a river spot of the lab (the root block alone); a half street that starts with the player in
// position (the kernel only: cfr.js has no such root).
const RANGES = [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1, 99: 0.25 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, JTs: 0.75 }];
const TURN = ['Ks', '9d', '4c', '7h'];
const SPOTS = {
  'turn light': { description: spec({ street: 'turn', board: TURN, pot: 5.5, stack: 97.5, ranges: RANGES, tree: { bet: [0.5], raise: [0.6], maxRaises: 1 } }) },
  'turn standard': { description: spec({ street: 'turn', board: TURN, pot: 17, stack: 40, ranges: RANGES, tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } }) },
  'river standard': { description: presetSpec('river', 'standard') },
  'half street': { description: spec({ street: 'river', board: ['Ks', 'Kh', 'Js', 'Jd', 'Ac'], pot: 10, stack: 30,
    ranges: [{ AKs: 1, KJs: 1, AJs: 1 }, { AKs: 1, KJs: 1, AJs: 1 }], tree: { bet: [0.75], raise: [], maxRaises: 0 } }),
  options: { rootState: { player: 1, checked: true } } },
};

const sha = (...buffers) => { const hash = createHash('sha256'); for (const buffer of buffers) hash.update(buffer); return hash.digest('hex'); };
const bits = (value) => { const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return bytes.toString('hex'); };
const storageSha = ({ regrets, sums }) => sha(regrets, sums);

/** What is compared for one spot: one value for every way to compute it (they agree, or `disagree` names the one that does not). */
async function measure({ description, options = {} }) {
  const kernelSpot = prepareKernelSpot(description, options);
  const disagree = [];
  let storage = null;
  let gap = null;
  const take = (label, seen, seenGap) => {
    storage ??= seen;
    gap ??= seenGap;
    if (storage !== seen || gap !== seenGap) disagree.push(label);
  };
  let values = null;
  for (const lanes of LANE_CHOICES) {
    const local = createLocalSolver({ spot: kernelSpot, lanes });
    for (let it = 0; it < ITERATIONS; it += 1) local.solver.iterate();
    take(`local, lanes ${lanes}`, storageSha(kernelBytes(local.pages())), bits(local.solver.exploitability()));
    const seen = [0, 1].map((p) => bits(local.solver.gameValue(p)));
    values ??= seen;
    if (values.join() !== seen.join()) disagree.push(`game value, lanes ${lanes}`);
    for (const threads of THREADS) {
      const solver = await createWorkerSolver({ kernelSpot, threads, lanes });
      for (let it = 0; it < ITERATIONS; it += 1) await solver.iterate();
      const seenGap = bits(await solver.exploitability());
      take(`threads ${threads}, lanes ${lanes}`, storageSha(kernelBytes(await solver.copyStorage())), seenGap);
      assert.deepEqual(await solver.close(), { confirmed: true });
    }
  }
  if (!options.rootState) {
    const reference = referenceFor(kernelSpot, description);
    for (let it = 0; it < ITERATIONS; it += 1) reference.solver.iterate();
    take('cfr.js', storageSha(referenceBytes(reference.nodes)), bits(reference.solver.exploitability()));
    const seen = [0, 1].map((p) => bits(reference.solver.gameValue(p)));
    if (values.join() !== seen.join()) disagree.push('game value, cfr.js');
  }
  const memory = {};
  for (const threads of [0, 1, 2, 4]) for (const lanes of LANE_CHOICES) memory[`${threads}/${lanes}`] = estimateKernelBytes(kernelSpot, { threads, lanes });
  return { disagree, golden: { storage, exploitability: gap, gameValue: values, bytes: kernelSpot.bytes, memory } };
}

const recorded = {};
for (const [name, spot] of Object.entries(SPOTS)) {
  test(`without locks a solve is main's byte for byte: ${name}`, async () => {
    const { disagree, golden } = await measure(spot);
    assert.deepEqual(disagree, [], 'every thread count, lane choice and cfr.js give the same bytes');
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
