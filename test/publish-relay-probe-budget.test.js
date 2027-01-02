// #525: the publisher's check of the relay around a retirement waits for the OS as long as the
// loop's own check of that relay does (5s), reads the start time and lock.json after the slow probe
// has answered, names the check that refused, and still refuses every other relay: a listener that
// is not the relay's, another process, start time, port or game, and any of them changing while the
// probe is out. The probe is made late, broken or followed by a change only in the publisher child
// (test/helpers/slow-listener-probe.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../server/server.js';
import { gameEpochOf, sha256Hex } from '../publish-contract.js';
import { serverProcessStartTime } from '../engine/state.js';
import { createCoachControl } from '../tools/coach-control.js';
import { createTrainingControl } from '../tools/training-control.js';
import * as pipeline from '../tools/training-pipeline.js';
import { writeSecurityFixtures } from './helpers/security-fixtures.js';
import { q3Evaluation, readJson, tmpQ3, writeJson } from './helpers/q3-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '../tools/publish.js');
const SLOW_PROBE = pathToFileURL(path.join(HERE, 'helpers/slow-listener-probe.mjs')).href;
const TOKEN = 'tok';
const EPOCH = gameEpochOf(TOKEN);
const OWNER = 'owner-525';
// p1 holds 7c in the hand in progress, so the relay refuses any explanation that names it.
const LEAKING_TEXT = 'BTN에서 7c를 든 상대 앞에서 AJo는 레이즈가 주력입니다.';
// Longer than the library's 1s default probe budget, shorter than the publisher's 5s.
const SLOW_MS = 1_500;
// Longer than the publisher's 5s budget.
const STUCK_MS = 7_000;
// No process can have it: ps, lsof and GetProcessById all refuse the pid.
const NO_SUCH_PID = 2_147_483_000;

const attemptFile = (dir) => path.join(dir, '.publish-attempt.json');
const rejectionLog = (dir) => path.join(dir, '.publish-rejections.jsonl');
const linesOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);
const primaryProbes = (log) => linesOf(log).filter((line) => /^probe (lsof|netstat\.exe) /.test(line));
const posts = (log) => linesOf(log).filter((line) => line.startsWith('post '));
const relayEvents = (dir) => linesOf(path.join(dir, 'events.jsonl'))
  .map((line) => JSON.parse(line)).filter((event) => event.kind === 'relay-binding');
// Only closed tokens travel: the reason, and the probe's duration for the two probe reasons.
const eventFields = (event) => Object.keys(event).filter((key) => !['t', 'pid', 'kind', 'phase'].includes(key)).sort();

// The publisher's reply, whatever it is: each assertion names the code it got.
function runPublisher(dir, args, faults = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('HOLDEM_TEST_')) delete env[key];
  const set = (name, value) => { if (value !== undefined) env[name] = String(value); };
  set('HOLDEM_TEST_PROBE_DELAY_MS', faults.delayMs);
  set('HOLDEM_TEST_PROBE_BREAK', faults.breakProbe);
  set('HOLDEM_TEST_AFTER_PROBE', faults.afterProbe);
  set('HOLDEM_TEST_HOLD_PROBE', faults.holdProbe);
  if (faults.lockText !== undefined) {
    set('HOLDEM_TEST_LOCK_FILE', path.join(dir, 'lock.json'));
    set('HOLDEM_TEST_LOCK_TEXT', faults.lockText);
  }
  if (faults.lockFifo) {
    set('HOLDEM_TEST_LOCK_FILE', path.join(dir, 'lock.json'));
    set('HOLDEM_TEST_LOCK_FIFO', '1');
  }
  set('HOLDEM_TEST_RELAY_PID', faults.relayPid);
  set('HOLDEM_TEST_RELAY_IDENTITY', faults.identity);
  set('HOLDEM_TEST_LOCK_AT', faults.lockAt);
  set('HOLDEM_TEST_PROBE_LOG', faults.probeLog);
  set('AI_HOLDEM_PLATFORM_DIAGNOSTICS', faults.diagnostics);
  // The publisher's own ordering seam: it pauses after its locked read of lock.json.
  set('AI_HOLDEM_PUBLISH_CHECKPOINT_DIR', faults.checkpoints);
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ['--import', SLOW_PROBE, TOOL, ...args, '--game-dir', dir],
      { encoding: 'utf8', env, timeout: faults.timeoutMs ?? 60_000 }, (error, stdout) => {
        let envelope = null;
        try { envelope = JSON.parse(String(stdout).trim()); } catch { /* the assertion names it */ }
        resolve(envelope ?? { ok: false, code: error?.code ?? 'NO_REPLY', killed: error?.killed === true });
      });
    faults.onChild?.(child);
  });
}

