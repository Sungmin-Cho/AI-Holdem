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
import { rulesOfRecord } from '../../shared/hand-replay.js';
import { PREFLOP_ORDERS_V3, trainingPositionV3 } from '../../shared/preflop-key.js';
import { V3_BANDS } from '../../shared/reference-coverage-v3.js';
import { HAND_CLASSES, cardInt, classOfCards } from '../../shared/poker-eval.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { BOARD_CARDS, actionIndex } from './tree.js';
import { SOLVED_STREETS, SPOT_LIMITS, SPOT_SCHEMA_VERSION, normalizeSpec, normalizeSpotFields, prepareSpot } from './spot.js';
import { treePreset } from './presets.js';
import { lazyTree, prepareKernelSpot } from './kernel-tree.js';
import { preflopSituation, situationKeys } from './preflop.js';
import { flopEndsOf, hundredthsOf, rangeOfReach, treeLine } from '../preflop-solver/flop-ends.js';
import { POT_NAMES } from '../preflop-solver/solved-ends.js';

export const HOST_ID = 'user';
// The streets whose decisions become spots. (The lab solves preset flops too, spot.js SOLVED_STREETS.) A caller may name
// others: a played hand's flop decisions are the lab's own list and spot, said inside its gate (#445 PR-D, FLOP_STREETS).
export const REPLAY_STREETS = Object.freeze(['turn', 'river']);
export const FLOP_STREETS = Object.freeze(['flop']);
// Why a decision cannot be solved.
//   street            not a turn or river decision
//   forced            the engine acted for a player at or before the decision
//   multiway          more than two players saw the flop
//   all-in            nobody can bet any more
//   no-preflop-range  the chart does not cover the preflop line, its sizes, the stack depth or a two-handed table
//   action            the action taken is not part of the modeled game (a fold with nothing to call)
//   limit             the street's line is longer than the model takes (more raises than it follows)
//   legacy            the hand was recorded under the engine's earlier rules (before rules v2), which this replay does not mirror
//   evidence          the record is incomplete or does not add up
//   ante              the hand was played with a big-blind ante (rules v3, issue 406) and the caller did not ask for one
// and, only for who asks for a solve's ranges (`solved`, #498 PR-C3):
//   no-solved-range   the preflop line, its sizes, the stacks, the blinds or the ante are none a solve of the lab has
//   preflop-unsolved  there is no finished solve of the hand's game yet (`preflop` says which)
//   (and what whoever looks for the solve says of one that is no source: tools/lab-service.js `preflop-unconverged`)
//
// Whoever asks for a solve's ranges (`{ solved }`) has hands of a two-seat table, which the chart does not cover, with or without an ante: the two
// ranges are what a finished preflop solve of the hand's own stacks and ante reaches the flop with. The pot, the stacks and all that follows are
// the hand's.
//
// Whoever asks for ante hands (`{ ante: true }`: the tournament analysis, #545 PR-C, and the lab's hand tab, #587) has them
// replayed with the ante the big blind paid as dead money: it is in the pot and in nobody's bet. The ranges stay the chart's,
// which knows no ante; the spot's context says so (`projection` names 'ante'). The hand may then be a reduced one, without the
// ledger of its end. Where the chart has the line of an ante hand and only the depth of its stacks leaves it without a range
// (`no-preflop-range`), that depth is said with it, `depthBb`, for it is not the ante that does. (A line or a size the chart does
// not have, and a two-handed table, have no range at any depth: nothing is said of theirs.)
export const INELIGIBLE = Object.freeze(['street', 'forced', 'multiway', 'all-in', 'no-preflop-range', 'action', 'limit', 'legacy', 'evidence', 'ante']);
const STREETS = Object.freeze(['preflop', 'flop', 'turn', 'river']);
export const ACTION_KEYS = Object.freeze(['playerId', 'action', 'amount', 'street', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'currentBet', 'board', 'decisionId', 'forced']);
// What a rules-v2 action row always carries (engine/hand.js applyAction). A v2 row without one of them is damaged.
const V2_ROW = Object.freeze(['decisionId', 'amount', 'street', 'potTotal', 'callAmount', 'minRaiseTo', 'maxRaiseTo', 'currentBet', 'board']);
const round4 = (value) => Math.round(value * 10000) / 10000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isChips = (value) => Number.isInteger(value) && value >= 0;
const within = (value, [low, high]) => value >= low && value <= high;

function refuse(reason) {
  return { eligible: false, reason };
}

