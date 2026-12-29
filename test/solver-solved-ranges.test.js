// #498 PR-C3 (DESIGN §14.4, S2 to S6): postflop spots whose two starting ranges come from a finished preflop solve — what a range is made from,
// the pot and the stacks of an end, a preset spot of one, and a played hand of a two-seat table. No service, no page: the pure files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { newDeck } from '../engine/cards.js';
import { positionsOf } from '../engine/positions.js';
import { replayRecord } from '../shared/hand-replay.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { FLOP_STREETS, HOST_ID, REPLAY_STREETS, replayDecisionRows, replaySpot } from '../training/solver/from-replay.js';
import { solvedPresetSpot } from '../training/solver/presets.js';
import { normalizeSpec, specDigest } from '../training/solver/spot.js';
import { COACH_RANGE_METHOD, reweightRange } from '../training/ranges/coach-estimate.js';
import { cardInt } from '../shared/poker-eval.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { flopEndsOf, hundredthsOf, lastRaiser, rangeOfReach, reachReader, treeLine } from '../training/preflop-solver/flop-ends.js';
import { resultEnds, solvedOrigin, solvedPresetSource } from '../training/preflop-solver/solved-ends.js';
import { nodeOf } from '../training/preflop-solver/lab-view.js';
import { labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { rangeSourceTexts } from '../server/drill-public/lab-format.js';

const C = HAND_CLASSES.length;
const treeOf = (stacksBb, anteBbPercent) => { const { spec, tables } = resolveSpec({ schema: 1, seats: stacksBb.length, stacks: stacksBb.map((x) => Math.round(x * 100)), ante: anteBbPercent }); return buildTree(spec, tables); };
/** A result of a tree nobody solved: every action of every class has the probability `chance(node, action, class)` before they are made to add up. */
function resultOf(tree, chance) {
  const strategy = new Float64Array(tree.edges * C);
  for (const node of tree.nodes) for (let c = 0; c < C; c += 1) {
    const all = node.actions.map((_, i) => chance(node, i, c));
    const total = all.reduce((a, b) => a + b, 0);
    all.forEach((x, i) => { strategy[(node.edge0 + i) * C + c] = x / total; });
  }
  return { hashes: { model: { classes: C } }, nodes: tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] })), strategy };
}
const uneven = (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11);
const chanceOf = (tree, chance, history, step, c) => { const node = tree.nodes.find((one) => one.history === history); const all = node.actions.map((_, i) => chance(node, i, c)); return all[node.actions.indexOf(step)] / all.reduce((a, b) => a + b, 0); };

// ---------------------------------------------------------------- ranges and ends
test('S2: a range is each class\'s reach by its own actions: not by how many combos it has, not by what the others did, nothing for a seat that never acted', () => {
  const tree = treeOf([100, 100, 100], 100);
  const reachOf = reachReader(resultOf(tree, uneven), 3);
  const history = '0r230 1r920 2f 0c'; // the button acts twice
  const [button, small, big] = reachOf(history).map(rangeOfReach);
  HAND_CLASSES.forEach((name, c) => {
    const first = chanceOf(tree, uneven, '', 'r230', c);
    const again = chanceOf(tree, uneven, '0r230 1r920 2f', 'c', c);
    assert.equal(button[name], Math.round(first * again * 1e4) / 1e4, name);
    assert.equal(small[name], Math.round(chanceOf(tree, uneven, '0r230', 'r920', c) * 1e4) / 1e4, name);
    assert.equal(big[name], Math.round(chanceOf(tree, uneven, '0r230 1r920', 'f', c) * 1e4) / 1e4, name);
  });
  assert.ok(Object.values(button).every((x) => x < 1), 'no weight is brought up to 1');
  assert.deepEqual(Object.values(rangeOfReach(reachOf('')[2])), new Array(C).fill(1));
  // what rounds to nothing is no hand of the range; what is little is one
  assert.deepEqual(rangeOfReach(Float64Array.from({ length: C }, (_, c) => (c === 0 ? 0.00004 : c === 1 ? 0.0003 : 0))), { [HAND_CLASSES[1]]: 0.0003 });
});

test('S3: the pot, what is behind and who acts first at an end, by hand; the last fold leads to one as well', () => {
  const end = (stacks, ante, history) => { const { seats, pot, behind, potType } = flopEndsOf(treeOf(stacks, ante)).find((one) => one.history === history); return { seats, pot: pot / 100, behind: behind / 100, potType }; };
  assert.deepEqual(end([40, 40], 100, '0l 1k'), { seats: [1, 0], pot: 3, behind: 38, potType: 0 });
  // three seats: the button folds to the re-raise; the small blind and the big blind... here the small blind is out of position against the button
  assert.deepEqual(end([100, 100, 100], 100, '0r230 1r920 2c 0f'), { seats: [1, 2], pot: 21.7, behind: 89.8, potType: 2 });
  // the big blind re-raises, the button lets its 2.1 go: 2 x 9.45 + 2.1 + 1
  assert.deepEqual(end([40, 40, 40], 100, '0r210 1c 2r945 0f 1c'), { seats: [1, 2], pot: 22, behind: 29.55, potType: 2 });
  // a stack a seat: the shorter of the two in the pot
  assert.deepEqual(end([60, 25, 80], 0, '0r230 1f 2c'), { seats: [2, 0], pot: 5.1, behind: 57.7, potType: 1 });
  assert.deepEqual(['0l 1k', '0r230 1r920 2c 0f', '0l 1r400 0c'].map(lastRaiser), [null, 1, 1]);
});

