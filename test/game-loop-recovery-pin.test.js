// A publish recovery opens lock.json, holds it, and lends it to the relay check. When that check has to start a new relay it
// closes what it was lent and opens the new lock.json in its place, and a failure from there on must close that one too: the
// loop may live in the app's process, where a descriptor left open stays until the app ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  WIN32_SCALE, finalizingLoop, makeCoachAdapter, seedFinishedGame, tmpGame,
} from './helpers/game-loop-fixtures.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// Returns once nothing listens on the port: the relay that takes the ended one's place asks for the same port.
const WAIT_UNTIL_FREE = `
  const net = require('node:net');
  const look = () => {
    const socket = net.connect(Number(process.argv[1]), '127.0.0.1');
    socket.on('connect', () => { socket.destroy(); setTimeout(look, 20); });
    socket.on('error', () => process.exit(0));
  };
  look();
`;

// Every descriptor of lock.json this process has open.
function watchDescriptors(t, lockPath) {
  const open = new Set();
  const { openSync, closeSync } = fs;
  const seen = { open, opened: 0 };
  fs.openSync = function (file, ...rest) {
    const fd = openSync.call(this, file, ...rest);
    if (file === lockPath) { open.add(fd); seen.opened += 1; }
    return fd;
  };
  fs.closeSync = function (fd) {
    closeSync.call(this, fd);
    open.delete(fd);
  };
  t.after(() => { Object.assign(fs, { openSync, closeSync }); });
  return seen;
}

// A finished game whose every publication fails on the way to the relay, so the loop goes to its publish recovery.
async function recoveringLoop(t, d9Checkpoint) {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const shim = path.join(createOwnedTempDir('holdem-recovery-pin'), 'publish-shim.cjs');
  fs.writeFileSync(shim, "process.stdout.write(JSON.stringify({ ok: false, code: 'PUBLISH_FAILED', message: 'relay unreachable' }) + '\\n');\nprocess.exitCode = 1;\n");
  const lockPath = path.join(gameDir, 'lock.json');
  const descriptors = watchDescriptors(t, lockPath);
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper: makeCoachAdapter(), loopOpts: { publishCliPath: shim, d9Checkpoint },
  });
  await loop.resume();
  assert.ok(Number.isInteger(loop.serverPid), 'the loop started its relay');
  assert.equal(descriptors.open.size, 0, 'the start left none open');
  return { loop, descriptors, lockPath };
}

test('a publish recovery that fails on the relay it just started leaves no descriptor of lock.json open', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  let ended = null;
  let refused = 0;
  const { kill } = process;
  process.kill = function (pid, signal) {
    if (ended !== null && pid === ended && signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return kill.call(this, pid, signal);
  };
  t.after(() => { process.kill = kill; });
  // The relay answers the recovery's health request and ends before it is looked at again. The new one answers that it is
  // healthy and then not the request that proves its token, which comes after its lock.json was opened.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (ended !== null && new URL(String(url)).pathname !== '/api/health') {
      refused += 1;
      return Promise.reject(new TypeError('fetch failed'));
    }
    return realFetch(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const reached = [];
  let openedBefore = null;
  const { loop, descriptors, lockPath } = await recoveringLoop(t, (name) => {
    reached.push(name);
    if (name === 'after-health' && ended === null) {
      const { port } = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const pid = loop.serverPid;
      kill.call(process, pid, 'SIGKILL');
      execFileSync(process.execPath, ['-e', WAIT_UNTIL_FREE, String(port)], { timeout: 20_000 * WIN32_SCALE });
      ended = pid;
    }
    if (name === 'before-spawn') openedBefore = descriptors.opened;
  });
  const first = loop.serverPid;
  const failed = await loop.run().then(() => null, (error) => error);
  assert.equal(failed?.code, 'SERVER_AUTH_UNAVAILABLE', String(failed?.stack ?? failed));
  assert.ok(reached.includes('before-retire-existing'), 'the lock it was lent was retired, not found missing');
  assert.ok(reached.includes('before-spawn') && loop.serverPid !== first, 'a new relay was started');
  assert.ok(refused > 0 && descriptors.opened > openedBefore, 'it failed after the new lock.json was opened');
  await loop.requestStop();
  assert.deepEqual([...descriptors.open], []);
});

test('a publish recovery that keeps its relay closes the descriptor it lent, and only once it is done with it', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  let held = null;
  const { loop, descriptors } = await recoveringLoop(t, (name) => {
    if (name === 'after-verified-reuse') held = descriptors.open.size;
  });
  const first = loop.serverPid;
  const failed = await loop.run().then(() => null, (error) => error);
  assert.equal(failed?.code, 'RETRY_BINDING_REQUIRED', String(failed?.stack ?? failed));
  assert.equal(loop.serverPid, first, 'the relay was kept');
  assert.equal(held, 1, 'the recovery still holds it after the check');
  await loop.requestStop();
  assert.deepEqual([...descriptors.open], []);
});
