// A solver spot from one of the host's played decisions (training/solver/from-replay.js). Every hand is played by the
// engine and read back through the replay library; a few refusals are provoked by editing a copy of a real record.
import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { cardInt } from '../shared/poker-eval.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { reweightRange } from '../training/ranges/coach-estimate.js';
import { replayChips, replayDecisions, replayPrefix, replaySpot } from '../training/solver/from-replay.js';
import { preflopSituation } from '../training/solver/preflop.js';
import { normalizeSpec, prepareSpot, specDigest } from '../training/solver/spot.js';
import { normalizeRange } from '../training/solver/ranges.js';
import { actionIndex, pathOfLine } from '../training/solver/tree.js';
import { treePreset } from '../training/solver/presets.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { replayRecord } from '../shared/hand-replay.js';
import { seedFrom, xorshift32 } from '../shared/poker-eval.js';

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
  assert.deepEqual(turn.spec, normalizeSpec(turn.spec), 'the spot comes back in normal form');
  assert.deepEqual({ bet: turn.spec.tree.bet, raise: turn.spec.tree.raise, maxRaises: turn.spec.tree.maxRaises }, treePreset('standard'));
  // The path to the decision and the index of what the host did there: 6.66bb sits between the presets (3 and 6.83
  // of a 9.1 pot) and is within 15% of the larger one, whose place it takes.
  assert.deepEqual(turn.hero, { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 6.66 }, path: [0], action: 2 });
  assert.deepEqual(turn.spotKeys, ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3']);
  assert.deepEqual(turn.context, { origin: 'replay', handNo: 1, decisionId: byStreet(replay, 'turn').decisionId, seated: 6, potType: 'srp', positions: ['BB', 'BTN'], tree: 'standard',
    openBb: 2.5, threeBetBb: null,
    ranges: { source: 'local-preflop-baseline@3.0.0', method: 'coach-public-action-heuristic', calibrated: false, projected: false, projection: [], depthBb: 100, heroOutside: false } });

  // The ranges: the chart's ranges for the two, narrowed by what each did on the flop with the recorded chips.
  const base = preflopSituation({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }, chartOf).ranges;
  const flop = BOARD.slice(0, 3).map(cardInt);
  assert.deepEqual(turn.spec.ranges[0], normalizeRange(reweightRange(base.defender, [{ action: 'check', board: flop }, { action: 'call', board: flop, potTotal: 365, callAmount: 90, amount: 90 }])));
  assert.deepEqual(turn.spec.ranges[1], normalizeRange(reweightRange(base.opener, [{ action: 'raise', board: flop, potTotal: 275, callAmount: 0, amount: 90 }])));

  const river = replaySpot(replay, byStreet(replay, 'river').decisionId, chartOf, { tree: 'light' });
  assert.equal(river.spec.street, 'river');
  assert.deepEqual(river.spec.board, BOARD);
  assert.equal(river.spec.pot, (455 + 666) / 50);
  assert.equal(river.spec.stack, (4785 - 333) / 50);
  assert.equal(river.spec.observed, null, 'a check adds nothing to the tree');
  assert.deepEqual(river.hero.chosen, { player: 1, kind: 'check' });
  assert.deepEqual(river.hero.path, [0]);
  assert.equal(river.hero.action, 0);
  assert.deepEqual(river.spec.tree.bet, treePreset('light').bet);
  assert.equal(river.context.tree, 'light');
});

