// What the tournament analysis plans for a hand of a tournament that pays several places, or was played with an ante (#545 PR-C;
// training/solver/analysis-plan.js, analysis-prizes.js). Every hand is played by the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { PAYOUT_PRESETS } from '../shared/payouts.js';
import { buildGame } from '../training/pushfold/pf-game.js';
import { LAB_MAX_IN, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { handInput, planDecision } from '../training/solver/analysis-plan.js';
import { SOLVED_STREETS, normalizeSpotFields } from '../training/solver/spot.js';
import { createReplayLibrary } from '../tools/replay-library.js';
import { mulberry32 } from './helpers/fixtures.js';
import { SRP } from './helpers/lab-analysis-game.mjs';
import { playPreflop } from './helpers/lab-analysis-preflop.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const chartOf = (key) => { if (!parsePreflopKeyV3(key)) return null; const chart = chartForKey(key); return { raise: chart.raise, call: chart.call }; };
const TABLES = { pair: 'a'.repeat(64), triple: 'b'.repeat(64), built: true };
const SNG = PAYOUT_PRESETS['sng-50-30-20'];
const FT = PAYOUT_PRESETS['mtt-ft-9'];
const ALL = 1e9;

const optionsOf = (shares, antePercent = null, tables = TABLES) => ({ chartOf, tables, terms: { shares, antePercent } });
const plansOf = ({ replay, decisions }, options) => {
  const input = handInput(replay, decisions);
  return input.actions.flatMap((action, at) => (action.playerId === 'user' ? [planDecision(input, at, options)] : []));
};
/** The host's first decision of a hand before the flop, planned for `shares` with an ante of `ante` percent. */
const pushPlan = ({ shares = [10000], ante = null, tables, blinds0 = [50, 100], ...hand }) =>
  plansOf(playPreflop({ seats: Object.keys(hand.stacks).length, blinds0, ...hand, ante, paid: shares.length }), optionsOf(shares, ante, tables))[0];
const verdict = (plan) => (plan.status === 'pending' ? `${plan.node} ${plan.enter} ${plan.action}` : plan.reason);
const PUSH = { hero: 'BTN', script: { BTN: ALL } };

test('a push/fold decision is planned for what is still contested, and for nothing where the chips say it', () => {
  const at = (stacks, shares) => { const [first] = Object.keys(stacks); return pushPlan({ hero: first, script: { [first]: ALL }, stacks, shares }); };
  const four = { UTG: 1000, BTN: 1000, SB: 1200, BB: 1500 };
  const three = { BTN: 1000, SB: 1200, BB: 1500 };
  const two = { 'BTN/SB': 1000, BB: 1500 };
  // Up to the bubble the request is the lab's own; in the money it says what is contested.
  const bubble = at(four, SNG);
  assert.deepEqual([bubble.status, bubble.prizes, bubble.prize], ['pending', { basis: 'icm', contested: 10000, rest: [5000, 3000, 2000] }, { request: { ...bubble.request, payouts: [5000, 3000, 2000] } }]);
  const paid = at(three, SNG);
  assert.deepEqual([paid.prizes, paid.prize], [{ basis: 'icm', contested: 4000, rest: [3000, 1000] }, { request: { ...paid.request, payouts: [3000, 1000], contested: 4000 } }]);
  for (const plan of [bubble, paid]) {
    assert.equal(plan.request.payouts, null);
    const game = validatePushFoldRequest(plan.prize.request);
    assert.deepEqual([game.seats, game.stacks], [plan.request.seats, plan.request.stacksBb.map((bb) => Math.round(bb * 100))]);
  }
  for (const [stacks, shares, basis] of [[two, SNG, 'linear'], [two, [5000, 5000], 'flat'], [three, [6000, 2000, 2000], 'linear'], [four, [10000], 'winner-take-all']]) {
    const plan = at(stacks, shares);
    assert.deepEqual([plan.status, plan.prizes.basis, plan.prize], ['pending', basis, null]);
  }
  assert.deepEqual([bubble.chipsBb, paid.chipsBb], [47, 37]);
  assert.deepEqual([bubble.shown.paid, bubble.shown.anteBb], [3, null]);
});

test('what was played for is part of what a decision depends on, and so is the ante as it was set', () => {
  const stacks = { BTN: 1000, SB: 1200, BB: 1500 };
  const inputs = [[[10000]], [SNG], [[5000, 3500, 1500]], [[5000, 5000]], [[10000], 100], [SNG, 100]].map(([shares, ante = null]) => pushPlan({ ...PUSH, stacks, shares, ante }).input);
  assert.equal(new Set(inputs).size, inputs.length);
  assert.ok(inputs.every((input) => /^[0-9a-f]{64}$/.test(input)));
  assert.equal(pushPlan({ ...PUSH, stacks, shares: SNG }).input, inputs[1]);
  // Of two players the prizes make no second solve, and what a loss is of the pool still differs.
  const two = [[10000], SNG, [5000, 5000]].map((shares) => pushPlan({ stacks: { 'BTN/SB': 1000, BB: 1500 }, hero: 'BTN/SB', script: { 'BTN/SB': ALL }, shares }));
  assert.deepEqual(two.map(({ prize }) => prize), [null, null, null]);
  assert.equal(new Set(two.map(({ input }) => input)).size, 3);
});

test('a player who is out of the tournament is not one the prizes are for, though the record still names a seat', () => {
  const hand = playPreflop({ seats: 3, blinds0: [50, 100], ...PUSH, stacks: { BTN: 1000, SB: 1200, BB: 1500 }, paid: 3 });
  const [plain] = plansOf(hand, optionsOf(SNG));
  const [named] = plansOf({ ...hand, replay: { ...hand.replay, positions: { p8: 'UTG', ...hand.replay.positions } } }, optionsOf(SNG));
  assert.deepEqual([plain.status, plain.prizes.contested], ['pending', 4000]);
  assert.deepEqual(named, plain);
});

test('without the three-seat table a decision says what it was played for, and is the one that is solved with it', () => {
  const hand = { ...PUSH, stacks: { BTN: 1000, SB: 1200, BB: 1500 }, shares: SNG };
  const [here, there] = [pushPlan({ ...hand, tables: { ...TABLES, built: false } }), pushPlan(hand)];
  assert.deepEqual([here.status, here.reason, here.input, here.prizes], ['excluded', 'table-missing', there.input, there.prizes]);
  // A decision no solve was settled for says nothing of the prizes.
  const none = pushPlan({ ...hand, stacks: { ...hand.stacks, BB: 2600 } });
  assert.deepEqual([none.reason, none.input, none.prizes], ['stack-range', null, null]);
});

test('two seats that rounding makes equal have no value for the prizes, by what they began with or by what they can put at stake', () => {
  // Blinds of 200 and 400: a hundredth of a big blind is four chips.
  const plan = (BTN, SB, BB, options = {}) => pushPlan({ ...PUSH, blinds0: [200, 400], stacks: { BTN, SB, BB }, ...options });
  const began = [4002, 4003, 4800];
  assert.equal(plan(...began, { shares: SNG }).reason, 'payouts');
  assert.equal(plan(...began, { shares: SNG, tables: { ...TABLES, built: false } }).reason, 'payouts', 'asked before the table');
  // With the ante the big blind has 4,003 chips to put in and the button 4,002, whatever they began with.
  const live = [4002, 5200, 4403];
  assert.equal(plan(...live, { shares: SNG, ante: 100 }).reason, 'payouts');
  assert.deepEqual([plan(...live, { shares: SNG }).status, plan(...live, { shares: SNG }).stacks.tied], ['pending', false], 'without an ante they are apart');
  // And the other way round: ten big blinds and a chip or two, of which the big blind has nine to put in.
  assert.equal(plan(4002, 5200, 4003, { shares: SNG, ante: 100 }).reason, 'payouts');
  assert.equal(plan(4002, 5200, 4402, { shares: SNG, ante: 100 }).status, 'pending', 'two that are equal as they were played are');
  // Where the chips say what the prizes do, it is told and solved.
  for (const shares of [[10000], [6000, 2000, 2000]]) for (const [stacks, ante] of [[began, null], [live, 100]]) {
    const tied = plan(...stacks, { shares, ante });
    assert.deepEqual([tied.status, tied.stacks.tied], ['pending', true]);
  }
  assert.equal(plan(...live, { ante: 100 }).chipsBb, 34.02, 'the chips of the game that is solved');
});

test('an ante that was set to less than the big blind is not the solver\'s, whatever it came to', () => {
  const plan = (ante, stacks = { BTN: 500, SB: 600, BB: 700 }) => pushPlan({ ...PUSH, blinds0: [25, 50], stacks, ante });
  const [most, whole] = [plan(99), plan(100)];
  assert.deepEqual([most.shown.anteBb, whole.shown.anteBb], [1, 1], 'both paid fifty chips');
  assert.deepEqual([most.reason, verdict(whole), whole.request.ante], ['ante', '0: allin 1', true]);
  assert.equal(plan(10).reason, 'ante');
  assert.equal(plan(99, { BTN: 200, SB: 600, BB: 700 }).reason, 'stack-range', 'the stacks are asked first');
  assert.equal(pushPlan({ ...PUSH, blinds0: [20, 50], stacks: { BTN: 500, SB: 600, BB: 700 }, ante: 99 }).reason, 'ante', 'and the blinds after');
  assert.equal(pushPlan({ ...PUSH, blinds0: [20, 50], stacks: { BTN: 500, SB: 600, BB: 700 }, ante: 100 }).reason, 'line-not-in-tree');
});

test('with an ante the big blind puts in what the ante left it, and the lines are told by that', () => {
  const three = (BTN, SB, BB) => ({ BTN, SB, BB });
  const cases = [
    // [what, stacks, hero, script, with the ante, without it]
    ['a big blind of 5.5 calls 5 with the 4.5 it has', three(500, 600, 550), 'BB', { BTN: ALL, SB: 'fold', BB: 'call' }, '2:10 call 1', '2:10 call 1'],
    ['a call with chips behind that the big blind could only have raised with its ante', three(500, 1500, 600), 'SB', { BTN: ALL, SB: 'call' }, '1:1 call 1', 'action-not-in-tree'],
    ['one it can raise by a chip', three(500, 1500, 601), 'SB', { BTN: ALL, SB: 'call' }, 'action-not-in-tree', 'action-not-in-tree'],
    ['the host\'s larger all-in that nobody left can match', three(500, 1500, 600), 'SB', { BTN: ALL, SB: ALL }, '1:1 call 1', 'action-not-in-tree'],
    ['and before the host', three(500, 1500, 600), 'BB', { BTN: ALL, SB: ALL, BB: 'call' }, '2:11 call 1', 'line-not-in-tree'],
    ['a chip more at stake', three(500, 1500, 601), 'BB', { BTN: ALL, SB: ALL, BB: 'call' }, 'line-not-in-tree', 'line-not-in-tree'],
    ['the first to act folds', three(1000, 1500, 2000), 'BTN', { BTN: 'fold' }, '0: allin 0', '0: allin 0'],
    ['the bounds are of the stacks as they were dealt', three(500, 1500, 2500), 'BTN', { BTN: ALL }, '0: allin 1', '0: allin 1'],
  ];
  for (const [what, stacks, hero, script, anted, plain] of cases) {
    assert.equal(verdict(pushPlan({ stacks, hero, script, ante: 100 })), anted, what);
    assert.equal(verdict(pushPlan({ stacks, hero, script })), plain, `${what}, without`);
  }
});

test('a planned node is one of the game the solver makes of the stacks, on every table', () => {
  const random = mulberry32(4545);
  const LABELS = { 2: ['BTN/SB', 'BB'], 3: ['BTN', 'SB', 'BB'], 4: ['UTG', 'BTN', 'SB', 'BB'], 5: ['UTG', 'CO', 'BTN', 'SB', 'BB'] };
  let planned = 0;
  let sidePots = 0;
  for (let k = 0; k < 400; k += 1) {
    const names = LABELS[2 + (k % 4)];
    // Whole hundredths of a big blind, often equal: what is solved is what was played.
    const sizes = [500, 500 + Math.floor(random() * 300), 500 + Math.floor(random() * 2000), 600];
    const stacks = Object.fromEntries(names.map((name) => [name, sizes[Math.floor(random() * sizes.length)]]));
    const hero = names[Math.floor(random() * names.length)];
    const script = Object.fromEntries(names.map((name) => [name, random() < 0.5 ? 'fold' : ALL]));
    // (Somebody goes in before the big blind acts, or there is nothing to decide.)
    if (hero === 'BB') script[names[0]] = ALL;
    const ante = k % 3 === 0 ? null : 100;
    const hand = playPreflop({ seats: names.length, blinds0: [50, 100], stacks, hero, script, ante });
    const [plan] = plansOf(hand, optionsOf([10000], ante));
    const game = buildGame({ players: names.length, sb: 50, bb: 100, ante: ante ? 100 : 0, stacks: names.map((name) => stacks[name]), ...(names.length >= 4 ? { maxIn: LAB_MAX_IN } : {}) });
    if (plan.status === 'pending') { planned += 1; assert.ok(game.nodes.some(({ key }) => key === plan.node), `${JSON.stringify(stacks)} ${plan.node}`); } else sidePots += 1;
  }
  assert.ok(planned > 200 && sidePots > 5, `${planned} ${sidePots}`);
});

// ---- after the flop ----------------------------------------------------------------------------------------------------

async function played(options) {
  const { storeDir, gameId } = await playScriptedHands(createOwnedTempDir('lab-analysis-prizes'), options);
  return (await createReplayLibrary(storeDir).readReportGame(gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } })).hands;
}

