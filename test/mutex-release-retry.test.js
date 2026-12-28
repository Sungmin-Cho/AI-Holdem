// #578: a short mutex whose release failed with anything but a Windows sharing refusal (engine/state.js). The error is
// thrown at once, as it always was; before, nothing else happened, so the lock named this live process — which no process
// could take, this one included — until it exited. Now the lock is also left for this process to finish, as a refused one
// is (#362, test/mutex-release.test.js): its next acquire takes it back, and the timer tries the removal a bounded number
// of turns.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { skipOnWin32, spawnSleeper } from './helpers/platform.js';
import { withNamedLock, withMutation, runExclusive } from '../engine/state.js';
import { labGate, restartGuard, startDrill, withDrillLock } from '../tools/drill-cli.js';

const STATE_HREF = new URL('../engine/state.js', import.meta.url).href;
const NAME = 'drill.lock.d';
const TURNS = 12; // the timer's bound (UNFINISHED_ODD_TURNS)
const coded = (code) => Object.assign(new Error(`refused (${code})`), { code });
const absent = (file) => { try { fs.lstatSync(file); return false; } catch (error) { return error.code === 'ENOENT'; } };
const pidIn = (dir) => { try { return fs.readFileSync(path.join(dir, 'pid'), 'utf8'); } catch (error) { return error.code; } };
const identityOf = (file) => { try { const st = fs.statSync(file, { bigint: true }); return { dev: st.dev, ino: st.ino }; } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const outcomeOf = async (call) => { try { return await call(); } catch (error) { return `failed ${error.code ?? error.message}`; } };
const root = () => createOwnedTempDir('holdem-mutex-retry');

// A pid file removal that fails `times` times with `code`, keeping every error it threw and every file it removed.
function failingUnlink(code = 'EIO', { times = 1, platform } = {}) {
  const state = { left: times, thrown: [], removed: [], hooks: { ...(platform && { platform }) } };
  state.hooks.unlinkPid = (file) => {
    assert.ok(state.thrown.length < 1000, 'tried without end'); // not a refusal: ends a release that waits on a driven clock
    if (state.left > 0) { state.left -= 1; state.thrown.push(coded(code)); throw state.thrown.at(-1); }
    fs.unlinkSync(file);
    state.removed.push(file);
  };
  return state;
}

// The engine's timer in the test's hands: while `run` goes on every setTimeout is kept, not started. `turn()` runs the
// one waiting; the engine keeps at most one. `runDown()` runs them until none is waiting, which has to come to an end.
async function withTimers(run) {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = [];
  globalThis.setTimeout = (fn, delay) => {
    const timer = { fn, delay, held: true, state: 'waiting', unref() { timer.held = false; return timer; }, ref() { timer.held = true; return timer; } };
    timers.push(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => { if (timer?.state) timer.state = 'cleared'; else real.clear(timer); };
  const waiting = () => timers.filter((timer) => timer.state === 'waiting');
  const turn = () => {
    const [timer, ...more] = waiting();
    assert.ok(timer && more.length === 0, `${more.length + (timer ? 1 : 0)} timers are waiting`);
    timer.state = 'fired';
    timer.fn();
    return timer.delay;
  };
  const runDown = () => { for (let i = 0; waiting().length > 0; i += 1) { assert.ok(i < 100, 'the timer goes on for good'); turn(); } };
  try { return await run({ timers, waiting, turn, runDown }); } finally {
    // Nothing of this test is left to a timer that will never fire: what is still waiting is run down.
    try { for (let i = 0; waiting().length > 0 && i < 100; i += 1) turn(); } finally {
      globalThis.setTimeout = real.set;
      globalThis.clearTimeout = real.clear;
    }
  }
}

// The synchronous waits the engine makes while `call` runs, in ms (it waits on Atomics.wait).
async function waitsDuring(call) {
  const real = Atomics.wait;
  const waits = [];
  Atomics.wait = (...args) => { waits.push(args[3]); return real.apply(Atomics, args); };
  try { await call(); } finally { Atomics.wait = real; }
  return waits;
}

// The engine's clock and its synchronous wait in the test's hands: the clock moves by what is waited, by what the test
// adds to it, and by nothing else.
async function withClock(run) {
  const clock = { ms: 1000, waits: [] };
  const wait = Atomics.wait;
  const now = mock.method(performance, 'now', () => clock.ms);
  Atomics.wait = (...args) => { clock.waits.push(args[3]); clock.ms += args[3]; return 'timed-out'; };
  try { return await run(clock); } finally { Atomics.wait = wait; now.mock.restore(); }
}

// Every removal of the directory `dir` refused with `code` while `call` runs; how many there were.
async function refusedRmdirs(dir, code, call) {
  const real = fs.rmdirSync;
  let tries = 0;
  fs.rmdirSync = (file, ...rest) => {
    if (file !== dir) return real(file, ...rest);
    tries += 1;
    throw coded(tries < 1000 ? code : 'tried without end');
  };
  try { await call(); } finally { fs.rmdirSync = real; }
  return tries;
}

// What another process gets when it asks for the lock once.
async function takeFromAnotherProcess(dir) {
  const script = `import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
try { await withNamedLock(process.argv[1], ${JSON.stringify(NAME)}, () => {}, { timeoutMs: 0 }); process.stdout.write('acquired'); }
catch (error) { process.stdout.write('failed ' + (error.code ?? error.message)); }`;
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' }), 'mutex taker');
  let out = '', err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  assert.equal(await new Promise((resolve) => { child.on('close', resolve); }), 0, err);
  return out;
}

test('#578: the drill lock whose release failed once is taken again by the same process, through the real drill functions', async () => {
  for (const [label, again] of [
    ['the lab\'s gate, tried once', (store) => labGate(store, {}).then(() => 'entered')],
    ['a drill operation', (store) => withDrillLock(store, async () => 'entered')],
    ['the restart guard, tried once', (store) => restartGuard(store, { commit: async () => {} }).then(() => 'entered')],
  ]) {
    await withTimers(async ({ timers }) => { // the timer never fires here: the acquire alone does it
      const store = root();
      const dir = path.join(store, '.training', NAME);
      const unlink = failingUnlink();
      await assert.rejects(labGate(store, { lockHooks: unlink.hooks }), (error) => error === unlink.thrown[0], label);
      assert.equal(pidIn(dir), String(process.pid), `${label}: the lock was not left`);
      assert.equal(await outcomeOf(() => again(store)), 'entered', label);
      assert.equal(absent(dir), true, `${label}: the lock directory remains`);
      assert.equal(timers.every((timer) => timer.state !== 'fired'), true);
    });
  }
});

test('#578: the lab\'s gate says what the drill session says once its lock is taken back: an open measured run keeps it shut', async () => {
  await withTimers(async () => {
    const store = root();
    await startDrill(store, { mode: 'assessment', idempotencyKey: randomUUID(), spotKey: '6max-100bb-btn-rfi-unopened', handClass: 'AJo' });
    const unlink = failingUnlink();
    // The release's error stands in the place of the gate's own refusal, as it always did.
    await assert.rejects(labGate(store, { lockHooks: unlink.hooks }), (error) => error === unlink.thrown[0]);
    assert.equal(await outcomeOf(() => labGate(store, {})), 'failed GRID_LOCKED');
    assert.equal(absent(path.join(store, '.training', NAME)), true);
  });
});

test('#578: whichever way the release fails, its error is thrown at once as that very object, and the next acquire of this process takes the lock back', async () => {
  const sharing = ['EPERM', 'EBUSY', 'EACCES'];
  const cases = [];
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const code of ['EIO', 'EROFS', ...(platform === 'win32' ? [] : sharing)]) {
      for (const at of ['the look at the directory', 'the look at the pid file', 'the removal']) cases.push([platform, code, at]);
    }
  }
  cases.push(['win32', 'EIO', 'the removal, after a sharing refusal']);
  for (const [platform, code, at] of cases) {
    const label = `${platform} ${code} at ${at}`;
    await withTimers(async ({ timers }) => {
      const store = root();
      const dir = path.join(store, NAME);
      let armed = false, thrown = null, refused = 0, removals = 0;
      const fail = () => { armed = false; thrown = coded(code); throw thrown; };
      const hooks = { platform,
        identity(file) {
          if (armed && ((at === 'the look at the directory' && file === dir) || (at === 'the look at the pid file' && file === path.join(dir, 'pid')))) fail();
          return identityOf(file);
        },
        unlinkPid(file) {
          removals += 1;
          if (armed && at === 'the removal, after a sharing refusal' && refused === 0) { refused += 1; throw coded('EBUSY'); }
          if (armed && at.startsWith('the removal')) fail();
          fs.unlinkSync(file);
        } };
      const waits = await waitsDuring(() => assert.rejects(withNamedLock(store, NAME, () => { armed = true; }, { hooks }), (error) => error === thrown && error.code === code, label));
      // Thrown where it failed: no other attempt and no wait of the release's own, but for the one a sharing refusal had.
      assert.deepEqual([waits, removals], at.startsWith('the look') ? [[], 0] : at === 'the removal' ? [[], 1] : [[20], 2], label);
      assert.deepEqual([armed, pidIn(dir)], [false, String(process.pid)], label);
      assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => pidIn(dir), { hooks, timeoutMs: 0 })), String(process.pid), label);
      assert.equal(absent(dir), true, label);
      assert.deepEqual(timers.map((timer) => timer.held), [false], `${label}: one timer, which does not hold the process`);
    });
  }
});

