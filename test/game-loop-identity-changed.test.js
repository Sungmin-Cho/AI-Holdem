// #395: SERVER_IDENTITY_CHANGED is thrown by eleven checks of the game loop, and twice on Windows CI a
// resume after an app restart failed with it and nothing said which. Each check now names itself with a
// closed site and says, in closed tokens, what it compared — built from the values that check itself
// read, never by reading again — and the same checked fields reach the command's receipt() and the
// diagnostic event. These tests pin the names to their checks, the tokens and their re-check, and drive
// the two candidate orders (a reused pid that exits during the re-check before a dead relay's lock is
// retired; a new relay whose start time reads null once after its binding) through the real loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { serverProcessStartTime } from '../engine/state.js';
import { createGameLoop, serverIdentityChangeFields, serverLockChangeOf } from '../tools/game-loop.js';
import {
  absorbedDiagnostic, failureDiagnostic, SERVER_IDENTITY_ABSORBED_SITES, SERVER_IDENTITY_CHANGED_SITES, SERVER_IDENTITY_SITES,
} from '../tools/diagnostic-codes.js';
import { gameEpochOf } from '../publish-contract.js';
import {
  REAL_LSOF, SERVER, WIN32_SCALE, TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  finalizingLoop, initGame, makeAdapter, makeCoachAdapter, readJson, readLoopLog, resolverFor, seedFinishedGame, startExternalServer, terminateIfAlive, tmpGame,
  waitFor, waitUntilDead, writeLoopStateFixture,
} from './helpers/game-loop-fixtures.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { createJevRuntime } from '../tools/jev-runtime.js';
import { JEV_CONFIG } from '../shared/opponent-runtime.js';

const CHANGED = 'SERVER_IDENTITY_CHANGED';
const W1 = 'win32-v1:2026-01-01T00:00:00.0000000Z';
const win32At = (rest) => `win32-v1:2026-01-01T00:00:${rest}Z`;

// Each site and the message of the check it names, as the checks threw them before #395: a name moved
// to another check, or given twice, no longer matches.
const SITE_MESSAGES = {
  'force-lock-before-signal': '정지 대상 server lock이 바뀌어 시그널을 보내지 않습니다.',
  'force-lock-at-signal': '시그널 직전 server lock이 바뀌었습니다.',
  'force-lock-after-stop-replaced': '종료 확인 후 server lock이 바뀌었습니다.',
  'adopt-lock-confirm': '재사용 서버 identity가 adoption 중 바뀌었습니다.',
  'adopt-after-binding': '재사용 서버 identity가 binding 재검증 뒤 바뀌었습니다.',
  'adopt-after-capability': 'store relay identity가 capability 검증 중 바뀌었습니다.',
  'retire-relay-alive': '죽은 server pid가 확인 중 다시 살아났습니다.',
  'startup-start-time-changed': '새 server child identity가 startup 중 바뀌었습니다.',
  'startup-after-binding': '새 server child identity가 binding 뒤 바뀌었습니다.',
  'startup-lock-merge': 'serverStartTime 병합이 서버 lock을 바꾸었습니다.',
  'publish-recovery-owner': '게시 복구 중 검증하지 못한 server lock 소유자가 살아 있습니다.',
};