test('a postflop decision has the very spot of the chips with every seat\'s stack and the prizes in it', async () => {
  const [hand] = await played({ hands: [SRP], payouts: 'sng-50-30-20', ante: 100 });
  const plans = plansOf(hand, optionsOf(SNG, 100)).filter(({ street }) => street !== 'preflop');
  assert.deepEqual(plans.map(({ status }) => status), ['pending', 'pending', 'pending']);
  const [flop, turn] = plans;
  // The button opened to 2.5, the big blind called with an ante of one behind it; the small blind left a half. The host is
  // second to act: player 1.
  assert.equal(flop.side, 1);
  assert.deepEqual([flop.spec.pot, flop.spec.stack], [6.5, 96.5]);
  const stacks = [100, 100, 100, 97.5, 99.5, 96.5];
  assert.deepEqual(flop.prize.spec, normalizeSpotFields({ ...flop.spec, utility: { kind: 'icm', stacks, seats: [5, 3], payouts: [5000, 3000, 2000] } }, SOLVED_STREETS));
  // A bet of 1.8 was called on the flop.
  assert.deepEqual(turn.prize.spec.utility.stacks, [100, 100, 100, 95.7, 99.5, 94.7]);
  for (const plan of plans) {
    const { utility, ...rest } = plan.prize.spec;
    assert.deepEqual(rest, plan.spec);
    assert.equal(plan.chipsBb, 600);
    assert.deepEqual([plan.shown.paid, plan.shown.anteBb, plan.shown.projected], [3, 1, ['ante']]);
  }
  // Where the chips say it there is no second spot, and the first is the same.
  const [plain] = plansOf({ ...hand, decisions: hand.decisions.map(({ paidPlaces: _paid, ...one }) => one) }, optionsOf([10000], 100)).filter(({ street }) => street === 'flop');
  assert.deepEqual([plain.prize, plain.spec, plain.prizes.basis, plain.chipsBb], [null, flop.spec, 'winner-take-all', 600]);
  assert.notEqual(plain.input, flop.input);
});