const retireArgs = (record, binding) => ['--retire-rejected',
  '--expect-attempt-sha256', sha256Hex(JSON.stringify(record.body)),
  '--expect-game-epoch', record.expectedGameEpoch,
  '--relay-pid', String(binding.pid), '--relay-start-time', binding.startTime,
  '--relay-port', String(binding.port)];

// A recorded explanation the relay refused, and the envelope that retires it.
async function recordedRefusal(t) {
  const dir = tmpQ3('holdem-525-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeSecurityFixtures(dir, { handInProgress: { handNo: 2, holes: { p1: ['7c', '2d'] } } });
  const relay = await startServer({ gameDir: dir, port: 0, token: TOKEN });
  t.after(() => relay.close());
  let refusal = null;
  const executePublish = async (args) => {
    const reply = await runPublisher(dir, args);
    if (reply.code === 'PUBLISH_REJECTED') refusal = { httpStatus: reply.httpStatus, serverCode: reply.serverCode };
    if (reply.ok !== true) throw Object.assign(new Error(reply.message), { code: reply.code, envelope: reply });
    return reply;
  };
  const tc = createTrainingControl();
  const evaluation = q3Evaluation(EPOCH);
  await tc.acceptEvaluations(dir, { gameEpoch: EPOCH, owner: OWNER, handNo: 1, evaluations: [evaluation] });
  await pipeline.flushMachinePublish(dir, { gameEpoch: EPOCH, executePublish, trainingControl: tc });
  assert.equal((await tc.sealAnnotation(dir, evaluation.evaluationId, 'explanation', LEAKING_TEXT)).ok, true);
  await assert.rejects(
    pipeline.flushAnnotationPublish(dir, { gameEpoch: EPOCH, executePublish, trainingControl: tc }),
    (error) => error.code === 'PUBLISH_REJECTED',
  );
  const record = readJson(attemptFile(dir));
  const envelope = path.join(dir, 'retire.json');
  writeJson(envelope, {
    trainingAnnotations: record.body.trainingAnnotations, annotationAuthority: record.annotationAuthority,
  });
  const lockText = fs.readFileSync(path.join(dir, 'lock.json'), 'utf8');
  const lock = JSON.parse(lockText);
  const binding = { pid: lock.serverPid, startTime: serverProcessStartTime(lock.serverPid), port: lock.port };
  const attemptBytes = fs.readFileSync(attemptFile(dir), 'utf8');
  const untouched = (label) => {
    assert.equal(fs.readFileSync(attemptFile(dir), 'utf8'), attemptBytes, `${label}: the attempt stays exactly as it was`);
    assert.equal(fs.existsSync(rejectionLog(dir)), false, `${label}: no audit line`);
    assert.equal(fs.existsSync(path.join(dir, '.publish-retirement.json')), false, `${label}: no retirement evidence`);
  };
  const restoreLock = () => fs.writeFileSync(path.join(dir, 'lock.json'), lockText);
  return {
    dir, record, envelope, lock, binding, refusal, untouched, restoreLock,
    args: ['--from', envelope, ...retireArgs(record, binding)],
  };
}

const assertRefused = (reply, code, reason, label) => {
  assert.equal(reply.code, code, `${label}: ${reply.message}`);
  assert.match(reply.message, new RegExp(`\\(reason: ${reason}\\)$`), label);
};

// One refusal, one event: its reason and, for a reason that is not about the probe, nothing else.
const assertEvent = (dir, reason) => {
  const events = relayEvents(dir);
  assert.deepEqual(events.map((event) => event.reason), [reason]);
  assert.deepEqual(eventFields(events[0]), ['reason']);
};

// Another process listening on a loopback port: nothing that is sent to it may reach a POST.
async function foreignListener(t) {
  const source = `const server = require('node:http').createServer((req, res) => {
    process.stdout.write('request\\n'); res.end('{"ok":true}'); });
  server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));`;
  const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  const ready = AbortSignal.timeout(10_000);
  while (!out.includes('\n')) await once(child.stdout, 'data', { signal: ready });
  const port = Number(out.split('\n')[0]);
  return { pid: child.pid, port, requests: () => out.split('\n').filter((line) => line === 'request').length };
}

// A listener owned by this process, the pid lock.json names, so the first check passes. It runs
// `onRequest` while the publisher's POST is out and then answers with `status` and `reply`.
async function answeringListener(t, { status, reply, onRequest }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      requests.push(req.url);
      onRequest(server.address().port);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, requests };
}

