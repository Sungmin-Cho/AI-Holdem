// B11 of #498 PR-A, the pure part (DESIGN §4.6, §4.10): the order of split.js checks every answer before it uses a
// number of it. A wrong answer (length, NaN or infinity, a missing or doubled unit, another request's answer, a page out
// of range, a value outside the range of the values a part can compute) fails the solve with PREFLOP_WORKER_FAILED and
// nothing of it is counted or kept; so does an EV or a gain outside the game's chip range before it is published.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { planSplit } from '../training/preflop-solver/split.js';
import {
  SLOT_EDGE, SLOT_ROOT_SCALAR, SLOT_ROOT_VECTOR, buildTree,
} from '../training/preflop-solver/tree.js';
import { syntheticBundle } from './helpers/preflop-sources.mjs';
import { splitSolve } from './helpers/preflop-split.mjs';

const { spec, tables } = resolveSpec({
  schema: 1, seats: 3, stacks: [3000, 3000, 3000], ante: 100, eqr: 'none', maxIterations: 50, gainTarget: 1e-12,
});
const model = jointModel(3, syntheticBundle(4, 33));
const tree = buildTree(spec, tables);
const C = model.classes;
const withNodes = tree.units.findIndex((unit) => unit.nodes.length > 0);
const terminalOnly = tree.units.findIndex((unit) => unit.nodes.length === 0);

const failed = (error) => error?.code === 'PREFLOP_WORKER_FAILED';

/** Solve with `tamper` on the answers to requests of `kind` at `iteration`; returns the run after the failure. */
function failWith(kind, iteration, change, { threads = 2 } = {}) {
  const run = splitSolve(spec, tables, model, {
    threads,
    tamper: (reply) => (reply.kind === kind && reply.iteration === iteration ? change(reply) : reply),
  });
  assert.throws(() => run.step(), failed);
  return run;
}

const unitOf = (reply, u) => reply.units.find((x) => x.unit === u);

// The range rule (DESIGN §4.9, ruling on i4), from the spec, not from the module: a value a part computes is a payoff
// times probability weights adding up to at most one, |payoff| < 3 x the chips in play; a best response's excess is
// the difference of two values; the bound is that argument times a margin of 2. A page's class value is a value in BB.
const CHIPS = spec.stacks.reduce((sum, x) => sum + x, 0);
const VALUE = 2 * 3 * CHIPS;
const EXCESS = 2 * VALUE;
const BB = 100;
/** The next double above a positive x. */
const nextUp = (x) => {
  const f = Float64Array.of(x);
  const bits = new BigInt64Array(f.buffer);
  bits[0] += 1n;
  return f[0];
};

/** A unit and the place of one of its root-vector slots (its first class): a number there goes straight to a seat's EV. */
function rootVectorSlot() {
  for (let u = 0; u < tree.units.length; u += 1) {
    let at = 0;
    for (const slot of tree.units[u].outside) {
      if (slot.kind === SLOT_ROOT_VECTOR) return [u, at];
      at += slot.kind === SLOT_ROOT_SCALAR ? 1 : C + 1;
    }
  }
  assert.fail('a unit writes a root vector');
}

test('the tree has units with decisions and units with none (whose result page is empty)', () => {
  assert.ok(withNodes >= 0 && terminalOnly >= 0);
  assert.ok(planSplit(tree, { threads: 2 }).holders === 2);
});

test('B11: an evaluation answer of the wrong length, with NaN or infinity, fails and the iteration is not counted', () => {
  for (const [name, change] of [
    ['short', (x) => { x.slots = x.slots.subarray(1); }],
    ['long', (x) => { x.slots = Float64Array.from([...x.slots, 0]); }],
    ['not a Float64Array', (x) => { x.slots = [...x.slots]; }],
    ['NaN', (x) => { x.slots[0] = Number.NaN; }],
    ['infinite', (x) => { x.slots[x.slots.length - 1] = Infinity; }],
  ]) {
    const run = failWith('eval', 3, (reply) => { change(unitOf(reply, withNodes)); return reply; });
    assert.equal(run.core.state.t, 2, `${name}: iteration 3 is not counted`);
    assert.equal(run.core.state.done, false);
  }
});

/** Two units whose answers go to the same edge of the root part, and each one's first number for it. */
function twoUnitsOnOneEdge() {
  const firstFor = new Map();
  tree.units.forEach((unit, u) => {
    let at = 0;
    for (const slot of unit.outside) {
      if (slot.kind === SLOT_EDGE) {
        if (!firstFor.has(slot.dest)) firstFor.set(slot.dest, []);
        firstFor.get(slot.dest).push([u, at]);
      }
      at += slot.kind === SLOT_ROOT_SCALAR ? 1 : C + 1;
    }
  });
  const shared = [...firstFor.values()].find((list) => list.length >= 2);
  assert.ok(shared !== undefined, 'two units answer for one root edge');
  return shared;
}

