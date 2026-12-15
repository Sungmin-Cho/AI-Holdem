// #413 PR-A: the committed two-way table and the pure reader of both tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  BOARDS_PER_MATCHUP, RELEASE, TRIPLE_CELLS, WEAK_ORDERINGS, encodeAllin3, tripleAt, tripleIndex,
} from '../training/pushfold/allin-format.js';
import {
  disjointPairCount, disjointTripleCount, openAllin2, openAllin3,
} from '../training/pushfold/allin-tables.js';
import { HAND_CLASSES, cardInt, combosOfClass, scoreCards } from '../shared/poker-eval.js';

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

test('the reader takes bytes it can copy, and only those', () => {
  assert.throws(() => openAllin2(bytes2.buffer.slice(bytes2.byteOffset, bytes2.byteOffset + bytes2.byteLength), pinned('allin2-v1')), /Uint8Array/);
  const offset = new Uint8Array(bytes2.length + 5);
  offset.set(bytes2, 5);
  assert.equal(openAllin2(offset.subarray(5), pinned('allin2-v1')).lookup(cls('AA'), cls('AA')).combos, 6);
});

test('the reader works on its own copy of the bytes', () => {
  const copy = Buffer.from(bytes2);
  const table = openAllin2(copy, pinned('allin2-v1'));
  const before = table.lookup(cls('AA'), cls('AKs'));
  copy[40] ^= 1; // the caller changes its buffer after the check
  assert.deepEqual(table.lookup(cls('AA'), cls('AKs')), before);
});

// ---- a synthetic three-way file, with expectations worked out by hand ------

const N = RELEASE.samples;
const ORDER = WEAK_ORDERINGS.map((ranks) => ranks.join(''));
const ordering = (...ranks) => ORDER.indexOf(ranks.join(''));
const counts = new Float64Array(TRIPLE_CELLS * 13);
// Sets a cell from `{ '012': n, ... }` over the thirteen orderings of the *sorted* classes; the counts must add up to N.
function setCell(classes, byOrdering) {
  const sorted = [...classes].sort((a, b) => a - b);
  const cell = tripleIndex(...sorted);
  let sum = 0;
  for (const [key, n] of Object.entries(byOrdering)) { counts[cell * 13 + ORDER.indexOf(key)] = n; sum += n; }
  assert.equal(sum, N, 'fixture counts must add up');
  return sorted;
}
const AKO = cls('AKo');
setCell([AKO, AKO, AKO], { '000': 9582, '011': 77, '012': 30, '021': 27, 101: 60, 102: 42, 110: 72, 120: 33, 201: 40, 210: 37 });
// AA/AA/KK: the two aces are interchangeable.
setCell([cls('AA'), cls('AA'), cls('KK')], { '011': 7000, '012': 1000, 201: 1500, 210: 500 });
// AA/KK/KK: the two kings are the last two sorted classes.
setCell([cls('AA'), cls('KK'), cls('KK')], { '012': 4000, '021': 1000, '100': 1500, 120: 2000, 210: 1500 });
// Three different classes (all six orders of asking are checked below).
const DISTINCT = [cls('AA'), cls('KK'), cls('QQ')];
const DISTINCT_COUNTS = { '012': 3000, 120: 1000, '000': 1000, '011': 500, '100': 2000, '021': 1500, 210: 1000 };
setCell(DISTINCT, DISTINCT_COUNTS);
// A share that is 1 half the time and 0 the other half: the largest standard error, exactly 0.005.
const EXTREME = [cls('AA'), cls('KK'), cls('22')];
setCell(EXTREME, { '012': 5000, 120: 5000 });
// Everything in the thirteenth (implicit) ordering: the stored record is all zeros.
const SEVEN_TWO = cls('72o');
setCell([SEVEN_TWO, SEVEN_TWO, SEVEN_TWO], { 210: N });
const bytes3 = encodeAllin3(counts, { samples: N });
const table3 = openAllin3(bytes3, sha256(bytes3));

// The share of the pot of each sorted slot in an ordering (a tie splits it equally).
const shareOf = (key) => {
  const ranks = [...key].map(Number);
  const winners = ranks.filter((rank) => rank === 0).length;
  return ranks.map((rank) => (rank === 0 ? 1 / winners : 0));
};
const mean = (values, weights) => values.reduce((sum, v, n) => sum + v * weights[n], 0) / N;
function expectedSeat(byOrdering, slot) {
  const keys = Object.keys(byOrdering);
  const weights = keys.map((key) => byOrdering[key]);
  const shares = keys.map((key) => shareOf(key)[slot]);
  const m = mean(shares, weights);
  return { equity: m, se: Math.sqrt((mean(shares.map((s) => s * s), weights) - m * m) / N) };
}
const permutationsOf = (list) => (list.length < 2 ? [list] : list.flatMap((x, n) => permutationsOf([...list.slice(0, n), ...list.slice(n + 1)]).map((rest) => [x, ...rest])));
const close = (a, b, message) => assert.ok(Math.abs(a - b) < 1e-12, `${message}: ${a} vs ${b}`);

function bruteForceDeals(classes) {
  let deals = 0;
  for (const x of combosOfClass(HAND_CLASSES[classes[0]])) {
    for (const y of combosOfClass(HAND_CLASSES[classes[1]])) {
      for (const z of combosOfClass(HAND_CLASSES[classes[2]])) if (new Set([...x, ...y, ...z]).size === 6) deals += 1;
    }
  }
  return deals;
}

