// #586: a preload (`node --import`) for a study service child started by a test: some of its own file calls on its lifetime
// lock's pid file or its descriptor are refused, as Windows refuses a name pending deletion (EPERM) or a file another
// program holds without sharing (EBUSY). Unlike refuse-record-preload.mjs it tells the places apart. HOLDEM_TEST_OWN_FILES
// is `{ training, flag, log }`: the store's `.training`, and two files of the test's own. While the flag file exists its
// text is `<place> <code>`, or `<place> <code> once` for a refusal that removes the flag file as it is made:
//   read:descriptor, read:lock  an open for reading of study-service.json, of study.lock.d/pid
//   open:descriptor             an open of study-service.json for writing (the descriptor written anew)
//   write:descriptor            the write to that descriptor, after it was cut to nothing
//   proof:descriptor            the stat the Windows ACL proof of a descriptor just written makes first, while it is open for
//                               writing (shared/platform-files.js arePrivatePaths; no other system makes one)
//   proved:descriptor           the same stat of the second such proof, made once it was written
//   after:descriptor            the same stat of the proof that ends a look (tools/study-service.js aclTransaction), once the
//                               descriptor was read in it; again Windows alone
//   ask:descriptor              an open for reading of study-service.json that is not in a timer's callback: a request's own
//                               look, never a checkpoint's
//   gate:descriptor             an open for reading of study-service.json while this process holds the drill lock: the lab's
//                               proof, right before its answer leaves, and nothing else of a request
// Nothing is refused once the service has said that it stops: what it cleans up then is not what is looked at here.
// Each refusal appends `<place> <this process's Date.now()>` to the log, and the STUDY_CHILD_STOPPED line `stopped <the
// clock then>`. The child's own code is not changed: it goes through the shared `fs`. Paths are compared by name inside
// `.training`, whose real name is taken at each call (the lock's folder does not exist yet when the child starts).
import fs from 'node:fs';
import path from 'node:path';
import { executionAsyncResource } from 'node:async_hooks';

const given = process.env.HOLDEM_TEST_OWN_FILES;
if (given) {
  const { training, flag, log } = JSON.parse(given);
  const { openSync, closeSync, lstatSync, writeFileSync } = fs;
  const inside = (file) => {
    try {
      const full = path.resolve(String(file));
      const name = path.basename(full);
      const up = name === 'pid' ? path.dirname(path.dirname(full)) : path.dirname(full);
      if (fs.realpathSync.native(up) !== fs.realpathSync.native(training)) return null;
      if (name === 'study-service.json') return 'descriptor';
      return name === 'pid' && path.basename(path.dirname(full)) === 'study.lock.d' ? 'lock' : null;
    } catch { return null; }
  };
  let stopped = false;
  const asked = () => { if (stopped) return null; try { const [place, code, once] = fs.readFileSync(flag, 'utf8').trim().split(' '); return { place, code, once: once === 'once' }; } catch { return null; } };
  const refuse = ({ place, code, once }, syscall, file) => {
    if (once) fs.rmSync(flag, { force: true });
    fs.appendFileSync(log, `${place} ${Date.now()}\n`);
    throw Object.assign(new Error(`${code}: refused, ${syscall} '${file}'`), { code, syscall, path: String(file) });
  };
  // Held by this process: the lock's folder is there and its pid file names it.
  const holdsDrillLock = () => { try { return Number(fs.readFileSync(path.join(training, 'drill.lock.d', 'pid'), 'utf8').split('\n')[0]) === process.pid; } catch { return false; } };
  const inTimer = () => executionAsyncResource()?.constructor?.name === 'Timeout';
  // Whether an open of `what` is in the place asked for.
  const meant = (place, what, forWriting) => (forWriting ? place === `open:${what}` : place === `read:${what}`
    || (place === `ask:${what}` && !inTimer()) || (place === `gate:${what}` && holdsDrillLock()));
  const descriptorFds = new Set();
  // Whether the descriptor open for writing was written.
  let wrote = false;
  // Whether the descriptor was read since the last proof.
  let read = false;
  fs.openSync = function openRefused(file, flags, ...rest) {
    const what = typeof file === 'string' ? inside(file) : null;
    const forWriting = typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0;
    if (what) {
      const now = asked();
      if (now && meant(now.place, what, forWriting)) refuse(now, 'open', file);
    }
    const fd = openSync.call(this, file, flags, ...rest);
    if (what === 'descriptor') { if (forWriting) { descriptorFds.add(fd); wrote = false; } else read = true; }
    return fd;
  };
  fs.closeSync = function closeSeen(fd) { descriptorFds.delete(fd); return closeSync.call(this, fd); };
  // (The service's own stats ask for `bigint`: shared/exact-stat.js.)
  fs.lstatSync = function lstatRefused(file, options) {
    if (options === undefined && inside(file) === 'descriptor') {
      const now = asked();
      const writing = descriptorFds.size > 0;
      const ending = read && !writing;
      read = false;
      if (now?.place === (ending ? 'after:descriptor' : !writing ? null : wrote ? 'proved:descriptor' : 'proof:descriptor')) refuse(now, 'lstat', file);
    }
    return lstatSync.call(this, file, options);
  };
  fs.writeFileSync = function writeRefused(file, ...rest) {
    if (typeof file === 'number' && descriptorFds.has(file)) {
      const now = asked();
      if (now?.place === 'write:descriptor') refuse(now, 'write', 'the descriptor');
      wrote = true;
    }
    return writeFileSync.call(this, file, ...rest);
  };
  const realWrite = process.stderr.write;
  process.stderr.write = function stderrSeen(chunk, ...rest) {
    if (String(chunk).startsWith('STUDY_CHILD_STOPPED ')) { stopped = true; fs.appendFileSync(log, `stopped ${Date.now()}\n`); }
    return realWrite.call(this, chunk, ...rest);
  };
}
