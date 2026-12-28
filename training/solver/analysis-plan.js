// What the analysis of a finished tournament makes of one host decision (#545; pure): why it cannot be solved, or the very
// solve that answers it.
//
// The boundary has two layers. `handInput` copies from a hand's replay DTO, field by field, what was public while it was
// played and the host's own two cards: no other seat's cards, no showdown, no pot, no result, shown or not, and of an action
// only what was done. (A player's own words about an action, `reason` and `note`, may name the cards they hold.) `replayPrefix`
// (from-replay.js) then cuts it at the decision: no later action or card. Everything below reads the two and nothing else, but
// for what the tournament was played for (#545 PR-C), which is the whole game's: its payout structure and the ante as it was set.
import { HAND_CLASSES, cardInt, classOfCards } from '../../shared/poker-eval.js';
import { hashCanonical } from '../../shared/decision-observation.js';
import { buildGame, contributions } from '../pushfold/pf-game.js';
import { LAB_MAX_IN, MAX_STACK_BB, MIN_STACK_BB } from '../pushfold/pf-lab-job.js';
import { ACTION_KEYS, FLOP_STREETS, HOST_ID, REPLAY_STREETS, replayChips, replayPrefix, replaySpot } from './from-replay.js';
import { kernelShape } from './flop-limits.js';
import { prepareKernelSpot } from './kernel-tree.js';
import { SPOT_LIMITS, specDigest } from './spot.js';
import { BOARD_CARDS } from './tree.js';
import { preflopOrder, prizeRequest, prizeSpec, prizesOf, tableAt } from './analysis-prizes.js';
import { ANALYSIS_RULES } from './analysis-record.js';

/** The tree each street is solved with (#545, the coordinator's ruling). */
export const ANALYSIS_TREES = Object.freeze({ flop: 'light', turn: 'standard', river: 'standard' });
// from-replay's refusals as reasons of the analysis. (`street` cannot come back: the street asked for is the decision's. What
// `evidence` is, soundReason tells. Nor can `ante`: this asks for ante hands.)
export const REFUSALS = Object.freeze({
  forced: 'forced', multiway: 'multiway', 'all-in': 'line-not-in-tree', 'no-preflop-range': 'no-preflop-range', action: 'action-not-in-tree',
  limit: 'line-not-in-tree', legacy: 'legacy-record',
});
const HAND_FIELDS = Object.freeze(['handNo', 'rulesVersion', 'button', 'blinds', 'startStacks', 'positions', 'board']);
const POST_FIELDS = Object.freeze(['playerId', 'amount', 'allIn']);
const only = (fields) => (row) => Object.fromEntries(fields.filter((key) => row?.[key] !== undefined).map((key) => [key, structuredClone(row[key])]));

/**
 * A hand as the analysis may know it: the named public fields (those the record has, the ante's row among them), the host's own cards, and of the
 * host's own decision snapshots how many places the tournament pays (`paidPlaces[decisionId]`: 1 when the snapshot names
 * none; no entry when the decision has no one readable snapshot). It shares nothing with the DTO.
 */
export function handInput(replay, decisions = []) {
  const input = {};
  for (const key of HAND_FIELDS) if (Object.hasOwn(replay, key)) input[key] = structuredClone(replay[key]);
  input.posts = (replay.posts ?? []).map(only(POST_FIELDS));
  // (A hand of rules v3 only has the key: rulesOfRecord refuses the row of an ante on any other.)
  if (Object.hasOwn(replay, 'antes')) input.antes = Array.isArray(replay.antes) ? replay.antes.map(only(POST_FIELDS)) : null;
  input.actions = (replay.actions ?? []).map(only(ACTION_KEYS));
  // An action's board is the hand's, as far as it was dealt. One that says anything else is not copied (whose cards those are is
  // not known) and is null, which no replay of the hand agrees with.
  for (const action of input.actions) if (action.board !== undefined && !(Array.isArray(action.board) && action.board.every((card, k) => card === input.board?.[k]))) action.board = null;
  input.holes = Array.isArray(replay.holes?.[HOST_ID]) ? { [HOST_ID]: [...replay.holes[HOST_ID]] } : {};
  const paidPlaces = {};
  const seen = new Set();
  for (const snapshot of decisions) {
    if (typeof snapshot?.decisionId !== 'string') continue;
    // (A second one of the same decision, readable or not: which of them is the decision's cannot be told.)
    if (seen.has(snapshot.decisionId)) delete paidPlaces[snapshot.decisionId];
    else if (snapshot.processStatus === 'available') paidPlaces[snapshot.decisionId] = snapshot.paidPlaces ?? 1;
    seen.add(snapshot.decisionId);
  }
  input.paidPlaces = paidPlaces;
  return input;
}