test('#395 every SERVER_IDENTITY_CHANGED in the loop names its own check with one site of the closed set', () => {
  const source = fs.readFileSync(new URL('../tools/game-loop.js', import.meta.url), 'utf8');
  assert.equal(Object.isFrozen(SERVER_IDENTITY_CHANGED_SITES), true);
  const helper = /\nfunction serverIdentityChanged\([\s\S]*?\n}\n/;
  assert.match(source, helper);
  assert.equal(/['"]SERVER_IDENTITY_CHANGED['"]/.test(source.replace(helper, '\n')), false, 'no check throws it but through the helper');
  const named = [...source.matchAll(/serverIdentityChanged\(\s*'([^']+)',\s*'([^']+)'/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(named.map(([site]) => site).sort(), Object.keys(SITE_MESSAGES).sort(), 'each check, once');
  for (const [site, message] of named) assert.equal(message, SITE_MESSAGES[site], site);
  assert.deepEqual([...SERVER_IDENTITY_CHANGED_SITES].sort(), Object.keys(SITE_MESSAGES).sort());
  assert.deepEqual(SERVER_IDENTITY_CHANGED_SITES.filter((site) => SERVER_IDENTITY_SITES.includes(site)), [], 'no name means both');
});

test('#395 what a check compared becomes closed tokens only', () => {
  const U1 = 'utc-v1:Thu Jan  1 00:00:00 2026';
  const rows = [
    [{ changed: 'pid' }, { changed: 'pid' }],
    [{ changed: 'absent' }, { changed: 'absent' }],
    [{ changed: 'exited', goneBy: 'stopped' }, { changed: 'exited', goneBy: 'stopped' }],
    // A `changed` or `goneBy` that no site has is not carried.
    [{ changed: '/private/example', goneBy: 4242 }, {}],
    // Read: null is an unreadable start time; no `observed` at all, one the check did not read. A reader
    // that returned undefined did read: that is no start time of the owned wire.
    [{ start: { recorded: W1, observed: null } }, { recordedStart: 'win32-v1', observedStart: 'unreadable' }],
    [{ start: { recorded: W1 } }, { recordedStart: 'win32-v1', observedStart: 'not-read' }],
    [{ start: { recorded: W1, observed: undefined } }, { recordedStart: 'win32-v1', observedStart: 'invalid' }],
    [{ start: {} }, { recordedStart: 'none', observedStart: 'not-read' }],
    [{ start: { recorded: null, observed: W1 } }, { recordedStart: 'none', observedStart: 'other-kind' }],
    [{ start: { recorded: 'win32-v1:2026-01-01T00:00:00.000Z', observed: W1 } }, { recordedStart: 'invalid', observedStart: 'other-kind' }],
    [{ start: { recorded: W1, observed: 'not a start time' } }, { recordedStart: 'win32-v1', observedStart: 'invalid' }],
    [{ start: { recorded: W1, observed: U1 } }, { recordedStart: 'win32-v1', observedStart: 'other-kind' }],
    [{ start: { recorded: U1, observed: W1 } }, { recordedStart: 'utc-v1', observedStart: 'other-kind' }],
    [{ start: { recorded: W1, observed: W1 } }, { recordedStart: 'win32-v1', observedStart: 'same' }],
    [{ start: { recorded: U1, observed: U1 } }, { recordedStart: 'utc-v1', observedStart: 'same' }],
    // Two win32-v1 values: how far apart, in FILETIME ticks of 100 ns.
    [{ start: { recorded: W1, observed: win32At('00.0000001') } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1ms' }],
    [{ start: { recorded: W1, observed: win32At('00.0009999') } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1ms' }],
    [{ start: { recorded: W1, observed: win32At('00.0010000') } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1s' }],
    [{ start: { recorded: win32At('00.9999999'), observed: W1 } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1s' }],
    [{ start: { recorded: W1, observed: win32At('01.0000000') } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'at-least-1s' }],
    [{ start: { recorded: W1, observed: 'win32-v1:2026-10-01T00:00:00.0000000Z' } }, { recordedStart: 'win32-v1', observedStart: 'other', startGap: 'at-least-1s' }],
    // A valid win32-v1 value that is no FILETIME after the epoch has no gap; nothing else is lost.
    [{ start: { recorded: W1, observed: 'win32-v1:1601-01-01T00:00:00.0000000Z' } }, { recordedStart: 'win32-v1', observedStart: 'other' }],
    // Two utc-v1 values are only `other`: no gap.
    [{ start: { recorded: 'utc-v1:Thu Jan  1 00:00:00 2026', observed: 'utc-v1:Thu Oct  1 00:00:00 2026' } }, { recordedStart: 'utc-v1', observedStart: 'other' }],
  ];
  for (const [compared, expected] of rows) {
    assert.deepEqual(serverIdentityChangeFields(compared), expected, JSON.stringify(compared));
  }
  const all = JSON.stringify(rows.map(([compared]) => serverIdentityChangeFields(compared)));
  assert.equal(/\d{4}-\d{2}|\d{2}:\d{2}|Jan|Oct/.test(all), false, 'no start time is carried');
});

// The lock checks name the first field that differs, in the order they compare: pid, port, then session token.
test('#395 a changed lock names its first differing field in the checks\' order', () => {
  const expected = { serverPid: 10, port: 20, sessionToken: 'a' };
  const rows = [
    [null, undefined, 'absent'],
    [{ serverPid: 11, port: 21, sessionToken: 'b' }, undefined, 'pid'],
    [{ serverPid: 10, port: 21, sessionToken: 'b' }, undefined, 'port'],
    [{ serverPid: 10, port: 20, sessionToken: 'b' }, undefined, 'token'],
    [{ serverPid: 10, port: 20, sessionToken: 'a' }, undefined, null],
    // The adoption check compares the session token with the game's, not the expected lock's.
    [{ serverPid: 10, port: 20, sessionToken: 'a' }, 'c', 'token'],
    [{ serverPid: 10, port: 20, sessionToken: 'c' }, 'c', null],
  ];
  for (const [current, token, changed] of rows) assert.equal(serverLockChangeOf(expected, current, token), changed, JSON.stringify([current, token]));
});

// The re-check a receipt and a re-wrap apply: a site admits only its own fields and values, and a field
// that depends on another (start-time fields on `changed: start`, `startGap` on `other` between two
// win32-v1 values, `pidAfter` on `unreadable`) only when that one was kept — so projecting the result
// again gives the same object.
test('#395 the closed re-check of a SERVER_IDENTITY_CHANGED diagnostic', () => {
  const full = { recordedStart: 'win32-v1', observedStart: 'unreadable', pidAfter: 'gone' };
  const rows = [
    [{ site: 'retire-relay-alive', goneBy: 'reused', ...full }, { site: 'retire-relay-alive', goneBy: 'reused', ...full }],
    [{ site: 'retire-relay-alive', goneBy: 'reused', changed: 'pid', ...full }, { site: 'retire-relay-alive', goneBy: 'reused', ...full }],
    [{ site: 'startup-after-binding', changed: 'start', ...full }, { site: 'startup-after-binding', changed: 'start', ...full }],
    [{ site: 'startup-after-binding', changed: 'exited', ...full }, { site: 'startup-after-binding', changed: 'exited' }],
    [{ site: 'startup-after-binding', changed: 'pid', ...full }, { site: 'startup-after-binding' }],
    [{ site: 'startup-after-binding', changed: 'start', goneBy: 'reused', ...full }, { site: 'startup-after-binding', changed: 'start', ...full }],
    [{ site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1ms', pidAfter: 'alive' },
      { site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other', startGap: 'under-1ms' }],
    [{ site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'other', startGap: 'under-1ms' },
      { site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'other' }],
    [{ site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'elsewhere', startGap: 'under-1ms', pidAfter: 'alive' },
      { site: 'adopt-after-binding', recordedStart: 'win32-v1' }],
    [{ site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other', startGap: 12 }, { site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other' }],
    // A gap without the win32-v1 kind it is measured in is dropped with that kind.
    [{ site: 'adopt-after-binding', recordedStart: 'win32', observedStart: 'other', startGap: 'under-1s' }, { site: 'adopt-after-binding', observedStart: 'other' }],
    [{ site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other', startGap: 'over-1s' }, { site: 'adopt-after-binding', recordedStart: 'win32-v1', observedStart: 'other' }],
    [{ site: 'startup-lock-merge', changed: 'start', ...full }, { site: 'startup-lock-merge', changed: 'start' }],
    [{ site: 'force-lock-after-stop-replaced', changed: 'absent' }, { site: 'force-lock-after-stop-replaced' }],
    [{ site: 'force-lock-before-signal', changed: 'absent' }, { site: 'force-lock-before-signal', changed: 'absent' }],
    [{ site: 'publish-recovery-owner', changed: 'loop-none', pidAfter: 'gone' }, { site: 'publish-recovery-owner', changed: 'loop-none' }],
    [{ site: 'retire-relay-alive', goneBy: 4242, recordedStart: '/private/store', observedStart: 'unreadable', pidAfter: 'alive' },
      { site: 'retire-relay-alive', observedStart: 'unreadable', pidAfter: 'alive' }],
    [{ site: 'retire-relay-alive', goneBy: 'not-alive', ...full, pidAfter: 4242 }, { site: 'retire-relay-alive', goneBy: 'not-alive', recordedStart: 'win32-v1', observedStart: 'unreadable' }],
    // Every site with start-time fields keeps them (where it has `changed`, on `changed: start`).
    [{ site: 'adopt-lock-confirm', changed: 'start', ...full }, { site: 'adopt-lock-confirm', changed: 'start', ...full }],
    [{ site: 'adopt-after-binding', ...full }, { site: 'adopt-after-binding', ...full }],
    [{ site: 'adopt-after-capability', ...full }, { site: 'adopt-after-capability', ...full }],
    [{ site: 'startup-start-time-changed', changed: 'start', ...full }, { site: 'startup-start-time-changed', changed: 'start', ...full }],
    [{ site: 'startup-start-time-changed', changed: 'pid', ...full }, { site: 'startup-start-time-changed', changed: 'pid' }],
  ];
  for (const [fields, expected] of rows) {
    const diagnostic = failureDiagnostic({ ...fields, code: CHANGED });
    assert.deepEqual(diagnostic, expected, JSON.stringify(fields));
    assert.deepEqual(failureDiagnostic({ ...diagnostic, code: CHANGED }), diagnostic, `idempotent: ${JSON.stringify(fields)}`);
    assert.deepEqual(failureDiagnostic(Object.assign(new Error('x'), { ...diagnostic, code: CHANGED })), diagnostic, 'spread onto an error');
  }
  // A site of the other code, a site outside both sets, or another code: nothing.
  for (const error of [{ code: CHANGED, site: 'reuse-start-time' }, { code: CHANGED, site: '/private/store' }, { code: CHANGED, site: '__proto__' },
    { code: CHANGED, site: 'constructor' }, { code: CHANGED }, { code: 'SERVER_IDENTITY_UNAVAILABLE', site: 'retire-relay-alive' },
    // A site that is not a string, even one that would be coerced to a known name (or would throw when coerced).
    { code: CHANGED, site: ['retire-relay-alive'] }, { code: CHANGED, site: { toString: null } },
    { code: 'SERVER_ALIVE', site: 'retire-relay-alive' }]) {
    assert.equal(failureDiagnostic(error), null, JSON.stringify(error));
  }
  // Each field is read once: what was checked is what is kept, whatever a getter returns the next time.
  let reads = 0;
  const shifting = { code: CHANGED, site: 'retire-relay-alive', goneBy: 'reused', recordedStart: 'win32-v1', observedStart: 'unreadable',
    get pidAfter() { reads += 1; return reads === 1 ? 'alive' : 4242; } };
  assert.deepEqual(failureDiagnostic(shifting),
    { site: 'retire-relay-alive', goneBy: 'reused', recordedStart: 'win32-v1', observedStart: 'unreadable', pidAfter: 'alive' });
  assert.equal(reads, 1);
  reads = 0;
  const shiftingUnavailable = { code: 'SERVER_IDENTITY_UNAVAILABLE', site: 'reuse-start-time',
    get pidAfter() { reads += 1; return reads === 1 ? 'alive' : 4242; } };
  assert.deepEqual(failureDiagnostic(shiftingUnavailable), { site: 'reuse-start-time', pidAfter: 'alive' });
  assert.equal(reads, 1);
  // A field is read only where the code and the site admit it: one that would fail when read is never reached (the
  // read itself is not made, which a read that fails and is dropped would not show).
  const failedReads = [];
  const failing = (fields, names) => Object.defineProperties(fields, Object.fromEntries(names.map((name) => [name, {
    enumerable: true, get() { failedReads.push(name); throw Object.assign(new Error(`${name} read`), { code: 'EIO' }); },
  }])));
  const unread = (fields, names) => {
    const label = JSON.stringify(fields);
    failedReads.length = 0;
    const diagnostic = failureDiagnostic(failing(fields, names));
    assert.deepEqual(failedReads, [], `fields read that ${label} does not admit`);
    return diagnostic;
  };
  assert.equal(unread({ code: 'CHILD_STOP_UNCONFIRMED' }, ['site', 'pidAfter']), null);
  assert.equal(unread({ code: 'SERVER_IDENTITY_UNAVAILABLE', site: 'retire-relay-alive' }, ['pidAfter']), null);
  assert.deepEqual(unread({ code: CHANGED, site: 'force-lock-at-signal', changed: 'port' },
    ['goneBy', 'recordedStart', 'observedStart', 'startGap', 'pidAfter']), { site: 'force-lock-at-signal', changed: 'port' });
  assert.deepEqual(unread({ code: CHANGED, site: 'startup-after-binding', changed: 'exited' },
    ['goneBy', 'recordedStart', 'observedStart', 'startGap', 'pidAfter']), { site: 'startup-after-binding', changed: 'exited' });
  assert.deepEqual(unread({ code: CHANGED, site: 'startup-after-binding', changed: 'port' },
    ['goneBy', 'recordedStart', 'observedStart', 'startGap', 'pidAfter']), { site: 'startup-after-binding' });
  assert.deepEqual(unread({ code: CHANGED, site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'same' },
    ['changed', 'goneBy', 'startGap', 'pidAfter']), { site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'same' });
  assert.deepEqual(unread({ code: CHANGED, site: 'retire-relay-alive', goneBy: 'reused', recordedStart: 'win32-v1', observedStart: 'other' },
    ['changed', 'pidAfter']), { site: 'retire-relay-alive', goneBy: 'reused', recordedStart: 'win32-v1', observedStart: 'other' });
  assert.deepEqual(unread({ code: CHANGED, site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'unreadable' },
    ['changed', 'goneBy', 'startGap']), { site: 'adopt-after-binding', recordedStart: 'utc-v1', observedStart: 'unreadable' });
  // A field the site admits whose read fails is absent; a site or code whose read fails is no diagnostic at all.
  assert.deepEqual(failureDiagnostic(failing({ code: CHANGED, site: 'force-lock-at-signal' }, ['changed'])), { site: 'force-lock-at-signal' });
  assert.deepEqual(failureDiagnostic(failing({ code: CHANGED, site: 'retire-relay-alive', recordedStart: 'win32-v1', observedStart: 'unreadable' },
    ['goneBy', 'pidAfter'])), { site: 'retire-relay-alive', recordedStart: 'win32-v1', observedStart: 'unreadable' });
  assert.deepEqual(failureDiagnostic(failing({ code: CHANGED, site: 'adopt-after-binding', recordedStart: 'win32-v1' }, ['observedStart'])),
    { site: 'adopt-after-binding', recordedStart: 'win32-v1' });
  assert.deepEqual(failureDiagnostic(failing({ code: 'SERVER_IDENTITY_UNAVAILABLE', site: 'reuse-start-time' }, ['pidAfter'])), { site: 'reuse-start-time' });
  assert.equal(failureDiagnostic(failing({ code: CHANGED }, ['site'])), null);
  assert.equal(failureDiagnostic(failing({ code: 'SERVER_IDENTITY_UNAVAILABLE' }, ['site'])), null);
  assert.equal(failureDiagnostic(failing({ site: 'startup-after-binding', changed: 'exited' }, ['code'])), null);
  // The code a caller already read for its own headline is the code of the diagnostic: the error's is not read again.
  const codeShifts = failing({ site: 'startup-after-binding', changed: 'exited' }, ['code']);
  assert.deepEqual(failureDiagnostic(codeShifts, CHANGED), { site: 'startup-after-binding', changed: 'exited' });
  assert.equal(failureDiagnostic(codeShifts, 'SERVER_IDENTITY_UNAVAILABLE'), null);
  assert.equal(failureDiagnostic(codeShifts, 'COMMAND_FAILED'), null);
  // F5 is unchanged.
  assert.deepEqual(failureDiagnostic({ code: 'SERVER_IDENTITY_UNAVAILABLE', site: 'reuse-start-time', pidAfter: 'gone', changed: 'pid' }),
    { site: 'reuse-start-time', pidAfter: 'gone' });
});

// ---- #395: what the re-check before a dead relay's lock is retired may and may not do -------------------------------
//
// A lock left by a relay that is gone names a pid that another short-lived process now holds. The first check reads that
// process's (different, canonical) start time, so the relay is proved gone (`goneBy`); a proved-gone relay does not come
// back, so the re-check before the lock is retired fails only when it contradicts that — the start time it reads is the
// recorded one, or of another kind, or not an owned reading — and no longer when it cannot read the start time at all (a
// holder that is exiting during a Windows read). That absorbed transition is counted in one closed event. Driven on any
// platform: a win32-v1 record is compared the same way everywhere.

// A game whose loop-state says bootstrap and whose lock.json names `holder` (a live process of this test) with `recorded`.
async function deadRelayFixture(t, { recorded = W1 } = {}) {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  t.after(() => terminateIfAlive(holder));
  const lockPath = path.join(gameDir, 'lock.json');
  fs.writeFileSync(lockPath, JSON.stringify({
    serverPid: holder.pid, port: 1, sessionToken: init.sessionToken, startedAt: '2026-01-01T00:00:00.000Z', serverStartTime: recorded,
  }));
  return { gameDir, init, holder, lockPath, bytes: fs.readFileSync(lockPath) };
}

// Every signal (not a signal-0 probe) this process sends to `pid`, seen as it is sent; and, when `probes` is given, the
// answer of each signal-0 probe of `pid` in order (true: it answers, false: ESRCH), the real answer after the last.
function watchProcessSignals(t, pid, probes = []) {
  const sent = [];
  const realKill = process.kill;
  const script = [...probes];
  process.kill = function kill(target, signal, ...rest) {
    if (target === pid && signal === 0) {
      if (script.length) {
        const answers = script.shift();
        if (answers === false) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill', errno: -3 });
        return true;
      }
    } else if (target === pid) sent.push(signal ?? 'SIGTERM');
    return realKill.call(this, target, signal, ...rest);
  };
  t.after(() => { process.kill = realKill; });
  return sent;
}

// The diagnostic events of this test only (CI points the variable at the job's directory). The directory lives outside the
// game directory: a forced start clears that one, and the events must outlive it.
function ownDiagnosticEvents(t, _gameDir) {
  const dir = createOwnedTempDir('holdem-395-events');
  const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = dir;
  t.after(() => {
    if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
    else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before;
  });
  const file = path.join(dir, 'events.jsonl');
  const rows = (kind) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
    .filter((row) => row.kind === kind);
  // The fields of the events of `kind` (what the caller put in), and with `.rows` the rows as written.
  const fieldsOf = (kind) => rows(kind).map(({ t: _t, pid: _pid, kind: _kind, phase: _phase, ...fields }) => fields);
  fieldsOf.rows = rows;
  return fieldsOf;
}

// What `processStartTime` answers for `pid`: each of `answers` once, then null; every other pid is read for real.
function scriptedStartTimes(pid, answers) {
  const queue = [...answers];
  const state = { reads: 0 };
  const read = (other) => {
    if (other !== pid) return serverProcessStartTime(other);
    state.reads += 1;
    return queue.length ? queue.shift() : null;
  };
  return { read, state };
}

const RETIRE_OPTS = { port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES };

// The order that failed on Windows CI: the first check read the holder's different start time (the relay is gone, `reused`),
// and the re-check finds the pid still answering but cannot read its start time. The lock is retired, a new relay starts,
// the other process is not signalled, and the absorbed transition is one closed event (no pid, start time or token).
test('#395 a resume does not fail on a start time the re-check cannot read once the relay was proved gone: it retires the lock and counts it', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, init, holder, lockPath } = await deadRelayFixture(t);
  const events = ownDiagnosticEvents(t, gameDir);
  const sent = watchProcessSignals(t, holder.pid);
  const { read, state } = scriptedStartTimes(holder.pid, [win32At('05.0000000'), null]);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  assert.equal(state.reads, 2, 'each check read the start time once; nothing was read again');
  const lock = readJson(lockPath);
  assert.notEqual(lock.serverPid, holder.pid, 'the old lock was retired and a new relay wrote its own');
  assert.equal(loop.serverPid, lock.serverPid);
  assert.deepEqual(events('server-identity-absorbed'), [{ site: 'retire-relay-alive', goneBy: 'reused', observedStart: 'unreadable', pidAfter: 'alive' }]);
  assert.deepEqual(events('server-identity-changed'), [], 'it did not fail');
  // The row as written: the time, the kind, the phase and the four closed fields — no pid at all (not the recorded relay's, not
  // the process now holding its pid, not even the recorder's own), start time or token.
  const [row] = events.rows('server-identity-absorbed');
  assert.deepEqual(Object.keys(row).sort(), ['goneBy', 'kind', 'observedStart', 'phase', 'pidAfter', 'site', 't']);
  assert.ok(![init.sessionToken, W1, 'win32-v1'].some((value) => JSON.stringify(row).includes(value)), JSON.stringify(row));
  assert.deepEqual(sent, [], 'the process holding the pid was not signalled');
  assert.equal(holder.exitCode, null);
  assert.equal(holder.signalCode, null);
});

// The holder has exited by the time the re-check's read returns null: the probe after the failure is of that pid, so the event
// says `gone`. The holder is the child of a helper that reaps it at once (this process is blocked in the reader meanwhile,
// so a child of its own would stay unreaped and answer signal 0). POSIX only.
test('#395 the absorbed re-check says whether the pid still answered just after: gone once its holder has exited', {
  timeout: 40_000 * WIN32_SCALE, skip: process.platform === 'win32' && 'a POSIX process reaped by its own parent holds the pid',
}, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const parent = spawn(process.execPath, ['-e', [
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });",
    "child.on('exit', () => {});",
    "process.stdout.write(child.pid + '\\n');",
    'setInterval(() => {}, 1e6);',
  ].join(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => terminateIfAlive(parent));
  let line = '';
  const holderPid = await new Promise((resolve, reject) => {
    parent.stdout.on('data', (chunk) => { line += chunk; if (line.includes('\n')) resolve(Number(line.trim())); });
    parent.once('exit', () => reject(new Error('the helper exited')));
  });
  assert.ok(Number.isSafeInteger(holderPid) && holderPid > 1, 'the holder was started');
  const answers = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  let goneBeforeProbe = false;
  // Only a holder this test has not already seen gone is ended here: a pid seen gone may belong to another process.
  t.after(() => { if (!goneBeforeProbe) try { process.kill(holderPid, 'SIGKILL'); } catch { /* gone */ } });
  const lockPath = path.join(gameDir, 'lock.json');
  fs.writeFileSync(lockPath, JSON.stringify({
    serverPid: holderPid, port: 1, sessionToken: init.sessionToken, startedAt: '2026-01-01T00:00:00.000Z', serverStartTime: W1,
  }));
  const events = ownDiagnosticEvents(t, gameDir);
  let reads = 0;
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS,
    processStartTime: (pid) => {
      if (pid !== holderPid) return serverProcessStartTime(pid);
      reads += 1;
      if (reads === 1) return win32At('05.0000000');
      // Only the second read ends the holder: a later read of this number may be of another process.
      if (reads > 2) return serverProcessStartTime(pid);
      // The second read: the holder exits during it.
      process.kill(holderPid, 'SIGKILL');
      const until = Date.now() + 5_000;
      while (answers(holderPid) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      goneBeforeProbe = !answers(holderPid);
      return null;
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  assert.ok(goneBeforeProbe, 'the holder no longer answered when the read returned');
  assert.equal(reads, 2);
  assert.deepEqual(events('server-identity-absorbed'), [{ site: 'retire-relay-alive', goneBy: 'reused', observedStart: 'unreadable', pidAfter: 'gone' }]);
  assert.notEqual(readJson(lockPath).serverPid, holderPid, 'the old lock was retired');
});

// The other proofs of "the relay is gone" are absorbed the same way: the pid did not answer at all (`not-alive`), and the pid
// stopped answering while its start time was being read (`unreadable-then-gone`); each time it answers again, unreadable,
// at the re-check.
for (const [goneBy, probes, startAnswers, reads] of [
  ['not-alive', [false], [null], 1],
  ['unreadable-then-gone', [true, false], [null, null, null], 3],
]) {
  test(`#395 a resume absorbs the unreadable re-check for a relay found gone by ${goneBy}`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const { gameDir, holder, lockPath } = await deadRelayFixture(t);
    const events = ownDiagnosticEvents(t, gameDir);
    const sent = watchProcessSignals(t, holder.pid, probes);
    const { read, state } = scriptedStartTimes(holder.pid, startAnswers);
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
    t.after(() => loop.requestStop().catch(() => {}));
    await loop.resume();
    assert.equal(state.reads, reads);
    assert.deepEqual(events('server-identity-absorbed'), [{ site: 'retire-relay-alive', goneBy, observedStart: 'unreadable', pidAfter: 'alive' }]);
    assert.notEqual(readJson(lockPath).serverPid, holder.pid, 'the old lock was retired');
    assert.deepEqual(sent, []);
    assert.equal(holder.exitCode, null);
  });
}

// #409 17: the proof that a relay is gone is named in the failure too. The pid stopped answering while its start time was being
// read (`unreadable-then-gone`), and then answers again with the recorded start time (a pid that comes back to life): the
// re-check contradicts the proof, and the failure names it. The signal-0 probes are scripted (`watchProcessSignals`), so no
// seam of the product is needed.
test('#409 a resume names the proof that its dead relay was gone when the pid comes back with the recorded start time', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, holder, lockPath, bytes } = await deadRelayFixture(t);
  const events = ownDiagnosticEvents(t, gameDir);
  const sent = watchProcessSignals(t, holder.pid, [true, false]);
  const { read, state } = scriptedStartTimes(holder.pid, [null, null, W1]);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.resume(), (error) => { thrown = error; return error.code === CHANGED; });
  assert.deepEqual(failureDiagnostic(thrown), { site: 'retire-relay-alive', goneBy: 'unreadable-then-gone', recordedStart: 'win32-v1', observedStart: 'same' });
  assert.equal(state.reads, 3);
  assert.deepEqual(fs.readFileSync(lockPath), bytes, 'the lock was not retired');
  assert.deepEqual(events('server-identity-absorbed'), []);
  assert.deepEqual(sent, []);
});

// #409 17: a publish recovery stops its own relay and the pid then answers with a start time that cannot be read. Its own stop
// is not a proof that the relay is gone (only a first check that found it gone is), so the check before the lock is retired
// is not relaxed: the recovery refuses to retire the lock, nothing is absorbed and no new relay starts. The pid's answer is
// scripted at the recovery's own checkpoint after its stop.
test('#409 a publish recovery does not take its own stop of the relay for a proof that the relay is gone', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const events = ownDiagnosticEvents(t, gameDir);
  const dir = createOwnedTempDir('holdem-409-publish-stop');
  const shim = path.join(dir, 'publish-shim.cjs');
  fs.writeFileSync(shim, "process.stdout.write(JSON.stringify({ ok: false, code: 'PUBLISH_FAILED', message: 'relay unreachable' }) + '\\n');\nprocess.exitCode = 1;\n");
  let relayPid = null;
  let answering = false;
  let publishes = 0;
  const realKill = process.kill;
  process.kill = function kill(target, signal, ...rest) {
    if (answering && target === relayPid && signal === 0) return true;
    return realKill.call(this, target, signal, ...rest);
  };
  t.after(() => { process.kill = realKill; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (publishes > 0 && new URL(String(url)).pathname === '/api/health') {
      return Promise.resolve(new Response('{"ok":false}', { status: 503, headers: { 'content-type': 'application/json' } }));
    }
    return realFetch(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter(), loopOpts: {
    publishCliPath: shim,
    onPublishInvoke: () => { publishes += 1; },
    d9Checkpoint: (name) => { if (name === 'after-stop-server') answering = true; },
    processStartTime: (pid) => (answering && pid === relayPid ? null : serverProcessStartTime(pid)),
  } });
  await loop.resume();
  relayPid = loop.serverPid;
  assert.ok(Number.isInteger(relayPid), 'the loop started its relay');
  const failed = await loop.run().then(() => null, (error) => error);
  const wasAnswering = answering;
  answering = false;
  assert.ok(wasAnswering, 'the recovery stopped its relay');
  assert.equal(failed?.code, 'SERVER_STOP_UNCONFIRMED', String(failed?.stack ?? failed));
  assert.deepEqual(events('server-identity-absorbed'), []);
  assert.deepEqual(events('server-identity-changed'), []);
  await waitUntilDead(relayPid, 5_000 * WIN32_SCALE);
});

// What the relaxation is not: a re-check that reads the recorded start time again (a contradiction), one of another kind, or
// a value that is not an owned reading is still a relay that may be alive. The lock stays, no relay starts, nothing is
// absorbed, and the failure names the re-check and what it saw as before.
for (const [name, second, observedStart] of [
  ['the recorded start time again', W1, 'same'],
  ['a start time of another kind', 'utc-v1:Thu Jan  1 00:00:00 2026', 'other-kind'],
  ['a reading that is not an owned start time', 'Thu Jan  1 00:00:00 2026', 'invalid'],
]) {
  test(`#395 a resume still fails when the re-check before a dead relay's lock is retired reads ${name}`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const { gameDir, holder, lockPath, bytes } = await deadRelayFixture(t);
    const events = ownDiagnosticEvents(t, gameDir);
    const sent = watchProcessSignals(t, holder.pid);
    const { read, state } = scriptedStartTimes(holder.pid, [win32At('05.0000000'), second]);
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
    t.after(() => loop.requestStop().catch(() => {}));
    let thrown = null;
    await assert.rejects(loop.resume(), (error) => { thrown = error; return error.code === CHANGED; });
    assert.deepEqual(failureDiagnostic(thrown), { site: 'retire-relay-alive', goneBy: 'reused', recordedStart: 'win32-v1', observedStart });
    assert.equal(state.reads, 2);
    assert.deepEqual(fs.readFileSync(lockPath), bytes, 'the lock was not retired');
    assert.deepEqual(events('server-identity-absorbed'), []);
    assert.equal(events('server-identity-changed').length, 1);
    assert.deepEqual(sent, []);
    assert.equal(loop.serverPid ?? null, null, 'no relay was started');
  });
}

// The first check itself is not relaxed: a pid that answers while its start time cannot be read is a relay that may be alive,
// and the resume says the start time cannot be confirmed (as before).
test('#395 a pid that keeps answering with an unreadable start time at the first check is not a dead relay', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, holder, lockPath, bytes } = await deadRelayFixture(t);
  const events = ownDiagnosticEvents(t, gameDir);
  const sent = watchProcessSignals(t, holder.pid);
  const { read } = scriptedStartTimes(holder.pid, []);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, serverExitTransitionMs: 150, processStartTime: read } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.resume(), (error) => { thrown = error; return error.code === 'SERVER_IDENTITY_UNAVAILABLE'; });
  assert.equal(failureDiagnostic(thrown)?.site, 'reuse-start-time');
  assert.deepEqual(fs.readFileSync(lockPath), bytes, 'the lock was not retired');
  assert.deepEqual(events('server-identity-absorbed'), []);
  assert.deepEqual(sent, []);
});

// A lock whose record is not an owned start time never reads one at the re-check: unchanged, it may be alive.
test('#395 a lock without an owned start time record is not relaxed (the re-check may not read at all)', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, holder, lockPath, bytes } = await deadRelayFixture(t, { recorded: 'Thu Jan  1 00:00:00 2026' });
  const events = ownDiagnosticEvents(t, gameDir);
  watchProcessSignals(t, holder.pid, [false, true]);
  const { read } = scriptedStartTimes(holder.pid, []);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.resume(), (error) => { thrown = error; return error.code === CHANGED; });
  assert.equal(failureDiagnostic(thrown)?.site, 'retire-relay-alive');
  assert.equal(failureDiagnostic(thrown)?.goneBy, 'not-alive');
  assert.deepEqual(fs.readFileSync(lockPath), bytes);
  assert.deepEqual(events('server-identity-absorbed'), []);
});

// The same rule where a forced start retires the lock of a relay it has proved gone (`removeStoppedForceServerLock`): the
// first check read a different start time (`reused`), and the check before the lock is retired cannot read one.
test('#395 a forced start absorbs an unreadable start time at the check before it retires a dead relay\'s lock', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, holder, lockPath } = await deadRelayFixture(t);
  const events = ownDiagnosticEvents(t, gameDir);
  const sent = watchProcessSignals(t, holder.pid);
  const { read, state } = scriptedStartTimes(holder.pid, [win32At('05.0000000'), null]);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, stack: 100, force: true });
  assert.equal(state.reads, 2);
  assert.deepEqual(events('server-identity-absorbed'), [{ site: 'force-lock-after-stop', goneBy: 'reused', observedStart: 'unreadable', pidAfter: 'alive' }]);
  assert.notEqual(readJson(lockPath).serverPid, holder.pid, 'the old lock was retired');
  assert.deepEqual(sent, []);
  assert.equal(holder.exitCode, null);
});

for (const [name, second, code] of [
  ['the recorded start time again', W1, 'SERVER_ALIVE'],
  ['a start time of another kind', 'utc-v1:Thu Jan  1 00:00:00 2026', 'SERVER_ALIVE'],
]) {
  test(`#395 a forced start still refuses to retire the lock when the check reads ${name}`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const { gameDir, holder, lockPath, bytes } = await deadRelayFixture(t);
    const events = ownDiagnosticEvents(t, gameDir);
    const sent = watchProcessSignals(t, holder.pid);
    const { read } = scriptedStartTimes(holder.pid, [win32At('05.0000000'), second]);
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { ...RETIRE_OPTS, processStartTime: read } });
    t.after(() => loop.requestStop().catch(() => {}));
    await assert.rejects(loop.bootstrap({ ai: 1, stack: 100, force: true }), (error) => error.code === code);
    assert.deepEqual(fs.readFileSync(lockPath), bytes, 'the lock was not retired');
    assert.deepEqual(events('server-identity-absorbed'), []);
    assert.deepEqual(sent, []);
  });
}

