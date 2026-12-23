// The lab with the solver child against the lab as it was (#445): the same requests, in the same order and the same
// bursts, to a service whose solver is main's worker thread (test/helpers/lab-old-worker.mjs) and to one whose solver is
// the child (tools/lab-solver-process.js). What each request is answered (its code, or what it returned and sent), the
// order the answers come in, the state each solve settles in, and the trainer record and chart views written, are the
// same. The first programs are orders a review found to differ once; the rest are drawn from seeds.
//
// What may differ by design is left out of the comparison, and only that: the time a solve took (elapsedMs, and where a
// running solve had got to when it was looked at, which is a matter of speed), the ids the service draws at random, the
// times written in the files, and when an answer the solver has no part in (a spot's ranges, a status, an answer naming
// no question) comes beside one it has: a process takes longer to start than a thread. The programs are drawn so that no answer depends on that speed
// (see drawProgram): where main's own answer would change with how fast its worker ran, it is not asked.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { labGate } from '../tools/drill-cli.js';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// The lab keeps nothing in the event loop: the test holds it while it waits.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const SPOTS = {
  A: { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' },
  B: { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Qs', '8d', '3c', '7h', '2s'], tree: 'light' },
};
const OLD = new URL('./helpers/lab-old-worker.mjs', import.meta.url);
const CHILD = new URL('../tools/lab-solver-child.js', import.meta.url);
const RELAY_SPAWN = new URL('./helpers/lab-relay-spawn.mjs', import.meta.url);
const RELAY_ENTRY = new URL('./helpers/lab-relay-entry.mjs', import.meta.url);
const folder = createOwnedTempDir('lab-solver-differential');
// A solver thread of the child that cannot fill a typed array while it handles its init (the seam `failAt: 'start'`).
const START_FAILS = pathToFileURL(path.join(folder, 'thread-start-fails.mjs'));
fs.writeFileSync(START_FAILS, `
  import { parentPort } from 'node:worker_threads';
  const on = parentPort.on.bind(parentPort);
  parentPort.on = (type, listener) => on(type, type !== 'message' ? listener : (message) => {
    if (message?.type !== 'init') return listener(message);
    const typed = Object.getPrototypeOf(Int8Array.prototype);
    const { fill } = typed;
    typed.fill = () => { throw new RangeError('injected: an array cannot be made'); };
    try { return listener(message); } finally { typed.fill = fill; }
  });
  await import(${JSON.stringify(new URL('../tools/solver-worker-thread.js', import.meta.url).href)});`);
/**
 * A child with seams: its solver thread fails at its `failAt`-th iteration (the child's own, otherwise), so its solve
 * fails there (`'start'`: its solver threads cannot make an array as they start, a RangeError, as in main's worker);
 * with `fatal` ({ type, count, afterMs }) it dies, by its own SIGKILL, once its `count`-th answer to a request of `type`
 * has been written (`afterMs` later, when given).
 */
function childWith({ failAt = null, fatal = null }) {
  const file = path.join(folder, `child-${failAt}-${fatal ? `${fatal.type}-${fatal.count}-${fatal.afterMs ?? 0}` : 'none'}.mjs`);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 120_000).unref();
      process.argv.length = 2;
      const failAt = ${JSON.stringify(failAt)};
      const fatal = ${JSON.stringify(fatal)};
      const threads = (await import('node:worker_threads')).default;
      const { Worker } = threads;
      if (failAt === 'start') {
        // Each solver thread is started from a module that, while it handles its first message (init), cannot fill a
        // typed array: what the kernel makes as it starts.
        threads.Worker = class extends Worker {
          constructor(file, options) {
            if (!options?.workerData?.role) { super(file, options); return; }
            super(new URL(${JSON.stringify(START_FAILS.href)}), options);
          }
        };
        (await import('node:module')).syncBuiltinESMExports();
      }
      const { postMessage } = Worker.prototype;
      let asked = 0;
      Worker.prototype.postMessage = function post(message, transfer) {
        const fails = failAt !== null && message?.type === 'iterate' && (asked += 1) === failAt;
        return postMessage.call(this, fails ? { ...message, type: 'nonsense' } : message, transfer);
      };
      const types = new Map();
      if (fatal) {
        let answered = 0;
        const send = process.send.bind(process);
        process.send = (message, done) => send(message, (error) => {
          done?.(error);
          if (!error && message?.id !== undefined && types.get(message.id) === fatal.type && (answered += 1) === fatal.count) {
            const die = () => process.kill(process.pid, 'SIGKILL');
            if (fatal.afterMs) setTimeout(die, fatal.afterMs); else die();
          }
        });
      }
      const { serveLabSolver } = await import(${JSON.stringify(CHILD.href)});
      serveLabSolver();
      // Only now, and first in line: Node keeps what the parent sends until this process has a 'message' listener, then
      // gives it to the listeners there are. One added before serveLabSolver's (as this was) took what came while the
      // module above loaded, and the solver never had it (a start not answered, on Windows Node 20).
      if (fatal) process.prependListener('message', (message) => { if (message?.id !== undefined) types.set(message.id, message.type); });
    `);
  }
  return pathToFileURL(file);
}
// With `hold` ({ type, ms }), main's worker is held right before it posts its first answer to a request of that type, and
// the child's relay once it has read that answer, before it passes it on: the same place on the way to the service.
// With `fatal.heldMs`, the child's relay is held that long right after it heard the child's end (before it reads the rest
// of the channel and tells the death), and main's worker dies that much later: its death told as late. With
// `fatal.heard`, the child's relay is started the same way but not held (mode=real: the same relay and a real child, the
// moment the relay heard the child's end said on the channel), so that a premise can see when the death came.
let holds = 0;
// Where a run records when a relay of it heard its child's end ({ exitAt } on the seam's channel), when one is asked.
let exitsHeard = null;
// How long a run waits, once it is over, for what its relays said of their child's end.
const EXIT_HEARD_MS = 2000;
const relaySpawn = (query) => {
  const name = `differential-${process.pid}-${holds += 1}`;
  if (exitsHeard) {
    const heard = exitsHeard;
    const channel = new BroadcastChannel(name);
    channel.unref();
    channel.onmessage = ({ data }) => { if (data?.exitAt !== undefined) { heard.push(data.exitAt); channel.close(); } };
    heard.channels.push(channel);
  }
  return `${RELAY_SPAWN.href}?channel=${name}&${query}`;
};
const heldRelay = ({ type, ms }) => relaySpawn(`mode=held-reply&type=${type}&hold=${ms}`);
const solvers = {
  old: ({ failAt, fatal, hold = null }) => new Worker(OLD, { execArgv: [], workerData: { failAt, fatal, hold } }),
  child: ({ failAt, fatal, hold = null }) => startLabSolver({ ...(failAt === null && !fatal ? {} : { file: childWith({ failAt, fatal }) }),
    ...(hold ? { relay: RELAY_ENTRY, spawnModule: heldRelay(hold) } : fatal?.heldMs ? { relay: RELAY_ENTRY, spawnModule: relaySpawn(`mode=held-exit&hold=${fatal.heldMs}`) }
      : fatal?.heard ? { relay: RELAY_ENTRY, spawnModule: relaySpawn('mode=real') } : {}) }),
};

// The helper of a `poll` burst: told a number of ms on a line, it writes a byte back that long after.
const POLL_SOURCE = `let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  buffer += data;
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const ms = Number(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    setTimeout(() => { process.stdout.write('x'); }, ms);
  }
});
process.stdin.on('end', () => { process.exit(0); });`;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// Far longer than any answer takes here (a river spot's solve, a question): one that has not come by then will not.
const NO_ANSWER_MS = 30_000;
/** This process does nothing else for `ms`: what the solver says meanwhile is read in one go. */
const block = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };
const TIMES = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/;
const SPEED = ['iteration', 'revision', 'measuredAt', 'exploitabilityBb', 'exploitabilityShare', 'converged'];
const IDS = new Set(['solveId', 'spotId', 'questionId']);
/**
 * A value as it is compared: ids by the order they first came in, times and speed left out (`loose`: speed left out of
 * a stopped solve too, for a program whose solve stops at a time and not at a count).
 */
function plain(value, ids, loose = false) {
  if (Array.isArray(value)) return value.map((item) => plain(item, ids, loose));
  if (typeof value === 'string') return TIMES.test(value) ? 'time' : value;
  if (!value || typeof value !== 'object') return value;
  // Where a running solve had got to depends on how fast it runs; that it was running, and its target, do not.
  const running = loose || (value.running === true && (value.iteration ?? 0) > 0);
  const out = {};
  // What is left of the speed: whether a strategy is named by the iteration it was made at.
  if (running && 'revision' in value && 'iteration' in value) out.revisionIsIteration = value.revision === value.iteration;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'elapsedMs' || (running && SPEED.includes(key))) continue;
    if (IDS.has(key) && typeof item === 'string') {
      if (!ids.has(item)) ids.set(item, `${key}#${ids.size + 1}`);
      out[key] = ids.get(item);
    } else out[key] = plain(item, ids, loose);
  }
  return out;
}