// What a page needs to draw the row, from the hand up to the decision. A record that cannot be replayed leaves out what
// only a replay tells (`before`: the chips in front of the decision).
function shownOf(hand, at, before, terms) {
  const row = hand.actions[at];
  const bb = Array.isArray(hand.blinds) && hand.blinds[1] > 0 ? hand.blinds[1] : null;
  // (Not rounded: a chip to call is a price, and the sums tell depths apart at whole big blinds, where a chip over one is over it.)
  const inBb = (chips) => (bb !== null && Number.isInteger(chips) ? chips / bb : null);
  let depth = null;
  if (before) {
    // What the host can still win or lose: their chips behind, or what the deepest player left can match of them.
    const rivals = Object.keys(before.stack).filter((pid) => pid !== HOST_ID && !before.folded.has(pid)).map((pid) => before.stack[pid] + before.contrib[pid]);
    depth = Math.min(before.stack[HOST_ID], Math.max(...rivals) - before.contrib[HOST_ID]);
  }
  const cards = { preflop: 0, flop: 3, turn: 4, river: 5 }[row.street] ?? 0;
  return { position: hand.positions?.[HOST_ID] ?? null, seats: Object.keys(hand.startStacks ?? {}).length, potBb: inBb(row.potTotal), toCallBb: inBb(row.callAmount),
    depthBb: bb !== null && Number.isInteger(depth) ? depth / bb : null, hole: hand.holes[HOST_ID] ? [...hand.holes[HOST_ID]] : null, board: Array.isArray(hand.board) ? hand.board.slice(0, cards) : [],
    action: row.action, toBb: row.action === 'raise' ? inBb(row.amount) : null, potType: null, projected: [],
    // How many places the tournament pays, and the ante that was paid in this hand (null: none was).
    paid: terms.shares.length, anteBb: inBb(hand.antes?.[0]?.amount) };
}

/** A stack in whole hundredths of a big blind, the nearest one; exactly between two, the larger. */
export const stackCents = (chips, bb) => Number((200n * BigInt(chips) + BigInt(bb)) / (2n * BigInt(bb)));

/**
 * The push/fold solve of a preflop decision, or { reason }. In the solved game a seat folds or goes in, once: the first one in
 * bets its whole stack, and whoever comes after it puts in no more than that (a second, larger all-in is not part of it), with
 * at most `LAB_MAX_IN` in at four or more seats. So a played line is one of that game when
 *   - whoever went in put in the whole stack, or called what nobody else left has the chips to raise;
 *   - what each of them put at stake (as far as anyone who was left at that moment could match it) is what the solved game has
 *     them put in;
 *   - the game has a decision there at all.
 * The stakes are compared in the chips that were played; the solve itself is of the rounded stacks.
 *
 * The solver's ante is one big blind or none, so an ante that was set to less is refused, whatever it came to in chips. It is
 * dead money: what a seat can put at stake is its stack without it (`live`), and it is by those that the seats are ranked.
 */