// The same rule where a publish recovery retires the lock of a relay its first check found gone: the lock now names another
// live process whose start time reads differently (`reused`), and the check before the lock is retired cannot read it. The
// lock is retired, a new relay starts, the other process is not signalled, and the absorbed transition is one closed event.
test('#395 a publish recovery absorbs an unreadable start time at the check before it retires a dead relay\'s lock', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const events = ownDiagnosticEvents(t, gameDir);
  const dir = createOwnedTempDir('holdem-395-publish-retire');
  const shim = path.join(dir, 'publish-shim.cjs');
  fs.writeFileSync(shim, "process.stdout.write(JSON.stringify({ ok: false, code: 'PUBLISH_FAILED', message: 'relay unreachable' }) + '\\n');\nprocess.exitCode = 1;\n");
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30);'], { stdio: 'ignore' });
  t.after(() => terminateIfAlive(other));
  const sent = watchProcessSignals(t, other.pid);
  const { read, state } = scriptedStartTimes(other.pid, [win32At('05.0000000'), null]);
  const lockPath = path.join(gameDir, 'lock.json');
  let publishes = 0;
  // The first relay is this test's own child. It is ended where the lock is rewritten (and only there: ending it again by a
  // number that may be another process's by then is not done); the hook below ends it if the test fails before that.
  let relayToEnd = null;
  t.after(() => { if (relayToEnd !== null) { try { process.kill(relayToEnd, 'SIGKILL'); } catch { /* gone */ } } });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter(), loopOpts: {
    publishCliPath: shim,
    processStartTime: read,
    onPublishInvoke: () => {
      publishes += 1;
      if (publishes === 1) {
        fs.writeFileSync(lockPath, JSON.stringify({ ...readJson(lockPath), serverPid: other.pid, serverStartTime: W1 }));
        // The relay is gone and its pid is another process's now: what a reused pid looks like.
        const ended = relayToEnd;
        relayToEnd = null;
        process.kill(ended, 'SIGKILL');
      }
    },
  } });
  await loop.resume();
  const firstRelayPid = loop.serverPid;
  assert.ok(Number.isInteger(firstRelayPid) && firstRelayPid !== other.pid, 'the loop started its own relay');
  relayToEnd = firstRelayPid;
  const running = loop.run().then(() => null, (error) => error);
  await waitFor(() => events('server-identity-absorbed').length > 0 || null, 'the absorbed event', 30_000 * WIN32_SCALE);
  // The recovery went on to start a new relay and the loop took it: its lock, read before the stop removes it.
  const retired = await waitFor(() => {
    try { const lock = readJson(lockPath); return lock.serverPid !== other.pid && loop.serverPid === lock.serverPid ? lock : null; } catch { return null; }
  }, 'the lock of the new relay, taken by the loop', 30_000 * WIN32_SCALE);
  // The recovery finished: the new relay was verified and the loop logged it, with the pid the new lock names.
  await waitFor(() => readLoopLog(gameDir).some((row) => row.event === 'server-recovered' && row.serverPid === retired.serverPid) || null,
    'the recovery logged the new relay', 30_000 * WIN32_SCALE);
  await loop.requestStop().catch(() => {});
  await running;
  assert.deepEqual(events('server-identity-absorbed'), [{ site: 'publish-recovery-retire', goneBy: 'reused', observedStart: 'unreadable', pidAfter: 'alive' }]);
  assert.equal(state.reads, 2);
  assert.deepEqual(events('server-identity-changed'), []);
  assert.notEqual(retired.serverPid, other.pid, 'the lock of the gone relay was retired');
  assert.notEqual(retired.serverPid, firstRelayPid, 'a new relay');
  assert.deepEqual(sent, []);
  assert.equal(other.exitCode, null);
  assert.equal(other.signalCode, null);
});

