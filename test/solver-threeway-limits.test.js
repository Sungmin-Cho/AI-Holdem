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
const range = (street, tree, sidePots = false) => (sidePots ? THREEWAY_CLASSES.sidePots : THREEWAY_CLASSES)[street][tree];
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
  assert.deepEqual([Object.keys(THREEWAY_CLASSES), Object.keys(THREEWAY_CLASSES.sidePots)], [[...Object.keys(CARDS), 'sidePots'], Object.keys(CARDS)]);
  for (const sidePots of [false, true]) for (const street of Object.keys(CARDS)) {
    assert.deepEqual(Object.keys((sidePots ? THREEWAY_CLASSES.sidePots : THREEWAY_CLASSES)[street]), NAMES, street);
    for (const tree of NAMES) range(street, tree, sidePots).forEach((size, k, list) => {
      assert.deepEqual(Object.keys(size), ['maxEnds', 'maxWork', 'nanos', 'iterations', 'measured'], `${street} ${tree}`);
      // Later ones have room for more: for more ends, or as many and more hands; and never for more hands than were solved with so many ends.
      const { maxEnds: ends, maxWork: work } = list[k - 1] ?? { maxEnds: 0, maxWork: 0 };
      assert.ok(Number.isInteger(size.maxEnds) && Number.isInteger(size.maxWork) && (size.maxEnds > ends || (size.maxEnds === ends && size.maxWork > work)) && size.maxWork % size.maxEnds === 0 && size.nanos > 0 && Number.isInteger(size.iterations) && size.iterations > 0 && typeof size.measured === 'boolean', `${street} ${tree} ${k}`);
      // What is refused is said to take the least there was, what is taken more than that.
      assert.ok(size.measured ? size.nanos > THREEWAY_FASTEST[street] : size.nanos === THREEWAY_FASTEST[street], `${street} ${tree} ${k}`);
    });
  }
  // No name takes more than it was allowed: 800,000 ends on the flop, 50,000 on the turn; no large tree on the flop.
  for (const tree of NAMES) assert.ok([range('flop', tree).at(-1)?.maxEnds ?? 0, range('turn', tree).at(-1).maxEnds].every((most, k) => most <= [800_000, 50_000][k]), tree);
  assert.equal(treeTaken({ street: 'flop', tree: 'large', ends: 73062 }), false);
  const taken = (street, tree, depth) => sizes(street, tree, depth).map((n) => treeTaken({ street, tree, ends: n }));
  for (const tree of ['small', 'medium']) {
    assert.deepEqual([taken('flop', tree, 5), taken('flop', tree, 10), taken('flop', tree, 20)], [[true], [true, true], [true, false]], tree);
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
  for (const sidePots of [false, true]) for (const street of Object.keys(CARDS)) for (const tree of NAMES) for (const { maxEnds, maxWork } of range(street, tree, sidePots)) for (const n of [1, maxEnds - 1, maxEnds, maxEnds + 1]) {
    const most = threewayHands({ street, tree, sidePots, ends: n });
    assert.deepEqual([1, most, most + 1].map((hands) => threewayTaken({ street, tree, sidePots, ends: n, hands })), [most > 0, most > 0, false], `${street} ${tree} ${n} ${most}`);
    if (n <= maxEnds) assert.ok(most >= Math.floor(maxWork / n), `${street} ${tree} ${n} ${most}`);
  }
  // More ends were solved for so many fewer hands that the smaller tree has the more room: it is the one that says how many hands it may have.
  assert.deepEqual([129_510, 129_511].map((n) => threewayHands({ street: 'flop', tree: 'medium', sidePots: true, ends: n })), [3528, 3509]);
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
  // A large turn for more hands than were solved with so many ends: ranges that are nearly one hand each, which take far fewer iterations than the
  // others of such a size. What is said is the least all the same.
  const mostly = (hand) => ({ ...Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 0.0001])), [hand]: 1 });
  const lopsided = prepareThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'turn', board: ['As', 'Ah', '4c', '7d'], pot: 9, stacks: [17.5, 17.5, 17.5],
    ranges: ['QQ', 'KK', 'AA'].map(mostly), tree: 'large', line: null, observed: null });
  const least = admit(lopsided, {});
  assert.deepEqual([least.ends, least.hands, least.reason, least.solveBound], [22_107, 3384, 'threeway-time', 'at-least']);
  near(least.solveMs, (THREEWAY_FASTEST.turn * 22_107 * 3384) / speed / 1e6);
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
    assert.ok(Math.abs(money.solveMs / chips.solveMs - { flop: 2.6, turn: 2.2, river: 2.6 }[street]) < 1e-12, street);
  }
  assert.ok(prize.bytes > a.bytes);
  // Of a tree that is not taken nothing is added for it: it is the least the solve would take.
  const large = (utility) => threewayEstimate(spotOf({ street: 'turn', tree: 'large', stack: 37.5, utility }), { threads: 5 });
  assert.equal(large({ ...icm, stacks: [37.5, 37.5, 37.5, 14], starts: [40, 40, 40, 15.5] }).solveMs, large().solveMs);
  assert.equal(threewayClass({ street: 'turn', tree: 'small', ends: 1, hands: 1 }), THREEWAY_CLASSES.turn.small[0]);
});