export function pushFoldPlan(prefix, before, { antePercent }) {
  const [sb, bb] = prefix.blinds;
  const order = preflopOrder(prefix);
  const played = order.map((pid) => prefix.startStacks[pid]);
  if (played.some((chips) => chips < MIN_STACK_BB * bb || chips > MAX_STACK_BB * bb)) return { reason: 'stack-range' };
  if (antePercent !== null && antePercent !== 100) return { reason: 'ante' };
  const ante = antePercent !== null;
  // (The big blind acts last. With five of them or more it has paid the whole ante.)
  const without = (list, big) => list.map((chips, k) => (ante && k === list.length - 1 ? chips - big : chips));
  // The solver's small blind is half its big blind.
  if (sb * 2 !== bb) return { reason: 'line-not-in-tree' };
  // Every stack is well over a big blind and an ante, so who has a decision and who puts in whose stack follows from the order of
  // what they can put at stake alone. The game is made of those ranks (without an ante, which is out of them already): how many chips
  // there are on the table, the solver need not take.
  const live = without(played, bb);
  const sizes = [...new Set(live)].sort((a, b) => a - b);
  const RANKED = 500;
  const ranks = live.map((chips) => RANKED + sizes.indexOf(chips));
  const game = buildGame({ players: order.length, sb: 50, bb: 100, stacks: ranks, ...(order.length >= 4 ? { maxIn: LAB_MAX_IN } : {}) });
  const seatOf = (pid) => order.indexOf(pid);
  const acted = prefix.actions.map((action, k) => {
    if (action.action === 'fold') return { seat: seatOf(action.playerId), bit: 0 };
    const { stack, contrib, folded } = before[k];
    const pid = action.playerId;
    const whole = action.action === 'raise' ? action.amount === action.maxRaiseTo : action.action === 'call' && action.callAmount === stack[pid];
    const chips = action.action === 'raise' ? action.amount : contrib[pid] + action.callAmount;
    const last = action.action === 'call' && order.every((other) => other === pid || folded.has(other) || stack[other] === 0 || stack[other] + contrib[other] <= chips);
    return { seat: seatOf(pid), bit: whole || last ? 1 : null, chips };
  });
  // The bits of the first `count` actions, or null when the solved game has other stakes there.
  const bitsOf = (count) => {
    const mine = acted.slice(0, count);
    if (mine.some(({ bit }) => bit === null)) return null;
    const bits = mine.reduce((sum, { seat, bit }) => sum | (bit << seat), 0);
    const stakes = contributions(game, bits);
    const same = mine.every(({ seat, bit, chips }, k) => {
      if (bit === 0) return true;
      const gone = new Set(mine.slice(0, k).filter((one) => one.bit === 0).map((one) => one.seat));
      const most = Math.max(...live.filter((_, other) => other !== seat && !gone.has(other)));
      return Math.min(chips, most) === Math.min(sizes[stakes[seat] - RANKED], most);
    });
    return same ? bits : null;
  };
  const seat = seatOf(HOST_ID);
  const node = `${seat}:${acted.slice(0, prefix.at).map(({ bit }) => bit).join('')}`;
  if (seat !== prefix.at || acted.some((one, k) => one.seat !== k) || bitsOf(prefix.at) === null || !game.nodes.some(({ key }) => key === node)) return { reason: 'line-not-in-tree' };
  if (bitsOf(prefix.at + 1) === null) return { reason: 'action-not-in-tree' };
  const cents = played.map((chips) => stackCents(chips, bb));
  const rounded = played.some((chips, k) => BigInt(chips) * 100n !== BigInt(cents[k]) * BigInt(bb));
  // Rounding keeps the order of two stacks; it can make two different ones equal: what two seats began with (who of them is out
  // first when both are), or what they can put at stake (who of them has chips left).
  const same = (chips, solved) => chips.some((a, i) => chips.some((b, j) => a !== b && solved[i] === solved[j]));
  const tied = same(played, cents) || same(live, without(cents, 100));
  return { reason: null, request: { seats: order.length, stacksBb: cents.map((c) => c / 100), ante, payouts: null }, chipsBb: cents.reduce((sum, c) => sum + c, 0) / 100, node, action: acted[prefix.at].bit,
    // What going in is there: an all-in, or the call of one.
    enter: acted.slice(0, prefix.at).some(({ bit }) => bit === 1) ? 'call' : 'allin', stacks: { played, bb, solved: cents, rounded, tied } };
}

