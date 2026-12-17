// The push/fold solver of #413 PR-B2c for 4 to 9 seats (any number from 2): discounted CFR in the "independent seats"
// model of pf-model.js, with a cap on the seats that may remain in the pot (`spec.maxIn`).
//
// The game is the one of pf-game.js (fold or all-in in turn, the cap cuts every end state with more than `maxIn` seats
// left). Seats hold hand classes drawn independently by their marginals; a showdown of 2 or 3 seats takes its outcome
// from the model's tables. Everything is a sum of products that is evaluated exactly, in one fixed order, so the same
// input gives the same bytes however the iterations are cut up, and the best-response gain of a result is the exact gain
// inside the model: there is no sampling and no clock.
//
// Counterfactual value of the deciding seat j at its node with class c and action a (bit 1 = all-in, 0 = fold), per
// end state t whose path takes `a` at that node:
//   m_j(c) x  PRODUCT over the other seats i  of  F_i  x  ... where
//   in-seat i      (all-in at its node, or in without a decision):  vector a_i(c') = m_i(c') sigma_i(c') | m_i(c')
//   folded seat i  (fold at its node, or folded without a decision): scalar F_i = sum of m_i(c') (1 - sigma_i(c')) | 1
// and, with S the seats in the pot at t and P_o the probability of showdown outcome o among them,
//   j in S:   sum over the classes of the other seats of S, of PRODUCT a_i  x  sum_o P_o(classes) V[o][j]
//   j not in S: sum_o M_o V[o][j] with M_o = sum over the classes of all seats of S of PRODUCT a_i x P_o(classes)
// (the folded seats other than j contribute their F_i; j contributes its own marginal and nothing else).
// V[o][j] is what the end state pays seat j in outcome o (chips or the ICM chip-equivalent utility, so a folded seat's
// payoff may depend on who wins). With fewer than two seats left there is one outcome.
import {
  PushFoldError, beforeMask, buildGame, validateSpec,
} from './pf-game.js';
import { modelSnapshot } from './pf-model.js';
import { WEAK_ORDERINGS } from './allin-format.js';
import { payoffOf } from './pf-utility.js';

const CHECK_EVERY = 25;
const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);
const PAIR_RANKS = Object.freeze([[0, 1], [0, 0], [1, 0]].map(Object.freeze));
const ORDERINGS = 13;
// The smallest relative weight an opening class may have (as in the table solver): below it a product loses its precision.
const MIN_RELATIVE_OPENING = 1e-12;

/** One fraction in [0, 1] per class (the opener's opening range); required with `spec.open`, refused without it. */
function checkOpening(spec, classes, options) {
  if (options !== undefined && (options === null || typeof options !== 'object')) throw refuse('the solver options are an object');
  const opening = options === undefined ? undefined : options.opening;
  if (spec.open === undefined) {
    if (opening !== undefined) throw refuse('an opening range needs a spec with an open');
    return undefined;
  }
  if (!Array.isArray(opening) && !(opening instanceof Float64Array)) throw refuse('a spec with an open needs options.opening: an array or Float64Array of one fraction per class');
  if (opening.length !== classes) throw refuse(`options.opening needs ${classes} fractions, not ${opening.length}`);
  const fractions = new Float64Array(classes);
  for (let c = 0; c < classes; c += 1) { // by index: a hole is not a fraction
    const f = opening[c];
    if (!(typeof f === 'number' && f >= 0 && f <= 1)) throw refuse(`the opening fraction of class ${c} is ${typeof f === 'number' ? f : typeof f}, not a number in [0, 1]`);
    fractions[c] = f;
  }
  return fractions;
}

// The numbers of a model, copied once into this module (refused if it is not a model made by pf-model.js): nothing outside
// this module holds them, so nobody can change them while a solver iterates, and the solvers of one model share the copy
// (the three-seat matrix is 250 MB). It is copied only if a pot of three can happen.
const PRIVATE = new WeakMap();
function privateNumbers(model, withTriple) {
  const held = PRIVATE.get(model);
  if (held !== undefined && (held.triple !== null || !withTriple || model.maxIn === 2)) return held;
  const copy = modelSnapshot(model, withTriple);
  PRIVATE.set(model, copy);
  return copy;
}

