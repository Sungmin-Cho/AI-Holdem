// The report over a solved set of flops (#577): every number held to what its definition gives, counted here another way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt } from '../shared/poker-eval.js';
import { icmModel } from '../training/solver/icm-table.js';
import { labChart } from '../tools/drill-cli.js';
import { rangeHands } from '../training/solver/ranges.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { configOf, configSpot } from '../training/solver/library/grid.js';
import { decodeItem, encodeItem, flopLines, itemHash, itemSpec } from '../training/solver/library/item.js';
import { GROUP_KEYS, REPORT_LIMITS, SET_ERRORS, libraryReport, nodeValue, saidValue, valueWidths, wholeSet } from '../training/solver/library/report.js';
import { madeUpItem } from './helpers/library-item.mjs';

const FLOPS = FLOP_SETS['fs1-25'].map(([flop]) => flop);
const near = (a, b, within, message) => assert.ok(Math.abs(a - b) <= within, `${message ?? ''} ${a} is not ${b}`);
/** The contents of a set for a configuration: Map flop -> content; `mixOf(i, line, at)` the mix of a decision on the i-th flop. */
function contentsOf(id, mixOf = () => null, set = 'fs1-25') {
  return new Map(FLOP_SETS[set].map(([flop], i) => {
    const { spec, source } = configSpot(configOf(id), flop, labChart);
    const item = itemSpec({ spec, source });
    return [flop, madeUpItem({ spec: item, hash: itemHash(item) }, { seed: i + 1, mix: (line, at) => mixOf(i, line, at) })];
  }));
}
/** How much of the two ranges meets on the board of a content, counted combination by combination. */
function meets({ spec: { spot } }) {
  const [a, b] = spot.ranges.map((range) => { const h = rangeHands(range, spot.board.map((card) => cardInt(card))); return Array.from(h.c1, (card, i) => [card, h.c2[i], h.weight[i]]); });
  let sum = 0;
  for (const [x, y, w] of a) for (const [u, v, z] of b) if (new Set([x, y, u, v]).size === 4) sum += w * z;
  return sum;
}
const weightsOf = (contents, set = 'fs1-25') => FLOP_SETS[set].map(([flop, share]) => share * meets(contents.get(flop)));
const meanOf = (values, weights) => values.reduce((sum, x, i) => sum + x * weights[i], 0) / weights.reduce((sum, w) => sum + w, 0);
const at = (path) => (line) => line.path.join() === path;

test('the set of a report is the largest whose flops are all there', () => {
  const [small, middle, large] = ['fs1-25', 'fs1-49', 'fs1-95'].map((id) => FLOP_SETS[id].map(([flop]) => flop));
  const said = (flops) => wholeSet((flop) => flops.includes(flop));
  assert.deepEqual(said([]), { set: null, missing: 25 });
  assert.deepEqual(said(small.slice(1)), { set: null, missing: 1 });
  assert.deepEqual(said(large.slice(1)), { set: null, missing: 1 });
  assert.deepEqual(said(small), { set: 'fs1-25', missing: 0 });
  assert.deepEqual(said(middle.slice(0, 48)), { set: 'fs1-25', missing: 0 });
  assert.deepEqual(said(middle), { set: 'fs1-49', missing: 0 });
  assert.deepEqual(said(large.slice(0, 94)), { set: 'fs1-49', missing: 0 });
  assert.deepEqual(said(large), { set: 'fs1-95', missing: 0 });
  // To be compared with a configuration that has fewer.
  assert.deepEqual([95, 94, 49, 25].map((most) => wholeSet(() => true, most).set), ['fs1-95', 'fs1-49', 'fs1-49', 'fs1-25']);
});

test('how often a side bets is the mean over the flops, each by its place in the set and by how much of the ranges meets on it', () => {
  // On the i-th flop the first player bets i parts of 40, the second, when checked to, 30 - i of 40.
  const contents = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [1 - i / 40, i / 40] : at('0')(line) ? [(10 + i) / 40, (30 - i) / 40] : null));
  const weights = weightsOf(contents);
  const { all, rows, set, flops, errors } = libraryReport('fs1-25', contents);
  assert.deepEqual([set, flops, errors], ['fs1-25', 25, SET_ERRORS['fs1-25']]);
  near(all.first.rate, meanOf(FLOPS.map((_, i) => i / 40), weights), 2e-6, 'first');
  // Of the times it is checked to: a flop on which the first player always bets says nothing of it.
  near(all.checked.rate, meanOf(FLOPS.map((_, i) => (30 - i) / 40), weights.map((w, i) => w * (1 - i / 40))), 4e-6, 'checked');
  near(all.checked.reached, meanOf(FLOPS.map((_, i) => 1 - i / 40), weights), 2e-6);
  assert.equal(all.first.reached, 1);
  // It is not the mean of the flops, nor that of the set's own weights: the numbers above tell them apart.
  assert.ok(Math.abs(meanOf(FLOPS.map((_, i) => i / 40), FLOPS.map(() => 1)) - all.first.rate) > 1e-3);
  assert.ok(Math.abs(meanOf(FLOPS.map((_, i) => i / 40), FLOP_SETS['fs1-25'].map(([, share]) => share)) - all.first.rate) > 1e-5);
  rows.forEach((row, i) => {
    assert.equal(row.flop, FLOPS[i]);
    near(row.first.rate, i / 40, 2e-6);
    near(row.share, weights[i] / weights.reduce((sum, w) => sum + w, 0), 1e-12);
    assert.deepEqual([row.gapShare, row.iterations], [0.0028, 120]);
  });
});

