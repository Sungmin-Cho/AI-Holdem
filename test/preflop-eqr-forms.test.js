// Which form the calibrated table has (#498 PR-C2, DESIGN §14.5.5): what is predicted from what, the scores, and the decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FORM_NAMES, LIMITS, VALIDATION_MIX, chooseForm, decideForm, endOfHistory, formScorer, groupsOf, sharesBy, takenOf } from '../training/preflop-solver/eqr-forms.js';
import { FLOOR, OFFSET_FORMS, offsetsOf } from '../training/preflop-solver/eqr-offset.js';
import { flopEndsOf, lastRaiser } from '../training/preflop-solver/flop-ends.js';
import { fitProportional } from '../training/preflop-solver/eqr-fit.js';
import { twoShare } from '../training/preflop-solver/eqr.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { SPEC_SCHEMA } from '../training/preflop-solver/versions.js';
import { buildTree } from '../training/preflop-solver/tree.js';

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const list = (n, make) => Float64Array.from({ length: n }, (_, i) => make(i));
const close = (x, wanted, most = 1e-12, what = '') => assert.ok(Math.abs(x - wanted) <= most, `${what}: ${x} is not ${wanted}`);
const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

// ---- the ends ------------------------------------------------------------------------------------------------------
test('F10: who acts first and who raised last, of every two-seat flop end of two seats and of six, by the history alone', () => {
  for (const seats of [2, 6]) {
    const { spec, tables } = resolveSpec({ schema: SPEC_SCHEMA, seats, stacks: new Array(seats).fill(10000), ante: 100, eqr: 'v1' });
    const ends = flopEndsOf(buildTree(spec, tables));
    const seen = new Set();
    for (const { history, seats: [first, second], potType } of ends) {
      const { side, lowerFirst } = endOfHistory(history, seats);
      assert.equal(lowerFirst, first < second, history);
      const raiser = lastRaiser(history);
      assert.equal(side, raiser === null ? 0 : raiser === second ? 1 : -1, history);
      assert.equal(side === 0, potType === 0, history);
      seen.add(`${side}${lowerFirst}`);
    }
    // (of two seats the big blind, the higher, always acts first; of six the lower of the two unless a blind is one of them)
    assert.deepEqual([...seen].sort(), seats === 2 ? ['-1false', '0false', '1false'] : ['-1false', '-1true', '0true', '1false', '1true']); // (the small blind alone limps in)
  }
  assert.throws(() => endOfHistory('0r250 1c 2c', 3), /no flop of two seats/);
});

// ---- the shares ------------------------------------------------------------------------------------------------------
const C = 4;
const combos = [0.1, 0.2, 0.3, 0.4];
/** Cards of a small game: hands of a class are dealt with one another a little less, and the higher class is ahead. */
const W = list(C * C, (i) => { const [a, b] = [Math.floor(i / C), i % C]; return combos[a] * combos[b] * (a === b ? 0.7 : 1); });
const E = list(C * C, (i) => { const [a, b] = [Math.floor(i / C), i % C]; return a === b ? 0.5 : a < b ? 0.6 + 0.04 * (b - a) : 0.4 - 0.04 * (a - b); });
const pair = { classes: C, W, E, combos };
const other = list(C * C, (i) => { const [a, b] = [Math.floor(i / C), i % C]; return a === b ? 0.5 : a < b ? 0.61 + 0.04 * (b - a) : 0.39 - 0.04 * (a - b); }); // (the independent model has an equity of its own)
const models = { two: { W, E }, more: { m: Float64Array.from(combos), E: other } };
const HISTORIES = { 2: { limped: '0l 1k', ip: '0r250 1c', oop: '0r250 1r900 0c', four: '0r250 1r900 0r2200 1c' }, 6: { ip: '0f 1f 2f 3r250 4f 5c', oop: '0f 1f 2f 3r250 4r1100 5f 3c', limped: '0f 1f 2f 3f 4l 5k', four: '0f 1f 2r230 3r700 4f 5f 2r2000 3c' } };