/**
 * Runs `program` on a lab whose solver is `kind`, and returns what came of it. A program is a list of bursts: the
 * requests of a burst are made at once; then each is waited for; a solve left running then is waited for until it stops.
 * Requests name what they are about as the program knows it: the last solve that was answered, the questions dealt so
 * far (-1 the last). A burst may also have:
 *   block      ms this process does nothing else, so that what the solver says meanwhile is read in one go: by default
 *              once the first request has gone out to the solver (the service asks it a turn or two later), from the
 *              check phase;
 *   holdAfter  ... instead right where the burst's `holdAfter`-th request goes out to the solver;
 *   holdAt     ... instead `holdAt` ms after the burst's first request was answered, from a timer;
 *   delay      ms to wait first: the burst is then made from a timer;
 *   after      'answered' or 'stopped': the burst is made once the last burst that was not waited for (`nowait`) had its
 *              first request answered, or had its solve stop;
 *   lock       whether another holds the drill lock from now on (the gate then says LOCKED, and the lab tries again);
 *   amid       a request made from a timer that comes due while the solver's first answer of the burst is told (this
 *              process does nothing else for `amid.block` ms there): one that comes between answers read in one go;
 *   nowait     the next burst does not wait for this one, which is waited for at the end;
 *   fs         a thread-pool completion (a stat) is asked for as the hold begins: it is ready before anything else;
 *   poll       { after, op }: another source of I/O (a pipe from a helper process) becomes readable `after` ms into the
 *              hold, and its read makes `op`: a request that comes from the poll phase beside what the solver said.
 * A request may have `codeOnly` (only whether it was answered, and its code, are compared: an answer from a solve that
 * stopped at a time).
 * A program may have `fail`, `fatal` and `hold` (the solver's seams, for its `nth` solver), `limits` (the lab's, over
 * LAB_LIMITS) and `loose` (speed is left out of stopped solves too).
 */
