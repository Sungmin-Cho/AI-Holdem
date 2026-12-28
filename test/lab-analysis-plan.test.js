// What the tournament analysis takes from a played hand and what it makes of each host decision (#545 PR-A;
// training/solver/analysis-plan.js). Every hand is played by the engine and read back through the replay library.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { createReplayLibrary } from '../tools/replay-library.js';
import { analysisOutcome } from '../server/drill-public/lab-format.js';
import { ANALYSIS_REASONS, leaksOf, rowOf, rowOk, totalsOf } from '../training/solver/analysis-record.js';
import { REFUSALS, handInput, planDecision, stackCents } from '../training/solver/analysis-plan.js';
import { INELIGIBLE } from '../training/solver/from-replay.js';
import { FOLD } from './helpers/lab-analysis-game.mjs';
import { pushedRow } from './helpers/lab-analysis-rows.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

const chartOf = (key) => { if (!parsePreflopKeyV3(key)) return null; const chart = chartForKey(key); return { raise: chart.raise, call: chart.call }; };
const TABLES = { pair: 'a'.repeat(64), triple: 'b'.repeat(64), built: true };
const WTA = { shares: [10000], antePercent: null };
const OPTIONS = { chartOf, tables: TABLES, terms: WTA };
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const SRP = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };

async function played(options) {
  const { storeDir, gameId } = await playScriptedHands(createOwnedTempDir('lab-analysis-plan'), options);
  return (await createReplayLibrary(storeDir).readReportGame(gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } })).hands;
}
const inputOf = ({ replay, decisions }) => handInput(replay, decisions);
const placesOf = (hand) => hand.actions.flatMap((action, at) => (action.playerId === 'user' ? [at] : []));
const plansOf = (hand, options = OPTIONS) => { const input = inputOf(hand); return placesOf(input).map((at) => planDecision(input, at, options)); };
const planOf = (hand, street, options = OPTIONS) => plansOf(hand, options).find((plan) => plan.street === street);

// ---- the input boundary ------------------------------------------------------------------------------------------

test('a hand input holds the host\'s cards and what was public, and nothing of how it ended', async () => {
  const [hand] = await played({ hands: [SRP] });
  // The record does hold what must not be read: every seat's cards, shown ones among them, and the result.
  const others = Object.entries(hand.replay.holes).filter(([pid, cards]) => pid !== 'user' && Array.isArray(cards));
  assert.ok(others.length >= 1, 'the fixture shows other cards');
  assert.deepEqual(Object.keys(inputOf(hand)).sort(),
    ['actions', 'blinds', 'board', 'button', 'handNo', 'holes', 'paidPlaces', 'positions', 'posts', 'rulesVersion', 'startStacks']);
  assert.deepEqual(inputOf(hand).holes, { user: ['As', 'Kd'] });
  // What a player says of an action may name the cards they hold: an opponent's reason is kept in the replay of a shown
  // hand, and so is the host's own note. Neither is in the input, nor in anything made of it.
  const [pid, cards] = others[0];
  const spoken = structuredClone(hand);
  for (const action of spoken.replay.actions) {
    if (action.playerId === pid) { action.reasonKind = 'model'; action.reason = `SPOKEN: my hand is ${cards.join(' ')}`; }
    if (action.playerId === 'user') action.note = 'SPOKEN: I think it is a bluff';
  }
  const input = inputOf(spoken);
  assert.deepEqual(input, inputOf(hand));
  assert.equal(JSON.stringify([input, plansOf(spoken)]).includes('SPOKEN'), false);
  const text = JSON.stringify({ ...input, board: [], actions: input.actions.map((action) => ({ ...action, board: [] })) });
  for (const [, theirs] of others) for (const card of theirs) assert.equal(text.includes(card), false, `${card} is another seat's`);
});

