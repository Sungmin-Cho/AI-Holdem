// #509: the retry policy of the UI jobs' browser install step. Every command here is a fake: nothing is
// installed, no system file is written, no network is used, and only this test's own processes are
// signalled. Time limits are the helper's own, shortened by its `scale`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_BROWSER, APT_LOCKS, ATTEMPTS, CONFIGURE_CAP_MS, GRACE_MS, INSTALL_ARGS, LOCK_WAIT_MS, MIRROR_CAP_MS, MIRROR_LIST,
  STEP_BUDGET_MS, installBrowser, membersOf, processRows, runCapped, withoutAzureMirror,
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
const isProbe = (call) => call.args[0] === 'python3';
const installs = (calls) => calls.filter((call) => call.command === 'npx');

// Fake commands: `results` answers the installs in order, `probes` the lock probes (default: free).
function harness(results, { probes = [], others = OK } = {}) {
  const calls = [];
  const logs = [];
  let clock = 0;
  return {
    calls,
    logs,
    deps: {
      scale: SCALE,
      run: async (command, args, options) => {
        calls.push({ command, args, options });
        if (command === 'npx') { clock += 1_500; return results[installs(calls).length - 1]; }
        if (args[0] === 'python3') return probes.shift() ?? OK;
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
  assert.equal(STEP_BUDGET_MS, 210_000 + 360_000 + 4 * GRACE_MS + (MIRROR_CAP_MS + 2 * GRACE_MS) + LOCK_WAIT_MS + (CONFIGURE_CAP_MS + 2 * GRACE_MS));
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

test('the second attempt waits for the apt locks before dpkg is configured', async () => {
  const { calls, deps, logs } = harness([FAILED, OK], { probes: [FAILED, FAILED, OK] });
  assert.equal(await installBrowser(deps), 2);
  assert.equal(calls.filter(isProbe).length, 3);
  assert.ok(calls.findLastIndex(isProbe) < calls.findIndex((call) => call.args[0] === 'dpkg'));
  assert.ok(logs.includes('browser-install: apt locks free'));
});

test('locks that stay held are probed a bounded number of times and reported', async () => {
  const { calls, deps, logs } = harness([FAILED, FAILED], { probes: Array(20).fill(FAILED) });
  await assert.rejects(installBrowser(deps), /failed after 2 attempts/);
  assert.equal(calls.filter(isProbe).length, 5);
  assert.ok(logs.includes('browser-install: apt locks still held'));
  assert.equal(installs(calls).length, 2);
});

test('recovery commands that fail do not stop the second attempt and do not pass it', async () => {
  const { calls, deps, logs } = harness([FAILED, FAILED], { others: { code: 100, timedOut: false } });
  await assert.rejects(installBrowser(deps), /failed after 2 attempts/);
  assert.equal(installs(calls).length, 2);
  assert.ok(logs.includes(`browser-install: mirror: unchanged, writing ${MIRROR_LIST} failed (100)`));
  assert.ok(logs.includes('browser-install: dpkg --configure -a exited with 100'));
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
    run: (command, args, options) => (command === 'npx'
      ? runCapped(process.execPath, [fake, 'install', pidFile], { ...options, stdio: 'ignore', signal: ownSignal })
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

test('the helper is inert when imported', () => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', "import('./test/helpers/ci-browser-install.mjs').then(() => console.log('imported'))"], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.on('error', reject);
  child.on('close', (code) => { try { assert.equal(code, 0); assert.equal(out.trim(), 'imported'); resolve(); } catch (error) { reject(error); } });
}));
