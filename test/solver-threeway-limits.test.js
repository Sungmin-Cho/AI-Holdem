// Which three-player spots the lab takes (training/solver/threeway-limits.js): by the size of the tree of the very spot and the
// hands of its ranges, what a refusal says, and that no size nobody solved is ever taken or given the time of another as its own (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { THREEWAY_CLASSES, THREEWAY_DEADLINES, THREEWAY_FASTEST, THREEWAY_ICM_FACTOR, THREEWAY_SPEEDUP, admitThreeway, threewayClass, threewayEstimate, threewayHands, threewayMostEnds, threewayPlan, threewayTaken } from '../training/solver/threeway-limits.js';
import { estimateThreewayBytes } from '../training/solver/threeway-split.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_TREES, threewayShape } from '../training/solver/threeway-tree.js';
import { even, measuredSpec } from './helpers/solver-threeway-fixtures.mjs';

const GIB = 1024 ** 3;
const NAMES = Object.keys(THREEWAY_TREES);
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const CARDS = { flop: 3, turn: 4, river: 5 };
const spotOf = ({ street, tree = 'small', pot = 9, stack, utility, ranges = [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] }) => prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street,
  board: BOARD.slice(0, CARDS[street]), pot, stacks: [stack, stack, stack], ranges, tree, line: null, observed: null, ...(utility ? { utility } : {}) });
const ends = (street, tree, pot, stack) => threewayShape({ street, pot, stacks: even(stack), tree }).ends;
const range = (street, tree) => THREEWAY_CLASSES[street][tree];
const handsIn = (spot) => spot.hands.reduce((sum, h) => sum + h.c1.length, 0);
const treeTaken = (shape, classes) => threewayHands(shape, classes) > 0;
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
  for (const [pot, less] of POTS) assert.equal(new Set(NAMES.map((tree) => JSON.stringify(threewayShape({ street: 'flop', pot, stacks: even(2.5 - less), tree })))).size, 1);
  // The same starting stack is taken or not by its pot: one more bet can be all in when the stack is about twice the pot.
  assert.deepEqual([ends('flop', 'small', 9, 17.5), ends('flop', 'small', 8.5, 17.5)], [547143, 943455]);
});

