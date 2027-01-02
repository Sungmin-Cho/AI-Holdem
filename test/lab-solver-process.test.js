// The solver child of the lab (tools/lab-solver-child.js, -relay.js, -process.js, -watch.js): it ends when its parent does,
// however busy it is; it ends itself when anything goes wrong in it; only the handle it was started with ends it from
// outside, and that handle is held by the relay, a thread of the parent that computes nothing and passes on what the
// child says as a worker would have said it.
//
// Every child started here ends by itself after a while whatever the product does (MORTAL): a test that fails leaves
// nothing running, and no process is ever ended by its number.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import { MessageChannel, Worker } from 'node:worker_threads';
import { LAB_REQUEST_BOUNDS, startDrillServer } from '../tools/drill-server.js';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { createOutbox, SEND_LIMITS } from '../tools/lab-solver-child.js';
import { CHILD_FLAG, CHILD_PROTOCOL, END_ASKS, PARENT_PIPE, startLabSolver } from '../tools/lab-solver-process.js';
import { relayChild } from '../tools/lab-solver-relay.js';
import { presetOptions } from '../training/solver/presets.js';
import { normalizeSpec, normalizeSpotFields, prepareSpot, SOLVED_STREETS } from '../training/solver/spot.js';
import { normalizeThreewaySpot } from '../training/solver/threeway-spot.js';
import { LOCK_LIMITS } from '../training/solver/locks.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { presetSpec } from './helpers/solver-kernel-fixtures.mjs';
import { cardStr, HAND_CLASSES } from '../shared/poker-eval.js';

// The lab and the child keep nothing in the event loop: the tests hold it while they wait.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const BOUND_MS = 20_000; // a child's end, on a slow CI machine (measured: under half a second)
const MORTAL_MS = 90_000;
const tool = (name) => new URL(`../tools/${name}`, import.meta.url).href;
const folder = createOwnedTempDir('lab-solver-process');
let files = 0;
const script = (text, dir = folder) => { files += 1; const file = path.join(dir, `script-${files}.mjs`); fs.writeFileSync(file, text); return pathToFileURL(file); };
/**
 * A module for the child to run: the product's child, with an end of its own, and `body` (given `serve`). The product's
 * file is loaded without the argument that starts it: it would serve a second time, beside what the test arranged.
 */
const childFile = (body = 'serve();', dir = folder) => script(`
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${MORTAL_MS});
  process.argv.length = 2;
  const { serveLabSolver: serve } = await import(${JSON.stringify(tool('lab-solver-child.js'))});
  ${body}
`, dir);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Whether a process of that number is there. Asks only: no signal is sent. */
const alive = (pid) => {
  assert.equal(typeof pid, 'number', 'a child that was started');
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
async function goneWithin(pid, ms = BOUND_MS) {
  const start = performance.now();
  while (alive(pid)) { if (performance.now() - start > ms) return null; await sleep(10); }
  return performance.now() - start;
}
const within = (promise, ms = BOUND_MS) => { let timer; return Promise.race([promise.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); })]).finally(() => clearTimeout(timer)); };
/** Holds this thread, as a busy service would. */
const blockFor = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };
const turnOfLoop = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
/** Waits for the event loop to go round `count` times. */
const turns = async (count = 4) => { for (let k = 0; k < count; k += 1) await turnOfLoop(); };
const START = { id: 1, type: 'start', spec: normalizeSpec(presetSpec('turn', 'standard')), target: 100_000, goal: 0, deadlineMs: 1e9, workers: 2, active: 2 };
/** How a process that ended itself is seen to have ended (Windows has no signals: an exit code), as its relay saw it. */
const endedItself = (exit) => (process.platform === 'win32' ? exit?.code === 1 : exit?.signal === 'SIGKILL');
/** Whether a solver's child was seen to end, and is not there. */
const goneFor = (solver) => solver.child.exit !== null && !alive(solver.child.pid);
/**
 * What a process the test started (its parent fixture) reports: its first message, or a failure that says how it ended
 * when it ended first, or that it did not report within the wall-clock bound. A fixture that fails before it reports does
 * not leave the test waiting for a message that never comes.
 */
const reported = (parent, ms = MORTAL_MS) => {
  let timer;
  let grace;
  // Once settled, an end heard later starts no timer of its own (r3, sol: it held a run open 5 s).
  let settled = false;
  return Promise.race([
    once(parent, 'message'),
    // Its end may be heard before what it wrote just before it (both are ready at once): a while for that, then a failure.
    once(parent, 'exit').then(([code, signal]) => new Promise((resolve, reject) => {
      if (settled) return;
      grace = setTimeout(() => reject(new Error(`the parent fixture ended before it reported (${code} ${signal})`)), 5000);
    })),
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`the parent fixture did not report within ${ms} ms`)), ms); }),
  ]).finally(() => { settled = true; clearTimeout(timer); clearTimeout(grace); });
};
const waitFor = async (seen, ms = BOUND_MS) => { const start = performance.now(); while (!seen()) { assert.ok(performance.now() - start < ms, 'it comes'); await sleep(5); } };

// What the relay starts, in the relay's thread (test/helpers/lab-relay-spawn.mjs), and the channel to it.
const relaySpawn = new URL('./helpers/lab-relay-spawn.mjs', import.meta.url).href;
// The relay's thread as tests start it: the product's relay, with the spawn of the module named (`spawnModule`).
const RELAY_ENTRY = new URL('./helpers/lab-relay-entry.mjs', import.meta.url);
let channels = 0;
function relayed({ mode = 'real', refuse = null, hold = null, stderr = false } = {}) {
  channels += 1;
  const name = `lab-relay-test-${process.pid}-${channels}`;
  const channel = new BroadcastChannel(name);
  const notes = [];
  // The child's standard error: only the last tail said is kept (the spawn module bounds it).
  let errTail = null;
  channel.onmessage = ({ data }) => { if (typeof data?.stderr === 'string') errTail = data; else notes.push(data); };
  channel.unref();
  const query = new URLSearchParams({ channel: name, mode, ...(refuse ? { refuse } : {}), ...(hold ? { hold: String(hold) } : {}), ...(stderr ? { stderr: '1' } : {}) });
  return { spawnModule: `${relaySpawn}?${query}`, notes, stderr: () => errTail, tell: (what) => { channel.postMessage({ do: what }); }, close: () => { channel.close(); } };
}
/**
 * A child under this process, behind its relay, and what it says. `tell(what)` has the relay's side of the child do
 * something to it (test/helpers/lab-relay-spawn.mjs); `ended()` says whether it ended itself. With `stderr`, the child's
 * standard error is read and kept, for what a wait that ran out says.
 */
async function solverHere(t, options = {}) {
  const { mode, refuse, stderr = false, ...rest } = options;
  const relay = relayed({ mode, refuse, stderr });
  const begun = performance.now();
  const solver = startLabSolver({ file: childFile(), ...rest, relay: RELAY_ENTRY, spawnModule: relay.spawnModule });
  const heard = [];
  const heardAt = [];
  const errors = [];
  solver.on('message', (message) => { heard.push(message); heardAt.push(performance.now()); });
  solver.on('error', (error) => errors.push(error));
  const exited = new Promise((resolve) => { solver.once('exit', () => resolve(heard.length)); }); // what was heard by then
  // Every end seen, not the first only (r3, astra: an end told twice).
  let exits = 0;
  solver.on('exit', () => { exits += 1; });
  t.after(async () => { await within(solver.terminate()); relay.close(); });
  // What was seen by the time a wait ran out: whether the child ended and how, the solve's end and the last messages
  // (with when they came), the solver's errors, and the last of the child's standard error when it was read.
  const seenSoFar = (start) => {
    const now = performance.now();
    const brief = (message) => JSON.stringify(message, (key, value) => (key === 'status' || key === 'result' ? undefined : value)).slice(0, 120);
    const last = heard.slice(-3).map((message, at) => `${(heardAt[heardAt.length - Math.min(3, heard.length) + at] - begun).toFixed(0)} ms ${brief(message)}`);
    const ends = heard.filter((message) => message.event && message.event !== 'progress').map((message) => message.event);
    const err = relay.stderr();
    return [
      `waited ${(now - start).toFixed(0)} ms, ${(now - begun).toFixed(0)} ms since the solver was started`,
      `the child ${solver.child.exit ? `ended (code ${solver.child.exit.code}, signal ${solver.child.exit.signal})` : 'not seen to end'}${solver.child.pid ? `, ${alive(solver.child.pid) ? 'alive' : 'gone'}` : ''}`,
      `the solve's end: ${ends.length ? ends.join(', ') : 'none'}`,
      `${heard.length} messages, the last: ${last.length ? last.join('; ') : 'none'}`,
      `solver errors: ${errors.length ? errors.map((error) => `${error?.code ?? '?'} ${String(error?.message ?? error).slice(0, 120)}`).join('; ') : 'none'}`,
      ...(stderr ? [`the child's standard error${err ? ` (${err.bytes} bytes in all, ${err.complete ? 'read to its end' : 'not read to its end yet'}), its end: ${JSON.stringify(err.stderr.split('\n').filter(Boolean).slice(-8).join('\n').slice(-1500))}` : ': nothing'}`] : []),
    ].join('; ');
  };
  const until = async (seen, ms = BOUND_MS) => {
    const start = performance.now();
    while (!heard.some(seen)) {
      if (performance.now() - start >= ms) assert.fail(`the child answers (${seenSoFar(start)})`);
      await sleep(5);
    }
    return heard.find(seen);
  };
  const pid = await solver.childPid;
  return { solver, pid, heard, errors, exited, exits: () => exits, until, tell: relay.tell, notes: relay.notes, ended: () => endedItself(solver.child.exit) };
}
test('a child solves in its own process and answers as a worker does', async (t) => {
  const { solver, pid, until, errors, exited } = await solverHere(t, { file: undefined });
  assert.notEqual(pid, process.pid);
  assert.equal(solver.child.pid, pid);
  solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 3 });
  solver.postMessage({ id: 2, type: 'nonsense' });
  const started = await until((message) => message.id === 1);
  assert.deepEqual([started.ok, started.result.status.running], [true, true], 'what came before it was ready waited its turn');
  assert.equal((await until((message) => message.id === 2)).code, 'LAB_SPEC_INVALID');
  assert.equal((await until((message) => message.event === 'done')).status.iteration, 3);
  await solver.terminate();
  assert.equal(await within(exited), true);
  assert.deepEqual(errors, []);
  assert.equal(alive(pid), false);
  await solver.terminate();
  // A child that is gone takes nothing, as an ended worker does: the message is dropped, and nothing is said of it.
  const after = [];
  for (const event of ['message', 'error']) solver.on(event, () => after.push(event));
  assert.doesNotThrow(() => solver.postMessage({ id: 3, type: 'status' }));
  await sleep(50);
  assert.deepEqual(after, []);
});

test('the child has lowered its priority by the time it makes a solver thread', async (t) => {
  // On Linux a thread has the priority its maker had then; what the process says later would not tell.
  const { solver, until } = await solverHere(t, { file: childFile(`
    const { Worker } = await import('node:worker_threads');
    const os = await import('node:os');
    const { postMessage } = Worker.prototype;
    let told = false;
    Worker.prototype.postMessage = function post(...args) { if (!told) { told = true; process.send({ priority: os.getPriority() }); } return postMessage.apply(this, args); };
    serve();`) });
  solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 1 });
  const { priority } = await until((message) => message.priority !== undefined);
  assert.ok(priority >= os.constants.priority.PRIORITY_BELOW_NORMAL, String(priority));
});

test('messages cross as structured clones: a -0 and an undefined arrive as they were sent', async (t) => {
  const { solver, until } = await solverHere(t, { file: childFile("process.on('message', (message) => process.send(message));") });
  solver.postMessage({ id: 1, zero: -0, list: [undefined, NaN] });
  const echoed = await until(() => true);
  assert.ok(Object.is(echoed.zero, -0));
  assert.deepEqual(echoed.list, [undefined, NaN]);
});

// r1 (astra): the service sends a notice of threads only once the child said it heard every one before (its progress
// says how many). Through the real relay and child, each notice reaches the child and is counted there: one lost on the
// way would leave the counts apart, and no notice from progress would be sent again.
test('a notice of threads goes through the relay to the child, which says it heard it with its next progress', async (t) => {
  const { solver, until } = await solverHere(t, { file: undefined });
  solver.postMessage(START);
  await until((message) => message.event === 'progress' && message.notices === 0);
  solver.postMessage({ type: 'threads', active: 1 });
  await until((message) => message.event === 'progress' && message.notices === 1);
  solver.postMessage({ type: 'threads', active: 2 });
  await until((message) => message.event === 'progress' && message.notices === 2);
});

// Who the child depends on, seen with the parent alive: nothing but the pipe says anything here, on every system (on
// Windows a child would also end with its parent by the system's own doing).
for (const [label, body] of [['at rest', 'serve();'], ['with its main thread busy', "serve(); process.on('message', (message) => { if (message.type === 'spin') { const end = Date.now() + 60_000; process.send({ spinning: true }); while (Date.now() < end); } });"]]) {
  test(`the child ends when the pipe closes, ${label} and solving`, async (t) => {
    const { solver, pid, until, exited, tell, ended } = await solverHere(t, { file: childFile(body) });
    solver.postMessage(START);
    await until((message) => message.event === 'progress');
    if (label !== 'at rest') { solver.postMessage({ type: 'spin' }); await until((message) => message.spinning); }
    assert.equal(alive(pid), true);
    tell('destroy-pipe');
    assert.equal(await within(exited), true);
    assert.ok(ended());
  });
}

// Their control, run on every system the tests run on: the same child with a watching thread that says it is at its
// read and never reads (the watching thread removed, in effect) is still there once the pipe closed. What ends the child
// in the two tests above is that thread's read.
test('without its watching thread\'s read the same child outlives the closed pipe: the tests above see that thread', async (t) => {
  const deaf = script("import { parentPort } from 'node:worker_threads'; parentPort.postMessage('armed'); setInterval(() => {}, 1e6);");
  const { solver, pid, until, exited, tell } = await solverHere(t, { file: childFile(`serve({ watch: new URL(${JSON.stringify(deaf.href)}) });`) });
  solver.postMessage(START);
  await until((message) => message.event === 'progress');
  tell('destroy-pipe');
  assert.equal(await within(exited, 2000), false, 'the pipe closed, and the child is still there');
  assert.equal(alive(pid), true);
  assert.equal(await within(solver.terminate()), true, 'its handle ends it');
});

