import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.js';
import { writeJsonAtomic } from '../engine/state.js';
import { createGameLoop } from '../tools/game-loop.js';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import {
  initGame, makeAdapter, readJson, resolverFor, tmpGame, WIN32_SCALE, writeLoopStateFixture,
} from './helpers/game-loop-fixtures.mjs';

// #552: startServer() writes lock.json in the listen callback. A write that fails there used to be thrown
// out of the callback, outside the start promise: the promise never settled and the server kept listening
// (the process ended only because nothing took the uncaught exception). The start now closes the server,
// waits for it, and rejects with the write's own error.

const SERVER_JS = fileURLToPath(new URL('../server/server.js', import.meta.url));
const TOKEN = 'lock-write-failure-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A deadline that does not outlive the race it lost.
const deadline = (ms, value) => {
  let timer;
  const promise = new Promise((resolve) => { timer = setTimeout(() => resolve(value), ms); });
  return { promise, clear: () => clearTimeout(timer) };
};

const NO_SUCH_PID = 2_147_483_000;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close((error) => (error ? reject(error) : resolve(port)));
  });
});

// The port can be bound again: nothing listens on it.
const rebind = (port) => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(port, '127.0.0.1', () => probe.close((error) => (error ? reject(error) : resolve(true))));
});

// Every rename onto lock.json fails with a code that is not a Windows collision, so nothing is retried.
function failLockWrites(code = 'EIO') {
  const real = fs.renameSync;
  const thrown = [];
  fs.renameSync = function renameSync(from, to, ...rest) {
    if (path.basename(String(to)) === 'lock.json') {
      const error = Object.assign(new Error(`${code}: injected lock.json write failure`), { code, syscall: 'rename' });
      thrown.push(error);
      throw error;
    }
    return real.call(this, from, to, ...rest);
  };
  return { thrown, restore: () => { fs.renameSync = real; } };
}

// The http servers startServer makes, so a server that is left listening can still be closed by the test.
function captureServers() {
  const real = http.createServer;
  const made = [];
  http.createServer = function createServer(...args) {
    const server = real.apply(this, args);
    made.push(server);
    server.once('close', () => { server.closeEventSeen = true; });
    return server;
  };
  return {
    made,
    restore: () => { http.createServer = real; },
    closeLeft: () => {
      for (const server of made) {
        if (!server.listening) continue;
        server.closeAllConnections?.();
        server.close();
      }
    },
  };
}

async function startFailing({ port, dir, closeFails = false }) {
  const servers = captureServers();
  const fault = failLockWrites();
  const realClose = http.Server.prototype.close;
  if (closeFails) {
    http.Server.prototype.close = function close(callback) {
      // The server really closes; only its callback reports a failure, one turn of the event loop after the close itself.
      return realClose.call(this, () => setImmediate(() => callback(new Error('close boom'))));
    };
  }
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
  let outcome;
  const limit = deadline(3000, { pending: true });
  try {
    outcome = await Promise.race([
      startServer({ gameDir: dir, port, token: TOKEN }).then(
        (relay) => ({ resolved: relay }),
        // Whether the server had finished closing (its 'close' event) at the moment the start was rejected.
        (error) => ({
          rejected: error,
          closedAtRejection: servers.made[0]?.closeEventSeen === true,
          closeErrorAtRejection: error.closeError?.message,
        }),
      ),
      limit.promise,
    ]);
    await sleep(50); // an exception thrown out of the listen callback surfaces by now
  } finally {
    limit.clear();
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUncaught);
    http.Server.prototype.close = realClose;
    fault.restore();
    servers.restore();
  }
  return { outcome, uncaught, servers, fault };
}

test('#552 a failed lock.json write after listen rejects the start with that error and closes the server', async () => {
  const dir = createOwnedTempDir('relay-lock-write-552');
  const port = await freePort();
  const { outcome, uncaught, servers, fault } = await startFailing({ port, dir });
  try {
    assert.deepEqual(uncaught, [], 'the failure is not thrown out of the listen callback');
    assert.equal(outcome.pending, undefined, 'the start promise settles');
    assert.equal(outcome.resolved, undefined, 'a relay without lock.json is not handed out');
    assert.equal(fault.thrown.length, 1);
    assert.equal(outcome.rejected, fault.thrown[0], 'the rejection is the write failure itself');
    assert.equal(servers.made.length, 1);
    // (That the rejection waits for the close is pinned by the next test, which reads a close error at the moment of rejection.)
    assert.equal(outcome.closedAtRejection, true, 'the server has finished closing when the start is rejected');
    assert.equal(servers.made[0].listening, false);
    assert.equal(await rebind(port), true, 'the port is free again');
    assert.equal(fs.existsSync(path.join(dir, 'lock.json')), false, 'no lock.json is left');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temporary file is left');
  } finally {
    servers.closeLeft();
  }
});