test('a retirement goes through when the relay listener probe answers after 1.5s', async (t) => {
  const { dir, args } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, args, { delayMs: SLOW_MS, probeLog });

  assert.equal(reply.ok, true, `${reply.code}: ${reply.message}`);
  assert.equal(reply.retired, true);
  assert.equal(fs.existsSync(attemptFile(dir)), false);
  assert.equal(linesOf(rejectionLog(dir)).length, 1);
  // One probe before the POST and one after the reply, each given the publisher's 5s.
  const probes = primaryProbes(probeLog);
  assert.equal(probes.length, 2, probes.join(', '));
  for (const probe of probes) {
    const budget = Number(probe.split(' ')[2]);
    // POSIX hands the budget to lsof as it is; Windows gives netstat what is left of it.
    if (process.platform === 'win32') assert.ok(budget >= 4_900 && budget <= 5_000, probe);
    else assert.equal(budget, 5_000, probe);
  }
  assert.equal(posts(probeLog).length, 1);
});

test('a slow probe still refuses a listener that is not the relay\'s', async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const foreign = await foreignListener(t);
  const diagnostics = tmpQ3('holdem-525-diag-');
  t.after(() => fs.rmSync(diagnostics, { recursive: true, force: true }));
  // lock.json names a port that another process listens on; the relay pid does not own it.
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: foreign.port });
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port: foreign.port })],
    { delayMs: SLOW_MS, probeLog, diagnostics });

  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'foreign listener');
  assert.equal(primaryProbes(probeLog).length, 1, 'the probe ran and said no');
  assert.equal(foreign.requests(), 0, 'nothing was sent to the foreign listener');
  assertEvent(diagnostics, 'mismatch');
  untouched('foreign listener');
});

test('while probes are slow, another process, start time, port or game retires nothing', async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const foreign = await foreignListener(t);
  const diagnostics = tmpQ3('holdem-525-diag-');
  t.after(() => fs.rmSync(diagnostics, { recursive: true, force: true }));
  const expect = async (label, overrides, code, reason) => {
    const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, ...overrides })],
      { delayMs: SLOW_MS, diagnostics });
    if (reason) assertRefused(reply, code, reason, label);
    else assert.equal(reply.code, code, `${label}: ${reply.message}`);
    assert.equal(foreign.requests(), 0, `${label}: nothing was sent`);
    untouched(label);
  };

  await expect('another process', { pid: foreign.pid }, 'RELAY_BINDING_CHANGED', 'mismatch');
  await expect('another start time', { startTime: 'linux-v1:0:0' }, 'RELAY_BINDING_CHANGED', 'mismatch');
  await expect('another port', { port: foreign.port }, 'RELAY_BINDING_CHANGED', 'mismatch');

  // No process has the pid lock.json and the caller name: no start time can be read for it.
  writeJson(path.join(dir, 'lock.json'), { ...lock, serverPid: NO_SUCH_PID });
  await expect('no such process', { pid: NO_SUCH_PID }, 'RELAY_BINDING_UNVERIFIED', 'identity-unavailable');

  // Another game's relay: the attempt is refused before the relay is checked.
  writeJson(path.join(dir, 'lock.json'), { ...lock, sessionToken: 'another-game' });
  await expect('another game', {}, 'ATTEMPT_CHANGED', null);

  // Each refusal of the relay check left one event with its reason and nothing else.
  const events = relayEvents(diagnostics);
  assert.deepEqual(events.map((event) => event.reason), ['mismatch', 'mismatch', 'mismatch', 'identity-unavailable']);
  for (const event of events) assert.deepEqual(eventFields(event), ['reason']);
});

