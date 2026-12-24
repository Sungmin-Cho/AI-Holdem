// #509: the browser install step of the UI browser jobs: `agent-browser install --with-deps`, capped per
// attempt and retried once. The slow runs were apt, not the browser: the runner's azure mirror served the
// font packages at about 100 kB/s (6-13 min; Chrome itself downloads in seconds), so the second attempt
// also drops that mirror and apt goes to archive.ubuntu.com. apt resumes the partly fetched packages; the
// partly unpacked browser is removed, since agent-browser takes an existing `chrome` file for an installed one.
// Only this step retries, and a second failure fails the job. Runs on the hosted Ubuntu runner only.
// Every attempt leaves one `browser-install: attempt=...` line, so slow or failed installs can be counted.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const AGENT_BROWSER = 'agent-browser@0.36.0';
export const INSTALL_ARGS = ['--yes', AGENT_BROWSER, 'install', '--with-deps'];
export const ATTEMPTS = [
  { capMs: 3.5 * 60_000, dropAzureMirror: false },
  { capMs: 6 * 60_000, dropAzureMirror: true },
];
export const GRACE_MS = 2_500; // TERM to KILL, and again from KILL to giving up
export const MIRROR_CAP_MS = 5_000;
export const LOCK_WAIT_MS = 10_000;
export const CONFIGURE_CAP_MS = 30_000;
// The longest the step's commands can take (each: its cap, then a stop of at most three graces); removing the
// browser files is not counted (milliseconds). The workflow's timeout-minutes is at or above it, so the step is
// not cut before the helper has written its record.
export const STEP_BUDGET_MS = [...ATTEMPTS.map((attempt) => attempt.capMs), MIRROR_CAP_MS, LOCK_WAIT_MS, CONFIGURE_CAP_MS]
  .reduce((sum, capMs) => sum + capMs + 3 * GRACE_MS, 0);
export const MIRROR_LIST = '/etc/apt/apt-mirrors.txt';
export const BROWSERS_DIR = path.join(os.homedir(), '.agent-browser', 'browsers'); // where agent-browser unpacks Chrome
export const APT_LOCKS = ['/var/lib/dpkg/lock-frontend', '/var/lib/dpkg/lock', '/var/lib/apt/lists/lock', '/var/cache/apt/archives/lock'];
// dpkg and apt hold fcntl locks, which flock(1) does not see. Exits 0 once every lock can be taken, 1 when one
// is still held after argv[1] seconds.
export const LOCK_PROBE = `import fcntl, sys, time
deadline = time.monotonic() + float(sys.argv[1])
while True:
    try:
        for p in sys.argv[2:]:
            with open(p, "a") as f:
                fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(0)
    except (BlockingIOError, PermissionError):
        if time.monotonic() >= deadline:
            sys.exit(1)
        time.sleep(min(0.5, float(sys.argv[1]) / 10))
`;