test('every size is a whole step of its table, and what is taken is what the verdicts say', () => {
  for (const street of Object.keys(CARDS)) {
    assert.deepEqual(Object.keys(THREEWAY_CLASSES[street]), NAMES, street);
    for (const tree of NAMES) range(street, tree).forEach((size, k, list) => {
      assert.deepEqual(Object.keys(size), ['maxEnds', 'maxWork', 'nanos', 'iterations', 'measured'], `${street} ${tree}`);
      // Later ones have room for more, in ends or, for as many, in hands; and never for more hands than were solved with so many ends.
      const { maxEnds: ends, maxWork: work } = list[k - 1] ?? { maxEnds: 0, maxWork: 0 };
      assert.ok(Number.isInteger(size.maxEnds) && Number.isInteger(size.maxWork) && size.maxEnds >= ends && size.maxWork > work && size.maxWork % size.maxEnds === 0 && size.nanos > 0 && Number.isInteger(size.iterations) && size.iterations > 0 && typeof size.measured === 'boolean', `${street} ${tree} ${k}`);
      // What is refused is said to take the least there was, what is taken more than that.
      assert.ok(size.measured ? size.nanos > THREEWAY_FASTEST[street] : size.nanos === THREEWAY_FASTEST[street], `${street} ${tree} ${k}`);
    });
  }
  // No name takes more than it was allowed: 800,000 ends on the flop, 50,000 on the turn; no large tree on the flop.
  for (const tree of NAMES) assert.ok([range('flop', tree).at(-1)?.maxEnds ?? 0, range('turn', tree).at(-1).maxEnds].every((most, k) => most <= [800_000, 50_000][k]), tree);
  assert.equal(treeTaken({ street: 'flop', tree: 'large', ends: 73062 }), false);
  const taken = (street, tree, depth) => sizes(street, tree, depth).map((n) => treeTaken({ street, tree, ends: n }));
  for (const tree of ['small', 'medium']) {
    assert.deepEqual([taken('flop', tree, 5), taken('flop', tree, 10), taken('flop', tree, 20)], [[true], [true, false], [false, false]], tree);
    for (const depth of [5, 10, 20, 40, 60, 100, 150, 200]) assert.ok(taken('turn', tree, depth).every(Boolean), `turn ${tree} ${depth}`);
  }
  for (const depth of [5, 10, 20]) assert.ok(taken('turn', 'large', depth).every(Boolean), `turn large ${depth}`);
  for (const depth of [40, 60, 100, 150, 200]) assert.ok(!taken('turn', 'large', depth).some(Boolean), `turn large ${depth}`);
  for (const tree of NAMES) for (const depth of [5, 10, 20, 40, 60, 100, 150, 200]) assert.ok(taken('river', tree, depth).every(Boolean), `river ${tree} ${depth}`);
  // The boundary is the size itself.
  for (const [street, tree] of [['flop', 'small'], ['turn', 'medium'], ['river', 'large']]) {
    const { maxEnds, maxWork } = range(street, tree).findLast(({ measured }) => measured);
    assert.deepEqual([maxEnds, maxEnds + 1].map((n) => treeTaken({ street, tree, ends: n })), [true, false], `${street} ${tree}`);
    assert.equal(threewayMostEnds({ street, tree }), maxEnds);
    // And for a tree of that size the most hands that were solved with it.
    const most = maxWork / maxEnds;
    assert.equal(threewayHands({ street, tree, ends: maxEnds }), most);
    assert.deepEqual([most, most + 1].map((hands) => threewayTaken({ street, tree, ends: maxEnds, hands })), [true, false], `${street} ${tree}`);
  }
  // Both ways of asking agree, on every side of every size.
  for (const street of Object.keys(CARDS)) for (const tree of NAMES) for (const { maxEnds } of range(street, tree)) for (const n of [1, maxEnds - 1, maxEnds, maxEnds + 1]) {
    const most = threewayHands({ street, tree, ends: n });
    assert.deepEqual([1, most, most + 1].map((hands) => threewayTaken({ street, tree, ends: n, hands })), [most > 0, most > 0, false], `${street} ${tree} ${n} ${most}`);
  }
  // Without the hands nothing is known to be taken.
  assert.equal(threewayTaken({ street: 'river', tree: 'small', ends: 13 }), false);
  // Names nobody knows are not taken, nor is one no tree of which was solved.
  assert.deepEqual([{ street: 'flop', tree: 'large' }, { street: 'flop', tree: 'tiny' }, { street: 'preflop', tree: 'small' }].map((shape) => threewayMostEnds(shape)), [0, 0, 0]);
  for (const shape of [{ street: 'flop', tree: 'tiny', ends: 5, hands: 3 }, { street: 'preflop', tree: 'small', ends: 5, hands: 3 }, { street: 'flop', tree: undefined, ends: 5, hands: 3 }]) assert.deepEqual([threewayTaken(shape), threewayHands(shape)], [false, 0]);
});

