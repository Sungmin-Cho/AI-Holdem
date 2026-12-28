// The additive correction of a two-seat flop end (#498 PR-C2, DESIGN §14.5): the shares of a deal, the floor under a class's share, and the fit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLOOR, OFFSET_FORMS, effectsAt, offsetShares, offsetsOf, signedThousandths } from '../training/preflop-solver/eqr-offset.js';
import { effectsOfForm, fitOffset } from '../training/preflop-solver/eqr-offset-fit.js';

let seed = 1;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const list = (n, make) => Float64Array.from({ length: n }, (_, i) => make(i));
const near = (got, wanted, most, what) => { assert.equal(got.length, wanted.length, what); got.forEach((x, i) => assert.ok(Math.abs(x - wanted[i]) <= most, `${what} ${i}: ${x} is not ${wanted[i]}`)); };

/** The same by the deal, from the rule as it is written (14.5.2), one deal at a time: nothing of the module is used. `first`: the seat (0 lower, 1 higher) that acts first. */
function byTheDeal({ classes: C, W, E, reach, offsets, first }) {
  const out = [new Set(), new Set()];
  const lowerOf = (a, b) => {
    const gone = [out[0].has(a), out[1].has(b)];
    if (gone[first]) return first === 0 ? 0 : 1;
    if (gone[1 - first]) return first === 0 ? 1 : 0;
    return E[a * C + b] + offsets[0][a] - offsets[1][b];
  };
  for (let rounds = 0; ; rounds += 1) {
    const shares = [0, 1].map((seat) => list(C, (c) => {
      let won = 0;
      let met = 0;
      for (let o = 0; o < C; o += 1) {
        const [a, b] = seat === 0 ? [c, o] : [o, c];
        const w = (W === null ? 1 : W[a * C + b]) * reach[1 - seat][o];
        won += w * (seat === 0 ? lowerOf(a, b) : 1 - lowerOf(a, b));
        met += w;
      }
      return met > 0 ? won / met : 0;
    }));
    const more = shares.map((row, seat) => [...row.keys()].filter((c) => !out[seat].has(c) && row[c] < FLOOR));
    if (more[0].length + more[1].length === 0) {
      let any = 0;
      let all = 0;
      for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) { const w = (W === null ? 1 : W[a * C + b]) * reach[0][a] * reach[1][b]; all += w; if (out[0].has(a) || out[1].has(b)) any += w; }
      return { shares, out, rounds, floor: all > 0 ? any / all : 0, lowerOf };
    }
    more.forEach((cs, seat) => cs.forEach((c) => out[seat].add(c)));
  }
}

test('F2: two shares add up to one at every deal, no class has less than nothing, and it ends: 2,000 random ends against the rule by the deal', () => {
  let [floored, both, rounds] = [0, 0, 0];
  for (let t = 0; t < 2000; t += 1) {
    const C = 2 + Math.floor(rnd() * 6);
    const size = rnd() * 3;
    const end = { classes: C, W: t % 3 === 0 ? null : list(C * C, () => (rnd() < 0.1 ? 0 : rnd())), E: list(C * C, rnd), reach: [0, 1].map(() => list(C, () => (rnd() < 0.3 ? 0 : rnd() ** 3))), offsets: [0, 1].map(() => list(C, () => size * (rnd() - 0.4))), first: t % 2 };
    const [got, slow] = [offsetShares(end), byTheDeal(end)];
    for (const seat of [0, 1]) {
      near(got.shares[seat], slow.shares[seat], 1e-12, `end ${t}, seat ${seat}`);
      assert.deepEqual([...got.marks[seat].keys()].filter((c) => got.marks[seat][c] === 1), [...slow.out[seat]].sort((x, y) => x - y), `end ${t}, seat ${seat}`);
      assert.ok(got.shares[seat].every((x) => x >= FLOOR), `end ${t}`);
    }
    assert.ok(Math.abs(got.floor - slow.floor) < 1e-12);
    // what the two take of all the deals is all of them
    let [taken, dealt] = [0, 0];
    for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) { const w = (end.W === null ? 1 : end.W[a * C + b]) * end.reach[0][a] * end.reach[1][b]; dealt += w; }
    for (const seat of [0, 1]) for (let c = 0; c < C; c += 1) { let met = 0; for (let o = 0; o < C; o += 1) met += (end.W === null ? 1 : seat === 0 ? end.W[c * C + o] : end.W[o * C + c]) * end.reach[1 - seat][o]; taken += end.reach[seat][c] * met * got.shares[seat][c]; }
    assert.ok(Math.abs(taken - dealt) < 1e-9 * Math.max(1, dealt), `end ${t}`);
    if (slow.out[0].size + slow.out[1].size > 0) floored += 1;
    if (slow.out[0].size > 0 && slow.out[1].size > 0) both += 1;
    if (slow.rounds > 1) rounds += 1;
  }
  assert.ok(floored > 500 && both > 200 && rounds >= 3, `${floored} ${both} ${rounds}`);
});

