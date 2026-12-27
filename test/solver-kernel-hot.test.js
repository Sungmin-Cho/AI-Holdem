// The hot loops of a flop solve in WebAssembly (#502; training/solver/kernel-hot.js, kernel-heap.js): each function of the
// module against the same expressions in plain JavaScript, byte for byte, and whole solves and queries against the JavaScript
// kernel. A comparison says first that the shard it is about is in a heap, so that nothing is compared with itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPart } from '../training/solver/kernel.js';
import { NODE } from '../training/solver/kernel-base.js';
import { HOT_LIMIT, heapPlan, hotEligible, hotOf, laneChoice, levelVectors } from '../training/solver/kernel-heap.js';
import { FRAME, MOST_ACTIONS, forgetHotModule, hotBytes, hotModule, hotOn } from '../training/solver/kernel-hot.js';
import { lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createLocalSolver, estimateKernelBytes, planSplit } from '../training/solver/kernel-split.js';
import { chipUtility } from '../training/solver/kernel-utility.js';
import { kernelBytes, referenceBytes, referenceFor, spec } from './helpers/solver-kernel-fixtures.mjs';

const HOT = { limit: HOT_LIMIT };
const PAGE = 65_536;
const FLOP = spec({ street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 5,
  ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1 }], tree: { bet: [0.5], raise: [], maxRaises: 0 } });
// Seven hands against ten.
const ODD = { ...FLOP, stack: 8, ranges: [{ KQs: 1, '76s': 1 }, { QQ: 1, '76s': 0.5 }], tree: { bet: [0.33, 0.66, 1], raise: [], maxRaises: 0 } };
// Decisions of seven actions: an observed raise beside the three of the tree.
const SEVEN = { ...FLOP, pot: 10, stack: 40, ranges: [{ '76s': 1 }, { 55: 1 }], tree: { bet: [0.5], raise: [0.25, 0.5, 1], maxRaises: 1, allInMaxSpr: 10 },
  line: [{ player: 0, kind: 'bet', to: 5 }], observed: { player: 1, kind: 'raise', to: 21 } };
const same = (a, b) => Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;

// Numbers from a seed, the awkward ones among them.
function numbers(seed) {
  let state = seed >>> 0;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const special = [0, -0, 1, -1, 1e-40, -1e-40, 5e-324, 3e7, -3e7];
  return { next, value: () => (next() < 0.25 ? special[Math.floor(next() * special.length)] : (next() - 0.5) * 20), reach: () => (next() < 0.3 ? 0 : next()) };
}

test('the module is these bytes, valid, and the same every time', () => {
  const bytes = hotBytes();
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '71d0651eb9b09ce3a3f8b039195d57ecac3e9ee77523867701d164de289ba957');
  assert.ok(WebAssembly.validate(bytes));
  assert.ok(same(bytes, hotBytes()));
});

// ------------------------------------------------------------ each function against kernel.js's expressions
const DISCOUNT = 3 ** 1.5 / (3 ** 1.5 + 1);
// The strategy of one hand from its regrets.
function matched(r) {
  let positive = 0;
  for (let a = 0; a < r.length; a += 1) { const p = r[a] > 0 ? r[a] : 0; positive = a === 0 ? p : positive + p; }
  return r.map((x) => (positive > 0 ? (x > 0 ? x : 0) / positive : 1 / r.length));
}
const DECISIONS = {
  learn: { reads: 'values', run({ regrets, values, out, K, n }) {
    for (let i = 0; i < n; i += 1) {
      const r = Array.from({ length: K }, (_, a) => regrets[a * n + i]);
      const s = matched(r);
      let value = 0;
      for (let a = 0; a < K; a += 1) value += s[a] * values[a][i];
      out[i] = value;
      for (let a = 0; a < K; a += 1) regrets[a * n + i] = r[a] * (r[a] > 0 ? DISCOUNT : 0.5) + values[a][i] - value;
    }
  } },
  split: { reads: 'opp', run({ regrets, sums, opp, values, K, n }) {
    for (let i = 0; i < n; i += 1) {
      const s = matched(Array.from({ length: K }, (_, a) => regrets[a * n + i]));
      for (let a = 0; a < K; a += 1) { const w = opp[i] * s[a]; values[a][i] = w; sums[a * n + i] = sums[a * n + i] * DISCOUNT + w; }
    }
  } },
  average: { reads: 'opp', run({ regrets, sums, opp, values, K, n }) {
    for (let i = 0; i < n; i += 1) {
      const s = matched(Array.from({ length: K }, (_, a) => regrets[a * n + i]));
      let total = 0;
      for (let a = 0; a < K; a += 1) total += sums[a * n + i];
      for (let a = 0; a < K; a += 1) values[a][i] = opp[i] * (total > 0 ? sums[a * n + i] / total : s[a]);
    }
  } },
  add: { reads: 'values', run({ values, out, K, n }) { for (let i = 0; i < n; i += 1) { let sum = 0; for (let a = 0; a < K; a += 1) sum += values[a][i]; out[i] = sum; } } },
  best: { reads: 'values', run({ values, out, K, n }) { for (let i = 0; i < n; i += 1) { out[i] = -Infinity; for (let a = 0; a < K; a += 1) if (values[a][i] > out[i]) out[i] = values[a][i]; } } },
};