/**
 * What was known at one host decision, or null when the decision cannot be
 * found exactly once. The result shares nothing with the DTO. With `ante`, a
 * hand of rules v3 has its ante rows too (`antes`), and is checked as a hand in
 * play is: by its blinds and its ante, not by how it ended.
 */
export function replayPrefix(replay, decisionId, { ante = false } = {}) {
  if (!isObject(replay) || !Array.isArray(replay.actions) || typeof decisionId !== 'string') return null;
  // The record contract every reader shares (issue 406): an unknown rules version, an ante
  // row on a hand of other rules or a malformed one leaves no prefix to read.
  let rules;
  try { rules = rulesOfRecord(replay, { live: ante }); } catch { return null; }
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
    rulesVersion: replay.rulesVersion === 2 || replay.rulesVersion === 3 ? replay.rulesVersion : null,
    button: typeof replay.button === 'string' ? replay.button : null,
    blinds: Array.isArray(replay.blinds) ? [...replay.blinds] : null,
    startStacks: isObject(replay.startStacks) ? { ...replay.startStacks } : null,
    posts: Array.isArray(replay.posts) ? replay.posts.map((post) => (isObject(post) ? { playerId: post.playerId, amount: post.amount, ...(post.allIn === undefined ? {} : { allIn: post.allIn }) } : null)) : [],
    ...(ante && rules.antes ? { antes: rules.antes } : {}),
    positions: isObject(replay.positions) ? { ...replay.positions } : null,
    actions,
    at,
    street,
    board: Array.isArray(replay.board) ? replay.board.slice(0, shown) : [],
    hole: Array.isArray(replay.holes?.[HOST_ID]) ? [...replay.holes[HOST_ID]] : null,
  };
}

// Seats clockwise from the button, read from the engine's position labels (BTN, SB, BB, UTG, UTG+n, CO; heads-up
// BTN/SB and BB). Null when the labels are not exactly one table.
function seatOrder(positions, pids) {
  const n = pids.length;
  if (!positions || n < 2) return null;
  const rank = (label) => {
    if (n === 2) return label === 'BTN/SB' ? 0 : label === 'BB' ? 1 : -1;
    if (label === 'BTN') return 0;
    if (label === 'SB') return 1;
    if (label === 'BB') return 2;
    if (label === 'CO') return n >= 5 ? n - 1 : -1;
    if (label === 'UTG') return n >= 4 ? 3 : -1;
    const later = /^UTG\+([1-9])$/.exec(label ?? '');
    return later && 3 + Number(later[1]) < n - 1 ? 3 + Number(later[1]) : -1;
  };
  const order = new Array(n).fill(null);
  for (const pid of pids) {
    const at = rank(positions[pid]);
    if (at < 0 || order[at] !== null) return null;
    order[at] = pid;
  }
  return order;
}

/**
 * Replays the prefix the way the engine played it (engine/hand.js, rules v2): the blinds, who is to act, what they
 * must match, the minimum and maximum raise, short all-ins that do or do not reopen the betting, and when a street
 * closes. Every row must be the action of the player whose turn it was, on the street the hand was on, with the
 * pot, price, raise bounds and board the engine recorded there. Returns the state before each action
 * (`before[k]`: chips in, stacks, who folded) or null as soon as a row disagrees: a missing check, an action out of
 * turn, an action after the street closed, a wrong amount.
 *
 * Whatever a row says is checked against the replay, whether or not anything else depends on it: the bet to match,
 * the board (none before the flop), a blind post's all-in mark, and the engine's decision id (hand, street and place
 * in the hand; no two rows share one). A record that says it follows rules v2 must carry every field a v2 row has.
 *
 * With `ante`, a hand of rules v3 is replayed as well: they are v2's and the ante, which the big blind pays from what its
 * blind left. It is dead money: in the pot, and in no player's `contrib`.
 */