test('F3: ends worked out by hand', () => {
  const even = (C) => new Float64Array(C * C).fill(0.5);
  // two classes of the first to act, one of the other: one gives the pot up, and that is all (what it would do for the other to give up is not asked)
  const one = offsetShares({ classes: 2, W: null, E: even(2), reach: [[1, 1], [1, 0]], offsets: [[-0.75, 0.75], [0, 0]], first: 0 });
  assert.deepEqual([[...one.shares[0]], one.shares[1][0], one.floor], [[0, 1.25], 0.375, 0.5]);
  // against aces alone the worst hand has nothing and aces have the pot, no more
  const E = Float64Array.from([0.5, 0.875, 0.125, 0.5]); // aces, the worst hand
  const offsets = [[0.75, 0], [0.75, 0]];
  const alone = offsetShares({ classes: 2, W: null, E, reach: [[1, 0], [0, 1]], offsets, first: 1 });
  assert.deepEqual([alone.shares[0][0], alone.shares[1][1]], [1, 0]);
  // in a wide range they have more than the pot
  const wide = offsetShares({ classes: 2, W: null, E: Float64Array.from([0.5, 0.875, 0.125, 0.5]), reach: [[1, 9], [1, 9]], offsets, first: 1 });
  assert.ok(wide.shares[0][0] > 1.2 && wide.floor === 0, `${wide.shares[0]}`);
  // one round is not enough: the higher seat's second class has 1.5 of the pot from the lower's first, and 1 once that one gives up. It had just nothing
  // in all, (1.5 - 2 x 0.75) / 3, and has (1 - 2 x 0.75) / 3 then
  const twice = offsetShares({ classes: 2, W: null, E: even(2), reach: [[1, 2], [1, 1]], offsets: [[-0.75, 1.5], [0, 0.25]], first: 0 });
  assert.deepEqual([twice.rounds, twice.marks.map((row) => [...row]), [...twice.shares[0]]], [2, [[1, 0], [1, 1]], [0, 1]]);
  near(twice.shares[1], [1 / 3, 1 / 3], 1e-15, 'what the first class of the lower seat gave up');
  // both give up: the first to act has folded, whoever sits lower
  const both = { classes: 1, W: null, E: even(1), reach: [[1], [1]], offsets: [[0], [0]] };
  assert.deepEqual([0, 1].map((first) => offsetShares({ ...both, first }, { marks: [Uint8Array.of(1), Uint8Array.of(1)] }).shares.map((row) => row[0])), [[0, 1], [1, 0]]);
  // a class that meets nobody has no share, and gives nothing up
  const nobody = offsetShares({ classes: 2, W: Float64Array.from([0, 1, 1, 1]), E: even(2), reach: [[1, 1], [1, 0]], offsets: [[-3, 0], [0, 0]], first: 0 });
  assert.deepEqual([nobody.shares[0][0], nobody.marks[0][0]], [0, 0]);
});