test('what a table says of an end is what a solve would pay: v1 by twoShare, a table of corrections by the deal, in the cards of the number of seats', () => {
  const rows = [list(C, () => 0.7 + rnd()), list(C, () => 0.7 + rnd())];
  const table = { effects: OFFSET_FORMS.O5.map((name) => ({ name, oop: Array.from(list(C, () => Math.round(500 * (rnd() - 0.5)))), ip: Array.from(list(C, () => Math.round(500 * (rnd() - 0.5)))) })) };
  let gaveUp = 0;
  for (const seats of [2, 6]) for (const [kind, history] of Object.entries(HISTORIES[seats])) {
    const potType = { limped: 0, ip: 1, oop: 2, four: 3 }[kind];
    const end = { potType, band: 3, seats, history, ranges: [list(C, () => 0.2 + 0.8 * rnd()), list(C, () => 0.2 + 0.8 * rnd())] };
    // (out of position first throughout: of two seats and of a pot of the button and a blind it is the higher seat)
    const offsets = offsetsOf(table, { potType, band: 3, side: kind === 'limped' ? 0 : potType === 1 || seats === 2 && potType === 3 ? 1 : -1, seats });
    const e = (a, b) => (seats === 2 ? E : other)[a * C + b];
    const weight = (a, b) => (seats === 2 ? W[a * C + b] : combos[a] * combos[b]) * end.ranges[0][a] * end.ranges[1][b];
    const byDeals = (share) => [0, 1].map((p) => list(C, (c) => { let [won, met] = [0, 0]; for (let o = 0; o < C; o += 1) { const [a, b] = p === 0 ? [c, o] : [o, c]; met += weight(a, b); won += weight(a, b) * (p === 0 ? share(a, b) : 1 - share(a, b)); } return won / met; }));
    const v1 = sharesBy({ rows }, end, models);
    byDeals((a, b) => twoShare(e(a, b), rows[0][a], rows[1][b])).forEach((row, p) => row.forEach((x, c) => close(v1.shares[p][c], x, 1e-12, `v1 ${seats} ${kind} ${p} ${c}`)));
    assert.equal(v1.floor, 0);
    const mine = sharesBy(table, end, models);
    const plain = byDeals((a, b) => e(a, b) + offsets[0][a] - offsets[1][b]);
    if (plain.flat().some((x) => Array.from(x).some((y) => y < FLOOR))) { gaveUp += 1; assert.ok(mine.floor > 0); continue; }
    plain.forEach((row, p) => row.forEach((x, c) => close(mine.shares[p][c], x, 1e-12, `${seats} ${kind} ${p} ${c}`)));
    assert.equal(mine.floor, 0);
  }
  assert.ok(gaveUp < 4, 'most of the ends are plain');
  // a class that is worth less than nothing gives the pot up, whichever seat it sits in
  const low = { effects: [{ name: 'base', oop: [0, 0, 0, -1000], ip: [0, 0, 0, 0] }] };
  for (const [seats, history] of [[2, '0r250 1c'], [6, '0f 1f 2f 3r250 4f 5c'], [6, '0f 1f 2r230 3c 4f 5f']]) {
    const { shares, floor } = sharesBy(low, { potType: 1, band: 3, seats, history, ranges: [list(C, () => 1), list(C, () => 1)] }, models);
    assert.equal(shares[0][3], 0, history);
    assert.ok(shares[1].every((x) => x > 0) && floor > 0.3 && floor < 0.5, `${history}: ${floor}`);
  }
  // two that would both give it up: the one that acts first has folded, and the other has the pot of that deal
  const both = { effects: [{ name: 'base', oop: [0, 0, 0, -1000], ip: [0, 0, 0, -1000] }] };
  for (const [seats, history] of [[2, '0r250 1c'], [6, '0f 1f 2f 3r250 4f 5c'], [6, '0f 1f 2r230 3c 4f 5f']]) {
    const { shares } = sharesBy(both, { potType: 1, band: 3, seats, history, ranges: [list(C, () => 1), list(C, () => 1)] }, models);
    assert.equal(shares[0][3], 0, history);
    const met = combos.map((x, o) => (seats === 2 ? W[o * C + 3] : x));
    close(shares[1][3], met[3] / met.reduce((x, y) => x + y, 0), 1e-12, history);
  }
});