export function replayChips(prefix, { ante = false } = {}) {
  return replayOf(prefix, null, ante);
}
function replayOf(prefix, trace, ante) {
  const { before, failedAt } = replayRows(prefix, trace, ante);
  return failedAt === null ? before : null;
}
// The replay itself: the states before the rows that agree, and the first row that does not (-1: the table or the
// blinds; null: every row agrees).
function replayRows(prefix, trace = null, ante = false) {
  if (trace) trace.replays = (trace.replays ?? 0) + 1;
  const wrong = (at, before = []) => ({ before, failedAt: at });
  // Dead money is replayed for who asks for it (issue 406): else only a record of the rules before the ante
  // (none named, or 2) with no ante rows is; rules 3 and unknown versions are not.
  const paysAnte = ante && prefix.rulesVersion === 3;
  if ((prefix.rulesVersion != null && prefix.rulesVersion !== 2 && !paysAnte) || Object.hasOwn(prefix, 'antes') !== paysAnte) return wrong(-1);
  const strict = prefix.rulesVersion === 2 || paysAnte;
  const pids = Object.keys(prefix.startStacks ?? {});
  const order = seatOrder(prefix.positions, pids);
  const blinds = prefix.blinds;
  if (!order || !Array.isArray(blinds) || !blinds.every((chips) => Number.isInteger(chips) && chips > 0)) return wrong(-1);
  // The record names its button twice: as a seat, and by the position labels. They must be one player.
  if (strict ? prefix.button !== order[0] : prefix.button != null && prefix.button !== order[0]) return wrong(-1);
  const n = order.length;
  const [sb, bb] = blinds;
  const stack = {};
  const bets = {};
  const contrib = {};
  for (const pid of order) {
    if (!isChips(prefix.startStacks[pid]) || prefix.startStacks[pid] === 0) return wrong(-1);
    stack[pid] = prefix.startStacks[pid];
    bets[pid] = 0;
    contrib[pid] = 0;
  }
  const folded = new Set();
  const allIn = new Set();
  const put = (pid, chips) => { stack[pid] -= chips; bets[pid] += chips; contrib[pid] += chips; if (stack[pid] === 0) allIn.add(pid); };
  // Heads-up the button posts the small blind.
  const sbAt = n === 2 ? 0 : 1;
  const bbAt = (sbAt + 1) % n;
  const posts = prefix.posts ?? [];
  if (posts.length !== 2) return wrong(-1);
  for (const [k, at, blind] of [[0, sbAt, sb], [1, bbAt, bb]]) {
    const pid = order[at];
    if (!posts[k] || posts[k].playerId !== pid || posts[k].amount !== Math.min(stack[pid], blind)) return wrong(-1);
    put(pid, posts[k].amount);
    // A post says whether it took the whole stack.
    if (strict ? typeof posts[k].allIn !== 'boolean' : posts[k].allIn !== undefined && typeof posts[k].allIn !== 'boolean') return wrong(-1);
    if (posts[k].allIn !== undefined && posts[k].allIn !== (stack[pid] === 0)) return wrong(-1);
  }
  // The ante comes out of what the blind left. (Whose it is and what it may be, rulesOfRecord has said by the second post.)
  let dead = 0;
  if (paysAnte) for (const { playerId: payer, amount } of prefix.antes) { dead = amount; stack[payer] -= amount; }
  let street = 'preflop';
  let currentBet = bb;
  let lastRaise = bb;
  let acted = new Set();
  let actedAt = {};
  let toAct = (bbAt + 1) % n;

  const inPot = () => order.filter((pid) => !folded.has(pid));
  const canPut = (pid) => !folded.has(pid) && !allIn.has(pid) && stack[pid] > 0;
  const actionable = () => order.filter(canPut);
  // The lone player still able to act never has to match more than another player in the pot has bet.
  const toMatch = (pid) => {
    const able = actionable();
    if (able.length !== 1 || able[0] !== pid) return currentBet;
    const others = inPot().filter((id) => id !== pid).map((id) => bets[id]);
    return others.length ? Math.min(currentBet, Math.max(...others)) : currentBet;
  };
  const needs = (at) => {
    const pid = order[at];
    if (!canPut(pid)) return false;
    const matched = bets[pid] >= toMatch(pid);
    if (actionable().length === 1) return !matched;
    return !(acted.has(pid) && matched);
  };
  const nextNeeding = (from) => { for (let step = 1; step <= n; step += 1) { const at = (from + step) % n; if (needs(at)) return at; } return wrong(-1); };
  const closed = () => {
    if (inPot().length <= 1) return true;
    const able = actionable();
    if (able.length === 0) return true;
    if (able.length === 1) return bets[able[0]] >= toMatch(able[0]);
    return able.every((pid) => acted.has(pid) && bets[pid] >= currentBet);
  };
  const mark = (pid) => { acted.add(pid); actedAt[pid] = currentBet; };

  const before = [];
  const ids = new Set();
  let row = -1;
  let over = false;
  for (const action of prefix.actions) {
    row += 1;
    if (over || toAct === null || !needs(toAct)) return wrong(row, before);
    const pid = order[toAct];
    if (action.playerId !== pid || action.street !== street) return wrong(row, before);
    if (strict && V2_ROW.some((key) => action[key] === undefined)) return wrong(row, before);
    // The engine names a decision by its hand, its street and its place in the hand.
    if (action.decisionId !== undefined) {
      if (ids.has(action.decisionId)) return wrong(row, before);
      ids.add(action.decisionId);
      if (strict && action.decisionId !== `d-${prefix.handNo}-${street}-${row}`) return wrong(row, before);
    }
    if (action.currentBet !== undefined && action.currentBet !== currentBet) return wrong(row, before);
    const pot = order.reduce((sum, id) => sum + contrib[id], dead);
    const mine = bets[pid];
    const owed = Math.max(0, toMatch(pid) - mine);
    const price = Math.min(owed, stack[pid]);
    const minRaiseTo = currentBet + lastRaise;
    const maxRaiseTo = mine + stack[pid];
    if (action.potTotal !== pot || action.callAmount !== price) return wrong(row, before);
    if (action.minRaiseTo !== undefined && action.minRaiseTo !== minRaiseTo) return wrong(row, before);
    if (action.maxRaiseTo !== undefined && action.maxRaiseTo !== maxRaiseTo) return wrong(row, before);
    if (street !== 'preflop') {
      const shown = Array.isArray(action.board) ? action.board : [];
      if (shown.length !== BOARD_CARDS[street] || shown.some((card, k) => card !== prefix.board[k])) return wrong(row, before);
    } else if (action.board !== undefined && !(Array.isArray(action.board) && action.board.length === 0)) return wrong(row, before);
    before.push({ contrib: { ...contrib }, stack: { ...stack }, folded: new Set(folded), pot });
    // A fold and a check move no chips, and the record must say so.
    if ((action.action === 'fold' || action.action === 'check') && action.amount !== undefined && action.amount !== 0) return wrong(row, before);
    if (action.action === 'fold') { folded.add(pid); mark(pid); }
    else if (action.action === 'check') { if (owed !== 0) return wrong(row, before); mark(pid); }
    else if (action.action === 'call') {
      if (owed === 0 || price <= 0 || action.amount !== price) return wrong(row, before);
      put(pid, price);
      mark(pid);
    } else if (action.action === 'raise') {
      // Both bounds must be on the record: without the cap a shove cannot be told from a raise.
      if (action.minRaiseTo === undefined || action.maxRaiseTo === undefined || !isChips(action.amount)) return wrong(row, before);
      const blocked = acted.has(pid) && currentBet - (actedAt[pid] ?? currentBet) < lastRaise;
      const answered = actionable().some((id) => id !== pid);
      if (blocked || !answered || maxRaiseTo <= currentBet) return wrong(row, before);
      if (minRaiseTo > maxRaiseTo ? action.amount !== maxRaiseTo : action.amount < minRaiseTo || action.amount > maxRaiseTo) return wrong(row, before);
      const by = action.amount - currentBet;
      const full = action.amount >= currentBet + lastRaise;
      put(pid, action.amount - mine);
      currentBet = action.amount;
      if (full) { lastRaise = by; acted = new Set([pid]); actedAt = { [pid]: action.amount }; } else mark(pid);
    } else return wrong(row, before);
    // What the engine does after an action.
    if (inPot().length <= 1) { over = true; continue; }
    if (!closed()) { toAct = nextNeeding(toAct); continue; }
    if (actionable().length <= 1 || street === 'river') { over = true; continue; }
    street = STREETS[STREETS.indexOf(street) + 1];
    for (const id of order) bets[id] = 0;
    currentBet = 0;
    lastRaise = bb;
    acted = new Set();
    actedAt = {};
    toAct = nextNeeding(0);
  }
  return { before, failedAt: null };
}

