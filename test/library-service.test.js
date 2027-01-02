// The precomputed library in the lab service and over HTTP (#577): its batch is the lowest guest of the place for a solve, what is said of
// it passes the gate, and a lab without one is the lab it was. The gate, the store and the library's files are the real ones; a solver
// child is one that is told what to do.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { labChart } from '../tools/drill-cli.js';
import { createDrillHandler, startDrillServer } from '../tools/drill-server.js';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { BATCH_LIMITS, startLibraryBatch } from '../tools/library-batch.js';
import { serviceLibrary } from '../tools/library-lab.js';
import { packItems } from '../tools/library-pack.js';
import { createLibraryStore } from '../tools/library-store.js';
import { createPushFoldLab } from '../tools/pushfold-lab-service.js';
import { solverMemory } from '../tools/solver-resources.js';
import { BUNDLES, CONFIGS, bundleItems, bundleOf } from '../training/solver/library/grid.js';
import { flopLines } from '../training/solver/library/item.js';
import { icmModel } from '../training/solver/icm-table.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { FOLD, SRP, pushed, scripted } from './helpers/lab-analysis-game.mjs';
import { SNG, lab as analysed, stub, thread } from './helpers/lab-analysis-service.mjs';
import { openRun } from './helpers/lab-flop-worker.mjs';
import { madeUpAnswers, madeUpItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { heldAdmissions } from './helpers/preflop-admissions.mjs';
import { writeCrafted } from './helpers/preflop-crafted.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'library-service-token';
const BUNDLE = 'icm-20';
const CONFIG = 'btn-bb-srp-20-light-icm';
const ITEMS = bundleItems(bundleOf(BUNDLE), labChart);
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ITEMS[0].spec.spot.board, tree: 'light', depth: 20 };
const PUSH_FOLD = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
const PREFLOP = { seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null };
const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };
const FGS = { stacks: [1000, 1000, 1000], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, depth: 1, samples: 100, seed: 1 };
const LOOK = 15; // how often the batch looks around here, ms

const stores = createOwnedTempDir('library-service');
const fresh = (name) => fs.mkdtempSync(path.join(stores, `${name}-`));
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what) { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(3); } throw new Error(`not in time: ${what}`); }
const errorOf = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error('nothing was refused'); };
const file = (store, name) => path.join(store, '.training', name);
const run = (store, open) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); if (open) fs.writeFileSync(file(store, 'drill-session.json'), JSON.stringify(openRun())); else fs.rmSync(file(store, 'drill-session.json')); };
const seen = (store) => JSON.parse(fs.readFileSync(file(store, 'grid-exposure-log.json'), 'utf8')).rows.map(({ spotKey }) => spotKey).sort();
const views = (store) => (fs.existsSync(file(store, 'grid-exposure-log.json')) ? JSON.parse(fs.readFileSync(file(store, 'grid-exposure-log.json'), 'utf8')).rows.length : 0);

/**
 * A solver child that takes its start and says no more until `finish()`. Then it answers as the child of a solve that ended does, for a
 * spot of the library with made-up numbers. `ending`: its end is seen once that is resolved.
 */
function child(log) {
  const worker = Object.assign(new EventEmitter(), { posted: [], ended: false, ending: Promise.resolve() });
  const say = (message) => { if (!worker.ended) worker.emit('message', structuredClone(message)); };
  let status = { iteration: 0, revision: 0, running: true };
  worker.postMessage = (message) => {
    worker.posted.push(structuredClone(message));
    log.push(`${worker.name} ${message.type}`);
    setImmediate(() => {
      if (message.type !== 'node') { say({ id: message.id, ok: true, result: { status } }); return; }
      const item = { spec: { spot: worker.posted[0].spec } };
      say({ id: message.id, ok: true, result: { ...madeUpAnswers(item)[flopLines(item.spec.spot).findIndex(({ path: line }) => line.join() === message.path.join())], status } });
    });
  };
  worker.finish = (more = {}) => {
    const { spec, target } = worker.posted[0];
    const kernel = prepareKernelSpot(spec, { maxBytes: Infinity });
    const prizes = spec.utility === undefined ? {} : { icm: { potValues: potValues(spec) } };
    status = { iteration: 120, revision: 120, target, running: false, stopped: 'goal', exploitabilityShare: 0.0028, measuredAt: 120, decisions: kernel.layout.decisionInstances, hands: kernel.hands.map((hand) => hand.c1.length), ...prizes, ...more };
    say({ event: 'done', status, notices: 0 });
  };
  worker.break = () => say({ event: 'failed', code: 'KERNEL_FAILED', status });
  worker.terminate = async () => { log.push(`${worker.name} told to go`); await worker.ending; worker.ended = true; log.push(`${worker.name} gone`); };
  worker.unref = () => {};
  return worker;
}
const potValues = (spec) => { const model = icmModel(spec); return [0, 1].map((p) => model.potValue(p, [0, 0])); };

/** A push/fold lab whose threads take their solve and say no more. */
function pushFoldLab(log) {
  const threads = [];
  const lab = createPushFoldLab({ statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
    const thread = Object.assign(new EventEmitter(), { unref() {}, ended: false, ending: Promise.resolve(),
      postMessage: ({ id }) => { setImmediate(() => thread.emit('message', { id, ok: true, result: { progress: { phase: 'running', iterations: 0, maxIterations: 500, converged: false, done: false } } })); },
      async terminate() { await thread.ending; thread.ended = true; log.push('thread gone'); setImmediate(() => thread.emit('exit', 1)); return 1; } });
    log.push('thread made');
    threads.push(thread);
    return thread;
  } });
  return { lab, threads };
}
/** A lab with a library of its own, and what happened to its children in order (`log`). */
function lab(t, { library = true, store = fresh('store'), start = (given) => startLibraryBatch({ ...given, limits: { ...BATCH_LIMITS, lookMs: LOOK } }), ...options } = {}) {
  const log = [];
  const made = [];
  const dir = path.join(fresh('cache'), 'library');
  const files = createLibraryStore({ dir });
  const at = { playing: false, same: true };
  const pushFold = pushFoldLab(log);
  // (A result that whoever runs this has solved would be given for a start of a test.)
  const service = createLabService({ storeDir: store, preflopCacheDir: fresh('results'), threads: () => 4, memory: () => 2 ** 40, playing: () => at.playing, pushFold: pushFold.lab,
    createWorker() { const worker = Object.assign(child(log), { name: `child ${made.length}` }); made.push(worker); log.push(`${worker.name} made`); return worker; },
    ...(library ? { library: { store: files, codeSame: () => at.same, start } } : {}), ...options });
  t.after(() => service.dispose().catch(() => {}));
  const status = async () => (await service.library(() => {})).run;
  const solving = (count) => until(() => made.length === count && made[count - 1].posted.length > 0, `child ${count - 1} solves`);
  const waiting = (why) => until(async () => (await status()).waiting === why, `the batch waits for ${why}`);
  return { store, service, at, log, made, files, dir, threads: pushFold.threads, status, solving, waiting, begin: () => service.libraryStart({ bundle: BUNDLE }, () => {}),
    fill: (count) => { for (const item of ITEMS.slice(0, count)) assert.ok(files.write(item.hash, madeUpItem(item))); } };
}
/** The same over HTTP. */
async function served(t, options = {}) {
  const it = lab(t, options);
  const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service, ...(options.library === false ? {} : { labLibrary: { store: it.files, codeSame: () => true } }) });
  t.after(() => handle.close());
  const ask = async (route, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, text: await response.text() };
  };
  return { ...it, handle, ask, json: async (...given) => { const { status, text } = await ask(...given); return { status, ...JSON.parse(text) }; } };
}