/** Everything that depends only on the spec and the model: end-state tables and the node chains. */
function prepare(rawSpec, model, options) {
  privateNumbers(model, false); // refuses anything that is not a model made by pf-model.js, before the model is read
  const spec = validateSpec(rawSpec);
  const n = spec.players;
  const cap = spec.maxIn === undefined ? n : spec.maxIn;
  if (cap > model.maxIn) {
    throw new PushFoldError('PF_UNSUPPORTED', `the model has showdowns of at most ${model.maxIn} seats; a spec of ${n} seats needs maxIn ${model.maxIn} or less`);
  }
  const opening = checkOpening(spec, model.classes, options);
  const game = buildGame(spec);
  const C = model.classes;
  const { nodes, terminals } = game;
  // the most seats any end state of this game has in the pot: only a game with a pot of three reads the three-seat matrix
  const sizes = new Set(); // the sizes of the pots this game can have: only those are read from the tables
  for (const terminal of terminals) sizes.add([...Array(n).keys()].filter((s) => (terminal.inMask >> s) & 1).length);
  const inside = privateNumbers(model, sizes.has(3));
  const m = nodes.length;
  const T = terminals.length;
  const nodeAt = new Map(nodes.map((node) => [`${node.seat}:${node.prefix}`, node.index]));
  const seatOfNode = Int32Array.from(nodes.map((node) => node.seat));

  // The marginal of every seat; the opener holds only what it opens with.
  const marg = new Float64Array(n * C);
  for (let s = 0; s < n; s += 1) marg.set(inside.weight, s * C);
  if (opening !== undefined) {
    const o = spec.open.seat;
    // The opener's marginal: the weight (as given) of every class it opens with, over the heaviest of those, times its
    // fraction over the largest fraction, normalised. Only the classes that are opened with count, so a tiny
    // opening range inside a huge model keeps its shape; a class whose product is below 1e-12 would lose it to
    // rounding (a sum of products of numbers of such different size is not the distribution that was asked for), so
    // such a range is refused.
    let topWeight = 0;
    let topFraction = 0;
    for (let c = 0; c < C; c += 1) {
      if (!(inside.given[c] > 0 && opening[c] > 0)) continue;
      if (inside.given[c] > topWeight) topWeight = inside.given[c];
      if (opening[c] > topFraction) topFraction = opening[c];
    }
    if (!(topWeight > 0)) throw refuse('the opening range holds no class that is dealt');
    marg.fill(0, o * C, o * C + C);
    let total = 0;
    for (let c = 0; c < C; c += 1) {
      if (!(inside.given[c] > 0 && opening[c] > 0)) continue;
      const relative = (inside.given[c] / topWeight) * (opening[c] / topFraction);
      if (!(relative >= MIN_RELATIVE_OPENING)) throw refuse(`class ${c} of the opening range weighs ${relative} (its weight over the heaviest times its fraction over the largest), below ${MIN_RELATIVE_OPENING}`);
      marg[o * C + c] = relative;
      total += relative;
    }
    for (let c = 0; c < C; c += 1) marg[o * C + c] /= total;
  }

  // Per end state: who is in, where each seat decided, and what it pays for each showdown outcome.
  const table = terminals.map((terminal) => {
    const S = [];
    for (let s = 0; s < n; s += 1) if ((terminal.inMask >> s) & 1) S.push(s);
    if (S.length > cap) throw new PushFoldError('PF_INTERNAL', `end state ${terminal.bits} has ${S.length} seats in a pot capped at ${cap}`);
    const nodeOf = new Int32Array(n).fill(-1);
    const bitOf = new Uint8Array(n);
    for (let s = 0; s < n; s += 1) {
      bitOf[s] = (terminal.bits >> s) & 1;
      if ((terminal.decided >> s) & 1) {
        const k = nodeAt.get(`${s}:${terminal.bits & beforeMask(game, s)}`);
        if (k === undefined) throw new PushFoldError('PF_INTERNAL', `no node for seat ${s} at end state ${terminal.bits}`);
        nodeOf[s] = k;
      }
    }
    const rankVectors = S.length === 2 ? PAIR_RANKS : S.length === 3 ? WEAK_ORDERINGS : [new Array(S.length).fill(0)];
    const O = rankVectors.length;
    const V = new Float64Array(O * n);
    rankVectors.forEach((vector, o) => {
      const ranks = new Array(n).fill(0);
      S.forEach((seat, i) => { ranks[seat] = vector[i]; });
      const pay = payoffOf(game, spec.utility, terminal.bits, ranks);
      for (let s = 0; s < n; s += 1) V[o * n + s] = pay[s];
    });
    const constant = new Uint8Array(n); // a seat's payoff is the same whatever the outcome
    for (let s = 0; s < n; s += 1) {
      let same = 1;
      for (let o = 1; o < O; o += 1) if (V[o * n + s] !== V[s]) same = 0;
      constant[s] = same;
    }
    return {
      S, nodeOf, bitOf, V, O, constant,
    };
  });

  const Win = new Float64Array(m * C);
  const Wout = new Float64Array(m * C);
  const Sin = new Float64Array(m);
  const Sout = new Float64Array(m);
  const { pair } = inside;
  const probs3 = inside.triple === null ? null : inside.triple.probs;
  const scale3 = inside.triple === null ? null : inside.triple.scale;

  /** The support (classes of non-zero weight, ascending) of vector `arr` at `off`. */
  const supportOf = (arr, off) => {
    const out = [];
    for (let c = 0; c < C; c += 1) if (arr[off + c] !== 0) out.push(c);
    return out;
  };

  /** Counterfactual values U[(node * C + class) * 2 + action], including the own class weight. */
  function values(sigma, U) {
    U.fill(0);
    for (let k = 0; k < m; k += 1) {
      const s = seatOfNode[k];
      let a = 0;
      let b = 0;
      for (let c = 0; c < C; c += 1) {
        const x = marg[s * C + c] * sigma[k * C + c];
        const y = marg[s * C + c] - x;
        Win[k * C + c] = x;
        Wout[k * C + c] = y;
        a += x;
        b += y;
      }
      Sin[k] = a;
      Sout[k] = b;
    }
    const vecArr = new Array(n);
    const vecOff = new Int32Array(n);
    const scal = new Float64Array(n);
    for (let ti = 0; ti < T; ti += 1) {
      const t = table[ti];
      const { S, nodeOf, bitOf, V, O } = t;
      const kS = S.length;
      for (let s = 0; s < n; s += 1) {
        const k = nodeOf[s];
        if (k < 0) { vecArr[s] = marg; vecOff[s] = s * C; scal[s] = 1; } else if (bitOf[s] === 1) { vecArr[s] = Win; vecOff[s] = k * C; scal[s] = Sin[k]; } else { vecArr[s] = Wout; vecOff[s] = k * C; scal[s] = Sout[k]; }
      }
      const inPot = (s) => S.includes(s);
      if (kS < 2) { // one outcome: every payoff is a constant
        for (let s = 0; s < n; s += 1) {
          const k = nodeOf[s];
          if (k < 0) continue;
          let others = 1;
          for (let i = 0; i < n; i += 1) if (i !== s) others *= scal[i];
          const at = bitOf[s];
          const pay = V[s];
          for (let c = 0; c < C; c += 1) U[(k * C + c) * 2 + at] += marg[s * C + c] * others * pay;
        }
        continue;
      }
      let outside = 1; // the folded seats' scalars
      for (let i = 0; i < n; i += 1) if (!inPot(i)) outside *= scal[i];
      let mass = null; // M_o of the seats in the pot, when a folded seat's payoff depends on the outcome
      const needMass = S.length > 0 && [...Array(n).keys()].some((j) => nodeOf[j] >= 0 && !inPot(j) && t.constant[j] === 0);
      if (needMass) {
        mass = new Float64Array(O);
        const sup = S.map((s) => supportOf(vecArr[s], vecOff[s]));
        if (kS === 2) {
          const [a, b] = S;
          for (const ca of sup[0]) {
            const wa = vecArr[a][vecOff[a] + ca];
            for (const cb of sup[1]) {
              const w = wa * vecArr[b][vecOff[b] + cb];
              const at = (ca * C + cb) * 3;
              for (let o = 0; o < 3; o += 1) mass[o] += w * pair[at + o];
            }
          }
        } else {
          const [a, b, d] = S;
          for (const ca of sup[0]) {
            const wa = vecArr[a][vecOff[a] + ca];
            for (const cb of sup[1]) {
              const wb = wa * vecArr[b][vecOff[b] + cb];
              for (const cd of sup[2]) {
                const w = wb * vecArr[d][vecOff[d] + cd];
                const idx = (ca * C + cb) * C + cd;
                const at = idx * ORDERINGS;
                const sc = scale3[idx];
                for (let o = 0; o < ORDERINGS; o += 1) mass[o] += w * probs3[at + o] * sc;
              }
            }
          }
        }
      }
      let inScalars = 1; // the scalar total of the seats in the pot
      for (const s of S) inScalars *= scal[s];
      // Seats that fold at a decision of this end state.
      for (let j = 0; j < n; j += 1) {
        const k = nodeOf[j];
        if (k < 0 || inPot(j)) continue;
        let others = 1;
        for (let i = 0; i < n; i += 1) if (i !== j && !inPot(i)) others *= scal[i];
        let value;
        if (t.constant[j] === 1) value = V[j] * inScalars;
        else { value = 0; for (let o = 0; o < O; o += 1) value += mass[o] * V[o * n + j]; }
        const v = others * value;
        for (let c = 0; c < C; c += 1) U[(k * C + c) * 2] += marg[j * C + c] * v;
      }
      // Seats that are all-in at a decision of this end state: they are in the pot.
      if (kS === 2) {
        const [a, b] = S;
        const wa = vecArr[a]; const oa = vecOff[a]; const wb = vecArr[b]; const ob = vecOff[b];
        const supB = supportOf(wb, ob);
        const supA = supportOf(wa, oa);
        if (nodeOf[a] >= 0) {
          const k = nodeOf[a];
          for (let ca = 0; ca < C; ca += 1) {
            let sum = 0;
            for (const cb of supB) {
              const at = (ca * C + cb) * 3;
              sum += wb[ob + cb] * (pair[at] * V[a] + pair[at + 1] * V[n + a] + pair[at + 2] * V[2 * n + a]);
            }
            U[(k * C + ca) * 2 + 1] += marg[a * C + ca] * outside * sum;
          }
        }
        if (nodeOf[b] >= 0) {
          const k = nodeOf[b];
          for (let cb = 0; cb < C; cb += 1) {
            let sum = 0;
            for (const ca of supA) {
              const at = (ca * C + cb) * 3;
              sum += wa[oa + ca] * (pair[at] * V[b] + pair[at + 1] * V[n + b] + pair[at + 2] * V[2 * n + b]);
            }
            U[(k * C + cb) * 2 + 1] += marg[b * C + cb] * outside * sum;
          }
        }
      } else {
        const sup = S.map((s) => supportOf(vecArr[s], vecOff[s]));
        const stride = [C * C, C, 1];
        for (let pos = 0; pos < 3; pos += 1) {
          const s = S[pos];
          const k = nodeOf[s];
          if (k < 0) continue;
          const [p, q] = [0, 1, 2].filter((x) => x !== pos);
          const wp = vecArr[S[p]]; const op = vecOff[S[p]];
          const wq = vecArr[S[q]]; const oq = vecOff[S[q]];
          const pay = new Float64Array(ORDERINGS);
          for (let o = 0; o < ORDERINGS; o += 1) pay[o] = V[o * n + s];
          for (let cs = 0; cs < C; cs += 1) {
            let sum = 0;
            for (const x of sup[p]) {
              const weightX = wp[op + x];
              for (const y of sup[q]) {
                const idx = cs * stride[pos] + x * stride[p] + y * stride[q];
                const at = idx * ORDERINGS;
                let e = 0;
                for (let o = 0; o < ORDERINGS; o += 1) e += probs3[at + o] * pay[o];
                sum += weightX * wq[oq + y] * e * scale3[idx];
              }
            }
            U[(k * C + cs) * 2 + 1] += marg[s * C + cs] * outside * sum;
          }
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
    return gains.map((g) => g / game.bb);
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
    for (let k = 0; k < m; k += 1) {
      const s = seatOfNode[k];
      let a = 0;
      let b = 0;
      for (let c = 0; c < C; c += 1) { const x = marg[s * C + c] * sigma[k * C + c]; a += x; b += marg[s * C + c] - x; }
      Sin[k] = a;
      Sout[k] = b;
    }
    return nodes.map((node, k) => {
      let p = 1;
      for (const [earlier, bit] of chain[k]) p *= bit === 1 ? Sin[earlier] : Sout[earlier];
      return Float64Array.from({ length: C }, (_, c) => (marg[node.seat * C + c] > 0 ? p : 0));
    });
  }

  return {
    spec, game, model, C, m, n, nodes, values, gainsOf, reachOf, opening, cap, sizes,
  };
}

/** The open as it was solved: the spec's open and the fractions that were used (a fresh array each time). */
const openEcho = (prepared) => ({ ...prepared.spec.open, fractions: Array.from(prepared.opening) });

const utilityCopy = (utility) => (utility.kind === 'icm' ? { kind: 'icm', prizes: [...utility.prizes] } : { kind: 'chip' });

/** What the result says about the model it was solved in. */
function describeModel(prepared) {
  // only the tables a solve reads are named: a game with no pot of three never reads the three-seat table, one with no pot of two
  // (everybody else is all in or cannot call) never reads the pair table
  const two = prepared.sizes.has(2);
  const three = prepared.sizes.has(3);
  const tables = [two ? 'pair' : null, three ? 'triple' : null].filter(Boolean);
  return {
    name: 'independent-seats',
    maxIn: prepared.cap,
    showdowns: { 2: two ? 'exact-table' : null, 3: three ? 'sampled-table' : null },
    // the files the tables came from (null if the model was made without saying): the result is exact in these tables only
    tables: prepared.model.tables === null ? null : {
      ...(two ? { pair: { ...prepared.model.tables.pair } } : {}),
      ...(three ? { triple: { ...prepared.model.tables.triple } } : {}),
    },
    assumptions: ['independent-hands', tables.length === 0 ? 'no-contested-showdown' : `${tables.join('-and-')}-showdown-table${tables.length > 1 ? 's' : ''}`, 'impossible-deal-chop', 'pot-cap'],
  };
}

function profileFrom(prepared, sigma, extra) {
  const { game, nodes, C } = prepared;
  const reach = prepared.reachOf(sigma);
  return {
    ...extra,
    ...(prepared.spec.utility === undefined ? {} : { utility: utilityCopy(prepared.spec.utility) }),
    ...(prepared.spec.open === undefined ? {} : { open: openEcho(prepared) }),
    ...(prepared.spec.maxIn === undefined ? {} : { maxIn: prepared.spec.maxIn }),
    cardModel: 'independent-seats',
    model: describeModel(prepared),
    tableStdErrBound: prepared.sizes.has(3) ? prepared.model.stdErrBound : 0,
    nodes: nodes.map((node, k) => ({
      key: node.key, seat: node.seat, history: node.history,
      reach: reach[k], act: Float64Array.from(sigma.subarray(k * C, (k + 1) * C)),
    })),
    bb: game.bb,
  };
}

/** Gain and reach of a given profile `acts` (node key -> in-probability per class), exact in the model. */
export function analyzeIndependentProfile(spec, model, acts, options) {
  const prepared = prepare(spec, model, options);
  const sigma = new Float64Array(prepared.m * prepared.C);
  prepared.nodes.forEach((node, k) => {
    const row = acts?.[node.key];
    if (!row || row.length !== prepared.C) throw refuse(`the profile has no ${prepared.C} probabilities for node ${node.key}`);
    for (let c = 0; c < prepared.C; c += 1) {
      if (!(typeof row[c] === 'number' && row[c] >= 0 && row[c] <= 1)) throw refuse(`node ${node.key} class ${c}: ${row[c]} is not a probability`);
      sigma[k * prepared.C + c] = row[c];
    }
  });
  const U = new Float64Array(prepared.m * prepared.C * 2);
  const gains = prepared.gainsOf(sigma, U); // leaves the counterfactual values of `sigma` in U
  const reach = Object.fromEntries(prepared.reachOf(sigma).map((r, k) => [prepared.nodes[k].key, r]));
  // Per node: [fold, all-in] value of every class (chips, own class weight included), index class * 2 + action.
  const values = Object.fromEntries(prepared.nodes.map((node, k) => [node.key, U.slice(k * prepared.C * 2, (k + 1) * prepared.C * 2)]));
  return {
    gains, reach, values, ...(prepared.spec.open === undefined ? {} : { open: openEcho(prepared) }),
  };
}

export function createIndependentSolver(rawSpec, model, options) {
  const prepared = prepare(rawSpec, model, options);
  const { spec, m, C } = prepared;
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
  if (m === 0) { // nobody has a decision: there is nothing to solve
    done = true;
    converged = true;
    finalGains = new Array(prepared.n).fill(0);
  }

  const refreshAverage = () => {
    for (let i = 0; i < size; i += 1) {
      const total = S0[i] + S1[i];
      average[i] = total > 0 ? S1[i] / total : 0.5;
    }
  };

  function iterate() {
    t += 1;
    prepared.values(sigma, U);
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
      const gains = prepared.gainsOf(average, U);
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
    model: {
      ...out.model,
      showdowns: { ...out.model.showdowns },
      assumptions: [...out.model.assumptions],
      tables: out.model.tables === null ? null : Object.fromEntries(Object.entries(out.model.tables).map(([key, entry]) => [key, { ...entry }])),
    },
    gains: out.gains.slice(),
    nodes: out.nodes.map((node) => ({ ...node, act: node.act.slice(), reach: node.reach.slice() })),
  });

  function result() {
    if (done && finalResult !== null) return copyOf(finalResult);
    refreshAverage();
    const gains = done ? finalGains : prepared.gainsOf(average, U);
    const out = profileFrom(prepared, average, {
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
  };
}