// from-replay says `evidence` of a record that does not add up, and of a sound one no spot can be made of. By the time it is asked
// the chips have been replayed; with cards that can be, the record is sound, and what is in the way is the solved game's: its limits
// (a player with next to nothing behind), or a line that is none of its lines once it is rounded.
function soundReason(prefix, before) {
  const cards = [...prefix.board, ...prefix.hole].map((card) => cardInt(card));
  if (cards.length !== BOARD_CARDS[prefix.street] + 2 || cards.some((card) => card < 0) || new Set(cards).size !== cards.length) return 'unreadable';
  return outsideSpotLimits(prefix, before) ? 'stack-range' : 'line-not-in-tree';
}
function outsideSpotLimits(prefix, before) {
  const start = before[prefix.actions.findIndex((action) => action.street === prefix.street)];
  if (!start) return false;
  const bb = prefix.blinds[1];
  const stack = Math.min(...Object.keys(start.stack).filter((pid) => !start.folded.has(pid)).map((pid) => start.stack[pid])) / bb;
  const pot = start.pot / bb;
  return pot < SPOT_LIMITS.minPotBb || pot > SPOT_LIMITS.maxPotBb || stack < SPOT_LIMITS.minStackBb || stack > SPOT_LIMITS.maxStackBb;
}

// (The street of an action that names none is null.)
function plan(street, shown, fields) {
  return { status: 'excluded', street: street ?? null, reason: null, cause: null, kind: null, input: null, prizes: null, shown, ...fields };
}

/**
 * planDecision(hand, at, { chartOf, tables, terms })
 *   hand     handInput's
 *   at       which of its actions: one of the host's (a record may name a decision by no id, or by the same one twice)
 *   chartOf  a spot's v3 chart (tools/drill-cli.js labChart)
 *   tables   the digests of the all-in tables a push/fold solve reads, and whether the three-seat one was built here: { pair, triple, built }
 *   terms    what the tournament was played for: { shares, antePercent } (its payout list; the ante as it was set, or null)
 * Returns { status, street, reason, cause, kind, input, prizes, shown, ... }: `excluded` with a reason, `not-solved` with a cause
 * (a tree that is too large), or `pending` with what is to be solved. `input` names everything the answer depends on, and every
 * plan that has one says what was played for (`prizes`, prizesOf's) and how many chips the solved game has (`chipsBb`).
 * `prize` is what a second solve takes, of the very same tree or node, where prize money is no share of the chips: null
 * elsewhere. Throws what `chartOf` throws.
 */
