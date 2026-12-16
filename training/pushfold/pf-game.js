// The push/fold game of #413 PR-B1: who may decide what, what each end state pays, in chips.
//
// Seats act in order 0 .. n-1; the last seat is the big blind, the one before it the small blind
// (heads-up: seat 0 is the small blind and the button). A seat that acts first may fold or shove its
// live stack; after a shove a seat may fold or call (up to the shove, up to its own live stack).
// The big blind ante is dead money: it is not live, so it never makes a call cheaper and never makes
// a seat eligible for a pot. Only 2 and 3 seats, every live stack above the big blind (a later change
// lifts both limits), so every call asks for more chips and every pot layer has a seat that can win it.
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

/** The checked, frozen form of a spec; throws PF_SPEC_INVALID otherwise. */
export function validateSpec(spec) {
  if (spec === null || typeof spec !== 'object') throw invalid('the spec must be an object');
  const {
    players, sb, bb, ante = 0, stacks, maxIterations = DEFAULT_MAX_ITERATIONS, gainTarget = DEFAULT_GAIN_TARGET,
  } = spec;
  if (players !== 2 && players !== 3) throw invalid('players must be 2 or 3');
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
    const live = stack - (seat === players - 1 ? ante : 0);
    if (!(live > bb)) throw invalid(`seat ${seat} has ${live} live chips; every seat needs more than the big blind (${bb})`);
  });
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw invalid('maxIterations must be a whole number of at least 1');
  if (!(typeof gainTarget === 'number' && gainTarget > 0 && gainTarget <= MAX_GAIN_TARGET)) {
    throw invalid(`gainTarget must be in (0, ${MAX_GAIN_TARGET}] BB a hand`);
  }
  return Object.freeze({
    players, sb, bb, ante, stacks: Object.freeze([...stacks]), maxIterations, gainTarget,
  });
}

/** Seats, posted blinds, live stacks, decision nodes and end states of a (validated) spec. */
export function buildGame(rawSpec) {
  const spec = validateSpec(rawSpec);
  const n = spec.players;
  const posted = new Array(n).fill(0);
  posted[n - 2] = spec.sb;
  posted[n - 1] = spec.bb;
  const live = spec.stacks.map((stack, seat) => stack - (seat === n - 1 ? spec.ante : 0));
  // Prefix: a bit per earlier seat, set when that seat is in (shoved or called).
  const nodes = [];
  for (let seat = 0; seat < n; seat += 1) {
    for (let prefix = 0; prefix < 2 ** seat; prefix += 1) {
      if (seat === n - 1 && prefix === 0) continue; // everyone folded to the big blind: nothing to decide
      let history = '';
      for (let j = 0; j < seat; j += 1) history += (prefix >> j) & 1;
      nodes.push({ seat, prefix, history, key: `${seat}:${history}` });
    }
  }
  nodes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  nodes.forEach((node, index) => { node.index = index; });
  const terminals = [];
  for (let bits = 0; bits < 2 ** n; bits += 1) {
    if (bits === 1 << (n - 1)) continue; // the big blind "in" after everyone folded is the same as the walk
    terminals.push({ bits, ins: [...Array(n).keys()].filter((s) => (bits >> s) & 1) });
  }
  return {
    ...spec, posted, live, nodes, terminals,
  };
}

/** Live chips each seat has put in at the end state `bits` (a bit per seat that is in). */
export function contributions(game, bits) {
  const n = game.players;
  const ins = [...Array(n).keys()].filter((s) => (bits >> s) & 1);
  if (ins.length === 0) return [...game.posted];
  const total = game.live[ins[0]];
  return game.posted.map((posted, seat) => {
    if (!((bits >> seat) & 1)) return posted;
    return seat === ins[0] ? total : Math.min(game.live[seat], total);
  });
}

/**
 * Net chips of every seat at the end state `bits`. `ranks[seat]` orders the hands of the seats that are in
 * (lower is better, equal ties); it is read only among seats eligible for a pot. Counted in sixths of a chip
 * and divided once, so shares of 2 and 3 are exact up to the one division.
 */
export function settle(game, bits, ranks) {
  const n = game.players;
  const cont = contributions(game, bits);
  const ins = [...Array(n).keys()].filter((s) => (bits >> s) & 1);
  const contenders = ins.length > 0 ? ins : [n - 1];
  const won6 = new Array(n).fill(0);
  const levels = [...new Set(cont)].filter((level) => level > 0).sort((a, b) => a - b);
  let previous = 0;
  levels.forEach((level, index) => {
    const holders = cont.filter((c) => c >= level).length;
    const layer6 = 6 * ((level - previous) * holders + (index === 0 ? game.ante : 0));
    previous = level;
    const eligible = contenders.filter((s) => cont[s] >= level);
    if (eligible.length === 0) throw new PushFoldError('PF_INTERNAL', `no seat can win the layer at ${level}`);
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
    winners.forEach((s) => { won6[s] += layer6 / winners.length; });
  });
  const nets = new Float64Array(n);
  for (let seat = 0; seat < n; seat += 1) {
    nets[seat] = (won6[seat] - 6 * (cont[seat] + (seat === n - 1 ? game.ante : 0))) / 6;
  }
  return nets;
}
