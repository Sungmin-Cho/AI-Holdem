// The push/fold game of #413 (PR-B1, grown in PR-B2a to short stacks, forced all-ins and up to nine seats, and in
// PR-B2b with an open).
//
// Seats act in order 0 .. n-1; the last seat is the big blind, the one before it the small blind
// (heads-up: seat 0 is the small blind and the button). A seat that acts first may fold or shove; after a
// shove a seat may fold or call. A seat has a decision only when it has something left to pay: its commitment
// is its live stack capped by what the opponents still in the hand can match. A seat that already covers that
// amount stays in without acting (so a forced all-in that is already covered creates no fold-or-call node).
// The big blind ante is dead money: it is not live, so it never makes a call cheaper and never makes a seat
// eligible for a pot. Chips are settled in 2520ths of a chip so that every split of two to nine ways is whole.
//
// With an open (`spec.open = { seat, chips, openPct }`) the seats before the opener fold, the opener opens to `chips`
// (a total, its blind included), the seats behind choose fold or all-in and then fold or call, and the opener answers
// last: fold (the open stays in the pot) or call. The amount to match is never below the open. The opener has a
// decision only after an all-in, and only when the amount to match is more than the open.
export class PushFoldError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PushFoldError';
    this.code = code;
  }
}

const invalid = (message) => new PushFoldError('PF_SPEC_INVALID', message);
export const MAX_STACK_SUM = 2 ** 40;
// Push/fold is a short-stack game, and a bound on stack depth also bounds the floating-point cancellation in a
// gain: with every starting stack at most 1000 big blinds, one chip amount is below 2^11 BB, so one rounding error is
// below 1e-12 BB. A gain adds up many such terms (one per cell), so it is exact to about 1e-10 BB, not 1e-12.
export const MAX_STACK_BB = 1000;
export const DEFAULT_MAX_ITERATIONS = 3000;
export const DEFAULT_GAIN_TARGET = 0.009;
export const MAX_GAIN_TARGET = 0.01;
/** lcm(1..9) = 2520: a pot layer split among 1 to 9 winners is a whole number of these units. */
export const SCALE = 2520;
export const MAX_SEATS = 9;
const internal = (message) => new PushFoldError('PF_INTERNAL', message);

/** What the players win in a hand: `{ kind: 'chip' }` or `{ kind: 'icm', prizes }` (the places still paid, whole units). */
function checkUtility(utility, players) {
  if (utility === undefined) return undefined;
  if (utility === null || typeof utility !== 'object' || Array.isArray(utility)) throw invalid('utility must be an object');
  if (utility.kind === 'chip') return Object.freeze({ kind: 'chip' });
  if (utility.kind !== 'icm') throw invalid('utility.kind must be "chip" or "icm"');
  const { prizes } = utility;
  if (!Array.isArray(prizes) || prizes.length < 1 || prizes.length > players) throw invalid(`prizes must list 1 to ${players} places`);
  const copy = [];
  let pool = 0;
  for (let place = 0; place < prizes.length; place += 1) { // by index: a hole is not a prize
    const prize = prizes[place];
    if (!Number.isSafeInteger(prize) || prize < 0) throw invalid('prizes must be whole non-negative units');
    pool += prize;
    copy.push(prize);
  }
  if (!(pool > 0) || !Number.isSafeInteger(pool)) throw invalid('the prizes must add up to a positive safe integer');
  return Object.freeze({ kind: 'icm', prizes: Object.freeze(copy) });
}

/** The open of a re-shove: `{ seat, chips, openPct }`. `chips` is the opener's total, between 2 and 3 big blinds. */
function checkOpen(open, players, bb, stacks) {
  if (open === undefined) return undefined;
  if (open === null || typeof open !== 'object' || Array.isArray(open)) throw invalid('open must be an object');
  const keys = Object.keys(open).sort().join();
  if (keys !== 'chips,openPct,seat') throw invalid('open is { seat, chips, openPct } and nothing else');
  const { seat, chips, openPct } = open;
  if (!Number.isInteger(seat) || seat < 0 || seat > players - 2) throw invalid(`the opener is a seat from 0 to ${players - 2}, not the big blind`);
  if (!Number.isInteger(chips) || chips < 2 * bb || chips > 3 * bb) throw invalid('the open is a whole number of chips from 2 to 3 big blinds');
  if (!(chips < stacks[seat])) throw invalid('the opener must have chips behind the open');
  if (!(typeof openPct === 'number' && openPct > 0 && openPct <= 100)) throw invalid('openPct is a number above 0 and at most 100');
  return Object.freeze({ seat, chips, openPct });
}