test('every eligible decision builds: the path leads to the host\'s node and the action taken is one of its actions', async (t) => {
  const { replays } = await play(t, { hands: [SRP, THREE_BET] });
  let built = 0;
  for (const replay of replays) {
    for (const row of decisionsOf(replay).filter((entry) => entry.eligible)) {
      const spot = replaySpot(replay, row.decisionId, chartOf, { tree: 'light' });
      assert.match(specDigest(spot.spec), /^[0-9a-f]{64}$/);
      const { tree, focus } = prepareSpot(spot.spec);
      assert.deepEqual(pathOfLine(tree, spot.hero.line, spot.spec.stack), spot.hero.path, `${row.decisionId} line resolves`);
      assert.deepEqual(focus.path, spot.hero.path);
      assert.equal(focus.player, spot.hero.side);
      let node = tree.root;
      for (const step of spot.hero.path) node = node.children[step];
      assert.equal(node.type, 'decision');
      assert.equal(node.player, spot.hero.side);
      assert.equal(actionIndex(node, spot.hero.chosen, spot.spec.stack), spot.hero.action, `${row.decisionId} action exists`);
      assert.ok(spot.hero.action >= 0);
      // What was done sits next to the preset sizes of the node, not in their place.
      if (spot.spec.observed) assert.ok(node.actions.filter((action) => ['bet', 'raise', 'allin'].includes(action.kind)).length >= 1);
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
  assert.deepEqual(raise.spec.ranges[0], normalizeRange(reweightRange(base.opener, [{ action: 'check', board: flop }, { action: 'call', board: flop, potTotal: 1225, callAmount: 300, amount: 300 }])));
  assert.deepEqual(raise.hero.path, [0, 1]);
  assert.equal(raise.context.threeBetBb, 8.5);
  // The first turn decision (the check) has an empty line and nothing observed.
  const check = replaySpot(replay, rows[0].decisionId, chartOf);
  assert.deepEqual(check.spec.line, []);
  assert.equal(check.spec.observed, null);
  assert.notEqual(specDigest(check.spec), specDigest(raise.spec));
  assert.deepEqual(check.hero.path, []);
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
  assert.deepEqual(spot.context.ranges.projection, ['depth']);
  // The effective stack is the shorter one: 3000 - 125 - 90 chips.
  assert.equal(spot.spec.stack, (3000 - 215) / 50);
  // 250bb is the deepest stack the chart is projected to.
  const deep = await play(t, { stacks: { user: 12600, p2: 20000 }, hands: [SRP] });
  assert.equal(byStreet(deep.replays[0], 'turn').reason, 'no-preflop-range');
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
  // The bet was 25000 chips; the modeled game knows only the 16300 the host could lose. Both numbers are kept.
  assert.deepEqual(spot.hero.line, [{ player: 0, kind: 'allin', to: 54.3333, raw: 83.3333 }]);
  assert.deepEqual(spot.hero.chosen, { player: 1, kind: 'call' });
  assert.equal(spot.spec.observed, null);
  const { tree } = prepareSpot(spot.spec);
  assert.deepEqual(tree.root.actions.map((action) => action.kind), ['check', 'allin']);
  assert.deepEqual(spot.hero.path, [1]);
  const node = tree.root.children[1];
  assert.deepEqual(node.actions.map((action) => action.kind), ['fold', 'call']);
  assert.equal(spot.hero.action, 1);
  assert.deepEqual(spot.context.ranges.projection, ['depth'], 'a 2.33bb open is inside the exact band; 60bb is not');
});

test('a hand the estimated range does not hold is flagged and stays out of the range', async (t) => {
  const junk = { ...SRP, holes: { user: ['7c', '2d'] } };
  const { replays } = await play(t, { hands: [junk] });
  const spot = replaySpot(replays[0], byStreet(replays[0], 'turn').decisionId, chartOf);
  assert.equal(spot.eligible, true);
  assert.equal(spot.context.ranges.heroOutside, true);
  assert.equal(spot.spec.ranges[1]['72o'], undefined, 'the solve is not bent around the hand');
  const inside = await play(t, { hands: [SRP] });
  const same = replaySpot(inside.replays[0], byStreet(inside.replays[0], 'turn').decisionId, chartOf);
  assert.ok(same.spec.ranges[1].AKo > 0.5);
  assert.equal(same.context.ranges.heroOutside, false);
  assert.deepEqual(spot.spec.ranges, same.spec.ranges, 'the same public line gives the same ranges whatever the host held');
});

test('preflop sizes: an open or 3-bet outside the chart\'s bands is a projection or no range at all', async (t) => {
  const sized = (open, threeBet) => ({ hero: 'CO', holes: { user: ['Qs', 'Qd'] }, board: BOARD,
    script: { preflop: threeBet ? { CO: [['raise', open], ['call']], BTN: [['raise', threeBet]] } : { CO: [['raise', open]], BTN: [['call']] },
      flop: { CO: [['check']], BTN: [['check']] }, turn: { CO: [['check']], BTN: [['check']] } } });
  const { replays } = await play(t, { hands: [sized(175), sized(1000), sized(100), sized(125, 700), sized(125, 250), sized(125, 900)] });
  const turnOf = (replay) => { const row = byStreet(replay, 'turn'); return row.eligible ? replaySpot(replay, row.decisionId, chartOf).context : row.reason; };
  assert.deepEqual(turnOf(replays[0]).ranges.projection, ['open-size'], 'a 3.5bb open');
  assert.equal(turnOf(replays[0]).openBb, 3.5);
  assert.equal(turnOf(replays[1]), 'no-preflop-range', 'a 20bb open');
  assert.deepEqual(turnOf(replays[2]).ranges.projection, [], 'a minimum open');
  assert.deepEqual(turnOf(replays[3]).ranges.projection, ['3bet-size'], 'a 14bb 3-bet');
  assert.equal(turnOf(replays[4]), 'no-preflop-range', 'a 5bb 3-bet');
  assert.equal(turnOf(replays[5]), 'no-preflop-range', 'an 18bb 3-bet');
});

test('a two-handed table has no range: its chart puts the big blind in position', async (t) => {
  const hand = { hero: 'BTN/SB', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { 'BTN/SB': [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], 'BTN/SB': [['check']] }, turn: { BB: [['check']], 'BTN/SB': [['check']] } } };
  const { replays } = await play(t, { aiCount: 1, hands: [hand] });
  assert.equal(byStreet(replays[0], 'turn').reason, 'no-preflop-range');
});

test('a fold with nothing to call is not an action of the modeled game', async (t) => {
  const hand = { ...SRP, script: { ...SRP.script, turn: { BB: [['check']], BTN: [['fold']] }, river: {} } };
  const { replays } = await play(t, { hands: [hand] });
  const row = byStreet(replays[0], 'turn');
  assert.deepEqual([row.action, row.eligible, row.reason], ['fold', false, 'action']);
  assert.deepEqual(replaySpot(replays[0], row.decisionId, chartOf), { eligible: false, reason: 'action' });
  // A fold facing a bet is an ordinary action.
  const facing = { hero: 'BB', holes: { user: ['Qs', 'Jd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check'], ['fold']], BTN: [['raise', 200]] } } };
  const played = await play(t, { hands: [facing] });
  const rows = decisionsOf(played.replays[0]).filter((entry) => entry.street === 'turn');
  assert.deepEqual(rows.map((entry) => [entry.action, entry.eligible]), [['check', true], ['fold', true]]);
  const spot = replaySpot(played.replays[0], rows[1].decisionId, chartOf);
  assert.deepEqual(spot.hero.chosen, { player: 0, kind: 'fold' });
  assert.equal(spot.hero.action, 0);
  assert.deepEqual(spot.hero.path, [0, 1]);
  assert.equal(spot.hero.side, 0, 'the big blind is out of position');
});

