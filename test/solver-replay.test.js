// A solver spot from one of the host's played decisions (training/solver/from-replay.js). Every hand is played by the
// engine and read back through the replay library; a few refusals are provoked by editing a copy of a real record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { cardInt } from '../shared/poker-eval.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { reweightRange } from '../training/ranges/coach-estimate.js';
import { OUTSIDE_RANGE_WEIGHT, replayDecisions, replayPrefix, replaySpot, replaySpotKeys } from '../training/solver/from-replay.js';
import { preflopSituation } from '../training/solver/preflop.js';
import { normalizeSpec, prepareSpot, specDigest } from '../training/solver/spot.js';
import { actionIndex, pathOfLine } from '../training/solver/tree.js';
import { treePreset } from '../training/solver/presets.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const chartOf = (key) => { if (!parsePreflopKeyV3(key)) return null; const chart = chartForKey(key); return { raise: chart.raise, call: chart.call }; };
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
// 6-handed, blinds 25/50, 100bb. The host opens the button to 125, the big blind calls: pot 275 with the dead small blind.
const SRP = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
// The host opens the cutoff, the button 3-bets to 425 and is called; the host is out of position and check-raises the turn.
const THREE_BET = { hero: 'CO', holes: { user: ['Qs', 'Qd'] }, board: BOARD,
  script: { preflop: { CO: [['raise', 125], ['call']], BTN: [['raise', 425]] }, flop: { CO: [['check'], ['call']], BTN: [['raise', 300]] },
    turn: { CO: [['check'], ['raise', 1500]], BTN: [['raise', 500], ['call']] }, river: { CO: [['raise', 2000]], BTN: [['fold']] } } };
const MULTIWAY = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125]], SB: [['call']], BB: [['call']] }, flop: { SB: [['check'], ['fold']], BB: [['check'], ['call']], BTN: [['raise', 200]] },
    turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['check']] } } };
const LIMPED = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['call']], BB: [['check']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] } } };
const FOUR_BET = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125], ['raise', 1100]], BB: [['raise', 450], ['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] } } };
const COLD_CALL_FOLDS = { hero: 'CO', holes: { user: ['Qs', 'Qd'] }, board: BOARD,
  script: { preflop: { CO: [['raise', 125], ['call']], BTN: [['call'], ['fold']], BB: [['raise', 600]] }, flop: { BB: [['check']], CO: [['check']] }, turn: { BB: [['check']], CO: [['check']] } } };
const TIMED_OUT = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['force']] } } };

async function play(t, options) {
  return playScriptedHands(createOwnedTempDir('solver-replay'), options);
}
const decisionsOf = (replay) => replayDecisions(replay, chartOf);
const byStreet = (replay, street) => decisionsOf(replay).find((row) => row.street === street);

