// Fact card for the viewer's own decisions in a replay (learning calibration
// D13): the same deterministic facts the coach and the review read — price,
// stack depth, made hand, draws, equity against random hands — rebuilt from
// the step before the action. Shown after the hand, so equity is fair game.
import { equityFacts, factsLineKo } from '../../shared/decision-facts.js';

/** The engine-shaped decision snapshot for the viewer's action at `index`, or
 * null. The recorded decision (its id, price and pot) and the recorded action
 * (current bet, maximum) are used as they were; seats come from the step before. */
export function replayDecisionSnapshot(model, replay, viewer, index) {
  const step = model?.steps?.[index];
  const prev = model?.steps?.[index - 1];
  if (!step || !prev || step.kind !== 'action' || step.actor !== viewer) return null;
  const holes = replay?.holes?.[viewer];
  if (!Array.isArray(holes) || holes.length !== 2) return null;
  const start = replay.startStacks ?? {};
  const players = Object.keys(prev.stacks ?? {});
  if (!players.includes(viewer)) return null;
  const blinds = Array.isArray(replay.blinds) ? replay.blinds
    : [0, Math.max(0, ...(replay.posts ?? []).map((post) => post.amount))];
  const own = model.steps.filter((row) => row.kind === 'action' && row.actor === viewer).map((row) => row.index);
  const recorded = Array.isArray(replay.decisions) && replay.decisions.length === own.length ? replay.decisions[own.indexOf(index)] : null;
  const action = replay.actions?.[step.actionIndex] ?? {};
  const actorBet = prev.bets[viewer] ?? 0;
  const currentBet = Number.isSafeInteger(action.currentBet) ? action.currentBet
    : Math.max(0, ...players.map((playerId) => prev.bets[playerId] ?? 0));
  const wager = step.verb === 'raise' || step.verb === 'bet';
  // A rules v3 ante (issue 406) left the payer's stack but is no live contribution:
  // it is dead money that every player still in can win, counted once as anteChips.
  const deal = model.steps.find((row) => row.kind === 'deal');
  const anteRows = replay.rulesVersion === 3 && Array.isArray(deal?.antes) ? deal.antes : null;
  const anteOf = (playerId) => (anteRows ?? []).reduce((sum, row) => sum + (row.playerId === playerId ? row.amount : 0), 0);
  return {
    decisionId: recorded?.decisionId ?? `replay-${replay.handNo ?? 0}-${index}`,
    actorId: viewer,
    // The street and each seat's bet on it let the fact line tell a closed decision
    // (no betting after the call) and name the draw chance, as the coach's line does.
    street: action.street ?? step.street,
    blinds,
    holeCards: holes,
    board: prev.board,
    potBefore: Number.isSafeInteger(recorded?.potBefore) ? recorded.potBefore : prev.total,
    ...(anteRows ? { anteChips: anteRows.reduce((sum, row) => sum + row.amount, 0) } : {}),
    currentBet,
    actorBet,
    toCall: Number.isSafeInteger(recorded?.toCall) ? recorded.toCall : Math.min(Math.max(0, currentBet - actorBet), prev.stacks[viewer]),
    maxRaiseTo: Number.isSafeInteger(action.maxRaiseTo) ? action.maxRaiseTo : actorBet + prev.stacks[viewer],
    publicSeats: players.map((playerId) => ({
      playerId,
      stack: prev.stacks[playerId],
      bet: prev.bets[playerId] ?? 0,
      contribution: (start[playerId] ?? 0) - prev.stacks[playerId] - anteOf(playerId),
      folded: prev.folded.includes(playerId),
      allIn: prev.allIn.includes(playerId),
      out: false,
    })),
    chosenAction: wager ? { action: step.verb, amount: step.amount } : { action: step.verb },
  };
}

/** One Korean line for the viewer's action at `index`, or null. The equity
 * uses the decision's own id and the coach's sample count, so the numbers match. */
export function replayFactsLine(model, replay, viewer, index) {
  const snapshot = replayDecisionSnapshot(model, replay, viewer, index);
  if (!snapshot) return null;
  let equityRandom = null;
  try { equityRandom = equityFacts(snapshot); } catch { /* impossible deal: facts without equity */ }
  try { return factsLineKo(snapshot, { equityRandom }); } catch { return null; }
}
