// FGS, the future game simulation (#472 PR-B): the table ICM after the next few hands are played with the push/fold
// equilibrium policy of #413, instead of the table ICM of the stacks as they are.
//
// A rollout deals real cards for the whole original roster, lets every seat that has a decision fold or go all in with
// the probability of its hand class in the equilibrium of that very state (solved once per state, kept), settles the
// hand in whole chips, banks the prize of every seat that busted, moves the button, and goes on until `depth` hands
// are played or one player is left. The value of a seat is what it banked plus the ICM equity of the stacks that remain
// (`icmEquities`). Depth 0 is `icmEquities` itself. Pure: the pair table is handed in by the caller, nothing is read or
// written, and there is no clock (the service's external deadline bounds the time).
//
// The policy set is FROZEN before anything is scored. A solve cap that stopped the rollouts which reach new states
// would condition the estimate on the event "the request succeeds" and bias it; instead a pilot of independent rollouts
// solves the states it meets (up to `maxSolves`), and the scoring rollouts only read that set: a rollout that reaches a
// state outside it ends at the start of that hand with the table ICM as its leaf. The estimate is therefore the FGS
// "restricted to the policy set P" (P is a function of the pilot, which is independent of the scoring samples), and the
// cut rollouts are counted.
import { createHash } from 'node:crypto';
import { icmEquities } from '../../shared/icm.js';
import { HAND_CLASSES, combosOfClass, scoreCards } from '../../shared/poker-eval.js';
import { handValues } from '../pushfold/icm-value.js';
import { createIndependentSolver } from '../pushfold/pf-indep.js';
import { SCALE, buildGame, settleScaled, validateSpec } from '../pushfold/pf-game.js';
import { buildIndependentModel } from '../pushfold/pf-model.js';
import { createSolver } from '../pushfold/pf-solver.js';
import { pairSource } from '../pushfold/pf-source.js';
import { readList } from './input.js';
import { createRngFromWords } from './prng.js';

export class FgsError extends Error {
  /** `counts` (only an unreached history has them): `{ accepted, attempts }`, how many deals matched out of how many were tried. */
  constructor(code, message, counts = undefined) {
    super(`${code}: ${message}`);
    this.name = 'FgsError';
    this.code = code;
    if (counts !== undefined) { this.accepted = counts.accepted; this.attempts = counts.attempts; }
  }
}

const invalid = (message) => new FgsError('FGS_INVALID', message);

export const FGS_LIMITS = Object.freeze({
  maxDepth: 8,
  minSamples: 100,
  maxSamples: 20000,
  defaultSamples: 1000,
  maxDecisionSamples: 5000,
  maxSolves: 200,
  defaultMaxSolves: 120,
  pilotSamples: 200,
  maxPool: 2 ** 32, // depth >= 1: the leaf arithmetic must resolve the differences between actions
  maxChips: 2 ** 40,
  minAccepted: 30, // fgsDecision: fewer accepted deals than this and the history is called unreachable
  attemptsPerSample: 200,
  maxIterations: 300,
  gainTarget: 0.009,
  secondStackBb: 25,
  maxStackBb: 1000,
  lowCoverage: 0.25,
});

export const FGS_ASSUMPTIONS = Object.freeze([
  'Every seat plays the push/fold equilibrium of its state (fold or all in; independent seats for three or more players, a pot of at most two seats), whatever the real opponents do.',
  'Odd chips go to the seats with the largest fractional share (whole chips), not clockwise as the engine does.',
  'The value is the FGS restricted to the policy set solved by the pilot; a rollout that leaves it ends there with the table ICM.',
  'A decision a pot cap removed is a fold, except the hero\'s first choice in a decision, which is played as asked and settled in the pot (several seats included). Blinds and antes follow the levels given, one per hand.',
  'A value is an estimate from stacks, blinds and the payout list, not a proof of skill or profit.',
]);

const CLASS_OF = (() => {
  const table = new Uint8Array(52 * 52);
  HAND_CLASSES.forEach((name, cls) => {
    for (const [a, b] of combosOfClass(name)) { table[a * 52 + b] = cls; table[b * 52 + a] = cls; }
  });
  return table;
})();
const COMBOS = HAND_CLASSES.map((name) => combosOfClass(name));
const CLASS_INDEX = new Map(HAND_CLASSES.map((name, cls) => [name, cls]));

// purpose 2 is the hero's two cards of fgsDecision; odd chips are settled by fraction and seat number, so they draw nothing
const PURPOSE = Object.freeze({ deal: 0, action: 1, hero: 2 });

// The deficit form is used only by a seat that is much nearer to first prize than to the floor: it takes a sum over every
// lower place, whose rounding is noise for a payoff that is constant, so it is used only when the seat is more than this
// factor nearer (at exactly the factor the excess form is kept). The factor is a tuning constant: it weighs the precision
// gained against the extra sum, and no test asserts the number for its own sake (the boundary test is written for it).
const DEFICIT_FACTOR = 16;