test('a size that was not solved is refused and its time is said to be at least so long', () => {
  const size = (maxEnds, nanos, iterations, measured = true, hands = 5000) => ({ maxEnds, maxWork: maxEnds * hands, nanos, iterations, measured });
  const turn = (small, medium = [size(41_532, 70, 100)]) => ({ ...THREEWAY_CLASSES, turn: { small, medium, large: [] } });
  const [low, high] = [spotOf({ street: 'turn', pot: 9, stack: 2.5 }), spotOf({ street: 'turn', pot: 9, stack: 37.5 })];
  assert.deepEqual([low.layout.ends, high.layout.ends], [1059, 10281]);
  const hands = handsIn(high);
  const speed = THREEWAY_SPEEDUP.turn[4];
  const seconds = (n, nanos, iterations) => n * hands * nanos * iterations / speed / 1e9;
  const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-12, `${a} ${b}`);
  // The upper size ran into the deadline: the lower one is as it was.
  const cut = turn([size(1059, 60, 50), size(11_433, 90, 140, false)]);
  const below = admit(low, {}, cut);
  assert.deepEqual([below.fits, below.reason, below.solveBound], [true, null, 'about']);
  near(below.solveMs / 1000, seconds(1059, 60, 50) * 1.16);
  const above = admit(high, {}, cut);
  assert.deepEqual([above.fits, above.reason, above.solveBound], [false, 'threeway-tree', 'at-least']);
  near(above.solveMs / 1000, seconds(10281, 90, 1)); // one iteration: a solve may end with its first (test/lab-threeway-job.test.js)
  // A size nobody tried: the fastest end seen on the street. Without the lower size nothing is taken either.
  const beyond = admit(high, {}, turn([size(1059, 60, 50)]));
  assert.deepEqual([beyond.fits, beyond.reason, beyond.solveBound], [false, 'threeway-tree', 'at-least']);
  near(beyond.solveMs / 1000, seconds(10281, THREEWAY_FASTEST.turn, 1));
  assert.equal(admit(low, {}, turn([])).fits, false);
  // The name goes with the size: a name that has none of the other's room, though the other's tree is the larger one.
  const narrow = turn([size(5000, 60, 50)]);
  assert.deepEqual([admit(high, {}, narrow).fits, admit(spotOf({ street: 'turn', tree: 'medium', pot: 9, stack: 37.5 }), {}, narrow).fits], [false, true]);
  // The ranges have more hands than were solved with such a tree: refused as well, by the time, and what is said is again the least.
  const few = (measured) => [size(11_433, 80, 100, true, 20), ...(measured === null ? [] : [size(11_433, 90, 74, measured, 5000)])];
  assert.ok(hands * 10281 > 20 * 11_433);
  for (const [classes, nanos] of [[turn(few(null)), THREEWAY_FASTEST.turn], [turn(few(false)), 90]]) {
    const wide = admit(high, {}, classes);
    assert.deepEqual([wide.fits, wide.reason, wide.solveBound, wide.hands, wide.mostHands], [false, 'threeway-time', 'at-least', hands, Math.floor((20 * 11_433) / 10281)]);
    near(wide.solveMs / 1000, seconds(10281, nanos, 1));
  }
  assert.equal(admit(high, {}, turn(few(true))).reason, null);
  // Ranges that are nearly one hand each were solved in 40 iterations, where the solves of such a size had taken 120 and more.
  const mostly = (hand) => ({ ...Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 0.0001])), [hand]: 1 });
  const lopsided = prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: ['As', 'Ah', '4c', '7d', '2s'], pot: 8, stacks: [37.5, 37.5, 37.5],
    ranges: ['QQ', 'KK', 'AA'].map(mostly), tree: 'large', line: null, observed: null });
  const least = admit(lopsided, {});
  assert.deepEqual([least.ends, least.hands, least.reason, least.solveBound], [163, 3243, 'threeway-time', 'at-least']);
  near(least.solveMs, (THREEWAY_FASTEST.river * 163 * 3243) / 1e6);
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
    assert.equal(threewayEstimate(spot, { threads: 5 }).solveBound, threewayTaken({ street, tree, ends: spot.layout.ends, hands: handsIn(spot) }) ? 'about' : 'at-least');
  }
});

