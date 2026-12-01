// The betting tree of the solver (training/solver/tree.js): which actions exist, and what an observed line may add.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TREE, TREE_LIMITS, actionIndex, buildTree, normalizeTreeConfig, pathOfLine } from '../training/solver/tree.js';

const RIVER_DECK = Array.from({ length: 47 }, (_, c) => c + 5);
const TURN_DECK = Array.from({ length: 48 }, (_, c) => c + 4);
const build = (options) => buildTree({ street: 'river', pot: 10, stack: 100, deck: RIVER_DECK, ...options, config: normalizeTreeConfig(options.config ?? {}) });
const labels = (node) => node.actions.map((action) => (action.to == null ? action.kind : `${action.kind}:${action.to}`));
const child = (node, kind, to) => node.children[node.actions.findIndex((action) => action.kind === kind && (to == null || action.to === to))];

test('the default tree: check or two bet sizes, then fold, call or one raise size, capped at two raises', () => {
  const { root, decisions, terminals, chances } = build({});
  assert.equal(root.player, 0);
  assert.deepEqual(labels(root), ['check', 'bet:3.3', 'bet:7.5']);
  const ip = child(root, 'check');
  assert.equal(ip.player, 1);
  assert.deepEqual(labels(ip), ['check', 'bet:3.3', 'bet:7.5']);
  assert.equal(child(ip, 'check').type, 'showdown');
  const facing = child(root, 'bet', 7.5);
  assert.equal(facing.player, 1);
  assert.equal(facing.toCall, 7.5);
  assert.equal(facing.pot, 17.5);
  // A raise is 60% of the pot once the bet is called (10 + 2 * 7.5 = 25): 7.5 + 15.
  assert.deepEqual(labels(facing), ['fold', 'call:7.5', 'raise:22.5']);
  assert.equal(child(facing, 'fold').type, 'fold');
  assert.equal(child(facing, 'fold').amount, 5, 'the bettor wins half the starting pot plus nothing the folder added');
  assert.equal(child(facing, 'call').type, 'showdown');
  assert.equal(child(facing, 'call').amount, 12.5);
  const reraise = child(facing, 'raise');
  assert.equal(reraise.player, 0);
  // Second raise: 60% of 10 + 2 * 22.5 = 55 -> 33 more, 55.5. The 77.5 left behind after a call is under 2.5 pots of
  // 55, so the all-in is offered too. After two raises the cap leaves fold or call.
  assert.deepEqual(labels(reraise), ['fold', 'call:22.5', 'raise:55.5', 'allin:100']);
  assert.deepEqual(labels(child(reraise, 'raise')), ['fold', 'call:55.5']);
  assert.deepEqual(labels(child(reraise, 'allin')), ['fold', 'call:100']);
  assert.equal(chances, 0);
  assert.equal(decisions.length, 18);
  assert.equal(terminals, 33);
  decisions.forEach((node, k) => assert.equal(node.id, k));
});

test('a bet is at least one big blind and a raise at least the bet it answers', () => {
  const small = build({ pot: 1.5, config: { bet: [0.33], raise: [0.1], maxRaises: 1 } });
  assert.deepEqual(labels(small.root), ['check', 'bet:1']);
  // 10% of the pot after a call (1.5 + 2) is 0.35, below the one-blind bet it raises: the raise is by 1.
  assert.deepEqual(labels(child(small.root, 'bet')), ['fold', 'call:1', 'raise:2']);
});

test('a sized action that takes two thirds of the stack becomes an all-in, and a short stack gets a shove of its own', () => {
  const committed = build({ stack: 10, config: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2, allInMaxSpr: 0 } });
  // 3.3 is a third of the stack; 7.5 is three quarters of it.
  assert.deepEqual(labels(committed.root), ['check', 'bet:3.3', 'allin:10']);
  assert.deepEqual(labels(child(committed.root, 'allin')), ['fold', 'call:10']);
  const shove = build({ stack: 25, config: { bet: [0.33], raise: [], maxRaises: 0 } });
  // 25 behind is 2.5 pots: the all-in is offered next to the bet.
  assert.deepEqual(labels(shove.root), ['check', 'bet:3.3', 'allin:25']);
  const deep = build({ stack: 25.01, config: { bet: [0.33], raise: [], maxRaises: 0 } });
  assert.deepEqual(labels(deep.root), ['check', 'bet:3.3']);
  // Facing a bet the rule reads the stack left after the call against the pot after the call.
  const facing = child(build({ stack: 40, config: { bet: [0.75], raise: [], maxRaises: 1 } }).root, 'bet');
  assert.deepEqual(labels(facing), ['fold', 'call:7.5', 'allin:40'], '32.5 behind against a pot of 25');
});

