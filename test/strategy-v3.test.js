import test from 'node:test';
import assert from 'node:assert/strict';
import { newDeck } from '../engine/cards.js';
import { snapshotDecision } from '../engine/decision.js';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { validatePolicyOutput } from '../training/policies/contracts.js';
import { __test as strategyInternals, distributionV3, scaleWidth } from '../training/policies/strategy-v3.js';
import { PERSONA_ARCHETYPES_V3, personaConfigV3 } from '../training/policies/personas-v3.js';
import { HAND_CLASSES, comboCount } from '../shared/poker-eval.js';

function deckFor(state, cardsById) {
  const n = state.seats.length;
  const sb = ((state.button + 1) % n + 1) % n;
  const order = Array.from({ length: n }, (_, i) => state.seats[(sb + i) % n].playerId);
  const fixed = Object.values(cardsById).flat();
  const rest = newDeck().filter((card) => !fixed.includes(card));
  const deck = [];
  for (let i = 0; i < 2 * n; i += 1) {
    const pid = order[i % n];
    deck.push(cardsById[pid] ? cardsById[pid][i < n ? 0 : 1] : rest.shift());
  }
  return [...deck, ...rest];
}
function table({ stacks = null, button = 5, cards = {}, board = null, mode = 'cash-training' } = {}) {
  const game = mode === 'cash-training' ? createGame({ aiCount: 5, mode, startStackBb: 100, handLimit: 10, levelEvery: null })
    : createGame({ aiCount: 5, levelEvery: 50 });
  game.button = button;
  if (stacks) game.seats.forEach((seat, i) => { seat.stack = stacks[i]; });
  let deck = deckFor(game, cards);
  if (board) {
    const used = new Set([...Object.values(cards).flat(), ...board]);
    const holes = deck.slice(0, 12);
    deck = [...holes, ...board, ...newDeck().filter((c) => !used.has(c) && !holes.includes(c))];
  }
  return startHand(game, { deck }).state;
}
const snap = (state) => {
  const legal = legalFor(state);
  return { legal, snapshot: snapshotDecision(state, legal.toAct, null, { blinds: state.config.blinds0, legal }) };
};
const mass = (freq) => freq.reduce((sum, f, i) => sum + f * comboCount(HAND_CLASSES[i]), 0);

test('every persona returns a legal, normalized, deterministic distribution across a played hand', () => {
  for (const persona of PERSONA_ARCHETYPES_V3) {
    const config = personaConfigV3(persona);
    let state = table();
    let steps = 0;
    while (!legalFor(state).handOver && steps < 40) {
      const { legal, snapshot } = snap(state);
      const items = distributionV3(snapshot, legal, config);
      assert.deepEqual(distributionV3(snapshot, legal, config), items, `${persona} deterministic`);
      assert.ok(Math.abs(items.reduce((s, r) => s + r.frequency, 0) - 1) < 1e-9);
      for (const item of items) validatePolicyOutput({ action: item.action, amount: item.amount }, legal);
      const pick = items.find((r) => r.action === 'call') ?? items.find((r) => r.action === 'check') ?? items[0];
      state = applyAction(state, legal.toAct, pick.action, pick.action === 'raise' ? pick.amount : undefined).state;
      steps += 1;
    }
  }
});

test('opening width orders the personas: Nit < TAG < LAG < Maniac', () => {
  // The button is folded to; open frequency summed over all 169 classes.
  const openMass = (persona) => {
    const config = personaConfigV3(persona);
    let total = 0;
    for (const cls of ['AA', 'KQo', 'A5s', 'T9s', '98s', 'K9o', 'Q8o', '76s', 'J7o', '54s', 'T6o', '93s']) {
      const a = cls[0], b = cls[1], s = cls[2] === 's';
      let state = table({ cards: { user: [`${a}s`, `${b}${s ? 's' : 'h'}`] } });
      while (legalFor(state).toAct !== 'user') state = applyAction(state, legalFor(state).toAct, 'fold').state;
      const { legal, snapshot } = snap(state);
      total += distributionV3(snapshot, legal, config).filter((r) => r.action === 'raise').reduce((sum, r) => sum + r.frequency, 0);
    }
    return total;
  };
  const widths = ['Nit', 'TAG', 'LAG', 'Maniac'].map(openMass);
  for (let i = 1; i < widths.length; i += 1) assert.ok(widths[i] >= widths[i - 1], JSON.stringify(widths));
  assert.ok(widths[3] > widths[0]);
});

