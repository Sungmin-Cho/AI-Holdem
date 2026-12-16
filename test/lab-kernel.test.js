// The solver lab's worker on the solver kernel (tools/lab-solver-worker.js): the kernel iterates on the arrays a cfr.js
// solver reads, and every answer is, to the byte, the answer of the loop that iterated cfr.js itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { TRAINER_FILE } from '../tools/lab-trainer-log.js';
import { createLabSolve, createLabWorker } from '../tools/lab-solver-worker.js';
import { createSolver } from '../training/solver/cfr.js';
import { TREE_PRESETS } from '../training/solver/presets.js';
import { createSolution } from '../training/solver/solution.js';
import { SPOT_LIMITS, normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { cardStr } from '../shared/poker-eval.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { FILL, RIVER, TURN, beforeCalls, presetSpec, spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

const preset = (street, tree) => normalizeSpec(presetSpec(street, tree));
const SMALL = { AA: 1, KK: 0.5, QJs: 1, T9s: 0.75, '87s': 1, A5s: 0.25 };
const OTHER = { AKs: 1, QQ: 1, JTs: 0.5, '98s': 1, KQo: 0.3 };
const small = (fields) => normalizeSpec(spotOf({ street: 'river', board: RIVER, pot: 10, stack: 20, ranges: [SMALL, OTHER],
  tree: { bet: [0.5], raise: [0.6], maxRaises: 1 }, ...fields }));

/** The solve the lab made before: cfr.js iterates and answers. */
function cfrSolve(spec) {
  const { tree, hands, board, bytes } = prepareSpot(spec);
  const solver = createSolver({ tree, board, hands });
  return { tree, bytes, view: solver, kernel: solver, solution: createSolution({ spec, tree, solver, hands }) };
}

/** A worker driven by messages, in this thread: ask() returns the reply, settled() the event that ends a run. */
function drive(options = {}) {
  const posted = [];
  const events = [];
  let wake = () => {};
  const worker = createLabWorker({ now: () => 0, ...options, post: (message) => { (message.event ? events : posted).push(message); wake(); } });
  let next = 0;
  let seen = 0;
  return {
    posted, events,
    ask(type, body = {}) { next += 1; worker.handle({ id: next, type, ...body }); return posted.find((message) => message.id === next); },
    async settled() {
      for (;;) {
        while (seen < events.length) { seen += 1; if (events[seen - 1].event !== 'progress') return events[seen - 1]; }
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}
async function solvedTo(spec, target, options = {}) {
  const lab = drive(options);
  const reply = lab.ask('start', { spec, target, goal: 0, deadlineMs: 1e9 });
  assert.equal(reply.ok, true, reply.code);
  const done = await lab.settled();
  return { lab, reply, done };
}

/** Paths of the answers compared: every node of the first street, and below each deal of two cards, those of the next. */
function pathsOf(tree) {
  const out = [];
  (function walk(node, path, deals) {
    if (node.type === 'decision') { out.push([path, node]); node.children.forEach((child, a) => walk(child, [...path, a], deals)); }
    else if (node.type === 'chance') {
      out.push([path, node]);
      for (const k of [0, node.cards.length - 1]) if (deals < 1) walk(node.children[k], [...path, cardStr(node.cards[k])], deals + 1);
    } else out.push([path, node]);
  })(tree.root, [], 0);
  return out;
}
const someHand = (hands, p, i) => [cardStr(hands[p].c1[i]), cardStr(hands[p].c2[i])];

/** Everything the lab can be asked about a solve that stands still, as text. */
function answers(lab, spec, tree, hands, revision) {
  const out = [];
  const ask = (type, body) => out.push(JSON.stringify([type, body, { ...lab.ask(type, { ...body, revision }), id: 0 }]));
  const paths = pathsOf(tree);
  const step = Math.max(1, Math.floor(paths.length / 60));
  paths.forEach(([path, node], k) => {
    if (k % step && node.type === 'decision') return;
    ask('node', { path });
    if (node.type !== 'decision') return;
    const hand = someHand(hands, node.player, (7 * k) % hands[node.player].c1.length);
    ask('node', { path, side: node.player, hand, detail: null });
    for (let action = 0; action < node.actions.length; action += 1) ask('grade', { path, side: node.player, hand, action });
  });
  for (const side of [null, 0, 1]) for (const seed of [1, 2, 3, 12345]) ask('deal', { side, seed });
  return out;
}

const SPOTS = [
  ['river light', preset('river', 'light')],
  ['river standard', preset('river', 'standard')],
  ['river big', preset('river', 'big')],
  ['turn light', preset('turn', 'light')],
  ['turn standard', preset('turn', 'standard'), [1, 3]],
  ['turn big', preset('turn', 'big'), [1]],
  ['edited ranges, river', small({})],
  ['edited ranges, turn', small({ street: 'turn', board: TURN })],
];
for (const [label, spec, targets = [1, 20, 41]] of SPOTS) {
  test(`the lab answers to the byte as the cfr.js loop did: ${label}`, async () => {
    const { tree, hands } = prepareSpot(spec);
    const now = await solvedTo(spec, 1);
    const before = await solvedTo(spec, 1, { makeSolve: cfrSolve });
    assert.deepEqual(now.reply, before.reply);
    let kinds = null;
    for (const target of targets) {
      if (target > 1) {
        for (const { lab } of [now, before]) lab.ask('more', { target, deadlineMs: 1e9 });
        assert.deepEqual(await now.lab.settled(), await before.lab.settled(), `the status at ${target}`);
      } else assert.deepEqual(now.done, before.done);
      const got = answers(now.lab, spec, tree, hands, target);
      const want = answers(before.lab, spec, tree, hands, target);
      assert.deepEqual(got, want, `the answers at ${target}`);
      kinds = new Set(got.map((text) => { const [type, , reply] = JSON.parse(text); return `${type} ${reply.ok}`; }));
    }
    for (const type of ['node', 'grade', 'deal']) assert.ok(kinds.has(`${type} true`), `${type} was answered`);
  });
}

test('start and more advance the bound kernel: it makes every iteration reported, on arrays that stay', async () => {
  const spec = small({});
  let made = null;
  let calls = 0;
  let measured = 0;
  const makeSolve = (given) => {
    made = createLabSolve(given);
    const { kernel, view } = made;
    return { ...made, kernel: { get iteration() { return kernel.iteration; }, iterate() { calls += 1; return kernel.iterate(); } },
      view: { ...view, exploitability() { measured += 1; return view.exploitability(); } } };
  };
  const { lab, done } = await solvedTo(spec, 5, { makeSolve });
  assert.equal('iterate' in made.view, false, 'nothing of cfr.js that iterates is in the worker\'s hands');
  assert.deepEqual([calls, done.status.iteration, done.status.revision], [5, 5, 5]);
  const { tree, hands } = prepareSpot(spec);
  assert.notEqual(hands[0].c1.length, hands[1].c1.length);
  assert.deepEqual([done.status.hands, done.status.decisions], [hands.map(({ c1 }) => c1.length), tree.decisions.length]);
  // Asked for no more than it has done, it does not run again; the gap that stands is not measured again for a question.
  assert.equal(lab.ask('more', { target: 5, deadlineMs: 1e9 }).result.status.running, false);
  for (const action of [0, 1]) assert.equal(lab.ask('node', { path: [action] }).ok, true);
  assert.deepEqual([calls, measured, lab.events.length], [5, 1, 1]);
  const held = made.tree.decisions.map((node) => [node.regret, node.sum]);
  lab.ask('more', { target: 12, deadlineMs: 1e9 });
  const more = await lab.settled();
  assert.deepEqual([calls, measured, more.status.iteration], [12, 2, 12]);
  made.tree.decisions.forEach((node, k) => assert.ok(node.regret === held[k][0] && node.sum === held[k][1]));
  assert.ok(held.some(([regret]) => regret.some((x) => x !== 0)), 'the kernel wrote into them');
});

test('a running solve names the iteration it has finished, and the one its gap was measured at', async () => {
  // The clock goes on 405 ms each time it is read, so every iteration ends in a progress event.
  const spec = small({});
  let time = 0;
  const lab = drive({ now: () => (time += 405) });
  lab.ask('start', { spec, target: 22, goal: 0, deadlineMs: 1e9 });
  const done = await lab.settled();
  const named = ({ status }) => [status.iteration, status.revision, status.measuredAt, status.running];
  const progress = lab.events.filter(({ event }) => event === 'progress').map(named);
  assert.deepEqual(progress.slice(-5), [[18, 18, null, true], [19, 19, null, true], [20, 20, 20, true], [21, 21, 20, true], [22, 22, 22, true]]);
  assert.deepEqual(named(done), [22, 22, 22, false]);
});

test('the worker uses the kernel unless told otherwise', async () => {
  // Seen from outside: the kernel keeps the strength table of a river in one buffer, cfr.js in arrays of their own.
  const spec = small({});
  const made = async (options) => {
    let lab = null;
    const making = await allocatedBy(async () => {
      ({ lab } = await solvedTo(spec, 2, options));
      lab.ask('more', { target: 4, deadlineMs: 1e9 });
      assert.equal((await lab.settled()).status.iteration, 4);
    });
    return making.ArrayBuffer.length;
  };
  assert.deepEqual([await made({}), await made({ makeSolve: cfrSolve })], [1, 0]);
});

const codeOf = (run) => { try { run(); return null; } catch (error) { return error.code ?? String(error); } };
const RANKS = 'AKQJT98765432';
/** Ranges as the editor leaves them: some hand classes, each with a weight of two decimals (a fixed seed). */
function editedRanges(next) {
  return [0, 1].map(() => {
    const range = {};
    const count = 1 + Math.floor(next() * 12);
    while (Object.keys(range).length < count) {
      const a = Math.floor(next() * 13);
      const b = Math.floor(next() * 13);
      const key = a === b ? RANKS[a] + RANKS[a] : RANKS[Math.min(a, b)] + RANKS[Math.max(a, b)] + (next() < 0.5 ? 's' : 'o');
      range[key] = Math.round((0.01 + 0.99 * next()) * 100) / 100;
    }
    return range;
  });
}

test('every spot the lab takes, the kernel takes; what the lab refuses is refused as before', () => {
  let seed = 11;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const specs = [];
  for (const street of ['river', 'turn']) for (const tree of Object.keys(TREE_PRESETS)) specs.push(preset(street, tree));
  const trees = [{ bet: [0.5], raise: [0.6], maxRaises: 1 }, { bet: [0.33, 1], raise: [0.6], maxRaises: 2 }];
  for (let k = 0; k < 240; k += 1) {
    const turn = k % 8 === 0;
    specs.push(normalizeSpec(spotOf({ street: turn ? 'turn' : 'river', board: turn ? TURN : RIVER, pot: 1 + Math.floor(next() * 400) / 4,
      stack: next() < 0.1 ? 0 : 1 + Math.floor(next() * 600) / 4, ranges: editedRanges(next), tree: trees[k % 2] })));
  }
  // One hand each, the same cards: nothing can be dealt.
  specs.push(small({ ranges: [{ AA: 1 }, { AA: 1 }], board: ['As', 'Ad', '4c', '7h', '2s'] }));
  let taken = 0;
  const refusals = new Set();
  for (const spec of specs) {
    const before = codeOf(() => cfrSolve(spec));
    const now = codeOf(() => createLabSolve(spec));
    assert.equal(now, before, JSON.stringify(spec));
    if (before === null) taken += 1; else refusals.add(before);
  }
  assert.ok(taken > 150, `${taken} taken`);
  assert.deepEqual([...refusals], ['SOLVER_RANGE_EMPTY'], 'ranges that cannot be dealt together were among them');
});

test('spots at the edges: the same refusal, or the same answers', async () => {
  const check = (player) => ({ player, kind: 'check' });
  const bet = (player, to) => ({ player, kind: 'bet', to });
  const edges = {
    'a replayed line with an observed raise': { line: [check(0), bet(1, 5)], observed: { player: 0, kind: 'raise', to: 13 } },
    'an observed bet of another size than the tree has': { line: [check(0)], observed: bet(1, 7.25) },
    'a first bet of another size than the tree has, nothing played before': { line: [], observed: bet(0, 3.75) },
    'a turn all-in that can be called': { street: 'turn', board: TURN, pot: 40, stack: 10 },
    'the smallest pot': { pot: SPOT_LIMITS.minPotBb },
    'the largest pot': { pot: SPOT_LIMITS.maxPotBb, stack: SPOT_LIMITS.maxStackBb },
    'no stack, no line': { stack: 0, line: null },
    'no stack, an empty line': { stack: 0, line: [] },
    'a line that leads nowhere': { line: [check(0), check(1)] },
    'ranges that cannot be dealt together': { ranges: [{ AA: 1 }, { AA: 1 }], board: ['As', 'Ad', '4c', '7h', '2s'] },
    'uneven ranges': { ranges: [{ AA: 1 }, { ...SMALL, ...OTHER }] },
  };
  const seen = {};
  for (const [label, fields] of Object.entries(edges)) {
    const spec = small(fields);
    const results = [];
    for (const makeSolve of [createLabSolve, cfrSolve]) {
      const lab = drive({ makeSolve });
      const reply = lab.ask('start', { spec, target: 7, goal: 0, deadlineMs: 1e9 });
      if (!reply.ok) { results.push([reply.code]); continue; }
      const { tree, hands } = prepareSpot(spec);
      results.push([reply, await lab.settled(), answers(lab, spec, tree, hands, 7)]);
    }
    assert.deepEqual(results[0], results[1], label);
    seen[label] = results[0].length === 1 ? results[0][0] : 'solved';
  }
  assert.equal(seen['a replayed line with an observed raise'], 'solved');
  assert.equal(seen['a first bet of another size than the tree has, nothing played before'], 'solved');
  assert.equal(seen['a turn all-in that can be called'], 'solved');
  assert.equal(seen['a line that leads nowhere'], 'SOLVER_LINE_INVALID');
  assert.equal(seen['ranges that cannot be dealt together'], 'SOLVER_RANGE_EMPTY');
});

test('a tree the kernel cannot write into is refused at the start, before there is a solve', () => {
  const spec = small({});
  const tampered = (change) => (given) => createLabSolve(given, { solverOver: (parts) => { const solver = createSolver(parts); change(parts.tree); return solver; } });
  const [longer, shorter] = (() => { const list = [...prepareSpot(spec).tree.decisions].sort((a, b) => b.actions.length - a.actions.length); return [list[0].id, list.at(-1).id]; })();
  const accessor = (node, key) => { const held = node[key]; Object.defineProperty(node, key, { get: () => held, configurable: false }); };
  const cases = {
    'an array one cell short': (tree) => { tree.decisions[0].regret = tree.decisions[0].regret.slice(1); },
    'arrays of two decisions of other lengths exchanged': (tree) => { const [a, b] = [tree.decisions[longer], tree.decisions[shorter]]; [a.sum, b.sum] = [b.sum, a.sum]; },
    'one array for two decisions': (tree) => { tree.decisions[shorter].regret = tree.decisions[shorter].sum; },
    'another order of the nodes': (tree) => { tree.root.children.reverse(); },
    'a regret behind an accessor': (tree) => { accessor(tree.decisions[1], 'regret'); },
    'a strategy sum behind an accessor': (tree) => { accessor(tree.decisions.at(-1), 'sum'); },
    // Whatever the kernel says it is, the lab's client is not told that its spot was at fault.
    'an array that cannot be read': (tree) => { Object.defineProperty(tree.decisions[0], 'sum', { get() { throw Object.assign(new Error('injected'), { code: 'SOLVER_TOO_LARGE' }); } }); },
  };
  for (const [label, change] of Object.entries(cases)) {
    const lab = drive({ makeSolve: tampered(change) });
    const reply = lab.ask('start', { spec, target: 3, goal: 0, deadlineMs: 1e9 });
    assert.deepEqual([reply.ok, reply.code, reply.result], [false, 'SOLVER_INTERNAL', undefined], label);
    assert.equal(lab.ask('status').code, 'LAB_NOT_FOUND', `${label}: no solve`);
    assert.deepEqual(lab.events, [], label);
  }
  assert.equal(drive({ makeSolve: tampered(() => {}) }).ask('start', { spec, target: 1, goal: 0, deadlineMs: 1e9 }).ok, true);
});

test('once bound, an array of the tree cannot be replaced: the state of every node says so, and the answers stay', async () => {
  const spec = small({ street: 'turn', board: TURN });
  let made = null;
  const { lab } = await solvedTo(spec, 3, { makeSolve: (given) => (made = createLabSolve(given)) });
  const { tree, hands } = prepareSpot(spec);
  const before = answers(lab, spec, tree, hands, 3);
  for (const node of made.tree.decisions) {
    for (const key of ['regret', 'sum']) {
      const { value, writable, configurable, enumerable } = Object.getOwnPropertyDescriptor(node, key);
      assert.ok(value instanceof Float32Array);
      assert.deepEqual([writable, configurable, enumerable], [false, false, true]);
      assert.throws(() => { node[key] = new Float32Array(value.length); }, TypeError);
      assert.throws(() => Object.defineProperty(node, key, { value: new Float32Array(value.length) }), TypeError);
    }
  }
  // A second cfr.js solver over the tree would give every node new arrays.
  assert.throws(() => createSolver({ tree: made.tree, board: prepareSpot(spec).board, hands }), TypeError);
  assert.deepEqual(answers(lab, spec, tree, hands, 3), before);
  lab.ask('more', { target: 6, deadlineMs: 1e9 });
  const more = await lab.settled();
  const straight = await solvedTo(spec, 6);
  assert.deepEqual([more.event, more.status], ['done', straight.done.status]);
  assert.deepEqual(answers(lab, spec, tree, hands, 6), answers(straight.lab, spec, tree, hands, 6));
});

const cellsOf = (tree) => { const hash = createHash('sha256'); for (const node of tree.decisions) for (const a of [node.regret, node.sum]) hash.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); return hash.digest('hex'); };

test('questions do not write: the cells are the same after any number of them', async () => {
  const spec = small({ street: 'turn', board: TURN });
  let made = null;
  const { lab } = await solvedTo(spec, 4, { makeSolve: (given) => (made = createLabSolve(given)) });
  const { tree, hands } = prepareSpot(spec);
  const before = cellsOf(made.tree);
  for (let k = 0; k < 3; k += 1) { answers(lab, spec, tree, hands, 4); made.view.exploitability(); }
  assert.equal(cellsOf(made.tree), before);
  lab.ask('more', { target: 5, deadlineMs: 1e9 });
  await lab.settled();
  assert.notEqual(cellsOf(made.tree), before, 'an iteration does');
});

test('a solve stopped between two iterations is the solve of that many, and goes on as if it had not been', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const trees = [];
  const makeSolve = (given) => { const made = createLabSolve(given); trees.push(made.tree); return made; };
  const pauses = [];
  const lab = drive({ makeSolve, pause: () => new Promise((resolve) => pauses.push(resolve)) });
  const step = async () => { pauses.shift()(); await new Promise((resolve) => setImmediate(resolve)); };
  lab.ask('start', { spec, target: 30, goal: 0, deadlineMs: 1e9 });
  for (let k = 0; k < 7; k += 1) await step();
  assert.equal(lab.ask('stop').ok, true);
  await step();
  const stopped = await lab.settled();
  assert.deepEqual([stopped.status.iteration, stopped.status.measuredAt, stopped.status.stopped], [7, 7, 'stopped']);
  await solvedTo(spec, 7, { makeSolve });
  assert.equal(cellsOf(trees[0]), cellsOf(trees[1]));
  lab.ask('more', { target: 12, deadlineMs: 1e9 });
  for (let k = 0; k < 5; k += 1) await step();
  assert.equal((await lab.settled()).status.iteration, 12);
  await solvedTo(spec, 12, { makeSolve });
  assert.equal(cellsOf(trees[0]), cellsOf(trees[2]));
});

/** What `run` does, with an error thrown at the n-th place from now where a traversal clears a vector; the places met. */
async function failingAt(n, thrown, run) {
  let met = 0;
  const restore = beforeCalls(...FILL, (call) => { met = call; if (call === n) throw thrown; });
  try { await run(); } finally { restore(); }
  return met;
}

test('an error inside an iteration ends the solve: the count and the gap are those before it, and nothing is answered', async () => {
  const spec = small({ street: 'turn', board: TURN });
  // The kernel reports memory it could not get under another code; the lab's answer to a failed iteration stays one.
  for (const thrown of [new Error('injected'), new RangeError('Array buffer allocation failed'), Object.assign(new Error('injected'), { code: 'LAB_STALE' })]) {
    const pauses = [];
    let made = null;
    const lab = drive({ makeSolve: (given) => (made = createLabSolve(given)), pause: () => new Promise((resolve) => pauses.push(resolve)) });
    const step = async () => { pauses.shift()(); await new Promise((resolve) => setImmediate(resolve)); };
    lab.ask('start', { spec, target: 60, goal: 0, deadlineMs: 1e9 });
    for (let k = 0; k < 20; k += 1) await step();
    const perIteration = await failingAt(Infinity, null, step);
    assert.ok(perIteration > 4);
    const gap = lab.ask('status').result.status.exploitabilityBb;
    const before = cellsOf(made.tree);
    await failingAt(perIteration, thrown, step); // the last place of the 22nd iteration: in its second traversal
    assert.notEqual(cellsOf(made.tree), before, 'the first traversal had written');
    const failed = await lab.settled();
    assert.deepEqual([failed.event, failed.code, failed.status.stopped, failed.status.running], ['failed', 'SOLVER_INTERNAL', 'failed', false]);
    assert.deepEqual([failed.status.iteration, failed.status.revision, failed.status.measuredAt, failed.status.exploitabilityBb], [21, 21, 20, gap]);
    for (const [type, body] of [['node', { path: [] }], ['node', { path: [], revision: 21 }], ['grade', { path: [], side: 0, hand: ['Ah', 'Ac'], action: 0 }], ['deal', { seed: 1 }], ['more', { target: 80, deadlineMs: 1e9 }]]) {
      const reply = lab.ask(type, body);
      assert.deepEqual([reply.ok, reply.code, reply.result], [false, 'LAB_FAILED', undefined], type);
    }
    assert.deepEqual(lab.ask('status').result.status, failed.status, 'measured no more');
  }
});

test('a solve out of time is measured where it stands; a measurement that fails leaves the last one', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const run = async (failing) => {
    let time = 0;
    let made = null;
    const makeSolve = (given) => {
      made = createLabSolve(given);
      const { view } = made;
      return { ...made, view: { ...view, exploitability() { if (failing && made.kernel.iteration === 21) throw Object.assign(new Error('injected'), { code: 'SOLVER_INTERNAL' }); return view.exploitability(); } } };
    };
    const lab = drive({ makeSolve, now: () => time, pause: async () => { if (made.kernel.iteration === 20) time = 1000; await new Promise((resolve) => setImmediate(resolve)); } });
    lab.ask('start', { spec, target: 60, goal: 0, deadlineMs: 1000 });
    return { lab, ended: await lab.settled(), tree: made.tree };
  };
  const { lab, ended, tree } = await run(false);
  assert.deepEqual([ended.event, ended.status.stopped, ended.status.iteration, ended.status.revision, ended.status.measuredAt], ['done', 'deadline', 21, 21, 21]);
  lab.ask('more', { target: 25, deadlineMs: 1e9 });
  assert.equal((await lab.settled()).status.iteration, 25);
  let straight = null;
  await solvedTo(spec, 25, { makeSolve: (given) => (straight = createLabSolve(given)) });
  assert.equal(cellsOf(tree), cellsOf(straight.tree));
  let at20 = null;
  await solvedTo(spec, 20, { makeSolve: (given) => (at20 = createLabSolve(given)) });
  const broken = await run(true);
  assert.deepEqual([broken.ended.event, broken.ended.status.revision, broken.ended.status.measuredAt, broken.ended.status.exploitabilityBb], ['failed', 21, 20, at20.view.exploitability()]);
});

/** The bytes of the arrays `run` makes, one entry each, by constructor (views of a buffer made before count nothing). */
async function allocatedBy(run) {
  const own = { ArrayBuffer, Float32Array, Float64Array };
  const made = { ArrayBuffer: [], Float32Array: [], Float64Array: [] };
  for (const [name, type] of Object.entries(own)) {
    const counted = new Proxy(type, { construct(target, args, newTarget) {
      const array = Reflect.construct(target, args, newTarget === counted ? target : newTarget);
      if (!(args[0] instanceof own.ArrayBuffer)) made[name].push(array.byteLength);
      return array;
    } });
    globalThis[name] = counted;
  }
  try { await run(); } finally { Object.assign(globalThis, own); }
  return made;
}
const totalOf = (list) => list.reduce((sum, bytes) => sum + bytes, 0);

test('at the admission limit a whole solve keeps one copy of its storage: what the kernel adds is its tables and its vectors', async () => {
  // 984 hands a side on the standard turn tree: 8,064 bytes under the limit (a hand more is refused).
  const classes = [];
  for (let a = 0; a < 13; a += 1) for (let b = 0; b < 13; b += 1) classes.push(a === b ? RANKS[a] + RANKS[a] : a < b ? `${RANKS[a]}${RANKS[b]}s` : `${RANKS[b]}${RANKS[a]}o`);
  const without = (text) => Object.fromEntries(classes.filter((key) => !text.split(' ').includes(key)).map((key) => [key, 1]));
  const near = (text) => normalizeSpec(spotOf({ street: 'turn', board: TURN, pot: 5, stack: 97.5, ranges: [without(text), without(text)], tree: TREE_PRESETS.standard }));
  assert.throws(() => prepareSpot(near('AQo AJo QJo ATo QTo JTo A8o Q8o J8o T8o A6o AKo K9s')), { code: 'SOLVER_TOO_LARGE' });
  const spec = near('AQo AJo QJo ATo QTo JTo A8o Q8o J8o T8o A6o Q6o');
  let made = null;
  let lab = null;
  const making = await allocatedBy(async () => { ({ lab } = await solvedTo(spec, 1, { makeSolve: (given) => (made = createLabSolve(given)) })); });
  assert.deepEqual(made.view.size, [984, 984]);
  assert.equal(made.bytes, 201318528, 'what the lab counts is what it counted');
  const viewTables = 48 * 2 * 984 * 8;
  const storage = made.bytes - viewTables;
  assert.equal(totalOf(making.Float32Array), storage, 'the nodes\' arrays, and nothing else in single precision');
  assert.equal(totalOf(making.ArrayBuffer), 48 * 2 * 984 * 10, 'the kernel\'s strength table of each river card');
  const ofSize = (bytes) => making.Float64Array.filter((size) => size === bytes).length;
  // 13 places where the turn ends, 48 river cards each: a vector a hand for every one of the 624, for both players.
  assert.equal(ofSize(13 * 48 * 984 * 8), 2, 'the values of the rivers, once');
  assert.equal(ofSize(13 * 984 * 8), 4, 'reach and sums at the end of the turn, for both players');
  const named = 2 * 13 * 48 * 984 * 8 + 4 * 13 * 984 * 8;
  assert.ok(totalOf(making.Float64Array) - named < 8 << 20, `${totalOf(making.Float64Array) - named} bytes of other vectors`);
  const held = made.tree.decisions.map((node) => [node.regret, node.sum]);
  const later = await allocatedBy(async () => {
    assert.equal(lab.ask('node', { path: [] }).ok, true);
    assert.equal(lab.ask('deal', { seed: 3 }).ok, true);
    lab.ask('more', { target: 2, deadlineMs: 1e9 });
    assert.equal((await lab.settled()).status.iteration, 2);
  });
  assert.deepEqual([later.Float32Array, later.ArrayBuffer], [[], []], 'asking and going on makes no storage');
  assert.ok(made.tree.decisions.every((node, k) => node.regret === held[k][0] && node.sum === held[k][1]));
});

// ---- through the service ----------------------------------------------------------------------------------------

const PRESET = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: TURN, tree: 'light' };