// ---- the scores ------------------------------------------------------------------------------------------------------
const truth = { base: [[0.1, 0.04, -0.03, -0.09], [0.13, 0.07, -0.02, -0.07]], raiser: [[-0.05, -0.02, 0.01, 0.03], [0.05, 0.03, 0, -0.03]] };
const ONES = [list(C, () => 1), list(C, () => 1)];
const round = (x, unit) => Math.round(x * unit) / unit;
/** Situations of the eight cells the validation has, two or three of each, whose shares follow a base and the side of the raiser, with a noise of their own for each flop. */
function measured({ noise = 0, count = 3 } = {}) {
  const out = [];
  Object.keys(VALIDATION_MIX).forEach((cell, at) => {
    const [kind, band] = [cell.split('/')[0], Number(cell.at(-1))];
    for (let k = 0; k < count; k += 1) {
      const seats = k % 2 === 0 ? 2 : 6;
      const [potType, history] = kind === 'limped' ? [0, HISTORIES[seats].limped] : kind === 'raised' ? [1, HISTORIES[seats].ip] : [2, HISTORIES[seats].oop];
      const ranges = [list(C, () => round(0.3 + 0.7 * rnd(), 1e4)), list(C, () => round(0.3 + 0.7 * rnd(), 1e4))];
      const { side } = endOfHistory(history, seats);
      const table = { effects: ['base', 'raiser'].map((name) => ({ name, oop: truth[name][0].map((x) => Math.round(1000 * x)), ip: truth[name][1].map((x) => Math.round(1000 * x)) })) };
      const { shares } = sharesBy(table, { potType, band, seats, history, ranges, side }, models);
      const flop = () => { const d = noise * (rnd() - 0.5); return shares.map((row, p) => row.map((x, c) => x + (p === 0 ? d : -d) + noise * 0.2 * (rnd() - 0.5) * (c + 1) / C)); };
      const average = (rows) => rows[0].map((row, p) => row.map((_, c) => round(mean(rows.map((one) => one[p][c])), 1e4)));
      const groups = (k === 1 ? [0, 1] : [(at + k) % 2]).map((odd) => { const four = [flop(), flop(), flop(), flop()]; return { odd, shares: average(four), halves: [average([four[0], four[2]]), average([four[1], four[3]])] }; });
      out.push({ name: `${cell}#${k}`, cell, potType, band, seats, history, ranges, reach: ranges, shares: average(groups.map((group) => group.shares)), groups });
    }
  });
  return out;
}
const v1 = () => ONES; // (the equity itself)
const scorerOf = (situations, seen) => formScorer({ situations, pair, models, v1, seen });

test('F12: a group is predicted from the other parity\'s groups of the other situations alone, whatever its own flops and those that share them say', () => {
  const situations = measured({ noise: 0.05 });
  const told = [];
  scorerOf(situations, (one) => told.push(one)).score('O3');
  const units = situations.flatMap((one, s) => one.groups.map(({ odd }) => ({ s, odd })));
  const apart = told.filter(({ how }) => how === 'apart');
  assert.equal(apart.length, units.length);
  for (const { s, odd, from } of apart) assert.deepEqual(from, units.filter((unit) => unit.odd !== odd && unit.s !== s));
  for (const { s, from } of told.filter(({ how }) => how === 'alone')) assert.deepEqual(from.map((one) => one.s), situations.map((_, k) => k).filter((k) => k !== s));
  // every share of the even flops is another: what is said of the even groups, and what it is said by, stays
  const even = situations.map((one) => ({ ...one, groups: one.groups.map((group) => (group.odd === 1 ? group : { ...group, shares: group.shares.map((row) => row.map((x) => 1 - x)), halves: group.halves.map((half) => half.map((row) => row.map((x) => 1 - x))) })) }));
  const again = [];
  scorerOf(even, (one) => again.push(one)).score('O3');
  const [before, after] = [apart, again.filter(({ how }) => how === 'apart')].map((all) => all.filter(({ odd }) => odd === 0));
  assert.ok(before.length > 5);
  before.forEach((one, k) => { assert.deepEqual(one.table, after[k].table); assert.deepEqual(one.shares, after[k].shares); });
  assert.notDeepEqual(apart.filter(({ odd }) => odd === 1)[0].table, again.filter(({ how, odd }) => how === 'apart' && odd === 1)[0].table);
  // where every situation has both groups, those of one parity are still predicted by the other's alone
  const pairs = [];
  const full = situations.map((one) => ({ ...one, groups: [0, 1].map((odd) => ({ ...one.groups[0], odd, shares: one.groups[0].shares.map((row) => row.map((x) => x + (odd === 0 ? 0 : 0.01 * rnd()))) })) }));
  scorerOf(full, (one) => pairs.push(one)).score('O1', { beside: false });
  assert.notDeepEqual(pairs[0].table, pairs[1].table);
  assert.deepEqual([pairs[0].s, pairs[1].s, pairs[0].odd, pairs[1].odd], [0, 0, 0, 1]);
  // and what is left out is fitted without a trace: the numbers are those of a fit that never saw it
  const first = apart.find(({ s }) => s === 1);
  const without = [];
  scorerOf(situations.map((one, s) => (s === 1 ? { ...one, groups: one.groups.map((group) => ({ ...group, shares: group.shares.map((row) => row.map(() => 0.5)) })) } : one)), (one) => without.push(one)).score('O3', { beside: false });
  assert.deepEqual(first.table, without.find(({ s, odd }) => s === 1 && odd === first.odd).table);
});

