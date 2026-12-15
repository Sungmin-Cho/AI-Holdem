// #413 PR-A: the generation primitives and byte formats of the all-in equity tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  BOARDS_PER_MATCHUP, CANONICAL_BOARDS, PAIR_CELLS, RELEASE, TRIPLE_CELLS, WEAK_ORDERINGS,
  checkShard, decodeShard, encodeAllin2, encodeAllin3, encodeShard, mergeShards, orderingIndex, packCounts, pairIndex,
  partRange, tripleAt, tripleIndex,
} from '../training/pushfold/allin-format.js';
import {
  bounded, canonicalBoards, cellState, drawBoard, drawHoles, sampleCell, sweepBoards, xoshiro128,
} from '../training/pushfold/allin-build.js';
import { HAND_CLASSES, cardInt, combosOfClass, scoreCards } from '../shared/poker-eval.js';

const cls = (name) => HAND_CLASSES.indexOf(name);
const combosByIndex = HAND_CLASSES.map((name) => combosOfClass(name));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const cards = (text) => text.split(' ').map(cardInt);

test('canonical boards: one representative per suit orbit, weights cover every board', () => {
  const { boards, weights } = canonicalBoards();
  assert.equal(weights.length, CANONICAL_BOARDS);
  assert.equal(CANONICAL_BOARDS, 134459);
  assert.equal(boards.length, CANONICAL_BOARDS * 5);
  let total = 0;
  for (const weight of weights) {
    assert.ok(weight === 4 || weight === 12 || weight === 24, `orbit size ${weight}`);
    total += weight;
  }
  assert.equal(total, 2598960);
  // Version 1 of the enumeration: representatives in ascending lexicographic order.
  assert.deepEqual([...boards.subarray(0, 5)], [0, 1, 2, 3, 4]);
  for (let at = 5; at < boards.length; at += 5) {
    let order = 0;
    for (let k = 0; k < 5 && order === 0; k += 1) order = boards[at + k] - boards[at - 5 + k];
    assert.ok(order > 0, `board ${at / 5} is not after the one before`);
  }
});

// The slow, obvious count for one board: every ordered pair of disjoint live combos.
function naiveBoard(board, weight, wins, ties) {
  const taken = new Set(board);
  const live = [];
  for (let c = 0; c < HAND_CLASSES.length; c += 1) {
    for (const [a, b] of combosByIndex[c]) {
      if (!taken.has(a) && !taken.has(b)) live.push({ c, a, b, score: scoreCards([a, b, ...board]) });
    }
  }
  assert.equal(live.length, 1081);
  for (const x of live) {
    for (const y of live) {
      if (x.c > y.c || x.a === y.a || x.a === y.b || x.b === y.a || x.b === y.b) continue;
      const cell = pairIndex(x.c, y.c);
      if (x.score > y.score) wins[cell] += weight;
      else if (x.score === y.score) ties[cell] += weight;
    }
  }
}

const SWEEP_BOARDS = [
  'As Ks Qs Js Ts', // the board plays: nearly everything ties
  '2s 2h 2d 2c 3s', '2s 2h 2d 3s 3h', 'As Ah Kd 7c 2s', 'As Kh Qd Jc 9s', '9s 8h 7d 6c 2s',
  'As 9s 7s 4s 2h', 'Ks Qs 8s 3s 2s', 'Th Td 5c 5h 2d', 'Ac Kd 9h 5s 2c', '7s 7h 7d Kc Qc', '6h 5h 4h 3d 3c',
];