test('amounts are checked in chips: a minimum raise that rounding would shave is still the legal raise it was', async (t) => {
  // Blinds 150/300. On the turn the host bets 301 chips (1.0033bb) and is raised the minimum, to 602 (2.0067bb).
  const hand = { hero: 'BB', holes: { user: ['Qs', 'Jd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 750]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] },
      turn: { BB: [['raise', 301], ['call']], BTN: [['raise', 602]] } } };
  const { replays } = await play(t, { blinds0: [150, 300], startStack: 30000, hands: [hand] });
  const rows = decisionsOf(replays[0]).filter((entry) => entry.street === 'turn');
  assert.deepEqual(rows.map((entry) => [entry.action, entry.amount, entry.eligible, entry.reason]), [['raise', 301, true, null], ['call', 301, true, null]]);
  const call = replaySpot(replays[0], rows[1].decisionId, chartOf);
  assert.deepEqual(call.spec.line, [{ player: 0, kind: 'bet', to: 1.0033 }, { player: 1, kind: 'raise', to: 2.0067 }]);
  assert.deepEqual(call.hero.path.length, 2);
  assert.deepEqual(call.hero.chosen, { player: 0, kind: 'call' });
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
  assert.equal(specDigest(actual.spec), specDigest(expected.spec));
  assert.deepEqual(decisionsOf(edited).find((row) => row.decisionId === turnId), rows.find((row) => row.decisionId === turnId));

  const prefix = replayPrefix(replay, turnId);
  assert.deepEqual(Object.keys(prefix).sort(), ['actions', 'at', 'blinds', 'board', 'button', 'handNo', 'hole', 'positions', 'posts', 'rulesVersion', 'startStacks', 'street']);
  assert.equal(prefix.actions.length, at + 1);
  assert.deepEqual(prefix.board, BOARD.slice(0, 4));
  assert.deepEqual(prefix.hole, ['As', 'Kd']);
  const allowed = ['playerId', 'action', 'amount', 'street', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'currentBet', 'board', 'decisionId', 'forced'];
  for (const post of prefix.posts) assert.deepEqual(Object.keys(post).sort(), ['allIn', 'amount', 'playerId']);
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
  const riverId = byStreet(replay, 'river').decisionId;
  const at = replay.actions.findIndex((action) => action.decisionId === turnId);
  const flopBet = replay.actions.findIndex((action) => action.street === 'flop' && action.action === 'raise');
  const flopCall = replay.actions.findIndex((action) => action.street === 'flop' && action.action === 'call');
  const open = replay.actions.findIndex((action) => action.street === 'preflop' && action.action === 'raise');
  const turnCheck = replay.actions.findIndex((action) => action.street === 'turn' && action.action === 'check');
  const broken = (change, id = turnId) => { const copy = structuredClone(replay); change(copy); return replaySpot(copy, id, chartOf); };
  const evidence = { eligible: false, reason: 'evidence' };
  assert.equal(replaySpot(replay, riverId, chartOf).eligible, true);
  assert.deepEqual(broken((copy) => { copy.actions.splice(at + 1, 0, { ...copy.actions[at] }); }), evidence, 'the decision id names two host actions');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].amount; }), evidence, 'a bet without an amount');
  assert.deepEqual(broken((copy) => { copy.actions[flopBet].potTotal += 1; }), evidence, 'a pot that disagrees with the chips');
  assert.deepEqual(broken((copy) => { copy.actions[flopCall].callAmount -= 1; }), evidence, 'a price that disagrees with the bet');
  assert.deepEqual(broken((copy) => { copy.actions[flopCall].amount -= 1; }), evidence, 'a call for another amount than the price');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].street; }), evidence, 'an action without a street');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].board; }), evidence, 'an action without its board');
  assert.deepEqual(broken((copy) => { copy.actions[flopBet].board = ['Ks', '9d', '5c']; }), evidence, 'a board that is not the hand\'s');
  assert.deepEqual(broken((copy) => { delete copy.actions[flopBet].maxRaiseTo; }), evidence, 'a raise without its cap');
  assert.deepEqual(broken((copy) => { copy.actions[flopBet].maxRaiseTo += 1; }), evidence, 'a cap that is not the stack');
  assert.deepEqual(broken((copy) => { delete copy.actions[open].maxRaiseTo; }), evidence, 'an open that cannot be told from a shove');
  assert.deepEqual(broken((copy) => { copy.posts = []; }), evidence, 'missing blinds');
  assert.deepEqual(broken((copy) => { copy.blinds = [25, 0]; }), evidence);
  assert.deepEqual(broken((copy) => { delete copy.holes.user; }), evidence, 'the host\'s cards are missing');
  assert.deepEqual(broken((copy) => { copy.holes.user = ['Ks', 'Kd']; }), evidence, 'the host holds a board card');
  assert.deepEqual(broken((copy) => { copy.startStacks.user = 100; }), evidence, 'more chips in the pot than the stack held');
  // The decision's own row is checked like every other.
  assert.deepEqual(broken((copy) => { copy.actions[at].potTotal += 1; }), evidence, 'the decision\'s pot');
  assert.deepEqual(broken((copy) => { copy.actions[at].board = ['Ks', '9d', '4c', '8h']; }), evidence, 'the decision\'s board');
  assert.deepEqual(broken((copy) => { copy.actions[at].amount = 99999; }), evidence, 'a bet above the stack');
  assert.deepEqual(broken((copy) => { delete copy.actions[at].maxRaiseTo; }), evidence, 'the decision\'s cap');
  assert.deepEqual(broken((copy) => { copy.actions[at].callAmount = 5; }), evidence, 'the decision\'s price');
  // Chips do not move on a check, so a missing check is caught by who still had to act, and a missing street by its order.
  assert.deepEqual(broken((copy) => { copy.actions.splice(turnCheck, 1); }), evidence, 'the turn check before the decision is gone');
  assert.deepEqual(broken((copy) => { copy.actions = copy.actions.filter((action) => action.street !== 'turn'); }, riverId), evidence, 'the whole turn is gone');
  assert.deepEqual(broken((copy) => { copy.actions = copy.actions.filter((action) => action.street !== 'flop'); }), evidence, 'the whole flop is gone');
  assert.deepEqual(broken((copy) => { copy.actions.splice(flopCall, 1); }), evidence, 'the flop bet was never answered');
  // The seats' order comes from their position labels; without it nobody's turn can be checked.
  assert.deepEqual(broken((copy) => { delete copy.positions; }), evidence);
  assert.deepEqual(broken((copy) => { copy.positions.p2 = 'XX'; }), evidence);
  assert.deepEqual(broken((copy) => { copy.positions.p2 = 'SB'; }), evidence, 'two players in one seat');
  // Order and closure: an action out of turn, one after the street closed, bounds that are not the engine's.
  assert.deepEqual(broken((copy) => { const [x] = copy.actions.splice(turnCheck, 1); copy.actions.splice(turnCheck + 1, 0, x); }, riverId), evidence, 'the turn actions swapped');
  assert.deepEqual(broken((copy) => { const flopCheck = copy.actions.findIndex((action) => action.street === 'flop'); copy.actions.splice(flopCall + 1, 0, { ...copy.actions[flopCheck], potTotal: copy.actions[turnCheck].potTotal }); }), evidence, 'a check after the flop closed');
  assert.deepEqual(broken((copy) => { delete copy.actions[open].minRaiseTo; }), evidence, 'a raise without its minimum');
  assert.deepEqual(broken((copy) => { copy.actions[open].minRaiseTo += 1; }), evidence, 'a minimum that is not the engine\'s');
  assert.deepEqual(broken((copy) => { copy.posts.reverse(); }), evidence, 'the blinds posted by the wrong seats');
  assert.deepEqual(replaySpot(replay, 'd-9-turn-9', chartOf), evidence);
  assert.deepEqual(replaySpot(null, turnId, chartOf), evidence);
  assert.deepEqual(replayDecisions(null, chartOf), []);
  assert.equal(replayPrefix(replay, 42), null);
  assert.throws(() => replaySpot(replay, turnId, chartOf, { tree: 'giant' }), (error) => error.code === 'SOLVER_SPEC_INVALID');
  // A chart that does not cover the line gives no range.
  assert.deepEqual(replaySpot(replay, turnId, () => null), { eligible: false, reason: 'no-preflop-range' });
});

