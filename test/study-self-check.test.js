// #586: when a study service's look at its own lock and descriptor is refused for a moment. The decisions alone, with a
// clock and timers of the test's own, the same on every system: who looks, how long, in which order the requests that
// wait are answered, and what stops the service at once. The real service is test/study-transient-read.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfCheck, isMomentaryRefusal, SELF_CHECK_WAIT_MS, SELF_CHECK_RETRY_MS, SELF_CHECK_PACE_MS } from '../tools/study-self-check.js';

const refused = (fsCode = 'EPERM', extra = {}) => Object.assign(new Error(`STUDY_DESCRIPTOR_CORRUPT fs=${fsCode}`), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode, ...extra });
const foreign = () => Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT own lock status=alive pid=2/1'), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
const PERIOD = 6000;
const turns = async (n = 10) => { for (let k = 0; k < n; k += 1) await Promise.resolve(); };

// A service around the check: `file.state` is what its files answer (null: they are read), `cost` how long one look at
// them takes, `pause` what goes by at each reading of the clock. `log` holds every look with the clock at its start. The
// timers never run by themselves: `pass(ms)` moves the clock, running what comes due, at most `limit` timers.
function service({ platform = 'win32', cost = 0, idleAfter = Infinity } = {}) {
  const it = { at: 0, cost, pause: 0, file: { state: null }, log: [], stops: [], timers: new Map(), stopping: false, restarting: false, idleAt: idleAfter, judged: 0 };
  let ids = 0;
  const look = (who) => {
    it.log.push([who, it.at]);
    const { state } = it.file;
    it.at += it.cost;
    if (typeof state === 'function') { state(who); return; }
    if (state) throw state;
  };
  const stop = (reason) => { if (it.stopping) return; it.stopping = true; it.stops.push([reason, it.at]); it.check.end(); };
  it.stop = stop;
  it.check = createSelfCheck({
    look: () => look('look'),
    checkpoint: ({ waiting }) => { look('checkpoint'); if (!waiting) { it.judged += 1; if (it.at >= it.idleAt) stop('idle'); } },
    momentary: (error) => isMomentaryRefusal(error, platform),
    failed: (who, error) => stop(`${who} ${error.message}`),
    confirm: () => { if (it.restarting) throw Object.assign(new Error('STUDY_RESTARTING'), { code: 'STUDY_RESTARTING' }); if (it.stopping) throw Object.assign(new Error('stopped'), { code: 'STUDY_DESCRIPTOR_CORRUPT' }); },
    stopping: () => it.stopping,
    delay: (took) => (took === null ? 1000 : PERIOD - took),
    now: () => { const { at } = it; it.at += it.pause; return at; },
    setTimer: (run, ms) => { ids += 1; it.timers.set(ids, { run, due: it.at + ms }); return ids; },
    clearTimer: (id) => { it.timers.delete(id); },
  });
  it.next = () => [...it.timers].sort((a, b) => a[1].due - b[1].due)[0];
  it.due = () => [...it.timers.values()].map(({ due }) => due);
  it.pass = async (ms, { limit = 200 } = {}) => {
    const end = it.at + ms;
    for (let ran = 0; ; ran += 1) {
      const next = it.next();
      if (!next || next[1].due > end) break;
      assert.ok(ran < limit, 'the check keeps setting timers');
      it.timers.delete(next[0]);
      it.at = Math.max(it.at, next[1].due);
      next[1].run();
      await turns();
    }
    it.at = Math.max(it.at, end);
  };
  // A request: what it was told, and when.
  it.ask = (name, told) => {
    const entry = { name, answer: null };
    told?.push(entry);
    const say = (answer) => { entry.answer = answer; it.answered?.push(name); };
    entry.done = (async () => { await it.check.admit(); })().then(() => say('answered'), (error) => say(error.code));
    return entry;
  };
  it.looks = (who) => it.log.filter(([by]) => by === who).length;
  return it;
}

test('#586: only a Windows pending deletion or sharing violation is a moment; elsewhere nothing is', () => {
  const said = (error) => ['win32', 'darwin', 'linux'].map((platform) => isMomentaryRefusal(error, platform));
  assert.deepEqual(said(refused('EPERM')), [true, false, false]);
  assert.deepEqual(said(refused('EBUSY')), [true, false, false]);
  for (const error of [refused('EACCES'), refused('EIO'), refused('ENOENT'), foreign(), refused('EPERM', { fsCode: undefined }), new Error('EPERM'),
    Object.assign(new Error('x'), { code: 'EPERM' }), Object.assign(new Error('x'), { code: 'EBUSY' }),
    // Another process is taking this very lock over: never waited for, whatever else the failure says.
    refused('EPERM', { fsCode: undefined, reclaimPending: true }), refused('EPERM', { reclaimPending: true }),
    // A spent budget says nothing of a file.
    Object.assign(new Error('x'), { code: 'STUDY_DESCRIPTOR_CORRUPT', budgetSpent: true }), null, undefined]) {
    assert.deepEqual(said(error), [false, false, false], String(error?.message));
  }
});