test('B11: evaluation answers of finite numbers that add up to Infinity at the root fail; the iteration is not counted', () => {
  const shared = twoUnitsOnOneEdge();
  const run = failWith('eval', 3, (reply) => {
    for (const [u, at] of shared.slice(0, 2)) unitOf(reply, u).slots[at] = Number.MAX_VALUE;
    return reply;
  });
  assert.equal(run.core.state.t, 2, 'iteration 3 is not counted');
  assert.equal(run.core.state.done, false);
});

test('B11: root regrets whose positive sum overflows (a sigma row of zeros) fail the iteration', () => {
  const run = splitSolve(spec, tables, model, { threads: 2 });
  run.step(2);
  const { root } = run.core;
  const node = root.preparedNodes.find((p) => p.A >= 2);
  assert.ok(node !== undefined);
  // finite regrets, each kept finite by the update; their positive sum is not
  root.R[node.le0 * C] = 1.7e308; // times the discount of iteration 3 (0.84): still above half the largest double
  root.R[(node.le0 + 1) * C] = 1.7e308;
  assert.throws(() => run.step(1), failed);
  assert.equal(run.core.state.t, 2);
  assert.ok(Number.isFinite(root.R[node.le0 * C]) && Number.isFinite(root.R[(node.le0 + 1) * C]), 'the regrets stayed finite');
});

test('B11: a missing, doubled or unknown unit, another request, a stale iteration or no answer fail', () => {
  const cases = [
    ['missing', (reply) => ({ ...reply, units: reply.units.filter((x) => x.unit !== withNodes) })],
    ['doubled', (reply) => ({ ...reply, units: reply.units.map((x) => (x.unit === withNodes ? unitOf(reply, terminalOnly) : x)) })],
    ['unknown', (reply) => ({ ...reply, units: reply.units.map((x) => (x.unit === withNodes ? { ...x, unit: tree.units.length } : x)) })],
    ['another sequence number', (reply) => ({ ...reply, seq: reply.seq + 1 })],
    ['another kind (a best response for an evaluation)', (reply) => ({ ...reply, kind: 'bestResponse' })],
    ['a stale iteration', (reply) => ({ ...reply, iteration: reply.iteration - 1 })],
    ['no answer', () => null],
  ];
  for (const [name, change] of cases) {
    const run = failWith('eval', 5, change);
    assert.equal(run.core.state.t, 4, `${name}: iteration 5 is not counted`);
  }
});

test('B11: a best-response answer that is wrong, or whose gains fall below zero, fails and gives no gains', () => {
  for (const [name, change] of [
    ['short b', (reply) => { unitOf(reply, withNodes).b = new Float64Array(1); return reply; }],
    ['NaN t', (reply) => { unitOf(reply, withNodes).t[0] = Number.NaN; return reply; }],
    // inside the range (|b| <= EXCESS): only the floor on the gains sees it; unit 9's b[10] at -100 chips puts a seat's
    // gain at -0.90 BB
    ['a gain below zero', (reply) => { unitOf(reply, 9).b[10] = -100; return reply; }],
    ['an evaluation answer for a best response', (reply) => ({ ...reply, kind: 'eval' })],
  ]) {
    const run = failWith('bestResponse', 25, change);
    assert.equal(run.core.state.gains, null, `${name}: no gains`);
    assert.equal(run.core.state.t, 24, `${name}: iteration 25 is not counted`);
    assert.equal(run.core.state.done, false);
  }
});

test('B11: best-response answers of finite numbers that add up to -Infinity at the root fail, though the max over the actions would hide it', () => {
  // the excess of one action of a root node becomes -Infinity: the best response takes another action, so the gains
  // stay finite and above zero; only the sums themselves show it
  const shared = twoUnitsOnOneEdge();
  const run = failWith('bestResponse', 25, (reply) => {
    for (const [u, at] of shared.slice(0, 2)) unitOf(reply, u).b[at] = -Number.MAX_VALUE;
    return reply;
  });
  assert.equal(run.core.state.gains, null, 'no gains');
  assert.equal(run.core.state.t, 24, 'iteration 25 is not counted');
  // one unit's excess at the bound of the range, alone, is a solve that goes on (the best response takes another action)
  const one = splitSolve(spec, tables, model, {
    threads: 2,
    tamper: (reply) => {
      if (reply.kind === 'bestResponse' && reply.iteration === 25) unitOf(reply, shared[0][0]).b[shared[0][1]] = -EXCESS;
      return reply;
    },
  });
  one.step(25);
  assert.equal(one.core.state.t, 25);
  assert.ok(one.core.state.gains.every(Number.isFinite));
});

