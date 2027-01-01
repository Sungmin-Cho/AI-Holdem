// The report over a solved set of flops (#577): every number held to what its definition gives, counted here another way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt } from '../shared/poker-eval.js';
import { labChart } from '../tools/drill-cli.js';
import { rangeHands } from '../training/solver/ranges.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { configOf, configSpot } from '../training/solver/library/grid.js';
import { decodeItem, encodeItem, flopLines, itemHash, itemSpec } from '../training/solver/library/item.js';
import { GROUP_KEYS, REPORT_LIMITS, SET_ERRORS, libraryReport, nodeValue, wholeSet } from '../training/solver/library/report.js';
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

test('the value of a decision: what each hand gets with its own mix, or the one action everybody has a value for, or none', () => {
  const row = (cls, share, value, ev) => [cls, share, value, ev.map(() => 5000), ev];
  assert.deepEqual(nodeValue([1e6, [5000, 5000], [row(0, 250_000, 4000, [1, 1]), row(1, 750_000, 2000, [1, 1])]]), { how: 'mixed', value: 2500 });
  // (Shares need not add up to a million: they are rounded one by one.)
  assert.deepEqual(nodeValue([1e6, [5000, 5000], [row(0, 100, 4000, [1, 1]), row(1, 300, 2000, [1, 1])]]), { how: 'mixed', value: 2500 });
  // (Nothing won and nothing lost is a value.)
  assert.deepEqual(nodeValue([1e6, [5000, 5000], [row(0, 500_000, 0, [1, 1]), row(1, 500_000, 2000, [1, 1])]]), { how: 'mixed', value: 1000 });
  // The bet has no value, so that no hand that ever bets has one of its own: every hand's value of a check then.
  assert.deepEqual(nodeValue([1e6, [9960, 40], [row(0, 250_000, null, [3000, null]), row(1, 750_000, 1000, [1000, null])]]), { how: 'one', action: 0, value: 1500 });
  assert.deepEqual(nodeValue([1e6, [40, 9960], [row(0, 500_000, null, [null, 3000]), row(1, 500_000, null, [null, 1000])]]), { how: 'one', action: 1, value: 2000 });
  // (Each class is looked at, not the first of them.)
  assert.deepEqual(nodeValue([1e6, [9960, 40], [row(0, 250_000, 3000, [3000, null]), row(1, 750_000, null, [1000, null])]]), { how: 'one', action: 0, value: 1500 });
  for (const [why, classes] of [
    ['an action that the first class has no value for has one for another', [row(0, 500_000, null, [3000, null]), row(1, 500_000, null, [1000, 2000])]],
    ['two actions have values', [row(0, 500_000, null, [3000, 2000, null]), row(1, 500_000, 100, [1000, 100, null])]],
    ['the only action that has one lacks it for a class', [row(0, 500_000, null, [3000, null]), row(1, 500_000, null, [null, null])]],
    ['and when that is the first of them', [row(0, 500_000, null, [null, null]), row(1, 500_000, null, [3000, null])]],
    ['one has a value for all, another for some', [row(0, 500_000, null, [3000, 2000]), row(1, 500_000, null, [1000, null])]],
    ['none has any', [row(0, 500_000, null, [null, null])]],
    ['nobody is there', [row(0, 0, 100, [100, 100])]],
    ['no class', []],
  ]) assert.equal(nodeValue([1e6, null, classes]), null, why);
});

/** Gives a decision of a content the values `value(i)` for its classes, or takes the values of all but one action from it. */
const setValues = (content, k, value) => { for (const [i, row] of content.nodes[k][2].entries()) row[2] = value(i); };
const onlyAction = (content, k, action, ev) => { for (const row of content.nodes[k][2]) { row[2] = null; row[4] = row[4].map((_, a) => (a === action ? ev : null)); } };

