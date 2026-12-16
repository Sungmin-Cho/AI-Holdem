// The final stacks of a game (issue 426). `end` leaves a game's seats as the open hand left them:
// the blinds, the ante and the bets are out of the stacks and in no seat's, so the stored stacks of
// a game ended inside a hand do not add up to the chips dealt. What every reader of the final
// stacks gives instead, for such a game and only for it, is the stack the open hand began with:
// - a cash game: the starting stack (each hand restores it);
// - a tournament: the last finished hand's end stacks, or the starting stack when none finished;
// - a seat that is out: 0.
// A game ended between hands or after its last hand settled already stores these, and any
// other game is read as stored. Public stacks only; a pure read of the stored state, which is
// never rewritten.

const count = (value) => Number.isSafeInteger(value) && value >= 0;

// A game `end` stopped inside a hand: no hand is open, and a hand was dealt that no finished hand
// covers (the dealt hand's number is past the last finished hand's). A game ended between hands,
// or after its last hand settled (a cash game at its hand limit), has all it stored as final.
// Hand numbers that are not counts cannot say a hand was open: the game is read as stored.
export function endedInsideAHand(state) {
  try {
    if (state?.result !== 'abort' || state.hand) return false;
    // Zero stands for "no finished hand" only where there is no record of one at all.
    const finished = state.lastHand == null ? 0 : state.lastHand.handNo;
    return count(state.handNo) && count(finished) && state.handNo > finished;
  } catch { return false; }
}

/** The final stack of one seat of the game, or null for a game that was ended inside a hand and
 * whose record of the stacks before it cannot be read (a seat missing from the last finished
 * hand, a value that is not a chip count, no starting stack): none is guessed. Any other game:
 * the seat's stored stack, as it is. */
export function finalStackOf(state, seat) {
  if (!endedInsideAHand(state)) return seat.stack;
  // A record whose values cannot even be read (a key that is not a string, a getter that throws)
  // is unreadable, not an error: the summary says null and the views keep the stored stack.
  try { return insideStackOf(state, seat); } catch { return null; }
}

function insideStackOf(state, seat) {
  if (seat.out === true) return 0;
  if (state.config?.mode === 'cash-training') return count(state.config.startStack) ? state.config.startStack : null;
  if (state.lastHand) {
    // Only the hand just before the open one holds the stacks it began with.
    if (state.lastHand.handNo !== state.handNo - 1) return null;
    const { endStacks } = state.lastHand;
    return endStacks && Object.hasOwn(endStacks, seat.playerId) && count(endStacks[seat.playerId]) ? endStacks[seat.playerId] : null;
  }
  // No finished hand: the open hand was the first. A later hand whose predecessor's record
  // is gone is not guessed.
  return state.handNo === 1 && count(state.config?.startStack) ? state.config.startStack : null;
}

/** What a seat shows: its final stack, and its stored stack where the final one cannot be read
 * (a view must hold a chip count; the readers that can say "unknown" use finalStackOf). */
export function shownStackOf(state, seat) {
  return finalStackOf(state, seat) ?? seat.stack;
}