test('equal sizes collapse into one action', () => {
  const { root } = build({ stack: 6, config: { bet: [0.5, 0.75, 1], raise: [], maxRaises: 0 } });
  assert.deepEqual(labels(root), ['check', 'allin:6']);
});

test('on the turn a closed street deals every remaining card, and a called all-in runs out without decisions', () => {
  const { root, chances } = buildTree({ street: 'turn', pot: 10, stack: 12, deck: TURN_DECK, config: normalizeTreeConfig({ bet: [0.5], raise: [], maxRaises: 0 }) });
  const checked = child(child(root, 'check'), 'check');
  assert.equal(checked.type, 'chance');
  assert.equal(checked.street, 'river');
  assert.equal(checked.children.length, 48);
  assert.deepEqual(checked.cards, TURN_DECK);
  assert.equal(checked.children[0].type, 'decision');
  assert.equal(checked.children[0].player, 0, 'the out-of-position player opens the river');
  const shoved = child(child(root, 'allin'), 'call');
  assert.equal(shoved.type, 'chance');
  assert.ok(shoved.children.every((node) => node.type === 'showdown' && node.amount === 17));
  assert.ok(chances > 2);
  const none = buildTree({ street: 'turn', pot: 10, stack: 0, deck: TURN_DECK, config: normalizeTreeConfig({}) });
  assert.equal(none.root.type, 'chance');
  assert.equal(none.decisions.length, 0);
});

test('tree configs are validated and normalised', () => {
  assert.deepEqual(normalizeTreeConfig({}), { bet: [...DEFAULT_TREE.bet], raise: [...DEFAULT_TREE.raise], maxRaises: 2, allInThreshold: 0.67, allInMaxSpr: 2.5 });
  assert.deepEqual(normalizeTreeConfig({ bet: [1, 0.333, 0.33] }).bet, [0.33, 1]);
  for (const bad of [{ bet: [] }, { bet: [0.05] }, { bet: [4] }, { bet: [0.5, 0.6, 0.7, 0.8] }, { raise: 'x' }, { maxRaises: 4 }, { maxRaises: 1.5 },
    { allInThreshold: 0.1 }, { allInMaxSpr: -1 }, { extra: 1 }, null, [1]]) {
    assert.throws(() => normalizeTreeConfig(bad), (error) => error.code === 'SOLVER_SPEC_INVALID', JSON.stringify(bad));
  }
  assert.throws(() => build({ pot: 0 }), (error) => error.code === 'SOLVER_SPEC_INVALID');
  assert.throws(() => buildTree({ street: 'preflop', pot: 1, stack: 1, deck: [], config: normalizeTreeConfig({}) }), (error) => error.code === 'SOLVER_SPEC_INVALID');
});

test('building stops at the decision-node limit', () => {
  assert.throws(() => buildTree({ street: 'turn', pot: 10, stack: 100, deck: TURN_DECK, config: normalizeTreeConfig({}), maxDecisions: 500 }),
    (error) => error.code === 'SOLVER_TOO_LARGE');
  assert.equal(build({ maxDecisions: 18 }).decisions.length, 18);
  assert.throws(() => build({ maxDecisions: 17 }), (error) => error.code === 'SOLVER_TOO_LARGE');
});

test('a bet on the line is the only sized action at its node, and the tree elsewhere keeps its presets', () => {
  const line = [{ player: 0, kind: 'check' }, { player: 1, kind: 'bet', to: 5.5 }];
  const { root } = build({ line });
  assert.deepEqual(labels(root), ['check', 'bet:3.3', 'bet:7.5'], 'the root is on the path with a check: its own bets are presets');
  const ip = child(root, 'check');
  assert.deepEqual(labels(ip), ['check', 'bet:5.5'], 'the observed size replaces the presets');
  const facing = child(ip, 'bet');
  assert.deepEqual(labels(facing), ['fold', 'call:5.5', 'raise:18.1'], 'the line is over: presets again (60% of 21)');
  assert.deepEqual(labels(child(root, 'bet', 3.3)), ['fold', 'call:3.3', 'raise:13.26'], 'off the path nothing changes');
  assert.deepEqual(pathOfLine({ root }, line, 100), [0, 1]);
  assert.equal(actionIndex(facing, { player: 0, kind: 'call' }, 100), 1);
});

