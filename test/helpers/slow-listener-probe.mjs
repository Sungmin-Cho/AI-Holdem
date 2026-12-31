// #525: loaded with --import into a publisher child by test/publish-relay-probe-budget.test.js
// only. It changes what the OS answers that one process about its relay:
// - a listener probe command (lsof, netstat.exe, or its PowerShell fallback) runs through a Node
//   child that first waits HOLDEM_TEST_PROBE_DELAY_MS and then runs the original command with the
//   same arguments, so the probe's own timeout covers the whole wait, exactly as for a slow tool,
//   and the answer itself is the real one;
// - HOLDEM_TEST_PROBE_BREAK ("all", or the number of one probe) makes that probe's commands fail,
//   each at once or after HOLDEM_TEST_PROBE_DELAY_MS;
// - when the HOLDEM_TEST_AFTER_PROBE-th probe (default 1) has its answer, lock.json
//   (HOLDEM_TEST_LOCK_FILE) is overwritten with HOLDEM_TEST_LOCK_TEXT, and/or the start time read
//   for HOLDEM_TEST_RELAY_PID from then on is another one (HOLDEM_TEST_RELAY_IDENTITY=changed) or
//   cannot be read at all (=gone);
// - with HOLDEM_TEST_LOCK_AT=identity, lock.json is overwritten instead while that start time is
//   read, after the probe has answered;
// - the HOLDEM_TEST_HOLD_PROBE-th probe writes "held" to the log and never answers: the test ends the process there (it ends
//   itself after a minute);
// - with HOLDEM_TEST_LOCK_FIFO=1 (POSIX), lock.json becomes a FIFO without a writer instead of being overwritten.
// A probe is one primary command (lsof or netstat.exe) with its fallback. HOLDEM_TEST_PROBE_LOG
// receives "probe <command> <timeoutMs>" per probe command and "post <path>" per request sent —
// never the URL, which carries the session token.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const env = process.env;
const delayMs = Number(env.HOLDEM_TEST_PROBE_DELAY_MS ?? 0);
const breakProbe = env.HOLDEM_TEST_PROBE_BREAK ?? '';
const afterProbe = Number(env.HOLDEM_TEST_AFTER_PROBE ?? 1);
const holdProbe = Number(env.HOLDEM_TEST_HOLD_PROBE ?? 0);
const lockFile = env.HOLDEM_TEST_LOCK_FILE;
const lockText = env.HOLDEM_TEST_LOCK_TEXT;
const relayPid = env.HOLDEM_TEST_RELAY_PID;
const identityFault = env.HOLDEM_TEST_RELAY_IDENTITY;
const lockAtIdentity = env.HOLDEM_TEST_LOCK_AT === 'identity';
const lockFifo = env.HOLDEM_TEST_LOCK_FIFO === '1';
const mkfifo = childProcess.execFileSync;
const writeLock = () => {
  if (lockFile && lockFifo) { fs.rmSync(lockFile, { force: true }); mkfifo('mkfifo', [lockFile]); }
  else if (lockFile && lockText !== undefined) fs.writeFileSync(lockFile, lockText);
};
const log = env.HOLDEM_TEST_PROBE_LOG;
const note = (line) => { if (log) fs.appendFileSync(log, `${line}\n`); };

const PRIMARY = new Set(['lsof', 'netstat.exe']);
const FALLBACK = 'powershell.exe';
const WAIT_THEN_RUN = `const [ms, exe, ...args] = process.argv.slice(1);
setTimeout(() => {
  const done = require('node:child_process').spawnSync(exe, args, { stdio: 'inherit', windowsHide: true });
  process.exit(done.status ?? 1);
}, Number(ms));`;
const WAIT_THEN_FAIL = `setTimeout(() => {
  process.stderr.write('probe broken by the test');
  process.exit(2);
}, Number(process.argv[1]));`;
const commandName = (file) => path.basename(String(file)).toLowerCase();
// Another reading of the same shape: the tens digit of the seconds moves on by one.
const otherTime = (text) => String(text).replace(/(\d\d:\d\d:)(\d)/, (whole, head, tens) => `${head}${(Number(tens) + 1) % 6}`);

let probes = 0;
// The awaited probe has its answer: from now on the relay reads as changed.
let answered = false;

const execFile = childProcess.execFile;
childProcess.execFile = function execFileInjected(file, args, ...rest) {
  const name = commandName(file);
  if (!(PRIMARY.has(name) || name === FALLBACK) || !Array.isArray(args)) return execFile.call(this, file, args, ...rest);
  if (PRIMARY.has(name)) probes += 1;
  const probe = probes;
  const [options, callback] = rest;
  note(`probe ${name} ${options?.timeout}`);
  if (probe === holdProbe) {
    note('held');
    setTimeout(() => process.exit(3), 60_000);
    return undefined;
  }
  const broken = breakProbe === 'all' || Number(breakProbe) === probe;
  const [run, runArgs] = broken ? [process.execPath, ['-e', WAIT_THEN_FAIL, '--', String(delayMs)]]
    : delayMs > 0 ? [process.execPath, ['-e', WAIT_THEN_RUN, '--', String(delayMs), String(file), ...args]]
      : [file, args];
  return execFile.call(this, run, runArgs, options, (...reply) => {
    if (probe === afterProbe && PRIMARY.has(name)) {
      answered = true;
      if (!lockAtIdentity) writeLock();
    }
    callback?.(...reply);
  });
};

// The identity reading: `ps -p <pid> -o lstart=` on POSIX, PowerShell on Windows.
const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = function execFileSyncInjected(file, args, options) {
  const out = execFileSync.call(this, file, args, options);
  if (!(answered && commandName(file) === 'ps' && args?.[1] === relayPid)) return out;
  if (lockAtIdentity) writeLock();
  if (!identityFault) return out;
  if (identityFault === 'gone') throw Object.assign(new Error('no such process'), { status: 1 });
  return otherTime(out);
};
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = function spawnSyncInjected(file, args, options) {
  const result = spawnSync.call(this, file, args, options);
  if (!(answered && commandName(file) === 'powershell.exe'
    && String(args?.at(-1)).includes(`GetProcessById(${relayPid})`))) return result;
  if (lockAtIdentity) writeLock();
  if (!identityFault) return result;
  return identityFault === 'gone' ? { ...result, status: 1, stdout: '' } : { ...result, stdout: otherTime(result.stdout) };
};
syncBuiltinESMExports();

const send = globalThis.fetch;
globalThis.fetch = function fetchNoted(input, init) {
  note(`post ${new URL(String(input)).pathname}`);
  return send(input, init);
};
