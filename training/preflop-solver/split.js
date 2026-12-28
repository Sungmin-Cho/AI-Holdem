// The order of a preflop solve (DESIGN §4.6), pure: one code path for every thread count.
//
// The tree is cut into the root part (every node outside the units) and the units (subtrees after the second voluntary
// entrant). One iteration:
//   1. the root part's forward pass gives the entry reach of every unit (its inputs);
//   2. the transport evaluates every unit (end states, its backward pass and update) and returns its outside slots;
//   3. the slots are added into the root part in unit order, then in the unit's slot-list order;
//   4. the root part's end states and backward pass with the update finish the iteration.
// Every 25 iterations and at the last one a best-response pass under the average strategy measures the gains and may
// stop the solve; a stopped solve asks every unit for its canonical page once.
//
// The order is a generator: the same steps drive a transport in this thread (synchronously) or worker threads
// (asynchronously, tools/lab-solver-preflop.js). A unit's numbers do not depend on who computed them or when, and the
// root part adds them in a fixed order, so the bytes are the same for any thread count (B5).
import { PreflopError, internal } from './errors.js';
import { createPart } from './kernel.js';
import { SLOT_EDGE, SLOT_ROOT_VECTOR } from './tree.js';
import { sumByUnit } from './icm-prep.js';
import { SCALE, handValues } from '../pushfold/icm-value.js';

export const CHECK_EVERY = 25;
// a rough cost of one unit's end states, for the division only (it does not change any value)
const COST = Object.freeze({ fold: 0.05, two: 1, three: 8 });
const REACH_SLACK = 1e-12;
// a sigma row adds up to one but for the rounding of its own division
const SIGMA_SLACK = 1e-9;
const GAIN_FLOOR = -1e-9;
// (ICM) the most a part's clipping figures can be: its reach masses (the flop mass, the clipped mass) add up to at most one,
// and a cell's correction sum |P_k - sh_k| is at most sum |P_k| + sum |sh_k| <= 1 + 7/3 (sh_k >= -1/3 with R < 2), below 4
// per unit of mass (implementation review r2: the masses were let up to 4 too)
const CLIP_BOUNDS = Object.freeze([1 + 1e-9, 1 + 1e-9, 4 + 1e-9]);

/**
 * The range of the values a part computes (DESIGN §4.9; the argument, with the kernel lines it reads, is in the PR
 * notes). A value is an end state's payoff times probability weights that add up to at most one along the leaves below
 * it (class weights normalized to one, reaches products of distributions). A payoff is a pot times a share minus the
 * seat's debit: a pot and a debit are at most the chips in play, a share lies in [-1, 5/3] (two seats [0, 1]; three
 * seats with EQR, R < 2), so |payoff| < 3 x the chips in play. (By an additive table, in chips, a share of two seats is at most 1 and twice the largest
 * correction, and not below 0: `added` widens every bound above by that. In prize money it is cut to [0, 1].) A best response's excess is the difference of two such
 * values. Every number a worker answers must lie within that argument times ANSWER_MARGIN; outside it, the worker is
 * broken. Then no sum of answers overflows (at most every unit's answer goes into one sum).
 */
export const VALUE_BOUND = 3;
export const ANSWER_MARGIN = 2;
/** The bounds in chips: { chips, value, excess } (a page's class value is `value` in BB). */
export function answerBounds(tree, added = 0) {
  const chips = tree.stacks.reduce((sum, x) => sum + x, 0);
  const value = ANSWER_MARGIN * VALUE_BOUND * chips * (1 + added);
  return { chips, value, excess: 2 * value, won: chips * (1 + added) };
}
/** The rounding allowed around the chip range of a published EV or gain, as a fraction of the chips in play. */
const RANGE_SLACK = 1e-9;

/** A unit's or the transport's broken answer: the solver that receives it is broken (DESIGN §4.6, §4.9). */
export const badReply = (message) => new PreflopError('PREFLOP_WORKER_FAILED', message);

