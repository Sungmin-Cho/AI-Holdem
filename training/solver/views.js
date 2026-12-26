// What the lab shows of one decision node besides its strategy (pure: no I/O, no clock of its own, no randomness): the
// value of the mix a hand class actually plays, the hand categories of the acting range, and the equity of the acting
// range against the opponent's reach. Every number here is of the node's own reaches, as the solve's average strategies
// bring the hands there: a comparison inside one solve, not a proof of anything.
//
// Equity is what the cards are worth at a showdown with no more betting: for a hand h of the acting player, the share of
// the deals (an opponent hand j, by its reach, and a runout r of the cards nobody holds) that h wins, a tie counting one
// half. The value said is within EQUITY_LIMITS.bound of the exact rational value of the reaches it was given (equityOf).
import { HAND_CLASSES, describeMadeHand, drawsOf, scoreCards } from '../../shared/poker-eval.js';

export const EQUITY_LIMITS = Object.freeze({
  // The most one answer's equity may take, in ms (#445 PR-D design 3.2), and the bound every value is within.
  ms: 2000,
  bound: 1e-6,
  // A hand whose rounding estimate is past this (a tenth of the bound) is summed again directly; the estimate has a
  // slack of its own (`slack`), so the bound holds when the estimate is several times too small.
  threshold: 1e-7,
  slack: 4,
  // How long the work runs before the event loop gets a turn.
  sliceMs: 20,
  // Hand evaluations per ms on one thread, for the estimate made before anything is computed (measured: see the design).
  evaluationsPerMs: 2000,
});
const UNIT = 2 ** -53;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const round = (value, digits) => { const k = 10 ** digits; return Math.round(value * k) / k; };

// ---- the value of the mix a class plays ---------------------------------------------------------------------------

/**
 * Of every hand class of the acting player that is reached: what its hands' mix is worth, Σ_a freq_a × ev_a hand by hand
 * (unrounded), weighted by each hand's share of the node (`numbers.weight`, its reach times the opponent reach it meets).
 * A hand that plays an action that has no value (one the solve did not train, `supported`) is a class whose mix has none
 * (null), whatever else is true of the hand; otherwise a hand with no values (it meets too little of the opponent) is left
 * out, as the class's mean values leave it out. `numbers` is solution.js decisionNumbers.
 */
export function classMixValues(numbers, hands, { indexes = null } = {}) {
  const { p, n, actions, average, weight, possible, ev, supported = null } = numbers;
  const rows = new Map();
  const combos = [];
  for (let i = 0; i < n; i += 1) {
    // A hand asked about one by one is valued whatever its own reach (its strategy and values are there); only the hands the
    // node's weight holds make their class's value.
    const live = weight[i] > 0;
    const asked = indexes?.has(i) ?? false;
    if (!live && !asked) continue;
    const k = hands[p].cls[i];
    let row = null;
    if (live) { row = rows.get(k); if (!row) rows.set(k, row = { hands: [], top: 0, missing: false }); }
    // (Before the hand's own conditioning: a sliver of the opponent's reach does not make an untrained action valued.)
    let untrained = false;
    if (supported) for (let a = 0; a < actions && !untrained; a += 1) untrained = average[a * n + i] > 0 && !supported[a];
    if (untrained) {
      if (row) row.missing = true;
      if (asked) combos.push([i, null]);
      continue;
    }
    if (!possible(i)) continue;
    let value = 0;
    let missing = false;
    for (let a = 0; a < actions; a += 1) {
      const freq = average[a * n + i];
      if (!(freq > 0)) continue;
      const v = ev(a, i);
      if (v === null) { missing = true; break; }
      value += freq * v;
    }
    if (asked) combos.push([i, missing ? null : value]);
    if (!row) continue;
    if (missing) { row.missing = true; continue; }
    row.hands.push(i, value);
    if (weight[i] > row.top) row.top = weight[i];
  }
  // The mean is taken on the weights scaled by the power of two of the class's largest: a product of tiny weights and values
  // would round in the subnormal range before it is divided (a weight is a product of reaches, which can be as small as a
  // double goes), and a power of two scales every weight exactly (ordinary weights give what they gave unscaled).
  const mean = (row) => {
    // (In two factors: 2^1074 is past the largest double, and each factor is a power of two the doubles hold.)
    const shift = -split(row.top)[1];
    const first = 2 ** Math.trunc(shift / 2);
    const second = 2 ** (shift - Math.trunc(shift / 2));
    let sum = 0;
    let total = 0;
    for (let j = 0; j < row.hands.length; j += 2) { const w = (weight[row.hands[j]] * first) * second; sum += w * row.hands[j + 1]; total += w; }
    return sum / total;
  };
  const classes = [...rows.entries()].sort((x, y) => x[0] - y[0]).map(([k, row]) => ({ cls: HAND_CLASSES[k],
    value: row.missing || !(row.top > 0) ? null : round(mean(row), 3) }));
  return { classes, combos: new Map(combos.map(([i, value]) => [i, value === null ? null : round(value, 3)])) };
}