test('F12: the places of the flops part them by their parity, wherever a situation begins, and a group\'s halves are every other one', () => {
  assert.deepEqual(groupsOf([1, 2, 3, 4, 5, 6, 7, 0]), [{ odd: 0, places: [0, 2, 4, 6], halves: [[0, 4], [2, 6]] }, { odd: 1, places: [1, 3, 5, 7], halves: [[1, 5], [3, 7]] }]);
  assert.deepEqual(groupsOf([3, 5, 7, 1]), [{ odd: 1, places: [1, 3, 5, 7], halves: [[1, 5], [3, 7]] }]);
  assert.throws(() => groupsOf([0, 1, 2, 3]), /four flops/);
});

test('F12: the score by hand: the product of what the halves say, averaged over a situation\'s groups and then over the situations', () => {
  const situations = measured({ noise: 0.05 });
  const said = [];
  const scorer = scorerOf(situations, (one) => said.push(one));
  const form = scorer.score('O2');
  const weightsOf = ({ reach }) => { const held = [0, 1].map((p) => list(C, (c) => { let sum = 0; for (let o = 0; o < C; o += 1) { const [a, b] = p === 0 ? [c, o] : [o, c]; sum += W[a * C + b] * reach[0][a] * reach[1][b]; } return sum; })); const all = held[0].reduce((x, y) => x + y, 0); return held.map((row) => row.map((x) => x / all)); };
  const sumOf = (one, read) => { const w = weightsOf(one); let sum = 0; for (const p of [0, 1]) for (let c = 0; c < C; c += 1) sum += (w[p][c] / 2) * read(p, c); return sum; };
  const byHand = (sharesOf) => {
    const rows = situations.map((one, s) => { const groups = one.groups.map((group) => { const m = sharesOf(s, group.odd); return [sumOf(one, (p, c) => (m[p][c] - group.halves[0][p][c]) * (m[p][c] - group.halves[1][p][c])), sumOf(one, (p, c) => (m[p][c] - group.shares[p][c]) ** 2), 2 * sumOf(one, (p, c) => (p === 0 ? m[p][c] - group.shares[p][c] : 0))]; }); return [0, 1, 2].map((k) => mean(groups.map((row) => row[k]))); });
    return { rows, clean: mean(rows.map(([x]) => x)), plain: mean(rows.map(([, x]) => x)) };
  };
  const old = byHand((s) => sharesBy({ rows: ONES }, situations[s], models).shares);
  const told = (how) => byHand((s, odd) => said.find((one) => one.how === how && one.s === s && one.odd === odd).shares);
  const [apart, alone] = [told('apart'), told('alone')];
  close(scorer.base.clean, old.clean); close(scorer.base.plain, old.plain);
  close(form.score, Math.sqrt(apart.clean / old.clean), 1e-12, 'score');
  close(form.noisy, Math.sqrt(apart.plain / old.plain), 1e-12, 'with the noise');
  close(form.beside, Math.sqrt(alone.clean / old.clean), 1e-12, 'beside');
  form.rows.forEach((row, s) => { close(row.clean, apart.rows[s][0]); close(row.plain, apart.rows[s][1]); close(row.bias, apart.rows[s][2]); });
  assert.ok(form.beside < form.score && form.score < 0.6, `${form.beside} ${form.score}: what the shares were made by is found again`);
  assert.equal(form.numbers, 2 * C * 2);
  situations.forEach((one, s) => one.groups.forEach((group, g) => close(scorer.leans[s][g], (2 * sumOf(one, (p, c) => (p === 0 ? (group.halves[0][0][c] - group.halves[1][0][c]) / 2 : 0))) ** 2, 1e-15)));
  // the references: a row for each cell, or one for all; a cell that nothing else is of keeps v1's numbers
  assert.deepEqual([scorer.score('P0', { beside: false }).numbers, scorer.score('P1', { beside: false }).numbers], [2 * C * 8, 2 * C]);
  const cellwise = [];
  scorerOf(situations, (one) => cellwise.push(one)).score('P0', { beside: false });
  for (const { s, from, table } of cellwise) {
    const mine = from.filter((unit) => situations[unit.s].cell === situations[s].cell).map((unit) => ({ ...situations[unit.s], shares: situations[unit.s].groups.find(({ odd }) => odd === unit.odd).shares }));
    assert.deepEqual(table.rows.map((row) => Array.from(row, (x) => Math.round(1000 * x))), mine.length === 0 ? [[1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000]] : fitProportional(pair, mine), situations[s].name);
  }
  const lone = situations.map((one, s) => (s === 0 ? { ...one, band: 0 } : one));
  const seen = [];
  scorerOf(lone, (one) => seen.push(one)).score('P0');
  for (const { s, table, how } of seen) if (s === 0) assert.deepEqual(table.rows, ONES, how);
  assert.ok(seen.some(({ s, table }) => s > 2 && table.rows !== ONES));
});

