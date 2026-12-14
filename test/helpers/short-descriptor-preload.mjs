// #388 (3a′): a preload (`node --import`) for a study service child started by a test. Reads of the file named by
// HOLDEM_TEST_SHORT_DESCRIPTOR through an fd opened while `publish` is on the stack come back one byte per transfer;
// when such an fd is closed, a line `publish-read <transfers> <bytes>` is appended to the file named by
// HOLDEM_TEST_SHORT_LOG. Every other open and read goes through untouched. The child's own code is not changed.
// Paths are compared by their folder's real name.
import fs from 'node:fs';
import path from 'node:path';

const target = process.env.HOLDEM_TEST_SHORT_DESCRIPTOR;
const log = process.env.HOLDEM_TEST_SHORT_LOG;

function canonical(file) {
  try {
    const resolved = path.resolve(String(file));
    return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
  } catch { return null; }
}

// Whether `publish` is one of the frames that called this open (a deep enough stack, whatever the platform's wrappers).
function inPublish() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try { return /\n\s*at (?:async )?publish \(/.test(new Error().stack); } finally { Error.stackTraceLimit = limit; }
}

if (target && log) {
  const wanted = canonical(target);
  const realOpen = fs.openSync, realRead = fs.readSync, realClose = fs.closeSync;
  const tracked = new Map(); // fd -> { transfers, bytes }
  fs.openSync = function openWatched(file, ...rest) {
    const fd = realOpen.call(this, file, ...rest);
    if (typeof file === 'string' && path.basename(file) === path.basename(wanted) && canonical(file) === wanted && inPublish()) {
      tracked.set(fd, { transfers: 0, bytes: 0 });
    }
    return fd;
  };
  fs.readSync = function readShort(fd, buffer, offset, length, position, ...rest) {
    const seen = tracked.get(fd);
    if (!seen || typeof offset !== 'number') return realRead.call(this, fd, buffer, offset, length, position, ...rest);
    seen.transfers += 1;
    const more = realRead.call(this, fd, buffer, offset, Math.min(1, length), position);
    seen.bytes += more;
    return more;
  };
  fs.closeSync = function closeWatched(fd, ...rest) {
    const seen = tracked.get(fd);
    if (seen) {
      tracked.delete(fd);
      if (seen.transfers > 0) { try { fs.appendFileSync(log, `publish-read ${seen.transfers} ${seen.bytes}\n`); } catch { /* the test reads what is there */ } }
    }
    return realClose.call(this, fd, ...rest);
  };
}
