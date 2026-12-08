// #384: a preload (`node --import`) for a study service child started by a test. While the file named by
// HOLDEM_TEST_REFUSE_FLAG exists, this process's opens (`fs.openSync`) of the file named by HOLDEM_TEST_REFUSE_RECORD
// throw an error with the code in HOLDEM_TEST_REFUSE_CODE — the way a Windows sharing violation (EBUSY) or pending
// deletion (EPERM) refuses them; `none` throws one with no code at all — and each refusal appends a line to the file
// named by HOLDEM_TEST_REFUSE_LOG: the code and this process's `Date.now()` at the refusal; an open of that file it lets
// through appends `read` and the clock then. When the process writes its STUDY_CHILD_STOPPED line it appends `stopped`
// and its clock then, and when it exits, `exit` and its clock then. The child's own code is not changed: it reads
// through the shared `fs` and writes through `process.stderr` as it always does. Paths are compared by their folder's
// real name.
import fs from 'node:fs';
import path from 'node:path';

const record = process.env.HOLDEM_TEST_REFUSE_RECORD;
const flag = process.env.HOLDEM_TEST_REFUSE_FLAG;
const code = process.env.HOLDEM_TEST_REFUSE_CODE;
const log = process.env.HOLDEM_TEST_REFUSE_LOG;

function canonical(file) {
  try {
    const resolved = path.resolve(String(file));
    return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
  } catch { return null; }
}

if (record && flag && code && log) {
  const target = canonical(record);
  const realOpen = fs.openSync;
  fs.openSync = function openRefused(file, ...rest) {
    if (typeof file === 'string' && path.basename(file) === path.basename(target) && canonical(file) === target && fs.existsSync(flag)) {
      fs.appendFileSync(log, `${code} ${Date.now()}\n`);
      if (code === 'none') throw new Error(`refused, open '${file}'`);
      throw Object.assign(new Error(`${code}: refused, open '${file}'`), { code, syscall: 'open', path: file });
    }
    const fd = realOpen.call(this, file, ...rest);
    if (typeof file === 'string' && path.basename(file) === path.basename(target) && canonical(file) === target) {
      try { fs.appendFileSync(log, `read ${Date.now()}\n`); } catch { /* the test reads what is there */ }
    }
    return fd;
  };
  const realWrite = process.stderr.write;
  process.stderr.write = function stderrSeen(chunk, ...rest) {
    if (String(chunk).startsWith('STUDY_CHILD_STOPPED ')) { try { fs.appendFileSync(log, `stopped ${Date.now()}\n`); } catch { /* the test reads what is there */ } }
    return realWrite.call(this, chunk, ...rest);
  };
  process.on('exit', () => { try { fs.appendFileSync(log, `exit ${Date.now()}\n`); } catch { /* the test reads what is there */ } });
}
