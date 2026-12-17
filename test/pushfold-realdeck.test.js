// #413 PR-B2c: the real-deck diagnostic (training/pushfold/pf-deals.js, pf-realdeck.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  HAND_CLASSES, classOfCards, combosOfClass, scoreCards,
} from '../shared/poker-eval.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { buildGame, PushFoldError } from '../training/pushfold/pf-game.js';
import { dealHands, domainOf, forEachDeal } from '../training/pushfold/pf-deals.js';
import { createSettler, realDeckCheck } from '../training/pushfold/pf-realdeck.js';
import { createIndependentSolver } from '../training/pushfold/pf-indep.js';
import { buildIndependentModel } from '../training/pushfold/pf-model.js';
import { ledgerLeaves, ledgerNetsScaled, leafBits, SCALE } from './helpers/pushfold-ledger.mjs';
import { prng } from './helpers/pushfold-fixtures.mjs';

const codeOf = (e) => e instanceof PushFoldError && e.code;
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const pairTable = openAllin2(pairBytes, createHash('sha256').update(pairBytes).digest('hex'));

/** The stream written out again from its definition: SHA-256 of "domain|counter", big-endian words, partial Fisher-Yates. */
function referenceDeals(players, count, role, seed) {
  const domain = domainOf(role, players, seed);
  let counter = 0;
  let words = [];
  const word = () => {
    if (words.length === 0) {
      const digest = createHash('sha256').update(`${domain}|${counter}`).digest();
      counter += 1;
      words = Array.from({ length: 8 }, (_, i) => digest.readUInt32BE(i * 4));
    }
    return words.shift();
  };
  const below = (k) => {
    const limit = 2 ** 32 - (2 ** 32 % k);
    for (;;) { const x = word(); if (x < limit) return x % k; }
  };
  const out = [];
  for (let d = 0; d < count; d += 1) {
    const deck = [...Array(52).keys()];
    for (let i = 0; i < 2 * players + 5; i += 1) { const j = i + below(52 - i); [deck[i], deck[j]] = [deck[j], deck[i]]; }
    out.push(deck.slice(0, 2 * players + 5));
  }
  return out;
}

test('the deal stream is the SHA-256 counter stream of the design: big-endian words, partial shuffle, roles apart', () => {
  for (const players of [2, 5, 9]) {
    const want = referenceDeals(players, 40, 'check-a', 7);
    const got = [];
    forEachDeal({ players, count: 40, role: 'check-a', seed: 7 }, (cards) => got.push([...cards]));
    assert.deepEqual(got, want);
    const hands = dealHands({ players, count: 40, role: 'check-a', seed: 7 });
    want.forEach((cards, d) => {
      for (let s = 0; s < players; s += 1) {
        assert.equal(HAND_CLASSES[hands.classes[d * players + s]], classOfCards([cards[2 * s], cards[2 * s + 1]]));
        assert.equal(hands.scores[d * players + s], scoreCards([cards[2 * s], cards[2 * s + 1], ...cards.slice(2 * players)]));
      }
      assert.equal(new Set(cards).size, cards.length, 'no card is dealt twice');
    });
  }
  const a = dealHands({ players: 4, count: 200, role: 'check-a', seed: 3 });
  const b = dealHands({ players: 4, count: 200, role: 'check-b', seed: 3 });
  const c = dealHands({ players: 4, count: 200, role: 'check-a', seed: 4 });
  const again = dealHands({ players: 4, count: 200, role: 'check-a', seed: 3 });
  assert.deepEqual(a, again);
  assert.notDeepEqual(a.classes, b.classes);
  assert.notDeepEqual(a.classes, c.classes);
  assert.notEqual(domainOf('check-a', 4, 3), domainOf('check-b', 4, 3));
});

test('the deal stream refuses what it cannot deal', () => {
  const bad = [
    { players: 1, count: 2, role: 'check-a', seed: 0 }, { players: 10, count: 2, role: 'check-a', seed: 0 },
    { players: 3, count: 0, role: 'check-a', seed: 0 }, { players: 3, count: 2 ** 23, role: 'check-a', seed: 0 },
    { players: 3, count: 2, role: 'solve', seed: 0 }, { players: 3, count: 2, role: 'check-a', seed: -1 },
    { players: 3, count: 2, role: 'check-a', seed: 0, fractions: new Float64Array(169).fill(1) },
    { players: 3, count: 2, role: 'check-a', seed: 0, opener: 0, fractions: new Float64Array(169) },
    { players: 3, count: 2, role: 'check-a', seed: 0, opener: 5, fractions: new Float64Array(169).fill(1) },
    { players: 3, count: 2, role: 'check-a', seed: 0, opener: 0, fractions: new Float64Array(168).fill(1) },
    { players: 3, count: 2, role: 'check-a', seed: 0, opener: 0, fractions: Float64Array.from({ length: 169 }, (_, c) => (c === 0 ? 1 : c === 1 ? 1e-25 : 0)) },
  ];
  for (const options of bad) assert.throws(() => forEachDeal(options, () => {}), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(options).slice(0, 80));
});