/** The service keeps nothing in the event loop (its worker and timers are unref'd): a test that waits for it holds the loop. */
function holdLoop(t) {
  const timer = setInterval(() => {}, 1000);
  t.after(() => clearInterval(timer));
}

/** The service's end of a worker whose state machine runs in this thread (`options` as for createLabWorker). */
function workerHere(options) {
  const worker = new EventEmitter();
  const inner = createLabWorker({ ...options, post: (message) => { const sent = structuredClone(message); setImmediate(() => { if (!worker.ended) worker.emit('message', sent); }); } });
  worker.postMessage = (message) => { const sent = structuredClone(message); setImmediate(() => { if (!worker.ended) inner.handle(sent); }); };
  worker.terminate = async () => { worker.ended = true; };
  worker.unref = () => {};
  return worker;
}
async function ended(service, spotId, options = {}) {
  let progress = await service.solve({ spotId, ...options });
  while (progress.state === 'running') { await new Promise((resolve) => setTimeout(resolve, 10)); progress = service.status(progress.solveId); }
  return progress;
}
const codeFrom = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
// Everything but the names the service makes up and the time a solve took.
const comparable = (value) => JSON.parse(JSON.stringify(value, (key, inner) => (['solveId', 'spotId', 'questionId', 'elapsedMs'].includes(key) ? undefined : inner)));

