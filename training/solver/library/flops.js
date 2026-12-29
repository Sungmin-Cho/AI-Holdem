// The strategically different flops (#577, pure): two flops are the same when renaming the suits makes one the other.
// 1,755 of them stand for all 22,100.
import { cardInt } from '../../../shared/poker-eval.js';

const RANKS = '23456789TJQKA';
const SUITS = 'cdhs';
const RENAMINGS = (() => {
  const out = [];
  const place = (rest, done) => {
    if (rest.length === 0) out.push(done);
    rest.forEach((suit, i) => place([...rest.slice(0, i), ...rest.slice(i + 1)], [...done, suit]));
  };
  place([0, 1, 2, 3], []);
  return out;
})();

const later = (a, b) => { for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i]; return false; };
/** Of three { rank, suit }: the normal form as three numbers, high card first, and how many flops it stands for. */
function normal(cards) {
  const images = new Set();
  let best = null;
  for (const names of RENAMINGS) {
    const image = cards.map(({ rank, suit }) => rank * 4 + 3 - names[suit]).sort((a, b) => b - a);
    images.add(image.join());
    if (best === null || later(image, best)) best = image;
  }
  return { best, count: images.size };
}
const written = (best) => best.map((x) => `${RANKS[x >> 2]}${SUITS[3 - (x & 3)]}`);

/**
 * The flop three cards ('Ks', ...) are, whatever their order and suits: { id, cards, count }. `cards` is its normal form:
 * ranks from high to low, and of the 24 ways to name the suits the one that comes first (clubs before diamonds before
 * hearts before spades, card by card); `id` is those cards joined; `count` is how many flops are the same one.
 */
export function flopOf(cards) {
  const ints = Array.isArray(cards) && cards.length === 3 ? cards.map((card) => cardInt(card)) : [];
  if (ints.length !== 3 || ints.some((card) => card < 0) || new Set(ints).size !== 3) throw new TypeError('a flop is three different cards');
  const { best, count } = normal(cards.map((card) => ({ rank: RANKS.indexOf(card[0].toUpperCase()), suit: SUITS.indexOf(card[1].toLowerCase()) })));
  const names = written(best);
  return { id: names.join(''), cards: names, count };
}

/** Every flop in its normal form, in the order of their ids. */
export function allFlops() {
  const found = new Map();
  for (let a = 0; a < 52; a += 1) for (let b = a + 1; b < 52; b += 1) for (let c = b + 1; c < 52; c += 1) {
    const { best, count } = normal([a, b, c].map((x) => ({ rank: x >> 2, suit: x & 3 })));
    const names = written(best);
    const id = names.join('');
    if (!found.has(id)) found.set(id, { id, cards: names, count });
  }
  return [...found.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
}