test('the board sweep counts exactly what the double loop over combo pairs counts', () => {
  const boards = Uint8Array.from(SWEEP_BOARDS.flatMap(cards));
  const weights = Uint8Array.from(SWEEP_BOARDS.map((_, i) => (i % 3) + 1));
  const got = sweepBoards(boards, weights, 0, SWEEP_BOARDS.length);
  const wins = new Float64Array(PAIR_CELLS);
  const ties = new Float64Array(PAIR_CELLS);
  SWEEP_BOARDS.forEach((text, i) => naiveBoard(cards(text), weights[i], wins, ties));
  assert.equal(got.wins.length, 14365);
  assert.ok(wins.some((n) => n > 0) && ties.some((n) => n > 0));
  assert.deepEqual(got.wins, wins);
  assert.deepEqual(got.ties, ties);
  // A sub-range is that part of the sum only.
  const second = sweepBoards(boards, weights, 1, 2);
  const only = { wins: new Float64Array(PAIR_CELLS), ties: new Float64Array(PAIR_CELLS) };
  naiveBoard(cards(SWEEP_BOARDS[1]), weights[1], only.wins, only.ties);
  assert.deepEqual(second.wins, only.wins);
});

test('orderings: the thirteen weak orderings of three hands, in the fixed order', () => {
  assert.deepEqual(WEAK_ORDERINGS.map((ranks) => ranks.join('')), [
    '000', '001', '010', '011', '012', '021', '100', '101', '102', '110', '120', '201', '210',
  ]);
  assert.equal(orderingIndex(5, 5, 5), 0);
  assert.equal(orderingIndex(9, 7, 5), 4);
  assert.equal(orderingIndex(1, 9, 9), 6);
  assert.equal(orderingIndex(5, 7, 9), 12);
});

test('cell indices are lexicographic over unordered classes', () => {
  assert.equal(pairIndex(0, 0), 0);
  assert.equal(pairIndex(0, 168), 168);
  assert.equal(pairIndex(1, 1), 169);
  assert.equal(pairIndex(168, 168), PAIR_CELLS - 1);
  assert.equal(TRIPLE_CELLS, 818805);
  let expected = 0;
  for (let i = 0; i < 169; i += 1) {
    for (let j = i; j < 169; j += 1) {
      for (let k = j; k < 169; k += 1) {
        assert.equal(tripleIndex(i, j, k), expected);
        expected += 1;
      }
    }
  }
  assert.equal(expected, TRIPLE_CELLS);
  for (const at of [0, 1, 169, 14365, 400000, TRIPLE_CELLS - 1]) assert.equal(tripleIndex(...tripleAt(at)), at);
});

test('xoshiro128** and the cell seed give the pinned words, deals and board', () => {
  const next = xoshiro128([1, 2, 3, 4]);
  assert.equal(next(), 11520);
  assert.equal(next(), 0);
  // AKo three times (class 2), release seed 1. Derived independently in design review.
  const state = cellState(1, 2, 2, 2);
  assert.deepEqual([...state], [88995424, 1669426447, 1854310666, 2400898094]);
  const draw = xoshiro128(state);
  const holes = drawHoles(draw, combosByIndex[2], combosByIndex[2], combosByIndex[2]);
  assert.deepEqual(holes, [[48, 45], [51, 46], [49, 44]]);
  assert.deepEqual(drawBoard(draw, holes), [28, 9, 0, 15, 26]);
});

test('a draw past the last whole multiple of n is thrown away', () => {
  const words = (...list) => () => list.shift();
  // 2^32 = 46 * 93368854 + 12, so words from 4294967284 up are biased for 46.
  assert.equal(bounded(words(4294967284, 4294967295, 4294967283), 46), 45);
  assert.equal(bounded(words(47), 46), 1);
});

test('a release cell has pinned bytes', () => {
  const counts = sampleCell(2, 2, 2);
  assert.equal(counts.reduce((sum, n) => sum + n, 0), RELEASE.samples);
  const stored = new Uint8Array(24);
  const view = new DataView(stored.buffer);
  for (let o = 0; o < 12; o += 1) view.setUint16(o * 2, counts[o], true);
  assert.equal(hex(stored), '6e25000000004d001e001b0000003c002a00480021002800');
  assert.equal(counts[12], 37);
});