test('#586: a request is admitted with no promise while the files are read, and a checkpoint keeps its own pace', async () => {
  // (From one start to the next, whatever a look takes.)
  const it = service({ cost: 40 });
  it.check.start();
  assert.deepEqual(it.due(), [1000]);
  assert.equal(it.check.admit(), undefined);
  assert.equal(it.check.proveNow(), undefined);
  await it.pass(1000 + 2 * PERIOD);
  assert.deepEqual(it.log.filter(([who]) => who === 'checkpoint').map(([, at]) => at), [1000, 1000 + PERIOD, 1000 + 2 * PERIOD]);
  assert.deepEqual(it.stops, []);
});

for (const [platform, survives] of [['win32', true], ['darwin', false], ['linux', false]]) {
  test(`#586: a refused checkpoint, request or lab proof ${survives ? 'is looked at again on' : 'stops the service at once on'} ${platform}`, async () => {
    for (const fsCode of ['EPERM', 'EBUSY']) {
      for (const who of ['checkpoint', 'request', 'lab']) {
        const it = service({ platform });
        it.check.start();
        it.file.state = refused(fsCode);
        let request = null;
        let thrown = null;
        if (who === 'checkpoint') await it.pass(1000);
        else if (who === 'request') { request = it.ask('a'); await turns(); }
        else try { it.check.proveNow(); } catch (error) { thrown = error.code; }
        const where = `${fsCode} ${who}`;
        if (!survives) {
          assert.deepEqual([it.stops.length, it.due()], [1, []], where);
          assert.match(it.stops[0][0], who === 'checkpoint' ? /^checkpoint .*fs=E/ : /^request .*fs=E/, where);
          if (request) assert.equal(request.answer, 'STUDY_DESCRIPTOR_CORRUPT', where);
          if (who === 'lab') assert.equal(thrown, 'STUDY_DESCRIPTOR_CORRUPT', where);
          continue;
        }
        assert.deepEqual([it.stops, it.due()], [[], [it.at + SELF_CHECK_RETRY_MS]], where);
        if (request) assert.equal(request.answer, null, `${where}: answered without a proof`);
        if (who === 'lab') assert.equal(thrown, 'LOCKED', where);
        it.file.state = null;
        await it.pass(SELF_CHECK_RETRY_MS);
        // Back at its own pace; the checkpoint's look was the one that the request needed.
        const back = it.at;
        if (request) { assert.equal(request.answer, null, where); await it.pass(SELF_CHECK_PACE_MS); assert.equal(request.answer, 'answered', where); }
        assert.deepEqual([it.stops, it.due(), it.looks('look')], [[], [back + PERIOD], who === 'checkpoint' ? 0 : 1], where);
        assert.equal(it.check.proveNow(), undefined, where);
      }
    }
  });
}

test('#586: files that stay refused stop the service at the first refusal past the wait, whoever met it first and with nobody asking', async () => {
  assert.deepEqual([SELF_CHECK_WAIT_MS, SELF_CHECK_RETRY_MS], [4000, 100]);
  for (const who of ['checkpoint', 'request', 'lab']) {
    // (A look every 400 ms: the eleventh is refused right as the wait is over, and is the last.)
    const it = service({ cost: 300 });
    it.check.start();
    it.file.state = refused('EBUSY');
    let request = null;
    if (who === 'checkpoint') await it.pass(1000);
    else if (who === 'request') { request = it.ask('a'); await turns(); }
    else assert.throws(() => it.check.proveNow(), { code: 'LOCKED' });
    const first = it.at;
    await it.pass(60_000);
    assert.equal(it.stops.length, 1, who);
    const [reason, at] = it.stops[0];
    assert.match(reason, /^checkpoint .*fs=EBUSY/, who);
    assert.equal(at - first, 4000, `${who}: stopped ${at - first} ms after the first refusal`);
    // Until then it kept looking: one look every retry.
    assert.ok(it.looks('checkpoint') >= Math.floor(SELF_CHECK_WAIT_MS / (SELF_CHECK_RETRY_MS + it.cost)), `${who}: ${it.looks('checkpoint')} looks`);
    if (request) assert.equal(request.answer, 'STUDY_DESCRIPTOR_CORRUPT');
    // One that comes while it stops is refused as well: there is no checkpoint left to wait for.
    const late = it.ask('late');
    await turns();
    assert.equal(late.answer, 'STUDY_DESCRIPTOR_CORRUPT', `${who}: a late request is left hanging`);
    assert.throws(() => it.check.proveNow(), { code: 'STUDY_DESCRIPTOR_CORRUPT' });
    assert.deepEqual([it.due(), it.stops.length], [[], 1], 'a stopped service has a timer');
  }
});