test('#552 the rejection is the write failure even when closing the server fails too', async () => {
  const dir = createOwnedTempDir('relay-lock-write-552');
  const port = await freePort();
  const { outcome, uncaught, servers, fault } = await startFailing({ port, dir, closeFails: true });
  try {
    assert.deepEqual(uncaught, []);
    assert.equal(outcome.pending, undefined, 'the start promise settles');
    assert.equal(outcome.rejected, fault.thrown[0], 'the original error is not replaced by the close error');
    // Read at the moment of the rejection, not later: a start that rejected without waiting for the close would not have it yet.
    assert.equal(outcome.closeErrorAtRejection, 'close boom', 'the close was waited for, and its error is kept beside the original');
    assert.equal(servers.made[0].listening, false);
    assert.equal(await rebind(port), true);
  } finally {
    servers.closeLeft();
  }
});

test('#552 after a failed start the same directory and port start normally and write lock.json', async () => {
  const dir = createOwnedTempDir('relay-lock-write-552');
  const port = await freePort();
  const { outcome, servers } = await startFailing({ port, dir });
  servers.closeLeft();
  assert.ok(outcome.rejected, 'the first start failed');
  const startedAfter = Date.now();
  const relay = await startServer({ gameDir: dir, port, token: TOKEN });
  try {
    assert.equal(relay.port, port);
    assert.equal(relay.server.listenerCount('error'), 0, 'the start-only error listener is gone once the relay is up');
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'lock.json'), 'utf8'));
    assert.deepEqual(Object.keys(lock), ['serverPid', 'port', 'sessionToken', 'startedAt'], 'an unmanaged relay writes exactly these fields');
    assert.deepEqual([lock.serverPid, lock.port, lock.sessionToken], [process.pid, port, TOKEN]);
    assert.match(lock.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Date.parse(lock.startedAt) >= startedAfter - 1000 && Date.parse(lock.startedAt) <= Date.now() + 1000, lock.startedAt);
  } finally {
    await relay.close();
  }
  // A relay under a control protocol states it first.
  const managed = await startServer({ gameDir: dir, port, token: TOKEN, controlProtocolVersion: 1 });
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'lock.json'), 'utf8'));
    assert.deepEqual(Object.keys(lock), ['serverPid', 'controlProtocolVersion', 'port', 'sessionToken', 'startedAt']);
    assert.equal(lock.controlProtocolVersion, 1);
  } finally {
    await managed.close();
  }
});

// The relay as a program, whose rename onto lock.json fails: before the file is there, or after.
async function runFailingRelay({ dir, store, port, token, renamed = false }) {
  const preload = path.join(dir, 'fail-lock-writes.cjs');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const real = fs.renameSync;',
    'fs.renameSync = function renameSync(from, to, ...rest) {',
    `  if (${renamed}) real.call(this, from, to, ...rest);`,
    "  if (path.basename(String(to)) === 'lock.json') throw Object.assign(new Error('EIO: injected lock.json write failure'), { code: 'EIO', syscall: 'rename' });",
    `  if (!${renamed}) return real.call(this, from, to, ...rest);`,
    '};',
    '',
  ].join('\n'));
  const child = spawn(process.execPath, ['--require', preload, SERVER_JS, '--game-dir', store, '--port', String(port), '--token', token], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  registerOwnedProcess(child, 'relay-lock-write-552-cli');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const limit = deadline(20_000, { timeout: true });
  const ended = await Promise.race([
    new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal }))),
    limit.promise.then((value) => { child.kill('SIGTERM'); return value; }),
  ]);
  limit.clear();
  return { ended, stdout, stderr, pid: child.pid };
}

test('#552 run as a program, a failed lock.json write ends the process with code 1 and frees the port', async () => {
  const dir = createOwnedTempDir('relay-lock-write-552');
  const port = await freePort();
  const store = path.join(dir, 'store');
  const { ended, stdout, stderr } = await runFailingRelay({ dir, store, port, token: TOKEN });
  assert.deepEqual(ended, { code: 1, signal: null }, `stdout: ${stdout} stderr: ${stderr}`);
  assert.equal(stdout.includes('listening'), false, 'a relay that could not write its lock does not say it is listening');
  assert.match(stderr, /EIO: injected lock\.json write failure/);
  assert.equal(await rebind(port), true);
  assert.equal(fs.existsSync(path.join(store, 'lock.json')), false);
});