// ---- hand categories ------------------------------------------------------------------------------------------------

// What a made hand is called here: the evaluator's category and, for a pair and for three of a kind, its detail. On the
// river a hand that plays the board is that, whatever the evaluator says besides (it gives `2c 3c` on `As Ah Kd Qc Js` the
// detail "보드 페어" and `playsBoard` together).
const MADE = Object.freeze(['high-card', 'pair', 'two-pair', 'trips', 'straight', 'flush', 'full-house', 'quads', 'straight-flush']);
const DETAILS = Object.freeze({ '오버페어': 'overpair', '미들 포켓페어': 'middle-pair', '언더페어': 'underpair', '탑페어': 'top-pair', '세컨드페어': 'second-pair',
  '약한 페어': 'weak-pair', '보드 페어': 'board-pair', '셋': 'set', '트립스': 'trips', '보드 트리플': 'board-trips' });
/** The made-hand categories, in order (a partition of the hands: each is in one), and the draws (a hand may be in several). */
export const MADE_CATEGORIES = Object.freeze(['plays-board', 'straight-flush', 'quads', 'full-house', 'flush', 'straight', 'set', 'trips', 'board-trips', 'two-pair',
  'overpair', 'top-pair', 'middle-pair', 'second-pair', 'underpair', 'weak-pair', 'board-pair', 'high-card']);
export const DRAW_CATEGORIES = Object.freeze(['flush-draw', 'open-ended', 'double-gutshot', 'gutshot']);

/** The made-hand category of two hole cards on a board (ints), one of MADE_CATEGORIES. */
export function madeCategory(hole, board) {
  const made = describeMadeHand(hole, board);
  if (made.playsBoard) return 'plays-board';
  if (made.detail !== null && Object.hasOwn(DETAILS, made.detail)) return DETAILS[made.detail];
  return MADE[made.category];
}
/** The draws of two hole cards on a flop or a turn board (none on the river), some of DRAW_CATEGORIES. */
export function drawCategories(hole, board) {
  if (board.length >= 5) return [];
  const draws = drawsOf(hole, board);
  const out = [];
  if (draws.flushDraw) out.push('flush-draw');
  if (draws.straightDraw !== null) out.push(draws.straightDraw);
  return out;
}

/**
 * The categories of the acting range at a node: for each, how many of its hands are there, their share of the node
 * (`numbers.weight`), and the hand classes they are of. Only the node's own hands and board are read.
 */
export function rangeCategories(numbers, hands, board, { indexes = null } = {}) {
  const { p, n, weight, total } = numbers;
  const of = (ids) => new Map(ids.map((id) => [id, { combos: 0, weight: 0, classes: new Set() }]));
  const made = of(MADE_CATEGORIES);
  const draws = of(DRAW_CATEGORIES);
  const combos = new Map();
  for (let i = 0; i < n; i += 1) {
    // A hand asked about one by one has its categories whatever its own reach, if the board leaves it its cards; only the
    // hands the node's weight holds are counted.
    const live = weight[i] > 0;
    const asked = indexes?.has(i) ?? false;
    const hole = [hands[p].c1[i], hands[p].c2[i]];
    if (!live && !(asked && !board.includes(hole[0]) && !board.includes(hole[1]))) continue;
    const k = hands[p].cls[i];
    const id = madeCategory(hole, board);
    const drawing = drawCategories(hole, board);
    if (live) {
      for (const [table, key] of [[made, id], ...drawing.map((draw) => [draws, draw])]) {
        const row = table.get(key);
        row.combos += 1;
        row.weight += weight[i];
        row.classes.add(k);
      }
    }
    if (asked) combos.set(i, { made: id, draws: drawing });
  }
  const list = (table) => [...table.entries()].filter(([, row]) => row.combos > 0).map(([id, row]) => ({ id, combos: row.combos,
    share: total > 0 ? round(row.weight / total, 6) : 0, classes: [...row.classes].sort((x, y) => x - y).map((k) => HAND_CLASSES[k]) }));
  return { made: list(made), draws: list(draws), combos };
}