test('B11: a result page that is missing, short, negative, zero for a unit with decisions, or out of range fails', () => {
  const page = (reply) => unitOf(reply, withNodes);
  const cases = [
    ['missing page', (reply) => ({ ...reply, units: reply.units.filter((x) => x.unit !== withNodes) })],
    ['missing field', (reply) => { delete page(reply).cfMass; return reply; }],
    ['short strategy sums', (reply) => { page(reply).strategySum = page(reply).strategySum.subarray(1); return reply; }],
    ['a negative strategy sum', (reply) => { page(reply).strategySum[0] = -0.5; return reply; }],
    ['zero strategy sums', (reply) => { page(reply).strategySum.fill(0); return reply; }],
    ['own reach above one', (reply) => { page(reply).ownReach[0] = 1 + 1e-9; return reply; }],
    ['negative own reach', (reply) => { page(reply).ownReach[0] = -1e-9; return reply; }],
    ['mass above the class weight', (reply) => { page(reply).cfMass[0] += 1e-9 + 1; return reply; }],
    ['NaN value', (reply) => { page(reply).classValue[0] = Number.NaN; return reply; }],
    // each sum finite and at least zero, their total Infinity: the normalized row would be all zero
    ['strategy sums whose total overflows', (reply) => { page(reply).strategySum.fill(Number.MAX_VALUE); return reply; }],
    // after 50 iterations a row's total is at most sum (i/50)^2 = 51 x 101 / 300 = 17.17 (own reach at most one)
    ['one strategy sum above what 50 iterations can make', (reply) => { page(reply).strategySum[0] = 17.2; return reply; }],
  ];
  const before = splitSolve(spec, tables, model, { threads: 2 });
  before.step(25);
  const gains25 = [...before.core.state.gains];
  for (const [name, change] of cases) {
    const run = failWith('result', 50, change);
    assert.equal(run.core.state.done, false, `${name}: the solve has not stopped`);
    assert.equal(run.core.state.pages, null, `${name}: no page is kept`);
    assert.equal(run.core.state.t, 49, `${name}: iteration 50 is not counted`);
    assert.deepEqual([...run.core.state.gains], gains25, `${name}: the gains are still those of iteration 25`);
  }
});

test('B11: values inside the bounds are accepted, and so is the empty page of a unit without decisions', () => {
  const run = splitSolve(spec, tables, model, {
    threads: 2,
    tamper: (reply) => {
      if (reply.kind !== 'result') return reply;
      const x = unitOf(reply, withNodes);
      const seat = tree.nodes[tree.units[withNodes].nodes[0]].seat;
      x.ownReach[0] = 1 + 5e-13;
      x.cfMass[0] = run.core.weights[seat * C] + 5e-13;
      const empty = unitOf(reply, terminalOnly);
      assert.equal(empty.strategySum.length, 0);
      assert.equal(empty.ownReach.length, 0);
      return reply;
    },
  });
  run.step();
  assert.equal(run.core.state.done, true);
  assert.equal(run.result().iterations, 50);
});

test('B11 range: a best-response value of -1e308 alone (its excess untouched) fails; nothing is counted or published', () => {
  // finite, and T + B stays finite: only the range of what a part can compute tells it from a value
  for (const [name, change] of [
    ['t alone', (x) => { x.t[0] = -1e308; }],
    ['t and b, whose sum is -Infinity', (x) => { x.t[0] = -1e308; x.b[0] = -1e308; }],
  ]) {
    const run = failWith('bestResponse', 25, (reply) => { change(unitOf(reply, withNodes)); return reply; });
    assert.equal(run.core.state.gains, null, `${name}: no gains`);
    assert.equal(run.core.state.ev, null, `${name}: no EV`);
    assert.equal(run.core.state.t, 24, `${name}: iteration 25 is not counted`);
    assert.equal(run.core.state.done, false);
  }
});

test('B11 range: an answer just outside the range fails and is not counted; at the bound it is taken', () => {
  for (const [kind, iteration, name, bound] of [['eval', 3, 'slots', VALUE], ['bestResponse', 25, 't', VALUE], ['bestResponse', 25, 'b', EXCESS]]) {
    for (const sign of [1, -1]) {
      const run = failWith(kind, iteration, (reply) => { unitOf(reply, withNodes)[name][0] = sign * nextUp(bound); return reply; });
      assert.equal(run.core.state.t, iteration - 1, `${name} ${sign * nextUp(bound)}: not counted`);
    }
  }
  // at the bound: an evaluation value, a best-response value and an excess are taken and the solve goes on (t[0] of
  // unit 0 at -VALUE moves a seat's EV to -22.04 BB and its gain to 22.40 BB, both inside the chip range)
  const taken = splitSolve(spec, tables, model, {
    threads: 2,
    tamper: (reply) => {
      if (reply.kind === 'eval' && reply.iteration === 3) unitOf(reply, withNodes).slots[0] = -VALUE;
      if (reply.kind === 'bestResponse' && reply.iteration === 25) {
        unitOf(reply, withNodes).b[0] = -EXCESS;
        unitOf(reply, 0).t[0] = -VALUE;
      }
      return reply;
    },
  });
  taken.step(25);
  assert.equal(taken.core.state.t, 25);
  assert.ok(taken.core.state.gains.every(Number.isFinite));
});