test('other seats\' cards, the showdown, the result and everything after a decision change no plan of it', async () => {
  const [hand] = await played({ hands: [SRP] });
  const before = plansOf(hand);
  assert.ok(before.some((plan) => plan.status === 'pending'), 'some decision is analysed');
  const other = structuredClone(hand);
  for (const pid of Object.keys(other.replay.holes)) if (pid !== 'user') other.replay.holes[pid] = ['2c', '3c'];
  for (const key of ['showdown', 'pots', 'endStacks', 'returned', 'winners', 'result', 'reveals', 'uncalled', 'allIn', 'folded']) {
    if (Object.hasOwn(other.replay, key)) other.replay[key] = Array.isArray(other.replay[key]) ? [] : {};
  }
  assert.deepEqual(plansOf(other), before);
  // The turn's plan with the river (its card and its actions) taken away or changed.
  const at = placesOf(hand.replay).find((k) => hand.replay.actions[k].street === 'turn');
  const cut = structuredClone(hand);
  cut.replay.board = [...cut.replay.board.slice(0, 4), '3d'];
  cut.replay.actions = cut.replay.actions.slice(0, at + 1);
  assert.deepEqual(planDecision(inputOf(cut), at, OPTIONS), planDecision(inputOf(hand), at, OPTIONS));
});

test('a board an action names that is not the hand\'s is not taken, whoever\'s cards it names, and the decisions it reaches cannot be read', async () => {
  const [hand] = await played({ hands: [SRP] });
  const [, theirs] = Object.entries(hand.replay.holes).find(([pid, cards]) => pid !== 'user' && Array.isArray(cards));
  const [, , turn, river] = placesOf(hand.replay);
  const at = hand.replay.actions.findIndex((action, k) => k > turn && action.street === 'river');
  assert.ok(at > turn && at <= river);
  const other = structuredClone(hand);
  other.replay.actions[at].board[4] = theirs[0];
  const input = inputOf(other);
  assert.equal(JSON.stringify(input).includes(theirs[0]), false, `${theirs[0]} is another seat's`);
  assert.deepEqual(plansOf(other).map((plan) => plan.reason), [...plansOf(hand).slice(0, 3).map((plan) => plan.reason), 'unreadable']);
  assert.deepEqual(plansOf(other).slice(0, 3), plansOf(hand).slice(0, 3));
});

// ---- the closed list -----------------------------------------------------------------------------------------------

test('a plan is an exclusion with a reason of the closed list, or a decision to solve', async () => {
  assert.deepEqual([...ANALYSIS_REASONS], ['legacy-record', 'unreadable', 'forced', 'multiway', 'stack-range', 'ante', 'no-preflop-range',
    'line-not-in-tree', 'action-not-in-tree', 'hand-outside-range', 'payouts', 'table-missing', 'rarely-played']);
  const [hand] = await played({ hands: [SRP] });
  assert.deepEqual(plansOf(hand).map((plan) => [plan.street, plan.status, plan.reason, plan.kind]),
    [['preflop', 'excluded', 'stack-range', null], ['flop', 'pending', null, 'postflop'], ['turn', 'pending', null, 'postflop'], ['river', 'pending', null, 'postflop']]);
  const turn = planOf(hand, 'turn');
  assert.equal(turn.tree, 'standard');
  assert.equal(planOf(hand, 'flop').tree, 'light');
  assert.deepEqual(turn.shown, { position: 'BTN', seats: 6, potBb: 9.1, toCallBb: 0, depthBb: 95.7, hole: ['As', 'Kd'], board: BOARD.slice(0, 4),
    action: 'raise', toBb: 6.66, potType: 'srp', projected: [], paid: 1, anteBb: null });
  assert.deepEqual(turn.prizes, { basis: 'winner-take-all', contested: 10000, rest: [10000] });
  assert.deepEqual([turn.prize, turn.chipsBb], [null, 600]);
});

test('every refusal of from-replay has a reason of its own in the closed list, and an unknown one is not guessed', async () => {
  // (`evidence` is a broken record or a sound one that no spot can be made of: told apart below. `ante` is not said to who asks for
  // hands with one, as the analysis does.)
  assert.deepEqual(Object.keys(REFUSALS).sort(), [...INELIGIBLE].filter((reason) => !['street', 'evidence', 'ante'].includes(reason)).sort());
  for (const reason of Object.values(REFUSALS)) assert.ok(ANALYSIS_REASONS.includes(reason), reason);
});