test('a spot with a side pot is played for it where that tree is solved, without it where only that one is, and never by the machine', () => {
  const RANGES = [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }];
  const asked = (stacks, change = {}) => ({ schemaVersion: 1, kind: 'threeway', street: 'turn', board: BOARD.slice(0, 4), pot: 9, stacks, ranges: RANGES, tree: 'small', line: null, observed: null, ...change });
  const exactly = (spec) => ({ ...spec, schemaVersion: 2, sidePot: 'exact' });
  const [near, far] = [[16.5, 17.5, 17.5], [7.5, 17.5, 37.5]];
  const [exact, capped] = [exactly(asked(near)), asked(near)].map((spec) => prepareThreewaySpot(spec));
  const wide = prepareThreewaySpot(exactly(asked(far)));
  const hands = handsIn(exact);
  assert.ok(exact.layout.ends > capped.layout.ends && hands === handsIn(capped));
  // What is solved of each kind: nothing, such a tree for one hand less, such a tree for these hands.
  const size = (maxEnds, room) => [{ maxEnds, maxWork: maxEnds * (hands - 2 + room), nanos: 90, iterations: 80, measured: true }];
  const classes = (without, withOne, ends = exact.layout.ends) => ({ turn: { small: without === 0 ? [] : size(capped.layout.ends, without) }, sidePots: { turn: { small: withOne === 0 ? [] : size(ends, withOne) } } });
  const kind = (spec, table) => { const { spec: made, spot } = threewayPlan(spec, table); assert.equal(spot.description, JSON.stringify(made)); return [made.schemaVersion, made.sidePot, spot.sidePots, spot.approximate.sidePot]; };
  const [PLAYED, CAPPED] = [[2, 'exact', true, false], [1, undefined, false, true]];
  // By what is solved without a side pot (down) and with one (across).
  const expected = [[PLAYED, PLAYED, PLAYED], [CAPPED, PLAYED, PLAYED], [CAPPED, CAPPED, PLAYED]];
  for (const without of [0, 1, 2]) for (const withOne of [0, 1, 2]) {
    const table = classes(without, withOne);
    for (const spec of [asked(near), exactly(asked(near))]) assert.deepEqual(kind(spec, table), expected[without][withOne], `${without} ${withOne} ${spec.schemaVersion}`);
    // What it makes is asked again as an edit does, and is the same; whether a solve starts is then what the table says of it.
    const { spec, spot } = threewayPlan(asked(near), table);
    assert.deepEqual(threewayPlan(spec, table).spec, spec);
    const best = Math.max(without, withOne);
    assert.equal(admit(spot, {}, table).reason, ['threeway-tree', 'threeway-time', null][best], `${without} ${withOne}`);
  }
  // Fewer hands are another size: an edit can make the side pot one that is played for, and back.
  const few = { ...asked(near), ranges: [{ AA: 1 }, { KQs: 1 }, { 88: 1 }] };
  const tight = classes(2, 1);
  assert.deepEqual([kind(asked(near), tight), kind({ ...threewayPlan(asked(near), tight).spec, ranges: few.ranges }, tight)], [CAPPED, PLAYED]);
  assert.deepEqual(kind({ ...threewayPlan(few, tight).spec, ranges: RANGES }, tight), CAPPED);
  // More than a big blind of a side pot is played for or refused: there is no game without it to fall back on.
  for (const withOne of [0, 1, 2]) {
    const table = classes(2, withOne, wide.layout.ends);
    assert.deepEqual(kind(asked(far), table), PLAYED);
    assert.equal(admit(threewayPlan(asked(far), table).spot, {}, table).reason, ['threeway-tree', 'threeway-time', null][withOne]);
  }
  assert.deepEqual([[16.5, 17.5001, 17.5001], [16.5, 17.5, 17.5], [16.5, 16.5001, 30]].map((stacks) => kind(asked(stacks), classes(2, 0))[0]), [2, 1, 1]);
  // Without a side pot it is the spot it always was, whatever is solved with one.
  for (const stacks of [[17.5, 17.5, 17.5], [16.5, 16.5, 17.5]]) for (const table of [classes(0, 2), classes(2, 2), classes(0, 0)]) {
    assert.deepEqual(kind(asked(stacks), table), [1, undefined, false, false]);
    assert.equal(threewayPlan(exactly(asked(stacks)), table).spot.description, prepareThreewaySpot(asked(stacks)).description);
  }
  // What is no spot is refused as it is everywhere.
  assert.throws(() => threewayPlan(asked(near, { pot: 0 })), { code: 'SOLVER_SPEC_INVALID' });
});

test('an estimate that is no time is not compared with a deadline', () => {
  const spot = spotOf({ street: 'turn', stack: 2.5 });
  for (const broken of [{ nanos: NaN }, { nanos: 0 }, { iterations: Infinity }, { iterations: undefined }, { nanos: -70 }]) {
    const classes = { ...THREEWAY_CLASSES, turn: { ...THREEWAY_CLASSES.turn, small: [{ maxEnds: 11_433, maxWork: 1e9, nanos: 70, iterations: 100, measured: true, ...broken }] } };
    assert.throws(() => admit(spot, {}, classes), { code: 'SOLVER_INTERNAL' }, JSON.stringify(broken));
  }
  for (const options of [{ threads: 0 }, { threads: 2.5 }, { threads: undefined }, { limit: 0 }, { limit: NaN }]) assert.throws(() => admit(spot, options), { code: 'SOLVER_INTERNAL' }, JSON.stringify(options));
});