// Rounding noise of a value. The terms of an ICM sum (prizes x probabilities, in `excess` or `deficit` form) are never
// negative, so every partial sum is at most the value itself and the error of `icmEquities` (one pass over 2^n subsets
// with n extensions each: the same worst-case operation count as `bubbleFactor` in icm-value.js) is at most
// `units x EPS x value`; a leaf adds the banked prizes of at most `depth` hands. A value, a difference or a standard error
// below the `resolution` of its seat is rounding noise, not an estimate.
const EPS = 2 ** -52;
const errorUnits = (n) => 5 * n * 2 ** (n - 1) + 2 * n;
const noiseOf = (roster, depth, largest) => (errorUnits(roster) + 4 * (depth + 1)) * EPS * largest;
// (`largest` here may include the largest gain of a decision, which never exceeds the larger of the two actions' values:
// every value of a domain is non-negative, so a difference of two of them is no larger than the larger one.)
// The running mean adds `n` terms of size at most `largest`, each add rounded (a bound that does not assume the order or
// the cancellation of the terms), and a reported value adds the prize offset back to a centred one (one more rounding of
// either size).
const meanNoise = (n, largest) => (n + 2) * EPS * largest;
const restoreNoise = (offset, largest) => EPS * (Math.abs(offset) + 2 * largest);

// ---------------------------------------------------------------- streams

/** SHA-256 of the ASCII key `holdem-fgs-v1|seed|phase|sample|attempt|hand|purpose|seat`, as eight 32-bit words. */
function digestWords(seed, phase, sample, attempt, hand, purpose, seat) {
  const digest = createHash('sha256').update(`holdem-fgs-v1|${seed}|${phase}|${sample}|${attempt}|${hand}|${purpose}|${seat}`).digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  return Array.from({ length: 8 }, (_, i) => view.getUint32(i * 4, false));
}

/** A number in [0, 1) from the xoshiro128** stream of one key: one seat's action draw. */
function unitOf(seed, phase, sample, attempt, hand, seat) {
  return createRngFromWords(digestWords(seed, phase, sample, attempt, hand, PURPOSE.action, seat).slice(0, 4)).unit();
}

/**
 * The deal of one hand for the whole original roster: `cards[2 s]`, `cards[2 s + 1]` for seat s, then the five board
 * cards. One 52-card shuffle per (sample, hand); `held` (fgsDecision) fixes seat `held.seat`'s two cards.
 */
function dealCards(seed, phase, sample, attempt, hand, roster, held) {
  const rng = createRngFromWords(digestWords(seed, phase, sample, attempt, hand, PURPOSE.deal, 0).slice(0, 4));
  const deck = [];
  for (let c = 0; c < 52; c += 1) if (held === undefined || (c !== held.cards[0] && c !== held.cards[1])) deck.push(c);
  const need = 2 * roster + 5 - (held === undefined ? 0 : 2);
  for (let i = 0; i < need; i += 1) {
    const j = i + rng.below(deck.length - i);
    const t = deck[i];
    deck[i] = deck[j];
    deck[j] = t;
  }
  if (held === undefined) return deck.slice(0, need);
  const cards = new Array(2 * roster + 5);
  let at = 0;
  for (let seat = 0; seat < roster; seat += 1) {
    if (seat === held.seat) { cards[2 * seat] = held.cards[0]; cards[2 * seat + 1] = held.cards[1]; } else { cards[2 * seat] = deck[at]; cards[2 * seat + 1] = deck[at + 1]; at += 2; }
  }
  for (let k = 0; k < 5; k += 1) cards[2 * roster + k] = deck[at + k];
  return cards;
}

/** The hero's two cards among the combos of its class, from the deal stream of the hand (taken before the shuffle). */
function heroCardsOf(seed, phase, sample, attempt, classIndex) {
  const rng = createRngFromWords(digestWords(seed, phase, sample, attempt, 0, PURPOSE.hero, 0).slice(0, 4));
  const combos = COMBOS[classIndex];
  return combos[rng.below(combos.length)];
}

// ---------------------------------------------------------------- table rules

/** The alive seats in the order the push/fold game wants them: UTG ... button, small blind, big blind (heads-up: button first). */
function specOrder(alive, button) {
  const n = alive.length;
  // the seat that holds the button: the alive seat at or after `button` (a busted button seat passes it on)
  let holder = alive.findIndex((seat) => seat >= button);
  if (holder < 0) holder = 0;
  if (n === 2) return [alive[holder], alive[(holder + 1) % 2]];
  return Array.from({ length: n }, (_, k) => alive[(holder + 3 + k) % n]);
}

/** The seat that holds the button after one hand: the next alive seat after `button`, wrapping round. */
function nextButton(alive, button) {
  const after = alive.find((seat) => seat > button);
  return after === undefined ? alive[0] : after;
}

/**
 * End stacks in whole chips of a settled hand. `nets` are the 1/2520-chip settlements (zero-sum); the scaled end stack
 * is floored and the odd chips go one each to the seats with the largest fractional share (the same fraction: the lower
 * seat NUMBER first; `seats[k]` is the number of the seat at index k). Chips are conserved exactly.
 */
