// The additive table in the preflop solver (#498 PR-C2, DESIGN §14.5.7, §14.5.8 F5 to F10, F14): what the kernel pays at a two-seat flop end against the rule
// by the deal, in each of the three card models; what a gain is; what a result carries; prize money; and that v1 is what it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EQR_DEFINITION_V1, PRODUCT_EQR, buildEqrTable } from '../training/preflop-solver/eqr.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { endState } from '../training/preflop-solver/endstate.js';
import { prepareShared } from '../training/preflop-solver/kernel.js';
import { evaluateProfile } from '../training/preflop-solver/profile.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { decodeResult, encodeResult } from '../training/preflop-solver/result.js';
import { answerBounds, createCore, planSplit, runSync, sameThreadTransport } from '../training/preflop-solver/split.js';
import { checkResult, summaryOf } from '../training/preflop-solver/lab-view.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { startPreflopSolve } from '../tools/lab-solver-preflop.js';
import { icmUtility, independentTuples, jointTuples, profileOf } from './helpers/preflop-icm.mjs';
import { independentInput, syntheticBundle } from './helpers/preflop-sources.mjs';
import { splitSolve } from './helpers/preflop-split.mjs';
import { offsetShares } from '../training/preflop-solver/eqr-offset.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const snapshotOf = (C, n) => modelSnapshot(p2IndependentModel(independentInput(C, n)));
const NAMES = ['base', 'raiser', 'limped', 'reraised'];
const MIDS = [0.3, 0.75, 1.5, 3, 5.5, 9.5, 17];
/** A table of random corrections up to `size` thousandths. Three seats are paid by their showdown equity alone (no position, no playability), so that whatever it does is done at the ends of two. */
const tableOf = (C, size, names = NAMES) => buildEqrTable({ id: `offset-${C}-${size}-${Math.floor(rnd() * 1e9)}`, status: 'test', rule: 'offset', classes: C, position: 0, playByClass: new Array(C).fill(0),
  effects: names.map((name) => ({ name, ...Object.fromEntries(['oop', 'ip'].map((who) => [who, Array.from({ length: C }, () => Math.round((rnd() - 0.45) * size))])) })) });
const specOf = (table, extra) => resolveSpec({ schema: 1, eqr: table === null ? 'none' : { id: table.id, hash: table.hash }, gainTarget: 1e-9, maxIterations: 50, ...extra }, table === null ? {} : { eqrTable: table });
/** A strategy with every action somewhere between seldom and often, some classes never taking some. */
const anyProfile = (tree, C) => {
  const strategy = profileOf(tree, C);
  for (const node of tree.nodes) for (let c = 0; c < C; c += 1) {
    const weights = node.actions.map(() => (rnd() < 0.25 ? 0 : rnd() ** 2 + 0.01));
    const all = weights.reduce((x, y) => x + y, 0);
    node.actions.forEach((_, i) => { strategy[(node.edge0 + i) * C + c] = all > 0 ? weights[i] / all : 1 / node.actions.length; });
  }
  return strategy;
};