test('a bundle is solved in children of the lab, one after another, and what is there is not solved again', async (t) => {
  const { service, files, made, log, solving, status, fill, begin } = lab(t);
  fill(47);
  const { run: first } = await begin();
  assert.deepEqual([first.bundle, first.state, first.total], [BUNDLE, 'running', 49]);
  await solving(1);
  assert.deepEqual((({ type, spec, workers, goal }) => ({ type, spec, workers, goal }))(made[0].posted[0]), { type: 'start', spec: ITEMS[47].spec.spot, workers: 4, goal: 0.003 });
  assert.equal(service.libraryNeeded(), true);
  assert.deepEqual((({ state, done, failed, skipped }) => ({ state, done, failed, skipped }))(await status()), { state: 'running', done: 47, failed: 0, skipped: [] });
  made[0].finish();
  await solving(2);
  made[1].finish();
  const last = await until(async () => { const said = await status(); return said.state === 'done' ? said : null; }, 'the bundle is done');
  assert.deepEqual([last.done, last.code, last.leftMs, service.libraryNeeded()], [49, null, 0, false]);
  assert.deepEqual(log.filter((line) => /made|gone/.test(line)), ['child 0 made', 'child 0 gone', 'child 1 made', 'child 1 gone']);
  assert.ok(ITEMS.every(({ hash }) => files.read(hash) !== null));
});

test('whatever the user starts: the child of the batch goes first, and its item is solved from the beginning once the place is free', async (t) => {
  const starts = {
    river: async ({ service }) => { const { spotId } = await service.spot(RIVER, () => {}); return service.solve({ spotId, iterations: 5 }); },
    flop: async ({ service }) => { const { spotId } = await service.spot(FLOP, () => {}); return service.solve({ spotId }, () => {}); },
    pushfold: ({ service }) => service.pushfoldSolve({ ...PUSH_FOLD }, () => {}),
  };
  for (const [kind, start] of Object.entries(starts)) {
    const it = lab(t);
    await it.begin();
    await it.solving(1);
    await start(it);
    const others = kind === 'pushfold' ? 'thread made' : 'child 1 made';
    assert.ok(it.log.indexOf('child 0 gone') > 0 && it.log.indexOf('child 0 gone') < it.log.indexOf(others), `${kind}: ${it.log.join(', ')}`);
    await it.waiting('place');
    assert.deepEqual([(await it.status()).failed, it.service.libraryNeeded()], [0, false], `${kind}: that is no failure, and no use of the service`);
    const children = it.made.length;
    await sleep(LOOK * 4);
    assert.equal(it.made.length, children, `${kind}: none beside it`);
    if (kind === 'pushfold') continue;
    // The user's solve is let go of when nobody asks about it, and the batch goes on.
    const left = lab(t, { limits: { ...LAB_LIMITS, idleMs: 300 } });
    await left.begin();
    await left.solving(1);
    await start(left);
    await left.solving(3);
    assert.ok(left.log.indexOf('child 1 gone') > 0 && left.log.indexOf('child 1 gone') < left.log.indexOf('child 2 made'), `${kind}: ${left.log.join(', ')}`);
    assert.deepEqual(left.made[2].posted[0].spec, left.made[0].posted[0].spec);
  }
});

test('a solve asked for while the batch waits for the old children: its own is not ended, and the batch makes none', async (t) => {
  const { service, made, threads, begin, waiting, log } = lab(t);
  // A push/fold solve that is replaced, and whose thread takes its time to go.
  await service.pushfoldSolve({ ...PUSH_FOLD }, () => {});
  let gone;
  threads[0].ending = new Promise((resolve) => { gone = resolve; });
  const { solve: { solveId: replace } } = await errorOf(begin());
  const starting = service.libraryStart({ bundle: BUNDLE, replace }, () => {});
  await sleep(LOOK * 2);
  assert.equal(made.length, 0, 'the thread is still there');
  const mine = service.pushfoldSolve({ ...PUSH_FOLD }, () => {});
  gone();
  await starting;
  await mine;
  await waiting('place');
  assert.deepEqual([made.length, threads.length, threads[1].ended], [0, 2, false], log.join(', '));
});

test('a preflop solve that was stopped holds no place, but no child of the batch is made before its own has gone', async (t) => {
  const { service, made, log, begin, status, solving } = lab(t);
  const { solveId } = (await service.preflopSolve({ ...PREFLOP }, () => {})).preflop;
  await until(() => log.includes('child 0 preflopStart'), 'it is started');
  let gone;
  made[0].ending = new Promise((resolve) => { gone = resolve; });
  assert.equal(service.preflopStop(solveId).preflop.state, 'stopped');
  const starting = begin(); // (nothing is in the place: it is not told of an occupant)
  await sleep(LOOK * 4);
  assert.deepEqual([made.length, log.includes('child 0 gone')], [1, false]);
  gone();
  await starting;
  await solving(2);
  assert.ok(log.indexOf('child 0 gone') < log.indexOf('child 1 made'), log.join(', '));
  assert.equal((await status()).state, 'running');
});

test('as soon as what a preflop start is let have is reckoned the batch leaves the machine, and begins nothing until the start has its solve or is refused', async (t) => {
  const { held, makeAdmission } = heldAdmissions();
  let most = 2 ** 40;
  const { service, made, log, begin, solving, status, waiting } = lab(t, { makeAdmission, memory: () => most, pushFoldTablesDir: fresh('tables') });
  const reckoned = (count) => until(() => held.length === count, `start ${count} is being reckoned`);
  await begin();
  await solving(1);
  // One there are no tables for is refused before that, and nothing is told to go for it.
  assert.equal((await errorOf(service.preflopSolve({ ...PREFLOP, seats: 3, stacksBb: [15, 15, 15] }, () => {}))).code, 'PFLAB_TABLE_MISSING');
  await sleep(LOOK * 4);
  assert.deepEqual([held.length, log.includes('child 0 told to go'), (await status()).waiting], [0, false, null]);
  // One that turns out not to fit: the batch goes for it all the same, and begins the item again once it is refused.
  most = 1000;
  const refused = errorOf(service.preflopSolve({ ...PREFLOP }, () => {}));
  await reckoned(1);
  most = 2 ** 40;
  await until(() => log.includes('child 0 gone'), 'the child has gone');
  await waiting('place');
  await sleep(LOOK * 4);
  assert.equal(made.length, 1);
  held[0].finish();
  assert.equal((await refused).code, 'LAB_TOO_LARGE');
  await solving(2);
  assert.deepEqual([made[1].posted[0].spec, (await status()).state, (await status()).done], [ITEMS[0].spec.spot, 'running', 0]);
  // Another: no child is made before the start has its own.
  const starting = service.preflopSolve({ ...PREFLOP }, () => {});
  await reckoned(2);
  await until(() => log.includes('child 1 gone'), 'the child has gone');
  await sleep(LOOK * 4);
  assert.equal(made.length, 2);
  held[1].finish();
  const { preflop } = await starting;
  await until(() => log.includes('child 2 preflopStart'), 'it is started');
  await sleep(LOOK * 4);
  assert.deepEqual([made.length, (await status()).waiting], [3, 'place']);
  // It goes, and the batch goes on.
  service.preflopStop(preflop.solveId);
  await solving(4);
  assert.deepEqual(made[3].posted[0].spec, ITEMS[0].spec.spot);
});

