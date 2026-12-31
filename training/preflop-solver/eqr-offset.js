// The additive correction of a two-seat flop end (#498 PR-C2, DESIGN §14.5.2, §14.5.3). Pure.
//
// Of a deal (a of the lower seat, b of the higher) the lower seat's share of the pot is e(a, b) + d(a) - d(b), the higher seat's the rest: e is the
// showdown equity, d each class's correction as a part of the pot. A share of one deal may be below 0 or above 1: chips of the later streets are lost
// or won with it. The two shares of a deal add up to 1.
//
// The floor. A seat at the flop can always fold, so a class's share against the whole of the other's range is not below 0. That is a rule of the
// settlement, read off the two reaches at the end, not a choice of the seats: a class whose share is below FLOOR gives the pot up, the other seat has
// all of it at those deals (where both give up, the first to act has folded), the shares are taken again, and so on until no more classes do. It ends:
// a class that has given up stays so. No rule that is fixed by the deal could do this and still let a strong class have more than the pot.
import { SPR_MID } from './eqr.js';
import { invalid } from './errors.js';

/** Below this a class's share is below nothing. (Not 0: a share of nothing comes out a hair to either side by the order of its sum.) */
export const FLOOR = -1e-9;
/** Whoever has summed the shares another way asks here only where one of them is under this: above it no order of a sum can put one below the floor. */
export const NEAR_FLOOR = 1e-7;

// What a correction is made of. Each effect is a number for each class of each player, times what the end is: { potType (POT_TYPES), side (who raised
// last: 1 the player in position, -1 the one out of position, 0 nobody: a limped pot), seats (of the table) }.
const EFFECTS = Object.freeze({
  base: () => 1,
  raiser: ({ side }) => side,
  limped: ({ potType }) => (potType === 0 ? 1 : 0),
  reraised: ({ potType }) => (potType >= 2 ? 1 : 0),
  'raiser-reraised': ({ potType, side }) => (potType >= 2 ? side : 0),
  'heads-up': ({ seats }) => (seats === 2 ? 1 : 0),
});
/** The forms that are candidates (DESIGN §14.5.5), by the names of their effects. */
export const OFFSET_FORMS = Object.freeze({
  O1: Object.freeze(['base']),
  O2: Object.freeze(['base', 'raiser']),
  O3: Object.freeze(['base', 'raiser', 'limped', 'reraised']),
  O4: Object.freeze(['base', 'raiser', 'limped', 'reraised', 'raiser-reraised']),
  O5: Object.freeze(['base', 'raiser', 'limped', 'reraised', 'heads-up']),
});

/** A number as whole thousandths, the half away from 0. */
export const signedThousandths = (x) => { const whole = Math.floor(Math.abs(x) * 1000 + 0.5); return x < 0 && whole > 0 ? -whole : whole; };

/** How much each effect counts at an end, by the names given: with nothing behind it all goes (a showdown); 1 at an SPR of 3. */
export function effectsAt(names, end) {
  const { potType, band, side } = end;
  if (!(Number.isInteger(band) && band >= 0 && band < SPR_MID.length) || ![-1, 0, 1].includes(side) || (side === 0) !== (potType === 0)) throw invalid('a flop end has a band, a kind of pot and, unless it is limped, who raised last');
  const deep = (SPR_MID[band] / (SPR_MID[band] + 1)) / 0.75;
  return names.map((name) => { if (!Object.hasOwn(EFFECTS, name)) throw invalid(`no effect is called ${name}`); return EFFECTS[name](end) * deep; });
}