test('scaleWidth keeps the strongest mass when narrowing and adds the next strongest when widening', () => {
  const base = new Float64Array(169);
  base[HAND_CLASSES.indexOf('AA')] = 1;
  base[HAND_CLASSES.indexOf('KK')] = 1;
  base[HAND_CLASSES.indexOf('72o')] = 1;
  const narrow = scaleWidth(base, 0.5);
  assert.ok(Math.abs(mass(narrow) - mass(base) / 2) < 1e-6);
  assert.equal(narrow[HAND_CLASSES.indexOf('AA')], 1);
  assert.equal(narrow[HAND_CLASSES.indexOf('72o')], 0);
  const wide = scaleWidth(base, 2);
  assert.ok(Math.abs(mass(wide) - 2 * mass(base)) < 1e-6);
  assert.equal(wide[HAND_CLASSES.indexOf('QQ')], 1);
});

test('a short stack pushes or folds from the push chart', () => {
  const stacks = [400, 400, 400, 400, 400, 400]; // 8bb at 25/50 (tournament stacks persist)
  let state = table({ stacks, cards: { user: ['As', 'Kd'] }, mode: 'tournament' });
  while (legalFor(state).toAct !== 'user') state = applyAction(state, legalFor(state).toAct, 'fold').state;
  const { legal, snapshot } = snap(state);
  const items = distributionV3(snapshot, legal, personaConfigV3('TAG'));
  assert.deepEqual(items.map((r) => [r.action, r.amount]), [['raise', legal.maxRaiseTo]]);
});

test('river raises are value only: the nuts nearly always, never a bluff raise', () => {
  // User BTN with As Ks on a board making the nut flush; p1 bets the river into the user.
  const board = ['Qs', '7s', '2s', '9d', '4h'];
  const cards = { user: ['As', 'Ks'], p1: ['Qh', 'Qd'] };
  let state = table({ cards, board });
  // Preflop: everyone folds to the user, who calls the blinds' action later; play it down passively.
  const passive = (s) => {
    const l = legalFor(s);
    if (l.toAct !== 'user' && l.toAct !== 'p1') return applyAction(s, l.toAct, l.canCheck ? 'check' : 'fold').state;
    return applyAction(s, l.toAct, l.canCheck ? 'check' : 'call').state;
  };
  while (!legalFor(state).handOver && !(state.hand.street === 'river' && legalFor(state).toAct === 'p1')) state = passive(state);
  assert.equal(legalFor(state).handOver, false, 'the hand reaches the river with p1 to act');
  assert.equal(state.hand.street, 'river');
  state = applyAction(state, 'p1', 'raise', 400).state;
  while (legalFor(state).toAct !== 'user') state = passive(state);
  const { legal, snapshot } = snap(state);
  const tag = distributionV3(snapshot, legal, personaConfigV3('TAG'));
  const raise = tag.filter((r) => r.action === 'raise').reduce((s, r) => s + r.frequency, 0);
  assert.ok(raise >= 0.8, JSON.stringify(tag));
  // A missed hand on the same river never raises.
  const missedSnapshot = { ...snapshot, holeCards: ['3c', '5d'], decisionId: `${snapshot.decisionId}-missed` };
  const missed = distributionV3(missedSnapshot, legal, personaConfigV3('Maniac'));
  assert.equal(missed.some((r) => r.action === 'raise' && r.frequency > 0), false, JSON.stringify(missed));
});