test('the deal streams are pinned by digest: a change of the domain or of the draw is a change of every diagnostic', () => {
  const digest = (options) => { const h = createHash('sha256'); forEachDeal(options, (cards) => h.update(Uint8Array.from(cards))); return h.digest('hex'); };
  const f = new Float64Array(169); f[0] = 1; f[1] = 0.5; f[14] = 0.25;
  assert.equal(digest({ players: 4, count: 200, role: 'check-a', seed: 7 }), '6062d6f34eb580ed01fa90d49c6e4eaea12283c41019ba633dfa8680fd405fb7');
  assert.equal(digest({ players: 9, count: 100, role: 'check-b', seed: 0 }), '2968c4f99b32844c197c62e94c1781e7c893d20541aa9cda23e60909b4a52fb5');
  assert.equal(digest({
    players: 3, count: 200, role: 'check-a', seed: 3, opener: 1, fractions: f,
  }), '6d39e903e8e2cf12f005bcb3181382fc959c69220a96778d4473922eb253949d');
});

test('a range of the tiniest fractions is drawn in its proportions: the sum is scaled before it is cut', () => {
  // AA weighs 1 unit of the smallest number, KK 2 units: AA has 6 combos and KK 6, so AA is drawn 1/3 of the time. An unscaled
  // running sum of such numbers would round every draw to a whole unit and give AA only 5.5/18 of the draws
  const f = new Float64Array(169);
  f[HAND_CLASSES.indexOf('AA')] = Number.MIN_VALUE;
  f[HAND_CLASSES.indexOf('KK')] = 2 * Number.MIN_VALUE;
  const { classes } = dealHands({ players: 2, count: 30000, role: 'check-a', seed: 4, opener: 0, fractions: f });
  let aces = 0;
  for (let d = 0; d < 30000; d += 1) if (classes[d * 2] === HAND_CLASSES.indexOf('AA')) aces += 1;
  const sigma = Math.sqrt((1 / 3) * (2 / 3) / 30000);
  assert.ok(Math.abs(aces / 30000 - 1 / 3) < 5 * sigma, `AA drawn ${aces / 30000}`);
});

test('the diagnostic refuses opening fractions that are not numbers, before it converts them', () => {
  const spec = { players: 2, sb: 50, bb: 100, stacks: [1000, 1000], open: { seat: 0, chips: 250, openPct: 30 } };
  const act = new Array(169).fill(1);
  const fractions = new Array(169).fill(null); fractions[0] = '1';
  const nodes = buildGame(spec).nodes.map((node) => ({ key: node.key, act }));
  const good = new Array(169).fill(0); good[0] = 1;
  assert.doesNotThrow(() => realDeckCheck(spec, { nodes, open: { fractions: good } }, { deals: 4 })); // the rows are fine: only the fractions are refused below
  assert.throws(() => realDeckCheck(spec, { nodes, open: { fractions } }, { deals: 4 }), (e) => codeOf(e) === 'PF_SPEC_INVALID');
});

test('dealHands refuses dimensions it cannot allocate, before it allocates', () => {
  for (const options of [{ players: 4, count: -1 }, { players: 4, count: 2 ** 23 }, { players: 1, count: 4 }, { players: 4, count: 1.5 }, { players: 4, count: Infinity }]) {
    assert.throws(() => dealHands({ ...options, role: 'check-a', seed: 0 }), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(options));
  }
});

