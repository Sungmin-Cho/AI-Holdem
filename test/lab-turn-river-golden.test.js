// The solver lab's turn and river answers do not change while the flop is added (#445 PR-B): the lab service, with its
// real solver child, is asked a fixed program (presets, preset spots and their ranges, an edited spot, solves, continued
// solves and replaced solves, nodes with and without a hand or a class, a grade, dealt questions and an answer, a stop,
// the trainer trends) and what it answers, what it writes, and the messages its child sends its solver threads (their
// kinds and keys, in order) are compared with what main answered to the same program.
//
// The expected digests (test/fixtures/lab-turn-river-golden.json) were made by this file on main's code (1a14f51), not on
// the code under test: from a `git archive` of that commit with this file and its fixture folder copied in, run
//   LAB_GOLDEN_RECORD=1 node --test test/lab-turn-river-golden.test.js
// which writes the fixture there. Nothing here depends on the machine: the thread count, the deal seed and the clock of
// the trainer record are fixed, and what may differ by design (the time a solve took, the ids drawn at random, the
// times and dates written in files) is left out as the differential test leaves it out
// (test/lab-solver-differential.test.js).
//
// A change that makes the lab ask its solver threads anything new on a turn or river spot (a query of PR-B's, a key
// more in a message), or answer anything differently, fails here. The second test runs the same program with the child's
// job in this process and a kernel that tells which of its methods were read: a query that never leaves the coordinator
// (no thread message) is caught there. The third runs it on the real child again, with the kernel's query primitives
// (the parts' and the split order's, wherever they are called from: the child's main thread and each of its solver
// threads, which get no module hook of the main thread's and so are given one of their own) made to throw by a module
// hook: one called and thrown away still shows. Each test counts the solver threads the child starts: the service is
// given two. The `presets` step compares the solver's own keys only (SOLVER_PRESET_KEYS): other tabs add fields there on
// purpose, and what the solver gains on purpose (the flop's choices, the flop in `streets`) is named in PRESETS_ADDED.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { presetOptions } from '../training/solver/presets.js';
import { createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// The lab keeps nothing in the event loop: the test holds it while it waits.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const FIXTURE = new URL('./fixtures/lab-turn-river-golden.json', import.meta.url);
const RECORD = process.env.LAB_GOLDEN_RECORD === '1';
const CHILD = new URL('../tools/lab-solver-child.js', import.meta.url);
// What of the presets answer is compared (#480 item 15): the solver's own keys, by rule. They are what
// `presetOptions()` returns (a solver preset added there is compared too) and the few keys the service adds
// to it for the solver tabs. Any other top-level key belongs to another tab (the push/fold tabs' `pushFold`, the
// large-field ICM tab's `fieldIcm`: no solve reads them) and is left out, so a new tab needs no edit here.
// Of the solver's keys and lists, PRESETS_ADDED names what was added on purpose since the answer was recorded:
// nothing else of them may change. It is the flop's (#445 PR-B2): its trees, its depths, the trees of one's own,
// and the limits of a flop solve (which are this machine's too: its memory and its threads). `streetDepths` and
// `positions` are a tournament spot's (#445 PR-C): the turn's and river's starting stacks, and the seats an ICM spot
// lists its stacks by.
const PRESETS_ADDED = Object.freeze({
  fields: ['streetTrees', 'flopTrees', 'flopDepths', 'custom', 'streetDepths', 'positions'],
  limits: ['streets', 'memory', 'threads', 'flopShape', 'queueMs'],
  streets: ['flop'],
});
const SOLVER_PRESET_KEYS = Object.freeze([...Object.keys(presetOptions()), 'boardCards', 'edit', 'trainerLog', 'limits', 'replay']
  .filter((key) => !PRESETS_ADDED.fields.includes(key)));
// The kernel's query operations (training/solver/kernel-split.js): never read on a turn or river spot.
const QUERIES = new Set(['strategies', 'valuesBelow']);

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'standard' };
const TURN = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'bet33-call', board: ['Qs', '8d', '3c', '7h'], tree: 'light' };
const TURN_STANDARD = { ...TURN, flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'standard' };
const PROGRAM = [
  { name: 'river', spot: RIVER, first: 60, more: 100, paths: [[], [0], [1], [0, 1], [1, 0]] },
  { name: 'turn', spot: TURN, first: 40, more: 60, paths: [[], [0], [1], [0, 0], [0, 0, '2c'], [0, 0, '2c', 0]] },
  { name: 'turn standard', spot: TURN_STANDARD, first: 20, more: 30, paths: [[], [0], [1, 0], [0, 0, 'Jh']] },
];

