// #509: the retry policy of the UI jobs' browser install step. Every command here is a fake: nothing is
// installed, no system file is written, no network is used, and only this test's own processes are
// signalled. Time limits are the helper's own, shortened by its `scale`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_BROWSER, APT_LOCKS, ATTEMPTS, BROWSERS_DIR, CONFIGURE_CAP_MS, GRACE_MS, INSTALL_ARGS, LOCK_PROBE, LOCK_WAIT_MS,
  MIRROR_CAP_MS, MIRROR_LIST, STEP_BUDGET_MS, installBrowser, membersOf, processRows, runCapped, withoutAzureMirror,
} from './helpers/ci-browser-install.mjs';

const MIRRORS = [
  'http://azure.archive.ubuntu.com/ubuntu/    priority:1',
  'https://archive.ubuntu.com/ubuntu/    priority:2',
  'https://security.ubuntu.com/ubuntu/    priority:3',
  '',
].join('\n');
const SCALE = 1 / 1000;
const OK = { code: 0, timedOut: false };
const FAILED = { code: 1, timedOut: false };
const CUT = { code: null, timedOut: true };
const POSIX = { skip: process.platform === 'win32' && 'the helper runs on Linux runners' };
const installs = (calls) => calls.filter((call) => call.command === 'npx');
const NO_BROWSERS = path.join(os.tmpdir(), `browser-install-none-${randomUUID()}`); // never made: the fakes unpack nothing

// Fake commands: `results` answers the installs in order, `probe` the lock probe, `others` the rest.
function harness(results, { probe = OK, others = OK } = {}) {
  const calls = [];
  const logs = [];
  let clock = 0;
  return {
    calls,
    logs,
    deps: {
      scale: SCALE,
      browsersDir: NO_BROWSERS,
      run: async (command, args, options) => {
        calls.push({ command, args, options });
        if (command === 'npx') { clock += 1_500; return results[installs(calls).length - 1]; }
        if (args[0] === 'python3') return probe;
        return others;
      },
      readFile: (file) => { assert.equal(file, MIRROR_LIST); return MIRRORS; },
      log: (line) => logs.push(line),
      now: () => clock,
    },
  };
}

test('the install command is the pinned agent-browser with its system packages', () => {
  assert.equal(AGENT_BROWSER, 'agent-browser@0.36.0');
  assert.deepEqual(INSTALL_ARGS, ['--yes', AGENT_BROWSER, 'install', '--with-deps']);
});

test('the step is retried once, with 3.5 and 6 minute caps, and only the second attempt leaves the azure mirror', () => {
  assert.deepEqual(ATTEMPTS, [{ capMs: 210_000, dropAzureMirror: false }, { capMs: 360_000, dropAzureMirror: true }]);
});

test('the step budget holds both attempts, their stops and the recovery, inside 11 minutes', () => {
  assert.equal(STEP_BUDGET_MS, 210_000 + 360_000 + MIRROR_CAP_MS + LOCK_WAIT_MS + CONFIGURE_CAP_MS + 5 * 3 * GRACE_MS);
  assert.ok(STEP_BUDGET_MS <= 11 * 60_000, `${STEP_BUDGET_MS}`);
});

test('the limits of the commands around the installs and the files they touch are fixed', () => {
  assert.deepEqual([GRACE_MS, MIRROR_CAP_MS, LOCK_WAIT_MS, CONFIGURE_CAP_MS], [2_500, 5_000, 10_000, 30_000]);
  assert.equal(MIRROR_LIST, '/etc/apt/apt-mirrors.txt');
  assert.deepEqual(APT_LOCKS, ['/var/lib/dpkg/lock-frontend', '/var/lib/dpkg/lock', '/var/lib/apt/lists/lock', '/var/cache/apt/archives/lock']);
});