// What the absorbed event carries is closed: tokens of the three closed sets and nothing a reading holds.
test('#395 the absorbed event projects closed tokens only', () => {
  const full = absorbedDiagnostic({
    site: 'retire-relay-alive', goneBy: 'reused', pidAfter: 'gone',
    pid: 4242, serverPid: 4242, serverStartTime: W1, startTime: W1, sessionToken: 'secret-token', message: 'x',
  });
  assert.deepEqual(full, { site: 'retire-relay-alive', goneBy: 'reused', observedStart: 'unreadable', pidAfter: 'gone' });
  assert.deepEqual(Object.keys(full).sort(), ['goneBy', 'observedStart', 'pidAfter', 'site']);
  for (const site of SERVER_IDENTITY_ABSORBED_SITES) {
    for (const goneBy of ['reused', 'not-alive', 'unreadable-then-gone', 'stopped']) {
      assert.deepEqual(absorbedDiagnostic({ site, goneBy }), { site, goneBy, observedStart: 'unreadable' });
    }
  }
  assert.equal(absorbedDiagnostic({ site: 'adopt-lock-confirm', goneBy: 'reused' }), null, 'a site that is not an absorbing one');
  assert.equal(absorbedDiagnostic({ site: 'retire-relay-alive', goneBy: 'maybe' }), null, 'a goneBy that is no proof');
  assert.equal(absorbedDiagnostic({ site: 'retire-relay-alive' }), null);
  assert.equal(absorbedDiagnostic({ goneBy: 'reused' }), null);
  assert.equal(absorbedDiagnostic(null), null);
  assert.equal(absorbedDiagnostic(undefined), null);
  assert.deepEqual(absorbedDiagnostic({ site: 'retire-relay-alive', goneBy: 'reused', pidAfter: 'pid 4242' }),
    { site: 'retire-relay-alive', goneBy: 'reused', observedStart: 'unreadable' }, 'a pidAfter outside its set is dropped');
});