test('no share is more than all there is, however the reaches were rounded', () => {
  // Two bets after a check, of 49.50005% and 50.49995%: each is rounded up, and the two come to a millionth more than every deal.
  const contents = contentsOf('btn-bb-srp-20-standard', (i, line) => (line.path.length === 0 ? [1, 0, 0] : null));
  const lines = flopLines(contents.get(FLOPS[0]).spec.spot);
  for (const { nodes } of contents.values()) for (const [path, reach] of [['0', 1_000_000], ['0,1', 495_001], ['0,2', 505_000]]) nodes[lines.findIndex(at(path))][0] = reach;
  // (A raise of either of them.)
  let raised = 0;
  for (const [k, line] of lines.entries()) if (/^0,[12],\d+$/.test(line.path.join()) && !['fold', 'call'].includes(lines[line.from].actions[line.by].kind)) { raised += 200_000; for (const { nodes } of contents.values()) nodes[k][0] = 200_000; }
  assert.ok(raised > 0);
  const { all, rows } = libraryReport('fs1-25', contents);
  for (const { checked, checkRaise } of [all, rows[0]]) assert.deepEqual([checked.reached, checked.rate, checked.sizes.map(({ reached }) => reached), checkRaise.reached], [1, 1, [1, 1], 1]);
  // What is a share of something is one of all of it, the millionth too: the two sizes are all of the bets, and no more.
  for (const { checked, checkRaise } of [all, rows[0]]) {
    checked.sizes.forEach(({ rate }, i) => near(rate, [495_001, 505_000][i] / 1_000_001, 1e-10, 'of the bets'));
    near(checkRaise.rate, raised / 1_000_001, 1e-10, 'of the decisions after them');
  }
});

test('the sizes are shares of the bets, and a raise of a check is counted where one can be made', () => {
  // standard: two bets; after a check and a bet of either size a raise can be made.
  const contents = contentsOf('btn-bb-srp-20-standard', (i, line) => (line.path.length === 0 ? [0.5, 0.2, 0.3] : at('0')(line) ? [0.4, 0.45, 0.15] : at('0,1')(line) ? [0.5, 0.4, 0.06, 0.04] : at('0,2')(line) ? [0.3, 0.3, 0.4] : null));
  const { first, checked, checkRaise } = libraryReport('fs1-25', contents).all;
  const [spot] = [contents.get(FLOPS[0]).spec.spot];
  const [root] = flopLines(spot);
  assert.deepEqual(first.sizes.map(({ kind, to }) => ({ kind, to })), root.actions.slice(1));
  near(first.rate, 0.5, 2e-6);
  near(first.sizes[0].rate, 0.4, 4e-6); near(first.sizes[1].rate, 0.6, 4e-6);
  near(checked.rate, 0.6, 4e-6);
  near(checked.sizes[0].rate, 0.75, 6e-6); near(checked.sizes[1].rate, 0.25, 6e-6);
  // 0.5 * (0.45 * 0.1 + 0.15 * 0.4) of the times it is bet at after a check, 0.5 * 0.6.
  near(checkRaise.rate, (0.45 * 0.1 + 0.15 * 0.4) / 0.6, 1e-5);
  near(checkRaise.reached, 0.3, 2e-6);
});

test('a bet that is all in is no chance to raise; where every one is, there is no such rate', () => {
  // 10 big blinds: a bet, or all in, to which there is only a call and a fold.
  const contents = contentsOf('btn-bb-srp-10-light', (i, line) => (line.path.length === 0 ? [0.5, 0.3, 0.2] : at('0')(line) ? [0.4, 0.45, 0.15] : at('0,1')(line) ? [0.5, 0.4, 0.1] : null));
  const { first, checked, checkRaise } = libraryReport('fs1-25', contents).all;
  assert.deepEqual([first.sizes.map(({ kind }) => kind), checked.sizes.map(({ kind }) => kind)], [['bet', 'allin'], ['bet', 'allin']]);
  near(checkRaise.rate, 0.1, 1e-5);
  near(checkRaise.reached, 0.5 * 0.45, 2e-6);
  // A reraised pot of 20 has no other bet.
  assert.equal(libraryReport('fs1-25', contentsOf('btn-bb-3bp-20-light')).all.checkRaise, null);
});