// A finished result as the service holds it: its request, its spec and tables, and the ends of its tree.
const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
function heldOf({ stacksBb, anteBbPercent, eqr, converged = true, chance = uneven }) {
  const request = preflopLabRequest({ seats: stacksBb.length, stacksBb, anteBbPercent, payouts: null, ...(eqr === undefined ? {} : { eqr }) });
  const { spec, tables, hash } = labSpecOf(request, { pins: PINS });
  const tree = buildTree(spec, tables);
  const made = resultOf(tree, chance);
  const cells = () => new Float64Array(tree.nodes.length * C).fill(0.25);
  const result = { ...made, hashes: { ...made.hashes, spec: hash }, ownReach: cells(), cfMass: cells(), classValue: cells(), converged, abstraction: ['tree-v2', 'eqr-v1-uncalibrated'] };
  return { request, result, tables, ends: resultEnds({ spec, tables }, result) };
}

test('S3: what an action of a node leads to: a flop end with its seats, its pot and what is behind (a fold may too), or none; nothing is said of it unasked', () => {
  const { result, ends } = heldOf({ stacksBb: [100, 100, 100], anteBbPercent: 100 });
  const at = (history) => result.nodes.findIndex((node) => node.history === history);
  const said = (history) => Object.fromEntries(nodeOf(result, at(history), 3, { endOf: ends.endOf }).actions.map(({ code, child, end }) => [code, end === null ? (child === null ? 'end' : 'node') : end]));
  assert.deepEqual(said('0r230 1r920 2c'), { f: { seats: 2, pot: 21.7, behind: 89.8 }, c: { seats: 3, pot: 28.6, behind: 89.8 }, r3036: 'node', a: 'node' });
  assert.deepEqual(said('0f 1l'), { k: { seats: 2, pot: 3, behind: 98 }, r400: 'node', a: 'node' });
  assert.equal(said('0f 1a').f, 'end');
  assert.equal(said('0f 1a').c, 'end', 'an all-in end is no flop end');
  for (const { code, label, child, ...rest } of nodeOf(result, 0, 3).actions) assert.deepEqual(rest, {}, `${code} ${label} ${child}`);
});

test('S10: a result that is not of the tree its request makes is a fault, not an answer', () => {
  const { request, result, tables } = heldOf({ stacksBb: [40, 40], anteBbPercent: 100 });
  const { spec } = labSpecOf(request, { pins: PINS });
  const bent = (change) => { const nodes = structuredClone(result.nodes); change(nodes); return { ...result, nodes }; };
  for (const other of [bent((nodes) => { nodes[1].history = '0r310'; }), bent((nodes) => { nodes.pop(); }), bent((nodes) => { nodes[0].seat = 1; }), bent((nodes) => { nodes[0].actions[2] = 'r310'; }), bent((nodes) => { nodes[0].actions.pop(); })]) {
    assert.throws(() => resultEnds({ spec, tables }, other), { code: 'PREFLOP_INTERNAL' });
  }
});

test('S2, S10: the source of a preset spot from an end of a solve: its ranges first to act first, who raised last, where it comes from; other ends and results that did not converge are none', () => {
  const held = heldOf({ stacksBb: [60, 100, 40], anteBbPercent: 50, eqr: 'v2' });
  const history = '0r230 1f 2r920 0c';
  const source = solvedPresetSource(held, history);
  const reach = reachReader(held.result, 3)(history).map(rangeOfReach);
  assert.deepEqual(source.ranges, [reach[2], reach[0]], 'the big blind acts first against the button');
  assert.deepEqual([source.positions, source.aggressor, source.seated, source.potType, source.depth], [['BB', 'BTN'], 0, 3, '3bp', 40]);
  assert.deepEqual([source.pot, source.behind], [19.4, [30.3, 30.3]]);
  assert.deepEqual(source.origin, { specHash: held.result.hashes.spec, seats: 3, stacksBb: [60, 100, 40], anteBbPercent: 50, history,
    eqr: { id: 'v2', status: held.tables.eqr.status }, abstraction: ['tree-v2', 'eqr-v1-uncalibrated'], projection: [] });
  assert.deepEqual(solvedOrigin(held, history), source.origin);
  assert.deepEqual(solvedPresetSource(held, '0f 1l 2k').aggressor, null);
  // the depth is that of the two who see the flop: a shorter seat that folded says nothing of it
  const folded = solvedPresetSource(heldOf({ stacksBb: [60, 25, 80], anteBbPercent: 0 }), '0r230 1f 2r920 0c');
  assert.deepEqual([folded.depth, folded.positions, folded.behind], [60, ['BB', 'BTN'], [50.8, 50.8]]);
  // three seats, a node, a fold, an all-in, no history of the tree
  for (const other of ['0r230 1c 2c', '0r230', '0f 1f', '0a 1f 2c', '0r999 1f 2c', '']) assert.deepEqual(solvedPresetSource(held, other), { reason: 'preflop-end' }, other);
  assert.deepEqual(solvedPresetSource(heldOf({ stacksBb: [60, 100, 40], anteBbPercent: 50, converged: false }), history), { reason: 'preflop-unconverged' });
});