test('B11 range: a value inside the range that puts an EV or a gain outside the chip range fails before it is published', () => {
  // VALUE chips straight into a seat's EV: +-540 BB, beyond the 60 BB the other seats hold and the 30 BB of its own;
  // EXCESS chips into its gain: 1080 BB, above the 90 BB in play
  const [u, at] = rootVectorSlot();
  for (const [name, change] of [
    ['EV above', (x) => { x.t[at] = VALUE; }],
    ['EV below', (x) => { x.t[at] = -VALUE; }],
    ['gain above', (x) => { x.b[at] = EXCESS; }],
    // (twice the chips in play: well inside what a worker may answer, and more than anyone can win)
    ['gain a little above', (x) => { x.b[at] = 2 * CHIPS; }],
  ]) {
    const run = failWith('bestResponse', 25, (reply) => { change(unitOf(reply, u)); return reply; });
    assert.equal(run.core.state.gains, null, `${name}: no gains`);
    assert.equal(run.core.state.ev, null, `${name}: no EV`);
    assert.equal(run.core.state.t, 24, `${name}: iteration 25 is not counted`);
  }
  // the honest EVs lie in the chip range: each seat between minus its own stack and the others' stacks
  const honest = splitSolve(spec, tables, model, { threads: 2 });
  honest.step(25);
  honest.core.state.ev.forEach((ev, seat) => {
    assert.ok(ev >= -spec.stacks[seat] / BB && ev <= (CHIPS - spec.stacks[seat]) / BB, `seat ${seat}: ${ev}`);
  });
});

test('B11 range: the chip range of a published EV allows rounding of 1e-9 of the chips in play, no more', () => {
  // the EV is linear in the number at a root-vector slot: two runs give its seat and slope, then a third puts the EV a
  // given distance past the upper end of the chip range
  const [u, at] = rootVectorSlot();
  const withT = (value) => {
    let before = null;
    const run = splitSolve(spec, tables, model, {
      threads: 2,
      tamper: (reply) => {
        if (reply.kind === 'bestResponse' && reply.iteration === 25) {
          before = unitOf(reply, u).t[at];
          if (value !== null) unitOf(reply, u).t[at] = value(before);
        }
        return reply;
      },
    });
    try { run.step(25); } catch (error) { assert.equal(error.code, 'PREFLOP_WORKER_FAILED'); }
    return { run, before };
  };
  const base = withT(null);
  const moved = withT((t) => t + BB);
  const evBase = base.run.core.state.ev;
  const evMoved = moved.run.core.state.ev;
  const seat = evMoved.findIndex((ev, s) => ev !== evBase[s]);
  assert.ok(seat >= 0 && evMoved.every((ev, s) => s === seat || ev === evBase[s]), 'one seat\'s EV moves');
  const slope = evMoved[seat] - evBase[seat];
  assert.ok(Math.abs(slope - 1) < 1e-6, `one BB at the slot is one BB of EV (${slope})`);
  const upper = (CHIPS - spec.stacks[seat]) / BB;
  const slack = (1e-9 * CHIPS) / BB;
  for (const [past, taken] of [[0.5, true], [2, false]]) {
    const { run } = withT((t) => t + ((upper + past * slack - evBase[seat]) * BB) / slope);
    if (taken) {
      assert.equal(run.core.state.t, 25, `${past} x the allowance past the end: counted`);
      assert.ok(run.core.state.ev[seat] > upper, `${past} x the allowance past the end: the EV ${run.core.state.ev[seat]} is past ${upper}`);
    } else {
      assert.equal(run.core.state.ev, null, `${past} x the allowance past the end: no EV`);
      assert.equal(run.core.state.t, 24, `${past} x the allowance past the end: iteration 25 is not counted`);
    }
  }
});

test('B11 range: a result page\'s class value just outside the range fails; at the bound it is taken', () => {
  for (const sign of [1, -1]) {
    const run = failWith('result', 50, (reply) => { unitOf(reply, withNodes).classValue[0] = sign * nextUp(VALUE / BB); return reply; });
    assert.equal(run.core.state.pages, null);
    assert.equal(run.core.state.t, 49);
  }
  const run = splitSolve(spec, tables, model, {
    threads: 2,
    tamper: (reply) => { if (reply.kind === 'result') unitOf(reply, withNodes).classValue[0] = -VALUE / BB; return reply; },
  });
  run.step();
  assert.equal(run.core.state.done, true);
});