test('F4: a share of nothing is not below nothing, whatever the rounding of the sum', () => {
  // (the review's four classes: the sum of the first seat's share is 0 exactly, and -8.67e-19 one term at a time)
  const end = { classes: 4, W: new Float64Array(16).fill(1 / 16), E: new Float64Array(16).fill(0.5), reach: [[1, 1, 1, 1], [1, 0.2, 1, 0.2]], offsets: [[0, 0, 0, 0], [0.25, 0.25, 0.75, 0.75]], first: 0 };
  const { marks, shares } = offsetShares(end);
  assert.deepEqual(marks.map((row) => [...row]), [[0, 0, 0, 0], [0, 0, 0, 0]]);
  near(shares[1], [0.75, 0.75, 1.25, 1.25], 1e-12, 'as they are');
  assert.equal(FLOOR, -1e-9);
  for (const [d, marked] of [[-0.5 - 2e-9, 1], [-0.5 - 5e-10, 0]]) assert.equal(offsetShares({ classes: 1, W: null, E: Float64Array.of(0.5), reach: [[1], [1e-30]], offsets: [[d], [0]], first: 0 }).marks[0][0], marked, `${d}`);
});

test('the corrections of an end: by its band, who raised last, its kind of pot and the table, from whole thousandths; nothing behind is a showdown', () => {
  const effects = OFFSET_FORMS.O5.map((name, k) => ({ name, oop: [1 + k, -100 * (k + 1)], ip: [10 * (k + 1), 7] }));
  const table = { effects };
  const g = (mid) => (mid / (mid + 1)) / 0.75;
  // band 3 is an SPR of 3: g is 1
  offsetsOf(table, { potType: 1, band: 3, side: 1, seats: 6 }).forEach((row, p) => near(row, [[0.003, -0.3], [0.03, 0.014]][p], 1e-15, `player ${p}`));
  near(offsetsOf(table, { potType: 1, band: 3, side: -1, seats: 6 })[0], [-0.001, 0.1], 1e-15, 'raised out of position');
  near(offsetsOf(table, { potType: 0, band: 3, side: 0, seats: 2 })[0], [0.009, -0.9], 1e-15, 'limped, heads-up');
  near(offsetsOf(table, { potType: 2, band: 0, side: -1, seats: 9 })[0], [((1 - 2 + 4) / 1000) * g(0.3), ((-100 + 200 - 400) / 1000) * g(0.3)], 1e-15, 'band 0');
  assert.deepEqual(Object.entries(OFFSET_FORMS).map(([name, list_]) => [name, list_.length * 338]), [['O1', 338], ['O2', 676], ['O3', 1352], ['O4', 1690], ['O5', 1690]]);
  assert.deepEqual([-0.0005, 0.0005, -0.00049, 1.2345, -1.2345].map(signedThousandths), [-1, 1, 0, 1235, -1235]);
  for (const bad of [{ potType: 0, band: 3, side: 1, seats: 6 }, { potType: 1, band: 3, side: 0, seats: 6 }, { potType: 1, band: 7, side: 1, seats: 6 }]) assert.throws(() => offsetsOf(table, bad), { code: 'PREFLOP_SPEC_INVALID' });
});

test('the effects of each form, at every kind of pot, whoever raised last, of two seats and of more', () => {
  // (band 3 is an SPR of 3, where an effect counts as it is)
  const told = (form, potType, side, seats) => effectsAt(OFFSET_FORMS[form], { potType, band: 3, side, seats }).map((x) => x + 0);
  for (const seats of [2, 6]) for (const [potType, side] of [[0, 0], [1, 1], [1, -1], [2, 1], [2, -1], [3, 1], [3, -1]]) {
    const [limped, reraised] = [Number(potType === 0), Number(potType === 2 || potType === 3)];
    const what = `${potType} ${side} ${seats}`;
    assert.deepEqual(told('O1', potType, side, seats), [1], what);
    assert.deepEqual(told('O2', potType, side, seats), [1, side], what);
    assert.deepEqual(told('O3', potType, side, seats), [1, side, limped, reraised], what);
    assert.deepEqual(told('O4', potType, side, seats), [1, side, limped, reraised, reraised ? side : 0], what);
    assert.deepEqual(told('O5', potType, side, seats), [1, side, limped, reraised, Number(seats === 2)], what);
  }
});