test('a short call is priced against the pot it can win, not the bet it cannot match', () => {
  // UTG shoves 100BB; the button has 10BB. Calling 10BB wins at most 10BB from
  // UTG plus the blinds: about 46% is needed, not 9%.
  const config = personaConfigV3('TAG');
  for (const [cards, expected] of [[['7s', '2d'], 'fold'], [['As', 'Ah'], 'call']]) {
    let state = table({ stacks: [500, 5000, 5000, 5000, 5000, 5000], cards: { user: cards } });
    state = applyAction(state, 'p3', 'raise', 5000).state;
    state = applyAction(state, 'p4', 'fold').state;
    state = applyAction(state, 'p5', 'fold').state;
    const { legal, snapshot } = snap(state);
    assert.equal(legal.toAct, 'user');
    assert.equal(legal.callAmount, 500);
    const items = distributionV3(snapshot, legal, config);
    const top = [...items].sort((a, b) => b.frequency - a.frequency)[0];
    assert.equal(top.action, expected, `${cards.join('')} ${JSON.stringify(items)}`);
    if (expected === 'fold') assert.equal(items.find((r) => r.action === 'call')?.frequency ?? 0, 0);
  }
});

test('a 3-bet far above the reference sizes is priced off the chart', () => {
  // BTN opens 2.5BB, the big blind 3-bets to 80BB (not all-in) at 100BB.
  const config = personaConfigV3('TAG');
  const at = (threeBetTo) => {
    let state = table({ cards: { user: ['As', '5s'] } });
    for (const pid of ['p3', 'p4', 'p5']) state = applyAction(state, pid, 'fold').state;
    state = applyAction(state, 'user', 'raise', 125).state;
    state = applyAction(state, 'p1', 'fold').state;
    state = applyAction(state, 'p2', 'raise', threeBetTo).state;
    const { legal, snapshot } = snap(state);
    assert.equal(legal.toAct, 'user');
    return distributionV3(snapshot, legal, config);
  };
  const huge = at(4000);
  assert.ok(huge.every((row) => !String(row.reasonCode).includes('4bet')), JSON.stringify(huge));
  assert.ok((huge.find((row) => row.action === 'raise')?.frequency ?? 0) < 0.5, JSON.stringify(huge));
  // A reference-sized 3-bet still uses the chart.
  assert.ok(at(450).some((row) => String(row.reasonCode).includes('4bet')));
});

test('river bluffs fill V·b/(1+b) of the betting value mass, weakest showdown values first', () => {
  const { riverBluffPlan, tableOf, BASE_BLUFF } = strategyInternals;
  for (const board of [['Ks', '9d', '4c', '2h', '7s'], ['Qh', 'Jh', '8c', '5d', '3s']]) {
    // Button opens, the big blind calls and checks every street; the button acts on the river.
    let state = table({ cards: { user: ['Ac', 'Tc'] }, board });
    for (const pid of ['p3', 'p4', 'p5']) state = applyAction(state, pid, 'fold').state;
    state = applyAction(state, 'user', 'raise', 125).state;
    state = applyAction(state, 'p1', 'fold').state;
    state = applyAction(state, 'p2', 'call').state;
    for (let street = 0; street < 2; street += 1) {
      state = applyAction(state, 'p2', 'check').state;
      state = applyAction(state, 'user', 'check').state;
    }
    state = applyAction(state, 'p2', 'check').state;
    const { snapshot } = snap(state);
    assert.equal(snapshot.street, 'river');
    for (const persona of ['TAG', 'Maniac']) {
      const { traits } = personaConfigV3(persona);
      const plan = riverBluffPlan(snapshot, tableOf(snapshot), traits, 0.66, 0.62);
      const b = 0.66 / 1.66;
      assert.ok(Math.abs(plan.target - plan.value * b * (traits.bluff / BASE_BLUFF)) < 1e-9);
      const nonValue = plan.heroRows.filter((row) => row.e < 0.62);
      const bluffMass = nonValue.reduce((sum, row) => sum + row.w * plan.share(row.s), 0);
      const available = nonValue.reduce((sum, row) => sum + row.w, 0);
      assert.ok(Math.abs(bluffMass - Math.min(plan.target, available)) < 1e-6 * Math.max(1, plan.value), `${persona} ${bluffMass} vs ${plan.target}`);
      const bluffing = nonValue.filter((row) => plan.share(row.s) > 0);
      const checking = nonValue.filter((row) => plan.share(row.s) === 0);
      if (bluffing.length && checking.length) assert.ok(Math.max(...bluffing.map((r) => r.e)) <= Math.min(...checking.map((r) => r.e)));
    }
  }
});