test('a rules-v2 record is held to everything its rows say; a record of the earlier rules is not replayed at all', async (t) => {
  // Three-handed: the button opens, the small blind folds, the big blind calls, both check the flop.
  const hand = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], SB: [['fold']], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] } } };
  const { replays } = await play(t, { aiCount: 2, hands: [hand] });
  const replay = replays[0];
  assert.equal(replay.rulesVersion, 2);
  const turnId = byStreet(replay, 'turn').decisionId;
  assert.equal(replaySpot(replay, turnId, chartOf).eligible, true);
  const open = replay.actions.findIndex((action) => action.action === 'raise');
  const fold = replay.actions.findIndex((action) => action.action === 'fold');
  const turn = replay.actions.findIndex((action) => action.decisionId === turnId);
  assert.deepEqual([replay.actions[open].currentBet, replay.actions[open].board, replay.posts[0].allIn, turnId], [50, [], false, `d-${replay.handNo}-turn-${turn}`]);
  const tampered = (edit, ask = turnId) => { const copy = structuredClone(replay); edit(copy); return replaySpot(copy, ask, chartOf); };
  const refused = { eligible: false, reason: 'evidence' };
  // The chips still add up in each of these; what the row says does not.
  assert.deepEqual(tampered((copy) => { copy.actions[open].currentBet = 5000; }), refused, 'the bet the opener faced');
  assert.deepEqual(tampered((copy) => { copy.actions[open].board = BOARD.slice(0, 3); }), refused, 'a board before the flop');
  assert.deepEqual(tampered((copy) => { copy.posts[0].allIn = true; }), refused, 'a blind marked all-in with chips behind');
  assert.deepEqual(tampered((copy) => { copy.actions[turn].decisionId = 'd-88-river-77'; }, 'd-88-river-77'), refused, 'a decision id of another hand and street');
  assert.deepEqual(tampered((copy) => { copy.actions[fold].decisionId = `d-${replay.handNo}-preflop-0`; }), refused, 'two rows with one decision id');
  assert.deepEqual(tampered((copy) => { const row = copy.actions[fold]; row.board = BOARD.slice(0, 3); delete row.amount; delete row.minRaiseTo; row.decisionId = turnId; }), refused,
    'a fold dressed up as the turn decision of the host');
  for (const key of ['amount', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'currentBet', 'board', 'decisionId']) {
    assert.deepEqual(tampered((copy) => { delete copy.actions[fold][key]; }), refused, `a v2 row without ${key}`);
  }
  assert.deepEqual(tampered((copy) => { delete copy.posts[1].allIn; }), refused);
  // The record names its button as a seat and by the position labels: they must be the same player.
  assert.equal(replay.positions[replay.button], 'BTN');
  for (const other of Object.keys(replay.startStacks).filter((pid) => pid !== replay.button)) assert.deepEqual(tampered((copy) => { copy.button = other; }), refused, `button moved to ${other}`);
  assert.deepEqual(tampered((copy) => { delete copy.button; }), refused);
  // The list of decisions says the same, from its one replay of the hand.
  const listed = (edit) => { const copy = structuredClone(replay); edit(copy); return decisionsOf(copy).map((row) => row.reason); };
  assert.deepEqual(listed(() => {}), ['street', null, null]);
  assert.deepEqual(listed((copy) => { copy.actions[open].currentBet = 5000; }), ['street', 'evidence', 'evidence']);
  // A row that is wrong after one decision and before the next spoils only the later one.
  assert.deepEqual(listed((copy) => { copy.actions[turn + 1].currentBet = 7; }), ['street', null, 'evidence']);
  // A row after the decision does not reach back: the turn stays what it was when a later row is wrong.
  assert.equal(tampered((copy) => { copy.actions.push({ ...copy.actions[turn], decisionId: 'd-1-river-99', street: 'river' }); }).eligible, true);
  // The earlier rules matched bets differently; this replay mirrors rules v2 only.
  assert.deepEqual(tampered((copy) => { delete copy.rulesVersion; }), { eligible: false, reason: 'legacy' });
  assert.deepEqual(listed((copy) => { delete copy.rulesVersion; }), ['street', 'legacy', 'legacy']);
});