test('every decision function gives the bytes of the JavaScript expressions, for 2 to 8 actions and any number of hands, and writes nowhere else', () => {
  const { module } = hotModule();
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
  const hot = hotOn(module, memory);
  const seen = { uniform: 0, zero: 0, tie: 0, reachedByNone: 0 };
  for (const [family, { run }] of Object.entries(DECISIONS)) {
    for (let K = 2; K <= MOST_ACTIONS; K += 1) {
      for (const n of [1, 2, 3, 7, 32, 45]) {
        const random = numbers(1000 * K + n);
        const row = Math.ceil((n + 1) / 2) * 2;
        // One arrangement in the memory, the same in an ordinary buffer: what each writes is compared whole, gaps included.
        const [regretsAt, sumsAt, oppAt, outAt, valuesAt] = [1024, 8192, 16384, 20480, 24576];
        const views = (buffer) => ({ regrets: new Float32Array(buffer, regretsAt, K * n), sums: new Float32Array(buffer, sumsAt, K * n), opp: new Float64Array(buffer, oppAt, n), out: new Float64Array(buffer, outAt, n),
          values: Array.from({ length: K }, (_, a) => new Float64Array(buffer, valuesAt + a * 8 * row, n)), K, n });
        new Float64Array(memory.buffer).fill(777);
        const mine = views(memory.buffer);
        for (let x = 0; x < K * n; x += 1) { mine.regrets[x] = random.value(); mine.sums[x] = Math.abs(random.value()); }
        for (let i = 0; i < n; i += 1) {
          mine.opp[i] = random.reach();
          for (let a = 0; a < K; a += 1) mine.values[a][i] = random.value();
          // Hands of each kind: no positive regret, never reached, and a best answer that is a +0 or a -0.
          if (i % 5 === 1) for (let a = 0; a < K; a += 1) mine.regrets[a * n + i] = -Math.abs(mine.regrets[a * n + i]);
          if (i % 5 === 2) for (let a = 0; a < K; a += 1) mine.sums[a * n + i] = 0;
          if (i % 5 === 3 || n === 1) for (let a = 0; a < K; a += 1) mine.values[a][i] = (a + i) % 2 === 0 ? 0 : -0;
          const r = Array.from({ length: K }, (_, a) => mine.regrets[a * n + i]);
          if (!r.some((x) => x > 0)) seen.uniform += 1;
          if (mine.opp[i] === 0) seen.zero += 1;
          if (i % 5 === 3) seen.tie += 1;
          if (i % 5 === 2) seen.reachedByNone += 1;
        }
        const copy = memory.buffer.slice(0);
        run(views(copy));
        if (family === 'learn') hot.learn[K](regretsAt, n, valuesAt, 8 * row, outAt, DISCOUNT);
        else if (family === 'split') hot.split[K](regretsAt, sumsAt, n, oppAt, valuesAt, 8 * row, DISCOUNT);
        else if (family === 'average') hot.average[K](regretsAt, sumsAt, n, oppAt, valuesAt, 8 * row);
        else hot[family][K](valuesAt, 8 * row, n, outAt);
        assert.ok(same(new Uint8Array(memory.buffer), new Uint8Array(copy)), `${family}, ${K} actions, ${n} hands`);
      }
    }
  }
  assert.ok(Object.values(seen).every((count) => count > 100), JSON.stringify(seen));
  // addTo and copy.
  for (const n of [1, 2, 3, 45]) {
    const random = numbers(n);
    const all = new Float64Array(memory.buffer);
    for (let x = 0; x < all.length; x += 1) all[x] = random.value();
    const copy = memory.buffer.slice(0);
    const [out, from] = [new Float64Array(copy, 1024, n), new Float64Array(copy, 4096, n)];
    for (let i = 0; i < n; i += 1) out[i] += from[i];
    new Float64Array(copy, 8192, n).set(new Float64Array(copy, 1024, n));
    hot.addTo(1024, 4096, n);
    hot.copy(8192, 1024, 8 * n);
    assert.ok(same(new Uint8Array(memory.buffer), new Uint8Array(copy)), `addTo and copy, ${n} hands`);
  }
});

