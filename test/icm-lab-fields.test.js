// #472 PR-C: the small additions of the pure modules that the lab screen needs (the display contract of the design, 15.7):
// the counts of an unreachable history, the denominator of the outside-model share, the forced hero choice, the field
// aggregate's excess and the signed model difference. Values and standard errors of the merged modules do not change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { FgsError, FGS_ASSUMPTIONS, fgs, fgsDecision } from '../training/icm/fgs.js';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';

const dir = new URL('../training/data/', import.meta.url);
const pairTable = openAllin2(
  fs.readFileSync(new URL('allin2-v1.bin', dir)),
  fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0],
);
const request = (extra) => ({
  stacks: [1000, 1000, 1000], button: 0, depth: 1, prizes: [50, 30, 20], samples: 100, seed: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }], pairTable, ...extra,
});
const catches = (fn) => { try { fn(); } catch (error) { return error; } return null; };

test('an unreachable history says how many deals matched out of how many were tried, as integers on the error', () => {
  const error = catches(() => fgsDecision(request({
    stacks: [2400, 2400, 2400, 2400], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, hero: 1, hand: '72o', history: '11', seed: 14,
  })));
  assert.ok(error instanceof FgsError);
  assert.equal(error.code, 'FGS_HISTORY_UNREACHED');
  assert.ok(Number.isSafeInteger(error.accepted) && Number.isSafeInteger(error.attempts), 'integers');
  assert.ok(error.accepted >= 0 && error.accepted < error.attempts);
  assert.match(error.message, new RegExp(`only ${error.accepted} of ${error.attempts} deals matched the history`));
  // the other codes carry no counts
  const other = catches(() => fgsDecision(request({ hero: 0, hand: '72o', history: '1' })));
  assert.equal(other.code, 'FGS_INVALID');
  assert.equal(other.accepted, undefined);
});

test('the assumptions say the hero\'s first choice is played as asked even where the pot cap took the decision away', () => {
  assert.ok(FGS_ASSUMPTIONS.some((line) => /hero's first choice/.test(line) && /as asked/.test(line)), FGS_ASSUMPTIONS.join('\n'));
  assert.ok(fgs(request({ samples: 100 })).assumptions.some((line) => /hero's first choice/.test(line)));
});

test('decisionVisits is the denominator of outsideModel: an integer, zero when no decision happened', () => {
  const none = fgs(request({ stacks: [1, 1], prizes: [1], blinds: [{ sb: 1, bb: 2, ante: 0 }], samples: 100 }));
  assert.equal(none.decisionVisits, 0);
  assert.equal(none.outsideModel, 0);
  const some = fgs(request({ stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], samples: 100 }));
  assert.equal(some.decisionVisits, 100, 'the first hand of every rollout has one decision of the forced seats, pinned');
  assert.equal(some.outsideModel, 1);
  const decision = fgsDecision(request({ stacks: [600, 600, 600, 600], hero: 1, hand: 'AKs', history: '1', button: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }] }));
  assert.equal(decision.decisionVisits, 800, 'pinned: the denominator of the share below');
  assert.equal(decision.outsideModel, 0.255);
});

test('heroOutside: true only when the pot cap took the hero\'s own first decision away', () => {
  const forced = fgsDecision(request({ stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], hero: 0, hand: '72o', history: '' }));
  assert.equal(forced.heroOutside, true);
  // the aggregate share is above zero here too, but the hero's row exists: no hero warning
  const inside = fgsDecision(request({ stacks: [600, 600, 600, 600], hero: 1, hand: 'AKs', history: '1', button: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }] }));
  assert.ok(inside.outsideModel > 0);
  assert.equal(inside.heroOutside, false);
});

const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };

test('fieldEquity.excess: the field\'s part above the guaranteed prize, so the aggregate keeps it where a big floor would erase it', () => {
  const exact = estimateFieldIcm(FIELD);
  assert.equal(exact.method, 'exact');
  assert.ok(Number.isFinite(exact.fieldEquity.excess));
  assert.ok(Math.abs(exact.fieldEquity.value - (exact.players - exact.seats.length) * exact.floor - exact.fieldEquity.excess) <= 1e-9 * exact.pool);
  // the winner-take-all closed form has no floor: the excess is the value
  const closed = estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: [100, 100], hero: 0 }, prizes: [100] });
  assert.equal(closed.method, 'closed-form');
  assert.equal(closed.fieldEquity.excess, closed.fieldEquity.value);
  // sampled: the standard error stays null (nothing about the sum's error is claimed); the excess is the sample mean
  const sampled = estimateFieldIcm({ ...FIELD, players: 10000, totalChips: 1000000, field: { model: 'spread', cv: 1 }, samples: 2000, seed: 3 });
  assert.equal(sampled.method, 'monte-carlo');
  assert.equal(sampled.fieldEquity.se, null);
  assert.ok(Number.isFinite(sampled.fieldEquity.excess));
  // with no guaranteed prize the field's value is all excess, for every method
  assert.equal(sampled.floor, 0);
  assert.equal(sampled.fieldEquity.excess, sampled.fieldEquity.value);
  assert.ok(sampled.fieldEquity.excess > 0);
});

test('modelRange diff is the signed spread-minus-equal excess; gap is its absolute value; exact endpoints give an exact zero', () => {
  const out = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [1000000, 1], samples: 1000, seed: 1 });
  out.modelRange.forEach((row, i) => {
    const a = out.equal.seats[i].equity.excess;
    const b = out.spread.seats[i].equity.excess;
    assert.equal(row.diff, b - a);
    assert.equal(row.gap, Math.abs(row.diff));
  });
  const flipped = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [1000000, 1], samples: 1000, seed: 4 });
  assert.ok(out.modelRange[1].diff < 0 && flipped.modelRange[0].diff < 0 && out.modelRange[0].diff > 0, 'the sign survives: it is not the absolute value');
  assert.ok(flipped.modelRange.some((row) => Math.sign(row.diff) !== Math.sign(out.modelRange[row.seat].diff)));
  const exact = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [5, 5], hero: 0 }, prizes: [100], samples: 1000, seed: 1 });
  assert.equal(exact.spread.method, 'closed-form');
  assert.equal(exact.modelRange[0].diff, 0);
  assert.equal(exact.modelRange[0].gapSe, 0);
});