test('a decision hardly ever reached has no rate, and a rate never says more than always', () => {
  const never = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [0.0005, 0.9995] : null));
  const { first, checked, checkRaise } = libraryReport('fs1-25', never).all;
  near(first.rate, 0.9995, 2e-6);
  assert.deepEqual([checked.rate, checkRaise.rate, checked.sizes[0].rate], [null, null, null]);
  near(checked.reached, 0.0005, 2e-6);
  // A little more than a thousandth is enough.
  const seldom = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [0.0015, 0.9985] : at('0')(line) ? [0.6, 0.4] : null));
  near(libraryReport('fs1-25', seldom).all.checked.rate, 0.4, 1e-3);
  // Seldom on some flops only: they count by how often it is reached there, though those nodes show no mix.
  const some = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? (i < 10 ? [0.0005, 0.9995] : [0.5, 0.5]) : at('0')(line) ? (i < 10 ? [0, 1] : [0.8, 0.2]) : null));
  assert.equal(some.get(FLOPS[0]).nodes[1][1], null);
  const weights = weightsOf(some);
  near(libraryReport('fs1-25', some).all.checked.rate, meanOf(FLOPS.map((_, i) => (i < 10 ? 1 : 0.2)), weights.map((w, i) => w * (i < 10 ? 0.0005 : 0.5))), 1e-5);
  // Rounded apart, the decisions after one may add up to a millionth or two more than it.
  const over = contentsOf('btn-bb-srp-20-standard', (i, line) => (line.path.length === 0 ? [0.5, 0.5, 0] : at('0')(line) ? [0, 0.5, 0.5] : null));
  for (const content of over.values()) {
    const lines = flopLines(content.spec.spot);
    const two = lines.flatMap((line, k) => (line.path.length === 2 && line.path[0] === 0 ? [k] : []));
    for (const k of two) content.nodes[k][0] += 1;
    decodeItem(encodeItem(content), itemHash(content.spec));
  }
  assert.equal(libraryReport('fs1-25', over).all.checked.rate, 1);
});

/** What a frequency of `ten` thousandths of the actions without a value may leave out: each was rounded. */
const off = (...ten) => ten.reduce((sum, x) => sum + (x + 0.5) / 1e4, 0);

test('the value of a decision: what each hand gets with its own mix, and of one without a value the largest it has a value for', () => {
  const row = (cls, share, value, ev, freq = ev.map(() => 5000)) => [cls, share, value, freq, ev];
  const of = (classes, byBest = true) => nodeValue([1e6, [5000, 5000], classes], byBest);
  assert.deepEqual(of([row(0, 250_000, 4000, [1, 1]), row(1, 750_000, 2000, [1, 1])]), { value: 2500, missing: 0, unread: 0 });
  // (Shares need not add up to a million: they are rounded one by one.)
  assert.deepEqual(of([row(0, 100, 4000, [1, 1]), row(1, 300, 2000, [1, 1])]), { value: 2500, missing: 0, unread: 0 });
  // (Nothing won and nothing lost is a value.)
  assert.deepEqual(of([row(0, 500_000, 0, [1, 1]), row(1, 500_000, 2000, [1, 1])], false), { value: 1000, missing: 0, unread: 0 });
  // A class without one: the larger of its two actions that have one, and what of it takes the third may be all wrong.
  const three = [row(0, 250_000, null, [3000, 1000, null], [9000, 960, 40]), row(1, 750_000, 1000, [1000, 1000, null], [9000, 1000, 0])];
  const read = of(three);
  assert.deepEqual([read.value, read.unread], [1500, 0]);
  near(read.missing, 0.25 * off(40), 1e-12);
  // Facing a bet the hands of a class part ways, so that no action of it says what they get: nothing of the class is read.
  assert.deepEqual(of(three, false), { value: 1000, missing: 0.25, unread: 0.25 });
  // Unless one action alone has a value, at every class: the others are hardly ever taken, whoever has bet.
  for (const byBest of [true, false]) {
    const one = of([row(0, 250_000, null, [3000, null], [9960, 40]), row(1, 750_000, 1000, [1000, null], [10000, 0])], byBest);
    assert.deepEqual([one.value, one.unread], [1500, 0], `${byBest}`);
    near(one.missing, 0.25 * off(40), 1e-12, `${byBest}`);
  }
  // Each action without a value counts, and each was rounded by itself.
  near(of([row(0, 1e6, null, [1000, null, null], [9800, 120, 80])]).missing, off(120, 80), 1e-12);
  // (No more than the whole of a class can be missing.)
  assert.equal(of([row(0, 1e6, null, [1000, null], [0, 10000])]).missing, 1);
  // A class no action of which has a value is not read, and neither is it part of the mean.
  assert.deepEqual(of([row(0, 250_000, null, [null, null]), row(1, 750_000, 2000, [1, 1])]), { value: 2000, missing: 0.25, unread: 0.25 });
  assert.deepEqual(of([row(0, 500_000, null, [null, null]), row(1, 500_000, null, [null, null])]), { value: null, missing: 1, unread: 1 });
  // (An action is one with a value when any class has one: the only one of the node is the other class's here.)
  assert.deepEqual(of([row(0, 500_000, null, [null, 3000]), row(1, 500_000, null, [1000, null])], false), { value: null, missing: 1, unread: 1 });
  // Nobody is there.
  for (const classes of [[row(0, 0, 100, [100, 100])], []]) assert.equal(of(classes), null);
});