test('a release cell of three different classes has pinned bytes, so the order of the cell index matters', () => {
  // AA, AKs, KK in class order (0, 1, 25); the bytes were recomputed outside this code in design review.
  const counts = sampleCell(0, 1, 25);
  assert.equal(counts.reduce((sum, n) => sum + n, 0), RELEASE.samples);
  const stored = new Uint8Array(24);
  const view = new DataView(stored.buffer);
  for (let o = 0; o < 12; o += 1) view.setUint16(o * 2, counts[o], true);
  assert.equal(hex(stored), '26004800000005008303051b0f000e00c0030300c5035f00');
  assert.equal(counts[12], 17);
  // The same three classes in the order AA, KK, AKs: the first hand has six combos and the last four, so each
  // hand must be drawn from its own list (the 13th count, 96, was recomputed outside this code too).
  const other = sampleCell(0, 25, 1);
  assert.equal(other.reduce((sum, n) => sum + n, 0), RELEASE.samples);
  const otherStored = new Uint8Array(24);
  const otherView = new DataView(otherStored.buffer);
  for (let o = 0; o < 12; o += 1) otherView.setUint16(o * 2, other[o], true);
  assert.equal(hex(otherStored), '2500000034000500281ba00313000700d803050088030b00');
  assert.equal(other[12], 96);
});

test('a clash redraws all three hands, not only the one that clashed', () => {
  const [a, b, c] = ['AQs', 'KJs', 'QJs'].map(cls);
  const next = xoshiro128(cellState(RELEASE.baseSeed, a, b, c));
  const draws = 100000;
  let sameSuit = 0;
  for (let n = 0; n < draws; n += 1) {
    const [first, second] = drawHoles(next, combosByIndex[a], combosByIndex[b], combosByIndex[c]);
    if ((first[0] & 3) === (second[0] & 3)) sameSuit += 1;
  }
  // Uniform over legal triples: 1/3. Keeping the first two hands would give 1/4.
  assert.ok(Math.abs(sameSuit / draws - 1 / 3) < 4 * Math.sqrt((2 / 9) / draws), `share ${sameSuit / draws}`);
});

const SUIT_PERMS = (() => {
  const out = [];
  for (let a = 0; a < 4; a += 1) for (let b = 0; b < 4; b += 1) for (let c = 0; c < 4; c += 1) {
    const d = 6 - a - b - c;
    if (new Set([a, b, c, d]).size === 4) out.push([a, b, c, d]);
  }
  return out;
})();

// Exact probabilities of the 13 orderings for one class triple: every legal combo
// triple (one representative per suit orbit) against every board.
function exactOrderings(i, j, k) {
  const orbits = new Map();
  for (const x of combosByIndex[i]) {
    for (const y of combosByIndex[j]) {
      for (const z of combosByIndex[k]) {
        if (new Set([...x, ...y, ...z]).size !== 6) continue;
        const key = SUIT_PERMS.map((perm) => [x, y, z]
          .map((hand) => hand.map((card) => (card & ~3) + perm[card & 3]).sort((p, q) => p - q).join(',')).join('|')).sort()[0];
        const orbit = orbits.get(key);
        if (orbit) orbit.count += 1; else orbits.set(key, { hands: [x, y, z], count: 1 });
      }
    }
  }
  const totals = new Float64Array(13);
  let deals = 0;
  for (const { hands, count } of orbits.values()) {
    const used = new Set(hands.flat());
    const deck = [];
    for (let card = 0; card < 52; card += 1) if (!used.has(card)) deck.push(card);
    const seats = hands.map((hand) => [...hand, 0, 0, 0, 0, 0]);
    for (let p = 0; p < 46; p += 1) for (let q = p + 1; q < 46; q += 1) for (let r = q + 1; r < 46; r += 1) {
      for (let s = r + 1; s < 46; s += 1) for (let t = s + 1; t < 46; t += 1) {
        for (const seat of seats) {
          seat[2] = deck[p]; seat[3] = deck[q]; seat[4] = deck[r]; seat[5] = deck[s]; seat[6] = deck[t];
        }
        totals[orderingIndex(scoreCards(seats[0]), scoreCards(seats[1]), scoreCards(seats[2]))] += count;
      }
    }
    deals += count * 1370754;
  }
  return totals.map((n) => n / deals);
}

