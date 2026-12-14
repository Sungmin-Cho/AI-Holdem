#!/usr/bin/env node
// The manual recovery of a study service's leftover lock and descriptor (docs/operations.ko.md, the study service
// section, #388 (2)), inside the maintenance window the runbook sets:
//
//   node tools/study-recovery-plan.js "<store>"            the plan: reads only, removes nothing
//   node tools/study-recovery-plan.js --remove "<store>"   the same plan made again, then exactly its removals
//
// The plan checks the store with the rules the study service applies when it opens (the store directory and
// `.training` under `isPrivatePath`, and on Windows the parent lock names its first ACL proof reads too), checks every
// name it would remove, and prints the removals in order — or that it withholds the plan. Removal is done here, not
// by hand: a path printed and pasted into a shell can be read as another path, and a Windows `del` given a directory
// link deletes in the link's target.
//
// Each line starts with its verdict: `ok`, `absent` (no such name), `pending` (a Windows name still being deleted, its
// metadata read refused, or one another program holds open against listing), `retry` (the Windows proof could not run, e.g. PowerShell timed out), `refused` (anything
// else). The plan is withheld at the first line that is not `ok` or `absent`, and also when the store directory or
// `.training` is absent. Removal prints `removed` per name and ends with `removal done`, or stops at the first name
// that changed since it was planned (`changed`) or could not be removed (`failed <code>`) with `removal stopped`.
//
// The store argument is taken only as an absolute path, and only when it is already the directory's real path: no symbolic link (or Windows
// junction) in any of its names. The study service resolves the argument as a string (`path.resolve`) and then
// compares the directory found through it with the one its real path names (`context`); a path through a link can
// name another directory for one of those reads (a link whose target holds `..`), so this tool refuses every such
// path rather than resolving it a third way.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivatePath } from '../shared/platform-files.js';
import { isReclaimAsideName } from '../engine/state.js';

const DIAGNOSTICS = 'AI_HOLDEM_PLATFORM_DIAGNOSTICS';
// The study service's own predicate, with the platform diagnostics turned off: they append to a file the environment
// names, and the plan writes nothing.
function quietProof(file, options) {
  const saved = process.env[DIAGNOSTICS];
  delete process.env[DIAGNOSTICS];
  try { return isPrivatePath(file, options); } finally { if (saved !== undefined) process.env[DIAGNOSTICS] = saved; }
}
const sameName = (a, b) => a.dev === b.dev && a.ino === b.ino;

