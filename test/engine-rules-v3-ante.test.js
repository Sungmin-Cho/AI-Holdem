import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newDeck } from '../engine/cards.js';
import { anteForBlind, applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { spectatorView, viewFor } from '../engine/views.js';
import { mulberry32 } from './helpers/fixtures.js';
import { normalizeHand } from '../export/hand-normalizer.js';
import { validateCanonicalHand } from '../export/contracts.js';
import { replayRecord } from '../shared/hand-replay.js';
import { validatePrivateEngineState } from '../publish-contract.js';
import { buildReplaySteps } from '../server/public/replay-model.js';

// Issue 406: a big-blind ante (rules v3). Blinds are posted first, then the big blind
// pays the ante from what is left; the ante is dead money in the first pot.
const ANTE = { format: 'bb', bbPercent: 100 };

function deckWith(ordered) {
  const used = new Set(ordered);
  return [...ordered, ...newDeck().filter((card) => !used.has(card))];
}

// Four seats [user, p1, p2, p3]; button index 0 moves to p1 at startHand, so p2 posts
// the small blind, p3 the big blind and the ante, and the user acts first preflop.
function start4(stacks, { deck, ante = ANTE, ...rest } = {}) {
  const game = createGame({ aiCount: 3, button: 0, ...(ante ? { ante } : {}), ...rest });
  game.seats.forEach((seat, i) => { seat.stack = stacks[i]; });
  return startHand(game, deck ? { deck } : {});
}

const sum = (values) => values.reduce((a, b) => a + b, 0);
const potsOf = (record) => sum(record.pots.map((pot) => pot.amount));

test('the big blind posts its blind and then the ante, which counts in the pot but not in the bet', () => {
  const { state, events } = start4([5000, 5000, 5000, 5000]);
  assert.equal(state.hand.rulesVersion, 3);
  assert.deepEqual(state.hand.posts, [
    { playerId: 'p2', amount: 25, allIn: false },
    { playerId: 'p3', amount: 50, allIn: false },
  ]);
  assert.deepEqual(state.hand.antes, [{ playerId: 'p3', amount: 50, allIn: false }]);
  assert.equal(state.seats.find((seat) => seat.playerId === 'p3').stack, 4900);
  assert.deepEqual(state.hand.contribs, { p2: 25, p3: 50, user: 0, p1: 0 });
  const legal = legalFor(state);
  assert.equal(legal.toAct, 'user');
  assert.equal(legal.potTotal, 125);
  assert.equal(legal.callAmount, 50);
  assert.equal(legal.minRaiseTo, 100);
  assert.equal(state.hand.currentBet, 50);
  const posted = events.find((event) => event.type === 'blinds_posted');
  assert.deepEqual(posted.antes, [{ playerId: 'p3', amount: 50, allIn: false }]);
  assert.equal(viewFor(state, 'user').ante, 50);
  assert.equal(spectatorView(state).ante, 50);
  assert.equal(sum(viewFor(state, 'user').pots.map((pot) => pot.amount)), 125);
});

test('a walk returns the uncalled blind; the big blind wins the small blind and its own ante back', () => {
  let { state } = start4([5000, 5000, 5000, 5000]);
  for (const pid of ['user', 'p1', 'p2']) state = applyAction(state, pid, 'fold').state;
  const record = state.lastHand;
  assert.equal(record.rulesVersion, 3);
  assert.deepEqual(record.antes, [{ playerId: 'p3', amount: 50, allIn: false }]);
  assert.deepEqual(record.uncalledReturns, { p3: 25 });
  assert.deepEqual(record.pots.map((pot) => pot.amount), [100]);
  assert.equal(record.endStacks.p3 - record.startStacks.p3, 25);
  assert.equal(sum(Object.values(record.startStacks)), sum(Object.values(record.endStacks)));
});

test('a big blind that cannot cover its blind pays no ante; one that covers only part of the ante is all in', () => {
  const short = start4([5000, 5000, 5000, 30]).state;
  assert.deepEqual(short.hand.posts[1], { playerId: 'p3', amount: 30, allIn: true });
  assert.deepEqual(short.hand.antes, []);
  assert.equal(legalFor(short).potTotal, 55);

  const partial = start4([5000, 5000, 5000, 80]).state;
  assert.deepEqual(partial.hand.posts[1], { playerId: 'p3', amount: 50, allIn: false });
  assert.deepEqual(partial.hand.antes, [{ playerId: 'p3', amount: 30, allIn: true }]);
  assert.ok(partial.hand.allIn.includes('p3'));
  assert.equal(legalFor(partial).potTotal, 105);
  assert.equal(legalFor(partial).callAmount, 50);
});

test('an all-in big blind wins only the first pot, which holds the ante; the side pot is live chips only', () => {
  // Deal order from the small blind: p2, p3, user, p1 (two rounds), then the board.
  const holes = { p2: ['2c', '7d'], p3: ['Ac', 'Ad'], user: ['Kh', 'Qh'], p1: ['3s', '8d'] };
  const deck = deckWith([holes.p2[0], holes.p3[0], holes.user[0], holes.p1[0],
    holes.p2[1], holes.p3[1], holes.user[1], holes.p1[1], '9s', '4c', '2h', 'Jd', '5s']);
  let { state } = start4([5000, 5000, 5000, 100], { deck });
  assert.ok(state.hand.allIn.includes('p3'));
  state = applyAction(state, 'user', 'raise', 200).state;
  state = applyAction(state, 'p1', 'call').state;
  state = applyAction(state, 'p2', 'fold').state;
  while (state.hand) state = applyAction(state, legalFor(state).toAct, 'check').state;
  const record = state.lastHand;
  assert.deepEqual(record.pots.map((pot) => [pot.amount, [...pot.eligible].sort()]), [
    [225, ['p1', 'p3', 'user']],
    [300, ['p1', 'user']],
  ]);
  assert.equal(record.endStacks.p3, 225);
  assert.equal(potsOf(record), 25 + 50 + 200 + 200 + 50);
  // The browser replay rebuilds the same two pots, the ante in the first.
  const model = buildReplaySteps(replayRecord(record, { reveal: 'all' }));
  assert.equal(model.ok, true, `${model.reason} at ${model.at}`);
  assert.equal(model.steps.at(-1).stacks.p3, 225);
  assert.equal(sum(Object.values(record.startStacks)), sum(Object.values(record.endStacks)));
});

test('heads-up: the button posts the small blind and acts first; the other seat posts the blind and the ante', () => {
  const game = createGame({ aiCount: 1, button: 1, ante: ANTE });
  const { state } = startHand(game);
  assert.equal(state.seats[state.button].playerId, 'user');
  assert.deepEqual(state.hand.posts.map((row) => row.playerId), ['user', 'p1']);
  assert.deepEqual(state.hand.antes, [{ playerId: 'p1', amount: 50, allIn: false }]);
  assert.equal(legalFor(state).toAct, 'user');
  assert.equal(legalFor(state).potTotal, 125);
});

test('the ante follows the big blind of each level, rounded, never below one chip', () => {
  let state = createGame({ aiCount: 2, button: 0, levelEvery: 1, ante: ANTE });
  state = startHand(state).state;
  assert.equal(state.hand.antes[0].amount, 50);
  while (state.hand) state = applyAction(state, legalFor(state).toAct, legalFor(state).canCheck ? 'check' : 'fold').state;
  state = startHand(state).state;
  assert.equal(state.level, 1);
  assert.equal(state.hand.antes[0].amount, 100);
  assert.equal(viewFor(state, 'user').ante, 100);
  // An abort clears the open hand but keeps the raised level; the view shows the last
  // hand's blinds, and the ante goes with them.
  const aborted = { ...state, hand: null, phase: 'idle', gameOver: true, result: 'abort' };
  const view = viewFor(aborted, 'user');
  assert.deepEqual([aborted.level, view.blinds, view.ante], [1, [25, 50], 50]);

  const quarter = startHand(createGame({ aiCount: 2, button: 0, ante: { format: 'bb', bbPercent: 25 } })).state;
  assert.equal(quarter.hand.antes[0].amount, 13);                // 12.5 rounds up
  const tiny = startHand(createGame({ aiCount: 2, button: 0, blinds0: [1, 2], ante: { format: 'bb', bbPercent: 10 } })).state;
  assert.equal(tiny.hand.antes[0].amount, 1);
  // Exact integer rounding past 2^53 / 90: 300000000000005 * 0.9 = 270000000000004.5.
  assert.equal(anteForBlind(300000000000005, { format: 'bb', bbPercent: 90 }), 270000000000005);
  assert.equal(anteForBlind(30, { format: 'bb', bbPercent: 25 }), 8);
  assert.equal(anteForBlind(50, { format: 'bb', bbPercent: 10 }), 5);
  assert.equal(anteForBlind(2, { format: 'bb', bbPercent: 10 }), 1);
});

test('a game without an ante keeps rules v2 and adds no ante field anywhere', () => {
  const { state, events } = start4([5000, 5000, 5000, 5000], { ante: null });
  assert.equal(state.hand.rulesVersion, 2);
  assert.equal(Object.hasOwn(state.hand, 'antes'), false);
  assert.equal(Object.hasOwn(viewFor(state, 'user'), 'ante'), false);
  assert.equal(Object.hasOwn(events.find((event) => event.type === 'blinds_posted'), 'antes'), false);
  assert.equal(Object.hasOwn(state.config, 'ante'), false);
  let next = state;
  for (const pid of ['user', 'p1', 'p2']) next = applyAction(next, pid, 'fold').state;
  assert.equal(next.lastHand.rulesVersion, 2);
  assert.equal(Object.hasOwn(next.lastHand, 'antes'), false);
});

test('seeded play with antes conserves chips and keeps the dead ante in a pot every live player can win', () => {
  const rng = mulberry32(4060);
  let hands = 0;
  for (let round = 0; round < 40; round += 1) {
    const seats = 2 + (round % 8);
    let state = createGame({ aiCount: seats - 1, button: 0, levelEvery: 2, ante: { format: 'bb', bbPercent: [100, 50, 25][round % 3] } });
    for (const seat of state.seats) seat.stack = [40, 90, 150, 600, 2500, 8000][Math.floor(rng() * 6)];
    state.seats.find((seat) => seat.playerId === 'user').stack = 20_000;
    for (let n = 0; n < 25 && !state.gameOver; n += 1) {
      state = startHand(state, { rng }).state;
      while (state.hand && !legalFor(state).handOver) {
        const legal = legalFor(state);
        assert.equal(legal.potTotal, sum(Object.values(state.hand.contribs)) + sum(state.hand.antes.map((row) => row.amount)));
        const roll = rng();
        let action = legal.canCheck ? 'check' : roll < 0.5 ? 'call' : 'fold';
        let amount;
        if (legal.canRaise && roll < 0.3) {
          action = 'raise';
          amount = legal.minRaiseTo > legal.maxRaiseTo ? legal.maxRaiseTo : Math.min(legal.maxRaiseTo, legal.minRaiseTo + Math.floor(rng() * 300));
        }
        state = applyAction(state, legal.toAct, action, amount).state;
      }
      const record = state.lastHand;
      hands += 1;
      assert.equal(record.rulesVersion, 3);
      assert.equal(sum(Object.values(record.startStacks)), sum(Object.values(record.endStacks)));
      const won = {};
      for (const pot of record.pots) for (const winner of pot.winners) won[winner.playerId] = (won[winner.playerId] ?? 0) + winner.share;
      assert.equal(potsOf(record), sum(Object.keys(record.startStacks).map((pid) => record.startStacks[pid] - record.endStacks[pid] + (won[pid] ?? 0))));
      const live = Object.keys(record.holes).filter((pid) => !record.folded.includes(pid));
      for (const pid of live) assert.ok(record.pots[0].eligible.includes(pid), `hand ${record.handNo}: ${pid} not in the first pot`);
      if (record.antes.length) assert.equal(record.antes[0].playerId, record.posts[1].playerId);
      // Every hand the engine writes passes the exporter's reconciliation of its payments.
      assert.deepEqual(validateCanonicalHand(normalizeHand(record)), { exportStatus: 'ok' }, `hand ${record.handNo}`);
    }
  }
  assert.ok(hands > 300);
});

test('a live hand whose rules or ante rows disagree with the game is refused before its chips are read', () => {
  const fresh = () => start4([5000, 5000, 5000, 5000]).state;
  const refused = (state, label) => {
    assert.throws(() => legalFor(state), { code: 'STATE_INVALID' }, label);
    assert.throws(() => viewFor(state, 'user'), { code: 'STATE_INVALID' }, label);
    assert.throws(() => applyAction(state, 'user', 'fold'), { code: 'STATE_INVALID' }, label);
  };
  const variants = {
    'no ante row': (state) => { state.hand.antes = []; },
    'one chip short': (state) => { state.hand.antes[0].amount = 49; },
    'a string amount': (state) => { state.hand.antes[0].amount = '50'; },
    'another payer': (state) => { state.hand.antes[0].playerId = 'p2'; },
    'a wrong all-in mark': (state) => { state.hand.antes[0].allIn = true; },
    'an extra key': (state) => { state.hand.antes[0].note = 'x'; },
    'a second row': (state) => { state.hand.antes.push({ playerId: 'p2', amount: 50, allIn: false }); },
    'rows missing': (state) => { delete state.hand.antes; },
    'an unknown rules version': (state) => { state.hand.rulesVersion = 4; },
    'rules v2 in an ante game': (state) => { state.hand.rulesVersion = 2; delete state.hand.antes; },
    'the ante config gone': (state) => { delete state.config.ante; },
    'a malformed ante config': (state) => { state.config.ante = { format: 'bb', bbPercent: 5 }; },
    'the big blind post gone': (state) => { state.hand.posts.pop(); },
    'a hole for the row': (state) => { delete state.hand.antes[0]; },
  };
  for (const [label, damage] of Object.entries(variants)) {
    const state = fresh();
    damage(state);
    refused(state, label);
  }
  // A hand without an ante carries no rows, and its game has no ante.
  const plain = start4([5000, 5000, 5000, 5000], { ante: null }).state;
  assert.equal(legalFor(plain).potTotal, 75);
  const rows = structuredClone(plain);
  rows.hand.antes = [{ playerId: 'p3', amount: 50, allIn: false }];
  refused(rows, 'ante rows on a v2 hand');
  const anted = structuredClone(plain);
  anted.config.ante = ANTE;
  refused(anted, 'a v2 hand in an ante game');
  // The rows startHand writes for a short big blind pass as they are.
  for (const stacks of [[5000, 5000, 5000, 50], [5000, 5000, 5000, 30], [5000, 5000, 5000, 80]]) {
    const state = start4(stacks).state;
    if (state.hand) assert.equal(legalFor(state).handNo, state.handNo);
  }
  // A completed hand's record is read through the same allow-list when no hand is live.
  const done = fresh();
  delete done.hand;
  done.lastHand = { handNo: 1, board: [], holes: {}, folded: [], allIn: [], pots: [{ potIndex: 0, amount: 125, eligible: ['p1'], winners: [] }], rulesVersion: 4 };
  assert.throws(() => viewFor(done, 'user'), { code: 'REPLAY_RECORD_INVALID' });
});

// The chart exclusion marks (anteChips, paidPlaces) come from the stored settings, so a state
// edited or restored by hand with settings createGame never stores is refused before a hand is
// dealt and before a decision is written, as the relay refuses it.
test('a state whose stored ante, payouts or schema createGame never writes is refused before it deals or acts', () => {
  const paid = () => createGame({ aiCount: 2, button: 0, payouts: 'sng-50-30-20' });
  const anted = () => createGame({ aiCount: 2, button: 0, ante: ANTE });
  const plain = () => createGame({ aiCount: 2, button: 0 });
  const variants = [
    ['one paid place under a three-place preset', paid, (state) => { state.config.payouts.shares = [10000]; }],
    ['other shares under a preset', paid, (state) => { state.config.payouts.shares = [6000, 3000, 1000]; }],
    ['a preset stored as custom', paid, (state) => { state.config.payouts.presetId = 'custom'; }],
    ['winner-take-all stored', paid, (state) => { state.config.payouts = { presetId: 'winner-take-all', shares: [10000] }; }],
    ['more paid places than seats', paid, (state) => { state.config.payouts = { presetId: 'custom', shares: [4000, 3000, 2000, 1000] }; }],
    ['payouts without a list', paid, (state) => { state.config.payouts = null; }],
    ['payouts under another schema', paid, (state) => { state.schemaVersion = 1; }],
    ['payouts in a cash game', paid, (state) => { state.config.mode = 'cash-training'; }],
    ['an ante in a cash game', anted, (state) => { state.config.mode = 'cash-training'; }],
    ['an ante without its share', anted, (state) => { delete state.config.ante.bbPercent; }],
    ['an ante with another key', anted, (state) => { state.config.ante.note = 'x'; }],
    ['an ante under another schema', anted, (state) => { state.schemaVersion = 2; }],
    ['schema 3 without either', plain, (state) => { state.schemaVersion = 3; }],
  ];
  const refused = { code: 'STATE_INVALID' };
  for (const [label, game, damage] of variants) {
    const idle = game();
    const live = startHand(game()).state;
    const actor = legalFor(live).toAct;
    for (const state of [idle, live]) {
      validatePrivateEngineState(state);
      damage(state);
      assert.throws(() => validatePrivateEngineState(state), { code: 'PRIVATE_LITERAL_INVALID' }, label);
    }
    assert.throws(() => startHand(idle), refused, label);
    assert.throws(() => legalFor(live), refused, label);
    assert.throws(() => viewFor(live, 'user'), refused, label);
    assert.throws(() => applyAction(live, actor, 'fold'), refused, label);
  }
});

test('ante and payout settings are validated; cash games take neither', () => {
  const bad = [
    { aiCount: 2, mode: 'cash-training', levelEvery: null, ante: ANTE },
    { aiCount: 2, mode: 'cash-training', levelEvery: null, payouts: 'winner-take-all' },
    { aiCount: 2, ante: { format: 'bb', bbPercent: 5 } },
    { aiCount: 2, ante: { format: 'bb', bbPercent: 101 } },
    { aiCount: 2, ante: { format: 'bb', bbPercent: 50.5 } },
    { aiCount: 2, ante: { format: 'classic', bbPercent: 100 } },
    { aiCount: 2, ante: { format: 'bb', bbPercent: 100, extra: 1 } },
    { aiCount: 2, ante: 'bb' },
    { aiCount: 2, payouts: [6000, 3000, 1000, 0] },
    { aiCount: 2, payouts: [5000, 3000, 1000, 1000] },
    { aiCount: 7, payouts: 'mtt-ft-9' },
    { aiCount: 2, payouts: 'unknown' },
    // The defaults (a 100% share, winner-take-all) are for omitted values only.
    { aiCount: 2, ante: { format: 'bb', bbPercent: null } },
    { aiCount: 2, payouts: null },
  ];
  for (const config of bad) assert.throws(() => createGame(config), (error) => error.code === 'BAD_CONFIG', JSON.stringify(config));
  const ok = createGame({ aiCount: 2, ante: { format: 'bb' }, payouts: [6000, 4000] });
  assert.deepEqual(ok.config.ante, { format: 'bb', bbPercent: 100 });
  assert.deepEqual(ok.config.payouts, { presetId: 'custom', shares: [6000, 4000] });
  assert.deepEqual(ok.placements, []);
  assert.equal(ok.schemaVersion, 3, 'an ante game is schema 3 so older readers refuse it');
  // Winner-take-all is stored as no config.payouts, whichever way it was named.
  for (const payouts of [undefined, 'winner-take-all', [10000], { presetId: 'custom', shares: [10000] }]) {
    const plain = createGame({ aiCount: 2, payouts });
    assert.equal(Object.hasOwn(plain.config, 'payouts'), false, JSON.stringify(payouts));
    assert.deepEqual(plain.placements, []);
    assert.equal(plain.schemaVersion, 1);
  }
  // A custom list equal to a preset is that preset. A multi-place payout without an ante
  // is schema 3 as well: an older study service must not grade it as chip-EV.
  const paid = createGame({ aiCount: 2, payouts: [5000, 3000, 2000] });
  assert.deepEqual(paid.config.payouts, { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  assert.equal(paid.schemaVersion, 3);
  // The whole table's chips must stay a safe integer (the ICM domain and exact pots).
  const huge = Math.floor(Number.MAX_SAFE_INTEGER / 9) + 1;
  assert.throws(() => createGame({ aiCount: 8, startStack: huge }), (error) => error.code === 'BAD_CONFIG');
  assert.equal(createGame({ aiCount: 8, startStack: huge - 1 }).seats.length, 9);
  assert.equal(createGame({ aiCount: 1, participants: [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }], ante: ANTE }).schemaVersion, 3);
  const cash = createGame({ aiCount: 2, mode: 'cash-training', levelEvery: null });
  assert.equal(Object.hasOwn(cash.config, 'payouts'), false);
  assert.equal(Object.hasOwn(cash, 'placements'), false);
});

// Placements: several busts in one hand are ranked by the stack each started the hand
// with (larger finishes higher); equal starting stacks share the places they cover.
function bustHand(stacks, { winner = 'user', others = [], payouts = 'sng-50-30-20', handNo = 1 } = {}) {
  // Every player not told to fold shoves preflop; `winner` holds aces and wins.
  const ids = ['user', 'p1', 'p2', 'p3', 'p4'].slice(0, stacks.length);
  const game = createGame({ aiCount: stacks.length - 1, button: 0, payouts });
  game.seats.forEach((seat, i) => { seat.stack = stacks[i]; });
  game.handNo = handNo - 1;
  const strong = { [winner]: ['Ac', 'Ad'] };
  const weak = [['2c', '7d'], ['3s', '8d'], ['4h', '9c'], ['5d', 'Tc'], ['6s', 'Jh']];
  let w = 0;
  const holeOf = Object.fromEntries(ids.map((pid) => [pid, strong[pid] ?? weak[w++]]));
  // startHand moves the button from seat 0 to seat 1; the deal starts at the small blind.
  const n = ids.length;
  const smallBlind = n === 2 ? 1 : 2 % n;
  const order = Array.from({ length: n }, (_, k) => ids[(smallBlind + k) % n]);
  let state = game;
  // The board pairs no weak hand and the aces make a full house.
  const deck = deckWith([...order.map((pid) => holeOf[pid][0]), ...order.map((pid) => holeOf[pid][1]), 'Ks', 'Qd', 'Kh', 'Qc', 'As']);
  state = startHand(state, { deck }).state;
  while (state.hand) {
    const legal = legalFor(state);
    const action = others.includes(legal.toAct) ? 'fold' : legal.canRaise ? 'raise' : legal.canCheck ? 'check' : 'call';
    state = applyAction(state, legal.toAct, action, action === 'raise' ? legal.maxRaiseTo : undefined).state;
  }
  return state;
}

test('one bust takes the last open place', () => {
  const state = bustHand([5000, 300, 5000], { others: ['p2'] });
  assert.deepEqual(state.placements, [{ playerId: 'p1', place: 3, placeTo: 3, handNo: 1, startStack: 300 }]);
  // The row names the hand that eliminated the player.
  const later = bustHand([5000, 300, 5000], { others: ['p2'], handNo: 7 });
  assert.deepEqual(later.placements, [{ playerId: 'p1', place: 3, placeTo: 3, handNo: 7, startStack: 300 }]);
});

test('two busts in one hand: the larger starting stack finishes higher', () => {
  const state = bustHand([5000, 300, 600, 5000], { others: ['p3'] });
  assert.deepEqual(state.placements, [
    { playerId: 'p1', place: 4, placeTo: 4, handNo: 1, startStack: 300 },
    { playerId: 'p2', place: 3, placeTo: 3, handNo: 1, startStack: 600 },
  ]);
});

test('equal starting stacks bust together share the places they cover', () => {
  const state = bustHand([5000, 300, 300, 5000], { others: ['p3'] });
  assert.deepEqual(state.placements.map((row) => [row.playerId, row.place, row.placeTo]), [['p1', 3, 4], ['p2', 3, 4]]);
  const three = bustHand([5000, 300, 300, 600, 5000], { others: ['p4'] });
  assert.deepEqual(three.placements.map((row) => [row.playerId, row.place, row.placeTo]), [['p1', 4, 5], ['p2', 4, 5], ['p3', 3, 3]]);
});

test('the last player standing takes first place in the same hand', () => {
  const state = bustHand([5000, 300, 600]);
  assert.equal(state.result, 'win');
  assert.deepEqual(state.placements.map((row) => [row.playerId, row.place, row.placeTo]), [['p1', 3, 3], ['p2', 2, 2], ['user', 1, 1]]);
  // The winner's row is whole: its hand, and the stack it started that hand with.
  assert.deepEqual(state.placements.at(-1), { playerId: 'user', place: 1, placeTo: 1, handNo: 1, startStack: 5000 });
});

test('a host bust ends the game with the places decided so far, the host included', () => {
  const lost = bustHand([300, 5000, 5000], { winner: 'p1', others: ['p2'] });
  assert.equal(lost.result, 'lose');
  assert.deepEqual(lost.placements, [{ playerId: 'user', place: 3, placeTo: 3, handNo: 1, startStack: 300 }]);
  const lastTwo = bustHand([300, 5000, 600], { winner: 'p1' });
  assert.equal(lastTwo.result, 'lose');
  assert.deepEqual(lastTwo.placements.map((row) => [row.playerId, row.place, row.placeTo]), [['user', 3, 3], ['p2', 2, 2], ['p1', 1, 1]]);
  // Heads-up: the host loses and the one seat left takes first place.
  const headsUp = bustHand([300, 5000], { winner: 'p1', payouts: 'winner-take-all' });
  assert.equal(headsUp.result, 'lose');
  assert.deepEqual(headsUp.placements.map((row) => [row.playerId, row.place, row.placeTo]), [['user', 2, 2], ['p1', 1, 1]]);
  // Two or more seats left: they stay unplaced.
  const open = bustHand([300, 5000, 5000, 5000], { winner: 'p1', others: ['p2', 'p3'] });
  assert.equal(open.result, 'lose');
  assert.deepEqual(open.placements, [{ playerId: 'user', place: 4, placeTo: 4, handNo: 1, startStack: 300 }]);
});