test('valid hands outside the model are refused for what they are, not as damaged records', async (t) => {
  // A big blind that is all-in for less than the blind: three players see the flop and two can still bet.
  const short = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], SB: [['call']] }, flop: { SB: [['check']], BTN: [['check']] }, turn: { SB: [['check']], BTN: [['check']] } } };
  const blind = await play(t, { aiCount: 2, stacks: { user: 5000, p1: 5000, p2: 20 }, hands: [short] });
  const replay = blind.replays[0];
  assert.equal(replay.posts.some((post) => post.allIn), true, 'the big blind is all-in from its post');
  assert.ok(replayChips({ blinds: replay.blinds, startStacks: replay.startStacks, posts: replay.posts, positions: replay.positions, actions: replay.actions, board: replay.board }), 'the record replays');
  assert.equal(byStreet(replay, 'turn').reason, 'multiway');
  // More raises on one street than the model follows: the hand is fine, the model's limit is the reason.
  const war = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] },
      turn: { BB: [['raise', 50], ['raise', 150], ['raise', 250], ['raise', 350], ['raise', 450]], BTN: [['raise', 100], ['raise', 200], ['raise', 300], ['raise', 400], ['call']] } } };
  const raised = await play(t, { hands: [war] });
  const rows = decisionsOf(raised.replays[0]).filter((row) => row.street === 'turn');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((row) => row.reason), [null, null, null, null, 'limit']);
  assert.deepEqual(replaySpot(raised.replays[0], rows[4].decisionId, chartOf), { eligible: false, reason: 'limit' });
  // A check that claims to have moved chips is not a check.
  const tampered = structuredClone(raised.replays[0]);
  tampered.actions.find((action) => action.street === 'flop' && action.action === 'check').amount = 5000;
  assert.deepEqual(replaySpot(tampered, rows[0].decisionId, chartOf), { eligible: false, reason: 'evidence' });
});

test('a shove before the flop is another game: no range', async (t) => {
  const shove = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD, script: { preflop: { BTN: [['raise', 5000]], BB: [['call']] } } };
  const { replays } = await play(t, { hands: [shove, SRP] });
  assert.deepEqual(decisionsOf(replays[0]), [], 'nobody decides after an all-in and a call');
  assert.equal(byStreet(replays[1], 'turn').eligible, true);
});

test('a tree too large for its ranges is reported as such, and the list of decisions judges with the lightest tree', async (t) => {
  // 250bb deep every tree preset still fits the chart's ranges.
  const { replays } = await play(t, { stacks: { user: 12500, p2: 12500 }, hands: [SRP] });
  const row = byStreet(replays[0], 'turn');
  assert.equal(row.eligible, true);
  for (const tree of ['light', 'standard', 'big']) assert.equal(replaySpot(replays[0], row.decisionId, chartOf, { tree }).eligible, true, tree);
  // With every hand in both ranges the largest tree needs more memory than the limit: that is said, not hidden as
  // missing evidence. The list still answers, because it judges with the lightest tree.
  const full = { raise: Float64Array.from({ length: 169 }, () => 1), call: Float64Array.from({ length: 169 }, () => 1) };
  const everything = () => full;
  assert.throws(() => replaySpot(replays[0], row.decisionId, everything, { tree: 'big' }), (error) => error.code === 'SOLVER_TOO_LARGE');
  assert.equal(replayDecisions(replays[0], everything).find((entry) => entry.street === 'turn').eligible, true);
});