// ---------------------------------------------------------------- a preset spot
const SIDE = [{ AA: 0.4, KQs: 0.2, '76s': 0.05 }, { KK: 0.3, AKo: 0.6, T9s: 0.0004 }];
const sourceOf = (extra = {}) => ({ ranges: SIDE, pot: 5.7, behind: [36.9, 37.9], aggressor: 1, positions: ['BB', 'BTN'], seated: 6, potType: 'srp', depth: 40, origin: { specHash: 'h', history: 'x' }, ...extra });
const BOARD = { flop: ['Ks', '8h', '3d'], turn: ['Ks', '8h', '3d', '7c'], river: ['Ks', '8h', '3d', '7c', '2d'] };

test('S2: a flop spot has the solve\'s ranges as they are, to the hash of a spot written by hand', () => {
  const { spec, context, spotKeys } = solvedPresetSpot({ street: 'flop', board: BOARD.flop, tree: 'light' }, sourceOf());
  const byHand = { schemaVersion: 1, street: 'flop', board: BOARD.flop, pot: 5.7, stack: 36.9, ranges: SIDE, tree: { bet: [0.5], raise: [0.6], maxRaises: 1 }, line: null, observed: null };
  assert.equal(specDigest(normalizeSpec(spec)), specDigest(normalizeSpec(byHand)));
  assert.deepEqual(normalizeSpec(spec).ranges, SIDE, 'the largest weights are 0.4 and 0.6 and stay so');
  assert.deepEqual(spotKeys, []);
  assert.deepEqual([context.origin, context.depth, context.ranges], ['solved', 40, { source: 'preflop-solver', specHash: 'h', history: 'x' }]);
});

test('S4: after an earlier street the ranges are reweighted by what was seen, the last raiser betting; a limped pot has no line with a bet', () => {
  const cards = BOARD.turn.map((card) => cardInt(card));
  const checked = solvedPresetSpot({ street: 'turn', board: BOARD.turn, flopLine: 'xx', tree: 'light' }, sourceOf());
  assert.deepEqual(checked.spec.ranges, SIDE.map((range) => reweightRange(range, [{ action: 'check', board: cards.slice(0, 3) }])));
  assert.equal(Math.max(...Object.values(checked.spec.ranges[0])), 1, 'relative weights, as the chart\'s ranges have');
  assert.deepEqual([checked.spec.pot, checked.spec.stack], [5.7, 36.9]);
  const bet = 0.75 * 5.7;
  for (const aggressor of [0, 1]) {
    const { spec, context } = solvedPresetSpot({ street: 'turn', board: BOARD.turn, flopLine: 'bet75-call', tree: 'light' }, sourceOf({ aggressor }));
    assert.deepEqual([spec.pot, spec.stack], [14.25, 32.625]);
    const raised = [...(aggressor === 1 ? [] : []), { action: 'raise', board: cards.slice(0, 3), share: 0.75, callAmount: 0 }];
    assert.deepEqual(spec.ranges[aggressor], reweightRange(SIDE[aggressor], raised), `side ${aggressor} bets`);
    const called = [...(aggressor === 1 ? [{ action: 'check', board: cards.slice(0, 3) }] : []), { action: 'call', board: cards.slice(0, 3), potTotal: 5.7 + bet, callAmount: bet, amount: bet }];
    assert.deepEqual(spec.ranges[1 - aggressor], reweightRange(SIDE[1 - aggressor], called));
    assert.equal(context.ranges.method !== undefined, true);
  }
  const limped = sourceOf({ aggressor: null, potType: 'limped' });
  assert.throws(() => solvedPresetSpot({ street: 'turn', board: BOARD.turn, flopLine: 'bet33-call', tree: 'light' }, limped), { code: 'SOLVER_SPEC_INVALID', reason: 'preflop-line' });
  assert.throws(() => solvedPresetSpot({ street: 'river', board: BOARD.river, flopLine: 'xx', turnLine: 'bet33-call', tree: 'light' }, limped), { reason: 'preflop-line' });
  assert.equal(solvedPresetSpot({ street: 'river', board: BOARD.river, flopLine: 'xx', turnLine: 'xx', tree: 'light' }, limped).spec.pot, 5.7);
});

