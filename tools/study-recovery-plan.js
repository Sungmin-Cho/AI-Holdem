#!/usr/bin/env node
// The manual recovery of a study service's leftover lock and descriptor (docs/operations.ko.md, the study service
// section, #402), inside the maintenance window the runbook sets — no process uses the store meanwhile, which this
// tool cannot prove and does not check:
//
//   node tools/study-recovery-plan.js <store>                   the plan: reads only, removes nothing
//   node tools/study-recovery-plan.js --remove <plan id> <store> the plan made again; when its id is the one given,
//                                                               exactly its removals
//
// The plan checks the store with the rules the study service applies when it opens (each path its first proof reads,
// under `isPrivatePath` with the same mode), checks every name it would remove, and prints the removals in order, the
// plan's id and `plan ready` — or that it withholds the plan. Removal is done here, not by hand: a path printed and
// pasted into a shell can be read as another path, and a Windows `del` given a directory link deletes in its target.
//
// Each line starts with its verdict, and the verdict alone says whether the plan goes on: `ok`, `store`, `absent` (no
// such name: nothing to remove there), `delete`/`rmdir` (a removal) go on; `pending` (a Windows name still being
// deleted, its metadata read refused, or a directory another program holds open without sharing its listing) and
// `retry` (the Windows proof could not run, e.g. PowerShell timed out) withhold the plan for now; `refused` withholds
// it — `refused absent` too, for a store directory or `.training` that is not there (most likely a wrong store path),
// or for a name that went while its proof ran.
// Removal prints the plan again without its id, `removed` per name and ends with `removal done`, or stops with
// `removal stopped` at a plan whose id is not the one given (`changed plan`), at the first name that changed since it
// was planned, or whose directory on the way from the store did (`changed`), or at one that could not be removed
// (`failed <code>`).
//
// The plan id binds what the operator checked to what is removed: the store path as given (resolved, not followed),
// the store's device (every name below it is on it), the inodes of the store directory and `.training`, and each
// removal's path, inode, size and change time. The
// id is hexadecimal, which no shell rewrites; a store argument that reaches the second command spelled otherwise, or
// a removal given another file in between, gives another id. A file rewritten in place between the two commands
// changes the id only when its size or change time moves — not within one tick of a coarse clock, nor when a program
// sets the change time back; that needs a writer in the store, which the maintenance window excludes. Only the plan
// prints an id: a removal that meets another plan says so without its id, so the id an operator gives is always one
// a plan showed them with its store line.
//
// The store argument is taken only as an absolute path, and only when it is already the directory's real path: no
// symbolic link (or Windows junction libuv reports as one) in any of its names. The study service resolves the
// argument as a string (`path.resolve`) and then compares the directory found through it with the one its real path
// names (`context`); a path through a link can name another directory for one of those reads (a link whose target
// holds `..`), so this tool refuses every such path rather than resolving it a third way. A mount on the way to the
// store is no link: every reader crosses it alike. Below the store nothing the plan reads may be a mount: each of
// those names must be on the store's device and, on Linux (where a bind mount keeps the device), on the store's mount
// by its mount id; on Windows the proof refuses every reparse point, a volume mount point included.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isPrivatePath } from '../shared/platform-files.js';
import { isReclaimAsideName } from '../engine/state.js';

const DIAGNOSTICS = 'AI_HOLDEM_PLATFORM_DIAGNOSTICS';
// Characters that end a line or rewrite one on a terminal: C0, DEL, C1, and the Unicode line and paragraph separators.
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const UNSAFE_EACH = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const PLAN_ID = /^[0-9a-f]{16}$/;
// The study service's own predicate, with the platform diagnostics turned off: they append to a file the environment
// names, and the plan writes nothing.
function quietProof(file, options) {
  const saved = process.env[DIAGNOSTICS];
  delete process.env[DIAGNOSTICS];
  try { return isPrivatePath(file, options); } finally { if (saved !== undefined) process.env[DIAGNOSTICS] = saved; }
}
const sameName = (a, b) => a.dev === b.dev && a.ino === b.ino;
// Identities and sizes are 64-bit: as hexadecimal (or decimal) strings, never as JavaScript numbers.
const hex = (value) => BigInt.asUintN(64, value).toString(16);
const escaped = (text) => text.replace(UNSAFE_EACH, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);
// A name read from the disk is printed as it is, unless it holds an unsafe character: then quoted, with every one of
// those (and `"`, `\`) escaped, so it cannot break the one-name-per-line output or end in a line that reads as a verdict.
const shown = (name) => (UNSAFE.test(name) ? `"${escaped(name.replace(/["\\]/g, (c) => `\\${c}`))}"` : name);