test('a single-raised pot played heads-up: the turn and river decisions become spots', async (t) => {
  const { replays } = await play(t, { hands: [SRP] });
  const replay = replays[0];
  assert.deepEqual(decisionsOf(replay).map((row) => [row.street, row.action, row.amount, row.eligible, row.reason]),
    [['flop', 'raise', 90, false, 'street'], ['turn', 'raise', 333, true, null], ['river', 'check', 0, true, null]]);

  const turn = replaySpot(replay, byStreet(replay, 'turn').decisionId, chartOf);
  assert.equal(turn.eligible, true);
  assert.equal(turn.spec.street, 'turn');
  assert.deepEqual(turn.spec.board, BOARD.slice(0, 4));
  // Pot at the start of the turn: 275 before the flop and 90 from each player on it = 455 chips = 9.1bb.
  assert.equal(turn.spec.pot, 9.1);
  // Each started with 5000, put in 125 and 90: 4785 chips = 95.7bb.
  assert.equal(turn.spec.stack, 95.7);
  assert.deepEqual(turn.spec.line, [{ player: 0, kind: 'check' }]);
  assert.deepEqual(turn.spec.observed, { player: 1, kind: 'bet', to: 6.66 });
  assert.deepEqual(turn.spec.tree, treePreset('standard'));
  assert.deepEqual(turn.hero, { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 6.66 } });
  assert.deepEqual(turn.spotKeys, ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3']);
  assert.deepEqual(replaySpotKeys(replay, byStreet(replay, 'turn').decisionId, chartOf), turn.spotKeys);
  assert.deepEqual(turn.context, { origin: 'replay', handNo: 1, decisionId: byStreet(replay, 'turn').decisionId, seated: 6, potType: 'srp', positions: ['BB', 'BTN'], tree: 'standard',
    ranges: { source: 'local-preflop-baseline@3.0.0', method: 'coach-public-action-heuristic', calibrated: false, projected: false, depthBb: 100, heroOutside: false } });

  // The ranges: the chart's ranges for the two, narrowed by what each did on the flop with the recorded chips.
  const base = preflopSituation({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }, chartOf).ranges;
  const flop = BOARD.slice(0, 3).map(cardInt);
  assert.deepEqual(turn.spec.ranges[0], reweightRange(base.defender, [{ action: 'check', board: flop }, { action: 'call', board: flop, potTotal: 365, callAmount: 90, amount: 90 }]));
  assert.deepEqual(turn.spec.ranges[1], reweightRange(base.opener, [{ action: 'raise', board: flop, potTotal: 275, callAmount: 0, amount: 90 }]));

  const river = replaySpot(replay, byStreet(replay, 'river').decisionId, chartOf, { tree: 'light' });
  assert.equal(river.spec.street, 'river');
  assert.deepEqual(river.spec.board, BOARD);
  assert.equal(river.spec.pot, (455 + 666) / 50);
  assert.equal(river.spec.stack, (4785 - 333) / 50);
  assert.equal(river.spec.observed, null, 'a check adds nothing to the tree');
  assert.deepEqual(river.hero.chosen, { player: 1, kind: 'check' });
  assert.deepEqual(river.spec.tree, treePreset('light'));
  assert.equal(river.context.tree, 'light');
});

test('every eligible decision builds: the line leads to the host\'s node and the action taken is one of its actions', async (t) => {
  const { replays } = await play(t, { hands: [SRP, THREE_BET] });
  let built = 0;
  for (const replay of replays) {
    for (const row of decisionsOf(replay).filter((entry) => entry.eligible)) {
      const spot = replaySpot(replay, row.decisionId, chartOf, { tree: 'light' });
      const spec = normalizeSpec(spot.spec);
      assert.match(specDigest(spec), /^[0-9a-f]{64}$/);
      const { tree } = prepareSpot(spec);
      const path = pathOfLine(tree, spot.hero.line, spec.stack);
      assert.ok(path, `${row.decisionId} line resolves`);
      let node = tree.root;
      for (const step of path) node = node.children[step];
      assert.equal(node.type, 'decision');
      assert.equal(node.player, spot.hero.side);
      assert.ok(actionIndex(node, spot.hero.chosen, spec.stack) >= 0, `${row.decisionId} action exists`);
      if (spec.observed) assert.equal(node.actions.filter((action) => ['bet', 'raise', 'allin'].includes(action.kind)).length, 1, 'only the size actually used');
      built += 1;
    }
  }
  assert.equal(built, 5);
});