// ---- the rule by the deal, from the words of the design; nothing of the product but the tree and what an end holds
/** Each seat's reach by its own actions along a history. */
function reachOf(tree, C, strategy, history) {
  const reach = Array.from({ length: tree.seats }, () => new Array(C).fill(1));
  let before = '';
  for (const step of history.split(' ')) {
    const node = tree.nodes.find((one) => one.history === before);
    const i = node.actions.indexOf(step.slice(1));
    for (let c = 0; c < C; c += 1) reach[node.seat][c] *= strategy[(node.edge0 + i) * C + c];
    before = before === '' ? step : `${before} ${step}`;
  }
  return reach;
}
/** The two corrections of an end, by seat (lower, higher), and which of them acts first: from the table's own numbers. */
function correctionsOf(tree, table, t) {
  const { flop } = endState(tree, t);
  const order = (seat) => (tree.seats === 2 ? 1 - seat : (seat + 2) % tree.seats); // the blinds first (two seats: the big blind)
  const [low, high] = t.inSeats;
  const first = order(low) < order(high) ? 0 : 1;
  const raises = t.history.split(' ').filter((step) => /^\d(r|a)/.test(step));
  const raiser = raises.length === 0 ? null : Number(raises.at(-1)[0]);
  const side = raiser === null ? 0 : (raiser === low ? 0 : 1) === first ? -1 : 1;
  const g = (MIDS[flop.band] / (MIDS[flop.band] + 1)) / 0.75;
  const x = { base: 1, raiser: side, limped: flop.potType === 0 ? 1 : 0, reraised: flop.potType >= 2 ? 1 : 0 };
  const row = (who) => table.definition.effects[0].oop.map((_, c) => table.definition.effects.reduce((sum, one) => sum + g * x[one.name] * one[who][c] / 1000, 0));
  return { offsets: first === 0 ? [row('oop'), row('ip')] : [row('ip'), row('oop')], first, side, pot: flop.pot };
}
/** Who gives the pot up at an end, and the lower seat's part of a deal: `W[a][b]` the weight of the deals, `reach` of the two. */
function settleOf(C, W, equity, reach, { offsets, first }) {
  const gone = [new Set(), new Set()];
  const part = (a, b) => {
    const out = [gone[0].has(a), gone[1].has(b)];
    if (out[first]) return first === 0 ? 0 : 1;
    if (out[1 - first]) return first === 0 ? 1 : 0;
    return equity(a, b) + offsets[0][a] - offsets[1][b];
  };
  for (;;) {
    const more = [[], []];
    for (const seat of [0, 1]) for (let c = 0; c < C; c += 1) {
      if (gone[seat].has(c)) continue;
      let [won, met] = [0, 0];
      for (let o = 0; o < C; o += 1) { const [a, b] = seat === 0 ? [c, o] : [o, c]; const w = W[a][b] * reach[1 - seat][o]; met += w; won += w * (seat === 0 ? part(a, b) : 1 - part(a, b)); }
      if (met > 0 && won / met < -1e-9) more[seat].push(c);
    }
    if (more[0].length + more[1].length === 0) return { part, gone };
    more.forEach((list, seat) => list.forEach((c) => gone[seat].add(c)));
  }
}
/** Every two-seat flop end of a tree under a strategy: { t, W, reach, settle, pot }. `tuples`: the deals of all seats. */
function endsOf(tree, C, tuples, strategy, table, equity) {
  return tree.terminals.filter((t) => t.kind === 'flop' && t.inSeats.length === 2).map((t) => {
    const reach = reachOf(tree, C, strategy, t.history);
    const [low, high] = t.inSeats;
    const W = Array.from({ length: C }, () => new Array(C).fill(0));
    for (const { cls, w } of tuples) W[cls[low]][cls[high]] += w * tree.stacks.reduce((q, _, s) => (s === low || s === high ? q : q * reach[s][cls[s]]), 1);
    const how = correctionsOf(tree, table, t);
    return { t, W, reach: [reach[low], reach[high]], pot: how.pot, ...settleOf(C, W, equity, [reach[low], reach[high]], how) };
  });
}

const MODELS = {
  'two seats of one deck': () => { const C = 4; const bundle = syntheticBundle(C, 11); const model = jointModel(2, { pair: bundle.pair }); return { C, model, seats: 2, tuples: jointTuples(model, 2), equity: (a, b) => { const [win, tie] = bundle.pair.outcomes(a, b); return win + tie / 2; } }; },
  'three seats of one deck': () => { const C = 3; const bundle = syntheticBundle(C, 12); const model = jointModel(3, bundle); return { C, model, seats: 3, tuples: jointTuples(model, 3), equity: (a, b) => { const [win, tie] = bundle.pair.outcomes(a, b); return win + tie / 2; } }; },
  'four independent seats': () => { const C = 3; const model = independentModel(snapshotOf(C, 5)); return { C, model, seats: 4, tuples: independentTuples(model.m, 4), equity: (a, b) => model.pairE[a * C + b] }; },
};