// The chart's ranges of a hand at the flop: { rangeOf, positionOf (by player), spotKeys, seated, potType, projected, depth, openBb, threeBetBb }; null
// when the chart does not cover it, { reason, depthBb } when that is for the depth of an ante hand's stacks alone.
function chartSource(prefix, { dealt, sawFlop, bb }, chartOf) {
  const situation = preflopLine(prefix, dealt.length, bb);
  if (!situation || ![situation.openerId, situation.defenderId].every((pid) => sawFlop.includes(pid))) return null;
  // The chart has the line and its sizes (every situation of `preflopLine` is one of its own): what is left to keep the hand without
  // a range is how deep the two were. (Said as it is: rounded, a chip less than the chart begins at would read as where it begins.)
  const depth = Math.min(...sawFlop.map((pid) => prefix.startStacks[pid])) / bb;
  if (!within(depth, V3_BANDS.deepProjected)) return prefix.rulesVersion === 3 ? { reason: 'no-preflop-range', depthBb: depth } : null;
  // (The chart is of a game without an ante, whatever this one's was.)
  const projected = [...(within(depth, V3_BANDS.deepExact) ? [] : ['depth']), ...(prefix.rulesVersion === 3 ? ['ante'] : []), ...situation.projected];
  const charted = preflopSituation(situation, chartOf);
  if (!charted) return null;
  return { rangeOf: (pid) => (pid === situation.openerId ? charted.ranges.opener : charted.ranges.defender), positionOf: (pid) => (pid === situation.openerId ? situation.opener : situation.defender),
    spotKeys: charted.spotKeys, seated: situation.seated, potType: situation.potType, projected, depth, openBb: situation.openBb, threeBetBb: situation.threeBetBb };
}