// ---- the chip replay against the engine itself -------------------------------------------------------------------
// Hands played by the engine with random legal actions (short stacks, all-in blinds, short all-in raises, side pots,
// two to six players). The replay must accept every one of them action by action, and reconstruct the engine's own
// stacks; a record with one action moved, dropped or added must be refused.
function randomHands(seed, count) {
  const next = xorshift32(seedFrom(seed));
  const uniform = () => next() / 4294967296;
  const records = [];
  let guard = 0;
  while (records.length < count) {
    guard += 1;
    assert.ok(guard < count * 4);
    const players = 2 + Math.floor(uniform() * 5);
    let state = createGame({ aiCount: players - 1, mode: 'tournament', levelEvery: 1000, replayReveal: 'all', showdownPolicy: 'open', button: Math.floor(uniform() * players), startStack: 5000 });
    // Stacks from two chips to two hundred big blinds: blinds that are all-in, shoves, deep hands.
    for (const seat of state.seats) seat.stack = [2, 30, 60, 180, 900, 2500, 5000, 10000][Math.floor(uniform() * 8)] + Math.floor(uniform() * 40);
    state = startHand(state, {}).state;
    let turns = 0;
    while (!legalFor(state).handOver) {
      turns += 1;
      assert.ok(turns < 400);
      const legal = legalFor(state);
      const roll = uniform();
      let action;
      let amount;
      if (legal.canRaise && roll < 0.3) {
        action = 'raise';
        if (legal.minRaiseTo > legal.maxRaiseTo || uniform() < 0.25) amount = legal.maxRaiseTo;
        else amount = legal.minRaiseTo + Math.floor(uniform() * Math.min(legal.maxRaiseTo - legal.minRaiseTo + 1, 400));
      } else if (legal.canCheck) action = roll < 0.9 ? 'check' : 'fold';
      else action = roll < 0.75 ? 'call' : 'fold';
      state = applyAction(state, legal.toAct, action, amount).state;
    }
    if (state.lastHand.actions.length) records.push(state.lastHand);
  }
  return records;
}
// The whole hand as a prefix, held to the v2 row contract (every field present, the decision ids the engine's).
const wholePrefix = (replay) => ({ handNo: replay.handNo, rulesVersion: replay.rulesVersion === 2 ? 2 : null, button: replay.button, blinds: replay.blinds, startStacks: replay.startStacks,
  posts: replay.posts, positions: replay.positions, actions: replay.actions, board: replay.board });
// The same without the decision ids and without the contract: what is left is the chips and whose turn it was.
const chipsOnly = (replay) => ({ ...wholePrefix(replay), rulesVersion: null, actions: replay.actions.map(({ decisionId, ...row }) => row) });

test('the chip replay follows the engine on hundreds of random hands, action by action', () => {
  const records = randomHands('replay-chips', 400);
  const seen = { shortRaise: 0, allInBlind: 0, sidePots: 0, option: 0, players: new Set(), streets: new Set(), raises: 0 };
  for (const record of records) {
    const replay = replayRecord(record, { reveal: 'all' });
    assert.equal(replay.rulesVersion, 2);
    const before = replayChips(wholePrefix(replay));
    assert.ok(before, `hand with ${Object.keys(record.startStacks).length} players and ${record.actions.length} actions replays`);
    assert.equal(before.length, record.actions.length);
    record.actions.forEach((action, k) => {
      // The engine records every seat's stack as the action is taken: the replay has the same stacks at that point.
      assert.deepEqual(before[k].stack, Object.fromEntries(Object.keys(before[k].stack).map((pid) => [pid, action.stacks[pid]])), `stacks at action ${k}`);
      assert.equal(before[k].pot, action.potTotal);
      seen.streets.add(action.street);
      if (action.action === 'raise') { seen.raises += 1; if (action.amount < action.minRaiseTo) seen.shortRaise += 1; }
    });
    seen.players.add(Object.keys(record.startStacks).length);
    if (record.posts.some((post) => post.allIn)) seen.allInBlind += 1;
    if (record.pots.length > 1) seen.sidePots += 1;
    // The big blind's option: nobody raised, the action comes back to the blind, which may check.
    if (record.actions.some((action) => action.street === 'preflop' && action.action === 'check')) seen.option += 1;
  }
  // The sample really holds the awkward cases.
  assert.deepEqual([...seen.players].sort(), [2, 3, 4, 5, 6]);
  assert.deepEqual([...seen.streets].sort(), ['flop', 'preflop', 'river', 'turn']);
  assert.ok(seen.shortRaise >= 5, `short all-in raises: ${seen.shortRaise}`);
  assert.ok(seen.allInBlind >= 5, `all-in blinds: ${seen.allInBlind}`);
  assert.ok(seen.sidePots >= 20, `hands with side pots: ${seen.sidePots}`);
  assert.ok(seen.option >= 20, `big-blind options: ${seen.option}`);
  assert.ok(seen.raises > 300);
});