// What the solves took (whole decks; the development machine). `solves`: until no player could gain more than 0.3 % of the pot; `converged`: the
// iterations and the seconds to 0.5 %. `iterations`: some iterations alone, of spots that were not solved to the end. `workers`: one spot of a street on one to
// five workers. `ties`: rivers on which everybody ties, which no size was set by. `perIterationMs` is the mean, `medianMs` the median.
const measured = JSON.parse(readFileSync(new URL('./fixtures/solver-threeway-measured.json', import.meta.url), 'utf8'));
const everyRow = [...measured.solves, ...measured.iterations, ...measured.workers];
const label = (row) => `${row.trio} ${row.street} ${row.tree} ${row.starts ? `${row.starts}/${row.pot}` : row.depth} ${row.icm ? 'icm' : 'chips'} x${row.threads}`;
const spots = new Map();
const measuredSpot = (row) => {
  const key = JSON.stringify([row.trio, row.street, row.tree, row.depth, row.starts, row.pot, row.icm]);
  if (!spots.has(key)) spots.set(key, prepareThreewaySpot(measuredSpec(row)));
  return spots.get(key);
};
// The time meant for a solve to come to 0.5 % of the pot, in seconds.
const meant = (street, tree) => ({ river: 5, turn: 120, flop: tree === 'small' ? 900 : 1500 })[street];
const sidePotsOf = (row) => row.starts !== undefined;
const classOf = (row, tree = row.tree) => threewayClass({ street: row.street, tree, sidePots: sidePotsOf(row), ends: row.ends, hands: row.hands });
// At 5 BB the names stand for one tree (above): what was measured of it counts for all three.
const shared = { flop: 73062, turn: 1059, river: 13 };
const counts = (row, street, tree, sidePots) => row.street === street && sidePotsOf(row) === sidePots && (row.tree === tree || (!sidePots && row.ends === shared[street]));
/** What an end took one thread, per hand of the three ranges together: ns. */
const nanosOf = (row, ms = row.perIterationMs) => (ms * 1e6 / row.ends / row.hands) * (THREEWAY_SPEEDUP[row.street][row.threads - 1] ?? 1);