function endStacks(start, nets, seats) {
  const n = start.length;
  const base = new Array(n);
  const rest = new Array(n);
  let have = 0;
  let total = 0;
  for (let k = 0; k < n; k += 1) {
    const scaled = start[k] * SCALE + nets[k];
    base[k] = Math.floor(scaled / SCALE);
    rest[k] = scaled - base[k] * SCALE;
    have += base[k];
    total += start[k];
  }
  let left = total - have;
  const order = [...Array(n).keys()].sort((a, b) => rest[b] - rest[a] || (seats === undefined ? a - b : seats[a] - seats[b]));
  for (const k of order) {
    if (left <= 0) break;
    base[k] += 1;
    left -= 1;
  }
  return base;
}

/** The pieces of the rules the tests look at on their own (not part of the service contract). */
// Test seam: a function that sees the settled state of every scoring sample (the exact whole-chip stacks, and the stacks
// before and after every hand played, where the busts are), so a test can value them in exact arithmetic. It is set only
// inside `probing` and is null in every other call.
let probe = null;

export const fgsRules = Object.freeze({
  probing: (fn, thunk) => {
    probe = fn;
    try { return thunk(); } finally { probe = null; }
  },
  engineOf: (raw) => { const request = readRequest(raw, false); return createEngine(request, newCounters(request.depth)); },
  specOrder: (...args) => specOrder(...args),
  nextButton: (...args) => nextButton(...args),
  endStacks: (...args) => endStacks(...args),
  digestWords: (...args) => digestWords(...args),
  unitOf: (...args) => unitOf(...args),
});

// ---------------------------------------------------------------- input

/** The named properties of a caller object, each read once; a read that throws is a refusal (the thrown value is never looked at). */
function readFields(object, names, what) {
  const out = {};
  let unreadable = false;
  try {
    for (const name of names) out[name] = object[name];
  } catch {
    unreadable = true;
  }
  if (unreadable) throw invalid(`${what} that cannot be read`);
  return out;
}

const whole = (value, name, min, max) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(`${name} must be a whole number from ${min} to ${max}`);
  return value;
};

function readBlinds(raw, hands) {
  const given = readList(Array.isArray(raw) ? raw : [raw], 1, 64, 'blinds lists 1 to 64 levels', invalid);
  const levels = given.map((row) => {
    if (row === null || typeof row !== 'object') throw invalid('a blind level is { sb, bb, ante }');
    const { sb, bb, ante } = readFields(row, ['sb', 'bb', 'ante'], 'a blind level');
    const small = whole(sb, 'sb', 1, FGS_LIMITS.maxChips);
    const big = whole(bb, 'bb', small + 1, FGS_LIMITS.maxChips);
    return Object.freeze({ sb: small, bb: big, ante: ante === undefined ? 0 : whole(ante, 'ante', 0, FGS_LIMITS.maxChips) });
  });
  return Array.from({ length: Math.max(hands, 1) }, (_, h) => levels[Math.min(h, levels.length - 1)]);
}

