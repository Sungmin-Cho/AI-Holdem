// A solver spot from one of the host's own played decisions (pure).
//
// `replayPrefix` is the boundary: it copies from the replay DTO only what was
// known when the decision was made (blinds, starting stacks, posts, positions,
// the actions up to and including the decision, the board so far and the
// host's own cards). No other seat's cards, no showdown, no later action,
// later card or result is read, shown or not.
//
// Both ranges are estimates: each player's v3 chart range for the preflop
// line, reweighted by their actions on the earlier streets with the coach's
// public-action likelihoods. The host's own range is estimated the same way,
// because the solver needs the whole range a hand is played with.
import { PREFLOP_ORDERS_V3, trainingPositionV3 } from '../../shared/preflop-key.js';
import { V3_BANDS } from '../../shared/reference-coverage-v3.js';
import { cardInt, classOfCards } from '../../shared/poker-eval.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { BOARD_CARDS } from './tree.js';
import { SOLVED_STREETS, SPOT_LIMITS, SPOT_SCHEMA_VERSION } from './spot.js';
import { treePreset } from './presets.js';
import { preflopSituation, situationKeys } from './preflop.js';

export const HOST_ID = 'user';
// Why a decision cannot be solved. `street`: not a turn or river decision.
// `forced`: the engine acted for a player at or before the decision. `multiway`: more than two players
// saw the flop. `all-in`: nobody can bet any more. `no-preflop-range`: the
// chart does not cover the preflop line or the stack depth. `evidence`: the
// record is incomplete or does not add up.
export const INELIGIBLE = Object.freeze(['street', 'forced', 'multiway', 'all-in', 'no-preflop-range', 'evidence']);
// A hand the estimate leaves out still gets a strategy: it enters its range
// with a weight too small to move the opponent's strategy.
export const OUTSIDE_RANGE_WEIGHT = 0.0001;
const STREET_INDEX = Object.freeze({ preflop: 0, flop: 1, turn: 2, river: 3 });
const ACTION_KEYS = Object.freeze(['playerId', 'action', 'amount', 'street', 'potTotal', 'callAmount', 'maxRaiseTo', 'board', 'decisionId', 'forced']);
const round4 = (value) => Math.round(value * 10000) / 10000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isChips = (value) => Number.isInteger(value) && value >= 0;

function refuse(reason) {
  return { eligible: false, reason };
}

/**
 * What was known at one host decision, or null when the decision cannot be
 * found exactly once. The result shares nothing with the DTO.
 */
export function replayPrefix(replay, decisionId) {
  if (!isObject(replay) || !Array.isArray(replay.actions) || typeof decisionId !== 'string') return null;
  const matches = [];
  replay.actions.forEach((action, k) => { if (isObject(action) && action.decisionId === decisionId && action.playerId === HOST_ID) matches.push(k); });
  if (matches.length !== 1) return null;
  const at = matches[0];
  const street = replay.actions[at].street;
  if (!Object.hasOwn(STREET_INDEX, street)) return null;
  const actions = replay.actions.slice(0, at + 1).map((action) => {
    const row = {};
    if (isObject(action)) for (const key of ACTION_KEYS) if (action[key] !== undefined) row[key] = Array.isArray(action[key]) ? [...action[key]] : action[key];
    return row;
  });
  const shown = { preflop: 0, flop: 3, turn: 4, river: 5 }[street];
  return {
    handNo: Number.isInteger(replay.handNo) ? replay.handNo : null,
    blinds: Array.isArray(replay.blinds) ? [...replay.blinds] : null,
    startStacks: isObject(replay.startStacks) ? { ...replay.startStacks } : null,
    posts: Array.isArray(replay.posts) ? replay.posts.map((post) => (isObject(post) ? { playerId: post.playerId, amount: post.amount } : null)) : [],
    positions: isObject(replay.positions) ? { ...replay.positions } : null,
    actions,
    at,
    street,
    board: Array.isArray(replay.board) ? replay.board.slice(0, shown) : [],
    hole: Array.isArray(replay.holes?.[HOST_ID]) ? [...replay.holes[HOST_ID]] : null,
  };
}