test('a random record with one action dropped, repeated or out of turn does not replay', () => {
  const records = randomHands('replay-chips-broken', 120).filter((record) => record.actions.length >= 4);
  let dropped = 0;
  let repeated = 0;
  let swapped = 0;
  for (const record of records) {
    const replay = replayRecord(record, { reveal: 'all' });
    // Without the decision ids, so that it is the chips and the turn order that notice.
    const whole = chipsOnly(replay);
    assert.ok(replayChips(whole));
    for (let k = 0; k < whole.actions.length; k += 1) {
      const without = { ...whole, actions: whole.actions.filter((_, at) => at !== k) };
      // Dropping the very last action leaves a shorter, still valid, prefix: every other drop must be noticed.
      if (k < whole.actions.length - 1) { assert.equal(replayChips(without), null, `action ${k} dropped`); dropped += 1; }
      const twice = { ...whole, actions: [...whole.actions.slice(0, k + 1), whole.actions[k], ...whole.actions.slice(k + 1)] };
      assert.equal(replayChips(twice), null, `action ${k} repeated`);
      repeated += 1;
      if (k + 1 < whole.actions.length && whole.actions[k].playerId !== whole.actions[k + 1].playerId) {
        const order = [...whole.actions];
        [order[k], order[k + 1]] = [order[k + 1], order[k]];
        assert.equal(replayChips({ ...whole, actions: order }), null, `actions ${k} and ${k + 1} swapped`);
        swapped += 1;
      }
    }
  }
  assert.ok(dropped > 300 && repeated > 300 && swapped > 200, `${dropped} ${repeated} ${swapped}`);
});

test('#360: rows sharing one decision id are refused without a scan of the hand each', async (t) => {
  const { replays } = await play(t, { hands: [SRP] });
  const damaged = structuredClone(replays[0]);
  const plain = replayDecisions(damaged, chartOf);
  for (let k = 0; k < 100; k += 1) damaged.actions.push({ playerId: 'user', action: 'check', street: 'river', decisionId: 'd-1-river-dup' });
  let reads = 0;
  damaged.actions = new Proxy(damaged.actions, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1; return Reflect.get(target, key, receiver); } });
  const rows = replayDecisions(damaged, chartOf);
  // The rows before them are listed as before; each of the hundred is refused for its record.
  assert.deepEqual(rows.slice(0, plain.length), plain);
  assert.equal(rows.length, plain.length + 100);
  assert.ok(rows.slice(plain.length).every((row) => row.eligible === false && row.reason === 'evidence'));
  // A scan of the hand per damaged row was about 100 x 110 reads; what is left is the hand's few real decisions.
  const n = damaged.actions.length;
  assert.ok(reads < (plain.length + 4) * n, `${reads} reads of a hand of ${n} actions`);
});

test('a random record whose rows contradict themselves does not replay, whichever row and field', () => {
  const records = randomHands('replay-chips-fields', 60).filter((record) => record.actions.length >= 3);
  let edits = 0;
  for (const record of records) {
    const replay = replayRecord(record, { reveal: 'all' });
    const whole = wholePrefix(replay);
    assert.ok(replayChips(whole));
    const broken = (k, edit) => {
      const actions = whole.actions.map((row, at) => (at === k ? edit({ ...row, board: [...row.board] }) : row));
      assert.equal(replayChips({ ...whole, actions }), null, `row ${k}: ${edit}`);
      edits += 1;
    };
    for (let k = 0; k < whole.actions.length; k += 1) {
      const row = whole.actions[k];
      broken(k, (copy) => ({ ...copy, currentBet: copy.currentBet + 1 }));
      broken(k, (copy) => ({ ...copy, potTotal: copy.potTotal + 1 }));
      broken(k, (copy) => ({ ...copy, callAmount: copy.callAmount + 1 }));
      broken(k, (copy) => ({ ...copy, minRaiseTo: copy.minRaiseTo + 1 }));
      broken(k, (copy) => ({ ...copy, maxRaiseTo: copy.maxRaiseTo + 1 }));
      broken(k, (copy) => ({ ...copy, board: row.street === 'preflop' ? ['2c'] : copy.board.slice(1) }));
      broken(k, (copy) => ({ ...copy, decisionId: `d-${replay.handNo}-${row.street}-${k + 1}` }));
      broken(k, (copy) => ({ ...copy, decisionId: `d-${replay.handNo + 1}-${row.street}-${k}` }));
      if (row.action === 'fold' || row.action === 'check') broken(k, (copy) => ({ ...copy, amount: 1 }));
      for (const key of ['decisionId', 'amount', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'currentBet', 'board']) broken(k, (copy) => { const rest = { ...copy }; delete rest[key]; return rest; });
    }
    for (const at of [0, 1]) {
      const posts = whole.posts.map((post, k) => (k === at ? { ...post, allIn: !post.allIn } : post));
      assert.equal(replayChips({ ...whole, posts }), null, 'a blind post with the wrong all-in mark');
    }
  }
  assert.ok(edits > 5000, String(edits));
});

test('#360: the actions of one street share its strength table, however many raises the street took', () => {
  // A raise war on the turn rebuilt the turn's strength table for every raise (about 2 ms each), and the river
  // decision after it reweighted both ranges through all of them: most of a long hand's list. The table is a
  // function of the board alone, so one per board serves every action on it; forty actions now cost about one.
  const range = Object.fromEntries(['AA', 'KK', 'QQ', 'JJ', 'TT', '99', '88', 'AKs', 'AKo', 'AQs', 'KQs', 'JTs', 'T9s', '98s', '76s', 'A5s'].map((cls) => [cls, 1]));
  const board = [12, 25, 38, 5];
  const raise = (k) => ({ action: 'raise', board, potTotal: 300 + 200 * k, callAmount: k ? 100 : 0, amount: 100 + 100 * k });
  const one = [raise(0)];
  const many = Array.from({ length: 40 }, (_, k) => raise(k));
  const median = (actions) => {
    const runs = [];
    // As the lab's callers ask for it (their boards are arrays they built).
    for (let k = 0; k < 7; k += 1) { const started = performance.now(); assert.ok(reweightRange(range, actions, { memo: true })); runs.push(performance.now() - started); }
    return runs.sort((a, b) => a - b)[3];
  };
  median(many);
  const [single, forty] = [median(one), median(many)];
  // 40 times the single action before; about once now. Eight leaves room for a slow shared runner.
  assert.ok(forty < 8 * single, `forty actions took ${forty.toFixed(2)} ms, one took ${single.toFixed(2)} ms`);
});