test('a preflop start the batch left the machine for ends without a solve: the batch solves its item again, whichever way that was', async (t) => {
  const { held, makeAdmission } = heldAdmissions();
  const cache = fresh('results');
  const { store, service, made, log, begin, solving } = lab(t, { makeAdmission, preflopCacheDir: cache });
  const named = `flop-${'a'.repeat(24)}`;
  // While it is reckoned: a run opens, which its second look at the gate meets; or its result comes from the service of another store.
  const ways = [
    ['the gate', { replace: named }, () => { run(store, true); held.at(-1).finish(); }, (code) => { assert.equal(code, 'GRID_LOCKED'); run(store, false); }],
    ['there already', {}, () => { writeCrafted(cache, PREFLOP); held.at(-1).finish(); }, (code, answer) => assert.deepEqual([code, answer.preflop.state], [null, 'done'])],
  ];
  await begin();
  await solving(1);
  for (const [at, [name, more, over, told]] of ways.entries()) {
    const starting = service.preflopSolve({ ...PREFLOP, ...more }, () => {}).then((answer) => [null, answer], ({ code }) => [code]);
    await until(() => held.length === at + 1 && log.includes(`child ${at} gone`), `${name}: it is being reckoned, and the child has gone`);
    over();
    told(...await starting);
    await solving(at + 2);
    assert.deepEqual(made[at + 1].posted[0].spec, ITEMS[0].spec.spot, name);
  }
  // And for one whose result is there as it comes nothing goes.
  assert.equal((await service.preflopSolve({ ...PREFLOP }, () => {})).preflop.state, 'done');
  await sleep(LOOK * 4);
  assert.deepEqual([held.length, made.length, log.includes('child 2 told to go')], [2, 3, false]);
});

test('a batch started, stopped, or closed with the lab while a preflop start is being reckoned', async (t) => {
  // Started: it waits for its turn, and is told of the solve that has the place by then.
  const first = heldAdmissions();
  const one = lab(t, { makeAdmission: first.makeAdmission });
  const mine = one.service.preflopSolve({ ...PREFLOP }, () => {});
  await until(() => first.held.length === 1, 'it is being reckoned');
  let answered = false;
  const begun = errorOf(one.begin()).finally(() => { answered = true; });
  await sleep(LOOK * 4);
  assert.deepEqual([answered, one.made.length, await one.status()], [false, 0, null]);
  first.held[0].finish();
  const { preflop } = await mine;
  const { code, solve } = await begun;
  assert.deepEqual([code, solve], ['LAB_OCCUPIED', { solveId: preflop.solveId, kind: 'preflop' }]);
  // Stopped: at once, and its child is gone before the start has one.
  const second = heldAdmissions();
  const two = lab(t, { makeAdmission: second.makeAdmission });
  await two.begin();
  await two.solving(1);
  const next = two.service.preflopSolve({ ...PREFLOP }, () => {});
  await until(() => second.held.length === 1, 'it is being reckoned');
  assert.equal((await two.service.libraryStop(() => {})).run.state, 'stopped');
  assert.deepEqual([two.made[0].ended, two.made.length], [true, 1]);
  second.held[0].finish();
  await next;
  assert.equal(two.made.length, 2);
  // Closed: the thread and the child are both seen to end, the start is refused, and nothing is made after it.
  const third = heldAdmissions();
  const three = lab(t, { makeAdmission: third.makeAdmission });
  await three.begin();
  await three.solving(1);
  const last = errorOf(three.service.preflopSolve({ ...PREFLOP }, () => {}));
  await until(() => third.held.length === 1, 'it is being reckoned');
  await three.service.dispose();
  assert.deepEqual([third.held[0].asked, third.held[0].over, three.made[0].ended], [1, true, true]);
  assert.match((await last).code, /^LAB_/);
  await sleep(LOOK * 6);
  assert.deepEqual([three.made.length, three.service.libraryNeeded()], [1, false]);
});

test('an analysis has the place from its first solve to its last, and until its solver has gone when it is stopped', async (t) => {
  const hands = [(await scripted([SRP], { payouts: 'sng-50-30-20' }))[0]];
  /** An analysis beside a batch, and whose each child was, as it was started; one of the analysis is over after a while unless it is held. */
  async function both({ held = false } = {}) {
    const started = [];
    let place = null; // as the batch is given it
    const createWorker = () => {
      const free = place.free();
      const worker = stub({ hold: true });
      const { postMessage, terminate } = worker;
      worker.ending = Promise.resolve();
      worker.terminate = async () => { await terminate(); await worker.ending; };
      worker.postMessage = (message) => {
        postMessage(message);
        if (message.type !== 'start') return;
        const whose = isDeepStrictEqual(message.spec, ITEMS[0].spec.spot) ? 'batch' : 'analysis';
        started.push({ whose, worker, free });
        if (whose === 'analysis' && !held) setTimeout(worker.finish, LOOK * 2);
      };
      return worker;
    };
    const it = await analysed(t, { hands, terms: SNG, createWorker, library: { store: createLibraryStore({ dir: path.join(fresh('cache'), 'library') }), codeSame: () => true,
      start: (given) => { place = given.place; return startLibraryBatch({ ...given, limits: { ...BATCH_LIMITS, lookMs: LOOK } }); } } });
    const whose = () => started.map((one) => one.whose);
    await it.service.libraryStart({ bundle: BUNDLE }, () => {});
    await until(() => started.length === 1, 'the batch solves');
    return { ...it, started, whose };
  }
  const one = await both();
  assert.equal((await one.over(await one.start())).state, 'done');
  await until(() => one.started.at(-1).whose === 'batch', 'the batch goes on');
  assert.deepEqual(one.whose(), ['batch', ...Array(6).fill('analysis'), 'batch'], 'three decisions, each in chips and for the prizes');
  assert.deepEqual(one.started.map(({ free }) => free), [true, ...Array(6).fill(false), true], 'nor could it between two of them');
  assert.ok(one.started[0].worker.terminated > 0);

  const other = await both({ held: true });
  const run = await other.start();
  await until(() => other.started.length === 2, 'the analysis solves');
  let gone;
  other.started[1].worker.ending = new Promise((resolve) => { gone = resolve; });
  assert.equal((await other.service.analysisStop(run.id, () => {})).run.state, 'stopped');
  await sleep(LOOK * 4);
  assert.deepEqual(other.whose(), ['batch', 'analysis'], 'nobody has the place, and its solver was not seen to go');
  gone();
  await until(() => other.started.length === 3, 'the batch goes on');
  assert.equal(other.whose()[2], 'batch');

  // A batch that is started meanwhile is told that it is an analysis: the page asks otherwise whether that may be closed.
  const third = await both({ held: true });
  const its = await third.start();
  await until(() => third.started.length === 2, 'the analysis solves');
  await third.service.libraryStop(() => {});
  const { code, solve } = await errorOf(third.service.libraryStart({ bundle: BUNDLE }, () => {}));
  assert.deepEqual([code, solve], ['LAB_OCCUPIED', { solveId: its.id, kind: 'analysis' }]);
});

test('the thread of an analysis\' push/fold solve is seen to go before the batch makes a child, though nobody has the place', async (t) => {
  const threads = [];
  const { service, workers, start } = await analysed(t, { hands: [pushed(FOLD)], makeAnalysisThread: () => { threads.push(thread({ hangs: true })); return threads.at(-1); },
    library: { store: createLibraryStore({ dir: path.join(fresh('cache'), 'library') }), codeSame: () => true, start: (given) => startLibraryBatch({ ...given, limits: { ...BATCH_LIMITS, lookMs: LOOK } }) } });
  const run = await start();
  await until(() => threads[0]?.asked.includes('start'), 'its thread solves');
  let gone;
  const ending = new Promise((resolve) => { gone = resolve; });
  threads[0].terminate = () => ending;
  assert.equal((await service.analysisStop(run.id, () => {})).run.state, 'stopped');
  // (What a first start has to count is counted: this one comes to the thread at once.)
  await service.library(() => {});
  const begun = service.libraryStart({ bundle: BUNDLE }, () => {});
  await sleep(LOOK * 6);
  assert.equal(workers.length, 0, 'its end was not seen');
  gone();
  await begun;
  await until(() => workers.length > 0, 'the batch solves'); // (the solver here is over at once: milliseconds later there is the next)
});

