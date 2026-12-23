// What a solve of the lab may take of this machine: threads, memory, and less while a game is played.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { childSpawnOptions } from '../shared/child-spawn-options.js';

const GIB = 1024 ** 3;

/**
 * A promise of the performance cores of a Mac, null when it does not say (another system, an Intel Mac, no answer
 * within `timeoutMs`, or `signal` aborted, whatever the helper wrote). The thread is not held while `sysctl` answers. A
 * helper that has not ended in time, or whose lookup was aborted, is killed through its own handle with SIGKILL, which
 * also ends one that is stopped. `platform`, `program`, `args` and `spawned` (given the helper's ChildProcess) are seams
 * for tests.
 */
export function performanceCores({ platform = process.platform, program = '/usr/sbin/sysctl', args = ['-n', 'hw.perflevel0.physicalcpu'],
  timeoutMs = 1000, signal = undefined, spawned = null } = {}) {
  if (platform !== 'darwin' || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    // Aborted, it is killed here (execFile's own `signal` would send SIGTERM, which a stopped process does not act on),
    // and what it said no longer counts; the answer comes as it exits.
    let onAbort = null;
    try {
      const helper = execFile(program, args, childSpawnOptions({ encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }), (error, stdout) => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        const count = Number(stdout);
        resolve(!error && !signal?.aborted && Number.isSafeInteger(count) && count >= 1 ? count : null);
      });
      if (signal) {
        // From the check phase, as the solver relay ends its child (DESIGN §2.1, D4-5): an abort can come from another
        // child's exit callback, in the batch where libuv collected this helper too but has not announced it, and its pid
        // can then be another process's. By the check phase it has been announced; one never made has no pid.
        onAbort = () => {
          setImmediate(() => { if (helper.pid > 0 && helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL'); });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      spawned?.(helper);
    } catch {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      resolve(null);
    }
  });
}
/**
 * How many threads solve: the performance cores where the system names them (`cores`), or the physical cores less two,
 * at least one. Node counts logical ones: half of them are taken for the physical ones, too few where a core has one
 * thread.
 */
export function solverThreads({ cores = null, logical = os.availableParallelism() } = {}) {
  return cores ?? Math.max(1, Math.floor(logical / 2) - 2);
}
/** A promise of how many threads solve on this machine: solverThreads with the performance cores the system names. */
export const lookUpSolverThreads = async ({ signal } = {}) => solverThreads({ cores: await performanceCores({ signal }) });

/** What share of the machine's memory a flop solve may be given on request; without one, see solverMemory. */
export const MEMORY_SHARES = Object.freeze({ least: 0.4, most: 0.6 });
/**
 * The memory one solve may take: 40% of the machine's, at most 16 GiB. A flop solve asked for with a `share` of its own
 * may take that share of the machine's, whatever it comes to.
 */
export const solverMemory = (total = os.totalmem(), share = null) => (share === null ? Math.min(Math.floor(total * MEMORY_SHARES.least), 16 * GIB) : Math.floor(total * share));
/** Whether `share` is one: 0.4 to 0.6, in steps of a hundredth. */
export const isMemoryShare = (share) => typeof share === 'number' && share >= MEMORY_SHARES.least && share <= MEMORY_SHARES.most && Math.round(share * 100) / 100 === share;

/**
 * Whether a game of this store may be under way: its loop holds `loop.lock.d` from its start to its end. The lock is
 * looked for, not read. Only "there is none" means no game; a lock left behind by a loop that died counts as one until
 * the next game clears it (a solve is then slower, nothing else).
 */
export function gameRunning(storeDir, { lstat = fs.lstatSync } = {}) {
  try { lstat(path.join(storeDir, 'loop.lock.d')); return true; } catch (error) { return error?.code !== 'ENOENT'; }
}