// lock.json is compared before anything is observed: a relay it no longer names is not probed.
test('a lock.json that already names another relay is refused without a probe', async (t) => {
  const { dir, args, lock, untouched } = await recordedRefusal(t);
  const cases = [
    ['another process', { serverPid: lock.serverPid + 1 }],
    ['another start time', { serverStartTime: 'linux-v1:0:0' }],
  ];
  for (const [label, changed] of cases) {
    writeJson(path.join(dir, 'lock.json'), { ...lock, ...changed });
    const probeLog = path.join(dir, `probes-${label.replaceAll(' ', '-')}.log`);

    const reply = await runPublisher(dir, args, { breakProbe: 'all', probeLog });

    assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', label);
    assert.deepEqual(linesOf(probeLog), [], `${label}: nothing was probed or sent`);
    untouched(label);
  }
});

// The POST goes to the port read under the publish lock, so that port too must be the verified one.
test('a port read before lock.json named the relay again is refused', async (t) => {
  const { dir, args, lock, untouched, restoreLock } = await recordedRefusal(t);
  const foreign = await foreignListener(t);
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: foreign.port });
  const checkpoints = tmpQ3('holdem-525-checkpoint-');
  t.after(() => fs.rmSync(checkpoints, { recursive: true, force: true }));

  const running = runPublisher(dir, args, { checkpoints });
  for (let n = 0; n < 2_000 && !fs.existsSync(path.join(checkpoints, 'authority-captured.reached')); n += 1) await sleep(10);
  const reached = path.join(checkpoints, 'authority-captured.reached');
  assert.ok(fs.existsSync(reached), 'the publisher read lock.json');
  restoreLock();
  fs.writeFileSync(path.join(checkpoints, 'authority-captured.release'), 'go');
  // The publisher goes on by itself after 20s: the release must have come well before that.
  assert.ok(Date.now() - fs.statSync(reached).mtimeMs < 15_000, 'the publisher was still held at the restore');
  const reply = await running;

  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'the port read earlier');
  assert.equal(foreign.requests(), 0, 'nothing was sent to the port read earlier');
  untouched('the port read earlier');
});

