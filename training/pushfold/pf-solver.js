// The push/fold solver of #413 (PR-B1, ICM utility and short stacks in PR-B2a, the re-shove in PR-B2b): discounted
// CFR over a showdown source, 2 or 3 seats, in chips or in the chip-equivalent ICM utility.
//
// A decision node is (seat, what the seats before it chose; with an open the opener answers after every other seat); each seat decides at most once on a path, so a seat's best
// response is the sum over its nodes and own classes of the best action there. Every node of every seat is
// updated from the same strategy at each iteration (simultaneous), with the DCFR discounts alpha 1.5, beta 0,
// gamma 2 written out below; no randomness, no clock, no pow/log/exp, and one fixed order of summation, so
// the same input gives the same bytes however the iterations are cut up.
import {
  PushFoldError, beforeMask, buildGame, validateSpec,
} from './pf-game.js';
import { payoffOf, usesIcm } from './pf-utility.js';

const CHECK_EVERY = 25;
const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);

function checkSource(spec, source) {
  if (source === null || typeof source !== 'object') throw refuse('a source is required');
  if (source.players !== spec.players) throw refuse(`the source is for ${source.players} seats, the spec for ${spec.players}`);
  if (!Number.isInteger(source.classes) || source.classes < 1 || source.classes > 255) throw refuse('the source needs 1 to 255 classes');
  if (typeof source.weight !== 'function' || typeof source.outcomes !== 'function') throw refuse('the source needs weight and outcomes');
  if (!Array.isArray(source.rankVectors) || source.rankVectors.length === 0) throw refuse('the source needs rank vectors');
  for (const vector of source.rankVectors) {
    if (!Array.isArray(vector) || vector.length !== spec.players) throw refuse(`every rank vector needs ${spec.players} whole-number ranks`);
    for (let seat = 0; seat < spec.players; seat += 1) { // by index: `every` skips the holes of a sparse array
      if (!Number.isInteger(vector[seat]) || vector[seat] < 0) throw refuse(`every rank vector needs ${spec.players} whole-number ranks`);
    }
  }
}

/**
 * The opening range of a re-shove: one fraction in [0, 1] per class, how much of the class the opener opens with.
 * It is required with `spec.open` and refused without it; the solver copies it and reports the copy.
 */
function checkOpening(spec, source, options) {
  if (options !== undefined && (options === null || typeof options !== 'object')) throw refuse('the solver options are an object');
  const opening = options === undefined ? undefined : options.opening;
  if (spec.open === undefined) {
    if (opening !== undefined) throw refuse('an opening range needs a spec with an open');
    return undefined;
  }
  if (!Array.isArray(opening) && !(opening instanceof Float64Array)) throw refuse('a spec with an open needs options.opening: an array or Float64Array of one fraction per class');
  if (opening.length !== source.classes) throw refuse(`options.opening needs ${source.classes} fractions, not ${opening.length}`);
  const fractions = new Float64Array(source.classes);
  for (let c = 0; c < source.classes; c += 1) { // by index: a hole is not a fraction
    const f = opening[c];
    if (!(typeof f === 'number' && f >= 0 && f <= 1)) throw refuse(`the opening fraction of class ${c} is ${typeof f === 'number' ? f : typeof f}, not a number in [0, 1]`);
    fractions[c] = f;
  }
  return fractions;
}

// The smallest weight that a dealt cell of an opening game may have, as the product of its deal weight relative to the
// heaviest deal and its fraction relative to the largest fraction. Below it a product with an action probability is no
// longer a number the arithmetic keeps (and a gain per opened hand is not worth reading).
const MIN_RELATIVE_OPENING = 1e-12;