// `timing`, when given, is filled with when things happened in the run (epoch ms, not compared): `answered[burst]` its
// first request's answer, `holds` each hold of this process ([from, to]), `unlocked[burst]` the drill lock's release,
// `exits` when a held relay heard its child's end, `replies` each answer's iteration and running as the lab gave them,
// `gates` each call of the drill lock's gate ({ at, refused }: refused while another held the lock).
async function run(kind, { bursts, fail = null, fatal = null, hold: held = null, limits = null, loose = false }, timing = null) {
  const store = createOwnedTempDir('lab-solver-differential');
  const stamp = () => performance.timeOrigin + performance.now();
  const times = timing ?? {};
  Object.assign(times, { answered: [], holds: [], unlocked: [], exits: Object.assign([], { channels: [] }), replies: [], gates: [] });
  exitsHeard = times.exits;
  let made = 0;
  let posted = 0;
  let holding = null;
  let amid = null;
  let prelude = null;
  let locked = false;
  let seed = 0;
  /** The solver, its requests counted as they go out. */
  const counted = (solver) => {
    solver.on('message', (message) => {
      if (!amid || message?.id === undefined) return;
      const { ms, issue } = amid;
      amid = null;
      setTimeout(issue, 0);
      block(ms);
    });
    const post = solver.postMessage.bind(solver);
    solver.postMessage = (...args) => {
      posted += 1;
      const out = post(...args);
      if (holding && posted === holding.at) { const { ms } = holding; holding = null; hold(ms); }
      return out;
    };
    return solver;
  };
  /** A hold of the burst: what it asks for as it begins (fs, poll), then nothing else for `ms`. */
  const hold = (ms) => { const begin = prelude; prelude = null; begin?.(); const from = stamp(); block(ms); times.holds.push([from, stamp()]); };
  const seams = () => ({ failAt: fail && fail.nth === made ? fail.at : null,
    fatal: fatal && fatal.nth === made ? { type: fatal.type, count: fatal.count, afterMs: fatal.afterMs ?? 0, heldMs: fatal.heldMs ?? 0, heard: fatal.heard ?? false } : null,
    hold: held && held.nth === made ? { type: held.type, ms: held.ms } : null });
  const gate = (dir, options) => {
    times.gates.push({ at: stamp(), refused: locked });
    if (locked) throw Object.assign(new Error('held by another'), { code: 'LOCKED' });
    return labGate(dir, options);
  };
  const service = createLabService({ storeDir: store, threads: () => 1, playing: () => false, dealSeed: () => (seed += 1), gate,
    limits: limits ? { ...LAB_LIMITS, ...limits } : LAB_LIMITS, createWorker: () => { made += 1; return counted(solvers[kind](seams())); } });
  const ids = new Map();
  const spots = {};
  const questions = [];
  let last = null;
  const log = [];
  const deferred = [];
  // Every solver-related completion and content delivery of the program, in the order they happened, by burst and request.
  const sequence = [];
  // Another source of I/O for the poll phase: a process that writes a byte back `ms` after it is told `ms`.
  let source = null;
  try {
    if (bursts.some((burst) => burst.poll)) {
      const helper = spawn(process.execPath, ['-e', POLL_SOURCE], { stdio: ['pipe', 'pipe', 'ignore'] });
      const gone = new Promise((resolve) => { helper.once('exit', resolve); });
      source = { helper, gone };
      helper.stdin.write('0\n');
      // Its first byte, or its end, or a bound: a helper that ends or does not answer fails the run, which ends it.
      let bound;
      const first = await Promise.race([new Promise((resolve) => { helper.stdout.once('data', () => resolve('read')); }),
        gone.then(() => 'ended'), new Promise((resolve) => { bound = setTimeout(() => resolve('no answer in 10 s'), 10_000); })]);
      clearTimeout(bound);
      if (first !== 'read') throw new Error(`the poll helper did not answer its first line (${first})`);
    }
    for (const [name, fields] of Object.entries(SPOTS)) { spots[name] = (await service.spot(fields, () => {})).spotId; ids.set(spots[name], `spot ${name}`); }
    let previous = null;
    for (const [index, burst] of bursts.entries()) {
      const { ops, block: busy = 0, holdAfter = 0, holdAt = null, delay = 0, after = null, lock, amid: between = null, nowait = false, fs: completion = false, poll = null } = burst;
      if (after) await (after === 'stopped' ? previous.finished : previous.answered);
      if (delay) await sleep(delay);
      if (lock !== undefined) { locked = lock; if (!lock) times.unlocked[index] = stamp(); }
      const said = [];
      const order = [];
      const waits = [];
      // The questions as the burst began. A request made later in it (`then`, `amid`) names one of these too: which
      // question "the last one" is must not depend on how soon a question dealt in the same burst came back.
      const known = [...questions];
      let first = null; // the first request's answer, recorded
      const issue = (op, at) => {
        // What the solver has no part in: a spot's ranges, a status, an answer naming no question (none was dealt that far
        // back). Where it ends beside the solver's answers is a matter of how fast those come.
        const solver = !['ranges', 'status'].includes(op.op) && !(op.op === 'answer' && known.at(op.question) === undefined);
        const sent = [];
        const send = (payload) => {
          sent.push(op.codeOnly ? 'sent' : plain(payload, ids, loose));
          if (solver) sequence.push(`${index}/${at} sent`);
          if (op.then) waits.push(sleep(op.then.after).then(() => issue(op.then.op, `${at}+`)));
        };
        let asked;
        try {
          if (op.op === 'solve') asked = service.solve({ spotId: spots[op.spot], iterations: op.iterations, replace: op.replace ? last : undefined });
          else if (op.op === 'status') asked = service.status(last);
          else if (op.op === 'stop') asked = service.stop(last);
          else if (op.op === 'node') asked = service.node({ solveId: last, path: op.path, revision: op.current ? service.status(last).revision : null }, send);
          else if (op.op === 'deal') asked = service.deal({ solveId: last }, send);
          else if (op.op === 'answer') asked = service.answer({ questionId: known.at(op.question)?.questionId, action: op.action }, send);
          else if (op.op === 'ranges') asked = service.spotRanges({ spotId: spots[op.spot] }, send);
        } catch (error) { asked = Promise.reject(error); }
        // A request never answered is a difference too, told as one (NO_ANSWER), and the run goes on.
        let bound;
        const answered = Promise.race([Promise.resolve(asked), new Promise((resolve, reject) => {
          bound = setTimeout(() => reject(Object.assign(new Error('no answer'), { code: 'NO_ANSWER' })), NO_ANSWER_MS);
        })]).finally(() => clearTimeout(bound));
        const settled = answered.then(
          (value) => {
            if (at === '0') times.answered[index] = stamp();
            times.replies.push({ burst: index, at, iteration: value?.iteration ?? null, running: value?.running ?? null });
            if (solver) { order.push(at); sequence.push(`${index}/${at}`); } said.push([at, { value: op.codeOnly ? 'answered' : plain(value, ids, loose), sent }]); if (op.op === 'solve') last = value.solveId; if (op.op === 'deal') questions.push(value.question);
          },
          (error) => {
            if (at === '0') times.answered[index] = stamp();
            if (solver) { order.push(at); sequence.push(`${index}/${at}`); } said.push([at, { code: error.code ?? String(error), solve: op.codeOnly ? undefined : plain(error.solve, ids, loose), sent }]);
          });
        waits.push(settled);
        if (at === '0') first = settled;
      };
      const before = posted;
      if (busy && holdAfter) holding = { at: before + holdAfter, ms: busy };
      // A request made from something that comes later (`amid`, `poll`) is waited for from now: the burst is not over
      // before it is made. Not made in time is a difference, told as one (NO_ANSWER), and the run goes on.
      const later = (label) => {
        let made = null;
        let bound;
        waits.push(Promise.race([new Promise((resolve) => { made = resolve; }), new Promise((resolve) => {
          bound = setTimeout(() => { said.push([label, { code: 'NO_ANSWER' }]); resolve(); }, NO_ANSWER_MS);
        })]).finally(() => clearTimeout(bound)));
        return () => made();
      };
      if (between) {
        const made = later('amid');
        amid = { ms: between.block, issue: () => { issue(between.op, 'amid'); made(); } };
      }
      if (completion || poll) {
        prelude = () => {
          if (completion) fs.stat(store, () => {});
          if (poll) source.helper.stdin.write(`${poll.after}\n`);
        };
      }
      if (poll) {
        const made = later('poll');
        source.helper.stdout.once('data', () => { issue(poll.op, 'poll'); made(); });
      }
      ops.forEach((op, at) => issue(op, String(at)));
      const answered = first;
      if (busy && holdAt !== null) waits.push(answered.then(() => sleep(holdAt)).then(() => hold(busy)));
      else if (busy && !holdAfter) {
        // Held once a request is out: what the solver says to it meanwhile is then read in one go.
        for (let k = 0; k < 100 && posted === before; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
        hold(busy);
      }
      const finish = async () => {
        for (let k = 0; k < waits.length; k += 1) await waits[k];
        // A solve that still runs is waited for: where it stops does not depend on how fast it got there.
        let settled = null;
        const until = performance.now() + 20_000;
        while (last !== null) {
          try { settled = service.status(last); } catch (error) { settled = { code: error.code }; break; }
          if (settled.state !== 'running') break;
          // Still running 20 s on (a few hundred iterations of a river spot take well under one): a difference, told as one.
          if (performance.now() > until) { settled = { code: 'DID_NOT_STOP' }; break; }
          await sleep(5);
        }
        return { said: said.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), order, settled: plain(settled, ids, loose) };
      };
      if (nowait) { const finished = finish(); deferred.push([index, finished]); previous = { answered, finished }; } else log[index] = await finish();
      holding = null;
      amid = null;
      prelude = null;
    }
    for (const [index, done] of deferred) log[index] = await done;
  } finally {
    // The helper ends even when the lab's end could not be confirmed.
    exitsHeard = null;
    try { await service.dispose(); } finally {
      // What a relay said of its child's end comes on a channel of its own, read in a later turn than the relay's own
      // messages: a run that ends right after the death was heard would close the channel first. It is waited for, a
      // while (every relay here ends its child before it ends, and says so), before the channels close.
      for (const until = performance.now() + EXIT_HEARD_MS; times.exits.length < times.exits.channels.length && performance.now() < until;) await sleep(5);
      for (const channel of times.exits.channels) channel.close();
      // Through its handle, with SIGKILL (a stopped helper does not act on SIGTERM), and not waited for without end.
      if (source) {
        source.helper.kill('SIGKILL');
        let bound;
        await Promise.race([source.gone, new Promise((resolve) => { bound = setTimeout(resolve, 10_000); })]);
        clearTimeout(bound);
      }
    }
  }
  const read = (name) => { try { return plain(JSON.parse(fs.readFileSync(path.join(store, '.training', name), 'utf8')), ids, loose); } catch (error) { return error.code; } };
  return { log, sequence, trainer: read('lab-trainer.json'), ledger: read('grid-exposure-log.json'), recent: read('grid-exposures.json'), made };
}

/** Whether a result has a request no one answered, or a solve that did not stop. */
const unanswered = (result) => /"(NO_ANSWER|DID_NOT_STOP)"/.test(JSON.stringify(result));

/** Where two results first part, and what each has there; null when they do not. */
function parting(a, b, at = '') {
  if (Object.is(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    // An array's length and a key that is there on one side only part them too (r5, sol: an empty slot added at the end
    // of an array, which the route sends as a null, had the same keys).
    if (Array.isArray(a) && a.length !== b.length) return `${at || '(top)'}: before ${a.length} entries, now ${b.length}`;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (Object.hasOwn(a, key) !== Object.hasOwn(b, key)) return `${at}.${key}: there ${Object.hasOwn(a, key) ? 'before only' : 'now only'}`;
      const found = parting(a[key], b[key], `${at}.${key}`);
      if (found) return found;
    }
    return null;
  }
  const text = (value) => (value === undefined ? 'undefined' : JSON.stringify(value)).slice(0, 300);
  return `${at || '(top)'}: before ${text(a)}, now ${text(b)}`;
}