// ---- equity -----------------------------------------------------------------------------------------------------------

// x = m × 2^e with m in [1, 2), for a positive finite x (subnormals too): powers of two are exact down to 2^-1074.
function split(x) {
  let e = Math.floor(Math.log2(x));
  let m = x / 2 ** e;
  while (m >= 2) { m /= 2; e += 1; }
  while (m < 1) { m *= 2; e -= 1; }
  return [m, e];
}

// The runouts of a board: every set of the cards it lacks from the cards it does not hold, as arrays of ints.
function runoutsOf(board) {
  const deck = [];
  for (let card = 0; card < 52; card += 1) if (!board.includes(card)) deck.push(card);
  const missing = 5 - board.length;
  if (missing === 0) return [[]];
  if (missing === 1) return deck.map((card) => [card]);
  const out = [];
  for (let x = 0; x < deck.length; x += 1) for (let y = x + 1; y < deck.length; y += 1) out.push([deck[x], deck[y]]);
  return out;
}

// The hands asked about one by one that have no reach of their own and that the board leaves their cards: valued besides.
function valuedBesides(mine, rMine, board, asked) {
  const out = new Set();
  for (const i of asked) {
    if (!Number.isInteger(i) || i < 0 || i >= mine.c1.length || rMine[i] > 0) continue;
    if (board.includes(mine.c1[i]) || board.includes(mine.c2[i])) continue;
    out.add(i);
  }
  return [...out];
}

/** How much work the equity of a node is (hand evaluations) and about how long it takes, in ms, before any is done. */
export function equityWork({ hands, p, reach, board, asked = [] }) {
  const live = (q) => { let count = 0; for (let i = 0; i < reach[q].length; i += 1) if (reach[q][i] > 0) count += 1; return count; };
  const runouts = runoutsOf(board).length;
  const evaluations = runouts * (live(p) + live(1 - p) + valuedBesides(hands[p], reach[p], board, asked).length);
  return { evaluations, ms: Math.ceil(evaluations / EQUITY_LIMITS.evaluationsPerMs), runouts, hands: hands[p].c1.length };
}

/**
 * The equity of the acting player's hands at a node, as a generator: it yields between runouts (so its driver can give the
 * event loop a turn and look at the solve) and returns { combos: Float64Array (NaN where there is none), classes: Map(class
 * index -> value or null) }. `hands` are the spot's two hand lists, `p` the acting player, `reach` both reaches at the node,
 * `board` the node's board (ints). Only hands with reach are valued.
 *
 * The value of a hand is within EQUITY_LIMITS.bound of E, the exact rational value of the reaches given (design 3.2):
 *   - one sweep over the runouts: both ranges sorted by strength, prefix sums of the opponent reach below and up to a
 *     strength, those of every card's hands besides, and card removal by inclusion–exclusion (the hand with the same two
 *     cards is counted back once in the inclusive prefix and the total, and never in the strict one: it ties);
 *   - the same in whole numbers (how many opponent hands with reach win, tie, meet): a hand that meets none has no value,
 *     one that wins or ties none is 0, one that loses and ties none 1, one that only ties ½, exactly;
 *   - a rounding estimate per hand, ε = slack × n × u × A / D (A the sum of every partial sum its cells were made of, n
 *     the longest chain of additions): a hand past the threshold is summed again in a second sweep, opponent hand by
 *     opponent hand (a sum of terms that are not negative);
 *   - a class is the mean of its hands' values weighted by reach × met reach, each weight scaled by a power of two of the
 *     class's largest, so that no small reach is lost to an underflow (dc5: a reach of Number.MIN_VALUE).
 * `tune` is a test seam (`direct: false` sums nothing again, `scale: false` weighs the class unscaled, `slack` another
 * slack, `threshold` another threshold, `report({ estimates, again })` hears each hand's estimate and those summed again).
 */
