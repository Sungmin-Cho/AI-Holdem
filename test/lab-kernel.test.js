// The solver lab's job (tools/lab-solver-job.js) on the solver kernel's worker threads: every answer is, to the byte, the
// answer of the loop that iterated cfr.js itself (test/helpers/lab-cfr-worker.mjs), however many threads solve, and
// wherever the solve was stopped, raised or slowed down on the way.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { TRAINER_FILE } from '../tools/lab-trainer-log.js';
import { CHILD_BYTES, createLabJob, createLabSolve, workersWithin } from '../tools/lab-solver-job.js';
import { WORKER_LIMITS, createWorkerSolver } from '../tools/solver-workers.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { TREE_PRESETS, presetSpot } from '../training/solver/presets.js';
import { SPOT_LIMITS, normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { cardStr } from '../shared/poker-eval.js';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { cfrSolve, createCfrWorker } from './helpers/lab-cfr-worker.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { RIVER, TURN, chartOf, presetSpec, spec as spotOf } from './helpers/solver-kernel-fixtures.mjs';

const preset = (street, tree) => normalizeSpec(presetSpec(street, tree));
const presetOf = (fields) => normalizeSpec(presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: TURN, ...fields }, chartOf).spec);
const SMALL = { AA: 1, KK: 0.5, QJs: 1, T9s: 0.75, '87s': 1, A5s: 0.25 };
const OTHER = { AKs: 1, QQ: 1, JTs: 0.5, '98s': 1, KQo: 0.3 };
const small = (fields) => normalizeSpec(spotOf({ street: 'river', board: RIVER, pot: 10, stack: 20, ranges: [SMALL, OTHER],
  tree: { bet: [0.5], raise: [0.6], maxRaises: 1 }, ...fields }));

// The old loop sent `code: undefined` with the end of a solve that did not fail; nobody reads it there.
const spoken = ({ code, ...told }) => (code === undefined ? told : { ...told, code });
/**
 * A job driven by messages, in this thread: ask() resolves with the reply, settled() with the event that ends a run.
 * `create` makes it: the job, or the old loop (before).
 */
function drive({ create = createLabJob, ...options } = {}) {
  const posted = [];
  const events = [];
  const log = [];
  // The number of threads notices each answer says were heard, by its id, taken off the answer: the old loop's answers
  // did not say it, and it never reaches the service's callers (#445 r2; progress events keep theirs, as d10 has it).
  const heard = {};
  let wakes = [];
  const arrived = () => { const waiting = wakes; wakes = []; for (const wake of waiting) wake(); };
  const job = create({ now: () => 0, ...options, post: (said) => {
    let message = said;
    if (!message.event && Object.hasOwn(message, 'notices')) { const { notices, ...answer } = message; heard[answer.id] = notices; message = answer; }
    (message.event ? events : posted).push(message); log.push(spoken(message)); arrived();
  } });
  let next = 0;
  let seen = 0;
  return {
    posted, events, log, heard,
    async ask(type, body = {}) {
      const id = (next += 1);
      job.handle({ id, type, ...body });
      for (;;) {
        const reply = posted.find((message) => message.id === id);
        if (reply) return reply;
        await new Promise((resolve) => { wakes.push(resolve); });
      }
    },
    tell(type, body) { job.handle({ type, ...body }); },
    async settled() {
      for (;;) {
        while (seen < events.length) {
          const told = spoken(events[seen]);
          seen += 1;
          if (told.event !== 'progress') return told;
        }
        await new Promise((resolve) => { wakes.push(resolve); });
      }
    },
  };
}
const before = { create: createCfrWorker };
async function solvedTo(spec, target, { resources = {}, ...options } = {}) {
  const lab = drive(options);
  const reply = await lab.ask('start', { spec, target, goal: 0, deadlineMs: 1e9, ...resources });
  assert.equal(reply.ok, true, reply.code);
  const done = await lab.settled();
  return { lab, reply, done };
}
// The worker threads of the solves a test made, ended when it is over: a job has no end of its own (its process has).
const kernels = new Set();
const made = async (spec, options) => { const solve = await createLabSolve(spec, options); kernels.add(solve.kernel); return solve; };
afterEach(async () => { for (const kernel of kernels) { kernels.delete(kernel); await kernel.close(); } });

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
async function answers(lab, spec, tree, hands, revision) {
  const out = [];
  const asked = [];
  const ask = (type, body) => asked.push([type, body]);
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
  for (const [type, body] of asked) out.push(JSON.stringify([type, body, { ...await lab.ask(type, { ...body, revision }), id: 0 }]));
  return out;
}

// [label, spec, the targets the answers are compared at, the workers and how many of them compute at once]
const SPOTS = [
  ['river light', preset('river', 'light')],
  ['river standard', preset('river', 'standard'), [1, 20, 41], [4, 4]],
  ['river big', preset('river', 'big')],
  ['turn light', preset('turn', 'light'), [1, 20, 41], [1, 1]],
  ['turn light, on several threads', preset('turn', 'light'), [1, 20, 41], [4, 4]],
  ['turn standard, during a game', preset('turn', 'standard'), [1, 3], [5, 1]],
  ['turn big', preset('turn', 'big'), [1], [3, 3]],
  // All-ins on the turn: their runouts have no decisions, and no cells in the kernel's storage.
  ['turn standard after a bet on the flop', presetOf({ flopLine: 'bet33-call', tree: 'standard' }), [1, 2], [3, 3]],
  ['turn light in a three-bet pot', presetOf({ potType: '3bp', tree: 'light' }), [1, 20], [2, 2]],
  ['edited ranges, river', small({})],
  ['edited ranges, turn', small({ street: 'turn', board: TURN }), [1, 20, 41], [2, 2]],
];
for (const [label, spec, targets = [1, 20, 41], [workers, active] = [1, 1]] of SPOTS) {
  test(`the lab answers to the byte as the cfr.js loop did: ${label}`, async () => {
    const { tree, hands } = prepareSpot(spec);
    const now = await solvedTo(spec, 1, { makeSolve: made, resources: { workers, active } });
    const old = await solvedTo(spec, 1, before);
    assert.deepEqual(now.reply, old.reply);
    let kinds = null;
    for (const target of targets) {
      if (target > 1) {
        for (const { lab } of [now, old]) await lab.ask('more', { target, deadlineMs: 1e9 });
        assert.deepEqual(await now.lab.settled(), await old.lab.settled(), `the status at ${target}`);
      } else assert.deepEqual(now.done, old.done);
      const got = await answers(now.lab, spec, tree, hands, target);
      const want = await answers(old.lab, spec, tree, hands, target);
      assert.deepEqual(got, want, `the answers at ${target}`);
      kinds = new Set(got.map((text) => { const [type, , reply] = JSON.parse(text); return `${type} ${reply.ok}`; }));
    }
    for (const type of ['node', 'grade', 'deal']) assert.ok(kinds.has(`${type} true`), `${type} was answered`);
  });
}