function readRequest(raw, decision) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('the request must be an object');
  const {
    stacks: rawStacks, button: rawButton, depth: rawDepth, prizes: rawPrizes, samples: rawSamples, maxSolves: rawSolves, seed: rawSeed, pairTable, blinds: rawBlinds,
    hero: rawHero, hand: rawHand, history: rawHistory,
  } = readFields(raw, ['stacks', 'button', 'depth', 'prizes', 'samples', 'maxSolves', 'seed', 'pairTable', 'blinds', ...(decision ? ['hero', 'hand', 'history'] : [])], 'a request');
  if (!decision && rawDepth === 0) { // depth 0 is icmEquities itself: the domain is that of shared/icm.js, not the rollout's
    return {
      depth: 0,
      stacks: readList(rawStacks, 1, 9, 'stacks lists 1 to 9 seats', invalid),
      prizes: readList(rawPrizes, 1, 9, 'prizes lists 1 to 9 places', invalid),
      seed: rawSeed === undefined ? 1 : whole(rawSeed, 'seed', 0, 0xffffffff),
    };
  }
  const stacks = readList(rawStacks, 2, 9, 'stacks lists 2 to 9 seats', invalid);
  let chips = 0;
  for (let i = 0; i < stacks.length; i += 1) {
    whole(stacks[i], 'a stack', 1, FGS_LIMITS.maxChips);
    chips += stacks[i];
  }
  if (!(chips <= FGS_LIMITS.maxChips)) throw invalid(`the stacks may add up to at most ${FGS_LIMITS.maxChips} chips`);
  const roster = stacks.length;
  const button = whole(rawButton, 'button', 0, roster - 1);
  const depth = whole(rawDepth, 'depth', decision ? 1 : 0, FGS_LIMITS.maxDepth);
  const prizes = readList(rawPrizes, 1, roster, `prizes lists 1 to ${roster} places`, invalid);
  let pool = 0;
  for (let i = 0; i < prizes.length; i += 1) {
    whole(prizes[i], 'a prize', 0, Number.MAX_SAFE_INTEGER);
    if (i > 0 && prizes[i] > prizes[i - 1]) throw invalid('a lower place cannot pay more than a higher one');
    pool += prizes[i];
  }
  if (!(prizes[0] > 0)) throw invalid('first place must pay something');
  if (!Number.isSafeInteger(pool)) throw invalid('the prizes must add up to at most 2^53 - 1');
  if (depth >= 1 && !(pool <= FGS_LIMITS.maxPool)) throw invalid('depth 1 or more needs prizes that add up to at most 2^32 units: the leaf arithmetic has to resolve the differences between actions');
  const samples = rawSamples === undefined ? FGS_LIMITS.defaultSamples
    : whole(rawSamples, 'samples', FGS_LIMITS.minSamples, decision ? FGS_LIMITS.maxDecisionSamples : FGS_LIMITS.maxSamples);
  const maxSolves = rawSolves === undefined ? FGS_LIMITS.defaultMaxSolves : whole(rawSolves, 'maxSolves', 1, FGS_LIMITS.maxSolves);
  const seed = rawSeed === undefined ? 1 : whole(rawSeed, 'seed', 0, 0xffffffff);
  // A value is a sum of prizes weighted by place probabilities; two exact rewritings keep a small difference between two
  // actions from drowning in the rounding of a large prize. `excess` values the prizes above the last place when every
  // place is paid (everybody gets that much); `deficit` values what a seat falls short of first place. A seat is valued in
  // the one in which its table value is more than 16 times nearer to zero (floating point is finest there), the excess form otherwise: value = floor + excess value =
  // top - deficit value. The policies are still solved for the prizes as they are.
  const top = prizes[0];
  const floor = prizes.length === roster ? prizes[prizes.length - 1] : 0;
  if (depth >= 1 && top === floor) throw invalid('every place that pays pays the same: there is nothing to play for');
  const padded = Array.from({ length: roster }, (_, place) => (place < prizes.length ? prizes[place] : 0));
  const table = icmEquities(stacks, prizes);
  const sign = table.map((value) => (DEFICIT_FACTOR * (top - value) < value - floor ? -1 : 1));
  const out = {
    stacks, roster, button, depth, prizes, pool, samples, maxSolves, seed, blinds: depth >= 1 ? readBlinds(rawBlinds, depth) : null,
    excess: padded.map((prize) => prize - floor),
    deficit: padded.map((prize) => top - prize),
    sign: Array.from(sign),
    offset: Array.from(sign, (one) => (one > 0 ? floor : top)),
  };
  if (depth >= 1) {
    if (pairTable === null || typeof pairTable !== 'object' || typeof pairTable.lookup !== 'function') throw invalid('a pair table (with lookup) is required for depth 1 or more');
    out.pairTable = pairTable;
  }
  if (decision) {
    out.hero = whole(rawHero, 'hero', 0, roster - 1);
    if (typeof rawHand !== 'string' || !CLASS_INDEX.has(rawHand)) throw invalid('hand is one of the 169 hand classes');
    out.hand = CLASS_INDEX.get(rawHand);
    if (typeof rawHistory !== 'string' || !/^[01]*$/.test(rawHistory)) throw invalid('history is a string of 0 (fold) and 1 (all in)');
    out.history = rawHistory;
  }
  return out;
}

// ---------------------------------------------------------------- the engine of one request