test('an opener is drawn from its range directly, however small the fractions are', () => {
  const only = (cls, value) => { const f = new Float64Array(169); f[HAND_CLASSES.indexOf(cls)] = value; return f; };
  for (const value of [1, 1.7e-10, Number.MIN_VALUE]) {
    const hands = dealHands({
      players: 4, count: 300, role: 'check-a', seed: 1, opener: 2, fractions: only('AA', value),
    });
    for (let d = 0; d < 300; d += 1) assert.equal(hands.classes[d * 4 + 2], 0, `opener holds AA (fraction ${value})`);
  }
  const f = only('AA', 1); f[HAND_CLASSES.indexOf('KK')] = 0.25;
  const n = 20000;
  const hands = dealHands({
    players: 3, count: n, role: 'check-b', seed: 9, opener: 0, fractions: f,
  });
  let aa = 0; let kk = 0;
  for (let d = 0; d < n; d += 1) { const c = hands.classes[d * 3]; if (c === 0) aa += 1; else if (c === HAND_CLASSES.indexOf('KK')) kk += 1; else assert.fail(`class ${c}`); }
  assert.ok(Math.abs(aa / n - 0.8) < 0.015, `AA share ${aa / n} (want 0.8)`);
  // a common power-of-two scale leaves every deal as it was
  const scaled = new Float64Array(f.map((x) => x * 2 ** -40));
  assert.deepEqual(dealHands({
    players: 3, count: 500, role: 'check-b', seed: 9, opener: 0, fractions: scaled,
  }), dealHands({
    players: 3, count: 500, role: 'check-b', seed: 9, opener: 0, fractions: f,
  }));
  // the other seats and the board come from the 50 cards the opener left
  forEachDeal({
    players: 4, count: 300, role: 'check-a', seed: 2, opener: 1, fractions: new Float64Array(169).fill(1),
  }, (cards) => { assert.equal(new Set(cards).size, cards.length); });
  // every combo of an opening range is reachable: all 1326 combos weigh the same with a full range
  const seen = new Set();
  forEachDeal({
    players: 2, count: 12000, role: 'check-a', seed: 5, opener: 0, fractions: new Float64Array(169).fill(1),
  }, (cards) => seen.add(Math.min(cards[0], cards[1]) * 52 + Math.max(cards[0], cards[1])));
  assert.ok(seen.size > 1100, `${seen.size} different opening combos`);
});

test('the settlement cache keys are one-to-one over (end state, pattern) and the cached payoff is the settlement', () => {
  const game = buildGame({
    players: 5, sb: 50, bb: 100, ante: 50, stacks: [1500, 1500, 900, 1500, 1500],
  });
  const settler = createSettler(game, undefined);
  // every weak ordering of the seats in the pot, as dense scores
  const keys = new Set();
  let count = 0;
  const { leaves, setup } = ledgerLeaves({
    players: 5, sb: 50, bb: 100, ante: 50, stacks: [1500, 1500, 900, 1500, 1500],
  });
  const byBits = new Map(leaves.map((leaf) => [leafBits(leaf), leaf]));
  game.terminals.forEach((t, ti) => {
    const seats = [...Array(5).keys()].filter((s) => (t.inMask >> s) & 1);
    const scores = new Array(5).fill(0);
    const visit = (i) => {
      if (i < seats.length) { for (let v = 0; v < seats.length; v += 1) { scores[seats[i]] = v * 3 + 1; visit(i + 1); } return; }
      const pattern = settler.patternOf(ti, scores);
      assert.ok(pattern < 1e9);
      keys.add(settler.keyOf(ti, pattern));
      count += 1;
      // equal patterns are equal payoffs, and the cached value is the ledger's chips
      const ranks = scores.map((x) => -x);
      const want = ledgerNetsScaled(setup, byBits.get(t.bits), ranks).map((v) => v / SCALE);
      assert.deepEqual(Array.from(settler.payoff(ti, scores)), want);
    };
    visit(0);
  });
  // different (terminal, pattern) pairs must have different keys: the same pattern in two end states differs
  const patterns = new Set();
  game.terminals.forEach((t, ti) => { patterns.add(settler.keyOf(ti, 0)); patterns.add(settler.keyOf(ti, 1)); });
  assert.equal(patterns.size, game.terminals.length * 2);
  assert.ok(keys.size < count && keys.size > game.terminals.length, `${keys.size} keys for ${count} score vectors`);
  // the former prototype key (terminal * 10 + digit count) collided; this one never leaves its terminal's block
  for (const key of keys) assert.ok(game.terminals.some((_, ti) => key >= ti * 1e10 && key < ti * 1e10 + 1e9));
  const rand = prng(11);
  const icm = createSettler(game, { kind: 'icm', prizes: [50, 30, 20] });
  game.terminals.forEach((t, ti) => {
    for (let k = 0; k < 4; k += 1) {
      const scores = Array.from({ length: 5 }, () => Math.floor(rand() * 4));
      assert.deepEqual(Array.from(icm.payoff(ti, scores)), Array.from(icm.direct(ti, scores)));
      assert.deepEqual(Array.from(icm.payoff(ti, scores)), Array.from(icm.direct(ti, scores)), 'a second read comes from the cache and is the same');
    }
  });
});