test('the table of a spot is the one its street began with, whoever has bet since', async () => {
  // The big blind leads the turn: what it put in there is in the line, not in the stacks.
  const led = { ...SRP, script: { ...SRP.script, turn: { BB: [['raise', 333]], BTN: [['call']] } } };
  const [hand] = await played({ hands: [led], payouts: 'sng-50-30-20' });
  const turn = plansOf(hand, optionsOf(SNG)).find(({ street }) => street === 'turn');
  assert.deepEqual([turn.status, turn.path.length, turn.chipsBb], ['pending', 1, 600]);
  assert.deepEqual(turn.prize.spec.utility.stacks, [100, 100, 100, 95.7, 99.5, 95.7]);
});

test('what a postflop decision depends on has the prizes and the stacks of who has folded', async () => {
  const turnOf = async (options, shares) => plansOf((await played({ hands: [SRP], ...options }))[0], optionsOf(shares)).find(({ street }) => street === 'turn');
  // The very same spot in chips, with the stacks of two who folded the other way round.
  const [one, other] = [await turnOf({ stacks: { p3: 4000, p4: 6000 }, payouts: 'sng-50-30-20' }, SNG), await turnOf({ stacks: { p3: 6000, p4: 4000 }, payouts: 'sng-50-30-20' }, SNG)];
  assert.deepEqual([other.spec, other.prizes, other.chipsBb], [one.spec, one.prizes, one.chipsBb]);
  assert.notDeepEqual(other.prize.spec.utility.stacks, one.prize.spec.utility.stacks);
  assert.notEqual(other.input, one.input);
  // Three left, and only the first place is worth more: no second spot, and another share of the pool.
  const three = { aiCount: 2, hands: [{ ...SRP, script: { ...SRP.script, preflop: { BTN: [['raise', 125]], SB: [['fold']], BB: [['call']] } } }] };
  const [whole, linear] = [await turnOf(three, [10000]), await turnOf({ ...three, payouts: { presetId: 'custom', shares: [6000, 2000, 2000] } }, [6000, 2000, 2000])];
  assert.deepEqual([whole.prize, linear.prize, linear.prizes.basis, linear.spec], [null, null, 'linear', whole.spec]);
  assert.notEqual(linear.input, whole.input);
});

