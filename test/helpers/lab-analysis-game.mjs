// A finished tournament for the tests of its analysis (#545): hands the engine played, read back through the replay library or as
// a replay, in the form the library's readReportGame gives them.
import { createReplayLibrary } from '../../tools/replay-library.js';
import { createOwnedTempDir } from './owned-fixtures.mjs';
import { playPreflop } from './lab-analysis-preflop.mjs';
import { playScriptedHands } from './solver-replay-fixture.mjs';

export const GAME = '33333333-3333-4333-8333-333333333333';
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
/** A single raised pot the host plays to the river from the button: four decisions, the last three of them for two players. */
export const SRP = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
/** Heads-up, ten and fifteen big blinds: the host on the button goes all in or folds. */
export const PUSH = { stacks: { 'BTN/SB': 1000, BB: 1500 }, hero: 'BTN/SB', script: { 'BTN/SB': 1e9, BB: 'fold' }, seats: 2, blinds0: [50, 100] };
export const FOLD = { ...PUSH, script: { 'BTN/SB': 'fold' } };

export async function scripted(hands, options = {}) {
  const { storeDir, gameId } = await playScriptedHands(createOwnedTempDir('lab-analysis-game'), { ...options, hands });
  return (await createReplayLibrary(storeDir).readReportGame(gameId, { budget: { used: 0, limit: 64 * 1024 * 1024 } })).hands;
}
/** Numbers the hands from one, as they were played in one game (a decision's id names its hand). */
export function gameOf(hands, meta = {}) {
  const numbered = hands.map((hand, k) => {
    const renumber = (one) => ({ ...structuredClone(one), decisionId: one.decisionId.replace(/^d-\d+-/, `d-${k + 1}-`) });
    return { replay: { ...structuredClone(hand.replay), handNo: k + 1, actions: hand.replay.actions.map(renumber) }, decisions: hand.decisions.map(renumber) };
  });
  return { meta: { gameId: GAME, mode: 'tournament', status: 'completed', savedAt: '2026-12-26T00:00:00.000Z', seats: 6, ...meta }, hands: numbered, unreadable: 0 };
}
export const pushed = (options) => playPreflop(options);
/** Three-handed on whole big blinds, the host first in and all in. */
export const ICM_PUSH = { stacks: { BTN: 1000, SB: 1500, BB: 2000 }, hero: 'BTN', script: { BTN: 1e9, SB: 'fold', BB: 'fold' }, seats: 3, blinds0: [50, 100] };