test('a value is said when what it may be off by is no more than 3% of the starting pot', () => {
  // A hand can be worth that much more or less: 100, of a pot of 100.
  const said = (missing, value = 7) => saidValue({ value, missing, unread: 0.01 }, 100, 100);
  assert.deepEqual(said(0), { value: 7, bound: 0, missing: 0, unread: 0.01 });
  assert.deepEqual(said(0.03), { value: 7, bound: 3, missing: 0.03, unread: 0.01 });
  assert.deepEqual([said(0.0301).value, said(0.0301).bound], [null, 0.0301 * 100]);
  assert.deepEqual([said(0.01, 0).value, said(0.01, null).value], [0, null]);
  // Exactly 3% is no more than 3%, here as the mean over three classes comes to it.
  const third = (cls) => [cls, 333_333, null, [9993, 7], [2000, null]];
  const read = nodeValue([1e6, [9993, 7], [third(0), third(1), third(2)]], true);
  const tie = saidValue({ ...read, value: read.value / 1000 }, 200, 5);
  near(tie.bound, 0.15, 1e-12, 'the tie');
  near(tie.value, 2, 1e-12, 'the value at the tie');
});

test('two things a hand can be worth are no further apart than the pot and both stacks, or the prizes they are worth', () => {
  const { spot } = contentsOf('btn-bb-srp-20-light').get(FLOPS[0]).spec;
  assert.deepEqual(valueWidths(spot), [spot.pot + 2 * spot.stack, spot.pot + 2 * spot.stack]);
  // A winner who takes all: prizes are chips, and the width is the same.
  const stacks = Array(6).fill(20);
  const all = { pot: spot.pot, stack: 17.5, utility: { stacks: stacks.map((bb) => bb - 2.5), payouts: [10000], seats: [0, 3] } };
  for (const width of valueWidths(all)) near(width, spot.pot + 2 * 17.5, 1e-9, 'winner takes all');
  // Of prizes that pay more places the chips a player wins are worth less than the ones they lose: narrower or wider, not that.
  const prizes = contentsOf('btn-bb-srp-20-light-icm').get(FLOPS[0]).spec.spot;
  const widths = valueWidths(prizes);
  const model = icmModel(prizes);
  const { win, lose } = model.terminal('showdown', null, prizes.pot / 2 + prizes.stack);
  assert.deepEqual(widths, [win[0] - lose[0], win[1] - lose[1]]);
  // Each player's own: where one has more behind at the table than the other, the two are not the same.
  const uneven = { ...prizes, utility: { ...prizes.utility, stacks: prizes.utility.stacks.map((bb, seat) => (seat === prizes.utility.seats[1] ? bb + 30 : bb)) } };
  const both = icmModel(uneven).terminal('showdown', null, uneven.pot / 2 + uneven.stack);
  assert.deepEqual(valueWidths(uneven), [both.win[0] - both.lose[0], both.win[1] - both.lose[1]]);
  assert.ok(Math.abs(valueWidths(uneven)[0] - valueWidths(uneven)[1]) > 0.1, `${valueWidths(uneven)}`);
  // Nothing a hand can end with lies outside it: every fold and every showdown of every amount.
  for (const amount of [prizes.pot / 2, prizes.pot / 2 + prizes.stack / 2, prizes.pot / 2 + prizes.stack]) {
    for (const player of [0, 1]) {
      const ends = [model.terminal('fold', 0, amount).u[player], model.terminal('fold', 1, amount).u[player], ...['win', 'lose', 'tie'].map((how) => model.terminal('showdown', null, amount)[how][player])];
      for (const end of ends) assert.ok(end >= lose[player] - 1e-9 && end <= win[player] + 1e-9, `${end} of ${player} at ${amount}`);
    }
  }
});