test('the reasons come in their order, each with the estimate', () => {
  const size = (nanos, measured = true) => [{ maxEnds: 80_000, maxWork: 1e9, nanos, iterations: 100, measured }];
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
    for (const key of ['decisions', 'ends', 'hands', 'cells', 'bytes', 'perIterationMs', 'solveMs', 'limitMs', 'limit', 'threads']) assert.ok(got[key] > 0 && Number.isFinite(got[key]), key);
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

test('more hands take longer, and so does prize money', () => {
  const narrow = spotOf({ street: 'turn', stack: 17.5 });
  const wide = spotOf({ street: 'turn', stack: 17.5, ranges: [{ AA: 1, QJs: 0.3, 22: 1 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }] });
  const [a, b] = [narrow, wide].map((spot) => admit(spot, {}));
  assert.deepEqual([a.hands, b.hands], [handsIn(narrow), handsIn(narrow) + 6]);
  assert.equal(handsIn(wide), b.hands);
  assert.ok(Math.abs(b.perIterationMs / a.perIterationMs - b.hands / a.hands) < 1e-12);
  const icm = { kind: 'icm', stacks: [17.5, 17.5, 17.5, 14], starts: [20, 20, 20, 15.5], payouts: [6000, 4000], seats: [0, 1, 2] };
  const prize = admit(spotOf({ street: 'turn', stack: 17.5, utility: icm }), {});
  assert.ok(Math.abs(prize.solveMs / a.solveMs - THREEWAY_ICM_FACTOR.turn) < 1e-12);
  // Each street has its own.
  for (const street of Object.keys(CARDS)) {
    const [chips, money] = [false, true].map((utility) => threewayEstimate(prepareThreewaySpot(measuredSpec({ trio: 'co', street, tree: 'small', depth: '5', icm: utility })), { threads: 5 }));
    assert.deepEqual([chips.solveBound, money.solveBound], ['about', 'about'], street);
    assert.ok(Math.abs(money.solveMs / chips.solveMs - { flop: 2.2, turn: 2.2, river: 2.4 }[street]) < 1e-12, street);
  }
  assert.ok(prize.bytes > a.bytes);
  // Of a tree that is not taken nothing is added for it: it is the least the solve would take.
  const large = (utility) => threewayEstimate(spotOf({ street: 'turn', tree: 'large', stack: 37.5, utility }), { threads: 5 });
  assert.equal(large({ ...icm, stacks: [37.5, 37.5, 37.5, 14], starts: [40, 40, 40, 15.5] }).solveMs, large().solveMs);
  assert.equal(threewayClass({ street: 'turn', tree: 'small', ends: 1, hands: 1 }), THREEWAY_CLASSES.turn.small[0]);
});

// What the solves took (this kernel, whole decks, to 0.3 % of the pot; the development machine). `solves`: until no player could
// gain more, or until they were stopped (`reached` false); `converged`: the iterations and the seconds to 0.5 %. `iterations`: the
// time of one, by the number of workers and in a tournament.
const measured = JSON.parse(readFileSync(new URL('./fixtures/solver-threeway-measured.json', import.meta.url), 'utf8'));
const label = (row) => `${row.trio} ${row.street} ${row.tree} ${row.depth} ${row.icm ? 'icm' : 'chips'} x${row.threads}`;
const spots = new Map();
const measuredSpot = (row) => {
  const key = JSON.stringify([row.trio, row.street, row.tree, row.depth, row.icm]);
  if (!spots.has(key)) spots.set(key, prepareThreewaySpot(measuredSpec(row)));
  return spots.get(key);
};
// The time meant for a solve to come to 0.5 % of the pot, in seconds.
const meant = (street, tree) => ({ river: 5, turn: 120, flop: tree === 'small' ? 900 : 1500 })[street];
const inTime = (row, tree = row.tree) => row.reached && row.converged !== null && row.converged[1] <= meant(row.street, tree);

test('what is said of a solve is no less than it took, and near it where the size was set by it', () => {
  const said = new Map();
  // At 5 BB the names stand for one tree (above): what was measured of it counts for all three.
  const shared = { flop: 73062, turn: 1059, river: 13 };
  for (const row of measured.solves) {
    const spot = measuredSpot(row);
    assert.deepEqual([spot.layout.ends, handsIn(spot)], [row.ends, row.hands], label(row));
    const estimate = threewayEstimate(spot, { threads: row.threads });
    const ratio = estimate.solveMs / 1000 / row.seconds;
    // The peak of the whole process, with Node and what it had not yet given back; of what is refused too.
    assert.ok(estimate.bytes >= row.rss, `${label(row)}: ${estimate.bytes} ${row.rss}`);
    // Taken is what was in time, and nothing that was not.
    assert.equal(estimate.solveBound, inTime(row) ? 'about' : 'at-least', label(row));
    if (inTime(row)) {
      assert.ok(ratio >= 1, `${label(row)}: said ${ratio.toFixed(2)} of its time`);
    } else {
      assert.ok(ratio <= 1, `${label(row)}: said ${ratio.toFixed(2)} of its time, as the least`);
    }
    // In chips, of every size that this solve was measured for: what is said of the same solve under that name.
    if (!row.icm) for (const tree of NAMES) {
      if (tree !== row.tree && row.ends !== shared[row.street]) continue;
      const same = tree === row.tree ? spot : measuredSpot({ ...row, tree });
      if (same.layout.ends !== row.ends) continue; // (at 10 BB the large tree is another)
      const one = threewayClass({ ...row, tree });
      if (one?.measured && inTime(row, tree)) said.set(one, [...(said.get(one) ?? []), threewayEstimate(same, { threads: row.threads }).solveMs / 1000 / row.seconds]);
    }
  }
  const own = (rows, street, tree) => rows.filter((row) => row.street === street && (row.tree === tree || row.ends === shared[street]));
  // What an end took one thread, per hand; in a tournament its share of the factor.
  const nanosOf = (row) => (row.perIterationMs * 1e6 / row.ends / row.hands) * (THREEWAY_SPEEDUP[row.street][row.threads - 1] ?? 1) / (row.icm ? THREEWAY_ICM_FACTOR[row.street] : 1);
  for (const street of Object.keys(CARDS)) for (const tree of NAMES) range(street, tree).forEach((one, k, list) => {
    const name = `${street} ${tree} ${one.maxEnds} ${one.maxWork}`;
    const works = (taken) => own(measured.solves, street, tree).filter((row) => row.ends === one.maxEnds && inTime(row, tree) === taken).map((row) => row.ends * row.hands);
    // A size is that of one solve, in time or not as it says; the last that is taken with so many ends is the most of them.
    assert.ok(works(one.measured).includes(one.maxWork), name);
    if (one.measured && !list.slice(k + 1).some(({ maxEnds, measured: taken }) => taken && maxEnds === one.maxEnds)) assert.equal(one.maxWork, Math.max(...works(true)), name);
    const inside = (rows) => own(rows, street, tree).filter((row) => threewayClass({ ...row, tree }) === one);
    const iterations = inside(measured.solves).filter((row) => !row.icm).map((row) => row.iterations);
    // Refused: the fewest iterations that one of its spots did. Taken: those of the slowest in chips, and the most an end took and 5 % more.
    if (!one.measured) { assert.equal(one.iterations, Math.min(...iterations), name); return; }
    assert.equal(one.iterations, Math.max(...iterations), name);
    assert.equal(one.nanos, Math.ceil(Math.max(...inside([...measured.solves, ...measured.iterations]).map(nanosOf)) * 1.05), name);
    // And one of its spots takes nearly what is said.
    const ratios = said.get(one) ?? [];
    assert.ok(ratios.length > 0 && ratios.every((ratio) => ratio >= 1) && Math.min(...ratios) <= 1.3, `${name}: ${ratios.map((ratio) => ratio.toFixed(2)).join(' ')}`);
  });
});

test('the workers and the prize money are worth what was measured', () => {
  for (const row of measured.iterations) {
    const said = threewayEstimate(measuredSpot(row), { threads: row.threads });
    if (said.solveBound === 'about') assert.ok(said.perIterationMs >= row.perIterationMs, `${label(row)}: ${said.perIterationMs} ${row.perIterationMs}`);
  }
  const rows = [...measured.solves, ...measured.iterations];
  const tournaments = rows.filter((row) => row.icm);
  const ratios = tournaments.map((row) => row.perIterationMs / rows.find((other) => !other.icm && ['trio', 'street', 'tree', 'depth', 'threads'].every((key) => other[key] === row[key])).perIterationMs);
  assert.ok(ratios.length >= 6 && ratios.every((ratio) => ratio > 1), ratios.join(' '));
  // Measured again when the sums changed (issue 548), one worker: a chip spot before, which is what the times of the sizes are of, and
  // a tournament spot after. A street has the next tenth above the largest of all these, and enough where the time said of the chip spot was short.
  const since = measured.prizes.map((row) => row.prizesMs / row.chipsBeforeMs);
  assert.deepEqual(measured.prizes.map(({ trio, street, tree, depth }) => `${trio} ${street} ${tree} ${depth}`),
    ['co turn small 20', 'btn turn small 20', 'co@AsAhAdKh turn small 20', 'co@AsAhAdKcQs river medium 20', 'all river medium 20', 'btn flop small 5',
      'co@KsKd9c4h turn small 20', 'co@AsAhKdKc turn small 20', 'co@7s7h7d2c turn small 20', 'co@KsKd9c4h2s river medium 20', 'co@AsAhKdKcQs river medium 20', 'co@7s7h7d2cKh river medium 20']);
  const chipsSaid = measured.prizes.map((row) => threewayEstimate(measuredSpot(row), { threads: 1 }).perIterationMs);
  const least = (street) => Math.ceil(10 * Math.max(...ratios.filter((_, k) => tournaments[k].street === street),
    ...measured.prizes.flatMap((row, k) => (row.street === street ? [since[k], row.prizesMs / chipsSaid[k]] : [])))) / 10;
  assert.deepEqual([least('turn'), least('river')], [THREEWAY_ICM_FACTOR.turn, THREEWAY_ICM_FACTOR.river], since.join(' '));
  // No flop on which many hands tie was measured: it has the number of the turn, and that is enough for those that were.
  assert.ok(THREEWAY_ICM_FACTOR.flop === THREEWAY_ICM_FACTOR.turn && least('flop') <= THREEWAY_ICM_FACTOR.flop);
  for (const row of measured.prizes) {
    const said = threewayEstimate(measuredSpot({ ...row, icm: true }), { threads: 1 });
    assert.equal(said.solveBound, 'about', label(row));
    assert.ok(said.perIterationMs >= row.prizesMs, `${label(row)}: ${said.perIterationMs} for ${row.prizesMs}`);
  }
  // The least that is said of a refused spot starts from a part of what the fastest end took before the sums of issue 548, and no
  // spot measured with those sums took less than that part of its time before.
  const part = 0.4;
  for (const row of measured.prizes) assert.ok(row.chipsMs / row.chipsBeforeMs > part, `${label(row)}: ${row.chipsMs} of ${row.chipsBeforeMs}`);
  for (const street of Object.keys(CARDS)) {
    const fastest = Math.min(...rows.filter((row) => row.street === street && !row.icm).map((row) => (row.perIterationMs * 1e6 / row.ends / row.hands) * (THREEWAY_SPEEDUP[street][row.threads - 1] ?? 1)));
    assert.equal(THREEWAY_FASTEST[street], Math.floor(fastest * part), street);
  }
  // How many times faster the workers are: one spot of the street on one to five of them.
  for (const [street, tree, depth] of [['flop', 'small', '5'], ['turn', 'medium', '100']]) {
    const times = [1, 2, 3, 4, 5].map((threads) => measured.iterations.filter((row) => row.street === street && row.tree === tree && row.depth === depth && !row.icm && row.threads === threads).map((row) => row.perIterationMs));
    assert.ok(times.every((list) => list.length === 1), street);
    assert.deepEqual(THREEWAY_SPEEDUP[street], times.map(([ms]) => Math.round((100 * times[0][0]) / ms) / 100), street);
  }
  assert.deepEqual(THREEWAY_SPEEDUP.river, [1]);
});