function createEngine(request, counters) {
  const {
    roster, prizes, excess, deficit, sign, seed, maxSolves, pairTable,
  } = request;
  // the domains in use: every seat's for `fgs`, the hero's for `fgsDecision`
  const needExcess = request.hero === undefined ? sign.some((one) => one > 0) : sign[request.hero] > 0;
  const needDeficit = request.hero === undefined ? sign.some((one) => one < 0) : sign[request.hero] < 0;
  const model = buildIndependentModel({ pairTable });
  const pair = pairSource(pairTable);
  const policies = new Map(); // solve key -> { rows: Map(node key -> act), converged }
  const games = new Map();

  const gameOf = (spec, maxIn) => {
    const key = JSON.stringify([spec.players, spec.sb, spec.bb, spec.ante, spec.stacks, maxIn ?? 0]);
    let game = games.get(key);
    if (game === undefined) {
      game = buildGame(maxIn === undefined ? spec : { ...spec, maxIn });
      games.set(key, game);
    }
    return game;
  };
  const keySets = new WeakMap();
  const keysOf = (game) => {
    let keys = keySets.get(game);
    if (keys === undefined) {
      keys = new Set(game.nodes.map((node) => node.key));
      keySets.set(game, keys);
    }
    return keys;
  };
  const sameSet = (a, b) => a.size === b.size && [...a].every((key) => b.has(key));

  /** The spec the policy is solved for: the stacks rounded to half a big blind when that keeps the game's nodes, else the real ones. */
  function solveSpecOf(spec) {
    const cap = spec.players === 2 ? undefined : 2;
    const q = Math.max(1, Math.floor(spec.bb / 2));
    const rounded = { ...spec, stacks: spec.stacks.map((x) => Math.round(x / q) * q) }; // a stack that rounds to 0 fails validation: the actual stacks are kept
    try {
      validateSpec(rounded);
      if (sameSet(keysOf(gameOf(rounded, cap)), keysOf(gameOf(spec, cap)))) return rounded;
    } catch (error) {
      if (error?.code !== 'PF_SPEC_INVALID') throw error;
    }
    return spec;
  }

  function solve(solveSpec) {
    const n = solveSpec.players;
    const spec = { ...solveSpec, maxIterations: FGS_LIMITS.maxIterations, gainTarget: FGS_LIMITS.gainTarget };
    const solver = n === 2 ? createSolver(spec, pair) : createIndependentSolver({ ...spec, maxIn: 2 }, model);
    while (!solver.progress().done) solver.step(25);
    const result = solver.result();
    const rows = new Map(result.nodes.map((node) => [node.key, node.act]));
    for (const key of keysOf(gameOf(solveSpec, n === 2 ? undefined : 2))) {
      if (!rows.has(key)) throw new FgsError('FGS_SOLVER_ROW_MISSING', `the solver has no row for node ${key}`);
    }
    return { rows, converged: result.converged === true };
  }

  /** The policy of a state: from the set, or (pilot only) solved and added while the budget lasts; null = outside the set. */
  function policyOf(spec, grow) {
    const solveSpec = solveSpecOf(spec);
    const key = JSON.stringify([solveSpec.players, solveSpec.sb, solveSpec.bb, solveSpec.ante, solveSpec.stacks, solveSpec.utility.prizes]);
    let policy = policies.get(key);
    if (policy === undefined && grow && counters.solves < maxSolves) {
      policy = solve(solveSpec);
      policies.set(key, policy);
      counters.solves += 1;
      if (!policy.converged) counters.unconverged += 1;
    }
    return policy ?? null;
  }

  /**
   * Plays one hand of `state` = `{ stacks, bank, button }` (original seat numbers) with the cards `cards`. Returns the
   * next state, `{ stop: 'range' | 'policy' }` before anything is played, or (fgsDecision) `{ rejected: true }` when a
   * seat before the hero acted otherwise than the history says. `watch` = `{ seat, history, bit }` makes that seat's
   * decision `bit` and checks `history` for the seats before it.
   */
  function specOf(state, level) {
    const alive = [];
    state.stacks.forEach((chips, seat) => { if (chips > 0) alive.push(seat); });
    const n = alive.length;
    const order = specOrder(alive, state.button);
    return {
      n,
      order,
      spec: {
        players: n,
        sb: level.sb,
        bb: level.bb,
        ante: level.ante,
        stacks: order.map((seat) => state.stacks[seat]),
        utility: { kind: 'icm', prizes: prizes.slice(0, n) },
      },
    };
  }

  /** True when the state is outside the range of the policy (the second largest stack over 25 BB, the largest over 1000 BB, or a spec the game refuses). */
  function outOfRange(spec, level) {
    const sorted = [...spec.stacks].sort((a, b) => b - a);
    if (!(sorted[1] <= FGS_LIMITS.secondStackBb * level.bb && sorted[0] <= FGS_LIMITS.maxStackBb * level.bb)) return true;
    try {
      validateSpec(spec);
    } catch (error) {
      if (error?.code === 'PF_SPEC_INVALID') return true;
      throw error;
    }
    return false;
  }

  function playHand(state, level, ctx, grow, cards, watch) {
    const { n, order, spec } = specOf(state, level);
    if (outOfRange(spec, level)) return { stop: 'range' };
    const policy = policyOf(spec, grow);
    if (policy === null) return { stop: 'policy' };
    const nodes = keysOf(gameOf(spec));
    let bits = 0;
    let history = '';
    for (let k = 0; k < n; k += 1) {
      const seat = order[k];
      const key = `${k}:${history}`;
      let bit = 0;
      if (nodes.has(key)) {
        const row = policy.rows.get(key);
        const draw = unitOf(seed, ctx.phase, ctx.sample, ctx.attempt, ctx.hand, seat);
        if (row !== undefined) bit = draw < row[CLASS_OF[cards[2 * seat] * 52 + cards[2 * seat + 1]]] ? 1 : 0;
        if (watch !== undefined && watch.seat === seat) {
          bit = watch.bit;
          if (row === undefined) { counters.outside += 1; counters.heroOutside = true; } // the cap removed the hero's own decision: still the hero's choice
        } else if (row === undefined) {
          counters.outside += 1; // the pot cap removed this decision: a fold
        }
        counters.decisions += 1;
      }
      if (watch !== undefined && k < watch.at && String(bit) !== watch.history[k]) return { rejected: true };
      if (bit === 1) bits |= 1 << k;
      history += bit;
    }
    const game = gameOf(spec);
    const seven = new Array(7);
    for (let k = 0; k < 5; k += 1) seven[2 + k] = cards[2 * roster + k];
    const ranks = order.map((seat) => {
      seven[0] = cards[2 * seat];
      seven[1] = cards[2 * seat + 1];
      return -scoreCards(seven);
    });
    const end = endStacks(spec.stacks, settleScaled(game, bits, ranks), order);
    const next = state.stacks.slice();
    order.forEach((seat, k) => { next[seat] = end[k]; });
    const bank = { excess: state.bank.excess.slice(), deficit: state.bank.deficit.slice() };
    if (end.some((chips) => chips === 0)) {
      const after = next.map((chips) => chips * SCALE);
      if (needExcess) {
        const values = handValues(state.stacks, after, excess);
        order.forEach((seat, k) => { if (end[k] === 0) bank.excess[seat] += values[seat]; });
      }
      if (needDeficit) {
        const values = handValues(state.stacks, after, deficit);
        order.forEach((seat, k) => { if (end[k] === 0) bank.deficit[seat] += values[seat]; });
      }
    }
    const survivors = [];
    next.forEach((chips, seat) => { if (chips > 0) survivors.push(seat); });
    const settled = { stacks: next, bank, button: survivors.length > 0 ? nextButton(survivors, state.button) : state.button };
    if (probe !== null) settled.hands = [...(state.hands ?? []), { start: state.stacks.slice(), end: next.slice() }];
    return settled;
  }

  /** What each seat is worth after the rollout, in the domain of that seat (see readRequest): `sign` of the value above `offset`. */
  const leafOf = (state) => {
    const above = needExcess ? icmEquities(state.stacks, excess) : null;
    const below = needDeficit ? icmEquities(state.stacks, deficit) : null;
    // a seat whose domain is not in use (fgsDecision reads the hero only) is NaN, never a number that could be mistaken for a value
    return sign.map((one, seat) => {
      if (one > 0) return above === null ? NaN : state.bank.excess[seat] + above[seat];
      return below === null ? NaN : state.bank.deficit[seat] + below[seat];
    });
  };
  const aliveCount = (state) => state.stacks.reduce((count, chips) => count + (chips > 0 ? 1 : 0), 0);
  /** The nodes of the first hand's game and the order of its seats (the hero's decision must exist). */
  const firstHand = (state, level) => {
    const { order, spec } = specOf(state, level);
    if (outOfRange(spec, level)) return { stop: 'range' }; // before the game is built: a stack over 1000 BB is not a game
    return { order, nodes: keysOf(gameOf(spec)) };
  };
  return {
    playHand, leafOf, aliveCount, firstHand, solveSpecOf, policyOf,
  };
}