test('#578: every wrapper leaves the lock to its next acquire; a release that fails again leaves it again', async () => {
  const wrappers = [
    ['withMutation', '.mutex', (store, hooks) => withMutation(store, (state) => ({ state: { ...state, n: (state?.n ?? 0) + 1 } }), { hooks, timeoutMs: 0 }).state.n],
    ['runExclusive', '.mutex', (store, hooks) => runExclusive(store, () => 'entered', { hooks, timeoutMs: 0 })],
    ['withNamedLock', NAME, (store, hooks) => withNamedLock(store, NAME, async () => 'entered', { hooks, timeoutMs: 0 })],
  ];
  for (const [label, name, call] of wrappers) {
    await withTimers(async () => {
      const store = root();
      fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify({ stateVersion: 0 }));
      const unlink = failingUnlink('EIO', { times: 3 });
      const seen = [];
      for (let round = 0; round < 4; round += 1) seen.push(await outcomeOf(() => call(store, unlink.hooks)));
      // withMutation: each section ran and was saved, though its release failed (as before).
      assert.deepEqual(seen, ['failed EIO', 'failed EIO', 'failed EIO', label === 'withMutation' ? 4 : 'entered'], label);
      assert.equal(absent(path.join(store, name)), true, label);
    });
  }
});