test('a first attempt that succeeds runs nothing else and leaves one record', async () => {
  const { calls, deps, logs } = harness([OK]);
  assert.equal(await installBrowser(deps), 1);
  assert.deepEqual(calls.map((call) => call.command), ['npx']);
  assert.deepEqual(calls[0].args, INSTALL_ARGS);
  assert.equal(calls[0].options.capMs, ATTEMPTS[0].capMs * SCALE);
  assert.deepEqual(logs, ['browser-install: attempt=1/2 result=success code=0 seconds=1.5']);
});

for (const [label, first, record] of [['fails', FAILED, 'result=error code=1'], ['runs over its cap', CUT, 'result=cap code=-']]) {
  test(`a first attempt that ${label} is retried once, after the mirror, lock and dpkg recovery`, async () => {
    const { calls, deps, logs } = harness([first, OK]);
    assert.equal(await installBrowser(deps), 2);
    assert.equal(installs(calls).length, 2);
    const limits = (capMs) => ({ capMs: capMs * SCALE, graceMs: GRACE_MS * SCALE });
    assert.deepEqual(calls.map((call) => [call.command, call.args, call.options]), [
      ['npx', INSTALL_ARGS, limits(210_000)],
      ['sudo', ['tee', MIRROR_LIST], { ...limits(MIRROR_CAP_MS), input: withoutAzureMirror(MIRRORS) }],
      ['sudo', ['python3', '-I', '-c', LOCK_PROBE, String((LOCK_WAIT_MS * SCALE) / 2_000), ...APT_LOCKS], limits(LOCK_WAIT_MS)],
      ['sudo', ['dpkg', '--configure', '-a'], limits(CONFIGURE_CAP_MS)],
      ['npx', INSTALL_ARGS, limits(360_000)],
    ]);
    assert.deepEqual(logs.filter((line) => line.startsWith('browser-install:')), [
      `browser-install: attempt=1/2 ${record} seconds=1.5`,
      `browser-install: mirror: removed azure.archive.ubuntu.com from ${MIRROR_LIST}; apt now uses https://archive.ubuntu.com/ubuntu/ https://security.ubuntu.com/ubuntu/`,
      'browser-install: apt locks free',
      'browser-install: dpkg --configure -a exited with 0',
      'browser-install: attempt=2/2 result=success code=0 seconds=1.5',
    ]);
    assert.ok(logs.some((line) => line.startsWith('::warning')), 'a retry is annotated');
  });
}

test('two failed attempts fail the step, whatever the failure was', async () => {
  for (const pair of [[FAILED, FAILED], [CUT, CUT], [FAILED, CUT], [{ code: null, timedOut: false }, FAILED]]) {
    const { calls, deps, logs } = harness(pair);
    await assert.rejects(installBrowser(deps), /failed after 2 attempts/);
    assert.equal(installs(calls).length, 2, 'never a third attempt');
    assert.equal(logs.filter((line) => line.startsWith('browser-install: attempt=')).length, 2);
  }
});

// A second attempt that would run into the first one's leftovers is not started: the step fails instead.
for (const [label, options, first, reason] of [
  ['the apt locks stay held', { probe: FAILED }, FAILED, 'the apt locks are not free'],
  ['the lock probe runs over its cap', { probe: CUT }, FAILED, 'the apt locks are not free'],
  ['dpkg cannot be configured', { others: { code: 100, timedOut: false } }, FAILED, 'dpkg --configure -a did not succeed'],
  ['dpkg runs over its cap', { others: CUT }, FAILED, 'dpkg --configure -a did not succeed'],
  ['a process of the first attempt survives its stop', {}, { ...CUT, left: [4242] }, 'processes of the attempt before it still run'],
]) {
  test(`there is no second attempt while ${label}`, async () => {
    const { calls, deps, logs } = harness([first, OK], options);
    await assert.rejects(installBrowser(deps), new RegExp(`attempt 2 was not started, ${reason}`));
    assert.equal(installs(calls).length, 1);
    assert.ok(logs.includes(`browser-install: attempt=2/2 result=skipped reason=${reason}`), logs.join('\n'));
    assert.equal(logs.filter((line) => line.startsWith('browser-install: attempt=1/2 ')).length, 1);
  });
}