test('F12: what has no answer: v1\'s errors that are not told from the noise stop it all, a fit that fails is told of its form alone', () => {
  const situations = measured({ noise: 0.01 });
  const exact = situations.map((one) => { const { shares } = sharesBy({ rows: ONES }, one, models); return { ...one, shares, groups: one.groups.map(({ odd }) => ({ odd, shares, halves: [shares, shares] })) }; });
  assert.throws(() => scorerOf(exact), /not told from the noise/);
  // a share no correction of a pot or less comes near to
  const wild = situations.map((one, s) => ({ ...one, shares: one.shares.map((row, p) => row.map((x) => x + (s === 0 ? 0 : p === 0 ? 9 : -9))), groups: one.groups.map((group) => ({ ...group, shares: group.shares.map((row, p) => row.map((x) => x + (p === 0 ? 9 : -9))) })) }));
  const failed = scorerOf(wild).score('O1');
  assert.match(failed.failed, /more than the pot/);
  assert.match(failed.besideFailed, /more than the pot/);
  assert.deepEqual([failed.score, failed.rows, failed.beside], [null, null, null]);
  // of one parity alone there is nothing to predict a group from
  const even = situations.map((one) => ({ ...one, groups: [{ ...one.groups[0], odd: 0 }] }));
  const none = scorerOf(even).score('O1');
  assert.match(none.failed, /nothing to predict/);
  assert.ok(none.beside > 0 && none.besideFailed === null, 'what is beside it does not need the parities');
});

test('F12: a fit that reads the order of the situations takes its form out of the choice', () => {
  const one = { classes: 1, W: Float64Array.of(1), E: Float64Array.of(0.5), combos: Float64Array.of(1) };
  const small = { two: { W: one.W, E: one.E }, more: { m: Float64Array.of(1), E: one.E } };
  const at = (odd, [x, y]) => ({ name: `${odd} ${x}`, cell: 'raised/b3', potType: 1, band: 3, seats: 2, history: '0r250 1c', ranges: [[1], [1]], reach: [[1], [1]], shares: [[x], [y]], groups: [{ odd, shares: [[x], [y]], halves: [[[x], [y]], [[x], [y]]] }] });
  // (three pairs of targets that add up to a tie one way round alone: a review's case)
  const tie = [[0.1, 0.9], [0.6538, 0.3462], [0.7493, 0.2508]].map((two) => at(1, two));
  const form = formScorer({ situations: [at(0, [0.53, 0.47]), ...tie], pair: one, models: small, v1: () => [[1], [1]] }).score('O1');
  assert.match(form.failed, /reads the order of the situations/);
  assert.match(form.besideFailed, /reads the order of the situations/);
  assert.equal(form.score, null);
});