test('every terminal function gives the bytes of the JavaScript sweeps, in 2, 4 and 8 lanes, a spare lane and a hand with no twin included', () => {
  const { module } = hotModule();
  const memory = new WebAssembly.Memory({ initial: 8, maximum: 8 });
  const hot = hotOn(module, memory);
  const seen = { twin: 0, none: 0, blocked: 0, tie: 0 };
  // Lanes of eight before those of two: what a wider call leaves behind must not be read as a row of zeros.
  for (const width of [8, 2, 4]) {
    for (const [n, m] of [[1, 1], [1, 6], [7, 10], [10, 7], [46, 33]]) {
      const random = numbers(100 * width + n + m);
      const maxN = Math.max(n, m);
      const row = Math.ceil((maxN + 1) / 2) * 2;
      // Hands of two different cards; the second player's take some of the first's.
      const card = () => Math.floor(random.next() * 20);
      const hand = () => { const a = card(); let b = card(); while (b === a) b = card(); return a < b ? [a, b] : [b, a]; };
      const mine = Array.from({ length: n }, hand);
      const theirs = Array.from({ length: m }, (_, j) => (j % 3 === 0 && j < n ? mine[j] : hand()));
      const twins = mine.map(([a, b]) => theirs.findIndex(([c, d]) => a === c && b === d));
      for (const t of twins) seen[t >= 0 ? 'twin' : 'none'] += 1;
      // Strengths with ties; -1: a hand the board takes, in front of the order and in no sum.
      const strength = (count) => Array.from({ length: count }, () => (random.next() < 0.2 ? -1 : Math.floor(random.next() * 5)));
      const [sm, st] = [strength(n), strength(m)];
      const order = (s) => [...s.keys()].sort((x, y) => s[x] - s[y] || x - y);
      const [om, ot] = [order(sm), order(st)];
      const first = st.filter((s) => s < 0).length;
      const live = om.length - sm.filter((s) => s < 0).length;
      seen.blocked += first;
      const below = om.map((i) => Math.max(first, ot.filter((j) => st[j] < sm[i]).length));
      const above = om.map((i) => Math.max(first, ot.filter((j) => st[j] <= sm[i]).length));
      om.forEach((i, k) => { if (sm[i] >= 0 && below[k] !== above[k]) seen.tie += 1; });
      assert.ok(live <= n);
      let top = 256;
      const room = (bytes) => { const at = top; top = Math.ceil((top + bytes) / 64) * 64; return at; };
      const put = (Kind, list) => { const at = room(list.length * Kind.BYTES_PER_ELEMENT); new Kind(memory.buffer, at, list.length).set(list); return at; };
      new Uint8Array(memory.buffer).fill(0);
      const cards = (hands, list) => [0, 1].map((c) => put(Uint8Array, list.map((i) => hands[i][c])));
      const range = (count) => Array.from({ length: count }, (_, i) => i);
      const at = { mine: cards(mine, range(n)), theirs: cards(theirs, range(m)), mineSorted: cards(mine, om), theirsSorted: cards(theirs, ot),
        order: put(Int32Array, om), oO: put(Int32Array, ot), below: put(Uint16Array, below), above: put(Uint16Array, above), twin: put(Int32Array, twins.map((t) => (t >= 0 ? t : maxN))),
        laneR: Object.fromEntries([2, 4, 8].map((w) => [w, room(8 * w * row)])), laneF: room(64 * row), laneCs: room(64 * 52) };
      const reachAt = range(width).map(() => room(8 * row));
      const outAt = range(width).map(() => room(8 * row));
      assert.ok(top < memory.buffer.byteLength);
      // What was in the lanes: anything, but in the row no hand writes.
      const zeroRow = (w, k) => new Float64Array(memory.buffer, at.laneR[w] + 8 * w * maxN + 8 * k, 1);
      new Float64Array(memory.buffer, at.laneR[width], width * maxN).fill(5);
      new Float64Array(memory.buffer, at.laneCs, 8 * 52).fill(5);
      new Float64Array(memory.buffer, at.laneF, 8 * row).fill(5);
      const reaches = reachAt.map((address, k) => { const view = new Float64Array(memory.buffer, address, m); for (let j = 0; j < m; j += 1) view[j] = k === width - 1 ? 0 : random.reach(); return view; });
      const amount = range(width).map((k) => (k === width - 1 ? 0 : random.value()));
      const frame = new Int32Array(memory.buffer, 0, FRAME.bytes / 4);
      const lanes = () => { range(width).forEach((k) => { frame[FRAME.reach / 4 + k] = reachAt[k]; frame[FRAME.out / 4 + k] = outAt[k]; new Float64Array(memory.buffer, FRAME.amount + 8 * k, 1)[0] = amount[k]; new Float64Array(memory.buffer, outAt[k], row).fill(777); }); };
      const set = (fields) => { for (const [field, value] of Object.entries(fields)) frame[FRAME[field] / 4] = value; };
      const outs = () => outAt.map((address) => new Float64Array(memory.buffer, address, row).slice());
      const label = `${width} lanes, ${n} hands against ${m}`;

      // Folds, as kernel.js foldValue.
      set({ n, m, laneR: at.laneR[width], laneF: at.laneF, laneCs: at.laneCs, c1M: at.mine[0], c2M: at.mine[1], c1O: at.theirs[0], c2O: at.theirs[1], twin: at.twin });
      lanes();
      hot.fold[width](0);
      outs().forEach((out, k) => {
        const want = new Float64Array(row).fill(777);
        const perCard = new Float64Array(52);
        let total = 0;
        for (let j = 0; j < m; j += 1) { total += reaches[k][j]; perCard[theirs[j][0]] += reaches[k][j]; perCard[theirs[j][1]] += reaches[k][j]; }
        for (let i = 0; i < n; i += 1) want[i] = (total - perCard[mine[i][0]] - perCard[mine[i][1]] + (twins[i] >= 0 ? reaches[k][twins[i]] : 0)) * amount[k];
        assert.ok(same(out, want), `fold, ${label}, lane ${k}`);
      });
      for (let k = 0; k < width; k += 1) assert.ok(Object.is(zeroRow(width, k)[0], 0), 'the row of zeros stays');

      // Showdowns, as kernel.js showdownValue: what a hand beats from below, what it loses to from above.
      set({ c1M: at.mineSorted[0], c2M: at.mineSorted[1], c1O: at.theirsSorted[0], c2O: at.theirsSorted[1], order: at.order, oO: at.oO, below: at.below, above: at.above, first });
      lanes();
      hot.showdown[width](0);
      outs().forEach((out, k) => {
        const want = new Float64Array(row).fill(777);
        const sweep = (from, to, by, each) => {
          const perCard = new Float64Array(52);
          let total = 0;
          let j = from;
          for (let x = to.start; x !== to.end; x += to.by) {
            while (by > 0 ? j < below[x] : j >= above[x]) { const h = ot[j]; const r = reaches[k][h]; total += r; perCard[theirs[h][0]] += r; perCard[theirs[h][1]] += r; j += by; }
            each(om[x], total - perCard[mine[om[x]][0]] - perCard[mine[om[x]][1]]);
          }
        };
        sweep(first, { start: 0, end: n, by: 1 }, 1, (i, beaten) => { want[i] = amount[k] * beaten; });
        sweep(m - 1, { start: n - 1, end: -1, by: -1 }, -1, (i, lost) => { want[i] -= amount[k] * lost; });
        assert.ok(same(out, want), `showdown, ${label}, lane ${k}`);
      });
      for (let k = 0; k < width; k += 1) assert.ok(Object.is(zeroRow(width, k)[0], 0), 'the row of zeros stays');
    }
  }
  assert.ok(seen.twin > 10 && seen.none > 10 && seen.blocked > 5 && seen.tie > 20, JSON.stringify(seen));
});