/** The mirror list without the azure mirror, or null when there is nothing to drop or nothing would remain. */
export function withoutAzureMirror(text) {
  const lines = text.split('\n');
  const kept = lines.filter((line) => !line.includes('azure.archive.ubuntu.com'));
  const usable = kept.some((line) => /^https?:\/\//.test(line.trim()));
  return kept.length < lines.length && usable ? kept.join('\n') : null;
}

const entriesOf = (dir) => {
  try { return fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

/** Rows of `ps -e -o pid=,ppid=,pgid=,stat=`. */
export function processRows(table) {
  return table.split('\n').map((line) => line.trim().split(/\s+/)).filter((cells) => Number(cells[0]) > 0)
    .map(([pid, ppid, pgid, stat = '']) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat }));
}

/** The live processes of a command: its process group, its descendants and any of them seen before. */
export function membersOf(leader, rows, seen = new Set()) {
  const found = new Set([leader, ...seen, ...rows.filter((row) => row.pgid === leader).map((row) => row.pid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) if (found.has(row.ppid) && !found.has(row.pid)) { found.add(row.pid); grew = true; }
  }
  return rows.filter((row) => found.has(row.pid) && !row.stat.startsWith('Z'));
}

// apt-get runs as root below a sudo, so the runner user cannot signal it: the runner signals with sudo.
function sudoSignal(name, targets, timeout) {
  try {
    execFileSync('sudo', ['kill', `-${name}`, '--', ...targets.map(String)], { stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
  } catch { /* some already gone */ }
}

const readProcessTable = (timeout) => execFileSync('ps', ['-e', '-o', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

// TERM, then KILL, to the whole process group and to any descendant that left it. Returns what is still alive.
// ps and kill get a quarter grace each, so the whole stop ends within three graces whatever they take.
async function stopGroup(leader, { graceMs, signal, table }) {
  const seen = new Set();
  let left = [{ pid: leader, pgid: leader }];
  const look = () => {
    try {
      left = membersOf(leader, processRows(table(graceMs / 4)), seen);
      for (const row of left) seen.add(row.pid);
    } catch { /* the process table was not read: what was last seen counts as still running */ }
  };
  const started = Date.now();
  look();
  for (const [name, until] of [['TERM', started + graceMs], ['KILL', started + 2 * graceMs]]) {
    if (!left.length) break;
    const strays = left.filter((row) => row.pgid !== leader).map((row) => row.pid);
    signal(name, [...(strays.length < left.length ? [-leader] : []), ...strays], graceMs / 4);
    do {
      await sleep(graceMs / 10);
      look();
    } while (left.length && Date.now() < until);
  }
  return left.map((row) => row.pid);
}

/** Runs a command in its own process group for at most capMs; over it, or when it ends badly, the group is stopped. */
export function runCapped(command, args, { capMs, graceMs, stdio = 'inherit', input, signal = sudoSignal, table = readProcessTable }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: input === undefined ? stdio : ['pipe', 'ignore', 'inherit'], detached: true });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // a command that ends without reading: its code is the result
      child.stdin.end(input);
    }
    let stopping = null;
    let settled = false;
    const settle = async (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const timedOut = stopping !== null;
      if (!timedOut) {
        if (code === 0) return resolve({ code, timedOut, left: [] });
        // A launcher can be killed or crash while what it started is still writing: none of that may run on
        // into the next attempt.
        stopping = stopGroup(child.pid, { graceMs, signal, table });
      }
      const left = await stopping;
      child.unref(); // a process that outlived KILL must not keep the helper, and its record, waiting
      return resolve({ code: timedOut ? null : code, timedOut, left });
    };
    const timer = setTimeout(() => {
      stopping = stopGroup(child.pid, { graceMs, signal, table });
      stopping.then(() => settle(null));
    }, capMs);
    child.once('error', () => settle(127));
    child.once('exit', (code) => settle(code));
  });
}

// Before the second attempt: none of the first one's browser files, the other mirror, free apt locks and no half
// configured package. Returns why the attempt must not start, or null: it would run into what the first left.
async function recover(attempt, { run, readFile, log, ms, browsersDir, before, remove }) {
  try {
    for (const name of entriesOf(browsersDir).filter((entry) => !before.has(entry))) {
      remove(path.join(browsersDir, name));
      log(`browser-install: removed ${name}, left by the attempt before`);
    }
  } catch (error) {
    log(`browser-install: ${browsersDir} not cleared (${error.code ?? error.message})`);
    return 'the browser files of the attempt before it are still there';
  }
  if (attempt.dropAzureMirror) {
    let text = null;
    try { text = readFile(MIRROR_LIST); } catch (error) { log(`browser-install: mirror: unchanged, ${MIRROR_LIST} not read (${error.code ?? error.message})`); }
    const next = text === null ? null : withoutAzureMirror(text);
    if (next !== null) {
      const written = await run('sudo', ['tee', MIRROR_LIST], { capMs: ms(MIRROR_CAP_MS), graceMs: ms(GRACE_MS), input: next });
      const mirrors = next.split('\n').filter(Boolean).map((line) => line.split(/\s+/)[0]).join(' ');
      log(written.code === 0
        ? `browser-install: mirror: removed azure.archive.ubuntu.com from ${MIRROR_LIST}; apt now uses ${mirrors}`
        : `browser-install: mirror: writing ${MIRROR_LIST} failed (${written.code ?? 'cap'})`);
    } else if (text !== null) {
      log(`browser-install: mirror: unchanged, no other mirror in ${MIRROR_LIST} to fall back to`);
    }
  }
  // The probe itself waits for the locks, for half the cap: a python that starts slowly still reports.
  const probe = await run('sudo', ['python3', '-I', '-c', LOCK_PROBE, String(ms(LOCK_WAIT_MS) / 2_000), ...APT_LOCKS],
    { capMs: ms(LOCK_WAIT_MS), graceMs: ms(GRACE_MS) });
  log(`browser-install: apt locks ${probe.code === 0 ? 'free' : 'still held'}`);
  if (probe.code !== 0) return 'the apt locks are not free';
  const configured = await run('sudo', ['dpkg', '--configure', '-a'], { capMs: ms(CONFIGURE_CAP_MS), graceMs: ms(GRACE_MS) });
  log(`browser-install: dpkg --configure -a ${configured.timedOut ? 'ran over its cap' : `exited with ${configured.code}`}`);
  return configured.code === 0 ? null : 'dpkg --configure -a did not succeed';
}

/**
 * Resolves with the number of the attempt that succeeded; rejects when none did, or when the second one
 * could not be started cleanly.
 * `scale` multiplies every time limit (the tests shorten them; the workflow never sets it).
 */
export async function installBrowser({
  run = runCapped, readFile = (file) => fs.readFileSync(file, 'utf8'), log = console.log, now = Date.now, scale = 1,
  browsersDir = BROWSERS_DIR, remove = (target) => fs.rmSync(target, { recursive: true, force: true }),
} = {}) {
  const ms = (value) => value * scale;
  const before = new Set(entriesOf(browsersDir));
  let blocked = null;
  for (const [index, attempt] of ATTEMPTS.entries()) {
    if (index > 0) {
      blocked ??= await recover(attempt, { run, readFile, log, ms, browsersDir, before, remove });
      if (blocked) {
        log(`browser-install: attempt=${index + 1}/${ATTEMPTS.length} result=skipped reason=${blocked}`);
        throw new Error(`browser install failed: attempt ${index + 1} was not started, ${blocked}`);
      }
    }
    const started = now();
    const result = await run('npx', INSTALL_ARGS, { capMs: ms(attempt.capMs), graceMs: ms(GRACE_MS) });
    const outcome = result.timedOut ? 'cap' : result.code === 0 ? 'success' : 'error';
    log(`browser-install: attempt=${index + 1}/${ATTEMPTS.length} result=${outcome} code=${result.code ?? '-'} seconds=${((now() - started) / 1000).toFixed(1)}`);
    if (result.left?.length) {
      log(`browser-install: still running after the stop: ${result.left.join(' ')}`);
      blocked = 'processes of the attempt before it still run';
    }
    if (outcome === 'success') return index + 1;
    log(`::warning title=Browser install::attempt ${index + 1} of ${ATTEMPTS.length} ended with ${outcome === 'cap' ? `its ${attempt.capMs / 60_000} min cap` : 'an error'}`);
  }
  throw new Error(`browser install failed after ${ATTEMPTS.length} attempts`);
}

// `node --test` runs every .mjs under test/ as a test file: there the helper must install nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && !process.env.NODE_TEST_CONTEXT) {
  installBrowser().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