test('through the service and its worker thread, what leaves and what is recorded is what the cfr.js loop gave', async (t) => {
  holdLoop(t);
  const sides = [];
  for (const createWorker of [undefined, () => workerHere({ makeSolve: cfrSolve })]) {
    const storeDir = createOwnedTempDir('lab-kernel');
    let seed = 0;
    const service = createLabService({ storeDir, now: () => 1_800_000_000_000, dealSeed: () => (seed += 1), limits: { ...LAB_LIMITS, goalShare: 0 }, ...(createWorker ? { createWorker } : {}) });
    t.after(() => service.dispose());
    const seen = [];
    const { spotId } = await service.spot(PRESET, () => {});
    for (const iterations of [5, 24]) {
      const progress = await ended(service, spotId, { iterations });
      assert.deepEqual([progress.state, progress.iteration], ['done', iterations]);
      const { solveId, revision } = progress;
      seen.push(progress);
      for (const at of [[], [0], [0, 0], [0, 0, '2s'], [1, 1]]) seen.push(await service.node({ solveId, path: at, revision }, () => {}));
      for (let k = 0; k < 6; k += 1) {
        const { question } = await service.deal({ solveId, revision }, () => {});
        seen.push(question, await service.answer({ questionId: question.questionId, action: k % question.node.actions.length }, () => {}));
      }
    }
    sides.push({ seen: seen.map(comparable), record: fs.readFileSync(path.join(storeDir, '.training', TRAINER_FILE), 'utf8') });
  }
  assert.deepEqual(sides[0], sides[1]);
  assert.equal(JSON.parse(sides[0].record).rows.length, 12, 'every answer is on record');
});