// The mount a name is on, on Linux: the mount id the kernel gives an open descriptor of it (`/proc/self/fdinfo`, Linux
// 3.15 and later). A bind mount keeps the device of the file system it shows; its mount id is its own. The name is
// opened without following a link (and without waiting, should it be a FIFO), only for this read.
export function linuxMountId(name, stat) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
  const fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (stat.isDirectory() ? O_DIRECTORY : 0));
  try {
    const id = /^mnt_id:\s*(\d+)\s*$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
    if (id === undefined) throw Object.assign(new Error(`no mount id for ${name}`), { code: 'unknown' });
    return id;
  } finally { fs.closeSync(fd); }
}

export function studyRecoveryPlan(store, { platform = process.platform, proof = quietProof, mountId = linuxMountId } = {}) {
  const win = platform === 'win32';
  const linux = platform === 'linux';
  const lines = [];
  const removals = [];
  const say = (...words) => { lines.push(words.filter((word) => word !== '').join(' ')); };
  const withheld = () => { lines.push('plan withheld'); return { ready: false, id: null, removals: [], lines }; };
  // One metadata read of a name: its stat, or the verdict when it cannot be read.
  const look = (name) => {
    try { return { stat: fs.lstatSync(name, { bigint: true }), verdict: null }; } catch (error) {
      if (error?.code === 'ENOENT') return { stat: null, verdict: 'absent' };
      return { stat: null, verdict: error?.code === 'EPERM' && win ? 'pending' : `refused stat:${error?.code ?? 'error'}` };
    }
  };
  // The startup proof of a name that was there, with the mode the study service proves it with; one that disappears
  // or turns pending meanwhile is reported as that.
  const proved = (name, privateMode, label = name) => {
    let reason = '';
    if (proof(name, { platform, privateMode, onUnproven: (text) => { reason = String(text); } })) { say('ok', label); return true; }
    const now = look(name).verdict;
    say(now === 'absent' ? 'refused absent' : now ?? (reason.startsWith('powershell:') ? 'retry' : 'refused'), label, escaped(reason));
    return false;
  };
  let storeStat;
  let storeMount;
  // The mount a name is on, by its mount id (Linux only), or null with the reason said.
  const mountOf = (name, stat, label) => {
    try { return mountId(name, stat); } catch (error) { say(`refused mount:${error?.code ?? 'error'}`, label); return null; }
  };
  // A name below the store on another mount: what is removed through it is another file system's — or, through a bind
  // mount, another directory's.
  const onStoreMount = (name, stat, label) => {
    if (stat.dev !== storeStat.dev) { say('refused mount', label); return false; }
    if (!linux) return true;
    const mount = mountOf(name, stat, label);
    if (mount === null) return false;
    if (mount === storeMount) return true;
    say('refused mount', label);
    return false;
  };
  // A name to remove: a plain file on the store's device that passes its proof. A link (a Windows junction included)
  // is refused: removed by hand, or through a directory link's target, it is how a removal leaves the store. It is
  // planned with the directories it is reached through, from the store down, as they were read.
  const removable = (name, privateMode, through, label = name) => {
    const { stat, verdict } = look(name);
    if (verdict === 'absent') { say('absent', label); return true; }
    if (verdict) { say(verdict, label); return false; }
    if (!stat.isFile()) { say('refused shape', label); return false; }
    if (!onStoreMount(name, stat, label) || !proved(name, privateMode, label)) return false;
    removals.push(['delete', name, stat, through]);
    return true;
  };

  // One absolute path (the one `npm run study` is given), with no unsafe character: every line names one path, and a
  // path with a line break, say, cannot be read back from them.
  if (typeof store !== 'string' || !path.isAbsolute(store) || UNSAFE.test(store)) {
    say('refused argument');
    return withheld();
  }
  const requested = path.resolve(store);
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
    if (verdict) { say(verdict === 'absent' ? 'refused absent' : verdict, requested); return withheld(); }
    if (stat.isSymbolicLink() || (name === requested && !stat.isDirectory())) { say('refused path', requested); return withheld(); }
    storeStat = stat;
  }
  if (!proved(requested, false)) return withheld();
  if (linux && (storeMount = mountOf(requested, storeStat, requested)) === null) return withheld();
  say('store', requested);

  const training = path.join(requested, '.training');
  const trainingFound = look(training);
  if (trainingFound.verdict) { say(trainingFound.verdict === 'absent' ? 'refused absent' : trainingFound.verdict, training); return withheld(); }
  // A plain directory only, before its proof: a file there passes a POSIX mode check, and a link a Windows one never.
  if (!trainingFound.stat.isDirectory()) { say('refused shape', training); return withheld(); }
  if (!onStoreMount(training, trainingFound.stat, training) || !proved(training, true)) return withheld();

  const toTraining = [[requested, storeStat], [training, trainingFound.stat]];
  if (!removable(path.join(training, 'study-service.json'), true, toTraining)) return withheld();

  const lock = path.join(training, 'study.lock.d');
  const lockFound = look(lock);
  if (lockFound.verdict === 'absent') {
    say('absent', lock);
  } else {
    if (lockFound.verdict) { say(lockFound.verdict, lock); return withheld(); }
    // A plain directory only: removing names through a link or a Windows junction would remove another directory's
    // (the metadata read of a link, a junction included, is never a directory's).
    if (!lockFound.stat.isDirectory()) { say('refused shape', lock); return withheld(); }
    if (!onStoreMount(lock, lockFound.stat, lock) || !proved(lock, false)) return withheld();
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
      // Joined as text: `path.join` would read an escape's backslash as a Windows separator.
      const label = `${lock}${path.sep}${shown(entry)}`;
      if (entry !== 'pid' && !isReclaimAsideName(entry)) { say('refused name', label); return withheld(); }
      // A reclaim name is the engine's hard link to `pid` (one file), proved as `pid` is.
      if (!removable(path.join(lock, entry), false, [...toTraining, [lock, lockFound.stat]], label)) return withheld();
    }
    removals.push(['rmdir', lock, lockFound.stat, toTraining]);
  }

  // The parent lock is left alone, but on Windows the study service's first ACL proof reads it too: a name of it that
  // a stopped game loop left pending, or one the usual account cannot prove, would refuse the next open. This guards
  // no removal; it tells the operator that the leftover pair is not the store's only problem.
  if (win) {
    for (const name of [path.join(requested, 'loop.lock.d'), path.join(requested, 'loop.lock.d', 'pid')]) {
      const { verdict } = look(name);
      if (verdict === 'absent') { say('absent', name); continue; }
      if (verdict) { say(verdict, name); return withheld(); }
      if (!proved(name, false)) return withheld();
    }
  }

  // What the operator checks is bound by what it was read from: the path as given (resolved, not followed), the
  // store's device (every name below the store was checked to be on its mount), the store directory and `.training` it
  // named, and each removal's name, inode, size and change time (a removal's operation and kind follow from its name
  // and inode).
  const id = createHash('sha256').update(JSON.stringify([
    requested,
    hex(storeStat.dev),
    [hex(storeStat.ino), hex(trainingFound.stat.ino)],
    removals.map(([, name, stat]) => [name, hex(stat.ino), String(stat.size), String(stat.ctimeNs)]),
  ])).digest('hex').slice(0, 16);
  for (const [operation, name] of removals) say(operation, name);
  say('plan', id);
  lines.push('plan ready');
  return { ready: true, id, removals, lines };
}