test('a lock.json that changes while the listener probe is out retires nothing', async (t) => {
  const { dir, args, lock, untouched, restoreLock } = await recordedRefusal(t);
  const cases = [
    ['another process', JSON.stringify({ ...lock, serverPid: lock.serverPid + 1 }), 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['another game', JSON.stringify({ ...lock, sessionToken: 'another-game' }), 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['unreadable', 'not json', 'RELAY_BINDING_UNVERIFIED', 'lock-unreadable'],
    ['not an object', 'null', 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['another port', JSON.stringify({ ...lock, port: lock.port - 1 }), 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['no token', JSON.stringify({ ...lock, sessionToken: undefined }), 'RELAY_BINDING_CHANGED', 'mismatch'],
  ];
  for (const [label, lockText, code, reason] of cases) {
    restoreLock();
    const probeLog = path.join(dir, `probes-${label.replaceAll(' ', '-')}.log`);

    const reply = await runPublisher(dir, args, { lockText, probeLog });

    assert.equal(posts(probeLog).length, 0, `${label}: nothing was sent`);
    assertRefused(reply, code, reason, label);
    untouched(label);
  }
});

// lock.json is compared after the start time has been read, not only after the probe.
test('a lock.json that changes while the start time is read retires nothing', async (t) => {
  const { dir, args, lock, binding, untouched } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, args, {
    lockText: JSON.stringify({ ...lock, serverPid: lock.serverPid + 1 }), lockAt: 'identity', relayPid: binding.pid, probeLog,
  });

  assert.equal(posts(probeLog).length, 0, 'nothing was sent');
  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'changed during the start time read');
  untouched('changed during the start time read');
});

test('a relay restarted while the listener probe is out retires nothing', async (t) => {
  const { dir, args, binding, untouched } = await recordedRefusal(t);
  const cases = [
    ['another start time', 'changed', 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['no longer there', 'gone', 'RELAY_BINDING_UNVERIFIED', 'identity-unavailable'],
  ];
  for (const [label, identity, code, reason] of cases) {
    const probeLog = path.join(dir, `probes-${identity}.log`);

    const reply = await runPublisher(dir, args, { identity, relayPid: binding.pid, probeLog });

    assert.equal(posts(probeLog).length, 0, `${label}: nothing was sent`);
    assertRefused(reply, code, reason, label);
    untouched(label);
  }
});

// When more than one reading refuses, the start time decides first, then the listener, then the
// reread of lock.json: the precedence the check had before the probe moved ahead of the start time.
test('when several readings refuse at once, the start time decides before the listener and lock.json', async (t) => {
  const { dir, envelope, record, lock, binding, untouched, restoreLock } = await recordedRefusal(t);
  const foreign = await foreignListener(t);
  const moved = JSON.stringify({ ...lock, serverPid: lock.serverPid + 1 });
  const cases = [
    ['another start time, probe broken', { identity: 'changed', breakProbe: 'all' }, binding.port, 'RELAY_BINDING_CHANGED', 'mismatch'],
    ['no longer there, probe broken', { identity: 'gone', breakProbe: 'all' }, binding.port, 'RELAY_BINDING_UNVERIFIED', 'identity-unavailable'],
    ['no longer there, another listener', { identity: 'gone' }, foreign.port, 'RELAY_BINDING_UNVERIFIED', 'identity-unavailable'],
    ['probe broken, lock.json changed', { lockText: moved, breakProbe: 'all' }, binding.port, 'RELAY_BINDING_UNVERIFIED', 'probe-failed'],
    ['another listener, lock.json unreadable', { lockText: 'not json' }, foreign.port, 'RELAY_BINDING_CHANGED', 'mismatch'],
  ];
  for (const [label, faults, port, code, reason] of cases) {
    restoreLock();
    if (port !== binding.port) writeJson(path.join(dir, 'lock.json'), { ...lock, port });
    const probeLog = path.join(dir, `probes-${label.replaceAll(/[ ,]+/g, '-')}.log`);

    const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port })],
      { ...faults, relayPid: binding.pid, probeLog });

    if (faults.lockText !== undefined) {
      assert.equal(fs.readFileSync(path.join(dir, 'lock.json'), 'utf8'), faults.lockText, `${label}: lock.json changed during the check`);
    }
    assert.equal(posts(probeLog).length, 0, `${label}: nothing was sent`);
    assertRefused(reply, code, reason, label);
    untouched(label);
  }
  assert.equal(foreign.requests(), 0, 'nothing was sent to the other listener');
});

test('a lock.json that changes during the check after the reply keeps the attempt and the refusal', async (t) => {
  const { dir, args, lock, refusal, untouched } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, args, {
    afterProbe: 2, lockText: JSON.stringify({ ...lock, serverPid: lock.serverPid + 1 }), probeLog,
  });

  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'the check after the reply');
  assert.equal(posts(probeLog).length, 1, 'the refusal was received');
  assert.deepEqual(reply.rejection, refusal);
  untouched('changed after the reply');
});

test('a probe that fails after the reply keeps the attempt and the refusal', async (t) => {
  const { dir, args, refusal, untouched } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, args, { breakProbe: 2, probeLog });

  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'probe-failed', 'the check after the reply');
  assert.equal(posts(probeLog).length, 1, 'the refusal was received');
  assert.deepEqual(reply.rejection, refusal);
  untouched('broken after the reply');
});