test('a pot three players see is multiway, and one nobody raised has no preflop range, on every street', async () => {
  const checked = { flop: { SB: [['check']], BB: [['check']], BTN: [['check']] }, turn: { SB: [['check']], BB: [['check']], BTN: [['check']] }, river: { SB: [['check']], BB: [['check']], BTN: [['check']] } };
  const reasons = async (options) => plansOf((await played({ aiCount: 2, hands: [{ holes: { user: ['As', 'Kd'] }, board: BOARD, ...options }] }))[0]).map((plan) => `${plan.street} ${plan.reason}`);
  assert.deepEqual(await reasons({ hero: 'BTN', script: { ...checked, preflop: { BTN: [['raise', 250]], SB: [['call']], BB: [['call']] } } }),
    ['preflop stack-range', 'flop multiway', 'turn multiway', 'river multiway']);
  assert.deepEqual(await reasons({ hero: 'BB', script: { ...checked, preflop: { BTN: [['fold']], SB: [['call']], BB: [['check']] } } }),
    ['preflop stack-range', 'flop no-preflop-range', 'turn no-preflop-range', 'river no-preflop-range']);
});

test('what a decision was played for is told as it was, a chip to call too', async () => {
  const checked = { BB: [['check']], BTN: [['check']] };
  const [hand] = await played({ aiCount: 2, startStack: 40_000, blinds0: [200, 400], hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 1000]], SB: [['fold']], BB: [['call']] }, flop: checked, turn: checked, river: { BB: [['check'], ['raise', 39_000]], BTN: [['raise', 38_999], ['call']] } } }] });
  const [bet, call] = plansOf(hand).filter((plan) => plan.street === 'river');
  assert.deepEqual([bet.shown.toBb, bet.shown.toCallBb, call.shown.toBb, call.shown.toCallBb, call.shown.potBb], [38_999 / 400, 0, null, 1 / 400, (2200 + 38_999 + 39_000) / 400]);
});

test('two sizes a chip apart that round to one are no line of the tree\'s, however large the blinds', async () => {
  // (Two chips fewer at the first of these, and the same bet is another size than the stack: a line like any other.)
  for (const [bb, stack, open, apart = false] of [[15_000, 1_500_002, 37_500], [15_000, 1_500_000, 37_500, true], [16_000, 1_600_002, 40_000], [20_000, 2_000_000, 50_000]]) {
    const left = stack - open;
    const turn = async (bet, answer) => (await played({ aiCount: 2, startStack: stack, blinds0: [bb / 2, bb], hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
      script: { preflop: { BTN: [['raise', open]], SB: [['fold']], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] },
        turn: bet === null ? { BB: [['check'], ['fold']], BTN: [['raise', answer]] } : { BB: [['raise', bet]], BTN: [[answer]] }, river: { BB: [['check']], BTN: [['check']] } } }] }))[0];
    for (const answer of ['fold', 'call']) {
      assert.equal(planOf(await turn(left - 1, answer), 'turn').reason, apart ? null : 'line-not-in-tree', `${bb} ${answer}`);
      assert.equal(planOf(await turn(left - 10, answer), 'turn').status, 'pending');
    }
    assert.equal(planOf(await turn(null, left - 1), 'turn').reason, apart ? null : 'action-not-in-tree');
    assert.equal(planOf(await turn(null, left), 'turn').status, 'pending');
  }
});

test('a chart that cannot be read is no reason of the hand\'s: nothing is planned', async () => {
  const [hand] = await played({ hands: [SRP] });
  const input = inputOf(hand);
  const [, flop, turn, river] = placesOf(input);
  let reads = 0;
  let bad = 1;
  const failing = (key) => { reads += 1; if (reads === bad) throw Object.assign(new Error('disk'), { code: 'EIO' }); return chartOf(key); };
  for (const nth of [1, 2]) for (const at of [flop, turn, river]) {
    reads = 0;
    bad = nth;
    assert.throws(() => planDecision(input, at, { ...OPTIONS, chartOf: failing }), { code: 'EIO' });
    assert.equal(planDecision(input, at, { ...OPTIONS, chartOf: failing }).status, 'pending', 'and is once it can be read');
  }
  assert.equal(planDecision(input, turn, { ...OPTIONS, chartOf: () => null }).reason, 'no-preflop-range');
});

