// Which three-player spots the lab takes (training/solver/threeway-limits.js): by the size of the tree of the very spot, what a
// refusal says, and that no size nobody solved is ever taken or given the time of another as its own (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { THREEWAY_CLASSES, THREEWAY_DEADLINES, THREEWAY_ICM_FACTOR, THREEWAY_SPEEDUP, admitThreeway, threewayClass, threewayEstimate, threewayTaken } from '../training/solver/threeway-limits.js';
import { estimateThreewayBytes } from '../training/solver/threeway-split.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_TREES, threewayShape } from '../training/solver/threeway-tree.js';
import { measuredSpec } from './helpers/solver-threeway-fixtures.mjs';

const GIB = 1024 ** 3;
const NAMES = Object.keys(THREEWAY_TREES);
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const CARDS = { flop: 3, turn: 4, river: 5 };
const spotOf = ({ street, tree = 'small', pot = 9, stack, utility, ranges = [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] }) => prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street,
  board: BOARD.slice(0, CARDS[street]), pot, stacks: [stack, stack, stack], ranges, tree, line: null, observed: null, ...(utility ? { utility } : {}) });
const ends = (street, tree, pot, stack) => threewayShape({ street, pot, stack, tree }).ends;
const range = (street, tree) => THREEWAY_CLASSES[street][tree];
const admit = (spot, options, classes) => admitThreeway(spot, { threads: 5, limit: 16 * GIB, ...options }, classes);

// Pots of three who called 2.5 BB: the small blind called too or its half is dead (7.5, 8), and an ante of 1 (8.5, 9), of which
// the big blind may have paid (its stack is 1 less, and with it what can be bet). Behind: the starting stack less 2.5.
const POTS = [[7.5, 0], [8, 0], [8.5, 0], [8.5, 1], [9, 0], [9, 1]];
const sizes = (street, tree, depth) => [...new Set(POTS.map(([pot, less]) => (depth - 2.5 - less > 0 ? ends(street, tree, pot, depth - 2.5 - less) : null)).filter((n) => n !== null))].sort((a, b) => a - b);

test('the trees of the presets have the sizes the limits were set for', () => {
  const table = {
    flop: { small: { 5: [73062], 10: [73062, 547143], 20: [547143, 943455] }, medium: { 5: [73062], 10: [73062, 688563], 20: [688563, 1084875] }, large: { 5: [73062], 10: [688563] } },
    turn: {
      small: { 5: [1059], 10: [1059, 5385], 20: [5385, 7689], 40: [10281, 11433], 60: [9270, 10134, 10998], 100: [8982, 10134], 150: [8118], 200: [7542, 8118] },
      medium: { 5: [1059], 10: [1059, 7407], 20: [7407, 9711], 40: [23541, 25845], 60: [31164, 33756, 33903, 39804], 100: [40380, 41532], 150: [35196, 36924, 37788, 38652], 200: [39516, 40092, 41244] },
      large: { 5: [1059], 10: [7407], 20: [22107, 30183, 36813], 40: [74412, 84780, 88230, 90828, 93126], 100: [157350, 165414, 169734, 184275] },
    },
    river: { small: { 5: [13], 10: [13, 31], 20: [31], 40: [25], 200: [19] }, medium: { 5: [13], 10: [13, 55], 20: [55], 40: [73], 60: [43, 55], 200: [43] }, large: { 5: [13], 10: [55], 20: [97, 127, 145], 40: [163, 181], 60: [151, 169], 200: [121] } },
  };
  for (const [street, trees] of Object.entries(table)) for (const [tree, depths] of Object.entries(trees)) for (const [depth, expected] of Object.entries(depths)) assert.deepEqual(sizes(street, tree, Number(depth)), expected, `${street} ${tree} ${depth}`);
  // At 5 BB the names stand for one tree: one solve measured all three.
  for (const [pot, less] of POTS) assert.equal(new Set(NAMES.map((tree) => JSON.stringify(threewayShape({ street: 'flop', pot, stack: 2.5 - less, tree })))).size, 1);
  // The same starting stack is taken or not by its pot: one more bet can be all in when the stack is about twice the pot.
  assert.deepEqual([ends('flop', 'small', 9, 17.5), ends('flop', 'small', 8.5, 17.5)], [547143, 943455]);
});