// Every site the loop passes to the re-check is in the closed set the event projects (and every one of the set is passed).
test('#395 the sites the loop absorbs at are the sites the event names', () => {
  const source = fs.readFileSync(new URL('../tools/game-loop.js', import.meta.url), 'utf8');
  const used = [...source.matchAll(/recheckGoneRelay\([^()]*\{\s*site:\s*'([a-z-]+)'/g)].map((match) => match[1]);
  assert.ok(used.length >= 3, 'the loop passes its sites to the re-check');
  assert.deepEqual([...new Set(used)].sort(), [...SERVER_IDENTITY_ABSORBED_SITES].sort());
});

// Another valid start time of the same kind as `value`: for win32-v1, 100 ns away.
function anotherStartOfKind(value) {
  if (value.startsWith('win32-v1:')) return value.replace(/(\d)Z$/, (_, digit) => `${digit === '9' ? 8 : Number(digit) + 1}Z`);
  const other = 'utc-v1:Thu Jan  1 00:00:00 2026';
  return value === other ? 'utc-v1:Fri Jan  2 00:00:00 2026' : other;
}

// A new relay's start time is read at its spawn and again once its health answers. Two different valid readings of
// one kind fail that check, and the failure names it with what it compared: the kind, that the reading was another
// one, and between two win32-v1 readings how far apart (here 100 ns). The readings after are real again, so the
// relay child is ended.
test('#395 a new relay whose start time reads differently once its health answers: the check is named and the child ended', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const readsOf = new Map();
  let child = null;
  let kind = null;
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    processStartTime: (pid) => {
      const real = serverProcessStartTime(pid);
      if (pid === process.pid) return real;
      const n = (readsOf.get(pid) ?? 0) + 1;
      readsOf.set(pid, n);
      // Its spawn, then its health: the second read of the relay child.
      if (n === 2 && real !== null) { child = pid; kind = kindOf(real); return anotherStartOfKind(real); }
      return real;
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
  assert.ok(child, 'the relay child was read a second time');
  assert.deepEqual(failureDiagnostic(thrown), {
    site: 'startup-start-time-changed', changed: 'start', recordedStart: kind, observedStart: 'other',
    ...(kind === 'win32-v1' ? { startGap: 'under-1ms' } : {}),
  });
  await waitUntilDead(child, 5_000 * WIN32_SCALE);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
});

// The order C2' of the design: a new relay passes its health, binding and capability checks, and then
// the start-time read after its binding returns null once. The failure names that check; the read that
// follows (the stop's) is real again, so the relay child is ended and the loop lock released.
test('#395 a new relay whose start time reads null once after its binding: the check is named and the child ended', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const readsOf = new Map();
  let child = null;
  let kind = null;
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    processStartTime: (pid) => {
      if (pid === process.pid) return serverProcessStartTime(pid);
      const n = (readsOf.get(pid) ?? 0) + 1;
      readsOf.set(pid, n);
      // Its spawn, its health, then its binding: the third read of the relay child.
      if (n === 3) { child = pid; return null; }
      const real = serverProcessStartTime(pid);
      // The kind recorded at its spawn (the first read).
      if (n === 1 && real !== null) kind = kindOf(real);
      return real;
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
  assert.ok(child, 'the relay child was read a third time');
  assert.deepEqual(failureDiagnostic(thrown), {
    site: 'startup-after-binding', changed: 'start', recordedStart: kind, observedStart: 'unreadable', pidAfter: 'alive',
  });
  await waitUntilDead(child, 5_000 * WIN32_SCALE);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
});

// A new relay passes its health and its binding, and is then ended by a signal before the check after its binding
// (here SIGKILL, once the authenticated snapshot has answered and the child has been reaped). The check names itself and
// that the child exited, without reading the start time of a pid that is gone; the loop lock is released. POSIX only:
// there a signal-0 probe fails only once this process has reaped the child, which also records its exit on the loop's
// handle. On Windows the probe fails as soon as the process ends, before the handle hears of it, so the check finds
// the start time unreadable and the pid gone instead (a diagnostic of its own, also correct).
test('#395 a new relay ended by a signal after its binding: the check names that the child exited', {
  timeout: 20_000 * WIN32_SCALE, skip: process.platform === 'win32' && 'no POSIX signal; the probe sees the exit before the child handle does',
}, async (t) => {
  const gameDir = tmpGame();
  const realFetch = globalThis.fetch;
  let killed = null;
  globalThis.fetch = async (url, options) => {
    const response = await realFetch(url, options);
    const target = new URL(String(url));
    const token = target.searchParams.get('token') ?? '';
    if (killed !== null || target.pathname !== '/api/snapshot' || token.startsWith('SIDECAR_AUTH_CHALLENGE_')) return response;
    const body = await response.text();
    killed = readJson(path.join(gameDir, 'lock.json')).serverPid;
    process.kill(killed, 'SIGKILL');
    // Reaped by this process (so its handle has recorded the signal) once a signal-0 probe no longer reaches it.
    await waitUntilDead(killed, 5_000 * WIN32_SCALE);
    return new Response(body, { status: response.status, headers: response.headers });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  // Every start-time read of the relay's pid once it was killed (the check, and the stop after it, read none).
  let readsAfterKill = 0;
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    processStartTime: (pid) => {
      if (killed !== null && pid === killed) readsAfterKill += 1;
      return serverProcessStartTime(pid);
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
  globalThis.fetch = realFetch;
  assert.ok(killed, 'the authenticated snapshot was answered');
  assert.deepEqual(failureDiagnostic(thrown), { site: 'startup-after-binding', changed: 'exited' });
  assert.equal(readsAfterKill, 0, 'no start time was read for the pid of the child that had exited');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
});

// #409 18: the order Windows produces for the test above: the probe sees the process end before the loop's child handle hears of
// it. The start time after the binding is unreadable and the one probe after it fails (the pid is gone), while the child
// handle has not recorded an exit: the check names the start time that could not be read and that the pid is gone. Scripted,
// so it runs on any platform; the probe is answered once and every other probe is real, so the stop ends the child.
test('#409 a new relay whose start time is unreadable after its binding and whose pid is then gone: the check says so', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const readsOf = new Map();
  let child = null;
  let kind = null;
  let pendingProbe = false;
  const realKill = process.kill;
  process.kill = function kill(target, signal, ...rest) {
    if (pendingProbe && target === child && signal === 0) {
      pendingProbe = false;
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill', errno: -3 });
    }
    return realKill.call(this, target, signal, ...rest);
  };
  t.after(() => { process.kill = realKill; });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    processStartTime: (pid) => {
      if (pid === process.pid) return serverProcessStartTime(pid);
      const n = (readsOf.get(pid) ?? 0) + 1;
      readsOf.set(pid, n);
      // Its spawn, its health, then its binding: the third read of the relay child, after which one probe says it is gone.
      if (n === 3) { child = pid; pendingProbe = true; return null; }
      const real = serverProcessStartTime(pid);
      if (n === 1 && real !== null) kind = kindOf(real);
      return real;
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
  process.kill = realKill;
  assert.ok(child, 'the relay child was read a third time');
  assert.equal(pendingProbe, false, 'the probe after the unreadable start time was made');
  assert.deepEqual(failureDiagnostic(thrown), {
    site: 'startup-after-binding', changed: 'start', recordedStart: kind, observedStart: 'unreadable', pidAfter: 'gone',
  });
  await waitUntilDead(child, 5_000 * WIN32_SCALE);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
});

// The merge of the new relay's start time into its lock is read back at once. A reader that gives the relay a value
// JSON cannot keep (Infinity, written as null) passes every comparison before the merge and fails that read-back:
// the failure names the merge and that the start time is what changed. Not a cause of the CI failures (the real
// reader gives a string or null); the merge check is reached without a competing writer. The stop reads the same
// value, so it ends the child.
test('#395 a merged lock read back with another start time names the merge', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    processStartTime: (pid) => (pid === process.pid ? serverProcessStartTime(pid) : Infinity),
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  let thrown = null;
  await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
  assert.deepEqual(failureDiagnostic(thrown), { site: 'startup-lock-merge', changed: 'start' });
  const relayPid = JSON.parse(fs.readFileSync(path.join(gameDir, 'lock.json'), 'utf8')).serverPid;
  await waitUntilDead(relayPid, 5_000 * WIN32_SCALE);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
});

// The read-back also finds the lock gone, or compares the pid, the port and the session token. A lock removed, or
// whose one field changed, between the merge's write and its read-back is named with that. The relay child (its pid
// taken before the change) is ended and the loop lock released. A changed pid is one no process can hold. A lock
// whose start time and pid both changed is named by the first comparison, the start time.
for (const [changed, change, label = changed] of [
  ['absent', null],
  ['start', (lock) => ({ serverStartTime: anotherStartOfKind(lock.serverStartTime), serverPid: 2_000_000_000 }), 'start time and pid'],
  ['port', (lock) => ({ port: lock.port === 65_535 ? lock.port - 1 : lock.port + 1 })],
  ['pid', () => ({ serverPid: 2_000_000_000 })],
  ['token', (lock) => ({ sessionToken: `${lock.sessionToken.slice(0, -1)}${lock.sessionToken.endsWith('a') ? 'b' : 'a'}` })],
]) {
  test(`#395 a merged lock read back with another ${label} names the merge and the ${changed}`, { timeout: 20_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const lockPath = path.join(gameDir, 'lock.json');
    const realRename = fs.renameSync;
    let childPid = null;
    fs.renameSync = function renameSync(from, to, ...rest) {
      const done = realRename.call(this, from, to, ...rest);
      // The loop's own write of the lock (the relay writes its lock in its own process): the merge of its start time.
      if (childPid === null && path.resolve(String(to)) === path.resolve(lockPath)) {
        const lock = readJson(lockPath);
        if (lock.serverStartTime !== undefined) {
          childPid = lock.serverPid;
          if (change) fs.writeFileSync(lockPath, JSON.stringify({ ...lock, ...change(lock) }));
          else fs.unlinkSync(lockPath);
        }
      }
      return done;
    };
    t.after(() => { fs.renameSync = realRename; });
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
      port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    } });
    t.after(() => loop.requestStop().catch(() => {}));
    let thrown = null;
    await assert.rejects(loop.bootstrap({ ai: 1, stack: 100 }), (error) => { thrown = error; return error.code === CHANGED; });
    fs.renameSync = realRename;
    assert.ok(childPid, 'the merge was written');
    assert.deepEqual(failureDiagnostic(thrown), { site: 'startup-lock-merge', changed });
    await waitUntilDead(childPid, 5_000 * WIN32_SCALE);
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed bootstrap released the loop lock');
  });
}

// A managed loop resumes over the managed relay a previous loop left running (its lock carries no start time, so the
// first check reads none). Its adoption reads the relay's start time once to fix it, then again after the lock is
// confirmed, after the binding is re-checked, and after the capability read. One of those later reads returning null
// fails the check that made it, and the failure names that check: the start time is what changed, and the pid
// still answered. The relay is the test's, so it is left as it was.
for (const [read, site, extra] of [
  [2, 'adopt-lock-confirm', { changed: 'start' }],
  [3, 'adopt-after-binding', {}],
  [4, 'adopt-after-capability', {}],
]) {
  test(`#395 a managed relay's adoption names the check whose start-time read was null (${site})`, { timeout: 30_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
    const relay = spawn(process.execPath, [SERVER, '--game-dir', gameDir, '--port', '0', '--token', init.sessionToken, '--control-protocol', '1'], { stdio: 'ignore' });
    t.after(() => terminateIfAlive(relay));
    await waitFor(async () => {
      let lock;
      try { lock = readJson(path.join(gameDir, 'lock.json')); } catch { return null; }
      if (lock.serverPid !== relay.pid) return null;
      try {
        const response = await fetch(`http://127.0.0.1:${lock.port}/api/health`, { signal: AbortSignal.timeout(2_000) });
        return (await response.json())?.ok === true;
      } catch { return null; }
    }, 'the managed relay did not become healthy', 5_000 * WIN32_SCALE);
    let reads = 0;
    let kind = null;
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
      port: 0, waitMs: 40, controlProtocolVersion: 1, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      processStartTime: (pid) => {
        if (pid !== relay.pid) return serverProcessStartTime(pid);
        reads += 1;
        if (reads === read) return null;
        const real = serverProcessStartTime(pid);
        if (real !== null) kind ??= kindOf(real);
        return real;
      },
    } });
    t.after(() => loop.requestStop().catch(() => {}));
    let thrown = null;
    await assert.rejects(loop.resume(), (error) => { thrown = error; return error.code === CHANGED; });
    assert.ok(reads >= read, `the relay's start time was read ${reads} times`);
    assert.deepEqual(failureDiagnostic(thrown), {
      site, ...extra, recordedStart: kind, observedStart: 'unreadable', pidAfter: 'alive',
    });
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false, 'the failed resume released the loop lock');
  });
}

// Every value a site names for what changed is kept at that site. Written out here, apart from the module's table, so
// that a value the module stops admitting at one site shows.
test('#395 each site keeps every value it names for what changed', () => {
  const named = {
    'force-lock-before-signal': ['absent', 'pid', 'port', 'token'],
    'force-lock-at-signal': ['absent', 'pid', 'port', 'token'],
    'force-lock-after-stop-replaced': ['pid', 'port', 'token'],
    'adopt-lock-confirm': ['pid', 'port', 'token', 'start'],
    'startup-start-time-changed': ['pid', 'start'],
    'startup-after-binding': ['exited', 'start'],
    'startup-lock-merge': ['absent', 'start', 'pid', 'port', 'token'],
    'publish-recovery-owner': ['pid', 'loop-none'],
  };
  for (const [site, values] of Object.entries(named)) {
    for (const changed of values) {
      assert.deepEqual(failureDiagnostic({ code: CHANGED, site, changed }), { site, changed }, `${site}: ${changed}`);
    }
  }
});

// A forced start checks the relay's lock before its first signal (`force-lock-before-signal`, after reading the relay's
// start time) and once more just before it (`force-lock-at-signal`, after the awaited listener and token checks). A
// lock whose port changed in between is named by the check that saw it, with what changed, and nothing is signalled.
for (const [site, when] of [['force-lock-before-signal', 'start-time'], ['force-lock-at-signal', 'token']]) {
  test(`#395 a forced start names the lock check that saw the lock change, and what changed (${site})`, { timeout: 20_000 * WIN32_SCALE }, async (t) => {
    if (!REAL_LSOF) {
      t.skip('lsof is required for authoritative listener binding');
      return;
    }
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    const external = await startExternalServer(gameDir, init.sessionToken);
    t.after(() => terminateIfAlive(external.child));
    const lockPath = path.join(gameDir, 'lock.json');
    const { port } = external.lock;
    let moved = false;
    const move = () => {
      if (moved) return;
      moved = true;
      fs.writeFileSync(lockPath, JSON.stringify({ ...readJson(lockPath), port: port === 65_535 ? port - 1 : port + 1 }));
    };
    const realFetch = globalThis.fetch;
    // The token check of the relay the force path is about to signal.
    globalThis.fetch = (url, options) => {
      if (when === 'token' && new URL(String(url)).port === String(port)) move();
      return realFetch(url, options);
    };
    t.after(() => { globalThis.fetch = realFetch; });
    const signals = [];
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
      port: 0, forceStopMs: 100, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      // The relay's start-time reads, once its lock is pinned.
      processStartTime: (pid) => {
        const value = serverProcessStartTime(pid);
        if (when === 'start-time' && pid === external.child.pid) move();
        return value;
      },
      signalProcess: (pid, signal) => { signals.push([pid, signal]); },
    } });
    t.after(() => loop.requestStop().catch(() => {}));
    const error = await loop.bootstrap({ ai: 1, force: true }).then(() => null, (failure) => failure);
    assert.ok(moved, `the force path reached the relay's ${when === 'token' ? 'token check' : 'start-time read'}`);
    assert.equal(error?.code, CHANGED, String(error?.stack ?? error));
    assert.deepEqual(failureDiagnostic(error), { site, changed: 'port' });
    assert.deepEqual(signals, [], 'nothing was signalled');
    assert.doesNotThrow(() => process.kill(external.child.pid, 0), 'the relay is alive');
  });
}