test('an old record, and one that disagrees with the game\'s own terms, is told before anything else is read', async () => {
  const [hand] = await played({ hands: [SRP] });
  const legacy = structuredClone(hand); delete legacy.replay.rulesVersion;
  assert.deepEqual(plansOf(legacy).map((plan) => plan.reason), Array(4).fill('legacy-record'));
  const unknown = structuredClone(hand); unknown.replay.rulesVersion = 9;
  assert.deepEqual(plansOf(unknown).map((plan) => plan.reason), Array(4).fill('unreadable'));
  const paid = structuredClone(hand); for (const snapshot of paid.decisions) snapshot.paidPlaces = 3;
  assert.deepEqual(plansOf(paid).map((plan) => plan.reason), Array(4).fill('unreadable'), 'the snapshots say three places and the game one');
  assert.deepEqual(plansOf(hand, { ...OPTIONS, terms: { ...WTA, shares: [5000, 3000, 2000] } }).map((plan) => plan.reason), Array(4).fill('unreadable'), 'and the other way round');
  assert.deepEqual(plansOf(hand, { ...OPTIONS, terms: { ...WTA, antePercent: 100 } }).map((plan) => plan.reason), Array(4).fill('unreadable'), 'a hand without the ante the game has');
  // Without the host's own snapshot of a decision nobody can say whether the game paid several places.
  const blind = structuredClone(hand); blind.decisions = [];
  assert.deepEqual(plansOf(blind).map((plan) => plan.reason), Array(4).fill('unreadable'));
  const broken = structuredClone(hand); broken.replay.actions[0].potTotal += 1;
  assert.ok(plansOf(broken).filter((plan) => plan.street !== 'preflop').every((plan) => plan.reason === 'unreadable'));
});

test('the first reason that holds is the one that is told, and every host action is one decision', async () => {
  const [hand] = await played({ hands: [SRP] });
  const change = (edit) => { const other = structuredClone(hand); edit(other); return plansOf(other).map((plan) => plan.reason); };
  const paid = (other) => { for (const snapshot of other.decisions) snapshot.paidPlaces = 2; };
  const force = (other) => { other.replay.actions[0].forced = true; };
  assert.deepEqual(change((other) => { delete other.replay.rulesVersion; other.decisions = []; paid(other); }), Array(4).fill('legacy-record'));
  assert.deepEqual(change((other) => { paid(other); force(other); }), Array(4).fill('unreadable'));
  assert.deepEqual(change(force), Array(4).fill('forced'));
  assert.deepEqual(change((other) => { force(other); paid(other); other.replay.startStacks.user += 1; }), Array(4).fill('unreadable'));
  // Two snapshots of one decision are no snapshot of it; one that is not available is none; one that names no places pays one.
  assert.equal(change((other) => { other.decisions.push(structuredClone(other.decisions[1])); })[1], 'unreadable');
  assert.equal(change((other) => { other.decisions[1].processStatus = 'missing'; })[1], 'unreadable');
  for (const at of [0, 4]) {
    assert.equal(change((other) => { other.decisions.splice(at, 0, { ...structuredClone(other.decisions[1]), processStatus: 'unavailable' }); })[1], 'unreadable', 'two, one of them unreadable');
  }
  assert.equal(change((other) => { for (const snapshot of other.decisions) delete snapshot.paidPlaces; })[1], null);
  // A record without decision ids, or with one id twice: as many decisions as there are actions, none of them guessed.
  assert.deepEqual(change((other) => { delete other.replay.rulesVersion; for (const action of other.replay.actions) delete action.decisionId; }), Array(4).fill('legacy-record'));
  const [, , turn, river] = placesOf(hand.replay);
  assert.deepEqual(change((other) => { other.replay.actions[river].decisionId = other.replay.actions[turn].decisionId; }).slice(2), ['unreadable', 'unreadable']);
  // Another seat's row that carries one of them takes nothing from the decision before it; one that comes after it reads a line with
  // a name that is not the engine's.
  const others = hand.replay.actions.findIndex((action, at) => at > turn && action.playerId !== 'user');
  assert.ok(others > turn);
  assert.deepEqual(change((other) => { other.replay.actions[others].decisionId = other.replay.actions[turn].decisionId; }).slice(2), [null, 'unreadable']);
});

