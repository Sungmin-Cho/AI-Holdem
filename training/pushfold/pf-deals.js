// Real-deck deals for the diagnostic of #413 PR-B2c: a reproducible stream of full deals (hole cards of every seat, then a
// five-card board) reduced to what the push/fold game needs, the hand class and the seven-card score of every seat.
// No cards leave this module; the stream is SHA-256 in counter mode, so the same (role, players, seed) gives the same
// deals on every machine and the two roles ('check-a', 'check-b') never share a hash input.
import { createHash } from 'node:crypto';
import { HAND_CLASSES, combosOfClass, scoreCards } from '../../shared/poker-eval.js';
import { PushFoldError } from './pf-game.js';

const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);
const CLASSES = HAND_CLASSES.length;

export const DEAL_ROLES = Object.freeze(['check-a', 'check-b']);
const MIN_RELATIVE = 1e-12; // the same floor as the solver's opening range
export const MAX_DEALS = 2 ** 22;

const COMBOS = HAND_CLASSES.flatMap((name, cls) => combosOfClass(name).map(([a, b]) => ({ a, b, cls })));
const CLASS_OF = (() => {
  const table = new Uint8Array(52 * 52);
  for (const { a, b, cls } of COMBOS) { table[a * 52 + b] = cls; table[b * 52 + a] = cls; }
  return table;
})();

/** The domain string that is hashed with the counter: role, seats and seed make a stream of their own. */
export const domainOf = (role, players, seed) => `holdem-pushfold-v1|${role}|${players}|${seed}`;

/** 32-bit words of SHA-256(domain|counter), read as big-endian unsigned integers. */
function stream(domain) {
  let counter = 0;
  let words = null;
  let at = 8;
  const next = () => {
    if (at === 8) {
      const digest = createHash('sha256').update(`${domain}|${counter}`).digest();
      counter += 1;
      words = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
      at = 0;
    }
    const word = words.getUint32(at * 4, false);
    at += 1;
    return word;
  };
  // An integer in [0, k) without modulo bias: words at or above the largest multiple of k are dropped.
  const below = (k) => {
    const limit = Math.floor(4294967296 / k) * k;
    let x = next();
    while (x >= limit) x = next();
    return x % k;
  };
  // A number in [0, 1) with 53 random bits.
  const unit = () => {
    const high = next() >>> 11; // 21 bits
    const low = next(); // 32 bits
    return (high * 4294967296 + low) / 9007199254740992;
  };
  return { below, unit };
}

function checkDimensions(players, count) {
  if (!Number.isInteger(players) || players < 2 || players > 9) throw refuse('players is a whole number from 2 to 9');
  if (!Number.isInteger(count) || count < 1 || count > MAX_DEALS) throw refuse(`the number of deals is a whole number from 1 to ${MAX_DEALS}`);
}

/**
 * The deals one stream makes, handed one at a time to `visit(cards)` with `cards` = `[seat 0 hole 1, hole 2, seat 1 ...,
 * board x5]` (one array reused). With `opener`, that seat's hole cards are drawn first among the 1,326 combos with the
 * weight `fractions[class]` of their class and everything else is dealt from the 50 cards left.
 */
export function forEachDeal({ players, count, role, seed, opener, fractions }, visit) {
  checkDimensions(players, count);
  if (!DEAL_ROLES.includes(role)) throw refuse(`the role of a deal stream is one of ${DEAL_ROLES}`);
  if (!Number.isSafeInteger(seed) || seed < 0) throw refuse('the seed is a whole number of at least 0');
  let cumulative = null;
  if (opener !== undefined) {
    if (!Number.isInteger(opener) || opener < 0 || opener >= players) throw refuse('the opener is a seat');
    if (!(fractions instanceof Float64Array || Array.isArray(fractions)) || fractions.length !== CLASSES) throw refuse(`fractions are ${CLASSES} numbers`);
    let top = 0;
    for (let c = 0; c < CLASSES; c += 1) {
      const f = fractions[c];
      if (!(typeof f === 'number' && f >= 0 && f <= 1)) throw refuse(`the fraction of class ${c} is ${f}`);
      if (f > top) top = f;
    }
    if (!(top > 0)) throw refuse('the opening range holds no class');
    for (let c = 0; c < CLASSES; c += 1) {
      if (fractions[c] > 0 && !(fractions[c] / top >= MIN_RELATIVE)) throw refuse(`the fraction of class ${c} is below ${MIN_RELATIVE} of the largest: a sum of numbers of such different size would lose it`);
    }
    cumulative = new Float64Array(COMBOS.length);
    let sum = 0;
    COMBOS.forEach(({ cls }, i) => { sum += fractions[cls] / top; cumulative[i] = sum; }); // the largest fraction first: a tiny range keeps its shape
  } else if (fractions !== undefined) throw refuse('fractions belong to a deal with an opener');
  const { below, unit } = stream(domainOf(role, players, seed));
  const deck = new Uint8Array(52);
  const cards = new Array(2 * players + 5);
  for (let d = 0; d < count; d += 1) {
    for (let i = 0; i < 52; i += 1) deck[i] = i;
    let first = 0; // the cards before `first` are placed
    if (opener !== undefined) {
      const target = unit() * cumulative[cumulative.length - 1];
      let lo = 0;
      let hi = COMBOS.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cumulative[mid] > target) hi = mid; else lo = mid + 1; }
      while (lo > 0 && cumulative[lo] === cumulative[lo - 1]) lo -= 1; // rounding at the very top: step back to a combo that weighs something
      const { a, b } = COMBOS[lo];
      cards[2 * opener] = a;
      cards[2 * opener + 1] = b;
      deck[a] = deck[0]; deck[0] = a; // move the opener's cards to the front and keep them out of the shuffle
      const at = deck.indexOf(b, 1);
      deck[at] = deck[1]; deck[1] = b;
      first = 2;
    }
    const need = 2 * players + 5 - first;
    for (let i = first; i < first + need; i += 1) { const j = i + below(52 - i); const t = deck[i]; deck[i] = deck[j]; deck[j] = t; }
    let slot = first;
    for (let s = 0; s < players; s += 1) {
      if (s === opener) continue;
      cards[2 * s] = deck[slot]; cards[2 * s + 1] = deck[slot + 1];
      slot += 2;
    }
    for (let k = 0; k < 5; k += 1) cards[2 * players + k] = deck[slot + k];
    visit(cards, d);
  }
}

/**
 * `{ classes: Uint8Array(count * players), scores: Int32Array(count * players) }` of one stream: the hand class and
 * the seven-card score (higher is stronger) of every seat of every deal.
 */
export function dealHands(options) {
  const { players, count } = options;
  checkDimensions(players, count); // before anything is allocated
  const classes = new Uint8Array(count * players);
  const scores = new Int32Array(count * players);
  const seven = new Array(7);
  forEachDeal(options, (cards, d) => {
    for (let k = 0; k < 5; k += 1) seven[2 + k] = cards[2 * players + k];
    for (let s = 0; s < players; s += 1) {
      const a = cards[2 * s];
      const b = cards[2 * s + 1];
      classes[d * players + s] = CLASS_OF[a * 52 + b];
      seven[0] = a; seven[1] = b;
      scores[d * players + s] = scoreCards(seven);
    }
  });
  return { classes, scores };
}