// ---- heads-up: the hold-out estimate against the exact gain of the table ----
test('heads-up all-in strategies: the hold-out estimate matches the exact gain of the pair table within its standard error', () => {
  const S = 1000;
  const weight = HAND_CLASSES.map((c) => combosOfClass(c).length / 1326);
  const exact = [0, 0];
  for (let c = 0; c < 169; c += 1) {
    let num = 0; let den = 0;
    for (let b = 0; b < 169; b += 1) {
      const x = pairTable.lookup(c, b);
      if (x.combos === 0) continue;
      num += x.combos * S * ((2 * x.win + x.tie) / x.total - 1);
      den += x.combos;
    }
    const value = num / den; // all-in value of class c against a calling range of everything (by symmetry for both seats)
    exact[0] += weight[c] * Math.max(0, -50 - value) / 100; // the small blind should fold the classes that lose more than the blind
    exact[1] += weight[c] * Math.max(0, -100 - value) / 100; // the big blind should fold the classes that lose more than the big blind
  }
  const ones = new Array(169).fill(1);
  const spec = { players: 2, sb: 50, bb: 100, stacks: [1000, 1000] };
  const result = { nodes: [{ key: '0:', act: ones }, { key: '1:1', act: ones }] };
  const out = realDeckCheck(spec, result, { deals: 2 ** 17, seed: 1 });
  assert.equal(out.method, 'hold-out');
  assert.equal(out.deals, 2 ** 17);
  for (const seat of [0, 1]) {
    assert.ok(out.stdErr[seat] > 0.003 && out.stdErr[seat] < 0.05, `se ${out.stdErr[seat]}`);
    // one fixed policy chosen on other deals: its gain is at most the best response's, and close to it
    assert.ok(out.perSeat[seat] <= exact[seat] + 5 * out.stdErr[seat], `seat ${seat}: ${out.perSeat[seat]} vs ${exact[seat]}`);
    assert.ok(out.perSeat[seat] >= exact[seat] - 5 * out.stdErr[seat] - 0.02, `seat ${seat}: ${out.perSeat[seat]} vs ${exact[seat]}`);
    assert.ok(out.plugIn[seat] >= out.perSeat[seat] - 5 * out.stdErr[seat], 'the plug-in statistic is the one that is biased upwards');
  }
  assert.equal(out.max, Math.max(...out.perSeat));
  assert.deepEqual(out.outsideModel, [0, 0]);
  assert.equal(out.top.length, 2);
  assert.deepEqual(realDeckCheck(spec, result, { deals: 2 ** 17, seed: 1 }), out, 'the same input gives the same numbers');
  assert.notDeepEqual(realDeckCheck(spec, result, { deals: 2 ** 12, seed: 2 }).perSeat, realDeckCheck(spec, result, { deals: 2 ** 12, seed: 3 }).perSeat);
});

test('a profitable entry beyond the cap is reported as outsideModel', () => {
  // three seats, 10 BB: the model has the cap 2, so the big blind never meets a pot of two all-ins; in the real game it may
  const spec = { players: 3, sb: 50, bb: 100, stacks: [1000, 1000, 1000], maxIn: 2 };
  const ones = new Array(169).fill(1);
  const result = { nodes: [{ key: '0:', act: ones }, { key: '1:1', act: ones }, { key: '1:0', act: ones }, { key: '2:01', act: ones }, { key: '2:10', act: ones }] };
  const out = realDeckCheck(spec, result, { deals: 2 ** 15, seed: 4 });
  // the big blind folds to two all-ins ('2:11' is not in the result); calling the best hands is worth much more than the blind
  assert.ok(out.outsideModel[2] > 0.05, `outside ${out.outsideModel[2]}`);
  assert.ok(out.perSeat[2] >= out.outsideModel[2] - 1e-12);
  assert.equal(out.outsideModel[0], 0);
  assert.equal(out.top[0].key, '2:11');
  assert.equal(out.top[0].inModel, false);
  // the rows are exactly the decisions of the solved game: a missing one is an error, not a fold, and what the cap took away is not asked for
  const asked = (nodes, extra = {}) => () => realDeckCheck({ ...spec, ...extra }, { nodes }, { deals: 64 });
  const refused = (e) => codeOf(e) === 'PF_SPEC_INVALID';
  assert.throws(asked(result.nodes.slice(1)), refused, 'the root row is missing');
  assert.throws(asked(result.nodes.slice(0, 4)), refused, 'a row of the capped tree is missing');
  assert.throws(asked([...result.nodes, result.nodes[0]]), refused, 'two rows for one node');
  assert.throws(asked([...result.nodes, { key: '2:11', act: ones }]), refused, 'a row for a node the cap took away');
  assert.throws(asked([{ key: '0:' }, ...result.nodes.slice(1)]), refused, 'a row without its probabilities is not a fold');
  assert.throws(asked([{ key: '0:', act: ones.map(String) }, ...result.nodes.slice(1)]), refused, 'strings are not probabilities');
  assert.throws(asked(result.nodes, { maxIn: undefined }), refused, 'the same rows are not a result of the uncapped game');
});