// The removals of a ready plan whose id is the one the operator checked, in order, each one only while the name — and
// every directory from the store down to it — is still the one planned (`unlink` and `rmdir`: neither follows a link
// nor removes a directory's contents). A name alone could be the same file in another directory: a hard link, in a
// store a mount change or a rename put at the store's spelling after the plan was made again. The plan's id is not
// printed: a plan that differs is reported as changed, and the operator makes a plan again to see it.
// Each name is removed from inside the directory it is in, by its own name, once that directory (`.`) is checked to be
// the planned one: whatever happens to the names above it from then on — a rename, a mount — what is removed is the
// name in the directory checked. Node has no `unlinkat`; the working directory is the handle (on POSIX a reference to
// the directory itself; on Windows a handle that keeps the directory and every one above it from being renamed).
// A name's change time is not compared again here: an earlier removal changes it (a reclaim name is a hard link to
// `pid`, and the lock directory changes with each name removed from it); the plan id has bound it already.
export function removeStudyRecoveryPlan(plan, id) {
  const lines = plan.lines.filter((line) => plan.id === null || line !== `plan ${plan.id}`);
  if (!plan.ready) return { done: false, lines };
  const stop = (line) => { lines.push(line, 'removal stopped'); return { done: false, lines }; };
  if (plan.id !== id) return stop('changed plan');
  // Each read: `[what to read, the path to report, the identity planned, whether a directory]`.
  const unchanged = (reads) => {
    for (const [at, label, was, directory] of reads) {
      let now;
      try { now = fs.lstatSync(at, { bigint: true }); } catch (error) {
        return error?.code === 'ENOENT' ? `changed ${label}` : `failed ${error?.code ?? 'error'} ${label}`;
      }
      if (!sameName(now, was) || (directory ? !now.isDirectory() : !now.isFile())) return `changed ${label}`;
    }
    return null;
  };
  // The removals in order: each pushes its `removed` line; the first that cannot go gives the line it stops on.
  const removeEach = () => {
    for (const [operation, name, planned, through] of plan.removals) {
      const above = unchanged(through.map(([dir, stat]) => [dir, dir, stat, true]));
      if (above) return above;
      const [dir, dirPlanned] = through.at(-1);
      const base = path.basename(name);
      try { process.chdir(dir); } catch (error) { return `failed ${error?.code ?? 'error'} ${dir}`; }
      const here = unchanged([['.', dir, dirPlanned, true], [base, name, planned, operation === 'rmdir']]);
      if (here) return here;
      try {
        if (operation === 'rmdir') fs.rmdirSync(base); else fs.unlinkSync(base);
      } catch (error) {
        return `failed ${error?.code ?? 'error'} ${name}`;
      }
      lines.push(`removed ${name}`);
    }
    return null;
  };
  // The working directory the removal started from, by its path and its identity; one that cannot be read stops the
  // removal before it starts. Node keeps the path it last read: a directory renamed away, or another put at its path,
  // before the removal started also stops it — the path must name the same directory now.
  let home;
  let homeStat;
  try {
    home = process.cwd();
    homeStat = fs.statSync('.', { bigint: true });
  } catch (error) { return stop(`failed ${error?.code ?? 'error'} .`); }
  try {
    if (!sameName(fs.statSync(home, { bigint: true }), homeStat)) return stop(`changed ${shown(home)}`);
  } catch (error) { return stop(`failed ${error?.code ?? 'error'} ${shown(home)}`); }
  const stops = [];
  try {
    const stopped = removeEach();
    if (stopped) stops.push(stopped);
  } finally {
    // A working directory that cannot be given back — renamed away meanwhile, or another directory at its path — is
    // said after what was removed, never instead of it, and as a name read from the disk: the store's checks never
    // saw it.
    try {
      process.chdir(home);
      if (!sameName(fs.statSync('.', { bigint: true }), homeStat)) stops.push(`changed ${shown(home)}`);
    } catch (error) { stops.push(`failed ${error?.code ?? 'error'} ${shown(home)}`); }
  }
  if (stops.length > 0) {
    lines.push(...stops, 'removal stopped');
    return { done: false, lines };
  }
  lines.push('removal done');
  return { done: true, lines };
}