// agent-browser writes Chrome into its cache file by file and calls an existing `chrome` file installed, so an
// attempt cut while unpacking must not leave that file for the next one.
function browsersWith(t, ...names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of names) fs.mkdirSync(path.join(dir, name));
  return dir;
}

test('the browser files of the first attempt are removed before the second, and only those', async (t) => {
  const dir = browsersWith(t, 'chrome-before');
  const { deps, logs } = harness([CUT, OK]);
  const run = deps.run;
  const seen = [];
  deps.run = async (command, args, options) => {
    if (command === 'npx') {
      seen.push(fs.readdirSync(dir).sort());
      fs.mkdirSync(path.join(dir, 'chrome-new'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'chrome-new', 'chrome'), 'half');
    }
    return run(command, args, options);
  };
  assert.equal(await installBrowser({ ...deps, browsersDir: dir }), 2);
  assert.deepEqual(seen, [['chrome-before'], ['chrome-before']]);
  assert.ok(logs.includes('browser-install: removed chrome-new, left by the attempt before'), logs.join('\n'));
});

test('there is no second attempt while the browser files of the first cannot be removed', async (t) => {
  const dir = browsersWith(t);
  const { calls, deps, logs } = harness([FAILED, OK]);
  const run = deps.run;
  deps.run = async (command, args, options) => {
    if (command === 'npx') fs.mkdirSync(path.join(dir, 'chrome-new'), { recursive: true });
    return run(command, args, options);
  };
  const remove = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  await assert.rejects(installBrowser({ ...deps, browsersDir: dir, remove }), /attempt 2 was not started, the browser files/);
  assert.equal(installs(calls).length, 1);
  assert.ok(logs.includes(`browser-install: ${dir} not cleared (EBUSY)`), logs.join('\n'));
});

// The probe as the runner runs it, against lock files of this test held by another process.
const FCNTL = { skip: process.platform === 'win32' && 'fcntl' };
async function holdLock(t, file, kind) {
  const code = `import fcntl, sys\nf = open(sys.argv[1], "a+")\nfcntl.lockf(f, fcntl.${kind})\nprint("held", flush=True)\nsys.stdin.read()`;
  const holder = spawn('python3', ['-I', '-c', code, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    holder.stdout.once('data', resolve);
    holder.once('error', reject);
    holder.once('exit', (code) => reject(new Error(`the lock holder ended with ${code}`))); // no effect once it holds
  });
  return () => new Promise((resolve) => { holder.once('exit', resolve); holder.stdin.end(); });
}
const lockDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

for (const kind of ['LOCK_EX', 'LOCK_SH']) {
  test(`the lock probe tells a free fcntl lock from one held with ${kind}, at any position`, FCNTL, async (t) => {
    const dir = lockDir(t);
    const lock = path.join(dir, 'lock');
    const release = await holdLock(t, lock, kind);
    const probe = (...files) => spawnSync('python3', ['-I', '-c', LOCK_PROBE, String((LOCK_WAIT_MS * SCALE * 100) / 2_000), ...files], { timeout: LOCK_WAIT_MS * 3 });
    assert.equal(probe(path.join(dir, 'other'), lock).status, 1);
    assert.equal(probe(lock, path.join(dir, 'other')).status, 1);
    await release();
    assert.equal(probe(path.join(dir, 'other'), lock).status, 0);
  });
}

test('the lock probe waits for a lock that is about to be released', FCNTL, async (t) => {
  const lock = path.join(lockDir(t), 'lock');
  const release = await holdLock(t, lock, 'LOCK_EX');
  const probe = spawn('python3', ['-I', '-c', LOCK_PROBE, String((LOCK_WAIT_MS * 2) / 1_000), lock], { stdio: 'ignore' });
  const status = new Promise((resolve) => { probe.once('exit', resolve); });
  await new Promise((resolve) => { setTimeout(resolve, LOCK_WAIT_MS / 10); });
  await release();
  assert.equal(await status, 0);
});

