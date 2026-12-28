// #384: a preload (`node --import`) for a study service child started by a test. While the file named by
// HOLDEM_TEST_REFUSE_FLAG exists, this process's opens (`fs.openSync`) of the file named by HOLDEM_TEST_REFUSE_RECORD
// throw an error with the code in HOLDEM_TEST_REFUSE_CODE — the way a Windows sharing violation (EBUSY) or pending
// deletion (EPERM) refuses them; `none` throws one with no code at all — and each refusal appends a line to the file
// named by HOLDEM_TEST_REFUSE_LOG: the code and this process's `Date.now()` at the refusal; an open of that file it lets
// through appends `read` and the clock then. When the process writes its STUDY_CHILD_STOPPED line it appends `stopped`
// and its clock then, and when it exits, `exit` and its clock then. Each line ends with the async id of the callback it
// was written in (`executionAsyncId()`): a timer's own, so two lines written in one checkpoint carry the same id. A
// timer's callback that wrote a `read` or refusal line appends `done`, its clock and that id once it has returned (an
// async hook's `after`): the checkpoint has judged what it read. With
// HOLDEM_TEST_REFUSE_SCOPE=checkpoint only opens made in a timer's callback (a checkpoint; the look for requests that waited
// is one too, #586, but none waits unless the service's own files are refused) are refused; one made while a request is
// handled goes through. The child's own code is not changed: it reads through the shared `fs` and writes
// through `process.stderr` as it always does. Paths are compared by their folder's real name.
import fs from 'node:fs';
import path from 'node:path';
import { createHook, executionAsyncId, executionAsyncResource } from 'node:async_hooks';

const record = process.env.HOLDEM_TEST_REFUSE_RECORD;
const flag = process.env.HOLDEM_TEST_REFUSE_FLAG;
const code = process.env.HOLDEM_TEST_REFUSE_CODE;
const log = process.env.HOLDEM_TEST_REFUSE_LOG;
const inCheckpointOnly = process.env.HOLDEM_TEST_REFUSE_SCOPE === 'checkpoint';
const inTimer = () => executionAsyncResource()?.constructor?.name === 'Timeout';

function canonical(file) {
  try {
    const resolved = path.resolve(String(file));
    return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
  } catch { return null; }
}

if (record && flag && code && log) {
  const target = canonical(record);
  const realOpen = fs.openSync;
  // The timer callbacks that wrote a line, told when they return.
  const marked = new Set();
  const mark = () => { if (inTimer()) marked.add(executionAsyncId()); };
  createHook({ after(asyncId) {
    if (!marked.delete(asyncId)) return;
    try { fs.appendFileSync(log, `done ${Date.now()} ${asyncId}\n`); } catch { /* the test reads what is there */ }
  } }).enable();
  fs.openSync = function openRefused(file, ...rest) {
    if (typeof file === 'string' && path.basename(file) === path.basename(target) && canonical(file) === target && fs.existsSync(flag)
      && (!inCheckpointOnly || inTimer())) {
      fs.appendFileSync(log, `${code} ${Date.now()} ${executionAsyncId()}\n`);
      mark();
      if (code === 'none') throw new Error(`refused, open '${file}'`);
      throw Object.assign(new Error(`${code}: refused, open '${file}'`), { code, syscall: 'open', path: file });
    }
    const fd = realOpen.call(this, file, ...rest);
    if (typeof file === 'string' && path.basename(file) === path.basename(target) && canonical(file) === target) {
      try { fs.appendFileSync(log, `read ${Date.now()} ${executionAsyncId()}\n`); } catch { /* the test reads what is there */ }
      mark();
    }
    return fd;
  };
  const realWrite = process.stderr.write;
  process.stderr.write = function stderrSeen(chunk, ...rest) {
    if (String(chunk).startsWith('STUDY_CHILD_STOPPED ')) { try { fs.appendFileSync(log, `stopped ${Date.now()} ${executionAsyncId()}\n`); } catch { /* the test reads what is there */ } }
    return realWrite.call(this, chunk, ...rest);
  };
  process.on('exit', () => { try { fs.appendFileSync(log, `exit ${Date.now()}\n`); } catch { /* the test reads what is there */ } });
}
