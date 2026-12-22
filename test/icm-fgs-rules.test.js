// #472 PR-B: the rules of the future game simulation that need no rollout: input, depth 0, seating and button, whole-chip
// settlement, the keyed random streams and the topology check of the solve spec.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { icmEquities } from '../shared/icm.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { createRngFromWords } from '../training/icm/prng.js';
import { FGS_LIMITS, FgsError, fgs, fgsDecision, fgsRules } from '../training/icm/fgs.js';

const dir = new URL('../training/data/', import.meta.url);
const pairTable = openAllin2(
  fs.readFileSync(new URL('allin2-v1.bin', dir)),
  fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0],
);
const level = [{ sb: 50, bb: 100, ante: 0 }];
const base = {
  stacks: [1000, 1000, 1000], button: 0, depth: 1, prizes: [50, 30, 20], samples: 100, seed: 5, blinds: level, pairTable,
};
const near = (a, b, tolerance, message) => assert.ok(Math.abs(a - b) <= tolerance, `${message ?? ''} ${a} vs ${b}`);
const refuses = (fn, code, pattern) => assert.throws(fn, (error) => error instanceof FgsError && error.code === code && (pattern === undefined || pattern.test(error.message)), `${code} ${pattern ?? ''}`);

test('depth 0 is icmEquities itself, bit for bit, on any input icmEquities takes (no table, no blinds, a huge pool)', () => {
  for (const [stacks, prizes] of [
    [[1000, 1000, 1000], [50, 30, 20]],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9], [40, 25, 15, 10, 6, 4]],
    [[1234567, 890123, 456789], [3e15, 2e15, 1e15]],
    [[5, 5], [1]],
  ]) {
    const out = fgs({ stacks, button: 0, depth: 0, prizes });
    const expected = icmEquities(stacks, prizes);
    assert.deepEqual(out.values.map((v) => v.value), [...expected]);
    assert.ok(out.values.every((v) => v.se === 0));
    assert.equal(out.samples, 0);
    assert.equal(out.solves, 0);
    assert.equal(out.lowCoverage, false);
  }
});

test('depth 0 carries no resolution (it is exact by the definition of the shared ICM); every depth of 1 or more does', () => {
  const request = { ...base, stacks: [1000, 700, 300] };
  assert.ok(fgs({ ...request, depth: 0 }).values.every((row) => !('resolution' in row)));
  assert.ok(fgs(request).values.every((row) => row.resolution > 0));
});

test('a seat exactly 16 times nearer to first prize than to the floor is still valued above the floor, not as what it falls short of first', () => {
  // two seats of 16 to 1 with one prize of 17: the table value of the leader is 16, and 16 * (17 - 16) is 16
  const stacks = [1600, 100];
  const prizes = [17];
  assert.deepEqual([...icmEquities(stacks, prizes)], [16, 1]);
  const [leader, short] = fgs({ ...base, stacks, prizes }).values;
  // above the floor the leader's values reach 17, so its noise bound is many times the short stack's; as a shortfall they
  // would reach 2 and the two bounds would be alike
  assert.ok(leader.resolution > 5 * short.resolution, `${leader.resolution} vs ${short.resolution}`);
});

test('the request is checked: shape, ranges, the prize pool of a rollout, the pair table and the decision fields', () => {
  refuses(() => fgs(null), 'FGS_INVALID');
  refuses(() => fgs({ ...base, stacks: [1000] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, stacks: new Array(10).fill(1000) }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, stacks: [1000, 0, 1000] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, stacks: [1000, 1000.5, 1000] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, stacks: [2 ** 39, 2 ** 39, 1] }), 'FGS_INVALID', /at most/);
  refuses(() => fgs({ ...base, button: 3 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, depth: 9 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, depth: -1 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, prizes: [20, 30, 50] }), 'FGS_INVALID', /lower place/);
  refuses(() => fgs({ ...base, prizes: [0, 0, 0] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, prizes: [50, 30, 20, 10] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, samples: 99 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, samples: 20001 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, maxSolves: 0 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, maxSolves: 201 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, seed: -1 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, seed: 2 ** 32 }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, pairTable: undefined }), 'FGS_INVALID', /pair table/);
  refuses(() => fgs({ ...base, pairTable: {} }), 'FGS_INVALID', /pair table/);
  refuses(() => fgs({ ...base, blinds: [{ sb: 100, bb: 100 }] }), 'FGS_INVALID');
  refuses(() => fgs({ ...base, blinds: [] }), 'FGS_INVALID');
  const hero = {
    ...base, hero: 1, hand: 'AA', history: '1',
  };
  refuses(() => fgsDecision({ ...hero, depth: 0 }), 'FGS_INVALID');
  refuses(() => fgsDecision({ ...hero, hand: 'AX' }), 'FGS_INVALID', /169/);
  refuses(() => fgsDecision({ ...hero, history: '2' }), 'FGS_INVALID');
  refuses(() => fgsDecision({ ...hero, hero: 5 }), 'FGS_INVALID');
  refuses(() => fgsDecision({ ...hero, samples: 5001 }), 'FGS_INVALID');
  refuses(() => fgsDecision({ ...hero, history: '' }), 'FGS_INVALID', /one bit per seat/);
  assert.equal(FGS_LIMITS.maxPool, 2 ** 32);
});