test('a preset spot of a solve is refused as one of the chart is: the board, the line, the tree, a range with nothing in it', () => {
  const bad = (input, source, code) => assert.throws(() => solvedPresetSpot({ street: 'turn', board: BOARD.turn, flopLine: 'xx', tree: 'light', ...input }, sourceOf(source)), { code });
  bad({ board: BOARD.flop }, {}, 'SOLVER_SPEC_INVALID');
  bad({ board: ['Ks', 'Ks', '3d', '7c'] }, {}, 'SOLVER_SPEC_INVALID');
  bad({ flopLine: 'bet50-call' }, {}, 'SOLVER_SPEC_INVALID');
  bad({ tree: 'oak' }, {}, 'SOLVER_SPEC_INVALID');
  bad({ tree: { bet: [0.5], raise: [], maxRaises: 0 } }, {}, 'SOLVER_SPEC_INVALID');
  bad({ street: 'flop', board: BOARD.flop }, { ranges: [{}, SIDE[1]] }, 'SOLVER_RANGE_EMPTY');
  bad({}, { ranges: [SIDE[0], {}] }, 'SOLVER_RANGE_EMPTY');
});

// ---------------------------------------------------------------- a played hand through the tree
const line = (tree, actions, bb = 100) => treeLine(tree, actions.map(([seat, action, to, allIn]) => ({ seat, action, to, allIn: allIn === true })), bb);
test('S6: a played line goes by the tree\'s own sizes: at a bound it is inside, past it out, and what is a tenth off is told', () => {
  const tree = treeOf([40, 40], 100);
  assert.deepEqual(tree.nodes[0].actions, ['f', 'l', 'r300', 'a']);
  const open = (to, bb = 100) => line(tree, [[0, 'raise', to], [1, 'call']], bb);
  assert.deepEqual(open(300), { history: '0r300 1c', projected: [], raises: [{ name: 'open-size', chips: 300, solved: 3 }] });
  // two thirds to one and a half; nine tenths to eleven
  assert.deepEqual([200, 199, 450, 451].map((to) => open(to)?.projected ?? null), [['open-size'], null, ['open-size'], null]);
  assert.deepEqual([270, 269, 330, 331].map((to) => open(to).projected.length), [0, 1, 0, 1]);
  // (the same with chips a quotient would get wrong: 945 of 1050 is nine tenths)
  const three = line(tree, [[0, 'raise', 300], [1, 'raise', 945], [0, 'call']]);
  assert.deepEqual([tree.nodes.find((node) => node.history === '0r300').actions.find((code) => code[0] === 'r'), three.projected, three.history], ['r1050', [], '0r300 1r1050 0c']);
  assert.equal(line(tree, [[0, 'raise', 300], [1, 'raise', 944], [0, 'call']]).projected.join(), '3bet-size');
  // a limp is what the engine calls a call; a check behind it
  assert.equal(line(tree, [[0, 'call'], [1, 'check']]).history, '0l 1k');
  assert.equal(line(tree, [[0, 'call'], [1, 'raise', 350], [0, 'call']]).history, '0l 1r350 0c');
});

test('S6: what a solve has not is no line of it: an all-in, a raise where the tree has none, a hand that is not at the flop', () => {
  const tree = treeOf([40, 40], 100);
  assert.equal(line(tree, [[0, 'raise', 300, true], [1, 'call']]), null, 'an all-in');
  assert.equal(line(tree, [[0, 'raise', 300], [1, 'raise', 1050], [0, 'raise', 2300], [1, 'call']]), null, 'the tree has only the all-in there');
  assert.equal(line(tree, [[0, 'raise', 300]]), null);
  assert.equal(line(tree, [[0, 'fold']]), null);
  assert.equal(line(tree, [[1, 'raise', 300], [0, 'call']]), null, 'the other seat');
  assert.equal(line(tree, [[0, 'check'], [1, 'check']]), null);
  assert.equal(hundredthsOf(2650, 100), 2650);
  assert.equal(hundredthsOf(3205, 200), 1603, 'the half goes up');
  assert.equal(hundredthsOf(2500500000000050, 100000000000002), 2500);
});