test('#578: a synchronous caller that catches the release\'s error has the lock back in the same turn', async () => {
  for (const [label, call] of [
    ['withMutation', (store, hooks) => withMutation(store, (state) => ({ state: { ...state, n: (state?.n ?? 0) + 1 } }), { hooks, timeoutMs: 0 }).state.n],
    ['runExclusive', (store, hooks) => runExclusive(store, () => 2, { hooks, timeoutMs: 0 })],
  ]) {
    await withTimers(() => {
      const store = root();
      fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify({ stateVersion: 0 }));
      const unlink = failingUnlink();
      assert.throws(() => call(store, unlink.hooks), (error) => error === unlink.thrown[0], label);
      assert.equal(call(store, unlink.hooks), 2, label); // nothing awaited in between
      assert.equal(absent(path.join(store, '.mutex')), true, label);
    });
  }
});

test('#578: with no acquire of this process, the timer finishes the release, and another process has the lock', async () => {
  await withTimers(async ({ timers, waiting, turn }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const unlink = failingUnlink('EIO', { times: 2 });
    await assert.rejects(withNamedLock(store, NAME, () => {}, { hooks: unlink.hooks }), { code: 'EIO' });
    assert.equal(await takeFromAnotherProcess(store), 'failed LOCKED');
    assert.equal(turn(), 250);
    assert.equal(pidIn(dir), String(process.pid), 'the second failure left it as it was');
    assert.equal(turn(), 500);
    assert.deepEqual([absent(dir), unlink.removed.length, waiting().length], [true, 1, 0], 'finished, and nothing is scheduled any more');
    assert.equal(timers.every((timer) => !timer.held), true);
    assert.equal(await takeFromAnotherProcess(store), 'acquired');
  });
});

test('#578: the timer gives up after a bounded number of turns — a sharing code is one like any other where there is no sharing refusal — and the lock still comes back to this process', async () => {
  for (const [platform, code, at] of [['linux', 'EIO', 'removal'], ['linux', 'EACCES', 'removal'], ['darwin', 'EPERM', 'removal'], ['linux', 'EBUSY', 'removal'], ['darwin', 'EACCES', 'look'], ['win32', 'EIO', 'removal']]) {
    const label = `${platform} ${code} at the ${at}`;
    await withTimers(async ({ waiting, turn }) => {
      const store = root();
      const dir = path.join(store, NAME);
      let armed = false, tries = 0;
      const refuse = () => { tries += 1; throw coded(code); };
      const hooks = { platform,
        identity(file) { if (armed && at === 'look' && file === dir) refuse(); return identityOf(file); },
        unlinkPid(file) { if (armed && at === 'removal') refuse(); fs.unlinkSync(file); } };
      await assert.rejects(withNamedLock(store, NAME, () => { armed = true; }, { hooks }), { code }, label);
      assert.equal(tries, 1, label);
      const delays = [];
      while (waiting().length > 0 && delays.length < 50) delays.push(turn());
      assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, ...Array(TURNS - 5).fill(5000)], label);
      assert.equal(tries, 1 + TURNS, label);
      assert.equal(pidIn(dir), String(process.pid), label);
      armed = false;
      assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'back', { hooks, timeoutMs: 0 })), 'back', label);
      assert.equal(absent(dir), true, label);
    });
  }
});

