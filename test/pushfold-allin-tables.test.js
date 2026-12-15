// #413 PR-A: the committed two-way table and the pure reader of both tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  BOARDS_PER_MATCHUP, RELEASE, TRIPLE_CELLS, encodeAllin3, tripleAt, tripleIndex,
} from '../training/pushfold/allin-format.js';
import {
  disjointPairCount, disjointTripleCount, openAllin2, openAllin3,
} from '../training/pushfold/allin-tables.js';
import { HAND_CLASSES, cardInt, scoreCards } from '../shared/poker-eval.js';

const cls = (name) => HAND_CLASSES.indexOf(name);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const DATA = new URL('../training/data/', import.meta.url);
const pinned = (name) => fs.readFileSync(new URL(`${name}.sha256`, DATA), 'utf8').split(/\s+/)[0];
const bytes2 = fs.readFileSync(new URL('allin2-v1.bin', DATA));

test('the committed two-way table is the pinned build', () => {
  assert.equal(sha256(bytes2), pinned('allin2-v1'));
  assert.equal(bytes2.length, 32 + 14365 * 8);
  assert.match(pinned('allin3-v1'), /^[0-9a-f]{64}$/);
});

test('the reader refuses bytes that are not the pinned table', () => {
  assert.throws(() => openAllin2(bytes2, 'f'.repeat(64)), /SHA-256/);
  assert.throws(() => openAllin2(bytes2.subarray(0, 100), sha256(bytes2.subarray(0, 100))), /length/);
  const other = Buffer.from(bytes2);
  other[0] = 0x58;
  assert.throws(() => openAllin2(other, sha256(other)), /header/);
  assert.throws(() => openAllin3(bytes2, sha256(bytes2)), /header|length/);
});

test('every two-way cell adds up, and every deal is counted once', () => {
  const table = openAllin2(bytes2, pinned('allin2-v1'));
  let deals = 0;
  for (let a = 0; a < 169; a += 1) {
    for (let b = a; b < 169; b += 1) {
      const x = table.lookup(a, b);
      const y = table.lookup(b, a);
      assert.equal(x.combos, disjointPairCount(a, b));
      assert.equal(x.total, x.combos * BOARDS_PER_MATCHUP);
      assert.equal(x.win + x.tie + x.lose, x.total);
      assert.ok(x.win >= 0 && x.tie >= 0 && x.lose >= 0);
      assert.deepEqual([y.win, y.tie, y.lose], [x.lose, x.tie, x.win]);
      if (a === b) assert.equal(x.win, x.lose);
      deals += a === b ? x.total : 2 * x.total;
    }
  }
  assert.equal(deals, 1624350 * BOARDS_PER_MATCHUP);
});

test('AA against AKs matches a direct enumeration of every board', () => {
  // All twelve disjoint combo pairs are one suit pattern: AKs of one suit, AA of two of the other three.
  const aa = [cardInt('Ah'), cardInt('Ad')];
  const ak = [cardInt('As'), cardInt('Ks')];
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!aa.includes(card) && !ak.includes(card)) deck.push(card);
  const left = [...aa, 0, 0, 0, 0, 0];
  const right = [...ak, 0, 0, 0, 0, 0];
  let win = 0;
  let tie = 0;
  for (let p = 0; p < 48; p += 1) for (let q = p + 1; q < 48; q += 1) for (let r = q + 1; r < 48; r += 1) {
    for (let s = r + 1; s < 48; s += 1) for (let t = s + 1; t < 48; t += 1) {
      for (const hand of [left, right]) {
        hand[2] = deck[p]; hand[3] = deck[q]; hand[4] = deck[r]; hand[5] = deck[s]; hand[6] = deck[t];
      }
      const difference = scoreCards(left) - scoreCards(right);
      if (difference > 0) win += 1; else if (difference === 0) tie += 1;
    }
  }
  assert.deepEqual([win * 12, tie * 12], [17924040, 258036]);
  const cell = openAllin2(bytes2, pinned('allin2-v1')).lookup(cls('AA'), cls('AKs'));
  assert.deepEqual([cell.combos, cell.win, cell.tie], [12, win * 12, tie * 12]);
});

test('dealable triples: counts add up to every ordered deal of three hands', () => {
  let ordered = 0;
  let impossible = 0;
  let impossibleOrdered = 0;
  for (let at = 0; at < TRIPLE_CELLS; at += 1) {
    const [i, j, k] = tripleAt(at);
    const arrangements = i === k ? 1 : i === j || j === k ? 3 : 6;
    const count = disjointTripleCount(i, j, k);
    ordered += arrangements * count;
    if (count === 0) { impossible += 1; impossibleOrdered += arrangements; }
  }
  assert.equal(ordered, 1326 * 1225 * 1128);
  assert.equal(impossible, 325);
  assert.equal(impossibleOrdered, 949);
  assert.equal(disjointTripleCount(cls('AA'), cls('AA'), cls('AA')), 0);
  assert.equal(disjointTripleCount(cls('AA'), cls('AA'), cls('KK')), 36);
});