// ---------------------------------------------------------------- hands of a two-seat table
/** One heads-up hand dealt by the engine: `act(legal, label, street)` says what each player does; the host is the first seat. */
function play({ stacks, blinds0 = [50, 100], percent = 100, button = 0, act, runout = null }) {
  const game = createGame({ aiCount: 1, levelEvery: 1000, startStack: 5000, button, blinds0, ...(percent === null ? {} : { ante: { format: 'bb', bbPercent: percent } }), replayReveal: 'all', showdownPolicy: 'open' });
  game.seats.forEach((seat, k) => { seat.stack = stacks[k]; });
  const deck = newDeck();
  if (runout !== null) runout(deck);
  let { state } = startHand(game, { deck });
  const labels = positionsOf(state);
  while (!legalFor(state).handOver) {
    const legal = legalFor(state);
    const [action, amount] = act(legal, labels[legal.toAct], state.hand.street, state.hand);
    state = applyAction(state, legal.toAct, action, amount).state;
  }
  return { replay: replayRecord(state.lastHand, { reveal: 'all' }), labels };
}
const passive = (legal) => [legal.canCheck ? 'check' : 'call'];
const opened = (to, answer = 'call') => (legal, label, street) => (street === 'preflop' ? (label === 'BTN/SB' && legal.callAmount === 50 ? ['raise', to] : [answer]) : passive(legal));
const idOn = (replay, street) => replay.actions.find((action) => action.playerId === HOST_ID && action.street === street).decisionId;
/** A lab's solves: every game it is asked for has one, by `chance`; `none` has no result. `asked` keeps the games. */
const solves = ({ chance = uneven, none = false } = {}) => {
  const asked = [];
  return { asked, treeOf: ({ stacksBb, anteBbPercent }) => treeOf(stacksBb, anteBbPercent), find: (game) => { asked.push(game); if (none) return null; const tree = treeOf(game.stacksBb, game.anteBbPercent); return { reachOf: reachReader(resultOf(tree, chance), 2), originOf: (history) => ({ specHash: JSON.stringify(game), history }) }; } };
};
const NO_CHART = () => { throw new Error('the chart is not read'); };

test('S5, S6: a heads-up hand with an ante becomes a spot: the solve\'s ranges, the hand\'s own pot and stacks', () => {
  const { replay, labels } = play({ stacks: [4000, 4000], act: opened(330) });
  for (const [street, streets] of [['flop', FLOP_STREETS], ['turn', REPLAY_STREETS], ['river', REPLAY_STREETS]]) {
    const lab = solves();
    const made = replaySpot(replay, idOn(replay, street), NO_CHART, { tree: 'light', streets, solved: lab });
    assert.equal(made.eligible, true, `${street}: ${made.reason}`);
    assert.deepEqual(lab.asked, [{ stacksBb: [40, 40], anteBbPercent: 100 }]);
    assert.deepEqual([made.spec.pot, made.spec.stack], [7.6, 35.7]);
    assert.deepEqual(made.context.positions, ['BB', 'SB']);
    assert.deepEqual(made.spotKeys, []);
    assert.equal(made.hero.side, labels[HOST_ID] === 'BB' ? 0 : 1);
    const reach = reachReader(resultOf(treeOf([40, 40], 100), uneven), 2)('0r300 1c').map(rangeOfReach);
    if (street === 'flop') assert.deepEqual(made.spec.ranges, [reach[1], reach[0]], 'as they are');
    else assert.equal(Math.max(...Object.values(made.spec.ranges[0])), 1);
    assert.deepEqual(made.context.ranges.played, { blind: 100, stacks: [{ position: 'SB', chips: 4000, solved: 40 }, { position: 'BB', chips: 4000, solved: 40 }], raises: [{ name: 'open-size', chips: 330, solved: 3 }],
      pot: { chips: 760, solved: 7 }, behind: { chips: 3570, solved: 36 } });
    assert.deepEqual([made.context.ranges.source, made.context.ranges.history, made.context.ranges.projection], ['preflop-solver', '0r300 1c', []]);
    assert.deepEqual([Object.hasOwn(made.context.ranges, 'method'), made.context.ranges.method], street === 'flop' ? [false, undefined] : [true, COACH_RANGE_METHOD.id], 'whether they were reweighted since the flop is said');
  }
  // the same hand for who does not ask for a solve's ranges: refused as ever, with nothing looked for
  assert.deepEqual(replaySpot(replay, idOn(replay, 'turn'), NO_CHART, { tree: 'light' }), { eligible: false, reason: 'ante' });
  const plain = play({ stacks: [4000, 4000], percent: null, act: opened(300) }).replay;
  assert.deepEqual(replaySpot(plain, idOn(plain, 'turn'), NO_CHART, { tree: 'light' }), { eligible: false, reason: 'no-preflop-range' });
  assert.deepEqual(replaySpot(plain, idOn(plain, 'turn'), NO_CHART, { tree: 'light', solved: solves() }).spec.pot, 6);
});