// A time or a date as it is written (ISO, or the local day a record is filed under).
const TIMES = /^\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\d|$)/;
const IDS = new Set(['solveId', 'spotId', 'questionId']);
/** A value as it is compared: ids by the order they first came in, times and the time a solve took left out. */
function plain(value, ids) {
  if (Array.isArray(value)) return value.map((item) => plain(item, ids));
  if (typeof value === 'string') return TIMES.test(value) ? 'time' : value;
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'elapsedMs') continue;
    if (IDS.has(key) && typeof item === 'string') {
      if (!ids.has(item)) ids.set(item, `${key}#${ids.size + 1}`);
      out[key] = ids.get(item);
    } else out[key] = plain(item, ids);
  }
  return out;
}
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const WORKER_ENTRY = new URL('../tools/solver-worker-thread.js', import.meta.url);
// The query primitives of the kernel (training/solver/kernel.js, a part's; kernel-split.js, the split order's), each
// as it starts in the source, for the module hook of the third test.
const PRIMITIVES = Object.freeze({
  '/training/solver/kernel.js': ['    averageAt(address) {', '    valuesFrom(address, pl, opp) {', '    topDownFrom(address, pl, opp, out) {', '    bottomUpFrom(address, pl, opp, sums) {'],
  '/training/solver/kernel-split.js': ['  function* strategySteps(found) {', '  function* valuesSteps({ holder, part, actions }, pl, opp) {'],
});
/**
 * The source of a function `changed(url, result, where)` that makes each primitive of a module the hook loads tell
 * `globalThis.labQueryRan` it ran and throw, and writes to `loads` each file it changed, with `where` (the thread: its
 * kind, process and thread id) and the number of primitives it found there.
 */
function primitiveChange(loads) {
  return `
    const PRIMITIVES = ${JSON.stringify(PRIMITIVES)};
    function changed(url, result, where) {
      const file = Object.keys(PRIMITIVES).find((end) => url.endsWith(end));
      if (!file) return result;
      let source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
      let found = 0;
      for (const start of PRIMITIVES[file]) {
        if (!source.includes(start)) continue;
        found += 1;
        source = source.replace(start, start + " globalThis.labQueryRan?.(" + JSON.stringify(start.trim()) + "); throw new Error('a query primitive ran');");
      }
      fs.appendFileSync(${JSON.stringify(loads)}, where + ' ' + file + ' ' + found + '\\n');
      return { ...result, source };
    }
  `;
}
/**
 * A module hook (module.register) of primitiveChange, which runs off the thread that registered it: that thread names
 * itself in the registration's data.
 */
function offThreadHook(loads) {
  return `
    import fs from 'node:fs';
    ${primitiveChange(loads)}
    let where = null;
    export function initialize(data) { where = data.where; }
    export async function load(url, context, nextLoad) { return changed(url, await nextLoad(url, context), where); }
  `;
}
// The code that registers it, named by the expression `where`: the source ends in a comment of that name, so that no two
// registrations share a module.
const register = (loads, where) => `module.register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(offThreadHook(loads))} + '\\n// ' + ${where}), { data: { where: ${where} } });`;
/**
 * The entry of a solver thread with the hook: it registers its own (in the thread with registerHooks where Node has it,
 * as module.register otherwise), notes in `entered` that it did, by its name, then loads the real entry.
 */
function throwingWorkerEntry(loads, ran, entered) {
  return `
    import fs from 'node:fs';
    import module from 'node:module';
    import { threadId, workerData } from 'node:worker_threads';
    const where = 'worker ' + process.pid + ':' + threadId;
    globalThis.labQueryRan = (name) => { fs.appendFileSync(${JSON.stringify(ran)}, where + ' ' + name + '\\n'); };
    ${primitiveChange(loads)}
    if (typeof module.registerHooks === 'function') module.registerHooks({ load: (url, context, nextLoad) => changed(url, nextLoad(url, context), where) });
    else ${register(loads, 'where')}
    fs.appendFileSync(${JSON.stringify(entered)}, where + ' ' + String(workerData?.role) + '\\n');
    await import(${JSON.stringify(WORKER_ENTRY.href)});
  `;
}