/** Gives a decision of a content the values `value(i)` for its classes, or takes the values of all but one action from it. */
const setValues = (content, k, value) => { for (const [i, row] of content.nodes[k][2].entries()) row[2] = value(i); };
/** No class has a value of its own, one action alone has one (`ev`), and `ten` thousandths of each class take each other. */
const onlyAction = (content, k, action, ev, ten = 40) => { for (const row of content.nodes[k][2]) { row[2] = null; row[4] = row[4].map((_, a) => (a === action ? ev : null)); row[3] = row[3].map((_, a) => (a === action ? 10000 - ten * (row[3].length - 1) : ten)); } };
const noValue = (content, k) => { for (const row of content.nodes[k][2]) { row[2] = null; row[4] = row[4].map(() => null); } };

test('what the flops are worth together, with what it may be off by, and nothing said when that is more than 3% of the pot', () => {
  const contents = contentsOf('btn-bb-srp-20-light');
  [...contents.values()].forEach((content, i) => setValues(content, 0, () => 1000 + 100 * i));
  const weights = weightsOf(contents);
  const whole = weights.reduce((sum, w) => sum + w, 0);
  const { pot, stack } = contents.get(FLOPS[0]).spec.spot;
  const width = pot + 2 * stack;
  const [oop, ip] = libraryReport('fs1-25', contents).all.ev;
  near(oop.value, meanOf(FLOPS.map((_, i) => 1 + i / 10), weights), 1e-9);
  near(ip.value, pot - oop.value, 1e-9, 'the rest of the pot');
  assert.deepEqual([oop.bound, oop.missing, oop.unread, ip.bound, ip.missing], [0, 0, 0, 0, 0]);
  // One flop read of its check alone: what took the other actions there may be wrong by all of the width.
  onlyAction(contents.get(FLOPS[0]), 0, 0, 7000);
  const [root] = flopLines(contents.get(FLOPS[0]).spec.spot);
  const missed = off(...Array(root.actions.length - 1).fill(40));
  const one = libraryReport('fs1-25', contents);
  near(one.rows[0].ev[0].value, 7, 1e-12); near(one.rows[0].ev[1].value, pot - 7, 1e-12);
  for (const player of [0, 1]) {
    const { missing, bound, unread } = one.rows[0].ev[player];
    near(missing, missed, 1e-12); near(bound, missed * width, 1e-10); assert.equal(unread, 0);
    near(one.all.ev[player].missing, (weights[0] / whole) * missed, 1e-12);
    near(one.all.ev[player].bound, (weights[0] / whole) * missed * width, 1e-10);
  }
  near(one.all.ev[0].value, meanOf(FLOPS.map((_, i) => (i === 0 ? 7 : 1 + i / 10)), weights), 1e-9);
  assert.deepEqual(one.rows[2].ev.map(({ bound }) => bound), [0, 0], 'a flop by itself is all there is of it');
  // A flop of which nothing is read is no part of the mean, and all of it may be wrong.
  noValue(contents.get(FLOPS[1]), 0);
  const two = libraryReport('fs1-25', contents);
  assert.deepEqual(two.rows[1].ev, [0, 1].map(() => ({ value: null, bound: width, missing: 1, unread: 1 })));
  near(two.all.ev[0].unread, weights[1] / whole, 1e-12);
  near(two.all.ev[0].missing, (weights[0] * missed + weights[1]) / whole, 1e-12);
  assert.deepEqual([two.all.ev[0].value, two.all.ev[1].value], [null, null], 'one flop in twenty-five with no value is too much of a pot this small');
  // Just under and just over what may be off: of one flop by itself, by what took the other actions.
  const most = (REPORT_LIMITS.bound * pot) / width;
  for (const [ten, said] of [[Math.floor((most * 1e4) / (root.actions.length - 1) - 0.5), true], [Math.floor((most * 1e4) / (root.actions.length - 1) - 0.5) + 1, false]]) {
    onlyAction(contents.get(FLOPS[0]), 0, 0, 7000, ten);
    const { value, bound } = libraryReport('fs1-25', contents).rows[0].ev[0];
    assert.equal(value !== null, said, `${ten}: ${bound} of ${pot}`);
    assert.equal(bound <= REPORT_LIMITS.bound * pot, said);
  }
  // What the first player does not get is of the pot there is.
  for (const [id, size] of [['btn-bb-3bp-20-light', 17.5], ['sb-bb-srp-20-light', 5]]) {
    const others = contentsOf(id);
    for (const content of others.values()) setValues(content, 0, () => 3000);
    near(libraryReport('fs1-25', others).all.ev[1].value, size - 3, 1e-9, id);
  }
});

