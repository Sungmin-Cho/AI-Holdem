// Whether the code on the disk is still the code the study service started with (#577). The service runs what it read as it started, but
// a solver child reads the disk anew for every solve (tools/lab-solver-process.js): an item solved after an update would be kept at the
// address the old code gives it (item.js SOLVE.rules). So while a bundle is solved, every file of the service and of its solver child
// has to be one that was not written since the service's process started, by its times, by its records, and by its text.
//
// Its text alone would not do: code that was changed and changed back was read by a child in between. Its times alone would not either:
// a clock may be set back, and a copy may keep the times of what it copied. Not noticed: a copy that keeps size and times, made and
// undone while one item was solved; and code that changed just as the service started, by a clock set back or a copy that keeps times.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, STUDY_ENTRY, studyCodeClosure } from './study-code-version.js';

/** The service, and what starts and is a solver child of a flop (each is loaded by its address, not imported by the service). */
export const LIBRARY_CODE_ENTRIES = Object.freeze([STUDY_ENTRY, 'tools/lab-solver-relay.js', 'tools/lab-solver-child.js', 'tools/lab-solver-watch.js']);

const RECORDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Notes every file that `entries` load below `root`, now. `startedAt` (ms) is when this process started, before it read any of them.
 *   same()   whether each of them is as it was noted and was last written before `startedAt`. Never when they could not be told as this
 *            was made. Throws nothing; some 180 files are read in a few milliseconds.
 */
export function createCodeWatch({ root = REPO_ROOT, entries = LIBRARY_CODE_ENTRIES, startedAt = performance.timeOrigin, fsApi = fs } = {}) {
  let noted = null;
  try {
    const found = new Map();
    for (const entry of entries) for (const [name, bytes] of studyCodeClosure(root, entry)) found.set(path.join(root, name), bytes);
    noted = [...found].map(([file, bytes]) => ({ file, text: digest(bytes), stat: fsApi.statSync(file, { bigint: true }) }));
  } catch { noted = null; }
  const before = (ns) => Number(ns) / 1e6 < startedAt;
  const isAsNoted = ({ file, text, stat }) => {
    const now = fsApi.statSync(file, { bigint: true });
    return before(now.mtimeNs) && before(now.ctimeNs) && RECORDS.every((record) => now[record] === stat[record]) && digest(fsApi.readFileSync(file)) === text;
  };
  return { same() { try { return noted !== null && noted.every(isAsNoted); } catch { return false; } } };
}