test('the action taken at the decision joins the preset menu there without becoming part of the path', () => {
  const line = [{ player: 0, kind: 'check' }, { player: 1, kind: 'bet', to: 5.5 }];
  const observed = { player: 0, kind: 'raise', to: 21.25 };
  const tree = build({ line, observed });
  const path = pathOfLine(tree, line, 100);
  assert.deepEqual(path, [0, 1]);
  const focus = child(child(tree.root, 'check'), 'bet');
  // The preset raise (18.1) stays: what was done is compared with the same alternatives whatever was done.
  assert.deepEqual(labels(focus), ['fold', 'call:5.5', 'raise:18.1', 'raise:21.25']);
  assert.equal(actionIndex(focus, observed, 100), 3);
  assert.deepEqual(labels(child(focus, 'raise', 21.25)), ['fold', 'call:21.25', 'raise:52.75', 'allin:100'], 'below the observed action the presets return');
  // A size close to a preset (within 15% of the bet) takes that preset's place instead of sitting next to it.
  const near = build({ line, observed: { player: 0, kind: 'raise', to: 19 } });
  assert.deepEqual(labels(child(child(near.root, 'check'), 'bet')), ['fold', 'call:5.5', 'raise:19']);
  const lead = build({ observed: { player: 0, kind: 'bet', to: 5 } });
  assert.deepEqual(labels(lead.root), ['check', 'bet:3.3', 'bet:5', 'bet:7.5'], 'a size between the presets is added');
  assert.deepEqual(labels(build({ observed: { player: 0, kind: 'bet', to: 3.5 } }).root), ['check', 'bet:3.5', 'bet:7.5']);
  // Only the nearest preset makes way: with presets on both sides within reach, the other one stays.
  const between = build({ config: { bet: [0.9, 1.1], raise: [], maxRaises: 0 }, observed: { player: 0, kind: 'bet', to: 10.2 } });
  assert.deepEqual(labels(between.root), ['check', 'bet:9', 'bet:10.2'], '11 was nearer than 9');
  const tie = build({ config: { bet: [0.9, 1.1], raise: [], maxRaises: 0 }, observed: { player: 0, kind: 'bet', to: 10 } });
  assert.deepEqual(labels(tie.root), ['check', 'bet:10', 'bet:11'], 'on a tie the smaller preset makes way');
  // An all-in is never merged with a preset size, and the preset all-in stays when a size is observed.
  const short = build({ stack: 25, config: { bet: [0.33], raise: [], maxRaises: 0 }, observed: { player: 0, kind: 'bet', to: 22 } });
  assert.deepEqual(labels(short.root), ['check', 'bet:3.3', 'bet:22', 'allin:25']);
  // Nothing observed at the decision: the node keeps its presets.
  assert.deepEqual(labels(child(child(build({ line }).root, 'check'), 'bet')), ['fold', 'call:5.5', 'raise:18.1']);
});

test('an observed raise beyond the raise cap is still in the tree', () => {
  const config = { bet: [0.5], raise: [1], maxRaises: 1 };
  const line = [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'raise', to: 20 }];
  const capped = child(child(build({ config }).root, 'bet'), 'raise');
  assert.deepEqual(labels(capped), ['fold', 'call:25']);
  const tree = build({ config, line, observed: { player: 0, kind: 'raise', to: 50 } });
  const focus = child(child(tree.root, 'bet'), 'raise');
  assert.deepEqual(labels(focus), ['fold', 'call:20', 'raise:50']);
});