/**
 * Both sides' runs of a program, and when things happened in each (never compared). `runSide(kind, program, timing)` is
 * `run`; the tests of the comparison itself (the end of this file's helpers) hand in one that makes the sides up.
 */
async function bothSides(program, runSide = run) {
  const timing = { old: {}, child: {} };
  const old = await runSide('old', program, timing.old);
  const child = await runSide('child', program, timing.child);
  return { old, child, timing };
}

async function same(label, program, runSide = run) {
  const { old, child, timing } = await bothSides(program, runSide);
  assert.deepEqual(child, old, label);
  // The same on both sides is not enough there: such a program says nothing.
  assert.equal(unanswered(old), false, `${label}: something was not answered`);
  // When things happened, on each side, for a premise to look at (never compared).
  return { ...old, timing };
}

// A program of a test below is there to show one order (its premise, asserted of main's run). Whether that order comes
// about is a matter of speed: on a slow machine a timer can be late, a solver slower than a hold. Every run is compared
// (`same`: a difference fails at once); a run where the premise did not come about is made again, at most
// PREMISE_RETRIES times, and never coming about fails the test with what each run showed instead.
//
// Where the platform decides which of two outcomes a run comes to (d12: which of a timer that came due during a hold, a
// solver's end, and what the solver said meanwhile the service hears first is the event loop's, and differs by OS and
// Node version), `outcomes` names the two: ① what the solver said is read first, ② the timer or the end that came due
// during the hold is. The platform fixes it for a kind of event loop, not for a run (#490: on Windows Node 20 main's
// worker came to ① and the child to ② in one run, and the next run passed), so with `outcomes` the two sides are not
// compared whole until each is placed on its own: a run whose premise came about is judged in this order,
//   - a side that is neither outcome fails at once: a third outcome is not made again until it goes away;
//   - the sides at different outcomes are two runs that went different ways, not a difference between the two solvers:
//     the program is made again (as for a missed premise, within PREMISE_RETRIES, and said in the diagnostic);
//   - the sides at the same outcome are compared whole, and any difference there fails at once.
// Without `outcomes` every run's sides are compared whole at once, as before.
const PREMISE_RETRIES = 3;
async function sameWhere(t, label, program, premise, outcomes = null, { runSide = run } = {}) {
  const missed = [];
  const again = (reason) => {
    missed.push(reason);
    assert.ok(missed.length <= PREMISE_RETRIES, `${label}: not settled in ${PREMISE_RETRIES + 1} runs (retried ${PREMISE_RETRIES} times, never skipped):\n${missed.join('\n---\n')}`);
  };
  for (;;) {
    let seen;
    let placed = null;
    if (!outcomes) seen = await same(label, program, runSide);
    else {
      const { old, child, timing } = await bothSides(program, runSide);
      for (const [side, result] of [['main', old], ['child', child]]) assert.equal(unanswered(result), false, `${label}: ${side}: something was not answered`);
      seen = { ...old, timing };
      try { premise(seen); } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error;
        again(error.message);
        continue;
      }
      placed = {};
      for (const [side, result] of [['main', old], ['child', child]]) {
        const unlike = [];
        for (const [name, outcome] of Object.entries(outcomes)) {
          try { outcome({ ...result, timing }); placed[side] = name; break; } catch (error) {
            if (!(error instanceof assert.AssertionError)) throw error;
            unlike.push(`${name}: ${error.message}`);
          }
        }
        assert.ok(placed[side] !== undefined, `${label}: the premise came about, and ${side}'s outcome is none of the ones main comes to:\n${unlike.join('\n---\n')}`);
      }
      if (placed.main !== placed.child) { again(`main came to ${placed.main} and the child to ${placed.child}`); continue; }
      assert.deepEqual(child, old, `${label}: both at outcome ${placed.main}`);
    }
    if (!placed) {
      try {
        premise(seen);
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error;
        again(error.message);
        continue;
      }
    }
    t.diagnostic(`${label}: ${missed.length + 1} run(s) compared, ${missed.length} made again${placed ? `; outcome ${placed.main}` : ''}${missed.length ? `:\n${missed.join('\n---\n')}` : ''}`);
    return seen;
  }
}

/** The next try of an answer the drill lock held up: due `lockRetryMs` after its last refusal before `from`. */
function retryDue(timing, from, lockRetryMs) {
  const refused = timing.gates.filter((call) => call.refused && call.at < from).map((call) => call.at);
  return refused.length ? Math.max(...refused) + lockRetryMs : NaN;
}

// ---- the comparison itself (#490): the two sides made up, so that which outcome each comes to is chosen -------------
// `sameWhere` is handed sides that are not run: each of the script's runs says what main and the child came to, and the
// outcomes read that. Nothing here starts a process.

/** A run's result as `run` gives it, made up to the little the outcomes below read; `answer` is what the trainer holds. */
const came = (branch, answer = 0) => ({ log: [{ branch }], sequence: [], trainer: [answer], ledger: [], recent: [], made: 1 });
const BRANCHES = { '①': (seen) => assert.equal(seen.log[0].branch, 1), '②': (seen) => assert.equal(seen.log[0].branch, 2) };
/** Sides that say, run after run, what `script[run]` gives for each ({ old, child }); the last entry is every later run's too. */
function madeUp(script) {
  const state = { runs: 0 };
  const runSide = async (kind) => {
    if (kind === 'old') state.runs += 1;
    return script[Math.min(state.runs, script.length) - 1][kind];
  };
  return { state, runSide };
}
const noted = () => { const notes = []; return { notes, t: { diagnostic: (note) => { notes.push(note); } } }; };

test('the sides at different outcomes of main are two runs that went different ways: the program is made again, and the diagnostic says so (#490)', async () => {
  // main at ① and the child at ②, then both at ①: the first run is no difference between the two solvers.
  const { state, runSide } = madeUp([{ old: came(1), child: came(2) }, { old: came(1), child: came(1) }]);
  const { notes, t } = noted();
  await sameWhere(t, 'a made-up order', {}, () => {}, BRANCHES, { runSide });
  assert.equal(state.runs, 2);
  assert.match(notes[0], /2 run\(s\) compared, 1 made again; outcome ①/);
  assert.match(notes[0], /main came to ① and the child to ②/);
});

test('the sides at the same outcome that answer differently fail at once, in any field of the result, and so does a side at none of the outcomes (#490)', async () => {
  // The two sides are compared whole: a difference in any one of what a run gives (not only the trainer's rows) is a difference.
  const fields = { log: [{ branch: 1, said: 'other' }], sequence: ['0/0'], trainer: [1], ledger: [1], recent: [1], made: 2 };
  for (const [field, value] of Object.entries(fields)) {
    const other = madeUp([{ old: came(1, 0), child: { ...came(1, 0), [field]: value } }]);
    await assert.rejects(sameWhere(noted().t, `same outcome, other ${field}`, {}, () => {}, BRANCHES, { runSide: other.runSide }), assert.AssertionError, field);
    assert.equal(other.state.runs, 1, field);
  }
  // A third outcome of the child, the other side fine; and of main, the other side fine.
  for (const [old, child, side] of [[came(1), came(3), 'child'], [came(3), came(1), 'main']]) {
    const third = madeUp([{ old, child }]);
    await assert.rejects(sameWhere(noted().t, 'a third outcome', {}, () => {}, BRANCHES, { runSide: third.runSide }), new RegExp(`${side}'s outcome is none of the ones`));
    assert.equal(third.state.runs, 1, side);
  }
});