// ------------------------------------------------------------ whole solves
const solved = (kernelSpot, hot, iterations, measured = [iterations]) => {
  const local = createLocalSolver({ spot: kernelSpot, hot });
  const gaps = [];
  for (let k = 1; k <= iterations; k += 1) { local.solver.iterate(); if (measured.includes(k)) gaps.push(local.solver.exploitability()); }
  return { local, gaps, values: [0, 1].map((pl) => local.solver.gameValue(pl)), bytes: kernelBytes(local.pages()) };
};
function sameSolve(kernelSpot, iterations, label, hot = HOT) {
  const js = solved(kernelSpot, false, iterations);
  const wasm = solved(kernelSpot, hot, iterations);
  assert.deepEqual(wasm.local.parts.shard.engine, { name: 'wasm', reason: null }, label);
  assert.equal(js.local.parts.shard.engine, null, label);
  assert.ok(wasm.bytes.regrets.equals(js.bytes.regrets) && wasm.bytes.sums.equals(js.bytes.sums), `${label}: the storage`);
  assert.deepEqual([wasm.gaps, wasm.values], [js.gaps, js.values], label);
  return { js, wasm };
}

test('a flop solve in WebAssembly is the JavaScript kernel and cfr.js bit for bit: storage, exploitability, game values', () => {
  const widths = new Set();
  const cases = {
    'two sizes of hands': FLOP,
    'odd ranges, three sizes': ODD,
    // The first hand of each range is the other's: its twin is hand 0.
    'the same first hand': { ...FLOP, ranges: [{ AA: 1, '76s': 1 }, { AA: 0.5, '76s': 1 }] },
    'one hand': { ...FLOP, ranges: [{ AA: 1 }, { '76s': 1 }], board: ['As', 'Ah', '4c'] },
    'seven actions': SEVEN,
    'no decision below the flop': { ...FLOP, stack: 2, tree: { bet: [1], raise: [], maxRaises: 0 } },
    'nothing behind': { ...FLOP, stack: 0 },
  };
  for (const [label, description] of Object.entries(cases)) {
    const kernelSpot = prepareKernelSpot(description);
    for (const T of kernelSpot.templateSet.templates) T.childCount.forEach((count) => widths.add(count));
    const { js, wasm } = sameSolve(kernelSpot, 3, label);
    if (description === FLOP) {
      const reference = referenceFor(kernelSpot, description);
      for (let k = 0; k < 3; k += 1) reference.solver.iterate();
      const bytes = referenceBytes(reference.nodes);
      assert.ok(bytes.regrets.equals(wasm.bytes.regrets) && bytes.sums.equals(wasm.bytes.sums), 'cfr.js');
      assert.equal(js.gaps[0], reference.solver.exploitability());
    }
  }
  assert.ok(widths.has(7) && widths.has(2) && widths.has(3), [...widths].join());
});