test('#578: the bound is the same for a caller that passes no hooks', async () => {
  // A sharing code where there is no sharing refusal; on Windows itself another one (a sharing code would be deferred).
  const code = process.platform === 'win32' ? 'EIO' : 'EBUSY';
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const real = fs.unlinkSync;
    let tries = 0;
    fs.unlinkSync = (file) => { if (file !== path.join(dir, 'pid')) return real(file); tries += 1; throw coded(code); };
    try {
      await assert.rejects(withNamedLock(store, NAME, () => {}), { code });
      for (let i = 0; i < TURNS; i += 1) turn();
      assert.deepEqual([tries, waiting().length, pidIn(dir)], [1 + TURNS, 0, String(process.pid)]);
    } finally { fs.unlinkSync = real; }
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'back', { timeoutMs: 0 })), 'back');
    assert.equal(absent(dir), true);
  });
});

test('#578: two locks left together are both tried on every turn, and given up together', async () => {
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const unlinks = [failingUnlink('EROFS', { times: Infinity }), failingUnlink('EROFS', { times: Infinity })];
    const names = [NAME, 'other.lock.d'];
    for (const [i, name] of names.entries()) await assert.rejects(withNamedLock(store, name, () => {}, { hooks: unlinks[i].hooks }), { code: 'EROFS' });
    for (let i = 1; i <= TURNS; i += 1) {
      assert.equal(waiting().length, 1, `before turn ${i}`);
      turn();
      assert.deepEqual(unlinks.map((unlink) => unlink.thrown.length), [1 + i, 1 + i], `turn ${i}`);
    }
    assert.equal(waiting().length, 0);
    for (const [i, name] of names.entries()) {
      unlinks[i].left = 0;
      assert.equal(await outcomeOf(() => withNamedLock(store, name, () => 'back', { hooks: unlinks[i].hooks, timeoutMs: 0 })), 'back');
      assert.equal(absent(path.join(store, name)), true);
    }
  });
});

test('#578: a release that fails again after its take-back is tried 250 ms later, whatever the last one had come to wait for', async () => {
  await withClock(() => withTimers(async ({ timers, waiting, turn }) => {
    const store = root();
    const unlink = failingUnlink('EIO', { times: Infinity });
    const fail = () => assert.rejects(withNamedLock(store, NAME, () => {}, { hooks: unlink.hooks, timeoutMs: 0 }), { code: 'EIO' });
    await fail();
    for (let i = 0; i < 5; i += 1) turn();
    const [late] = waiting();
    assert.equal(late.delay, 5000);
    await fail();
    assert.deepEqual([late.state, waiting().map((timer) => [timer.delay, timer.held])], ['cleared', [[250, false]]]);
    const delays = [];
    while (waiting().length > 0 && delays.length < 50) delays.push(turn());
    assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, ...Array(TURNS - 5).fill(5000)]);
    unlink.left = 0;
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'back', { hooks: unlink.hooks, timeoutMs: 0 })), 'back');
    assert.equal(timers.filter((timer) => timer.state === 'waiting').length, 0);
  }));
});

test('#578: a lock left while the timer waits for another does not put that turn off', async () => {
  await withClock((clock) => withTimers(async ({ waiting, turn }) => {
    const store = root();
    const unlinks = [failingUnlink('EIO', { times: 2 }), failingUnlink('EIO', { times: 2 })];
    const names = [NAME, 'other.lock.d'];
    await assert.rejects(withNamedLock(store, names[0], () => {}, { hooks: unlinks[0].hooks }), { code: 'EIO' });
    const [first] = waiting(); // due at 250 ms
    clock.ms += 200;
    await assert.rejects(withNamedLock(store, names[1], () => {}, { hooks: unlinks[1].hooks }), { code: 'EIO' });
    assert.deepEqual([first.state, waiting().length], ['waiting', 1], 'its turn was put off');
    clock.ms += 50;
    turn();
    assert.deepEqual(unlinks.map((unlink) => unlink.thrown.length), [2, 2]);
    turn();
    assert.deepEqual([names.map((name) => absent(path.join(store, name))), waiting().length], [[true, true], 0]);
  }));
});

test('#578: a lock whose pid file is found gone does not end the turn for the next one', async (t) => {
  if (skipOnWin32(t, 'the failure is made up after a real removal')) return;
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const gone = path.join(store, NAME), kept = path.join(store, 'other.lock.d');
    await assert.rejects(withNamedLock(store, NAME, () => {}, { hooks: { unlinkPid(file) { fs.unlinkSync(file); throw coded('EIO'); } } }), { code: 'EIO' });
    await assert.rejects(withNamedLock(store, 'other.lock.d', () => {}, { hooks: failingUnlink().hooks }), { code: 'EIO' });
    assert.deepEqual([pidIn(gone), pidIn(kept)], ['ENOENT', String(process.pid)]);
    turn();
    assert.deepEqual([absent(gone), absent(kept), waiting().length], [false, true, 0]);
  });
});