test('three different classes: every probability, equity and error, asked in all six orders', () => {
  const sorted = [...DISTINCT].sort((a, b) => a - b);
  const keys = Object.keys(DISTINCT_COUNTS);
  assert.equal(disjointTripleCount(...sorted), bruteForceDeals(sorted));
  for (const slots of permutationsOf([0, 1, 2])) {
    // Seat n of the question holds sorted class slots[n].
    const cell = table3.lookup(...slots.map((slot) => sorted[slot]));
    assert.equal(cell.possible, true);
    assert.equal(cell.prob.length, 13);
    assert.equal(cell.combos, bruteForceDeals(sorted));
    for (const key of ORDER) {
      const ranks = [...key].map(Number);
      const asked = ordering(...slots.map((slot) => ranks[slot]));
      close(cell.prob[asked], (DISTINCT_COUNTS[key] ?? 0) / N, `ordering ${key} asked as ${slots}`);
    }
    slots.forEach((slot, seat) => {
      const want = expectedSeat(DISTINCT_COUNTS, slot);
      close(cell.equity[seat], want.equity, `equity of seat ${seat}`);
      close(cell.se[seat], want.se, `error of seat ${seat}`);
    });
    close(cell.equity.reduce((sum, e) => sum + e, 0), 1, 'the pot is shared out');
  }
  assert.ok(keys.length > 0);
});

test('the two aces of AA/AA/KK are one class: their probabilities are averaged, not left alone', () => {
  const cell = table3.lookup(cls('AA'), cls('AA'), cls('KK'));
  assert.equal(cell.prob.length, 13);
  const want = { '011': 0.35, 101: 0.35, '012': 0.05, 102: 0.05, 201: 0.075, '021': 0.075, 210: 0.025, 120: 0.025 };
  for (const key of ORDER) close(cell.prob[ORDER.indexOf(key)], want[key] ?? 0, `ordering ${key}`);
  // An ace wins in 011, 012 and 201 (one or the other); a king in 210. The aces share each deal's ace result.
  const share = [0.5 * 9500 / N, 0.5 * 9500 / N, 500 / N];
  cell.equity.forEach((e, seat) => close(e, share[seat], `equity of seat ${seat}`));
  const m = 0.5 * 9500 / N;
  close(cell.se[0], Math.sqrt(((0.25 * 9500) / N - m * m) / N), 'error of the aces');
  assert.equal(cell.se[0], cell.se[1]);
});

test('the two kings of AA/KK/KK sit in the last sorted slots and are averaged too', () => {
  for (const asked of [[cls('AA'), cls('KK'), cls('KK')], [cls('KK'), cls('AA'), cls('KK')], [cls('KK'), cls('KK'), cls('AA')]]) {
    const cell = table3.lookup(...asked);
    assert.equal(cell.prob.length, 13);
    const aceSeat = asked.indexOf(cls('AA'));
    const kingSeats = [0, 1, 2].filter((seat) => seat !== aceSeat);
    const want = { '012': 0.25, '021': 0.25, '100': 0.15, 120: 0.1, 102: 0.1, 210: 0.075, 201: 0.075 };
    for (const key of ORDER) {
      const ranks = [...key].map(Number); // ranks of the sorted slots (ace, king, king)
      const seatRanks = [0, 0, 0];
      seatRanks[aceSeat] = ranks[0];
      seatRanks[kingSeats[0]] = ranks[1];
      seatRanks[kingSeats[1]] = ranks[2];
      close(cell.prob[ordering(...seatRanks)], want[key] ?? 0, `ordering ${key} asked ${asked}`);
    }
    close(cell.equity[aceSeat], 0.5, 'the ace');
    kingSeats.forEach((seat) => { close(cell.equity[seat], 0.25, 'a king'); close(cell.se[seat], 0.0025, 'error of a king'); });
  }
});

test('the largest standard error, a share of 1 or 0 equally often, is exactly the bound', () => {
  const cell = table3.lookup(...EXTREME);
  assert.equal(cell.se[0], 0.005);
  for (const se of cell.se) assert.ok(se <= 0.005);
});

test('a constant share has exactly no standard error, and equal classes get equal equity', () => {
  const cell = table3.lookup(AKO, AKO, AKO);
  assert.equal(cell.possible, true);
  assert.equal(cell.samples, RELEASE.samples);
  assert.ok(Math.abs(cell.prob.reduce((sum, p) => sum + p, 0) - 1) < 1e-12);
  assert.deepEqual(cell.se, [0, 0, 0]);
  assert.deepEqual(table3.lookup(SEVEN_TWO, SEVEN_TWO, SEVEN_TWO).se, [0, 0, 0]);
  assert.equal(cell.equity[0], cell.equity[1]);
  assert.equal(cell.equity[1], cell.equity[2]);
  close(cell.equity[0], 1 / 3, 'three equal classes share the pot');
});

test('a record that counts more deals than the samples is refused', () => {
  const damaged = Uint8Array.from(bytes3);
  const cell = tripleIndex(cls('AKs'), cls('AKs'), cls('AKs'));
  const view = new DataView(damaged.buffer);
  view.setUint16(32 + cell * 24, N, true);
  view.setUint16(32 + cell * 24 + 2, 1, true);
  const c = cls('AKs');
  assert.throws(() => openAllin3(damaged, sha256(damaged)).lookup(c, c, c), /more than the samples/);
});

test('an implicit-only cell is not an impossible one', () => {
  const cell = table3.lookup(SEVEN_TWO, SEVEN_TWO, SEVEN_TWO);
  assert.equal(cell.possible, true);
  assert.ok(Math.abs(cell.prob.reduce((sum, p) => sum + p, 0) - 1) < 1e-12);
  const none = table3.lookup(cls('AA'), cls('AA'), cls('AA'));
  assert.equal(none.possible, false);
  assert.equal(none.combos, 0);
});