export function studyRecoveryPlan(args, { platform = process.platform, proof = quietProof } = {}) {
  const win = platform === 'win32';
  const lines = [];
  const removals = [];
  const say = (...words) => { lines.push(words.filter((word) => word !== '').join(' ')); };
  const withheld = () => { lines.push('plan withheld'); return { ready: false, removals: [], lines }; };
  // One metadata read of a name: its stat, or the verdict when it cannot be read.
  const look = (name) => {
    try { return { stat: fs.lstatSync(name, { bigint: true }), verdict: null }; } catch (error) {
      if (error?.code === 'ENOENT') return { stat: null, verdict: 'absent' };
      return { stat: null, verdict: error?.code === 'EPERM' && win ? 'pending' : `refused stat:${error?.code ?? 'error'}` };
    }
  };
  // The startup proof of a name that was there; one that disappears or turns pending meanwhile is reported as that.
  const proved = (name, privateMode) => {
    let reason = '';
    if (proof(name, { platform, privateMode, onUnproven: (text) => { reason = String(text); } })) { say('ok', name); return true; }
    say(look(name).verdict ?? (reason.startsWith('powershell:') ? 'retry' : 'refused'), name, reason);
    return false;
  };
  // A name to remove: a plain file. A link (a Windows junction included) is refused: removed by hand, or through a
  // directory link's target, it is how a removal leaves the store.
  const removable = (name) => {
    const { stat, verdict } = look(name);
    if (verdict === 'absent') { say('absent', name); return true; }
    if (verdict) { say(verdict, name); return false; }
    if (!stat.isFile()) { say('refused shape', name); return false; }
    removals.push(['delete', name, stat]);
    return true;
  };

  // One absolute path (the one `npm run study` is given), with no control character: every line names one path, and a
  // path with a line break, say, cannot be read back from them.
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== 'string' || !path.isAbsolute(args[0])
    || /\p{Cc}/u.test(args[0])) {
    say('refused argument');
    return withheld();
  }
  const requested = path.resolve(args[0]);
  // A path with no link in any of its names is its own real path: every reader — the kernel, Node's realpath, the
  // study service's two reads — finds the one directory it names. The names are read one by one, from the root down,
  // rather than resolved: Node's own resolver does not finish on some links (one whose target folds back to itself
  // through `..`).
  const names = [];
  for (let at = requested; ; at = path.dirname(at)) {
    names.unshift(at);
    if (path.dirname(at) === at) break;
  }
  for (const name of names) {
    const { stat, verdict } = look(name);
    if (verdict) { say(verdict, requested); return withheld(); }
    if (stat.isSymbolicLink() || (name === requested && !stat.isDirectory())) { say('refused path', requested); return withheld(); }
  }
  if (!proved(requested, false)) return withheld();
  say('store', requested);

  const training = path.join(requested, '.training');
  const trainingFound = look(training);
  if (trainingFound.verdict) { say(trainingFound.verdict, training); return withheld(); }
  if (!proved(training, true)) return withheld();

  if (!removable(path.join(training, 'study-service.json'))) return withheld();

  const lock = path.join(training, 'study.lock.d');
  const lockFound = look(lock);
  if (lockFound.verdict === 'absent') {
    say('absent', lock);
  } else {
    if (lockFound.verdict) { say(lockFound.verdict, lock); return withheld(); }
    // A plain directory only: removing names through a link or a Windows junction would remove another directory's
    // (the metadata read of a link, a junction included, is never a directory's).
    if (!lockFound.stat.isDirectory()) { say('refused shape', lock); return withheld(); }
    if (!proved(lock, false)) return withheld();
    let entries;
    try { entries = fs.readdirSync(lock); } catch (error) {
      // On Windows a directory being deleted refuses its listing and its metadata read alike, and one another program
      // (a backup, say) holds open without sharing its listing refuses the listing as busy; both clear when the holder
      // lets go. A listing refused while its metadata reads is a permission, which waiting does not change.
      const pending = win && (error?.code === 'EBUSY' || (error?.code === 'EPERM' && look(lock).verdict === 'pending'));
      say(pending ? 'pending' : `refused list:${error?.code ?? 'error'}`, lock);
      return withheld();
    }
    for (const entry of entries.sort()) {
      const name = path.join(lock, entry);
      if (entry !== 'pid' && !isReclaimAsideName(entry)) { say('refused name', name); return withheld(); }
      if (!removable(name)) return withheld();
    }
    removals.push(['rmdir', lock, lockFound.stat]);
  }

  // The parent lock is left alone, but on Windows the study service's first ACL proof reads it too: a name of it that
  // a stopped game loop left pending, or one the usual account cannot prove, would refuse the next open.
  if (win) {
    for (const name of [path.join(requested, 'loop.lock.d'), path.join(requested, 'loop.lock.d', 'pid')]) {
      const { verdict } = look(name);
      if (verdict === 'absent') { say('absent', name); continue; }
      if (verdict) { say(verdict, name); return withheld(); }
      if (!proved(name, false)) return withheld();
    }
  }

  for (const [operation, name] of removals) say(operation, name);
  lines.push('plan ready');
  return { ready: true, removals, lines };
}

// The removals of a ready plan, in order, each one only while the name is still the one planned (`unlink` and `rmdir`:
// neither follows a link nor removes a directory's contents).
export function removeStudyRecoveryPlan(plan) {
  const lines = [...plan.lines];
  if (!plan.ready) return { done: false, lines };
  const stop = (line) => { lines.push(line, 'removal stopped'); return { done: false, lines }; };
  for (const [operation, name, planned] of plan.removals) {
    let now;
    try { now = fs.lstatSync(name, { bigint: true }); } catch (error) {
      return stop(error?.code === 'ENOENT' ? `changed ${name}` : `failed ${error?.code ?? 'error'} ${name}`);
    }
    if (!sameName(now, planned) || (operation === 'rmdir' ? !now.isDirectory() : !now.isFile())) return stop(`changed ${name}`);
    try {
      if (operation === 'rmdir') fs.rmdirSync(name); else fs.unlinkSync(name);
    } catch (error) {
      return stop(`failed ${error?.code ?? 'error'} ${name}`);
    }
    lines.push(`removed ${name}`);
  }
  lines.push('removal done');
  return { done: true, lines };
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === thisFile) {
  const args = process.argv.slice(2);
  const remove = args[0] === '--remove';
  const plan = studyRecoveryPlan(remove ? args.slice(1) : args);
  const result = remove ? removeStudyRecoveryPlan(plan) : { done: plan.ready, lines: plan.lines };
  console.log(result.lines.join('\n'));
  process.exitCode = result.done ? 0 : 1;
}