test('#578: a lock directory that cannot be removed once its pid file is gone is not left for later: the error is thrown as it was, but for a Windows sharing refusal', async () => {
  for (const [platform, code, outcome] of [['linux', 'EIO', 'thrown'], ['linux', 'EBUSY', 'thrown'], ['win32', 'EIO', 'thrown'], ['win32', 'EACCES', 'done']]) {
    const label = `${platform} ${code}`;
    await withTimers(async ({ timers }) => {
      const store = root();
      const dir = path.join(store, NAME);
      const real = fs.rmdirSync;
      const error = coded(code);
      let result;
      fs.rmdirSync = (file, ...rest) => { if (file === dir) throw error; return real(file, ...rest); };
      try { result = await withNamedLock(store, NAME, () => 'done', { hooks: { platform } }); }
      catch (thrown) { result = thrown === error ? 'thrown' : thrown; }
      finally { fs.rmdirSync = real; }
      assert.equal(result, outcome, label);
      assert.deepEqual([absent(dir), pidIn(dir), timers.length], [false, 'ENOENT', 0], label);
    });
  }
});

test('#578: on Windows the directory gets what is left of the release\'s 2 s and the section\'s result stands; the timer does not wait for it at all', async () => {
  for (const [code, tries, waits] of [['EBUSY', 2, [20]], ['EPERM', 2, [20]], ['EACCES', 1, []]]) {
    await withClock((clock) => withTimers(async ({ timers, waiting, turn }) => {
      const store = root();
      const dir = path.join(store, NAME);
      const hooks = { platform: 'win32', unlinkPid(file) { clock.ms += 1980; fs.unlinkSync(file); } };
      let result;
      assert.equal(await refusedRmdirs(dir, code, async () => { result = await withNamedLock(store, NAME, () => 'done', { hooks }); }), tries, code);
      assert.deepEqual([result, clock.waits, absent(dir), pidIn(dir), timers.length], ['done', waits, false, 'ENOENT', 0], code);
      // The same refusal of the directory met by the timer, once its pid file could be removed.
      const other = path.join(store, 'other.lock.d');
      await assert.rejects(withNamedLock(store, 'other.lock.d', () => {}, { hooks: failingUnlink('EIO', { platform: 'win32' }).hooks }), { code: 'EIO' }, code);
      clock.waits.length = 0;
      assert.equal(await refusedRmdirs(other, code, turn), 1, `${code}: the timer`);
      assert.deepEqual([clock.waits, absent(other), pidIn(other), waiting().length], [[], false, 'ENOENT', 0], `${code}: the timer`);
    }));
  }
});

test('#578: a lock the timer gave up on stays given up while the timer goes on for another, and a release that fails after its take-back gets a fresh number of turns', async () => {
  await withTimers(async ({ turn, runDown }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const unlink = failingUnlink('EIO', { times: Infinity });
    const fail = () => assert.rejects(withNamedLock(store, NAME, () => {}, { hooks: unlink.hooks, timeoutMs: 0 }), { code: 'EIO' });
    await fail();
    runDown();
    assert.equal(unlink.thrown.length, 1 + TURNS);
    // Another lock, deferred by a sharing refusal, keeps the timer going: the given-up one is not tried with it.
    const other = failingUnlink('EBUSY', { times: Infinity, platform: 'win32' });
    await withNamedLock(store, 'other.lock.d', () => {}, { hooks: other.hooks });
    const refused = other.thrown.length;
    for (let i = 0; i < 3; i += 1) turn();
    assert.deepEqual([other.thrown.length - refused, unlink.thrown.length], [3, 1 + TURNS]);
    other.left = 0;
    runDown();
    assert.equal(absent(path.join(store, 'other.lock.d')), true);
    // Taken back, and its release fails again: the turns start over, no more of them than before.
    await fail();
    runDown();
    assert.equal(unlink.thrown.length, 2 * (1 + TURNS));
    unlink.left = 0;
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'back', { hooks: unlink.hooks, timeoutMs: 0 })), 'back');
    assert.equal(absent(dir), true);
  });
});

test('#578: the release\'s error stands over the critical section\'s own, as it always did, and the lock is left all the same', async () => {
  for (const [label, name, call] of [
    ['withMutation', '.mutex', (store, fn, hooks) => withMutation(store, fn, { hooks })],
    ['runExclusive', '.mutex', (store, fn, hooks) => runExclusive(store, fn, { hooks })],
    ['withNamedLock', NAME, (store, fn, hooks) => withNamedLock(store, NAME, fn, { hooks })],
  ]) {
    await withTimers(async ({ waiting }) => {
      const store = root();
      fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify({ stateVersion: 0 }));
      const unlink = failingUnlink();
      await assert.rejects(async () => call(store, () => { throw new Error('the section failed'); }, unlink.hooks), (error) => error === unlink.thrown[0], label);
      assert.deepEqual([pidIn(path.join(store, name)), waiting().length], [String(process.pid), 1], label);
      assert.equal(await outcomeOf(() => call(store, () => { throw new Error('the section ran'); }, unlink.hooks)), 'failed the section ran', label);
      assert.equal(absent(path.join(store, name)), true, label);
    });
  }
});