test('what the flops are worth together, with the weight that has no value said, and nothing said when that is a tenth or more', () => {
  const contents = contentsOf('btn-bb-srp-20-light');
  [...contents.values()].forEach((content, i) => setValues(content, 0, () => 1000 + 100 * i));
  const weights = weightsOf(contents);
  const whole = weights.reduce((sum, w) => sum + w, 0);
  const { pot } = contents.get(FLOPS[0]).spec.spot;
  const [oop, ip] = libraryReport('fs1-25', contents).all.ev;
  near(oop.value, meanOf(FLOPS.map((_, i) => 1 + i / 10), weights), 1e-9);
  near(ip.value, pot - oop.value, 1e-9, 'the rest of the pot');
  assert.deepEqual([oop.mixed, oop.one, oop.none, ip.mixed], [1, 0, 0, 1]);
  // One flop read of its check alone, one with no value.
  onlyAction(contents.get(FLOPS[0]), 0, 0, 7000);
  for (const row of contents.get(FLOPS[1]).nodes[0][2]) { row[2] = null; row[4] = row[4].map(() => null); }
  const { all, rows } = libraryReport('fs1-25', contents);
  near(all.ev[0].one, weights[0] / whole, 1e-12); near(all.ev[0].none, weights[1] / whole, 1e-12);
  near(all.ev[0].value, meanOf(FLOPS.slice(1).map((_, i) => (i === 0 ? 7 : 1 + (i + 1) / 10)), weights.filter((_, i) => i !== 1)), 1e-9);
  assert.deepEqual([rows[0].ev[0], rows[0].ev[1], rows[1].ev[0]], [{ value: 7, mixed: 0, one: 1, none: 0 }, { value: pot - 7, mixed: 0, one: 1, none: 0 }, { value: null, mixed: 0, one: 0, none: 1 }]);
  assert.deepEqual(rows[2].ev.map(({ mixed, one, none }) => [mixed, one, none]), [[1, 0, 0], [1, 0, 0]], 'a flop by itself is all there is of it');
  // More of them without: no sum, but how much is missing is still said.
  let without = weights[1] / whole;
  for (let i = 2; without <= 1 - REPORT_LIMITS.valued; i += 1) { for (const row of contents.get(FLOPS[i]).nodes[0][2]) { row[2] = null; row[4] = row[4].map(() => null); } without += weights[i] / whole; }
  const less = libraryReport('fs1-25', contents).all.ev;
  assert.deepEqual([less[0].value, less[1].value], [null, null]);
  near(less[0].none, without, 1e-12);
  // What the first player does not get is of the pot there is.
  for (const [id, size] of [['btn-bb-3bp-20-light', 17.5], ['sb-bb-srp-20-light', 5]]) {
    const others = contentsOf(id);
    for (const content of others.values()) setValues(content, 0, () => 3000);
    near(libraryReport('fs1-25', others).all.ev[1].value, size - 3, 1e-9, id);
  }
});

test('in a tournament the second player\'s value is of the decisions after the first action, by how often each is reached', () => {
  const contents = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [0.75, 0.25] : null));
  const [content] = contents.values();
  const lines = flopLines(content.spec.spot);
  const [check, bet] = ['0', '1'].map((path) => lines.findIndex(at(path)));
  for (const one of contents.values()) { setValues(one, 0, () => 2000); setValues(one, check, () => 3000); setValues(one, bet, () => 1000); }
  const { ev } = libraryReport('fs1-25', contents).all;
  near(ev[0].value, 2, 1e-9);
  near(ev[1].value, 0.75 * 3 + 0.25 * 1, 1e-5);
  assert.deepEqual([ev[0].mixed, ev[1].mixed], [1, 1]);
  // One of the two read of a single action: so is the whole. One without a value: none, whatever the first player's is.
  onlyAction(content, bet, 0, 0);
  assert.deepEqual(libraryReport('fs1-25', contents).rows[0].ev[1], { value: 2.25, mixed: 0, one: 1, none: 0 });
  // (Whichever of the two it is: here the other one, on the second flop.)
  onlyAction(contents.get(FLOPS[1]), check, 0, 3000);
  setValues(contents.get(FLOPS[1]), bet, () => 0);
  const both = libraryReport('fs1-25', contents);
  assert.deepEqual(both.rows[1].ev[1], { value: 2.25, mixed: 0, one: 1, none: 0 });
  const weights = weightsOf(contents);
  near(both.all.ev[1].one, (weights[0] + weights[1]) / weights.reduce((sum, w) => sum + w, 0), 1e-12);
  for (const row of content.nodes[bet][2]) row[4] = row[4].map(() => null);
  const [row] = libraryReport('fs1-25', contents).rows;
  assert.deepEqual([row.ev[0].value, row.ev[1]], [2, { value: null, mixed: 0, one: 0, none: 1 }]);
  // A decision that never comes up is not missed.
  const always = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [1, 0] : null));
  for (const one of always.values()) setValues(one, check, () => 3000);
  near(libraryReport('fs1-25', always).all.ev[1].value, 3, 1e-9);
  // One that comes up in less than a thousandth shows nothing, and is missed.
  const seldom = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [0.9995, 0.0005] : null));
  assert.equal(libraryReport('fs1-25', seldom).all.ev[1].value, null);
  // So is one that comes up once in a million.
  const once = contentsOf('btn-bb-srp-20-light-icm', (i, line) => (line.path.length === 0 ? [0.999999, 0.000001] : null));
  assert.equal(once.get(FLOPS[0]).nodes[bet][0], 1);
  for (const one of once.values()) setValues(one, check, () => 3000);
  assert.equal(libraryReport('fs1-25', once).all.ev[1].value, null);
  // And where no decision after the first action comes up at all, there is none.
  for (const one of once.values()) lines.forEach((line, k) => { if (line.from === 0) one.nodes[k][0] = 0; });
  assert.deepEqual(libraryReport('fs1-25', once).rows[0].ev[1], { value: null, mixed: 0, one: 0, none: 1 });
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
  assert.deepEqual(REPORT_LIMITS, { reached: 0.001, valued: 0.9, group: 3 });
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
    if (why !== 'the ends of the ranges') assert.deepEqual([report.all.ev[0].value, report.all.ev[0].none], [null, 1], why);
  }
});