export function* equitySteps({ hands, p, reach, board, asked = [] }, tune = {}) {
  const { direct = true, scale = true, slack = EQUITY_LIMITS.slack, threshold = EQUITY_LIMITS.threshold, report = null } = tune;
  const mine = hands[p];
  const them = hands[1 - p];
  const rMine = reach[p];
  const rThem = reach[1 - p];
  const n = mine.c1.length;
  const m = them.c1.length;
  const liveMine = [];
  for (let i = 0; i < n; i += 1) if (rMine[i] > 0) liveMine.push(i);
  // The hands valued: those with reach, and those asked about one by one whatever their own reach (a hand's equity is the
  // opponent reach it meets; its own reach only weighs it in its class, where the hands without any are not).
  const valued = [...liveMine, ...valuedBesides(mine, rMine, board, asked)];
  const liveThem = [];
  for (let j = 0; j < m; j += 1) if (rThem[j] > 0) liveThem.push(j);
  // The opponent hand of the same two cards as a hand of mine, if there is one.
  const sameOf = new Int32Array(n).fill(-1);
  {
    const byCards = new Map();
    for (const j of liveThem) byCards.set(Math.min(them.c1[j], them.c2[j]) * 52 + Math.max(them.c1[j], them.c2[j]), j);
    for (const i of valued) sameOf[i] = byCards.get(Math.min(mine.c1[i], mine.c2[i]) * 52 + Math.max(mine.c1[i], mine.c2[i])) ?? -1;
  }
  const runouts = runoutsOf(board);
  const N = new Float64Array(n);
  const D = new Float64Array(n);
  const A = new Float64Array(n);
  const wins = new Float64Array(n);
  const ties = new Float64Array(n);
  const meets = new Float64Array(n);
  const seven = new Int32Array(7);
  const full = new Int32Array(5);
  board.forEach((card, k) => { full[k] = card; });
  const strengthMine = new Int32Array(n);
  const strengthThem = new Int32Array(m);
  const keysMine = new Float64Array(valued.length);
  const keysThem = new Float64Array(liveThem.length);
  // Per card: the reach and the count of the opponent hands below the strength in hand (strict) and up to it (inclusive),
  // and in all.
  const sR = new Float64Array(52); const iR = new Float64Array(52); const tR = new Float64Array(52);
  const sC = new Float64Array(52); const iC = new Float64Array(52); const tC = new Float64Array(52);
  const score = (c1, c2) => { seven[0] = c1; seven[1] = c2; for (let k = 0; k < 5; k += 1) seven[2 + k] = full[k]; return scoreCards(seven); };
  // The strengths of a runout's hands, and the hands of each side that do not hold one of its cards, sorted by strength.
  function deal(runout) {
    for (let k = 0; k < runout.length; k += 1) full[board.length + k] = runout[k];
    const blocked = (c1, c2) => runout.includes(c1) || runout.includes(c2);
    let a = 0;
    for (const j of liveThem) { if (blocked(them.c1[j], them.c2[j])) continue; strengthThem[j] = score(them.c1[j], them.c2[j]); keysThem[a++] = strengthThem[j] * 4096 + j; }
    let b = 0;
    for (const i of valued) { if (blocked(mine.c1[i], mine.c2[i])) continue; strengthMine[i] = score(mine.c1[i], mine.c2[i]); keysMine[b++] = strengthMine[i] * 4096 + i; }
    const them_ = keysThem.subarray(0, a).sort();
    const mine_ = keysMine.subarray(0, b).sort();
    return { them: them_, mine: mine_ };
  }
  for (const runout of runouts) {
    const sorted = deal(runout);
    sR.fill(0); iR.fill(0); tR.fill(0); sC.fill(0); iC.fill(0); tC.fill(0);
    let tReach = 0; let tCount = 0;
    for (const key of sorted.them) {
      const j = key % 4096;
      const r = rThem[j];
      tReach += r; tCount += 1;
      tR[them.c1[j]] += r; tR[them.c2[j]] += r; tC[them.c1[j]] += 1; tC[them.c2[j]] += 1;
    }
    let below = 0; let upTo = 0;
    let sReach = 0; let sCount = 0; let iReach = 0; let iCount = 0;
    const list = sorted.them;
    for (const key of sorted.mine) {
      const i = key % 4096;
      const s = strengthMine[i];
      while (below < list.length && strengthThem[list[below] % 4096] < s) {
        const j = list[below] % 4096; const r = rThem[j];
        sReach += r; sCount += 1; sR[them.c1[j]] += r; sR[them.c2[j]] += r; sC[them.c1[j]] += 1; sC[them.c2[j]] += 1;
        below += 1;
      }
      while (upTo < list.length && strengthThem[list[upTo] % 4096] <= s) {
        const j = list[upTo] % 4096; const r = rThem[j];
        iReach += r; iCount += 1; iR[them.c1[j]] += r; iR[them.c2[j]] += r; iC[them.c1[j]] += 1; iC[them.c2[j]] += 1;
        upTo += 1;
      }
      const a = mine.c1[i]; const b = mine.c2[i];
      const same = sameOf[i];
      // (The same two cards are dealt to nobody else: a hand of mine that this runout does not block does not block that one.)
      const wSame = same >= 0 ? rThem[same] : 0;
      const cSame = same >= 0 ? 1 : 0;
      const sNet = sReach - sR[a] - sR[b];
      const iNet = iReach - iR[a] - iR[b] + wSame;
      const tNet = tReach - tR[a] - tR[b] + wSame;
      // Twice the value: the reach beaten twice and the reach tied once, halved only after the division (half a subnormal
      // reach is no reach: a tie at Number.MIN_VALUE would be lost).
      N[i] += sNet + iNet;
      D[i] += tNet;
      A[i] += sReach + sR[a] + sR[b] + iReach + iR[a] + iR[b] + tReach + tR[a] + tR[b] + 2 * wSame;
      const sN = sCount - sC[a] - sC[b];
      const iN = iCount - iC[a] - iC[b] + cSame;
      wins[i] += sN;
      ties[i] += iN - sN;
      meets[i] += tCount - tC[a] - tC[b] + cSame;
    }
    yield;
  }
  const value = new Float64Array(n).fill(NaN);
  // What each valued hand meets of the opponent reach, as its value was computed: the class's weights.
  const met = new Float64Array(n);
  const again = [];
  const chain = m + runouts.length + 8;
  // A hand whose value its counts give exactly keeps that value; its weight in the class (what it meets) is summed again
  // like any other hand's when the estimate says the sweep's may be off.
  const exact = new Map();
  const estimates = report ? new Map() : null;
  for (const i of valued) {
    if (meets[i] === 0) continue;
    if (wins[i] === 0 && ties[i] === 0) exact.set(i, 0);
    else if (wins[i] === meets[i]) exact.set(i, 1);
    else if (ties[i] === meets[i]) exact.set(i, 0.5);
    // (The ratio first: of subnormal reaches, A × u is no number at all.)
    const estimate = D[i] > 0 ? slack * chain * UNIT * (A[i] / D[i]) : Infinity;
    met[i] = D[i];
    estimates?.set(i, estimate);
    if (exact.has(i)) value[i] = exact.get(i);
    if (direct && !(estimate <= threshold)) { again.push(i); continue; }
    if (!exact.has(i)) value[i] = Math.min(1, Math.max(0, (N[i] / D[i]) * 0.5));
  }
  report?.({ estimates, again: [...again] });
  // The second sweep: each hand past the threshold against each opponent hand, runout by runout. Its driver is told before it
  // starts (SECOND_SWEEP), to weigh what it takes: as much as the first, at the least.
  if (again.length > 0) {
    yield SECOND_SWEEP;
    const n2 = new Float64Array(n);
    const d2 = new Float64Array(n);
    for (const runout of runouts) {
      const sorted = deal(runout);
      const valid = new Set();
      for (const key of sorted.mine) valid.add(key % 4096);
      for (const i of again) {
        if (!valid.has(i)) continue;
        const a = mine.c1[i]; const b = mine.c2[i]; const s = strengthMine[i];
        let win = 0; let met = 0;
        for (const key of sorted.them) {
          const j = key % 4096;
          const c = them.c1[j]; const d = them.c2[j];
          if (c === a || c === b || d === a || d === b) continue;
          const r = rThem[j];
          met += r;
          const t = strengthThem[j];
          // (Twice the value, as in the first sweep.)
          if (t < s) win += 2 * r; else if (t === s) win += r;
        }
        n2[i] += win;
        d2[i] += met;
      }
      yield;
    }
    for (const i of again) {
      met[i] = d2[i];
      if (!exact.has(i)) value[i] = d2[i] > 0 ? Math.min(1, Math.max(0, (n2[i] / d2[i]) * 0.5)) : NaN;
    }
  }
  // The classes: their hands' values weighted by reach × met reach (D), each weight as mantissa × 2^exponent, scaled by the
  // class's largest exponent.
  // (A class of the range whose hands meet no opponent hand is there, with no value.)
  const byClass = new Map();
  for (const i of liveMine) {
    const k = mine.cls[i];
    let list = byClass.get(k);
    if (!list) byClass.set(k, list = []);
    if (!Number.isNaN(value[i])) list.push(i);
  }
  const classes = new Map();
  for (const [k, list] of byClass) {
    let num = 0;
    let den = 0;
    if (!scale) {
      for (const i of list) { const w = rMine[i] * met[i]; num += w * value[i]; den += w; }
    } else {
      // (A hand whose met reach came to nothing in the sweep, cancelled to 0 or below, weighs as the least there is.)
      const parts = list.map((i) => {
        const [mr, er] = split(rMine[i]);
        const [md, ed] = split(met[i] > 0 ? met[i] : Number.MIN_VALUE);
        return { i, mantissa: mr * md, exponent: er + ed };
      });
      const top = parts.reduce((most, part) => Math.max(most, part.exponent), -Infinity);
      for (const { i, mantissa, exponent } of parts) { const w = mantissa * 2 ** (exponent - top); num += w * value[i]; den += w; }
    }
    classes.set(k, den > 0 ? Math.min(1, Math.max(0, num / den)) : null);
  }
  return { combos: value, classes };
}