test('what is said of a solve is no less than it took, and near it where the size was set by it', () => {
  // But for two in prize money with a side pot, by 1.4 % and 0.3 %. How many iterations a solve takes is said from those in chips, and the turn took
  // 140 where the slowest of its size in chips took 120; the factor is of the median iteration, and the flop's mean was 1.2 % above that.
  const short = { 'btn turn medium 20,40,40/7.5 icm x5': 0.98, 'btn flop small 4,5,5/7.5 icm x5': 0.99 };
  const less = [];
  for (const row of measured.solves) {
    const spot = measuredSpot(row);
    assert.deepEqual([spot.layout.ends, handsIn(spot), spot.sidePots], [row.ends, row.hands, sidePotsOf(row)], label(row));
    const estimate = threewayEstimate(spot, { threads: row.threads });
    // The peak of the whole process, with Node and what it had not yet given back.
    assert.ok(estimate.bytes >= row.rss, `${label(row)}: ${estimate.bytes} ${row.rss}`);
    // Each of them came to 0.5 % in the time meant for it, and its size is taken.
    assert.ok(row.reached && row.converged[1] <= meant(row.street, row.tree), label(row));
    assert.equal(estimate.solveBound, 'about', label(row));
    const ratio = estimate.solveMs / 1000 / row.seconds;
    if (ratio < 1) less.push(label(row));
    assert.ok(ratio >= (short[label(row)] ?? 1), `${label(row)}: said ${ratio.toFixed(3)} of its time`);
  }
  assert.deepEqual(less.sort(), Object.keys(short).sort());
  for (const sidePots of [false, true]) for (const street of Object.keys(CARDS)) for (const tree of NAMES) range(street, tree, sidePots).forEach((one) => {
    const name = `${street} ${tree} ${sidePots ? 'side pot' : ''} ${one.maxEnds} ${one.maxWork / one.maxEnds}`;
    assert.equal(one.measured, true, name);
    // What was solved in chips, and everything that was measured in chips, of this size.
    const inside = (rows) => rows.filter((row) => !row.icm && counts(row, street, tree, sidePots) && classOf(row, tree) === one);
    const solved = inside(measured.solves);
    // A size is that of one solve: so many ends for so many hands, in the time meant for it under this name.
    assert.ok(solved.some((row) => row.ends === one.maxEnds && row.ends * row.hands === one.maxWork && row.converged[1] <= meant(street, tree)), name);
    // The iterations of the slowest, and the most an end took and 5 % more.
    assert.equal(one.iterations, Math.max(...solved.map((row) => row.iterations)), name);
    assert.equal(one.nanos, Math.ceil(Math.max(...inside(everyRow).map((row) => nanosOf(row))) * 1.05), name);
    // And one of its spots takes nearly what is said: half of it at least (small turns, which are said to take what four of a kind on the board does).
    const ratios = solved.map((row) => (row.ends * row.hands * one.nanos * one.iterations * 1.16) / (THREEWAY_SPEEDUP[street][row.threads - 1] ?? 1) / 1e9 / row.seconds);
    assert.ok(Math.min(...ratios) >= 1 && Math.min(...ratios) <= 2, `${name}: ${ratios.map((ratio) => ratio.toFixed(3)).join(' ')}`);
  });
  // No size takes more hands than were solved with its trees: with so many ends, the most that is taken is the most that was solved.
  for (const row of measured.solves.filter((one) => !one.icm)) {
    const same = measured.solves.filter((one) => !one.icm && counts(one, row.street, row.tree, sidePotsOf(row)) && one.ends >= row.ends);
    assert.equal(threewayHands({ street: row.street, tree: row.tree, sidePots: sidePotsOf(row), ends: row.ends }), Math.floor(Math.max(...same.map((one) => one.ends * one.hands)) / row.ends), label(row));
  }
});