test('a mirror edit that fails is reported and does not stop the second attempt', async () => {
  const { calls, deps, logs } = harness([FAILED, FAILED]);
  const run = deps.run;
  deps.run = async (command, args, options) => {
    const result = await run(command, args, options);
    return args[0] === 'tee' ? { code: 100, timedOut: false } : result;
  };
  await assert.rejects(installBrowser(deps), /failed after 2 attempts/);
  assert.equal(installs(calls).length, 2);
  assert.ok(logs.includes(`browser-install: mirror: writing ${MIRROR_LIST} failed (100)`));
});

test('an unreadable mirror list skips the mirror edit only', async () => {
  const { calls, deps, logs } = harness([FAILED, OK]);
  deps.readFile = () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); };
  assert.equal(await installBrowser(deps), 2);
  assert.deepEqual(calls.filter((call) => call.command === 'sudo').map((call) => call.args[0]), ['python3', 'dpkg']);
  assert.ok(logs.includes(`browser-install: mirror: unchanged, ${MIRROR_LIST} not read (ENOENT)`));
});

test('a mirror list with nothing to drop is left alone and reported', async () => {
  const { calls, deps, logs } = harness([FAILED, OK]);
  deps.readFile = () => 'https://archive.ubuntu.com/ubuntu/\n';
  assert.equal(await installBrowser(deps), 2);
  assert.ok(!calls.some((call) => call.args[0] === 'tee'));
  assert.ok(logs.includes(`browser-install: mirror: unchanged, no other mirror in ${MIRROR_LIST} to fall back to`));
});

test('a browser cache that cannot be listed fails the step before anything is installed', POSIX, async () => {
  const { calls, deps } = harness([OK]);
  await assert.rejects(installBrowser({ ...deps, browsersDir: path.resolve('package.json') }), { code: 'ENOTDIR' });
  assert.deepEqual(calls, []);
});

// Only a cache that is not there is empty. One that may not be read could hold the first attempt's half browser.
test('a browser cache that may not be read is not taken for an empty one', async (t) => {
  const dir = browsersWith(t);
  const real = fs.readdirSync;
  let denied = true;
  t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    if (denied && target === dir) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return real(target, ...rest);
  });
  const first = harness([OK]);
  await assert.rejects(installBrowser({ ...first.deps, browsersDir: dir }), { code: 'EACCES' });
  assert.deepEqual(first.calls, []);

  denied = false;
  const retry = harness([FAILED, OK]);
  const run = retry.deps.run;
  retry.deps.run = async (command, args, options) => {
    if (command === 'npx') denied = true;
    return run(command, args, options);
  };
  await assert.rejects(installBrowser({ ...retry.deps, browsersDir: dir }), /attempt 2 was not started, the browser files/);
  assert.equal(installs(retry.calls).length, 1);
  assert.ok(retry.logs.includes(`browser-install: ${dir} not cleared (EACCES)`), retry.logs.join('\n'));
});

test('the azure mirror is dropped only while another mirror remains', () => {
  assert.equal(withoutAzureMirror(MIRRORS), 'https://archive.ubuntu.com/ubuntu/    priority:2\nhttps://security.ubuntu.com/ubuntu/    priority:3\n');
  assert.equal(withoutAzureMirror('http://azure.archive.ubuntu.com/ubuntu/    priority:1\n'), null);
  assert.equal(withoutAzureMirror('# comment\nhttp://azure.archive.ubuntu.com/ubuntu/\n'), null);
  assert.equal(withoutAzureMirror('https://archive.ubuntu.com/ubuntu/\n'), null, 'nothing to drop, nothing to write');
});

