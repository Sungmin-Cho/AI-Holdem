import { isDeepStrictEqual } from 'node:util';
import { viewFor, spectatorView } from '../engine/views.js';
import { gameEpochOf, humanIdsOf } from '../publish-contract.js';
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