const ANY_HAND = Object.freeze({ reachOf: () => [0, 1].map(() => new Float64Array(HAND_CLASSES.length).fill(1)), originOf: () => ({}) });
const SOLVED_BB = Object.freeze({ least: 1500, most: 10000 }); // the stacks a preflop solve takes, in hundredths of a big blind
/**
 * A finished preflop solve's ranges of a heads-up hand at the flop, in the form of chartSource with `solved` (what was played and what was solved),
 * or { reason } (`preflop-unsolved` with `preflop`, the game to solve). `solved`: { treeOf(game), the tree of the game's solve; find(game), its
 * finished result as { reachOf (history → each seat's class reach), originOf (history → what the spot says of the solve) }, { reason } for one that is
 * no source, or null }, a game being { stacksBb: [small blind, big blind], anteBbPercent }. Without `find` nothing is looked for: whether the hand could
 * have one is judged with every hand in both ranges (the list of a hand's decisions).
 */
function solvedSource(prefix, { dealt, sawFlop, bb, flopAt }, solved) {
  const none = { reason: 'no-solved-range' };
  const seatOf = (pid) => (prefix.positions?.[pid] === 'BTN/SB' ? 0 : prefix.positions?.[pid] === 'BB' ? 1 : -1);
  if (dealt.length !== 2 || dealt.some((pid) => seatOf(pid) < 0) || prefix.blinds[0] * 2 !== bb) return none;
  const ante = (prefix.antes ?? []).reduce((sum, { amount }) => sum + amount, 0);
  if ((BigInt(ante) * 100n) % BigInt(bb) !== 0n) return none;
  const anteBbPercent = Number((BigInt(ante) * 100n) / BigInt(bb));
  if (anteBbPercent !== 0 && !(anteBbPercent >= 10 && anteBbPercent <= 100)) return none;
  const pids = [0, 1].map((seat) => dealt.find((pid) => seatOf(pid) === seat));
  const starts = pids.map((pid) => hundredthsOf(prefix.startStacks[pid], bb));
  if (Math.min(...starts) < SOLVED_BB.least || Math.min(...starts) > SOLVED_BB.most) return none;
  const stacks = starts.map((x) => Math.min(x, SOLVED_BB.most));
  const game = { stacksBb: stacks.map((x) => x / 100), anteBbPercent };
  const tree = solved.treeOf(game);
  const line = treeLine(tree, prefix.actions.slice(0, flopAt).map((action) => ({ seat: seatOf(action.playerId), action: action.action, to: action.amount, allIn: action.action === 'raise' && action.amount === action.maxRaiseTo })), bb);
  if (line === null) return none;
  const result = solved.find === undefined ? ANY_HAND : solved.find(game);
  if (result === null) return { reason: 'preflop-unsolved', preflop: game };
  if (result.reason !== undefined) return { reason: result.reason };
  const end = flopEndsOf(tree).find(({ history }) => history === line.history);
  const ranges = result.reachOf(line.history).map(rangeOfReach);
  if (ranges.some((range) => Object.keys(range).length === 0)) throw emptyRange();
  const projected = [...(starts.some((x) => x > SOLVED_BB.most) ? ['stack'] : []), ...line.projected];
  return { rangeOf: (pid) => ranges[seatOf(pid)], positionOf: (pid) => ['SB', 'BB'][seatOf(pid)], spotKeys: [], seated: 2, potType: POT_NAMES[end.potType], projected,
    depth: Math.min(...sawFlop.map((pid) => prefix.startStacks[pid])) / bb, openBb: null, threeBetBb: null,
    // (What was played is said in chips beside what was solved in big blinds: who tells the two compares and rounds them, once, in whole numbers.)
    solved: { origin: result.originOf(line.history), raises: line.raises,
      stacks: pids.map((pid, seat) => ({ position: ['SB', 'BB'][seat], chips: prefix.startStacks[pid], solved: stacks[seat] / 100 })), end: { pot: end.pot / 100, behind: end.behind / 100 } } };
}