for (const names of [['AA', 'AA', 'KK'], ['AA', 'AKs', 'KK'], ['AA', '22', '22']]) {
  test(`the sampler agrees with full enumeration for ${names.join('/')}`, () => {
    const [i, j, k] = names.map(cls);
    const exact = exactOrderings(i, j, k);
    const samples = 200000;
    const counts = sampleCell(i, j, k, { samples });
    assert.equal(counts.reduce((sum, n) => sum + n, 0), samples); // wider than the u16 of a file
    for (let o = 0; o < 13; o += 1) {
      const sigma = Math.sqrt((exact[o] * (1 - exact[o])) / samples);
      assert.ok(Math.abs(counts[o] / samples - exact[o]) <= 4 * sigma + 1e-12, `ordering ${o}: ${counts[o] / samples} vs ${exact[o]}`);
    }
  });
}

test('a class triple that cannot be dealt has no counts', () => {
  const dealable = sampleCell(...['AA', 'AA', 'KK'].map(cls), { samples: 50 });
  assert.equal(dealable.reduce((sum, n) => sum + n, 0), 50);
  for (const names of [['AA', 'AA', 'AA'], ['AA', 'AA', 'AKs']]) {
    assert.equal(sampleCell(...names.map(cls), { samples: 50 }).reduce((sum, n) => sum + n, 0), 0);
  }
});

test('file serialisation: little-endian header and records, release sample count only', () => {
  const wins = new Float64Array(PAIR_CELLS);
  const ties = new Float64Array(PAIR_CELLS);
  wins[0] = 0x01020304;
  ties[PAIR_CELLS - 1] = 0x0a0b0c0d;
  const two = encodeAllin2(wins, ties);
  assert.equal(two.length, 32 + PAIR_CELLS * 8);
  assert.equal(hex(two.subarray(0, 32)), '41495132' + '0100' + '0800' + '1d380000' + 'b0201a00' + '00000000' + '00000000' + '0000000000000000');
  assert.equal(hex(two.subarray(32, 40)), '0403020100000000');
  assert.equal(hex(two.subarray(two.length - 4)), '0d0c0b0a');
  const counts = new Float64Array(TRIPLE_CELLS * 13);
  counts[0] = 0x0102;
  counts[11] = 3;
  counts[12] = RELEASE.samples - 0x0102 - 3; // the implicit thirteenth count
  const three = encodeAllin3(counts, { samples: RELEASE.samples });
  assert.equal(three.length, 32 + TRIPLE_CELLS * 24);
  assert.equal(hex(three.subarray(0, 32)), '41495133' + '0100' + '1800' + '757e0c00' + '10270000' + '01000000' + '88130000' + '0000000000000000');
  assert.equal(hex(three.subarray(32, 36)), '02010000');
  assert.throws(() => encodeAllin3(counts, { samples: 200000 }), /release sample count/);
  assert.throws(() => packCounts(Float64Array.from({ length: 13 }, (_, o) => (o === 1 ? 65536 : 0))), /u16/);
  assert.throws(() => encodeAllin3(new Float64Array(13), { samples: RELEASE.samples }), /expected/);
  const short = Float64Array.from(counts);
  short[12] -= 1; // a cell that does not add up to the samples
  assert.throws(() => encodeAllin3(short, { samples: RELEASE.samples }), /counts 9999 deals/);
  for (const table of [2, 3]) assert.throws(() => mergeShards([], { table, parts: 0 }), /not a split/);
  const negative = new Float64Array(TRIPLE_CELLS * 13);
  negative[0] = RELEASE.samples + 1;
  negative[12] = -1; // adds up, but a count cannot be negative
  assert.throws(() => encodeAllin3(negative, { samples: RELEASE.samples }), /count -1/);
});