/**
 * A solver child that writes each message it sends a solver thread to `log` as its kind and keys, a line each, and to
 * `threads` a line for each solver thread it starts (its process and how many of them it then has); with `hook`, the
 * query primitives throw in its main thread and in each solver thread.
 */
function recordingChild(folder, hook = false) {
  const log = path.join(folder, 'thread-messages.txt');
  const file = path.join(folder, 'recording-child.mjs');
  const ran = path.join(folder, 'primitives-ran.txt');
  const loads = path.join(folder, 'primitive-loads.txt');
  const threads = path.join(folder, 'solver-threads.txt');
  const entered = path.join(folder, 'worker-entries.txt');
  const entry = path.join(folder, 'solver-thread-entry.mjs');
  if (hook) fs.writeFileSync(entry, throwingWorkerEntry(loads, ran, entered));
  fs.writeFileSync(file, `
    setTimeout(() => process.kill(process.pid, 'SIGKILL'), 900_000).unref();
    process.argv.length = 2;
    const fs = await import('node:fs');
    const module = await import('node:module');
    ${hook ? `
    const where = 'main ' + process.pid + ':0';
    globalThis.labQueryRan = (name) => { fs.appendFileSync(${JSON.stringify(ran)}, where + ' ' + name + '\\n'); };
    ${register(loads, 'where')}` : ''}
    // The solver threads (tools/solver-workers.js), counted as they start and end; with the hook, started from an entry
    // that hooks them first.
    const threads = module.createRequire(import.meta.url)('node:worker_threads');
    const Original = threads.Worker;
    let alive = 0;
    threads.Worker = class extends Original {
      constructor(target, options) {
        const solver = String(target) === ${JSON.stringify(WORKER_ENTRY.href)};
        super(solver && ${JSON.stringify(hook)} ? new URL(${JSON.stringify(pathToFileURL(entry).href)}) : target, options);
        if (!solver) return;
        alive += 1;
        fs.appendFileSync(${JSON.stringify(threads)}, process.pid + ' ' + alive + '\\n');
        this.once('exit', () => { alive -= 1; });
      }
    };
    module.syncBuiltinESMExports();
    const { Worker } = await import('node:worker_threads');
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function post(message, transfer) {
      const keys = message && typeof message === 'object' ? Object.keys(message).join(',') : '';
      fs.appendFileSync(${JSON.stringify(log)}, String(message?.type) + ' ' + keys + '\\n');
      return postMessage.call(this, message, transfer);
    };
    const { serveLabSolver } = await import(${JSON.stringify(CHILD.href)});
    serveLabSolver();
  `);
  return { file: pathToFileURL(file), log, ran, loads, threads, entered };
}

/** The solver threads the children started: how many, and the most one child had at once. */
function solverThreads(file) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  return { started: lines.length, most: Math.max(0, ...lines.map((line) => Number(line.split(' ')[1]))) };
}

const CLOCK = Date.parse('2026-12-20T00:00:00Z');
function serviceOn(t, store, createWorker) {
  const service = createLabService({ storeDir: store, createWorker, threads: () => 2, memory: () => 8 * 2 ** 30, playing: () => false,
    dealSeed: () => 11, now: () => CLOCK, limits: { ...LAB_LIMITS, goalShare: 0 } });
  t.after(() => service.dispose());
  return service;
}

