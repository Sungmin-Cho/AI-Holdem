// #413 PR-C: the ICM calculator of the lab: pure, over shared/icm.js and shared/payouts.js, nothing stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { icmCalculator } from '../training/pushfold/pf-lab-icm.js';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const codeOf = (error) => error.code;

test('two seats, stacks 70/30, prizes 65/35 give 56 and 44 percent (the hand-computed oracle of the issue)', () => {
  const out = icmCalculator({ stacks: [70, 30], payouts: [6500, 3500] });
  near(out.seats[0].prizeShare, 0.56);
  near(out.seats[1].prizeShare, 0.44);
  near(out.seats[0].chipShare, 0.7);
  assert.equal(out.payouts.presetId, 'custom');
  assert.deepEqual(out.payouts.shares, [6500, 3500]);
});

test('three seats 50/30/20 with the 50/30/20 preset give 38.392857, 32.75 and 28.857143 percent', () => {
  const out = icmCalculator({ stacks: [50, 30, 20], payouts: 'sng-50-30-20' });
  near(out.seats[0].prizeShare, 1075 / 28 / 100);
  near(out.seats[1].prizeShare, 131 / 4 / 100);
  near(out.seats[2].prizeShare, 202 / 7 / 100);
  near(out.seats.reduce((s, x) => s + x.prizeShare, 0), 1);
  assert.equal(out.payouts.presetId, 'sng-50-30-20');
});

test('equal stacks pay equal shares, winner take all pays the chip share, and the shares always add up to 1', () => {
  const four = icmCalculator({ stacks: [100, 100, 100, 100], payouts: [5000, 3000, 2000] });
  for (const seat of four.seats) near(seat.prizeShare, 0.25);
  const wta = icmCalculator({ stacks: [60, 25, 15], payouts: 'winner-take-all' });
  near(wta.seats[0].prizeShare, 0.6); near(wta.seats[1].prizeShare, 0.25); near(wta.seats[2].prizeShare, 0.15);
  for (const out of [four, wta, icmCalculator({ stacks: [9, 7, 5, 3, 1, 8, 6, 4, 2], payouts: 'mtt-ft-9' })]) {
    near(out.seats.reduce((s, x) => s + x.prizeShare, 0), 1);
  }
});

test('the bubble factor and the risk premium of a seat against another seat', () => {
  // two seats and prizes below first place: the second place is paid whatever happens, so risking chips costs what it wins
  const hu = icmCalculator({ stacks: [70, 30], payouts: [6500, 3500] });
  assert.equal(hu.bubble[0][1].status, 'ok');
  near(hu.bubble[0][1].bf, 1);
  near(hu.bubble[0][1].riskPremium, 0);
  assert.equal(hu.bubble[0][0], null, 'a seat against itself has no entry');
  // the three-seat bubble: the chip leader risks little, the short stack against it risks more than it wins
  const out = icmCalculator({ stacks: [50, 30, 20], payouts: 'sng-50-30-20' });
  assert.equal(out.bubble[1][0].status, 'ok');
  assert.ok(out.bubble[1][0].bf > 1);
  near(out.bubble[1][0].riskPremium, out.bubble[1][0].bf / (out.bubble[1][0].bf + 1) - 0.5);
  assert.ok(out.bubble[1][0].breakEvenEquity > 0.5 && out.bubble[1][0].breakEvenEquity < 1);
  // winner take all: nothing is gained by staying alive, so the bubble factor is exactly 1
  const flat = icmCalculator({ stacks: [50, 30, 20], payouts: 'winner-take-all' });
  assert.equal(flat.bubble[2][0].status, 'ok');
  near(flat.bubble[2][0].bf, 1, 1e-9);
});

test('every refusal has the ICM_INVALID or PAYOUTS_INVALID code and nothing else gets through', () => {
  const bad = [
    { stacks: [100], payouts: 'winner-take-all' }, { stacks: [], payouts: 'winner-take-all' },
    { stacks: new Array(10).fill(100), payouts: 'winner-take-all' },
    { stacks: [100, 0], payouts: 'winner-take-all' }, { stacks: [100, -5], payouts: 'winner-take-all' },
    { stacks: [100, 1.5], payouts: 'winner-take-all' }, { stacks: [100, '50'], payouts: 'winner-take-all' },
    { stacks: [2 ** 53, 5], payouts: 'winner-take-all' },
    { stacks: [100, 100], payouts: 'sng-50-30-20' }, { stacks: [100, 100, 100], payouts: 'mtt-ft-9' },
    { stacks: [100, 100], payouts: [5000, 5000, 1] }, { stacks: [100, 100], payouts: 'nope' }, { stacks: [100, 100] },
    { stacks: 'ab', payouts: 'winner-take-all' }, { payouts: 'winner-take-all' }, null, 5,
  ];
  for (const input of bad) {
    assert.throws(() => icmCalculator(input), (error) => ['ICM_INVALID', 'PAYOUTS_INVALID'].includes(codeOf(error)), JSON.stringify(input));
  }
  assert.throws(() => icmCalculator({ stacks: [100, 100], payouts: 'winner-take-all', extra: 1 }), (error) => codeOf(error) === 'ICM_INVALID');
});

test('the answer is a plain copy: changing it, or the input afterwards, changes nothing', () => {
  const input = { stacks: [50, 30, 20], payouts: [5000, 3000, 2000] };
  const first = icmCalculator(input);
  input.stacks[0] = 1;
  first.seats[0].prizeShare = 9;
  const again = icmCalculator({ stacks: [50, 30, 20], payouts: [5000, 3000, 2000] });
  near(again.seats[0].prizeShare, 1075 / 28 / 100);
});

test('the refusals that are the calculator\'s own say so: one stack, missing payouts and chips the arithmetic cannot add exactly are ICM_INVALID', () => {
  for (const input of [{ stacks: [100], payouts: 'winner-take-all' }, { stacks: [100, 100] }, { stacks: [2 ** 52, 5], payouts: 'winner-take-all' }]) {
    assert.throws(() => icmCalculator(input), (error) => codeOf(error) === 'ICM_INVALID', JSON.stringify(input));
  }
  assert.doesNotThrow(() => icmCalculator({ stacks: [1, 1], payouts: 'winner-take-all' }), 'one chip each is a stack');
  assert.doesNotThrow(() => icmCalculator({ stacks: new Array(9).fill(1), payouts: 'mtt-ft-9' }), 'nine seats are the most');
});