for (const how of ['killed', 'aborted', 'ended']) {
  test(`the child does not outlive a parent that is ${how} in the middle of a solve; a new service then solves`, async (t) => {
    const storeDir = createOwnedTempDir('lab-solver-process');
    const spot = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'standard' };
    const parent = spawn(process.execPath, [fileURLToPath(script(`
      import { createLabService, LAB_LIMITS } from ${JSON.stringify(tool('lab-service.js'))};
      import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
      const hold = setInterval(() => {}, 1000);
      setTimeout(() => process.exit(3), ${MORTAL_MS}).unref();
      let solver = null;
      const service = createLabService({ storeDir: ${JSON.stringify(storeDir)}, limits: { ...LAB_LIMITS, goalShare: 0 },
        createWorker: () => (solver = startLabSolver({ file: new URL(${JSON.stringify(childFile().href)}) })) });
      const { spotId } = await service.spot(${JSON.stringify(spot)}, () => {});
      let progress = await service.solve({ spotId, iterations: 1000 });
      while (progress.iteration < 1) { await new Promise((resolve) => setTimeout(resolve, 5)); progress = service.status(progress.solveId); }
      process.on('message', (how) => { if (how === 'aborted') process.abort(); else clearInterval(hold); process.disconnect(); });
      process.send({ pid: await solver.childPid, state: progress.state });
    `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    t.after(() => { parent.kill('SIGKILL'); });
    const [{ pid, state }] = await reported(parent);
    assert.equal(state, 'running');
    assert.equal(alive(pid), true);
    const ended = once(parent, 'exit');
    // 'ended': the solve is not stopped and nothing is disposed of; the parent has nothing left to do, and goes.
    if (how === 'killed') parent.kill('SIGKILL'); else parent.send(how);
    const [code] = await ended;
    if (how === 'ended') assert.equal(code, 0, 'a running solve does not hold the process');
    const took = await goneWithin(pid);
    assert.notEqual(took, null, 'the child is gone');
    t.diagnostic(`gone ${Math.round(took)} ms after its parent`);
    const service = createLabService({ storeDir });
    t.after(() => service.dispose());
    const { spotId } = await service.spot({ ...spot, tree: 'light' }, () => {});
    let progress = await service.solve({ spotId, iterations: 2 });
    while (progress.state === 'running') { await sleep(5); progress = service.status(progress.solveId); }
    assert.equal(progress.state, 'done');
  });
}

test('a child that cannot be ended, with a message on its way that it never reads, does not hold the process, and goes with it', async (t) => {
  const busy = childFile("serve(); process.on('message', (message) => { if (message.type === 'spin') { process.send({ spinning: true }); for (const end = Date.now() + 60_000; Date.now() < end;); } });");
  const parent = spawn(process.execPath, [fileURLToPath(script(`
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    const hold = setInterval(() => {}, 1000);
    setTimeout(() => process.exit(3), ${MORTAL_MS}).unref();
    // Neither signalled nor cut off at its pipe by its relay: nothing of the solver holds this process all the same.
    const solver = startLabSolver({ file: new URL(${JSON.stringify(busy.href)}), relay: new URL(${JSON.stringify(RELAY_ENTRY.href)}), spawnModule: ${JSON.stringify(`${relaySpawn}?channel=unkillable-${process.pid}&mode=unkillable`)} });
    solver.unref();
    solver.postMessage({ type: 'spin' });
    solver.once('message', async () => {
      // The end is asked for once the relay is in the middle of writing the ballast (not written whole: the child does
      // not read), and not before: an end asked first would leave nothing on its way. This process stays until the relay
      // has closed the child's channel (the write still on its way), the one thing left to it here: it does not end
      // before that (whatever else would let it go), so a relay that did not close it leaves it waiting.
      const notes = new BroadcastChannel(${JSON.stringify(`unkillable-${process.pid}`)});
      let disconnected;
      const closed = new Promise((resolve) => { disconnected = resolve; });
      const writing = new Promise((resolve) => { notes.onmessage = ({ data }) => {
        if (data?.writing?.includes('ballast') && data.whole === false) resolve();
        if (data?.disconnected) disconnected();
      }; });
      solver.postMessage({ ballast: 'x'.repeat(1 << 24) });
      await writing;
      void solver.terminate();
      await closed;
      notes.close();
      process.send({ pid: await solver.childPid }, () => { process.disconnect(); clearInterval(hold); });
    });
  `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { parent.kill('SIGKILL'); });
  const ended = once(parent, 'exit');
  const [{ pid }] = await reported(parent);
  assert.equal(await within(ended), true, 'the process has nothing left to do, and ends');
  assert.deepEqual(await ended, [0, null]);
  assert.notEqual(await goneWithin(pid), null);
});

// The way out of the study service (tools/study-service.js stop): it closes its listener, whose lab ends its solver, and
// goes on when that end cannot be confirmed (#359 has the rest of the stop, given that rejection). Here the end really
// cannot be confirmed (the relay's handle neither signals nor closes the pipe): the close says so (LAB_FAILED) once the
// listener is closed, nothing of the solver holds the process, and the child goes with it. The solve has stopped first:
// a child still solving would end by itself at its next progress event, whose write the cut channel refuses.
test('a listener closed, as the study service stops, with a solver child whose end cannot be confirmed: LAB_FAILED once it is closed, the process ends by itself, the child with it', async (t) => {
  const storeDir = createOwnedTempDir('lab-solver-process');
  const parent = spawn(process.execPath, [fileURLToPath(script(`
    import { createLabService, LAB_LIMITS } from ${JSON.stringify(tool('lab-service.js'))};
    import { startDrillServer } from ${JSON.stringify(tool('drill-server.js'))};
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    const hold = setInterval(() => {}, 1000);
    setTimeout(() => process.exit(3), ${MORTAL_MS}).unref();
    let solver = null;
    const storeDir = ${JSON.stringify(storeDir)};
    const labService = createLabService({ storeDir, limits: { ...LAB_LIMITS, terminateMs: 300 },
      createWorker: () => (solver = startLabSolver({ file: new URL(${JSON.stringify(childFile().href)}), relay: new URL(${JSON.stringify(RELAY_ENTRY.href)}), spawnModule: ${JSON.stringify(`${relaySpawn}?channel=unconfirmed-${process.pid}&mode=unkillable`)} })) });
    const handle = await startDrillServer({ storeDir, token: 't'.repeat(32), labService, labEnabled: true });
    const call = async (route, body) => (await (await fetch('http://127.0.0.1:' + handle.port + route, { method: 'POST', headers: { 'x-drill-token': 't'.repeat(32), 'content-type': 'application/json' }, body: JSON.stringify(body) })).json());
    const { spotId } = await call('/api/lab/spot', ${JSON.stringify({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' })});
    let { solve } = await call('/api/lab/solve', { spotId, iterations: 20 });
    while (solve.state === 'running') {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      ({ solve } = await (await fetch('http://127.0.0.1:' + handle.port + '/api/lab/solve?id=' + solve.solveId, { headers: { 'x-drill-token': 't'.repeat(32) } })).json());
    }
    const pid = await solver.childPid;
    let code = null;
    try { await handle.close(); } catch (error) { code = error.code; }
    process.send({ pid, code, state: solve.state, listening: handle.server.listening }, () => { process.disconnect(); clearInterval(hold); });
  `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { parent.kill('SIGKILL'); });
  const ended = once(parent, 'exit');
  const [{ pid, code, state, listening }] = await reported(parent);
  assert.deepEqual([code, listening, typeof pid, state], ['LAB_FAILED', false, 'number', 'done']);
  assert.equal(await within(ended), true, 'nothing of the solver holds the process');
  assert.deepEqual(await ended, [0, null]);
  assert.notEqual(await goneWithin(pid), null, 'its child goes with it');
});

test('before the watching thread is at its read the loss of the channel ends the child; from then on only the pipe does, and the relay ends a child it cannot reach', async (t) => {
  const silent = script('setTimeout(() => {}, 60_000);');
  const waits = `serve({ watch: new URL(${JSON.stringify(silent.href)}) });`;
  // A relay that cannot end it (the relay ends a child whose channel is gone, below): what ends it is the child itself.
  const early = await solverHere(t, { mode: 'unkillable', file: childFile(`process.send({ here: true }); ${waits}`) });
  await early.until((message) => message.here);
  early.tell('disconnect');
  assert.equal(await within(early.exited), true);
  assert.ok(early.ended());
  // Lost before the child looked: the news of it has come and gone by then.
  const before = await solverHere(t, { mode: 'unkillable', file: childFile(`await new Promise((resolve) => process.send({ here: true }, resolve)); process.disconnect(); await new Promise((resolve) => process.once('disconnect', resolve)); ${waits}`) });
  assert.equal(await within(before.exited), true);
  assert.ok(before.ended());
  // The relay ends a child whose channel is gone (below); here it cannot, so what the child does is seen.
  const armed = await solverHere(t, { mode: 'unkillable' });
  armed.solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 2 });
  await armed.until((message) => message.event === 'done');
  armed.tell('disconnect');
  assert.equal(await within(armed.exited, 500), false, 'nothing but the pipe says that the parent is gone');
  armed.tell('destroy-pipe');
  assert.equal(await within(armed.exited), true);
  assert.ok(armed.ended());
  // Its channel gone while it lives, no one can reach it: the relay ends it, and the lab hears an exit without an end.
  const cut = await solverHere(t);
  cut.solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 2 });
  await cut.until((message) => message.event === 'done');
  cut.tell('disconnect');
  assert.equal(await within(cut.exited), true);
  assert.equal(alive(cut.pid), false);
});

test('nothing is solved before the watching thread is at its read; one that never gets there ends the solve in time', async (t) => {
  const silent = script('setTimeout(() => {}, 60_000);');
  // Says so when it asks a solver thread for anything, whatever it answers.
  const file = childFile(`
    const { Worker } = await import('node:worker_threads');
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function post(...args) { process.send({ event: 'asked' }); return postMessage.apply(this, args); };
    serve({ watch: new URL(${JSON.stringify(silent.href)}) });`);
  const workers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), limits: { ...LAB_LIMITS, replyMs: 1500 },
    createWorker: () => { const solver = startLabSolver({ file: workers.length ? childFile() : file }); const heard = []; solver.on('message', (message) => heard.push(message)); workers.push({ solver, heard }); return solver; } });
  t.after(() => service.dispose());
  const { spotId } = await service.spot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' }, () => {});
  const refused = assert.rejects(service.solve({ spotId, iterations: 3 }), { code: 'LAB_FAILED' });
  await waitFor(() => workers.length === 1);
  const pid = await workers[0].solver.childPid;
  await sleep(1200);
  assert.equal(alive(pid), true, 'it is there, and waits');
  await refused;
  assert.deepEqual(workers[0].heard, []);
  assert.notEqual(await goneWithin(pid), null);
});

test('whatever goes wrong in the child ends it: an error nobody caught, a promise nobody handled, the watching thread', async (t) => {
  const dies = script("setTimeout(() => { throw new Error('injected'); }, 50); import('node:worker_threads').then(({ parentPort }) => parentPort.postMessage('armed'));");
  const leaves = script("import { parentPort } from 'node:worker_threads'; parentPort.postMessage('armed');");
  const cases = {
    'an uncaught error': "serve(); process.on('message', () => { throw new Error('injected'); });",
    'an unhandled rejection': "serve(); process.on('message', () => { void Promise.reject(new Error('injected')); });",
    'a watching thread that fails': `serve({ watch: new URL(${JSON.stringify(dies.href)}) });`,
    'a watching thread that ends': `serve({ watch: new URL(${JSON.stringify(leaves.href)}) });`,
  };
  for (const [label, body] of Object.entries(cases)) {
    const { solver, exited, ended } = await solverHere(t, { file: childFile(body) });
    solver.postMessage({ id: 1, type: 'status' });
    assert.equal(await within(exited), true, label);
    assert.ok(ended(), label);
  }
});

// The solver thread of this child is asked for something it does not know instead of its fifth iteration: that
// iteration fails. What says so stands behind more than the channel holds.
const FAILS = `
  const { Worker } = await import('node:worker_threads');
  const { postMessage } = Worker.prototype;
  let asked = 0;
  Worker.prototype.postMessage = function post(message, transfer) {
    const fails = (message?.type === 'iterate' && (asked += 1) >= 5);
    if (fails) for (let k = 0; k < 8; k += 1) process.send({ ballast: 'x'.repeat(1 << 20) });
    return postMessage.call(this, fails ? { ...message, type: 'nonsense' } : message, transfer);
  };
  `;
test('a solve that fails says how far it was, behind all it said before; its process stays, answering, until it is ended', async (t) => {
  const { solver, pid, until, exited, heard, errors } = await solverHere(t, { file: childFile(`${FAILS} serve();`) });
  solver.postMessage({ ...START, workers: 1, active: 1 });
  await until((message) => message.id === 1);
  // This thread does not look for a while: the child fails meanwhile, and what it says waits to be told.
  blockFor(1500);
  const failed = await until((message) => message.event && message.event !== 'progress');
  assert.deepEqual([failed.event, failed.code, failed.status.running, failed.status.iteration, failed.status.stopped], ['failed', 'SOLVER_INTERNAL', false, 4, 'failed']);
  assert.equal(heard.filter((message) => message.ballast).length, 8, 'what it said before the failure came first');
  // It does not go by itself, as the worker thread did not.
  await sleep(1000);
  solver.postMessage({ id: 9, type: 'status' });
  assert.deepEqual((await until((message) => message.id === 9)).result.status, failed.status);
  assert.deepEqual([alive(pid), errors], [true, []]);
  await solver.terminate();
  assert.equal(await exited, heard.length, 'its end is the last thing heard of it');
  assert.equal(heard.filter((message) => message.event === 'failed').length, 1);
});

test('the child says what it has to in order, one message at a time; refusals are counted until nothing waits, past a few it ends', async () => {
  const sent = [];
  const ends = [];
  let done = null;
  const refused = (code) => Object.assign(new Error('injected'), { code });
  const outbox = (limits = { tries: 2, everyMs: 5 }) => createOutbox({ send: (message, callback) => { sent.push(message); done = callback; }, end: () => ends.push(sent.at(-1)), limits });
  let post = outbox();
  post(1);
  post(2);
  assert.deepEqual(sent, [1], 'the next waits for the last');
  const first = done;
  first(null);
  first(refused('ENOMEM'));
  assert.deepEqual(sent, [1, 2], 'a callback is heard once');
  done(refused('ENOMEM'));
  post(3);
  assert.deepEqual(sent, [1, 2], 'not at once');
  await sleep(30);
  assert.deepEqual(sent, [1, 2, 2], 'the same one again, the later one behind it');
  done(null);
  assert.deepEqual(sent, [1, 2, 2, 3]);
  // The refusal of the one before still counts while this one waited behind it: two more, and that is past the limit.
  done(refused('ENOMEM'));
  await sleep(30);
  assert.deepEqual([sent, ends], [[1, 2, 2, 3, 3], []]);
  done(refused('ENOMEM'));
  post(4);
  await sleep(30);
  assert.deepEqual([sent, ends], [[1, 2, 2, 3, 3], [3]], 'the end, and nothing after it');
  // Once nothing waits, the count starts again.
  sent.length = 0;
  ends.length = 0;
  post = outbox();
  post(1);
  for (let k = 0; k < 2; k += 1) { done(refused('ENOMEM')); await sleep(30); }
  done(null);
  post(2);
  for (let k = 0; k < 2; k += 1) { done(refused('ENOMEM')); await sleep(30); }
  done(null);
  assert.deepEqual([sent, ends], [[1, 1, 1, 2, 2, 2], []]);
  // Refused because the parent's end is gone: no use trying again.
  for (const code of ['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']) {
    sent.length = 0;
    ends.length = 0;
    post = outbox();
    post(code);
    done(refused(code));
    await sleep(30);
    assert.deepEqual([sent, ends], [[code], [code]], code);
  }
  // A send that throws is refused alike.
  sent.length = 0;
  ends.length = 0;
  post = createOutbox({ send: (message) => { sent.push(message); throw refused('EPIPE'); }, end: () => ends.push('end'), limits: SEND_LIMITS });
  post('x');
  assert.deepEqual([sent, ends], [['x'], ['end']]);
});

test('with the limits the child has, a backlog refused as often as they allow all leaves within them, and one refusal more ends the child', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refused = () => Object.assign(new Error('injected'), { code: 'ENOMEM' });
  // Eight answers waiting at once (a burst of stops), each refused up to three times while `budget` lasts.
  const backlog = (budget) => {
    const written = [];
    const ends = [];
    let left = budget;
    const refusals = new Map();
    let now = 0;
    const post = createOutbox({ limits: SEND_LIMITS, end: () => ends.push(now), send: (message, callback) => {
      const times = refusals.get(message) ?? 0;
      if (left > 0 && times < 3) { left -= 1; refusals.set(message, times + 1); callback(refused()); return; }
      written.push([message, now]);
      callback(null);
    } });
    for (let n = 1; n <= 8; n += 1) post(n);
    while (now < 60_000 && written.length < 8 && ends.length === 0) { now += SEND_LIMITS.everyMs; t.mock.timers.tick(SEND_LIMITS.everyMs); }
    return { written, ends };
  };
  // The numbers the docs give (ARCHITECTURE.md).
  assert.deepEqual({ ...SEND_LIMITS }, { tries: 20, everyMs: 250 });
  const within = backlog(SEND_LIMITS.tries);
  assert.deepEqual(within.written.map(([n]) => n), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(within.ends, []);
  const last = within.written.at(-1)[1];
  assert.ok(last <= SEND_LIMITS.tries * SEND_LIMITS.everyMs, `the last left after ${last} ms`);
  // The service waits for an answer that long and no more: the child has given up well before.
  assert.ok(SEND_LIMITS.tries * SEND_LIMITS.everyMs <= LAB_LIMITS.replyMs / 2, 'it has given up well before the service would');
  const past = backlog(SEND_LIMITS.tries + 1);
  assert.equal(past.ends.length, 1);
  assert.ok(past.written.length < 8, 'what waited behind it never left');
  assert.ok(past.ends[0] <= SEND_LIMITS.tries * SEND_LIMITS.everyMs, `it ended after ${past.ends[0]} ms`);
});

test('a write of the failure refused before a byte left gets through when tried again; refused for good, the child ends without it', async (t) => {
  // The child's own process.send refuses the failure, once or for good; the child sends as it does in the lab.
  const refusing = (always) => childFile(`${FAILS}
    const send = process.send.bind(process);
    let refused = 0;
    process.send = (message, done) => {
      if (message?.event === 'failed' && (${always} || refused === 0)) { refused += 1; setImmediate(() => done(Object.assign(new Error('injected'), { code: 'ENOMEM' }))); return true; }
      return send(message, done);
    };
    serve();`);
  const once = await solverHere(t, { file: refusing(false) });
  once.solver.postMessage({ ...START, workers: 1, active: 1 });
  assert.equal((await once.until((message) => message.event === 'failed')).status.iteration, 4);
  assert.equal(alive(once.pid), true);
  const always = await solverHere(t, { file: refusing(true) });
  always.solver.postMessage({ ...START, workers: 1, active: 1 });
  assert.equal(await within(always.exited), true);
  assert.deepEqual([always.heard.some((message) => message.event === 'failed'), always.ended()], [false, true]);
});

// The places where a solve asks for large arrays, and a heap that fills up: a solver thread of its own, in which the
// copy of the storage does not get what it needs.
//
// A full heap is told by the thread (ERR_WORKER_OUT_OF_MEMORY: outcome ①) or, where V8 cannot turn it into the thread's
// end, ends the whole child (FatalProcessOutOfMemory, a SIGABRT: outcome ②; seen on Linux Node 22, d14). Both are a failed
// solve, and the study service goes on. In main, whose solver thread ran in the study service's own process, ② ended the
// study service. Which outcome came is decided by what comes first, what the child says of the solve's end or the child's
// end, and said in a diagnostic line; anything else (neither within the bound, another code, the service not answering)
// fails. The last case has ② on every platform: the child is aborted, by the test, where V8 would end it.
test('a solver thread that runs out of memory is a solve that failed like any other: the thread says so (①), or V8 ends the whole child for it (②); the study service goes on, and the next solve is a new child\'s', async (t) => {
  const TOKEN = 'lab-solver-process-http';
  const TURN = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' };
  const cases = [
    ['its heap is full', 'const hoard = []; for (;;) hoard.push([hoard.length]);', ['①', '②']],
    // A length no array can have: the RangeError every system throws alike.
    ['an array cannot be made (the thread says so)', 'Object.getPrototypeOf(Int8Array.prototype).slice = () => new Float64Array(Number.MAX_SAFE_INTEGER);', ['①']],
    ['the child is aborted where V8 would end it', 'parentPort.postMessage({ abortChild: true }); return;', ['②']],
  ];
  for (const [label, body, outcomes] of cases) {
    // Comes in when the thread is asked for the copy, before the thread's own handler.
    const thread = script(`
      import { parentPort } from 'node:worker_threads';
      const on = parentPort.on.bind(parentPort);
      parentPort.on = (type, listener) => on(type, (message) => { if (message?.type === 'copy') { ${body} } return listener(message); });
      await import(${JSON.stringify(tool('solver-worker-thread.js'))});`);
    const failing = childFile(`
      const threads = (await import('node:worker_threads')).default;
      const { Worker } = threads;
      threads.Worker = class extends Worker {
        constructor(file, options) {
          if (!options.workerData.role) { super(file, options); return; }
          super(new URL(${JSON.stringify(thread.href)}), { ...options, resourceLimits: { maxOldGenerationSizeMb: 48 } });
          // Before the child's own listener: what V8 does when it cannot go on.
          this.on('message', (message) => { if (message?.abortChild) process.abort(); });
          this.on('error', (error) => process.send({ thread: error.code }));
        }
      };
      (await import('node:module')).syncBuiltinESMExports();
      serve();`);
    const store = createOwnedTempDir('lab-solver-process');
    const made = [];
    const service = createLabService({ storeDir: store, threads: () => 1, limits: { ...LAB_LIMITS, goalShare: 0 },
      createWorker: () => {
        assert.ok(made.every(({ solver }) => goneFor(solver)), 'never two at once');
        // (Its standard error is read: what a wait that ran out says, the end of it included.)
        const relay = relayed({ stderr: true });
        const solver = startLabSolver({ file: made.length ? childFile() : failing, relay: RELAY_ENTRY, spawnModule: relay.spawnModule });
        const one = { solver, relay, heard: [], errors: [], exited: null };
        one.exited = new Promise((resolve) => { solver.once('exit', resolve); });
        solver.on('message', (message) => one.heard.push(message));
        solver.on('error', (error) => one.errors.push(error));
        made.push(one);
        return solver;
      } });
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
    t.after(async () => {
      await handle.close();
      await service.dispose();
      for (const { solver, relay } of made) { await within(solver.terminate()); relay.close(); }
    });
    const http = async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, body ? { method: 'POST',
        headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body) }
        : { headers: { 'x-drill-token': TOKEN, connection: 'close' } });
      return [response.status, await response.json()];
    };
    /** What was seen of the first child by now, for a failure to say. */
    const seen = () => {
      const { solver, heard, errors, relay } = made[0];
      const err = relay.stderr();
      return [
        `the child ${solver.child.exit ? `ended (code ${solver.child.exit.code}, signal ${solver.child.exit.signal})` : 'not seen to end'}`,
        `${heard.length} messages, the last: ${heard.slice(-2).map((message) => JSON.stringify(message, (key, value) => (key === 'status' ? undefined : value)).slice(0, 120)).join('; ') || 'none'}`,
        `solver errors: ${errors.map((error) => error?.code).join(', ') || 'none'}`,
        `the child's standard error${err ? ` (${err.bytes} bytes, ${err.complete ? 'read to its end' : 'not read to its end yet'}): ${JSON.stringify(err.stderr.split('\n').filter(Boolean).slice(-4).join('\n').slice(-600))}` : ': nothing'}`,
      ].join('; ');
    };
    const { spotId } = await service.spot(TURN, () => {});
    const [posted, first] = await http('solve', { spotId, iterations: 3 });
    assert.equal(posted, 200, `${label}: ${JSON.stringify(first)}`);
    const { solveId } = first.solve;
    const one = made[0];
    const pid = await one.solver.childPid;
    const ended = (message) => message.event && message.event !== 'progress';
    // Whichever comes first: what the child says of the solve's end, or the child's end.
    let outcome = null;
    for (const start = performance.now(); !outcome; await sleep(5)) {
      if (one.heard.some(ended)) outcome = '①';
      else if (one.errors.length || one.solver.child.exit) outcome = '②';
      else if (performance.now() - start >= BOUND_MS) assert.fail(`${label}: neither the solve's end nor the child's within ${BOUND_MS} ms (${seen()})`);
    }
    assert.ok(outcomes.includes(outcome), `${label}: outcome ${outcome}, not one of ${outcomes.join(' ')} (${seen()})`);
    if (outcome === '①') {
      const failed = one.heard.find(ended);
      assert.deepEqual([failed.event, failed.code, failed.status.iteration, failed.status.stopped], ['failed', 'SOLVER_INTERNAL', 3, 'failed'], `${label} (${seen()})`);
      assert.equal(one.heard.some((message) => message.thread === 'ERR_WORKER_OUT_OF_MEMORY'), label.startsWith('its heap'), label);
    } else {
      // Its end seen, as an end by a signal (on Windows, which has no signals, an exit code other than 0); the solver
      // says so, as a worker that died does, and nothing of the solve's end was said.
      assert.equal(await within(one.exited), true, `${label}: the solver ended (${seen()})`);
      const { code, signal } = one.solver.child.exit;
      if (process.platform === 'win32') assert.ok(signal === null && Number.isInteger(code) && code !== 0, `${label}: ${code} ${signal}`);
      else assert.ok(code === null && typeof signal === 'string', `${label}: ${code} ${signal}`);
      assert.deepEqual(one.errors.map((error) => error?.code), ['LAB_CHILD_ENDED'], `${label} (${seen()})`);
      assert.equal(one.heard.some(ended), false, `${label}: no end of the solve was said`);
      assert.notEqual(await goneWithin(pid), null, `${label}: it is gone`);
    }
    // The study service goes on, over HTTP: the solve failed, a question of it fails, and the next solve is a new child's.
    const status = async (id) => {
      for (const start = performance.now(); ; await sleep(5)) {
        const [code, answer] = await http(`solve?id=${id}`);
        assert.equal(code, 200, `${label}: ${JSON.stringify(answer)}`);
        if (answer.solve.state !== 'running') return answer.solve;
        assert.ok(performance.now() - start < BOUND_MS, `${label}: the service hears its end (${seen()})`);
      }
    };
    assert.equal((await status(solveId)).state, 'failed', label);
    assert.deepEqual(await http('node', { solveId, path: [] }), [500, { ok: false, code: 'LAB_FAILED' }], label);
    assert.deepEqual([one.errors.length > 0, alive(pid)], outcome === '①' ? [false, true] : [true, false], `${label}: the child stays only while it can answer`);
    const [again, next] = await http('solve', { spotId, iterations: 3 });
    assert.equal(again, 200, `${label}: ${JSON.stringify(next)}`);
    const done = await status(next.solve.solveId);
    assert.deepEqual([done.state, done.iteration, made.length, done.solveId === solveId], ['done', 3, 2, false], label);
    assert.notEqual(await made[1].solver.childPid, pid, `${label}: another process`);
    assert.equal(goneFor(one.solver), true, `${label}: the first child is gone`);
    const how = one.solver.child.exit;
    t.diagnostic(`out of memory, ${label}: outcome ${outcome}${outcome === '②' ? ` (the child ended: code ${how.code}, signal ${how.signal})` : ''} (${process.platform}, Node ${process.versions.node})`);
  }
});

