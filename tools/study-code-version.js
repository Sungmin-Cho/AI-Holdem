// #446: what version of its own code a running study service has, and whether it is the code on disk now.
//
// The version is a digest of the files the service process loads at startup: the static import closure of
// tools/study-service.js (every relative `import`/`export … from`, literal `import()` and literal `require()`),
// each file as its relative path and raw bytes. The service computes it once, when it starts; the app and the CLI
// compute it again, from the disk, when they look at a running service. The two differ exactly when a file the
// service already loaded has changed since. It says "differs from the disk", not what changed or whether it matters.
//
// Not in the digest, on purpose: the static pages the service reads per request (they are current the moment they are
// served), and the entry files the service starts later as separate processes or worker threads (tools/lab-solver-*.js,
// the all-in and ICM children); those are loaded when a solve starts, so a service whose children changed still says
// "same". STUDY_CODE_LAUNCHED lists them, and a test holds the list against the code.
//
// Never an error: a closure that cannot be read or resolved is `null` ("unknown") and the service stays usable as before.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scanModule } from './module-scan.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STUDY_ENTRY = 'tools/study-service.js';
export const STUDY_CODE_VERSION = /^[0-9a-f]{16}$/;
// Entry files of processes and worker threads the service starts after it is up (not read by the digest).
export const STUDY_CODE_LAUNCHED = Object.freeze([
  'tools/lab-solver-relay.js', 'tools/lab-solver-child.js', 'tools/lab-solver-watch.js',
  'tools/pushfold-lab-worker.js', 'tools/lab-analysis-worker.js',
  'tools/lab-icm-child.js', 'tools/lab-icm-serve.js', 'tools/lab-icm-compute.js',
  'tools/lab-solver-preflop-job.js', 'tools/lab-solver-preflop-thread.js',
]);

function unresolvable(detail) { throw Object.assign(new Error(`study code closure: ${detail}`), { code: 'STUDY_CODE_UNRESOLVED' }); }

/** The files of the closure, relative to `root` with `/` separators, sorted, each with its bytes. Throws when a file
 * cannot be read or a load cannot be resolved to a file. */
export function studyCodeClosure(root = REPO_ROOT, entry = STUDY_ENTRY) {
  const base = path.resolve(root);
  const files = new Map();
  const pending = [path.resolve(base, entry)];
  while (pending.length > 0) {
    const file = pending.pop();
    const relative = path.relative(base, file).split(path.sep).join('/');
    if (relative.startsWith('../') || path.isAbsolute(relative)) unresolvable(`${relative} is outside the root`);
    if (files.has(relative)) continue;
    const bytes = fs.readFileSync(file);
    files.set(relative, bytes);
    if (!file.endsWith('.js') && !file.endsWith('.mjs') && !file.endsWith('.cjs')) continue;
    const { imports, unresolved } = scanModule(bytes.toString('utf8'));
    const open = unresolved.find((item) => item.kind === 'static-import' || item.kind === 'import()' || item.kind === 'require()');
    if (open) unresolvable(`${relative}:${open.line} ${open.kind}`);
    for (const { specifier } of imports) {
      if (!specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), specifier);
      if (!fs.statSync(target).isFile()) unresolvable(`${specifier} from ${relative} is not a file`);
      pending.push(target);
    }
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The 16-hex digest of the closure under `root`, or null when it cannot be computed. */
export function studyCodeVersion(root = REPO_ROOT, entry = STUDY_ENTRY) {
  try {
    const hash = createHash('sha256');
    for (const [relative, bytes] of studyCodeClosure(root, entry)) {
      hash.update(`${relative}\0${bytes.length}\0`);
      hash.update(bytes);
    }
    return hash.digest('hex').slice(0, 16);
  } catch { return null; }
}

/** `current`, `stale` or `unknown` for a running service that says `serviceVersion` (a string, or anything else when
 * it says none), against the code under `root` now. A service that says none, or a disk that cannot be read, is unknown. */
export function studyVersionState(serviceVersion, root = REPO_ROOT) {
  if (typeof serviceVersion !== 'string' || !STUDY_CODE_VERSION.test(serviceVersion)) return 'unknown';
  const disk = studyCodeVersion(root);
  if (disk === null) return 'unknown';
  return disk === serviceVersion ? 'current' : 'stale';
}