export function planDecision(hand, at, { chartOf, tables, terms }) {
  if (hand.actions[at]?.playerId !== HOST_ID) throw new TypeError('not a host decision of this hand');
  const { street, decisionId } = hand.actions[at];
  const show = (before = null) => shownOf(hand, at, before, terms);
  const no = (reason, before = null) => plan(street, show(before), { reason });
  if (hand.rulesVersion === undefined || hand.rulesVersion === null) return no('legacy-record');
  // (With its ante, a reduced hand is proved by its blinds: the ledger of its end is not in it. The library has seen that.)
  const prefix = replayPrefix(hand, decisionId, { ante: true });
  if (!prefix || prefix.at !== at || prefix.hole === null) return no('unreadable');
  // Two records of what was played for that do not agree: the host's own snapshot and the game's, the hand's rules and the game's.
  if (hand.paidPlaces[decisionId] !== terms.shares.length || (prefix.rulesVersion === 3) !== (terms.antePercent !== null)) return no('unreadable');
  const before = replayChips(prefix, { ante: true });
  if (!before) return no('unreadable');
  const here = before[prefix.at];
  const prizes = prizesOf(terms.shares, Object.keys(prefix.startStacks).length);
  if (prefix.actions.some((action) => action.forced === true)) return no('forced', here);

  if (street === 'preflop') {
    if (prefix.hole.length !== 2 || prefix.hole.some((card) => cardInt(card) < 0) || prefix.hole[0] === prefix.hole[1]) return no('unreadable', here);
    const cls = classOfCards(prefix.hole);
    const { reason, ...solve } = pushFoldPlan(prefix, before, terms);
    if (reason !== null) return no(reason, here);
    // Two seats that rounding made equal share a place, or a stack, that they did not.
    if (prizes.basis === 'icm' && solve.stacks.tied) return no('payouts', here);
    const prize = prizes.basis === 'icm' ? { request: prizeRequest(solve.request, prizes) } : null;
    const named = solve.request.seats === 2 ? { pair: tables.pair } : solve.request.seats === 3 ? { triple: tables.triple } : { pair: tables.pair, triple: tables.triple };
    const input = hashCanonical({ rules: ANALYSIS_RULES, kind: 'pushfold', request: solve.request, node: solve.node, cls, action: solve.action, stacks: solve.stacks, tables: named,
      prizes, prize: prize?.request ?? null, antePercent: terms.antePercent, chipsBb: solve.chipsBb });
    // A decision that only wants its table has the input it is solved with where the table is: what was solved of it stands.
    if (solve.request.seats >= 3 && !tables.built) return plan(street, show(here), { reason: 'table-missing', kind: 'pushfold', input, prizes });
    return plan(street, show(here), { status: 'pending', kind: 'pushfold', input, prizes, prize, cls: HAND_CLASSES.indexOf(cls), ...solve });
  }

  const flop = street === 'flop';
  const tree = ANALYSIS_TREES[street];
  const tooLarge = (shown) => plan(street, shown, { status: 'not-solved', cause: 'too-large', kind: 'postflop' });
  // A chart that could not be read says nothing of the hand, but from-replay.js would call it `evidence`: it is thrown on, and
  // nothing is planned. (One that is not in the dataset is null, and no failure.)
  let unread = null;
  const charted = (key) => { try { return chartOf(key); } catch (error) { unread ??= { error }; throw error; } };
  let made;
  try { made = replaySpot(hand, decisionId, charted, { tree, streets: flop ? FLOP_STREETS : REPLAY_STREETS, ante: true }); } catch (error) {
    if (error?.code !== 'SOLVER_TOO_LARGE') throw error;
    return tooLarge(show(here));
  }
  if (unread) throw unread.error;
  if (!made.eligible) {
    if (made.reason === 'evidence') return no(soundReason(prefix, before), here);
    if (!Object.hasOwn(REFUSALS, made.reason)) throw new TypeError(`unknown refusal ${made.reason}`);
    return no(REFUSALS[made.reason], here);
  }
  // What a bet or a raise is was read from the chips, how large it is from the rounded ones: one that left a chip behind and is the
  // whole stack once rounded would be solved as the all-in it was not.
  const swallowed = (step) => (step.kind === 'bet' || step.kind === 'raise') && step.to >= made.spec.stack;
  if (made.hero.line.some(swallowed)) return no('line-not-in-tree', here);
  if (swallowed(made.hero.chosen)) return no('action-not-in-tree', here);
  const { side, path, action, hand: hole } = made.hero;
  const outside = made.context.ranges.heroOutside;
  const shown = { ...show(here), potType: made.context.potType, projected: [...made.context.ranges.projection] };
  // (In this order, as the lab: it refuses the spot before anybody asks it for the hand.)
  if (flop && !kernelShape(prepareKernelSpot(made.spec, { maxBytes: Infinity }), made.depthBb).taken) return tooLarge(shown);
  // The solver has no value for a flop hand outside its range (tools/lab-solver-job.js flop-hand).
  if (flop && outside) return plan(street, shown, { reason: 'hand-outside-range' });
  const table = tableAt(prefix, before, side);
  const prized = prizes.basis === 'icm' ? prizeSpec(made.spec, table, prizes) : null;
  if (prizes.basis === 'icm' && prized === null) return plan(street, shown, { reason: 'payouts' });
  const { chipsBb } = table;
  const input = hashCanonical({ rules: ANALYSIS_RULES, kind: 'postflop', spec: specDigest(made.spec), side, hole, action, tree,
    prizes, prize: prized && specDigest(prized), antePercent: terms.antePercent, chipsBb });
  return plan(street, shown, { status: 'pending', kind: 'postflop', input, prizes, prize: prized && { spec: prized }, chipsBb, spec: made.spec, path, side, hole, action, outside, tree, spotKeys: [...made.spotKeys] });
}