// A synthetic three-way file: all zeros except the cells a test sets.
const AKO = cls('AKo');
const CELLS = {
  [tripleIndex(AKO, AKO, AKO)]: [9582, 0, 0, 77, 30, 27, 0, 60, 42, 72, 33, 40],
  // AA/AA/KK with shares that differ from deal to deal.
  [tripleIndex(cls('AA'), cls('AA'), cls('KK'))]: [0, 0, 0, 7000, 1000, 0, 0, 0, 0, 0, 0, 1500],
  // A damaged record: more deals than were sampled.
  [tripleIndex(cls('AKs'), cls('AKs'), cls('AKs'))]: [10000, 1],
  // Everything in the thirteenth (implicit) ordering: the stored record is all zeros.
  [tripleIndex(cls('72o'), cls('72o'), cls('72o'))]: [],
};
const counts = new Float64Array(TRIPLE_CELLS * 13);
for (const [cell, values] of Object.entries(CELLS)) values.forEach((n, o) => { counts[Number(cell) * 13 + o] = n; });
const bytes3 = encodeAllin3(counts, { samples: RELEASE.samples });
const table3 = openAllin3(bytes3, sha256(bytes3));

test('a constant share has exactly no standard error, and equal classes get equal equity', () => {
  const cell = table3.lookup(AKO, AKO, AKO);
  assert.equal(cell.possible, true);
  assert.equal(cell.samples, RELEASE.samples);
  assert.ok(Math.abs(cell.prob.reduce((sum, p) => sum + p, 0) - 1) < 1e-12);
  assert.deepEqual(cell.se, [0, 0, 0]);
  assert.equal(cell.equity[0], cell.equity[1]);
  assert.equal(cell.equity[1], cell.equity[2]);
  assert.ok(Math.abs(cell.equity[0] - 1 / 3) < 1e-12);
});

test('the standard error of a repeated pair follows the symmetrised share', () => {
  const cell = table3.lookup(cls('AA'), cls('AA'), cls('KK'));
  // Orderings 3 (011), 4 (012), 11 (201) and 12 (210); the two AA seats are averaged per deal.
  const tally = [[7000, [1, 0, 0]], [1000, [1, 0, 0]], [1500, [0, 1, 0]], [500, [0, 0, 1]]];
  let first = 0;
  let second = 0;
  for (const [n, [x, y]] of tally) {
    const share = (x + y) / 2;
    first += n * share;
    second += n * share * share;
  }
  const mean = first / 10000;
  const se = Math.sqrt((second / 10000 - mean * mean) / 10000);
  assert.ok(Math.abs(cell.equity[0] - mean) < 1e-12);
  assert.equal(cell.equity[0], cell.equity[1]);
  assert.ok(Math.abs(cell.se[0] - se) < 1e-12);
  assert.ok(cell.se[0] > 0 && cell.se[0] <= 0.005);
});

test('asking in another seat order relabels the same answer, bit for bit', () => {
  const [a, k] = [cls('AA'), cls('KK')];
  const base = table3.lookup(a, a, k);
  const moved = table3.lookup(k, a, a);
  assert.equal(base.prob.length, 13);
  assert.ok(base.equity[0] > base.equity[2]); // the seats are not interchangeable here
  assert.deepEqual([moved.equity[1], moved.equity[2], moved.equity[0]], [base.equity[0], base.equity[1], base.equity[2]]);
  assert.deepEqual([moved.se[1], moved.se[2], moved.se[0]], [base.se[0], base.se[1], base.se[2]]);
  const ranks = ['000', '001', '010', '011', '012', '021', '100', '101', '102', '110', '120', '201', '210'];
  ranks.forEach((r, o) => {
    const relabelled = ranks.indexOf(`${r[2]}${r[0]}${r[1]}`);
    assert.equal(moved.prob[relabelled], base.prob[o], `ordering ${r}`);
  });
});

test('a record that counts more deals than the samples is refused', () => {
  const c = cls('AKs');
  assert.throws(() => table3.lookup(c, c, c), /more than the samples/);
});

test('an implicit-only cell is not an impossible one', () => {
  const c = cls('72o');
  const cell = table3.lookup(c, c, c);
  assert.equal(cell.possible, true);
  assert.ok(Math.abs(cell.prob.reduce((sum, p) => sum + p, 0) - 1) < 1e-12);
  const none = table3.lookup(cls('AA'), cls('AA'), cls('AA'));
  assert.equal(none.possible, false);
  assert.equal(none.combos, 0);
});
