// Which form the calibrated table has (#498 PR-C2, DESIGN §14.5.5): the forms, how each is scored on the calibration's second pass, which one is taken, and
// whether the measurement may go on with it. Pure, and from whole numbers alone (halves.json), so what was decided can be worked out again by anyone.
//
// The calibration's flops are eight, and every situation has some of them. A form is scored on flops that what predicts it has not seen: the flops go in two
// groups by the parity of their place in the list, and a situation's group is predicted by a fit to the other group's shares of the other situations. Each
// group has three estimates of the shares: `shares` from its four flops, and `halves`, from two of them each. (m - half)(m - other half) is a squared error
// without the noise of the flops, if the two do not lean on each other.
//
// (What the ranges owe to the first pass, which saw all eight flops, is not parted: the score is one of these ranges, and may lean to either side.)
import { invalid } from './errors.js';
import { OFFSET_FORMS, offsetShares, offsetsOf } from './eqr-offset.js';
import { equationsOf, fitOffset } from './eqr-offset-fit.js';
import { dealWeights, fitProportional, predictedShares } from './eqr-fit.js';
import { lastRaiser } from './flop-ends.js';

export const LIMITS = Object.freeze({ score: 0.6, near: 1.02, part: 0.36, se: 1.9, bias: 0.025, most: 0.05 });
/** The calibration's flops of a situation by where they stand in the list: [{ odd, halves: [[place, place], [place, place]] }]. */
export function groupsOf(places) {
  return [0, 1].map((odd) => ({ odd, places: places.filter((place) => place % 2 === odd).sort((a, b) => a - b) })).filter((group) => group.places.length > 0)
    .map(({ odd, places: own }) => { if (own.length !== 4) throw invalid('a group is of four flops'); return { odd, places: own, halves: [[own[0], own[2]], [own[1], own[3]]] }; });
}
/** How many of the validation's situations are of each cell (eqr-v2-plan.json; a test counts them there): the mix the look ahead is weighed by. */
export const VALIDATION_MIX = Object.freeze({ 'limped/b4': 2, 'limped/b5': 2, 'limped/b6': 3, 'raised/b3': 4, 'raised/b4': 3, 'raised/b5': 5, 'raised/b6': 2, '3bet/b3': 3 });

/** Who the two seats of a flop end are to a table, from its history: { side (who raised last: 1 in position, -1 out of it, 0 nobody), lowerFirst (whether the lower seat acts first) }. */
export function endOfHistory(history, seats) {
  const folded = new Set(history.split(' ').filter((step) => step.endsWith('f')).map((step) => Number(step[0])));
  const left = Array.from({ length: seats }, (_, seat) => seat).filter((seat) => !folded.has(seat));
  if (left.length !== 2) throw invalid(`"${history}" is no flop of two seats`);
  // (the small blind acts first after the flop, then the big blind, then the others in their order; of two seats the big blind does)
  const turn = (seat) => (seats === 2 ? 1 - seat : (seat + 2) % seats);
  const lowerFirst = turn(left[0]) < turn(left[1]);
  const raiser = lastRaiser(history);
  if (raiser === null) return { side: 0, lowerFirst };
  return { side: (raiser === left[0]) === lowerFirst ? -1 : 1, lowerFirst };
}

/**
 * The shares a preflop solve would pay two seats of a flop end by a table, class by class, out of position first: { shares, floor }. `table`: { effects } of an
 * additive table, or { rows: [oop, ip] } of a proportional one (v1's, or a reference form's). `models`: the product's own arrays, `two` { W, E } of the joint
 * model and `more` { m, E } of the independent one: what a share is near the floor is decided on the numbers the kernel has. `real`: whether real cards are
 * dealt (of two seats), or each seat for itself.
 */
export function sharesBy(table, { potType, band, seats, history, ranges }, models, { real: two = seats === 2 } = {}) {
  const C = ranges[0].length;
  const { W, E } = two ? models.two : { W: null, E: models.more.E };
  if (table.rows !== undefined) return { shares: predictedShares('proportional', { classes: C, W, E }, ranges, table.rows, two ? null : models.more.m), floor: 0 };
  const { side, lowerFirst } = endOfHistory(history, seats);
  const by = (pair) => (lowerFirst ? pair : [pair[1], pair[0]]); // (out of position first, or by the seats: it is its own way back)
  const reach = by(ranges).map((row) => (two ? Float64Array.from(row) : Float64Array.from(row, (x, c) => x * models.more.m[c])));
  const { shares, floor } = offsetShares({ classes: C, W, E, reach, offsets: by(offsetsOf(table, { potType, band, side, seats })), first: lowerFirst ? 0 : 1 });
  return { shares: by(shares), floor };
}

const REFERENCES = Object.freeze({ P0: ({ potType, band }) => `${potType}/${band}`, P1: () => '' });
export const FORM_NAMES = Object.freeze([...Object.keys(REFERENCES), ...Object.keys(OFFSET_FORMS)]);
const mean = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;
const noFit = (message) => Object.assign(invalid(message), { fit: true });