test('F11: a fit whose whole numbers read the order of the situations is an error, not a table', () => {
  // (one class, an even showdown, three pairs of targets that add up to a tie one way round alone: a review's case)
  const pair = { classes: 1, W: Float64Array.of(1), E: Float64Array.of(0.5), combos: Float64Array.of(1) };
  const some = [[0.1, 0.9], [0.6538, 0.3462], [0.7493, 0.2508]].map(([x, y]) => ({ potType: 1, side: 1, band: 3, seats: 2, ranges: [[1], [1]], reach: [[1], [1]], shares: [[x], [y]] }));
  const [there, back] = [some, [...some].reverse()].map((list_) => fitOffset(pair, list_, 'O1').effects);
  assert.notDeepEqual(there, back);
  for (const list_ of [some, [...some].reverse()]) assert.throws(() => effectsOfForm(pair, list_, 'O1'), /reads the order of the situations/);
  assert.deepEqual(effectsOfForm(pair, some.slice(1), 'O1'), fitOffset(pair, some.slice(1), 'O1').effects);
  // one number of the player out of position alone, of the second class, of the second effect
  const two = { classes: 2, W: new Float64Array(4).fill(0.25), E: new Float64Array(4).fill(0.5), combos: Float64Array.of(0.5, 0.5) };
  const four = [[7669, 2331], [9803, 197], [8981, 1019], [4357, 5643]].map((row) => ({ potType: 1, side: 1, band: 3, seats: 2, ranges: [[1, 1], [1, 1]], reach: [[1, 1], [1, 1]], shares: [row.map((x) => x / 1e4), [0.5, 0.5]] }));
  const [one, other] = [four, [...four].reverse()].map((list_) => fitOffset(two, list_, 'O2').effects);
  assert.deepEqual([one[0], one[1].ip, one[1].oop[0]], [other[0], other[1].ip, other[1].oop[0]]);
  assert.notEqual(one[1].oop[1], other[1].oop[1]);
  for (const list_ of [four, [...four].reverse()]) assert.throws(() => effectsOfForm(two, list_, 'O2'), /reads the order of the situations/);
});

// ---------------------------------------------------------------- the fit
const situationOf = (more) => ({ potType: 1, band: 3, side: 1, seats: 6, ...more });
test('F11: the fit is the one answer of its equations: worked out by hand, it does not run away where a sweep would, and the order of the situations is nothing to it', () => {
  // one class: the two targets 0.7 and 0.3 against an equity of a half, pulled by 0.2 (each residual has both corrections in it)
  const small = { classes: 1, W: Float64Array.of(1), E: Float64Array.of(0.5), combos: Float64Array.of(1) };
  const { values } = fitOffset(small, [{ ...situationOf(), ranges: [[1], [1]], reach: [[1], [1]], shares: [[0.7], [0.3]] }], 'O1');
  // Q = 2 (0.2 - (x - y))^2 + 0.2 (x^2 + y^2): x = -y = 0.4 / 4.2
  near(values[0].flatMap((row) => [...row]), [0.4 / 4.2, -0.4 / 4.2], 1e-12, 'by hand');
  // many classes, every one alike: a half step of all of them at once grows without end here (reviews of the design, round 1)
  const C = 169;
  const pair = { classes: C, W: new Float64Array(C * C).fill(1), E: new Float64Array(C * C).fill(0.5), combos: new Float64Array(C).fill(1 / C) };
  const flat = new Array(C).fill(1);
  const wide = Array.from({ length: 38 }, () => ({ ...situationOf(), ranges: [flat, flat], reach: [flat, flat], shares: [new Array(C).fill(0.6), new Array(C).fill(0.4)] }));
  const fit = fitOffset(pair, wide, 'O1');
  assert.ok(fit.residual < 1e-9, `${fit.residual}`);
  assert.ok(fit.values[0].every((row) => row.every((x) => Math.abs(Math.abs(x) - 0.05) < 1e-3)), 'half of the difference each');
  // situations that differ: the whole numbers do not know their order, and what is not of a class is not in its numbers
  const D = 5;
  const five = { classes: D, W: list(D * D, () => 0.2 + rnd()), E: list(D * D, rnd), combos: new Float64Array(D).fill(1 / D) };
  const some = Array.from({ length: 9 }, (_, k) => ({ potType: k % 4, side: k % 4 === 0 ? 0 : k % 2 ? 1 : -1, band: 2 + (k % 5), seats: k % 3 ? 6 : 2, ranges: [0, 1].map(() => [...list(D, rnd)]), reach: [0, 1].map(() => [...list(D, rnd)]), shares: [0, 1].map(() => [...list(D, () => 0.2 + 0.6 * rnd())]) }));
  for (const form of Object.keys(OFFSET_FORMS)) assert.deepEqual(fitOffset(five, [...some].reverse(), form).effects, fitOffset(five, some, form).effects, form);
  // a number that would be more than the pot is an error, not one that is cut
  assert.throws(() => fitOffset(small, Array.from({ length: 60 }, () => ({ ...situationOf(), ranges: [[1], [1]], reach: [[1], [1]], shares: [[3.9], [-2.9]] })), 'O1'), /more than the pot/);
});

