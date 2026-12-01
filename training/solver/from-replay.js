// A solver spot from one of the host's own played decisions (pure).
//
// `replayPrefix` is the boundary: it copies from the replay DTO only what was
// known when the decision was made (blinds, starting stacks, posts, positions,
// the actions up to and including the decision, the board so far and the
// host's own cards). No other seat's cards, no showdown, no later action,
// later card or result is read, shown or not.
//
// The prefix is then replayed chip by chip. Every recorded pot, price, raise
// cap and board must agree with the replay, every street before the decision
// must be complete, and the decision itself must be an action of the tree the
// spot builds. Anything else is refused: the record is never repaired.
//
// Both ranges are estimates: each player's v3 chart range for the preflop
// line, reweighted by their actions on the earlier streets with the coach's
// public-action likelihoods. The host's own range is estimated the same way,
// because the solver needs the whole range a hand is played with; the host's
// actual hand is not added to it.
import { PREFLOP_ORDERS_V3, trainingPositionV3 } from '../../shared/preflop-key.js';
import { V3_BANDS } from '../../shared/reference-coverage-v3.js';
import { cardInt, classOfCards } from '../../shared/poker-eval.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { BOARD_CARDS, actionIndex } from './tree.js';
import { SOLVED_STREETS, SPOT_LIMITS, SPOT_SCHEMA_VERSION, normalizeSpec, prepareSpot } from './spot.js';
import { treePreset } from './presets.js';
import { preflopSituation, situationKeys } from './preflop.js';

export const HOST_ID = 'user';
// Why a decision cannot be solved.
//   street            not a turn or river decision
//   forced            the engine acted for a player at or before the decision
//   multiway          more than two players saw the flop
//   all-in            nobody can bet any more
//   no-preflop-range  the chart does not cover the preflop line, its sizes, the stack depth or a two-handed table
//   action            the action taken is not part of the modeled game (a fold with nothing to call)
//   evidence          the record is incomplete or does not add up
export const INELIGIBLE = Object.freeze(['street', 'forced', 'multiway', 'all-in', 'no-preflop-range', 'action', 'evidence']);
const STREETS = Object.freeze(['preflop', 'flop', 'turn', 'river']);
const ACTION_KEYS = Object.freeze(['playerId', 'action', 'amount', 'street', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'board', 'decisionId', 'forced']);
const round4 = (value) => Math.round(value * 10000) / 10000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isChips = (value) => Number.isInteger(value) && value >= 0;
const within = (value, [low, high]) => value >= low && value <= high;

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
  if (!STREETS.includes(street)) return null;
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