test('the thread of a push/fold solve that failed is seen to go before the batch makes a child, though nobody has the place', async (t) => {
  const { service, made, threads, log, begin, solving } = lab(t);
  await service.pushfoldSolve({ ...PUSH_FOLD }, () => {});
  let gone;
  threads[0].ending = new Promise((resolve) => { gone = resolve; });
  threads[0].emit('message', { event: 'failed' });
  await service.library(() => {});
  const begun = begin();
  await sleep(LOOK * 6);
  assert.deepEqual([made.length, threads[0].ended], [0, false], 'its end was not seen');
  gone();
  await begun;
  await solving(1);
  assert.ok(log.indexOf('thread gone') < log.indexOf('child 0 made'), log.join(', '));
});

test('a start says so when the solver of a solve that is over cannot be seen to go, and begins nothing', async (t) => {
  const { service, made, log, begin, status } = lab(t, { limits: { ...LAB_LIMITS, terminateMs: 20 } });
  const { spotId } = await service.spot(FLOP, () => {});
  await service.solve({ spotId }, () => {});
  made[0].ending = new Promise(() => {});
  made[0].break();
  await until(() => log.includes('child 0 told to go'), 'the failed child is let go of');
  assert.equal((await errorOf(begin())).code, 'LAB_STUCK');
  assert.deepEqual([await status(), made.length], [null, 1]);
});

test('while a request of the user\'s is on its way the batch takes no place, whatever became of the one before', async (t) => {
  const { service, made, begin, solving, log } = lab(t);
  await begin();
  await solving(1);
  const { spotId } = await service.spot(RIVER, () => {});
  // Refused as it comes: the batch is not disturbed at all.
  assert.equal((await errorOf(service.solve({ spotId: 'a'.repeat(24) }))).code, 'LAB_NOT_FOUND');
  assert.equal(made[0].ended, false);
  // One that fails is told of as it was without a batch. A turn or river solve's child stays when it failed, and so does its place.
  const { solveId } = await service.solve({ spotId, iterations: 5 });
  made[1].break();
  await until(() => service.status(solveId).state === 'failed', 'it failed');
  await sleep(LOOK * 4);
  assert.deepEqual([made.length, made[1].ended], [2, false]);
  made[1].emit('exit', 1);
  await solving(3);
  assert.equal(service.status(solveId).state, 'failed');
  assert.ok((await service.spotRanges({ spotId }, () => {})).ranges);
  // A flop solve's is told to go; until its end is seen the batch makes none.
  const flop = await service.spot(FLOP, () => {});
  const { solveId: second } = await service.solve({ spotId: flop.spotId }, () => {});
  let gone;
  made[3].ending = new Promise((resolve) => { gone = resolve; });
  made[3].break();
  await until(() => log.includes('child 3 told to go'), 'the failed child is let go of');
  await sleep(LOOK * 4);
  assert.equal(made.length, 4, 'its end was not seen');
  gone();
  await solving(5);
  assert.equal((await service.status(second, () => {})).state, 'failed', 'it is told of as before');
});

test('a solve that failed is told of as before when a batch is started, and the batch waits until it has left', async (t) => {
  const { service, made, begin, solving, waiting } = lab(t);
  const { spotId } = await service.spot(RIVER, () => {});
  const { solveId } = await service.solve({ spotId, iterations: 5 });
  made[0].break();
  await until(() => service.status(solveId).state === 'failed', 'it failed');
  const before = service.status(solveId);
  await begin();
  await waiting('place');
  await sleep(LOOK * 4);
  assert.deepEqual([service.status(solveId), made.length, made[0].ended], [before, 1, false]);
  assert.ok((await service.spotRanges({ spotId }, () => {})).ranges);
  made[0].emit('exit', 1);
  await solving(2);
  assert.deepEqual(service.status(solveId), before);
  // A flop solve's child was told to go as it failed: its end is waited for, and the solve is told of all the same.
  const flop = lab(t);
  const { spotId: board } = await flop.service.spot(FLOP, () => {});
  const { solveId: failed } = await flop.service.solve({ spotId: board }, () => {});
  let gone;
  flop.made[0].ending = new Promise((resolve) => { gone = resolve; });
  flop.made[0].break();
  await until(() => flop.log.includes('child 0 told to go'), 'the failed child is let go of');
  const begun = flop.begin();
  await sleep(LOOK * 2);
  assert.equal(flop.made.length, 1, 'its end was not seen');
  gone();
  await begun;
  await flop.solving(2);
  assert.equal((await flop.service.status(failed, () => {})).state, 'failed');
});

test('a request that names a flop and waits at the gate: the batch takes no place from when it has come', async (t) => {
  const { service, at, ask, made, begin, waiting, solving } = await served(t);
  const { spotId } = await service.spot(RIVER, () => {});
  const { enter } = service;
  for (const [route, body, status] of [['solve', { spotId, iterations: 5, replace: `flop-${'a'.repeat(24)}` }, 200], ['solve', { spotId: `flop-${'e'.repeat(24)}` }, 404], ['solve', { spotId, x: `flop-${'a'.repeat(24)}` }, 400]]) {
    at.playing = true;
    await begin();
    await waiting('game');
    const there = made.length;
    let come;
    let pass;
    const arrived = new Promise((resolve) => { come = resolve; });
    const passed = new Promise((resolve) => { pass = resolve; });
    service.enter = async (send) => { come(); await passed; return enter(send); };
    const answer = ask(`lab/${route}`, body);
    await arrived;
    at.playing = false;
    await sleep(LOOK * 6);
    assert.equal(made.length, there, `${status}: none while it waits`);
    pass();
    assert.equal((await answer).status, status);
    if (status === 200) {
      assert.deepEqual([made.length, made[there].posted[0].spec.board], [there + 1, RIVER.board], 'the first there is is the user\'s');
      made[there].emit('exit', 1);
      service.enter = enter;
    }
    // Settled, answered or refused: the batch goes on.
    await solving(made.length === there ? there + 1 : made.length);
    await until(() => made[made.length - 1].posted[0].spec.board.length === 3, 'an item of the batch is solved');
    await service.libraryStop(() => {});
  }
});

test('the first request a service has: it keeps the place while it waits at the gate, as any other does', async (t) => {
  const store = fresh('store');
  const free = [];
  let come;
  const arrived = new Promise((resolve) => { come = resolve; });
  // The gate is not to be had by the user's request, which asks again and again, until the batch has been asked for.
  const asking = new AsyncLocalStorage();
  let shut = true;
  const proof = () => { if (shut && asking.getStore() === '/api/lab/pushfold-solve') { come(); throw Object.assign(new Error('not just now'), { code: 'LOCKED' }); } };
  const last = { state: 'running', code: null, waiting: null, done: 0, total: 49, skipped: [], failed: 0, leftMs: 1, basis: 'reference', solving: false };
  const start = ({ place }) => { free.push(place.free()); return { status: () => last, ended: Promise.resolve(last), stop: async () => last, wanted() {} }; };
  const handler = createDrillHandler({ storeDir: store, token: TOKEN, proof, labLibrary: { store: createLibraryStore({ dir: path.join(fresh('cache'), 'library') }), codeSame: () => true, start } });
  const server = http.createServer((req, res) => asking.run(req.url, () => handler(req, res)));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await handler.dispose(); server.close(); server.closeAllConnections(); });
  const ask = (route, body) => fetch(`http://127.0.0.1:${server.address().port}/api/lab/${route}`, { method: 'POST', headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((response) => response.json());
  const asked = ask('pushfold-solve', { ...PUSH_FOLD, replace: `flop-${'a'.repeat(24)}` });
  await arrived;
  const begun = await ask('library-start', { bundle: BUNDLE });
  shut = false;
  assert.deepEqual([begun.ok, free], [true, [false]]);
  assert.equal((await asked).ok, true);
});