test('a 3-bet pot: the opener\'s range is the opens that call, positions follow who acts first, raises carry their amounts', async (t) => {
  const { replays } = await play(t, { hands: [THREE_BET] });
  const replay = replays[0];
  const rows = decisionsOf(replay).filter((row) => row.street === 'turn');
  assert.equal(rows.length, 2, 'the host checks and then raises the turn');
  const raise = replaySpot(replay, rows[1].decisionId, chartOf);
  assert.equal(raise.context.potType, '3bp');
  assert.deepEqual(raise.context.positions, ['CO', 'BTN']);
  assert.equal(raise.hero.side, 0);
  // Pot: 425 + 425 + 75 before the flop, 300 + 300 on it = 1525 chips.
  assert.equal(raise.spec.pot, 30.5);
  assert.equal(raise.spec.stack, (5000 - 725) / 50);
  assert.deepEqual(raise.spec.line, [{ player: 0, kind: 'check' }, { player: 1, kind: 'bet', to: 10 }]);
  assert.deepEqual(raise.spec.observed, { player: 0, kind: 'raise', to: 30 });
  assert.deepEqual(raise.spotKeys, ['6max-100bb-co-rfi-v3', '6max-100bb-btn-vs-co-open-v3', '6max-100bb-co-vs-btn-3bet-v3']);
  const base = preflopSituation({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN' }, chartOf).ranges;
  const flop = BOARD.slice(0, 3).map(cardInt);
  assert.deepEqual(raise.spec.ranges[0], reweightRange(base.opener, [{ action: 'check', board: flop }, { action: 'call', board: flop, potTotal: 1225, callAmount: 300, amount: 300 }]));
  // The first turn decision (the check) has an empty line and nothing observed.
  const check = replaySpot(replay, rows[0].decisionId, chartOf);
  assert.deepEqual(check.spec.line, []);
  assert.equal(check.spec.observed, null);
  assert.equal(specDigest(normalizeSpec({ ...check.spec })) === specDigest(normalizeSpec({ ...raise.spec })), false);
  // The river: the host leads into the 3-bettor.
  const river = replaySpot(replay, byStreet(replay, 'river').decisionId, chartOf);
  assert.deepEqual(river.spec.line, []);
  assert.deepEqual(river.spec.observed, { player: 0, kind: 'bet', to: 40 });
  assert.equal(river.spec.pot, (1525 + 3000) / 50);
});

test('what the charts do not cover is refused with its reason', async (t) => {
  const { replays } = await play(t, { hands: [MULTIWAY, LIMPED, FOUR_BET, COLD_CALL_FOLDS, TIMED_OUT] });
  const reasons = (replay) => decisionsOf(replay).filter((row) => row.street === 'turn').map((row) => [row.street, row.eligible, row.reason]);
  assert.deepEqual(reasons(replays[0]), [['turn', false, 'multiway']], 'three players saw the flop, even though one folded on it');
  assert.deepEqual(byStreet(replays[0], 'river').reason, 'multiway');
  assert.deepEqual(reasons(replays[1]), [['turn', false, 'no-preflop-range']], 'a limped pot');
  assert.deepEqual(reasons(replays[2]), [['turn', false, 'no-preflop-range']], 'a 4-bet pot');
  assert.deepEqual(reasons(replays[3]), [['turn', false, 'no-preflop-range']], 'a caller between the open and the 3-bet');
  assert.deepEqual(reasons(replays[4]), [['turn', false, 'forced']], 'the engine acted for the host');
  assert.equal(byStreet(replays[4], 'river').reason, 'forced', 'a later decision of that hand rests on the forced check too');
  for (const replay of replays) {
    for (const row of decisionsOf(replay)) {
      assert.equal(row.eligible, false);
      assert.deepEqual(replaySpot(replay, row.decisionId, chartOf), { eligible: false, reason: row.reason });
      assert.equal(replaySpotKeys(replay, row.decisionId, chartOf), null);
    }
  }
});

test('stack depth: outside 25-250bb there is no range, between the exact band and that the ranges are a projection', async (t) => {
  const shallow = await play(t, { stacks: { user: 1000, p2: 5000 }, hands: [{ ...SRP, script: { ...SRP.script, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] }, river: {} } }] });
  assert.deepEqual(decisionsOf(shallow.replays[0]).filter((row) => row.street === 'turn').map((row) => row.reason), ['no-preflop-range']);
  const middle = await play(t, { stacks: { user: 3000, p2: 8000 }, hands: [SRP] });
  const spot = replaySpot(middle.replays[0], byStreet(middle.replays[0], 'turn').decisionId, chartOf);
  assert.equal(spot.eligible, true);
  assert.equal(spot.context.ranges.projected, true);
  assert.equal(spot.context.ranges.depthBb, 60);
  // The effective stack is the shorter one: 3000 - 125 - 90 chips.
  assert.equal(spot.spec.stack, (3000 - 215) / 50);
});