test('sides that go different ways every run fail once the retries are used up, with what each run showed: never skipped (#490)', async () => {
  const parted = madeUp([{ old: came(1), child: came(2) }]);
  const { notes, t } = noted();
  await assert.rejects(sameWhere(t, 'always parted', {}, () => {}, BRANCHES, { runSide: parted.runSide }),
    (error) => error instanceof assert.AssertionError && /not settled in 4 runs/.test(error.message) && (error.message.match(/main came to ① and the child to ②/g) ?? []).length === PREMISE_RETRIES + 1);
  assert.equal(parted.state.runs, PREMISE_RETRIES + 1);
  assert.deepEqual(notes, []);
});

test('a premise that never comes about fails once the retries are used up, with or without outcomes (#490)', async () => {
  for (const outcomes of [BRANCHES, null]) {
    const run = madeUp([{ old: came(1), child: came(1) }]);
    await assert.rejects(sameWhere(noted().t, 'a premise that never holds', {}, () => assert.fail('never'), outcomes, { runSide: run.runSide }),
      (error) => error instanceof assert.AssertionError && /not settled in 4 runs/.test(error.message));
    assert.equal(run.state.runs, PREMISE_RETRIES + 1, String(outcomes));
  }
});

test('a missed premise is made again as before, with or without outcomes, and the sides of a program with no outcomes are compared whole at once (#490)', async () => {
  for (const outcomes of [BRANCHES, null]) {
    const run = madeUp([{ old: came(1), child: came(1) }]);
    let asked = 0;
    const premise = () => { asked += 1; assert.ok(asked > 1, 'not yet'); };
    const { notes, t } = noted();
    await sameWhere(t, 'a premise that comes about on the second run', {}, premise, outcomes, { runSide: run.runSide });
    assert.deepEqual([run.state.runs, asked, /1 made again/.test(notes[0])], [2, 2, true], String(outcomes));
  }
  // No outcomes named: two sides that differ fail at once, as every program did before.
  const differ = madeUp([{ old: came(1), child: came(2) }]);
  await assert.rejects(sameWhere(noted().t, 'no outcomes', {}, () => {}, null, { runSide: differ.runSide }), assert.AssertionError);
  assert.equal(differ.state.runs, 1);
});

test('a request no one answered fails at once on either side, with outcomes or without (#490)', async () => {
  for (const outcomes of [BRANCHES, null]) {
    const lost = (code) => ({ ...came(1), log: [{ branch: 1, code }] });
    // Both sides alike (so that only the check of what was answered can fail it), then each side alone.
    for (const [old, child] of [[lost('NO_ANSWER'), lost('NO_ANSWER')], [came(1), lost('NO_ANSWER')], [lost('DID_NOT_STOP'), came(1)]]) {
      const run = madeUp([{ old, child }]);
      await assert.rejects(sameWhere(noted().t, 'unanswered', {}, () => {}, outcomes, { runSide: run.runSide }), assert.AssertionError);
      assert.equal(run.state.runs, 1);
    }
  }
});

// ---- the orders a review found -------------------------------------------------------------------------------------

test('a solve asked for twice before its start was heard, read in one go with its end: one solve, as before', async (t) => {
  await sameWhere(t, 'two of the same spot', { bursts: [{ ops: [{ op: 'solve', spot: 'A' }, { op: 'solve', spot: 'A' }], block: 400 }] }, (seen) => {
    const [[, first], [, second]] = seen.log[0].said;
    assert.deepEqual([first.value.iteration, second.value.iteration, seen.log[0].settled.state, seen.made], [0, 0, 'done', 1]);
  });
});

test('a kernel that cannot make an array as the solve starts, past the memory admission: the solve failed, as main says, and the next one is solved', async (t) => {
  // Allocation refused inside the kernel's threads (a RangeError, SOLVER_TOO_LARGE there) is not the admission's
  // refusal (LAB_TOO_LARGE): main's worker failed the start (SOLVER_INTERNAL, LAB_FAILED).
  await sameWhere(t, 'an array refused as the kernel starts', { fail: { nth: 1, at: 'start' }, bursts: [
    { ops: [{ op: 'solve', spot: 'A' }] },
    { ops: [{ op: 'solve', spot: 'B', iterations: 40 }] },
  ] }, (seen) => {
    assert.equal(seen.log[0].said[0][1].code, 'LAB_FAILED', JSON.stringify(seen.log[0]));
    assert.equal(seen.log[1].settled.state, 'done', JSON.stringify(seen.log[1]));
  });
});

test('a solve that fails as it starts, another spot waiting without replacing it: that one is refused, as before', async (t) => {
  await sameWhere(t, 'failed at the first iteration', { fail: { nth: 1, at: 1 }, bursts: [{ ops: [{ op: 'solve', spot: 'A' }, { op: 'solve', spot: 'B' }], block: 400 }] }, (seen) => {
    assert.deepEqual(seen.log[0].said.map(([, { code }]) => code ?? null), [null, 'LAB_OCCUPIED']);
    assert.equal(seen.log[0].settled.state, 'failed');
  });
});

test('two answers whose grades are read in one go, and another answer to the second soon after the first left: the first answer to each is recorded, as before', async (t) => {
  await sameWhere(t, 'answers in one go', { bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { ops: [{ op: 'deal' }, { op: 'deal' }] },
    { ops: [{ op: 'answer', question: -2, action: 0, then: { after: 15, op: { op: 'answer', question: -1, action: 1 } } }, { op: 'answer', question: -1, action: 0 }], block: 400 },
  ] }, (seen) => {
    const answers = seen.log[2].said;
    assert.deepEqual(answers.map(([at, { code }]) => [at, code ?? null]), [['0', null], ['0+', 'LAB_ANSWERED'], ['1', null]]);
    assert.equal(seen.trainer.rows?.length ?? seen.trainer.length, 2);
  });
});

test('two questions dealt and a request to go on, read in one go: as before', async (t) => {
  await sameWhere(t, 'deals and more', { bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 20 }] },
    { ops: [{ op: 'deal' }, { op: 'deal' }, { op: 'solve', spot: 'A', iterations: 40 }], block: 300 },
    { ops: [{ op: 'answer', question: -1, action: 0 }, { op: 'node', path: [], current: true }] },
  ] }, (seen) => {
    // main's own answer: the request to go on set the solve moving before the two questions came back, so neither leaves.
    const codes = seen.log.map(({ said }) => said.map(([at, { code, value }]) => [at, code ?? value?.state ?? 'ok']));
    assert.deepEqual(codes, [[['0', 'running']], [['0', 'LAB_STALE'], ['1', 'LAB_STALE'], ['2', 'running']], [['0', 'LAB_QUESTION_GONE'], ['1', 'ok']]]);
  });
});

// ---- the orders of round 6: a timer, a request or a death beside what was read in one go ----------------------------
// These are held from a timer or right where the requests go out (not from the check phase): the solver's answers are
// then read after the hold, beside timers that came due during it. Which of the two the service hears first is the event
// loop's, and differs by OS and Node version for main's worker as for the relay (d12): those rows name both outcomes.