// Replays the prefix action by action, the decision included, and checks every
// row against the state it was recorded in. Returns the state before each
// action (`before[k]`: chips in, who folded) or null when a row disagrees, a
// street was skipped or a street ended with somebody still to act.
function replayChips(prefix) {
  const contrib = {};
  const streetBet = {};
  for (const [pid, chips] of Object.entries(prefix.startStacks)) {
    if (!isChips(chips) || chips === 0) return null;
    contrib[pid] = 0;
    streetBet[pid] = 0;
  }
  for (const post of prefix.posts) {
    if (!post || !Object.hasOwn(contrib, post.playerId) || !isChips(post.amount) || post.amount > prefix.startStacks[post.playerId] - contrib[post.playerId]) return null;
    contrib[post.playerId] += post.amount;
    streetBet[post.playerId] += post.amount;
  }
  const behind = (pid) => prefix.startStacks[pid] - contrib[pid];
  const folded = new Set();
  let acted = new Set();
  let street = 'preflop';
  let currentBet = Math.max(0, ...Object.values(streetBet));
  // A street is over when everyone still in has either no chips left or has acted and matched the bet.
  const closed = () => Object.keys(contrib).every((pid) => folded.has(pid) || behind(pid) === 0 || (acted.has(pid) && streetBet[pid] === currentBet));
  const before = [];
  for (const action of prefix.actions) {
    const pid = action.playerId;
    if (!Object.hasOwn(contrib, pid) || !STREETS.includes(action.street) || folded.has(pid) || behind(pid) === 0) return null;
    if (action.street !== street) {
      if (STREETS.indexOf(action.street) !== STREETS.indexOf(street) + 1 || !closed()) return null;
      street = action.street;
      for (const key of Object.keys(streetBet)) streetBet[key] = 0;
      currentBet = 0;
      acted = new Set();
    }
    const pot = Object.values(contrib).reduce((sum, chips) => sum + chips, 0);
    const price = Math.min(currentBet - streetBet[pid], behind(pid));
    if (action.potTotal !== pot || action.callAmount !== price) return null;
    if (street !== 'preflop') {
      const shown = Array.isArray(action.board) ? action.board : [];
      if (shown.length !== BOARD_CARDS[street] || shown.some((card, i) => card !== prefix.board[i])) return null;
    }
    before.push({ contrib: { ...contrib }, folded: new Set(folded), pot });
    if (action.action === 'fold') folded.add(pid);
    else if (action.action === 'check') { if (price !== 0) return null; }
    else if (action.action === 'call') {
      if (price === 0 || action.amount !== price) return null;
      contrib[pid] += price;
      streetBet[pid] += price;
    } else if (action.action === 'raise') {
      // A raise records the street total it raises to and the most it could have been; without the cap a shove
      // cannot be told from a raise. Below the minimum it is legal only as an all-in.
      const cap = streetBet[pid] + behind(pid);
      if (!isChips(action.amount) || action.maxRaiseTo !== cap || action.amount <= currentBet || action.amount > cap) return null;
      if (isChips(action.minRaiseTo) && action.amount < action.minRaiseTo && action.amount !== cap) return null;
      contrib[pid] += action.amount - streetBet[pid];
      streetBet[pid] = action.amount;
      currentBet = action.amount;
    } else return null;
    acted.add(pid);
  }
  return before;
}

// The whole preflop action list as one covered situation, or null: an open and
// a call, or an open, a 3-bet and a call, with nothing else but folds, at sizes
// the chart's bands admit. `projected` lists what lies outside the exact bands.
function preflopLine(prefix, seated, bb) {
  const order = PREFLOP_ORDERS_V3[seated];
  // The two-handed chart was built with the big blind in position; on this table the big blind acts first.
  if (!order || seated === 2 || !prefix.positions) return null;
  const positionOf = (pid) => trainingPositionV3(prefix.positions[pid], seated);
  const live = prefix.actions.filter((action) => action.street === 'preflop' && action.action !== 'fold');
  if (live.some((action) => action.action === 'check' || (action.action === 'raise' && action.amount === action.maxRaiseTo))) return null;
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
  const projected = [];
  const sized = (toBb, exact, wider, label) => {
    if (within(toBb, exact)) return true;
    if (!within(toBb, wider)) return false;
    projected.push(label);
    return true;
  };
  const openBb = live[0].amount / bb;
  if (!sized(openBb, V3_BANDS.facingOpenExact, V3_BANDS.facingOpenProjected, 'open-size')) return null;
  const threeBetBb = potType === '3bp' ? live[1].amount / bb : null;
  if (threeBetBb !== null && !sized(threeBetBb, V3_BANDS.threeBetExact, V3_BANDS.threeBetProjected, '3bet-size')) return null;
  return { seated, potType, opener, defender, openerId, defenderId, projected, openBb: round4(openBb), threeBetBb: threeBetBb === null ? null : round4(threeBetBb) };
}