test('and after twenty iterations, measured in between', () => {
  const kernelSpot = prepareKernelSpot(ODD);
  const [js, wasm] = [false, HOT].map((hot) => solved(kernelSpot, hot, 20, [1, 2, 5, 20]));
  assert.equal(wasm.local.parts.shard.engine.name, 'wasm');
  assert.deepEqual(wasm.gaps, js.gaps);
  assert.ok(wasm.bytes.regrets.equals(js.bytes.regrets) && wasm.bytes.sums.equals(js.bytes.sums));
});

/** Every decision of the flop, those of two turn cards and every `every`-th of the rivers: its strategy, and its player's child values at an opponent's reach. */
function sameQueries(kernelSpot, [js, wasm], every, label, entries = null) {
  const lazy = lazyTree(kernelSpot);
  const layers = { upper: 0, entry: 0, below: 0 };
  let k = 0;
  (function walk(node, dealt) {
    if (node.type === 'chance') { node.children.forEach((child, x) => walk(child, [...dealt, node.cards[x]])); return; }
    if (node.type !== 'decision') return;
    const address = lazy.addressOf(node);
    const turn = address.slot !== -1 && address.exit === -1;
    if (entries && turn && entries.has(`${address.slot} ${dealt[0]}`)) entries.set(`${address.slot} ${dealt[0]}`, true);
    if (address.slot === -1 || (turn && (dealt[0] % 20 === 3 || entries?.has(`${address.slot} ${dealt[0]}`))) || k % every === 0) {
      layers[address.slot === -1 ? 'upper' : address.exit === -1 ? 'entry' : 'below'] += 1;
      assert.ok(same(...[js, wasm].map(({ solver }) => solver.strategies([address])[0])), `${label}: strategy ${k}`);
      {
        const pl = node.player;
        const { c1, c2 } = kernelSpot.hands[1 - pl];
        const opp = Float64Array.from(c1, (_, j) => (dealt.includes(c1[j]) || dealt.includes(c2[j]) ? 0 : [((j * 37 + k) % 11) / 10, -0][j % 5 === 4 ? 1 : 0]));
        const [a, b] = [js, wasm].map(({ solver }) => solver.valuesBelow(address, pl, opp));
        assert.equal(a.length, b.length);
        a.forEach((value, x) => assert.ok(same(value, b[x]), `${label}: values ${k}, child ${x}`));
        assert.ok(b.every((value) => value.byteLength === value.buffer.byteLength), 'an answer is on a buffer of its own');
      }
    }
    k += 1;
    node.children.forEach((child) => walk(child, dealt));
  })(lazy.root, []);
  assert.ok(layers.upper > 0 && layers.entry > 0 && layers.below > 0, JSON.stringify(layers));
}

test('what a stopped solve answers is the same, and asking changes nothing that is solved on', () => {
  const kernelSpot = prepareKernelSpot(ODD);
  const both = [false, HOT].map((hot) => createLocalSolver({ spot: kernelSpot, hot }));
  assert.equal(both[1].parts.shard.engine.name, 'wasm');
  for (const local of both) for (let k = 0; k < 3; k += 1) local.solver.iterate();
  sameQueries(kernelSpot, both, 997, 'odd');
  for (const local of both) local.solver.iterate();
  assert.deepEqual(both[1].solver.exploitability(), both[0].solver.exploitability());
  const [a, b] = both.map((local) => kernelBytes(local.pages()));
  assert.ok(a.regrets.equals(b.regrets) && a.sums.equals(b.sums));
});

// ------------------------------------------------------------ heaps
/** Limits that put the shard of the spot in 2, 3 and 4 heaps: the largest of each whose heaps `fit`. */
function limitsFor(kernelSpot, entries, fit = () => true) {
  const found = new Map();
  const whole = heapPlan(kernelSpot, entries, HOT_LIMIT).heaps[0].bytes;
  for (let pages = Math.ceil(whole / PAGE) - 1; pages > 0 && found.size < 3; pages -= 1) {
    const plan = heapPlan(kernelSpot, entries, pages * PAGE);
    if (!plan) break;
    if (plan.heaps.length >= 2 && plan.heaps.length <= 4 && !found.has(plan.heaps.length) && fit(plan.heaps)) found.set(plan.heaps.length, pages * PAGE);
  }
  return found;
}

