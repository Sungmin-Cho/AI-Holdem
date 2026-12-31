// #498 PR-C2 (DESIGN §14.3.6, §14.3.10 E7): whether a calibrated EQR table is taken instead of v1. The rule was fixed before anything was
// measured; these are the cases it was made against, the four the design reviews found among them, and one it is known to let through.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { UNIT, VERDICT, errorOf, mayBeValidated, toldError, validationVerdict, wholeOf, widestDraw } from '../training/preflop-solver/eqr-verdict.js';

const DRAWS = 8;
/** A situation of one class a player: both tables are off by a number at every draw, in and out of position by opposite ones. */
/** Shares as the validation keeps them: whole millionths. */
const kept = (rows) => rows.map((row) => row.map((x) => Math.round(x * 1e6)));
const plain = (name, errorV1, errorV2, noise = () => 0) => {
  const truth = 0.5;
  return { name, weights: [[1], [1]], v1: [[truth + errorV1], [1 - truth - errorV1]], candidate: [[truth + errorV2], [1 - truth - errorV2]],
    draws: Array.from({ length: DRAWS }, (_, k) => kept([[truth + noise(k)], [1 - truth - noise(k)]])) };
};
/** One of two classes a player whose errors make up for each other: no bias of the range. */
const even = (name, errorV1, errorV2) => {
  const row = (x) => [[0.5 + x, 0.5 - x], [0.5 - x, 0.5 + x]];
  return { name, weights: [[0.5, 0.5], [0.5, 0.5]], v1: row(errorV1), candidate: row(errorV2), draws: Array.from({ length: DRAWS }, () => kept(row(0))) };
};
const many = (n, make) => Array.from({ length: n }, (_, s) => make(`s${s}`, s));
const judge = (situations) => validationVerdict(situations, { situations: situations.map(({ name }) => name), draws: DRAWS });
const swing = (size) => (k) => (k % 2 === 0 ? size : -size);

test('E7: a table that is plainly better is taken; the same table, or one halfway there, is not', () => {
  const better = judge(many(24, (name, s) => plain(name, 0.09, s % 2 === 0 ? 0.02 : -0.02, swing(0.03))));
  assert.deepEqual(better.conditions, [true, true, true, true]);
  assert.equal(better.adopted, true);
  assert.ok(Math.abs(Math.sqrt(better.v1.squared / UNIT) - 0.09) < 0.002 && better.plain === 24 && better.wins === 24);
  const same = judge(many(24, (name) => plain(name, 0.09, 0.09)));
  assert.equal(same.adopted, false);
  assert.deepEqual([same.conditions[0], same.conditions[3]], [false, false]);
  assert.equal(judge(many(24, (name) => plain(name, 0.09, 0.06))).conditions[0], false, 'two thirds of the error is not below 0.6 of it');
});

test('E7: each condition alone keeps a table out', () => {
  const only = (situations, failed) => {
    const { conditions, adopted } = judge(situations);
    assert.deepEqual(conditions.map((met, k) => (met ? 0 : k + 1)).filter(Boolean), [failed]);
    assert.equal(adopted, false);
  };
  only(many(24, (name) => even(name, 0.1, 0.07)), 1);
  // the mean of the bias, then the largest one
  only(many(24, (name) => plain(name, 0.09, 0.026)), 2);
  only(many(24, (name, s) => plain(name, 0.12, s === 0 ? 0.051 : 0.01)), 2);
  assert.equal(judge(many(24, (name, s) => plain(name, 0.12, s === 0 ? 0.049 : 0.01))).adopted, true);
  assert.equal(judge(many(24, (name) => plain(name, 0.09, 0.0249))).adopted, true);
  only(many(24, (name) => plain(name, 0.049, 0.01)), 3);
  // half the situations are plain, and a quarter of those is lost: one more is too many
  const split = (lost) => many(24, (name, s) => (s < 12 ? (s < lost ? even(name, 0.05, 0.055) : even(name, 0.2, 0.01)) : even(name, 0, 0)));
  assert.equal(judge(split(3)).adopted, true);
  only(split(4), 4);
  only(many(24, (name, s) => (s < 11 ? even(name, 0.2, 0.01) : even(name, 0.029, 0.01))), 4);
});