test('F11: what is fitted is what the equations say: at the answer no single number can be moved to do better', () => {
  const C = 4;
  const pair = { classes: C, W: list(C * C, () => 0.2 + rnd()), E: list(C * C, rnd), combos: Float64Array.from([0.4, 0.3, 0.2, 0.1]) };
  const some = Array.from({ length: 7 }, (_, k) => ({ potType: 1 + (k % 3), side: k % 2 ? 1 : -1, band: 1 + (k % 5), seats: 6, ranges: [0, 1].map(() => [...list(C, rnd)]), reach: [0, 1].map(() => [...list(C, rnd)]), shares: [0, 1].map(() => [...list(C, rnd)]) }));
  const { values } = fitOffset(pair, some, 'O2');
  /** What the fit makes least, from its own words (14.5.4). */
  const loss = (theta) => {
    let sum = 0;
    for (const s of some) {
      const mid = [0.3, 0.75, 1.5, 3, 5.5, 9.5, 17][s.band];
      const g = (mid / (mid + 1)) / 0.75;
      const d = [0, 1].map((p) => Array.from({ length: C }, (_, c) => g * (theta[0][p][c] + s.side * theta[1][p][c])));
      let all = 0;
      for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) all += pair.W[a * C + b] * s.reach[0][a] * s.reach[1][b];
      for (const p of [0, 1]) for (let c = 0; c < C; c += 1) {
        let [met, won, held] = [0, 0, 0];
        for (let o = 0; o < C; o += 1) { const at = p === 0 ? c * C + o : o * C + c; const w = pair.W[at] * s.ranges[1 - p][o]; const e = p === 0 ? pair.E[at] : 1 - pair.E[at]; met += w; won += w * (e + d[p][c] - d[1 - p][o]); held += pair.W[at] * s.reach[p][c] * s.reach[1 - p][o]; }
        sum += (0.1 + 0.9 * Math.min(1, held / all / pair.combos[c])) * (s.shares[p][c] - won / met) ** 2;
      }
    }
    theta.forEach((two, k) => two.forEach((row) => row.forEach((x) => { sum += (k === 0 ? 0.2 : 2) * x * x; })));
    return sum;
  };
  const at = values.map((two) => two.map((row) => [...row]));
  const least = loss(at);
  for (let k = 0; k < 2; k += 1) for (const p of [0, 1]) for (let c = 0; c < C; c += 1) for (const step of [1e-3, -1e-3]) { at[k][p][c] += step; assert.ok(loss(at) > least, `${k} ${p} ${c} ${step}`); at[k][p][c] -= step; }
});