test('S6: what was played goes as chips and the blind they are of, and is told rounded once from those, to four places or as many as tell it from what was solved', () => {
  /** The lines of a hand of two stacks of `stack` whose small blind opens to `to` and is called (blinds of `bb / 2` and `bb`), or limps in when `to` is null. */
  const lines = ({ bb, stack, to = null, other = stack }) => {
    const { replay } = play({ stacks: [stack, other], blinds0: [bb / 2, bb], act: (legal, label, street) => (street === 'preflop' ? (to !== null && label === 'BTN/SB' && legal.callAmount === bb / 2 ? ['raise', to] : passive(legal)) : passive(legal)) });
    const made = replaySpot(replay, idOn(replay, 'turn'), NO_CHART, { tree: 'light', solved: solves() });
    assert.equal(made.eligible, true, made.reason);
    const { ranges } = made.context;
    assert.deepEqual([ranges.played.blind, ranges.played.stacks.map(({ chips }) => chips).sort((x, y) => x - y)], [bb, [stack, other].sort((x, y) => x - y)]);
    return rangeSourceTexts({ origin: 'replay', seated: 2, potType: 'srp', positions: ['BB', 'SB'], tree: 'light', ranges: { ...ranges, seats: 2, stacksBb: [40, 40], anteBbPercent: 100, abstraction: [] } }, made.spec).lines.join('\n');
  };
  // a big blind of 100000: a chip more than 3 of it, and a stack a little over the other
  const little = lines({ bb: 100_000, stack: 4_000_000, other: 4_000_100, to: 300_001 });
  assert.match(little, /오픈 실제 3\.00001BB, 푼 판 3BB/);
  assert.match(little, /플랍에 들어갈 때의 팟·남은 스택이 푼 판\(팟 7BB·남은 스택 36BB\)과 다릅니다/);
  assert.match(little, /시작 스택: (SB|BB) 실제 40\.001BB, 푼 판 40BB$/m, 'the one that differs');
  // no pot and no stack behind of the hand is told but the ones that are solved, as every spot's are: nothing for two roundings to disagree on
  for (const [bb, to] of [[400, 803], [40_000, 80_049], [100_000, 300_001]]) {
    const told = lines({ bb, stack: 40 * bb, to });
    assert.equal((told.match(/팟 [0-9.]+BB/g) ?? []).length, 2, told);
    assert.match(told, /시작 팟 [0-9.]+BB · 남은 스택 [0-9.]+BB[\s\S]*푼 판\(팟 7BB·남은 스택 36BB\)과 다릅니다/);
  }
  // rounded once, the half up
  assert.match(lines({ bb: 100_000, stack: 4_000_499, to: 310_499 }), /시작 스택: SB 실제 40\.005BB, 푼 판 40BB · BB 실제 40\.005BB, 푼 판 40BB[\s\S]*오픈 실제 3\.105BB, 푼 판 3BB/);
  assert.match(lines({ bb: 100_000, stack: 4_000_000, to: 300_401 }), /오픈 실제 3\.004BB, 푼 판 3BB/);
  assert.match(lines({ bb: 100_000, stack: 4_000_000, to: 312_345 }), /오픈 실제 3\.1235BB, 푼 판 3BB/);
  // the same as what was solved: nothing is said of it
  assert.doesNotMatch(lines({ bb: 100_000, stack: 4_000_000, to: 300_000 }), /푼 판 3BB|시작 스택: SB|플랍에 들어갈 때/);
  // blinds as large as whole numbers go: a quotient of doubles falls on the wrong side of a half, or is that of the solve
  for (const [hand, said, not] of [
    [{ bb: 1_000_000_000_000, stack: 40_000_000_000_001, to: 3_000_000_000_001 }, [/SB 실제 40\.000000000001BB, 푼 판 40BB/, /오픈 실제 3\.000000000001BB, 푼 판 3BB/]],
    [{ bb: 1_000_000_000_000, stack: 40_000_000_000_000, to: 3_104_999_999_999 }, [/오픈 실제 3\.105BB, 푼 판 3BB/]],
    [{ bb: 99_999_999_999_998, stack: 4_000_249_999_999_920, to: 299_999_999_999_994 }, [/SB 실제 40\.0025BB, 푼 판 40BB/, /푼 판\(팟 7BB·남은 스택 36BB\)과 다릅니다/], /오픈 실제/],
    [{ bb: 100_000_000_000_002, stack: 2_500_500_000_000_050 }, [/SB 실제 25\.005BB, 푼 판 25BB/]],
    [{ bb: 100_000_000_000_002, stack: 2_501_000_000_000_050 }, [/SB 실제 25\.00999999999999\d*BB, 푼 판 25\.01BB/]],
    [{ bb: 100_000_000_000_002, stack: 4_000_000_000_000_080, to: 300_050_000_000_006 }, [/오픈 실제 3\.0005BB, 푼 판 3BB/]],
    [{ bb: 100_000_000_000_002, stack: 4_000_000_000_000_080, to: 300_005_000_000_005 }, [/오픈 실제 3BB|오픈 실제 3\.00005BB, 푼 판 3BB/]],
    [{ bb: 100_000_000_000_162, stack: 4_000_000_000_006_480, to: 310_500_000_000_503 }, [/오픈 실제 3\.105BB, 푼 판 3BB/]],
  ]) { const told = lines(hand); for (const one of said) assert.match(told, one); if (not) assert.doesNotMatch(told, not); }
});