test('a split with the board is not raised as the nuts', () => {
  const config = personaConfigV3('TAG');
  let state = table({ cards: { user: ['7c', '2d'] }, board: ['As', 'Ks', 'Qs', 'Js', 'Ts'] });
  for (const pid of ['p3', 'p4', 'p5']) state = applyAction(state, pid, 'fold').state;
  state = applyAction(state, 'user', 'call').state;
  state = applyAction(state, 'p1', 'fold').state;
  state = applyAction(state, 'p2', 'check').state;
  for (let street = 0; street < 2; street += 1) {
    state = applyAction(state, 'p2', 'check').state;
    state = applyAction(state, 'user', 'check').state;
  }
  state = applyAction(state, 'p2', 'raise', 100).state;
  const { legal, snapshot } = snap(state);
  assert.equal(snapshot.street, 'river');
  const items = distributionV3(snapshot, legal, config);
  assert.equal(items.some((row) => row.reasonCode === 'v3-river-nut-raise'), false, JSON.stringify(items));
});

test('a call into a main and a side pot is priced pot by pot', () => {
  // Three seats: the small blind is all-in for its 25-chip blind, the button
  // limps, the big blind checks it down and faces a 100-chip river bet with 66.
  const game = createGame({ aiCount: 2, mode: 'cash-training', startStackBb: 100, handLimit: 10, levelEvery: null });
  game.button = 2; // the user is on the button after the move
  game.seats[1].stack = 25;
  const cards = { p2: ['6c', '6d'] };
  const board = ['Ks', '9d', '4c', '2h', '7s'];
  const used = new Set([...cards.p2, ...board]);
  const holes = deckFor(game, cards).slice(0, 6);
  const deck = [...holes, ...board, ...newDeck().filter((c) => !used.has(c) && !holes.includes(c))];
  let state = startHand(game, { deck }).state;
  state = applyAction(state, 'user', 'call').state;
  state = applyAction(state, 'p2', 'check').state;
  for (let street = 0; street < 2; street += 1) {
    state = applyAction(state, 'p2', 'check').state;
    state = applyAction(state, 'user', 'check').state;
  }
  state = applyAction(state, 'p2', 'check').state;
  state = applyAction(state, 'user', 'raise', 100).state;
  const { legal, snapshot } = snap(state);
  assert.equal(legal.toAct, 'p2');
  assert.equal(snapshot.street, 'river');
  const items = distributionV3(snapshot, legal, personaConfigV3('TAG'));
  // Main pot 75 against both, side pot 250 against the button alone: calling 100 returns more than it costs.
  assert.ok((items.find((row) => row.action === 'call')?.frequency ?? 0) > 0, JSON.stringify(items));
});

test('river bets of the whole range share one size and keep the bluff share among them', () => {
  const { riverBluffPlan, tableOf, BASE_BLUFF, RIVER_BET_FRACTION } = strategyInternals;
  const board = ['Ks', '9d', '4c', '2h', '7s'];
  let state = table({ cards: { user: ['Ac', 'Tc'] }, board });
  for (const pid of ['p3', 'p4', 'p5']) state = applyAction(state, pid, 'fold').state;
  state = applyAction(state, 'user', 'raise', 125).state;
  state = applyAction(state, 'p1', 'fold').state;
  state = applyAction(state, 'p2', 'call').state;
  for (let street = 0; street < 2; street += 1) {
    state = applyAction(state, 'p2', 'check').state;
    state = applyAction(state, 'user', 'check').state;
  }
  state = applyAction(state, 'p2', 'check').state;
  const { legal, snapshot } = snap(state);
  const config = personaConfigV3('TAG');
  const plan = riverBluffPlan(snapshot, tableOf(snapshot), config.traits, RIVER_BET_FRACTION, 0.62);
  // Every combo of the button's own range, through the real distribution.
  const sizes = new Set();
  let value = 0;
  let bluff = 0;
  for (const row of plan.heroRows) {
    const items = distributionV3({ ...snapshot, holeCards: row.cards }, legal, config);
    for (const item of items.filter((entry) => entry.action === 'raise')) {
      sizes.add(item.amount);
      if (item.reasonCode === 'v3-value-bet') value += row.w * item.frequency;
      else if (item.reasonCode === 'v3-river-bluff') bluff += row.w * item.frequency;
    }
  }
  assert.equal(sizes.size, 1, `one river size: ${[...sizes]}`);
  assert.ok(value > 0 && bluff > 0);
  const expected = (RIVER_BET_FRACTION / (1 + RIVER_BET_FRACTION)) * (config.traits.bluff / BASE_BLUFF);
  assert.ok(Math.abs(bluff / value - expected) < 0.02, `bluff/value ${(bluff / value).toFixed(3)} vs ${expected.toFixed(3)}`);
});