test('F5, F6: at the flop ends of two seats the kernel pays what the rule says by the deal, in each card model, whoever sits lower, with and without classes that give the pot up', () => {
  for (const [what, make] of Object.entries(MODELS)) {
    const { C, model, seats, tuples, equity } = make();
    let [floored, whole] = [0, 0];
    for (let k = 0; k < 12; k += 1) {
      const table = tableOf(C, k % 3 === 0 ? 120 : 1400);
      const of = (one) => specOf(one, { seats, stacks: Array.from({ length: seats }, (_, s) => [1500, 2500, 4000][(k + s) % 3]), ante: k % 2 ? 100 : 0 });
      const [mine, plain] = [of(table), of(null)];
      const tree = buildTree(mine.spec, mine.tables);
      const strategy = anyProfile(tree, C);
      const [got, raw] = [mine, plain].map(({ spec, tables }) => evaluateProfile(spec, tables, model, strategy, { exact: true }));
      // without a table a pot is shared by the equity: what the two differ by is what the corrections and the floor did
      const want = new Array(seats).fill(0);
      let [mass, gone] = [0, 0];
      for (const { t, W, reach, part, gone: out, pot } of endsOf(tree, C, tuples, strategy, table, equity)) {
        for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) {
          const w = W[a][b] * reach[0][a] * reach[1][b];
          const more = w * (part(a, b) - equity(a, b)) * pot / 100;
          want[t.inSeats[0]] += more;
          want[t.inSeats[1]] -= more;
          mass += w;
          if (out[0].has(a) || out[1].has(b)) gone += w;
        }
      }
      got.ev.forEach((x, s) => assert.ok(Math.abs(x - raw.ev[s] - want[s]) < 1e-9, `${what} ${k}, seat ${s}: ${x - raw.ev[s]} and ${want[s]}`));
      assert.ok(Math.abs(got.floor[0] - mass) < 1e-12 && Math.abs(got.floor[1] - gone) < 1e-12, `${what} ${k}: ${got.floor} and ${mass}, ${gone}`);
      assert.equal(Object.hasOwn(raw, 'floor'), false);
      if (gone > 0) floored += 1; else whole += 1;
    }
    assert.ok(floored >= 4 && whole >= 2, `${what}: ${floored} with, ${whole} without`);
  }
});

test('F7: a gain is what a seat has by other choices before the flop with the settlement as the saved play has it; what gave the pot up is told', () => {
  const { C, model, equity } = MODELS['two seats of one deck']();
  for (let k = 0; k < 8; k += 1) {
    const table = tableOf(C, k % 2 ? 1500 : 500);
    const { spec, tables } = specOf(table, { seats: 2, stacks: [2000, 2000], ante: k % 4 < 2 ? 0 : 100 });
    const tree = buildTree(spec, tables);
    const strategy = anyProfile(tree, C);
    const { gains, ev } = evaluateProfile(spec, tables, model, strategy);
    const ends = new Map(endsOf(tree, C, jointTuples(model, 2), strategy, table, equity).map((end) => [end.t.history, end]));
    const byHistory = new Map([...tree.terminals.map((t) => [t.history, { t }]), ...tree.nodes.map((node) => [node.history, { node }])]);
    /** The lower seat's part of the pots of an end at a deal, settled as the play has it. */
    const pays = (t, a, b) => {
      const { pots, debits } = endState(tree, t);
      let won = 0;
      for (const { eligible, size } of pots) won += size * (eligible.length === 1 ? Number(eligible[0] === 0) : t.kind === 'flop' ? ends.get(t.history).part(a, b) : equity(a, b));
      return [won - debits[0], pots.reduce((sum, { size }) => sum + size, 0) - won - debits[1]];
    };
    for (const seat of [0, 1]) {
      let best = 0;
      for (let c = 0; c < C; c += 1) {
        const value = (history, facing) => {
          const { t, node } = byHistory.get(history);
          const at = (o) => (seat === 0 ? [c, o] : [o, c]);
          if (t !== undefined) return facing.reduce((sum, w, o) => sum + (w === 0 ? 0 : w * pays(t, ...at(o))[seat]), 0);
          const next = (i) => `${history}${history === '' ? '' : ' '}${node.seat}${node.actions[i]}`;
          if (node.seat === seat) return Math.max(...node.actions.map((_, i) => value(next(i), facing)));
          return node.actions.reduce((sum, _, i) => sum + value(next(i), facing.map((w, o) => w * strategy[(node.edge0 + i) * C + o])), 0);
        };
        best += value('', Array.from({ length: C }, (_, o) => (seat === 0 ? model.pairW[c * C + o] : model.pairW[o * C + c])));
      }
      assert.ok(Math.abs(best / 100 - ev[seat] - gains[seat]) < 1e-9, `${k}, seat ${seat}: ${best / 100 - ev[seat]} and ${gains[seat]}`);
    }
  }
});