test('a probe that does not answer in 5s keeps the attempt and says why', async (t) => {
  const { dir, args, untouched } = await recordedRefusal(t);
  const diagnostics = tmpQ3('holdem-525-diag-');
  t.after(() => fs.rmSync(diagnostics, { recursive: true, force: true }));

  const reply = await runPublisher(dir, args, { delayMs: STUCK_MS, diagnostics });

  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'probe-timeout', 'stuck probe');
  untouched('stuck probe');
  const events = relayEvents(diagnostics);
  assert.deepEqual(events.map((event) => event.reason), ['probe-timeout']);
  assert.deepEqual(eventFields(events[0]), ['ms', 'reason']);
  assert.ok(events[0].ms >= 4_900, `the probe was given the whole budget: ${events[0].ms}ms`);
});

test('a probe that fails, at once or late, is named apart from one that timed out', async (t) => {
  const { dir, args, untouched } = await recordedRefusal(t);
  const diagnostics = tmpQ3('holdem-525-diag-');
  t.after(() => fs.rmSync(diagnostics, { recursive: true, force: true }));
  // On Windows a failed netstat.exe hands over to PowerShell inside the same 5s: two late
  // failures still end well inside it.
  for (const delayMs of [undefined, SLOW_MS]) {
    const label = `broken probe, delay ${delayMs}`;
    const probeLog = path.join(dir, `probes-${delayMs ?? 0}.log`);

    const reply = await runPublisher(dir, args, { breakProbe: 'all', delayMs, probeLog, diagnostics });

    assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'probe-failed', label);
    assert.equal(posts(probeLog).length, 0, `${label}: nothing was sent`);
    assert.deepEqual(linesOf(probeLog).map((line) => line.split(' ')[1]),
      process.platform === 'win32' ? ['netstat.exe', 'powershell.exe'] : ['lsof'], label);
    untouched(label);
  }
  const events = relayEvents(diagnostics);
  assert.deepEqual(events.map((event) => event.reason), ['probe-failed', 'probe-failed']);
  for (const event of events) assert.deepEqual(eventFields(event), ['ms', 'reason']);
  assert.ok(events[1].ms >= 1_400 && events[1].ms < 4_900, `the late failure took its own time: ${events[1].ms}ms`);
});

// The check after the reply re-reads lock.json: an unreadable one at that moment keeps the attempt.
test('a lock that turns unreadable while the relay answers is named', async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const answering = await answeringListener(t, {
    status: 400,
    reply: { ok: false, code: 'FORBIDDEN_LITERAL' },
    onRequest: () => fs.writeFileSync(path.join(dir, 'lock.json'), 'not json'),
  });
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: answering.port });
  const diagnostics = tmpQ3('holdem-525-diag-');
  t.after(() => fs.rmSync(diagnostics, { recursive: true, force: true }));

  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port: answering.port })],
    { diagnostics });

  assert.equal(answering.requests.length, 1, 'the refusal was received');
  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'lock-unreadable', 'unreadable lock');
  assertEvent(diagnostics, 'lock-unreadable');
  untouched('unreadable lock');
});

// The relay took the resend after all: that answer too counts only from the relay verified around it.
test('a lock.json that changes while an accepted resend is answered keeps the attempt', async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const accepting = await answeringListener(t, {
    status: 200,
    reply: { ok: true, applied: true },
    onRequest: (port) => writeJson(path.join(dir, 'lock.json'), { ...lock, port, serverPid: lock.serverPid + 1 }),
  });
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: accepting.port });

  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port: accepting.port })]);

  assert.equal(accepting.requests.length, 1, 'the resend was taken');
  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'the check after an accepted resend');
  untouched('accepted, then the relay changed');
});

test('a probe that fails after an accepted resend keeps the attempt', async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const accepting = await answeringListener(t, { status: 200, reply: { ok: true, applied: true }, onRequest: () => {} });
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: accepting.port });

  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port: accepting.port })],
    { breakProbe: 2 });

  assert.equal(accepting.requests.length, 1, 'the resend was taken');
  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'probe-failed', 'the check after an accepted resend');
  untouched('accepted, then the probe failed');
});