/** A table's effects checked: a list of { name, oop, ip } with a base first, each name once, whole thousandths of the pot from -1000 to 1000 for each class. */
export function readEffects(effects, classes) {
  if (!Array.isArray(effects) || effects.length === 0 || effects[0]?.name !== 'base') throw invalid('an additive table is a list of effects, the base first');
  if (new Set(effects.map(({ name }) => name)).size !== effects.length || !effects.every(({ name }) => Object.hasOwn(EFFECTS, name))) throw invalid('an additive table has effects there are, each once');
  for (const one of effects) for (const who of ['oop', 'ip']) if (!Array.isArray(one[who]) || one[who].length !== classes || !one[who].every((x) => Number.isInteger(x) && Math.abs(x) <= 1000)) throw invalid('an effect is a whole number of thousandths of the pot for each class, no more than the pot');
  return Object.freeze(effects.map(({ name, oop, ip }) => Object.freeze({ name, oop: Object.freeze([...oop]), ip: Object.freeze([...ip]) })));
}

/** The largest correction, up or down, of any class at any end there can be. */
export function largestOffset(table) {
  let most = 0;
  for (let band = 0; band < SPR_MID.length; band += 1) {
    for (const [potType, side] of [[0, 0], [1, 1], [1, -1], [2, 1], [2, -1]]) {
      for (const seats of [2, 3]) for (const row of offsetsOf(table, { potType, band, side, seats })) for (const x of row) most = Math.max(most, Math.abs(x));
    }
  }
  return most;
}

/** The corrections of an end from a table's effects ({ name, oop, ip }, whole thousandths): [out of position, in position], a number for each class. */
export function offsetsOf({ effects }, end) {
  const x = effectsAt(effects.map(({ name }) => name), end);
  return ['oop', 'ip'].map((who) => Float64Array.from(effects[0][who], (_, c) => effects.reduce((sum, one, k) => sum + (x[k] * one[who][c]) / 1000, 0)));
}

/**
 * The shares of a two-seat end. `end`: { classes, W (the weight of dealing a and b, a of the lower seat first; null where the reaches hold the weights),
 * E (the lower seat's equity), reach: [lower, higher], offsets: [lower, higher], first: the seat (0 lower, 1 higher) that acts first on the flop }.
 * Returns { shares: [lower, higher] (a class's part of the pot against the other's reach; 0 where it meets nobody), marks: the classes that gave the pot
 * up, floor: the part of the deals at which one did, rounds }. The one place that decides who gives up: the kernel asks here too. `marks` to begin with
 * is for the tests.
 */
export function offsetShares({ classes: C, W, E, reach, offsets, first }, { marks = [new Uint8Array(C), new Uint8Array(C)] } = {}) {
  const [upA, upB] = marks;
  const firstAll = first === 0 ? 0 : 1; // the lower seat's part where the first to act has folded
  let shares;
  for (let rounds = 0; ; rounds += 1) {
    const won = [new Float64Array(C), new Float64Array(C)];
    const met = [new Float64Array(C), new Float64Array(C)];
    let floored = 0;
    let dealt = 0;
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        const cell = a * C + b;
        const w = W === null ? 1 : W[cell];
        if (w === 0) continue;
        const [upFirst, upSecond] = first === 0 ? [upA[a], upB[b]] : [upB[b], upA[a]];
        const share = upFirst === 1 ? firstAll : upSecond === 1 ? 1 - firstAll : E[cell] + offsets[0][a] - offsets[1][b];
        const wa = w * reach[1][b];
        const wb = w * reach[0][a];
        won[0][a] += wa * share;
        met[0][a] += wa;
        won[1][b] += wb * (1 - share);
        met[1][b] += wb;
        dealt += wa * reach[0][a];
        if (upFirst === 1 || upSecond === 1) floored += wa * reach[0][a];
      }
    }
    shares = won.map((row, seat) => row.map((x, c) => (met[seat][c] > 0 ? x / met[seat][c] : 0)));
    const more = shares.map((row, seat) => [...row.keys()].filter((c) => marks[seat][c] === 0 && row[c] < FLOOR));
    if (more[0].length + more[1].length === 0) return { shares, marks, floor: dealt > 0 ? floored / dealt : 0, rounds };
    more.forEach((classes, seat) => { for (const c of classes) marks[seat][c] = 1; });
  }
}