// Issue 425: a big-blind ante is dead money in the FIRST (lowest) pot of a call that
// contests side pots, so that pot's weight counts it once.
//
// Spot: four seats [user, p1, p2, p3], 25/50, ante 50 paid by p3 (the big blind). The user
// raises to 600, p1 calls all-in for 100, and p2 (the small blind, 25 in) is the hero facing
// 575 to call. Hero total after the call = 600.
//   first pot  = user 100 + p1 100 + hero 100 + p3 50 (+ ante 50)   = 350 (+50) , everyone in it
//   second pot = user 500 + hero 500 (p3's 50 is already inside)    = 1000      , user and p3 only
//   price      = 575 / (600 + 100 + 600 + 50 + ante 50) = 575 / 1400 = 0.4107
// The call is weighed by the share of each pot hero returns: (pot1 * s1 + pot2 * s2) / (pot1 + pot2),
// s1 = equity against all three (seeded sample), s2 = equity against user and p3 only.
//   KsQs, TAG (call margin -0.0004): s1 = 0.3221, s2 = 0.4417. A call needs 0.4103.
//     ante counted once:          (400 * 0.3221 + 1000 * 0.4417) / 1400 = 0.4075  -> fold
//     ante left out (old code):   (350 * 0.3221 + 1000 * 0.4417) / 1350 = 0.4107  -> call
//     ante counted twice:         (450 * 0.3221 + 1000 * 0.4417) / 1450 = 0.4045  -> fold
//     ante in the second pot:     (350 * 0.3221 + 1050 * 0.4417) / 1400 = 0.4118  -> call
//   9s9h, Trickster (margin -0.0084): s1 = 0.3266, s2 = 0.4329. A call needs 0.4023.
//     ante counted once:          (400 * 0.3266 + 1000 * 0.4329) / 1400 = 0.4025  -> call
//     ante counted twice:         (450 * 0.3266 + 1000 * 0.4329) / 1450 = 0.3999  -> fold
//   9s9h, LAG (margin -0.0076): the same s1 and s2. A call needs 0.4031.
//     ante counted once:          0.4025                                          -> fold
//     ante in every pot:          (400 * 0.3266 + 1050 * 0.4329) / 1450 = 0.4036  -> call
// Without any ante both hands fold: the price is 575 / 1350 = 0.4259.
function ante425Spot(cards, { ante = { format: 'bb', bbPercent: 100 } } = {}) {
  const game = createGame({ aiCount: 3, button: 0, ...(ante ? { ante } : {}) });
  [5000, 100, 5000, 5000].forEach((stack, i) => { game.seats[i].stack = stack; });
  let state = startHand(game, { deck: deckFor(game, { p2: cards }) }).state;
  state = applyAction(state, 'user', 'raise', 600).state;
  state = applyAction(state, 'p1', 'call').state;
  return snap(state);
}
const choice425 = (distribution) => distribution.map((item) => `${item.action}:${item.frequency}`).join(',');

test('425: a side-pot call counts the big-blind ante once in the first pot', () => {
  // The choices are the hand-solved ones above.
  const cases = [
    { cards: ['Ks', 'Qs'], persona: 'TAG', withAnte: 'fold:1' },
    { cards: ['9s', '9h'], persona: 'Trickster', withAnte: 'call:1' },
    { cards: ['9s', '9h'], persona: 'LAG', withAnte: 'fold:1' },
  ];
  for (const { cards, persona, withAnte } of cases) {
    const { legal, snapshot } = ante425Spot(cards);
    assert.equal(snapshot.anteChips, 50);
    assert.equal(snapshot.potBefore, 825);
    assert.equal(choice425(distributionV3(snapshot, legal, personaConfigV3(persona))), withAnte, `${cards.join('')} ${persona}`);
  }
});