test('#578: on Windows, a release that threw after a sharing refusal is tried a bounded number of turns, though every one of them is refused', async () => {
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const codes = ['EBUSY', 'EIO']; // then EBUSY for good
    let tries = 0, held = true;
    const hooks = { platform: 'win32', unlinkPid(file) { if (!held) return fs.unlinkSync(file); tries += 1; throw coded(codes.shift() ?? 'EBUSY'); } };
    await assert.rejects(withNamedLock(store, NAME, () => {}, { hooks }), { code: 'EIO' });
    assert.equal(tries, 2);
    for (let i = 0; i < TURNS; i += 1) turn();
    assert.deepEqual([tries, waiting().length, pidIn(dir)], [2 + TURNS, 0, String(process.pid)]);
    held = false;
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'back', { hooks, timeoutMs: 0 })), 'back');
    assert.equal(absent(dir), true);
  });
});

test('#578: a release deferred by a Windows sharing refusal is still tried past that number of turns, and still not thrown', async () => {
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const unlink = failingUnlink('EBUSY', { times: Infinity, platform: 'win32' });
    assert.equal(await withNamedLock(store, NAME, () => 'done', { hooks: unlink.hooks }), 'done');
    for (let i = 0; i < 2 * TURNS; i += 1) turn();
    assert.equal(waiting().length, 1, 'the timer gave up on a sharing refusal');
    unlink.left = 0;
    turn();
    assert.deepEqual([absent(path.join(store, NAME)), waiting().length], [true, 0]);
  });
  // Every sharing code (deferred at once here: the look after the refusal fails, which leaves the lock to the timer).
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    await withTimers(async ({ waiting, turn }) => {
      const store = root();
      const dir = path.join(store, NAME);
      const unlink = failingUnlink(code, { times: Infinity, platform: 'win32' });
      let looks = 0;
      unlink.hooks.identity = (file) => { if (unlink.thrown.length === 1 && looks++ === 0) throw coded('EMFILE'); return identityOf(file); };
      assert.equal(await withNamedLock(store, NAME, () => 'done', { hooks: unlink.hooks }), 'done', code);
      assert.equal(unlink.thrown.length, 1, code);
      for (let i = 0; i < TURNS + 1; i += 1) turn();
      assert.deepEqual([unlink.thrown.length, waiting().length, pidIn(dir)], [2 + TURNS, 1, String(process.pid)], code);
      unlink.left = 0;
      turn();
      assert.deepEqual([absent(dir), waiting().length], [true, 0], code);
    });
  }
});

test('#578: a Windows sharing refusal is waited for as before: every 20 ms for 2 s, the attempt at 2 s the last one before the lock is left', async () => {
  await withClock((clock) => withTimers(async ({ waiting, turn }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const unlink = failingUnlink('EBUSY', { times: Infinity, platform: 'win32' });
    assert.equal(await withNamedLock(store, NAME, () => 'done', { hooks: unlink.hooks }), 'done');
    assert.deepEqual([clock.waits, unlink.thrown.length], [Array(100).fill(20), 101]);
    assert.deepEqual(waiting().map((timer) => [timer.delay, timer.held]), [[250, false]]);
    unlink.left = 0;
    turn();
    assert.equal(absent(dir), true);
  }));
  // Refused a quarter of a millisecond before the 2 s are over: one more wait, and the attempt after it does it.
  await withClock((clock) => withTimers(async ({ timers }) => {
    const store = root();
    let refused = false;
    const hooks = { platform: 'win32', unlinkPid(file) { if (refused) return fs.unlinkSync(file); refused = true; clock.ms += 1999.75; throw coded('EBUSY'); } };
    assert.equal(await withNamedLock(store, NAME, () => 'done', { hooks }), 'done');
    assert.deepEqual([clock.waits, timers.length, absent(path.join(store, NAME))], [[20], 0, true]);
  }));
});