test('#586: requests that come while the files are refused do not look, nor put off the next look or the end of the wait', async () => {
  // A look costs 550 ms (two PowerShell children): twelve requests at once would hold the event loop 6.6 s.
  const it = service({ cost: 550 });
  it.check.start();
  it.file.state = refused('EBUSY');
  const told = [];
  for (let k = 0; k < 12; k += 1) it.ask(`r${k}`, told);
  assert.deepEqual([it.looks('look'), it.at, it.due()], [1, 550, [550 + SELF_CHECK_RETRY_MS]]);
  for (let k = 0; k < 5; k += 1) assert.throws(() => it.check.proveNow(), { code: 'LOCKED' });
  await it.pass(300, { limit: 1 });
  it.ask('later', told);
  assert.equal(it.looks('look'), 1);
  await it.pass(60_000);
  assert.ok(it.stops[0][1] - 550 <= SELF_CHECK_WAIT_MS + SELF_CHECK_RETRY_MS + it.cost, `stopped at ${it.stops[0][1]}`);
  assert.deepEqual([...new Set(told.map(({ answer }) => answer))], ['STUDY_DESCRIPTOR_CORRUPT']);
});

test('#586: the requests that waited go on one at a time in the order they came, by the look of the checkpoint that began after them all', async () => {
  const it = service();
  it.answered = [];
  it.check.start();
  it.file.state = refused('EPERM');
  const told = [];
  it.ask('first', told);
  await it.pass(SELF_CHECK_RETRY_MS);
  it.ask('second', told);
  await it.pass(SELF_CHECK_RETRY_MS);
  // The files can be read again, but no checkpoint has read them yet: a request that comes now waits like the others.
  it.file.state = null;
  it.ask('third', told);
  await it.pass(SELF_CHECK_RETRY_MS);
  assert.deepEqual([it.answered, it.looks('look')], [[], 1], 'only the request that met the refusal has looked');
  await it.pass(SELF_CHECK_PACE_MS);
  assert.deepEqual(it.answered, ['first']);
  // One that comes now looks for itself and goes on at once: it may pass those that wait for their turn.
  assert.equal(it.check.admit(), undefined);
  assert.deepEqual([it.answered, it.looks('look')], [['first'], 2]);
  await it.pass(SELF_CHECK_PACE_MS);
  assert.deepEqual(it.answered, ['first', 'second']);
  await it.pass(SELF_CHECK_PACE_MS);
  assert.deepEqual([it.answered, it.looks('look'), it.looks('checkpoint'), it.stops], [['first', 'second', 'third'], 2, 3, []]);
});

test('#586: a refusal met while requests wait for their turn holds back those that come after it, not them', async () => {
  const it = service();
  it.answered = [];
  it.check.start();
  it.file.state = refused('EPERM');
  const told = [];
  for (const name of ['first', 'second']) it.ask(name, told);
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS);
  it.file.state = refused('EBUSY');
  assert.throws(() => it.check.proveNow(), { code: 'LOCKED' });
  const next = it.at + SELF_CHECK_RETRY_MS;
  it.ask('third', told);
  await it.pass(5 * SELF_CHECK_PACE_MS);
  // (They have the look they needed.)
  assert.deepEqual([it.answered, it.looks('look'), it.due()], [['first', 'second'], 2, [next]]);
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS + SELF_CHECK_PACE_MS);
  assert.deepEqual([it.answered, it.looks('look'), it.stops], [['first', 'second', 'third'], 2, []]);
});

test('#586: requests refused each time they look are answered by the next good checkpoint, for as long as it goes on', async () => {
  const it = service();
  it.check.start();
  it.file.state = (who) => { if (who === 'look') throw refused('EBUSY'); };
  for (let round = 0; round < 50; round += 1) {
    const request = it.ask(`r${round}`);
    await it.pass(SELF_CHECK_RETRY_MS + SELF_CHECK_PACE_MS);
    assert.deepEqual([request.answer, it.stops], ['answered', []], `round ${round}`);
  }
  assert.ok(it.at > SELF_CHECK_WAIT_MS);
});

