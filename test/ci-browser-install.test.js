// #509: the retry policy of the UI jobs' browser install step. Every command here is a fake: nothing is
// installed, no system file is written, no network is used, and only this test's own processes are
// signalled. Time limits are the helper's own, shortened by its `scale`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
const installs = (calls) => calls.filter((call) => call.command === 'npx');
const NO_BROWSERS = path.join(os.tmpdir(), 'browser-install-none'); // never made: the fakes unpack nothing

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
    const between = calls.slice(1, -1);
    assert.deepEqual(between.map((call) => [call.command, call.args[0], call.args.at(-1)]), [
      ['sudo', 'tee', MIRROR_LIST],
      ['sudo', 'python3', APT_LOCKS.at(-1)],
      ['sudo', 'dpkg', '-a'],
    ]);
    assert.equal(between[0].options.input, withoutAzureMirror(MIRRORS));
    assert.deepEqual(between[1].args.slice(-APT_LOCKS.length), APT_LOCKS);
    assert.ok(calls.every((call) => call.options.capMs > 0 && call.options.graceMs === GRACE_MS * SCALE), 'every command is capped');
    assert.equal(calls.at(-1).options.capMs, ATTEMPTS[1].capMs * SCALE);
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

// The probe as the runner runs it, against a lock file of this test held by another process.
test('the lock probe waits for an fcntl lock and tells a free one from a held one', { skip: process.platform === 'win32' && 'fcntl' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-install-lock-'));
  const lock = path.join(dir, 'lock');
  const holder = spawn('python3', ['-I', '-c', 'import fcntl, sys\nf = open(sys.argv[1], "a")\nfcntl.lockf(f, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()', lock], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { holder.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); });
  const probe = () => spawnSync('python3', ['-I', '-c', LOCK_PROBE, String((LOCK_WAIT_MS * SCALE * 100) / 2_000), path.join(dir, 'other'), lock], { timeout: LOCK_WAIT_MS * 3 });
  assert.equal(probe().status, 1);
  const exited = new Promise((resolve) => { holder.once('exit', resolve); });
  holder.stdin.end();
  await exited;
  assert.equal(probe().status, 0);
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
const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const POSIX = { skip: process.platform === 'win32' && 'the helper runs on Linux runners' };

test('a command that ends inside its cap reports its own code', async () => {
  const limits = { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore' };
  assert.deepEqual(await runCapped(process.execPath, ['-e', 'process.exit(3)'], limits), { code: 3, timedOut: false, left: [] });
});

test('a command that cannot start is a failure, not a hang', async () => {
  const result = await runCapped('holdem-no-such-command', [], { capMs: ATTEMPTS[0].capMs, graceMs: GRACE_MS, stdio: 'ignore' });
  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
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
      const alive = fs.readFileSync(file, 'utf8').trim().split('\\n').map(Number).filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
      process.exit(alive.length ? 7 : 0);
    }
  `);
  const pids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : []);
  t.after(() => { ownSignal('KILL', pids().filter(running)); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const attempt = await installBrowser({
    scale: 1 / 20,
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
  const { env, calls } = fakeCommands(t, 'exit 1');
  const result = spawnSync(process.execPath, [HELPER], { env, encoding: 'utf8', timeout: LOCK_WAIT_MS * 3 });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /failed after 2 attempts/);
  assert.equal(calls().filter((line) => line.startsWith('npx --yes agent-browser@0.36.0 install --with-deps')).length, 2);
  assert.ok(calls().some((line) => line.startsWith('sudo dpkg --configure -a')));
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
  assert.ok(stopMs < 3 * limits.graceMs, `${stopMs}`);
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
