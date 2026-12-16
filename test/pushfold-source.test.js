// #413 PR-B1: the sources that put the all-in tables behind the solver.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { WEAK_ORDERINGS, TRIPLE_CELLS, encodeAllin3, tripleIndex } from '../training/pushfold/allin-format.js';
import { disjointPairCount, disjointTripleCount, openAllin2, openAllin3 } from '../training/pushfold/allin-tables.js';
import { pairSource, tripleSource } from '../training/pushfold/pf-source.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const cls = (name) => HAND_CLASSES.indexOf(name);
const bytes2 = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const table2 = openAllin2(bytes2, sha256(bytes2));
const close = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-12, `${label}: ${a} vs ${b}`);

test('the two-seat source: weights are ordered disjoint deals, outcomes are [first wins, tie, second wins]', () => {
  const source = pairSource(table2);
  assert.deepEqual([source.players, source.classes, source.cardModel, source.stdErrBound], [2, 169, 'exact-pair', 0]);
  assert.deepEqual(source.rankVectors, [[0, 1], [0, 0], [1, 0]]);
  let total = 0;
  for (const [a, b] of [[cls('AA'), cls('AA')], [cls('AA'), cls('KK')], [cls('72o'), cls('AKs')], [cls('AKs'), cls('AKs')]]) {
    assert.equal(source.weight(a, b), disjointPairCount(a, b));
    const out = source.outcomes(a, b);
    assert.equal(out.length, 3);
    close(out[0] + out[1] + out[2], 1, 'sums to one');
    const cell = table2.lookup(a, b);
    close(out[0], cell.win / cell.total, 'first wins');
    close(out[1], cell.tie / cell.total, 'tie');
    close(out[2], cell.lose / cell.total, 'second wins');
    const swapped = source.outcomes(b, a);
    close(swapped[0], out[2], 'swapping the seats swaps the wins');
    close(swapped[1], out[1], 'and keeps the tie');
  }
  for (let a = 0; a < 169; a += 1) for (let b = 0; b < 169; b += 1) total += source.weight(a, b);
  assert.equal(total, 1326 * 1225, 'every ordered pair of disjoint combos once');
  assert.equal(source.weight(cls('AA'), cls('AA')), 6 * 1, 'AA against AA: six combos, one disjoint partner each');
});

// A three-way table with a few filled cells (the rest empty), as PR-A's reader tests build it.
const N = 10000;
const counts = new Array(TRIPLE_CELLS * 13).fill(0);
const ORDER = WEAK_ORDERINGS.map((r) => r.join(''));
function setCell(classes, byOrdering) {
  const sorted = [...classes].sort((a, b) => a - b);
  const cell = tripleIndex(...sorted);
  for (const [key, n] of Object.entries(byOrdering)) counts[cell * 13 + ORDER.indexOf(key)] = n;
}
const AA = cls('AA'); const KK = cls('KK'); const QQ = cls('QQ');
setCell([AA, KK, QQ], { '012': 3000, 120: 1000, '000': 1000, '011': 500, '100': 2000, '021': 1500, 210: 1000 });
setCell([cls('AKs'), cls('AKs'), cls('AKs')], { '000': 4000, '012': 6000 });
setCell([cls('AKo'), cls('AKo'), cls('AKo')], { '000': 10000 });
const bytes3 = encodeAllin3(counts, { samples: N });
const table3 = openAllin3(bytes3, sha256(bytes3));

test('the three-seat source: weights, impossible deals, and the seat order of the outcomes', () => {
  const source = tripleSource(table3);
  assert.deepEqual([source.players, source.classes, source.cardModel], [3, 169, 'table-triple']);
  assert.equal(source.rankVectors, WEAK_ORDERINGS);
  close(source.stdErrBound, 0.5 / Math.sqrt(N), 'the largest standard error of a share');
  assert.equal(source.weight(AA, AA, AA), 0, 'only four aces: three hands of AA cannot be dealt');
  assert.equal(source.weight(cls('AKs'), cls('AKs'), cls('AKs')), 24);
  assert.equal(source.weight(cls('AKo'), cls('AKo'), cls('AKo')), 264);
  assert.throws(() => source.outcomes(AA, AA, AA), RangeError, 'outcomes of an impossible deal are never read');
  const base = [AA, KK, QQ];
  assert.equal(source.weight(...base), disjointTripleCount(...[...base].sort((a, b) => a - b)));
  const reference = source.outcomes(...base);
  close(reference.reduce((a, b) => a + b, 0), 1, 'sums to one');
  // Asking in another seat order permutes the rank vectors the same way.
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const p of perms) {
    const asked = p.map((i) => base[i]);
    assert.equal(source.weight(...asked), source.weight(...base), `weight is the same for ${p}`);
    const out = source.outcomes(...asked);
    WEAK_ORDERINGS.forEach((ranks, o) => {
      // seat s of the new order holds base[p[s]]; the rank vector over base seats is ranks′[p[s]] = ranks[s].
      const translated = [0, 0, 0];
      p.forEach((from, s) => { translated[from] = ranks[s]; });
      const index = WEAK_ORDERINGS.findIndex((r) => r.every((x, i) => x === translated[i]));
      close(out[o], reference[index], `ordering ${ranks} asked as ${p}`);
    });
  }
});