// An error whose code answers `first` on its 1st, 3rd, ... read and `second` on the others, with `fields`.
function flippingCodeError(first, second, fields) {
  let reads = 0;
  return Object.defineProperty(Object.assign(new Error('flipping'), fields), 'code', {
    enumerable: true, get: () => (reads++ % 2 === 0 ? first : second), set() {},
  });
}
// `entries` with one more enumerable entry, `failing`, whose read throws.
function withFailingEntry(entries) {
  return Object.defineProperty({ ...entries }, 'failing', {
    enumerable: true, get() { throw Object.assign(new Error('failing read'), { code: 'EIO' }); },
  });
}
// The kind of a start-time reading (`win32-v1:…` -> `win32-v1`).
function kindOf(reading) {
  return reading.split(':', 1)[0];
}
// `error` whose `name` answers `value` to its first read and fails every later one (`failFirst`: every read fails).
function answersOnce(error, name, value, { failFirst = false } = {}) {
  let reads = 0;
  return Object.defineProperty(error, name, {
    enumerable: true,
    get() {
      reads += 1;
      if (failFirst || reads > 1) throw Object.assign(new Error(`${name} read again`), { code: 'EIO' });
      return value;
    },
  });
}
const DIAGNOSTIC_FIELDS = ['site', 'changed', 'goneBy', 'recordedStart', 'observedStart', 'startGap', 'pidAfter'];
const storedDiagnostic = (row) => Object.fromEntries(DIAGNOSTIC_FIELDS.filter((name) => Object.hasOwn(row, name)).map((name) => [name, row[name]]));

// A failed publication sends the loop to its publish recovery, which finds the relay unhealthy. Its lock now names a
// live process that is not this loop's relay (that process's pid and start time). The recovery does not stop its own
// relay for that lock: the owner check names itself and that the pid changed, and the other process is not signalled.
test('#395 a publish recovery whose relay lock names another live process names the owner check and the pid', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const dir = createOwnedTempDir('holdem-395-publish-owner');
  const shim = path.join(dir, 'publish-shim.cjs');
  fs.writeFileSync(shim, "process.stdout.write(JSON.stringify({ ok: false, code: 'PUBLISH_FAILED', message: 'relay unreachable' }) + '\\n');\nprocess.exitCode = 1;\n");
  // Alive until the test ends it (SIGKILL), and saying so when any catchable signal reaches it.
  const other = spawn(process.execPath, ['-e',
    "for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => process.stdout.write(name + '\\n'));"
    + ' setInterval(() => {}, 1 << 30);'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let signals = '';
  other.stdout.on('data', (chunk) => { signals += chunk; });
  // Every signal this process sends to it (a probe, signal 0, is not one), seen as it is sent.
  const sent = [];
  const realKill = process.kill;
  process.kill = function kill(pid, signal, ...rest) {
    if (pid === other.pid && signal !== 0) sent.push(signal ?? 'SIGTERM');
    return realKill.call(this, pid, signal, ...rest);
  };
  t.after(() => { process.kill = realKill; });
  t.after(() => terminateIfAlive(other));
  const otherStart = await waitFor(() => serverProcessStartTime(other.pid), 'the other process\'s start time', 5_000 * WIN32_SCALE);
  const lockPath = path.join(gameDir, 'lock.json');
  let publishes = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (publishes > 0 && new URL(String(url)).pathname === '/api/health') {
      return Promise.resolve(new Response('{"ok":false}', { status: 503, headers: { 'content-type': 'application/json' } }));
    }
    return realFetch(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter(), loopOpts: {
    publishCliPath: shim,
    onPublishInvoke: () => {
      publishes += 1;
      if (publishes === 1) fs.writeFileSync(lockPath, JSON.stringify({ ...readJson(lockPath), serverPid: other.pid, serverStartTime: otherStart }));
    },
  } });
  await loop.resume();
  const relayPid = loop.serverPid;
  assert.ok(Number.isInteger(relayPid) && relayPid !== other.pid, 'the loop started its own relay');
  const failed = await loop.run().then(() => null, (error) => error);
  assert.ok(publishes >= 1, 'the publication was tried');
  assert.equal(failed?.code, CHANGED, String(failed?.stack ?? failed));
  assert.deepEqual(failureDiagnostic(failed), { site: 'publish-recovery-owner', changed: 'pid' });
  assert.deepEqual(sent, [], 'no signal was sent to the other process');
  assert.equal(other.exitCode, null, 'the other process was not ended');
  assert.equal(other.signalCode, null, 'the other process was not ended');
  assert.equal(signals, '', 'no signal reached the other process');
});

// A stop reads each of its failures once, and records and throws that one reading: the code (an unreadable one is
// recorded as 'ERROR' and thrown as none), the message and the diagnostic of that code (a CHANGED-only site has none
// under UNAVAILABLE). The coach adapter's disposal fails with an error whose fields answer differently on each read.
for (const [name, makeError, code, diagnostic] of [
  ['a code that answers differently on each read',
    () => flippingCodeError(CHANGED, 'SERVER_IDENTITY_UNAVAILABLE', { site: 'startup-after-binding', changed: 'exited' }),
    CHANGED, { site: 'startup-after-binding', changed: 'exited' }],
  ['a field that answers once and then fails',
    () => answersOnce(Object.assign(new Error('close'), { code: CHANGED, site: 'startup-after-binding' }), 'changed', 'exited'),
    CHANGED, { site: 'startup-after-binding', changed: 'exited' }],
  ['a code that cannot be read',
    () => answersOnce(Object.assign(new Error('close'), { site: 'startup-after-binding', changed: 'exited' }), 'code', undefined, { failFirst: true }),
    undefined, {}],
]) {
  test(`#395 a stop records and throws one reading of its failure (${name})`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const init = await seedFinishedGame(gameDir);
    const upper = makeCoachAdapter();
    upper.dispose = async () => { throw makeError(); };
    const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
    await loop.resume();
    await loop.run().catch(() => {});
    // A stop after a failed one disposes the adapter again: what it throws and what it records are its own.
    const thrown = await loop.requestStop().then(() => null, (error) => error);
    const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(cleanupError?.code, code ?? 'ERROR', JSON.stringify(cleanupError));
    assert.deepEqual(storedDiagnostic(cleanupError), diagnostic, JSON.stringify(cleanupError));
    assert.ok(thrown, 'the stop failed');
    assert.equal(thrown.code, code);
    assert.equal(thrown.message, cleanupError.message);
    assert.deepEqual(storedDiagnostic(thrown), diagnostic);
  });
}

// What a stop throws for a failure carries each field the repository reads from it, read the way its reader reads it,
// and what loop-state records is that same reading: `details` as JSON writes them (through their `toJSON`, which gets
// each entry's key, without an entry that cannot be read or written, an array keeping its length; details that cannot
// be read are none, and details the failure has are recorded even when JSON writes them as false); the session
// manager's `errorDetail` (its run, cleanup and refusal tuples) and `cleanupFailure` (its code, an accessor of its
// class here); an existing `runError`; a deadline's `cause` (its code); and the refusal tuples a run's failure record
// keeps, since this stop runs inside the run (its record is the run's error of the next stop) — for the code whose
// tuple is in its details, read there by name once, whatever JSON writes for those details; from an envelope that is
// a function, as from an object; and none for a failure that is a function. The diagnostic is read before the details'
// own `toJSON` runs. What the stop throws has the failure's own message, none when it has none. A failure that is not
// an object is recorded and thrown as it always was; one that is undefined is recorded, and the stop throws an error
// without a code, as reading its code always made it.
class LockRefusal extends Error { get code() { return 'LOOP_LOCK_LOST'; } }
class TimerDetails { constructor() { this.elapsedNs = 5n; } toJSON() { return { elapsedNs: String(this.elapsedNs) }; } }
// Details whose own `toJSON` gives `value`, with the refusal tuple `tuple` as properties JSON does not write.
const blockedDetails = (value, tuple) => Object.defineProperties({ toJSON: () => value },
  Object.fromEntries(Object.entries(tuple).map(([name, entry]) => [name, { value: entry }])));
