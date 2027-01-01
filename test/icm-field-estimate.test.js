// #472 PR-A: the large-field estimator (closed form, exact kernel, sampler), its bubble factor, limits and determinism.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bubbleFactor, riskPremium } from '../training/pushfold/icm-value.js';
import { estimateFieldIcm, estimateFieldModels, FIELD_LIMITS } from '../training/icm/field-icm.js';
import { sampleField } from '../training/icm/field-mc.js';
import { oracleEquities } from '../training/icm/exact-oracle.js';

const sum = (list) => list.reduce((x, y) => x + y, 0);
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} vs ${b}`);
const BASE = Object.freeze({
  players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100],
});
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

test('pool is conserved by the exact method and by the sampler, sample by sample on the sampler (a table/field clock tie cannot pay a place twice)', () => {
  const exact = estimateFieldIcm(BASE);
  assert.equal(exact.method, 'exact');
  near(sum(exact.seats.map((s) => s.equity.value)) + exact.fieldEquity.value, exact.pool, 1e-12 * exact.pool, 'exact');
  // a run of one sample at a time: every sample's prizes add up to the pool
  for (let seed = 0; seed < 40; seed += 1) {
    const run = sampleField({ configurations: [[10]], groups: [{ count: 1, stack: 75.88140732547686 }, { count: 8, stack: 3.0148240843153924 }], prizes: [5, 3], samples: 1, seed });
    near(run.base[0].mean + run.fieldMean, 8, 1e-12, `seed ${seed}`);
  }
});

test('a clock tie between the table and the field is broken by one order (the reviewers\' counter-example is conserved)', () => {
  const groups = [{ count: 1, stack: 103809562657.16998 }, { count: 8, stack: 12976195332.146248 }];
  for (const seed of [1, 2, 3]) {
    const run = sampleField({ configurations: [[1000000000000]], groups, prizes: [100, 30], samples: 1000, seed });
    near(run.base[0].mean + run.fieldMean, 130, 1e-9, `seed ${seed}`);
  }
});

test('winner takes all is the closed form: chip share, no error, and forceMonteCarlo goes through the sampler instead', () => {
  const wta = estimateFieldIcm({ ...BASE, prizes: [1000] });
  assert.equal(wta.method, 'closed-form');
  near(wta.seats[0].equity.value, 1000 * 300 / 10000, 1e-12, 'chip share');
  assert.equal(wta.seats[0].equity.se, 0);
  near(wta.fieldEquity.value, 1000 * (10000 - 800) / 10000, 1e-9, 'field');
  assert.ok(wta.bubble.every((b) => b.status === 'ok' && b.bf === 1 && b.se === 0));
  const trailing = estimateFieldIcm({ ...BASE, prizes: [1000, 0, 0] });
  assert.equal(trailing.method, 'closed-form');
  const sampled = estimateFieldIcm({ ...BASE, prizes: [1000], samples: 20000 }, { forceMonteCarlo: true });
  assert.equal(sampled.method, 'monte-carlo');
  const gap = Math.abs(sampled.seats[0].equity.value - wta.seats[0].equity.value);
  assert.ok(gap <= 5 * sampled.seats[0].equity.se, `sampled ${sampled.seats[0].equity.value} +- ${sampled.seats[0].equity.se}`);
});

test('equal stacks are equal in expectation (not in a finite sample), and the sampler agrees with the exact kernel within its standard errors', () => {
  const req = { ...BASE, table: { stacks: [100, 100, 100, 100], hero: 0 }, totalChips: 10000, samples: 40000, seed: 9 };
  const sampled = estimateFieldIcm(req, { forceMonteCarlo: true });
  const exact = estimateFieldIcm(req);
  const sameStack = Math.abs(sampled.seats[0].equity.value - sampled.seats[3].equity.value);
  assert.ok(sameStack <= 5 * Math.SQRT2 * sampled.seats[0].equity.se, `equal stacks ${sameStack}`);
  for (let i = 0; i < 4; i += 1) {
    const gap = Math.abs(sampled.seats[i].equity.value - exact.seats[i].equity.value);
    assert.ok(gap <= 4.5 * sampled.seats[i].equity.se, `seat ${i}: ${gap} vs se ${sampled.seats[i].equity.se}`);
  }
  near(sum(sampled.seats.map((s) => s.equity.value)) + sampled.fieldEquity.value, sampled.pool, 1e-9 * sampled.pool, 'pool');
});

test('the sampled equity is monotone in the hero stack for one seed: the clocks are shared, so a bigger stack never finishes lower (also across an equal-stack boundary)', () => {
  const groups = { model: 'spread', cv: 1 };
  let previous = -Infinity;
  for (const hero of [900, 999, 1000, 1001, 1100, 1500]) {
    const got = estimateFieldIcm({
      players: 10, totalChips: 9000 + hero, table: { stacks: [hero, 1000], hero: 0 }, prizes: [5, 3, 2], field: groups, samples: 1000, seed: 1,
    }, { forceMonteCarlo: true });
    assert.ok(got.seats[0].equity.value >= previous, `hero ${hero}: ${got.seats[0].equity.value} after ${previous}`);
    previous = got.seats[0].equity.value;
  }
});

test('a rare prize no sample saw is flagged `thin` and voids the bubble factor (equity and bubble factor of the reviewers\' counter-examples)', () => {
  const O = { minPlayers: 2, forceMonteCarlo: true };
  // a first prize of 100000 reached with probability 1e-6: the exact equity is 0.99, the sample says 0.89 +- 0.0015
  const rare = estimateFieldIcm({
    players: 10, totalChips: 1000009, table: { stacks: [1, 1], hero: 0 }, prizes: [100000, 1, 1, 1, 1, 1, 1, 1],
    field: { model: 'groups', groups: [{ count: 1, stack: 1000000 }, { count: 7, stack: 1 }] }, samples: 20000, seed: 1,
  }, O);
  assert.equal(rare.seats[0].thin, true);
  assert.ok(rare.bubble.every((b) => b.status === 'noisy' && b.bf === null && b.riskPremium === null));
  // symmetric sparse tails: first and last place reached once in a million, everything else the middle prize
  const symmetric = estimateFieldIcm({
    players: 3, totalChips: 1000001000001, table: { stacks: [1000000], hero: 0 }, prizes: [2, 1],
    field: { model: 'groups', groups: [{ count: 1, stack: 1000000000000 }, { count: 1, stack: 1 }] }, samples: 1000, seed: 1,
  }, O);
  assert.equal(symmetric.seats[0].thin, true);
  // a rare LAST place: the first prize is 1 more than the others, and finishing last (paying nothing) is the million-unit jump
  const lowTail = estimateFieldIcm({
    players: 10, totalChips: 554, table: { stacks: [100, 50], hero: 0 },
    field: { model: 'groups', groups: [{ count: 4, stack: 100 }, { count: 4, stack: 1 }] },
    prizes: [1000001, ...new Array(8).fill(1000000)], samples: 20000, seed: 2,
  }, O);
  assert.equal(lowTail.seats[0].thin, true);
  assert.ok(lowTail.bubble.every((b) => b.status === 'noisy' && b.bf === null));
  // an ordinary cell is not flagged
  const ordinary = estimateFieldIcm({ ...BASE, samples: 20000 }, { forceMonteCarlo: true });
  assert.ok(ordinary.seats.every((s) => s.thin === false));
  assert.ok(ordinary.bubble.every((b) => b.status === 'ok'));
});

test('spread(0) is the equal-stack field: the same numbers byte for byte, only the model label differs', () => {
  const equal = estimateFieldIcm(BASE);
  const flat = estimateFieldIcm({ ...BASE, field: { model: 'spread', cv: 0 } });
  const strip = ({ model, ...rest }) => rest;
  assert.deepEqual(strip(flat), strip(equal));
  assert.equal(flat.model.kind, 'spread');
  assert.equal(equal.model.kind, 'equal');
});

test('a spread field of a few groups is sampled, conserves the pool and moves the answer from the equal field (the model range)', () => {
  const models = estimateFieldModels({ ...BASE, samples: 20000 });
  assert.equal(models.equal.method, 'exact');
  assert.equal(models.spread.method, 'monte-carlo');
  models.modelRange.forEach((row, i) => {
    assert.ok(row.low <= row.high && row.gapSe >= 0, `row ${i}`);
    near(row.gap, row.high - row.low, 1e-12, 'gap');
  });
  near(sum(models.spread.seats.map((s) => s.equity.value)) + models.spread.fieldEquity.value, models.spread.pool, 1e-9 * models.spread.pool, 'pool');
});

test('the bubble factor is the one of training/pushfold/icm-value.js on a table of up to nine, definition and shortcuts alike', () => {
  // a 10-player tournament with nothing but the table in the field: the oracle-sized check (field of 1 player = 10 in all)
  const stacks = [400, 300, 200, 150, 100, 80, 70, 60, 50];
  const prizes = [50, 30, 20, 10, 8, 6, 4, 2, 1, 0];
  const req = { players: 10, totalChips: 1500, table: { stacks, hero: 1 }, prizes };
  const got = estimateFieldIcm(req, { minPlayers: 10 });
  assert.equal(got.method, 'exact');
  const oracle = oracleEquities([...stacks, 1500 - sum(stacks)], prizes);
  stacks.forEach((_, i) => near(got.seats[i].equity.value, oracle[i], 1e-9, `seat ${i}`));
  for (const row of got.bubble) {
    if (row.status !== 'ok') continue;
    assert.ok(row.bf > 0 && Number.isFinite(row.bf));
    assert.equal(row.riskPremium, riskPremium(row.bf));
    assert.equal(row.riskPremiumSe, 0);
  }
  // flat payouts: every status is 'flat'
  const flat = estimateFieldIcm({ players: 10, totalChips: 1500, table: { stacks, hero: 0 }, prizes: new Array(10).fill(5) }, { minPlayers: 10 });
  assert.ok(flat.bubble.every((b) => b.status === 'flat' && b.bf === null));
  // a pool that pays the last place too and is winner-take-all above it: the shifted prizes are winner-take-all, bf = 1
  const shiftedWta = estimateFieldIcm({ players: 10, totalChips: 1500, table: { stacks, hero: 0 }, prizes: [9, 5, 5, 5, 5, 5, 5, 5, 5, 5] }, { minPlayers: 10 });
  assert.ok(shiftedWta.bubble.every((b) => b.bf === 1 && b.status === 'ok'));
  // against icm-value.js on a field that is one group of one: 9 table seats + 1 field player is 10 (over its limit),
  // so use a table of eight and a field of one: compare to bubbleFactor on the nine players
  const eight = [400, 300, 200, 150, 100, 80, 70, 60];
  const p9 = [50, 30, 20, 10, 8, 6, 4, 2, 1];
  const mine = estimateFieldIcm({ players: 9, totalChips: 1500, table: { stacks: eight, hero: 1 }, prizes: p9 }, { minPlayers: 9 });
  const total = sum(eight);
  const fieldStack = 1500 - total;
  const theirs = eight.map((_, v) => (v === 1 ? null : bubbleFactor([...eight, fieldStack], p9, 1, v)));
  mine.bubble.forEach((row) => {
    const want = theirs[row.villain];
    if (want.status === 'ok' && row.status === 'ok') near(row.bf, want.bf, 1e-9, `villain ${row.villain}`);
  });
});

test('the sampled bubble factor agrees with the exact one inside its interval; a hopeless sample says noisy and gives no number', () => {
  const exact = estimateFieldIcm(BASE);
  const sampled = estimateFieldIcm({ ...BASE, samples: 200000, seed: 4 }, { forceMonteCarlo: true });
  exact.bubble.forEach((row, i) => {
    const got = sampled.bubble[i];
    assert.equal(got.status, 'ok');
    assert.ok(got.se > 0);
    near(got.bf, row.bf, 5 * got.se, `villain ${row.villain}`);
    near(got.riskPremiumSe, got.se / ((1 + got.bf) ** 2), 1e-15, 'risk premium se');
  });
  // 1st place pays far more than the rest at a 10,000-player field: almost no sample sees a difference
  const sparse = estimateFieldIcm({
    players: 10000, totalChips: 10000 * 50, table: { stacks: [50, 50], hero: 0 }, prizes: [1000000, ...new Array(4999).fill(1)], samples: 1000, seed: 1,
  }, { forceMonteCarlo: true });
  assert.equal(sparse.seats[0].thin, true, 'a first prize no sample could have seen');
  assert.ok(sparse.bubble.length === 1 && sparse.bubble[0].status === 'noisy' && sparse.bubble[0].bf === null && sparse.bubble[0].se === null);
  assert.equal(estimateFieldIcm({ ...BASE, samples: 20000 }, { forceMonteCarlo: true }).seats[0].thin, false);
});

test('a bubble row says what its ratio is from: exact where it is computed or known in closed form, sampled otherwise (#536)', () => {
  const sources = (answer) => [...new Set(answer.bubble.filter((b) => b.status === 'ok').map((b) => b.source))];
  assert.deepEqual(sources(estimateFieldIcm(BASE)), ['exact'], 'the exact kernel');
  assert.deepEqual(sources(estimateFieldIcm({ ...BASE, prizes: [1000] })), ['exact'], 'the closed form');
  assert.deepEqual(sources(estimateFieldIcm({ ...BASE, prizes: [1000], samples: 1000 }, { forceMonteCarlo: true })), ['exact'], 'winner takes all through the sampler: the ratio is still the closed form');
  assert.deepEqual(sources(estimateFieldIcm({ ...BASE, samples: 20000 }, { forceMonteCarlo: true })), ['sampled'], 'a sample');
});

test('validation: every bad request gets FIELD_ICM_INVALID and a work limit FIELD_ICM_LIMIT', () => {
  const bad = (mutate) => codeOf(() => { const r = JSON.parse(JSON.stringify(BASE)); mutate(r); estimateFieldIcm(r); });
  assert.equal(bad((r) => { r.players = 9; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.players = 10001; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.table.stacks = []; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.table.stacks = new Array(10).fill(1); }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.table.stacks[1] = 0; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.table.hero = 6; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.prizes = []; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.prizes = [0, 0]; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.prizes = [1, 2]; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.prizes = [-1]; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.totalChips = 800; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.samples = 10; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.seed = -1; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.field = { model: 'spread', cv: 2 }; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.field = { model: 'groups', groups: [{ count: 3, stack: 100 }] }; }), 'FIELD_ICM_INVALID');
  assert.equal(bad((r) => { r.field = { model: 'other' }; }), 'FIELD_ICM_INVALID');
  assert.equal(codeOf(() => estimateFieldIcm(null)), 'FIELD_ICM_INVALID');
  const huge = codeOf(() => estimateFieldIcm({
    players: 10000, totalChips: 10000 * 1000, table: { stacks: new Array(9).fill(1000), hero: 0 }, prizes: new Array(9000).fill(1).map((_, i) => 9000 - i),
    field: { model: 'spread', cv: 1, bands: 16 }, samples: FIELD_LIMITS.maxSamples,
  }));
  assert.equal(huge, 'FIELD_ICM_LIMIT');
});

test('the result is the same bytes for the same input and seed, and another seed samples differently', () => {
  const req = { ...BASE, field: { model: 'spread', cv: 1 }, samples: 5000, seed: 3 };
  assert.equal(JSON.stringify(estimateFieldIcm(req)), JSON.stringify(estimateFieldIcm(req)));
  assert.notEqual(JSON.stringify(estimateFieldIcm({ ...req, seed: 4 })), JSON.stringify(estimateFieldIcm(req)));
});

test('the input is read once: a list that changes between reads cannot make the checked value differ from the used one', () => {
  let reads = 0;
  const stacks = new Proxy([300, 150], { get(target, key) { if (key === '0') { reads += 1; return reads === 1 ? 300 : -5; } return target[key]; } });
  const r = estimateFieldIcm({ ...BASE, table: { stacks, hero: 0 }, totalChips: 10000 });
  assert.ok(r.seats[0].stack === 300);
  assert.equal(reads, 1);
});

test('a guaranteed prize on every place changes no excess, standard error or bubble factor (the kernels work on centred prizes)', () => {
  const req = { ...BASE, samples: 8000, seed: 6, field: { model: 'spread', cv: 1 } };
  const padded = [...req.prizes, ...new Array(100 - req.prizes.length).fill(0)];
  const plain = estimateFieldIcm({ ...req, prizes: padded }, { forceMonteCarlo: true }); // every place listed: the same draw schedule as the lifted run
  const floor = 80000000000000;
  const lifted = estimateFieldIcm({ ...req, prizes: padded.map((p) => p + floor) }, { forceMonteCarlo: true });
  assert.equal(lifted.floor, floor);
  plain.seats.forEach((seat, i) => {
    assert.equal(lifted.seats[i].equity.excess, seat.equity.excess);
    assert.equal(lifted.seats[i].equity.se, seat.equity.se);
  });
  assert.deepEqual(lifted.bubble, plain.bubble);
  assert.equal(plain.floor, 0);
  const exactPlain = estimateFieldIcm({ ...BASE, prizes: [...BASE.prizes, ...new Array(100 - BASE.prizes.length).fill(0)] });
  const exactLifted = estimateFieldIcm({ ...BASE, prizes: [...BASE.prizes, ...new Array(100 - BASE.prizes.length).fill(0)].map((p) => p + 1000000) });
  exactPlain.seats.forEach((seat, i) => near(exactLifted.seats[i].equity.excess, seat.equity.excess, 1e-9, `seat ${i}`));
  assert.deepEqual(exactLifted.bubble.map((b) => b.bf), exactPlain.bubble.map((b) => b.bf));
});

test('the equities of a seat in a pure model run add the floor back exactly once (a field of equal stacks, every place paying)', () => {
  const got = estimateFieldIcm({ players: 12, totalChips: 1200, table: { stacks: [100, 100], hero: 0 }, prizes: new Array(12).fill(0).map((_, i) => 100 - i) });
  near(got.seats[0].equity.value + got.seats[1].equity.value + got.fieldEquity.value, got.pool, 1e-9, 'pool');
  assert.equal(got.floor, 89);
  near(got.seats[0].equity.value, got.floor + got.seats[0].equity.excess, 1e-12, 'floor + excess');
});

test('a staircase of small unseen jumps adds up: nobody reached the first 2,000 places, so the seat is thin though each jump is small', () => {
  const stairs = estimateFieldIcm({
    players: 2009,
    totalChips: 80000017,
    table: { stacks: [2, 1], hero: 0 },
    field: { model: 'groups', groups: [{ count: 2000, stack: 40000 }, { count: 7, stack: 2 }] },
    prizes: [...Array.from({ length: 2000 }, (_, i) => (2000 - i) * 6 + 1), ...new Array(7).fill(1)],
    samples: 1000,
    seed: 3,
  }, { forceMonteCarlo: true });
  assert.equal(stairs.seats[0].thin, true);
  assert.ok(stairs.bubble.every((b) => b.status === 'noisy' && b.bf === null && b.riskPremium === null));
});

test('the sampled table and field totals add up to the pool at prizes of 1e15 that differ by 1e6 (compensated sums, not running means)', () => {
  const got = estimateFieldIcm({
    players: 10,
    totalChips: 10000000000007,
    table: { stacks: [1000000000], hero: 0 },
    field: { model: 'groups', groups: [{ count: 2, stack: 4999500000000 }, { count: 7, stack: 1 }] },
    prizes: [1500001000000000, 1500000000000000, 1500000000000000],
    samples: 50000,
    seed: 1,
  }, { forceMonteCarlo: true });
  near(got.seats[0].equity.value + got.fieldEquity.value, got.pool, 1e-12 * got.pool, 'pool');
});

test('the model range works on the excess over the guaranteed prize: a floor of 8e14 on every place moves neither the gap nor its standard error', () => {
  const base = { players: 10, totalChips: 10, table: { stacks: [1, 1], hero: 0 }, samples: 20000, seed: 1 };
  const prizes = [2, 1, ...new Array(8).fill(0)];
  const plain = estimateFieldModels({ ...base, prizes }, { minPlayers: 2 });
  const lifted = estimateFieldModels({ ...base, prizes: prizes.map((p) => p + 800000000000000) }, { minPlayers: 2 });
  plain.modelRange.forEach((row, i) => {
    assert.equal(lifted.modelRange[i].gap, row.gap);
    assert.equal(lifted.modelRange[i].gapSe, row.gapSe);
    assert.equal(lifted.modelRange[i].floor, 800000000000000);
  });
});

test('pinned outputs: the whole serialized result of an exact, a sampled and a closed-form request, and of a small error table, are the same bytes on every Node (the suite runs on 20, 22 and 26)', async () => {
  const { createHash } = await import('node:crypto');
  const { buildErrorTable } = await import('../training/icm/error-table.js');
  const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const A = { players: 40, totalChips: 4000, table: { stacks: [150, 90, 60], hero: 0 }, prizes: [400, 250, 150, 100, 60, 40] };
  const sampled = estimateFieldIcm({ ...A, field: { model: 'spread', cv: 1, bands: 4 }, samples: 8000, seed: 11 });
  assert.deepEqual(sampled.seats.map((s) => s.equity.value), [36.815, 22.4425, 15.85375]);
  assert.equal(sampled.bubble[0].bf, 1.102668360864039);
  // #472 PR-C added one field to the answer, `fieldEquity.excess` (the part of the field's value above the guaranteed prize), and #536 one
  // to each 'ok' bubble row, `source`; nothing else changed: the bytes without both are the ones this test pinned first, the bytes without
  // `source` the ones it pinned next (first two hashes of each request), and the bytes with both are pinned too.
  const without = (result, { excess = false } = {}) => {
    const copy = JSON.parse(JSON.stringify(result));
    if (excess) delete copy.fieldEquity.excess;
    for (const row of copy.bubble) delete row.source;
    return copy;
  };
  const closed = estimateFieldIcm({ ...A, prizes: [500] });
  assert.equal(sha(without(estimateFieldIcm(A), { excess: true })), 'c93de96beec659bf76d597d4dc57681f97a0ec8539509f000d1e43110243bfc8');
  assert.equal(sha(without(sampled, { excess: true })), 'c82a83b978d809863fc760d75ecbbcda7b36759084cd167fda38045ac71ee992');
  assert.equal(sha(without(closed, { excess: true })), '085e8cdbaad3de3ce2568a1de1a26e785e33231e383484f339b43f3d569d3edf');
  assert.equal(sha(without(estimateFieldIcm(A))), '73118ec5a4f05886f8a0dbf99353f120e26f1ff8a3fdedfc056e67a6a1409751');
  assert.equal(sha(without(sampled)), 'd63c0f0405cfe494612cfec5e015d9201048345dbde7db391d8c3f655155e1ad');
  assert.equal(sha(without(closed)), '345980e0599aba31adc1c83b022ab4f6467150cecea33f24731788f9a85c79b3');
  assert.equal(sha(estimateFieldIcm(A)), '62979645549ca1f3703afc3b0d2a0eeff38d0d73ee1dc8ba7a2e478b3c07b729');
  assert.equal(sha(sampled), '37b9b0cd0b6df28be647bdb0e28fa1c25a59639676a08079680d41c65b19d2e0');
  assert.equal(sha(closed), '23984f301facf2d937cd9ff11af1bde65b234b5c02f875b18db9061ef20ed98a');
  const table = buildErrorTable({
    cells: [{ name: 'g', players: 30, totalChips: 3000, stacks: [160, 90, 70, 120], hero: 0, prizes: [500, 300, 200, 120, 80] }], reps: 5, samples: 1500, seed: 9,
  });
  // #517 trusts a payout boundary only from a pilot count of 44 (30 before), so the bubble rows of this table changed
  assert.equal(sha(table), '9d54dd6acb433b7f3e78e57695c1fe747f64dbdb4584123c041c7f15a6185bae');
  // the table above publishes no bubble row since #517, so a partly published one is pinned beside it
  const partly = buildErrorTable({
    cells: [{ name: 'g', players: 30, totalChips: 3000, stacks: [160, 90, 70, 120], hero: 0, prizes: [500, 300, 200, 120, 80] }], reps: 5, samples: 2000, seed: 9,
  });
  assert.ok(partly.cells[0].bubble.some((row) => row.ok > 0 && row.ok < row.reps && row.coverage95 > 0));
  assert.equal(sha(partly), '9bd5b047db6c4ab32d6a08352087d137d70b6ae765ff172143e6c5bea24a13bb');
});

test('a rare big prize that every configuration reached often but the wager almost never changed leaves the bubble factor unresolved (paired crossings)', () => {
  const rare = {
    players: 10,
    totalChips: 80102,
    table: { stacks: [100, 1], hero: 0 },
    prizes: [1000000, ...new Array(8).fill(1)],
    field: { model: 'groups', groups: [{ count: 7, stack: 10000 }, { count: 1, stack: 10001 }] },
    samples: 100000,
    seed: 15,
  };
  const deep = {
    players: 100,
    totalChips: 9900,
    table: { stacks: [100, 1], hero: 0 },
    field: { model: 'groups', groups: [{ count: 97, stack: 100 }, { count: 1, stack: 99 }] },
    prizes: [9941, ...new Array(59).fill(1)],
    samples: 5000,
    seed: 3,
  };
  for (const request of [rare, deep]) {
    const got = estimateFieldIcm(request, { forceMonteCarlo: true });
    assert.ok(got.bubble.every((b) => b.status === 'noisy' && b.bf === null && b.riskPremium === null && b.riskPremiumSe === null));
  }
});

test('the standard error of a seat is that of the observed finishes even at prizes of 4e15 that differ by 1 (variance on values relative to the first sample)', () => {
  const got = estimateFieldIcm({
    players: 10,
    totalChips: 2000000000000008,
    table: { stacks: [1000000000000000], hero: 0 },
    field: { model: 'groups', groups: [{ count: 1, stack: 1000000000000000 }, { count: 8, stack: 1 }] },
    prizes: [4000000000000001, 4000000000000000],
    samples: 1000,
    seed: 1,
  }, { forceMonteCarlo: true });
  near(got.seats[0].equity.se, Math.sqrt(0.516 * 0.484 / 999), 1e-12, 'se');
});