test('#586: a good checkpoint ends the wait that a request began: the next refusal has all of its own', async () => {
  const it = service();
  it.check.start();
  for (let round = 0; round < 3; round += 1) {
    it.file.state = refused('EPERM');
    const request = it.ask(`r${round}`);
    await it.pass(SELF_CHECK_WAIT_MS - SELF_CHECK_RETRY_MS);
    assert.deepEqual([it.stops, request.answer], [[], null], `round ${round}`);
    it.file.state = null;
    await it.pass(SELF_CHECK_RETRY_MS + SELF_CHECK_PACE_MS);
    assert.deepEqual([it.stops, request.answer], [[], 'answered'], `round ${round}`);
  }
});

test('#586: a stop between a request\'s turn and its going on refuses it', async () => {
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  const request = it.ask('a');
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS);
  const [id, { run, due }] = it.next();
  it.timers.delete(id);
  it.at = due;
  run();
  it.stop('requested');
  await turns();
  assert.equal(request.answer, 'STUDY_DESCRIPTOR_CORRUPT');
});

test('#586: another owner met while requests wait for their turn stops the service, and none of them is answered', async () => {
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  const told = [];
  for (const name of ['first', 'second']) it.ask(name, told);
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS);
  it.file.state = foreign();
  it.ask('third', told);
  await turns();
  assert.deepEqual([told.map(({ answer }) => answer), it.stops.length, it.due()], [Array(3).fill('STUDY_DESCRIPTOR_CORRUPT'), 1, []]);
  assert.match(it.stops[0][0], /^request .*own lock status=alive/);
});

test('#586: a stop while some wait for a look and others for their turn refuses them all and leaves no timer', async () => {
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  const told = [];
  for (const name of ['first', 'second']) it.ask(name, told);
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS);
  it.file.state = refused('EBUSY');
  it.ask('third', told);
  await turns();
  assert.deepEqual([told.map(({ answer }) => answer), it.due().length], [[null, null, null], 2]);
  it.stop('requested');
  await turns();
  assert.deepEqual([told.map(({ answer }) => answer), it.due()], [Array(3).fill('STUDY_DESCRIPTOR_CORRUPT'), []]);
});

test('#586: a process held between two readings of its clock is not given up at its first refusal', async () => {
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  it.pause = SELF_CHECK_WAIT_MS + 1;
  const request = it.ask('a');
  await turns();
  assert.deepEqual([request.answer, it.stops, it.due().length], [null, [], 1]);
  it.pause = 0;
  it.file.state = null;
  await it.pass(SELF_CHECK_WAIT_MS);
  assert.deepEqual([request.answer, it.stops], ['answered', []]);
});

test('#586: the wait is measured on a clock that a change of the date does not move', (t) => {
  // (The check's own clock here, with timers of the test's own.)
  const timers = [];
  const stops = [];
  const file = { state: refused('EPERM') };
  const look = () => { if (file.state) throw file.state; };
  const check = createSelfCheck({ look, checkpoint: look, momentary: (error) => isMomentaryRefusal(error, 'win32'), failed: (who) => stops.push(who),
    confirm: () => {}, stopping: () => stops.length > 0, delay: () => PERIOD, setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length; }, clearTimer: () => {} });
  assert.throws(() => check.proveNow(), { code: 'LOCKED' });
  const today = Date.now();
  t.mock.method(Date, 'now', () => today + 86_400_000);
  timers.at(-1).run();
  assert.deepEqual([stops, timers.map(({ ms }) => ms)], [[], [SELF_CHECK_RETRY_MS, SELF_CHECK_RETRY_MS]]);
});

test('#586: an event loop held past the wait still gets one more look before the service is given up', async () => {
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  const request = it.ask('a');
  await turns();
  it.at += 10 * SELF_CHECK_WAIT_MS;
  it.file.state = null;
  await it.pass(SELF_CHECK_PACE_MS);
  assert.deepEqual([request.answer, it.stops], ['answered', []]);
});

test('#586: each refusal after a good look has its own wait', async () => {
  const it = service();
  it.check.start();
  for (let round = 0; round < 3; round += 1) {
    it.file.state = refused('EPERM');
    assert.throws(() => it.check.proveNow(), { code: 'LOCKED' });
    await it.pass(SELF_CHECK_WAIT_MS - SELF_CHECK_RETRY_MS);
    assert.deepEqual(it.stops, [], `round ${round}`);
    it.file.state = null;
    await it.pass(SELF_CHECK_RETRY_MS);
    assert.equal(it.check.proveNow(), undefined);
  }
});