function analyze(prefix, chartOf, tree) {
  if (!SOLVED_STREETS.includes(prefix.street)) return refuse('street');
  // An action the engine took for a player (a timed-out turn) says nothing about a range, on this street or before.
  if (prefix.actions.some((action) => action.forced === true)) return refuse('forced');
  if (!prefix.startStacks || !prefix.blinds || !prefix.hole) return refuse('evidence');
  const bb = prefix.blinds[1];
  if (!Number.isInteger(bb) || bb <= 0) return refuse('evidence');
  const street = prefix.street;
  const board = prefix.board.map((card) => cardInt(card));
  if (board.length !== BOARD_CARDS[street] || board.some((card) => card < 0) || new Set(board).size !== board.length) return refuse('evidence');
  const before = replayChips(prefix);
  if (!before) return refuse('evidence');
  const flopAt = prefix.actions.findIndex((action) => action.street === 'flop');
  const first = prefix.actions.findIndex((action) => action.street === street);
  if (flopAt < 0 || first < 0) return refuse('evidence');
  const dealt = Object.keys(prefix.startStacks);
  const sawFlop = dealt.filter((pid) => !before[flopAt].folded.has(pid));
  if (!sawFlop.includes(HOST_ID)) return refuse('evidence');
  if (sawFlop.length !== 2) return refuse('multiway');
  const villainId = sawFlop.find((pid) => pid !== HOST_ID);
  const start = before[first];
  if (start.folded.has(HOST_ID) || start.folded.has(villainId)) return refuse('evidence');
  const behind = sawFlop.map((pid) => prefix.startStacks[pid] - start.contrib[pid]);
  if (behind.some((chips) => chips <= 0)) return refuse('all-in');
  const pot = start.pot / bb;
  const stack = Math.min(...behind) / bb;
  if (!(pot >= SPOT_LIMITS.minPotBb && pot <= SPOT_LIMITS.maxPotBb && stack >= SPOT_LIMITS.minStackBb && stack <= SPOT_LIMITS.maxStackBb)) return refuse('evidence');

  const situation = preflopLine(prefix, dealt.length, bb);
  if (!situation || ![situation.openerId, situation.defenderId].every((pid) => sawFlop.includes(pid))) return refuse('no-preflop-range');
  const depth = Math.min(...sawFlop.map((pid) => prefix.startStacks[pid])) / bb;
  if (!within(depth, V3_BANDS.deepProjected)) return refuse('no-preflop-range');
  const projected = [...(within(depth, V3_BANDS.deepExact) ? [] : ['depth']), ...situation.projected];
  const charted = preflopSituation(situation, chartOf);
  if (!charted) return refuse('no-preflop-range');

  // Out of position: whichever of the two acted first on the flop.
  const ids = prefix.actions[flopAt].playerId === HOST_ID ? [HOST_ID, villainId] : [villainId, HOST_ID];
  const heroSide = ids.indexOf(HOST_ID);
  const ranges = [];
  for (const pid of ids) {
    const seen = [];
    for (let k = flopAt; k < first; k += 1) {
      const action = prefix.actions[k];
      if (action.playerId !== pid) continue;
      seen.push({ action: action.action, board: action.board.map((card) => cardInt(card)), potTotal: action.potTotal, callAmount: action.callAmount, amount: action.amount });
    }
    const narrowed = reweightRange(pid === situation.openerId ? charted.ranges.opener : charted.ranges.defender, seen);
    if (!narrowed) return refuse('evidence');
    ranges.push(narrowed);
  }

  // The street's actions up to the decision, and the decision itself, as commitments in bb. A raise beyond the
  // shorter stack is the all-in of the modeled game; the amount actually put in is kept beside it.
  const commit = [0, 0];
  const stepOf = (action) => {
    const side = ids.indexOf(action.playerId);
    if (action.action === 'check') return { player: side, kind: 'check' };
    if (action.action === 'fold') return { player: side, kind: 'fold' };
    if (action.action === 'call') { commit[side] = commit[1 - side]; return { player: side, kind: 'call' }; }
    const raw = action.amount / bb;
    const to = Math.min(stack, raw);
    if (!(to > commit[1 - side])) return null;
    commit[side] = to;
    return { player: side, kind: to >= stack ? 'allin' : action.callAmount > 0 ? 'raise' : 'bet', to: round4(to), ...(raw > stack ? { raw: round4(raw) } : {}) };
  };
  const line = [];
  for (let k = first; k < prefix.at; k += 1) {
    const step = stepOf(prefix.actions[k]);
    if (!step || step.kind === 'fold') return refuse('evidence');
    line.push(step);
  }
  const decided = prefix.actions[prefix.at];
  // The engine lets a player fold with nothing to call; the modeled game has no such action.
  if (decided.action === 'fold' && decided.callAmount === 0) return refuse('action');
  const chosen = stepOf(decided);
  if (!chosen || line.length > SPOT_LIMITS.maxLineSteps) return refuse('evidence');

  const hole = prefix.hole;
  if (hole.length !== 2 || hole.some((card) => cardInt(card) < 0 || board.includes(cardInt(card))) || hole[0] === hole[1]) return refuse('evidence');
  const positions = ids.map((pid) => (pid === situation.openerId ? situation.opener : situation.defender));
  const strip = ({ player, kind, to }) => (to === undefined ? { player, kind } : { player, kind, to });
  const sized = ['bet', 'raise', 'allin'].includes(chosen.kind);
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street, board: [...prefix.board], pot: round4(pot), stack: round4(stack), ranges,
    tree: treePreset(tree), line: line.map(strip), observed: sized ? strip(chosen) : null };
  // The decision must be a decision of the tree, and what was done one of its actions.
  let normal;
  let prepared;
  try {
    normal = normalizeSpec(spec);
    prepared = prepareSpot(normal);
  } catch (error) {
    if (error.code === 'SOLVER_TOO_LARGE') throw error;
    return refuse('evidence');
  }
  let node = prepared.tree.root;
  for (const step of prepared.focus.path) node = node.children[step];
  const action = actionIndex(node, chosen, normal.stack);
  if (prepared.focus.player !== heroSide || action < 0) return refuse('action');
  return {
    eligible: true, spec: normal, heroSide, hole: [...hole], line, chosen, path: prepared.focus.path, action,
    spotKeys: charted.spotKeys, seated: situation.seated, positions, potType: situation.potType,
    outside: !(ranges[heroSide][classOfCards(hole)] > 0), projected, depthBb: round4(depth), openBb: situation.openBb, threeBetBb: situation.threeBetBb,
  };
}

