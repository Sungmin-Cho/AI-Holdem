// #546: the loop's own reads of lock.json meet a FIFO there without waiting on it. The publisher answers NO_LOCK for such a file, and
// the loop then looks at the same path, so a blocking open would only move the wait into the loop. The loop runs in a child here:
// an open that blocks stops its whole process, and the bound below is what ends it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  initGame, readJson, startExternalServer, terminateIfAlive, tmpGame, writeLoopStateFixture,
} from './helpers/game-loop-fixtures.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { readRegularFile } from '../shared/platform-files.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const url = (relative) => JSON.stringify(pathToFileURL(path.resolve(HERE, relative)).href);
// Above what may come before the swap is given: start-time reads (10s each), the listener check (5s), two requests (5s each).
const BOUND_MS = 60_000;

// Resumes the game and prints the code it was refused with. `swapAt` puts a FIFO at lock.json: 'before' the loop looks, once it has
// pinned the file ('pinned': at the first start-time read of the relay it names), or between the lstat and the open of a later check ('lstat').
function resumeWithFifo(gameDir, swapAt, relayPid) {
  const script = path.join(createOwnedTempDir('server-lock-fifo-546'), 'resume.mjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { createGameLoop } from ${url('../tools/game-loop.js')};
    import { serverProcessStartTime } from ${url('../engine/state.js')};
    import { makeAdapter, resolverFor } from ${url('./helpers/game-loop-fixtures.mjs')};
    const [gameDir, lockPath, swapAt, relayPid] = process.argv.slice(2);
    let swapped = false;
    let pinned = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      fs.rmSync(lockPath, { force: true });
      execFileSync('mkfifo', [lockPath]);
    };
    const lstat = fs.lstatSync;
    fs.lstatSync = function lstatSync(file, ...rest) {
      const stat = lstat.call(this, file, ...rest);
      if (swapAt === 'lstat' && pinned && file === lockPath) swap();
      return stat;
    };
    if (swapAt === 'before') swap();
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0,
      processStartTime: (pid) => {
        if (pid === Number(relayPid)) {
          pinned = true;
          if (swapAt === 'pinned') swap();
        }
        return serverProcessStartTime(pid);
      } } });
    const code = await loop.resume().then(() => 'RESUMED', (error) => error.code ?? String(error));
    fs.writeSync(1, JSON.stringify({ code, swapped }));
    process.exit(0);
  `);
  return new Promise((resolve) => {
    execFile(process.execPath, [script, gameDir, path.join(gameDir, 'lock.json'), swapAt, String(relayPid)],
      { encoding: 'utf8', timeout: BOUND_MS, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error) resolve({ code: error.killed ? 'STUCK' : 'FAILED', stderr });
        else resolve(JSON.parse(stdout));
      });
  });
}

for (const [swapAt, code] of [['before', 'BAD_SERVER_LOCK'], ['pinned', 'SERVER_LOCK_REPLACED'], ['lstat', 'SERVER_LOCK_REPLACED']]) {
  test(`#546 a FIFO at lock.json (${swapAt}) is refused by the loop at once`, { skip: process.platform === 'win32' ? 'POSIX FIFO' : false }, async (t) => {
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
    const external = await startExternalServer(gameDir, init.sessionToken);
    t.after(() => terminateIfAlive(external.child));
    assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, external.child.pid);

    assert.deepEqual(await resumeWithFifo(gameDir, swapAt, external.child.pid), { code, swapped: true });

    assert.equal(fs.lstatSync(path.join(gameDir, 'lock.json')).isFIFO(), true, 'the entry is left in place');
    assert.doesNotThrow(() => process.kill(external.child.pid, 0), 'the relay was not signalled');
  });
}

// A FIFO with a writer opens at once and may never end: it is refused for what it is, with nothing read from it.
test('#546 a FIFO that has a writer is refused before anything is read from it', { skip: process.platform === 'win32' ? 'POSIX FIFO' : false }, (t) => {
  const file = path.join(createOwnedTempDir('server-lock-fifo-546'), 'lock.json');
  execFileSync('mkfifo', [file]);
  const writer = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  t.after(() => fs.closeSync(writer));
  fs.writeSync(writer, '{}');
  assert.throws(() => readRegularFile(file), { code: 'NOT_REGULAR_FILE' });
  const left = Buffer.alloc(8);
  assert.equal(left.toString('utf8', 0, fs.readSync(writer, left)), '{}');
});