test('three left of nine that are paid: the spot is for what they still play for', async () => {
  const hand = { ...SRP, script: { ...SRP.script, preflop: { BTN: [['raise', 125]], SB: [['fold']], BB: [['call']] } } };
  const [played3] = await played({ aiCount: 2, hands: [hand], payouts: 'sng-50-30-20' });
  const turn = plansOf(played3, optionsOf(SNG)).find(({ street }) => street === 'turn');
  assert.deepEqual([turn.prize.spec.utility.payouts, turn.prize.spec.utility.contested, turn.prize.spec.utility.stacks.length], [[3000, 1000], 4000, 3]);
  assert.deepEqual(turn.prizes, { basis: 'icm', contested: 4000, rest: [3000, 1000] });
});

test('a seat that has folded with next to nothing makes no spot for the prizes, and one in chips', async () => {
  // Blinds of 500 and 1,000: ten chips are a hundredth of a big blind, the least a seat of the model has.
  const hand = { ...SRP, script: { preflop: { BTN: [['raise', 2500]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['check']] } } };
  const reasonOf = async (chips, payouts) => {
    const [one] = await played({ aiCount: 3, startStack: 100_000, blinds0: [500, 1000], stacks: { p3: chips }, hands: [hand], payouts });
    assert.equal(one.replay.startStacks.p3, chips);
    assert.ok(!['BTN', 'SB', 'BB'].includes(one.replay.positions.p3));
    const plan = plansOf(one, optionsOf(payouts ? SNG : [10000])).find(({ street }) => street === 'turn');
    return [plan.status, plan.reason, plan.prizes?.basis ?? null];
  };
  assert.deepEqual(await reasonOf(9, 'sng-50-30-20'), ['excluded', 'payouts', null]);
  assert.deepEqual(await reasonOf(10, 'sng-50-30-20'), ['pending', null, 'icm']);
  assert.deepEqual(await reasonOf(9, null), ['pending', null, 'winner-take-all']);
});