/** Everything that depends only on the spec and the source: end-state payoffs per cell, weights, node tables. */
function prepare(rawSpec, source, options) {
  const spec = validateSpec(rawSpec);
  if (spec.maxIn !== undefined) throw new PushFoldError('PF_UNSUPPORTED', 'a pot cap (maxIn) is solved by createIndependentSolver, not by the table solver');
  if (spec.players > 3) throw new PushFoldError('PF_UNSUPPORTED', 'the solver handles 2 and 3 seats; more seats are a later change');
  checkSource(spec, source);
  const opening = checkOpening(spec, source, options);
  const game = buildGame(spec);
  const n = game.players;
  const C = source.classes;
  const { nodes, terminals } = game;
  const m = nodes.length;
  const T = terminals.length;
  const O = source.rankVectors.length;
  const nodeAt = new Map(nodes.map((node) => [`${node.seat}:${node.prefix}`, node.index]));
  const icm = usesIcm(spec.utility);

  // Per end state and seat: the node the seat decided at (or -1) and the bit it chose.
  const nodeOf = new Int32Array(T * n).fill(-1);
  const bitOf = new Uint8Array(T * n);
  // Payoffs: constants for end states with fewer than two seats in, otherwise stored per cell.
  const constPay = new Float64Array(T * n);
  const showdown = [];
  let stride = 0;
  terminals.forEach((terminal, ti) => {
    for (let seat = 0; seat < n; seat += 1) {
      const prefix = terminal.bits & beforeMask(game, seat);
      const index = (terminal.decided >> seat) & 1 ? nodeAt.get(`${seat}:${prefix}`) : undefined;
      nodeOf[ti * n + seat] = index === undefined ? -1 : index;
      bitOf[ti * n + seat] = (terminal.bits >> seat) & 1;
    }
    // Who is in the hand is read from the end state, not from who decided: a seat that already covers the bet,
    // or a forced all-in, is in without a decision, so a shove can still meet a showdown.
    const inSeats = [...Array(n).keys()].filter((s) => (terminal.inMask >> s) & 1);
    if (inSeats.length < 2) {
      const nets = payoffOf(game, spec.utility, terminal.bits, new Array(n).fill(0));
      for (let seat = 0; seat < n; seat += 1) constPay[ti * n + seat] = nets[seat];
      return;
    }
    const byOutcome = source.rankVectors.map((ranks) => payoffOf(game, spec.utility, terminal.bits, ranks));
    // Chips: a folded seat's payoff is the same for every outcome, so it is a constant. ICM: what a seat that folds
    // is worth depends on who wins, so every seat but the last one in is stored and that one is the rest.
    const last = inSeats[inSeats.length - 1];
    const stored = icm ? [...Array(n).keys()].filter((s) => s !== last) : inSeats.slice(0, -1);
    const folded = icm ? [] : [...Array(n).keys()].filter((s) => !inSeats.includes(s));
    const foldedSum = folded.reduce((sum, s) => sum + byOutcome[0][s], 0);
    folded.forEach((s) => { constPay[ti * n + s] = byOutcome[0][s]; });
    showdown.push({
      ti, offset: stride, stored, last, folded, foldedSum, byOutcome,
    });
    stride += stored.length;
  });
  const showdownOf = new Array(T).fill(null);
  showdown.forEach((sd) => { showdownOf[sd.ti] = sd; });

  // Cells: every class tuple with weight, in lexicographic order of the tuple.
  let capacity = 1;
  for (let i = 0; i < n; i += 1) capacity *= C;
  const cls = new Uint8Array(capacity * n);
  const weight = new Float64Array(capacity);
  const thin = opening === undefined ? null : new Float64Array(capacity); // the opener's fraction of each dealt cell
  let topFraction = 0;
  const paid = new Float64Array(capacity * Math.max(stride, 1));
  let count = 0;
  const tuple = new Array(n).fill(0);
  const visit = (depth) => {
    if (depth < n) {
      for (let c = 0; c < C; c += 1) { tuple[depth] = c; visit(depth + 1); }
      return;
    }
    const base = source.weight(...tuple);
    if (!(base >= 0) || !Number.isFinite(base)) throw refuse(`the weight of ${tuple} is ${base}`);
    if (base === 0) return;
    const fraction = opening === undefined ? 1 : opening[tuple[spec.open.seat]];
    if (fraction === 0) return; // the opener never holds this class
    if (opening !== undefined && fraction > topFraction) topFraction = fraction;
    const w = base;
    const probs = source.outcomes(...tuple);
    if (!probs || probs.length !== O) throw refuse(`outcomes of ${tuple} must list ${O} probabilities`);
    let mass = 0;
    for (let o = 0; o < O; o += 1) {
      if (typeof probs[o] !== 'number' || !(probs[o] >= 0)) throw refuse(`outcome ${o} of ${tuple} is ${probs[o]}`);
      mass += probs[o];
    }
    if (!(Math.abs(mass - 1) <= 1e-6)) throw refuse(`the outcomes of ${tuple} add up to ${mass}, not 1`);
    for (let seat = 0; seat < n; seat += 1) cls[count * n + seat] = tuple[seat];
    weight[count] = w;
    if (thin !== null) thin[count] = fraction;
    for (const sd of showdown) {
      for (let k = 0; k < sd.stored.length; k += 1) {
        let value = 0;
        for (let o = 0; o < O; o += 1) if (probs[o] !== 0) value += probs[o] * sd.byOutcome[o][sd.stored[k]];
        paid[count * stride + sd.offset + k] = value;
      }
    }
    count += 1;
  };
  visit(0);
  let totalWeight = 0;
  for (let cell = 0; cell < count; cell += 1) totalWeight += weight[cell];
  if (!(totalWeight > 0)) throw refuse('the source deals no hand at all');
  if (opening !== undefined) {
    // A gain is per opened hand: each dealt cell weighs its deal times the opener's fraction, each divided by the
    // largest of its kind (the deals' own, the fractions'), so neither a source of tiny weights nor a range of
    // tiny fractions loses anything to underflow. A cell far below the largest would lose its own precision:
    // that is refused, not silently rounded.
    let topBase = 0;
    for (let cell = 0; cell < count; cell += 1) if (weight[cell] > topBase) topBase = weight[cell];
    for (let cell = 0; cell < count; cell += 1) {
      const relative = (weight[cell] / topBase) * (thin[cell] / topFraction);
      if (!(relative >= MIN_RELATIVE_OPENING)) throw refuse(`a dealt cell weighs ${relative} (its deal weight over the heaviest times its fraction over the largest), below ${MIN_RELATIVE_OPENING}`);
      weight[cell] = relative;
    }
    totalWeight = 0;
    for (let cell = 0; cell < count; cell += 1) totalWeight += weight[cell];
  }

  const seatOfNode = Int32Array.from(nodes.map((node) => node.seat));
  const pIn = new Float64Array(m);
  const q = new Float64Array(n);
  const pay = new Float64Array(n);

  /** Counterfactual values U[(node * C + class) * 2 + action], weighted by deal weight and the others' reach. */
  function values(sigma, U) {
    U.fill(0);
    for (let cell = 0; cell < count; cell += 1) {
      const wc = weight[cell];
      const base = cell * n;
      for (let k = 0; k < m; k += 1) pIn[k] = sigma[k * C + cls[base + seatOfNode[k]]];
      for (let ti = 0; ti < T; ti += 1) {
        const at = ti * n;
        for (let s = 0; s < n; s += 1) {
          const k = nodeOf[at + s];
          q[s] = k < 0 ? 1 : (bitOf[at + s] === 1 ? pIn[k] : 1 - pIn[k]);
        }
        const sd = showdownOf[ti];
        if (sd === null) {
          for (let s = 0; s < n; s += 1) pay[s] = constPay[at + s];
        } else {
          let sum = 0;
          for (let k = 0; k < sd.stored.length; k += 1) {
            const v = paid[cell * stride + sd.offset + k];
            pay[sd.stored[k]] = v;
            sum += v;
          }
          for (const s of sd.folded) pay[s] = constPay[at + s];
          pay[sd.last] = -(sum + sd.foldedSum);
        }
        for (let s = 0; s < n; s += 1) {
          const k = nodeOf[at + s];
          if (k < 0) continue;
          let others = wc;
          for (let j = 0; j < n; j += 1) if (j !== s) others *= q[j];
          if (others === 0) continue;
          U[(k * C + cls[base + s]) * 2 + bitOf[at + s]] += others * pay[s];
        }
      }
    }
  }

  /** Best-response gain of every seat, in BB per hand, against `sigma` (in-probability per node and class). */
  function gainsOf(sigma, U) {
    values(sigma, U);
    const gains = new Array(n).fill(0);
    for (let k = 0; k < m; k += 1) {
      let sum = 0;
      for (let c = 0; c < C; c += 1) {
        const at = (k * C + c) * 2;
        const s = sigma[k * C + c];
        sum += Math.max(U[at], U[at + 1]) - (s * U[at + 1] + (1 - s) * U[at]);
      }
      gains[seatOfNode[k]] += sum;
    }
    return gains.map((g) => g / (totalWeight * game.bb));
  }

  // Earlier seats' actions on the way to each node: [node, bit] pairs.
  const chain = nodes.map((node) => {
    const links = [];
    const before = beforeMask(game, node.seat);
    for (let j = 0; j < n; j += 1) {
      if (!((before >> j) & 1)) continue;
      const earlier = nodeAt.get(`${j}:${node.prefix & beforeMask(game, j)}`);
      if (earlier !== undefined) links.push([earlier, (node.prefix >> j) & 1]); // a seat with no decision here is not a factor
    }
    return links;
  });

  /** Probability, per node and own class, that the earlier seats' play brings the hand to the node. */
  function reachOf(sigma) {
    const num = new Float64Array(m * C);
    const den = new Float64Array(n * C);
    for (let cell = 0; cell < count; cell += 1) {
      const wc = weight[cell];
      const base = cell * n;
      for (let s = 0; s < n; s += 1) den[s * C + cls[base + s]] += wc;
      for (let k = 0; k < m; k += 1) pIn[k] = sigma[k * C + cls[base + seatOfNode[k]]];
      for (let k = 0; k < m; k += 1) {
        let p = wc;
        for (const [node, bit] of chain[k]) p *= bit === 1 ? pIn[node] : 1 - pIn[node];
        num[k * C + cls[base + seatOfNode[k]]] += p;
      }
    }
    return nodes.map((node, k) => Float64Array.from({ length: C }, (_, c) => {
      const d = den[node.seat * C + c];
      return d > 0 ? num[k * C + c] / d : 0;
    }));
  }

  return {
    spec, game, source, C, m, n, nodes, totalWeight, values, gainsOf, reachOf, opening,
  };
}