test('uneven stacks and odd chip amounts: a bet beyond the shorter stack is the all-in, amounts keep four decimals', async (t) => {
  // Blinds 150/300; the host has 60bb and the big blind covers. On the turn the big blind bets more than the host has.
  const hand = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 700]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 1000]] },
      turn: { BB: [['raise', 25000]], BTN: [['call']] } } };
  const { replays } = await play(t, { blinds0: [150, 300], startStack: 30000, stacks: { user: 18000, p2: 30000 }, hands: [hand] });
  const replay = replays[0];
  const row = byStreet(replay, 'turn');
  assert.equal(row.eligible, true);
  const spot = replaySpot(replay, row.decisionId, chartOf);
  // Pot: 700 + 700 + 150 + 2 * 1000 = 3550 chips; the host has 18000 - 1700 = 16300 behind.
  assert.equal(spot.spec.pot, 11.8333);
  assert.equal(spot.spec.stack, 54.3333);
  assert.deepEqual(spot.spec.line, [{ player: 0, kind: 'allin', to: 54.3333 }]);
  assert.deepEqual(spot.hero.chosen, { player: 1, kind: 'call' });
  assert.equal(spot.spec.observed, null);
  const spec = normalizeSpec(spot.spec);
  const { tree } = prepareSpot(spec);
  assert.deepEqual(tree.root.actions.map((action) => action.kind), ['check', 'allin']);
  const node = tree.root.children[pathOfLine(tree, spot.hero.line, spec.stack)[0]];
  assert.deepEqual(node.actions.map((action) => action.kind), ['fold', 'call']);
  assert.equal(actionIndex(node, spot.hero.chosen, spec.stack), 1);
});

test('a hand the estimated range does not hold is added with a weight too small to matter, and flagged', async (t) => {
  const junk = { ...SRP, holes: { user: ['7c', '2d'] } };
  const { replays } = await play(t, { hands: [junk] });
  const spot = replaySpot(replays[0], byStreet(replays[0], 'turn').decisionId, chartOf);
  assert.equal(spot.eligible, true);
  assert.equal(spot.context.ranges.heroOutside, true);
  assert.equal(spot.spec.ranges[1]['72o'], OUTSIDE_RANGE_WEIGHT);
  assert.equal(normalizeSpec(spot.spec).ranges[1]['72o'], OUTSIDE_RANGE_WEIGHT, 'the weight survives normalisation');
  const inside = await play(t, { hands: [SRP] });
  assert.ok(replaySpot(inside.replays[0], byStreet(inside.replays[0], 'turn').decisionId, chartOf).spec.ranges[1].AKo > 0.5);
});

test('nothing outside the decision\'s past reaches the spot: other cards, later streets and the result do not change it', async (t) => {
  const { replays } = await play(t, { hands: [SRP] });
  const replay = replays[0];
  const turnId = byStreet(replay, 'turn').decisionId;
  const expected = replaySpot(replay, turnId, chartOf);
  const rows = decisionsOf(replay);
  const at = replay.actions.findIndex((action) => action.decisionId === turnId);
  const edited = structuredClone(replay);
  // The opponent's cards (revealed in this record), the showdown, the pots and the final stacks.
  edited.holes = { user: replay.holes.user, p2: ['Ac', 'Ad'], p1: ['2h', '3h'] };
  edited.showdown = { reveals: [{ playerId: 'p2', cards: ['Ac', 'Ad'], handName: 'x' }], mucks: ['user'] };
  edited.pots = [];
  edited.endStacks = {};
  edited.folded = ['user', 'p2'];
  edited.allIn = ['user', 'p2'];
  edited.uncalledReturns = { user: 999 };
  // Every later action and the river card.
  edited.actions = [...replay.actions.slice(0, at + 1), { playerId: 'p2', action: 'raise', street: 'turn', amount: 4000, potTotal: 1, callAmount: 333, maxRaiseTo: 4000, board: BOARD.slice(0, 4) }];
  edited.board = [...BOARD.slice(0, 4), 'Ah'];
  // Text and reasons attached to earlier actions.
  edited.actions[0] = { ...edited.actions[0], reason: 'secret', note: 'secret', reasonKind: 'model' };
  edited.revision = 'different';
  assert.ok(Object.keys(replay.holes).length > 1, 'the record reveals another seat\'s cards');
  const actual = replaySpot(edited, turnId, chartOf);
  assert.deepEqual(actual, expected);
  assert.equal(specDigest(normalizeSpec(actual.spec)), specDigest(normalizeSpec(expected.spec)));
  assert.deepEqual(decisionsOf(edited).find((row) => row.decisionId === turnId), rows.find((row) => row.decisionId === turnId));

  const prefix = replayPrefix(replay, turnId);
  assert.deepEqual(Object.keys(prefix).sort(), ['actions', 'at', 'blinds', 'board', 'handNo', 'hole', 'positions', 'posts', 'startStacks', 'street']);
  assert.equal(prefix.actions.length, at + 1);
  assert.deepEqual(prefix.board, BOARD.slice(0, 4));
  assert.deepEqual(prefix.hole, ['As', 'Kd']);
  const allowed = ['playerId', 'action', 'amount', 'street', 'potTotal', 'callAmount', 'maxRaiseTo', 'board', 'decisionId', 'forced'];
  for (const action of prefix.actions) for (const key of Object.keys(action)) assert.ok(allowed.includes(key), key);
  // The projection is a copy: editing it does not touch the record.
  prefix.actions[0].amount = 1;
  prefix.board.push('Ah');
  prefix.startStacks.user = 1;
  assert.deepEqual(replaySpot(replay, turnId, chartOf), expected);
  // The host's own cards do matter.
  const other = structuredClone(replay);
  other.holes.user = ['Qc', 'Qd'];
  assert.deepEqual(replaySpot(other, turnId, chartOf).hero.hand, ['Qc', 'Qd']);
});