test('an observed all-in, including one for less than a full raise, replaces the sized actions', () => {
  const line = [{ player: 0, kind: 'bet', to: 8 }];
  const tree = build({ stack: 12, line, observed: { player: 1, kind: 'allin', to: 12 } });
  assert.deepEqual(labels(child(tree.root, 'bet')), ['fold', 'call:8', 'allin:12'], 'a raise of 4 over a bet of 8 is legal as an all-in');
  // On the line itself an all-in replaces everything else that is sized.
  const shoved = build({ stack: 60, line: [{ player: 0, kind: 'allin', to: 60 }] });
  assert.deepEqual(labels(shoved.root), ['check', 'allin:60']);
  // An amount above the effective stack is the all-in.
  const over = build({ stack: 12, line: [{ player: 0, kind: 'bet', to: 30 }] });
  assert.deepEqual(labels(over.root), ['check', 'allin:12']);
  assert.deepEqual(pathOfLine(over, [{ player: 0, kind: 'bet', to: 30 }], 12), [1]);
  // An observed size that equals a preset is that action.
  assert.deepEqual(labels(build({ line: [{ player: 0, kind: 'bet', to: 7.5 }] }).root), ['check', 'bet:7.5']);
});

test('observed lines that could not have been played are refused', () => {
  const refused = (options, why) => assert.throws(() => build(options), (error) => error.code === 'SOLVER_LINE_INVALID', why);
  refused({ line: [{ player: 0, kind: 'bet', to: 0.2 }] }, 'a bet below one big blind');
  refused({ line: [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'raise', to: 5.01 }] }, 'a raise below the minimum');
  refused({ line: [{ player: 1, kind: 'check' }] }, 'the in-position player cannot act first');
  refused({ line: [{ player: 0, kind: 'call' }] }, 'nothing to call');
  refused({ line: [{ player: 0, kind: 'raise', to: 5 }] }, 'a raise with no bet in front');
  refused({ line: [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'bet', to: 15 }] }, 'a bet facing a bet');
  refused({ line: [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'check' }] }, 'a check facing a bet');
  refused({ line: [{ player: 0, kind: 'allin', to: 50 }] }, 'an all-in that leaves chips behind');
  refused({ line: [{ player: 0, kind: 'bet' }] }, 'a bet without an amount');
  refused({ line: [{ player: 0, kind: 'check' }, { player: 1, kind: 'check' }, { player: 0, kind: 'check' }] }, 'a line that runs past the street');
  refused({ line: [{ player: 0, kind: 'allin', to: 100 }, { player: 1, kind: 'allin', to: 100 }] }, 'a raise over an all-in');
  refused({ stack: 0, line: [{ player: 0, kind: 'check' }] }, 'nobody can act with nothing behind');
  refused({ line: Array.from({ length: TREE_LIMITS.maxLineSteps + 2 }, (_, k) => ({ player: k % 2, kind: 'check' })) }, 'too long');
  // The same amounts are legal when they are an all-in.
  assert.doesNotThrow(() => build({ stack: 5.01, line: [{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'raise', to: 5.01 }] }));
  assert.doesNotThrow(() => build({ pot: 0.6, stack: 0.2, line: [{ player: 0, kind: 'bet', to: 0.2 }] }));
});

test('amounts that come from chips: a legal minimum raise survives the rounding, and an action is named exactly', () => {
  // Big blind 3 chips: a bet of 5 chips and the minimum raise to 10 are 1.6667 and 3.3333 big blinds.
  const line = [{ player: 0, kind: 'bet', to: 1.6667 }, { player: 1, kind: 'raise', to: 3.3333 }];
  const tree = build({ pot: 4, stack: 50, line });
  assert.deepEqual(pathOfLine(tree, line, 50), [1, 2]);
  // Big blind 150: 151 chips and the minimum raise to 302.
  assert.doesNotThrow(() => build({ pot: 4, stack: 50, line: [{ player: 0, kind: 'bet', to: 1.0067 }, { player: 1, kind: 'raise', to: 2.0133 }] }));
  assert.throws(() => build({ pot: 4, stack: 50, line: [{ player: 0, kind: 'bet', to: 1.6667 }, { player: 1, kind: 'raise', to: 3.3 }] }),
    (error) => error.code === 'SOLVER_LINE_INVALID', 'a raise short by more than rounding');
  const { root } = build({});
  assert.equal(actionIndex(root, { player: 0, kind: 'bet', to: 3.3 }, 100), 1);
  assert.equal(actionIndex(root, { player: 0, kind: 'bet', to: 3.3001 }, 100), -1, 'a neighbouring amount is another action');
  assert.equal(actionIndex(root, { player: 0, kind: 'raise', to: 3.3 }, 100), -1, 'a bet is not a raise');
  assert.equal(actionIndex(root, { player: 0, kind: 'bet' }, 100), -1);
  assert.equal(actionIndex(root, null, 100), -1);
  const short = build({ stack: 6, config: { bet: [1], raise: [], maxRaises: 0 } });
  assert.equal(actionIndex(short.root, { player: 0, kind: 'bet', to: 9 }, 6), 1, 'an amount beyond the stack is the all-in');
  assert.equal(actionIndex(short.root, { player: 0, kind: 'allin', to: 6 }, 6), 1);
});