/** What equitySteps yields before its second sweep (any other step yields nothing). */
export const SECOND_SWEEP = Symbol('the second sweep');

/**
 * Runs equitySteps to its end: `now()` a clock in ms, `pause()` a promise that gives the event loop a turn, `check()` throws
 * when the answer may no longer be given (the solve failed). Past EQUITY_LIMITS.ms it throws LAB_SPEC_INVALID with
 * `reason: 'equity-cost'`, `needed` and `limit` (ms): before any is done when the estimate says it would take longer, before
 * the second sweep when twice the time taken so far is past it (that sweep takes as long as the first at the least), between
 * two runouts, and once it is done (the last pause included). Nothing of a computation that did not end within it is returned.
 */
export async function computeEquity(input, { now, pause, check = () => {}, limitMs = EQUITY_LIMITS.ms, tune } = {}) {
  const tooLong = (needed) => Object.assign(coded('LAB_SPEC_INVALID', 'equity-cost'), { reason: 'equity-cost', needed, limit: limitMs });
  const { ms } = equityWork(input);
  if (ms > limitMs) throw tooLong(ms);
  const started = now();
  let slice = started;
  const steps = equitySteps(input, tune);
  for (;;) {
    const { value, done } = steps.next();
    const at = now();
    if (done) check();
    if (at - started > limitMs) throw tooLong(Math.ceil(at - started));
    if (done) return value;
    if (value === SECOND_SWEEP && 2 * (at - started) > limitMs) throw tooLong(Math.ceil(2 * (at - started)));
    if (at - slice >= EQUITY_LIMITS.sliceMs) {
      await pause();
      check();
      slice = now();
    }
  }
}

/** The equity of a node as an answer says it: by class (in HAND_CLASSES order of the classes reached) and, of `indexes`, by hand. */
export function equityView({ combos, classes }, { indexes = null } = {}) {
  const out = { classes: [...classes.entries()].sort((x, y) => x[0] - y[0]).map(([k, value]) => ({ cls: HAND_CLASSES[k], value: value === null ? null : round(value, 6) })) };
  if (indexes) out.combos = new Map([...indexes].map((i) => [i, Number.isNaN(combos[i]) ? null : round(combos[i], 6)]));
  return out;
}