test('depth 1 or more needs a prize pool of at most 2^32 (the leaf rounding would flip action signs); depth 0 does not', () => {
  const pool = 2 ** 32;
  assert.doesNotThrow(() => fgs({ ...base, stacks: [1000, 1000], prizes: [pool], samples: 100 }));
  refuses(() => fgs({ ...base, stacks: [1000, 1000], prizes: [pool + 1] }), 'FGS_INVALID', /2\^32/);
  assert.doesNotThrow(() => fgs({ stacks: [1000, 1000], button: 0, depth: 0, prizes: [2 ** 50] }));
});

test('a getter is read once and a list is read through one reader (the request is plain data)', () => {
  let reads = 0;
  const stacks = new Proxy([1000, 1000, 1000], { get(target, key) { if (key === '1') reads += 1; return Reflect.get(target, key); } });
  fgs({ ...base, stacks, depth: 0 });
  assert.ok(reads <= 2, `reads ${reads}`);
  refuses(() => fgs({ ...base, stacks: { length: 3, 0: 1, 1: 1, 2: 1 } }), 'FGS_INVALID');
});

test('a request property is read once and a read that throws is a refusal, never an uncoded exception', () => {
  const reads = {};
  const counting = (object) => new Proxy(object, { get(target, key) { reads[key] = (reads[key] ?? 0) + 1; return Reflect.get(target, key); } });
  fgs(counting({ ...base, hero: 0, hand: 'AA', history: '' }));
  assert.ok(Object.values(reads).every((n) => n === 1), JSON.stringify(reads));
  const hostile = (key) => ({ ...base, get [key]() { throw new Error('boom'); } });
  for (const key of ['stacks', 'button', 'depth', 'prizes', 'samples', 'seed', 'maxSolves', 'blinds']) refuses(() => fgs(hostile(key)), 'FGS_INVALID', /cannot be read/);
  refuses(() => fgs({ ...base, blinds: [{ get sb() { throw new Error('boom'); }, bb: 100 }] }), 'FGS_INVALID', /cannot be read/);
  refuses(() => fgsDecision({ ...base, hero: 1, hand: 'AA', get history() { throw new Error('boom'); } }), 'FGS_INVALID', /cannot be read/);
});

test('the seats are put in the order of the push/fold game: UTG first, the small blind and the big blind last, heads-up the button first', () => {
  const { specOrder, nextButton } = fgsRules;
  assert.deepEqual(specOrder([0, 1, 2, 3, 4, 5], 0), [3, 4, 5, 0, 1, 2]);
  assert.deepEqual(specOrder([0, 1, 2, 3], 3), [2, 3, 0, 1]);
  assert.deepEqual(specOrder([0, 1, 2], 0), [0, 1, 2]);
  assert.deepEqual(specOrder([0, 1, 2], 1), [1, 2, 0]);
  assert.deepEqual(specOrder([0, 1], 0), [0, 1]);
  assert.deepEqual(specOrder([0, 1], 1), [1, 0]);
  // a button on a busted seat passes to the next alive seat
  assert.deepEqual(specOrder([0, 2, 3], 1), [2, 3, 0]);
  assert.deepEqual(specOrder([0, 2, 3], 4), [0, 2, 3]);
  assert.equal(nextButton([0, 1, 2], 0), 1);
  assert.equal(nextButton([0, 1, 2], 2), 0);
  assert.equal(nextButton([0, 2, 5], 2), 5);
  assert.equal(nextButton([0, 2, 5], 1), 2);
  assert.equal(nextButton([1, 4], 4), 1);
});