/** The cost estimate of unit u. */
export function unitCost(tree, u) {
  let cost = 0;
  for (const ti of tree.units[u].terminals) {
    const k = tree.terminals[ti].inSeats.length;
    cost += k <= 1 ? COST.fold : k === 2 ? COST.two : COST.three;
  }
  return cost + COST.fold * tree.units[u].forced.length;
}

/**
 * How the units are dealt to holders for `threads` (0 or 1: one holder in this thread). Largest cost first, each to the
 * holder with the least cost so far (ties: the lower holder); the units of a holder are kept in unit order.
 * Returns { threads, holders, assignment: [[unit…] per holder], holderOf: Int32Array(units) }.
 */
export function planSplit(tree, { threads = 0 } = {}) {
  if (!Number.isInteger(threads) || threads < 0) throw internal('threads is a whole number');
  const count = tree.units.length;
  const holders = threads >= 2 ? Math.max(1, Math.min(threads, count)) : 1;
  const costs = Array.from({ length: count }, (_, u) => unitCost(tree, u));
  const order = costs.map((_, u) => u).sort((a, b) => (costs[b] - costs[a]) || (a - b));
  const load = new Array(holders).fill(0);
  const holderOf = new Int32Array(count);
  for (const u of order) {
    let best = 0;
    for (let h = 1; h < holders; h += 1) if (load[h] < load[best]) best = h;
    holderOf[u] = best;
    load[best] += costs[u];
  }
  const assignment = Array.from({ length: holders }, () => []);
  for (let u = 0; u < count; u += 1) assignment[holderOf[u]].push(u);
  return { threads, holders, assignment, holderOf };
}

/** The number of numbers in unit u's outside slots. */
export function slotLength(tree, C, u) {
  let at = 0;
  for (const slot of tree.units[u].outside) at += slot.kind === SLOT_EDGE || slot.kind === SLOT_ROOT_VECTOR ? C + 1 : 1;
  return at;
}

/** The number of edges of unit u. */
export function unitEdges(tree, u) {
  let L = 0;
  for (const k of tree.units[u].nodes) L += tree.nodes[k].actions.length;
  return L;
}

/** The weight of each seat holding each class (seat x C): the bound of cfMass. */
export function classWeights(model, seats) {
  const C = model.classes;
  const w = new Float64Array(seats * C);
  if (model.kind === 'independent') {
    for (let s = 0; s < seats; s += 1) w.set(model.m, s * C);
  } else if (model.kind === 'joint2') {
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        const x = model.pairW[a * C + b];
        w[a] += x;
        w[C + b] += x;
      }
    }
  } else {
    for (let a = 0; a < C; a += 1) {
      for (let b = 0; b < C; b += 1) {
        for (let c = 0; c < C; c += 1) {
          const x = model.W3[(a * C + b) * C + c];
          w[a] += x;
          w[C + b] += x;
          w[2 * C + c] += x;
        }
      }
    }
  }
  return w;
}

/**
 * The units of one holder (this thread or one worker): the answer to a request of the order, for the units it holds.
 * `handle` throws on a request it cannot answer; it never answers part of one.
 */