const SHARD = { table: 2, start: 0, end: CANONICAL_BOARDS };
function twoWayShards(parts, mutate = () => ({})) {
  const shards = [];
  for (let k = 1; k <= parts; k += 1) {
    const [start, end] = partRange(CANONICAL_BOARDS, k, parts);
    const payload = new Uint8Array(PAIR_CELLS * 8);
    new DataView(payload.buffer).setUint32(0, k, true); // cell 0: i wins k in this part
    shards.push(encodeShard({ table: 2, start, end, payload, ...mutate(k) }));
  }
  return shards;
}

test('part ranges are half open and cover the whole exactly once', () => {
  assert.deepEqual(partRange(10, 1, 3), [0, 3]);
  assert.deepEqual(partRange(10, 2, 3), [3, 6]);
  assert.deepEqual(partRange(10, 3, 3), [6, 10]);
  assert.throws(() => partRange(10, 0, 3), /part/);
  assert.throws(() => partRange(10, 4, 3), /part/);
});

test('a shard carries its release settings, range and checksum', () => {
  const [shard] = twoWayShards(1);
  assert.equal(hex(shard.subarray(0, 32)), '41495153' + '0100' + '0200' + '01000000' + '01000000' + 'b0201a00' + '00000000' + '00000000' + '3b0d0200');
  const read = decodeShard(shard);
  assert.deepEqual([read.table, read.start, read.end], [SHARD.table, SHARD.start, SHARD.end]);
  assert.equal(read.payload.length, PAIR_CELLS * 8);
  const broken = shard.slice();
  broken[40] ^= 1;
  assert.throws(() => decodeShard(broken), /checksum/);
  assert.throws(() => decodeShard(shard.subarray(0, 100)), /checksum|short/);
});

test('two-way parts merge by summing, whatever their number', () => {
  const merged = mergeShards(twoWayShards(3), { table: 2, parts: 3 });
  assert.equal(new DataView(merged.buffer, merged.byteOffset).getUint32(32, true), 1 + 2 + 3);
  assert.deepEqual(mergeShards(twoWayShards(3).reverse(), { table: 2, parts: 3 }), merged);
});

test('merge refuses stale, missing, repeated, corrupt or misshapen parts', () => {
  const merge = (shards, parts = 3) => mergeShards(shards, { table: 2, parts });
  // A whole set that agrees with itself but not with the release is stale.
  for (const field of ['shardFormat', 'enumerationVersion', 'generatorVersion', 'samples', 'baseSeed']) {
    assert.throws(() => merge(twoWayShards(3, () => ({ [field]: 7 }))), /release settings|shard format/, field);
  }
  assert.throws(() => merge(twoWayShards(3).slice(0, 2)), /cover/);
  assert.throws(() => merge([...twoWayShards(3), twoWayShards(3)[0]]), /cover/);
  assert.throws(() => merge(twoWayShards(2)), /cover/);
  assert.throws(() => merge(twoWayShards(3, (k) => (k === 2 ? { payload: new Uint8Array(8) } : {}))), /length/);
  // The right start with the wrong end: same name, same payload size, other range.
  const shortened = twoWayShards(3, (k) => (k === 2 ? { end: partRange(CANONICAL_BOARDS, 2, 3)[1] - 1 } : {}));
  assert.throws(() => merge(shortened), /range/);
  const corrupt = twoWayShards(3);
  corrupt[1][50] ^= 1;
  assert.throws(() => merge(corrupt), /checksum/);
});

test('three-way parts merge by cell range into the release file', () => {
  const parts = 3;
  const shards = [];
  for (let k = 1; k <= parts; k += 1) {
    const [start, end] = partRange(TRIPLE_CELLS, k, parts);
    const payload = new Uint8Array((end - start) * 24);
    new DataView(payload.buffer).setUint16(0, k, true); // first cell of the part
    shards.push(encodeShard({ table: 3, start, end, payload }));
  }
  const merged = mergeShards(shards, { table: 3, parts });
  const view = new DataView(merged.buffer, merged.byteOffset);
  for (let k = 1; k <= parts; k += 1) assert.equal(view.getUint16(32 + partRange(TRIPLE_CELLS, k, parts)[0] * 24, true), k);
  const counts = new Float64Array(TRIPLE_CELLS * 13);
  for (let k = 1; k <= parts; k += 1) {
    const first = partRange(TRIPLE_CELLS, k, parts)[0] * 13;
    counts[first] = k;
    counts[first + 12] = RELEASE.samples - k;
  }
  assert.equal(sha256(merged), sha256(encodeAllin3(counts, { samples: RELEASE.samples })));
  assert.equal(BOARDS_PER_MATCHUP, 1712304);
});