test('the button moves once a hand, from three players to heads-up, and a bust leaves it on the next alive seat', () => {
  const { specOrder, nextButton } = fgsRules;
  let alive = [0, 1, 2];
  let button = 0;
  const order = [];
  button = nextButton(alive, button); // hand 1 played, button on seat 1
  order.push(specOrder(alive, button));
  alive = [0, 2]; // seat 1 busted
  button = nextButton(alive, button); // the seat after 1 among the alive
  assert.equal(button, 2);
  order.push(specOrder(alive, button));
  assert.deepEqual(order, [[1, 2, 0], [2, 0]]);
});

test('whole chips: the scaled settlement is floored and the odd chips go to the largest fractions, ties to the lower seat, chips conserved', () => {
  const { endStacks } = fgsRules;
  // two seats split an odd pot: 1/2 chip each gives one extra chip to the lower seat
  assert.deepEqual(endStacks([100, 100], [1260, -1260]), [101, 99]);
  assert.deepEqual(endStacks([100, 100, 100], [840, 840, -1680]), [101, 100, 99]);
  // no fractions: nothing moves
  assert.deepEqual(endStacks([10, 20, 30], [2520 * 5, -2520 * 5, 0]), [15, 15, 30]);
  // a larger fraction wins the odd chip against a lower seat with a smaller one: seat 2 holds .555, seat 1 .397
  assert.deepEqual(endStacks([100, 100, 100], [100, 1000, -1100]), [100, 100, 100]);
  assert.deepEqual(endStacks([100, 100, 100], [-1000, 1700, -700]), [99, 101, 100]); // rests 1520, 1700, 1820: seats 2 and 1 take the two odd chips
  for (let trial = 0; trial < 300; trial += 1) {
    const rng = createRngFromWords([trial + 1, 7, 11, 13]);
    const n = 2 + rng.below(8);
    const start = Array.from({ length: n }, () => 1 + rng.below(5000));
    const nets = Array.from({ length: n }, () => rng.below(20000) - 10000);
    nets[n - 1] -= nets.reduce((a, b) => a + b, 0); // zero-sum
    if (start.some((chips, k) => chips * 2520 + nets[k] < 0)) continue;
    const end = endStacks(start, nets);
    assert.equal(end.reduce((a, b) => a + b, 0), start.reduce((a, b) => a + b, 0), 'chips conserved');
    end.forEach((chips, k) => {
      const exact = start[k] + nets[k] / 2520;
      assert.ok(Number.isInteger(chips) && Math.abs(chips - exact) < 1, `seat ${k}: ${chips} vs ${exact}`);
    });
  }
});

test('an odd chip among equal fractions goes to the lower seat NUMBER, the seats given in the order of the hand', () => {
  const { endStacks } = fgsRules;
  assert.deepEqual(endStacks([4, 4], [-1260, 1260]), [4, 4], 'by index: the first seat of the list takes it');
  assert.deepEqual(endStacks([4, 4], [-1260, 1260], [0, 1]), [4, 4]);
  assert.deepEqual(endStacks([4, 4], [-1260, 1260], [1, 0]), [3, 5], 'index 1 is seat 0');
  assert.deepEqual(endStacks([4, 4], [1260, -1260], [1, 0]), [4, 4], 'index 1 is seat 0 and takes the odd chip: index 0 keeps its 4');
});

test('depth 0 takes every input icmEquities takes: a lone seat, a seat without chips, a pool of nothing, nine seats', () => {
  for (const [stacks, prizes] of [[[1], [42]], [[0, 1], [42]], [[1, 1], [0]], [[1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 0, 0, 0, 0, 0, 0, 0, 0]], [[2 ** 40, 1], [1]]]) {
    const out = fgs({ stacks, prizes, depth: 0 });
    assert.deepEqual(out.values.map((v) => v.value), [...icmEquities(stacks, prizes)]);
  }
  refuses(() => fgs({ stacks: [], prizes: [1], depth: 0 }), 'FGS_INVALID');
  refuses(() => fgs({ stacks: [1.5, 2], prizes: [1], depth: 0 }), 'FGS_INVALID');
  refuses(() => fgs({ stacks: new Array(10).fill(1), prizes: [1], depth: 0 }), 'FGS_INVALID');
  refuses(() => fgs({ stacks: [1, 2], prizes: [1], depth: 0, seed: -1 }), 'FGS_INVALID');
});

test('the draw of a seat is the first number of its keyed xoshiro128** stream (not bits of the digest)', () => {
  const draw = fgsRules.unitOf(3, 1, 1, 0, 0, 0);
  assert.equal(draw, createRngFromWords(fgsRules.digestWords(3, 1, 1, 0, 0, 1, 0).slice(0, 4)).unit());
  near(draw, 0.0205166, 1e-7);
  assert.notEqual(draw, fgsRules.unitOf(3, 1, 1, 0, 0, 1));
});