// #563: a write that fails after its rename leaves lock.json behind, naming a relay that has ended. The product always runs the
// relay as a process of its own, so that pid is dead and the loop's rule for a dead relay takes the file away.
test('#563 a lock.json left by a relay that failed after the rename does not stop the next start of the game', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
  const failed = await runFailingRelay({
    dir: createOwnedTempDir('relay-lock-write-552'), store: gameDir, port: 0, token: init.sessionToken, renamed: true,
  });
  assert.deepEqual(failed.ended, { code: 1, signal: null }, failed.stderr);
  const left = readJson(path.join(gameDir, 'lock.json'));
  assert.deepEqual([left.serverPid, left.sessionToken], [failed.pid, init.sessionToken], 'the failed relay left its lock');
  // The system may hand that pid out again at once (Windows does), and a lock naming a live pid is rightly kept. A pid that no
  // process can have stands for the dead one.
  writeJsonAtomic(path.join(gameDir, 'lock.json'), { ...left, serverPid: NO_SUCH_PID });

  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop().catch(() => {}));
  assert.equal((await loop.resume()).phase, 'playing');
  const lock = readJson(path.join(gameDir, 'lock.json'));
  assert.equal(lock.serverPid, loop.serverPid, 'the lock names the new relay');
  assert.notEqual(lock.startedAt, left.startedAt, 'and is not the one that was left');
  assert.equal((await fetch(`http://127.0.0.1:${lock.port}/api/health`, { headers: { connection: 'close' } })).status, 200);
});

test('#563 closing the relay ends an open long poll at once and clears its timer', async () => {
  const WAIT_MS = 98_765; // no other timer of this process has it
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = [];
  const cleared = new Set();
  globalThis.setTimeout = function setTimeoutWatched(callback, ms, ...rest) {
    const timer = real.setTimeout.call(this, callback, ms, ...rest);
    if (ms === WAIT_MS) timers.push(timer);
    return timer;
  };
  globalThis.clearTimeout = function clearTimeoutWatched(timer) { cleared.add(timer); return real.clearTimeout.call(this, timer); };
  let relay;
  try {
    relay = await startServer({ gameDir: createOwnedTempDir('relay-close-563'), port: 0, token: TOKEN });
    const ended = new Promise((resolve) => {
      http.get(`http://127.0.0.1:${relay.port}/api/wait-action?token=${TOKEN}&expectDecisionId=d-1-preflop-0&timeoutMs=${WAIT_MS}`, (res) => {
        res.resume();
        res.once('end', () => resolve(`answered ${res.statusCode}`));
      }).once('error', (error) => resolve(error.code));
    });
    for (let n = 0; n < 500 && timers.length === 0; n += 1) await sleep(10);
    assert.equal(timers.length, 1, 'the long poll waits');
    assert.equal(cleared.has(timers[0]), false);

    const closing = relay.close();
    assert.equal(cleared.has(timers[0]), true, 'its timer is cleared by the close itself');
    const limit = deadline(5_000, 'still open');
    assert.equal(await Promise.race([ended, limit.promise]), 'ECONNRESET', 'the waiting client is cut off, not answered');
    assert.equal(await Promise.race([closing.then(() => 'closed'), limit.promise]), 'closed');
    limit.clear();
  } finally {
    Object.assign(globalThis, real);
    for (const timer of timers) clearTimeout(timer);
    relay?.server.closeAllConnections();
  }
});

test('#563 startedAt is the clock to the millisecond', async (t) => {
  const at = '2026-03-04T05:06:07.089Z';
  const dir = createOwnedTempDir('relay-started-at-563');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  const relay = await startServer({ gameDir: dir, port: 0, token: TOKEN });
  try { assert.equal(readJson(path.join(dir, 'lock.json')).startedAt, at); }
  finally { await relay.close(); }
});

// The hint evidence is read beside the start, and a start that fails does not wait for it.
test('#563 a start that fails leaves no unhandled rejection when the hint initialization fails too', async () => {
  const cases = [
    ['no engine state', () => {}],
    ['a state that is not JSON', (dir) => fs.writeFileSync(path.join(dir, 'state.json'), '{not json')],
    ['a state that is a directory', (dir) => fs.mkdirSync(path.join(dir, 'state.json'))],
    ['no reference source', (dir) => fs.writeFileSync(path.join(dir, 'state.json'),
      JSON.stringify({ sessionToken: TOKEN, config: { hintContractVersion: 1, hints: 'on' } }))],
  ];
  for (const [label, arrange] of cases) {
    const dir = createOwnedTempDir('relay-hint-563');
    arrange(dir);
    const { outcome, uncaught, servers, fault } = await startFailing({ port: 0, dir });
    servers.closeLeft();
    assert.equal(fault.thrown.length, 1, label);
    assert.equal(outcome.rejected, fault.thrown[0], `${label}: the start is rejected with the write failure`);
    assert.deepEqual(uncaught, [], label);
  }
});