test('a record that does not add up is refused as evidence, never repaired', async (t) => {
  const { replays } = await play(t, { hands: [SRP] });
  const replay = replays[0];
  const turnId = byStreet(replay, 'turn').decisionId;
  const at = replay.actions.findIndex((action) => action.decisionId === turnId);
  const flopBet = replay.actions.findIndex((action) => action.street === 'flop' && action.action === 'raise');
  const open = replay.actions.findIndex((action) => action.street === 'preflop' && action.action === 'raise');
  const broken = (change) => { const copy = structuredClone(replay); change(copy); return replaySpot(copy, turnId, chartOf); };
  const evidence = { eligible: false, reason: 'evidence' };
  assert.deepEqual(broken((copy) => { copy.actions.splice(at + 1, 0, { ...copy.actions[at] }); }), evidence, 'the decision id names two host actions');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].amount; }), evidence, 'a bet without an amount');
  assert.deepEqual(broken((copy) => { copy.actions[flopBet].potTotal += 1; }), evidence, 'a pot that disagrees with the chips');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].street; }), evidence, 'an action without a street');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].board; }), evidence, 'an action without its board');
  assert.deepEqual(broken((copy) => { copy.actions[flopBet].board = ['Ks', '9d', '5c']; }), evidence, 'a board that is not the hand\'s');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].maxRaiseTo; }), evidence, 'a raise without its cap');
  assert.deepEqual(broken((copy) => { delete copy.actions[open].maxRaiseTo; }), evidence, 'an open that cannot be told from a shove');
  assert.deepEqual(broken((copy) => { copy.posts = []; }), evidence, 'missing blinds');
  assert.deepEqual(broken((copy) => { copy.blinds = [25, 0]; }), evidence);
  assert.deepEqual(broken((copy) => { delete copy.holes.user; }), evidence, 'the host\'s cards are missing');
  assert.deepEqual(broken((copy) => { copy.holes.user = ['Ks', 'Kd']; }), evidence, 'the host holds a board card');
  assert.deepEqual(broken((copy) => { copy.startStacks.user = 100; }), evidence, 'more chips in the pot than the stack held');
  assert.deepEqual(broken((copy) => { delete copy.positions; }), { eligible: false, reason: 'no-preflop-range' });
  assert.deepEqual(broken((copy) => { copy.positions.p2 = 'XX'; }), { eligible: false, reason: 'no-preflop-range' });
  // An open for the whole stack is a shove, which the charts treat as another game.
  assert.deepEqual(broken((copy) => { copy.actions[open].maxRaiseTo = copy.actions[open].amount; }), { eligible: false, reason: 'no-preflop-range' });
  assert.deepEqual(replaySpot(replay, 'd-9-turn-9', chartOf), evidence);
  assert.deepEqual(replaySpot(null, turnId, chartOf), evidence);
  assert.deepEqual(replayDecisions(null, chartOf), []);
  assert.equal(replayPrefix(replay, 42), null);
  assert.throws(() => replaySpot(replay, turnId, chartOf, { tree: 'giant' }), (error) => error.code === 'SOLVER_SPEC_INVALID');
  // A chart that does not cover the line gives no range.
  assert.deepEqual(replaySpot(replay, turnId, () => null), { eligible: false, reason: 'no-preflop-range' });
});