// Replays the chips up to (not including) action `stop`, checking every pot the
// engine recorded on the way. Returns null when the record does not add up.
function chipsBefore(prefix, stop) {
  const contrib = {};
  const streetBet = {};
  for (const [pid, chips] of Object.entries(prefix.startStacks)) {
    if (!isChips(chips) || chips === 0) return null;
    contrib[pid] = 0;
    streetBet[pid] = 0;
  }
  for (const post of prefix.posts) {
    if (!post || !Object.hasOwn(contrib, post.playerId) || !isChips(post.amount)) return null;
    contrib[post.playerId] += post.amount;
    streetBet[post.playerId] += post.amount;
  }
  const folded = new Set();
  let street = 'preflop';
  for (let k = 0; k < stop; k += 1) {
    const action = prefix.actions[k];
    if (!Object.hasOwn(contrib, action.playerId) || !Object.hasOwn(STREET_INDEX, action.street)) return null;
    if (STREET_INDEX[action.street] < STREET_INDEX[street] || folded.has(action.playerId)) return null;
    if (action.street !== street) { street = action.street; for (const pid of Object.keys(streetBet)) streetBet[pid] = 0; }
    if (action.potTotal !== Object.values(contrib).reduce((sum, chips) => sum + chips, 0)) return null;
    const pid = action.playerId;
    if (action.action === 'fold') folded.add(pid);
    else if (action.action === 'call') {
      if (!isChips(action.amount) || action.amount === 0) return null;
      contrib[pid] += action.amount;
      streetBet[pid] += action.amount;
    } else if (action.action === 'raise') {
      // A raise records the street total it raises to; without the cap a shove cannot be told from a raise.
      if (!isChips(action.amount) || !isChips(action.maxRaiseTo) || action.amount <= streetBet[pid] || action.amount > action.maxRaiseTo) return null;
      contrib[pid] += action.amount - streetBet[pid];
      streetBet[pid] = action.amount;
    } else if (action.action !== 'check') return null;
    if (contrib[pid] > prefix.startStacks[pid]) return null;
  }
  return { contrib, folded };
}

// The whole preflop action list as one covered situation, or null: an open and
// a call, or an open, a 3-bet and a call, with nothing else but folds.
function preflopLine(prefix, seated) {
  const order = PREFLOP_ORDERS_V3[seated];
  if (!order || !prefix.positions) return null;
  const positionOf = (pid) => trainingPositionV3(prefix.positions[pid], seated);
  const live = prefix.actions.filter((action) => action.street === 'preflop' && action.action !== 'fold');
  const shove = (action) => action.amount === action.maxRaiseTo;
  if (live.some((action) => action.action === 'check' || (action.action === 'raise' && (!isChips(action.maxRaiseTo) || shove(action))))) return null;
  const kinds = live.map((action) => action.action).join(',');
  let potType;
  if (kinds === 'raise,call') potType = 'srp';
  else if (kinds === 'raise,raise,call') potType = '3bp';
  else return null;
  const openerId = live[0].playerId;
  const defenderId = live[1].playerId;
  if (openerId === defenderId || live[live.length - 1].playerId !== (potType === 'srp' ? defenderId : openerId)) return null;
  const opener = positionOf(openerId);
  const defender = positionOf(defenderId);
  if (!opener || !defender || !situationKeys({ seated, potType, opener, defender })) return null;
  return { seated, potType, opener, defender, openerId, defenderId };
}