test('F8: a solve whose flop ends have classes that give up is the same bytes on one thread and on three, and its result carries how much of the flops that was', async () => {
  const C = 4;
  const table = tableOf(C, 1600);
  const input = snapshotOf(C, 21);
  const solve = async (one, threads) => {
    const { spec, tables } = specOf(one, { seats: 4, stacks: [4000, 4000, 4000, 4000], ante: 100, maxIterations: 50 });
    const solver = await startPreflopSolve({ spec, tables, descriptor: { kind: 'independent', classes: C, source: 'snapshot', triple: true }, maxBytes: 2 ** 32, threads, loadModel: async () => independentModel(input, null, { shared: threads > 0 }) });
    try {
      for (let state = await solver.step(25); !state.done;) state = await solver.step(25);
      const result = await solver.result();
      return { threads: solver.threads, result, floor: evaluateProfile(spec, tables, independentModel(input), result.strategy).floor };
    } finally { await solver.close(); }
  };
  const [one, three] = [await solve(table, 1), await solve(table, 3)];
  assert.deepEqual([one.threads, three.threads], [1, 3]);
  assert.ok(Buffer.from(encodeResult(one.result)).equals(Buffer.from(encodeResult(three.result))));
  const { flopFloor } = one.result;
  assert.ok(flopFloor.flooredMass > 0 && flopFloor.flopMass < 1 && flopFloor.flooredShare === flopFloor.flooredMass / flopFloor.flopMass, JSON.stringify(flopFloor));
  assert.deepEqual([flopFloor.flopMass, flopFloor.flooredMass], one.floor, 'of every part of the tree');
  assert.ok(one.result.abstraction.includes(`eqr-${table.id}-test`));
  // it is checked with the rest of the result, both ways, after the cache too; the summary says it
  const back = decodeResult(encodeResult(one.result));
  const expect = { hash: back.hashes.spec, identity: back.hashes.model, seats: 4 };
  assert.deepEqual([checkResult(back, { ...expect, floor: true }), checkResult(back, expect)], [true, false]);
  for (const change of [{ flooredMass: -1e-3 }, { flooredMass: flopFloor.flopMass * 1.01 }, { flooredShare: 0.5 }, { flopMass: Number.NaN }, { more: 1 }, { flopMass: 1.1 }]) assert.equal(checkResult({ ...back, flopFloor: { ...flopFloor, ...change } }, { ...expect, floor: true }), false, JSON.stringify(change));
  assert.equal(checkResult((({ flopFloor: _gone, ...rest }) => rest)(back), { ...expect, floor: true }), false);
  assert.deepEqual(summaryOf(back, { seats: 4, stacksBb: [40, 40, 40, 40], anteBbPercent: 100 }).flopFloor, flopFloor);
});