test('F12: the whole choice, from the situations to the record: every form is scored, and a reference that does better stops it', () => {
  assert.deepEqual([...FORM_NAMES], ['P0', 'P1', 'O1', 'O2', 'O3', 'O4', 'O5']);
  const lines = [];
  const good = chooseForm({ situations: measured({ noise: 0.02 }), pair, models, v1, log: (line) => lines.push(line) });
  assert.deepEqual(Object.keys(good.forms), [...FORM_NAMES]);
  assert.equal(lines.length, 7);
  assert.deepEqual([good.taken, good.proceed, good.conditions], ['O2', true, [true, true, true, true]], JSON.stringify(good.why));
  assert.ok(Object.values(good.forms).every((form) => form.score > 0 && form.beside > 0));
  // shares that a proportional rule of one row for all made: the additive forms come near, one row for all comes nearer
  const rows = [list(C, (c) => 0.55 + 0.1 * c), list(C, (c) => 1.45 - 0.1 * c)];
  const by = measured({ noise: 0 }).map((one) => {
    const shares = sharesBy({ rows }, one, models).shares.map((row) => Array.from(row));
    return { ...one, shares, groups: one.groups.map(({ odd }) => ({ odd, shares, halves: [shares, shares] })) };
  });
  const stopped = chooseForm({ situations: by, pair, models, v1 });
  assert.ok(stopped.forms.P1.score < stopped.forms[stopped.taken].score && stopped.forms[stopped.taken].score < LIMITS.score, JSON.stringify([stopped.forms.P1.score, stopped.forms[stopped.taken].score]));
  assert.deepEqual([stopped.conditions, stopped.proceed], [[true, true, true, true], false]);
  assert.ok(stopped.why.includes('P1, which is no candidate, does better'), stopped.why.join());
});

// ---- the decision -----------------------------------------------------------------------------------------------------
const formOf = (score, numbers, more = {}) => ({ candidate: true, numbers, score, noisy: score, floor: 0, beside: score, failed: null, besideFailed: null, rows: [], ...more });

test('F12: the form taken is the one of the fewest numbers within a fiftieth of the best', () => {
  assert.equal(takenOf({ P1: formOf(0.1, 1, { candidate: false }), O1: formOf(0.6, 338), O2: formOf(0.51, 676), O3: formOf(0.5, 1352) }), 'O2', 'at the bound');
  assert.equal(takenOf({ O1: formOf(0.6, 338), O2: formOf(0.5101, 676), O3: formOf(0.5, 1352) }), 'O3', 'past it');
  assert.equal(takenOf({ O4: formOf(0.505, 1690), O5: formOf(0.5, 1690) }), 'O5', 'of as many numbers the better');
  assert.equal(takenOf({ O4: formOf(0.5, 1690), O5: formOf(0.5, 1690) }), 'O4', 'and then the first');
  assert.equal(takenOf({ O2: formOf(null, 676, { failed: 'no' }), O3: formOf(0.5, 1352) }), 'O3', 'one that could not be fitted is out');
  assert.equal(takenOf({ P0: formOf(0.5, 1, { candidate: false }), O2: formOf(null, 676, { failed: 'no' }) }), null);
});