/** The open as it was solved: the spec's open and the fractions that were used (a fresh array each time). */
const openEcho = (model) => ({ ...model.spec.open, fractions: Array.from(model.opening) });

const utilityCopy = (utility) => (utility.kind === 'icm' ? { kind: 'icm', prizes: [...utility.prizes] } : { kind: 'chip' });

function profileFrom(model, sigma, extra) {
  const { game, nodes, C } = model;
  const reach = model.reachOf(sigma);
  return {
    ...extra,
    ...(model.spec.utility === undefined ? {} : { utility: utilityCopy(model.spec.utility) }),
    ...(model.spec.open === undefined ? {} : { open: openEcho(model) }),
    cardModel: model.source.cardModel,
    tableStdErrBound: model.source.stdErrBound,
    nodes: nodes.map((node, k) => ({
      key: node.key, seat: node.seat, history: node.history,
      reach: reach[k], act: Float64Array.from(sigma.subarray(k * C, (k + 1) * C)),
    })),
    bb: game.bb,
  };
}

/**
 * The model of one game, for any number of profiles: `analyze(acts)` is the gain and reach of the profile `acts` (node key ->
 * in-probability per class). Making the model, which walks every dealt tuple of classes, is most of the work and of the
 * memory; no answer leaves anything of its profile in it. It is held as long as the function is.
 */