test('F9: in prize money every deal\'s share is cut to nothing and all of the pot, nobody gives up, and what the seats have adds up as it did', () => {
  const { C, tuples, equity } = MODELS['two seats of one deck']();
  const model = jointModel(2, { pair: syntheticBundle(C, 11).pair }, null, { icm: true });
  const prizes = [6000, 4000];
  for (let k = 0; k < 6; k += 1) {
    const table = tableOf(C, k % 2 ? 1500 : 200);
    const of = (one) => specOf(one, { seats: 2, stacks: [2500, 2500], ante: 100, utility: icmUtility(prizes) });
    const tree = buildTree(of(table).spec, of(table).tables);
    const strategy = anyProfile(tree, C);
    const [got, raw] = [of(table), of(null)].map(({ spec, tables }) => evaluateProfile(spec, tables, model, strategy));
    let want = 0;
    for (const { t, W, reach, pot } of endsOf(tree, C, tuples, strategy, table, equity)) {
      const { offsets } = correctionsOf(tree, table, t);
      for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) want += W[a][b] * reach[0][a] * reach[1][b] * (Math.min(1, Math.max(0, equity(a, b) + offsets[0][a] - offsets[1][b])) - equity(a, b)) * pot / 100;
    }
    // (two of two places paid: a chip is worth a fifth of itself, the difference of the prizes over all of them)
    assert.ok(Math.abs(got.ev[0] - raw.ev[0] - 0.2 * want) < 1e-9, `${k}: ${got.ev[0] - raw.ev[0]} and ${0.2 * want}`);
    assert.ok(Math.abs(got.ev[0] + got.ev[1] - raw.ev[0] - raw.ev[1]) < 1e-12);
    assert.equal(Object.hasOwn(got, 'floor'), false);
  }
  // with a folded seat between them (its own value moves with who wins): everything there is stays there
  for (const what of ['three seats of one deck', 'four independent seats']) {
    const three = what.startsWith('three');
    const [{ C: D, seats }, table] = [MODELS[what](), tableOf(3, 1500)];
    const icm = three ? jointModel(3, syntheticBundle(3, 12), null, { icm: true }) : independentModel(snapshotOf(3, 5), null, { icm: true });
    const of = (one) => specOf(one, { seats, stacks: new Array(seats).fill(2000), ante: 100, utility: icmUtility([5000, 3000, 2000]) });
    const tree = buildTree(of(table).spec, of(table).tables);
    const strategy = anyProfile(tree, D);
    const [got, raw] = [of(table), of(null)].map(({ spec, tables }) => evaluateProfile(spec, tables, icm, strategy, { exact: true }).ev);
    assert.ok(Math.abs(got.reduce((x, y) => x + y, 0) - raw.reduce((x, y) => x + y, 0)) < 1e-9, what);
    assert.ok(got.some((x, s) => Math.abs(x - raw[s]) > 1e-3), `${what}: the table is read`);
  }
});

test('F10: who raised last, at every flop end of two seats: by the history and the order of play, for two seats and for six', () => {
  for (const [seats, stack, history, sides] of [[2, 4000, ['0l 1k', '0r300 1c', '0l 1r350 0c'], [0, 1, -1]], [6, 4000, ['0f 1f 2f 3r210 4f 5c', '0f 1f 2f 3r210 4r735 5f 3c', '0f 1f 2f 3f 4l 5k'], [1, -1, 0]]]) {
    const C = 2;
    const table = tableOf(C, 400);
    const { spec, tables } = specOf(table, { seats, stacks: new Array(seats).fill(stack), ante: 100 });
    const tree = buildTree(spec, tables);
    const shared = prepareShared({ tree, tables, model: seats === 2 ? jointModel(2, { pair: syntheticBundle(C, 3).pair }) : independentModel(snapshotOf(C, 3)), exact: true });
    const seen = new Set();
    for (const t of tree.terminals.filter((one) => one.kind === 'flop')) {
      const { flop } = endState(tree, t);
      const got = shared.flopOf(t, flop);
      if (t.inSeats.length !== 2) { assert.equal(got, flop); continue; }
      const want = correctionsOf(tree, table, t);
      assert.equal(got.side, want.side, t.history);
      seen.add(got.side);
      const { offsets, first } = shared.floorOf(got);
      assert.equal(first, want.first, t.history);
      offsets.forEach((row, i) => row.forEach((x, c) => assert.ok(Math.abs(x - want.offsets[i][c]) < 1e-12, `${t.history} ${i} ${c}`)));
    }
    assert.deepEqual([...seen].sort(), [-1, 0, 1].sort());
    history.forEach((one, k) => { const t = tree.terminals.find((x) => x.history === one); assert.ok(t, one); assert.equal(shared.flopOf(t, endState(tree, t).flop).side, sides[k], one); });
  }
});

