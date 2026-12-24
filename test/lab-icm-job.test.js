// How a solve of the lab says how far it is from an equilibrium (#445 PR-C). A spot in chips says what it said before,
// to the bit: the gap in big blinds, its share of the pot, and the goal that stops it. A tournament spot's kernel gives
// what each player could gain, in prize-equivalent big blinds; the share is the mean of each player's gain over what the
// starting pot is worth to that player, and that one share says whether the solve is converged (the status, the bands of
// a grade) and whether it reached its goal. The kernel here is a stand-in that says what it is told to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { admitLab, CHILD_BYTES, createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { icmModel } from '../training/solver/icm-table.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { presetSpot } from '../training/solver/presets.js';
import { CONVERGED_SHARE } from '../training/solver/solution.js';
import { normalizeSpec } from '../training/solver/spot.js';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';

const ICM = normalizeSpec({ ...presetSpot({ seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx',
  board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light', depth: 10, icm: { stacks: [10, 20, 12], payouts: 'sng-50-30-20' } }, chartOf).spec,
ranges: [{ QQ: 1, '76s': 1 }, { JJ: 1, AKo: 1 }] });
const model = icmModel(ICM);
const POT_VALUES = [model.potValue(0, [0, 0]), model.potValue(1, [0, 0])];

/** A job whose kernel measures `measured(iteration)`: a number in chips, { gains } for a tournament spot. */
function drive(measured) {
  const said = [];
  const waiting = [];
  const job = createLabJob({ now: () => 0,
    makeSolve: async () => ({
      kernel: { iteration: 0, async iterate() { this.iteration += 1; }, async exploitability() { return measured(this.iteration); }, async close() {}, setActive() {} },
      tree: { decisions: [] }, decisions: 2, size: [2, 2], bytes: 1, live: false, settle: async () => {}, unsettle: () => {},
      solution: { grade: (path, { converged }) => ({ converged }) },
    }),
    post: (message) => { said.push(structuredClone(message)); for (const wake of waiting.splice(0)) wake(); } });
  const until = async (found) => { for (;;) { const at = said.find(found); if (at) return at; await new Promise((resolve) => { waiting.push(resolve); }); } };
  let next = 0;
  const ask = (type, body = {}) => { const id = (next += 1); job.handle({ id, type, ...body }); return until((message) => message.id === id); };
  return { said, ask, done: () => until((message) => message.event === 'done' || message.event === 'failed') };
}
async function solve(spec, measured, { target = 60, goal = 0 } = {}) {
  const lab = drive(measured);
  const started = await lab.ask('start', { spec, target, goal, deadlineMs: 1e9, workers: 1, active: 1 });
  assert.equal(started.ok, true, started.code);
  const done = await lab.done();
  assert.equal(done.event, 'done');
  const graded = await lab.ask('grade', { path: [], side: 0, hand: ['As', 'Ah'], action: 0 });
  return { status: done.status, started: started.result.status, converged: graded.result.grade.converged };
}

test('a spot in chips: the gap, its share and the goal, as before', async () => {
  const gap = 0.7777826601800748;
  const { status, started } = await solve({ pot: 5.5 }, () => gap);
  assert.equal(status.exploitabilityBb, gap);
  assert.equal(status.exploitabilityShare, gap / 5.5);
  assert.equal(JSON.stringify(status.exploitabilityShare), JSON.stringify(gap / 5.5));
  assert.equal(Object.hasOwn(status, 'icm'), false);
  assert.equal(Object.hasOwn(started, 'icm'), false);
  // The goal is a gap of goal × pot: reached exactly there, and not a bit above.
  const at = await solve({ pot: 6 }, () => 0.003 * 6, { goal: 0.003 });
  assert.deepEqual([at.status.stopped, at.status.iteration], ['goal', 20]);
  const bits = new Float64Array([0.003 * 6]);
  new BigUint64Array(bits.buffer)[0] += 1n;
  const above = await solve({ pot: 6 }, () => bits[0], { goal: 0.003 });
  assert.equal(bits[0] > 0.003 * 6, true);
  assert.deepEqual([above.status.stopped, above.status.iteration], ['target', 60]);
});

test('a tournament spot: one share, each player\'s gain over what the pot is worth to that player', async () => {
  assert.ok(POT_VALUES.every((value) => value > 0 && value < ICM.pot), String(POT_VALUES));
  assert.notEqual(POT_VALUES[0], POT_VALUES[1]);
  const shares = (s0, s1) => () => ({ gains: [s0 * POT_VALUES[0], s1 * POT_VALUES[1]] });
  // 1.2% of what the pot is worth to each player; in chips (the mean gain over the pot) that would pass for converged.
  const far = await solve(ICM, shares(0.012, 0.012));
  const gains = [0.012 * POT_VALUES[0], 0.012 * POT_VALUES[1]];
  assert.ok((gains[0] + gains[1]) / 2 / ICM.pot <= CONVERGED_SHARE, 'a chip share would say converged');
  assert.equal(far.status.exploitabilityBb, (gains[0] + gains[1]) / 2);
  assert.equal(far.status.exploitabilityShare, (gains[0] / POT_VALUES[0] + gains[1] / POT_VALUES[1]) / 2);
  assert.deepEqual(far.status.icm, { potValues: POT_VALUES, gains, gainShares: [gains[0] / POT_VALUES[0], gains[1] / POT_VALUES[1]] });
  assert.deepEqual([far.status.converged, far.converged], [false, false]);
  assert.deepEqual(far.started.icm, { potValues: POT_VALUES, gains: null, gainShares: null }, 'before the first measurement');
  // 0.44% (the two apart): converged for the status and the bands, short of a goal of 0.3%; 0.25% reaches it.
  const near = await solve(ICM, shares(0.0038, 0.005), { goal: 0.003 });
  assert.deepEqual([near.status.converged, near.converged, near.status.stopped], [true, true, 'target']);
  const goal = await solve(ICM, shares(0.002, 0.003), { goal: 0.003 });
  assert.deepEqual([goal.status.stopped, goal.status.iteration, goal.status.converged], ['goal', 20, true]);
  // Just over the band: not converged, whatever the gains are in chips.
  const over = await solve(ICM, shares(0.005, 0.0050001));
  assert.deepEqual([over.status.converged, over.converged], [false, false]);
  // The mean of the two shares, not the larger: 0.1% and 0.7% (mean 0.4%) are converged, and 0.1% and 0.4% (mean 0.25%)
  // reach a goal of 0.3%; the larger share would say neither.
  const apart = await solve(ICM, shares(0.001, 0.007));
  assert.deepEqual([apart.status.converged, apart.converged], [true, true]);
  // ... the plain mean, to the bit (not one weighted by the pot's worth, nor the larger).
  const apartGains = [0.001 * POT_VALUES[0], 0.007 * POT_VALUES[1]];
  assert.equal(apart.status.exploitabilityShare, (apartGains[0] / POT_VALUES[0] + apartGains[1] / POT_VALUES[1]) / 2);
  const reached = await solve(ICM, shares(0.001, 0.004), { goal: 0.003 });
  assert.deepEqual([reached.status.stopped, reached.status.iteration, reached.status.converged, reached.converged], ['goal', 20, true, true]);
});

test('a tournament spot\'s share at the band\'s edge and at the goal: at it counts, a bit above does not', async () => {
  const shareOf = (g) => (g[0] / POT_VALUES[0] + g[1] / POT_VALUES[1]) / 2;
  const up = (value) => { const bits = new Float64Array([value]); new BigUint64Array(bits.buffer)[0] += 1n; return bits[0]; };
  const down = (value) => { const bits = new Float64Array([value]); new BigUint64Array(bits.buffer)[0] -= 1n; return bits[0]; };
  // Gains whose share is the band's edge exactly, and the next gain up (found here, a few bits from the plain product).
  const g1 = CONVERGED_SHARE * POT_VALUES[1];
  let g0 = CONVERGED_SHARE * POT_VALUES[0];
  for (let k = 0; shareOf([g0, g1]) !== CONVERGED_SHARE; k += 1) {
    assert.ok(k < 64, 'a gain at the edge');
    g0 = shareOf([g0, g1]) > CONVERGED_SHARE ? down(g0) : up(g0);
  }
  let over = up(g0);
  while (shareOf([over, g1]) === CONVERGED_SHARE) over = up(over);
  const at = await solve(ICM, () => ({ gains: [g0, g1] }));
  assert.deepEqual([at.status.exploitabilityShare, at.status.converged, at.converged], [CONVERGED_SHARE, true, true]);
  const above = await solve(ICM, () => ({ gains: [over, g1] }));
  assert.deepEqual([above.status.converged, above.converged], [false, false]);
  // The goal: reached at a share equal to it, not a bit below it.
  const gains = [0.002 * POT_VALUES[0], 0.003 * POT_VALUES[1]];
  const goal = shareOf(gains);
  const reached = await solve(ICM, () => ({ gains }), { goal });
  assert.deepEqual([reached.status.stopped, reached.status.iteration], ['goal', 20]);
  const missed = await solve(ICM, () => ({ gains }), { goal: down(goal) });
  assert.deepEqual([missed.status.stopped, missed.status.iteration], ['target', 60]);
});

test('a tournament spot is solved without locks: refused before anything is made, on the river and on the flop', async () => {
  const FLOP = normalizeSpec(presetSpot({ seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 10,
    icm: { stacks: [10, 20, 12], payouts: 'sng-50-30-20' } }, chartOf).spec);
  for (const spec of [ICM, FLOP]) {
    let made = 0;
    await assert.rejects(createLabSolve(spec, { locks: [], makeSolver: () => { made += 1; throw new Error('made'); }, createWorker: () => { made += 1; throw new Error('made'); } }),
      (error) => error.code === 'LAB_SPEC_INVALID' && error.reason === 'icm-locks', spec.street);
    assert.equal(made, 0, spec.street);
  }
});

test('a tournament turn or river is admitted by the estimate of the solve it is, to the byte', () => {
  const kernelSpot = prepareKernelSpot(ICM);
  // On one whole worker: what admitLab counts is the estimate with no lanes (a chip solve's lanes are not taken).
  const own = estimateKernelBytes(kernelSpot, { threads: 1, general: true });
  const chip = estimateKernelBytes(kernelSpot, { threads: 1, general: false });
  assert.notEqual(own.total, chip.total);
  const bytes = own.total + own.storage + CHILD_BYTES;
  assert.deepEqual(admitLab(kernelSpot, { threads: 1, limit: bytes }), { fits: true, threads: 1, bytes, limit: bytes });
  assert.deepEqual(admitLab(kernelSpot, { threads: 1, limit: bytes - 1 }), { fits: false, threads: 1, bytes, limit: bytes - 1 });
});