test('a group of flops sums the values of its own flops, and what those may be off by, for both players', () => {
  const contents = contentsOf('btn-bb-srp-20-light');
  [...contents.values()].forEach((content, i) => setValues(content, 0, () => 1000 + 100 * i));
  const weights = weightsOf(contents);
  const { pot, stack } = contents.get(FLOPS[0]).spec.spot;
  const suitsOf = (flop) => new Set([flop[1], flop[3], flop[5]]).size;
  const having = (suits) => FLOPS.flatMap((flop, i) => (suitsOf(flop) === suits ? [i] : []));
  // One flop of two suits is read of its check alone: only its group has something to be off by.
  const [marked] = having(2);
  onlyAction(contents.get(FLOPS[marked]), 0, 0, 7000);
  const [root] = flopLines(contents.get(FLOPS[0]).spec.spot);
  const missed = off(...Array(root.actions.length - 1).fill(40));
  const { groups } = libraryReport('fs1-25', contents);
  for (const [key, suits] of [['rainbow', 3], ['two', 2]]) {
    const those = having(suits);
    const its = those.map((i) => weights[i]);
    const value = meanOf(those.map((i) => (i === marked ? 7 : 1 + i / 10)), its);
    const missing = those.includes(marked) ? (weights[marked] / its.reduce((sum, w) => sum + w, 0)) * missed : 0;
    const { ev } = groups.find((one) => one.by === 'suit' && one.key === key);
    near(ev[0].value, value, 1e-9, key); near(ev[1].value, pot - value, 1e-9, key);
    for (const { missing: gone, bound } of ev) { near(gone, missing, 1e-12, key); near(bound, missing * (pot + 2 * stack), 1e-10, key); }
  }
});

test('in a tournament the second player\'s value is of the decisions after the first action, by how often each is reached', () => {
  const contents = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [0.75, 0.25] : null));
  const [content] = contents.values();
  const { spot } = content.spec;
  const widths = valueWidths(spot);
  const lines = flopLines(spot);
  const [check, bet] = ['0', '1'].map((path) => lines.findIndex(at(path)));
  assert.deepEqual([lines[check].toCall, lines[bet].toCall > 0, lines[bet].actions.length >= 3], [0, true, true]);
  for (const one of contents.values()) { setValues(one, 0, () => 2000); setValues(one, check, () => 3000); setValues(one, bet, () => 1000); }
  const { ev } = libraryReport('fs1-25', contents).all;
  near(ev[0].value, 2, 1e-9);
  near(ev[1].value, 0.75 * 3 + 0.25 * 1, 1e-5);
  assert.deepEqual([ev[0].bound, ev[1].bound], [0, 0]);
  // One of the two read of a single action: what took another there may be wrong, by the second player's width, as often as it comes up.
  onlyAction(contents.get(FLOPS[0]), bet, 0, 0);
  const read = libraryReport('fs1-25', contents).rows[0].ev[1];
  near(read.value, 2.25, 1e-5);
  const missed = off(...Array(lines[bet].actions.length - 1).fill(40));
  near(read.missing, 0.25 * missed, 1e-5);
  near(read.bound, 0.25 * missed * widths[1], 1e-4);
  assert.equal(read.unread, 0);
  // After a check nobody has bet: a class without a value is read of the largest it has one for.
  for (const row of content.nodes[check][2]) { row[2] = null; row[4] = row[4].map((_, a) => (a === 0 ? 3000 : 2000)); }
  near(libraryReport('fs1-25', contents).rows[0].ev[1].value, 2.25, 1e-5);
  // Facing the bet, with two actions that have values, nothing is read: as often as it comes up, the value may be wrong.
  for (const row of content.nodes[bet][2]) { row[2] = null; row[4] = row[4].map((_, a) => (a < 2 ? 500 : null)); }
  const [first, second] = libraryReport('fs1-25', contents).rows[0].ev;
  near(first.value, 2, 1e-12);
  assert.equal(second.value, null);
  near(second.unread, 0.25, 1e-5); near(second.bound, second.missing * widths[1], 1e-9);
  // A decision that never comes up is not missed.
  const always = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [1, 0] : null));
  for (const one of always.values()) setValues(one, check, () => 3000);
  assert.deepEqual([libraryReport('fs1-25', always).all.ev[1].bound, libraryReport('fs1-25', always).all.ev[1].missing], [0, 0]);
  near(libraryReport('fs1-25', always).all.ev[1].value, 3, 1e-9);
  // One that comes up in less than a thousandth shows nothing: that much of the value may be wrong, and no more.
  for (const reach of [0.0005, 0.000001]) {
    const seldom = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [1 - reach, reach] : null));
    assert.equal(seldom.get(FLOPS[0]).nodes[bet][2].every(([, share]) => share === 0), true);
    for (const one of seldom.values()) setValues(one, check, () => 3000);
    const said = libraryReport('fs1-25', seldom).all.ev[1];
    near(said.value, 3, 1e-9); near(said.unread, reach, 1e-9); near(said.bound, reach * widths[1], 1e-7);
  }
  // And where no decision after the first action comes up at all, there is none.
  const once = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [0.999999, 0.000001] : null));
  for (const one of once.values()) lines.forEach((line, k) => { if (line.from === 0) one.nodes[k][0] = 0; });
  assert.deepEqual(libraryReport('fs1-25', once).rows[0].ev[1], { value: null, bound: widths[1], missing: 1, unread: 1 });
});