test('a shard in several heaps is the shard in one: storage, values, answers, and the bytes its estimate says', () => {
  const kernelSpot = prepareKernelSpot(ODD);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
  // An entry whose flop ended all in has no decision to ask about: a border of each layout has one on both its sides.
  const { templates, root } = kernelSpot.templateSet;
  const decides = (e) => templates[templates[root].exitTemplate[entries[e].slot]].decisions > 0;
  const limits = limitsFor(kernelSpot, entries, (heaps) => heaps.some(({ from }) => from > 0 && decides(from - 1) && decides(from)));
  assert.deepEqual([...limits.keys()], [2, 3, 4]);
  const kinds = new Set(); // of borders: between two cards, or between the entries of one
  const js = solved(kernelSpot, false, 4, [1, 2, 3, 4]);
  for (const [count, limit] of limits) {
    const label = `${count} heaps`;
    const estimate = estimateKernelBytes(kernelSpot, { threads: 0, hot: { limit } }).coordinator;
    const wasm = solved(kernelSpot, { limit }, 4, [1, 2, 3, 4]);
    const { shard } = wasm.local.parts;
    assert.equal(shard.engine.name, 'wasm', label);
    assert.equal(shard.heaps.length, count);
    assert.ok(shard.heaps.every((bytes) => bytes <= limit && bytes % PAGE === 0));
    assert.deepEqual(estimate.hot.heaps, shard.heaps);
    assert.deepEqual([wasm.gaps, wasm.values], [js.gaps, js.values], label);
    assert.ok(wasm.bytes.regrets.equals(js.bytes.regrets) && wasm.bytes.sums.equals(js.bytes.sums), label);
    const { heaps } = heapPlan(kernelSpot, entries, limit);
    for (const { from } of heaps) if (from > 0) kinds.add(entries[from - 1].card === entries[from].card);
    // The first and the last entry of every heap are asked about, where they can be.
    const ends = heaps.flatMap(({ from, count: of }) => [from, from + of - 1]).filter(decides);
    const borders = new Map(ends.map((e) => [`${entries[e].slot} ${entries[e].card}`, false]));
    sameQueries(kernelSpot, [js.local, wasm.local], 4999, label, borders);
    assert.ok(ends.length >= 3 && [...borders.values()].every(Boolean), JSON.stringify([...borders]));
  }
  assert.equal(kinds.size, 2);
});

test('a part on heaps holds what the estimate counts, to the byte, and refuses an entry it does not have', () => {
  for (const description of [FLOP, ODD, { ...FLOP, stack: 0 }]) {
    const kernelSpot = prepareKernelSpot(description);
    const { entries: [entries], slots } = planSplit(kernelSpot, { threads: 0 });
    const limits = [HOT_LIMIT, ...limitsFor(kernelSpot, entries).values()];
    for (const limit of limits) {
      const part = createPart({ spot: kernelSpot, utility: chipUtility(kernelSpot), role: 'shard', entries, hot: { limit } });
      assert.equal(part.engine.name, 'wasm');
      const n = part.size;
      part.begin(0);
      // Every runout is reached: the tables have a place each.
      for (const pl of [0, 1]) part.evaluate(pl, 0, new Float64Array(slots * n[1 - pl]).fill(1), new Float64Array(entries.length * n[pl]));
      const estimate = estimateKernelBytes(kernelSpot, { threads: 0, hot: { limit } }).coordinator;
      const upper = createPart({ spot: kernelSpot, utility: chipUtility(kernelSpot), role: 'upper' });
      assert.equal(estimate.storage, part.storageBytes + upper.storageBytes);
      assert.equal(estimate.tables, part.tableBytes);
      // (The levels of the upper part are made as a traversal reaches them; a heap has the shard's from the start.)
      const levels = levelVectors(kernelSpot, laneChoice(kernelSpot.templateSet.templates, null, false), false) * 8 * Math.max(...n);
      assert.equal(estimate.scratch, part.scratchBytes + upper.scratchBytes + levels);
      // What the heaps are, exactly: storage, tables and the rest.
      const rest = part.heaps.reduce((sum, bytes) => sum + bytes, 0) - part.storageBytes - part.tableBytes;
      assert.ok(part.scratchBytes > rest && part.scratchBytes < rest + part.heaps.length * 1e6);
      for (const entry of [-1, entries.length, 0.5, null]) assert.throws(() => part.averageAt({ entry, exit: -1, next: -1, node: 0 }), (error) => error.code === 'SOLVER_INTERNAL' || error.code === 'SOLVER_SPEC_INVALID', String(entry));
    }
  }
});