function analyze(prefix, chartOf) {
  if (!SOLVED_STREETS.includes(prefix.street)) return refuse('street');
  const decided = prefix.actions[prefix.at];
  // An action the engine took for a player (a timed-out turn) says nothing about a range, on this street or before.
  if (prefix.actions.some((action) => action.forced === true)) return refuse('forced');
  if (!prefix.startStacks || !prefix.blinds || !prefix.hole) return refuse('evidence');
  const bb = prefix.blinds[1];
  if (!Number.isInteger(bb) || bb <= 0) return refuse('evidence');
  const street = prefix.street;
  const flopAt = prefix.actions.findIndex((action) => action.street === 'flop');
  const first = prefix.actions.findIndex((action) => action.street === street);
  if (flopAt < 0 || first < 0) return refuse('evidence');
  const flop = chipsBefore(prefix, flopAt);
  const start = chipsBefore(prefix, first);
  if (!flop || !start || !chipsBefore(prefix, prefix.at)) return refuse('evidence');
  const dealt = Object.keys(prefix.startStacks);
  const sawFlop = dealt.filter((pid) => !flop.folded.has(pid));
  if (!sawFlop.includes(HOST_ID)) return refuse('evidence');
  if (sawFlop.length !== 2) return refuse('multiway');
  const villainId = sawFlop.find((pid) => pid !== HOST_ID);
  if (start.folded.has(HOST_ID) || start.folded.has(villainId)) return refuse('evidence');
  const behind = sawFlop.map((pid) => prefix.startStacks[pid] - start.contrib[pid]);
  if (behind.some((chips) => chips <= 0)) return refuse('all-in');
  const pot = Object.values(start.contrib).reduce((sum, chips) => sum + chips, 0) / bb;
  const stack = Math.min(...behind) / bb;
  if (!(pot >= SPOT_LIMITS.minPotBb && pot <= SPOT_LIMITS.maxPotBb && stack >= SPOT_LIMITS.minStackBb && stack <= SPOT_LIMITS.maxStackBb)) return refuse('evidence');

  const seated = dealt.length;
  const situation = preflopLine(prefix, seated);
  if (!situation || ![situation.openerId, situation.defenderId].every((pid) => sawFlop.includes(pid))) return refuse('no-preflop-range');
  const depth = Math.min(...sawFlop.map((pid) => prefix.startStacks[pid])) / bb;
  if (depth < V3_BANDS.deepProjected[0] || depth > V3_BANDS.deepProjected[1]) return refuse('no-preflop-range');
  const charted = preflopSituation(situation, chartOf);
  if (!charted) return refuse('no-preflop-range');

  // Out of position: whichever of the two acted first on the flop.
  const ids = prefix.actions[flopAt].playerId === HOST_ID ? [HOST_ID, villainId] : [villainId, HOST_ID];
  if (!ids.includes(prefix.actions[flopAt].playerId)) return refuse('evidence');
  const heroSide = ids.indexOf(HOST_ID);
  const board = prefix.board.map((card) => cardInt(card));
  if (board.length !== BOARD_CARDS[street] || board.some((card) => card < 0) || new Set(board).size !== board.length) return refuse('evidence');
  const ranges = [];
  for (const pid of ids) {
    const seen = [];
    for (let k = flopAt; k < first; k += 1) {
      const action = prefix.actions[k];
      if (action.playerId !== pid) { if (!ids.includes(action.playerId)) return refuse('evidence'); continue; }
      const shown = Array.isArray(action.board) ? action.board.map((card) => cardInt(card)) : [];
      if (shown.length !== BOARD_CARDS[action.street] || shown.some((card, i) => card !== board[i])) return refuse('evidence');
      if (action.action !== 'check' && (!isChips(action.potTotal) || !isChips(action.callAmount))) return refuse('evidence');
      seen.push({ action: action.action, board: shown, potTotal: action.potTotal, callAmount: action.callAmount, amount: action.amount });
    }
    const narrowed = reweightRange(pid === situation.openerId ? charted.ranges.opener : charted.ranges.defender, seen);
    if (!narrowed) return refuse('evidence');
    ranges.push(narrowed);
  }

  // The street's actions up to the decision, and the decision itself, as commitments in bb.
  const commit = [0, 0];
  const stepOf = (action) => {
    const side = ids.indexOf(action.playerId);
    if (side < 0) return null;
    if (action.action === 'check') return { player: side, kind: 'check' };
    if (action.action === 'fold') return { player: side, kind: 'fold' };
    if (action.action === 'call') { commit[side] = commit[1 - side]; return { player: side, kind: 'call' }; }
    if (action.action !== 'raise' || !isChips(action.amount) || !isChips(action.callAmount)) return null;
    const to = Math.min(stack, action.amount / bb);
    if (!(to > commit[1 - side])) return null;
    commit[side] = to;
    return { player: side, kind: to >= stack ? 'allin' : action.callAmount > 0 ? 'raise' : 'bet', to: round4(to) };
  };
  const line = [];
  for (let k = first; k < prefix.at; k += 1) {
    const step = stepOf(prefix.actions[k]);
    if (!step || step.kind === 'fold') return refuse('evidence');
    line.push(step);
  }
  const chosen = stepOf(decided);
  if (!chosen || line.length > SPOT_LIMITS.maxLineSteps) return refuse('evidence');

  const hole = prefix.hole;
  if (hole.length !== 2 || hole.some((card) => cardInt(card) < 0 || board.includes(cardInt(card))) || hole[0] === hole[1]) return refuse('evidence');
  const heroClass = classOfCards(hole);
  const outside = !(ranges[heroSide][heroClass] >= OUTSIDE_RANGE_WEIGHT);
  if (outside) ranges[heroSide][heroClass] = OUTSIDE_RANGE_WEIGHT;
  const positions = ids.map((pid) => (pid === situation.openerId ? situation.opener : situation.defender));
  return {
    eligible: true, street, board: [...prefix.board], pot: round4(pot), stack: round4(stack), ranges, line, chosen, heroSide, hole: [...hole],
    spotKeys: charted.spotKeys, seated, positions, potType: situation.potType, outside,
    projected: depth < V3_BANDS.deepExact[0] || depth > V3_BANDS.deepExact[1], depthBb: round4(depth),
  };
}