test('S5: a range the board leaves no hand of is the solve\'s trouble, not the record\'s', () => {
  // (three aces on the flop, and the solve has the small blind there with aces alone)
  const before = play({ stacks: [4000, 4000], act: opened(330) }).replay.board.slice(0, 3);
  const aces = (deck) => { const at = before.map((card) => deck.indexOf(card)); ['As', 'Ah', 'Ad'].forEach((ace, k) => { const from = deck.indexOf(ace); [deck[from], deck[at[k]]] = [deck[at[k]], deck[from]]; }); };
  const { replay } = play({ stacks: [4000, 4000], act: opened(330), runout: aces });
  assert.deepEqual(replay.board.slice(0, 3), ['As', 'Ah', 'Ad']);
  for (const [street, streets] of [['flop', FLOP_STREETS], ['turn', REPLAY_STREETS]]) {
    const lab = solves();
    const only = { ...lab, find: (game) => { const found = lab.find(game); return { ...found, reachOf: (history) => found.reachOf(history).map((row, seat) => (seat === 0 ? row.map((_, c) => (HAND_CLASSES[c] === 'AA' ? 1 : 0)) : row)) }; } };
    assert.throws(() => replaySpot(replay, idOn(replay, street), NO_CHART, { tree: 'light', streets, solved: only }), { code: 'SOLVER_RANGE_EMPTY' }, street);
    assert.equal(replaySpot(replay, idOn(replay, street), NO_CHART, { tree: 'light', streets, solved: lab }).eligible, true, street);
  }
});

test('S6: the stacks go to the solve as they were dealt, by seat; the larger one alone is cut at a hundred', () => {
  // the small blind has 26.5 and the big blind 40: a three-bet to 10.5 is a raise of that game (with both at 26.5 it would be an all-in)
  const three = (legal, label, street, hand) => {
    if (street !== 'preflop') return passive(legal);
    if (label === 'BTN/SB') return hand.currentBet === 100 ? ['raise', 300] : ['call'];
    return ['raise', 1050];
  };
  for (const button of [0, 1]) {
    const { replay, labels } = play({ stacks: button === 0 ? [2650, 4000] : [4000, 2650], button, act: three });
    const small = Object.keys(labels).find((pid) => labels[pid] === 'BTN/SB');
    const stacks = [replay.startStacks[small], ...Object.entries(replay.startStacks).filter(([pid]) => pid !== small).map(([, chips]) => chips)];
    const lab = solves();
    const made = replaySpot(replay, idOn(replay, 'flop'), NO_CHART, { tree: 'light', streets: FLOP_STREETS, solved: lab });
    // (dealt the other way round, the big blind has 25.5 after its ante: there the same three-bet is the all-in, and no line of the solve)
    if (stacks[0] === 2650) { assert.equal(made.eligible, true, made.reason); assert.deepEqual(lab.asked[0].stacksBb, [26.5, 40], 'small blind first'); } else assert.deepEqual([made.reason, lab.asked], ['no-solved-range', []]);
  }
  assert.equal(treeLine(treeOf([26.5, 26.5], 100), [{ seat: 0, action: 'raise', to: 300 }, { seat: 1, action: 'raise', to: 1050 }, { seat: 0, action: 'call' }], 100), null);
  // 100 and 102: solved as 100 and 100; the spot keeps what the hand has behind
  const limp = play({ stacks: [10000, 10200], act: passive });
  const seatOfBig = Object.keys(limp.labels).find((pid) => limp.labels[pid] === 'BB');
  const lab = solves();
  const made = replaySpot(limp.replay, idOn(limp.replay, 'flop'), NO_CHART, { tree: 'light', streets: FLOP_STREETS, solved: lab });
  assert.deepEqual([made.eligible, lab.asked], [true, [{ stacksBb: [100, 100], anteBbPercent: 100 }]]);
  assert.deepEqual(made.context.ranges.projection, ['stack']);
  const big = limp.replay.startStacks[seatOfBig] / 100;
  assert.deepEqual([made.spec.pot, made.spec.stack, made.context.ranges.played.pot, made.context.ranges.played.behind.solved], [3, Math.min(99, big === 102 ? 100 : 98), { chips: 300, solved: 3 }, 98]);
  // (each seat's own chips are said of it)
  const small = Object.keys(limp.replay.startStacks).find((pid) => pid !== seatOfBig);
  assert.deepEqual(made.context.ranges.played.stacks, [[small, 'SB'], [seatOfBig, 'BB']].map(([pid, position]) => ({ position, chips: limp.replay.startStacks[pid], solved: 100 })));
  assert.notEqual(limp.replay.startStacks[small], limp.replay.startStacks[seatOfBig]);
  // out of the range a solve takes
  for (const stacks of [[1499, 4000], [10001, 10002]]) {
    const hand = play({ stacks, act: passive }).replay;
    assert.deepEqual(replaySpot(hand, idOn(hand, 'turn'), NO_CHART, { tree: 'light', solved: solves() }), { eligible: false, reason: 'no-solved-range' }, stacks.join());
  }
  // forty big blinds each, and the only thing wrong is the blinds (0.4) or the ante (8 of 30, no whole share of the big blind)
  const asks = (blinds0, percent) => {
    const hand = play({ stacks: [40 * blinds0[1], 40 * blinds0[1]], blinds0, percent, act: passive }).replay;
    const lab = solves();
    const { eligible, reason } = replaySpot(hand, idOn(hand, 'turn'), NO_CHART, { tree: 'light', solved: lab });
    return [eligible, reason ?? null, lab.asked.map((game) => game.anteBbPercent)];
  };
  assert.deepEqual(asks([40, 100], 100), [false, 'no-solved-range', []]);
  assert.deepEqual(asks([15, 30], 25), [false, 'no-solved-range', []]);
  assert.deepEqual(asks([15, 30], 100), [true, null, [100]]);
  assert.deepEqual(asks([25, 50], 25), [true, null, [26]], 'what was paid: 13 of 50');
});