export function createProfileAnalyzer(spec, source, options) {
  return analyzerOf(prepare(spec, source, options));
}

function analyzerOf(model) {
  return (acts) => {
    const sigma = new Float64Array(model.m * model.C);
    model.nodes.forEach((node, k) => {
      const row = acts?.[node.key];
      if (!row || row.length !== model.C) throw refuse(`the profile has no ${model.C} probabilities for node ${node.key}`);
      for (let c = 0; c < model.C; c += 1) {
        if (!(row[c] >= 0 && row[c] <= 1)) throw refuse(`node ${node.key} class ${c}: ${row[c]} is not a probability`);
        sigma[k * model.C + c] = row[c];
      }
    });
    const gains = model.gainsOf(sigma, new Float64Array(model.m * model.C * 2));
    const reach = Object.fromEntries(model.reachOf(sigma).map((r, k) => [model.nodes[k].key, r]));
    return {
      gains, reach, ...(model.spec.open === undefined ? {} : { open: openEcho(model) }),
    };
  };
}

/** Gain and reach of one profile (`createProfileAnalyzer`, asked once). */
export function analyzeProfile(spec, source, acts, options) {
  return createProfileAnalyzer(spec, source, options)(acts);
}

export function createSolver(rawSpec, source, options) {
  const model = prepare(rawSpec, source, options);
  const {
    spec, m, C,
  } = model;
  const size = m * C;
  const sigma = new Float64Array(size).fill(0.5);
  const R0 = new Float64Array(size);
  const R1 = new Float64Array(size);
  const S0 = new Float64Array(size);
  const S1 = new Float64Array(size);
  const U = new Float64Array(size * 2);
  const average = new Float64Array(size).fill(0.5);
  let t = 0;
  let done = false;
  let converged = false;
  let finalGains = null;
  let finalResult = null;
  if (m === 0) { // nobody has a decision: the hand is settled by rank alone and there is nothing to solve
    done = true;
    converged = true;
    finalGains = new Array(model.n).fill(0);
  }

  const refreshAverage = () => {
    for (let i = 0; i < size; i += 1) {
      const total = S0[i] + S1[i];
      average[i] = total > 0 ? S1[i] / total : 0.5;
    }
  };

  function iterate() {
    t += 1;
    model.values(sigma, U);
    const weightPositive = (t * Math.sqrt(t)) / (t * Math.sqrt(t) + 1); // t^1.5 / (t^1.5 + 1)
    const decay = ((t - 1) * (t - 1)) / (t * t); // ((t - 1) / t)^2
    for (let i = 0; i < size; i += 1) {
      const s = sigma[i];
      const u0 = U[2 * i];
      const u1 = U[2 * i + 1];
      const v = s * u1 + (1 - s) * u0;
      R0[i] = R0[i] * (R0[i] > 0 ? weightPositive : 0.5) + (u0 - v);
      R1[i] = R1[i] * (R1[i] > 0 ? weightPositive : 0.5) + (u1 - v);
      S0[i] = S0[i] * decay + (1 - s);
      S1[i] = S1[i] * decay + s;
      const p0 = R0[i] > 0 ? R0[i] : 0;
      const p1 = R1[i] > 0 ? R1[i] : 0;
      sigma[i] = p0 + p1 > 0 ? p1 / (p0 + p1) : 0.5;
    }
    if (t % CHECK_EVERY === 0 || t === spec.maxIterations) {
      refreshAverage();
      const gains = model.gainsOf(average, U);
      const ok = gains.every((g) => g <= spec.gainTarget);
      if (ok || t === spec.maxIterations) {
        done = true;
        converged = ok;
        finalGains = gains;
      }
    }
  }

  // A result is a snapshot the caller owns: every call returns fresh arrays, never the solver's cached ones.
  const copyOf = (out) => ({
    ...out,
    ...(out.utility === undefined ? {} : { utility: utilityCopy(out.utility) }),
    ...(out.open === undefined ? {} : { open: { ...out.open, fractions: [...out.open.fractions] } }),
    gains: out.gains.slice(),
    nodes: out.nodes.map((node) => ({ ...node, act: node.act.slice(), reach: node.reach.slice() })),
  });

  function result() {
    if (done && finalResult !== null) return copyOf(finalResult);
    refreshAverage();
    const gains = done ? finalGains : model.gainsOf(average, U);
    const out = profileFrom(model, average, {
      done, converged, iterations: t, gains,
    });
    if (done) finalResult = copyOf(out);
    return out;
  }

  return {
    step(k) {
      if (!Number.isInteger(k) || k < 1) throw new RangeError('step needs a whole number of iterations of at least 1');
      for (let left = k; left > 0 && !done; left -= 1) iterate();
      return { iterations: t, done, converged };
    },
    progress: () => ({ iterations: t, done, converged }),
    result,
    // `createProfileAnalyzer` over the model this solver was made with, for a caller that would otherwise make a second one.
    analyzer: () => analyzerOf(model),
  };
}