test('every size is a whole step of its table, and what is taken is what the verdicts say', () => {
  for (const street of Object.keys(CARDS)) {
    assert.deepEqual(Object.keys(THREEWAY_CLASSES[street]), NAMES, street);
    for (const tree of NAMES) range(street, tree).forEach((size, k, list) => {
      assert.deepEqual(Object.keys(size), ['maxEnds', 'nanos', 'iterations', 'measured'], `${street} ${tree}`);
      assert.ok(Number.isInteger(size.maxEnds) && size.maxEnds > (list[k - 1]?.maxEnds ?? 0) && size.nanos > 0 && Number.isInteger(size.iterations) && size.iterations > 0 && typeof size.measured === 'boolean', `${street} ${tree} ${k}`);
    });
  }
  // No name takes more than it was allowed: 800,000 ends on the flop, 50,000 on the turn; no large tree on the flop.
  for (const tree of NAMES) assert.ok([range('flop', tree).at(-1)?.maxEnds ?? 0, range('turn', tree).at(-1).maxEnds].every((most, k) => most <= [800_000, 50_000][k]), tree);
  assert.equal(threewayTaken({ street: 'flop', tree: 'large', ends: 73062 }), false);
  const taken = (street, tree, depth) => sizes(street, tree, depth).map((n) => threewayTaken({ street, tree, ends: n }));
  for (const tree of ['small', 'medium']) {
    assert.deepEqual([taken('flop', tree, 5), taken('flop', tree, 10), taken('flop', tree, 20)], [[true], [true, true], [true, false]], tree);
    for (const depth of [5, 10, 20, 40, 60, 100, 150, 200]) assert.ok(taken('turn', tree, depth).every(Boolean), `turn ${tree} ${depth}`);
  }
  for (const depth of [5, 10, 20]) assert.ok(taken('turn', 'large', depth).every(Boolean), `turn large ${depth}`);
  for (const depth of [40, 60, 100, 150, 200]) assert.ok(!taken('turn', 'large', depth).some(Boolean), `turn large ${depth}`);
  for (const tree of NAMES) for (const depth of [5, 10, 20, 40, 60, 100, 150, 200]) assert.ok(taken('river', tree, depth).every(Boolean), `river ${tree} ${depth}`);
  // The boundary is the size itself.
  for (const [street, tree] of [['flop', 'small'], ['turn', 'medium'], ['river', 'large']]) {
    const { maxEnds } = range(street, tree).at(-1);
    assert.deepEqual([maxEnds, maxEnds + 1].map((n) => threewayTaken({ street, tree, ends: n })), [true, false], `${street} ${tree}`);
  }
  // Names nobody knows are not taken.
  for (const shape of [{ street: 'flop', tree: 'tiny', ends: 5 }, { street: 'preflop', tree: 'small', ends: 5 }, { street: 'flop', tree: undefined, ends: 5 }]) assert.equal(threewayTaken(shape), false);
});