test('E7: a table that is worse only with the strongest hands is not taken', () => {
  // three deals in a hundred are a hand that takes 1.3 of the pot: v1 says 0.92 of it, the candidate 0.60; of the others the candidate is right
  const strong = (name) => ({ name, weights: [[0.03, 0.97], [1]], v1: [[0.92, 0.49], [0.4771]], candidate: [[0.6, 0.45], [0.5455]], draws: Array.from({ length: DRAWS }, () => kept([[1.3, 0.45], [0.5245]])) });
  const { conditions, v1, candidate } = judge(many(24, strong));
  assert.equal(conditions[0], false);
  assert.ok(candidate.squared > v1.squared);
});

test('E7: a win that rests on one draw, or on a noise as large as the error, is none', () => {
  const lucky = many(24, (name, s) => plain(name, 0.06, 0.05, (k) => (k === 0 && s === 0 ? 0.6 : 0)));
  assert.equal(judge(lucky).adopted, false);
  // (two equal tables under the same noise: taking the noise off, as an earlier draft did, would have let this through)
  assert.equal(judge(many(24, (name) => plain(name, 0.01, 0.01, swing(0.02)))).adopted, false);
});

test('E7: the counterexamples of the design reviews: flops that were never drawn', () => {
  const rest = (n, first) => many(n, (name, s) => plain(`r${first + s}`, 0.001, 0));
  const none = (n) => many(n, (name, s) => plain(`r${s}`, 0, 0));
  const missed = [
    ['one situation, v1 off by 4 points in the sample', [plain('a', -0.04, 0), ...none(23)]],
    ['one situation, v1 off by half a point', [plain('a', -0.005, -0.001), ...none(23)]],
    ['six situations', [...many(6, (name) => even(name, 0.104, -0.06)), ...rest(18, 0)]],
    ['eight situations', [...many(8, (name) => plain(name, 0.087, -0.049)), ...rest(16, 0)]],
  ];
  for (const [what, situations] of missed) assert.equal(judge(situations).adopted, false, what);
  // Over twelve situations the rule lets it through. It is written down as what no condition can see: flops that stand for 880 of 21980 on
  // which the shares are half a pot larger, never drawn in 96 draws.
  const twelve = [...many(12, (name) => plain(name, 0.087, -0.049)), ...rest(12, 0)];
  assert.equal(judge(twelve).adopted, true);
  const rare = 880 / 21980;
  assert.ok(Math.abs((1 - rare) ** 96 - 0.0198) < 0.0001);
  const real = (sampled, others) => Math.sqrt((12 * (sampled - rare * 0.5) ** 2 + 12 * others ** 2) / 24);
  assert.ok(real(-0.049, 0) > real(0.087, 0.001), 'over all the flops the candidate is the worse one');
});

test('E7: the standard errors, by hand: one draw out of both players, both tables and every class at once; the situations are apart', () => {
  const noises = [[0.01, -0.02, 0.03, 0, 0.02, -0.01, -0.03, 0.01], [0.05, 0.01, -0.04, 0.02, 0, -0.03, 0.01, -0.02]];
  const errors = [0.08, 0.03];
  const { difference, v1, rows } = judge(noises.map((noise, s) => plain(`s${s}`, errors[s], errors[s] / 4, (k) => noise[k])));
  const u = (list) => { const sum = list.reduce((a, b) => a + b, 0); return (sum * sum - list.reduce((a, b) => a + b * b, 0)) / (list.length * (list.length - 1)); };
  const jack = (f) => { const all = [0, 1, 2, 3, 4, 5, 6, 7]; const out = all.map((k) => f(all.filter((x) => x !== k))); const mean = out.reduce((a, b) => a + b, 0) / 8; return (7 / 8) * out.reduce((a, b) => a + (b - mean) ** 2, 0); };
  let variance = 0;
  let first = 0;
  noises.forEach((noise, s) => {
    const of = (error) => (use) => u(use.map((k) => error - noise[k]));
    variance += jack((use) => of(errors[s] / 4)(use) - 0.36 * of(errors[s])(use));
    first += jack(of(errors[s]));
    assert.equal(rows[s].v1, Math.round(1e8 * of(errors[s])([0, 1, 2, 3, 4, 5, 6, 7])));
    assert.equal(rows[s].se.v1, Math.round(1e8 * Math.sqrt(jack(of(errors[s])))));
  });
  assert.deepEqual([difference.se, v1.se], [Math.sqrt(variance) / 2, Math.sqrt(first) / 2].map((x) => Math.round(1e8 * x)));
});