export function createHolder(shared, units, { bb }) {
  const parts = new Map(units.map((u) => [u, createPart(shared, u)]));
  const copy = (x) => Float64Array.from(x);
  const holder = {
    units: [...units],
    parts,
    beforeUpdate: null, // tests only: sees a part's sigma and values before its update
    handle(request) {
      const { seq, kind, iteration } = request;
      const answers = [];
      if (kind === 'result') {
        for (const u of units) {
          const p = parts.get(u);
          answers.push({
            unit: u,
            strategySum: copy(p.S),
            ownReach: copy(p.nodeOutputs.ownReach),
            cfMass: copy(p.nodeOutputs.cfMass),
            classValue: copy(p.nodeOutputs.classValue),
          });
        }
        return { seq, kind, iteration, units: answers };
      }
      const byUnit = new Map(request.units.map((x) => [x.unit, x.inputs]));
      for (const u of units) {
        const p = parts.get(u);
        const inputs = byUnit.get(u);
        if (inputs === undefined) throw internal(`the request has no inputs for unit ${u}`);
        if (kind === 'eval') {
          p.forward(p.sigma, inputs);
          p.leaves();
          if (holder.beforeUpdate !== null) holder.beforeUpdate(p);
          p.update(iteration);
          answers.push({ unit: u, slots: copy(p.out) });
        } else if (kind === 'bestResponse') {
          p.refreshAverage();
          p.forward(p.average, inputs);
          p.leaves();
          p.measure(bb);
          // ICM: the part's three-seat flop clipping figures of this pass (DESIGN §13.4.6)
          // (an additive table, chips: its flop ends of two seats and what was given up there, DESIGN §14.5.2)
          answers.push({ unit: u, t: copy(p.out), b: copy(p.outB), ...(shared.icm === null ? {} : { clip: copy(p.clipStats) }), ...(p.floorStats === null ? {} : { floor: copy(p.floorStats) }) });
        } else throw internal(`no request kind ${kind}`);
      }
      return { seq, kind, iteration, units: answers };
    },
  };
  return holder;
}

/** A transport that holds every unit in this thread. */
export function sameThreadTransport(shared, plan, { bb }) {
  if (plan.holders !== 1) throw internal('a same-thread transport holds every unit');
  const holder = createHolder(shared, plan.assignment[0], { bb });
  return { sync: true, holder, send: (request) => holder.handle(request) };
}

const finiteAll = (x) => {
  for (let i = 0; i < x.length; i += 1) if (!Number.isFinite(x[i])) return false;
  return true;
};
const isF64 = (x, length) => x instanceof Float64Array && x.length === length;
const withinAll = (x, bound) => {
  for (let i = 0; i < x.length; i += 1) if (!(Math.abs(x[i]) <= bound)) return false;
  return true;
};

/**
 * Each seat's gain (best response minus the strategy's value) and EV in BB from the root part after a best-response
 * pass: the root vectors (C values and their class-independent entry, times the marginal) and the root scalars V0.
 */
export function rootValues(root, shared, bb) {
  const { C, n, mu } = shared;
  const gains = new Array(n);
  const ev = new Array(n);
  const VEC = C + 1;
  for (let s = 0; s < n; s += 1) {
    const o = s * VEC;
    let g = 0;
    let v = 0;
    for (let c = 0; c < C; c += 1) {
      g += root.outB[o + c];
      v += root.out[o + c] + mu[c] * root.out[o + C];
    }
    v += root.out[n * VEC + s];
    gains[s] = g / bb;
    ev[s] = v / bb;
  }
  return { gains, ev };
}

/**
 * The solve's order and the root part. `core.iteration()` is a generator of one iteration: it yields requests and
 * takes their answers; it checks every answer before it uses any number of it (a failure throws PREFLOP_WORKER_FAILED
 * and the caller must treat the solver as broken).
 */