/**
 * The scores of the forms. `situations` (as halves.json has them, read as numbers): [{ name, cell, potType, band, seats, history, ranges, reach, shares (of all
 * its flops), groups: [{ odd: 0 | 1, shares, halves: [first, second] }] }]. `pair`: { classes, W, E, combos } for the fits; `models` as sharesBy; `v1`:
 * (situation) => the rows of v1 at its end. `seen` (tests): what was predicted, of which situation and group, and from which.
 * Returns { base (v1's errors: { clean, plain }), old (v1's by situation), leans (by situation, a number a group: how far the bias of its halves is apart,
 * squared), score(name, { beside }) => a form with its `rows`, by situation: { clean, plain, bias, floor } }.
 */
export function formScorer({ situations, pair, models, v1, seen = () => {} }) {
  const read = situations.map((one) => ({ ...one, side: endOfHistory(one.history, one.seats).side, weights: dealWeights(pair, one.reach) }));
  const units = read.flatMap((one, s) => one.groups.map((group) => ({ s, odd: group.odd, one: { ...one, shares: group.shares }, group })));
  const whole = read.map((one, s) => ({ s, one }));
  const made = new Map();
  const equations = (item) => { if (!made.has(item)) made.set(item, equationsOf(pair, item.one)); return made.get(item); };
  const tableOf = (name, list, of) => {
    try {
      if (REFERENCES[name] === undefined) return { effects: fitOffset(pair, list.map(({ one }) => one), name, list.map(equations)).effects };
      const cell = list.filter(({ one }) => REFERENCES[name](one) === REFERENCES[name](of));
      return cell.length === 0 ? null : { rows: fitProportional(pair, cell.map(({ one }) => one)).map((row) => Float64Array.from(row, (x) => x / 1000)) };
    } catch (error) { throw noFit(error.message); }
  };
  /** Of a prediction against a group: the error without the noise, the error with it, and what the range out of position is given too much of. */
  const against = ({ shares: m, floor }, { weights }, { shares: t, halves: [first, second] }) => {
    let [clean, plain, bias] = [0, 0, 0];
    for (const p of [0, 1]) for (let c = 0; c < pair.classes; c += 1) {
      const w = weights[p][c] / 2;
      clean += w * (m[p][c] - first[p][c]) * (m[p][c] - second[p][c]);
      plain += w * (m[p][c] - t[p][c]) ** 2;
      if (p === 0) bias += weights[0][c] * (m[0][c] - t[0][c]);
    }
    return { clean, plain, bias, floor };
  };
  /** The errors by situation (the mean of its groups') of what `predict` says of each group. */
  const bySituation = (predict) => {
    const rows = units.map((unit) => against(predict(unit), read[unit.s], unit.group));
    return read.map((_, s) => { const mine = rows.filter((_row, u) => units[u].s === s); return Object.fromEntries(['clean', 'plain', 'bias', 'floor'].map((key) => [key, mean(mine.map((row) => row[key]))])); });
  };
  const old = bySituation(({ s }) => sharesBy({ rows: v1(read[s]) }, read[s], models));
  const base = { clean: mean(old.map(({ clean }) => clean)), plain: mean(old.map(({ plain }) => plain)) };
  if (!(base.clean > 0)) throw invalid('the errors of v1 are not told from the noise: nothing can be scored by them (ask)');
  const ratio = (rows) => Math.sqrt(Math.max(0, mean(rows.map(({ clean }) => clean))) / base.clean);
  const lean = ({ weights }, { halves: [first, second] }) => { let sum = 0; for (let c = 0; c < pair.classes; c += 1) sum += (weights[0][c] * (first[0][c] - second[0][c])) / 2; return sum * sum; };

  const score = (name, { beside = true } = {}) => {
    const candidate = REFERENCES[name] === undefined;
    const numbers = 2 * pair.classes * (candidate ? OFFSET_FORMS[name].length : new Set(read.map(REFERENCES[name])).size);
    const form = { candidate, numbers, score: null, noisy: null, floor: null, beside: null, failed: null, besideFailed: null, rows: null };
    /** The errors when each group is predicted by a fit to `from(unit)`; a list that was fitted to before is not fitted to again. */
    const errors = (from, how) => {
      const fits = new Map();
      return bySituation((unit) => {
        const list = from(unit);
        if (list.length === 0) throw noFit('there is nothing to predict a group from');
        const key = `${list.map((item) => `${item.s}.${item.odd ?? ''}`).join()}|${candidate ? '' : REFERENCES[name](read[unit.s])}`;
        if (!fits.has(key)) fits.set(key, tableOf(name, list, read[unit.s]));
        const table = fits.get(key) ?? { rows: v1(read[unit.s]) }; // (a cell no other situation is of keeps v1's numbers)
        const told = sharesBy(table, read[unit.s], models);
        seen({ name, how, s: unit.s, odd: unit.odd, from: list.map(({ s, odd }) => ({ s, odd })), table, shares: told.shares });
        return told;
      });
    };
    try {
      // the score: nothing a group is predicted from has one of its flops, or is of its situation
      const rows = errors((unit) => units.filter((other) => other.odd !== unit.odd && other.s !== unit.s), 'apart');
      Object.assign(form, { rows, score: ratio(rows), noisy: Math.sqrt(mean(rows.map(({ plain }) => plain)) / base.plain), floor: mean(rows.map(({ floor }) => floor)) });
    } catch (error) { if (error.fit !== true) throw error; form.failed = error.message; }
    // beside it: each situation left out alone, the fit to all the flops of the others
    if (beside) try { form.beside = ratio(errors((unit) => whole.filter((other) => other.s !== unit.s), 'alone')); } catch (error) { if (error.fit !== true) throw error; form.besideFailed = error.message; }
    return form;
  };
  return { base, old, leans: read.map((one) => one.groups.map((group) => lean(one, group))), score };
}