test('a solve that failed stays: a stop and a question sent before the failure was heard are answered', async (t) => {
  const { solver, pid, until, heard, errors } = await solverHere(t, { file: childFile(`${FAILS} serve();`) });
  solver.postMessage({ ...START, workers: 1, active: 1 });
  await until((message) => message.ballast); // the iteration that fails is under way
  solver.postMessage({ id: 2, type: 'stop' });
  solver.postMessage({ id: 3, type: 'node', path: [] });
  const stop = await until((message) => message.id === 2);
  assert.deepEqual([stop.ok, stop.result.status.running, stop.result.status.stopped, stop.result.status.iteration], [true, false, 'failed', 4]);
  assert.equal((await until((message) => message.id === 3)).code, 'LAB_FAILED');
  assert.deepEqual(heard.flatMap(({ id, event }) => (event === 'failed' ? [event] : id > 1 ? [id] : [])), ['failed', 2, 3]);
  await sleep(300);
  assert.deepEqual([alive(pid), errors], [true, []], 'until it is ended');
});

test('through the service a solve that fails is told of whole, and the next solve ends its process and is another one\'s', async (t) => {
  const solvers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), threads: () => 1, limits: { ...LAB_LIMITS, goalShare: 0 },
    createWorker: () => { assert.ok(solvers.every(goneFor), 'never two at once'); const solver = startLabSolver({ file: childFile(solvers.length ? undefined : `${FAILS} serve();`) }); solvers.push(solver); return solver; } });
  t.after(() => service.dispose());
  const { spotId } = await service.spot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' }, () => {});
  let progress = await service.solve({ spotId, iterations: 30 });
  while (progress.state === 'running') { await sleep(2); progress = service.status(progress.solveId); }
  assert.deepEqual([progress.state, progress.running, progress.stopped, progress.iteration, progress.measuredAt], ['failed', false, 'failed', 4, null]);
  await assert.rejects(service.node({ solveId: progress.solveId, path: [] }, () => {}), { code: 'LAB_FAILED' });
  assert.equal(alive(await solvers[0].childPid), true);
  let again = await service.solve({ spotId, iterations: 3 });
  assert.equal(goneFor(solvers[0]), true);
  while (again.state === 'running') { await sleep(2); again = service.status(again.solveId); }
  assert.deepEqual([again.state, again.iteration, solvers.length, again.solveId === progress.solveId], ['done', 3, 2, false]);
});