test('F14: what a seat may be said to win is bound by the table\'s largest correction, on such a table alone', () => {
  const C = 2;
  // in a pot that the player out of position re-raised, everything of the other's first class is counted up and everything else down: some four pots at a deal of that
  // class, an even share at one of the second
  const table = buildEqrTable({ id: 'hard', status: 'test', rule: 'offset', classes: C, position: 0, playByClass: [0, 0], effects: ['base', 'raiser', 'reraised'].map((name) => { const up = name === 'raiser' ? -1000 : 1000; return { name, oop: [-up, -up], ip: [up, -up] }; }) });
  assert.ok(Math.abs(table.most - 3 * (17 / 18 / 0.75)) < 1e-12, `${table.most}`);
  const model = jointModel(2, { pair: syntheticBundle(C, 4, { pairWeight: (a, b) => [[0.81, 0.09], [0.09, 0.01]][a][b] }).pair });
  const { spec, tables } = specOf(table, { seats: 2, stacks: [2500, 2500], ante: 0, maxIterations: 2 });
  const tree = buildTree(spec, tables);
  const line = tree.terminals.map((t) => t.history).find((h) => /^0r\d+ 1r\d+ 0c$/.test(h));
  const steps = line.split(' ');
  /** The published numbers of a play that goes one way before the flop: the button's first class calls the three-bet as often as `often`, its second always. */
  const publish = (often) => {
    const shared = prepareShared({ tree, tables, model, exact: false, factors: null });
    const plan = planSplit(tree, { threads: 0 });
    const transport = sameThreadTransport(shared, plan, { bb: 100 });
    // (each iteration adds this play to the average, whatever the regrets say)
    const pin = (part) => part.edgeList.forEach((e, le) => {
      const node = tree.nodes.find((one) => e >= one.edge0 && e < one.edge0 + one.actions.length);
      const at = node.history === '' ? 0 : node.history.split(' ').length;
      const on = node.history === steps.slice(0, at).join(' ') && at < steps.length;
      const code = node.actions[e - node.edge0];
      for (let c = 0; c < C; c += 1) {
        const calls = `${node.seat}${code}` === steps[at];
        const p = !on ? Number(e === node.edge0) : at < 2 ? Number(calls) : c === 1 ? Number(calls) : calls ? often : code === 'f' ? 1 - often : 0;
        part.sigma[le * C + c] = p;
      }
    });
    transport.holder.beforeUpdate = pin;
    const core = createCore(shared, plan, { maxIterations: 2, gainTarget: 1e-12, bb: 100, beforeUpdate: pin });
    for (let k = 0; k < 2; k += 1) runSync(core.iteration(), transport);
    return core.state;
  };
  const seldom = publish(0.002);
  assert.ok(seldom.gains[0] > 50, `more than the chips in play: ${seldom.gains[0]}`);
  assert.deepEqual(seldom.floor[1], 0, 'nobody gives up: the second class keeps the other player\'s share above nothing');
  assert.deepEqual([answerBounds(tree), answerBounds(tree, 0.5)].map(({ chips, value, excess, won }) => [chips, value, excess, won]), [[5000, 30000, 60000, 5000], [5000, 45000, 90000, 7500]]);
});

test('F1: v1 reads as it did, and a table of corrections has three seats of v1', () => {
  const v1 = PRODUCT_EQR.v1();
  assert.equal(v1.hash, '1dcb7429dbbe93c971390b6950b6b6ac947e0adccc86884de125a79b02a9ce68');
  assert.deepEqual([Object.hasOwn(v1, 'effects'), Object.hasOwn(v1, 'most')], [false, false]);
  const v2 = PRODUCT_EQR.v2();
  assert.deepEqual(v2.R.slice(v2.R.length / 2), v1.R.slice(v1.R.length / 2));
  assert.ok(v2.R.slice(0, v2.R.length / 2).every((x) => x === 0));
  assert.deepEqual([v2.minThreeShare, v2.definition.rule, v2.definition.normalize, v2.definition.position], [v1.minThreeShare, 'offset', { two: 'offset', three: 'additive' }, EQR_DEFINITION_V1.position]);
  const effects = [{ name: 'base', oop: [1, 2], ip: [3, 4] }];
  const build = (change) => buildEqrTable({ id: 'x', status: 'test', rule: 'offset', classes: 2, position: 0, playByClass: [0, 0], effects, ...change });
  assert.deepEqual([...build({}).effects[0].ip], [3, 4]);
  for (const bad of [[], [{ name: 'raiser', oop: [1, 2], ip: [3, 4] }], [...effects, ...effects], [{ ...effects[0], oop: [1] }], [{ ...effects[0], oop: [1, 0.5] }], [{ ...effects[0], ip: [1001, 0] }], [effects[0], { name: 'moon', oop: [1, 2], ip: [3, 4] }], null]) assert.throws(() => build({ effects: bad }), { code: 'PREFLOP_SPEC_INVALID' }, JSON.stringify(bad));
});