/** The program, step by step: each step's name and the digest of what it came to. */
async function runProgram(service, store) {
  const ids = new Map();
  const steps = [];
  /** One step: what it returned, or its code, and what it sent. */
  async function step(name, run) {
    const sent = [];
    let answer;
    try { answer = { returned: await run((payload) => sent.push(payload)) }; } catch (error) { answer = { code: error.code ?? String(error) }; }
    steps.push([name, digest(plain({ ...answer, sent }, ids))]);
    return answer.returned;
  }
  async function solved(name, request) {
    let progress = await step(`${name} solve`, () => service.solve(request));
    for (let k = 0; progress?.state === 'running'; k += 1) {
      assert.ok(k < 40_000, 'the solve finishes');
      await sleep(15);
      progress = service.status(progress.solveId);
    }
    steps.push([`${name} settled`, digest(plain(progress, ids))]);
    return progress;
  }
  const files = (name) => {
    for (const leaf of ['lab-trainer.json', 'grid-exposures.json', 'grid-exposure-log.json']) {
      const at = path.join(store, '.training', leaf);
      steps.push([`${name} ${leaf}`, fs.existsSync(at) ? digest(plain(JSON.parse(fs.readFileSync(at, 'utf8')), ids)) : 'none']);
    }
  };

  // The presets, less what was added on purpose.
  const presets = service.presets();
  for (const key of SOLVER_PRESET_KEYS) assert.ok(Object.hasOwn(presets, key), `the presets answer lost ${key}`);
  const kept = Object.fromEntries(Object.entries(presets).filter(([key]) => SOLVER_PRESET_KEYS.includes(key)));
  kept.limits = Object.fromEntries(Object.entries(presets.limits).filter(([key]) => !PRESETS_ADDED.limits.includes(key)));
  if (Array.isArray(kept.streets)) kept.streets = kept.streets.filter((street) => !PRESETS_ADDED.streets.includes(street));
  steps.push(['presets', digest(plain(kept, ids))]);

  // Each spot's solve takes the place of the one before it (named in `replace`, as the page names its own).
  let live = null;
  for (const { name, spot, first, more, paths } of PROGRAM) {
    const made = await step(`${name} spot`, (send) => service.spot(spot, send));
    await step(`${name} ranges`, (send) => service.spotRanges({ spotId: made.spotId }, send));
    const done = await solved(name, { spotId: made.spotId, iterations: first, replace: live });
    const solveId = done.solveId;
    live = solveId;
    for (const at of paths) await step(`${name} node ${JSON.stringify(at)}`, (send) => service.node({ solveId, path: at }, send));
    await step(`${name} node hand`, (send) => service.node({ solveId, path: [], side: 0, hand: ['Ah', 'Kh'] }, send));
    await step(`${name} node outside hand`, (send) => service.node({ solveId, path: [0], side: 1, hand: ['2d', '2h'] }, send));
    await step(`${name} node class`, (send) => service.node({ solveId, path: [], detail: 'AKs' }, send));
    await step(`${name} grade`, (send) => service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Kh'], action: 0 }, send));
    const dealt = await step(`${name} deal`, (send) => service.deal({ solveId }, send));
    if (dealt?.question?.questionId) await step(`${name} answer`, (send) => service.answer({ questionId: dealt.question.questionId, action: 0 }, send));
    await step(`${name} deal side 1`, (send) => service.deal({ solveId, side: 1 }, send));
    await solved(`${name} more`, { spotId: made.spotId, iterations: more });
    await step(`${name} node after more`, (send) => service.node({ solveId, path: [] }, send));
    await step(`${name} stop`, () => service.stop(solveId));
    files(name);
  }
  // An edited spot, in place of the last solve.
  const river = await step('edit base', (send) => service.spot(RIVER, send));
  const edited = await step('edit', (send) => service.editSpot({ spotId: river.spotId, ranges: [{ AA: 1, KK: 1, AKs: 1, '72o': 1, T9s: 0.5 }, river.spec.ranges[1]] }, send));
  const done = await solved('edited', { spotId: edited.spotId, iterations: 20, replace: live });
  await step('edited node', (send) => service.node({ solveId: done.solveId, path: [] }, send));
  await step('edited deal', (send) => service.deal({ solveId: done.solveId }, send));
  await step('trainer history', (send) => service.trainerHistory({ period: 'all' }, send));
  files('end');
  return steps;
}

const expected = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
function sameSteps(observed, wanted) {
  assert.deepEqual(observed.map(([name]) => name), wanted.map(([name]) => name), 'the same program');
  for (let k = 0; k < wanted.length; k += 1) assert.equal(observed[k][1], wanted[k][1], `step ${wanted[k][0]}`);
}

test('the lab answers a fixed turn and river program as main did, and sends its solver threads the same messages', { timeout: 900_000 }, async (t) => {
  const store = createOwnedTempDir('lab-turn-river-golden');
  const { file, log, threads } = recordingChild(store);
  const service = serviceOn(t, store, () => startLabSolver({ file }));
  const steps = await runProgram(service, store);
  const messages = fs.readFileSync(log, 'utf8');
  const started = solverThreads(threads);
  // The two threads the service was given, and no more at once.
  assert.equal(started.most, 2, 'two solver threads');
  const observed = { steps, threadMessages: { count: messages.split('\n').filter(Boolean).length, sha256: digest(messages) }, solverThreads: started };
  if (RECORD) {
    fs.mkdirSync(new URL('.', FIXTURE), { recursive: true });
    fs.writeFileSync(FIXTURE, `${JSON.stringify({ recordedFrom: '1a14f51', node: process.version, ...observed }, null, 1)}\n`);
    return;
  }
  const wanted = expected();
  sameSteps(observed.steps, wanted.steps);
  assert.deepEqual(observed.threadMessages, wanted.threadMessages, 'the messages to the solver threads');
  assert.deepEqual(observed.solverThreads, wanted.solverThreads, 'the solver threads started');
});

test('the child\'s job reads none of the kernel\'s query operations on a turn or river spot, and answers the program as main did', { skip: RECORD, timeout: 900_000 }, async (t) => {
  const store = createOwnedTempDir('lab-turn-river-golden-job');
  const read = [];
  const kernels = [];
  t.after(async () => { for (const kernel of kernels) await kernel.close(); });
  // The job's kernel, as createLabSolve makes it, telling each query operation read of it (called or not).
  const makeSolve = async (spec, resources) => {
    const made = await createLabSolve(spec, resources);
    kernels.push(made.kernel);
    const kernel = new Proxy(made.kernel, { get(target, key) {
      if (QUERIES.has(key)) read.push(key);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    return { ...made, kernel };
  };
  // A child for each solve, in this process: the service's messages go to its job, whose posts come back as the
  // child's would; ending it closes the kernel it made.
  const createWorker = () => {
    const worker = new EventEmitter();
    const job = createLabJob({ makeSolve, post: (message) => { queueMicrotask(() => worker.emit('message', structuredClone(message))); } });
    const own = kernels.length;
    worker.postMessage = (message) => { job.handle(structuredClone(message)); };
    worker.terminate = async () => {
      for (const kernel of kernels.slice(own)) await kernel.close();
      queueMicrotask(() => worker.emit('exit', 0));
    };
    worker.unref = () => {};
    return worker;
  };
  const service = serviceOn(t, store, createWorker);
  const steps = await runProgram(service, store);
  assert.deepEqual(read, [], 'no query operation was read');
  sameSteps(steps, expected().steps);
});

test('with the kernel\'s query primitives made to throw, the real child answers the program as main did', { skip: RECORD, timeout: 900_000 }, async (t) => {
  const store = createOwnedTempDir('lab-turn-river-golden-primitives');
  const { file, ran, loads, threads, entered } = recordingChild(store, true);
  const service = serviceOn(t, store, () => startLabSolver({ file }));
  const steps = await runProgram(service, store);
  // The hook was in, thread by thread: in each child's main thread and in each solver thread it started (as many as in
  // the first test), each file was loaded through it once, with all its primitives replaced.
  const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split(' '));
  const loaded = lines(loads);
  const started = solverThreads(threads);
  assert.deepEqual(started, expected().solverThreads, 'the solver threads the first test starts');
  const workers = lines(entered).map(([kind, id]) => `${kind} ${id}`);
  assert.equal(workers.length, started.started, 'every solver thread was hooked');
  assert.equal(new Set(workers).size, workers.length, 'each a thread of its own');
  const mains = [...new Set(loaded.filter(([kind]) => kind === 'main').map(([kind, id]) => `${kind} ${id}`))];
  const processOf = (thread) => thread.split(' ')[1].split(':')[0];
  assert.deepEqual([...new Set(workers.map(processOf))].filter((pid) => !mains.some((main) => processOf(main) === pid)), [], 'each child\'s main thread was hooked');
  for (const thread of [...mains, ...workers]) {
    for (const [name, starts] of Object.entries(PRIMITIVES)) {
      const mine = loaded.filter(([kind, id, file]) => `${kind} ${id}` === thread && file === name);
      assert.deepEqual(mine.map(([, , , found]) => Number(found)), [starts.length], `${thread}: ${name} was loaded through the hook once, every primitive replaced`);
    }
  }
  assert.equal(loaded.length, (mains.length + workers.length) * Object.keys(PRIMITIVES).length, 'and nothing else');
  assert.equal(fs.existsSync(ran), false, 'no query primitive ran');
  sameSteps(steps, expected().steps);
  // (The messages to the solver threads are the first test's: the hook's own thread takes messages here too.)
});