export function createCore(shared, plan, {
  maxIterations, gainTarget, bb, beforeUpdate = null,
}) {
  const { tree, C, n, model } = shared;
  const root = createPart(shared, -1);
  const unitCount = tree.units.length;
  const slotLen = Array.from({ length: unitCount }, (_, u) => slotLength(tree, C, u));
  const edgesOf = Array.from({ length: unitCount }, (_, u) => unitEdges(tree, u));
  const weights = classWeights(model, n);
  const bounds = answerBounds(tree, shared.floorOf === null ? 0 : 2 * shared.tables.eqr.most);
  const state = {
    t: 0, done: false, converged: false, gains: null, ev: null, seq: 0, pages: null, rootStrategySum: null, clip: null, floor: null,
  };

  const request = (kind, iteration) => {
    state.seq += 1;
    const units = kind === 'result' ? [] : Array.from({ length: unitCount }, (_, u) => ({ unit: u, inputs: root.inputsFor(u) }));
    return { seq: state.seq, kind, iteration, units };
  };

  /** The answer's units by unit index, every unit once, each checked by `check(u, answer)`. */
  const unitsOf = (reply, ask, check) => {
    if (reply === null || typeof reply !== 'object') throw badReply('no answer');
    if (reply.seq !== ask.seq || reply.kind !== ask.kind || reply.iteration !== ask.iteration) {
      throw badReply(`an answer to request ${reply.seq} (${reply.kind}, ${reply.iteration}) for request ${ask.seq} (${ask.kind}, ${ask.iteration})`);
    }
    if (!Array.isArray(reply.units) || reply.units.length !== unitCount) throw badReply(`an answer of ${reply.units?.length} units for ${unitCount}`);
    const byUnit = new Array(unitCount).fill(null);
    for (const x of reply.units) {
      if (x === null || typeof x !== 'object' || !Number.isInteger(x.unit) || x.unit < 0 || x.unit >= unitCount) throw badReply('an answer for no unit');
      if (byUnit[x.unit] !== null) throw badReply(`two answers for unit ${x.unit}`);
      check(x.unit, x);
      byUnit[x.unit] = x;
    }
    return byUnit;
  };

  const checkSlots = (u, x, names) => {
    for (const [name, bound] of names) {
      if (!isF64(x[name], slotLen[u])) throw badReply(`unit ${u}: ${name} is not ${slotLen[u]} numbers`);
      if (!finiteAll(x[name])) throw badReply(`unit ${u}: ${name} is not finite`);
      if (!withinAll(x[name], bound)) throw badReply(`unit ${u}: ${name} has a value outside what a part can compute`);
    }
  };

  /**
   * Before an EV or a gain is published: each seat's EV lies between minus its own stack and the other seats' stacks,
   * and its gain between the floor and the chips in play. (By an additive table a gain may be more: the other seat's settlement is kept while a class of
   * more than the pot comes oftener. An EV may not: of the deals there are, neither seat's part is below nothing.) A value outside is not one of this game's.
   */
  const checkPublished = (gains, ev) => {
    const slack = (RANGE_SLACK * bounds.chips) / bb;
    if (icmRange !== null) {
      for (let s = 0; s < n; s += 1) {
        if (!(ev[s] >= icmRange.low[s] - slack && ev[s] <= icmRange.high[s] + slack)) throw badReply(`seat ${s}: an EV outside the game's prize range`);
        if (!(gains[s] <= icmRange.gain + slack)) throw badReply(`seat ${s}: a gain outside the game's prize range`);
      }
      return;
    }
    for (let s = 0; s < n; s += 1) {
      const own = tree.stacks[s] / bb;
      if (!(ev[s] >= -own - slack && ev[s] <= (bounds.chips / bb - own) + slack)) throw badReply(`seat ${s}: an EV outside the game's chip range`);
      if (!(gains[s] <= bounds.won / bb + slack)) throw badReply(`seat ${s}: a gain outside the game's chip range`);
    }
  };

  /**
   * After a best response's answers are added into the root part: the excess B is finite. With every answer inside the
   * range above no sum of them overflows; this check and checkRoot stay as a second line (DESIGN §4.9).
   */
  /**
   * (ICM, DESIGN §13.8) The range of a published EV in prize-equivalent BB: a seat's value lies between losing its
   * whole start equity V_s and winning the first prize, -V_s and p1 - V_s in prize units, times the chips in play per
   * prize unit; a gain is at most p1 of them. A decomposed solve (lowrank factors) widens both sides by a tenth of the
   * chips in play: its outcome probabilities are approximations.
   */
  const icmRange = shared.icm === null ? null : (() => {
    const { prizes } = tree.utility;
    const pool = prizes.reduce((x, y) => x + y, 0);
    const now = handValues(tree.stacks, tree.stacks.map((chips) => chips * SCALE), prizes);
    const perUnit = bounds.chips / pool / bb;
    const widen = shared.factors !== null && !shared.exact ? (0.1 * bounds.chips) / bb : 0;
    return {
      low: now.map((v) => -v * perUnit - widen),
      high: now.map((v) => (prizes[0] - v) * perUnit + widen),
      gain: prizes[0] * perUnit + widen,
    };
  })();
  const checkClip = (u, x) => {
    if (!isF64(x.clip, 3) || !x.clip.every((v, i) => v >= 0 && v <= CLIP_BOUNDS[i])) throw badReply(`unit ${u}: clipping figures outside what a part can compute`);
  };

  const checkFloor = (u, x) => {
    if (!isF64(x.floor, 2) || !(x.floor[0] >= 0 && x.floor[0] <= 1 + 1e-9 && x.floor[1] >= 0 && x.floor[1] <= x.floor[0] * (1 + 1e-9))) throw badReply(`unit ${u}: floor figures outside what a part can compute`);
  };

  const checkExcess = () => {
    if (!finiteAll(root.B)) throw badReply('the best-response answers add up to an excess that is not finite');
  };

  /**
   * After the root part's update: its regrets finite and each sigma row adds up to one (a row of regrets whose positive
   * sum overflows gives a sigma row of zeros). A second line behind the range of the answers.
   */
  const checkRoot = () => {
    // the strategy sums take no answer (their rows are the root's own reach times sigma)
    if (!finiteAll(root.R)) throw badReply('the answers add up to regrets that are not finite');
    for (const { A, le0 } of root.preparedNodes) {
      for (let c = 0; c < C; c += 1) {
        let total = 0;
        for (let i = 0; i < A; i += 1) total += root.sigma[(le0 + i) * C + c];
        if (!(Math.abs(total - 1) <= SIGMA_SLACK)) throw badReply('the answers add up to a strategy that is not a distribution');
      }
    }
  };

  /**
   * A result page of iteration `it`. A strategy sum after t iterations is the discounted sum of t rows of at most one
   * each (own reach times sigma, the discount of iteration i being (i/t)^2): a row's total is at most
   * sum (i/t)^2 = (t + 1)(2t + 1) / (6t), up to the reach slack.
   */
  const checkPage = (it) => (u, x) => {
    const sumBound = (((it + 1) * (2 * it + 1)) / (6 * it)) * (1 + REACH_SLACK) + REACH_SLACK;
    const unit = tree.units[u];
    const L = edgesOf[u];
    const N = unit.nodes.length;
    if (!isF64(x.strategySum, L * C)) throw badReply(`unit ${u}: the strategy sums are not ${L * C} numbers`);
    for (const name of ['ownReach', 'cfMass', 'classValue']) {
      if (!isF64(x[name], N * C)) throw badReply(`unit ${u}: ${name} is not ${N * C} numbers`);
      if (!finiteAll(x[name])) throw badReply(`unit ${u}: ${name} is not finite`);
    }
    if (!withinAll(x.classValue, bounds.value / bb)) throw badReply(`unit ${u}: a class value outside what a part can compute`);
    let e = 0;
    unit.nodes.forEach((k, j) => {
      const node = tree.nodes[k];
      const A = node.actions.length;
      for (let c = 0; c < C; c += 1) {
        let total = 0;
        for (let i = 0; i < A; i += 1) {
          const s = x.strategySum[(e + i) * C + c];
          if (!(s >= 0) || !Number.isFinite(s)) throw badReply(`unit ${u}: a strategy sum out of range`);
          total += s;
        }
        // finite too: sums of finite numbers can overflow to Infinity, and a row divided by it would be all zero
        if (!(total > 0) || !Number.isFinite(total)) throw badReply(`unit ${u}: node ${k} class ${c} has no finite strategy sum after an iteration`);
        if (!(total <= sumBound)) throw badReply(`unit ${u}: node ${k} class ${c} has a strategy sum above what ${it} iterations can make`);
        const reach = x.ownReach[j * C + c];
        if (!(reach >= 0 && reach <= 1 + REACH_SLACK)) throw badReply(`unit ${u}: an own reach out of range`);
        const mass = x.cfMass[j * C + c];
        if (!(mass >= 0 && mass <= weights[node.seat * C + c] + REACH_SLACK)) throw badReply(`unit ${u}: a counterfactual mass out of range`);
      }
      e += A;
    });
  };

  function* iteration() {
    if (state.done) throw internal('the solve has stopped');
    const it = state.t + 1;
    root.forward(root.sigma, null);
    const ask = request('eval', it);
    const reply = yield ask;
    const answers = unitsOf(reply, ask, (u, x) => checkSlots(u, x, [['slots', bounds.value]]));
    root.leaves();
    for (let u = 0; u < unitCount; u += 1) root.addSlots(u, answers[u].slots, null);
    if (beforeUpdate !== null) beforeUpdate(root);
    root.update(it);
    checkRoot();
    // the counter, gains and pages are published only once every answer this iteration asks for has been checked
    if (it % CHECK_EVERY !== 0 && it !== maxIterations) {
      state.t = it;
      return;
    }
    root.refreshAverage();
    root.forward(root.average, null);
    const askB = request('bestResponse', it);
    const replyB = yield askB;
    const answersB = unitsOf(replyB, askB, (u, x) => {
      checkSlots(u, x, [['t', bounds.value], ['b', bounds.excess]]);
      if (shared.icm !== null) checkClip(u, x);
      if (root.floorStats !== null) checkFloor(u, x);
    });
    root.leaves();
    for (let u = 0; u < unitCount; u += 1) root.addSlots(u, answersB[u].t, answersB[u].b);
    checkExcess();
    root.measure(bb);
    // ICM: the pass's clipping figures, summed in unit order (the root part first) whatever order the answers came in
    const clip = shared.icm === null ? null : sumByUnit([
      { unit: -1, values: root.clipStats }, ...answersB.map((x, u) => ({ unit: u, values: x.clip })),
    ], 3);
    const floor = root.floorStats === null ? null : sumByUnit([{ unit: -1, values: root.floorStats }, ...answersB.map((x, u) => ({ unit: u, values: x.floor }))], 2);
    const { gains, ev } = rootValues(root, shared, bb);
    if (!gains.every((g) => Number.isFinite(g) && g >= GAIN_FLOOR) || !ev.every(Number.isFinite)) throw badReply('a gain below 0 or not finite');
    checkPublished(gains, ev);
    const ok = gains.every((g) => g <= gainTarget);
    state.clip = clip;
    state.floor = floor;
    if (!ok && it !== maxIterations) {
      state.t = it;
      state.gains = gains;
      state.ev = ev;
      return;
    }
    const askR = request('result', it);
    const replyR = yield askR;
    const pages = unitsOf(replyR, askR, checkPage(it));
    state.t = it;
    state.gains = gains;
    state.ev = ev;
    state.pages = pages;
    state.rootStrategySum = Float64Array.from(root.S);
    state.done = true;
    state.converged = ok;
  }

  return { root, state, iteration, slotLen, edgesOf, weights };
}

/** Run one iteration's generator against a synchronous transport. */
export function runSync(steps, transport) {
  let step = steps.next();
  while (!step.done) step = steps.next(transport.send(step.value));
}

/** Run one iteration's generator against a transport whose send() returns a promise; `stop()` throws once broken. */
export async function runAsync(steps, transport, stop) {
  let step = steps.next();
  while (!step.done) {
    const answer = await transport.send(step.value);
    stop();
    step = steps.next(answer);
  }
}