test('E7: a validation that is not whole, or not the planned one, has no verdict', () => {
  const whole = many(24, (name) => plain(name, 0.09, 0.02));
  const plan = { situations: whole.map(({ name }) => name), draws: DRAWS };
  assert.equal(validationVerdict(whole, plan).adopted, true);
  assert.throws(() => validationVerdict(whole.slice(1), plan), /not the planned one/);
  assert.throws(() => validationVerdict([whole[1], whole[0], ...whole.slice(2)], plan), /not the planned one/);
  assert.throws(() => validationVerdict(whole.map((one, s) => (s === 7 ? { ...one, draws: one.draws.slice(1) } : one)), plan), /lacks a draw/);
  assert.throws(() => validationVerdict(whole.map((one, s) => (s === 7 ? { ...one, draws: [null, ...one.draws.slice(1)] } : one)), plan), /lacks a draw/);
  for (const x of [0.5, NaN, null]) assert.throws(() => validationVerdict(whole.map((one, s) => (s === 7 ? { ...one, draws: [[[x], [500000]], ...one.draws.slice(1)] } : one)), plan), /whole millionths/);
  assert.throws(() => validationVerdict(whole.map((one, s) => (s === 7 ? { ...one, v1: [[NaN], [0.5]] } : one)), plan), /is not a number/);
});

test('E7: an error below its noise is told as a bound, or as unresolved, never as none', () => {
  // the draws lie on both sides of both tables: the squared error of the candidate comes out below 0
  const { candidate } = judge(many(24, (name) => plain(name, 0.09, 0, swing(0.07))));
  assert.ok(candidate.squared < 0 && candidate.se === 0);
  assert.ok(Object.is(judge(many(24, (name) => plain(name, 0.09, 0))).candidate.squared, 0), 'nothing is 0, not -0');
  assert.deepEqual(toldError(candidate), { kind: 'unresolved' });
  const told = (squared, se) => toldError({ squared: Math.round(squared * UNIT), se: Math.round(se * UNIT) });
  assert.deepEqual(told(0.0016, 0.0001), { kind: 'about', rms: 0.04 });
  const bound = told(0.0001, 0.0002);
  assert.equal(bound.kind, 'at-most');
  assert.ok(Math.abs(bound.rms - Math.sqrt(0.0001 + 1.9 * 0.0002)) < 1e-15);
  assert.ok(Math.abs(told(-0.0001, 0.0002).rms - Math.sqrt(1.9 * 0.0002)) < 1e-15);
  assert.equal(VERDICT.sureness, 1.9);
});

test('E7: what is exactly on a bound is on it, whatever floating point makes of it', () => {
  // three points of error is not more than three: eleven of the twelve situations are plain, half of 24 is wanted
  const twelfth = (error) => many(24, (name, s) => (s < 11 ? even(name, 0.2, 0) : s === 11 ? even(name, error, 0) : even(name, 0, 0)));
  assert.ok(0.03 * 0.03 !== 0.0009 || (0.53 - 0.5) ** 2 > 0.0009, 'floating point has it above the bound');
  const at = judge(twelfth(0.03));
  assert.deepEqual([at.plain, at.conditions], [11, [true, true, true, false]]);
  assert.equal(judge(twelfth(0.0301)).adopted, true);
  // the bias at its mean and at its most is taken; a hair more is not
  const biased = (mean, most) => judge(many(24, (name, s) => plain(name, 0.12, s === 0 ? most : mean)));
  assert.deepEqual([biased(0.025, 0.025), biased(0.01, 0.05), biased(0.025001, 0.025001), biased(0.01, 0.050001)].map(({ conditions }) => conditions[1]), [true, true, false, false]);
  // the mean over the situations is of whole numbers: one situation a hair over, the others on the bound, is over it, however little
  const hair = judge(many(24, (name, s) => plain(name, 0.12, s === 0 ? 0.02500012 : 0.025)));
  assert.deepEqual([hair.rows[0].bias, hair.rows[1].bias, hair.bias.mean, hair.conditions[1]], [2500012, 2500000, 2500001, false]);
  const half = judge(many(24, (name, s) => plain(name, 0.12, s === 0 ? 0.02500001 : 0.025)));
  assert.deepEqual([half.bias.mean, half.conditions[1]], [2500000, false], 'though its mean is told as the bound');
  // 0.6 of v1's error exactly is not below 0.6 of it
  assert.equal(judge(many(24, (name) => even(name, 0.1, 0.06))).conditions[0], false);
  assert.equal(judge(many(24, (name) => even(name, 0.1, 0.0599))).conditions[0], true);
  // a bound over 0 by less than half a unit is on it: 0.6 of v1's error in whole units is 360540.36, the candidate's 360540
  const close = judge(many(24, (name) => even(name, 0.100075, 0.060045)));
  assert.deepEqual([close.v1.squared, close.candidate.squared, close.conditions[0]], [1001501, 360540, false]);
  assert.equal(judge(many(24, (name) => even(name, 0.100075, 0.06004))).conditions[0], true);
  // and v1's error less 1.9 of its standard error is 250000 to the unit, whichever draw is the odd one
  for (let odd = 0; odd < DRAWS; odd += 1) {
    const tie = judge(many(24, (name, s) => plain(name, s === 1 ? 0.0518 : 0.05, 0.01, (k) => (s === 0 && k === odd ? -0.016288 : 0))));
    assert.deepEqual([tie.conditions[2], tie.adopted], [false, false], `draw ${odd}`);
    assert.equal(judge(many(24, (name, s) => plain(name, s === 1 ? 0.0519 : 0.05, 0.01, (k) => (s === 0 && k === odd ? -0.016288 : 0)))).conditions[2], true, `draw ${odd}`);
  }
  // five points of v1's error is not more than five
  assert.deepEqual([0.05, 0.0501].map((error) => judge(many(24, (name) => even(name, error, 0))).conditions[2]), [false, true]);
});