/** The checked, frozen form of a spec; throws PF_SPEC_INVALID (or PF_UNSUPPORTED for a later change's input) otherwise. */
export function validateSpec(spec) {
  if (spec === null || typeof spec !== 'object') throw invalid('the spec must be an object');
  const {
    players, sb, bb, ante = 0, stacks, maxIterations = DEFAULT_MAX_ITERATIONS, gainTarget = DEFAULT_GAIN_TARGET,
  } = spec;
  if (!Number.isInteger(players) || players < 2 || players > MAX_SEATS) throw invalid(`players must be 2 to ${MAX_SEATS}`);
  if (!Array.isArray(stacks) || stacks.length !== players) throw invalid(`stacks must list ${players} stacks`);
  const named = [['sb', sb], ['bb', bb], ['ante', ante]];
  for (let seat = 0; seat < players; seat += 1) named.push([`stacks[${seat}]`, stacks[seat]]); // by index: a sparse array has holes
  for (const [name, value] of named) {
    if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name} must be a whole number of chips`);
  }
  if (!(sb > 0 && sb < bb)) throw invalid('the small blind must be positive and below the big blind');
  if (stacks.reduce((a, b) => a + b, 0) > MAX_STACK_SUM) throw invalid(`the stacks may add up to at most ${MAX_STACK_SUM} chips`);
  stacks.forEach((stack, seat) => {
    if (stack > MAX_STACK_BB * bb) throw invalid(`seat ${seat} has more than ${MAX_STACK_BB} big blinds`);
    if (!(stack > 0)) throw invalid(`seat ${seat} has no chips`);
  });
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw invalid('maxIterations must be a whole number of at least 1');
  if (!(typeof gainTarget === 'number' && gainTarget > 0 && gainTarget <= MAX_GAIN_TARGET)) {
    throw invalid(`gainTarget must be in (0, ${MAX_GAIN_TARGET}] BB a hand`);
  }
  const utility = checkUtility(spec.utility, players);
  const open = checkOpen(spec.open, players, bb, stacks);
  const { maxIn } = spec;
  if (maxIn !== undefined && !(Number.isInteger(maxIn) && maxIn >= 2 && maxIn <= players)) {
    throw invalid(`maxIn is a whole number from 2 to ${players}`);
  }
  return Object.freeze({
    players, sb, bb, ante, stacks: Object.freeze([...stacks]), maxIterations, gainTarget, ...(utility === undefined ? {} : { utility }),
    ...(open === undefined ? {} : { open }), ...(maxIn === undefined ? {} : { maxIn }),
  });
}

/**
 * One pass over the seats in order, with the choices in `bits` (bit s set: seat s chose to be in at its decision).
 * A seat has a decision when its commitment is more than it has posted; the commitment is its live stack capped by
 * the bar: with no shove yet, the largest live stack among the opponents still in the hand; after a shove, the
 * shove (at least the big blind, and at least the open) capped the same way. Returns who stays in, what each puts
 * in, and where a decision was taken, or null when `bits` sets a bit at a seat that has no decision.
 *
 * With an open the seats before the opener fold, the opener is in for its open and answers after every other seat:
 * after a shove it has a decision when the amount to match is more than the open (fold leaves the open in the pot).
 */
function play(game, bits) {
  const n = game.players;
  const { posted, live, bb } = game;
  const opener = game.open === undefined ? -1 : game.open.seat;
  const floor = game.open === undefined ? bb : Math.max(bb, game.open.chips);
  const folded = new Array(n).fill(false);
  const cont = new Array(n).fill(0);
  let shover = -1;
  let decided = 0;
  let inMask = 0;
  for (let seat = 0; seat < n; seat += 1) {
    if (live[seat] < posted[seat]) throw internal(`seat ${seat} has fewer live chips than it posted`);
    const bit = (bits >> seat) & 1;
    if (seat === opener) { // in for the open; its answer is read after the last seat
      inMask |= 1 << seat;
      cont[seat] = game.open.chips;
      continue;
    }
    if (seat < opener) { // folds before the open
      if (bit === 1) return null;
      folded[seat] = true;
      cont[seat] = posted[seat];
      continue;
    }
    let biggest = 0;
    for (let j = 0; j < n; j += 1) if (j !== seat && !folded[j] && live[j] > biggest) biggest = live[j];
    const bar = shover < 0 ? biggest : Math.min(Math.max(live[shover], floor), biggest);
    const commit = Math.min(live[seat], bar);
    if (commit > posted[seat]) {
      decided |= 1 << seat;
      if (bit === 1) {
        inMask |= 1 << seat;
        if (shover < 0) { shover = seat; cont[seat] = live[seat]; } else cont[seat] = commit;
      } else {
        folded[seat] = true;
        cont[seat] = posted[seat];
      }
    } else {
      if (bit === 1) return null;
      inMask |= 1 << seat; // nothing left to pay: in without acting
      cont[seat] = posted[seat];
    }
  }
  if (opener >= 0) {
    const bit = (bits >> opener) & 1;
    let commit = 0;
    if (shover >= 0) {
      let biggest = 0;
      for (let j = 0; j < n; j += 1) if (j !== opener && !folded[j] && live[j] > biggest) biggest = live[j];
      commit = Math.min(live[opener], Math.min(Math.max(live[shover], floor), biggest));
    }
    if (commit > game.open.chips) {
      decided |= 1 << opener;
      if (bit === 1) cont[opener] = commit;
      else { // the open stays in the pot
        folded[opener] = true;
        inMask &= ~(1 << opener);
      }
    } else if (bit === 1) return null;
  }
  return {
    inMask, cont, decided, shover,
  };
}

/**
 * The bits of the seats that act before `seat` is asked: the lower seats, except that an opener answers after
 * every other seat and its own bit (the answer) is not part of anyone's history.
 */
export function beforeMask(game, seat) {
  if (game.open === undefined) return (1 << seat) - 1;
  const opener = game.open.seat;
  if (seat === opener) return ((1 << game.players) - 1) & ~(1 << opener);
  return ((1 << seat) - 1) & ~(1 << opener);
}

const seatsOf = (mask, n) => [...Array(n).keys()].filter((s) => (mask >> s) & 1);

/** `${seat}:${history}`: the seats that act before `seat` is asked, as 0/1 (and 'o' at the opener's place). */
function nodeKey(game, seat, bits) {
  const opener = game.open === undefined ? -1 : game.open.seat;
  const prefix = bits & beforeMask(game, seat);
  let history = '';
  const length = seat === opener ? game.players : seat; // the opener answers after every other seat
  for (let j = 0; j < length; j += 1) history += j === opener ? 'o' : (prefix >> j) & 1;
  return `${seat}:${history}`;
}

/**
 * The pot cap (`maxIn`): an end state with more seats in the pot than `maxIn` does not exist. A node stays a decision
 * only if both of its actions still lead to an end state; a seat whose only way in leads past the cap folds without
 * a choice (and a seat whose fold is the one that is cut stays in without one). Returns the end states that remain
 * with their `decided` masks cut down to the nodes that remain.
 */
function capTerminals(game, all) {
  const n = game.players;
  const actions = new Map(); // node key -> 1 (a fold remains) | 2 (an in remains)
  const keep = all.filter((t) => seatsOf(t.inMask, n).length <= game.maxIn);
  for (const t of keep) {
    for (const seat of seatsOf(t.decided, n)) {
      const key = nodeKey(game, seat, t.bits);
      actions.set(key, (actions.get(key) ?? 0) | (((t.bits >> seat) & 1) === 1 ? 2 : 1));
    }
  }
  return keep.map((t) => {
    let decided = 0;
    for (const seat of seatsOf(t.decided, n)) if (actions.get(nodeKey(game, seat, t.bits)) === 3) decided |= 1 << seat;
    return { ...t, decided };
  });
}

/** Seats, posted blinds, live stacks, decision nodes and end states of a (validated) spec. */
export function buildGame(rawSpec) {
  const spec = validateSpec(rawSpec);
  const n = spec.players;
  const posted = new Array(n).fill(0);
  posted[n - 2] = Math.min(spec.sb, spec.stacks[n - 2]);
  posted[n - 1] = Math.min(spec.bb, spec.stacks[n - 1]);
  const antePaid = Math.min(spec.ante, spec.stacks[n - 1] - posted[n - 1]);
  const live = spec.stacks.map((stack, seat) => (seat === n - 1 ? stack - antePaid : stack));
  const game = {
    ...spec, posted, live, antePaid,
  };
  const opener = spec.open === undefined ? -1 : spec.open.seat;
  if (opener >= 0 && !live.some((chips, seat) => seat > opener && chips > posted[seat])) {
    throw invalid('nobody behind the opener has a decision to make against the open');
  }
  const found = new Map();
  let terminals = [];
  for (let bits = 0; bits < 2 ** n; bits += 1) {
    const state = play(game, bits);
    if (state === null) continue;
    terminals.push({
      bits, ins: seatsOf(bits, n), inMask: state.inMask, decided: state.decided, cont: state.cont,
    });
  }
  if (spec.maxIn !== undefined) {
    terminals = capTerminals(game, terminals);
    if (terminals.length === 0) throw invalid('no end state has at most maxIn seats in the pot');
  }
  for (const t of terminals) {
    for (const seat of seatsOf(t.decided, n)) {
      const key = nodeKey(game, seat, t.bits);
      if (!found.has(key)) found.set(key, { seat, prefix: t.bits & beforeMask(game, seat), history: key.slice(key.indexOf(':') + 1), key });
    }
  }
  const nodes = [...found.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  nodes.forEach((node, index) => { node.index = index; });
  return { ...game, nodes, terminals };
}

/** Live chips each seat has put in at the end state `bits` (a bit per seat that chose to be in). */
export function contributions(game, bits) {
  const state = play(game, bits);
  if (state === null) throw internal(`bits ${bits} set a bit at a seat that has no decision`);
  return state.cont;
}

/**
 * Net chips of every seat at the end state `bits`, times 2520, as whole numbers. `ranks[seat]` orders the hands of
 * the seats that are in (lower is better, equal ties); it is read only among seats eligible for a pot. A pot layer
 * nobody is eligible for goes back to the seats that put it in.
 */
export function settleScaled(game, bits, ranks) {
  const n = game.players;
  const state = play(game, bits);
  if (state === null) throw internal(`bits ${bits} set a bit at a seat that has no decision`);
  const { cont, inMask } = state;
  const contenders = seatsOf(inMask, n);
  const won = new Array(n).fill(0);
  const levels = [...new Set(cont)].filter((level) => level > 0).sort((a, b) => a - b);
  let previous = 0;
  levels.forEach((level, index) => {
    const holders = cont.filter((c) => c >= level).length;
    const width = level - previous;
    const layer = width * holders + (index === 0 ? game.antePaid : 0);
    previous = level;
    const eligible = contenders.filter((s) => cont[s] >= level);
    if (eligible.length === 0) {
      if (index === 0) throw internal(`no seat can win the first layer at ${level}`);
      cont.forEach((c, s) => { if (c >= level) won[s] += width * SCALE; });
      return;
    }
    let winners = eligible;
    if (eligible.length > 1) {
      if ((!Array.isArray(ranks) && !ArrayBuffer.isView(ranks)) || ranks.length !== n) {
        throw new TypeError(`a showdown needs ${n} ranks`);
      }
      for (let s = 0; s < n; s += 1) { // by index: a hole in a sparse array is not a rank
        if (typeof ranks[s] !== 'number' || Number.isNaN(ranks[s])) throw new TypeError(`rank ${s} is not a number`);
      }
      const best = Math.min(...eligible.map((s) => ranks[s]));
      winners = eligible.filter((s) => ranks[s] === best);
    }
    winners.forEach((s) => { won[s] += layer * (SCALE / winners.length); });
  });
  const nets = new Float64Array(n);
  for (let seat = 0; seat < n; seat += 1) nets[seat] = won[seat] - SCALE * (cont[seat] + (seat === n - 1 ? game.antePaid : 0));
  return nets;
}

/** Net chips of every seat at the end state `bits`: the scaled settlement divided once by 2520. */
export function settle(game, bits, ranks) {
  const scaled = settleScaled(game, bits, ranks);
  const nets = new Float64Array(scaled.length);
  for (let seat = 0; seat < scaled.length; seat += 1) nets[seat] = scaled[seat] / SCALE;
  return nets;
}
