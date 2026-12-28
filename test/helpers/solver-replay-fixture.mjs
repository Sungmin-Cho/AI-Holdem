// Scripted hands for the solver lab's replay tests: real engine records in a real
// session store, read back through the replay library (never hand-written DTOs).
import { createGame, startHand, legalFor, applyAction, forceDefault } from '../../engine/hand.js';
import { positionsOf } from '../../engine/positions.js';
import { newDeck } from '../../engine/cards.js';
import { saveState, writeHandArchive } from '../../engine/state.js';
import { prepareSession, commitSession } from '../../engine/session-catalog.js';
import { createReplayLibrary } from '../../tools/replay-library.js';

const checkDown = (state) => {
  let next = state;
  while (!legalFor(next).handOver) {
    const legal = legalFor(next);
    next = applyAction(next, legal.toAct, legal.canCheck ? 'check' : 'call').state;
  }
  return next;
};

// Where each seat's cards and the board sit in the deck, learned by dealing a probe hand.
function deckLayout(state) {
  const deck = newDeck();
  const dealt = startHand(structuredClone(state), { deck: [...deck] }).state;
  const holes = Object.fromEntries(Object.entries(dealt.hand.holes).map(([pid, cards]) => [pid, cards.map((card) => deck.indexOf(card))]));
  const done = checkDown(dealt);
  return { holes, board: done.lastHand.board.map((card) => deck.indexOf(card)) };
}

/** A deck that deals the wanted hole cards and board; every other card is filled from what is left. */
function arrangeDeck(state, { holes = {}, board = [] }) {
  const layout = deckLayout(state);
  const deck = new Array(52).fill(null);
  for (const [pid, cards] of Object.entries(holes)) cards.forEach((card, k) => { deck[layout.holes[pid][k]] = card; });
  board.forEach((card, k) => { deck[layout.board[k]] = card; });
  const used = new Set(deck.filter(Boolean));
  if (used.size !== deck.filter(Boolean).length) throw new Error('fixture cards repeat');
  const rest = newDeck().filter((card) => !used.has(card));
  return deck.map((card) => card ?? rest.shift());
}

/**
 * Plays scripted hands and returns the store's replay DTOs.
 *   hands: [{ hero, holes, board, script }]
 *     hero    the engine position label the host sits in (BTN, SB, BB, UTG, UTG+1, CO, BTN/SB)
 *     script  { [street]: { [position]: [[action, amount], ...] } }; a position with nothing
 *             scripted folds before the flop and checks (or folds to a bet) after it;
 *             the action 'force' lets the engine act for the seat (a timed-out turn)
 *   ante (percent of the big blind) and payouts (a preset's name) make it a tournament
 * Returns { storeDir, gameId, replays, records, positions } with one entry per hand.
 */
export async function playScriptedHands(storeDir, { aiCount = 5, startStack = 5000, blinds0, stacks = null, carry = false, ante = null, payouts = null, hands }) {
  const prepared = prepareSession(storeDir);
  // A cash game tops every stack up between hands; uneven stacks need a tournament (with a level that never ends).
  let state = createGame({ aiCount, ...(ante === null ? {} : { ante: { format: 'bb', bbPercent: ante } }), ...(payouts === null ? {} : { payouts }), ...(stacks || ante !== null || payouts !== null ? { mode: 'tournament', levelEvery: 1000 } : { mode: 'cash-training', levelEvery: null, handLimit: hands.length }),
    replayReveal: 'all', showdownPolicy: 'open', button: 0, startStack, ...(blinds0 ? { blinds0 } : {}) });
  const records = [];
  const positions = [];
  for (const hand of hands) {
    // (`stacks`: what each has as every hand begins; with `carry`, as the first one does. The button is put for each hand on its own.)
    if (stacks && !(carry && records.length)) for (const seat of state.seats) if (stacks[seat.playerId] != null) seat.stack = stacks[seat.playerId];
    // Put the button where the host gets the wanted position.
    let chosen = null;
    for (let button = 0; button < state.seats.length && !chosen; button += 1) {
      const trial = structuredClone(state);
      trial.button = button;
      const started = startHand(trial, { deck: newDeck() }).state;
      if (positionsOf(started).user === hand.hero) chosen = trial;
    }
    if (!chosen) throw new Error(`no button seats the host at ${hand.hero}`);
    state = startHand(chosen, { deck: arrangeDeck(chosen, hand) }).state;
    const labels = positionsOf(state);
    positions.push(labels);
    const used = {};
    let turns = 0;
    while (!legalFor(state).handOver) {
      if (++turns > 200) throw new Error('fixture did not finish');
      const legal = legalFor(state);
      const street = state.hand.street;
      const position = labels[legal.toAct];
      const key = `${street}:${position}`;
      const planned = hand.script?.[street]?.[position]?.[used[key] ?? 0];
      used[key] = (used[key] ?? 0) + 1;
      let [action, amount] = planned ?? [];
      if (!action) action = street === 'preflop' ? (legal.canCheck ? 'check' : 'fold') : (legal.canCheck ? 'check' : 'fold');
      state = action === 'force' ? forceDefault(state, legal.toAct).state : applyAction(state, legal.toAct, action, amount).state;
    }
    records.push(state.lastHand);
    writeHandArchive(prepared.stagingDir, state.lastHand);
  }
  saveState(prepared.stagingDir, state);
  const session = commitSession(storeDir, prepared);
  const library = createReplayLibrary(storeDir);
  const replays = [];
  for (let n = 1; n <= hands.length; n += 1) replays.push((await library.readHand(session.gameId, n)).replay);
  return { storeDir, gameId: session.gameId, replays, records, positions };
}