test('a grade held up by the drill lock and tried again while two replies read in one go wait: one answer is recorded, as main records it', async (t) => {
  // The first answer is refused by the lock (its grade back within 200 ms) and tried again every 400 ms. The burst is made
  // from a timer 200 ms on and held 400 ms: the retry comes due during the hold, and is not yet due when that timer's
  // phase begins unless the phase is 200 ms late or more (with the lab's 100 ms and a 40 ms delay, 60 ms late was enough
  // to run the retry before the replies, on both sides, on slow runners).
  await sameWhere(t, 'a retry beside a batch', { limits: { lockRetryMs: 400 }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { ops: [{ op: 'deal' }] },
    { lock: true, nowait: true, ops: [{ op: 'answer', question: -1, action: 0 }] },
    { delay: 200, lock: false, holdAfter: 2, block: 400, ops: [{ op: 'deal' }, { op: 'answer', question: -1, action: 1 }] },
  ] }, (seen) => {
    // The retry came due during the hold, on both sides.
    for (const side of ['old', 'child']) {
      const [from, to] = seen.timing[side].holds[0] ?? [NaN, NaN];
      const due = retryDue(seen.timing[side], from, 400);
      assert.ok(due > from && due < to, `${side}: the retry due ${Math.round(due - from)} ms into a hold of ${Math.round(to - from)} ms`);
    }
  }, {
    // ① The replies read first: the later answer is recorded, and the one tried again finds the question answered.
    '①': (seen) => {
      assert.deepEqual([seen.log[2].said[0][1].code ?? null, seen.log[3].said[1][1].code ?? null], ['LAB_ANSWERED', null]);
      assert.deepEqual(seen.trainer.rows.map((row) => row.answer.action), [1]);
    },
    // ② The retry first (Node 20, Linux and Windows, on CI): the answer tried again is recorded, the later one refused.
    '②': (seen) => {
      assert.deepEqual([seen.log[2].said[0][1].code ?? null, seen.log[3].said[1][1].code ?? null], [null, 'LAB_ANSWERED']);
      assert.deepEqual(seen.trainer.rows.map((row) => row.answer.action), [0]);
    },
  });
});

test('a request to go on made while two replies already read wait: the question is dealt first, as before', async (t) => {
  await sameWhere(t, 'a request to go on amid', { bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { delay: 1, holdAfter: 2, block: 110, amid: { block: 20, op: { op: 'solve', spot: 'A', iterations: 90 } }, ops: [{ op: 'stop' }, { op: 'deal' }] },
  ] }, (seen) => {
    assert.deepEqual(seen.log[1].order, ['0', '1', 'amid']);
    assert.equal(seen.log[1].said[1][1].code, undefined);
    // The request to go on reached the solver and was taken: the solve went on to its new target.
    assert.deepEqual([seen.log[1].said.find(([at]) => at === 'amid')[1].value?.running, seen.log[1].settled.state, seen.log[1].settled.target], [true, 'done', 90]);
  });
});

test('two replies read in one go once their deadline has passed: both answered or both failed, as main does', async (t) => {
  // The deadline (2 s) is longer than a solver takes to start: a child's start includes making its process and loading its
  // modules (over 250 ms on CI runners); the hold (2.5 s) is longer than the deadline, so both replies are read past it.
  await sameWhere(t, 'replies past their deadline', { limits: { replyMs: 2000 }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { delay: 1, holdAfter: 2, block: 2500, ops: [{ op: 'stop' }, { op: 'deal' }] },
  ] }, (seen) => {
    // Their deadline, set as they went out right before the hold, came due within it.
    for (const side of ['old', 'child']) {
      const [from, to] = seen.timing[side].holds[0] ?? [NaN, NaN];
      assert.ok(to - from > 2000, `${side}: held ${Math.round(to - from)} ms`);
    }
  }, {
    // ① The replies read first: both answered.
    '①': (seen) => { assert.deepEqual(seen.log[1].said.map(([, { code }]) => code ?? null), [null, null]); },
    // ② Their deadline first (Node 20, Linux and Windows, on CI): the solver is taken for gone, and both fail.
    '②': (seen) => { assert.deepEqual(seen.log[1].said.map(([, { code }]) => code ?? null), ['LAB_FAILED', 'LAB_FAILED']); },
  });
});

test('a solve that ends while this process is held past its watchdog, its progress and its end read in one go: done at its deadline or failed by the watchdog, as main does', async (t) => {
  // The grace (1 s) is longer than an iteration takes on a slow machine (100 ms was not, on CI: the watchdog failed the
  // solve on both sides), so the solve stops at its deadline by itself; the hold ends past the watchdog.
  await sameWhere(t, 'an end past the watchdog', { loose: true, limits: { deadlineMs: 600, runGraceMs: 1000, goalShare: 0, maxIterations: 1e8 }, bursts: [
    // Held from 350 ms after the solve was taken (its deadline 600 ms and watchdog 1,600 ms from then) to 1,850 ms.
    { holdAt: 350, block: 1500, ops: [{ op: 'solve', spot: 'A', iterations: 1e8 }] },
    // A question asked of the strategy it stopped at (how many iterations that was is a matter of speed).
    { ops: [{ op: 'node', path: [], current: true, codeOnly: true }] },
  ] }, (seen) => {
    // The hold began before the deadline and ended past the watchdog, counted from the solve's answer (the child's clock
    // and the watchdog both start before it; 100 ms is left for that).
    for (const side of ['old', 'child']) {
      const { answered: [taken], holds: [held] } = seen.timing[side];
      const [from, to] = (held ?? [NaN, NaN]).map((at) => Math.round(at - taken));
      assert.ok(from <= 500 && to >= 1600, `${side}: ${held ? `held from ${from} to ${to} ms after the solve was taken` : 'never held'}`);
    }
  }, {
    // ① Its end read first: done at its deadline, and asked of afterwards.
    '①': (seen) => {
      assert.deepEqual([seen.log[0].settled.state, seen.log[0].settled.stopped, seen.log[0].settled.revisionIsIteration], ['done', 'deadline', true]);
      assert.deepEqual(seen.log[1].said[0][1], { value: 'answered', sent: ['sent'] });
    },
    // ② The watchdog first (Node 20, Linux and Windows, on CI): the solve failed, and a question of it is refused.
    '②': (seen) => {
      assert.deepEqual([seen.log[0].settled.state, seen.log[0].settled.stopped, seen.log[0].settled.revisionIsIteration], ['failed', null, true]);
      assert.deepEqual(seen.log[1].said[0][1], { code: 'LAB_FAILED', sent: [], solve: undefined });
    },
  });
});

// Whether main's service hears such a death before or after the answers its worker posted first is the platform's (on
// Linux under Node 20 the death came first, elsewhere after them: #445 PR-A, the relay's delivery test). What is pinned
// here is the category, either way: the solve failed. That the child's answers are main's own, on the platform the test
// runs on, is what `same` asserts.
test('a solver that dies right after its start was answered, both read in one go: the solve fails, as before', async (t) => {
  // The hold (3 s) is longer than a child takes to start and answer: its process made and its modules loaded (a child
  // started a second late changes no other program here, and this one only through a hold of 400 ms).
  await sameWhere(t, 'a death after the start', { fatal: { nth: 1, type: 'start', count: 1 }, bursts: [
    { delay: 1, holdAfter: 1, block: 3000, ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
  ] }, (seen) => {
    const [[, start]] = seen.log[0].said;
    // Refused (the death heard first), or taken and then failed.
    assert.equal(start.code === 'LAB_FAILED' || (start.value?.running === true && seen.log[0].settled?.state === 'failed'), true, JSON.stringify(seen.log[0]));
  });
});

test('a solver that dies right after answering three stops, all read in one go: each stop says the solve failed, or that it was done, as main says', async (t) => {
  // Each burst waits for its solve to stop, so the stops find it done (d12: not a solve still running, as d11 had it).
  // The hold (1.5 s) is longer than the solver takes to answer three stops and die on a slow machine (200 ms was not, on
  // CI: the answers were read before the death, on both sides).
  await sameWhere(t, 'a death after three stops', { fatal: { nth: 1, type: 'stop', count: 3, heard: true }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { delay: 1, holdAfter: 3, block: 1500, ops: [{ op: 'stop' }, { op: 'stop' }, { op: 'stop' }] },
  ] }, (seen) => {
    // The child's end came within the hold (its relay heard it then): it was read in one go with the answers.
    const [from, to] = seen.timing.child.holds[0] ?? [NaN, NaN];
    const { exits: [heard] } = seen.timing.child;
    assert.ok(heard > from && heard < to, `the child's end heard ${heard === undefined ? 'never' : `${Math.round(heard - from)} ms into a hold of ${Math.round(to - from)} ms`}`);
  }, {
    // ① The end heard before the answers go on (as their promises do, or before the answers themselves on Linux under
    // Node 20): each says the solve failed, in its state or refused for it.
    '①': (seen) => {
      const said = seen.log[1].said.map(([, { value, code }]) => value?.state ?? code);
      assert.equal(said.length === 3 && said.every((one) => one === 'failed' || one === 'LAB_FAILED'), true, String(said));
    },
    // ② Each answer told whole before the end (Windows, held in the timer phase, on CI): each says the solve was done.
    '②': (seen) => {
      assert.deepEqual(seen.log[1].said.map(([, { value, code }]) => value?.state ?? code), ['done', 'done', 'done']);
    },
  });
});