test('part counts beyond the number of units are refused', () => {
  assert.throws(() => partRange(CANONICAL_BOARDS, 1, CANONICAL_BOARDS + 1), /cannot split/);
  assert.deepEqual(partRange(CANONICAL_BOARDS, CANONICAL_BOARDS, CANONICAL_BOARDS), [CANONICAL_BOARDS - 1, CANONICAL_BOARDS]);
});

test('two-way parts merge into the sums of wins and ties in every cell, whole file round trip', () => {
  const parts = 3;
  const expected = new Float64Array(PAIR_CELLS * 2);
  const shards = [];
  for (let k = 1; k <= parts; k += 1) {
    const payload = new Uint8Array(PAIR_CELLS * 8);
    const view = new DataView(payload.buffer);
    for (let n = 0; n < PAIR_CELLS * 2; n += 1) {
      const value = 0x00010000 * ((n + k) % 7) + ((n * 37 + k * 11) % 65536) + k;
      view.setUint32(n * 4, value, true);
      expected[n] += value;
    }
    const [start, end] = partRange(CANONICAL_BOARDS, k, parts);
    shards.push(encodeShard({ table: 2, start, end, payload }));
  }
  const merged = mergeShards(shards, { table: 2, parts });
  const view = new DataView(merged.buffer, merged.byteOffset);
  for (let n = 0; n < PAIR_CELLS * 2; n += 1) assert.equal(view.getUint32(32 + n * 4, true), expected[n], `field ${n}`);
  // The committed file, cut into one shard and merged back, is itself.
  const committed = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
  const whole = encodeShard({ table: 2, start: 0, end: CANONICAL_BOARDS, payload: committed.subarray(32) });
  assert.ok(Buffer.from(mergeShards([whole], { table: 2, parts: 1 })).equals(committed));
});

test('a shard is accepted only for exactly the range asked for', () => {
  const payload = new Uint8Array(PAIR_CELLS * 8);
  const shard = (start, end) => encodeShard({ table: 2, start, end, payload });
  assert.equal(checkShard(shard(0, 2), { table: 2, start: 0, end: 2 }).end, 2);
  assert.throws(() => checkShard(shard(1, 2), { table: 2, start: 0, end: 2 }), /range/);
  assert.throws(() => checkShard(shard(0, 3), { table: 2, start: 0, end: 2 }), /range/);
  assert.throws(() => checkShard(shard(0, 2), { table: 2, start: 1, end: 2 }), /range/);
  assert.throws(() => checkShard(shard(0, 2), { table: 3, start: 0, end: 2 }), /table|release/);
});

test('each canonical board keeps the weight of its own suit orbit, the smallest tuple standing for it', () => {
  const { boards, weights } = canonicalBoards();
  const key = (cards) => cards.join(',');
  const picks = [0, 1, 2, 3, 100, 5000, 67229, 134457, 134458];
  for (let n = 997; n < CANONICAL_BOARDS; n += 997) picks.push(n);
  for (const at of picks) {
    const board = [...boards.subarray(at * 5, at * 5 + 5)];
    const images = new Map();
    for (const perm of SUIT_PERMS) {
      const image = board.map((card) => (card & ~3) + perm[card & 3]).sort((p, q) => p - q);
      images.set(key(image), image);
    }
    assert.equal(weights[at], images.size, `weight of board ${at}`);
    const smallest = [...images.values()].sort((p, q) => { for (let i = 0; i < 5; i += 1) if (p[i] !== q[i]) return p[i] - q[i]; return 0; })[0];
    assert.deepEqual(board, smallest, `board ${at} is its orbit's smallest`);
  }
});