test('F12: the four conditions, each on its own, and a reference that does better', () => {
  const cells = Object.keys(VALIDATION_MIX).flatMap((cell) => [cell, cell]);
  const n = cells.length;
  const given = ({ clean = 0.001, spread = 0, bias = 0.01, lean = 1e-4, score = 0.5, noisy = 0.55, others = {} } = {}) => ({
    cells, base: { clean: 0.01, plain: 0.02 }, old: cells.map(() => ({ clean: 0.01 })), leans: cells.map((_, s) => (s % 2 === 0 ? [lean] : [lean, lean])),
    forms: { O3: formOf(score, 1352, { noisy, rows: cells.map((_, s) => ({ clean: clean + (s % 2 === 0 ? spread : -spread), plain: 0, bias: typeof bias === 'function' ? bias(s) : bias, floor: 0 })) }), ...others },
  });
  const good = decideForm(given());
  assert.deepEqual([good.taken, good.proceed, good.why, good.conditions], ['O3', true, [], [true, true, true, true]]);
  assert.equal(good.forms.O3.rows, undefined, 'the record has no rows');
  close(good.ahead.mix.t, 0.001 - 0.0036); close(good.ahead.mix.se, 0); close(good.bias.noise.one, 0.01); close(good.bias.noise.two, 0.01 / Math.SQRT2);
  const told = (what) => { const { proceed, conditions, why } = decideForm(given(what)); assert.equal(proceed, why.length === 0); return [conditions.map(Number).join(''), why.length]; };
  assert.deepEqual(told({ score: 0.6, noisy: 0.6 }), ['1111', 0]);
  assert.deepEqual(told({ score: 0.6001, noisy: 0.6 }), ['0111', 1]);
  assert.deepEqual(told({ noisy: 0.7 }), ['1111', 0], 'above the limit with the noise, but the verdict is foreseen to hold');
  assert.deepEqual(told({ clean: 0.0037 }), ['1011', 1]);
  assert.deepEqual(told({ clean: 0.0037, noisy: 0.7 }), ['1001', 2]);
  assert.deepEqual(told({ bias: 0.0251 }), ['1110', 1], 'the mean of the bias');
  assert.deepEqual(told({ bias: (s) => (s === 0 ? -0.0689 : 0) }), ['1111', 0], 'the largest, less its noise of one group');
  assert.deepEqual(told({ bias: (s) => (s === 0 ? 0.0691 : 0) }), ['1110', 1]);
  assert.deepEqual(told({ bias: (s) => (s === 1 ? 0.0689 : 0) }), ['1110', 1], 'of two groups the noise is less');
  assert.deepEqual(told({ others: { P1: formOf(0.49, 338, { candidate: false }) } }), ['1111', 1]);
  assert.deepEqual(told({ others: { P1: formOf(0.5, 338, { candidate: false }), P0: formOf(null, 1, { candidate: false, failed: 'no' }) } }), ['1111', 0], 'as good is not better');
  // the noise of the look ahead: by hand, two situations a cell, each `spread` from their mean; and all alike
  const spread = decideForm(given({ spread: 0.002 })).ahead;
  const share = Object.values(VALIDATION_MIX).map((count) => count / 24);
  close(spread.mix.se, Math.sqrt(share.reduce((sum, u) => sum + 2 * (u / 2) ** 2 * 0.002 ** 2 * 2, 0)), 1e-15);
  close(spread.mix.upper, 0.001 - 0.0036 + LIMITS.se * spread.mix.se, 1e-15);
  close(spread.alike.se, Math.sqrt((0.002 ** 2 / n) * (n / (n - 1))), 1e-15);
  // the look ahead is by the validation's mix, not all alike: a cell it has five of fails it, one it has two of does not
  const uneven = (cell) => { const one = given(); one.forms.O3.rows.forEach((row, s) => { if (cells[s] === cell) row.clean = 0.0165; }); return decideForm(one); };
  const [five, two] = [uneven('raised/b5'), uneven('raised/b6')];
  assert.deepEqual([five.proceed, two.proceed], [false, true], `${five.ahead.mix.upper} ${two.ahead.mix.upper}`);
  close(five.ahead.alike.upper, two.ahead.alike.upper, 1e-15);
  assert.throws(() => decideForm({ ...given(), cells: cells.map((cell, s) => (s === 0 ? 'raised/b2' : cell)) }), /two situations or more/);
  const none = decideForm({ ...given(), forms: { O3: formOf(null, 1352, { failed: 'no', rows: null }) } });
  assert.deepEqual([none.taken, none.proceed, none.why.length], [null, false, 1]);
});

test('the mix of the look ahead is the plan\'s, and the calibration has two situations or more of each of its cells', () => {
  const plan = JSON.parse(fs.readFileSync(new URL('../training/preflop-solver/eqr-v2-plan.json', import.meta.url), 'utf8'));
  const count = (rows) => rows.reduce((sum, { cell }) => ({ ...sum, [cell]: (sum[cell] ?? 0) + 1 }), {});
  assert.deepEqual(count(plan.validation), { ...VALIDATION_MIX });
  const calibration = count(plan.calibration);
  for (const cell of Object.keys(VALIDATION_MIX)) assert.ok(calibration[cell] >= 2, cell);
});
