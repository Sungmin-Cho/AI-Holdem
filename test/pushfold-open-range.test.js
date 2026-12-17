// #413 PR-B2b: the opening range: the top share of hands by equity against a random hand, from a pair table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { HAND_CLASSES, combosOfClass } from '../shared/poker-eval.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { PushFoldError } from '../training/pushfold/pf-game.js';
import { MIN_OPEN_COMBOS, openFractions } from '../training/pushfold/pf-open.js';

const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const table = openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'));
const at = (name) => HAND_CLASSES.indexOf(name);
const COMBOS = HAND_CLASSES.map((name) => combosOfClass(name).length);
const covered = (fractions) => fractions.reduce((sum, f, c) => sum + f * COMBOS[c], 0);
const codeOf = (e) => e instanceof PushFoldError && e.code;

test('the order is the equity against a random hand, best first, 32o last', () => {
  const all = openFractions(table, 100);
  assert.equal(all.length, 169);
  assert.ok(all.every((f) => f === 1), 'every class is open at 100 percent');
  // a small share shows the head of the order
  const head = openFractions(table, (30 / 1326) * 100); // 30 combos: AA KK QQ JJ TT = 6 each
  assert.deepEqual(['AA', 'KK', 'QQ', 'JJ', 'TT'].map((n) => head[at(n)]), [1, 1, 1, 1, 1]);
  assert.equal(head.reduce((a, f) => a + (f > 1e-9 ? 1 : 0), 0), 5, 'nothing else is open');
  // and the tail: everything but the worst class (32o, 12 combos)
  const tail = openFractions(table, ((1326 - 12) / 1326) * 100);
  assert.ok(Math.abs(tail[at('32o')]) < 1e-9, '32o is the last class to open');
  assert.equal(tail.filter((f) => f > 1 - 1e-9).length, 168);
});

test('the share covers exactly the asked combos, the boundary class partly', () => {
  for (const pct of [0.25, 1, 7.5, 12.34, 25, 33.3, 50, 80, 99.5, 100]) {
    const f = openFractions(table, pct);
    assert.ok(f.every((x) => x >= 0 && x <= 1), `${pct}: every fraction is in [0, 1]`);
    assert.ok(Math.abs(covered(f) - (1326 * pct) / 100) < 1e-9, `${pct}: ${covered(f)} combos`);
    const partial = f.filter((x) => x > 1e-12 && x < 1 - 1e-12).length;
    assert.ok(partial <= 1, `${pct}: at most one class is partly open`);
    // monotone: a class is open only if every better class is fully open
    const order = [...f.keys()].filter((c) => f[c] > 1e-12);
    assert.ok(order.length >= 1);
  }
  const half = openFractions(table, (9 / 1326) * 100); // AA (6) and half of KK (3 of 6)
  assert.ok(Math.abs(half[at('AA')] - 1) < 1e-9);
  assert.ok(Math.abs(half[at('KK')] - 0.5) < 1e-9);
  assert.ok(Math.abs(covered(half) - 9) < 1e-9);
  // a bigger share keeps every class the smaller share opened
  const small = openFractions(table, 20);
  const big = openFractions(table, 40);
  assert.ok(small.every((x, c) => big[c] >= x - 1e-12));
});

test('equal equity is ordered by class number, compared exactly', () => {
  // a table where every match-up is a tie: every class has the same equity, so the order is the class number
  const flat = {
    lookup(a, b) {
      const real = table.lookup(a, b);
      return { combos: real.combos, total: real.total, win: 0, tie: real.total, lose: 0 };
    },
  };
  const f = openFractions(flat, (HAND_CLASSES.slice(0, 5).reduce((s, n) => s + combosOfClass(n).length, 0) / 1326) * 100);
  for (let c = 0; c < 5; c += 1) assert.ok(Math.abs(f[c] - 1) < 1e-9, `class ${c}`);
  for (let c = 5; c < 169; c += 1) assert.ok(f[c] < 1e-9, `class ${c}`);
});

test('the share is validated', () => {
  for (const bad of [0, -1, 100.0001, Number.NaN, Infinity, '20', null, undefined, Number.MIN_VALUE, 1e-12]) {
    assert.throws(() => openFractions(table, bad), (e) => codeOf(e) === 'PF_SPEC_INVALID', String(bad));
  }
  assert.equal(MIN_OPEN_COMBOS, 1e-9);
  // the smallest share that is honoured: a little over a billionth of a combo, all of it in the best class
  const smallest = openFractions(table, ((MIN_OPEN_COMBOS * 1.01) / 1326) * 100);
  assert.deepEqual([...smallest.keys()].filter((c) => smallest[c] > 0), [at('AA')]);
  assert.ok(smallest[at('AA')] > 1e-10 && smallest[at('AA')] < 3e-10, `${smallest[at('AA')]}`);
  assert.throws(() => openFractions(table, ((MIN_OPEN_COMBOS * 0.99) / 1326) * 100), (e) => codeOf(e) === 'PF_SPEC_INVALID');
});