const emptyRange = () => Object.assign(new Error('a range of the solve has no hand left'), { code: 'SOLVER_RANGE_EMPTY' });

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

// `memo` (one per hand) keeps the ranges at the start of a street: every decision of that street shares them.
function analyze(prefix, chartOf, tree, memo = null, trace = null, streets = REPLAY_STREETS, ante = false, solved = null) {
  // An ante hand nobody asked for is refused whatever the street.
  if (prefix.rulesVersion === 3 && !ante) return refuse('ante');
  if (!streets.includes(prefix.street)) return refuse('street');
  // An action the engine took for a player (a timed-out turn) says nothing about a range, on this street or before.
  if (prefix.actions.some((action) => action.forced === true)) return refuse('forced');
  if (!prefix.startStacks || !prefix.blinds || !prefix.hole) return refuse('evidence');
  const bb = prefix.blinds[1];
  if (!Number.isInteger(bb) || bb <= 0) return refuse('evidence');
  const street = prefix.street;
  const board = prefix.board.map((card) => cardInt(card));
  if (board.length !== BOARD_CARDS[street] || board.some((card) => card < 0) || new Set(board).size !== board.length) return refuse('evidence');
  // The mirror below is of the engine's rules v2 (and v3, which adds the ante); a hand recorded under the earlier rules is not
  // replayed by it.
  if (prefix.rulesVersion !== 2 && prefix.rulesVersion !== 3) return refuse('legacy');
  // One replay of the hand serves all its decisions: a prefix agrees when the first row that does not comes later.
  const whole = memo?.get('chips');
  const before = whole && prefix.at <= whole.upTo ? (whole.failedAt === null || whole.failedAt > prefix.at ? whole.before : null) : replayOf(prefix, trace, ante);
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
  const behind = sawFlop.map((pid) => start.stack[pid]);
  if (behind.some((chips) => chips <= 0)) return refuse('all-in');
  const pot = start.pot / bb;
  const stack = Math.min(...behind) / bb;
  if (!(pot >= SPOT_LIMITS.minPotBb && pot <= SPOT_LIMITS.maxPotBb && stack >= SPOT_LIMITS.minStackBb && stack <= SPOT_LIMITS.maxStackBb)) return refuse('evidence');

  const source = solved === null ? chartSource(prefix, { dealt, sawFlop, bb }, chartOf) : solvedSource(prefix, { dealt, sawFlop, bb, flopAt }, solved);
  if (source === null) return refuse('no-preflop-range');
  if (source.reason !== undefined) return { ...refuse(source.reason), ...(source.preflop === undefined ? {} : { preflop: source.preflop }), ...(source.depthBb === undefined ? {} : { depthBb: source.depthBb }) };

  // Out of position: whichever of the two acted first on the flop.
  const ids = prefix.actions[flopAt].playerId === HOST_ID ? [HOST_ID, villainId] : [villainId, HOST_ID];
  const heroSide = ids.indexOf(HOST_ID);
  let ranges = memo?.get(street) ?? null;
  if (!ranges) {
    ranges = [];
    for (const pid of ids) {
      const seen = [];
      for (let k = flopAt; k < first; k += 1) {
        const action = prefix.actions[k];
        if (action.playerId !== pid) continue;
        seen.push({ action: action.action, board: action.board.map((card) => cardInt(card)), potTotal: action.potTotal, callAmount: action.callAmount, amount: action.amount });
      }
      // (A solve's range is taken as it is until something has been seen of the player since: reweighting brings the largest weight to 1 even with
      // nothing seen, which the chart's ranges have always had.)
      const narrowed = solved !== null && seen.length === 0 ? source.rangeOf(pid) : reweightRange(source.rangeOf(pid), seen, { memo: true });
      // (A solve's range with no hand left on the board is the solve's trouble: what was seen came from a replay that holds.)
      if (!narrowed) { if (solved !== null) throw emptyRange(); return refuse('evidence'); }
      ranges.push(narrowed);
    }
    memo?.set(street, ranges);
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
  if (!chosen) return refuse('evidence');
  if (line.length > SPOT_LIMITS.maxLineSteps) return refuse('limit');

  const hole = prefix.hole;
  if (hole.length !== 2 || hole.some((card) => cardInt(card) < 0 || board.includes(cardInt(card))) || hole[0] === hole[1]) return refuse('evidence');
  const positions = ids.map((pid) => source.positionOf(pid));
  const strip = ({ player, kind, to }) => (to === undefined ? { player, kind } : { player, kind, to });
  const sized = ['bet', 'raise', 'allin'].includes(chosen.kind);
  const flop = street === 'flop';
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street, board: [...prefix.board], pot: round4(pot), stack: round4(stack), ranges,
    tree: treePreset(tree, flop ? 'flop' : null), line: line.map(strip), observed: sized ? strip(chosen) : null };
  // The decision must be a decision of the tree, and what was done one of its actions.
  let normal;
  let focus;
  let root;
  // A flop decision's spot has its line and the action taken: no lab spot of a preset has those, and its whole tree is not
  // built. It is prepared as the kernel prepares it (its templates, the tree made as it is read); how large it is, the
  // actions of those templates say (flop-limits.js kernelShape, the lab's).
  try {
    if (flop) {
      normal = normalizeSpotFields(spec, SOLVED_STREETS);
      const kernelSpot = prepareKernelSpot(normal, { maxBytes: Infinity });
      ({ focus } = kernelSpot);
      root = lazyTree(kernelSpot).root;
    } else {
      normal = normalizeSpec(spec);
      const prepared = prepareSpot(normal);
      ({ focus } = prepared);
      root = prepared.tree.root;
    }
  } catch (error) {
    // (A range of a solve that the board leaves no hand of is the solve's, not the record's.)
    if (error.code === 'SOLVER_TOO_LARGE' || (solved !== null && error.code === 'SOLVER_RANGE_EMPTY')) throw error;
    return refuse('evidence');
  }
  let node = root;
  for (const step of focus.path) node = node.children[step];
  const action = actionIndex(node, chosen, normal.stack);
  if (focus.player !== heroSide || action < 0) return refuse('action');
  return {
    eligible: true, spec: normal, heroSide, hole: [...hole], line, chosen, path: focus.path, action,
    spotKeys: source.spotKeys, seated: source.seated, positions, potType: source.potType,
    // Whether the solve holds the host's hand is read from the ranges the solve will use (weights below 0.0001 are gone).
    outside: !(normal.ranges[heroSide][classOfCards(hole)] > 0), projected: source.projected, depthBb: round4(source.depth), openBb: source.openBb, threeBetBb: source.threeBetBb,
    ...(solved === null ? {} : { solved: { ...source.solved, blind: bb, flop: { pot: before[flopAt].pot, behind: Math.min(...sawFlop.map((pid) => before[flopAt].stack[pid])) }, start: { pot: start.pot, behind: Math.min(...behind) } } }),
  };
}