test('a command\'s processes are its group and its descendants, without zombies', () => {
  const rows = processRows([
    '  10     1    10 S', // the leader
    '  11    10    10 S',
    '  12     1    10 S', // re-parented, still in the group
    '  13    11    13 S', // left the group, still a descendant
    '  14    13    13 Z',
    '  20     1    20 S',
  ].join('\n'));
  assert.deepEqual(membersOf(10, rows).map((row) => row.pid), [10, 11, 12, 13]);
  assert.deepEqual(membersOf(20, rows).map((row) => row.pid), [20]);
  assert.deepEqual(membersOf(10, rows, new Set([20])).map((row) => row.pid), [10, 11, 12, 13, 20], 'a process seen before stays');
});

// The helper's real runner against fake commands. Only the signal is replaced: the runner uses sudo.
const ownSignal = (name, targets) => { for (const target of targets) { try { process.kill(target, `SIG${name}`); } catch { /* gone */ } } };
// A killed process whose parent has not collected it yet still answers signal 0: it no longer runs.
const running = (pid) => {
  const row = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return row.status === 0 && !row.stdout.trim().startsWith('Z');
};

// The two tests below run on Windows too, where the helper is never used and `ps` takes no -o: their failing
// commands leave nothing behind, so they are given an empty process table.
const noProcesses = () => '';

test('a command that ends inside its cap reports its own code', async () => {
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore', table: noProcesses };
  assert.deepEqual(await runCapped(process.execPath, ['-e', 'process.exit(3)'], limits), { code: 3, timedOut: false, left: [] });
});

test('a command that cannot start is a failure, not a hang', async () => {
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore', table: noProcesses };
  const result = await runCapped('holdem-no-such-command', [], limits);
  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
});

test('a command ended by a signal inside its cap is not a success', POSIX, async () => {
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore' };
  const result = await runCapped(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"], limits);
  assert.deepEqual(result, { code: null, timedOut: false, left: [] });
  const { deps } = harness([result, result]);
  await assert.rejects(installBrowser(deps), /failed after 2 attempts/);
});

// A launcher that ends badly while what it started is still writing: the retry must not run beside it.
function leftBehind(t, end) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-left-'));
  const file = path.join(dir, 'pid');
  const pid = () => Number(fs.readFileSync(file, 'utf8'));
  t.after(() => {
    if (fs.existsSync(file)) ownSignal('KILL', [pid()].filter(running));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { pid, args: ['-c', `sleep 30 & echo $! > '${file}'; ${end}`] };
}

for (const [how, end, code] of [['exits with an error', 'exit 1', 1], ['is killed', 'kill -KILL $$', null]]) {
  test(`what a command that ${how} left running is stopped before its result is reported`, POSIX, async (t) => {
    const { pid, args } = leftBehind(t, end);
    const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore', signal: ownSignal };
    assert.deepEqual(await runCapped('sh', args, limits), { code, timedOut: false, left: [] });
    assert.equal(running(pid()), false);
  });
}

test('what outlives that stop is reported, so no second attempt starts beside it', POSIX, async (t) => {
  const { pid, args } = leftBehind(t, 'exit 1');
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS * SCALE * 400, stdio: 'ignore', signal: () => {} };
  assert.deepEqual(await runCapped('sh', args, limits), { code: 1, timedOut: false, left: [pid()] });
});

test('a command that succeeds is not searched for leftovers', async () => {
  let looked = 0;
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore', table: () => { looked += 1; return ''; } };
  assert.deepEqual(await runCapped(process.execPath, ['-e', ''], limits), { code: 0, timedOut: false, left: [] });
  assert.equal(looked, 0);
});

test('a command over its cap has not succeeded, even if it then exits with 0', POSIX, async () => {
  const limits = { capMs: ATTEMPTS[0].capMs * SCALE * 5, graceMs: GRACE_MS, stdio: 'ignore', signal: ownSignal };
  const result = await runCapped('sh', ['-c', "trap 'exit 0' TERM; sleep 30 & wait"], limits);
  assert.deepEqual(result, { code: null, timedOut: true, left: [] });
});

test('input reaches the command whole, and a command that ends without reading it is judged by its code', POSIX, async (t) => {
  const file = path.join(lockDir(t), 'input');
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS };
  const input = 'line\n'.repeat(200_000);
  assert.equal((await runCapped('sh', ['-c', `cat > '${file}'`], { ...limits, input })).code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), input);
  assert.equal((await runCapped('sh', ['-c', 'exit 4'], { ...limits, input })).code, 4);
});