test('flops that look alike are counted by the same rule among themselves, and too few of them are not', () => {
  const contents = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [1 - i / 40, i / 40] : null));
  const weights = weightsOf(contents);
  const { groups } = libraryReport('fs1-25', contents);
  assert.deepEqual(groups.map(({ by, key }) => `${by} ${key}`), Object.entries(GROUP_KEYS).flatMap(([by, keys]) => keys.map((key) => `${by} ${key}`)));
  for (const by of Object.keys(GROUP_KEYS)) assert.equal(groups.filter((group) => group.by === by).reduce((sum, { flops }) => sum + flops, 0), 25, by);
  const suitsOf = (flop) => new Set([flop[1], flop[3], flop[5]]).size;
  for (const [key, suits] of [['rainbow', 3], ['two', 2], ['mono', 1]]) {
    const those = FLOPS.flatMap((flop, i) => (suitsOf(flop) === suits ? [i] : []));
    const group = groups.find((one) => one.by === 'suit' && one.key === key);
    assert.equal(group.flops, those.length);
    if (those.length < 3) assert.deepEqual(group, { by: 'suit', key, flops: those.length, few: true });
    else near(group.first.rate, meanOf(those.map((i) => i / 40), those.map((i) => weights[i])), 3e-6, key);
  }
  const few = groups.filter((group) => group.flops < 3);
  assert.ok(few.every((group) => Object.keys(group).sort().join() === 'by,few,flops,key'));
});

test('a decision reached in just a thousandth of the deals has a rate, and one a millionth below has none', () => {
  const at1000 = (reach) => libraryReport('fs1-25', contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [reach, 1 - reach] : at('0')(line) ? [0.6, 0.4] : null)));
  const [enough, less] = [at1000(0.001), at1000(0.000999)];
  for (const { checked } of [enough.all, ...enough.rows]) near(checked.rate, 0.4, 1e-9);
  assert.deepEqual([less.all, ...less.rows].filter(({ checked }) => checked.rate !== null), []);
  // Of the bets that were made so seldom, which size it was.
  const sizes = libraryReport('fs1-25', contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [0.999, 0.001] : null)));
  for (const { first } of [sizes.all, ...sizes.rows]) near(first.sizes[0].rate, 1, 1e-9);
});

test('what a report says of its own error is what was measured, and where it says nothing', () => {
  // Points of a hundred, the middle and the largest: all flops together, then those that look alike.
  // The value to the first player, in parts of a hundred of the pot: the larger of the two games.
  assert.deepEqual(Object.entries(SET_ERRORS).map(([id, { all, groups, value }]) => [id, all.usual, all.worst, groups.usual, groups.worst, value]),
    [['fs1-25', 3.2, 5.4, 2.8, 10.1, 0.28], ['fs1-49', 1.4, 3.5, 1.8, 6.3, 0.23], ['fs1-95', 0.7, 1.6, 1.3, 7, 0.18]]);
  const contents = contentsOf('btn-bb-3bp-20-light', () => null, 'fs1-95');
  for (const [set, usual] of [['fs1-25', 3.2], ['fs1-49', 1.4], ['fs1-95', 0.7]]) {
    const { set: of, errors, flops, accuracy } = libraryReport(set, contents);
    assert.deepEqual([of, errors, errors.all.usual, flops], [set, SET_ERRORS[set], usual, FLOP_SETS[set].length], `the errors of a report of ${set}`);
    near(accuracy.mean, 0.0028, 1e-12, `all of them solved as well, in ${set}`);
  }
  assert.deepEqual(REPORT_LIMITS, { reached: 0.001, bound: 0.03, group: 3 });
});