test('in the service a solve that cannot start leaves none, and one that fails gives nothing out any more: as before, in every code', async (t) => {
  holdLoop(t);
  const outcomes = [];
  for (const makeSolve of [createLabSolve, cfrSolve]) {
    const workers = [];
    let start = 'refused';
    let calls = 0;
    const failing = (spec) => {
      if (start === 'refused') return makeSolve === createLabSolve
        ? createLabSolve(spec, { solverOver: (parts) => { const solver = createSolver(parts); parts.tree.decisions[0].sum = new Float32Array(1); return solver; } })
        : (() => { throw new Error('a tree that could not be built'); })();
      const made = makeSolve(spec);
      const { kernel } = made;
      return { ...made, kernel: { get iteration() { return kernel.iteration; }, iterate() { calls += 1; if (calls === 9) throw new RangeError('Array buffer allocation failed'); return kernel.iterate(); } } };
    };
    const service = createLabService({ storeDir: createOwnedTempDir('lab-kernel'), dealSeed: () => 7, limits: { ...LAB_LIMITS, goalShare: 0 },
      createWorker: () => { const worker = workerHere({ makeSolve: failing }); workers.push(worker); return worker; } });
    t.after(() => service.dispose());
    const got = [];
    const note = async (promise) => { got.push(await codeFrom(promise)); };
    const { spotId } = await service.spot({ ...PRESET, street: 'river', turnLine: 'xx', board: RIVER }, () => {});
    await note(service.solve({ spotId, iterations: 5 }));
    got.push(workers.map((worker) => worker.ended === true));
    start = 'taken';
    const first = await ended(service, spotId, { iterations: 5 });
    const { question } = await service.deal({ solveId: first.solveId }, () => {});
    const other = await service.deal({ solveId: first.solveId }, () => {});
    await service.answer({ questionId: question.questionId, action: 0 }, () => {});
    // Four more iterations, and the fourth fails.
    const failed = await ended(service, spotId, { iterations: 40 });
    got.push(comparable(failed));
    let sent = 0;
    const send = () => { sent += 1; };
    await note(service.node({ solveId: first.solveId, path: [] }, send));
    await note(service.node({ solveId: first.solveId, path: [], revision: 5 }, send));
    await note(service.deal({ solveId: first.solveId }, send));
    await note(service.answer({ questionId: question.questionId, action: 0 }, send));
    await note(service.answer({ questionId: other.question.questionId, action: 0 }, send));
    got.push(sent);
    const again = await ended(service, spotId, { iterations: 5 });
    got.push(again.solveId !== first.solveId, workers.length, workers.map((worker) => worker.ended === true), comparable(again));
    await note(service.node({ solveId: again.solveId, path: [] }, send));
    got.push(sent);
    outcomes.push(got);
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
  const [refused, gone, failed, ...rest] = outcomes[0];
  assert.deepEqual([refused, gone, failed.state, failed.iteration, failed.measuredAt], ['LAB_FAILED', [true], 'failed', 8, 5]);
  assert.deepEqual(rest.slice(0, 6), ['LAB_FAILED', 'LAB_FAILED', 'LAB_FAILED', 'LAB_NOT_FOUND', 'LAB_NOT_FOUND', 0]);
  assert.deepEqual(rest.slice(6, 9), [true, 3, [true, true, false]], 'the same spot is solved anew, by another worker');
  assert.deepEqual(rest.slice(10), [null, 1]);
});