function inspect(replay, decisionId, chartOf, tree) {
  const prefix = replayPrefix(replay, decisionId);
  if (!prefix) return refuse('evidence');
  try { return analyze(prefix, chartOf, tree); } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') throw error;
    return refuse('evidence');
  }
}

/**
 * The host's postflop decisions of a hand, each with whether the lab can solve
 * it (judged with the lightest tree). `chartOf` is read to build the ranges
 * the check needs; no range leaves this function.
 */
export function replayDecisions(replay, chartOf) {
  if (!isObject(replay) || !Array.isArray(replay.actions)) return [];
  const rows = [];
  for (const action of replay.actions) {
    if (!isObject(action) || action.playerId !== HOST_ID || typeof action.decisionId !== 'string') continue;
    if (!['flop', 'turn', 'river'].includes(action.street)) continue;
    let result;
    try { result = inspect(replay, action.decisionId, chartOf, 'light'); } catch { result = refuse('evidence'); }
    rows.push({ decisionId: action.decisionId, street: action.street, action: action.action, amount: isChips(action.amount) ? action.amount : 0,
      eligible: result.eligible, reason: result.eligible ? null : result.reason });
  }
  return rows;
}

/**
 * The spot of one host decision: { eligible: false, reason } or
 * { eligible: true, spec, context, hero, spotKeys }. `spec` is in normal form.
 * `hero.line` is the street's actions before the decision, `hero.path` the
 * path they follow in the spot's tree, `hero.chosen` the action taken and
 * `hero.action` its index at that node. A sized choice is the spot's
 * `observed` action, so the tree holds the size actually used next to its
 * preset sizes. Throws SOLVER_TOO_LARGE when the tree preset is too big for
 * the stacks.
 */
export function replaySpot(replay, decisionId, chartOf, { tree = 'standard' } = {}) {
  treePreset(tree);
  const found = inspect(replay, decisionId, chartOf, tree);
  if (!found.eligible) return found;
  const context = { origin: 'replay', handNo: replayPrefix(replay, decisionId).handNo, decisionId, seated: found.seated, potType: found.potType,
    positions: found.positions, tree, openBb: found.openBb, threeBetBb: found.threeBetBb,
    ranges: { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false,
      projected: found.projected.length > 0, projection: found.projected, depthBb: found.depthBb, heroOutside: found.outside } };
  const hero = { side: found.heroSide, hand: found.hole, line: found.line, chosen: found.chosen, path: found.path, action: found.action };
  return { eligible: true, spec: found.spec, context, hero, spotKeys: found.spotKeys };
}