function inspect(replay, decisionId, chartOf) {
  const prefix = replayPrefix(replay, decisionId);
  if (!prefix) return refuse('evidence');
  try { return analyze(prefix, chartOf); } catch { return refuse('evidence'); }
}

/**
 * The host's postflop decisions of a hand, each with whether the lab can solve
 * it. `chartOf` is only asked whether the chart covers the line; no range
 * leaves this function.
 */
export function replayDecisions(replay, chartOf) {
  if (!isObject(replay) || !Array.isArray(replay.actions)) return [];
  const rows = [];
  for (const action of replay.actions) {
    if (!isObject(action) || action.playerId !== HOST_ID || typeof action.decisionId !== 'string') continue;
    if (!['flop', 'turn', 'river'].includes(action.street)) continue;
    const result = inspect(replay, action.decisionId, chartOf);
    rows.push({ decisionId: action.decisionId, street: action.street, action: action.action, amount: isChips(action.amount) ? action.amount : 0,
      eligible: result.eligible, reason: result.eligible ? null : result.reason });
  }
  return rows;
}

/** The chart keys a decision's spot would read, or null when it is not eligible. Read before any range is released. */
export function replaySpotKeys(replay, decisionId, chartOf) {
  const found = inspect(replay, decisionId, chartOf);
  return found.eligible ? found.spotKeys : null;
}

/**
 * The spot of one host decision: { eligible: false, reason } or
 * { eligible: true, spec, context, hero, spotKeys }. `hero.line` is the
 * street's actions before the decision (the path to the decision node) and
 * `hero.chosen` the action taken; a sized choice is the spot's `observed`
 * action, so the tree holds the size actually used.
 */
export function replaySpot(replay, decisionId, chartOf, { tree = 'standard' } = {}) {
  const config = treePreset(tree);
  const found = inspect(replay, decisionId, chartOf);
  if (!found.eligible) return found;
  const sized = ['bet', 'raise', 'allin'].includes(found.chosen.kind);
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street: found.street, board: found.board, pot: found.pot, stack: found.stack,
    ranges: found.ranges, tree: config, line: found.line, observed: sized ? found.chosen : null };
  const context = { origin: 'replay', handNo: replayPrefix(replay, decisionId).handNo, decisionId, seated: found.seated, potType: found.potType,
    positions: found.positions, tree,
    ranges: { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false,
      projected: found.projected, depthBb: found.depthBb, heroOutside: found.outside } };
  const hero = { side: found.heroSide, hand: found.hole, line: found.line, chosen: found.chosen };
  return { eligible: true, spec, context, hero, spotKeys: found.spotKeys };
}