const newCounters = (depth) => ({
  solves: 0, unconverged: 0, decisions: 0, outside: 0, heroOutside: false, range: new Array(depth).fill(0), policySet: new Array(depth).fill(0),
});

/** Plays hands `from`..`depth - 1` of one rollout from `state`; counts what stopped it; returns the state it ended in. */
function rolloutState(engine, request, state0, from, ctx, grow, counters) {
  let state = state0;
  for (let hand = from; hand < request.depth; hand += 1) {
    if (engine.aliveCount(state) < 2) break;
    const cards = dealCards(request.seed, ctx.phase, ctx.sample, ctx.attempt, hand, request.roster);
    const next = engine.playHand(state, request.blinds[hand], { ...ctx, hand }, grow, cards);
    if (next.stop !== undefined) {
      if (next.stop === 'range') counters.range[hand] += 1; else counters.policySet[hand] += 1;
      break;
    }
    state = next;
  }
  return state;
}

/** The leaf values of a rollout. */
const continueRollout = (engine, request, state0, from, ctx, grow, counters) => engine.leafOf(rolloutState(engine, request, state0, from, ctx, grow, counters));

const rootOf = (request) => ({
  stacks: request.stacks.slice(),
  bank: { excess: new Array(request.roster).fill(0), deficit: new Array(request.roster).fill(0) },
  button: request.button,
});

// ---------------------------------------------------------------- FGS

/**
 * The FGS of every seat: `{ stacks, button, blinds, prizes, depth, samples?, seed?, maxSolves?, pairTable }`.
 * Exception to the output contract: a value of depth 0 is `icmEquities` itself, exact by the definition of the shared
 * ICM, so it carries no `resolution`; every value of depth 1 or more (and of `fgsDecision`) does.
 * Returns `{ depth, samples, seed, values: [{ seat, value, se }], solves, unconverged, truncated: { range, policySet },
 * lowCoverage, outsideModel, decisionVisits, assumptions }` (`decisionVisits`: the decisions the rollouts passed, what `outsideModel` is a share of; a decision also says `heroOutside`). Depth 0 is `icmEquities` itself, defined on every input.
 */