test('a line the tree does not hold has no path', () => {
  const tree = build({});
  assert.equal(pathOfLine(tree, [{ player: 0, kind: 'bet', to: 5 }], 100), null);
  assert.equal(pathOfLine(tree, [{ player: 1, kind: 'check' }], 100), null);
  assert.deepEqual(pathOfLine(tree, [], 100), []);
  assert.deepEqual(pathOfLine(tree, null, 100), []);
  assert.equal(actionIndex(tree.root.children[0].children[0], { player: 0, kind: 'check' }, 100), -1, 'a terminal has no actions');
});

test('a size at the focus that ties between two presets, or sits exactly at the merge boundary, is decided in the tree\'s own unit', () => {
  const menu = (pot, bet, to) => {
    const { root } = buildTree({ street: 'river', pot, stack: 100, config: normalizeTreeConfig({ bet, raise: [], maxRaises: 0 }), deck: [], observed: { player: 0, kind: 'bet', to } });
    return root.actions.map((action) => (action.to === null ? action.kind : action.to));
  };
  // 4.2 is as far from 4.1 as from 4.3: the smaller one makes way, whatever binary subtraction says.
  assert.deepEqual(menu(10, [0.41, 0.43], 4.2), ['check', 4.2, 4.3]);
  assert.deepEqual(menu(10, [0.315, 0.35], 3.325), ['check', 3.325, 3.5]);
  // Exactly 15% of the bet away: still the same size.
  assert.deepEqual(menu(4.6, [0.75], 3), ['check', 3]);
  assert.deepEqual(menu(4.6, [0.75], 2.99), ['check', 2.99, 3.45]);
  // One unit either side of the boundary. The preset is 3.4505; from 3.0004 it is 0.4501 away, a hair over 15% of
  // 3.0004 (0.45006): a different size. From 3.0005 it is 0.4500 away, within 15% of 3.0005: the same size.
  assert.deepEqual(menu(4.6007, [0.75], 3.0004), ['check', 3.0004, 3.4505]);
  assert.deepEqual(menu(4.6007, [0.75], 3.0005), ['check', 3.0005]);
});

test('every decision knows what both players had in when its street began', () => {
  const deck = [0, 1, 2, 3];
  const { root, decisions } = buildTree({ street: 'turn', pot: 10, stack: 100, config: normalizeTreeConfig({ bet: [0.5], raise: [1], maxRaises: 1 }), deck });
  assert.ok(decisions.filter((node) => node.street === 'turn').every((node) => node.base === 0));
  // Turn: bet 5, call. On the river both have 5 in; a river bet and a raise over it are counted from there.
  const bet = root.actions.findIndex((action) => action.kind === 'bet');
  const facing = root.children[bet];
  const river = facing.children[facing.actions.findIndex((action) => action.kind === 'call')].children[0];
  assert.deepEqual([river.street, river.commit, river.base], ['river', [5, 5], 5]);
  const riverBet = river.children[river.actions.findIndex((action) => action.kind === 'bet')];
  assert.deepEqual([riverBet.commit, riverBet.base, riverBet.toCall], [[15, 5], 5, 10]);
  const raise = riverBet.actions.find((action) => action.kind === 'raise');
  assert.equal(raise.to - riverBet.base, raise.to - 5, 'a raise "to" on the table is the tree\'s commitment less the base');
  // After check-check on the turn the river starts from nothing in.
  const check = root.actions.findIndex((action) => action.kind === 'check');
  assert.equal(root.children[check].children[check].children[0].base, 0);
  assert.ok(decisions.every((node) => Number.isFinite(node.base) && node.base <= Math.min(...node.commit)));
});