test('a service that is closing answers a request that is none as it does without a library', async (t) => {
  const said = [];
  for (const more of [{}, { labLibrary: { store: createLibraryStore({ dir: path.join(fresh('cache'), 'library') }), codeSame: () => true } }]) {
    const handler = createDrillHandler({ storeDir: fresh('store'), token: TOKEN, ...more });
    const server = http.createServer(handler);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    t.after(() => { server.close(); server.closeAllConnections(); });
    await handler.dispose();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab/solve`, { method: 'POST', headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json' }, body: '{}' });
    said.push([response.status, await response.text()]);
  }
  assert.deepEqual(said[0], [400, '{"ok":false,"code":"USAGE"}']);
  assert.deepEqual(said[1], said[0]);
});

test('what wants the place, or the machine, is heard of as it comes, and nothing else is', async (t) => {
  const { service, ask } = await served(t);
  const { expect, enter } = service;
  let told;
  service.expect = () => { told.push('heard'); const settled = expect(); return () => { told.push('settled'); settled(); }; };
  service.enter = (send) => { told.push('gate'); return enter(send); };
  // (None is a request as it should be: what it asks for is looked at later.)
  for (const [route, order] of [['solve', ['heard', 'settled']], ['pushfold-solve', ['heard', 'settled']], ['preflop-solve', ['heard', 'settled']], ['field-icm', ['heard', 'settled']], ['fgs', ['heard', 'settled']],
    ['analysis-start', ['heard', 'gate', 'settled']], ['library-start', ['gate']], ['spot', []], ['node', []], ['stop', []], ['icm', []]]) {
    told = [];
    assert.equal((await ask(`lab/${route}`, {})).status, 400, route);
    assert.deepEqual(told, order, route);
  }
});

test('a first start counts the addresses before it asks for the place: a solve that comes meanwhile does not wait for that', async (t) => {
  let count;
  const counted = new Promise((resolve) => { count = resolve; });
  const { service, made, begin } = lab(t, { yieldTurn: () => counted });
  const begun = errorOf(begin());
  const { spotId } = await service.spot(RIVER, () => {});
  const solved = service.solve({ spotId, iterations: 5 });
  try { await until(() => made.length === 1, 'the user\'s solve is made'); } finally { count(); }
  const { solveId } = await solved;
  const { code, solve } = await begun;
  assert.deepEqual([code, solve, made.length], ['LAB_OCCUPIED', { solveId }, 1], 'and is in the place when the start comes to it');
});

test('a flop of the library gets of the machine what a flop solve gets that asks for no more', async (t) => {
  // The first flop of this one takes more than two fifths of eight gibibytes, with one thread as with four.
  const { spec: { spot } } = bundleItems(bundleOf('base'), labChart).find(({ config }) => config === 'btn-bb-srp-40-light');
  const last = { state: 'running', code: null, waiting: null, done: 0, total: 1, skipped: [], failed: 0, leftMs: 1, basis: 'reference', solving: false };
  for (const [gib, fits] of [[8, false], [16, true]]) {
    let place;
    const { service } = lab(t, { memory: solverMemory, totalMemory: () => gib * 2 ** 30, start: (given) => { place = given.place; return { status: () => last, ended: Promise.resolve(last), stop: async () => last, wanted() {} }; } });
    await service.libraryStart({ bundle: BUNDLE }, () => {});
    const admitted = place.admit(spot);
    const limit = Math.floor(gib * 2 ** 30 * 0.4);
    assert.deepEqual([admitted.fits, admitted.limit, admitted.maxBytes, admitted.needed > 0.4 * 8 * 2 ** 30], [fits, limit, limit, true], JSON.stringify(admitted));
  }
});

test('the folder is looked through, and the addresses are counted, once the gate has been left', async (t) => {
  const store = fresh('store');
  const locked = () => fs.existsSync(file(store, 'drill.lock.d'));
  const counting = [];
  const looking = [];
  const { files, begin, solving } = lab(t, { store, yieldTurn: () => { counting.push(locked()); return new Promise(setImmediate); } });
  const { makeRoom } = files;
  files.makeRoom = (given) => { looking.push(locked()); return makeRoom(given); };
  await begin();
  await solving(1);
  assert.ok(counting.length >= CONFIGS.length + BUNDLES.length, String(counting.length));
  assert.deepEqual([counting.filter(Boolean).length, looking], [0, [false]]);
});

for (const [name, request] of [['fieldIcm', FIELD], ['fgs', FGS]]) test(`a computation beside the place (${name}): the child of the batch has gone before it begins, and none comes for a while`, async (t) => {
  const log = [];
  let answer;
  let busy = false;
  const icmSlot = { busy: () => busy, unconfirmed: () => false, dispose: async () => {},
    async run() { busy = true; log.push('computes'); try { return await new Promise((resolve) => { answer = resolve; }); } finally { busy = false; } } };
  const it = lab(t, { icmSlot });
  await it.begin();
  await it.solving(1);
  const said = [];
  const computed = it.service[name](request, (payload) => said.push(payload));
  await until(() => log.length > 0, 'it computes');
  assert.equal(it.made[0].ended, true);
  await it.waiting('place');
  answer({ result: { shares: [1] } });
  await computed;
  assert.equal(said.length, 1);
  await sleep(LOOK * 4);
  assert.deepEqual([it.made.length, (await it.status()).waiting], [1, 'place']);
});

test('what waits for the child of an item that is solved begins before the folder is looked through, and the item is kept', async (t) => {
  for (const ask of [(it) => it.service.fgs(FGS, () => {}), async (it) => it.service.solve({ spotId: (await it.service.spot(RIVER, () => {})).spotId }, () => {}), (it) => it.service.pushfoldSolve(PUSH_FOLD, () => {})]) {
    const it = lab(t, { icmSlot: { busy: () => false, unconfirmed: () => false, dispose: async () => {}, run: async () => { it.log.push('a computation'); return { result: { kind: 'fgs', shares: [1] } }; } } });
    it.fill(48);
    await it.begin();
    await it.solving(1);
    const { makeRoom } = it.files;
    it.files.makeRoom = (given) => { it.log.push('the folder'); return makeRoom(given); };
    let end;
    it.made[0].ending = new Promise((resolve) => { end = resolve; });
    it.made[0].finish();
    await until(() => it.log.includes('child 0 told to go'), 'its solve is over');
    const answer = ask(it);
    await sleep(LOOK);
    end();
    await answer;
    await until(() => it.log.includes('the folder'), 'the folder is looked through');
    const [gone, next] = it.log.slice(it.log.indexOf('child 0 gone'));
    assert.deepEqual([gone, ['a computation', 'child 1 made', 'thread made'].includes(next)], ['child 0 gone', true], next);
    await until(() => it.files.read(ITEMS[48].hash) !== null, 'the item is there');
  }
});

test('a computation whose child was not seen to end keeps the batch from the place for as long as that is so', async (t) => {
  const it = lab(t, { icmSlot: { busy: () => true, unconfirmed: () => true, dispose: async () => {}, run: async () => { throw new Error('none is asked for'); } } });
  await it.begin();
  await it.waiting('place');
  await sleep(LOOK * 4);
  assert.equal(it.made.length, 0);
});

test('a game, a measurement run: the child goes, and the batch waits', async (t) => {
  const { at, store, service, made, begin, solving, waiting } = lab(t);
  await begin();
  await solving(1);
  at.playing = true;
  await waiting('game');
  assert.deepEqual([made[0].ended, service.libraryNeeded()], [true, true]);
  at.playing = false;
  await solving(2);
  run(store, true);
  await until(() => made[1].ended, 'the child is told to go');
  assert.equal((await errorOf(service.library(() => {}))).code, 'GRID_LOCKED');
  await sleep(LOOK * 4);
  assert.equal(made.length, 2);
  // None is begun while it is open; a stop is done all the same.
  assert.equal((await errorOf(begin())).code, 'GRID_LOCKED');
  assert.equal((await errorOf(service.libraryStart({ bundle: 'base' }, () => {}))).code, 'GRID_LOCKED', 'before anything is said of the batch');
  assert.equal((await errorOf(service.libraryStop(() => {}))).code, 'GRID_LOCKED');
  run(store, false);
  assert.deepEqual((({ state, code }) => [state, code])((await service.library(() => {})).run), ['stopped', 'USER']);
  await sleep(LOOK * 4);
  assert.equal(made.length, 2);
});

test('the batch asks for the place as any solve does, and is told of what holds it only which it is', async (t) => {
  const { service, made, begin, solving } = lab(t);
  const { spotId } = await service.spot(RIVER, () => {});
  const { solveId } = await service.solve({ spotId, iterations: 5 });
  const held = await errorOf(begin());
  assert.deepEqual([held.code, held.solve], ['LAB_OCCUPIED', { solveId }]);
  assert.equal(made[0].ended, false);
  await service.libraryStart({ bundle: BUNDLE, replace: solveId }, () => {});
  await solving(2);
  assert.equal(made[0].ended, true);
  assert.equal((await errorOf(service.libraryStart({ bundle: 'base' }, () => {}))).code, 'LIBRARY_BUSY');
  assert.equal((await service.libraryStart({ bundle: BUNDLE }, () => {})).run.state, 'running', 'the same again is that run');
  assert.equal(made.length, 2);
  // Closing the lab ends it, and waits for its child.
  await service.dispose();
  assert.equal(made[1].ended, true);
});

test('what the batch is told of a measurement run: open, none, or that it cannot be told', async (t) => {
  let measuring = null;
  const it = lab(t, { start: (given) => { measuring = given.measuring; return startLibraryBatch({ ...given, limits: { ...BATCH_LIMITS, lookMs: LOOK } }); } });
  await it.begin();
  assert.equal(measuring(), 'clear');
  run(it.store, true);
  assert.equal(measuring(), 'open');
  fs.writeFileSync(file(it.store, 'drill-session.json'), '{');
  assert.equal(measuring(), 'unknown');
  run(it.store, false);
  assert.equal(measuring(), 'clear');
});

test('a lab that is closed ends the batch and its child, and makes no other', async (t) => {
  for (const when of ['solving', 'waiting']) {
    const it = lab(t);
    if (when === 'waiting') it.at.playing = true;
    await it.begin();
    if (when === 'solving') await it.solving(1); else await it.waiting('game');
    await it.service.dispose();
    it.at.playing = false;
    assert.equal(it.service.libraryNeeded(), false, when);
    await sleep(LOOK * 6);
    assert.deepEqual([it.made.length, it.made.every(({ ended }) => ended)], [when === 'solving' ? 1 : 0, true], when);
  }
});

test('started twice at once it is one batch; two bundles at once are one of them and a refusal', async (t) => {
  const one = lab(t);
  const [first, second] = await Promise.all([one.begin(), one.begin()]);
  assert.deepEqual([first.run.bundle, second.run.bundle, first.run.state], [BUNDLE, BUNDLE, 'running']);
  await one.solving(1);
  await sleep(LOOK * 4);
  assert.equal(one.made.length, 1);
  const two = lab(t);
  const said = await Promise.allSettled([two.begin(), two.service.libraryStart({ bundle: 'base' }, () => {})]);
  assert.deepEqual(said.map(({ status, reason }) => reason?.code ?? status), ['fulfilled', 'LIBRARY_BUSY']);
  await two.solving(1);
  assert.equal((await two.status()).bundle, BUNDLE);
});

test('what is there is counted in steps, and others are answered in between', async (t) => {
  let turns = 0;
  const { service } = lab(t, { yieldTurn: () => { turns += 1; return new Promise(setImmediate); } });
  await service.library(() => {});
  assert.ok(turns >= CONFIGS.length + BUNDLES.length, String(turns));
  const { service: closing } = lab(t);
  const asked = closing.library(() => {}).then(() => 'answered', () => 'refused');
  await closing.dispose();
  assert.equal(await asked, 'refused', 'closed as it was counted');
});

test('over HTTP: what is there, a report, a flop, a start and a stop', async (t) => {
  const { json, fill, files, solving, store, at, handle } = await served(t);
  assert.equal(handle.libraryNeeded(), false, 'before anything was asked');
  fill(30);
  assert.equal((await json('health')).capabilities.labLibrary, 1);
  const there = await until(async () => { const said = await json('lab/library'); return said.checking ? null : said; }, 'the files are read');
  assert.deepEqual(Object.keys(there).sort(), ['bundles', 'checking', 'configs', 'imports', 'ok', 'run', 'status']);
  assert.deepEqual([there.bundles.find(({ id }) => id === BUNDLE).have, there.configs.find(({ id }) => id === CONFIG).have], [30, { 25: 25, 49: 30, 95: 30 }]);
  assert.equal(views(store), 0, 'what is there says nothing of a chart');
  const missing = await json('lab/library-report?config=btn-bb-srp-20-light');
  assert.deepEqual([missing.status, missing.code, missing.reason, missing.missing], [409, 'LIBRARY_SET_MISSING', 'flops', 25]);
  const codeOf = async (...given) => { const { status, code } = await json(...given); return `${status} ${code}`; };
  assert.deepEqual([await codeOf(`lab/library-flop?config=${CONFIG}&board=${ITEMS[40].flop}`), await codeOf('lab/library-report?config=none'), await codeOf('lab/library-start', { bundle: 'x'.repeat(32) })],
    ['404 LIBRARY_ITEM_MISSING', '400 LAB_SPEC_INVALID', '400 LAB_SPEC_INVALID']);
  assert.equal(views(store), 0, 'nor does a refusal');
  const { report, source } = await json(`lab/library-report?config=${CONFIG}`);
  assert.equal(report.set, 'fs1-25');
  assert.equal(views(store), source.spotKeys.length, 'a report is a view of the charts its ranges come from');
  const flop = await json(`lab/library-flop?config=${CONFIG}&board=${ITEMS[3].flop}`);
  assert.deepEqual([flop.status, flop.nodes.length], [200, flopLines(ITEMS[3].spec.spot).length]);
  // The same three cards of another configuration are another flop.
  const other = bundleItems(bundleOf('base'), labChart).find(({ config, flop: cards }) => config === 'btn-bb-3bp-20-light' && cards === ITEMS[3].flop);
  const absent = await codeOf(`lab/library-flop?config=${other.config}&board=${other.flop}`);
  assert.ok(files.write(other.hash, madeUpItem(other)));
  const { config: its, board } = await json(`lab/library-flop?config=${other.config}&board=${other.flop}`);
  assert.deepEqual([absent, its.id, its.pot, board], ['404 LIBRARY_ITEM_MISSING', other.config, other.spec.spot.pot, other.spec.spot.board]);
  // The lab's own spot of a flop of the library, by the form it says: the very spot that was solved.
  const spot = await json('lab/spot', { ...there.configs.find(({ id }) => id === CONFIG).form, board: ITEMS[3].spec.spot.board });
  assert.match(spot.spotId, /^flop-/);
  assert.deepEqual([spot.spec, spot.estimate.fits], [ITEMS[3].spec.spot, true]);
  at.same = false;
  assert.equal(await codeOf('lab/library-start', { bundle: BUNDLE }), '409 LIBRARY_CODE_CHANGED');
  at.same = true;
  assert.equal((await json('lab/library-start', { bundle: BUNDLE })).run.state, 'running');
  await solving(1);
  assert.deepEqual([await codeOf('lab/library-start', { bundle: 'base' }), handle.libraryNeeded()], ['409 LIBRARY_BUSY', true]);
  assert.equal((await json('lab/library-stop', {})).run.state, 'stopped');
  const { run: next } = await json('lab/library-start', { bundle: 'base' });
  assert.deepEqual([next.bundle, next.total, (await json('lab/library-stop', {})).run.bundle], ['base', 735, 'base'], 'the bundle that was asked for');
});

test('over HTTP: a report and a flop of a file that came from elsewhere, each a view of its charts', async (t) => {
  const { json, files, store } = await served(t);
  const id = files.keepImport(packItems(ITEMS.slice(0, 25).map((item) => [item.hash, madeUpItem(item)])));
  const there = await until(async () => { const said = await json('lab/library'); return said.checking ? null : said; }, 'the file is read');
  assert.deepEqual(there.imports.map(({ id: which, items, have }) => [which, items, have[CONFIG][25]]), [[id, 25, 25]]);
  assert.deepEqual([(await json(`lab/library-report?config=${CONFIG}`)).code, views(store)], ['LIBRARY_SET_MISSING', 0]);
  const told = await json(`lab/library-report?config=${CONFIG}&from=${id}`);
  assert.deepEqual([told.from, told.report.set, views(store)], [id, 'fs1-25', told.source.spotKeys.length]);
  assert.equal((await json(`lab/library-report?from=${id}&most=25&config=${CONFIG}`)).report.set, 'fs1-25');
  // (A store that saw no report: the same charts are not written down twice within the hour.)
  const other = await served(t);
  other.files.keepImport(files.readImport(id));
  const flop = await other.json(`lab/library-flop?config=${CONFIG}&board=${ITEMS[3].flop}&from=${id}`);
  assert.deepEqual([flop.status, flop.from, views(other.store)], [200, id, told.source.spotKeys.length]);
  const none = await json(`lab/library-report?config=${CONFIG}&from=${'0'.repeat(64)}`);
  assert.deepEqual([none.status, none.code], [404, 'LIBRARY_IMPORT_MISSING']);
  run(store, true);
  for (const route of [`library-report?config=${CONFIG}&from=${id}`, `library-flop?config=${CONFIG}&board=${ITEMS[3].flop}&from=${id}`, `library-report?config=${CONFIG}&from=x`]) assert.equal((await json(`lab/${route}`)).code, 'GRID_LOCKED', route);
});

test('over HTTP: a report of no more flops than are asked for, with the errors of that set', async (t) => {
  const { json, fill } = await served(t);
  fill(49);
  for (const [more, set, flops, usual] of [['', 'fs1-49', 49, 1.4], ['&most=95', 'fs1-49', 49, 1.4], ['&most=48', 'fs1-25', 25, 3.2], ['&most=25', 'fs1-25', 25, 3.2]]) {
    const { report } = await json(`lab/library-report?config=${CONFIG}${more}`);
    assert.deepEqual([report.set, report.flops, report.rows.length, report.errors.all.usual], [set, flops, flops, usual], more);
  }
});

test('what is no value says none: not of an item that is there, not of the one being solved', async (t) => {
  const it = await served(t);
  const marks = [0.002765, 0.4321, 119];
  for (const item of ITEMS.slice(0, 30)) assert.ok(it.files.write(item.hash, madeUpItem(item, { gapShare: marks[0], iterations: marks[2] + 1, mix: ({ actions }) => actions.map((_, k) => (k === 0 ? marks[1] : (1 - marks[1]) / (actions.length - 1))) })));
  const read = `${(await it.ask(`lab/library-flop?config=${CONFIG}&board=${ITEMS[0].flop}`)).text}${(await it.ask(`lab/library-report?config=${CONFIG}`)).text}`;
  assert.ok(read.includes('0.002765') && read.includes('0.4321'), 'the marks are where the values are');
  await it.ask('lab/library-start', { bundle: BUNDLE });
  await it.solving(1);
  await until(async () => !(await it.json('lab/library')).checking, 'the files are read');
  const said = [await it.ask('lab/library'), await it.ask('lab/library-start', { bundle: BUNDLE }), await it.ask('lab/library-start', { bundle: 'base' }), await it.ask('lab/library-stop', {}),
    await it.ask('lab/library-report?config=co-btn-3bp-20-light'), await it.ask(`lab/library-flop?config=${CONFIG}&board=${ITEMS[40].flop}`), await it.ask('health')].map(({ text }) => text);
  for (const text of said) {
    assert.ok(!/0\.00276|0\.4321|spotKeys|ranges|exploit|gapShare|unconverged/.test(text), text);
    for (const { flop, hash } of ITEMS) assert.ok(!text.includes(flop) && !text.includes(hash), text);
  }
  const { run: now } = JSON.parse(said[0]);
  assert.deepEqual(Object.keys(now).sort(), ['basis', 'bundle', 'code', 'done', 'failed', 'leftMs', 'skipped', 'state', 'total', 'waiting']);
});

test('while a measurement run is open every route of the library says so, as it should be or not; a stop is done', async (t) => {
  const it = await served(t);
  it.fill(25);
  await it.ask('lab/library-start', { bundle: BUNDLE });
  await it.solving(1);
  run(it.store, true);
  const asked = [['library'], ['library?x=1'], [`library-report?config=${CONFIG}`], ['library-report'], ['library-report?config=none'], [`library-flop?config=${CONFIG}&board=${ITEMS[0].flop}`], ['library-flop?board=x'],
    ['library-start', { bundle: BUNDLE }], ['library-start', { bundle: 'base' }], ['library-start', {}], ['library-stop', { now: true }], ['library-stop', {}]];
  for (const [route, body] of asked) assert.deepEqual(await it.ask(`lab/${route}`, body), { status: 409, text: '{"ok":false,"code":"GRID_LOCKED"}' }, route);
  assert.equal(views(it.store), 0);
  assert.equal(it.made[0].ended, true);
  run(it.store, false);
  assert.equal((await it.json('lab/library')).run.code, 'USER', 'the stop was done');
});

test('a run that opens as an answer is made: it is not written, and no view is recorded', async (t) => {
  for (const ask of [(service, send) => service.libraryReport({ config: CONFIG }, send), (service, send) => service.libraryFlop({ config: CONFIG, board: ITEMS[0].flop }, send)]) {
    const it = lab(t);
    it.fill(25);
    const said = [];
    const { read } = it.files;
    it.files.read = (hash) => { run(it.store, true); return read(hash); };
    await assert.rejects(ask(it.service, (payload) => said.push(payload)), { code: 'GRID_LOCKED' });
    assert.deepEqual([said, views(it.store)], [[], 0]);
    run(it.store, false);
    it.files.read = read;
    await ask(it.service, (payload) => said.push(payload));
    assert.deepEqual([said.length, seen(it.store)], [1, [...ITEMS[0].spec.source.spotKeys].sort()], 'without a run it is written, and every chart behind it told as seen');
  }
});

test('the forms the routes take, and no others', async (t) => {
  const { ask, json, made } = await served(t);
  for (const [route, body] of [['library?x=1'], ['library-report'], [`library-report?config=${CONFIG}&config=${CONFIG}`], [`library-report?config=${CONFIG}&most=0`], [`library-report?config=${CONFIG}&most=1e3`], [`library-report?config=${CONFIG}&x=1`],
    ...['', 'x', 'F'.repeat(64), 'f'.repeat(63), `${'f'.repeat(64)}&from=${'f'.repeat(64)}`].flatMap((from) => [[`library-report?config=${CONFIG}&from=${from}`], [`library-flop?config=${CONFIG}&board=Ks9d4c&from=${from}`]]), [`library-report?from=${'f'.repeat(64)}`], [`library?from=${'f'.repeat(64)}`],
    [`library-flop?config=${CONFIG}`], [`library-flop?config=${CONFIG}&board=Ks9d4c&x=1`], ['library-start', {}], ['library-start', { bundle: 7 }], ['library-start', { bundle: 'x'.repeat(33) }], ['library-start', { bundle: BUNDLE, replace: 'x' }], ['library-start', { bundle: BUNDLE, spotId: `flop-${'a'.repeat(24)}` }],
    ['library-stop', { id: 1 }]]) {
    assert.deepEqual([(await json(`lab/${route}`, body)).code], ['USAGE'], route);
  }
  for (const [route, body] of [['library-start'], ['library-stop'], ['library', {}], ['library-report', {}], ['library-flop', {}]]) assert.equal((await ask(`lab/${route}`, body)).status, 404, route);
  assert.equal(made.length, 0);
});

test('a lab without a library is the lab it was: no such route, a run open or not, and nothing said of one', async (t) => {
  const { ask, json, store, service, handle } = await served(t, { library: false });
  const routes = [['library'], ['library-report?config=x'], ['library-flop'], ['library-start', { bundle: BUNDLE }], ['library-stop', {}]];
  const others = [['nothing-of-this-name'], ['nothing-of-this-name', { bundle: BUNDLE }]];
  for (const open of [false, true]) {
    if (open) run(store, true);
    for (const [route, body] of routes) assert.deepEqual(await ask(`lab/${route}`, body), await ask(`lab/${others[body ? 1 : 0][0]}`, body), route);
  }
  assert.deepEqual([Object.hasOwn((await json('health')).capabilities, 'labLibrary'), service.libraryNeeded(), handle.libraryNeeded()], [false, false, false]);
  assert.equal(createDrillHandler({ storeDir: store, token: TOKEN }).libraryNeeded(), false, 'before the lab was ever asked for');
  for (const act of [() => service.library(), () => service.libraryStart({ bundle: BUNDLE }), () => service.libraryStop(), () => service.libraryReport({ config: CONFIG }), () => service.libraryFlop({ config: CONFIG })]) assert.equal((await errorOf(act())).code, 'NOT_FOUND');
});

test('the routes there were answer as they did, whether a batch solves or there is no library', async (t) => {
  const answered = [];
  for (const library of [false, true]) {
    const it = await served(t, { library });
    if (library) { await it.ask('lab/library-start', { bundle: BUNDLE }); await it.solving(1); }
    const first = it.made.length;
    const names = new Map();
    const said = [];
    const ask = async (route, body) => {
      const { status, text } = await it.ask(route, body);
      const named = (words) => words.replace(/(?:flop-)?(?<![0-9a-f])[0-9a-f]{24}(?![0-9a-f])/g, (id) => { if (!names.has(id)) names.set(id, `ID${names.size}`); return names.get(id); });
      said.push([named(route), status, named(text)]);
      return JSON.parse(text);
    };
    await ask('lab/presets');
    await ask('lab/gate');
    const { spotId } = await ask('lab/spot', RIVER);
    await ask('lab/spot-ranges', { spotId });
    await ask('lab/icm', { stacks: [10, 20], payouts: [6000, 4000] });
    const { solve } = await ask('lab/solve', { spotId, iterations: 5 });
    await ask('lab/solve', { spotId: `flop-${'e'.repeat(24)}` });
    await ask('lab/pushfold-solve', PUSH_FOLD);
    await ask(`lab/solve?id=${solve.solveId}`);
    it.made[first].break();
    await until(() => it.service.status(solve.solveId).state === 'failed', 'it failed');
    await ask(`lab/solve?id=${solve.solveId}`);
    it.made[first].emit('exit', 1);
    await until(() => it.made[first].ended, 'its child is gone');
    await ask(`lab/solve?id=${solve.solveId}`);
    await ask('lab/spot-ranges', { spotId });
    const { pushfold } = await ask('lab/pushfold-solve', PUSH_FOLD);
    await ask(`lab/pushfold-solve?id=${pushfold.id}`);
    await ask('lab/solve', { spotId, iterations: 5, replace: pushfold.id });
    answered.push([said, views(it.store)]);
  }
  assert.deepEqual(answered[1], answered[0]);
  assert.ok(answered[0][0].every(([, status]) => status < 500));
});

test('a library on a drive that is not connected is none, and is not looked for for ever', () => {
  // In a process of its own: a search without an end would keep this one, and every test after it, from ever ending.
  const script = `
    import fs from 'node:fs';
    const [module, store, dir] = process.argv.slice(1);
    const { serviceLibrary } = await import(module);
    const real = fs.realpathSync.native;
    let asked = 0;
    const look = (at, ...rest) => {
      if (at === store) return real(at, ...rest);
      asked += 1;
      throw Object.assign(new Error('not there'), { code: 'ENOENT' });
    };
    fs.realpathSync = Object.assign(look, { native: look });
    process.stdout.write(JSON.stringify([serviceLibrary({ storeDir: store, dir }), asked > 2]));
  `;
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script,
    new URL('../tools/library-lab.js', import.meta.url).href, fresh('store'), path.join(stores, 'none', 'library')], childSpawnOptions({ encoding: 'utf8', timeout: 30_000 }));
  assert.deepEqual([status, signal, stdout], [0, null, '[null,true]'], stderr);
});

test('a service has a library unless one of the two folders is in the other', (t) => {
  const home = fresh('home');
  const at = (...names) => path.join(home, ...names);
  const has = (storeDir, dir) => serviceLibrary({ storeDir, dir }) !== null;
  for (const name of ['store', 'cache/library/v1', 'cache/other', 'libraries']) fs.mkdirSync(at(name), { recursive: true });
  assert.deepEqual([has(at('store'), at('cache/library')), has(at('cache/other'), at('cache/library')), has(at('libraries'), at('library'))], [true, true, true]);
  assert.deepEqual([has(at('cache/library'), at('cache/library')), has(at('cache/library/v1'), at('cache/library')), has(at('cache'), at('cache/library'))], [false, false, false]);
  assert.deepEqual([has(at('store'), at('store/a/b/library')), fs.existsSync(at('store/a'))], [false, false], 'a folder that is not there yet is where the one above it is, and is not made');
  assert.equal(has(at('store'), at('cache/none/library')), true);
  assert.equal(has(at('cache/other'), at('cache/none/library')), true, 'beside where it will be, in a folder that is there');
  // Where it is when nobody says. (It is looked for there, and nothing is made.) An account the system knows nothing of has none.
  assert.notEqual(serviceLibrary({ storeDir: at('store') }), null);
  const unknown = t.mock.method(os, 'userInfo', () => { throw Object.assign(new Error('no such user'), { code: 'ERR_SYSTEM_ERROR' }); });
  assert.deepEqual([serviceLibrary({ storeDir: at('store') }), unknown.mock.callCount()], [null, 1]);
  unknown.mock.restore();
  for (const homedir of ['', '.']) {
    const nowhere = t.mock.method(os, 'userInfo', () => ({ homedir }));
    assert.equal(serviceLibrary({ storeDir: at('store') }), null, JSON.stringify(homedir));
    nowhere.mock.restore();
  }
  if (process.platform !== 'win32') {
    fs.symlinkSync(at('cache'), at('way'));
    assert.deepEqual([has(at('way/library/v1'), at('cache/library')), has(at('cache'), at('way/library'))], [false, false], 'by what it is, not by how it is spelled');
    // The parent of a folder that is a link is that of the folder it leads to: here `.cache` is what is beside `data/profile`, not beside the link.
    for (const name of ['cache', 'data/profile', 'data/cache/store']) fs.mkdirSync(at('user', name), { recursive: true });
    fs.symlinkSync(at('user/data/profile'), at('user/current'));
    fs.symlinkSync('current/../cache', at('user/.cache'));
    assert.deepEqual([has(at('user/data/cache/store'), at('user/.cache/store/library')), has(at('user/data/cache'), at('user/.cache/none/library')), has(at('user/cache'), at('user/.cache/none/library'))], [false, false, true], 'and by where the system finds it');
  }
});