test('of a shard in several heaps, the first heap asked makes what queries leave there, and the others add nothing', () => {
  const kernelSpot = prepareKernelSpot(ODD);
  const { templates, root } = kernelSpot.templateSet;
  const { entries: [entries], slots } = planSplit(kernelSpot, { threads: 0 });
  const [limit] = [...limitsFor(kernelSpot, entries).values()].slice(-1);
  const { heaps } = heapPlan(kernelSpot, entries, limit);
  assert.equal(heaps.length, 4);
  const part = createPart({ spot: kernelSpot, utility: chipUtility(kernelSpot), role: 'shard', entries, hot: { limit } });
  part.begin(0);
  for (const pl of [0, 1]) part.evaluate(pl, 0, new Float64Array(slots * part.size[1 - pl]).fill(1), new Float64Array(entries.length * part.size[pl]));
  // Every decision of a heap: of each entry's block, and below each of its exits for the first card.
  const askAll = ({ from, count }) => {
    for (let entry = from; entry < from + count; entry += 1) {
      const t = templates[root].exitTemplate[entries[entry].slot];
      const ask = (T, exit, next) => {
        for (let node = 0; node < T.size; node += 1) {
          if (T.kind[node] !== NODE.DECISION) continue;
          part.averageAt({ entry, exit, next, node });
          part.valuesFrom({ entry, exit, next, node }, T.player[node], new Float64Array(part.size[1 - T.player[node]]));
        }
      };
      ask(templates[t], -1, -1);
      for (let exit = 0; exit < templates[t].exits; exit += 1) ask(templates[templates[t].exitTemplate[exit]], exit, 0);
    }
  };
  // The bytes of the arrays made meanwhile. Asked again, a heap makes its answers and nothing else.
  const made = (run) => {
    const real = [Int32Array, Float64Array];
    let bytes = 0;
    [globalThis.Int32Array, globalThis.Float64Array] = real.map((Type) => new Proxy(Type, { construct(...args) { const array = Reflect.construct(...args); bytes += array.byteLength; return array; } }));
    try { run(); } finally { [globalThis.Int32Array, globalThis.Float64Array] = real; }
    return bytes;
  };
  const left = heaps.map((heap) => { const first = made(() => askAll(heap)); return first - made(() => askAll(heap)); });
  assert.ok(left[0] > 0, 'the first question makes them');
  assert.deepEqual(left.slice(1), [0, 0, 0]);
  const { kept } = estimateKernelBytes(kernelSpot, { threads: 0, hot: { limit } }).coordinator.hot;
  assert.ok(left[0] <= kept, `${left[0]} of ${kept}`);
});

test('a heap one page smaller than the largest entry needs leaves the shard on ordinary arrays, and says so', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
  const least = Math.max(...entries.map((entry) => heapPlan(kernelSpot, [entry], HOT_LIMIT).heaps[0].bytes));
  assert.equal(heapPlan(kernelSpot, entries, least - PAGE), null);
  const small = createLocalSolver({ spot: kernelSpot, hot: { limit: least - PAGE } });
  assert.deepEqual(small.parts.shard.engine, { name: 'js', reason: 'shape' });
  const estimate = estimateKernelBytes(kernelSpot, { threads: 0, hot: { limit: least - PAGE } });
  assert.equal(estimate.coordinator.hot, undefined);
  assert.equal(estimate.total, estimateKernelBytes(kernelSpot, { threads: 0 }).total);
  assert.ok(heapPlan(kernelSpot, entries, least));
  // The arenas are for the blocks, which have decisions: with everything in there is none, and only the row beside them.
  const allIn = prepareKernelSpot({ ...FLOP, stack: 0 });
  const { shape, heaps: [{ layout }] } = heapPlan(allIn, planSplit(allIn, { threads: 0 }).entries[0], HOT_LIMIT);
  assert.equal(layout.values - layout.reach, Math.ceil(shape.rowBytes / 64) * 64);
});

test('the loops reach the last bytes of the largest heap', (t) => {
  const { module } = hotModule();
  let memory;
  try { memory = new WebAssembly.Memory({ initial: HOT_LIMIT / PAGE, maximum: HOT_LIMIT / PAGE }); } catch { t.skip('no room for 2 GiB here'); return; }
  const hot = hotOn(module, memory);
  const [low, high] = [new Float64Array(memory.buffer, 0, 3), new Float64Array(memory.buffer, HOT_LIMIT - 24, 3)];
  low.set([1, 2, 3]);
  hot.copy(high.byteOffset, 0, 24);
  hot.addTo(high.byteOffset, 0, 3);
  hot.addTo(0, high.byteOffset, 3);
  assert.deepEqual([[...low], [...high]], [[3, 6, 9], [2, 4, 6]]);
});

// ------------------------------------------------------------ where there is none
/** Runs `run` with members of WebAssembly replaced (`null`: without WebAssembly), and the module compiled afresh. */
function withWasm(changes, run) {
  const real = globalThis.WebAssembly;
  forgetHotModule();
  globalThis.WebAssembly = changes === null ? undefined : { ...Object.fromEntries(Object.getOwnPropertyNames(real).map((key) => [key, real[key]])), ...changes };
  try { return run(real); } finally { globalThis.WebAssembly = real; forgetHotModule(); }
}