test('a size that was not solved is refused and its time is said to be at least so long', () => {
  const size = (maxEnds, nanos, iterations, measured = true) => ({ maxEnds, nanos, iterations, measured });
  const turn = (small, medium = [size(41_532, 70, 100)]) => ({ ...THREEWAY_CLASSES, turn: { small, medium, large: [] } });
  const [low, high] = [spotOf({ street: 'turn', pot: 9, stack: 2.5 }), spotOf({ street: 'turn', pot: 9, stack: 37.5 })];
  assert.deepEqual([low.layout.ends, high.layout.ends], [1059, 10281]);
  const hands = high.hands.reduce((sum, h) => sum + h.c1.length, 0);
  const speed = THREEWAY_SPEEDUP.turn[4];
  const seconds = (n, nanos, iterations) => n * hands * nanos * iterations / speed / 1e9;
  const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-12, `${a} ${b}`);
  // The upper size ran into the deadline: the lower one is as it was.
  const cut = turn([size(1059, 60, 50), size(11_433, 90, 140, false)]);
  const below = admit(low, {}, cut);
  assert.deepEqual([below.fits, below.reason, below.solveBound], [true, null, 'about']);
  near(below.solveMs / 1000, seconds(1059, 60, 50) * 1.14);
  const above = admit(high, {}, cut);
  assert.deepEqual([above.fits, above.reason, above.solveBound], [false, 'threeway-tree', 'at-least']);
  near(above.solveMs / 1000, seconds(10281, 60, 140)); // the fastest end seen on the street, the iterations it did
  // A size nobody tried: the fewest iterations any took. Without the lower size nothing is taken either.
  const beyond = admit(high, {}, turn([size(1059, 60, 50)]));
  assert.deepEqual([beyond.fits, beyond.reason, beyond.solveBound], [false, 'threeway-tree', 'at-least']);
  near(beyond.solveMs / 1000, seconds(10281, 60, 50));
  assert.equal(admit(low, {}, turn([])).fits, false);
  // The name goes with the size: a name that has none of the other's room, though the other's tree is the larger one.
  const narrow = turn([size(5000, 60, 50)]);
  assert.deepEqual([admit(high, {}, narrow).fits, admit(spotOf({ street: 'turn', tree: 'medium', pot: 9, stack: 37.5 }), {}, narrow).fits], [false, true]);
  // Everything else about it would do, and the time below any deadline: refused all the same.
  const quick = turn([size(11_433, 1, 1, false)]);
  assert.ok(admit(high, {}, quick).solveMs < 100);
  assert.equal(admit(high, {}, quick).reason, 'threeway-tree');
  // In no street and under no name is an estimate `about` once its size is not measured, or not there.
  for (const street of Object.keys(CARDS)) for (const tree of NAMES) {
    const spot = spotOf({ street, tree, pot: 9, stack: 2.5 });
    const without = (change) => ({ ...THREEWAY_CLASSES, [street]: Object.fromEntries(NAMES.map((name) => [name, name === tree ? change(range(street, name)) : range(street, name)])) });
    for (const classes of [without((list) => list.map((one) => ({ ...one, measured: false }))), without((list) => list.map(({ measured, ...one }) => one)), without((list) => list.map((one) => ({ ...one, measured: 1 }))), without(() => [])]) {
      const answer = admit(spot, {}, classes);
      assert.deepEqual([answer.fits, answer.reason, answer.solveBound], [false, 'threeway-tree', 'at-least'], `${street} ${tree}`);
    }
    assert.equal(threewayEstimate(spot, { threads: 5 }).solveBound, threewayTaken({ street, tree, ends: spot.layout.ends }) ? 'about' : 'at-least');
  }
});

test('an estimate that is no time is not compared with a deadline', () => {
  const spot = spotOf({ street: 'turn', stack: 2.5 });
  for (const broken of [{ nanos: NaN }, { nanos: 0 }, { iterations: Infinity }, { iterations: undefined }, { nanos: -70 }]) {
    const classes = { ...THREEWAY_CLASSES, turn: { ...THREEWAY_CLASSES.turn, small: [{ maxEnds: 11_433, nanos: 70, iterations: 100, measured: true, ...broken }] } };
    assert.throws(() => admit(spot, {}, classes), { code: 'SOLVER_INTERNAL' }, JSON.stringify(broken));
  }
  for (const options of [{ threads: 0 }, { threads: 2.5 }, { threads: undefined }, { limit: 0 }, { limit: NaN }]) assert.throws(() => admit(spot, options), { code: 'SOLVER_INTERNAL' }, JSON.stringify(options));
});

test('the reasons come in their order, each with the estimate', () => {
  const size = (nanos, measured = true) => [{ maxEnds: 80_000, nanos, iterations: 100, measured }];
  const flop = (small) => ({ ...THREEWAY_CLASSES, flop: { small, medium: [], large: [] } });
  const spot = spotOf({ street: 'flop', stack: 2.5 });
  const answer = (measured, playing, limit, nanos) => admit(spot, { playing, limit }, flop(size(nanos, measured)));
  const [good, bad] = [{ measured: true, playing: false, limit: 16 * GIB, nanos: 70 }, { measured: false, playing: true, limit: 1, nanos: 1e9 }];
  const order = [['measured', 'threeway-tree'], ['playing', 'threeway-game'], ['limit', 'memory'], ['nanos', 'threeway-time']];
  for (let first = 0; first <= order.length; first += 1) {
    // From this one on everything is against it: it says the first.
    const put = Object.fromEntries(order.map(([key], k) => [key, (k < first ? good : bad)[key]]));
    const got = answer(put.measured, put.playing, put.limit, put.nanos);
    assert.deepEqual([got.fits, got.reason], [first === order.length, order[first]?.[1] ?? null]);
    for (const key of ['decisions', 'ends', 'cells', 'bytes', 'perIterationMs', 'solveMs', 'limitMs', 'limit', 'threads']) assert.ok(got[key] > 0 && Number.isFinite(got[key]), key);
    assert.equal(got.limitMs, THREEWAY_DEADLINES.flop);
  }
  assert.deepEqual(THREEWAY_DEADLINES, { flop: 1_800_000, turn: 300_000, river: 300_000 });
  // While a game is played: no new flop; a turn and a river as before.
  assert.equal(admit(spot, { playing: true }).reason, 'threeway-game');
  for (const street of ['turn', 'river']) assert.deepEqual(admit(spotOf({ street, stack: 2.5 }), { playing: true }), admit(spotOf({ street, stack: 2.5 }), {}));
});