test('whatever a record leaves out or says twice, each host action has a row, and one that can be written', async () => {
  const [srp] = await played({ hands: [SRP] });
  const look = (what, hand) => {
    const input = inputOf(hand);
    return placesOf(input).map((at) => {
      const row = rowOf(1, at, input.actions[at].decisionId, planDecision(input, at, OPTIONS));
      assert.ok(rowOk(row), `${what}: ${JSON.stringify(row)}`);
      return row;
    });
  };
  for (const hand of [srp, await pushed(FOLD)]) {
    const change = (what, edit) => { const other = structuredClone(hand); edit(other.replay); return look(what, other); };
    const sound = look('as it is', hand);
    for (const at of hand.replay.actions.keys()) {
      for (const key of Object.keys(hand.replay.actions[at])) if (key !== 'playerId' && key !== 'action') change(`action ${at} without ${key}`, (replay) => { delete replay.actions[at][key]; });
    }
    // An action the library lets through without its street: its own decision is one of a street nobody knows.
    for (const [version, reason] of [[2, 'unreadable'], [undefined, 'legacy-record']]) {
      const at = placesOf(hand.replay)[0];
      const [row] = change('no street', (replay) => { delete replay.actions[at].street; if (version === undefined) delete replay.rulesVersion; });
      assert.deepEqual([row.street, row.status, row.reason, row.kind], [null, 'excluded', reason, null]);
    }
    // A seat that is not in the hand any more may still have its label: the hand's seats are those with a stack.
    for (const label of ['BB', 'SB', 'UTG']) assert.deepEqual(change(`a seat that is out is ${label}`, (replay) => { replay.positions.gone = label; }), sound);
    for (const cards of [['As', 'As'], ['Xx', 'As'], ['As'], []]) {
      for (const row of change(`the host holds ${cards}`, (replay) => { replay.holes.user = cards; })) assert.deepEqual([row.status, row.reason], ['excluded', 'unreadable']);
    }
  }
});

test('how deep a decision was is not rounded: a chip over ten big blinds is not ten', async () => {
  // (Blinds of 200 and 400: the small blind has put 200 of its stack in.)
  for (const [stack, band] of [[4199, '0-10'], [4200, '0-10'], [4201, '10-15']]) {
    const hand = await pushed({ ...FOLD, stacks: { 'BTN/SB': stack, BB: 4599 }, blinds0: [200, 400] });
    const [plan] = plansOf(hand);
    assert.equal(plan.status, 'pending');
    assert.equal(plan.shown.depthBb, (stack - 200) / 400);
    assert.deepEqual(leaksOf([{ ...pushedRow({ loss: 0.8 }), shown: plan.shown }]).depth.map((cell) => [cell.name, cell.lossBb.chip]), [[band, 0.8]], `${stack}`);
  }
});

test('a hand with an ante is told as one, from the engine\'s own record', async () => {
  const { applyAction, createGame, legalFor, startHand } = await import('../engine/hand.js');
  const { newDeck } = await import('../engine/cards.js');
  const { replayRecord } = await import('../shared/hand-replay.js');
  let state = startHand(createGame({ aiCount: 2, mode: 'tournament', levelEvery: 1000, startStack: 1000, button: 0, ante: { format: 'bb', bbPercent: 100 } }), { deck: newDeck() }).state;
  while (!legalFor(state).handOver) { const legal = legalFor(state); state = applyAction(state, legal.toAct, legal.canCheck ? 'check' : 'call').state; }
  const replay = replayRecord(state.lastHand, { reveal: 'all' });
  assert.equal(replay.rulesVersion, 3);
  const decisions = replay.actions.filter((action) => action.playerId === 'user').map(({ decisionId }) => ({ decisionId, processStatus: 'available' }));
  const told = (antePercent) => plansOf({ replay, decisions }, { ...OPTIONS, terms: { ...WTA, antePercent } });
  assert.ok(told(100).length >= 1);
  assert.ok(told(100).every((plan) => plan.reason !== 'unreadable' && plan.reason !== 'ante' && plan.shown.anteBb === 1));
  assert.ok(told(null).every((plan) => plan.reason === 'unreadable' && plan.input === null), 'in a game that was set to have none');
});

test('a street that starts with next to nothing behind is no broken record', async () => {
  // Heads-up in the pot, 200 deep hundredths: everything but one chip goes in on the flop.
  const [hand] = await played({ aiCount: 2, startStack: 20000, blinds0: [100, 200], hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 500]], BB: [['call']] }, flop: { BB: [['raise', 19499]], BTN: [['call']] }, turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  assert.equal(planOf(hand, 'turn').reason, 'stack-range');
  assert.equal(planOf(hand, 'river').reason, 'stack-range');
  // Outside the chart too (two players, two blinds deep): the stacks are asked first, as from-replay.js does.
  const [short] = await played({ aiCount: 1, startStack: 401, blinds0: [100, 200], hands: [{ hero: 'BTN/SB', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { 'BTN/SB': [['raise', 400]], BB: [['call']] }, flop: { BB: [['raise', 1]], 'BTN/SB': [['call']] } } }] });
  assert.equal(planOf(short, 'flop').reason, 'stack-range');
  // A broken one is still called broken, whatever its stacks: a card twice.
  const twice = structuredClone(short); twice.replay.board[1] = twice.replay.board[0]; for (const action of twice.replay.actions) if (action.street === 'flop') action.board[1] = action.board[0];
  assert.equal(planOf(twice, 'flop').reason, 'unreadable');
});