test('the kernel makes every iteration reported; a solve asked for no more than it has does not run again', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const calls = { iterate: 0, exploitability: 0, settle: 0 };
  const makeSolve = async (given, options) => {
    const solve = await made(given, options);
    const { kernel } = solve;
    return { ...solve, settle() { calls.settle += 1; return solve.settle(); },
      kernel: { get iteration() { return kernel.iteration; }, iterate() { calls.iterate += 1; return kernel.iterate(); }, exploitability() { calls.exploitability += 1; return kernel.exploitability(); }, close: () => kernel.close() } };
  };
  const { lab, done } = await solvedTo(spec, 5, { makeSolve, resources: { workers: 2 } });
  assert.deepEqual([calls.iterate, done.status.iteration, done.status.revision], [5, 5, 5]);
  const { tree, hands } = prepareSpot(spec);
  assert.notEqual(hands[0].c1.length, hands[1].c1.length);
  assert.deepEqual([done.status.hands, done.status.decisions], [hands.map(({ c1 }) => c1.length), tree.decisions.length]);
  assert.equal((await lab.ask('more', { target: 5, deadlineMs: 1e9 })).result.status.running, false);
  for (const action of [0, 1]) assert.equal((await lab.ask('node', { path: [action] })).ok, true);
  assert.deepEqual([calls, lab.events.length], [{ iterate: 5, exploitability: 1, settle: 1 }, 1], 'a question measures and copies nothing');
  await lab.ask('more', { target: 12, deadlineMs: 1e9 });
  const more = await lab.settled();
  assert.deepEqual([calls, more.status.iteration], [{ iterate: 12, exploitability: 2, settle: 2 }, 12]);
});

test('a running solve names the iteration it has finished, and the one its gap was measured at', async () => {
  // The clock goes on 405 ms each time it is read, so every iteration ends in a progress event.
  const spec = small({});
  let time = 0;
  const lab = drive({ makeSolve: made, now: () => (time += 405) });
  await lab.ask('start', { spec, target: 22, goal: 0, deadlineMs: 1e9 });
  const done = await lab.settled();
  const named = ({ status }) => [status.iteration, status.revision, status.measuredAt, status.running];
  const progress = lab.events.filter(({ event }) => event === 'progress').map(named);
  assert.deepEqual(progress.slice(-5), [[18, 18, null, true], [19, 19, null, true], [20, 20, 20, true], [21, 21, 20, true], [22, 22, 22, true]]);
  assert.deepEqual(named(done), [22, 22, 22, false]);
});

test('a progress event and an answer say, beside their status or result, how many threads notices the child has heard, a solve or not', async () => {
  const spec = small({});
  let time = 0;
  const lab = drive({ makeSolve: made, now: () => (time += 405) });
  lab.tell('threads', { active: 1 });
  await lab.ask('start', { spec, target: 6, goal: 0, deadlineMs: 1e9 });
  lab.tell('threads', { active: 2 });
  lab.tell('threads', { active: 1 });
  await lab.settled();
  const said = lab.events.filter(({ event }) => event === 'progress').map(({ notices, status }) => [notices, Object.hasOwn(status, 'notices')]);
  assert.ok(said.length >= 3);
  // The one heard before the start counts from the first event on; the count never goes back.
  assert.ok(said.every(([notices], k) => notices >= 1 && (k === 0 || notices >= said[k - 1][0])), JSON.stringify(said));
  assert.deepEqual(said.at(-1), [3, false]);
  // An answer too, refused or not, and the notice before the request is heard by then.
  lab.tell('threads', { active: 2 });
  const status = await lab.ask('status');
  assert.deepEqual([status.ok, lab.heard[status.id], Object.hasOwn(status.result, 'notices')], [true, 4, false]);
  const refused = await lab.ask('no such request');
  assert.deepEqual([refused.ok, lab.heard[refused.id]], [false, 4]);
  // Every answer said it.
  assert.equal(Object.keys(lab.heard).length, lab.posted.length);
});

const codeOf = async (run) => { try { await run(); return null; } catch (error) { return error.code ?? String(error); } };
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

