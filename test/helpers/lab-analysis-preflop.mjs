// One hand of uneven stacks, played by the engine before the flop and read back as a replay, with the host in a named seat.
import { applyAction, createGame, legalFor, startHand } from '../../engine/hand.js';
import { positionsOf } from '../../engine/positions.js';
import { newDeck } from '../../engine/cards.js';
import { replayRecord } from '../../shared/hand-replay.js';

/**
 * playPreflop({ stacks, hero, script, seats, blinds0 })
 *   stacks   position -> chips; hero: the host's position
 *   ante     percent of the big blind, or null; paid: how many places the host's snapshots say are paid
 *   script   position -> 'fold' | 'call' | 'check' | a raise's total (a number above the stack is the whole of it)
 * A position with nothing scripted folds, or checks when it can; what comes after the script is checked or called down.
 * Returns { replay, decisions } as the replay library's readReportGame does, for the host's decisions.
 */
export function playPreflop({ stacks, hero, script, seats, blinds0, ante = null, paid = 1 }) {
  const base = createGame({ aiCount: seats - 1, mode: 'tournament', levelEvery: 1000, startStack: 1000, button: 0, blinds0, replayReveal: 'all', showdownPolicy: 'open',
    ...(ante === null ? {} : { ante: { format: 'bb', bbPercent: ante } }) });
  let state = null;
  for (let button = 0; button < seats && state === null; button += 1) {
    const trial = structuredClone(base);
    trial.button = button;
    const labels = positionsOf(startHand(structuredClone(trial), { deck: newDeck() }).state);
    if (labels.user !== hero) continue;
    for (const seat of trial.seats) seat.stack = stacks[labels[seat.playerId]];
    state = startHand(trial, { deck: newDeck() }).state;
  }
  if (state === null) throw new Error(`nobody seats the host at ${hero}`);
  const labels = positionsOf(state);
  const done = new Set();
  while (!legalFor(state).handOver) {
    const legal = legalFor(state);
    const position = labels[legal.toAct];
    const planned = state.hand.street === 'preflop' && !done.has(position) ? script[position] : undefined;
    done.add(position);
    let action = planned ?? (legal.canCheck ? 'check' : done.size <= seats && !(position in script) ? 'fold' : 'call');
    let amount;
    // (Who has nobody left to raise calls: that is what putting everything in is then.)
    if (typeof action === 'number' && !legal.canRaise) action = legal.canCheck ? 'check' : 'call';
    if (typeof action === 'number') { amount = Math.min(action, legal.maxRaiseTo); action = 'raise'; }
    state = applyAction(state, legal.toAct, action, amount).state;
  }
  const replay = replayRecord(state.lastHand, { reveal: 'all' });
  return { replay, decisions: replay.actions.filter((one) => one.playerId === 'user').map((one) => ({ decisionId: one.decisionId, processStatus: 'available', ...(paid === 1 ? {} : { paidPlaces: paid }) })) };
}