test('a bet that is all but one chip is no other action once it is rounded: the line is not one of the tree\'s', async () => {
  const deep = (bet, answer = [['raise', 9_750_000]], after = [['call']]) => played({ aiCount: 2, startStack: 10_000_000, blinds0: [50_000, 100_000], hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 250_000]], SB: [['fold']], BB: [['call']] }, flop: { BB: [['raise', bet], ...after], BTN: answer } } }] });
  assert.equal(planOf((await deep(9_749_999))[0], 'flop').reason, 'line-not-in-tree');
  assert.equal(planOf((await deep(9_749_990))[0], 'flop').status, 'pending');
  // However the host answers it, and from the host too: the solved game would have an all-in there.
  assert.equal(planOf((await deep(9_749_999, [['fold']], []))[0], 'flop').reason, 'line-not-in-tree');
  assert.equal(planOf((await deep(9_749_990, [['fold']], []))[0], 'flop').status, 'pending');
  const own = async (bet) => (await played({ aiCount: 2, startStack: 10_000_000, blinds0: [50_000, 100_000], hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 250_000]], SB: [['fold']], BB: [['call']] }, flop: { BB: [['check'], ['fold']], BTN: [['raise', bet]] } } }] }))[0];
  assert.equal(planOf(await own(9_749_999), 'flop').reason, 'action-not-in-tree');
  for (const bet of [9_749_990, 9_750_000]) assert.equal(planOf(await own(bet), 'flop').status, 'pending');
});

test('a flop whose tree is too large is told as that, the hand in the range or not', async () => {
  // Four small bets in a pot three-bet at 60 BB: the last decision's tree is over the lab's limit, the one before it is not.
  const flop = async (hole) => (await played({ aiCount: 2, startStack: 6000, blinds0: [50, 100], hands: [{ hero: 'BTN', holes: { user: hole }, board: ['3d', '3c', '4s', '7h', 'Js'],
    script: { preflop: { BTN: [['raise', 250], ['call']], SB: [['fold']], BB: [['raise', 1400]] }, flop: { BB: [['raise', 100], ['raise', 300], ['fold']], BTN: [['raise', 200], ['raise', 400]] } } }] }))[0];
  const told = (plan) => [plan.status, plan.reason, plan.cause];
  const seen = {};
  for (const [name, hole] of [['outside', ['2d', '3h']], ['inside', ['Ad', 'Qd']]]) {
    const hand = await flop(hole);
    const input = inputOf(hand);
    const plans = placesOf(input).map((at) => [at, planDecision(input, at, OPTIONS)]).filter(([, plan]) => plan.street === 'flop');
    seen[name] = plans.map(([, plan]) => told(plan));
    if (name !== 'outside') continue;
    const totals = totalsOf(plans.map(([at, plan]) => rowOf(1, at, input.actions[at].decisionId, plan)));
    assert.equal(totals.notSolved, 1);
    assert.deepEqual(totals.excluded, Object.fromEntries(ANALYSIS_REASONS.map((reason) => [reason, reason === 'hand-outside-range' ? 1 : 0])));
  }
  assert.deepEqual(seen, { outside: [['excluded', 'hand-outside-range', null], ['not-solved', null, 'too-large']], inside: [['pending', null, null], ['not-solved', null, 'too-large']] });
});

// ---- before the flop ---------------------------------------------------------------------------------------------------

const ALL = 1e9;
async function pushed({ stacks, hero, script, seats = Object.keys(stacks).length, blinds0 = [50, 100] }) {
  // `script` is by position; ALL is the player's whole stack (the engine's own largest raise).
  const names = Object.keys(stacks);
  const { playPreflop } = await import('./helpers/lab-analysis-preflop.mjs');
  return playPreflop({ stacks, hero, script, seats, blinds0, names });
}
const pushPlan = async (options, given = OPTIONS) => plansOf(await pushed(options), given)[0];
const verdict = (plan) => (plan.status === 'pending' ? `${plan.node} ${plan.enter} ${plan.action}` : plan.reason);