test('#578: a Windows sharing refusal of the look is one like that of the removal: waited for in the release, not counted in the timer', async () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    for (const at of ['.', 'pid']) {
      const label = `${code} at ${at}`;
      await withClock((clock) => withTimers(async ({ timers, waiting, turn }) => {
        const store = root();
        const dir = path.join(store, NAME);
        let refusals = 0;
        const hooks = { platform: 'win32', identity(file) { if (refusals > 0 && file === path.join(dir, at)) { refusals -= 1; throw coded(code); } return identityOf(file); } };
        assert.equal(await withNamedLock(store, NAME, () => { refusals = 1; return 'done'; }, { hooks }), 'done', label);
        assert.deepEqual([clock.waits, refusals, timers.length, absent(dir)], [[20], 0, 0, true], label);
        // Refused again at the next look: left to the timer, which goes on past its bound for the other failures.
        assert.equal(await withNamedLock(store, NAME, () => { refusals = Infinity; return 'done'; }, { hooks }), 'done', label);
        for (let i = 0; i < TURNS + 1; i += 1) turn();
        assert.deepEqual([waiting().length, pidIn(dir)], [1, String(process.pid)], label);
        refusals = 0;
        turn();
        assert.deepEqual([absent(dir), waiting().length], [true, 0], label);
      }));
    }
  }
});

test('#578: a process whose release keeps failing is not kept alive by the timer', async () => {
  const store = root();
  const script = `import { withNamedLock } from ${JSON.stringify(STATE_HREF)};
const hooks = { unlinkPid() { throw Object.assign(new Error('refused'), { code: 'EIO' }); } };
try { await withNamedLock(process.argv[1], ${JSON.stringify(NAME)}, () => {}, { hooks }); process.stdout.write('released'); }
catch (error) { process.stdout.write(error.code); }`;
  const child = registerOwnedProcess(spawn(process.execPath, ['--input-type=module', '-e', script, store], { stdio: ['ignore', 'pipe', 'inherit'] }), 'failing releaser');
  let out = '';
  let said = 0;
  child.stdout.on('data', (chunk) => { out += chunk; said ||= performance.now(); });
  // Held by the timer it would go on for some 43 s after it said so.
  const limit = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
  const [code, signal] = await new Promise((resolve) => { child.on('close', (...how) => resolve(how)); });
  clearTimeout(limit);
  assert.deepEqual([out, code, signal], ['EIO', 0, null]);
  assert.ok(performance.now() - said < 15_000, 'the timer held the process');
  // The owner is gone: another process takes its lock.
  assert.equal(await takeFromAnotherProcess(store), 'acquired');
});

// Puts another pid file in place of the one in the lock directory. The old one is there until the new one takes its name,
// so the two never share an inode number.
function replacePidFile(dir, pid) {
  fs.writeFileSync(path.join(dir, 'pid.new'), String(pid));
  fs.renameSync(path.join(dir, 'pid.new'), path.join(dir, 'pid'));
}

// Puts a lock naming `pid` where the lock directory is, as another process's acquire would (the directory renamed in).
function replaceLock(dir, pid) {
  fs.rmSync(dir, { recursive: true });
  const tmp = `${dir}.${randomUUID()}`;
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, 'pid'), String(pid));
  fs.renameSync(tmp, dir);
}

test('#578: what is at the path after a failed release is left alone unless it is the very lock this process installed', async (t) => {
  if (skipOnWin32(t, 'the lock is changed by hand')) return;
  const sleeper = registerOwnedProcess(spawnSleeper(60_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  const other = String(sleeper.pid);
  const changes = {
    'another process\'s lock': { change: (dir) => replaceLock(dir, other), left: other },
    'another process\'s lock under both identities of the old one': { change: (dir) => replaceLock(dir, other), left: other, reused: true },
    'the pid file rewritten in place': { change: (dir) => fs.writeFileSync(path.join(dir, 'pid'), other), left: other },
    'another pid file that names this process too': { change: (dir) => replacePidFile(dir, process.pid), left: String(process.pid) },
    'the directory without its pid file': { change: (dir) => fs.unlinkSync(path.join(dir, 'pid')), left: 'ENOENT' },
  };
  for (const [what, { change, left, reused }] of Object.entries(changes)) {
    for (const failedAt of ['removal', 'look']) {
      for (const by of ['the next acquire', 'the timer']) {
        const label = `${what}, failed at the ${failedAt}, met by ${by}`;
        await withTimers(async ({ waiting, turn, runDown }) => {
          const store = root();
          const dir = path.join(store, NAME);
          let armed = false, ids = null, removals = 0;
          const fail = () => { armed = false; throw coded('EIO'); };
          const hooks = {
            identity(file) {
              if (armed && failedAt === 'look' && file === dir) fail();
              return ids?.[file] ?? identityOf(file);
            },
            unlinkPid(file) { if (armed && failedAt === 'removal') fail(); removals += 1; fs.unlinkSync(file); } };
          await assert.rejects(withNamedLock(store, NAME, () => { armed = true; }, { hooks }), { code: 'EIO' }, label);
          const own = { [dir]: identityOf(dir), [path.join(dir, 'pid')]: identityOf(path.join(dir, 'pid')) };
          change(dir);
          if (reused) ids = own;
          if (by === 'the timer') {
            turn();
            assert.equal(waiting().length, 0, `${label}: it goes on`);
          }
          // Judged like any other lock: a live owner's, or a young directory without an owner.
          assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'entered', { hooks, timeoutMs: 0 })), 'failed LOCKED', label);
          assert.deepEqual([removals, absent(dir), pidIn(dir)], [0, false, left], label);
          runDown();
          assert.deepEqual([removals, absent(dir), pidIn(dir)], [0, false, left], `${label}: a later turn touched it`);
          if (left !== 'ENOENT') return;
          // Without an owner it goes stale as any empty lock directory does, 6 s after its last change.
          const old = new Date(Date.now() - 60_000);
          fs.utimesSync(dir, old, old);
          assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'entered', { hooks, timeoutMs: 0 })), 'entered', label);
        });
      }
    }
  }
});

