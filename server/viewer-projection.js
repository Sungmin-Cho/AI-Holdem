import { isDeepStrictEqual } from 'node:util';
import { viewFor, spectatorView } from '../engine/views.js';
import { gameEpochOf, humanIdsOf, validatePrivateEngineState, validateViewsAgainstEngine } from '../publish-contract.js';
import { endedInsideAHand, shownStackOf } from '../shared/final-stacks.js';

export function prepareViewerProjection(engine, view, {publishId, revision} = {}) {
  if (!engine || !isDeepStrictEqual(view, viewFor(engine, 'user'))) return null;
  return {
    projectionAnchor: {gameEpoch:gameEpochOf(engine.sessionToken), stateVersion:engine.stateVersion,
      handNo:engine.handNo, publishId, revision},
    spectatorView:spectatorView(engine),
  };
}

export function restoreViewerProjection(engine, raw) {
  // Restoration is also merged into a running relay during commit recovery.
  // Explicit nulls revoke its old full-card capability on every failed proof.
  const unavailable = {spectatorView:null,projectionAnchor:null};
  const anchor = raw.projectionAnchor;
  if (!engine || !anchor || anchor.gameEpoch !== gameEpochOf(engine.sessionToken)
    || anchor.stateVersion !== engine.stateVersion || anchor.handNo !== engine.handNo
    || !Number.isSafeInteger(anchor.publishId) || anchor.publishId < 1 || anchor.publishId > raw.publishId
    || !Number.isSafeInteger(anchor.revision) || anchor.revision < 1 || anchor.revision > raw.revision) return unavailable;
  const projection = prepareViewerProjection(engine, currentTerminalView(engine, raw.view), anchor);
  if (!projection) return unavailable;
  const views = Object.fromEntries(humanIdsOf(engine.seats).map(id => [id,viewFor(engine,id)]));
  return {...projection, views};
}

/** The host view a snapshot written before issue 426 holds for a game ended inside a hand shows
 * the stacks that hand left in the seats. The same view with the stacks the game shows now is
 * given instead, in memory only, and only when that is exactly the host's view of the game: any
 * other snapshot is as it was written. */
export function currentTerminalView(engine, view) {
  if (!engine || !view || !Array.isArray(view.seats) || !endedInsideAHand(engine)) return view;
  // A snapshot that cannot be compared is opened as it was written, as before.
  try {
    const seats = view.seats.map((seat) => {
      const engineSeat = engine.seats?.find((row) => row.playerId === seat?.playerId);
      return engineSeat ? { ...seat, stack: shownStackOf(engine, engineSeat) } : seat;
    });
    const current = { ...view, seats };
    return isDeepStrictEqual(current, viewFor(engine, 'user')) ? current : view;
  } catch {
    return view;
  }
}

/** #451: a relay that is gone when its game ends leaves a snapshot of a hand still in play. For the
 * app's read of that ended game, the restored UI state with the terminal view the engine's own state
 * makes: the views a publication would carry, held to the check a publication passes, and nothing of
 * the turn that will not come. In memory only, and only for the read of a game without a relay: a
 * relay that starts from such a state would settle its receipts on it. A game that is not over, a
 * snapshot that is already terminal and views that do not pass are given as they were restored, and
 * so is an engine state that is not of the game its loop recorded (`gameToken`): its seats, and the
 * cards in them, may be other people's. */
export function endedGameState(state, engine, gameToken) {
  if (engine?.sessionToken !== gameToken) return state;
  if (engine?.gameOver !== true || state.view?.gameOver === true) return state;
  try {
    validatePrivateEngineState(engine);
    const views = Object.fromEntries(humanIdsOf(engine.seats).map((id) => [id, viewFor(engine, id)]));
    validateViewsAgainstEngine(views, { players: engine.seats, engineState: engine, view: views.user });
    return { ...state, view: views.user, views, spectatorView: spectatorView(engine),
      hint: null, decision: null, turnDeadline: null, resultHold: null, levelClock: null };
  } catch {
    return state;
  }
}