function inspect(replay, decisionId, chartOf, tree, memo = null, trace = null, streets = REPLAY_STREETS, ante = false, solved = null) {
  const prefix = replayPrefix(replay, decisionId, { ante });
  if (!prefix) return refuse('evidence');
  try { return analyze(prefix, chartOf, tree, memo, trace, streets, ante, solved); } catch (error) {
    // (A solve's own trouble is not the record's: its empty range, or a tree that is not its result's.)
    if (error?.code === 'SOLVER_TOO_LARGE' || (solved !== null && (error?.code === 'SOLVER_RANGE_EMPTY' || error?.code === 'PREFLOP_INTERNAL'))) throw error;
    return refuse('evidence');
  }
}

/**
 * The host's postflop decisions of a hand, each with whether the lab can solve
 * it (judged with the lightest tree). `chartOf` is read to build the ranges
 * the check needs; no range leaves this function. The hand's chips are
 * replayed once for the whole list (`trace.replays` counts, for the tests);
 * each eligible decision still builds its tree here. On a hand at the replay
 * library's size limit (256 KiB) the whole list took about 125 ms (#360), so a
 * caller that must stay responsive takes the rows one at a time from
 * `replayDecisionRows` (the first row carries the hand's one replay, every
 * other one at most one decision's tree).
 */
export function replayDecisions(replay, chartOf, options) {
  return [...replayDecisionRows(replay, chartOf, options)];
}

/**
 * The rows of `replayDecisions`, one at a time. `streets`: those whose decisions may be eligible (REPLAY_STREETS). `ante`: a hand
 * with a big-blind ante is taken too, and a row of one that only its depth leaves without a range says that depth (`depthBb`). `solved`: whether
 * each may be asked for with a preflop solve's ranges (#498 PR-C3); a hand with an ante is then one of a game that is solved with it.
 */