// #546: lock.json is read without waiting on what is at its path. A FIFO without a writer stops a plain read in open(2), and the
// publisher with it, holding the publish lock. The bound only ends such a publisher: it is above what the probe (5s), the start-time read (10s) and
// the POST (10s) that may come first are given.
const FIFO_BOUND_MS = 45_000;
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX FIFO' : false;
const makeFifo = (file) => { fs.rmSync(file, { force: true }); execFileSync('mkfifo', [file]); };

test('#546 a FIFO at lock.json is NO_LOCK at the first read, for every use of it', { skip: POSIX_ONLY }, async (t) => {
  const { dir, args, untouched } = await recordedRefusal(t);
  makeFifo(path.join(dir, 'lock.json'));
  const probeLog = path.join(dir, 'probes.log');
  for (const [label, argv] of [['retirement', args], ['epoch', ['--print-game-epoch']]]) {
    const reply = await runPublisher(dir, argv, { probeLog, timeoutMs: FIFO_BOUND_MS });
    assert.equal(reply.code, 'NO_LOCK', `${label}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual(linesOf(probeLog), [], 'nothing was probed or sent');
  assert.equal(fs.lstatSync(path.join(dir, 'lock.json')).isFIFO(), true, 'the entry is left in place');
  untouched('FIFO');
});

test('#546 a FIFO that takes the place of lock.json while the probe is out refuses the retirement unsent', { skip: POSIX_ONLY }, async (t) => {
  const { dir, args, untouched } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');
  const reply = await runPublisher(dir, args, { lockFifo: true, probeLog, timeoutMs: FIFO_BOUND_MS });
  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'lock-unreadable', 'FIFO before the POST');
  assert.equal(posts(probeLog).length, 0, 'nothing was sent');
  untouched('FIFO before the POST');
});

test('#546 a FIFO that takes the place of lock.json while the relay answers keeps the attempt', { skip: POSIX_ONLY }, async (t) => {
  const { dir, envelope, record, lock, binding, untouched } = await recordedRefusal(t);
  const answering = await answeringListener(t, {
    status: 400,
    reply: { ok: false, code: 'FORBIDDEN_LITERAL' },
    onRequest: () => makeFifo(path.join(dir, 'lock.json')),
  });
  writeJson(path.join(dir, 'lock.json'), { ...lock, port: answering.port });
  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { ...binding, port: answering.port })],
    { timeoutMs: FIFO_BOUND_MS });
  assert.equal(answering.requests.length, 1, 'the refusal was received');
  assertRefused(reply, 'RELAY_BINDING_UNVERIFIED', 'lock-unreadable', 'FIFO after the reply');
  untouched('FIFO after the reply');
});

// #546: a relay that ended but was not reaped keeps its pid and start time, and no listener. The probe refuses it.
test('#546 a relay that ended before the probe and was not reaped yet retires nothing', { skip: process.platform === 'win32' ? 'POSIX zombie' : false }, async (t) => {
  const { dir, envelope, record, lock, untouched } = await recordedRefusal(t);
  const foreign = await foreignListener(t);
  const go = path.join(dir, 'relay-may-end');
  // The parent never returns to its event loop, so nothing collects the child that ended.
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e',
      'const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(0); }, 20); setTimeout(() => process.exit(1), 120_000)', ${JSON.stringify(go)}], { stdio: 'ignore' });
    require('node:fs').writeSync(1, child.pid + '\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => parent.kill('SIGKILL'));
  parent.stdout.setEncoding('utf8');
  const [line] = await once(parent.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const pid = Number(line);
  const startTime = serverProcessStartTime(pid);
  assert.equal(typeof startTime, 'string');
  fs.writeFileSync(go, '');
  const stat = () => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  for (let n = 0; n < 500 && !stat().startsWith('Z'); n += 1) await sleep(20);
  assert.match(stat(), /^Z/, 'the relay ended and is still in the process table');
  writeJson(path.join(dir, 'lock.json'), { ...lock, serverPid: pid, port: foreign.port });
  const probeLog = path.join(dir, 'probes.log');

  const reply = await runPublisher(dir, ['--from', envelope, ...retireArgs(record, { pid, startTime, port: foreign.port })], { probeLog });

  assertRefused(reply, 'RELAY_BINDING_CHANGED', 'mismatch', 'not reaped');
  assert.equal(primaryProbes(probeLog).length, 1, 'the listener probe is what met it');
  assert.equal(posts(probeLog).length, 0, 'nothing was sent');
  assert.equal(foreign.requests(), 0);
  untouched('not reaped');
});

// #546: the loop ends a publisher that outlives its bound (execFile's SIGTERM). Whatever it held then is taken up by the next one.
test('#546 a retirement ended by the loop\'s bound between its two checks is finished by the next publisher', async (t) => {
  const { dir, args, untouched } = await recordedRefusal(t);
  const probeLog = path.join(dir, 'probes.log');
  let child;
  const running = runPublisher(dir, args, { holdProbe: 2, probeLog, onChild: (made) => { child = made; } });
  for (let n = 0; n < 6_000 && !linesOf(probeLog).includes('held'); n += 1) await sleep(10);
  assert.ok(linesOf(probeLog).includes('held'), 'the relay has answered and the second check is out');
  child.kill('SIGTERM');
  const ended = await running;
  assert.equal(ended.ok, false);
  const holder = path.join(dir, 'publish.lock.d', 'pid');
  assert.equal(fs.readFileSync(holder, 'utf8').trim(), String(child.pid), 'it ended holding the publish lock');
  // That pid may be handed out again at once, even to the next publisher; one that no process can have stands for the dead one.
  fs.writeFileSync(holder, String(NO_SUCH_PID));
  untouched('ended between the checks');

  const reply = await runPublisher(dir, args);

  assert.equal(reply.ok, true, `${reply.code}: ${reply.message}`);
  assert.equal(reply.retired, true);
  assert.equal(fs.existsSync(attemptFile(dir)), false);
  assert.equal(linesOf(rejectionLog(dir)).length, 1);
});

// #546: a coach publish reads lock.json once more after its POST, to settle the coach queue under the publish lock.
test('#546 a FIFO at lock.json while a coach publish settles leaves the queue pending and ends the publisher', { skip: process.platform === 'win32' ? 'POSIX FIFO' : false }, async (t) => {
  const dir = tmpQ3('holdem-546-coach-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const answering = await answeringListener(t, { status: 200, reply: { ok: true, revision: 1 }, onRequest: () => makeFifo(path.join(dir, 'lock.json')) });
  writeJson(path.join(dir, 'lock.json'), { serverPid: process.pid, port: answering.port, sessionToken: TOKEN });
  const snapshotFile = path.join(dir, 'ui-snapshot.json');
  const statsFile = path.join(dir, 'stats.json');
  writeJson(snapshotFile, { revision: 0, publishId: 0, view: null, log: [], coach: [], review: null, history: [] });
  writeJson(statsFile, { perPlayer: { user: { sample: 1, vpip: 0.2 } } });
  const cc = createCoachControl();
  const owner = '22222222-2222-4222-8222-222222222222';
  const { descriptors: [task] } = await cc.beginOwner({ gameDir: dir, owner, completed: 1, statsFile, snapshotFile });
  writeJson(task.exactResultPath, { handNo: 1, text: 'settled later' });
  await cc.accept({ gameDir: dir, owner, handNo: 1, generation: task.generation });

  const reply = await runPublisher(dir, ['--from', cc.loadAuthority(dir).publishQueue['1'].exactEnvelopePath], { timeoutMs: FIFO_BOUND_MS });

  assert.equal(answering.requests.length, 1);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.hadCoach, true);
  assert.equal(reply.reconcilePending, true);
  assert.equal(fs.existsSync(path.join(dir, 'publish.lock.d')), false, 'the publish lock is released');
});