/** The form that is taken: of the candidates no more than a fiftieth behind the best, the one of the fewest numbers (then the better, then the first). null: there is none. */
export function takenOf(forms) {
  const there = Object.entries(forms).filter(([, form]) => form.candidate && form.failed === null);
  const best = Math.min(...there.map(([, form]) => form.score));
  return there.filter(([, form]) => form.score <= LIMITS.near * best).sort(([, x], [, y]) => x.numbers - y.numbers || x.score - y.score)[0]?.[0] ?? null;
}

/**
 * Takes a form and says whether the measurement may go on with it: the four conditions of DESIGN §14.5.5, and no reference that does better. `cells`: each
 * situation's cell; `forms`, `old`, `leans`, `base` as formScorer has them. Returns the record of form.json without its sources.
 */
export function decideForm({ cells, forms, old, leans, base, mix = VALIDATION_MIX }) {
  const taken = takenOf(forms);
  const told = Object.fromEntries(Object.entries(forms).map(([name, { rows: _rows, ...form }]) => [name, form]));
  const record = { taken, forms: told, v1: base, ahead: null, bias: null, conditions: null, proceed: false, why: [] };
  if (taken === null) return { ...record, why: ['no candidate could be fitted'] };
  const { rows, score, noisy } = forms[taken];
  // the verdict's first condition, looked ahead at: by the validation's mix of cells, with how the situations of a cell differ as the noise
  const d = rows.map(({ clean }, s) => clean - LIMITS.part * old[s].clean);
  const aheadOf = (groups) => {
    let [t, variance] = [0, 0];
    for (const [of, weight] of groups) {
      if (of.length < 2) throw invalid('a cell of the look ahead has two situations or more');
      const middle = mean(of.map((s) => d[s]));
      t += weight * middle;
      variance += of.reduce((sum, s) => sum + ((weight / of.length) * (d[s] - middle)) ** 2, 0) * (of.length / (of.length - 1));
    }
    const se = Math.sqrt(variance);
    return { t, se, upper: t + LIMITS.se * se };
  };
  const all = cells.map((_, s) => s);
  const total = Object.values(mix).reduce((sum, count) => sum + count, 0);
  record.ahead = { mix: aheadOf(Object.entries(mix).map(([cell, count]) => [all.filter((s) => cells[s] === cell), count / total])), alike: aheadOf([[all, 1]]) };
  // the second: the noise of a situation's bias, from how far the halves of its groups are apart, over the situations of as many groups
  const noiseOf = (count) => { const of = leans.filter((one) => one.length === count); return of.length === 0 ? null : Math.sqrt(mean(of.flat()) / count); };
  const noise = { one: noiseOf(1), two: noiseOf(2) };
  const sizes = rows.map(({ bias }) => Math.abs(bias));
  record.bias = { mean: mean(sizes), most: Math.max(...sizes), beyond: Math.max(...sizes.map((size, s) => size - LIMITS.se * (leans[s].length === 1 ? noise.one : noise.two))), noise };
  record.conditions = [score <= LIMITS.score, record.ahead.mix.upper < 0, noisy <= LIMITS.score || record.ahead.mix.upper < 0, record.bias.mean <= LIMITS.bias && record.bias.beyond <= LIMITS.most];
  const names = ['the score is above its limit', 'the first condition of the verdict is not foreseen to hold', 'the score holds without the noise alone', 'the bias is above its limits'];
  record.why = [...names.filter((_, k) => !record.conditions[k]), ...Object.entries(forms).filter(([, form]) => !form.candidate && form.score !== null && form.score < score).map(([name]) => `${name}, which is no candidate, does better`)];
  record.proceed = record.why.length === 0;
  return record;
}

/** Scores every form and decides: the record of form.json without its sources. */
export function chooseForm({ mix, log = () => {}, ...given }) {
  const scorer = formScorer(given);
  const forms = {};
  for (const name of FORM_NAMES) {
    const form = scorer.score(name);
    forms[name] = form;
    log(`${name} (${form.numbers} numbers): ${form.failed ?? `score ${form.score.toFixed(4)}, with the noise ${form.noisy.toFixed(4)}, gave up ${(100 * form.floor).toFixed(3)}% of the deals`}; each left out alone ${form.besideFailed ?? form.beside.toFixed(4)}`);
  }
  return decideForm({ cells: given.situations.map(({ cell }) => cell), forms, ...scorer, mix });
}