// d9 (sol 2): the node's answer already made, held on its way to the service (main's worker right before it posts it,
// the child's relay once it has read it), while a request to go on comes from a timer: the request to go on is taken
// first and the node is stale, on both sides.
test('a node answered but held on its way to the service while a timer asks to go on: the node is stale, as before', async (t) => {
  await sameWhere(t, 'a node held on its way', { hold: { nth: 1, type: 'node', ms: 300 }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { amid: { block: 20, op: { op: 'solve', spot: 'A', iterations: 90 } }, ops: [{ op: 'stop' }, { op: 'node', path: [], current: true }] },
  ] }, (seen) => {
    const said = Object.fromEntries(seen.log[1].said.map(([at, { code, value, sent }]) => [at, code ?? (value?.running === undefined ? sent.length : value.running)]));
    assert.deepEqual([said['1'], said.amid, seen.log[1].settled.state, seen.log[1].settled.target], ['LAB_STALE', true, 'done', 90]);
  });
});

// d10 (both seats): a solver dies while a node it answered waits for the drill lock, and its death is told late (the
// child's relay held right after it heard the end, as a thread may be; main's worker dying that much later). The node
// goes out, and right after it the solve is still done: its status, the same spot and target asked again (the same
// solve), another spot (refused: occupied). Once the death is told the solve has failed. That is main's own order when it
// hears the death after these; the child path has no other (nothing on it reads the child's end before the death is told).
test('a solver that dies while a node waits for the drill lock, its death told late: the node goes out and the solve is done until it is told, as before', async (t) => {
  await sameWhere(t, 'a death told late', { fatal: { nth: 1, type: 'node', count: 1, afterMs: 200, heldMs: 1500 }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { lock: true, nowait: true, ops: [{ op: 'node', path: [], current: true }] },
    { delay: 400, lock: false, ops: [] },
    { after: 'answered', ops: [{ op: 'status' }, { op: 'solve', spot: 'A', iterations: 40 }, { op: 'solve', spot: 'B' }] },
    { delay: 2500, ops: [{ op: 'status' }] },
  ] }, (seen) => {
    // The child had died, and its relay heard it, before the drill lock was let go (r1, astra: a kill late enough lets the
    // node go out while the child lives, with the same answers).
    const { exits: [heard], unlocked } = seen.timing.child;
    assert.ok(heard < unlocked[2], `the child's end heard ${heard === undefined ? 'never' : `${Math.round(heard - unlocked[2])} ms after the lock was let go`}`);
    // And the node did wait for the lock, on both sides: refused before the child's end was heard (r2, astra: with no
    // lock, the node goes out at once and every answer here is the same).
    const refused = (side) => seen.timing[side].gates.find((call) => call.refused)?.at;
    for (const side of ['old', 'child']) assert.ok(refused(side) !== undefined, `${side}: the node never waited for the drill lock`);
    assert.ok(refused('child') < heard, `the node first refused ${Math.round(refused('child') - heard)} ms after the child's end was heard`);
    const said = (index) => seen.log[index].said.map(([at, { code, value, sent }]) => [at, code ?? value?.state ?? null, value?.solveId ?? null, sent.length]);
    assert.deepEqual(said(1), [['0', null, null, 1]], 'the node went out');
    const first = seen.log[0].said[0][1].value.solveId;
    assert.deepEqual(said(3), [['0', 'done', first, 0], ['1', 'done', first, 0], ['2', 'LAB_OCCUPIED', null, 0]]);
    assert.deepEqual(said(4), [['0', 'failed', first, 0]], 'then the death is told');
  });
});

// ---- the orders of round 7: what another source of I/O makes beside what the solver said -----------------------------
// The solver's answers, a thread-pool completion and another source's read are ready together in one poll phase.

test('a reply already read when another source asks to go on: the reply is told first, as before', async (t) => {
  await sameWhere(t, 'a request to go on from another source', { bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { holdAfter: 1, block: 300, poll: { after: 150, op: { op: 'solve', spot: 'A', iterations: 90 } }, ops: [{ op: 'node', path: [], current: true }] },
  ] }, (seen) => {
    // main's own answer: the node is answered from the strategy it asked about, then the request to go on is taken.
    assert.deepEqual([seen.log[1].order, seen.log[1].said.map(([at, { code, value, sent }]) => [at, code ?? (value.node ? 'node' : value.running), sent.length])],
      [['0', 'poll'], [['0', 'node', 1], ['poll', true, 0]]]);
  });
});