test('#586: anything but a moment met while waiting stops the service at once, and those who wait are refused', async () => {
  for (const lost of [foreign(), refused('EACCES'), refused('EPERM', { reclaimPending: true }), Object.assign(new Error('own lock absent'), { code: 'STUDY_DESCRIPTOR_CORRUPT' })]) {
    const it = service();
    it.check.start();
    it.file.state = refused('EPERM');
    const request = it.ask('a');
    await it.pass(SELF_CHECK_RETRY_MS);
    assert.deepEqual([request.answer, it.stops], [null, []]);
    it.file.state = lost;
    const from = it.at;
    await it.pass(SELF_CHECK_RETRY_MS);
    assert.equal(request.answer, 'STUDY_DESCRIPTOR_CORRUPT', lost.message);
    assert.deepEqual([it.stops.length, it.stops[0][1] - from, it.due()], [1, SELF_CHECK_RETRY_MS, []], lost.message);
  }
});

test('#586: a stop or a committed restart while requests wait refuses them at once and leaves no timer', async () => {
  for (const [restarting, code] of [[false, 'STUDY_DESCRIPTOR_CORRUPT'], [true, 'STUDY_RESTARTING']]) {
    const it = service();
    it.check.start();
    it.file.state = refused('EPERM');
    const told = [];
    it.ask('a', told);
    it.ask('b', told);
    await turns();
    it.restarting = restarting;
    it.stop('requested');
    await turns();
    assert.deepEqual([told.map(({ answer }) => answer), it.due()], [[code, code], []]);
  }
  // A restart committed while they wait, its stop not begun: refused all the same once the files are read.
  const it = service();
  it.check.start();
  it.file.state = refused('EPERM');
  const request = it.ask('a');
  await turns();
  it.restarting = true;
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS + SELF_CHECK_PACE_MS);
  assert.equal(request.answer, 'STUDY_RESTARTING');
});

test('#586: a look refused once the service is stopping is thrown as it is, and sets no timer', async () => {
  const it = service();
  it.check.start();
  it.stop('requested');
  it.file.state = refused('EPERM');
  assert.throws(() => it.check.admit(), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  assert.throws(() => it.check.proveNow(), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EPERM' });
  it.file.state = null;
  assert.throws(() => it.check.admit(), { message: 'stopped' });
  assert.throws(() => it.check.proveNow(), { message: 'stopped' });
  assert.deepEqual([it.due(), it.stops.length], [[], 1]);
});

test('#586: a service whose idle time is over when its files are read again answers those who waited before it idles out', async () => {
  const it = service({ idleAfter: 0 });
  it.file.state = refused('EPERM');
  it.check.start();
  const request = it.ask('a');
  await turns();
  it.file.state = null;
  await it.pass(SELF_CHECK_RETRY_MS + SELF_CHECK_PACE_MS);
  assert.deepEqual([request.answer, it.stops], ['answered', []]);
  await it.pass(PERIOD);
  assert.deepEqual([it.stops.map(([reason]) => reason), it.due()], [['idle'], []]);
  // One that has its look and waits for its turn is answered first too, when an event loop held long has made both due.
  const late = service({ idleAfter: 0 });
  late.file.state = refused('EPERM');
  late.check.start();
  const both = [];
  for (const name of ['first', 'second']) late.ask(name, both);
  late.file.state = null;
  await late.pass(SELF_CHECK_RETRY_MS);
  late.at += 2 * PERIOD;
  await late.pass(SELF_CHECK_PACE_MS);
  assert.deepEqual([both.map(({ answer }) => answer), late.looks('checkpoint'), late.stops], [['answered', 'answered'], 2, []]);
  // With nobody waiting, the same checkpoint stops it.
  const alone = service({ idleAfter: 0 });
  alone.file.state = refused('EPERM');
  alone.check.start();
  assert.throws(() => alone.check.proveNow(), { code: 'LOCKED' });
  alone.file.state = null;
  await alone.pass(SELF_CHECK_RETRY_MS);
  assert.deepEqual([alone.stops.map(([reason]) => reason), alone.due()], [['idle'], []]);
});

test('#586: the lab\'s proof is never a promise', () => {
  const it = service();
  it.check.start();
  assert.equal(it.check.proveNow(), undefined);
  it.file.state = refused('EPERM');
  // Refused by its own look, then without one.
  for (let k = 0; k < 2; k += 1) assert.throws(() => { const value = it.check.proveNow(); assert.fail(`it returned ${typeof value}`); }, { code: 'LOCKED' });
  assert.equal(it.looks('look'), 2);
});