test('S7: with no solve of its game a decision says which game that is; whether it can be asked for does not wait for one', () => {
  const { replay } = play({ stacks: [2505, 4000], act: opened(300) });
  const game = { stacksBb: [25.05, 40], anteBbPercent: 100 };
  const lab = solves({ none: true });
  const got = replaySpot(replay, idOn(replay, 'turn'), NO_CHART, { tree: 'light', solved: lab });
  assert.equal(got.reason, 'preflop-unsolved');
  assert.deepEqual([...got.preflop.stacksBb].sort(), [...game.stacksBb].sort());
  assert.equal(got.preflop.anteBbPercent, 100);
  // a solve that is there and is no source says why
  assert.deepEqual(replaySpot(replay, idOn(replay, 'turn'), NO_CHART, { tree: 'light', solved: { ...lab, find: () => ({ reason: 'preflop-unconverged' }) } }), { eligible: false, reason: 'preflop-unconverged' });
});

test('S5: what the host could not know makes no other spot: the other hand, what came later, the run-out, how it ended', () => {
  const base = play({ stacks: [4000, 4000], act: opened(300) }).replay;
  const id = idOn(base, 'turn');
  const at = base.actions.findIndex((action) => action.decisionId === id);
  const other = structuredClone(base);
  const villain = Object.keys(other.startStacks).find((pid) => pid !== HOST_ID);
  other.holes = { ...other.holes, [villain]: ['2c', '2d'] };
  other.board = [...other.board.slice(0, 4), '2h'];
  other.actions = other.actions.slice(0, at + 1);
  delete other.result; delete other.showdown; delete other.payouts;
  // (a hand whose other fields throw when they are read)
  const watched = new Proxy(base, { get(target, key) { if (['showdown', 'result', 'payouts', 'revealed', 'winners'].includes(key)) throw new Error(`${String(key)} is read`); if (key === 'holes') return new Proxy(target.holes, { get(holes, pid) { if (pid !== HOST_ID && typeof pid === 'string' && pid !== 'then') throw new Error('another hand is read'); return holes[pid]; } }); return target[key]; } });
  const spots = [base, watched].map((replay) => replaySpot(replay, id, NO_CHART, { tree: 'light', solved: solves() }));
  assert.equal(spots[0].eligible, true, spots[0].reason);
  assert.deepEqual(spots[1], spots[0]);
  const cut = replaySpot(other, id, NO_CHART, { tree: 'light', solved: solves() });
  assert.deepEqual(cut.eligible ? [cut.spec, cut.context, cut.hero] : cut.reason, [spots[0].spec, spots[0].context, spots[0].hero]);
});

test('S5: the decisions of an ante hand that may be asked for with a solve\'s ranges, each as its own spot says; other tables have none', () => {
  const bets = (legal, label, street, hand) => { if (street === 'preflop') return opened(300)(legal, label, street); return street === 'flop' && label === 'BTN/SB' && hand.currentBet === 0 ? ['raise', 200] : passive(legal); };
  const { replay } = play({ stacks: [4000, 4000], act: bets });
  const open = { treeOf: solves().treeOf }; // (no `find`: nothing is looked for)
  const trace = {};
  const rows = [...replayDecisionRows(replay, NO_CHART, { streets: ['flop', 'turn', 'river'], solved: open, trace })];
  const mine = replay.actions.filter((action) => action.playerId === HOST_ID && action.street !== 'preflop');
  assert.ok(rows.length === mine.length && rows.length >= 3);
  assert.equal(trace.replays, 1, 'the hand is replayed once');
  for (const row of rows) {
    const made = replaySpot(replay, row.decisionId, NO_CHART, { tree: 'light', streets: row.street === 'flop' ? FLOP_STREETS : REPLAY_STREETS, solved: solves() });
    assert.deepEqual([row.eligible, row.reason], [made.eligible, made.eligible ? null : made.reason], `${row.street} ${row.action}`);
    assert.equal(row.eligible, true, `${row.street} ${row.reason}`);
  }
  // the same list for who does not ask: every row refused for its ante
  assert.ok([...replayDecisionRows(replay, NO_CHART)].every(({ eligible, reason }) => !eligible && (reason === 'ante')));
});