test('a preflop decision is a push/fold node only when the chips at stake are the solved game\'s', async () => {
  const three = (BTN, SB, BB) => ({ BTN, SB, BB });
  const cases = [
    // [what, stacks, hero, script, verdict]
    ['the first to act goes in', three(1000, 1500, 2000), 'BTN', { BTN: ALL }, '0: allin 1'],
    ['the first to act folds', three(1000, 1500, 2000), 'BTN', { BTN: 'fold' }, '0: allin 0'],
    ['the last one calls an all-in with more', three(1000, 1500, 2000), 'BB', { BTN: ALL, SB: 'fold', BB: 'call' }, '2:10 call 1'],
    ['a call of an all-in with somebody behind', three(500, 1500, 1000), 'SB', { BTN: ALL, SB: 'call' }, 'action-not-in-tree'],
    ['such a call before the host', three(500, 1500, 1000), 'BB', { BTN: ALL, SB: 'call', BB: 'fold' }, 'line-not-in-tree'],
    ['a call with chips behind that nobody left can raise', three(500, 1000, 500), 'SB', { BTN: ALL, SB: 'call' }, '1:1 call 1'],
    ['and before the host', three(500, 1000, 500), 'BB', { BTN: ALL, SB: 'call', BB: 'call' }, '2:11 call 1'],
    ['the same from a blind that put its chips in before, two like stacks around it', three(600, 900, 600), 'SB', { BTN: ALL, SB: 'call' }, '1:1 call 1'],
    ['one that somebody left can raise by a chip', three(500, 1000, 501), 'SB', { BTN: ALL, SB: 'call' }, 'action-not-in-tree'],
    ['a second, larger all-in before the host (a side pot)', three(500, 1500, 1000), 'BB', { BTN: ALL, SB: ALL, BB: 'call' }, 'line-not-in-tree'],
    ['such a side pot of one blind, which the big blind makes by what it has with its blind', three(500, 1300, 600), 'BB', { BTN: ALL, SB: ALL, BB: 'fold' }, 'line-not-in-tree'],
    ['the host\'s own larger all-in with a deeper player behind', three(500, 1500, 1000), 'SB', { BTN: ALL, SB: ALL }, 'action-not-in-tree'],
    ['a larger all-in nobody left can match: what is over comes back', three(1000, 2000, 700), 'SB', { BTN: ALL, SB: ALL }, '1:1 call 1'],
    ['and before the host', three(1000, 2000, 700), 'BB', { BTN: ALL, SB: ALL, BB: 'call' }, '2:11 call 1'],
    ['a short all-in call', three(1000, 700, 2000), 'SB', { BTN: ALL, SB: 'call' }, '1:1 call 1'],
    ['a raise that is no all-in', three(1000, 1500, 2000), 'BTN', { BTN: 250 }, 'action-not-in-tree'],
    ['a limp before the host', three(1000, 1500, 2000), 'BB', { BTN: 'call', SB: 'fold', BB: 'check' }, 'line-not-in-tree'],
    ['one stack under five blinds', three(499, 1500, 2000), 'BTN', { BTN: ALL }, 'stack-range'],
    ['one over twenty-five', three(1000, 1500, 2501), 'BTN', { BTN: ALL }, 'stack-range'],
    ['the bounds themselves', three(500, 1500, 2500), 'BTN', { BTN: ALL }, '0: allin 1'],
  ];
  for (const [what, stacks, hero, script, expected] of cases) assert.equal(verdict(await pushPlan({ stacks, hero, script })), expected, what);
  // What a seat put at stake is what those left at that moment could match: a fold that came later does not make it less.
  assert.equal(verdict(await pushPlan({ stacks: { UTG: 500, BTN: 1500, SB: 1000, BB: 500 }, hero: 'BB', script: { UTG: ALL, BTN: ALL, SB: 'fold', BB: 'call' } })), 'line-not-in-tree');
  // More chips than the solver would take as they are (2 ** 40 together), with blinds that divide nothing.
  for (const [stacks, blinds0] of [[[600_000_000_000, 600_000_000_000], [30_000_000_000, 60_000_000_000]], [[2 ** 40 - 1, 2 ** 40 + 1], [50_000_000_001, 100_000_000_002]]]) {
    assert.equal(verdict(await pushPlan({ stacks: { 'BTN/SB': stacks[0], BB: stacks[1] }, hero: 'BB', script: { 'BTN/SB': ALL * 1e6, BB: 'call' }, blinds0 })), '1:1 call 1');
  }
  // Heads-up the small blind is the button.
  assert.equal(verdict(await pushPlan({ stacks: { 'BTN/SB': 1000, BB: 1500 }, hero: 'BB', script: { 'BTN/SB': ALL, BB: 'call' } })), '1:1 call 1');
  // A small blind that is not half the big one is another game.
  assert.equal(verdict(await pushPlan({ stacks: three(1000, 1500, 2000), hero: 'BTN', script: { BTN: ALL }, blinds0: [40, 100] })), 'line-not-in-tree');
  // (The host was the first to act: the page says no more than that something of the line or the blinds is not in the game.)
  const first = await pushPlan({ stacks: { 'BTN/SB': 1000, BB: 1000 }, hero: 'BTN/SB', script: { 'BTN/SB': ALL, BB: 'fold' }, blinds0: [40, 100] });
  assert.match(analysisOutcome(rowOf(1, 0, 'd', first)), /블라인드/);
});