test('every spot the lab takes, the kernel takes; what the lab refuses is refused as before', async () => {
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
    const old = await codeOf(() => cfrSolve(spec));
    // Workers of this thread: what is taken is asked here, hundreds of times.
    const now = await codeOf(async () => { await (await createLabSolve(spec, { workers: 2, createWorker: fakeWorkers().createWorker })).kernel.close(); });
    assert.equal(now, old, JSON.stringify(spec));
    if (old === null) taken += 1; else refusals.add(old);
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
    for (const options of [{ makeSolve: made }, before]) {
      const lab = drive(options);
      const reply = await lab.ask('start', { spec, target: 7, goal: 0, deadlineMs: 1e9, workers: 2 });
      if (!reply.ok) { results.push([reply.code]); continue; }
      const { tree, hands } = prepareSpot(spec);
      results.push([reply, await lab.settled(), await answers(lab, spec, tree, hands, 7)]);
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

test('a solve that cannot start leaves none: the code says why, no event comes, and its threads are gone', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const limit = (() => { const spot = prepareKernelSpot(spec); const { total, storage } = estimateKernelBytes(spot, { threads: 1 }); return total + storage + CHILD_BYTES; })();
  const broken = fakeWorkers({ tamper: ({ worker, message }) => (worker.index === 1 ? { ...message, cells: 1, bytes: 8 } : message) });
  const cases = {
    'a worker that cannot be made': [{ createWorker: fakeWorkers({ throwAt: 1 }).createWorker }, 'SOLVER_WORKER_FAILED'],
    'a worker that holds something else': [{ createWorker: broken.createWorker }, 'SOLVER_INTERNAL'],
    // Past the admission: the solve failed, as main's did (r2, sol), not LAB_TOO_LARGE.
    'a thread that cannot make an array as it starts': [{ createWorker: fakeWorkers({ tamper: ({ worker, message }) => (worker.index === 1 && message.type === 'ready'
      ? { ...message, type: 'error', code: 'SOLVER_TOO_LARGE', message: 'injected' } : message) }).createWorker }, 'SOLVER_INTERNAL'],
    'more memory than there is for it, even on one thread': [{ maxBytes: limit - 1, createWorker: () => { throw new Error('none is to start'); } }, 'SOLVER_TOO_LARGE'],
  };
  for (const [label, [options, code]] of Object.entries(cases)) {
    const lab = drive({ makeSolve: (given, resources) => createLabSolve(given, { ...resources, ...options }) });
    const reply = await lab.ask('start', { spec, target: 3, goal: 0, deadlineMs: 1e9, workers: 3 });
    assert.deepEqual([reply.ok, reply.code, reply.result], [false, code, undefined], label);
    assert.equal((await lab.ask('status')).code, 'LAB_NOT_FOUND', `${label}: no solve`);
    assert.deepEqual(lab.events, [], label);
  }
  assert.ok(broken.created.length === 3 && broken.created.every((worker) => worker.exited));
  assert.equal((await solvedTo(spec, 1, { makeSolve: made, resources: { workers: 3, maxBytes: limit } })).done.status.iteration, 1, 'at the limit it starts');
});

test('a lab solve does not fail on a timer of its own while its threads compute: as main, whose solve computed in its own thread, the service decides when it took too long', async (t) => {
  // The service fails a run that has not ended by its deadline and grace (and ends the child): a timer here would fail
  // runs it still accepts, such as one whose first iteration ends past the deadline (main: done, stopped at it).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // One thread (a kernel without shards) and two (the pool's own requests to shards).
  for (const workers of [1, 2]) {
    const held = [];
    let holding = false;
    const fakes = fakeWorkers({ tamper: ({ worker, message }) => { if (!holding) return message; held.push({ worker, message }); return null; } });
    const solve = await createLabSolve(preset('turn', 'standard'), { workers, createWorker: fakes.createWorker });
    holding = true;
    const iterating = solve.kernel.iterate().then(() => 'done', (error) => error.code ?? String(error));
    while (!held.length) await new Promise((resolve) => setImmediate(resolve));
    // Ten times the round trip the worker pool gives other uses (tools/solver-workers.js).
    t.mock.timers.tick(10 * WORKER_LIMITS.roundTripMs);
    for (let turns = 0; turns < 20; turns += 1) await new Promise((resolve) => setImmediate(resolve));
    holding = false;
    for (const { worker, message } of held.splice(0)) worker.emit('message', message);
    assert.equal(await iterating, 'done', `${workers} thread(s)`);
    assert.equal(solve.kernel.iteration, 1, `${workers} thread(s)`);
    await solve.kernel.close();
  }
});

test('a solve takes the threads its memory allows, the copy that is read and the rest of its process included', async () => {
  const spot = prepareKernelSpot(preset('turn', 'standard'));
  const need = (threads) => { const { total, storage } = estimateKernelBytes(spot, { threads }); return total + storage + CHILD_BYTES; };
  assert.ok(need(1) < need(2) && need(2) < need(5));
  assert.equal(CHILD_BYTES, 134_217_728);
  for (const [maxBytes, threads] of [[Infinity, 5], [need(5), 5], [need(5) - 1, 4], [need(3), 3], [need(2) - 1, 1], [need(1), 1]]) {
    assert.equal(workersWithin(spot, { workers: 5, maxBytes }), threads, String(maxBytes));
  }
  assert.throws(() => workersWithin(spot, { workers: 5, maxBytes: need(1) - 1 }), { code: 'SOLVER_TOO_LARGE' });
  // The number it takes is the number of threads its kernel is made with.
  const madeWith = async (options) => {
    const fakes = fakeWorkers();
    const solve = await createLabSolve(preset('turn', 'standard'), { ...options, createWorker: fakes.createWorker });
    await solve.kernel.close();
    return fakes.created.length;
  };
  const kernelOf = async (threads) => {
    const fakes = fakeWorkers();
    const kernel = await createWorkerSolver({ kernelSpot: spot, threads, createWorker: fakes.createWorker });
    await kernel.close();
    return fakes.created.length;
  };
  assert.notEqual(await kernelOf(2), await kernelOf(5));
  assert.equal(await madeWith({ workers: 5, active: 5, maxBytes: need(2) }), await kernelOf(2));
  await assert.rejects(createLabSolve(preset('turn', 'standard'), { workers: 5, active: 5, maxBytes: need(1) - 1, createWorker: fakeWorkers().createWorker }), { code: 'SOLVER_TOO_LARGE' });
});

test('while a solve runs there is nothing of it to read: not for a question, nor in the tree', async () => {
  const spec = small({ street: 'turn', board: TURN });
  let solve = null;
  const pauses = [];
  const lab = drive({ makeSolve: async (...args) => (solve = await made(...args)), pause: () => new Promise((resolve) => pauses.push(resolve)) });
  const held = () => solve.tree.decisions.filter((node) => node.regret.length + node.sum.length > 0).length;
  const refused = async (label, laid = 0) => {
    assert.equal(held(), laid, label);
    for (const [type, body] of [['node', { path: [] }], ['grade', { path: [], side: 0, hand: ['Ah', 'Ac'], action: 0 }], ['deal', { seed: 1 }]]) assert.equal((await lab.ask(type, body)).code, 'LAB_NOT_READY', `${label}: ${type}`);
  };
  const steps = async (count) => { for (let k = 0; k < count; k += 1) { while (!pauses.length) await new Promise((resolve) => setImmediate(resolve)); pauses.shift()(); } };
  await lab.ask('start', { spec, target: 3, goal: 0, deadlineMs: 1e9, workers: 2 });
  await refused('before the first iteration');
  await steps(2);
  await refused('between two iterations');
  await steps(1);
  await lab.settled();
  assert.equal(held(), solve.tree.decisions.length);
  assert.equal((await lab.ask('node', { path: [] })).ok, true);
  // Going on, nothing is read; the copy stays laid until the storage moves (a run stopped before its first iteration
  // answers from it), and is let go before the first iteration.
  const iterate = solve.kernel.iterate.bind(solve.kernel);
  const before = [];
  solve.kernel.iterate = () => { before.push(held()); return iterate(); };
  await lab.ask('more', { target: 5, deadlineMs: 1e9 });
  await refused('once it goes on', solve.tree.decisions.length);
  await steps(1);
  while (!pauses.length) await new Promise((resolve) => setImmediate(resolve));
  await refused('in its first pause after an iteration');
  await steps(1);
  await lab.settled();
  assert.deepEqual(before, [0, 0], 'let go of before each iteration');
  assert.equal((await lab.ask('node', { path: [] })).ok, true);
});

// What a page or a game can ask in the middle of a solve: [type, body], or a list of them whose later ones are asked
// once the earlier one was answered.
const raised = (revision) => {
  const node = ['node', { path: [], revision }];
  return {
    'a stop and a question': [['stop'], node],
    'a question and a stop': [node, ['stop'], ['status']],
    'more': [['more', { target: 9, deadlineMs: 1e9 }], ['status'], node],
    'less': [['more', { target: 3, deadlineMs: 1e9 }], node],
    'more, then a stop': [['more', { target: 9, deadlineMs: 1e9 }], ['stop'], node],
    'a stop, then more': [['stop'], ['more', { target: 9, deadlineMs: 1e9 }], ['status']],
    'more once the stop was answered': [[['stop'], ['more', { target: 9, deadlineMs: 1e9 }], node]],
    'every kind of question': [node, ['grade', { path: [], side: 0, hand: ['Ah', 'Ac'], action: 0, revision }], ['deal', { seed: 5, revision }], ['node', { path: [], revision: 9 }]],
  };
};
test('whatever comes while the solve iterates, measures or copies is answered as by the loop that did nothing else: in the same order, the same', async () => {
  const spec = small({ street: 'turn', board: TURN });
  // Where the requests come in: [place, iteration]. The clock goes on `step` ms with an iteration: at 401 each is reported.
  const on = (at) => [['iterate', 2], ['iterate', at], ['exploitability', at], ['settle', at]];
  const runs = {
    target: { body: { target: 4, goal: 0, deadlineMs: 1e9 }, step: 401, places: on(4) },
    deadline: { body: { target: 40, goal: 0, deadlineMs: 4 }, step: 1, places: on(4) },
    goal: { body: { target: 4, goal: 1, deadlineMs: 1e9 }, step: 1, places: on(4) }, // of the pot: met at the first measurement
    'stopped before': { body: { target: 40, goal: 0, deadlineMs: 1e9 }, step: 401, stopAt: 3, places: [['exploitability', 3], ['settle', 3]] },
    'fails on the way': { body: { target: 4, goal: 0, deadlineMs: 1e9 }, step: 401, failAt: 2, places: [['iterate', 2]] },
    'fails at the last': { body: { target: 4, goal: 0, deadlineMs: 1e9 }, step: 1, failAt: 4, places: [['iterate', 2], ['iterate', 4]] },
  };
  // Everything said, in its order: a solve driven with `requests` raised once, in the middle of `place` at iteration `at`.
  async function transcript(create, { body, step, stopAt = null, failAt = null }, place, at, requests) {
    const old = create !== createLabJob;
    let time = 0;
    let asked = false;
    let lab = null;
    const ask = async (list) => { for (const [type, given] of list) await lab.ask(type, given); };
    // The old loop hears of nothing before it yields: what comes meanwhile is there when it pauses, or has ended.
    const send = (list) => { const go = () => { for (const item of list) void ask(Array.isArray(item[0]) ? item : [item]); }; if (old) setImmediate(go); else go(); };
    const raise = (here, iteration) => {
      if (here === 'iterate' && iteration === stopAt) send([['stop']]);
      if (asked || here !== place || iteration !== at) return;
      asked = true;
      send(requests);
    };
    const around = (solve) => {
      const { kernel, view = kernel } = solve;
      const gap = (from) => () => { raise('exploitability', kernel.iteration); if (old) raise('settle', kernel.iteration); return from.exploitability(); };
      const iterate = () => {
        time += step;
        raise('iterate', kernel.iteration + 1);
        if (kernel.iteration + 1 !== failAt) return kernel.iterate();
        if (old) throw new Error('injected');
        return new Promise((_, reject) => { setImmediate(() => reject(new Error('injected'))); });
      };
      return { ...solve, kernel: { get iteration() { return kernel.iteration; }, iterate, exploitability: gap(kernel), close: () => kernel.close?.() }, ...(solve.view ? { view: { ...view, exploitability: gap(view) } } : {}),
        ...(solve.settle ? { settle() { raise('settle', kernel.iteration); return solve.settle(); } } : {}) };
    };
    const makeSolve = old ? (given) => around(cfrSolve(given))
      : async (given, options) => around(await createLabSolve(given, { ...options, createWorker: fakeWorkers().createWorker }));
    lab = drive({ create, makeSolve, now: () => time });
    await lab.ask('start', { spec, ...body, workers: 2 });
    // Until the last status told is that of a solve standing still, and nothing more comes.
    for (let quiet = 0, said = 0, turns = 0; quiet < 40; quiet += 1, turns += 1) {
      assert.ok(turns < 100_000);
      await new Promise((resolve) => setImmediate(resolve));
      const last = lab.log.findLast((message) => message.status ?? message.result?.status);
      if (lab.log.length !== said || (last.status ?? last.result.status).running) { said = lab.log.length; quiet = 0; }
    }
    assert.ok(asked);
    const { result } = await lab.ask('status');
    // Left out, and only that: the number of threads notices heard, which the child's progress events say beside their
    // status and the old loop's did not (#445 d10; its answers say it too, and `drive` takes it off them, r2; none is
    // told here, so it is 0 throughout: the test below has it).
    const heard = ({ notices, ...message }) => { assert.ok(notices === undefined || notices === 0); return message; };
    assert.ok(Object.values(lab.heard).every((notices) => notices === 0));
    return [...lab.log.map(heard), await lab.ask('node', { path: [], revision: result.status.iteration })];
  }
  const seen = { compared: 0, progress: 0, failed: 0 };
  for (const [name, run] of Object.entries(runs)) for (const [place, at] of run.places) {
    for (const [label, requests] of Object.entries(raised(run.stopAt ?? 4))) {
      const want = await transcript(createCfrWorker, run, place, at, requests);
      const got = await transcript(createLabJob, run, place, at, requests);
      assert.deepEqual(got, want, `${name}: ${label}, in the middle of ${place} at ${at}`);
      seen.compared += 1;
      for (const event of ['progress', 'failed']) if (want.some((message) => message.event === event)) seen[event] += 1;
    }
  }
  assert.ok(seen.compared === 136 && seen.failed >= 16 && seen.progress >= 48, JSON.stringify(seen));
});

// A solve that stands still answers from its copy of the storage: a solver thread lost then changes nothing that is
// seen, and the next iteration (a request to go on) is what fails, as an iteration that threw did before. The process
// is not ended by it, and what the lost thread's solver held is let go.
test('a solver thread lost while the solve stands still changes nothing that is seen; the next iteration fails it', async () => {
  const spec = small({ street: 'turn', board: TURN });
  for (const how of ['exit', 'error']) {
    const fakes = fakeWorkers();
    let solve = null;
    const { lab, done } = await solvedTo(spec, 3, { makeSolve: async (given, options) => (solve = await createLabSolve(given, { ...options, createWorker: fakes.createWorker })), resources: { workers: 2 } });
    const asked = await lab.ask('node', { path: [] });
    assert.equal(asked.ok, true);
    if (how === 'exit') fakes.created[1].exit(1); else fakes.created[1].emit('error', new Error('injected'));
    for (let k = 0; k < 20; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(lab.events.length, 1, `${how}: nothing is told`);
    assert.ok(fakes.created.every((worker) => worker.exited), `${how}: the threads it had are let go`);
    for (const type of ['status', 'stop']) assert.deepEqual((await lab.ask(type)).result.status, done.status, `${how}: ${type} as it stood`);
    assert.deepEqual((await lab.ask('node', { path: [] })).result, asked.result, `${how}: answered from the copy`);
    assert.doesNotThrow(() => lab.tell('threads', { active: 1 }));
    const more = await lab.ask('more', { target: 9, deadlineMs: 1e9 });
    assert.equal(more.ok, true, `${how}: a request to go on is taken`);
    const failed = await lab.settled();
    assert.deepEqual([failed.event, failed.code, failed.status.stopped, failed.status.iteration], ['failed', 'SOLVER_INTERNAL', 'failed', 3], how);
    for (const type of ['node', 'deal', 'more']) assert.equal((await lab.ask(type, { path: [], target: 9, deadlineMs: 1e9 })).code, 'LAB_FAILED', `${how}: ${type}`);
    assert.ok(solve.tree.decisions.every((node) => node.regret.length === 0));
    assert.equal(lab.events.length, 2, `${how}: told once`);
  }
});

// A request to go on that is stopped before its first iteration ran nothing, as main's loop, which checked for the stop
// before it iterated: the solve is done, stopped, and answers from the same copy, even with a thread lost meanwhile.
test('a request to go on stopped before its first iteration changes nothing, a lost thread or not: done, stopped, the same answers', async () => {
  const spec = small({ street: 'turn', board: TURN });
  for (const lose of [false, true]) {
    const fakes = fakeWorkers();
    const { lab } = await solvedTo(spec, 3, { makeSolve: (given, options) => createLabSolve(given, { ...options, createWorker: fakes.createWorker }), resources: { workers: 2 } });
    const asked = await lab.ask('node', { path: [] });
    if (lose) {
      fakes.created[1].exit(1);
      for (let k = 0; k < 20; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
    }
    const going = lab.ask('more', { target: 9, deadlineMs: 1e9 });
    const stopping = lab.ask('stop');
    assert.deepEqual([(await going).ok, (await stopping).ok], [true, true], `lost ${lose}: both taken`);
    const settled = await lab.settled();
    assert.deepEqual([settled.event, settled.status.stopped, settled.status.iteration], ['done', 'stopped', 3], `lost ${lose}: stopped where it stood`);
    const again = await lab.ask('node', { path: [], revision: 3 });
    assert.deepEqual([again.ok, again.result?.node], [true, asked.result.node], `lost ${lose}: answered from the same copy`);
    if (lose) {
      assert.equal((await lab.ask('more', { target: 9, deadlineMs: 1e9 })).ok, true);
      const failed = await lab.settled();
      assert.deepEqual([failed.event, failed.status.iteration], ['failed', 3], 'the next request to go on fails at its first iteration');
    }
  }
});

// The same at the very start: a fresh solve stopped at its first pause ran nothing, and nothing is read at iteration 0
// (LAB_NOT_READY), so no copy is made: it is done, stopped at 0, as main's was, even with a thread lost once it stood
// ready; the request to go on that follows is what fails, at its first iteration.
test('a fresh solve stopped at its first pause ran nothing, a lost thread or not: done, stopped at 0, not ready, and no copy made', async () => {
  const spec = small({ street: 'turn', board: TURN });
  for (const lose of [false, true]) {
    const fakes = fakeWorkers();
    let solve = null;
    let go = null;
    let pauses = 0;
    const lab = drive({ makeSolve: async (given, options) => (solve = await createLabSolve(given, { ...options, createWorker: fakes.createWorker })),
      pause: () => { pauses += 1; return pauses === 1 ? new Promise((resolve) => { go = resolve; }) : new Promise((resolve) => { setImmediate(resolve); }); } });
    assert.equal((await lab.ask('start', { spec, target: 9, goal: 0, deadlineMs: 1e9, workers: 2 })).ok, true);
    for (let k = 0; k < 20 && !go; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(typeof go, 'function', 'at its first pause');
    if (lose) {
      fakes.created[1].exit(1);
      for (let k = 0; k < 20; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.equal((await lab.ask('stop')).ok, true);
    go();
    const settled = await lab.settled();
    assert.deepEqual([settled.event, settled.status.stopped, settled.status.iteration, settled.status.revision], ['done', 'stopped', 0, 0], `lost ${lose}`);
    assert.equal((await lab.ask('node', { path: [] })).code, 'LAB_NOT_READY', `lost ${lose}: nothing to read`);
    assert.ok(solve.tree.decisions.every((node) => node.regret.length === 0), `lost ${lose}: no copy laid`);
    assert.equal((await lab.ask('more', { target: 9, deadlineMs: 1e9 })).ok, true);
    const next = await lab.settled();
    assert.deepEqual([next.event, next.status.iteration], lose ? ['failed', 0] : ['done', 9], `lost ${lose}: the request to go on`);
  }
});

test('the number of threads that compute changes on the way, the numbers do not', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const { tree, hands } = prepareSpot(spec);
  let solve = null;
  const set = [];
  const makeSolve = async (given, options) => { solve = await made(given, options); const { setActive } = solve.kernel; solve.kernel.setActive = (count) => { set.push(count); setActive(count); };
    // Told in the middle of the fifth iteration: heard there, not at the pause behind it.
    const { iterate } = solve.kernel;
    solve.kernel.iterate = () => { const running = iterate(); if (solve.kernel.iteration === 4) { lab.tell('threads', { active: 2 }); assert.equal(set.at(-1), 2); } return running; };
    return solve; };
  const pauses = [];
  const lab = drive({ makeSolve, pause: () => new Promise((resolve) => pauses.push(resolve)) });
  await lab.ask('start', { spec, target: 9, goal: 0, deadlineMs: 1e9, workers: 3, active: 3 });
  for (let k = 0; k < 9; k += 1) {
    while (!pauses.length) await new Promise((resolve) => setImmediate(resolve));
    if (k === 2) lab.tell('threads', { active: 1 });
    if (k === 6) lab.tell('threads', { active: 3 });
    pauses.shift()();
  }
  const done = await lab.settled();
  assert.deepEqual([set, solve.kernel.threads], [[1, 2, 3], 3]);
  const straight = await solvedTo(spec, 9, before);
  assert.deepEqual(done.status, straight.done.status);
  assert.deepEqual(await answers(lab, spec, tree, hands, 9), await answers(straight.lab, spec, tree, hands, 9));
  assert.deepEqual(lab.posted.map(({ id }) => id).slice(0, 2), [1, 2], 'what it is told has no answer');
});

const cellsOf = (tree) => { const hash = createHash('sha256'); for (const node of tree.decisions) for (const a of [node.regret, node.sum]) hash.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); return hash.digest('hex'); };

test('questions do not write: the cells are the same after any number of them', async () => {
  const spec = small({ street: 'turn', board: TURN });
  let solve = null;
  const { lab } = await solvedTo(spec, 4, { makeSolve: async (...args) => (solve = await made(...args)) });
  const { tree, hands } = prepareSpot(spec);
  const cells = cellsOf(solve.tree);
  for (let k = 0; k < 3; k += 1) await answers(lab, spec, tree, hands, 4);
  assert.equal(cellsOf(solve.tree), cells);
  await lab.ask('more', { target: 5, deadlineMs: 1e9 });
  await lab.settled();
  assert.notEqual(cellsOf(solve.tree), cells, 'an iteration does');
});

test('a solve stopped between two iterations is the solve of that many, and goes on as if it had not been', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const pauses = [];
  let solve = null;
  const lab = drive({ makeSolve: async (...args) => (solve = await made(...args)), pause: () => new Promise((resolve) => pauses.push(resolve)) });
  const step = async () => { while (!pauses.length) await new Promise((resolve) => setImmediate(resolve)); pauses.shift()(); };
  const straight = async (target) => { let old = null; await solvedTo(spec, target, { ...before, makeSolve: (given) => (old = cfrSolve(given)) }); return cellsOf(old.tree); };
  await lab.ask('start', { spec, target: 30, goal: 0, deadlineMs: 1e9, workers: 2 });
  for (let k = 0; k < 7; k += 1) await step();
  while (!pauses.length) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await lab.ask('stop')).ok, true);
  await step();
  const stopped = await lab.settled();
  assert.deepEqual([stopped.status.iteration, stopped.status.measuredAt, stopped.status.stopped], [7, 7, 'stopped']);
  assert.equal(cellsOf(solve.tree), await straight(7));
  await lab.ask('more', { target: 12, deadlineMs: 1e9 });
  for (let k = 0; k < 5; k += 1) await step();
  assert.equal((await lab.settled()).status.iteration, 12);
  assert.equal(cellsOf(solve.tree), await straight(12));
});

test('a solve that failed lets go of what it was made of: its threads end, its tree goes, garbage is asked for; it answers from where it failed', async () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const spec = small({ street: 'turn', board: TURN });
  const fakes = fakeWorkers();
  let tree = null;
  let closed = 0;
  let collected = 0;
  let shut = false;
  let turned = false;
  let goneFirst = null;
  // Asked for in the same turn as the close settled, the garbage would include what the close's own promises still held.
  const collect = () => { collected += 1; goneFirst = shut && turned && fakes.created.every((worker) => worker.exited); };
  const { lab } = await solvedTo(spec, 3, { collect, resources: { workers: 2 }, makeSolve: async (given, options) => {
    const solve = await createLabSolve(given, { ...options, createWorker: fakes.createWorker });
    tree = new WeakRef(solve.tree);
    const { close } = solve.kernel;
    // Real threads end some time after they are told to: so do these.
    solve.kernel.close = () => {
      closed += 1;
      return new Promise((resolve) => { setImmediate(resolve); }).then(close).then(() => { shut = true; setImmediate(() => { turned = true; }); });
    };
    return solve;
  } });
  // A thread lost while it stands still fails the solve at its next iteration (a request to go on).
  fakes.created[1].exit(1);
  await lab.ask('more', { target: 9, deadlineMs: 1e9 });
  const failed = await lab.settled();
  assert.deepEqual([failed.event, failed.status.iteration, closed], ['failed', 3, 1]);
  for (let k = 0; k < 200 && collected === 0; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual([collected, goneFirst], [1, true], 'garbage is asked for once, a turn after the kernel has closed and its threads are gone');
  assert.ok(fakes.created.every((worker) => worker.exited), 'its threads are gone');
  for (const type of ['status', 'stop']) assert.deepEqual((await lab.ask(type)).result.status, failed.status, `${type}: the state at the failure`);
  for (const type of ['node', 'deal', 'more']) assert.equal((await lab.ask(type, { path: [], target: 9, deadlineMs: 1e9 })).code, 'LAB_FAILED', type);
  lab.tell('threads', { active: 1 });
  await new Promise((resolve) => { setImmediate(resolve); });
  gc();
  assert.equal(tree.deref(), undefined, 'nothing of its tree is held');
});

test('an error in an iteration, a measurement or the copy ends the solve: the count and the gap are those before it, and nothing is answered', async () => {
  const spec = small({ street: 'turn', board: TURN });
  const gaps = {};
  for (const target of [20, 22]) gaps[target] = (await solvedTo(spec, target, before)).done.status.exploitabilityBb;
  // What the third-last and later answers of a worker look like when it fails there: [the place, count, measured at].
  const cases = {
    'in the 22nd iteration': [{ type: 'eval', mode: 0, after: 43 }, 21, 20],
    'in the measurement at the end': [{ type: 'eval', mode: 1, after: 2 }, 22, 20],
    'in the copy': [{ type: 'copy', after: 0 }, 22, 22],
  };
  for (const [label, [place, iteration, measuredAt]] of Object.entries(cases)) {
    for (const thrown of [new Error('injected'), new RangeError('Array buffer allocation failed'), Object.assign(new Error('injected'), { code: 'LAB_STALE' })]) {
      let solve = null;
      let met = 0;
      const fakes = fakeWorkers();
      const createWorker = (role) => {
        const worker = fakes.createWorker(role);
        if (worker.index !== 1) return worker;
        const { handler } = worker;
        worker.handler = (message) => {
          if (message.type === place.type && message.mode === place.mode && (met += 1) > place.after) handler({ ...message, get seq() { return message.seq; }, get type() { throw thrown; } });
          else handler(message);
        };
        return worker;
      };
      const lab = drive({ makeSolve: async (given, options) => (solve = await createLabSolve(given, { ...options, createWorker })) });
      await lab.ask('start', { spec, target: 22, goal: 0, deadlineMs: 1e9, workers: 2 });
      const failed = await lab.settled();
      assert.deepEqual([failed.event, failed.code, failed.status.stopped, failed.status.running], ['failed', 'SOLVER_INTERNAL', 'failed', false], label);
      assert.deepEqual([failed.status.iteration, failed.status.revision, failed.status.measuredAt, failed.status.exploitabilityBb], [iteration, iteration, measuredAt, gaps[measuredAt]], label);
      assert.ok(solve.tree.decisions.every((node) => node.regret.length === 0 && node.sum.length === 0), `${label}: nothing is left to read`);
      for (const [type, body] of [['node', { path: [] }], ['node', { path: [], revision: iteration }], ['grade', { path: [], side: 0, hand: ['Ah', 'Ac'], action: 0 }], ['deal', { seed: 1 }], ['more', { target: 80, deadlineMs: 1e9 }]]) {
        const reply = await lab.ask(type, body);
        assert.deepEqual([reply.ok, reply.code, reply.result], [false, 'LAB_FAILED', undefined], `${label}: ${type}`);
      }
      assert.deepEqual((await lab.ask('status')).result.status, failed.status, 'measured no more');
      assert.ok(fakes.created.every((worker) => worker.exited), `${label}: the worker threads are gone`);
    }
  }
});

test('a solve out of time is measured where it stands, and goes on when asked', async () => {
  const spec = small({ street: 'turn', board: TURN });
  let time = 0;
  let solve = null;
  const lab = drive({ makeSolve: async (...args) => (solve = await made(...args)), now: () => time,
    pause: async () => { if (solve.kernel.iteration === 20) time = 1000; await new Promise((resolve) => setImmediate(resolve)); } });
  await lab.ask('start', { spec, target: 60, goal: 0, deadlineMs: 1000 });
  const ended = await lab.settled();
  assert.deepEqual([ended.event, ended.status.stopped, ended.status.iteration, ended.status.revision, ended.status.measuredAt], ['done', 'deadline', 21, 21, 21]);
  await lab.ask('more', { target: 25, deadlineMs: 1e9 });
  assert.equal((await lab.settled()).status.iteration, 25);
  let old = null;
  await solvedTo(spec, 25, { ...before, makeSolve: (given) => (old = cfrSolve(given)) });
  assert.equal(cellsOf(solve.tree), cellsOf(old.tree));
});

test('at the admission limit the lab counts what it counted, and one copy of the storage is what a stopped solve adds', async () => {
  // 984 hands a side on the standard turn tree: 8,064 bytes under the limit (a hand more is refused).
  const classes = [];
  for (let a = 0; a < 13; a += 1) for (let b = 0; b < 13; b += 1) classes.push(a === b ? RANKS[a] + RANKS[a] : a < b ? `${RANKS[a]}${RANKS[b]}s` : `${RANKS[b]}${RANKS[a]}o`);
  const without = (text) => Object.fromEntries(classes.filter((key) => !text.split(' ').includes(key)).map((key) => [key, 1]));
  const near = (text) => normalizeSpec(spotOf({ street: 'turn', board: TURN, pot: 5, stack: 97.5, ranges: [without(text), without(text)], tree: TREE_PRESETS.standard }));
  await assert.rejects(createLabSolve(near('AQo AJo QJo ATo QTo JTo A8o Q8o J8o T8o A6o AKo K9s')), { code: 'SOLVER_TOO_LARGE' });
  const spec = near('AQo AJo QJo ATo QTo JTo A8o Q8o J8o T8o A6o Q6o');
  let solve = null;
  const { lab } = await solvedTo(spec, 1, { makeSolve: async (...args) => (solve = await made(...args)), resources: { workers: 4 } });
  assert.deepEqual(solve.size, [984, 984]);
  assert.equal(solve.bytes, 201318528, 'what the lab counts is what it counted');
  const held = () => { const buffers = new Set(solve.tree.decisions.flatMap((node) => [node.regret.buffer, node.sum.buffer])); return [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0); };
  assert.equal(held(), solve.bytes - 48 * 2 * 984 * 8, 'the storage, once');
  const iterate = solve.kernel.iterate.bind(solve.kernel);
  const before = [];
  solve.kernel.iterate = () => { before.push(held()); return iterate(); };
  await lab.ask('more', { target: 2, deadlineMs: 1e9 });
  assert.equal(held(), solve.bytes - 48 * 2 * 984 * 8, 'the copy, still once, until the storage moves');
  assert.equal((await lab.settled()).status.iteration, 2);
  assert.deepEqual(before, [0], 'let go of before it iterates: the storage and a copy, never two');
  assert.equal(held(), solve.bytes - 48 * 2 * 984 * 8, 'the storage, once');
  // The largest spot the lab takes fits the memory of a small machine (2 GiB), on one thread.
  assert.ok(workersWithin(prepareKernelSpot(spec, { maxBytes: Infinity }), { workers: 1, maxBytes: 0.4 * 2 ** 31 }) === 1);
});

// ---- through the service ----------------------------------------------------------------------------------------

const PRESET = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: TURN, tree: 'light' };

/** The service keeps nothing in the event loop (its worker and timers are unref'd): a test that waits for it holds the loop. */
function holdLoop(t) {
  const timer = setInterval(() => {}, 1000);
  t.after(() => clearInterval(timer));
}
/**
 * The service ended after the test, the loop held until its end is seen: the hooks run in the order they were added, so
 * holdLoop's is done by then, and a child's end is nothing the loop waits for (on Node 20 and 22 the loop emptied while
 * the end was awaited, and the test was cancelled).
 */
function disposeAfter(t, service) {
  t.after(async () => {
    const timer = setInterval(() => {}, 1000);
    try { await service.dispose(); } finally { clearInterval(timer); }
  });
}

/** The service's end of a worker whose state machine runs in this thread (`create` makes it, `options` are its own). */
function workerHere({ create = createLabJob, ...options }) {
  const worker = new EventEmitter();
  const inner = create({ ...options, post: (message) => { const sent = structuredClone(message); setImmediate(() => { if (!worker.ended) worker.emit('message', sent); }); } });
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

test('through the service and its solver child, what leaves and what is recorded is what the cfr.js loop gave', async (t) => {
  holdLoop(t);
  const sides = [];
  for (const createWorker of [undefined, () => workerHere(before)]) {
    const storeDir = createOwnedTempDir('lab-kernel');
    let seed = 0;
    const service = createLabService({ storeDir, now: () => 1_800_000_000_000, dealSeed: () => (seed += 1), limits: { ...LAB_LIMITS, goalShare: 0 }, ...(createWorker ? { createWorker } : {}) });
    disposeAfter(t, service);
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

test('through the service and its solver child, a solve that does not fit its memory on one thread is refused, and one that fits is taken', async (t) => {
  holdLoop(t);
  // (Where the line is, thread by thread, is workersWithin's: above.)
  for (const [bytes, code] of [[CHILD_BYTES, 'LAB_TOO_LARGE'], [2 ** 34, null]]) {
    const service = createLabService({ storeDir: createOwnedTempDir('lab-kernel'), threads: () => 5, playing: () => false, memory: () => bytes });
    disposeAfter(t, service);
    const { spotId } = await service.spot(PRESET, () => {});
    assert.equal(await codeFrom(ended(service, spotId, { iterations: 2 })), code, String(bytes));
  }
});

test('in the service a solve that cannot start leaves none, and one that fails gives nothing out any more: as before, in every code', async (t) => {
  holdLoop(t);
  const outcomes = [];
  for (const old of [false, true]) {
    const workers = [];
    let start = 'refused';
    let calls = 0;
    const fails = () => { calls += 1; if (calls === 9) throw new RangeError('Array buffer allocation failed'); };
    const counted = (solve, iterate) => ({ ...solve, kernel: { ...solve.kernel, get iteration() { return solve.kernel.iteration; }, iterate } });
    const options = old ? { ...before, makeSolve(spec) {
      if (start === 'refused') throw new Error('a tree that could not be built');
      const solve = cfrSolve(spec);
      return counted(solve, () => { fails(); return solve.kernel.iterate(); });
    } } : { async makeSolve(spec, resources) {
      if (start === 'refused') return createLabSolve(spec, { ...resources, createWorker: fakeWorkers({ throwAt: 0 }).createWorker });
      const solve = await made(spec, resources);
      return counted(solve, async () => { fails(); return solve.kernel.iterate(); });
    } };
    const service = createLabService({ storeDir: createOwnedTempDir('lab-kernel'), dealSeed: () => 7, limits: { ...LAB_LIMITS, goalShare: 0 },
      createWorker: () => { const worker = workerHere(options); workers.push(worker); return worker; } });
    disposeAfter(t, service);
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