test('the workers are as many as fit in the memory, and the time is the time on so many', () => {
  const spot = spotOf({ street: 'flop', stack: 2.5 });
  const bytes = [1, 2, 3, 4, 5].map((threads) => estimateThreewayBytes(spot, { threads }).total);
  assert.ok(bytes.every((n, k) => k === 0 || n > bytes[k - 1]));
  for (const [limit, threads] of [[bytes[4], 5], [bytes[4] - 1, 4], [bytes[1], 2], [bytes[1] - 1, 1], [bytes[0], 1]]) {
    const answer = admit(spot, { limit });
    assert.deepEqual([answer.fits, answer.threads, answer.bytes], [true, threads, bytes[threads - 1]]);
    assert.equal(answer.perIterationMs, threewayEstimate(spot, { threads }).perIterationMs);
  }
  // Fewer workers take longer, each number by what was measured of it.
  for (const street of ['flop', 'turn']) {
    const said = [1, 2, 3, 4, 5].map((threads) => threewayEstimate(spotOf({ street, stack: 2.5 }), { threads }).perIterationMs);
    THREEWAY_SPEEDUP[street].forEach((times, k) => assert.ok(Math.abs(said[0] / said[k] - times) < 1e-9, `${street} ${k + 1}`));
  }
  const none = admit(spot, { limit: bytes[0] - 1 });
  assert.deepEqual([none.fits, none.reason, none.threads], [false, 'memory', 1]);
  // More threads than were measured count as the most that were, and never more than there are cards.
  assert.equal(admit(spot, { threads: 8 }).threads, 8);
  assert.equal(admit(spot, { threads: 8 }).perIterationMs, admit(spot, { threads: 5 }).perIterationMs);
  assert.equal(admit(spot, { threads: 200, limit: 1e15 }).threads, 49);
  // A river is one worker's, whatever is asked for.
  const river = spotOf({ street: 'river', stack: 17.5 });
  assert.deepEqual(admit(river, { threads: 5 }), admit(river, { threads: 1 }));
  assert.equal(admit(river, {}).threads, 1);
  for (const street of ['flop', 'turn']) THREEWAY_SPEEDUP[street].forEach((times, k, list) => assert.ok(k === 0 ? times === 1 : times > list[k - 1] && times <= k + 1.5, `${street} ${k + 1}`));
});

test('ranges and money count in the time, not in what is taken', () => {
  const narrow = spotOf({ street: 'turn', stack: 17.5 });
  const wide = spotOf({ street: 'turn', stack: 17.5, ranges: [{ AA: 1, QJs: 0.3, 22: 1 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] });
  const [a, b] = [narrow, wide].map((spot) => admit(spot, {}));
  const count = (spot) => spot.hands.reduce((sum, h) => sum + h.c1.length, 0);
  assert.equal(count(wide), count(narrow) + 6);
  assert.ok(Math.abs(b.perIterationMs / a.perIterationMs - count(wide) / count(narrow)) < 1e-12);
  const icm = { kind: 'icm', stacks: [17.5, 17.5, 17.5, 14], starts: [20, 20, 20, 15.5], payouts: [6000, 4000], seats: [0, 1, 2] };
  const prize = admit(spotOf({ street: 'turn', stack: 17.5, utility: icm }), {});
  assert.ok(Math.abs(prize.solveMs / a.solveMs - THREEWAY_ICM_FACTOR) < 1e-12 && THREEWAY_ICM_FACTOR >= 1);
  assert.ok(prize.bytes > a.bytes);
  // Of a tree that is not taken nothing is added for it: it is the least the solve would take.
  const large = (utility) => threewayEstimate(spotOf({ street: 'turn', tree: 'large', stack: 37.5, utility }), { threads: 5 });
  assert.equal(large({ ...icm, stacks: [37.5, 37.5, 37.5, 14], starts: [40, 40, 40, 15.5] }).solveMs, large().solveMs);
  assert.equal(threewayClass({ street: 'turn', tree: 'small', ends: 1 }), THREEWAY_CLASSES.turn.small[0]);
});