test('a flop that two boards were solved on for other hands is two sizes, and a board everybody ties on is no size', () => {
  // As one size both would be said to take the hands of one and the iterations of the other, and the one that was solved in less than half its
  // deadline would be refused.
  const [few, many] = THREEWAY_CLASSES.flop.medium.filter(({ maxEnds }) => maxEnds === 688_563);
  const said = ({ maxWork, nanos }, iterations) => (maxWork * nanos * iterations * 1.16) / THREEWAY_SPEEDUP.flop[4] / 1e6;
  assert.ok(said(few, few.iterations) < THREEWAY_DEADLINES.flop && said(many, many.iterations) < THREEWAY_DEADLINES.flop);
  assert.ok(said({ ...many, nanos: few.nanos }, few.iterations) > THREEWAY_DEADLINES.flop);
  for (const row of measured.solves.filter(({ ends, icm }) => ends === 688_563 && !icm)) assert.equal(admit(measuredSpot(row), {}).reason, null, label(row));
  // What is said of a river everybody ties on is short: it says so in threeway-limits.js, and its deadline is far.
  assert.ok(measured.ties.length >= 4);
  for (const row of measured.ties) {
    assert.ok(row.street === 'river' && nanosOf(row) > 2 * classOf(row).nanos, label(row));
    const answer = admit(measuredSpot(row), { threads: 1 });
    assert.deepEqual([answer.reason, answer.perIterationMs < row.perIterationMs], [null, true], label(row));
    assert.ok(row.perIterationMs * classOf(row).iterations * 1.16 < THREEWAY_DEADLINES.river, label(row));
  }
});

test('the workers and the prize money are worth what was measured', () => {
  for (const row of everyRow.filter(({ icm }) => !icm)) {
    const said = threewayEstimate(measuredSpot(row), { threads: row.threads });
    if (said.solveBound === 'about') assert.ok(said.perIterationMs >= row.perIterationMs, `${label(row)}: ${said.perIterationMs} ${row.perIterationMs}`);
  }
  // Prize money: how much longer an iteration was than the chip time of its size, by the board. The factor is the most of them to the next tenth.
  // That of the turn is less than the most: these three boards take longer than is said, by no more than this, and no other does.
  const short = { '2c2d2h2s': 1.45, AsAhKdKc: 1.23, AsAhAdKh: 1.17 };
  for (const [sidePots, street] of [[false, 'flop'], [false, 'turn'], [false, 'river'], [true, 'flop'], [true, 'turn']]) {
    const factor = (sidePots ? THREEWAY_ICM_FACTOR.sidePots : THREEWAY_ICM_FACTOR)[street];
    const times = everyRow.filter((row) => row.icm && row.street === street && sidePotsOf(row) === sidePots).map((row) => [row.trio.split('@')[1] ?? 'the preset board', nanosOf(row, row.medianMs) / classOf(row).nanos]);
    assert.ok(times.length > 0, `${street} ${sidePots}`);
    if (street === 'turn' && !sidePots) {
      assert.deepEqual(new Set(times.filter(([, most]) => most > factor).map(([board]) => board)), new Set(Object.keys(short)));
      for (const [board, most] of times) assert.ok(most <= factor * (short[board] ?? 1), `${board}: ${most}`);
    } else assert.equal(factor, Math.ceil(Math.max(...times.map(([, most]) => most)) * 10) / 10, `${street} ${sidePots}`);
  }
  // No river with a side pot was measured in prize money: it has the number of the others.
  assert.equal(everyRow.some((row) => row.icm && row.street === 'river' && sidePotsOf(row)), false);
  assert.equal(THREEWAY_ICM_FACTOR.sidePots.river, THREEWAY_ICM_FACTOR.river);
  // The least that is said of a refused spot: nine tenths of what the fastest end took.
  for (const street of Object.keys(CARDS)) {
    const fastest = Math.min(...everyRow.filter((row) => row.street === street && !row.icm).map((row) => nanosOf(row)));
    assert.equal(THREEWAY_FASTEST[street], Math.floor(fastest * 0.9), street);
  }
  // How many times faster the workers are: one spot of the street on one to five of them, no more than it was.
  for (const street of ['flop', 'turn']) {
    const rows = measured.workers.filter((row) => row.street === street);
    assert.deepEqual([rows.map(({ threads }) => threads), new Set(rows.map((row) => label({ ...row, threads: 0 }))).size], [[1, 2, 3, 4, 5], 1], street);
    assert.deepEqual(THREEWAY_SPEEDUP[street], rows.map(({ perIterationMs }) => Math.floor((100 * rows[0].perIterationMs) / perIterationMs + 1e-9) / 100), street);
  }
  assert.deepEqual(THREEWAY_SPEEDUP.river, [1]);
});