test('three all-ins before the host are more than the solved game has, table or not', async () => {
  const four = { stacks: { UTG: 1000, BTN: 1000, SB: 1000, BB: 1000 }, hero: 'BB', script: { UTG: ALL, BTN: 'call', SB: 'call', BB: 'call' } };
  for (const built of [true, false]) assert.equal(verdict(await pushPlan(four, { ...OPTIONS, tables: { ...TABLES, built } })), 'line-not-in-tree');
  const two = { ...four, script: { UTG: ALL, BTN: 'fold', SB: 'call', BB: 'call' } };
  assert.equal(verdict(await pushPlan(two)), '3:101 call 1');
  // Without the table it is not solved here, and is the very decision that is solved where the table is.
  const [here, there] = [await pushPlan(two, { ...OPTIONS, tables: { ...TABLES, built: false } }), await pushPlan(two)];
  assert.deepEqual([here.status, here.reason, here.kind, here.input], ['excluded', 'table-missing', 'pushfold', there.input]);
  // Heads-up no such table is read.
  const pair = { stacks: { 'BTN/SB': 1000, BB: 1500 }, hero: 'BTN/SB', script: { 'BTN/SB': ALL } };
  assert.equal((await pushPlan(pair, { ...OPTIONS, tables: { ...TABLES, built: false } })).status, 'pending');
});

test('a node that is planned is one of the solve\'s own', async () => {
  const { createPushFoldJob } = await import('../training/pushfold/pf-lab-job.js');
  const { readPushFoldTables } = await import('../tools/pushfold-tables.js');
  const plan = await pushPlan({ stacks: { 'BTN/SB': 1003, BB: 1507 }, hero: 'BB', script: { 'BTN/SB': ALL, BB: 'call' } });
  const job = createPushFoldJob(plan.request, { pair: readPushFoldTables().pair });
  while (job.progress().phase === 'running') job.advance({ budgetMs: 200 });
  assert.ok(job.result().nodes.some(({ key }) => key === plan.node));
});

test('stacks are rounded to a hundredth of a big blind, half of one up, whatever their size', async () => {
  assert.deepEqual([[1000, 100], [2001, 400], [2002, 400], [2003, 400], [2006, 400]].map(([chips, bb]) => stackCents(chips, bb)), [1000, 500, 501, 501, 502]);
  assert.equal(stackCents(360500000003605, 20000000000200), 1803);
  assert.equal(stackCents(2001999999401402, 399999999880400), 501);
  const plan = await pushPlan({ stacks: { 'BTN/SB': 2002, BB: 2003 }, hero: 'BTN/SB', script: { 'BTN/SB': ALL }, blinds0: [200, 400] });
  assert.deepEqual(plan.stacks, { played: [2002, 2003], bb: 400, solved: [501, 501], rounded: true, tied: true });
  assert.deepEqual(plan.request, { seats: 2, stacksBb: [5.01, 5.01], ante: false, payouts: null });
  // The stacks that were played are on record beside the solved ones, so they are part of what the row depends on.
  const other = await pushPlan({ stacks: { 'BTN/SB': 2003, BB: 2003 }, hero: 'BTN/SB', script: { 'BTN/SB': ALL }, blinds0: [200, 400] });
  assert.deepEqual([other.request, other.cls, other.input === plan.input], [plan.request, plan.cls, false]);
});