test('a child asked to end while what it said is still on its way: its end comes once, after all that was told, and it is gone', async (t) => {
  const { solver, pid, until, exited, exits, heard, errors } = await solverHere(t, { file: childFile(`${FAILS} serve();`) });
  solver.postMessage({ ...START, workers: 1, active: 1 });
  await until((message) => message.id === 1);
  // This thread does not look for a while: the child fails meanwhile, and its 8 MiB and its failure are on their way.
  blockFor(1500);
  const ended = solver.terminate();
  assert.equal(await within(ended), true, 'it ends');
  const told = await exited;
  await sleep(50);
  assert.equal(heard.length, told, 'nothing after its end');
  assert.deepEqual([alive(pid), errors, exits()], [false, [], 1], 'gone, no error, one end');
});

// A child whose solver thread is at its fifth iteration when the child dies of an error nobody caught.
const THROWS = `
  const { Worker } = await import('node:worker_threads');
  const { postMessage } = Worker.prototype;
  let asked = 0;
  Worker.prototype.postMessage = function post(message, transfer) {
    if (message?.type === 'iterate' && (asked += 1) === 5) setImmediate(() => { throw new Error('injected'); });
    return postMessage.call(this, message, transfer);
  };
  `;
test('through the service a child that dies of an error nobody caught fails its solve, and the next solve is another child\'s', async (t) => {
  const solvers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), threads: () => 1, limits: { ...LAB_LIMITS, goalShare: 0 },
    createWorker: () => { assert.ok(solvers.every(goneFor), 'never two at once'); const solver = startLabSolver({ file: childFile(solvers.length ? undefined : `${THROWS} serve();`) }); solvers.push(solver); return solver; } });
  t.after(() => service.dispose());
  const { spotId } = await service.spot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' }, () => {});
  let progress = await service.solve({ spotId, iterations: 30 });
  for (const start = performance.now(); progress.state === 'running'; progress = service.status(progress.solveId)) {
    assert.ok(performance.now() - start < BOUND_MS, 'its end is heard');
    await sleep(2);
  }
  assert.equal(progress.state, 'failed');
  assert.equal(await goneWithin(await solvers[0].childPid) !== null, true, 'it ended itself');
  assert.ok(endedItself(solvers[0].child.exit));
  await assert.rejects(service.node({ solveId: progress.solveId, path: [] }, () => {}), { code: 'LAB_FAILED' });
  let again = await service.solve({ spotId, iterations: 3 });
  while (again.state === 'running') { await sleep(2); again = service.status(again.solveId); }
  assert.deepEqual([again.state, again.iteration, solvers.length, again.solveId === progress.solveId], ['done', 3, 2, false]);
});

test('through the service, a child whose end is not seen keeps new solves out, asked again each time; its late exit lets them in', async (t) => {
  // A child that is no process: it answers a start, is signalled as often as it is asked, and ends when the test says.
  const relays = [];
  const solvers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), threads: () => 1, limits: { ...LAB_LIMITS, terminateMs: 50 },
    createWorker: () => {
      const relay = relayed({ mode: 'answering' });
      const solver = startLabSolver({ relay: RELAY_ENTRY, spawnModule: relay.spawnModule });
      relays.push(relay);
      solvers.push({ solver, exited: new Promise((resolve) => { solver.once('exit', resolve); }) });
      return solver;
    } });
  t.after(() => { for (const relay of relays) relay.close(); });
  const codeOf = (promise) => promise.then(() => null, (error) => error.code);
  const kills = (k) => relays[k].notes.filter((note) => note.kill === 'SIGKILL').length;
  const river = (board) => ({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board, tree: 'light' });
  const first = await service.spot(river(['Ks', '9d', '4c', '7h', '2s']), () => {});
  const second = await service.spot(river(['Qs', '8d', '3c', '7h', '2s']), () => {});
  const a = await service.solve({ spotId: first.spotId });
  assert.equal(a.state, 'running');
  assert.equal(await codeOf(service.solve({ spotId: second.spotId, replace: a.solveId })), 'LAB_STUCK');
  await waitFor(() => kills(0) === 1);
  assert.equal(relays.length, 1, 'signalled, its end not seen: nothing beside it');
  assert.equal(await codeOf(service.solve({ spotId: second.spotId })), 'LAB_STUCK');
  await waitFor(() => kills(0) === 2);
  assert.equal(relays.length, 1, 'asked again by the next request');
  // Its end comes late: from then on the lab starts the next child.
  relays[0].tell('exit');
  await solvers[0].exited;
  const b = await service.solve({ spotId: second.spotId });
  assert.deepEqual([b.state, relays.length], ['running', 2]);
  // Closing with a child whose end is not seen says so; once it is seen, closing succeeds.
  assert.equal(await codeOf(service.dispose()), 'LAB_FAILED');
  relays[1].tell('exit');
  await solvers[1].exited;
  assert.equal(await codeOf(service.dispose()), null);
  assert.deepEqual([kills(0), kills(1) >= 1], [2, true]);
});

test('a child of another protocol, or a module only imported, does nothing', async (t) => {
  const other = spawn(process.execPath, [fileURLToPath(new URL('../tools/lab-solver-child.js', import.meta.url)), CHILD_FLAG, `${CHILD_PROTOCOL}0`], childSpawnOptions({ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => { other.kill('SIGKILL'); });
  const heard = [];
  other.on('message', (message) => heard.push(message));
  other.send(START, () => {});
  assert.equal(await within(once(other, 'exit')), true);
  assert.deepEqual([heard, endedItself({ code: other.exitCode, signal: other.signalCode })], [[], true]);
  const imported = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(tool('lab-solver-child.js'))}); await import(${JSON.stringify(tool('lab-solver-watch.js'))});`], childSpawnOptions({ stdio: 'ignore' }));
  t.after(() => { imported.kill('SIGKILL'); });
  assert.deepEqual(await once(imported, 'exit'), [0, null]);
});

test('a solver thread lost while the solve stands still changes nothing that is seen; the next request to go on fails at its first iteration; the child stays', async (t) => {
  const { solver, pid, until, heard } = await solverHere(t, { file: childFile(`
    const { Worker } = await import('node:worker_threads');
    const { postMessage } = Worker.prototype;
    const solvers = new Set();
    Worker.prototype.postMessage = function post(...args) { solvers.add(this); return postMessage.apply(this, args); };
    process.on('message', (message) => {
      if (message.type !== 'lose') return;
      const [lost] = solvers;
      lost.once('exit', () => process.send({ lost: true }));
      void lost.terminate();
    });
    serve();`) });
  solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 3, workers: 1, active: 1 });
  const done = await until((message) => message.event === 'done');
  solver.postMessage({ type: 'lose' });
  await until((message) => message.lost);
  await sleep(300);
  solver.postMessage({ id: 2, type: 'status' });
  assert.deepEqual((await until((message) => message.id === 2)).result.status, done.status, 'as it stood');
  solver.postMessage({ id: 3, type: 'node', path: [] });
  const node = await until((message) => message.id === 3);
  assert.deepEqual([node.ok, node.result.status.revision], [true, 3], 'answered from the copy laid down when it stopped');
  solver.postMessage({ type: 'threads', active: 1 });
  assert.equal(heard.some((message) => message.event === 'failed'), false);
  solver.postMessage({ id: 4, type: 'more', target: 6, deadlineMs: 1e9 });
  assert.equal((await until((message) => message.id === 4)).ok, true);
  const failed = await until((message) => message.event === 'failed');
  assert.deepEqual([failed.code, failed.status.iteration, failed.status.stopped], ['SOLVER_INTERNAL', 3, 'failed']);
  await sleep(300);
  assert.equal(alive(pid), true, 'until it is ended');
});

// ---- the relay ------------------------------------------------------------------------------------------------------

test('the relay computes nothing: its thread is idle while the child solves', async (t) => {
  const { solver, until } = await solverHere(t, { file: undefined });
  solver.postMessage(START);
  await until((message) => message.event === 'progress');
  const before = solver.performance.eventLoopUtilization();
  await sleep(1500);
  const { utilization } = solver.performance.eventLoopUtilization(before);
  t.diagnostic(`the relay's thread was busy ${(utilization * 100).toFixed(2)}% of the time while the child solved`);
  assert.ok(utilization < 0.1, String(utilization));
});