// The command line: `<store>`, or `--remove <plan id> <store>`. Anything else is refused before the store is read.
// Returns the exit code and the lines to print.
export function studyRecoveryCommand(args, options) {
  const refused = () => ({ code: 1, lines: ['refused argument', 'plan withheld'] });
  if (!Array.isArray(args)) return refused();
  if (args.length === 1) {
    const plan = studyRecoveryPlan(args[0], options);
    return { code: plan.ready ? 0 : 1, lines: plan.lines };
  }
  if (args.length === 3 && args[0] === '--remove' && PLAN_ID.test(args[1])) {
    const removed = removeStudyRecoveryPlan(studyRecoveryPlan(args[2], options), args[1]);
    return { code: removed.done ? 0 : 1, lines: removed.lines };
  }
  return refused();
}

// (Every Node runs the command through `tools/study-recovery-run.cjs`, a CommonJS entry node tells it started; this
// file as the command is for Node 22.18, 24.2 and later.)
// Whether this module answers as the command: where node says it is node's main module (`import.meta.main`, Node
// 22.18, 24.2 and later, whatever spelling node was given). Before that nothing says which module node started — not
// the path it was given (a program started there may have been replaced since, by this file or a link to it; a
// preload or `--check`, `-e` runs other code with it), nor any read of the disk now — so there the command never
// plans or removes: it only answers that it cannot, when the path node was given is, as text, this file's own (its
// real path, which node loads the main module by). That answer can reach a program that imports this file under such
// an invocation; it reads and removes nothing.
const thisFile = fileURLToPath(import.meta.url);
export function runsAsCommand(main, argv) {
  if (typeof main === 'boolean') return main;
  return typeof argv[1] === 'string' && path.resolve(argv[1]) === thisFile;
}
export const RUNTIME_REFUSED = 'refused runtime (needs Node 22.18+ or 24.2+)';
export function commandAnswer(main, args) {
  return main === true ? studyRecoveryCommand(args) : { code: 1, lines: [RUNTIME_REFUSED, 'plan withheld'] };
}
if (runsAsCommand(import.meta.main, process.argv)) {
  const { code, lines } = commandAnswer(import.meta.main, process.argv.slice(2));
  console.log(lines.join('\n'));
  process.exitCode = code;
}