test('eight questions waiting, a thread-pool completion ready first, another source asking for a question and a retry come due: as before', async (t) => {
  const stop = { op: 'stop' };
  // As in 'a retry beside a batch': a retry every 400 ms and a burst 200 ms on, so the retry comes due during the hold
  // (600 ms) and not before its timer's phase began; the other source becomes readable 300 ms into the hold.
  await sameWhere(t, 'eight waiting beside another source', { limits: { lockRetryMs: 400 }, bursts: [
    { ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
    { ops: [{ op: 'deal' }] },
    { lock: true, nowait: true, ops: [{ op: 'answer', question: -1, action: 0 }] },
    { delay: 200, lock: false, holdAfter: 8, block: 600, fs: true, poll: { after: 300, op: { op: 'deal' } },
      ops: [stop, { op: 'answer', question: -1, action: 1 }, stop, stop, stop, stop, stop, stop] },
  ] }, (seen) => {
    // The retry came due during the hold, on both sides.
    for (const side of ['old', 'child']) {
      const [from, to] = seen.timing[side].holds[0] ?? [NaN, NaN];
      const due = retryDue(seen.timing[side], from, 400);
      assert.ok(due > from && due < to, `${side}: the retry due ${Math.round(due - from)} ms into a hold of ${Math.round(to - from)} ms`);
    }
  }, {
    // ① The replies read first: they free the slots before the other source's question is asked, which is dealt; the
    // answer read with them is recorded, and the one tried again finds the question answered.
    '①': (seen) => {
      assert.deepEqual([seen.log[2].said[0][1].code ?? null, seen.log[3].said.map(([at, { code, value }]) => [at, code ?? value?.state ?? 'ok'])],
        ['LAB_ANSWERED', [['0', 'done'], ['1', 'ok'], ['2', 'done'], ['3', 'done'], ['4', 'done'], ['5', 'done'], ['6', 'done'], ['7', 'done'], ['poll', 'ok']]]);
      assert.deepEqual(seen.trainer.rows.map((row) => row.answer.action), [1]);
    },
    // ② The retry first (Node 20, Linux and Windows, on CI): the answer tried again is recorded, the later one refused.
    '②': (seen) => {
      assert.deepEqual([seen.log[2].said[0][1].code ?? null, seen.log[3].said.map(([at, { code, value }]) => [at, code ?? value?.state ?? 'ok'])],
        [null, [['0', 'done'], ['1', 'LAB_ANSWERED'], ['2', 'done'], ['3', 'done'], ['4', 'done'], ['5', 'done'], ['6', 'done'], ['7', 'done'], ['poll', 'ok']]]);
      assert.deepEqual(seen.trainer.rows.map((row) => row.answer.action), [0]);
    },
  });
});

test('a higher target that comes while the solve runs, and one that comes once it stopped: as before', async (t) => {
  // No goal stops it on the way (goalShare 0): from either side of its end it goes on to the higher target.
  // Made as soon as the first solve was taken, and once it stopped.
  for (const after of ['answered', 'stopped']) {
    await sameWhere(t, `a higher target once the first was ${after}`, { limits: { goalShare: 0 }, bursts: [
      { nowait: true, ops: [{ op: 'solve', spot: 'A', iterations: 40 }] },
      { after, ops: [{ op: 'solve', spot: 'A', iterations: 80 }] },
    ] }, (seen) => {
      // Taken while the first run was under way, or once it had stopped at its target (r1, both seats: both arms could
      // otherwise be taken after the first run ended and still end at 80).
      for (const side of ['old', 'child']) {
        const taken = seen.timing[side].replies.find((reply) => reply.burst === 1 && reply.at === '0');
        assert.equal(after === 'answered' ? taken.iteration < 40 : taken.iteration === 40, true, `${side}: taken at iteration ${taken.iteration}`);
      }
      assert.deepEqual([seen.log[1].settled.state, seen.log[1].settled.iteration], ['done', 80]);
    });
  }
});

// ---- a solve its deadline stopped (d9, sol 4) ----------------------------------------------------------------------
// Where a wall-clock deadline stops a solve is a matter of speed (main's own runs stop at different iterations). What is
// answered there is not: the strategy at the revision it stopped at is the strategy of a run to that revision.

/** A lab whose solver is `kind` solves spot A for `iterations` under `limits`, and is asked three nodes once stopped. */
async function stoppedAndAsked(kind, iterations, limits) {
  const store = createOwnedTempDir('lab-solver-differential');
  const service = createLabService({ storeDir: store, threads: () => 1, playing: () => false, dealSeed: () => 1,
    limits: { ...LAB_LIMITS, ...limits }, createWorker: () => solvers[kind]({ failAt: null, fatal: null }) });
  try {
    const { spotId } = await service.spot(SPOTS.A, () => {});
    const { solveId } = await service.solve({ spotId, iterations });
    let status = service.status(solveId);
    for (const until = performance.now() + 20_000; status.state === 'running' && performance.now() < until; status = service.status(solveId)) await sleep(5);
    const nodes = [];
    for (const path of [[], [0], [1]]) {
      const sent = [];
      await service.node({ solveId, path, revision: null }, (payload) => { sent.push(payload); });
      nodes.push(sent);
    }
    return { status, nodes };
  } finally { await service.dispose(); }
}
/** What a node says of the strategy: the time the solve took, why it stopped, the target it was asked for, and the ids left out. */
const strategy = (value) => JSON.parse(JSON.stringify(value, (key, item) => (['elapsedMs', 'stopped', 'target', 'solveId', 'spotId'].includes(key) ? undefined : item)));

test('a solve its deadline stopped at a revision answers what a solve run to that revision answers, the child against main and main against the child', async () => {
  const timed = { deadlineMs: 250, goalShare: 0, maxIterations: 1e8 };
  for (const [stopsAtDeadline, runsToIt] of [['child', 'old'], ['old', 'child']]) {
    const cut = await stoppedAndAsked(stopsAtDeadline, 1e8, timed);
    const at = cut.status.revision;
    assert.deepEqual([cut.status.state, cut.status.stopped, at > 0], ['done', 'deadline', true], stopsAtDeadline);
    const run = await stoppedAndAsked(runsToIt, at, { goalShare: 0, maxIterations: 1e8 });
    assert.deepEqual([run.status.state, run.status.stopped, run.status.revision], ['done', 'target', at], runsToIt);
    assert.equal(cut.nodes.every((sent) => sent.length === 1), true);
    assert.deepEqual(strategy(run.nodes), strategy(cut.nodes), `${stopsAtDeadline} stopped at ${at} by its deadline, ${runsToIt} run to it`);
  }
});

// ---- orders drawn from seeds ---------------------------------------------------------------------------------------

/** A generator of numbers in [0, 1) from a seed (mulberry32). */
function numbers(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function drawProgram(seed) {
  const next = numbers(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const draw = () => {
    const kind = pick(['solve', 'solve', 'solve', 'status', 'stop', 'node', 'node', 'deal', 'deal', 'answer', 'answer', 'ranges']);
    if (kind === 'solve') return { op: 'solve', spot: pick(['A', 'A', 'B']), iterations: pick([undefined, 20, 20, 40, 60]), replace: next() < 0.5 };
    if (kind === 'node') return { op: 'node', path: pick([[], [0], [1]]), current: next() < 0.6 };
    if (kind === 'answer') {
      const op = { op: 'answer', question: pick([-1, -1, -2]), action: pick([0, 0, 1]) };
      if (next() < 0.2) op.then = { after: pick([0, 15, 120]), op: { op: 'answer', question: pick([-1, -2]), action: pick([0, 1]) } };
      return op;
    }
    if (kind === 'ranges') return { op: 'ranges', spot: pick(['A', 'B']) };
    return { op: kind };
  };
  const bursts = [];
  const count = 2 + Math.floor(next() * 4);
  for (let b = 0; b < count; b += 1) {
    const ops = Array.from({ length: 1 + Math.floor(next() * 3) }, draw);
    if (b === 0) ops.unshift({ op: 'solve', spot: pick(['A', 'B']), iterations: pick([undefined, 20, 40]) });
    bursts.push({ ops, block: pick([0, 0, 30, 120]) });
  }
  // Within a burst, every solve of a spot asks for as many iterations as the first one did. A higher target in the same
  // burst would reach the solver either while it still runs toward the lower one (and a goal met on the way stops it
  // there) or once it stopped (and it goes on): which, depends on how fast it got there, in main as well.
  for (const { ops } of bursts) {
    const first = new Map();
    for (const op of ops) {
      if (op.op !== 'solve') continue;
      if (first.has(op.spot)) op.iterations = first.get(op.spot); else first.set(op.spot, op.iterations);
    }
  }
  const fail = next() < 0.3 ? { nth: pick([1, 1, 2]), at: pick([1, 3, 21]) } : null;
  return { bursts, fail };
}

const PROGRAMS = Number(process.env.LAB_DIFFERENTIAL_PROGRAMS ?? 120);
const FIRST = Number(process.env.LAB_DIFFERENTIAL_FIRST ?? 1);
test(`${PROGRAMS} orders drawn from seeds ${FIRST} on: as before`, async () => {
  // A count or a seed that is not a whole number would compare nothing and pass. The generator takes a seed's 32 bits
  // (`numbers`): every seed of the run is one of them, each its own.
  assert.ok(Number.isSafeInteger(PROGRAMS) && PROGRAMS > 0 && Number.isSafeInteger(FIRST) && FIRST >= 0 && FIRST + PROGRAMS <= 2 ** 32,
    `programs ${PROGRAMS}, first seed ${FIRST}: the seeds are whole numbers from 0 to 2^32 - 1`);
  const differ = [];
  let compared = 0;
  for (let offset = 0; offset < PROGRAMS; offset += 1) {
    const seed = FIRST + offset;
    compared += 1;
    const program = drawProgram(seed);
    const old = await run('old', program);
    const child = await run('child', program);
    const where = parting(old, child) ?? (unanswered(old) || unanswered(child) ? '(something was not answered)' : null);
    if (where) differ.push(`seed ${seed}: ${where} | ${JSON.stringify(program)}`);
  }
  assert.equal(compared, PROGRAMS);
  assert.deepEqual(differ, []);
});