export function fgs(raw) {
  const request = readRequest(raw, false);
  if (request.depth === 0) {
    let equity;
    try {
      equity = icmEquities(request.stacks, request.prizes);
    } catch (error) { // our own copies of the lists: the shared ICM refuses them
      throw invalid(error instanceof Error ? error.message : 'the stacks or prizes are refused by the ICM');
    }
    return {
      depth: 0,
      samples: 0,
      seed: request.seed,
      values: equity.map((value, seat) => ({ seat, value, se: 0 })),
      solves: 0,
      unconverged: 0,
      truncated: { range: [], policySet: [] },
      lowCoverage: false,
      outsideModel: 0,
      decisionVisits: 0,
      assumptions: [...FGS_ASSUMPTIONS],
    };
  }
  const counters = newCounters(request.depth);
  const engine = createEngine(request, counters);
  const root = rootOf(request);
  const rootCards = dealCards(request.seed, 0, -1, 0, 0, request.roster);
  const first = engine.playHand(root, request.blinds[0], { phase: 0, sample: -1, attempt: 0, hand: 0 }, true, rootCards);
  if (first.stop === 'range') throw new FgsError('FGS_OUT_OF_RANGE', 'the first hand is outside the range of the policy (the second stack over 25 big blinds, or a stack over 1000)');
  // the pilot decides the policy set; its values are thrown away
  const pilot = Math.min(request.samples, FGS_LIMITS.pilotSamples);
  const pilotCounters = newCounters(request.depth);
  for (let sample = 0; sample < pilot; sample += 1) continueRollout(engine, request, root, 0, { phase: 0, sample, attempt: 0 }, true, pilotCounters);
  const { solves, unconverged } = counters;
  // scoring: the set is read only
  const scoring = newCounters(request.depth);
  counters.decisions = 0;
  counters.outside = 0;
  counters.solves = request.maxSolves; // closed: nothing is solved from here on
  const anchor = new Float64Array(request.roster);
  const largest = new Float64Array(request.roster);
  const mean = new Float64Array(request.roster);
  const m2 = new Float64Array(request.roster);
  for (let sample = 0; sample < request.samples; sample += 1) {
    const settled = rolloutState(engine, request, root, 0, { phase: 1, sample, attempt: 0 }, false, scoring);
    if (probe !== null) probe({ kind: 'fgs', sample, stacks: settled.stacks.slice(), hands: settled.hands ?? [] });
    const values = engine.leafOf(settled);
    const n = sample + 1;
    for (let seat = 0; seat < request.roster; seat += 1) {
      if (sample === 0) anchor[seat] = values[seat]; // centred on the first value: a constant leaves no variance behind
      largest[seat] = Math.max(largest[seat], Math.abs(values[seat]));
      const x = values[seat] - anchor[seat];
      const d = x - mean[seat];
      mean[seat] += d / n;
      m2[seat] += d * (x - mean[seat]);
    }
  }
  const cut = scoring.policySet.reduce((a, b) => a + b, 0);
  return {
    depth: request.depth,
    samples: request.samples,
    seed: request.seed,
    values: Array.from(mean, (value, seat) => ({
      seat,
      value: request.offset[seat] + request.sign[seat] * (anchor[seat] + value),
      se: Math.sqrt(m2[seat] / Math.max(1, request.samples - 1) / request.samples),
      resolution: noiseOf(request.roster, request.depth, largest[seat]) + meanNoise(request.samples, largest[seat]) + restoreNoise(request.offset[seat], largest[seat]),
    })),
    solves,
    unconverged,
    truncated: { range: scoring.range, policySet: scoring.policySet },
    lowCoverage: cut > FGS_LIMITS.lowCoverage * request.samples,
    outsideModel: counters.decisions === 0 ? 0 : counters.outside / counters.decisions,
    decisionVisits: counters.decisions,
    assumptions: [...FGS_ASSUMPTIONS],
  };
}

// ---------------------------------------------------------------- one decision

const moments = () => ({
  n: 0, first: 0, mean: 0, m2: 0, largest: 0,
});
function push(acc, value) {
  if (acc.n === 0) acc.first = value; // centred on the first value: a constant leaves no variance behind
  acc.largest = Math.max(acc.largest, Math.abs(value));
  const x = value - acc.first;
  acc.n += 1;
  const d = x - acc.mean;
  acc.mean += d / acc.n;
  acc.m2 += d * (x - acc.mean);
}
const summary = (acc, offset, sign) => ({ value: offset + sign * (acc.first + acc.mean), se: acc.n > 1 ? Math.sqrt(acc.m2 / (acc.n - 1) / acc.n) : 0 });

/**
 * What going all in is worth against folding for `hero` holding the hand class `hand`, after the seats before it acted as
 * `history` (a string of 0 = fold and 1 = all in, one bit per seat before the hero in the order of the hand): the hero's
 * value after the hand (depth 1) and after `depth` hands, for both actions and their paired difference. The deals are
 * drawn conditional on the hero's class and on the history by rejection; both actions play the same deal and the same
 * later draws. `{ stacks, button, blinds, prizes, depth, hero, hand, history, samples?, seed?, maxSolves?, pairTable }`.
 */