test('#578: the release right after the critical section leaves alone a pid file that is not the one this process installed', async (t) => {
  if (skipOnWin32(t, 'the pid file is changed by hand')) return;
  const sleeper = registerOwnedProcess(spawnSleeper(60_000), 'mutex owner');
  t.after(() => { sleeper.kill(); });
  await withTimers(async ({ waiting }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const unlink = failingUnlink('EIO', { times: Infinity });
    // Its directory is still the installed one (or was handed the same number): the pid file alone tells the two apart.
    assert.equal(await withNamedLock(store, NAME, () => { replacePidFile(dir, sleeper.pid); return 'done'; }, { hooks: unlink.hooks }), 'done');
    assert.deepEqual([unlink.thrown.length, waiting().length, pidIn(dir)], [0, 0, String(sleeper.pid)]);
  });
});

test('#578: a removal that failed though the pid file went leaves the empty directory to go stale', async (t) => {
  if (skipOnWin32(t, 'the failure is made up after a real removal')) return;
  await withTimers(async ({ waiting, turn }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const hooks = { unlinkPid(file) { fs.unlinkSync(file); throw coded('EIO'); } };
    await assert.rejects(withNamedLock(store, NAME, () => {}, { hooks }), { code: 'EIO' });
    turn();
    assert.deepEqual([absent(dir), pidIn(dir), waiting().length], [false, 'ENOENT', 0]);
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'entered', { timeoutMs: 0 })), 'failed LOCKED');
  });
});

test('#578: a lock taken back after a failed release stays held across the timer\'s turns, and is entered once', async () => {
  const contend = {
    [NAME]: (store) => withNamedLock(store, NAME, () => 'entered twice', { timeoutMs: 0 }),
    '.mutex': (store) => runExclusive(store, () => 'entered twice', { timeoutMs: 0 }), // the same lock, by a synchronous wrapper
  };
  for (const [name, again] of Object.entries(contend)) {
    await withTimers(async ({ waiting, turn }) => {
      const store = root();
      const dir = path.join(store, name);
      const unlink = failingUnlink();
      await assert.rejects(withNamedLock(store, name, () => {}, { hooks: unlink.hooks }), { code: 'EIO' }, name);
      assert.equal(waiting().length, 1, name);
      await withNamedLock(store, name, async () => {
        assert.equal(await outcomeOf(() => again(store)), 'failed LOCKED', name);
        turn(); // the turn the failed release scheduled comes while the lock is held again
        assert.deepEqual([unlink.removed, pidIn(dir), waiting().length], [[], String(process.pid), 0], name);
        assert.equal(await outcomeOf(() => again(store)), 'failed LOCKED', name);
      }, { hooks: unlink.hooks, timeoutMs: 0 });
      assert.deepEqual([unlink.removed.length, absent(dir)], [1, true], name);
    });
  }
});

test('#578: the late release of a lock taken away meanwhile does nothing to the lock this process installed at the path since, though its removal would fail', async (t) => {
  if (skipOnWin32(t, 'the first lock is moved away by hand while it is held')) return;
  await withTimers(async ({ waiting }) => {
    const store = root();
    const dir = path.join(store, NAME);
    const unlink = failingUnlink('EIO', { times: Infinity });
    let letGo;
    const held = new Promise((resolve) => { letGo = resolve; });
    let second;
    const first = await withNamedLock(store, NAME, async () => {
      fs.renameSync(dir, path.join(store, 'moved-away'));
      second = withNamedLock(store, NAME, async () => { await held; return 'second'; }, { timeoutMs: 0 });
      return 'first';
    }, { hooks: unlink.hooks });
    // Not its lock any more: nothing tried, nothing thrown, nothing left for later — the second is still held.
    assert.deepEqual([first, unlink.thrown.length, waiting().length, pidIn(dir)], ['first', 0, 0, String(process.pid)]);
    assert.equal(await outcomeOf(() => withNamedLock(store, NAME, () => 'entered twice', { timeoutMs: 0 })), 'failed LOCKED');
    letGo();
    assert.equal(await second, 'second');
    assert.equal(absent(dir), true);
  });
});