// A property that answers `values` in turn, one per read (the last one after that).
const answering = (target, name, values) => {
  let reads = 0;
  return Object.defineProperty(target, name, { enumerable: true, get: () => values[Math.min(reads++, values.length - 1)] });
};
// A value whose `toJSON` gives the key it is written under.
class KeyEcho { toJSON(key) { return `written as ${key}`; } }
const revoked = () => { const { proxy, revoke } = Proxy.revocable({ pid: 4242 }, {}); revoke(); return proxy; };
const unreadableTuple = () => Object.defineProperty({ serverCode: 'NONE' }, 'httpStatus', {
  enumerable: true, get() { throw Object.assign(new Error('failing read'), { code: 'EIO' }); },
});
for (const [name, makeError, expect] of [
  ['entries that can be read', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED',
    details: withFailingEntry({ pid: 4242, closeConfirmed: false }),
    errorDetail: withFailingEntry({ run: 'CHILD_SIGNAL_FAILED', cleanup: 'CHILD_CLOSE_UNCONFIRMED' }),
  }), { details: { pid: 4242, closeConfirmed: false }, errorDetail: { run: 'CHILD_SIGNAL_FAILED', cleanup: 'CHILD_CLOSE_UNCONFIRMED' } }],
  ['details written through their toJSON', () => Object.assign(new Error('close'), { code: 'CHILD_CLOSE_UNCONFIRMED', details: new TimerDetails() }),
    { details: { elapsedNs: '5' } }],
  ['details that cannot be read', () => Object.assign(new Error('close'), { code: 'CHILD_CLOSE_UNCONFIRMED', details: revoked() }),
    { details: undefined }],
  ['a refusal tuple in errorDetail with a field that cannot be read', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED',
    errorDetail: { run: 'CHILD_SIGNAL_FAILED', cleanup: 'CHILD_CLOSE_UNCONFIRMED', rejection: unreadableTuple() },
  }), { errorDetail: { run: 'CHILD_SIGNAL_FAILED', cleanup: 'CHILD_CLOSE_UNCONFIRMED', rejection: { serverCode: 'NONE' } } }],
  ['a cleanup refusal whose code is an accessor of its class', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', cleanupFailure: new LockRefusal('lock'),
  }), { cleanupFailure: { code: 'LOOP_LOCK_LOST' } }],
  ['refusal tuples', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED',
    rejection: { httpStatus: 409, serverCode: 'NONE' },
    recheckRejection: { httpStatus: 503, serverCode: 'NONE' },
  }), { runError: { code: 'CHILD_CLOSE_UNCONFIRMED', rejection: { httpStatus: 409, serverCode: 'NONE' }, recheckRejection: { httpStatus: 503, serverCode: 'NONE' } } }],
  ['a refusal tuple its envelope carries', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', envelope: { rejection: { httpStatus: 409, serverCode: 'NONE' } },
  }), { runError: { code: 'CHILD_CLOSE_UNCONFIRMED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['the refusal tuple of a code that reports its own', () => Object.assign(new Error('close'), {
    code: 'PUBLISH_REJECTED', httpStatus: 409, serverCode: 'NONE',
  }), { code: 'PUBLISH_REJECTED', thrownCode: 'PUBLISH_REJECTED', runError: { code: 'PUBLISH_REJECTED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['the refusal tuple a code reports in its details', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED',
    details: Object.defineProperties({}, { httpStatus: { value: 409 }, serverCode: { value: 'NONE' } }),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['the refusal tuple a code reports in details whose toJSON gives null', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED', details: blockedDetails(null, { httpStatus: 409, serverCode: 'NONE' }),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', recordedDetails: null,
    runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['the refusal tuple a code reports in details whose toJSON gives text', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED', details: blockedDetails('blocked', { httpStatus: 409, serverCode: 'NONE' }),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', recordedDetails: 'blocked',
    runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['the refusal tuple a code reports in details, a BigInt that their toJSON writes as text', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED', details: blockedDetails({ httpStatus: '409' }, { httpStatus: 409n, serverCode: 'NONE' }),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', recordedDetails: { httpStatus: '409' },
    runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 0, serverCode: 'NONE' } } }],
  ['the refusal tuple a code reports in details, read once', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED', details: answering({ serverCode: 'NONE' }, 'httpStatus', [409, 503]),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', recordedDetails: { serverCode: 'NONE', httpStatus: 409 },
    runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  ['both refusal tuples its envelope carries', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED',
    envelope: { rejection: { httpStatus: 409, serverCode: 'NONE' }, recheckRejection: { httpStatus: 503, serverCode: 'NONE' } },
  }), { runError: { code: 'CHILD_CLOSE_UNCONFIRMED', rejection: { httpStatus: 409, serverCode: 'NONE' }, recheckRejection: { httpStatus: 503, serverCode: 'NONE' } } }],
  ['the refusal tuples of an envelope that is a function', () => Object.assign(new Error('close'), {
    code: 'PUBLISH_REJECTED',
    envelope: Object.assign(function envelope() {}, { httpStatus: 409, serverCode: 'NONE', recheckRejection: { httpStatus: 503, serverCode: 'NONE' } }),
  }), { code: 'PUBLISH_REJECTED', thrownCode: 'PUBLISH_REJECTED',
    runError: { code: 'PUBLISH_REJECTED', rejection: { httpStatus: 409, serverCode: 'NONE' }, recheckRejection: { httpStatus: 503, serverCode: 'NONE' } } }],
  ['a failure that is a function', () => Object.assign(function failure() {}, {
    code: 'CHILD_CLOSE_UNCONFIRMED', rejection: { httpStatus: 409, serverCode: 'NONE' },
  }), { thrownMessage: undefined, runError: { code: 'CHILD_CLOSE_UNCONFIRMED' } }],
  ['a diagnostic read before the details\' toJSON', () => {
    const error = answersOnce(Object.assign(new Error('close'), { code: CHANGED, changed: 'exited' }), 'site', 'startup-after-binding');
    error.details = { toJSON: () => ({ site: String(error.site) }) };
    return error;
  }, { code: CHANGED, thrownCode: CHANGED, diagnostic: { site: 'startup-after-binding', changed: 'exited' } }],
  ['details written as JSON writes them', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: { phase: new KeyEcho(), list: ['x', undefined] },
  }), { details: { phase: 'written as phase', list: ['x', null] } }],
  ['details that are an array with an undefined entry', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: ['x', undefined],
  }), { details: ['x', null] }],
  ['details JSON writes as false', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: { toJSON: () => false },
  }), { recordedDetails: false }],
  ['an existing run error, and a failure without a message', () => ({ code: 'CHILD_CLOSE_UNCONFIRMED', runError: { code: 'CHILD_SIGNAL_FAILED' } }),
    { message: '[object Object]', thrownMessage: undefined, thrownRunError: { code: 'CHILD_SIGNAL_FAILED' } }],
  ['a deadline\'s cause', () => Object.assign(new Error('deadline'), {
    code: 'FINALIZATION_DEADLINE_EXCEEDED', cause: Object.assign(new Error('publish'), { code: 'PUBLISH_FAILED' }),
  }), { code: 'FINALIZATION_DEADLINE_EXCEEDED', thrownCode: 'FINALIZATION_DEADLINE_EXCEEDED', thrownCause: { code: 'PUBLISH_FAILED' } }],
  // #409 7c: a `toJSON` entry of what the details' own `toJSON` gave is an entry JSON leaves out (a function), not the hook of the
  // temporary object that carries it (a hook that gave an object with a `toJSON` entry of its own was recorded as that entry).
  ['an entry named toJSON in what the details\' toJSON gave', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: { toJSON: () => ({ keep: 1, toJSON: () => ({ toJSON: 'hooked' }) }) },
  }), { details: { keep: 1 } }],
  // #409 8a: a details function whose `toJSON` gives entries a function cannot take (`name`, `length`).
  ['details that are a function whose toJSON gives name and length', () => Object.assign(new Error('close'), {
    code: 'PENDING_ANNOTATION_BLOCKED',
    details: Object.assign(function details() {}, { toJSON: () => ({ name: 'n', length: 3, prototype: {} }), httpStatus: 409, serverCode: 'NONE' }),
  }), { code: 'PENDING_ANNOTATION_BLOCKED', thrownCode: 'PENDING_ANNOTATION_BLOCKED', recordedDetails: { name: 'n', length: 3, prototype: {} },
    runError: { code: 'PENDING_ANNOTATION_BLOCKED', rejection: { httpStatus: 409, serverCode: 'NONE' } } }],
  // #409 9: a message JSON cannot write loses no record.
  ['a message that JSON cannot write', () => Object.defineProperty(new Error('x'), 'message', {
    value: { toJSON() { throw new Error('unwritable'); } }, enumerable: true,
  }), { code: 'ERROR', thrownCode: undefined, message: 'Cleanup failed', thrownMessageIsRaw: true }],
  ['a message whose toJSON gives null', () => Object.defineProperty(new Error('x'), 'message', {
    value: { toJSON() { return null; } }, enumerable: true,
  }), { code: 'ERROR', thrownCode: undefined, message: null, thrownMessageIsRaw: true }],
  // #409 r2: a details object whose prototype trap throws (a proxy) is not taken for a boxed primitive, and keeps its entries.
  ['details that are a proxy whose prototype cannot be read', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: new Proxy({ pid: 4242 }, { getPrototypeOf() { throw new Error('no prototype'); } }),
  }), { details: { pid: 4242 } }],
  // #409 14a: boxed primitives are written as the value they hold.
  ['details that are a boxed number', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', details: new Number(7),
  }), { details: 7 }],
  ['a failure that is false', () => false, { thrown: false, code: 'ERROR', message: 'false' }],
  ['a failure that is undefined', () => undefined, { thrownCode: undefined, code: 'ERROR', message: 'undefined', thrownMessage: undefined }],
]) {
  test(`#395 a stop throws and records one reading of each field its readers take (${name})`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const init = await seedFinishedGame(gameDir);
    const upper = makeCoachAdapter();
    upper.dispose = async () => { throw makeError(); };
    const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
    await loop.resume();
    await loop.run().catch(() => {});
    const thrown = await loop.requestStop().then(() => 'resolved', (error) => error);
    const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(cleanupError?.code, expect.code ?? 'CHILD_CLOSE_UNCONFIRMED', JSON.stringify(cleanupError));
    if ('message' in expect) assert.equal(cleanupError.message, expect.message);
    if ('thrown' in expect) {
      assert.equal(thrown, expect.thrown, 'the failure is thrown as it is');
      return;
    }
    assert.ok(thrown instanceof Error, String(thrown));
    assert.equal(thrown.code, 'thrownCode' in expect ? expect.thrownCode : 'CHILD_CLOSE_UNCONFIRMED');
    if (expect.thrownMessageIsRaw) assert.equal(typeof thrown.message, 'object', 'the thrown failure keeps the message it read');
    else assert.equal(thrown.message, 'thrownMessage' in expect ? expect.thrownMessage : cleanupError.message);
    if ('details' in expect) {
      assert.deepEqual(cleanupError.details, expect.details, JSON.stringify(cleanupError));
      assert.deepEqual(thrown.details, expect.details);
    }
    if ('recordedDetails' in expect) {
      assert.ok(Object.hasOwn(cleanupError, 'details'), JSON.stringify(cleanupError));
      assert.deepEqual(cleanupError.details, expect.recordedDetails, JSON.stringify(cleanupError));
    }
    if ('diagnostic' in expect) {
      assert.deepEqual(storedDiagnostic(cleanupError), expect.diagnostic, JSON.stringify(cleanupError));
      assert.deepEqual(storedDiagnostic(thrown), expect.diagnostic);
    }
    if ('errorDetail' in expect) assert.deepEqual(thrown.errorDetail, expect.errorDetail);
    if ('cleanupFailure' in expect) assert.deepEqual(thrown.cleanupFailure, expect.cleanupFailure);
    if ('runError' in expect) assert.deepEqual(cleanupError.runError, expect.runError, JSON.stringify(cleanupError));
    if ('thrownRunError' in expect) assert.deepEqual(thrown.runError, expect.thrownRunError);
    if ('thrownCause' in expect) assert.deepEqual(thrown.cause, expect.thrownCause);
  });
}

// The last step of a stop that ended every child (its final loop-state patch, here one a caller gave) fails with a CHANGED
// error whose details cannot be read. That failure is recorded with its code and diagnostic, and the stop throws that
// same reading, instead of failing on the unreadable details before anything is recorded.
test('#395 a stop whose final patch fails records and throws one reading of that failure', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter() });
  t.after(() => loop.requestStop({ finalStatePatch: () => ({}) }).catch(() => {}));
  await loop.resume();
  const relayPid = loop.serverPid;
  const failure = Object.defineProperty(Object.assign(new Error('patch'), { code: CHANGED, site: 'startup-after-binding', changed: 'exited' }),
    'details', { get() { throw Object.assign(new Error('failing read'), { code: 'EIO' }); } });
  const thrown = await loop.requestStop({ finalStatePatch: () => { throw failure; } }).then(() => 'resolved', (error) => error);
  const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(cleanupError?.code, CHANGED, JSON.stringify(cleanupError));
  assert.equal(cleanupError.message, 'patch');
  assert.equal(Object.hasOwn(cleanupError, 'details'), false);
  assert.deepEqual(storedDiagnostic(cleanupError), { site: 'startup-after-binding', changed: 'exited' });
  assert.ok(thrown instanceof Error, String(thrown));
  assert.equal(thrown.code, CHANGED);
  assert.equal(thrown.message, 'patch');
  assert.deepEqual(storedDiagnostic(thrown), { site: 'startup-after-binding', changed: 'exited' });
  assert.equal(thrown.details, undefined, 'what it throws reads as it was recorded');
  await waitUntilDead(relayPid, 5_000 * WIN32_SCALE);
});

// The cleanup that ends a finished game removes its player sessions file. When that removal fails, the failure is
// recorded with its code, and the run fails with that same reading.
test('#395 a finished game whose sessions file cannot be removed records and throws one reading of that failure', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const sessionsPath = path.join(gameDir, '.player-sessions.json');
  const realUnlink = fs.unlinkSync;
  let refused = 0;
  let thrownByRemoval = null;
  fs.unlinkSync = function unlinkSync(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(sessionsPath)) {
      refused += 1;
      thrownByRemoval = Object.assign(new Error('busy'), { code: 'EBUSY' });
      throw thrownByRemoval;
    }
    return realUnlink.call(this, target, ...rest);
  };
  t.after(() => { fs.unlinkSync = realUnlink; });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter() });
  await loop.resume();
  const failed = await loop.run().then(() => null, (error) => error);
  fs.unlinkSync = realUnlink;
  assert.ok(refused >= 1, 'the removal was tried');
  assert.equal(failed?.code, 'EBUSY', String(failed?.stack ?? failed));
  assert.equal(failed.message, 'busy');
  // #409 16: the run fails with the reading that was recorded, not with the failure of the removal itself.
  assert.notEqual(failed, thrownByRemoval, 'the run fails with the reading, not the original failure');
  const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(cleanupError?.code, 'EBUSY', JSON.stringify(cleanupError));
  assert.equal(cleanupError.message, 'busy');
});