test('the stream of a key is fixed (SHA-256 of the ASCII key, four big-endian words), and an all-zero state is repaired', () => {
  const words = fgsRules.digestWords(1, 0, 2, 3, 4, 5, 6);
  assert.deepEqual(words, fgsRules.digestWords(1, 0, 2, 3, 4, 5, 6));
  assert.equal(words.length, 8);
  assert.ok(words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffffffff));
  // pinned: sha256("holdem-fgs-v1|1|0|2|3|4|5|6")
  assert.deepEqual(words, [2526093049, 1071539931, 3814256717, 2785133563, 3607636847, 775535043, 4018355725, 3681359381]);
  for (let i = 1; i < 7; i += 1) {
    const args = [1, 0, 2, 3, 4, 5, 6];
    args[i] += 1;
    assert.notDeepEqual(fgsRules.digestWords(...args), words, `field ${i} is part of the key`);
  }
  const zero = createRngFromWords([0, 0, 0, 0]);
  const one = createRngFromWords([1, 0, 0, 0]);
  assert.deepEqual([zero.word(), zero.word()], [one.word(), one.word()]);
  assert.throws(() => createRngFromWords([1, 2, 3]), RangeError);
  assert.throws(() => createRngFromWords([1, 2, 3, 2 ** 32]), RangeError);
  assert.throws(() => createRngFromWords([1, 2, 3, 1.5]), RangeError);
});

test('the policy is solved for the stacks rounded to half a big blind only when that keeps the nodes of the game', () => {
  const engine = fgsRules.engineOf({ ...base, stacks: [500, 500, 500] });
  const spec = (stacks) => ({
    players: 3, sb: 50, bb: 100, ante: 0, stacks, utility: { kind: 'icm', prizes: [50, 30, 20] },
  });
  assert.deepEqual(engine.solveSpecOf(spec([510, 1020, 790])).stacks, [500, 1000, 800], 'rounded, same nodes');
  assert.deepEqual(engine.solveSpecOf(spec([500, 100, 1000])).stacks, [500, 100, 1000], 'already on the grid');
  // a one-chip small blind keeps no decision; rounding it up to 50 would give it one: the real stacks are kept
  assert.deepEqual(engine.solveSpecOf(spec([500, 1, 124])).stacks, [500, 1, 124]);
  // rounding to 50 and 100 would take the only decision away (the small blind of 25 chips is already all in): the real stacks are kept
  assert.deepEqual(engine.solveSpecOf(spec([500, 25, 124])).stacks, [500, 25, 124]);
  // a stack that rounds to nothing is not raised to one grid step: the real stacks are kept
  assert.deepEqual(engine.solveSpecOf(spec([10, 1000, 1000])).stacks, [10, 1000, 1000]);
});

test('a policy is kept per state: the blinds, the stacks and the number of seats are all part of its key', () => {
  const engine = fgsRules.engineOf({ ...base, stacks: [500, 500, 500] });
  const spec = (extra) => ({
    players: 3, sb: 50, bb: 100, ante: 0, stacks: [450, 750, 600], utility: { kind: 'icm', prizes: [50, 30, 20] }, ...extra,
  });
  const first = engine.policyOf(spec({}), true);
  assert.equal(engine.policyOf(spec({}), false), first, 'the same state: the same policy, read without solving');
  assert.equal(engine.policyOf(spec({ bb: 150 }), false), null, 'another big blind is another state');
  assert.notEqual(engine.policyOf(spec({ bb: 150 }), true), first);
  assert.equal(engine.policyOf(spec({ sb: 25 }), false), null);
  assert.equal(engine.policyOf(spec({ ante: 10 }), false), null);
  assert.equal(engine.policyOf(spec({ stacks: [450, 750, 675] }), false), null, 'another stack is another state');
  assert.equal(engine.policyOf(spec({ stacks: [450, 750, 675] }), true) === first, false);
});

test('depth 1 and more: the same request gives the same bytes, another seed another estimate', () => {
  const a = fgs(base);
  const b = fgs(base);
  assert.deepEqual(a, b);
  const c = fgs({ ...base, seed: 6 });
  assert.notDeepEqual(a.values, c.values);
  assert.equal(a.depth, 1);
  assert.equal(a.samples, 100);
  assert.ok(a.assumptions.length >= 4);
});