test('E7: a bound is held off by its standard error: a table that is better only within the noise is kept out, by the first condition and by the third', () => {
  // two classes whose errors make up for each other, under a noise of the draws that does too
  const noisy = (errorV1, errorV2) => many(24, (name) => ({ ...even(name, errorV1, errorV2), draws: Array.from({ length: DRAWS }, (_, k) => { const x = swing(0.03)(k); return kept([[0.5 + x, 0.5 - x], [0.5 - x, 0.5 + x]]); }) }));
  const first = judge(noisy(0.09, 0.0539));
  assert.ok(first.difference.value < 0, 'below the bound in the sample');
  assert.deepEqual(first.conditions, [false, true, true, true]);
  const third = judge(noisy(0.052, 0.01));
  assert.ok(third.v1.squared > 0.05 * 0.05 * UNIT);
  assert.deepEqual(third.conditions, [true, true, false, true]);
});

test('the report\'s errors: another prediction by the same draws, the part of some classes, and the draw that stands furthest out', () => {
  const noise = [0.01, -0.02, 0.03, 0, 0.02, -0.01, -0.03, 0.11];
  const one = { ...plain('a', 0.08, 0.02, (k) => noise[k]) };
  const { rows } = judge([one]);
  assert.deepEqual([errorOf(one.v1, one), errorOf(one.candidate, one)], [{ squared: rows[0].v1, se: rows[0].se.v1 }, { squared: rows[0].candidate, se: rows[0].se.candidate }]);
  const mean = noise.reduce((a, b) => a + b, 0) / 8;
  assert.deepEqual(widestDraw(one), { k: 7, squared: Math.round(1e8 * (0.11 - mean) ** 2) });
  // (told as nothing, but the furthest all the same)
  assert.deepEqual(widestDraw(single('c', 0.5, 0.5, [499999, 500002, 500000, 500000, 500000, 500000, 500000, 500000])), { k: 1, squared: 0 });
  // the parts of the classes add up to the whole
  const two = { ...even('b', 0.1, 0.02), v1: [[0.6, 0.45], [0.4, 0.62]] };
  const part = (pick) => errorOf(two.v1, two, [[pick === 0, pick === 1], [pick === 2, pick === 3]]).squared;
  assert.equal(part(0) + part(1) + part(2) + part(3), errorOf(two.v1, two).squared);
  assert.equal(part(0), Math.round(1e8 * 0.25 * 0.01));
});

test('E7: a half is rounded away from 0 on both sides, and what opens a validation is not rounded at all', () => {
  assert.deepEqual([-1.5, -0.5, -0.49, 0, 0.49, 0.5, 1.5].map(wholeOf), [-2, -1, 0, 0, 0, 1, 2]);
  assert.equal(Object.is(wholeOf(-0.2), 0), true, 'no -0: it is not the 0 of a file read back');
  assert.equal(mayBeValidated({ ratio: 0.6, bias: 0.025 }), true);
  assert.equal(mayBeValidated({ ratio: 0.6000000028036452, bias: 0.0133 }), false);
  assert.equal(mayBeValidated({ ratio: 0.5, bias: 0.025000004 }), false);
  // told by the same rounding: twelve situations a unit below nothing, twelve at nothing
  const below = (name, s) => plain(name, 0.12, 0, (k) => (s % 2 === 0 ? [1, -1, 1, -1, 1, -1, 1, -1][k] * 0.000265 : 0));
  const told = judge(many(24, below));
  assert.deepEqual([told.rows[0].candidate, told.rows[1].candidate, told.candidate.squared], [-1, 0, -1]);
});