export function* replayDecisionRows(replay, chartOf, { trace = null, streets = REPLAY_STREETS, ante: asked = false, solved = null } = {}) {
  const ante = asked || solved !== null;
  if (!isObject(replay) || !Array.isArray(replay.actions)) return;
  const memo = new Map();
  const host = replay.actions.filter((action) => isObject(action) && action.playerId === HOST_ID && typeof action.decisionId === 'string');
  // The longest prefix that can be cut at all (a damaged last row does not cost the rows before it their one replay).
  // `replayPrefix` refuses a decision id the host used more than once, or a row of no street: those are passed over
  // here without its scan of the whole hand, so a hand of many such rows still reaches its first row in one pass.
  const uses = new Map();
  for (const action of host) uses.set(action.decisionId, (uses.get(action.decisionId) ?? 0) + 1);
  let last = null;
  for (let k = host.length - 1; k >= 0 && !last; k -= 1) {
    if (uses.get(host[k].decisionId) !== 1 || !STREETS.includes(host[k].street)) continue;
    last = replayPrefix(replay, host[k].decisionId, { ante });
  }
  if (last) memo.set('chips', { upTo: last.at, ...replayRows({ ...last, board: Array.isArray(replay.board) ? [...replay.board] : last.board }, trace, ante) });
  for (const action of replay.actions) {
    if (!isObject(action) || action.playerId !== HOST_ID || typeof action.decisionId !== 'string') continue;
    if (!['flop', 'turn', 'river'].includes(action.street)) continue;
    // A decision id the host used more than once is refused as replayPrefix would refuse it, without its scan.
    let result = refuse('evidence');
    if (uses.get(action.decisionId) === 1) try { result = inspect(replay, action.decisionId, chartOf, 'light', memo, trace, streets, ante, solved); } catch { /* refused */ }
    yield { decisionId: action.decisionId, street: action.street, action: action.action, amount: isChips(action.amount) ? action.amount : 0,
      eligible: result.eligible, reason: result.eligible ? null : result.reason,
      ...(!result.eligible && result.depthBb !== undefined ? { depthBb: result.depthBb } : {}) };
  }
}

/**
 * The spot of one host decision: { eligible: false, reason } or
 * { eligible: true, spec, context, hero, spotKeys }. `spec` is in normal form.
 * `hero.line` is the street's actions before the decision, `hero.path` the
 * path they follow in the spot's tree, `hero.chosen` the action taken and
 * `hero.action` its index at that node. A sized choice is the spot's
 * `observed` action, so the tree holds the size actually used next to its
 * preset sizes. Throws SOLVER_TOO_LARGE when the tree preset is too big for
 * the stacks. `streets`: those whose decisions may be eligible (REPLAY_STREETS; FLOP_STREETS for a flop decision, whose
 * tree is one of the flop's; its spec has the line and the action taken, which only the kernel takes on a flop, and the
 * effective stack the hand started with is said besides, `depthBb`: with it the lab decides whether the spot is made,
 * flop-limits.js kernelShape). `ante`: a hand with a big-blind ante is taken too. `solved`: the ranges of a finished preflop solve instead of the
 * chart's, for a hand of a two-seat table (solvedSource; an ante is then part of the game that was solved).
 */
export function replaySpot(replay, decisionId, chartOf, { tree = 'standard', streets = REPLAY_STREETS, ante: asked = false, solved = null } = {}) {
  const ante = asked || solved !== null;
  const flop = streets.includes('flop');
  treePreset(tree, flop ? 'flop' : null);
  const found = inspect(replay, decisionId, chartOf, tree, null, null, streets, ante, solved);
  if (!found.eligible) return found;
  const context = { origin: 'replay', handNo: replayPrefix(replay, decisionId, { ante }).handNo, decisionId, seated: found.seated, potType: found.potType,
    positions: found.positions, tree, ...(solved === null ? { openBb: found.openBb, threeBetBb: found.threeBetBb } : {}),
    ranges: solved !== null ? { source: 'preflop-solver', ...(flop ? {} : { method: COACH_RANGE_METHOD.id }), ...found.solved.origin, projection: found.projected, depthBb: found.depthBb, heroOutside: found.outside,
      played: { blind: found.solved.blind, stacks: found.solved.stacks, raises: found.solved.raises,
        pot: { chips: found.solved.flop.pot, solved: found.solved.end.pot }, behind: { chips: found.solved.flop.behind, solved: found.solved.end.behind }, start: found.solved.start } } : { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false,
      projected: found.projected.length > 0, projection: found.projected, depthBb: found.depthBb, heroOutside: found.outside } };
  const hero = { side: found.heroSide, hand: found.hole, line: found.line, chosen: found.chosen, path: found.path, action: found.action };
  return { eligible: true, spec: found.spec, context, hero, spotKeys: found.spotKeys, ...(flop ? { depthBb: found.depthBb } : {}) };
}
