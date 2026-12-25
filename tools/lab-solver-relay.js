// The relay of the lab's solver child: a thread of the study service that owns the child (tools/lab-solver-child.js) and
// computes nothing. What the child says is posted on as it is read, so the lab service hears it from a worker's port, as
// it heard main's solver thread: Node, not this file, decides when and in what order it is told. What the lab service
// posts is sent on to the child. The thread ends once the child has ended and its channel has been read to the end, so
// everything the child said is posted before the thread's end. A child that ended without the lab service asking for its
// end died as main's solver thread did, and the thread ends as that one did: with an error nobody catches (carrying how
// the child ended), which Node tells the lab service as it told main's ('error', then 'exit'), in the same order with
// what was posted before. One whose end was asked for ends as a terminated worker does ('exit' alone).
//
// The child is ended through the ChildProcess it was started as and in no other way: no pid is looked up, kept or
// signalled. It does not outlive the study service either (tools/lab-solver-watch.js): its pipe's other end is held
// here, and closes when the study service's process ends, or when this thread closes it (end()). On POSIX a thread
// that ends does not close it: a child whose relay was stopped lives until that process ends.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { CHILD_FLAG, PARENT_PIPE } from './lab-solver-process.js';

// The protocol every study service before #498 PR-B1 speaks: such a service starts this relay without saying which (its
// workerData has no `protocol`). Not this file's CHILD_PROTOCOL: that is the one on disk, which the child reads too.
export const LEGACY_PROTOCOL = '2';
// A write that failed because the child's end of the channel is gone: its end is on its way.
const GONE = new Set(['EPIPE', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']);
// Options of the service's process that are not the child's: flags it was started with, and what would have the child
// write files (a coverage run, a compile cache).
const NOT_THE_CHILDS = ['NODE_OPTIONS', 'NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE'];

/**
 * What the relay does with a child, apart from the thread it runs in: `forward(message)` posts what the child said on,
 * `report(note)` tells the starter what became of the child ({ exit: { code, signal } }), `quit({ died, exit })` ends the
 * relay once the child has ended and its channel was read to the end (`died`: a child that was started ended before the
 * lab service asked for its end; `exit`: how). Returns `send(message)`, for what the lab service posts, `ask()`, the lab
 * service asking for the child's end, and `end()`, which ends the child (the relay's own reasons included).
 */
export function relayChild({ child, forward, report = () => {}, quit }) {
  let exited = false; // the process has ended
  let closed = false; // the channel has ended
  let ending = false; // its end was asked for, by the lab service or by the relay
  let asked = false; // by the lab service
  let died = null; // whether it ended before the lab service asked: fixed when it ends
  let how = null;
  let quitted = false;
  const over = () => { died ??= !asked && child.pid !== undefined; };
  const done = () => { if (exited && closed && !quitted) { quitted = true; quit({ died: Boolean(died), exit: how }); } };
  child.on('message', (message) => { forward(message); });
  child.on('exit', (code, signal) => { exited = true; over(); how = { code, signal }; report({ exit: how }); done(); });
  // A channel that ends while the process goes on (the child does not close it itself) leaves a child no one can reach:
  // it is ended, and the lab hears an exit without the solve's end. (One that is dying is announced so too, sometimes
  // channel first: signalled from the check phase, as below, that is harmless.)
  child.on('disconnect', () => { closed = true; if (!exited && !ending) end(); done(); });
  // (Closed from here in the middle of a message, the channel says so with 'close' alone.)
  child.on('close', () => { exited = true; closed = true; over(); done(); });
  // A child that was never made announces no exit: there is nothing to wait for. Any other error of a started child
  // concerns its end (every send has its own callback, and only end() signals), which its exit tells.
  child.on('error', () => { if (child.pid === undefined) { exited = true; closed = true; over(); done(); } });
  // Nothing is written here, but a pipe whose other end is gone can still say so.
  const pipe = child.stdio?.[PARENT_PIPE];
  pipe?.on('error', () => {});

  function end() {
    ending = true;
    // From the check phase. libuv collects an ended child before it announces it, and the pid of one collected but not
    // yet announced can already be another process's: by the check phase it has been announced, and kill() on its
    // handle then does nothing.
    setImmediate(() => {
      if (!exited && child.pid !== undefined) { try { child.kill('SIGKILL'); } catch { /* its exit tells */ } }
      pipe?.destroy();
      if (child.connected) child.disconnect();
    });
  }
  function send(message) {
    // A child that is gone, or going, takes it as an ended worker does: nothing comes of it.
    if (ending || !child.connected) return;
    child.send(message, (error) => {
      // Its end of the channel is closed: the news of that comes with its exit. Any other refusal (an allocation refused
      // before a byte was written) ends it: the lab hears an exit without the solve's end, a solve that failed.
      if (!error || ending || GONE.has(error.code)) return;
      end();
    });
  }
  return { send, end, ask() { asked = true; end(); } };
}

/**
 * Runs the relay in this thread. `file` is the child's module; `protocol` the CHILD_PROTOCOL of the study service that
 * started it (LEGACY_PROTOCOL when a service of before #498 PR-B1 gives none), which the child is told to speak: a child
 * on disk of another one ends at once, and the solve fails. `spawnChild` stands in for `spawn`: tests give their own,
 * from a thread module of theirs that calls this (test/helpers/lab-relay-entry.mjs).
 */
export async function relayThread({ file, control, protocol, spawnChild = spawn }) {
  // Whatever goes wrong here ends the child, and this thread with it once its end is seen. (A thread that ended first
  // would leave the child running: its pipe stays open until the process ends.)
  let relay = null;
  const trouble = () => { if (relay) relay.end(); else process.exit(1); };
  process.on('uncaughtException', trouble);
  process.on('unhandledRejection', trouble);
  const entry = fileURLToPath(file);
  // Coverage is turned off by name: `spawn` gives a child the NODE_V8_COVERAGE of this process when its `env` has none.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !NOT_THE_CHILDS.includes(name.toUpperCase()))), NODE_V8_COVERAGE: '' };
  // From here a child may exist: until its pid or its end is told, a relay that ends leaves it unaccounted for.
  control.postMessage({ spawning: true });
  let child;
  try {
    // gc(): a solve that failed lets go of what it was made of, and asks for the garbage to go (tools/lab-solver-job.js).
    child = spawnChild(process.execPath, ['--expose-gc', entry, CHILD_FLAG, typeof protocol === 'string' ? protocol : LEGACY_PROTOCOL], childSpawnOptions({
      // Not the store: on Windows a process holds on to the directory it runs in.
      cwd: path.dirname(entry), env,
      // Structured clones, as between threads: JSON would lose a -0 and an undefined.
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'],
    }));
  } catch {
    // No process could be asked for: there is nothing to end, and the worker's exit says the solver is gone.
    control.postMessage({ pid: null });
    process.exit(1);
  }
  relay = relayChild({ child, forward: (message) => parentPort.postMessage(message), report: (note) => control.postMessage(note), quit: ({ died, exit }) => {
    if (!died) process.exit(0);
    // As main's solver thread told its death: an error nobody catches, once everything said was posted.
    process.off('uncaughtException', trouble);
    process.off('unhandledRejection', trouble);
    throw Object.assign(new Error('the solver child ended'), { code: 'LAB_CHILD_ENDED', exit });
  } });
  // A child that was never made has no pid: there is nothing to end.
  control.postMessage({ pid: child.pid ?? null });
  parentPort.on('message', relay.send);
  // Asked again, it is ended again: a signal that was not confirmed is sent once more.
  control.on('message', (message) => { if (message?.end) relay.ask(); });
}

// Only as the thread's own module: a test's, which loads this one, runs the relay itself.
if (parentPort && workerData?.labSolverRelay === true) await relayThread(workerData);