test('F8: a unit\'s floor figures are looked at one by one: what no part can compute fails the solve, though the sum would pass', () => {
  const { spec, tables } = specOf(tableOf(3, 60), { seats: 3, stacks: [3000, 3000, 3000], ante: 100, maxIterations: 50 });
  const model = jointModel(3, syntheticBundle(3, 33));
  const run = (change) => splitSolve(spec, tables, model, { threads: 2, tamper: (reply) => (change !== null && reply.kind === 'bestResponse' && reply.iteration === 25 ? change(reply) : reply) });
  const whole = run(null);
  while (whole.core.state.t < 25) whole.step(1);
  assert.equal(whole.core.state.floor.length, 2);
  const set = (first, second = null) => (reply) => { const [a, b] = reply.units; a.floor = Float64Array.from(first); if (second !== null && b !== undefined) b.floor = Float64Array.from(second); return reply; };
  for (const change of [set([0.01, 0.02], [0.1, 0]), set([-1e-3, 0]), set([1.1, 0]), set([0.5, -1e-3]), set([NaN, 0]), set([0.1]), (reply) => { delete reply.units[0].floor; return reply; }]) {
    const broken = run(change);
    assert.throws(() => { while (broken.core.state.t < 26) broken.step(1); }, { code: 'PREFLOP_WORKER_FAILED' }, String(change));
    assert.deepEqual([broken.core.state.gains, broken.core.state.ev, broken.core.state.floor], [null, null, null], 'nothing of it is published');
  }
});

test('F4: on both sides of the threshold the kernel and the prediction give the pot up alike', () => {
  // two classes dealt evenly at an even showdown, corrections of a half and a quarter pot: the first to act is worth nothing when the other range holds as much of the one as of the
  // other, and a hair less when the second comes a hair less often
  const table = buildEqrTable({ id: 'edge', status: 'test', rule: 'offset', classes: 2, position: 0, playByClass: [0, 0], effects: [{ name: 'base', oop: [-500, -500], ip: [250, -250] }] });
  const model = jointModel(2, { pair: { ...syntheticBundle(2, 1).pair, weight: () => 1, outcomes: () => [0.5, 0, 0.5] } });
  const { spec, tables } = specOf(table, { seats: 2, stacks: [2500, 2500], ante: 100 });
  const tree = buildTree(spec, tables);
  const end = tree.terminals.find((t) => t.history === '0r250 1c');
  const { offsets, first } = correctionsOf(tree, table, end);
  const gone = (p) => {
    const strategy = profileOf(tree, 2, (node, c, i) => {
      if (node.history === '') return Number(node.actions[i] === 'r250') * (c === 1 ? p : 1) + Number(node.actions[i] === 'f') * (c === 1 ? 1 - p : 0);
      return node.history === '0r250' ? Number(node.actions[i] === 'c') : undefined;
    });
    const [mass, floored] = evaluateProfile(spec, tables, model, strategy).floor;
    const { floor } = offsetShares({ classes: 2, W: model.pairW, E: model.pairE, reach: [[1, p], [1, 1]], offsets, first });
    assert.ok(Math.abs(floored / mass - floor) < 1e-9, `${p}: ${floored / mass} and ${floor}`);
    return floor;
  };
  assert.deepEqual([1 - 1.6e-8, 1 - 4e-9, 1, 1 + 0].map((p) => gone(p) > 0), [true, false, false, false]);
  assert.ok(gone(0.9) > 0);
});