test('without WebAssembly, a module, an instance or the memory of any heap, the shard is an ordinary one and says why; the answer is the same', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const { entries: [entries] } = planSplit(kernelSpot, { threads: 0 });
  const [limit] = limitsFor(kernelSpot, entries).values();
  const js = solved(kernelSpot, false, 3);
  let made = 0;
  const cases = [
    ['no-webassembly', null, HOT],
    ['not-compiled', { validate: () => false }, HOT],
    ['not-compiled', { Module: class { constructor() { throw new WebAssembly.CompileError('injected'); } } }, HOT],
    ['not-compiled', { Instance: class { constructor() { throw new Error('injected'); } } }, HOT],
    ['no-memory', { Memory: class { constructor() { throw new RangeError('injected'); } } }, HOT],
    // The first heap was made, the second cannot be.
    ['no-memory', { Memory: function Memory(options) { made += 1; if (made > 1) throw new RangeError('injected'); return new (Object.getPrototypeOf(hotMemory).constructor)(options); } }, { limit }],
  ];
  for (const [reason, changes, hot] of cases) {
    const run = withWasm(changes, () => solved(kernelSpot, hot, 3));
    assert.deepEqual(run.local.parts.shard.engine, { name: 'js', reason });
    assert.deepEqual([run.gaps, run.values], [js.gaps, js.values], reason);
    assert.ok(run.bytes.regrets.equals(js.bytes.regrets) && run.bytes.sums.equals(js.bytes.sums), reason);
  }
  assert.equal(made, 2);
  // A failure is not kept: the next solve is hot again.
  assert.equal(solved(kernelSpot, HOT, 1).local.parts.shard.engine.name, 'wasm');
});
const hotMemory = new WebAssembly.Memory({ initial: 1, maximum: 1 });

test('a heap that is too small for its layout is an error of the solve, not a reason to solve another way', () => {
  const kernelSpot = prepareKernelSpot(FLOP);
  const short = { Memory: function Memory({ initial, maximum }) { return new (Object.getPrototypeOf(hotMemory).constructor)({ initial: initial - 1, maximum }); } };
  assert.throws(() => withWasm(short, () => solved(kernelSpot, HOT, 1)), (error) => !['no-memory', 'shape'].includes(error.message));
});

test('only the shard of a flop in chips is asked for: any other solve tries nothing and says nothing', () => {
  const flop = prepareKernelSpot(FLOP);
  const turn = prepareKernelSpot({ ...FLOP, street: 'turn', board: [...FLOP.board, '7h'] });
  const river = prepareKernelSpot({ ...FLOP, street: 'river', board: [...FLOP.board, '7h', '2h'] });
  assert.equal(hotEligible({ spot: flop, general: false }), true);
  for (const change of [{ general: true }, { lanes: 0 }, { lanes: 4 }, { locks: [] }, { binding: {} }]) assert.equal(hotEligible({ spot: flop, general: false, ...change }), false, JSON.stringify(change));
  for (const spot of [turn, river]) assert.equal(hotEligible({ spot, general: false }), false, spot.street);
  // There are functions for two actions up to MOST_ACTIONS: one decision with another number of them is enough.
  const deciding = (...childCount) => ({ street: 'flop', templateSet: { templates: [{ size: childCount.length, kind: childCount.map(() => NODE.DECISION), childCount }] } });
  for (let count = 1; count <= MOST_ACTIONS + 1; count += 1) assert.equal(hotEligible({ spot: deciding(2, count, 3), general: false }), count >= 2 && count <= MOST_ACTIONS, `${count} actions`);
  const tried = withWasm({ validate: () => { throw new Error('tried'); } }, () => [createLocalSolver({ spot: turn, hot: HOT }), createLocalSolver({ spot: river, hot: HOT }), createLocalSolver({ spot: flop, lanes: 0, hot: HOT }), createLocalSolver({ spot: flop })]);
  for (const local of tried) assert.deepEqual([local.parts.shard.engine, local.parts.shard.heaps], [null, []]);
  for (const local of tried) assert.equal(local.parts.upper.engine, null);
  assert.equal(createLocalSolver({ spot: flop, hot: HOT }).parts.upper.engine, null, 'the upper part is on ordinary arrays');
  assert.equal(heapPlan(flop, [], HOT_LIMIT), null);
  assert.deepEqual((({ engine, heaps }) => [engine, heaps])(createPart({ spot: flop, utility: chipUtility(flop), role: 'shard', entries: [], hot: HOT })), [null, []], 'a shard of nothing');
  for (const wrong of [true, null, undefined, 0, {}, { limit: 0 }, { limit: -PAGE }, { limit: PAGE + 1 }, { limit: HOT_LIMIT + PAGE }, { limit: '65536' }, { limit: Infinity }]) {
    assert.throws(() => hotOf(wrong), (error) => error.code === 'SOLVER_SPEC_INVALID', JSON.stringify(wrong));
  }
  assert.equal(hotOf(false), false);
  assert.deepEqual(hotOf({ limit: PAGE, more: 1 }), { limit: PAGE });
});