export function fgsDecision(raw) {
  const request = readRequest(raw, true);
  const counters = newCounters(request.depth);
  const engine = createEngine(request, counters);
  const root = rootOf(request);
  const hand0 = engine.firstHand(root, request.blinds[0]);
  if (hand0.stop === 'range') throw new FgsError('FGS_OUT_OF_RANGE', 'the first hand is outside the range of the policy (the second stack over 25 big blinds, or a stack over 1000)');
  const { order, nodes } = hand0;
  const at = order.indexOf(request.hero);
  if (request.history.length !== at) throw invalid(`the history has one bit per seat before the hero (${at})`);
  let walked = '';
  for (let k = 0; k < at; k += 1) {
    if (request.history[k] === '1' && !nodes.has(`${k}:${walked}`)) throw invalid(`seat ${order[k]} has no decision after ${walked === '' ? 'nobody' : walked}, so it cannot be in`);
    walked += request.history[k];
  }
  if (!nodes.has(`${at}:${request.history}`)) throw invalid('the hero has no decision after that history');
  const pickCards = (phase, sample, attempt) => {
    const held = { seat: request.hero, cards: heroCardsOf(request.seed, phase, sample, attempt, request.hand) };
    return dealCards(request.seed, phase, sample, attempt, 0, request.roster, held);
  };
  const ctxAt = (phase, sample, attempt) => ({
    phase, sample, attempt, hand: 0,
  });
  const accepted = (phase, wanted, grow, sink) => {
    const cap = Math.max(1, wanted) * FGS_LIMITS.attemptsPerSample;
    let attempts = 0;
    let count = 0;
    while (count < wanted && attempts < cap) {
      const attempt = attempts;
      attempts += 1;
      const cards = pickCards(phase, count, attempt);
      const ctx = ctxAt(phase, count, attempt);
      const seen = { decisions: counters.decisions, outside: counters.outside };
      const fold = engine.playHand(root, request.blinds[0], ctx, grow, cards, { seat: request.hero, at, history: request.history, bit: 0 });
      if (fold.rejected) { // a thrown-away deal leaves no trace in the diagnostics
        counters.decisions = seen.decisions;
        counters.outside = seen.outside;
        continue;
      }
      const shove = engine.playHand(root, request.blinds[0], ctx, grow, cards, { seat: request.hero, at, history: request.history, bit: 1 });
      sink(fold, shove, ctx);
      count += 1;
    }
    return { count, attempts };
  };
  // pilot: solves the states of both branches
  const pilotWanted = Math.min(request.samples, FGS_LIMITS.pilotSamples);
  const pilotCounters = newCounters(request.depth);
  // the pilot only solves states: how many deals match the history is decided by the scoring phase alone
  accepted(0, pilotWanted, true, (fold, shove, ctx) => {
    continueRollout(engine, request, fold, 1, ctx, true, pilotCounters);
    continueRollout(engine, request, shove, 1, ctx, true, pilotCounters);
  });
  const solves = counters.solves;
  const unconverged = counters.unconverged;
  counters.solves = request.maxSolves;
  counters.decisions = 0;
  counters.outside = 0;
  counters.heroOutside = false;
  const scoring = newCounters(request.depth);
  const one = { fold: moments(), shove: moments(), gain: moments() };
  const deep = { fold: moments(), shove: moments(), gain: moments() };
  const scored = accepted(1, request.samples, false, (fold, shove, ctx) => {
    const a1 = engine.leafOf(fold)[request.hero];
    const b1 = engine.leafOf(shove)[request.hero];
    push(one.fold, a1); push(one.shove, b1); push(one.gain, b1 - a1);
    const foldEnd = rolloutState(engine, request, fold, 1, ctx, false, scoring);
    const shoveEnd = rolloutState(engine, request, shove, 1, ctx, false, scoring);
    if (probe !== null) {
      probe({
        kind: 'decision', sample: ctx.sample, fold: fold.stacks.slice(), shove: shove.stacks.slice(),
        foldLast: foldEnd.stacks.slice(), shoveLast: shoveEnd.stacks.slice(), foldHands: foldEnd.hands, shoveHands: shoveEnd.hands,
      });
    }
    const aN = engine.leafOf(foldEnd)[request.hero];
    const bN = engine.leafOf(shoveEnd)[request.hero];
    push(deep.fold, aN); push(deep.shove, bN); push(deep.gain, bN - aN);
  });
  if (scored.count < FGS_LIMITS.minAccepted) throw new FgsError('FGS_HISTORY_UNREACHED', `only ${scored.count} of ${scored.attempts} deals matched the history`, { accepted: scored.count, attempts: scored.attempts });
  const cut = scoring.policySet.reduce((a, b) => a + b, 0);
  const offsetOfHero = request.offset[request.hero];
  const signOfHero = request.sign[request.hero];
  const view = (acc, depth) => {
    const largest = Math.max(acc.fold.largest, acc.shove.largest);
    const centred = noiseOf(request.roster, depth, largest) + meanNoise(acc.fold.n, Math.max(largest, acc.gain.largest));
    const gain = { ...summary(acc.gain, 0, signOfHero), resolution: 2 * centred };
    const absolute = centred + restoreNoise(offsetOfHero, largest);
    return {
      fold: { ...summary(acc.fold, offsetOfHero, signOfHero), resolution: absolute },
      shove: { ...summary(acc.shove, offsetOfHero, signOfHero), resolution: absolute },
      gain: { ...gain, resolved: Math.abs(gain.value) > gain.resolution },
    };
  };
  return {
    depth: request.depth,
    hero: request.hero,
    hand: HAND_CLASSES[request.hand],
    history: request.history,
    seed: request.seed,
    accepted: scored.count,
    attempts: scored.attempts,
    afterOneHand: view(one, 1),
    afterDepth: view(deep, request.depth),
    solves,
    unconverged,
    truncated: { range: scoring.range, policySet: scoring.policySet },
    lowCoverage: cut > FGS_LIMITS.lowCoverage * 2 * scored.count,
    outsideModel: counters.decisions === 0 ? 0 : counters.outside / counters.decisions,
    decisionVisits: counters.decisions,
    heroOutside: counters.heroOutside,
    assumptions: [...FGS_ASSUMPTIONS],
  };
}