// A thread's end does not close the pipes of a child it started (Linux, macOS; on Windows it does): only the end of the
// process does. The thread is ended from outside (nothing in the lab does that), or ends between asking for the child
// and saying its pid.
test('a relay whose thread ends before its child is not taken for a solver that ended: trouble is said, never an end, and the child goes with the process', async (t) => {
  for (const how of ['stopped', 'right after asking for the child']) {
    const channel = `lab-relay-lost-${process.pid}-${how.length}`;
    const spawnModule = how === 'stopped' ? null : `${relaySpawn}?${new URLSearchParams({ channel, mode: 'thread-ends' })}`;
    const parent = spawn(process.execPath, [fileURLToPath(script(`
      import { Worker } from 'node:worker_threads';
      import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
      const hold = setInterval(() => {}, 1000);
      setTimeout(() => process.exit(3), ${MORTAL_MS}).unref();
      const said = [];
      const heard = new BroadcastChannel(${JSON.stringify(channel)});
      const told = new Promise((resolve) => { heard.onmessage = ({ data }) => { if (data?.pid) resolve(data.pid); }; });
      const solver = startLabSolver({ file: new URL(${JSON.stringify(childFile().href)}), ...(${JSON.stringify(spawnModule)} === null ? {} : { relay: new URL(${JSON.stringify(RELAY_ENTRY.href)}), spawnModule: ${JSON.stringify(spawnModule)} }) });
      solver.on('error', (error) => said.push(error.code));
      solver.on('exit', () => said.push('exit'));
      let ended = false;
      let pid;
      if (${JSON.stringify(how)} === 'stopped') {
        pid = await solver.childPid;
        void Worker.prototype.terminate.call(solver);
      } else pid = await told;
      heard.close();
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      void solver.terminate().then(() => { ended = true; });
      // Asked again and again (a service retrying), it hands out a promise of its own each time: nothing piles up behind
      // an end that will not be seen.
      const asked = Array.from({ length: 20 }, () => solver.terminate());
      const fresh = new Set(asked).size;
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      let there = true;
      try { process.kill(pid, 0); } catch { there = false; }
      process.send({ pid, said, ended, there, fresh }, () => { clearInterval(hold); process.disconnect(); });
    `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    t.after(() => { parent.kill('SIGKILL'); });
    const [{ pid, said, ended, there, fresh }] = await reported(parent);
    assert.deepEqual([said, ended], [['LAB_RELAY_LOST'], false], `${how}: its child is not known to be gone, so nothing says the solver ended`);
    assert.equal(fresh, 20, `${how}: once the relay is lost, each ask gets a promise of its own`);
    if (process.platform !== 'win32') assert.equal(there, true, `${how}: its child is still there`);
    const took = await goneWithin(pid);
    assert.notEqual(took, null, `${how}: it goes with the process`);
    t.diagnostic(`${how}: gone ${Math.round(took)} ms after the relay's process was asked to end`);
  }
});

// The same through the service, as the study service holds it: the solve is lost, no new solve starts beside the child
// (asked again each time, the answer says a restart of the study service ends it), and the child goes with the process.
// On Windows the child has usually gone with the thread already: it is not seen to, so the answer is the same.
test('through the service, a relay lost before its child keeps new solves out (LAB_STUCK, asked again each time) on every platform, and the child goes with the process', async (t) => {
  const store = createOwnedTempDir('lab-solver-process');
  const parent = spawn(process.execPath, [fileURLToPath(script(`
    import { Worker } from 'node:worker_threads';
    import { createLabService, LAB_LIMITS } from ${JSON.stringify(tool('lab-service.js'))};
    import { startLabSolver } from ${JSON.stringify(tool('lab-solver-process.js'))};
    const hold = setInterval(() => {}, 1000);
    setTimeout(() => process.exit(3), ${MORTAL_MS}).unref();
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const solvers = [];
    const service = createLabService({ storeDir: ${JSON.stringify(store)}, threads: () => 1, playing: () => false, limits: { ...LAB_LIMITS, terminateMs: 200 },
      createWorker: () => { const solver = startLabSolver({ file: new URL(${JSON.stringify(childFile().href)}) }); solvers.push(solver); return solver; } });
    const river = (board) => ({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board, tree: 'light' });
    const first = await service.spot(river(['Ks', '9d', '4c', '7h', '2s']), () => {});
    const second = await service.spot(river(['Qs', '8d', '3c', '7h', '2s']), () => {});
    const a = await service.solve({ spotId: first.spotId, iterations: 3 });
    const [solver] = solvers;
    const said = [];
    solver.on('error', (error) => said.push(error.code));
    solver.on('exit', () => said.push('exit'));
    const pid = await solver.childPid;
    while (service.status(a.solveId).state === 'running') await sleep(20);
    const before = service.status(a.solveId).state;
    // Stopped from outside (nothing in the lab does that): its thread goes, its child is not seen to.
    void Worker.prototype.terminate.call(solver);
    while (service.status(a.solveId).state !== 'failed') await sleep(20);
    const codeOf = (promise) => promise.then(() => null, (error) => error.code);
    const refused = await codeOf(service.solve({ spotId: second.spotId, replace: a.solveId }));
    const again = await codeOf(service.solve({ spotId: second.spotId }));
    let there = true;
    try { process.kill(pid, 0); } catch { there = false; }
    process.send({ pid, before, said, refused, again, children: solvers.length, there }, () => { clearInterval(hold); process.disconnect(); });
  `))], childSpawnOptions({ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { parent.kill('SIGKILL'); });
  const [{ pid, before, said, refused, again, children, there }] = await reported(parent);
  assert.equal(before, 'done');
  assert.deepEqual([said, refused, again, children], [['LAB_RELAY_LOST'], 'LAB_STUCK', 'LAB_STUCK', 1], 'its end is not confirmed: refused, nothing beside it');
  if (process.platform !== 'win32') assert.equal(there, true, 'its child is still there');
  t.diagnostic(`the child was ${there ? 'still there' : 'already gone'} when the next solves were refused`);
  const took = await goneWithin(pid);
  assert.notEqual(took, null, 'it goes with the process');
});

// What the solver says is told here as a worker's messages are, whatever this thread is doing when they come and whether
// the solver has ended by then: in the same order, with what each settled in the same places, and a death told where a
// worker tells its own ('error', then 'exit'). A worker thread and a child behind its relay each say three things while
// this thread is held, in a callback of a timer, of the thread pool or of a socket, and a timer comes due meanwhile. Each
// kind runs each place several times: an order that is not always the same is a difference too.
//
// A run is a sample only when what it is there to show happened: everything the solver said (and its end) was sent well
// before the hold ended, so it waits for this thread with the timer. The timer is set as the hold begins (1 ms): it comes
// due during the hold in every place. A run that is not a sample is made again, at most DELIVERY_RETRIES times per place
// and kind. Every run, sample or not, must have told each message once, in order (one lost or told twice is a defect, not
// timing).
//
// Where that timer, the test's probe, runs beside what the solver said is the event loop's: on Node 20 (Linux and
// Windows), held in a timer's callback, it ran first in some runs and last in others, for main's worker as for the relay
// (d12). So the samples of a place are grouped by where the probe ran, and runs are made, both kinds in turn, until one
// group has DELIVERY_RUNS of each kind (at most DELIVERY_MORE runs of each more than that). Nothing is left out: without
// the probe, every sample of the place, of either kind and any group, must be the same order; within a group, every
// sample is compared with every other whole.
const DELIVERY_RUNS = 3;
const DELIVERY_RETRIES = 3;
const DELIVERY_MORE = 20;
// How long before the hold ends what was said must have been sent: more than twice the longest wait from a solver's end
// to the service hearing it measured on any platform (112.9 ms, one of 20 rounds on Linux Node 20 on CI; its median
// there 4.8 ms, and no other round of two CI runs above 10.4 ms).
const DELIVERY_MARGIN_MS = 300;
/** The difference between two orders of delivery, or null. Nothing is left out: 'error', 'exit', every step. */
function deliveryDifference(worker, relay) {
  if (worker.length === relay.length && worker.every((step, k) => step === relay[k])) return null;
  return { worker: worker.join(' '), relay: relay.join(' ') };
}

test('the comparison of delivery orders leaves nothing out: orders that differ only in where \'error\' comes, or in one promise step, differ', () => {
  const order = ['m1', 'm1.tick', 'm1.a', 'm2', 'm2.tick', 'm2.a', 'error', 'exit', 'timer'];
  assert.equal(deliveryDifference(order, [...order]), null);
  const errorFirst = ['error', ...order.filter((step) => step !== 'error')];
  assert.notEqual(deliveryDifference(errorFirst, order), null, 'only where the error comes');
  assert.notEqual(deliveryDifference(order, order.filter((step) => step !== 'error')), null, 'an error not told');
  assert.notEqual(deliveryDifference(order, [...order.slice(0, 2), order[3], order[2], ...order.slice(4)]), null, 'a promise step after the next message');
});

test('the solver\'s messages and its death are told as a worker\'s are, in every place this thread can be held, the comparison leaving nothing out', async (t) => {
  const HOLD_MS = 600;
  // Each message says when it was sent (the clock of the machine, as this thread reads it).
  const thread = script(`
    import { parentPort, workerData } from 'node:worker_threads';
    const at = () => performance.timeOrigin + performance.now();
    parentPort.postMessage({ n: 0 });
    parentPort.on('message', () => { for (let n = 1; n <= 3; n += 1) parentPort.postMessage({ n, at: at() }); if (workerData.die) throw new Error('injected'); });`);
  const sender = (die) => childFile(`
    const at = () => performance.timeOrigin + performance.now();
    process.send({ n: 0 });
    process.on('message', () => { let left = 3; for (let n = 1; n <= 3; n += 1) process.send({ n, at: at() }, () => { left -= 1; if (left === 0 && ${die}) process.kill(process.pid, 'SIGKILL'); }); });`);
  const net = await import('node:net');
  const now = () => performance.timeOrigin + performance.now();
  const orderOf = async (kind, die, hold) => {
    const log = [];
    const codes = [];
    const sent = [];
    const received = [];
    let heldUntil = null;
    const solver = kind === 'worker' ? new Worker(thread, { workerData: { die } }) : startLabSolver({ file: sender(die) });
    solver.on('error', (error) => { log.push('error'); codes.push(error.code ?? null); });
    // Every end goes in the order (an end told twice is a difference), the first settles the wait.
    const exited = new Promise((resolve) => { solver.on('exit', () => { log.push('exit'); resolve(); }); });
    let server = null;
    solver.on('message', (message) => {
      if (message.n === 0) {
        const go = () => { solver.postMessage('go'); setTimeout(() => log.push('timer'), 1); blockFor(HOLD_MS); heldUntil = now(); };
        if (hold === 'timer') setTimeout(go, 10);
        else if (hold === 'poll') fs.stat(fileURLToPath(import.meta.url), go);
        else {
          server = net.createServer((socket) => { socket.on('data', () => { go(); socket.destroy(); }); }).listen(0, '127.0.0.1', () => {
            const client = net.connect(server.address().port, '127.0.0.1', () => { client.end('x'); });
            client.on('error', () => {});
          });
        }
        return;
      }
      log.push(`m${message.n}`);
      received.push(message.n);
      sent.push(message.at);
      process.nextTick(() => log.push(`m${message.n}.tick`));
      void Promise.resolve().then(() => log.push(`m${message.n}.a`)).then(() => log.push(`m${message.n}.b`)).then(() => process.nextTick(() => log.push(`m${message.n}.c`)));
    });
    try {
      await waitFor(() => log.includes('timer') && log.includes('m3.c') && (!die || log.includes('exit')));
      await sleep(50); // nothing more comes
      const seen = [...log];
      // Bounded: a relay lost while it ends hands out a promise that never settles (LabSolver), and fails the run here.
      if (!die) assert.ok(await within(solver.terminate()), `${kind}, ${die ? 'ended' : 'alive'}, held in ${hold}: its end was not confirmed`);
      assert.ok(await within(exited), `${kind}, ${die ? 'ended' : 'alive'}, held in ${hold}: it did not exit`);
      // One end, the one asked for too (r4, astra: an end told twice as it was asked for).
      await sleep(20);
      assert.equal(log.filter((entry) => entry === 'exit').length, 1, `${kind}, ${die ? 'ended' : 'alive'}, held in ${hold}: its end told once`);
      // A sample: all three were sent DELIVERY_MARGIN_MS before the hold ended (the end follows the third at once).
      const sample = sent.length === 3 && sent.every((at) => at <= heldUntil - DELIVERY_MARGIN_MS);
      return { seen, codes, received, sample, times: { sent: sent.map((at) => Math.round(at)), heldUntil: Math.round(heldUntil) } };
    } finally {
      server?.close();
      // Either kind, the reference worker too, ends with its run, whatever went wrong in it.
      if (!log.includes('exit')) await within(solver.terminate());
    }
  };
  const differences = [];
  for (const die of [false, true]) for (const hold of ['timer', 'poll', 'net']) {
    const place = `${die ? 'ended' : 'alive'}, held in ${hold}`;
    const runs = { worker: [], relay: [] };
    const retried = { worker: [], relay: [] };
    const sample = async (kind) => {
      for (;;) {
        const { seen, codes, received, sample: taken, times } = await orderOf(kind, die, hold);
        if (kind === 'relay') assert.deepEqual(codes, die ? ['LAB_CHILD_ENDED'] : [], `${place}: a death told as such, and only a death`);
        assert.deepEqual(received, [1, 2, 3], `${place}, ${kind}: each message told once, in order: ${seen.join(' ')}`);
        if (taken) { runs[kind].push(seen); return; }
        retried[kind].push(times);
        assert.ok(retried[kind].length <= DELIVERY_RETRIES, `${place}, ${kind}: premise not met (retried ${DELIVERY_RETRIES} times): what was said was not sent ${DELIVERY_MARGIN_MS} ms before the hold ended: ${JSON.stringify(retried[kind])}`);
      }
    };
    // The samples by where the probe ran: its index in the order.
    const grouped = () => {
      const groups = new Map();
      for (const kind of ['worker', 'relay']) for (const seen of runs[kind]) {
        const at = seen.indexOf('timer');
        if (!groups.has(at)) groups.set(at, { worker: [], relay: [] });
        groups.get(at)[kind].push(seen);
      }
      return groups;
    };
    const where = (at, length) => (at === 0 ? 'first' : at === length - 1 ? 'last' : `at ${at}`);
    const told = () => [...grouped()].map(([at, group]) => `probe ${where(at, (group.worker[0] ?? group.relay[0]).length)}: ${group.worker.length} + ${group.relay.length}`).join(', ');
    const enough = () => [...grouped().values()].some((group) => group.worker.length >= DELIVERY_RUNS && group.relay.length >= DELIVERY_RUNS);
    while (!enough()) {
      assert.ok(runs.worker.length < DELIVERY_RUNS + DELIVERY_MORE, `${place}: no place of the probe had ${DELIVERY_RUNS} samples of each kind in ${runs.worker.length} runs of each (${told()}; worker + relay)`);
      for (const kind of ['worker', 'relay']) await sample(kind);
    }
    t.diagnostic(`${place}: ${runs.worker.length} + ${runs.relay.length} samples compared, ${retried.worker.length} + ${retried.relay.length} runs made again (worker + relay); ${told()}${retried.worker.length + retried.relay.length ? `: ${JSON.stringify(retried)}` : ''}`);
    t.diagnostic(`${place}: ${runs.worker[0].join(' ')}`);
    // Without the probe, one order for the place: every sample, of either kind, in any group.
    const without = (seen) => seen.filter((step) => step !== 'timer');
    for (const kind of ['worker', 'relay']) for (const seen of runs[kind]) {
      const changed = deliveryDifference(without(runs.worker[0]), without(seen));
      if (changed) differences.push({ place, [`${kind}, without the probe, not always the same`]: changed });
    }
    // Within a group, every sample whole.
    for (const [at, group] of grouped()) {
      const all = [...group.worker, ...group.relay];
      for (const seen of all.slice(1)) {
        const changed = deliveryDifference(all[0], seen);
        if (changed) differences.push({ place, [`probe ${where(at, all[0].length)}, not always the same`]: changed });
      }
    }
  }
  assert.deepEqual(differences, [], `on ${process.platform}, Node ${process.version}`);
});

/** A ChildProcess as far as the relay looks. */
function fakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  const pipe = new EventEmitter();
  Object.assign(child, { pid, connected: true, kills: [], sent: [], released: [], stdio: [null, null, null, pipe, null] });
  pipe.destroy = () => { child.released.push('pipe'); };
  // As Node does it: the channel is let go of at once, the news comes a tick later.
  child.disconnect = () => { child.released.push('channel'); child.hangUp(); };
  child.hangUp = () => { child.connected = false; process.nextTick(() => child.emit('disconnect')); };
  child.kill = (signal) => { child.kills.push(signal); return true; };
  child.send = (message, done) => { child.sent.push(message); child.sendDone = done; return true; };
  return child;
}
/** The relay of `child`, with what it passed on, what it reported and how often it ended. */
function relayOf(child, { report = () => {} } = {}) {
  const told = [];
  const notes = [];
  let quits = 0;
  let last = null;
  const relay = relayChild({ child, forward: (message) => told.push(message), report: (note) => { notes.push(note); report(note); }, quit: (how) => { quits += 1; last = how; } });
  return { ...relay, told, notes, quits: () => quits, quit: () => last };
}
const refusal = (code) => Object.assign(new Error('injected'), { code });

test('the relay signals the child only from the check phase, and not once its end was announced; one alive is signalled each time it is asked', async () => {
  // Both were collected at once: the end of the first is announced, and whoever hears it asks for the end of the second,
  // whose end is announced in the same phase.
  const [first, second] = [fakeChild(), fakeChild({ pid: 4343 })];
  const b = relayOf(second);
  const marks = [];
  relayOf(first, { report: () => {
    b.end();
    marks.push(second.kills.length);
    process.nextTick(() => marks.push(second.kills.length));
    queueMicrotask(() => marks.push(second.kills.length));
  } });
  first.emit('exit', 0, null);
  second.emit('exit', 0, null);
  await turns();
  assert.deepEqual([marks, first.kills, second.kills], [[0, 0, 0], [], []], 'not from where its end was asked for, nor in a tick or a promise after it; and its end had been announced');
  // One that is alive is signalled from the check phase, once each time it is asked, and is let go of.
  const third = fakeChild();
  const c = relayOf(third);
  c.end();
  await new Promise((resolve) => { process.nextTick(resolve); });
  assert.deepEqual(third.kills, []);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(third.kills, ['SIGKILL']);
  c.end();
  await turnOfLoop();
  assert.deepEqual(third.kills, ['SIGKILL', 'SIGKILL']);
  assert.deepEqual(new Set(third.released), new Set(['pipe', 'channel']), 'nothing of it is held');
  await turns();
  assert.equal(c.quits(), 0, 'not ended before its end is seen');
  third.emit('exit', null, 'SIGKILL');
  assert.deepEqual([c.quits(), c.notes], [1, [{ exit: { code: null, signal: 'SIGKILL' } }]]);
  assert.deepEqual(c.quit(), { died: true, exit: { code: null, signal: 'SIGKILL' } }, 'ended for the relay\'s own reasons, not asked by the lab: a death');
  // Asked by the lab service: an end, not a death. Asked once it had died: a death still.
  const fourth = fakeChild();
  const d = relayOf(fourth);
  d.ask();
  await turnOfLoop();
  fourth.emit('exit', null, 'SIGKILL');
  assert.deepEqual([fourth.kills, d.quit()], [['SIGKILL'], { died: false, exit: { code: null, signal: 'SIGKILL' } }]);
  const fifth = fakeChild();
  const e = relayOf(fifth);
  fifth.emit('message', { n: 1 });
  fifth.emit('exit', 1, null);
  e.ask();
  fifth.emit('close', 1, null);
  assert.deepEqual(e.quit(), { died: true, exit: { code: 1, signal: null } });
});

test('the relay passes on what the child says as it reads it, and ends once the child has ended and its channel was read to the end', async () => {
  const child = fakeChild();
  const r = relayOf(child);
  child.emit('message', { n: 1 });
  assert.deepEqual(r.told, [{ n: 1 }], 'at once: Node tells it from there, as it tells a worker\'s');
  child.emit('message', { n: 2 });
  child.emit('exit', null, 'SIGKILL');
  assert.deepEqual([r.notes, r.quits()], [[{ exit: { code: null, signal: 'SIGKILL' } }], 0], 'what is still in the channel is still to come');
  child.emit('message', { n: 3 });
  child.emit('disconnect');
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual([r.told.map(({ n }) => n), r.quits(), r.quit().died], [[1, 2, 3], 1, true], 'once, a death');
  // The channel first, then the process. A child no one can reach any more is ended.
  const other = fakeChild();
  const o = relayOf(other);
  other.emit('disconnect');
  assert.deepEqual([o.quits(), other.kills], [0, []]);
  await turns();
  assert.deepEqual([o.quits(), other.kills], [0, ['SIGKILL']]);
  other.emit('exit', null, 'SIGKILL');
  assert.equal(o.quits(), 1);
  // Closed from here in the middle of a message, the channel says so with 'close' alone.
  const torn = fakeChild();
  const tr = relayOf(torn);
  torn.emit('exit', null, 'SIGKILL');
  assert.equal(tr.quits(), 0);
  torn.emit('close', null, 'SIGKILL');
  assert.equal(tr.quits(), 1);
});

test('what the service posts goes to the child; to a child gone or going, nothing; a write refused for any reason but a closed channel ends the child', async () => {
  const child = fakeChild();
  const r = relayOf(child);
  r.send({ id: 1 });
  child.sendDone(null);
  for (const code of ['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']) { r.send({ id: code }); child.sendDone(refusal(code)); }
  await turns();
  assert.deepEqual([child.sent.map(({ id }) => id), child.kills], [[1, 'EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED'], []], 'its channel is closed: its end is on its way');
  r.send({ id: 2 });
  child.sendDone(refusal('ENOMEM'));
  assert.deepEqual(child.kills, [], 'from the check phase');
  await turns();
  assert.deepEqual([child.kills, new Set(child.released)], [['SIGKILL'], new Set(['pipe', 'channel'])], 'an allocation refused before a byte left: the solve fails');
  r.send({ id: 3 });
  assert.equal(child.sent.length, 5, 'going: nothing more');
  // Gone: nothing either, and no trouble.
  const gone = fakeChild();
  const g = relayOf(gone);
  gone.hangUp();
  assert.doesNotThrow(() => g.send({ id: 1 }));
  assert.deepEqual(gone.sent, []);
  // A refusal heard once its end was asked for changes nothing.
  const going = fakeChild();
  const gg = relayOf(going);
  gg.send({ id: 1 });
  gg.end();
  gg.send({ id: 2 });
  assert.deepEqual(going.sent.map(({ id }) => id), [1], 'asked to end, before it is signalled: nothing more');
  going.sendDone(refusal('ENOMEM'));
  await turns();
  assert.deepEqual(going.kills, ['SIGKILL'], 'once');
});

test('a child that was never made: the relay ends at once and signals nothing; a broken pipe or an error of a started child changes nothing', async () => {
  const none = fakeChild();
  none.pid = undefined;
  const n = relayOf(none);
  none.emit('error', refusal('ENOENT'));
  none.emit('close', -2, null);
  assert.deepEqual([n.quits(), n.quit().died], [1, false], 'never made: no death');
  n.end();
  await turns();
  assert.deepEqual(none.kills, []);
  // Out of file descriptors, Node gives up before it made the pipes: no streams, no channel.
  const bare = fakeChild();
  Object.assign(bare, { pid: undefined, stdio: undefined, connected: false });
  const b = relayOf(bare);
  assert.doesNotThrow(() => b.send({ id: 1 }));
  bare.emit('error', refusal('EMFILE'));
  b.end();
  await turns();
  assert.deepEqual([b.quits(), bare.kills, bare.sent], [1, [], []]);
  // A started child: nothing is written to its pipe, but a pipe whose other end is gone can still say so.
  const child = fakeChild();
  const c = relayOf(child);
  assert.doesNotThrow(() => child.stdio[PARENT_PIPE].emit('error', refusal('EPIPE')));
  // An error of a started child is of its end (each message has its own callback, only end() signals): its exit tells it.
  child.emit('error', new Error('not signalled'));
  await turns();
  assert.deepEqual([c.quits(), child.kills], [0, []]);
  child.kill = () => { throw new Error('injected'); };
  c.end();
  await turns();
  child.emit('exit', 1, null);
  child.emit('disconnect');
  assert.equal(c.quits(), 1);
});

// The relay's write queue to a child that reads nothing, counted as the relay writes it: each message as it comes over the
// worker's port (a real round trip), serialized as Node's 'advanced' IPC does, plus its 4-byte length. The largest of each
// kind, from values the lab's checks pass: a start whose two ranges have all 169 classes (weights at four decimals), an
// eight-step line and an observed step, every number at its largest, on the largest preset tree, as a tournament spot of
// nine seats (#445 PR-C: nine stacks, none a whole number, and nine payouts, one past 8,191 and the rest past 63, each as
// many bytes as such a number takes); a request with a 24-step
// path and every number a double (-0 passes Number.isInteger, and so the route; an id past 2^31 is one). What waits: the
// start; at most `pending` requests, each with at most one notice of the threads beside it (one goes with a request to go
// on that got a place, none otherwise); and at most one notice from progress, which the lab sends only once the child has
// said, with a progress event, that it heard every notice sent (tools/lab-service.js share; test/lab-service.test.js
// counts them). Past `replyMs` without an answer the solve is retired. So: start + pending × (request + notice) + notice.
// A flop solve (#445 PR-B2) takes two requests more than its places: a stop, one at a time however many ask, and another when
// it was told to go on in between (askToStop; test/lab-flop-service.test.js). Its notices are no more: past `pending` unheard none is sent, and one from its timer
// waits, as one from progress does, until the last was heard. Its start is smaller: a preset spot's has no line and no
// observed step; a played hand's (#445 PR-D) has them, on a preset tree and in chips. The largest request was a node with the
// lab's views asked for besides (#445 PR-D: `extra` and `equity`); since #487 PR-C it is a fill (a path and at most 16
// frequencies, as the route takes them), of a solve with locks or without.
test('the relay\'s write queue to a child that reads nothing holds at most 5,685 + 8 × (517 + 35) + 35 = 10,136 bytes, a flop\'s two stops (34 each) more; of three players 7,703 in place of 5,685, and no fill', async () => {
  const across = (value) => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port2.once('message', (got) => { port1.close(); port2.close(); resolve(got); });
    port1.postMessage(value);
  });
  const frame = async (value) => 4 + v8.serialize(await across(value)).length;
  const id = 2 ** 53 - 1;
  // The route's own bounds (tools/drill-server.js): a longer path or a larger revision allowed there is a larger frame here.
  const { pathSteps, revision } = LAB_REQUEST_BOUNDS;
  assert.deepEqual([pathSteps, revision], [24, 1_000_000], 'the bound below was counted with these');
  const path24 = Array.from({ length: pathSteps }, () => -0);
  const full = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, 0.1234]));
  const step = (player) => ({ player, kind: 'raise', to: 123.4567 });
  const big = presetSpec('river', 'big');
  const nine = { kind: 'icm', stacks: [0.1234, 1.2345, 2.3456, 3.4567, 4.5678, 5.6789, 6.7891, 0, 7.8912].map((more) => big.stack + more), payouts: [8200, ...Array(8).fill(225)], seats: [7, 8] };
  const spec = normalizeSpec({ ...big, ranges: [full, full], line: Array.from({ length: 8 }, (_, k) => step(k % 2)), observed: step(0), utility: nine });
  assert.deepEqual(spec.utility, nine);
  const start = await frame({ id, type: 'start', spec, target: 1e9, goal: 0.123456789, deadlineMs: 1e12, workers: 64, active: 64, maxBytes: 2 ** 34 });
  const requests = await Promise.all([
    { id, type: 'grade', path: path24, side: -0, hand: ['Ah', 'Kd'], action: -0, revision },
    { id, type: 'node', path: path24, side: -0, hand: ['Ah', 'Kd'], detail: 'AKs', revision },
    { id, type: 'node', path: Array.from({ length: pathSteps }, () => 'Ah'), side: -0, hand: ['Ah', 'Kd'], detail: 'AKs', revision },
    { id, type: 'node', path: path24, side: -0, hand: ['Ah', 'Kd'], detail: 'AKs', revision, extra: true, equity: true },
    { id, type: 'node', path: Array.from({ length: pathSteps }, () => 'Ah'), side: -0, hand: ['Ah', 'Kd'], detail: 'AKs', revision, extra: true, equity: true },
    { id, type: 'node', path: path24, side: 2, hand: ['Ah', 'Kd'], detail: 'AKs', revision },
    { id, type: 'deal', side: -0, seed: 0xffffffff, revision },
    { id, type: 'fill', path: path24, frequencies: Array.from({ length: 16 }, () => 0.123456789012345), revision },
    { id, type: 'fill', path: Array.from({ length: pathSteps }, () => 'Ah'), frequencies: Array.from({ length: 16 }, () => 0.123456789012345), revision },
    { id, type: 'more', target: 1e9, deadlineMs: 1e12 },
    { id, type: 'stop' },
    { id, type: 'status' },
    // A heads-up flop read carries the word for a hand outside the ranges (#542): the largest of each that does.
    { id, type: 'grade', path: path24, side: -0, hand: ['Ah', 'Kd'], action: -0, revision, outsideValues: true },
    { id, type: 'node', path: path24, side: -0, hand: ['Ah', 'Kd'], detail: 'AKs', revision, extra: true, equity: true, outsideValues: true },
  ].map(frame));
  const notice = await frame({ type: 'threads', active: 64 });
  assert.deepEqual([start, Math.max(...requests), notice], [5685, 517, 35], 'the largest of each kind, in bytes');
  assert.deepEqual([LAB_LIMITS.pending, LAB_LIMITS.replyMs], [8, 30_000]);
  assert.equal(5685 + LAB_LIMITS.pending * (517 + 35) + 35, 10136);
  // The flop's: its largest start (three cards, the largest tree one may make), and the stops beside its places.
  const { custom } = presetOptions();
  const sizes = Array.from({ length: custom.maxSizes }, (_, k) => 1.2345 + k / 10);
  const flop = normalizeSpec({ ...presetSpec('river', 'big'), street: 'flop', board: ['Ks', '9d', '4c'], ranges: [full, full], line: null, observed: null,
    tree: { bet: sizes, raise: sizes, maxRaises: custom.maxRaises }, utility: nine });
  const flopStart = await frame({ id, type: 'start', spec: flop, target: 1e9, goal: 0.123456789, deadlineMs: 1e12, workers: 64, active: 64, maxBytes: 2 ** 38 });
  assert.ok(flopStart <= 5685, `${flopStart}`);
  // A played hand's flop decision: its line and observed step, on the largest preset tree (that is all a played spot may
  // have), in chips (a tournament hand's is solved in chips).
  const played = normalizeSpotFields({ ...presetSpec('river', 'big'), street: 'flop', board: ['Ks', '9d', '4c'], ranges: [full, full],
    line: Array.from({ length: 8 }, (_, k) => step(k % 2)), observed: step(0) }, SOLVED_STREETS);
  const playedStart = await frame({ id, type: 'start', spec: played, target: 1e9, goal: 0.123456789, deadlineMs: 1e12, workers: 64, active: 64, maxBytes: 2 ** 38 });
  assert.ok(playedStart <= 5685, `${playedStart}`);
  assert.equal(await frame({ id, type: 'stop' }), 34);
  // Three players' (issue 521): three ranges, and of nine seats what each has behind and what it began the hand with. It is asked for
  // nodes alone, without the views, and to stop beside its places as a flop solve is.
  const behind = [93.4567, 93.5678, 94.1234, ...nine.stacks.slice(3)];
  const pot = 28.6543;
  const starts = behind.map((stack, seat) => Math.round((stack + (seat < 3 ? [9.5511, 9.5512, 9.552][seat] : 0)) * 1e4) / 1e4);
  const three = normalizeThreewaySpot({ schemaVersion: 1, kind: 'threeway', street: 'river', board: big.board, pot, stacks: behind.slice(0, 3), ranges: [full, full, full], tree: 'medium', line: null, observed: null,
    utility: { kind: 'icm', stacks: behind, starts, payouts: nine.payouts, seats: [0, 1, 2] } });
  assert.deepEqual([three.utility.stacks, three.utility.starts], [behind, starts]);
  const threeStart = await frame({ id, type: 'start', spec: three, target: 1e9, goal: 0.123456789, deadlineMs: 1e12, workers: 64, active: 64, maxBytes: 2 ** 38 });
  assert.equal(threeStart, 7703, 'the largest start there is');
  // (No lock is set by hand in a solve of three, so none is filled in from it: its largest request is a node, without the views.)
  assert.equal(Math.max(...[1, 2, 5].map((k) => requests[k])), 374);
  assert.equal(7703 + LAB_LIMITS.pending * (374 + 35) + 35 + 2 * 34, 11_078);
});