// C: the stop itself. The command dies of TERM; a descendant of it in a process group of its own ignores TERM.
// Once the command is gone only what was seen before still names that descendant.
test('a stop sends TERM at the cap to the group and to a descendant that left it, and KILL one grace later', POSIX, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-stop-'));
  const file = path.join(dir, 'pids');
  const script = `
    const { spawn } = require('node:child_process');
    const stray = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready'); process.disconnect()"],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    stray.on('message', () => require('node:fs').writeFileSync(process.argv[1], process.pid + ' ' + stray.pid));
    stray.unref();
    setInterval(() => {}, 1000);
  `;
  const pids = () => fs.readFileSync(file, 'utf8').split(' ').map(Number);
  t.after(() => {
    if (fs.existsSync(file)) ownSignal('KILL', pids().filter(running));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (done, ms, ...rest) => { delays.push(ms); return realSetTimeout(done, ms, ...rest); });
  const signals = [];
  const tableTimeouts = [];
  const limits = {
    capMs: ATTEMPTS[0].capMs * SCALE * 20, graceMs: GRACE_MS * SCALE * 400, stdio: 'ignore',
    signal: (name, targets, timeout) => { signals.push({ name, targets, timeout, at: Date.now() }); ownSignal(name, targets); },
    table: (timeout) => { tableTimeouts.push(timeout); return execFileSync('ps', ['-e', '-o', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' }); },
  };
  const result = await runCapped(process.execPath, ['-e', script, file], limits);
  const [leader, stray] = pids();
  assert.deepEqual(result, { code: null, timedOut: true, left: [] });
  assert.deepEqual(signals.map((sent) => [sent.name, sent.targets, sent.timeout]), [
    ['TERM', [-leader, stray], limits.graceMs / 4],
    ['KILL', [stray], limits.graceMs / 4],
  ]);
  const between = signals[1].at - signals[0].at;
  assert.ok(between > 0.9 * limits.graceMs && between < 2 * limits.graceMs, `${between}`);
  assert.deepEqual([...new Set(tableTimeouts)], [limits.graceMs / 4]);
  assert.equal(delays[0], limits.capMs, 'the cap is the cap that was given');
  assert.deepEqual([...new Set(delays.slice(1))], [limits.graceMs / 10]);
});

test('a first attempt over its cap is gone, orphans included, when the second attempt starts', POSIX, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-'));
  const pidFile = path.join(dir, 'pids');
  const fake = path.join(dir, 'fake-install.cjs');
  // Attempt 1 starts a sleeper through a parent that exits at once (so it is re-parented, and only the
  // process group still names it), ignores TERM itself, and hangs. Attempt 2 succeeds only if both are gone.
  fs.writeFileSync(fake, `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const [mode, file] = process.argv.slice(2);
    const sleeper = 'setInterval(() => {}, 1000)';
    if (mode === 'middle') {
      const child = spawn(process.execPath, ['-e', sleeper], { stdio: 'ignore' });
      fs.appendFileSync(file, child.pid + '\\n');
      process.exit(0);
    } else if (!fs.existsSync(file)) {
      process.on('SIGTERM', () => {});
      fs.writeFileSync(file, process.pid + '\\n');
      spawn(process.execPath, [__filename, 'middle', file], { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    } else {
      const alive = fs.readFileSync(file, 'utf8').trim().split('\\n').filter((pid) => {
        const row = require('node:child_process').spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' });
        return row.status === 0 && !row.stdout.trim().startsWith('Z'); // a zombie no longer runs
      });
      process.exit(alive.length ? 7 : 0);
    }
  `);
  const pids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : []);
  t.after(() => { ownSignal('KILL', pids().filter(running)); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const attempt = await installBrowser({
    scale: 1 / 20,
    browsersDir: NO_BROWSERS,
    // Only the caps are shortened here. The grace keeps its real length: it also limits each `ps`, which on
    // a busy machine takes longer than a twentieth of that.
    run: (command, args, options) => (command === 'npx'
      ? runCapped(process.execPath, [fake, 'install', pidFile], { ...options, graceMs: GRACE_MS, stdio: 'ignore', signal: ownSignal })
      : Promise.resolve(OK)),
    readFile: () => MIRRORS,
    log: (line) => logs.push(line),
  });
  assert.equal(attempt, 2, logs.join('\n'));
  assert.equal(pids().length, 2, 'the orphan was started');
  assert.ok(!pids().some(running));
  assert.ok(logs.some((line) => line.startsWith('browser-install: attempt=1/2 result=cap ')), logs.join('\n'));
  assert.ok(!logs.some((line) => line.includes('still running after the stop')), logs.join('\n'));
});

// The helper as the workflow runs it, with fake npx and sudo first on PATH. The fake sudo records its
// arguments and runs only `kill`, so nothing of the system is touched.
function fakeCommands(t, npx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/sh\necho "npx $*" >> '${log}'\n${npx}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/sh\necho "sudo $*" >> '${log}'\nif [ "$1" = kill ]; then exec "$@"; fi\nif [ "$1" = tee ]; then cat >/dev/null; fi\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
  delete env.NODE_TEST_CONTEXT;
  return { dir, env, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}
const HELPER = 'test/helpers/ci-browser-install.mjs';

test('the step exits 1 when both installs fail', POSIX, (t) => {
  const { env, calls } = fakeCommands(t, 'sleep 0.3; exit 1');
  const result = spawnSync(process.execPath, [HELPER], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /failed after 2 attempts/);
  assert.equal(calls().filter((line) => line.startsWith('npx --yes agent-browser@0.36.0 install --with-deps')).length, 2);
  assert.ok(calls().some((line) => line.startsWith('sudo dpkg --configure -a')));
  // The limits and the clock of a real run: unscaled (the probe waits 5 s), and each attempt is timed.
  assert.ok(calls().some((line) => line.endsWith(` 5 ${APT_LOCKS.join(' ')}`)), calls().join('\n'));
  assert.match(result.stdout, /attempt=1\/2 result=error code=1 seconds=(?!0\.0\b)\d+\.\d/);
});

test('the step exits 0 when an install succeeds', POSIX, (t) => {
  const { env } = fakeCommands(t, 'exit 0');
  const result = spawnSync(process.execPath, [HELPER], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// The default paths: agent-browser unpacks into ~/.agent-browser/browsers, and the retry must find the half
// written browser there.
test('the step removes a half unpacked browser from the agent-browser cache before it retries', POSIX, (t) => {
  const chrome = '"$HOME/.agent-browser/browsers/chrome-1"';
  const { dir, env } = fakeCommands(t, `if [ -e ${chrome}/chrome ]; then exit 0; fi\nif [ -e "$HOME/tried" ]; then exit 7; fi\ntouch "$HOME/tried"; mkdir -p ${chrome}; touch ${chrome}/chrome; exit 1`);
  const result = spawnSync(process.execPath, [HELPER], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.match(result.stdout, /attempt=2\/2 result=error code=7/, result.stdout + result.stderr);
  assert.equal(fs.existsSync(path.join(dir, '.agent-browser', 'browsers', 'chrome-1')), false);
  assert.equal(BROWSERS_DIR, path.join(os.homedir(), '.agent-browser', 'browsers'));
});

test('a command over its cap gets TERM then KILL through sudo, as a process group', POSIX, (t) => {
  const { env, calls } = fakeCommands(t, 'exit 1');
  // The command ignores TERM, so only the KILL can end it.
  const script = `import('./${HELPER}').then(async (m) => {
    const limits = { capMs: m.ATTEMPTS[0].capMs * ${SCALE * 10}, graceMs: m.GRACE_MS, stdio: 'ignore' };
    console.log(JSON.stringify(await m.runCapped('sh', ['-c', "trap '' TERM; exec sleep 30"], limits)));
  })`;
  const result = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.deepEqual(JSON.parse(result.stdout), { code: null, timedOut: true, left: [] }, result.stderr);
  const [term, kill] = calls();
  assert.match(term, /^sudo kill -TERM -- -\d+$/);
  assert.equal(kill, term.replace('-TERM', '-KILL'));
});

test('a ps and a sudo that hang are killed, and the helper still ends within the stop it budgets', POSIX, (t) => {
  const { dir, env, calls } = fakeCommands(t, 'exit 1');
  for (const name of ['ps', 'sudo']) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${path.join(dir, 'calls')}'\ntrap '' TERM\nexec sleep 20\n`, { mode: 0o755 });
  }
  // The command is not ended by signals that never arrive: it is reported as left, and must not be waited for.
  const script = `import('./${HELPER}').then(async (m) => {
    const limits = { capMs: m.ATTEMPTS[0].capMs * ${SCALE}, graceMs: m.GRACE_MS * ${SCALE * 400}, stdio: 'ignore' };
    console.log(JSON.stringify(await m.runCapped('sleep', ['20'], limits)));
  })`;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  const took = Date.now() - started;
  const { left } = JSON.parse(result.stdout);
  t.after(() => ownSignal('KILL', left.filter(running)));
  assert.equal(left.length, 1, result.stderr);
  assert.ok(calls().includes('ps -e -o pid=,ppid=,pgid=,stat='), calls().join('\n'));
  assert.ok(calls().some((line) => line.startsWith('sudo kill -KILL -- -')), calls().join('\n'));
  // Three graces of 1 s and the start of Node; a helper that waits for any of the hung commands takes 20 s.
  assert.ok(took < 8 * GRACE_MS * SCALE * 400, `${took}`);
});

test('a stop that cannot read the process table still ends inside three graces, and counts the command as running', POSIX, async (t) => {
  const limits = {
    capMs: ATTEMPTS[0].capMs * SCALE, graceMs: GRACE_MS * SCALE * 400, stdio: 'ignore',
    signal: () => {}, table: () => { throw new Error('no ps'); },
  };
  const started = Date.now();
  const result = await runCapped('sleep', ['30'], limits);
  const stopMs = Date.now() - started - limits.capMs;
  t.after(() => ownSignal('KILL', result.left.filter(running)));
  // The step budget counts three graces for a stop: TERM for one, KILL for one more.
  assert.ok(stopMs > 1.9 * limits.graceMs && stopMs < 3 * limits.graceMs, `${stopMs}`);
  assert.equal(result.timedOut, true);
  assert.equal(result.left.length, 1);
  assert.ok(running(result.left[0]));
});

test('the helper installs nothing when node --test runs it as a test file', POSIX, (t) => {
  const { env, calls } = fakeCommands(t, 'exit 1');
  const result = spawnSync(process.execPath, [HELPER], { env: { ...env, NODE_TEST_CONTEXT: 'child-v8' }, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), []);
});

test('the helper is inert when imported', () => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', "import('./test/helpers/ci-browser-install.mjs').then(() => console.log('imported'))"], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.on('error', reject);
  child.on('close', (code) => { try { assert.equal(code, 0); assert.equal(out.trim(), 'imported'); resolve(); } catch (error) { reject(error); } });
}));