test('no other seat\'s cards, and nothing of how a hand ended, changes a plan for the prizes', async () => {
  const [hand] = await played({ hands: [SRP], payouts: 'sng-50-30-20', ante: 100 });
  const options = optionsOf(SNG, 100);
  const before = plansOf(hand, options);
  const other = structuredClone(hand);
  for (const pid of Object.keys(other.replay.holes)) if (pid !== 'user') other.replay.holes[pid] = ['2c', '3c'];
  for (const key of ['showdown', 'pots', 'endStacks', 'returned', 'winners', 'result', 'reveals', 'uncalled', 'allIn', 'folded']) {
    if (Object.hasOwn(other.replay, key)) other.replay[key] = Array.isArray(other.replay[key]) ? [] : {};
  }
  assert.deepEqual(plansOf(other, options), before);
  const input = handInput(hand.replay, hand.decisions);
  assert.deepEqual(input.antes, hand.replay.antes);
  // (Of an ante's row too only what is named is copied.)
  assert.deepEqual(handInput({ ...hand.replay, antes: hand.replay.antes.map((row) => ({ ...row, hole: ['As', 'Ad'] })) }, []).antes, hand.replay.antes);
  assert.deepEqual(Object.keys(input).sort(), ['actions', 'antes', 'blinds', 'board', 'button', 'handNo', 'holes', 'paidPlaces', 'positions', 'posts', 'rulesVersion', 'startStacks']);
  // An ante that is not what was in the pot leaves nothing to read.
  other.replay.antes[0].amount -= 1;
  assert.ok(plansOf(other, options).every(({ reason }) => reason === 'unreadable'));
});

test('nine seats of a final table are planned for the nine prizes, before the flop and after it', async () => {
  const stacks = { UTG: 900, 'UTG+1': 1100, 'UTG+2': 1300, 'UTG+3': 700, 'UTG+4': 800, CO: 1000, BTN: 1200, SB: 1400, BB: 1600 };
  const plan = pushPlan({ stacks, hero: 'UTG', script: { UTG: ALL }, shares: FT, ante: 100 });
  assert.deepEqual([plan.status, plan.reason, plan.prizes.contested, plan.prize?.request.payouts.length], ['pending', null, 6670, 8]);
  assert.equal(validatePushFoldRequest(plan.prize.request).seats, 9);
});