/** One class a player, the second's shares the rest of the pot: `v1` and `candidate` say these shares of the first, `draws` (whole millionths) were measured. */
const single = (name, v1, candidate, draws) => ({ name, weights: [[1], [1]], v1: [[v1], [1 - v1]], candidate: [[candidate], [1 - candidate]], draws: draws.map((x) => [[x], [1e6 - x]]) });

test('E7: a half of a unit is a half, however it was added up: the biases and the errors of a situation are exact', () => {
  // two biases of 2500012.5 and 2499987.5 units: 2500013 and 2499988, one more than 24 times the bound; the other way round, too, and wherever the odd draw is
  for (let odd = 0; odd < DRAWS; odd += 1) for (const side of [1, -1]) {
    const from = (x) => (side === 1 ? x : 1e6 - x);
    const at = (x) => Array.from({ length: DRAWS }, (_, k) => from(k === odd ? x : 475000));
    const table = (x) => (side === 1 ? x : 1 - x);
    const { rows, bias, conditions } = judge(many(24, (name, s) => single(name, table(0.625), 0.5, at(s === 0 ? 474999 : s === 1 ? 475001 : 475000))));
    assert.deepEqual([rows[0].bias, rows[1].bias, rows[2].bias].map((x) => side * x), [2500013, 2499988, 2500000], `draw ${odd}`);
    assert.deepEqual([bias.mean, conditions[1]], [2500000, false]);
  }
  // an error of 90000.5 units is more than three points: thirteen plain situations and nine wins are too few
  const near = [30700, 29300, 30003, 30000, 30000, 30000, 30000, 30000];
  for (let turn = 0; turn < DRAWS; turn += 1) {
    const flat = (x) => new Array(DRAWS).fill(x);
    const { rows, plain: count, wins, conditions } = judge(many(24, (name, s) => (s < 9 ? single(name, 0.625, 0.5, flat(500000)) : s < 12 ? single(name, 0.53125, 0.53125, flat(500000))
      : s === 12 ? single(name, 0.25, 0.25, near.map((_, k) => 250000 - near[(k + turn) % DRAWS])) : single(name, 0.5, 0.5, flat(500000)))));
    assert.deepEqual([rows[12].v1, rows[12].candidate, count, wins, conditions[3]], [90001, 90001, 13, 9, false], `turn ${turn}`);
  }
});

test('E7: the errors by hand: every two draws, in whole numbers', () => {
  // predictions in 1024ths, weights in 64ths, draws in millionths: over 1024 million squared, 64 and 2 nothing is left over
  const spots = [[17, 300, 903], [5, 511, 760]];
  const parts = [[10, 22, 32], [40, 23, 1]];
  const draws = Array.from({ length: DRAWS }, (_, k) => [0, 1].map((p) => spots[p].map((m, c) => Math.round((m / 1024) * 1e6) + ((k * 7919 + c * 104729 + p * 1299709) % 90001) - 45000)));
  const one = { name: 'a', weights: parts.map((row) => row.map((w) => w / 64)), v1: spots.map((row) => row.map((m) => m / 1024)), candidate: spots.map((row) => row.map((m) => (m + 3) / 1024)), draws };
  const by = (more) => {
    let pairs = 0n;
    let first = 0n;
    const off = (k, p, c) => BigInt(spots[p][c] + more) * 1000000n - BigInt(draws[k][p][c]) * 1024n;
    for (const p of [0, 1]) for (const c of [0, 1, 2]) for (let k = 0; k < DRAWS; k += 1) {
      if (p === 0) first += BigInt(parts[p][c]) * off(k, p, c);
      for (let l = 0; l < DRAWS; l += 1) if (l !== k) pairs += BigInt(parts[p][c]) * off(k, p, c) * off(l, p, c);
    }
    return [Number(pairs * 100000000n * 1000n / (2n * 64n * 56n * 1024000000n ** 2n)) / 1000, Number(first * 100000000n * 1000n / (64n * 8n * 1024000000n)) / 1000].map(wholeOf);
  };
  const { rows: [row] } = judge([one]);
  assert.deepEqual([[row.v1, row.biasV1], [row.candidate, row.bias]], [by(0), by(3)]);
  assert.ok(row.candidate !== row.v1 && row.bias > row.biasV1);
});