test('the diagnostic refuses what it cannot read', () => {
  const spec = { players: 2, sb: 50, bb: 100, stacks: [1000, 1000] };
  const ok = { nodes: [{ key: '0:', act: new Array(169).fill(1) }, { key: '1:1', act: new Array(169).fill(1) }] };
  assert.doesNotThrow(() => realDeckCheck(spec, ok, { deals: 4 }));
  for (const [s, r, o] of [
    [spec, ok, { deals: 1 }], [spec, ok, { deals: 2.5 }], [spec, ok, { deals: 2 ** 23 }], [spec, null, {}], [spec, {}, {}],
    [spec, { nodes: [{ key: '9:', act: new Array(169).fill(1) }] }, { deals: 4 }],
    [spec, { nodes: [{ key: '0:', act: new Array(10).fill(1) }, ok.nodes[1]] }, { deals: 4 }],
    [spec, { nodes: [{ key: '0:', act: new Array(169).fill(2) }, ok.nodes[1]] }, { deals: 4 }],
    [spec, { nodes: [ok.nodes[0]] }, { deals: 4 }],
    [{ ...spec, open: { seat: 0, chips: 250, openPct: 30 } }, ok, { deals: 4 }],
    [spec, { ...ok, open: { fractions: new Array(169).fill(1) } }, { deals: 4 }],
  ]) assert.throws(() => realDeckCheck(s, r, o), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(o));
  const frozen = JSON.stringify(ok);
  realDeckCheck(spec, ok, { deals: 8 });
  assert.equal(JSON.stringify(ok), frozen);
});

test('a solved model strategy has no large real-deck gain: 4 seats at 15 BB with the pair table', () => {
  const model = buildIndependentModel({ pairTable });
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2, maxIterations: 3000,
  };
  const solver = createIndependentSolver(spec, model);
  solver.step(3000);
  const result = solver.result();
  assert.equal(result.converged, true);
  const out = realDeckCheck(spec, result, { deals: 2 ** 16, seed: 1 });
  for (let s = 0; s < 4; s += 1) {
    assert.ok(Number.isFinite(out.perSeat[s]) && out.stdErr[s] > 0);
    assert.ok(out.perSeat[s] < 0.1, `seat ${s}: ${out.perSeat[s]}`);
  }
});

test('the standard error of nearly constant paired differences is not lost to cancellation', () => {
  // seat 0 shoves with probability 0.101005 for AA and 0.101 for every other class, and everybody else always folds:
  // the only differences between the policy and its best replacement come from the 61 deals with AA in 16,384, and are tiny
  const spec = { players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2 };
  const nodes = buildGame(spec).nodes.map((node) => ({
    key: node.key,
    act: node.key === '0:' ? Array.from({ length: 169 }, (_, c) => (c === HAND_CLASSES.indexOf('AA') ? 0.101005 : 0.101)) : new Array(169).fill(0),
  }));
  const out = realDeckCheck(spec, { nodes }, { deals: 16384, seed: 0 });
  assert.ok(out.stdErr[0] > 0, `stdErr ${out.stdErr[0]}`);
  assert.ok(out.stdErr[0] < 1e-6);
});

test('with an open the diagnostic takes the opening fractions of the result and conditions the deals on them', () => {
  const model = buildIndependentModel({ pairTable });
  const fractions = new Float64Array(169);
  fractions.fill(0, 0, 169);
  for (const cls of ['AA', 'KK', 'QQ', 'AKs', 'AKo']) fractions[HAND_CLASSES.indexOf(cls)] = 1;
  const spec = {
    players: 4, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 2, open: { seat: 0, chips: 250, openPct: 4 },
  };
  const solver = createIndependentSolver(spec, model, { opening: fractions });
  solver.step(200);
  const result = solver.result();
  assert.deepEqual(result.open.fractions, Array.from(fractions));
  const out = realDeckCheck(spec, result, { deals: 2 ** 14, seed: 6 });
  assert.equal(out.perSeat.length, 4);
  assert.ok(out.perSeat.every(Number.isFinite));
  assert.deepEqual(out, realDeckCheck(spec, result, { deals: 2 ** 14, seed: 6 }));
});