test('what the sources hand out is theirs: changing it changes nothing later, and a stale cell is never reused', () => {
  const source = tripleSource(table3);
  const first = source.outcomes(AA, KK, QQ);
  const copy = first.slice();
  first.fill(0);
  assert.deepEqual(source.outcomes(AA, KK, QQ), copy, 'the table cell was not changed through the returned array');
  // Same first two classes, a third that differs: the cached cell must not answer for it.
  assert.equal(source.weight(AA, KK, QQ), disjointTripleCount(AA, KK, QQ));
  assert.equal(source.weight(AA, KK, KK), disjointTripleCount(AA, KK, KK));
  assert.notEqual(source.weight(AA, KK, QQ), source.weight(AA, KK, KK));
  const pair = pairSource(table2);
  assert.equal(pair.weight(cls('AA'), cls('KK')), disjointPairCount(cls('AA'), cls('KK')));
  assert.equal(pair.weight(cls('AA'), cls('QQ')), disjointPairCount(cls('AA'), cls('QQ')));
  assert.equal(pair.weight(cls('KK'), cls('AA')), disjointPairCount(cls('KK'), cls('AA')));
});

test('a class that does not exist is refused, whatever the table read before', () => {
  // Out-of-range indices used to share the cache key of a valid pair: weight(0, 169) answered like weight(1, 0).
  const pair = pairSource(table2);
  const bad = [[0, 169], [-1, 0], [0, -1], [169, 0], [0.5, 0], [0, Number.NaN], [0, '1'], [0, undefined]];
  for (const [a, b] of bad) {
    assert.equal(pair.weight(1, 0), disjointPairCount(1, 0), 'warm the cache with a valid pair');
    assert.throws(() => pair.weight(a, b), RangeError, `weight(${a}, ${b})`);
    assert.equal(pair.weight(1, 0), disjointPairCount(1, 0));
    assert.throws(() => pair.outcomes(a, b), RangeError, `outcomes(${a}, ${b})`);
  }
  const table = { lookup: () => ({ possible: 1, combos: 1, samples: 1, prob: new Array(13).fill(1 / 13), equity: [1 / 3, 1 / 3, 1 / 3], se: 0 }) };
  const triple = tripleSource(table);
  for (const args of [[0, 0, 169], [0, 169, 0], [-1, 0, 0], [0, 0, 1.5], [0, 0, '2']]) {
    assert.equal(triple.weight(0, 0, 1), triple.weight(0, 0, 1));
    assert.throws(() => triple.weight(...args), RangeError, `weight(${args})`);
  }
});

test('a cell with no deal gives no outcomes', () => {
  const empty = { lookup: () => ({ combos: 0, total: 0, win: 0, tie: 0, lose: 0 }) };
  assert.throws(() => pairSource(empty).outcomes(0, 0), RangeError);
  assert.equal(pairSource(empty).weight(0, 0), 0);
});

test('the three-seat source hands out the stored shares of each finish order as they are, in the requested seat order', () => {
  const source = tripleSource(table3);
  const share = (out, key) => out[ORDER.indexOf(key)];
  const out = source.outcomes(AA, KK, QQ);
  const expected = { '012': 0.3, 120: 0.1, '000': 0.1, '011': 0.05, '100': 0.2, '021': 0.15, 210: 0.1 };
  for (const key of ORDER) close(share(out, key), expected[key] ?? 0, `AA, KK, QQ finishing ${key}`);
  const aks = source.outcomes(cls('AKs'), cls('AKs'), cls('AKs'));
  close(share(aks, '000'), 0.4, 'three suited AK split');
  // Seats holding the same class are exchangeable: the stored 0.6 for one strict order is spread over all six.
  for (const key of ['012', '021', '102', '120', '201', '210']) close(share(aks, key), 0.1, `three suited AK finishing ${key}`);
  close(share(source.outcomes(cls('AKo'), cls('AKo'), cls('AKo')), '000'), 1, 'three offsuit AK always split');
  // QQ first, AA second: the order of the finish vector follows the seats asked for, not the sorted classes.
  const reordered = source.outcomes(QQ, AA, KK);
  close(share(reordered, '201'), 0.3, 'AA first, KK second, QQ last, seen from seats (QQ, AA, KK)');
});