test('425: a hand without an ante, or with anteChips 0, decides exactly as before', () => {
  const expected = [
    { cards: ['Ks', 'Qs'], persona: 'TAG', choice: 'fold:1' },
    { cards: ['9s', '9h'], persona: 'Trickster', choice: 'fold:1' },
    { cards: ['As', 'Ah'], persona: 'TAG', choice: 'raise:0.6910000000000001,call:0.30899999999999994' },
    { cards: ['7d', '2c'], persona: 'Nit', choice: 'fold:1' },
  ];
  for (const { cards, persona, choice } of expected) {
    const config = personaConfigV3(persona);
    const { legal, snapshot } = ante425Spot(cards, { ante: null });
    assert.equal(Object.hasOwn(snapshot, 'anteChips'), false);
    assert.equal(choice425(distributionV3(snapshot, legal, config)), choice, `${cards.join('')} ${persona} without ante`);
    // A v3 hand whose big blind paid no ante carries anteChips 0: the same value as no ante.
    assert.deepEqual(distributionV3({ ...snapshot, anteChips: 0 }, legal, config), distributionV3(snapshot, legal, config));
  }
});

// Issue 425, three layers: five seats [user, p1, p2, p3, p4], 25/50, ante 50 paid by p3. p4 (first to
// act, 100 behind) jams for 100, the user raises to 600, p1 (175 behind) calls all-in, and hero p2
// (small blind) faces 575. Hero total after the call = 600; the layers and who can win each:
//   0..100    user 100 + p1 100 + p4 100 + hero 100 + p3 50 (+ ante 50) = 450 (+50) -> user, p1, p3, p4
//   100..175  user 75 + p1 75 + hero 75                                  = 225       -> user, p1, p3
//   175..600  user 425 + hero 425                                        = 850       -> user, p3
//   price     575 / (600 + 175 + 50 + 100 + 600 + ante 50) = 575 / 1575 = 0.3651
// Hero TsTh, Nit (call margin +0.01, so a call needs 0.3751). Layer shares: 0.3010 / 0.3916 / 0.4125.
//   ante counted once, in the first layer: (500 * 0.3010 + 225 * 0.3916 + 850 * 0.4125) / 1575 = 0.3741 -> fold
//   ante left out (old code):              (450 * 0.3010 + 225 * 0.3916 + 850 * 0.4125) / 1525 = 0.3765 -> call
// The ante belongs to the first layer however many layers there are.
test('425: with three pot layers the ante still counts once, in the first', () => {
  const play = (ante) => {
    const game = createGame({ aiCount: 4, button: 0, ...(ante ? { ante } : {}) });
    [5000, 175, 5000, 5000, 100].forEach((stack, i) => { game.seats[i].stack = stack; });
    let state = startHand(game, { deck: deckFor(game, { p2: ['Ts', 'Th'] }) }).state;
    state = applyAction(state, 'p4', 'raise', 100).state;
    state = applyAction(state, 'user', 'raise', 600).state;
    state = applyAction(state, 'p1', 'call').state;
    return snap(state);
  };
  const config = personaConfigV3('Nit');
  const withAnte = play({ format: 'bb', bbPercent: 100 });
  assert.equal(withAnte.legal.toAct, 'p2');
  assert.equal(withAnte.legal.callAmount, 575);
  assert.equal(withAnte.snapshot.anteChips, 50);
  assert.equal(choice425(distributionV3(withAnte.snapshot, withAnte.legal, config)), 'fold:1');
  // The same hand without an ante keeps its old decision (a fold at the price 575 / 1525 = 0.3770, a call needs 0.3870, the layers weigh 0.3765;
  // anteChips 0 is the same hand).
  const plain = play(null);
  assert.equal(Object.hasOwn(plain.snapshot, 'anteChips'), false);
  assert.equal(choice425(distributionV3(plain.snapshot, plain.legal, config)), 'fold:1');
  assert.equal(choice425(distributionV3({ ...plain.snapshot, anteChips: 0 }, plain.legal, config)), 'fold:1');
});