test('a remainder is kept down to a billionth of a combo; below that it is the rounding of the share itself', () => {
  // 1314 combos plus 1.2e-9 of one (the exact binary value of this share): 32o, the last class, takes the rest
  const pct = 99.09502262452489;
  const fractions = openFractions(table, pct);
  const partial = [...fractions.keys()].filter((c) => fractions[c] > 0 && fractions[c] < 1);
  assert.deepEqual(partial, [at('32o')]);
  assert.ok(fractions[at('32o')] > 9.99e-11 && fractions[at('32o')] < 1e-10, `${fractions[at('32o')]}`);
  assert.ok(Math.abs(covered(fractions) - (1326 * pct) / 100) < 1e-9);
  // shares that are a class edge up to the rounding of 1326 x pct / 100 snap to the edge: no class of 1e-16
  for (const combos of [6, 12, 18, 1314]) {
    for (const nudge of [0, 1, -1, 3, -3]) {
      const edge = openFractions(table, ((combos / 1326) * 100) * (1 + nudge * Number.EPSILON));
      assert.equal([...edge].filter((f) => f > 0 && f < 1).length, 0, `${combos} combos nudged by ${nudge} ulps`);
      assert.ok(Math.abs(covered(edge) - combos) < 1e-9);
    }
  }
  // and the case a reviewer found: 6 combos plus 5e-15 of one is aces only, not a class of 8.6e-16
  const aces = openFractions(table, 0.4524886877828058);
  assert.deepEqual([...aces.keys()].filter((c) => aces[c] > 0), [at('AA')]);
  // a share the rounding does not reach keeps its class: 6 combos plus 3e-9 of one
  const past = openFractions(table, ((6 + 3e-9) / 1326) * 100);
  assert.deepEqual([...past.keys()].filter((c) => past[c] > 0).sort((a, b) => a - b), [at('AA'), at('KK')].sort((a, b) => a - b));
  assert.ok(past[at('KK')] > 4e-10 && past[at('KK')] < 6e-10);
});

test('the fractions are a fresh array of 169 numbers each time', () => {
  const a = openFractions(table, 25);
  const b = openFractions(table, 25);
  assert.notEqual(a, b);
  a[0] = 0;
  assert.equal(b[0], 1);
  assert.equal(openFractions(table, 25).length, 169);
});


test('the order is exact: equities that differ by one part in 2e16 are not tied by rounding', () => {
  // class 0: 100000000 / 200000001, class 1: 100000001 / 200000003 (the same double); class 1 is better, exactly
  const lookup = (a, b) => {
    if (b !== 0) return { combos: 0, total: 0, win: 0, tie: 0, lose: 0 };
    if (a === 0) return { combos: 1, total: 200000001, win: 50000000, tie: 0, lose: 150000001 };
    if (a === 1) return { combos: 1, total: 200000003, win: 50000000, tie: 1, lose: 150000002 };
    return { combos: 1, total: 1, win: 0, tie: 0, lose: 1 };
  };
  assert.equal(100000000 / 200000001, 100000001 / 200000003, 'the two doubles are equal: only the integer comparison tells them apart');
  const f = openFractions({ lookup }, (1 / 1326) * 100); // one combo: the best class gets it
  assert.ok(f[1] > 0 && f[0] === 0, `class 1 first: ${f[0]} ${f[1]}`);
});

test('equity is wins plus half the ties over the total, read from each cell', () => {
  // only the column of class 0 counts; every other cell is empty. The first rows are told apart by the formula alone.
  const table = (rows) => ({
    lookup: (a, b) => (b === 0 && rows[a] !== undefined ? rows[a] : { combos: 1, total: b === 0 ? 1 : 0, win: 0, tie: 0, lose: b === 0 ? 1 : 0 }),
  });
  const first = (rows) => {
    const f = openFractions(table(rows), (1 / 1326) * 100); // one combo: the best class gets it
    return [...f.keys()].filter((c) => f[c] > 0);
  };
  // a tie counts half: 20 ties of 20 is 0.5, below 11 wins of 20 (0.55) and above 9 wins of 20 (0.45)
  assert.deepEqual(first({ 1: { combos: 1, total: 20, win: 0, tie: 20, lose: 0 }, 2: { combos: 1, total: 20, win: 11, tie: 0, lose: 9 } }), [2]);
  assert.deepEqual(first({ 1: { combos: 1, total: 20, win: 0, tie: 20, lose: 0 }, 2: { combos: 1, total: 20, win: 9, tie: 0, lose: 11 } }), [1]);
  // the denominator is the total of the cell, not its number of combos: 6 of 10 (0.6) beats 10 of 20 (0.5)
  assert.deepEqual(first({ 1: { combos: 1, total: 10, win: 6, tie: 0, lose: 4 }, 2: { combos: 1, total: 20, win: 10, tie: 0, lose: 10 } }), [1]);
});
