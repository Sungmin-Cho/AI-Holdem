// #498 PR-C2 (DESIGN §14.3.3, §14.3.4, §14.3.10 E2, E3, E8): from solved flops to the share of the pot each class takes — the flops and
// their draws, the share of a hand, the estimates and what each may claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CLASSES, HANDS, RANGE_FLOOR, TERMS, addFlop, calibrationShares, canonicalFlop, centred, drawFlop, drawnShares, emptySums, equitiesOf, facingOf, fitCurve, flopClasses, flopPopulation,
  handClass, handIndex, handShares, joinSums, solveRange, strengthOf, termsOf,
} from '../training/preflop-solver/eqr-measure.js';
import { dealWeights } from '../training/preflop-solver/eqr-fit.js';
import { HAND_CLASSES, HAND_CLASS_INDEX, cardInt, combosOfClass, scoreCards } from '../shared/poker-eval.js';
import { flopEndsOf, reachReader } from '../training/preflop-solver/flop-ends.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree as buildPreflopTree } from '../training/preflop-solver/tree.js';
import { createSolver } from '../training/solver/cfr.js';
import { buildTree } from '../training/solver/tree.js';
import { rangeHands } from '../training/solver/ranges.js';

const near = (got, want, by, what) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got} and ${want}`);
const cardsOf = (name) => [0, 2, 4].map((at) => cardInt(name.slice(at, at + 2)));
const FLOP = new Map(flopClasses().map((flop) => [flop.name, flop]));
const flopOf = (name) => { const cards = canonicalFlop(cardsOf(name)); return [...FLOP.values()].find((flop) => flop.cards.every((card, i) => card === cards[i])); };
/** Numbers in [0, 1) that look like none in particular. */
const scatter = (...ints) => { let x = 2166136261; for (const i of ints) x = Math.imul(x ^ i, 16777619) >>> 0; x ^= x >>> 13; x = Math.imul(x, 2654435761) >>> 0; return x / 2 ** 32; };

test('E8: 1755 flops up to suits stand for 22100, whatever suits a flop is named with', () => {
  const list = flopClasses();
  assert.equal(list.length, 1755);
  assert.equal(list.reduce((sum, flop) => sum + flop.count, 0), 22100);
  assert.deepEqual([...new Set(list.map((flop) => flop.count))].sort((a, b) => a - b), [4, 12, 24]);
  assert.ok(list.every((flop, i) => i === 0 || list[i - 1].name < flop.name), 'by name');
  const one = flopOf('Kc4d4h');
  for (const name of ['Ks4h4d', '4sKd4c', '4h4cKs']) assert.equal(flopOf(name), one, name);
  assert.notEqual(flopOf('Kc4c4h'), one);
  assert.throws(() => canonicalFlop(cardsOf('KcKc4h')), { code: 'PREFLOP_SPEC_INVALID' });
});

test('E8: a draw is a flop of the population, as often as it stands for flops, and the same text draws the same one', () => {
  const without = ['Jc8c4d', '9c7d3h'].map((name) => flopOf(name).name);
  const some = flopPopulation(without);
  assert.equal(some.flops.length, 1753);
  assert.equal(some.total, 22100 - without.reduce((sum, name) => sum + FLOP.get(name).count, 0));
  const count = new Map();
  for (let k = 0; k < 6000; k += 1) { const flop = drawFlop(`a draw ${k}`, some); assert.ok(!without.includes(flop.name)); count.set(flop.count, (count.get(flop.count) ?? 0) + 1); }
  for (const size of [4, 12, 24]) near((count.get(size) ?? 0) / 6000, some.flops.filter((flop) => flop.count === size).reduce((sum, flop) => sum + flop.count, 0) / some.total, 0.02, `flops that stand for ${size}`);
  assert.equal(drawFlop('a draw 1', some), drawFlop('a draw 1', some));
  // the ends of the line the draw falls on
  const three = { flops: [{ name: 'x', count: 1 }, { name: 'y', count: 2 }], total: 3 };
  assert.deepEqual([...new Set(Array.from({ length: 60 }, (_, k) => drawFlop(`${k}`, three).name))].sort(), ['x', 'y']);
  assert.throws(() => flopPopulation(['Kc4d4h'.toUpperCase()]), { code: 'PREFLOP_SPEC_INVALID' }); // (not a canonical name: nothing would be left out)
});

test('E2: what a hand meets is the opposing weight that can be dealt beside it', () => {
  const range = Array.from({ length: CLASSES }, (_, c) => 0.1 + 0.9 * scatter(c));
  const cards = canonicalFlop(cardsOf('AsKh7h'));
  const facing = facingOf(cards, range);
  for (const [a, b] of [['Ah', 'Ad'], ['Kc', 'Kd'], ['7c', '2d'], ['Qh', 'Jh']]) {
    const [x, y] = [cardInt(a), cardInt(b)];
    let want = 0;
    if (!cards.includes(x) && !cards.includes(y)) HAND_CLASSES.forEach((name, c) => { for (const [p, q] of combosOfClass(name)) if (![x, y, ...cards].includes(p) && ![x, y, ...cards].includes(q)) want += range[c]; });
    near(facing[handIndex(x, y)], want, 1e-9, `${a}${b}`);
  }
  assert.equal(facing.filter((w) => w > 0).length, 1176);
  assert.equal(handIndex(3, 40), handIndex(40, 3));
  assert.equal(HAND_CLASSES[handClass(handIndex(cardInt('Ah'), cardInt('Kh')))], 'AKs');
});

test('E2: with nothing to bet, a class takes its equity of the pot: blockers, unlike weights, flops that stand for unlike numbers', () => {
  const POT = 7;
  const ranges = [{ AA: 1, KQs: 0.5, '76s': 0.25, '22': 0.4 }, { KK: 0.3, AKo: 1, T9s: 0.6, '22': 1 }];
  const taken = [new Float64Array(CLASSES), new Float64Array(CLASSES)];
  const met = [new Float64Array(CLASSES), new Float64Array(CLASSES)];
  const won = [new Float64Array(CLASSES), new Float64Array(CLASSES)];
  // (no ace, one, two and three of them on the flop; and a flop for each number of flops one stands for)
  const flops = ['AsAhAd', 'AsAh7c', 'AsKh2d', '9s8h7s'].map(flopOf);
  assert.deepEqual([...new Set(flops.map((flop) => flop.count))].sort((a, b) => a - b), [4, 12, 24]);
  for (const flop of flops) {
    const deck = Array.from({ length: 52 }, (_, card) => card).filter((card) => !flop.cards.includes(card));
    const hands = ranges.map((range) => rangeHands(range, flop.cards));
    const tree = buildTree({ street: 'flop', pot: POT, stack: 0, config: { bet: [0.5], raise: [], maxRaises: 0 }, deck });
    const solver = createSolver({ tree, board: flop.cards, hands });
    for (const p of [0, 1]) {
      const opp = Float64Array.from(hands[1 - p].weight);
      const facing = solver.compatibleExact(p, opp, new Float64Array(hands[p].c1.length));
      const share = handShares(solver.valuesAt(tree.root, p, opp, []), facing, POT);
      for (let i = 0; i < facing.length; i += 1) {
        const mine = [hands[p].c1[i], hands[p].c2[i]];
        const cls = hands[p].cls[i];
        // the same by hand: every opposing hand and every turn and river
        let win = 0;
        let all = 0;
        for (let j = 0; j < opp.length; j += 1) {
          const other = [hands[1 - p].c1[j], hands[1 - p].c2[j]];
          if (other.some((card) => mine.includes(card))) continue;
          const live = deck.filter((card) => !mine.includes(card) && !other.includes(card));
          let sum = 0;
          let n = 0;
          for (let t = 0; t < live.length; t += 1) for (let r = t + 1; r < live.length; r += 1) {
            const a = scoreCards([...mine, ...flop.cards, live[t], live[r]]);
            const b = scoreCards([...other, ...flop.cards, live[t], live[r]]);
            sum += a > b ? 1 : a === b ? 0.5 : 0;
            n += 1;
          }
          win += (opp[j] * sum) / n;
          all += opp[j];
        }
        near(facing[i], all, 1e-9, 'what the hand meets');
        if (all === 0) { assert.ok(Number.isNaN(share[i])); continue; }
        near(share[i], win / all, 1e-6, `${HAND_CLASSES[cls]} on ${flop.name}`);
        taken[p][cls] += flop.count * facing[i] * share[i];
        won[p][cls] += flop.count * win;
        met[p][cls] += flop.count * facing[i];
      }
    }
  }
  for (const p of [0, 1]) for (const name of Object.keys(ranges[p])) { const c = HAND_CLASS_INDEX[name]; near(taken[p][c] / met[p][c], won[p][c] / met[p][c], 1e-6, name); }
  // (the flops do not all say the same of a class: leaving out how many each stands for would show)
  assert.ok(met[0][HAND_CLASS_INDEX.AA] > 0 && met[1][HAND_CLASS_INDEX.AKo] > 0);
});

test('a range for a flop solve has a floor, four decimals and no more than 1', () => {
  const reach = new Array(CLASSES).fill(0.33335);
  reach[0] = 0;
  reach[1] = 1 + 1e-12;
  const range = solveRange(reach);
  assert.deepEqual(range.slice(0, 3), [RANGE_FLOOR, 1, 0.3334]);
  assert.throws(() => solveRange(reach.map((x, c) => (c === 3 ? -0.1 : x))), { code: 'PREFLOP_SPEC_INVALID' });
});

test('what is known of a hand without a solve: its chance against a random hand and its square, and against a range', () => {
  const cards = canonicalFlop(cardsOf('KdQh2s'));
  const { h1, h2 } = strengthOf(cards);
  assert.equal(h1.filter(Number.isFinite).length, 1176);
  const [kk, low] = [['Kh', 'Kc'], ['4c', '3c']].map(([a, b]) => handIndex(...[a, b].map((name) => cardInt(name))));
  assert.ok(h1[kk] > 0.9 && h1[low] < 0.45 && h2[kk] >= h1[kk] ** 2 && h2[low] > h1[low] ** 2);
  // every hand alike: the equity against that range is the chance against a random hand (over the runouts it is counted on)
  const even = equitiesOf(cards, [new Array(CLASSES).fill(1)])[0];
  let far = 0;
  for (let h = 0; h < HANDS; h += 1) if (Number.isFinite(even[h])) far = Math.max(far, Math.abs(even[h] - h1[h]));
  assert.ok(far > 0 && far < 0.06, `${far}`);
  const against = equitiesOf(cards, [Array.from(HAND_CLASSES, (name) => (name === 'AA' ? 1 : 0))])[0];
  assert.ok(against[kk] > 0.85 && against[low] < 0.3);
});

// ---- the estimates, on a small population ----------------------------------------------------------------------------
const NAMES = ['AsAhAd', 'AsAh7c', 'AsKh2d', '9s8h7s', '5s5h2s', 'QsJhTs', '8s3h2d'];
const POPULATION = NAMES.map(flopOf);
const TOTAL = POPULATION.reduce((sum, flop) => sum + flop.count, 0);
const reach = [0, 1].map((p) => Array.from({ length: CLASSES }, (_, c) => (scatter(c, p, 5) < 0.4 ? 0 : scatter(c, p, 7))));
const RANGES = reach.map(solveRange);
const known = POPULATION.map((flop) => {
  const strength = strengthOf(flop.cards);
  const equities = equitiesOf(flop.cards, [RANGES[1], RANGES[0]]);
  return [0, 1].map((p) => ({ count: flop.count, facing: facingOf(flop.cards, RANGES[1 - p]), strength, equity: equities[p] }));
});
const SUMS = [0, 1].map((p) => known.reduce((sums, two) => addFlop(sums, two[p].count, two[p].facing, two[p].strength, two[p].equity), emptySums()));
/** The class shares of a share of every hand on every flop, counted out. */
const truth = (p, share) => {
  const taken = new Float64Array(CLASSES);
  const met = new Float64Array(CLASSES);
  known.forEach((two, f) => { for (let h = 0; h < HANDS; h += 1) if (two[p].facing[h] > 0) { const w = two[p].count * two[p].facing[h]; taken[handClass(h)] += w * share(f, h); met[handClass(h)] += w; } });
  return taken.map((x, c) => x / met[c]);
};
const solvedAs = (p, share) => known.map((two, f) => ({ ...two[p], share: Float64Array.from({ length: HANDS }, (_, h) => share(f, h)) }));
const farthest = (a, b) => a.reduce((most, x, c) => Math.max(most, Math.abs(x - b[c])), 0);

test('E3: with every flop solved the calibration is the plain mean, whatever the shares and the curve', () => {
  const wild = (f, h) => 1.3 * scatter(f, h, 1);
  const want = truth(0, wild);
  assert.ok(farthest(calibrationShares(SUMS[0], solvedAs(0, wild)), want) < 1e-9);
  const wrong = Float64Array.from({ length: TERMS }, (_, k) => scatter(k, 3) - 0.5);
  assert.ok(farthest(calibrationShares(SUMS[0], solvedAs(0, wild), wrong), want) < 1e-9);
});

test('E3: shares that follow the curve are found from some of the flops', () => {
  const curve = Float64Array.from({ length: TERMS }, (_, k) => (scatter(k, 9) - 0.5) / (1 + k));
  const x = new Float64Array(TERMS);
  const smooth = (f, h) => { const { strength, equity } = known[f][1]; termsOf(strength.h1[h], strength.h2[h], equity[h], x); return x.reduce((sum, term, k) => sum + term * curve[k], 0); };
  const some = solvedAs(1, smooth).slice(2, 6);
  assert.ok(farthest(calibrationShares(SUMS[1], some), truth(1, smooth)) < 1e-5);
  assert.ok(fitCurve(some).every(Number.isFinite));
});

test('E3: a drawn flop is right on average however wrong the curve is, and still is when both players are moved to take the pot between them', () => {
  // every pair of hands splits the pot its own way, some classes far better than others: what the two take adds up to the pot on every flop
  const split = (f, a, b) => 1.1 * scatter(handClass(a), 77) - 0.4 * scatter(handClass(b), 78) + 0.3 * scatter(f, a, b);
  const shares = known.map((two, f) => {
    const { cards } = POPULATION[f];
    const live = Array.from({ length: HANDS }, (_, h) => h).filter((h) => two[0].facing[h] > 0);
    const hold = new Map(live.map((h) => [h, combosAt(h)]));
    const out = [new Float64Array(HANDS).fill(NaN), new Float64Array(HANDS).fill(NaN)];
    const got = [new Float64Array(HANDS), new Float64Array(HANDS)];
    for (const a of live) {
      const [a1, a2] = hold.get(a);
      for (const b of live) {
        const [b1, b2] = hold.get(b);
        if (a1 === b1 || a1 === b2 || a2 === b1 || a2 === b2) continue;
        const x = split(f, a, b);
        got[0][a] += RANGES[1][handClass(b)] * x;
        got[1][b] += RANGES[0][handClass(a)] * (1 - x);
      }
    }
    for (const p of [0, 1]) for (const h of live) out[p][h] = got[p][h] / two[p].facing[h];
    assert.ok(cards.length === 3);
    return out;
  });
  const share = [0, 1].map((p) => (f, h) => shares[f][p][h]);
  const want = [0, 1].map((p) => truth(p, share[p]));
  const wrong = [0, 1].map((p) => Float64Array.from({ length: TERMS }, (_, k) => (scatter(k, p, 21) - 0.5) / 3));
  const solved = [0, 1].map((p) => solvedAs(p, share[p]));
  const draws = POPULATION.map((_, f) => [0, 1].map((p) => drawnShares(SUMS[p], TOTAL, solved[p][f], wrong[p])));
  const expected = (list) => [0, 1].map((p) => want[p].map((_, c) => list.reduce((sum, two, f) => sum + (POPULATION[f].count / TOTAL) * two[p][c], 0)));
  expected(draws).forEach((mean, p) => assert.ok(farthest(mean, want[p]) < 1e-9, `player ${p}`));
  // the true shares take the pot by the weights the moving uses (the solve's own ranges, the same flops) ...
  assert.ok(Math.abs(centred(want, RANGES, SUMS).moved) < 1e-9);
  const moved = draws.map((two) => centred(two, RANGES, SUMS));
  assert.ok(moved.some((one) => Math.abs(one.moved) > 1e-3), 'the draws are moved');
  for (const [f, one] of moved.entries()) {
    assert.ok(Math.abs(centred(one.shares, RANGES, SUMS).moved) < 1e-12, 'the two take the pot');
    // (both by the same amount)
    for (const p of [0, 1]) near(one.shares[p][17] - draws[f][p][17], one.moved, 1e-12, `player ${p}`);
  }
  // ... so moving a draw changes nothing on average
  expected(moved.map((one) => one.shares)).forEach((mean, p) => assert.ok(farthest(mean, want[p]) < 1e-9, `player ${p} moved`));
  // (by the weights of the deals before the flop, without the floor, they do not take the pot: those are not for this)
  const model = { classes: CLASSES, W: Float64Array.from({ length: CLASSES * CLASSES }, (_, cell) => pairCount(Math.floor(cell / CLASSES), cell % CLASSES)) };
  const w = dealWeights(model, reach);
  const taken = [0, 1].reduce((sum, p) => sum + w[p].reduce((part, x, c) => part + x * want[p][c], 0), 0);
  assert.ok(Math.abs(taken - 1) > 1e-4, `${taken}`);
});

test('the sums of the parts of the flops are the sums of the flops', () => {
  const parts = [[0, 3, 6], [1, 4], [2, 5]].map((part) => part.reduce((sums, f) => addFlop(sums, known[f][0].count, known[f][0].facing, known[f][0].strength, known[f][0].equity), emptySums()));
  const all = joinSums(parts);
  assert.ok(farthest(all.mass, SUMS[0].mass) < 1e-6 && farthest(all.terms, SUMS[0].terms) < 1e-6);
});

const COMBOS = Array.from({ length: HANDS }, () => null);
for (let a = 0; a < 52; a += 1) for (let b = a + 1; b < 52; b += 1) COMBOS[handIndex(a, b)] = [a, b];
function combosAt(h) { return COMBOS[h]; }
/** How many ways two classes can be dealt together. */
function pairCount(a, b) {
  let n = 0;
  for (const [x, y] of combosOfClass(HAND_CLASSES[a])) for (const [u, v] of combosOfClass(HAND_CLASSES[b])) if (x !== u && x !== v && y !== u && y !== v) n += 1;
  return n;
}

test('the flop ends of a preflop tree, by hand: who acts first, the pot with what the others left in it, the shorter of the two stacks; and each seat\'s way there', () => {
  const treeOf = (stacks, ante) => { const { spec, tables } = resolveSpec({ schema: 1, seats: stacks.length, stacks: stacks.map((bb) => bb * 100), ante }); return buildPreflopTree(spec, tables); };
  const end = (stacks, ante, history) => { const { seats, pot, behind, potType } = flopEndsOf(treeOf(stacks, ante)).find((one) => one.history === history); return [seats, pot, behind, potType]; };
  assert.deepEqual(end([40, 40], 100, '0l 1k'), [[1, 0], 300, 3800, 0], 'heads up the big blind acts first');
  assert.deepEqual(end([40, 40, 40], 100, '0r210 1c 2f'), [[1, 0], 620, 3790, 1], 'the small blind before the button; the big blind and its ante are in the pot');
  assert.deepEqual(end([60, 25, 80], 0, '0r230 1f 2c'), [[2, 0], 510, 5770, 1]);
  const tree = treeOf([40, 40], 100);
  const strategy = new Float64Array(tree.edges * CLASSES);
  for (const node of tree.nodes) node.actions.forEach((code, i) => strategy.fill(code === 'c' ? 0.5 : code === 'r300' ? 0.25 : 0.1, (node.edge0 + i) * CLASSES, (node.edge0 + i + 1) * CLASSES));
  const reachOf = reachReader({ hashes: { model: { classes: CLASSES } }, nodes: tree.nodes, strategy }, 2);
  assert.deepEqual(reachOf('0r300 1c').map((row) => [row[0], row[168]]), [[0.25, 0.25], [0.5, 0.5]]);
  // a seat that acts twice: both of its actions
  assert.deepEqual(reachOf('0l 1r350 0c').map((row) => row[0]), [0.1 * 0.5, 0.1]);
});

test('E3: the curve is the nearest one to the shares, with nothing held against its terms; flops that leave a term open fix no curve', () => {
  // shares made of one high term alone are found as that term alone
  const flop = flopOf('As8d2c');
  const strength = strengthOf(flop.cards);
  const range = new Array(CLASSES).fill(1);
  const [equity] = equitiesOf(flop.cards, [range]);
  const facing = facingOf(flop.cards, range);
  for (const term of [6, 12, 18]) {
    const x = new Float64Array(TERMS);
    const share = Float64Array.from({ length: HANDS }, (_, h) => (facing[h] > 0 ? termsOf(strength.h1[h], strength.h2[h], equity[h], x)[term] : NaN));
    const curve = fitCurve([{ count: 1, facing, share, strength, equity }]);
    curve.forEach((value, k) => near(value, k === term ? 1 : 0, 1e-7, `term ${k} of shares that are term ${term}`));
  }
  const flat = { h1: strength.h1.map((v) => (Number.isNaN(v) ? v : 0.5)), h2: strength.h2.map((v) => (Number.isNaN(v) ? v : 0.3)) };
  assert.throws(() => fitCurve([{ count: 1, facing, share: facing.map((v) => (v > 0 ? 0.5 : NaN)), strength: flat, equity }]), /do not fix the curve/);
});

test('E3: shares that no curve goes through: the nearest one leaves nothing along any term, each hand weighted by what it meets', () => {
  const flop = flopOf('Kd9d4s');
  const strength = strengthOf(flop.cards);
  const range = Array.from({ length: CLASSES }, (_, c) => 0.05 + scatter(c, 3));
  const [equity] = equitiesOf(flop.cards, [range]);
  const facing = facingOf(flop.cards, range).map((w, h) => w * (0.2 + scatter(h, 4)));
  const share = Float64Array.from({ length: HANDS }, (_, h) => (facing[h] > 0 ? scatter(h, 9) : NaN));
  const curve = fitCurve([{ count: 1, facing, share, strength, equity }]);
  const x = new Float64Array(TERMS);
  const along = [0, 1, 2].map(() => new Float64Array(TERMS));
  for (let h = 0; h < HANDS; h += 1) {
    if (!(facing[h] > 0)) continue;
    termsOf(strength.h1[h], strength.h2[h], equity[h], x);
    const left = share[h] - x.reduce((sum, v, k) => sum + v * curve[k], 0);
    for (let k = 0; k < TERMS; k += 1) { along[0][k] += facing[h] * left * x[k]; along[1][k] += left * x[k]; along[2][k] += facing[h] * facing[h] * left * x[k]; }
  }
  const total = facing.reduce((a, b) => a + b, 0);
  assert.ok(along[0].every((v) => Math.abs(v) < 1e-9 * total), 'by the weight it is given');
  assert.ok(along[1].some((v) => Math.abs(v) > 1e-3) && along[2].some((v) => Math.abs(v) > 1e-3 * total), 'and by no other');
});
