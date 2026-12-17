// What a solve of the lab may take of this machine: threads, memory, and less while a game is played.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { childSpawnOptions } from '../shared/child-spawn-options.js';

const GIB = 1024 ** 3;

// The performance cores of a Mac, null when it does not say (another system, an Intel Mac).
function performanceCores() {
  if (process.platform !== 'darwin') return null;
  const asked = spawnSync('/usr/sbin/sysctl', ['-n', 'hw.perflevel0.physicalcpu'], childSpawnOptions({ encoding: 'utf8', timeout: 1000 }));
  const count = Number(asked.stdout);
  return Number.isSafeInteger(count) && count >= 1 ? count : null;
}
/**
 * How many threads solve: the performance cores where the system names them, or the physical cores less two, at least
 * one. Node counts logical ones: half of them are taken for the physical ones, too few where a core has one thread.
 */
export function solverThreads({ cores = performanceCores(), logical = os.availableParallelism() } = {}) {
  return cores ?? Math.max(1, Math.floor(logical / 2) - 2);
}

/** The memory one solve may take: 40% of the machine's, at most 16 GiB. */
export const solverMemory = (total = os.totalmem()) => Math.min(Math.floor(total * 0.4), 16 * GIB);

/**
 * Whether a game of this store may be under way: its loop holds `loop.lock.d` from its start to its end. The lock is
 * looked for, not read. Only "there is none" means no game; a lock left behind by a loop that died counts as one until
 * the next game clears it (a solve is then slower, nothing else).
 */
export function gameRunning(storeDir, { lstat = fs.lstatSync } = {}) {
  try { lstat(path.join(storeDir, 'loop.lock.d')); return true; } catch (error) { return error?.code !== 'ENOENT'; }
}