test('#360: a board whose iterator gives other cards than its indices is not served the table built for those indices', () => {
  const range = Object.fromEntries(['AA', 'KK', 'QQ', 'JJ', 'TT', 'AKs', 'AQs', 'KQs', 'JTs', '98s'].map((cls) => [cls, 1]));
  const raise = (board) => ({ action: 'raise', board, potTotal: 300, callAmount: 0, amount: 200 });
  const memo = { memo: true };
  const odd = [48, 49, 12];
  odd[Symbol.iterator] = function* cards() { yield 45; yield 46; yield 13; };
  // Alone, the odd board's table is built from it as it always was (its iterator's cards count): not the indices' table.
  assert.notDeepEqual(reweightRange(range, [raise(odd)], memo), reweightRange(range, [raise([48, 49, 12])], memo));
  // After a board of the same indices, it still gets its own table, not the one kept for those indices.
  const twin = [48, 49, 12];
  twin[Symbol.iterator] = odd[Symbol.iterator];
  const mixed = reweightRange(range, [raise([48, 49, 12]), raise(odd)], memo);
  assert.notDeepEqual(mixed, reweightRange(range, [raise([48, 49, 12]), raise([48, 49, 12])], memo), 'the odd board was served the kept table');
  assert.deepEqual(mixed, reweightRange(range, [raise([48, 49, 12]), raise(twin)], memo));
  // The table is kept only when the caller asks (the lab's own callers, whose boards are arrays they built): any other
  // caller is served as before, whatever its boards are — here one whose own `map` (what the draw reader calls) gives
  // other cards than its indices, which the iterator check alone does not see.
  const mapped = [48, 49, 12];
  Object.defineProperty(mapped, 'map', { value(fn) { return [45, 46, 13].map(fn); } });
  const plainTwice = reweightRange(range, [raise([48, 49, 12]), raise([48, 49, 12])]);
  assert.notDeepEqual(reweightRange(range, [raise([48, 49, 12]), raise(mapped)]), plainTwice, 'a caller that did not ask was served the kept table');
  assert.deepEqual(reweightRange(range, [raise([48, 49, 12]), raise([48, 49, 12])], memo), plainTwice, 'the kept table is the table');
  // Asked for is `true` itself: another truthy value is not an ask.
  for (const value of ['false', 1, {}]) {
    assert.notDeepEqual(reweightRange(range, [raise([48, 49, 12]), raise(mapped)], { memo: value }), plainTwice, `memo: ${JSON.stringify(value)} was taken as an ask`);
  }
});

test('listing the decisions of a long hand replays it once', async (t) => {
  // Deep stacks and minimum raises back and forth on the turn: a legal hand with far more decisions than the model follows.
  const raises = (first, count) => Array.from({ length: count }, (_, k) => ['raise', first + 100 * k]);
  const long = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] },
      turn: { BB: [...raises(50, 13)], BTN: [...raises(100, 12), ['call']] } } };
  const { replays } = await play(t, { startStack: 12500, hands: [long] });
  const replay = replays[0];
  const rows = decisionsOf(replay).filter((row) => row.street === 'turn');
  assert.equal(rows.length, 13);
  assert.deepEqual([rows.filter((row) => row.reason === null).length, rows.filter((row) => row.reason === 'limit').length], [4, 9]);
  // Each decision's answer is the one its own replay gives.
  for (const row of rows) assert.equal(replaySpot(replay, row.decisionId, chartOf, { tree: 'light' }).eligible, row.eligible, row.decisionId);
  // One replay of the chips for the whole list, however many decisions it has; asking for one decision replays once too.
  const trace = { replays: 0 };
  assert.equal(replayDecisions(replay, chartOf, { trace }).length, decisionsOf(replay).length);
  assert.equal(trace.replays, 1);
  // A last row too damaged to be cut at (no street) does not cost the rows before it their one replay.
  const damaged = structuredClone(replay);
  damaged.actions.push({ playerId: 'user', action: 'check', decisionId: 'd-1-river-999' });
  const second = { replays: 0 };
  assert.deepEqual(replayDecisions(damaged, chartOf, { trace: second }).map((row) => row.eligible), decisionsOf(replay).map((row) => row.eligible));
  assert.equal(second.replays, 1);
  const started = performance.now();
  for (let k = 0; k < 5; k += 1) decisionsOf(replay);
  const each = (performance.now() - started) / 5;
  // The count above is the claim. The time is a coarse guard against the quadratic replay coming back (it was seconds
  // on a hand like this), loose enough for a slow shared runner: tens of ms on the author's machine, 300 ms on CI Windows.
  assert.ok(each < 2000, `one listing took ${each.toFixed(1)} ms`);
});

test('#360: the replay listing and the presets ask for one strength table per board (the opt-in is theirs to make)', () => {
  for (const file of ['../training/solver/from-replay.js', '../training/solver/presets.js']) {
    const calls = fs.readFileSync(new URL(file, import.meta.url), 'utf8').split('\n').filter((line) => line.includes('reweightRange('));
    assert.ok(calls.length > 0, file);
    for (const line of calls) assert.match(line, /\{ memo: true \}\)/, `${file}: ${line.trim()}`);
  }
});