test('a flop is in the group its cards say: paired or not, its highest card, how many straights two cards more can make', () => {
  const RANKS = '23456789TJQKA';
  const straights = ['A2345', ...Array.from({ length: 9 }, (_, i) => RANKS.slice(i, i + 5))];
  const contents = contentsOf('btn-bb-srp-20-light', (i, line) => (line.path.length === 0 ? [1 - i / 100, i / 100] : null), 'fs1-95');
  const flops = FLOP_SETS['fs1-95'].map(([flop]) => flop);
  const weights = weightsOf(contents, 'fs1-95');
  const cardsOf = (flop) => [flop[0], flop[2], flop[4]];
  const says = {
    pair: (flop) => (new Set(cardsOf(flop)).size === 3 ? 'none' : 'paired'),
    high: (flop) => { const top = RANKS[Math.max(...cardsOf(flop).map((rank) => RANKS.indexOf(rank)))]; return 'AKQ'.includes(top) ? top : 'JT'.includes(top) ? 'JT' : 'low'; },
    straights: (flop) => { const can = straights.filter((run) => new Set(cardsOf(flop).filter((rank) => run.includes(rank))).size === 3).length; return ['none', 'some', 'some', 'many'][can]; },
  };
  const { groups } = libraryReport('fs1-95', contents);
  for (const [by, say] of Object.entries(says)) for (const key of GROUP_KEYS[by]) {
    const those = flops.flatMap((flop, i) => (say(flop) === key ? [i] : []));
    const group = groups.find((one) => one.by === by && one.key === key);
    assert.deepEqual([group.flops, those.length >= 3], [those.length, true], `${by} ${key}`);
    near(group.first.rate, meanOf(those.map((i) => i / 100), those.map((i) => weights[i])), 3e-6, `${by} ${key}`);
  }
});

test('a group of one or two flops is counted and not summed, in whichever set', () => {
  const few = Object.keys(SET_ERRORS).flatMap((set) => libraryReport(set, contentsOf('btn-bb-srp-20-light', () => null, set)).groups.map((group) => {
    assert.equal(group.few === true, group.flops < 3, `${set} ${group.by} ${group.key} ${group.flops}`);
    return group.few ? `${set} ${group.by} ${group.key} ${group.flops}` : null;
  })).filter(Boolean);
  assert.deepEqual(few, ['fs1-25 suit mono 1', 'fs1-25 straights many 1', 'fs1-49 straights many 2']);
});

test('how well the flops were solved is said with them', () => {
  const contents = contentsOf('btn-bb-3bp-20-light');
  [...contents.values()].forEach((content, i) => { content.end = i < 2 ? { iterations: 1000, gapShare: 5000 + i } : { iterations: 120, gapShare: 2000 }; });
  const { accuracy } = libraryReport('fs1-25', contents);
  assert.deepEqual([accuracy.most, accuracy.unconverged], [0.005001, 1]);
  near(accuracy.mean, (0.005 + 0.005001 + 23 * 0.002) / 25, 1e-12);
  // And how much of the whole each of them is.
  const weights = weightsOf(contents);
  const { rows } = libraryReport('fs1-25', contents);
  rows.forEach(({ flop, share, gapShare, iterations }, i) => {
    assert.equal(flop, FLOPS[i]);
    near(share, weights[i] / weights.reduce((sum, w) => sum + w, 0), 1e-12);
    assert.deepEqual([gapShare, iterations], i < 2 ? [(5000 + i) / 1e6, 1000] : [0.002, 120], flop);
  });
});

test('whatever the numbers of an item are, those of the report are finite', () => {
  const finite = (value) => (value !== null && typeof value === 'object' ? Object.values(value).every(finite) : typeof value !== 'number' || Number.isFinite(value));
  for (const [why, change] of [
    ['no share of a class', (row) => { row[1] = 0; }], ['no value', (row) => { row[2] = null; row[4] = row[4].map(() => null); }], ['the ends of the ranges', (row) => { row[2] = 1e9; row[4] = row[4].map(() => -1e9); }],
  ]) for (const id of ['btn-bb-srp-20-light', 'btn-bb-srp-20-light-icm']) {
    const contents = contentsOf(id, (i, line) => (i % 3 === 0 ? line.actions.map((_, a) => (a === 0 ? 1 : 0)) : null));
    for (const content of contents.values()) { for (const [, , classes] of content.nodes) classes.forEach(change); decodeItem(encodeItem(content), itemHash(content.spec)); }
    const report = libraryReport('fs1-25', contents);
    assert.ok(finite(report), why);
    if (why !== 'the ends of the ranges') assert.deepEqual([report.all.ev[0].value, report.all.ev[0].unread], [null, 1], why);
  }
});