// A start with locks set by hand (#487 PR-C, design 2.7 and 4.6): the service sends at most LOCK_LIMITS of them (it refuses
// more before it sends anything), each number a double at most. The largest, as the relay writes them: every number of
// the cells' limit in 29 decisions of the light turn, and 64 decisions of the standard turn with as many cells as fit,
// every number a double that takes the most bytes. So the queue holds at most the largest of them + 8 × (517 + 35) + 35
// bytes; such a start is one a child, as any start.
test('a start with locks set by hand is at most 790,000 bytes as the relay writes it; with it the queue holds at most 794,451', async () => {
  const across = (value) => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port2.once('message', (got) => { port1.close(); port2.close(); resolve(got); });
    port1.postMessage(value);
  });
  const frame = async (value) => 4 + v8.serialize(await across(value)).length;
  const id = 2 ** 53 - 1;
  const worst = 0.123456789012345;
  const decisions = (spec) => {
    const prepared = prepareSpot(spec);
    const out = [];
    (function visit(node, path) {
      if (node.type === 'decision') {
        out.push({ path, rows: node.actions.length, hands: prepared.hands[node.player].c1.length });
        node.children.forEach((child, a) => visit(child, [...path, a]));
      } else if (node.type === 'chance') node.children.forEach((child, k) => visit(child, [...path, cardStr(node.cards[k])]));
    })(prepared.tree.root, []);
    return out;
  };
  const lockOf = ({ path, rows, hands }) => ({ path, strategy: Array.from({ length: rows }, () => Array.from({ length: hands }, () => worst)) });
  const cellsOf = (locks) => locks.reduce((sum, { strategy }) => sum + strategy.length * strategy[0].length, 0);
  const start = (spec, locks) => frame({ id, type: 'start', spec, target: 1e9, goal: 0.123456789, deadlineMs: 1e12, workers: 64, active: 64, maxBytes: 2 ** 34, locks });
  // The light turn: 29 decisions of 2, 3 and 4 actions, every cell there may be.
  const light = normalizeSpec(presetSpec('turn', 'light'));
  const wanted = new Map([[1216, 1], [1824, 1], [2168, 12], [2432, 15]]);
  const edge = [];
  for (const decision of decisions(light)) {
    const size = decision.rows * decision.hands;
    if (wanted.get(size) > 0) { wanted.set(size, wanted.get(size) - 1); edge.push(lockOf(decision)); }
  }
  assert.deepEqual([edge.length, cellsOf(edge)], [29, LOCK_LIMITS.cells]);
  // The standard turn: 64 decisions, the smallest first and the longest paths among them, as many cells as fit.
  const standard = normalizeSpec(presetSpec('turn', 'standard'));
  const many = [];
  let cells = 0;
  for (const decision of decisions(standard).sort((a, b) => a.rows * a.hands - b.rows * b.hands || b.path.length - a.path.length)) {
    if (many.length === LOCK_LIMITS.nodes) break;
    if (cells + decision.rows * decision.hands > LOCK_LIMITS.cells) continue;
    many.push(lockOf(decision));
    cells += decision.rows * decision.hands;
  }
  assert.ok(many.length >= 60 && cellsOf(many) > 65_000, `${many.length} decisions, ${cellsOf(many)} cells`);
  const sizes = [await start(light, edge), await start(standard, many)];
  assert.ok(sizes.every((size) => size <= 790_000), `${sizes}`);
  assert.equal(790_000 + LAB_LIMITS.pending * (517 + 35) + 35, 794_451);
});