// #409 12: the same removal fails with an error whose code cannot be read. The catch does not fail on that read: the failure
// is recorded without a code (as 'ERROR') and the run fails with it.
test('#409 a finished game whose sessions file removal fails with an unreadable code still records that failure', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const sessionsPath = path.join(gameDir, '.player-sessions.json');
  const realUnlink = fs.unlinkSync;
  let refused = 0;
  fs.unlinkSync = function unlinkSync(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(sessionsPath)) {
      refused += 1;
      throw answersOnce(new Error('busy'), 'code', undefined, { failFirst: true });
    }
    return realUnlink.call(this, target, ...rest);
  };
  t.after(() => { fs.unlinkSync = realUnlink; });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: makeCoachAdapter() });
  await loop.resume();
  const failed = await loop.run().then(() => null, (error) => error);
  fs.unlinkSync = realUnlink;
  assert.ok(refused >= 1, 'the removal was tried');
  assert.equal(failed?.message, 'busy', String(failed?.stack ?? failed));
  assert.equal(failed.code, undefined);
  const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(cleanupError?.code, 'ERROR', JSON.stringify(cleanupError));
  assert.equal(cleanupError.message, 'busy');
});

// A coach adapter's disposal fails, and leaves the adapter unreadable (a revoked proxy). What it declares about its
// disposal was read when its disposal started, so the stop goes on: it ends the relay and records the disposal's
// failure, and throws that failure, not the TypeError of reading the revoked adapter.
test('#395 a disposal that leaves its adapter unreadable still lets the stop end the relay and record the failure', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const { proxy: upper, revoke } = Proxy.revocable(makeCoachAdapter(), {});
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  const relayPid = loop.serverPid;
  assert.ok(Number.isInteger(relayPid), 'the loop started its relay');
  upper.dispose = async () => {
    revoke();
    throw Object.assign(new Error('close'), { code: 'CHILD_CLOSE_UNCONFIRMED' });
  };
  const thrown = await loop.requestStop().then(() => 'resolved', (error) => error);
  assert.equal(thrown?.code, 'CHILD_CLOSE_UNCONFIRMED', String(thrown?.stack ?? thrown));
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).cleanupError?.code, 'CHILD_CLOSE_UNCONFIRMED');
  await waitUntilDead(relayPid, 5_000 * WIN32_SCALE);
});

// #409 16: a coach adapter whose disposal declaration cannot be read (its `disposeConfirmsChildren` getter throws) is one that
// declared nothing: the stop goes on and succeeds, but no closure receipt is written for it. The control: the same stop of an
// adapter that declares its disposal does write the receipt.
for (const [name, declaration, receipt] of [
  ['declares its disposal', () => makeCoachAdapter(), true],
  ['has a declaration that cannot be read', () => Object.defineProperty(makeCoachAdapter(), 'disposeConfirmsChildren', {
    get() { throw Object.assign(new Error('failing read'), { code: 'EIO' }); },
  }), false],
]) {
  test(`#409 a stop of a coach adapter that ${name} ${receipt ? 'writes' : 'does not write'} the closure receipt`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const init = await seedFinishedGame(gameDir);
    const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper: declaration() });
    await loop.resume();
    const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
    assert.ok(owner, 'the loop issued its owner');
    await loop.requestStop();
    const closures = readJson(path.join(gameDir, 'loop-state.json')).coachRuntimeClosures ?? [];
    assert.equal(closures.some((entry) => entry.ownerSessionId === owner), receipt, JSON.stringify(closures));
  });
}

// A bootstrap whose warmup fails stops the loop, and that stop fails: its adapter's disposal rejects. The bootstrap
// throws the stop's failure with the failure that ended the bootstrap beside it (`runError`) — also for a disposal
// error that is frozen (the stop throws its reading, which the bootstrap can mark; before #395 marking the frozen error
// itself threw a TypeError without a code) — and keeps a `runError` the failure already had.
for (const [name, makeError, kept] of [
  ['a frozen failure', () => Object.freeze(Object.assign(new Error('close'), { code: 'CHILD_CLOSE_UNCONFIRMED' })), null],
  ['a failure with a run error of its own', () => Object.assign(new Error('close'), {
    code: 'CHILD_CLOSE_UNCONFIRMED', runError: { code: 'CHILD_SIGNAL_FAILED' },
  }), { code: 'CHILD_SIGNAL_FAILED' }],
]) {
  test(`#395 a bootstrap whose cleanup fails throws that failure with the bootstrap's own beside it (${name})`, { timeout: 40_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const adapter = makeAdapter({ onWarmup: () => { throw Object.assign(new Error('warmup'), { code: 'WARMUP_FAILED' }); } });
    let failing = true;
    adapter.dispose = async () => { if (failing) throw makeError(); };
    const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: {
      port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    } });
    t.after(() => { failing = false; return loop.requestStop().catch(() => {}); });
    const thrown = await loop.bootstrap({ ai: 1, stack: 100 }).then(() => 'resolved', (error) => error);
    assert.ok(adapter.calls.length >= 1, 'the warmup ran');
    assert.ok(thrown instanceof Error, String(thrown));
    assert.equal(thrown.code, 'CHILD_CLOSE_UNCONFIRMED', String(thrown.stack ?? thrown));
    const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
    assert.ok(cleanupError?.runError, JSON.stringify(cleanupError));
    assert.deepEqual(thrown.runError, kept ?? cleanupError.runError);
  });
}

const jevDetails = {
  'an entry that fails': () => withFailingEntry({ pid: 4242 }),
  'an array with an entry that fails': () => Object.defineProperty([4242, 0], '1', {
    enumerable: true, get() { throw Object.assign(new Error('failing read'), { code: 'EIO' }); },
  }),
  'that cannot be read': revoked,
  // An entry that reads the failure's own site (which answers once): the diagnostic is read before the details.
  'with an entry that reads the site': (error) => Object.defineProperty({}, 'site', { enumerable: true, get: () => error.site }),
};
// A JEV loop re-wraps its first cleanup failure: the code it read once is the headline, the diagnostic's code, the
// closure-only mark (which lets a late settlement retry the stop) and the first failure listed, and the stop throws
// that code. Both orders: the re-wrap's later reads would answer the other code. With a second failure (the coach
// adapter's disposal) whose code cannot be read, that failure is listed as 'ERROR' and the first one still stands. A
// failure that is undefined, first or second, is recorded ('ERROR'), and the stop throws an error without a code, as
// the re-wrap's TypeError had none before #395.
for (const [first, second, coach, details, nullish = null] of [
  ['JEV_REQUEST_CLOSE_UNCONFIRMED', CHANGED, false, null], [CHANGED, 'JEV_REQUEST_CLOSE_UNCONFIRMED', false, null],
  [CHANGED, 'JEV_REQUEST_CLOSE_UNCONFIRMED', true, null], ['JEV_REQUEST_CLOSE_UNCONFIRMED', CHANGED, false, 'an entry that fails'],
  ['JEV_REQUEST_CLOSE_UNCONFIRMED', CHANGED, false, 'an array with an entry that fails'],
  ['JEV_REQUEST_CLOSE_UNCONFIRMED', CHANGED, false, 'that cannot be read'],
  ['ERROR', null, false, null, 'first'], ['ERROR', null, false, null, 'first-null'], [CHANGED, 'JEV_REQUEST_CLOSE_UNCONFIRMED', true, null, 'second'],
  [CHANGED, 'JEV_REQUEST_CLOSE_UNCONFIRMED', false, 'with an entry that reads the site'],
]) test(
  `#395 a JEV loop's cleanup failure keeps one code for its headline, diagnostic and closure mark (${nullish === 'first' ? 'an undefined failure' : nullish === 'first-null' ? 'a null failure' : `${first} first`}${coach ? `, then ${nullish === 'second' ? 'an undefined one' : 'an unreadable one'}` : ''}${details ? `, details ${details}` : ''})`,
  { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const gameDir = createOwnedTempDir('holdem-395-jev-rewrap');
  let decisions = 0;
  const client = { async systemOne({ questions }) {
    decisions += 1;
    const keys = Object.keys(questions.action.criteria);
    const choice = keys.includes('check') ? 'check' : keys.includes('call') ? 'call' : keys[0];
    return { model: JEV_CONFIG.model, answers: { action: { type: 'choice', choice, confidence: 1,
      probabilities: Object.fromEntries(keys.map((key) => [key, Number(key === choice)])) } } };
  } };
  let stopping = false;
  let failed = false;
  let upper = null;
  if (coach) {
    upper = makeCoachAdapter();
    const dispose = upper.dispose;
    upper.dispose = async (...args) => {
      if (!stopping) return dispose?.apply(upper, args);
      if (nullish === 'second') throw undefined;
      throw answersOnce(new Error('coach close'), 'code', undefined, { failFirst: true });
    };
  }
  const loop = createGameLoop({ gameDir, resolver: async () => ({ player: null, upper, notices: [] }), opts: {
    port: 0, waitMs: 5000, opponentRuntime: 'jev', controlProtocolVersion: 1, jevPreflight: async () => {},
    scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    createJevRuntime: (options) => {
      const runtime = createJevRuntime({ ...options, client });
      const dispose = runtime.dispose;
      // The stop's disposal fails once, with a code that answers differently on each read.
      runtime.dispose = async () => {
        const result = await dispose();
        if (stopping && !failed) {
          failed = true;
          if (nullish === 'first') throw undefined;
          if (nullish === 'first-null') throw null;
          const error = flippingCodeError(first, second, { site: 'startup-after-binding', changed: 'exited' });
          if (details === 'with an entry that reads the site') answersOnce(error, 'site', 'startup-after-binding');
          if (details) error.details = jevDetails[details](error);
          throw error;
        }
        return result;
      };
      return runtime;
    },
  } });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, stack: 5000 });
  const engine = readJson(path.join(gameDir, 'state.json'));
  engine.button = 0;
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(engine));
  const running = loop.run();
  running.catch(() => {});
  await waitFor(() => decisions > 0, 'a JEV decision', 10_000 * WIN32_SCALE);
  stopping = true;
  const thrown = await loop.requestStop().then(() => 'resolved', (error) => error);
  assert.ok(failed, 'the stop disposed the JEV runtime');
  assert.ok(thrown instanceof Error, String(thrown));
  assert.equal(thrown.code, nullish ? undefined : first);
  const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
  // The stop's own read is the first: the code is the first answer.
  assert.equal(cleanupError?.code, first, JSON.stringify(cleanupError));
  assert.equal(cleanupError.details.jevClosureOnly, !coach && first === 'JEV_REQUEST_CLOSE_UNCONFIRMED', JSON.stringify(cleanupError));
  assert.deepEqual(cleanupError.details.stopFailures, [{ code: first }, ...(coach ? [{ code: 'ERROR' }] : [])], JSON.stringify(cleanupError));
  if (details) {
    const kept = { 'that cannot be read': {}, 'with an entry that reads the site': {}, 'an entry that fails': { pid: 4242 } }[details] ?? { 0: 4242 };
    const { stopAttempt, jevClosureOnly, stopFailures, ...spread } = cleanupError.details;
    assert.deepEqual(spread, kept, 'the entries that could be read are kept');
  }
  assert.deepEqual(storedDiagnostic(cleanupError), first === CHANGED ? { site: 'startup-after-binding', changed: 'exited' } : {});
  // #409 11: an error without a code carries no site either (its diagnostic is read from a code, and is null for none).
  assert.deepEqual(storedDiagnostic(thrown), nullish ? {} : storedDiagnostic(cleanupError));
});