test('terminate() asks for the child\'s end at most 4 times, then asks nothing and hands out promises of its own; the end seen later settles what was asked', async (t) => {
  // The number is the contract, written here and not read from the module: one ask fewer or more fails here.
  const ASKS = 4;
  assert.equal(END_ASKS, ASKS);
  const { solver, notes, tell, until } = await solverHere(t, { mode: 'unkillable' });
  // Armed (its watch at its read): from then on the loss of its channel does not end it, only the pipe does.
  solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 2 });
  await until((message) => message.event === 'done');
  const asked = [];
  for (let k = 0; k < 10; k += 1) { asked.push(solver.terminate()); await turns(2); }
  const kills = () => notes.filter((note) => note.kill).length;
  await waitFor(() => kills() >= ASKS);
  await sleep(100);
  assert.equal(kills(), ASKS, 'a signal for each ask, and no more');
  assert.equal(new Set(asked.slice(0, ASKS)).size, 1, 'the asks wait for the same end');
  assert.equal(new Set(asked.slice(ASKS)).size, 10 - ASKS, 'past them, a promise of its own each time');
  assert.equal(await within(asked[0], 200), false, 'not ended yet');
  tell('destroy-pipe');
  assert.equal(await within(asked[0]), true, 'the end seen settles what was asked');
  assert.equal(await within(Promise.race(asked.slice(ASKS)), 200), false, 'what was handed out past the asks does not settle');
  assert.equal(await within(solver.terminate()), true, 'once it is gone, at once');
});

test('a child that ended without being asked died: the solver says so as a worker does (LAB_CHILD_ENDED, how it ended), then ends; one asked to end just ends', async (t) => {
  const dies = await solverHere(t, { file: childFile(`process.send({ here: true }, () => process.kill(process.pid, 'SIGKILL')); serve();`) });
  assert.equal(await within(dies.exited), true);
  assert.deepEqual(dies.errors.map((error) => [error.code, error.exit]), [['LAB_CHILD_ENDED', dies.solver.child.exit]]);
  assert.ok(dies.ended(), 'it ended itself');
  assert.equal(await within(dies.solver.terminate()), true, 'its end is confirmed');
  const asked = await solverHere(t);
  assert.equal(await within(asked.solver.terminate()), true);
  assert.equal(await within(asked.exited), true);
  assert.deepEqual(asked.errors, []);
});

// The time from a solver's own end to the lab service hearing it, the child's against main's (a worker thread that dies
// of an error nobody caught), on each system the tests run on. Nothing bounds it but the system's scheduling, in either
// arrangement, so no bound is asserted: it is logged. What is asserted: each death is told once, and the service hears it
// after the death. Of the child's, that order is read from what happened — nothing is said of it before it is told to die,
// and it has noted its end when the service hears of it — not from the two processes' clocks, which need not agree (#518):
// the difference of the two stamps is only logged.
test('from a solver\'s own end to the lab service hearing it, the child\'s against main\'s worker: logged', async (t) => {
  const ROUNDS = 20;
  const stats = (values) => { const v = [...values].sort((a, b) => a - b); return `min ${v[0].toFixed(2)} median ${v[Math.floor(v.length / 2)].toFixed(2)} max ${v.at(-1).toFixed(2)} ms`; };
  const file = childFile(`
    const { writeFileSync } = await import('node:fs');
    process.on('message', (message) => {
      if (!message?.die) return;
      writeFileSync(message.stamp, String(performance.timeOrigin + performance.now()));
      process.kill(process.pid, 'SIGKILL');
    });
    serve();`);
  const child = [];
  for (let k = 0; k < ROUNDS; k += 1) {
    // A name of its own each round: nothing of the round before is removed or written over.
    const stamp = path.join(folder, `died-${process.pid}-${k}.txt`);
    const relay = relayed();
    const solver = startLabSolver({ file, relay: RELAY_ENTRY, spawnModule: relay.spawnModule });
    t.after(async () => { await within(solver.terminate()); relay.close(); });
    const told = [];
    let heardAt = null;
    let notedWhenHeard = null;
    solver.on('error', (error) => { heardAt ??= performance.timeOrigin + performance.now(); notedWhenHeard ??= fs.existsSync(stamp); told.push(error.code); });
    const exited = new Promise((resolve) => { solver.once('exit', resolve); });
    assert.equal(typeof await solver.childPid, 'number');
    assert.deepEqual(told, [], `round ${k}: nothing is said of it before it is told to die`);
    solver.postMessage({ die: true, stamp });
    assert.equal(await within(exited), true);
    const diedAt = Number(fs.readFileSync(stamp, 'utf8'));
    assert.deepEqual(told, ['LAB_CHILD_ENDED'], `round ${k}`);
    assert.equal(notedWhenHeard, true, `round ${k}: heard after it had come to its end`);
    child.push(heardAt - diedAt);
  }
  const worker = [];
  const dying = script(`
    import { parentPort } from 'node:worker_threads';
    parentPort.once('message', (shared) => { new Float64Array(shared)[0] = performance.timeOrigin + performance.now(); throw new Error('dies'); });`);
  for (let k = 0; k < ROUNDS; k += 1) {
    const thread = new Worker(dying, { execArgv: [] });
    const shared = new SharedArrayBuffer(8);
    let heardAt = null;
    const errors = [];
    thread.on('error', (error) => { heardAt ??= performance.timeOrigin + performance.now(); errors.push(error.message); });
    const exited = new Promise((resolve) => { thread.once('exit', resolve); });
    thread.postMessage(shared);
    // As the child's half: its death told once, after it died, within the bound (r5, astra: a reference that exited
    // without its error measured nothing and was taken).
    assert.equal(await within(exited), true, `main's worker, round ${k}: it ended`);
    const diedAt = new Float64Array(shared)[0];
    assert.deepEqual(errors, ['dies'], `main's worker, round ${k}`);
    assert.ok(diedAt > 0 && heardAt > diedAt, `main's worker, round ${k}: heard after it died`);
    worker.push(heardAt - diedAt);
  }
  t.diagnostic(`from a solver's own end to the service hearing it (${process.platform}, Node ${process.versions.node}, ${ROUNDS} each): child ${stats(child)}; main's worker ${stats(worker)}`);
});

test('a child that dies while its relay is held: what it wrote whole is told, the message it was still writing is not, then its death; the time from its end to the service hearing it is logged', async (t) => {
  // It says it is there (which holds the relay's thread), then, the relay held, one small message whole and the first part
  // of one far larger than the channel's buffers, and dies: both lie unread in the channel when it is gone. It notes when
  // it died and whether its last message was written whole (process.send says not, while much of it still waits).
  const relay = relayed({ mode: 'held', hold: 3000 });
  t.after(() => relay.close());
  const stamp = path.join(folder, `held-${process.pid}.json`);
  const solver = startLabSolver({ relay: RELAY_ENTRY, spawnModule: relay.spawnModule, file: childFile(`
    const { writeFileSync } = await import('node:fs');
    const big = 'x'.repeat(32 << 20);
    process.send({ n: 0 }, () => setTimeout(() => process.send({ n: 1 }, () => {
      const whole = process.send({ n: 2, big });
      writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({ diedAt: Date.now(), whole }));
      process.kill(process.pid, 'SIGKILL');
    }), 500));
    serve();`) });
  t.after(async () => { await within(solver.terminate()); });
  const told = [];
  let heardAt = null;
  solver.on('message', (message) => { told.push(message.n); });
  solver.on('error', (error) => { heardAt ??= performance.timeOrigin + performance.now(); told.push(error.code); });
  const exited = new Promise((resolve) => { solver.once('exit', resolve); });
  assert.equal(await within(exited, 30_000), true);
  await waitFor(() => relay.notes.some((note) => note.exitAt) && relay.notes.some((note) => note.held));
  const [from, to] = relay.notes.find((note) => note.held).held;
  const { diedAt, whole } = JSON.parse(fs.readFileSync(stamp, 'utf8'));
  assert.ok(from < diedAt && diedAt < to, 'it wrote its last and died while the relay read nothing');
  assert.equal(whole, false, 'its last message was not written whole when it died');
  assert.deepEqual(told, [0, 1, 'LAB_CHILD_ENDED'], 'whole messages, in order, not the one it was still writing; then its death, once');
  t.diagnostic(`from the relay hearing the child's end to the service hearing it: ${(heardAt - relay.notes.find((note) => note.exitAt).exitAt).toFixed(2)} ms`);
});

test('a solver whose child could not be made, whose spawn threw, or whose relay ended before it asked for one, has ended: an exit, no trouble, and its end is confirmed', async (t) => {
  // ('no spawn module': the relay ends before it asks for a child, as when a module of it cannot be read.)
  for (const mode of ['never-made', 'throws', 'no spawn module']) {
    const relay = relayed({ mode });
    t.after(() => relay.close());
    const spawnModule = mode === 'no spawn module' ? new URL('./helpers/no-such-module.mjs', import.meta.url).href : relay.spawnModule;
    const solver = startLabSolver({ file: childFile(), relay: RELAY_ENTRY, spawnModule });
    const said = [];
    solver.on('error', (error) => said.push(error.code ?? 'error'));
    const exited = new Promise((resolve) => { solver.once('exit', resolve); });
    assert.equal(await within(exited), true, `${mode}: it ends`);
    assert.deepEqual([said, await solver.childPid, await within(solver.terminate())], [[], null, true], `${mode}: no child, nothing unconfirmed`);
    assert.equal(relay.notes.some((note) => note.kill), false, `${mode}: nothing is signalled`);
  }
});

test('whatever goes wrong in the relay\'s thread ends the child first: the solver then ends as one whose child died, seen to end', async (t) => {
  for (const what of ['throw', 'reject']) {
    const { solver, pid, errors, exited, tell } = await solverHere(t);
    tell(what);
    assert.equal(await within(exited), true, `${what}: it ends`);
    // Not asked for by the lab service: a death, told as main's thread told its own. Not LAB_RELAY_LOST.
    assert.deepEqual([errors.map((error) => error.code), solver.child.exit !== null, alive(pid)], [['LAB_CHILD_ENDED'], true, false], `${what}: a death told, its child seen to end, and gone`);
  }
});

// ---- the end of the solve, through the service ------------------------------------------------------------------------

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const settled = async (service, progress) => {
  for (const start = performance.now(); progress.state === 'running'; progress = service.status(progress.solveId)) {
    assert.ok(performance.now() - start < BOUND_MS, 'it settles');
    await sleep(5);
  }
  return progress;
};

test('through the service a child whose writes are refused past its budget fails its solve, plainly, and the next solve is another child\'s', async (t) => {
  // Its report of progress and of its end are refused, as an allocation refused before a byte left, every time.
  const refusing = childFile(`
    const send = process.send.bind(process);
    process.send = (message, done) => {
      if (message?.event) { setImmediate(() => done(Object.assign(new Error('injected'), { code: 'ENOMEM' }))); return true; }
      return send(message, done);
    };
    serve();`);
  const solvers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), threads: () => 1, limits: { ...LAB_LIMITS, goalShare: 0 },
    createWorker: () => { assert.ok(solvers.every(goneFor), 'never two at once'); const solver = startLabSolver({ file: solvers.length ? childFile() : refusing }); solvers.push(solver); return solver; } });
  t.after(() => service.dispose());
  const { spotId } = await service.spot(RIVER, () => {});
  const started = performance.now();
  const progress = await settled(service, await service.solve({ spotId, iterations: 3 }));
  assert.equal(progress.state, 'failed');
  assert.ok(performance.now() - started >= SEND_LIMITS.tries * SEND_LIMITS.everyMs * 0.9, 'it tried, within its budget');
  await assert.rejects(service.node({ solveId: progress.solveId, path: [] }, () => {}), { code: 'LAB_FAILED' });
  assert.ok(endedItself(solvers[0].child.exit), 'it ended itself');
  const again = await settled(service, await service.solve({ spotId, iterations: 3 }));
  assert.deepEqual([again.state, again.iteration, solvers.length, goneFor(solvers[0])], ['done', 3, 2, true]);
});

test('through the service a request the relay could not give the child ends it: the solve fails, plainly, and the next solve is another child\'s', async (t) => {
  const relays = [];
  const solvers = [];
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), threads: () => 1,
    createWorker: () => {
      const relay = relayed(solvers.length ? {} : { refuse: 'node' });
      const solver = startLabSolver({ file: childFile(), relay: RELAY_ENTRY, spawnModule: relay.spawnModule });
      relays.push(relay);
      solvers.push(solver);
      return solver;
    } });
  t.after(async () => { await service.dispose(); for (const relay of relays) relay.close(); });
  const { spotId } = await service.spot(RIVER, () => {});
  const done = await settled(service, await service.solve({ spotId, iterations: 3 }));
  assert.equal(done.state, 'done');
  const asked = performance.now();
  await assert.rejects(service.node({ solveId: done.solveId, path: [] }, () => {}), { code: 'LAB_FAILED' });
  assert.ok(performance.now() - asked < LAB_LIMITS.replyMs, 'not when the time for a reply is up');
  assert.equal(service.status(done.solveId).state, 'failed');
  await waitFor(() => goneFor(solvers[0]));
  const again = await settled(service, await service.solve({ spotId, iterations: 3 }));
  assert.deepEqual([again.state, solvers.length], ['done', 2]);
  const sink = [];
  await service.node({ solveId: again.solveId, path: [] }, (payload) => sink.push(payload));
  assert.equal(sink.length, 1);
});

test('the child gets none of the options of this process, and does not run in the store', async (t) => {
  const kept = { ...process.env };
  process.env.NODE_OPTIONS = '--no-warnings';
  process.env.NODE_V8_COVERAGE = folder;
  process.env.NODE_COMPILE_CACHE = folder;
  let here;
  // In a folder whose name a file URL escapes: the child is given the path (fileURLToPath), not the URL's.
  const spaced = path.join(folder, 'a folder 한');
  fs.mkdirSync(spaced, { recursive: true });
  const file = childFile("process.on('message', () => process.send({ coverage: process.env.NODE_V8_COVERAGE, options: process.env.NODE_OPTIONS, cache: process.env.NODE_COMPILE_CACHE, gc: typeof globalThis.gc }));", spaced);
  try {
    // A worker's environment is a copy of this process's when it is made.
    here = solverHere(t, { file });
  } finally {
    for (const name of ['NODE_OPTIONS', 'NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE']) { if (kept[name] === undefined) delete process.env[name]; else process.env[name] = kept[name]; }
  }
  const { solver, until, notes } = await here;
  solver.postMessage({});
  const told = await until(() => true);
  await waitFor(() => notes.some((note) => note.spawned));
  const { spawned: { program, args, options } } = notes.find((note) => note.spawned);
  assert.equal(program, process.execPath);
  assert.equal(args[1], fileURLToPath(file), 'a path, not a URL\'s path name (which keeps %20 and, on Windows, a leading slash)');
  assert.notEqual(args[1], file.pathname);
  assert.deepEqual([args[0], ...args.slice(2)], ['--expose-gc', CHILD_FLAG, CHILD_PROTOCOL], 'gc(), for a solve that failed to let go of its arrays');
  assert.equal(options.cwd, path.dirname(args[1]));
  assert.deepEqual(Object.entries(options.env).filter(([name]) => /^NODE_(OPTIONS|V8_COVERAGE|COMPILE_CACHE)$/i.test(name)), [['NODE_V8_COVERAGE', '']]);
  // What the child itself sees: spawn() fills in a coverage directory it was not told about.
  assert.deepEqual(told, { coverage: '', options: undefined, cache: undefined, gc: 'function' });
  assert.deepEqual([options.detached, options.windowsHide, options.serialization, options.stdio], [undefined, true, 'advanced', ['ignore', 'ignore', 'ignore', 'pipe', 'ipc']]);
});

// #498 PR-B1 (DESIGN §11.6): the product's relay and child entry as the service starts them, not childFile(), which clears
// the arguments and so the child's check of the protocol.
const preflopData = (name) => new URL(`../training/data/${name}`, import.meta.url);
const PREFLOP_PINS = Object.fromEntries(['allin2', 'allin3'].map((name) => [name === 'allin2' ? 'pair' : 'triple', fs.readFileSync(preflopData(`${name}-v1.sha256`), 'utf8').split(/\s+/)[0]]));
async function preflopStartOf() {
  const { labSpecOf, preflopLabRequest } = await import('../training/preflop-solver/request.js');
  const request = preflopLabRequest({ seats: 2, stacksBb: [15, 15] });
  const { hash } = labSpecOf(request, { pins: PREFLOP_PINS });
  return { hash, message: { id: 1, type: 'preflopStart', request: { ...request, gainTarget: 0.009 }, specHash: hash,
    tables: { pair: { bytes: fs.readFileSync(preflopData('allin2-v1.bin')), sha256: PREFLOP_PINS.pair } }, deadlineMs: 60_000, workers: 0, maxBytes: 2 ** 31 } };
}
/** The product's solver, with what it says and how it ended. */
function productSolver(t, options) {
  const solver = startLabSolver(options);
  const heard = [];
  const errors = [];
  solver.on('message', (message) => heard.push(message));
  solver.on('error', (error) => errors.push(error));
  const exited = new Promise((resolve) => { solver.once('exit', resolve); });
  t.after(() => within(solver.terminate()));
  return { solver, heard, errors, exited };
}

test('B1: the relay tells the child the protocol the service loaded: a child of another ends at once and answers nothing; with the same one the next solve stands', async (t) => {
  const { message, hash } = await preflopStartOf();
  const other = productSolver(t, { protocol: `${CHILD_PROTOCOL}x` });
  other.solver.postMessage(message);
  assert.equal(await within(other.exited), true, 'its end is seen');
  assert.deepEqual(other.heard, [], 'nothing was answered');
  assert.deepEqual(other.errors.map((error) => error?.code), ['LAB_CHILD_ENDED'], 'a death, not a start that failed otherwise');
  assert.equal(endedItself(other.solver.child.exit), true, 'it ended itself');
  // the same protocol (the default: this process's): the start is answered and the two-seat solve runs to its end
  const same = productSolver(t, {});
  same.solver.postMessage(message);
  await waitFor(() => same.heard.some((m) => m.event === 'done' || m.event === 'failed'), MORTAL_MS);
  assert.equal(same.heard.find((m) => m.id === 1)?.ok, true);
  assert.equal(same.heard.find((m) => m.event === 'done' || m.event === 'failed').event, 'done');
  same.solver.postMessage({ id: 2, type: 'result' });
  await waitFor(() => same.heard.some((m) => m.event === 'measured'));
  const { decodeResult } = await import('../training/preflop-solver/result.js');
  const answer = same.heard.find((m) => m.id === 2);
  assert.equal(decodeResult(answer.result.bytes).hashes.spec, hash);
  // the diagnostic comes after the answer it measures, from the child's own process
  assert.ok(same.heard.indexOf(answer) < same.heard.findIndex((m) => m.event === 'measured'));
  assert.ok(same.heard.find((m) => m.event === 'measured').maxRssBytes > 0);
  assert.deepEqual(same.errors, []);
});

test('B1: a service started before B1 (its workerData has no protocol) still solves through the new relay and child: the protocol it speaks, 2', async (t) => {
  const { MessageChannel: Channel } = await import('node:worker_threads');
  const { LEGACY_PROTOCOL } = await import('../tools/lab-solver-relay.js');
  assert.equal(LEGACY_PROTOCOL, '2');
  // main's LabSolver, as it made its relay
  const { port1: control, port2 } = new Channel();
  const relayUrl = new URL('../tools/lab-solver-relay.js', import.meta.url);
  const childUrl = new URL('../tools/lab-solver-child.js', import.meta.url);
  const relay = new Worker(relayUrl, { execArgv: [], workerData: { labSolverRelay: true, file: String(childUrl), spawnModule: null, control: port2 }, transferList: [port2] });
  const heard = [];
  const notes = [];
  relay.on('message', (message) => heard.push(message));
  relay.on('error', () => {});
  control.on('message', (note) => notes.push(note));
  const gone = new Promise((resolve) => { relay.once('exit', resolve); });
  t.after(async () => { control.postMessage({ end: true }); await within(gone); control.close(); });
  relay.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 3, workers: 1, active: 1 });
  await waitFor(() => heard.some((m) => m.event === 'done' || m.event === 'failed'), MORTAL_MS);
  assert.equal(heard.find((m) => m.id === 1)?.ok, true);
  assert.equal(heard.find((m) => m.event === 'done' || m.event === 'failed').event, 'done', 'a river solve of the old service, as before');
  assert.ok(notes.some((note) => typeof note?.pid === 'number'));
});

test('B1: a relay started with no protocol tells its child LEGACY_PROTOCOL, the literal, even beside a protocol on disk that is another', async () => {
  const { LEGACY_PROTOCOL } = await import('../tools/lab-solver-relay.js');
  // A copy of the relay beside a lab-solver-process.js of a later version (its CHILD_PROTOCOL is not the legacy one): a relay
  // that took the protocol on disk for a service that names none would tell the child that one, and the child would speak it.
  const root = createOwnedTempDir('lab-solver-process');
  fs.mkdirSync(path.join(root, 'tools'));
  fs.mkdirSync(path.join(root, 'shared'));
  fs.copyFileSync(new URL('../tools/lab-solver-relay.js', import.meta.url), path.join(root, 'tools', 'lab-solver-relay.js'));
  fs.copyFileSync(new URL('../shared/child-spawn-options.js', import.meta.url), path.join(root, 'shared', 'child-spawn-options.js'));
  const later = `${LEGACY_PROTOCOL}9`;
  fs.writeFileSync(path.join(root, 'tools', 'lab-solver-process.js'),
    `export const CHILD_FLAG = ${JSON.stringify(CHILD_FLAG)};\nexport const PARENT_PIPE = ${PARENT_PIPE};\nexport const CHILD_PROTOCOL = ${JSON.stringify(later)};\n`);
  // The relay's thread, with a spawn that says what it was asked for and makes nothing (the relay then ends its thread).
  const entry = path.join(root, 'entry.mjs');
  fs.writeFileSync(entry, [
    "import { parentPort, workerData } from 'node:worker_threads';",
    'const { relayThread } = await import(workerData.relay);',
    "const spawnChild = (command, args) => { parentPort.postMessage({ args }); throw new Error('recorded'); };",
    "await relayThread({ file: workerData.file, control: workerData.control, ...('protocol' in workerData ? { protocol: workerData.protocol } : {}), spawnChild });",
  ].join('\n'));
  const told = async (named) => {
    const { port1, port2 } = new MessageChannel();
    const thread = new Worker(entry, { execArgv: [], transferList: [port2], workerData: {
      relay: String(pathToFileURL(path.join(root, 'tools', 'lab-solver-relay.js'))), file: String(new URL('../tools/lab-solver-child.js', import.meta.url)), control: port2, ...named } });
    const ended = once(thread, 'exit');
    const [message] = await once(thread, 'message');
    await ended;
    port1.close();
    return message.args.at(-1);
  };
  assert.equal(await told({}), LEGACY_PROTOCOL, 'a service that names none: the literal');
  assert.notEqual(LEGACY_PROTOCOL, later);
  assert.equal(await told({ protocol: later }), later, 'a service that names one: that one');
});

test('B1: in one service, a solve whose child speaks another protocol fails with nothing of it kept, and the next start of the same spec solves', async (t) => {
  let made = 0;
  const cache = createOwnedTempDir('lab-solver-process');
  const service = createLabService({ storeDir: createOwnedTempDir('lab-solver-process'), preflopCacheDir: cache, threads: () => 1, playing: () => false,
    createWorker: () => startLabSolver((made += 1) === 1 ? { protocol: `${CHILD_PROTOCOL}x` } : {}) });
  t.after(() => service.dispose().catch(() => {}));
  // (a ref'd timer: the service unrefs its child, and this test must hear the child's end)
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const body = { seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null };
  const over = async (solveId) => {
    let answer;
    for (const start = performance.now(); ; await sleep(10)) {
      answer = await service.preflopStatus(solveId, () => {});
      if (!['starting', 'running', 'finishing'].includes(answer.preflop.state)) return answer;
      assert.ok(performance.now() - start < MORTAL_MS, 'it ends');
    }
  };
  const first = (await service.preflopSolve(body, () => {})).preflop.solveId;
  const failed = await over(first);
  assert.deepEqual([failed.preflop.state, failed.preflop.code, failed.summary], ['failed', 'LAB_FAILED', undefined]);
  await assert.rejects(service.preflopNode({ id: first, node: 0 }, () => {}), { code: 'LAB_FAILED' });
  assert.deepEqual(fs.readdirSync(cache, { recursive: true }).filter((name) => String(name).endsWith('.bin')), [], 'nothing of it in the cache');
  // the same spec again, in the same service: a new solve on a new child, which solves it
  const second = (await service.preflopSolve(body, () => {})).preflop.solveId;
  assert.notEqual(second, first);
  const done = await over(second);
  assert.deepEqual([done.preflop.state, made, done.summary.seats], ['done', 2, 2]);
});

test('B1: a preflop solve\'s deadline counts from when the child received its start, the wait for its watching thread included', async (t) => {
  const { message } = await preflopStartOf();
  // A watching thread that is at its read two seconds after the child received its first message (a mark the child makes as it
  // receives it): the start waits that long in the child, however late after the child's start the parent sent it.
  let marks = 0;
  const lateChild = () => {
    marks += 1;
    const mark = path.join(folder, `received-${marks}`);
    const late = script(`import { parentPort } from 'node:worker_threads'; import fs from 'node:fs';
      const look = setInterval(() => { if (fs.existsSync(${JSON.stringify(mark)})) { clearInterval(look); setTimeout(() => parentPort.postMessage('reading'), 2000); } }, 5);
      setInterval(() => {}, 60_000);`);
    return childFile(`const { writeFileSync } = await import('node:fs');
      process.once('message', () => { writeFileSync(${JSON.stringify(mark)}, ''); });
      serve({ watch: new URL(${JSON.stringify(late.href)}) });`);
  };
  const slow = await solverHere(t, { file: lateChild() });
  // a second's deadline: past by the time the job has the start
  slow.solver.postMessage({ ...message, deadlineMs: 1000 });
  const refused = await slow.until((m) => m.id === 1);
  assert.deepEqual([refused.ok, refused.code], [false, 'LAB_TIMEOUT']);
  assert.equal((await slow.until((m) => m.event === 'failed')).code, 'LAB_TIMEOUT');
  // the control: the same wait, a deadline that covers it
  const roomy = await solverHere(t, { file: lateChild() });
  roomy.solver.postMessage({ ...message, deadlineMs: 60_000 });
  const started = await roomy.until((m) => m.id === 1);
  assert.equal(started.ok, true);
  assert.ok(started.result.status.elapsedMs >= 1900, `the wait is in its elapsed time (${started.result.status.elapsedMs} ms)`);
  assert.equal((await roomy.until((m) => m.event === 'done' || m.event === 'failed', MORTAL_MS)).event, 'done');
});

test('B1: the child picks its job by the first message: a preflopStart the preflop job, anything else the postflop one', async (t) => {
  const { message } = await preflopStartOf();
  // a postflop child takes a preflopStart that comes after its start as a request it does not know
  const postflop = productSolver(t, {});
  postflop.solver.postMessage({ ...START, spec: normalizeSpec(presetSpec('river', 'light')), target: 1 });
  postflop.solver.postMessage({ ...message, id: 2 });
  await waitFor(() => postflop.heard.some((m) => m.id === 1) && postflop.heard.some((m) => m.id === 2));
  assert.equal(postflop.heard.find((m) => m.id === 1).ok, true);
  assert.deepEqual(postflop.heard.find((m) => m.id === 2), { id: 2, ok: false, code: 'LAB_SPEC_INVALID', notices: 0 });
  // a preflop child takes a postflop start as a request it does not know
  const preflop = productSolver(t, {});
  preflop.solver.postMessage(message);
  preflop.solver.postMessage({ ...START, id: 2 });
  await waitFor(() => preflop.heard.some((m) => m.id === 2));
  assert.deepEqual(preflop.heard.find((m) => m.id === 2), { id: 2, ok: false, code: 'LAB_SPEC_INVALID', notices: 0 });
  await waitFor(() => preflop.heard.some((m) => m.event === 'done' || m.event === 'failed'), MORTAL_MS);
  assert.equal(preflop.heard.find((m) => m.event === 'done' || m.event === 'failed').event, 'done');
});
