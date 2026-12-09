import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../engine/state.js';
import {
  MAX_PUBLISH_BODY_BYTES,
  payloadSha256,
  publicProofId,
  publishBodyByteLength,
} from '../publish-contract.js';
import { createCoachControl, runCoachControlCli, UNAVAILABLE_TEXT, DEFAULT_ATTEMPT_MS, failureEnvelope, CoachError, hasLiveLockHolder, LOCK_NAME } from '../tools/coach-control.js';

class FakeClock {
  constructor(start = 0n) {
    this.t = start;
  }

  now() {
    return this.t;
  }

  advanceMs(ms) {
    this.t += BigInt(ms) * 1_000_000n;
  }
}

function tmpGame() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-coach-'));
}

function writeLock(dir, token = 'tok-coach') {
  fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({
    serverPid: process.pid,
    port: 8877,
    sessionToken: token,
    startedAt: new Date().toISOString(),
  }));
  return token;
}

function writeSnapshot(dir, coach = [], extra = {}) {
  const file = path.join(dir, 'ui-snapshot.json');
  writeJsonAtomic(file, { revision: extra.revision ?? 1, view: null, log: [], coach, ...extra });
  return file;
}

function writeStats(dir, { sample, vpip }) {
  const file = path.join(dir, 'stats.json');
  writeJsonAtomic(file, { perPlayer: { user: { sample, vpip } } });
  return file;
}

function setup({ owner = '11111111-1111-4111-8111-111111111111', token = 'tok-coach', clock } = {}) {
  const dir = tmpGame();
  writeLock(dir, token);
  const fakeClock = clock ?? new FakeClock();
  const cc = createCoachControl({ now: () => fakeClock.now() });
  const snapshotFile = writeSnapshot(dir, []);
  const statsFile = writeStats(dir, { sample: 0, vpip: 0 });
  return { dir, owner, token, clock: fakeClock, cc, snapshotFile, statsFile };
}

function writeResult(exactResultPath, note) {
  fs.mkdirSync(path.dirname(exactResultPath), { recursive: true });
  fs.writeFileSync(exactResultPath, `${JSON.stringify(note)}\n`);
}

const BOUNDARY_DECISIONS = [{
  decisionId: 'd-1-preflop-0',
  why: '왜 그 액션을 했는지 설명합니다.',
  outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
  alternative: '다른 라인을 검토할 수 있었습니다.',
}];

function bodyTextForBytes(target, handNo = 1) {
  const measure = (text) => {
    const tuple = {
      handNo, text, overfold: false, unavailable: false, decisions: BOUNDARY_DECISIONS,
    };
    const digest = payloadSha256(tuple);
    return publishBodyByteLength(tuple, { id: publicProofId('dummy'), payloadSha256: digest });
  };
  let text = `한`.repeat(8) + 'x'.repeat(Math.max(8, target - 500));
  let bytes = measure(text);
  while (bytes < target) {
    text += (target - bytes >= 3) ? '한' : 'x';
    bytes = measure(text);
  }
  while (bytes > target && text.length > 0) {
    text = text.slice(0, -1);
    bytes = measure(text);
  }
  assert.equal(bytes, target, `body byte helper missed ${target}, got ${bytes}`);
  return text;
}

function publisherHost({ confirm = true, lockHeld = true } = {}) {
  const host = {
    stopped: false,
    live: [{ pid: 4242, group: 'pg-publish' }],
    lockHeld,
    terminated: [],
    confirm,
    stopNewPlayTimePublishers() { host.stopped = true; },
    listLivePublishers() { return host.live; },
    async terminateLive(live) {
      if (!host.confirm) return { confirmed: false, reason: 'termination_unconfirmed' };
      host.terminated.push(...live);
      host.live = [];
      host.lockHeld = false;
      return { confirmed: true };
    },
    hasLiveLockHolder() { return host.lockHeld; },
  };
  return host;
}

async function reserveAll(cc, { dir, owner, completed, statsFile, snapshotFile }) {
  return cc.beginOwner({
    gameDir: dir,
    owner,
    completed,
    statsFile,
    snapshotFile,
  });
}

test('Gate A: cutoff는 live publisher lock 해제 후 missing 전체를 한 transaction으로 unavailable Q seal', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 2, vpip: 0.3 } } }));
  const started = await reserveAll(cc, { dir, owner, completed: 2, statsFile, snapshotFile });
  const d1 = started.descriptors.find((d) => d.handNo === 1);
  const d2 = started.descriptors.find((d) => d.handNo === 2);
  writeResult(d1.exactResultPath, { handNo: 1, text: '무난한 폴드입니다.' });
  const accepted = await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });
  assert.equal(accepted.ok, true);
  await cc.bindHandle({
    gameDir: dir, owner, handNo: 2, generation: d2.generation, handle: 'coach-h2',
  });

  const host = publisherHost();
  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 2, snapshotFile, statsFile, host,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(host.stopped, true, '새 play-time publisher 중단이 없다');
  assert.equal(host.lockHeld, false, 'live lock holder가 남았다');
  assert.equal(host.terminated.length, 1);

  const auth = cc.loadAuthority(dir);
  assert.equal(auth.publishQueue['1'].noteKind, 'coach');
  assert.equal(auth.publishQueue['2'].noteKind, 'unavailable');
  assert.equal(auth.publishQueue['2'].text, undefined);
  const completeness = cc.completeness(dir, 2);
  assert.equal(completeness.ok, true);
  assert.deepEqual(completeness.publishQueueHandNos.sort((a, b) => a - b), [1, 2]);
  assert.deepEqual(completeness.publishedSealHandNos, []);
  assert.equal(completeness.reviewGateOpen, true);
});

// #288: a host who busted early holds fewer hands than the game completed. The seal
// range is the completed count; the host sample is only bounded by it.
test('#288 cutoff는 호스트 표본이 completed보다 작아도 completed 전 범위를 봉인한다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.3 } } }));
  const started = await reserveAll(cc, { dir, owner, completed: 2, statsFile, snapshotFile });
  const d1 = started.descriptors.find((d) => d.handNo === 1);
  writeResult(d1.exactResultPath, { handNo: 1, text: '무난한 콜입니다.' });
  assert.equal((await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation })).ok, true);

  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 2, snapshotFile, statsFile, host: publisherHost(),
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.sealed, [2]);
  assert.equal(out.reviewGate, 'open');
  const auth = cc.loadAuthority(dir);
  assert.deepEqual(auth.finalization, { status: 'SEALED', completed: 2 });
  assert.equal(auth.publishQueue['2'].noteKind, 'unavailable');
  assert.equal(cc.completeness(dir, 2).reviewGateOpen, true);
});

test('#288 cutoff는 호스트 표본이 completed보다 크면 COMPLETED_MISMATCH로 봉인하지 않는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 3, vpip: 0.3 } } }));
  await reserveAll(cc, { dir, owner, completed: 2, statsFile, snapshotFile });

  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 2, snapshotFile, statsFile, host: publisherHost(),
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'FINALIZATION_ABORTED');
  assert.equal(out.reason, 'COMPLETED_MISMATCH');
  assert.equal(out.reviewGate, 'closed');
  const auth = cc.loadAuthority(dir);
  assert.deepEqual(auth.publishQueue, {});
  assert.equal(auth.finalization, null);
});

test('#288 completed 없는 legacy cutoff는 stats 표본을 봉인 범위로 쓴다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.3 } } }));
  await reserveAll(cc, { dir, owner, completed: 2, statsFile, snapshotFile });

  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: Number(undefined), snapshotFile, statsFile, host: publisherHost(),
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.sealed, [1]);
  assert.deepEqual(cc.loadAuthority(dir).finalization, { status: 'SEALED', completed: 1 });
});

test('Gate A: publisher termination 미확인은 FINALIZATION_ABORTED이고 missing을 숨기지 않는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.4 } } }));
  await reserveAll(cc, { dir, owner, completed: 1, statsFile, snapshotFile });
  const host = publisherHost({ confirm: false });
  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 1, snapshotFile, statsFile, host,
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'FINALIZATION_ABORTED');
  assert.equal(out.reviewGate, 'closed');
  const completeness = cc.completeness(dir, 1);
  assert.equal(completeness.ok, false, 'missing handNo를 성공처럼 숨겼다');
  assert.deepEqual(completeness.missing, [1]);
});

// #384: the lock holder check can fail to read the publish lock's pid file (EIO, too many open files, access denied,
// a sharing violation outside Windows — on Windows one that outlasts its wait answers held instead, the lock_held
// abort). Its throw is the designed abort, as the locked steps around it are — not an internal error the game loop
// rethrows — and nothing is sealed.
test('#384: a lock holder check that throws aborts the cutoff as designed (FINALIZATION_ABORTED, reason the error code), sealing nothing', async (t) => {
  // Whatever the check throws: an I/O error, too many open files, a sharing violation outside Windows, an error with no
  // code (its message is the reason).
  // A file system error carries its usual fields (errno, syscall, path), as the open of the lock's pid file throws it.
  const fsError = (code, errno, text) => Object.assign(new Error(`${code}: ${text}, open '/store/publish.lock.d/pid'`),
    { code, errno, syscall: 'open', path: '/store/publish.lock.d/pid' });
  // The reason is the code itself, whatever the message says; with no code, the whole message.
  const thrown = [
    // [label, reason, the error thrown]
    ['EIO', 'EIO', () => fsError('EIO', -5, 'i/o error')],
    ['EMFILE', 'EMFILE', () => fsError('EMFILE', -24, 'too many open files')],
    ['EBUSY', 'EBUSY', () => fsError('EBUSY', -16, 'resource busy or locked')],
    ['EACCES', 'EACCES', () => fsError('EACCES', -13, 'permission denied')],
    ['a code whose message does not name it', 'EMFILE', () => Object.assign(new Error('cannot open the lock record'),
      { code: 'EMFILE', errno: -24, syscall: 'open', path: '/store/publish.lock.d/pid' })],
    ['no code', 'the check failed', () => new Error('the check failed')],
    ['no code, a message with a colon', 'open: handle unavailable', () => new Error('open: handle unavailable')],
    // The pid file opens, and its read fails.
    ['EIO from read', 'EIO', () => Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' })],
  ];
  for (const [label, reason, make] of thrown) {
    await t.test(label, async () => {
      const { dir, owner, cc, clock, snapshotFile, statsFile } = setup();
      fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.4 } } }));
      await reserveAll(cc, { dir, owner, completed: 1, statsFile, snapshotFile });
      const host = publisherHost();
      host.hasLiveLockHolder = () => { throw make(); };
      // The same store, through a control whose authority writes are counted from here on.
      let writes = 0;
      const counted = createCoachControl({ now: () => clock.now(), writeAuthority(file, obj) { writes += 1; return writeJsonAtomic(file, obj); } });
      const out = await counted.finalizeCutoff({ gameDir: dir, owner, completed: 1, snapshotFile, statsFile, host });
      assert.deepEqual([out.ok, out.code, out.reason, out.reviewGate, writes], [false, 'FINALIZATION_ABORTED', reason, 'closed', 0]);
      assert.equal(cc.loadAuthority(dir).finalization?.status === 'SEALED', false, 'sealed despite the failed check');
      assert.deepEqual(cc.completeness(dir, 1).missing, [1]);
    });
  }
  // The product's own check (the CLI host's `hasLiveLockHolder`, with no options), its read of the publish lock's pid
  // file failing at the file system (`fs.readFileSync`; `EIO`, `EACCES`, too many open files): the same abort, the code
  // as the reason. And a sharing
  // violation's EBUSY outside Windows (`process.platform` stood in as Linux and as Darwin around the cutoff). The
  // record is written once the cutoff's own preflight has taken and let go of the lock (while the live publishers are
  // terminated), so it is there when its read is refused.
  // An I/O error at the read itself (`syscall: 'read'`) as well as at the open.
  for (const [code, errno, stood, syscall = 'open'] of [['EIO', -5, null], ['EIO', -5, null, 'read'], ['EACCES', -13, null], ['EMFILE', -24, null],
    ['EBUSY', -16, 'linux'], ['EBUSY', -16, 'darwin']]) {
    await t.test(`the product's check, its ${syscall} failing ${code}${stood ? ` on ${stood}` : ''}`, async (t) => {
      const { dir, owner, cc, clock, snapshotFile, statsFile } = setup();
      fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.4 } } }));
      await reserveAll(cc, { dir, owner, completed: 1, statsFile, snapshotFile });
      const pidFile = path.join(dir, LOCK_NAME, 'pid');
      const present = [];
      const realRead = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
        if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
          present.push(fs.existsSync(pidFile));
          throw Object.assign(new Error(`${code}: refused, ${syscall} '${file}'`), { code, errno, syscall, path: file });
        }
        return realRead.call(this, file, ...rest);
      });
      const host = publisherHost();
      const terminate = host.terminateLive;
      host.terminateLive = async (live) => {
        fs.mkdirSync(path.dirname(pidFile));
        fs.writeFileSync(pidFile, '4194300'); // a dead owner's one-line record, as the engine writes it
        return terminate(live);
      };
      host.hasLiveLockHolder = hasLiveLockHolder;
      let writes = 0;
      const counted = createCoachControl({ now: () => clock.now(), writeAuthority(file, obj) { writes += 1; return writeJsonAtomic(file, obj); } });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      if (stood) Object.defineProperty(process, 'platform', { ...platform, value: stood });
      let out;
      try { out = await counted.finalizeCutoff({ gameDir: dir, owner, completed: 1, snapshotFile, statsFile, host }); } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      t.mock.restoreAll();
      assert.deepEqual([out.ok, out.code, out.reason, out.reviewGate, writes, present], [false, 'FINALIZATION_ABORTED', code, 'closed', 0, [true]]);
      assert.equal(cc.loadAuthority(dir).finalization?.status === 'SEALED', false, 'sealed despite the failed check');
    });
  }
});

// #384: on Windows the holder check reads a pid file refused to the end of its bound — a sharing violation (EBUSY) or a
// pending deletion (EPERM) — as held: the cutoff aborts as for a live holder (FINALIZATION_ABORTED, reason lock_held),
// the review gate closed, nothing written or sealed. The product's own check (the CLI host's `hasLiveLockHolder`, called
// with no options as the host calls it), its read of the publish lock's pid file refused at the file system
// (`fs.readFileSync`) every time. Around that call only, the platform is stood in as Windows and the check's default
// clock is driven (`performance.now()`, moved by its wait, `Atomics.wait`), so its 2 s bound passes at once: reads every
// 20 ms through 2,000 ms. The record is written once the cutoff's own preflight has taken and let go of the lock (while
// the live publishers are terminated), so it is there at every refused read.
test('#384: on Windows a holder check whose read stays refused to its bound aborts the cutoff lock_held, sealing nothing', async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    await t.test(code, async (t) => {
      const { dir, owner, cc, clock, snapshotFile, statsFile } = setup();
      fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.4 } } }));
      await reserveAll(cc, { dir, owner, completed: 1, statsFile, snapshotFile });
      const pidFile = path.join(dir, LOCK_NAME, 'pid');
      let mono = 0;
      const readsAt = [];
      const present = [];
      const realRead = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', function readSeen(file, ...rest) {
        if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
          readsAt.push(mono);
          present.push(fs.existsSync(pidFile));
          throw Object.assign(new Error(`${code}: refused, open '${file}'`), { code, syscall: 'open', path: file });
        }
        return realRead.call(this, file, ...rest);
      });
      const host = publisherHost();
      const terminate = host.terminateLive;
      host.terminateLive = async (live) => {
        fs.mkdirSync(path.dirname(pidFile));
        fs.writeFileSync(pidFile, '4194300'); // a dead owner's one-line record: the refusal alone makes it held
        return terminate(live);
      };
      host.hasLiveLockHolder = (gameDir, ...rest) => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        const now = t.mock.method(performance, 'now', () => mono);
        const wait = t.mock.method(Atomics, 'wait', (array, index, value, ms) => { mono += ms; return 'timed-out'; });
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        try { return hasLiveLockHolder(gameDir, ...rest); } finally {
          Object.defineProperty(process, 'platform', platform);
          wait.mock.restore();
          now.mock.restore();
        }
      };
      let writes = 0;
      const counted = createCoachControl({ now: () => clock.now(), writeAuthority(file, obj) { writes += 1; return writeJsonAtomic(file, obj); } });
      const out = await counted.finalizeCutoff({ gameDir: dir, owner, completed: 1, snapshotFile, statsFile, host });
      t.mock.restoreAll();
      assert.deepEqual([out.ok, out.code, out.reason, out.reviewGate, writes, readsAt.length, readsAt.at(-1), [...new Set(present)]],
        [false, 'FINALIZATION_ABORTED', 'lock_held', 'closed', 0, 101, 2000, [true]]);
      assert.equal(cc.loadAuthority(dir).finalization?.status === 'SEALED', false, 'sealed despite a held lock');
    });
  }
});

test('Gate A: cutoff authority commit 실패는 FINALIZATION_ABORTED, review gate closed', async () => {
  const { dir, owner, clock, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.4 } } }));
  const gate = { fail: false };
  const cc = createCoachControl({
    now: () => clock.now(),
    writeAuthority(file, obj) {
      if (gate.fail) throw new Error('ENOSPC');
      writeJsonAtomic(file, obj);
    },
  });
  await reserveAll(cc, { dir, owner, completed: 1, statsFile, snapshotFile });
  gate.fail = true;
  const host = publisherHost();
  const out = await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 1, snapshotFile, statsFile, host,
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'FINALIZATION_ABORTED');
  assert.equal(out.reviewGate, 'closed');
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.publishQueue['1'], undefined, 'commit 실패인데 Q가 seal됐다');
  assert.equal(cc.completeness(dir, 1).ok, false);
});

test('Gate B: 유효한 pre-v2 proofless note는 generation 0 migration Q로 원자 seal되고 replacement spawn이 없다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  writeSnapshot(dir, [{ handNo: 1, text: '레거시 코치 노트' }], { revision: 4 });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.25 } } }));
  const out = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  assert.deepEqual(out.descriptors, []);
  assert.deepEqual(out.sealedSkipped, [1]);
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.legacyMigrationCompleted, true);
  assert.equal(auth.publishQueue['1'].generation, 0);
  assert.match(auth.publishQueue['1'].queueId, /:migration:1:/);
  assert.equal(auth.hands['1'], undefined);
});

test('Gate B: pre-v2 overfold:true는 migration Q + queued lease로 두 번째 예약을 막는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  writeSnapshot(dir, [{ handNo: 1, text: '과폴드 누수', overfold: true }]);
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 12, vpip: 0.08 } } }));
  const out = await cc.beginOwner({
    gameDir: dir, owner, completed: 2, statsFile, snapshotFile,
  });
  assert.deepEqual(out.sealedSkipped, [1]);
  assert.equal(out.descriptors.length, 1);
  assert.equal(out.descriptors[0].handNo, 2);
  assert.equal(out.descriptors[0].overfoldReserved, false);
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.overfoldLease.state, 'queued');
  assert.equal(auth.overfoldLease.handNo, 1);
});

test('Gate B: invalid/oversize legacy note는 Published가 아니라 missing', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  writeSnapshot(dir, [{ handNo: 1, text: 'x'.repeat(80_000) }]);
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const out = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  assert.equal(out.descriptors.length, 1);
  assert.equal(out.descriptors[0].handNo, 1);
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.publishQueue['1'], undefined);
  assert.equal(auth.publishedSeals['1'], undefined);
  assert.equal(auth.legacyMigrationCompleted, true);
});

test('Gate C: old-owner accept가 진단 missing 이후 Q를 seal하면 begin-owner는 sealed-skip', async () => {
  const oldOwner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const newOwner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const { dir, cc, snapshotFile, statsFile } = setup({ owner: oldOwner });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 2, vpip: 0.3 } } }));
  const first = await cc.beginOwner({
    gameDir: dir, owner: oldOwner, completed: 2, statsFile, snapshotFile,
  });
  const diagnosed = await cc.missing({ gameDir: dir, statsFile, snapshotFile });
  assert.deepEqual(diagnosed.missing, [1, 2]);
  const d1 = first.descriptors.find((d) => d.handNo === 1);
  writeResult(d1.exactResultPath, { handNo: 1, text: '늦게 도착한 노트' });
  const sealed = await cc.accept({
    gameDir: dir, owner: oldOwner, handNo: 1, generation: d1.generation,
  });
  assert.equal(sealed.ok, true);
  const queueId = cc.loadAuthority(dir).publishQueue['1'].queueId;

  const second = await cc.beginOwner({
    gameDir: dir, owner: newOwner, completed: 2, statsFile, snapshotFile,
  });
  assert.ok(second.sealedSkipped.includes(1));
  assert.equal(second.descriptors.length, 1);
  assert.equal(second.descriptors[0].handNo, 2);
  assert.equal(cc.loadAuthority(dir).publishQueue['1'].queueId, queueId);
});

test('Gate C: begin-owner empty / all-queued / mixed missing 집합', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 2, vpip: 0.3 } } }));

  const empty = await cc.beginOwner({
    gameDir: dir, owner, completed: 0, statsFile, snapshotFile,
  });
  assert.deepEqual(empty.descriptors, []);
  assert.deepEqual(empty.sealedSkipped, []);

  const mixedPrep = await cc.beginOwner({
    gameDir: dir, owner, completed: 2, statsFile, snapshotFile,
  });
  const d1 = mixedPrep.descriptors.find((d) => d.handNo === 1);
  writeResult(d1.exactResultPath, { handNo: 1, text: '첫 핸드 노트' });
  await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });

  const mixed = await cc.beginOwner({
    gameDir: dir,
    owner: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    completed: 2,
    statsFile,
    snapshotFile,
  });
  assert.deepEqual(mixed.sealedSkipped, [1]);
  assert.equal(mixed.descriptors.length, 1);
  assert.equal(mixed.descriptors[0].handNo, 2);

  writeResult(mixed.descriptors[0].exactResultPath, { handNo: 2, text: '둘째 노트' });
  await cc.accept({
    gameDir: dir,
    owner: mixed.owner ?? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    handNo: 2,
    generation: mixed.descriptors[0].generation,
  });
  const allQueued = await cc.beginOwner({
    gameDir: dir,
    owner: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    completed: 2,
    statsFile,
    snapshotFile,
  });
  assert.deepEqual(allQueued.descriptors, []);
  assert.deepEqual(allQueued.sealedSkipped.sort((a, b) => a - b), [1, 2]);
});

test('Gate C: begin-owner overfold — short sample / eligible fresh 1회 / replacement transfer', async () => {
  const owner1 = '11111111-1111-4111-8111-111111111111';
  const owner2 = '22222222-2222-4222-8222-222222222222';
  const { dir, cc, snapshotFile, statsFile } = setup({ owner: owner1 });

  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 5, vpip: 0.05 } } }));
  const short = await cc.beginOwner({
    gameDir: dir, owner: owner1, completed: 1, statsFile, snapshotFile,
  });
  assert.equal(short.descriptors[0].overfoldReserved, false);
  assert.equal(cc.loadAuthority(dir).overfoldLease, null);

  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 12, vpip: 0.05 } } }));
  const eligible = await cc.beginOwner({
    gameDir: dir, owner: owner1, completed: 2, statsFile, snapshotFile,
  });
  const reserved = eligible.descriptors.filter((d) => d.overfoldReserved);
  assert.equal(reserved.length, 1, 'fresh overfold lease는 최대 하나');
  const leasedHand = reserved[0].handNo;
  assert.equal(cc.loadAuthority(dir).overfoldLease.state, 'active');
  assert.equal(cc.loadAuthority(dir).overfoldLease.handNo, leasedHand);

  const replaced = await cc.beginOwner({
    gameDir: dir, owner: owner2, completed: 2, statsFile, snapshotFile,
  });
  const transferred = replaced.descriptors.find((d) => d.handNo === leasedHand);
  assert.equal(transferred.overfoldReserved, true);
  assert.equal(replaced.descriptors.filter((d) => d.overfoldReserved).length, 1);
  const lease = cc.loadAuthority(dir).overfoldLease;
  assert.equal(lease.state, 'active');
  assert.equal(lease.ownerSessionId, owner2);
  assert.equal(lease.generation, transferred.generation);
});

test('Gate D: Published ∪ Pending = 1..sample 이고 교집합은 공집합', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 3, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 3, statsFile, snapshotFile,
  });
  const d1 = started.descriptors.find((d) => d.handNo === 1);
  writeResult(d1.exactResultPath, { handNo: 1, text: '실제 코치 노트' });
  await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });
  await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 2, generation: started.descriptors.find((d) => d.handNo === 2).generation,
    reason: 'attempts-exhausted',
  });
  const host = publisherHost();
  await cc.finalizeCutoff({
    gameDir: dir, owner, completed: 3, snapshotFile, statsFile, host,
  });

  const completeness = cc.completeness(dir, 3);
  assert.equal(completeness.ok, true);
  assert.deepEqual(completeness.union.sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(completeness.disjoint, true);
  const pendingKinds = Object.fromEntries(
    completeness.pending.map((p) => [p.handNo, p.noteKind]),
  );
  assert.equal(pendingKinds[1], 'coach');
  assert.equal(pendingKinds[2], 'unavailable');
  assert.equal(pendingKinds[3], 'unavailable');
  assert.equal(completeness.uiVisibilityClaimed, false);
  assert.ok(completeness.reviewDisclosure.every((row) => row.handNo && row.noteKind));
});

test('validateCoachOutput는 decisions를 수락하고 잘못된 항목은 거부한다', async () => {
  const { validateCoachOutput } = await import('../tools/coach-control.js');
  assert.equal(typeof validateCoachOutput, 'function');
  const ok = validateCoachOutput(JSON.stringify({
    handNo: 1,
    text: '결정 단위 피드백입니다.',
    decisions: [BOUNDARY_DECISIONS[0]],
  }), 1);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.note.decisions, BOUNDARY_DECISIONS);

  const rejected = [
    JSON.stringify({
      handNo: 1,
      text: '결정 단위 피드백입니다.',
      decisions: [{ ...BOUNDARY_DECISIONS[0], why: '' }],
    }),
    JSON.stringify({
      handNo: 1,
      text: '결정 단위 피드백입니다.',
      mystery: true,
    }),
    JSON.stringify({
      handNo: 1,
      text: '결정 단위 피드백입니다.',
      decisions: Array.from({ length: 13 }, (_, i) => ({
        ...BOUNDARY_DECISIONS[0], decisionId: `d-1-preflop-${i}`,
      })),
    }),
  ];
  for (const raw of rejected) {
    const out = validateCoachOutput(raw, 1);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'INVALID_COACH_OUTPUT');
  }
});

test('proof-bearing coach body 65535·65536은 seal, 65537은 queue 전 INVALID_COACH_OUTPUT', async () => {
  for (const [target, expectOk] of [[65_535, true], [65_536, true], [65_537, false]]) {
    const { dir, owner, cc, snapshotFile, statsFile } = setup();
    fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
    const started = await cc.beginOwner({
      gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
    });
    const d1 = started.descriptors[0];
    const text = bodyTextForBytes(target);
    assert.ok(text.includes('한'), '한글을 포함한 최악 본문이 아니다');
    writeResult(d1.exactResultPath, { handNo: 1, text, decisions: BOUNDARY_DECISIONS });
    const out = await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });
    const auth = cc.loadAuthority(dir);
    if (expectOk) {
      assert.equal(out.ok, true, `bytes=${target} ${out.code}`);
      assert.ok(auth.publishQueue['1']);
      assert.equal(publishBodyByteLength(
        { handNo: 1, text, overfold: false, unavailable: false, decisions: BOUNDARY_DECISIONS },
        { id: auth.publishQueue['1'].publicProofId, payloadSha256: auth.publishQueue['1'].payloadSha256 },
      ), target);
      const envelope = JSON.parse(fs.readFileSync(d1.exactEnvelopePath, 'utf8'));
      assert.deepEqual(envelope.coach[0].decisions, BOUNDARY_DECISIONS);
    } else {
      assert.equal(out.ok, false);
      assert.equal(out.code, 'INVALID_COACH_OUTPUT');
      assert.equal(auth.publishQueue['1'], undefined);
    }
    assert.ok(target === MAX_PUBLISH_BODY_BYTES || target === MAX_PUBLISH_BODY_BYTES - 1 || target === MAX_PUBLISH_BODY_BYTES + 1);
  }
});

test('accept는 deadline 직전 유효 파일을 승격한다', async () => {
  const clock = new FakeClock();
  const { dir, owner, cc, snapshotFile, statsFile } = setup({ clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const d1 = started.descriptors[0];
  writeResult(d1.exactResultPath, { handNo: 1, text: '경계 직전' });
  clock.advanceMs(DEFAULT_ATTEMPT_MS - 1);
  const ok = await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });
  assert.equal(ok.ok, true);
});

test('accept는 live generation의 유효 파일이 있으면 deadline 이후에도 승격한다', async () => {
  const clock = new FakeClock();
  const { dir, owner, cc, snapshotFile, statsFile } = setup({ clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '딜러가 늦은 accept' });
  clock.advanceMs(DEFAULT_ATTEMPT_MS);
  const late = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation,
  });
  assert.equal(late.ok, true, JSON.stringify(late));
  assert.equal(cc.loadAuthority(dir).publishQueue['1'].noteKind, 'coach');
});

test('accept는 파일이 없고 deadline이 지나면 ATTEMPT_TIMEOUT이다', async () => {
  const clock = new FakeClock();
  const { dir, owner, cc, snapshotFile, statsFile } = setup({ clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  clock.advanceMs(DEFAULT_ATTEMPT_MS);
  const expired = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'ATTEMPT_TIMEOUT');
  assert.equal(cc.loadAuthority(dir).publishQueue['1'], undefined);
  assert.equal(cc.loadAuthority(dir).hands['1'], undefined);
});

test('heartbeat는 deadline 이후 유효 파일이 있으면 fence하지 않고 result-ready를 반환한다', async () => {
  const clock = new FakeClock();
  const { dir, owner, cc, snapshotFile, statsFile } = setup({ clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  await cc.bindHandle({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation, handle: 'coach-late',
  });
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '하트비트 전에 이미 씀' });
  clock.advanceMs(DEFAULT_ATTEMPT_MS + 1);
  const beat = await cc.heartbeat({ gameDir: dir, owner });
  assert.equal(beat.actions[0].action, 'result-ready');
  assert.equal(beat.actions[0].generation, started.descriptors[0].generation);
  assert.equal(beat.actions[0].exactResultPath, started.descriptors[0].exactResultPath);
  const auth = cc.loadAuthority(dir);
  assert.ok(auth.hands['1'], 'result-ready는 generation을 fence하지 않는다');
  assert.equal(auth.hands['1'].generation, started.descriptors[0].generation);
  const late = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation,
  });
  assert.equal(late.ok, true);
});

test('watch-accept는 파일이 생기는 즉시 accept하고 딜러 턴을 기다리지 않는다', async () => {
  const clock = new FakeClock();
  let ticks = 0;
  const { dir, owner, snapshotFile, statsFile } = setup({ clock });
  const cc = createCoachControl({
    now: () => clock.now(),
    sleep: async (ms) => {
      ticks += 1;
      clock.advanceMs(ms);
      if (ticks === 2) {
        const auth = JSON.parse(fs.readFileSync(path.join(dir, '.coach-authority.json'), 'utf8'));
        writeResult(auth.hands['1'].exactResultPath, { handNo: 1, text: '워처가 즉시 승격' });
      }
    },
  });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const out = await cc.watchAccept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation, pollMs: 100,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(ticks >= 2);
  assert.equal(cc.loadAuthority(dir).publishQueue['1'].noteKind, 'coach');
});

test('watch-accept는 파일이 없이 deadline이 지나면 ATTEMPT_TIMEOUT이다', async () => {
  const clock = new FakeClock();
  const { dir, owner, snapshotFile, statsFile } = setup({ clock });
  const cc = createCoachControl({
    now: () => clock.now(),
    sleep: async (ms) => { clock.advanceMs(ms); },
  });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const reserved = await cc.reserve({
    gameDir: dir, owner, handNo: 1, attempt: 1, deadlineMs: 250,
  });
  const out = await cc.watchAccept({
    gameDir: dir, owner, handNo: 1, generation: reserved.generation, pollMs: 50,
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'ATTEMPT_TIMEOUT');
});

// #310: publishing a coach note is the loop's alone (its gate withholds a refused note). The
// operator path that handed the queued envelope to the publisher directly is refused before
// anything is accepted.
test('#310 watch-accept --publish는 아무것도 accept하지 않고 USAGE로 거부된다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({ gameDir: dir, owner, completed: 1, statsFile, snapshotFile });
  const { generation, exactResultPath } = started.descriptors[0];
  writeResult(exactResultPath, { handNo: 1, text: '이 콜은 EV 손실이 1.5bb입니다.' });
  const authPath = path.join(dir, '.coach-authority.json');
  const before = fs.readFileSync(authPath, 'utf8');
  await assert.rejects(
    cc.watchAccept({ gameDir: dir, owner, handNo: 1, generation, publish: true }),
    (error) => error instanceof CoachError && error.code === 'USAGE',
  );
  // The CLI refuses before it reads anything, a forbidden file that does not exist included.
  await assert.rejects(runCoachControlCli([
    'watch-accept', '--game-dir', dir, '--owner', owner, '--hand', '1', '--generation', String(generation),
    '--forbidden-file', path.join(dir, 'no-such-forbidden.json'), '--publish',
  ]), { code: 'USAGE' });
  assert.equal(fs.readFileSync(authPath, 'utf8'), before);
  assert.equal(cc.loadAuthority(dir).publishQueue['1'], undefined);
  assert.equal(fs.existsSync(path.join(dir, '.publish-attempt.json')), false);
});

test('accept occupied reject는 matching active를 persist하고 stale caller는 손을 대지 않는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const authPath = path.join(dir, '.coach-authority.json');
  const auth = cc.loadAuthority(dir);
  auth.publishQueue['1'] = {
    queueId: 'pre-sealed',
    gameEpoch: auth.gameEpoch,
    handNo: 1,
    generation: 0,
    sourceOwnerSessionId: 'other',
    sourceAttempt: 0,
    noteKind: 'coach',
    exactEnvelopePath: started.descriptors[0].exactEnvelopePath,
    payloadSha256: 'a'.repeat(64),
    publicProofId: 'b'.repeat(64),
    publicationState: 'pending',
    overfold: false,
  };
  writeJsonAtomic(authPath, JSON.parse(JSON.stringify(auth, (_, v) => (
    typeof v === 'bigint' ? v.toString() : v
  ))));
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '늦은 결과' });
  const out = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation,
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'QUEUE_ALREADY_SEALED');
  const after = cc.loadAuthority(dir);
  assert.equal(after.publishQueue['1'].queueId, 'pre-sealed');
  assert.equal(after.hands['1'], undefined);
  assert.equal(after.retiredAttempts.at(-1).resultState, 'discarded');
});

test('accept CLI --forbidden-file이 literal을 거부한다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const dir = tmpGame();
  writeLock(dir, 'tok-deny');
  const owner = '11111111-1111-4111-8111-111111111111';
  const cc = createCoachControl();
  const snapshotFile = writeSnapshot(dir, []);
  const statsFile = writeStats(dir, { sample: 1, vpip: 0.2 });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const deny = path.join(dir, '.coach-deny.json');
  fs.writeFileSync(deny, JSON.stringify(['Ah', 'tight-aggressive']));
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '상대 Ah tight-aggressive' });
  const { stdout } = await execFileAsync(process.execPath, [
    path.resolve('tools/coach-control.js'),
    'accept',
    '--game-dir', dir,
    '--owner', owner,
    '--hand', '1',
    '--generation', String(started.descriptors[0].generation),
    '--forbidden-file', deny,
  ], { encoding: 'utf8', timeout: 10000 });
  const json = JSON.parse(stdout.trim());
  assert.equal(json.ok, false);
  assert.equal(json.code, 'INVALID_COACH_OUTPUT');
});

test('accept CLI --forbidden-file이 배열이 아니면 BAD_FORBIDDEN_FILE', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const dir = tmpGame();
  writeLock(dir, 'tok-deny-bad');
  const deny = path.join(dir, '.coach-deny.json');
  fs.writeFileSync(deny, JSON.stringify({ no: true }));
  try {
    await execFileAsync(process.execPath, [
      path.resolve('tools/coach-control.js'),
      'accept',
      '--game-dir', dir,
      '--owner', '11111111-1111-4111-8111-111111111111',
      '--hand', '1',
      '--generation', '1',
      '--forbidden-file', deny,
    ], { encoding: 'utf8', timeout: 10000 });
    assert.fail('성공하면 안 된다');
  } catch (error) {
    const json = JSON.parse(String(error.stdout ?? '').trim());
    assert.equal(json.ok, false);
    assert.equal(json.code, 'BAD_FORBIDDEN_FILE');
  }
});

test('accept --forbidden-file은 text가 깨끗해도 decisions.outcome literal을 거부한다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  writeResult(started.descriptors[0].exactResultPath, {
    handNo: 1,
    text: '공개 액션만 보면 무난한 폴드입니다.',
    decisions: [{
      decisionId: 'd-1-preflop-0',
      why: '왜 그 액션을 했는지 설명합니다.',
      outcome: '상대는 Ah를 가지고 있었다.',
      alternative: '다른 라인을 검토할 수 있었습니다.',
    }],
  });
  const out = await cc.accept({
    gameDir: dir,
    owner,
    handNo: 1,
    generation: started.descriptors[0].generation,
    forbiddenLiterals: ['Ah'],
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'INVALID_COACH_OUTPUT');
  assert.equal(cc.loadAuthority(dir).publishQueue['1'], undefined);
});

test('defer 뒤 result 파일이 없어도 deadline heartbeat는 unavailable을 봉인하지 않는다', async () => {
  const clock = new FakeClock();
  const { dir, owner, cc, snapshotFile, statsFile } = setup({ clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const d1 = started.descriptors[0];
  const note = {
    handNo: 1,
    text: '지연된 노트입니다.',
    decisions: [{
      decisionId: 'd-1-preflop-0',
      why: '왜 그 액션을 했는지 설명합니다.',
      outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
      alternative: '다른 라인을 검토할 수 있었습니다.',
    }],
  };
  writeResult(d1.exactResultPath, note);
  const deferred = await cc.defer({
    gameDir: dir, owner, handNo: 1, generation: d1.generation, note,
  });
  assert.equal(deferred.ok, true);
  fs.unlinkSync(d1.exactResultPath);
  clock.advanceMs(DEFAULT_ATTEMPT_MS + 1);
  const heartbeat = await cc.heartbeat({ gameDir: dir, owner });
  assert.deepEqual(heartbeat.actions, []);
  const sealed = await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 1, generation: d1.generation, reason: 'game-over-cutoff', snapshotFile,
  });
  assert.equal(sealed.ok, false);
  assert.equal(sealed.code, 'HAND_DEFERRED');
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.publishQueue['1'], undefined);
  assert.equal(auth.publishedSeals['1'], undefined);
  assert.equal(auth.deferred['1'].note.text, note.text);
});

test('forbidden literal은 INVALID_COACH_OUTPUT이고 본문은 trace에 없다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '상대는 Ah Kh tight-aggressive' });
  const out = await cc.accept({
    gameDir: dir,
    owner,
    handNo: 1,
    generation: started.descriptors[0].generation,
    forbiddenLiterals: ['Ah', 'tight-aggressive'],
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'INVALID_COACH_OUTPUT');
  assert.equal(cc.loadAuthority(dir).publishQueue['1'], undefined);
  const tracePath = path.join(dir, '.coach-adapter-trace.jsonl');
  if (fs.existsSync(tracePath)) {
    const trace = fs.readFileSync(tracePath, 'utf8');
    assert.equal(trace.includes('Ah Kh'), false);
  }
});

test('generation-less unavailable은 snapshot-occupied hand를 거부한다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  writeSnapshot(dir, [{ handNo: 1, text: '이미 있는 레거시 노트' }]);
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const out = await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 1, reason: 'gate0', snapshotFile,
  });
  assert.equal(out.ok, false);
  assert.ok(['HAND_SNAPSHOT_OCCUPIED', 'QUEUE_ALREADY_SEALED'].includes(out.code), out.code);
  const queued = cc.loadAuthority(dir).publishQueue['1'];
  assert.equal(queued.noteKind, 'coach');
});

test('heartbeat는 다른 owner의 active를 fence하지 않는다', async () => {
  const owner1 = '11111111-1111-4111-8111-111111111111';
  const owner2 = '22222222-2222-4222-8222-222222222222';
  const clock = new FakeClock();
  const { dir, cc, snapshotFile, statsFile } = setup({ owner: owner1, clock });
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  await cc.beginOwner({
    gameDir: dir, owner: owner2, completed: 1, statsFile, snapshotFile,
  });
  clock.advanceMs(60_001);
  await assert.rejects(
    () => cc.heartbeat({ gameDir: dir, owner: owner1 }),
    (err) => err.code === 'STALE_OWNER',
  );
  assert.ok(cc.loadAuthority(dir).hands['1']);
});

test('queued/published occupied reject는 원본 seal을 유지하고 matching caller만 discarded', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const d1 = started.descriptors[0];
  writeResult(d1.exactResultPath, { handNo: 1, text: '원본' });
  await cc.accept({ gameDir: dir, owner, handNo: 1, generation: d1.generation });
  const queueId = cc.loadAuthority(dir).publishQueue['1'].queueId;
  const again = await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 1, generation: d1.generation, reason: 'late',
  });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'QUEUE_ALREADY_SEALED');
  assert.equal(cc.loadAuthority(dir).publishQueue['1'].queueId, queueId);
});

test('Gate 0 complete-unavailable은 generation 없이 Q를 만들고 spawn하지 않는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  writeSnapshot(dir, []);
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const out = await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 1, reason: 'gate0',
  });
  assert.equal(out.ok, true);
  const item = cc.loadAuthority(dir).publishQueue['1'];
  assert.equal(item.noteKind, 'unavailable');
  assert.equal(cc.loadAuthority(dir).hands['1'], undefined);
});

test('exact reconcile는 Q를 같은 identity의 published tombstone으로 옮긴다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  writeResult(started.descriptors[0].exactResultPath, { handNo: 1, text: '확정 노트' });
  await cc.accept({ gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation });
  const queued = cc.loadAuthority(dir).publishQueue['1'];
  const envelope = JSON.parse(fs.readFileSync(queued.exactEnvelopePath, 'utf8'));
  writeSnapshot(dir, envelope.coach, { revision: 9 });
  const rec = await cc.reconcile({ gameDir: dir, snapshotFile });
  assert.deepEqual(rec.reconciled, [1]);
  const auth = cc.loadAuthority(dir);
  assert.equal(auth.publishQueue['1'], undefined);
  assert.equal(auth.publishedSeals['1'].queueId, queued.queueId);
  assert.equal(auth.publishedSeals['1'].publicProofId, queued.publicProofId);
  const late = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation,
  });
  assert.equal(late.ok, false);
  assert.equal(late.code, 'HAND_ALREADY_PUBLISHED');
  assert.equal(cc.loadAuthority(dir).publishedSeals['1'].queueId, queued.queueId);
});

test('unavailable 노트는 고정 문구이며 overfold가 없다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const started = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  const out = await cc.completeUnavailable({
    gameDir: dir, owner, handNo: 1, generation: started.descriptors[0].generation, reason: 'timeout',
  });
  assert.equal(out.ok, true);
  const item = cc.loadAuthority(dir).publishQueue['1'];
  const envelope = JSON.parse(fs.readFileSync(item.exactEnvelopePath, 'utf8'));
  assert.equal(envelope.coach[0].text, UNAVAILABLE_TEXT);
  assert.equal(envelope.coach[0].unavailable, true);
  assert.equal(envelope.coach[0].overfold, undefined);
});

// ── #192 S2a: E3 예약 표식 (spawnEvidence) ────────────────────────────────────

test('#192 S2a: reserve는 spawnEvidence 옵션이 없으면 행에 필드를 남기지 않고, true면 spawnEvidence:1을 남긴다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 0, vpip: 0 } } }));

  const legacy = await cc.reserve({
    gameDir: dir, owner, handNo: 1, statsFile, snapshotFile,
  });
  assert.equal(cc.loadAuthority(dir).hands['1'].spawnEvidence, undefined);

  const withEvidence = await cc.reserve({
    gameDir: dir, owner, handNo: 2, statsFile, snapshotFile, spawnEvidence: true,
  });
  assert.equal(cc.loadAuthority(dir).hands['2'].spawnEvidence, 1);

  // retireActive (via fence) must copy the stamp onto the retired row when present, and
  // must not invent one for a legacy row that never had it.
  await cc.fence({
    gameDir: dir, owner, handNo: 2, generation: withEvidence.generation, reason: 'test',
  });
  const retiredWithEvidence = cc.loadAuthority(dir).retiredAttempts.find(
    (row) => row.handNo === 2 && row.generation === withEvidence.generation,
  );
  assert.equal(retiredWithEvidence.spawnEvidence, 1);

  await cc.fence({
    gameDir: dir, owner, handNo: 1, generation: legacy.generation, reason: 'test',
  });
  const retiredLegacy = cc.loadAuthority(dir).retiredAttempts.find(
    (row) => row.handNo === 1 && row.generation === legacy.generation,
  );
  assert.equal(retiredLegacy.spawnEvidence, undefined);
});

test('#192 S2a: beginOwner는 spawnEvidence 옵션에 따라 예약한 행의 필드 유무를 정확히 남긴다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));

  const legacyStarted = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile,
  });
  assert.equal(legacyStarted.descriptors.length, 1);
  assert.equal(
    cc.loadAuthority(dir).hands[String(legacyStarted.descriptors[0].handNo)].spawnEvidence,
    undefined,
  );
  await cc.fence({
    gameDir: dir, owner, handNo: legacyStarted.descriptors[0].handNo,
    generation: legacyStarted.descriptors[0].generation, reason: 'reset-for-second-case',
  });

  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const evidenceStarted = await cc.beginOwner({
    gameDir: dir, owner, completed: 1, statsFile, snapshotFile, spawnEvidence: true,
  });
  assert.equal(evidenceStarted.descriptors.length, 1);
  assert.equal(
    cc.loadAuthority(dir).hands[String(evidenceStarted.descriptors[0].handNo)].spawnEvidence,
    1,
  );
});

// ── #192 S3: E3 close 표식 (acceptEvidence) ───────────────────────────────

test('#192 S3: accept는 acceptEvidence 옵션이 없으면 행에 필드를 남기지 않고, closed-child/no-spawn이면 그 값을 남긴다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));

  const legacy = await cc.reserve({ gameDir: dir, owner, handNo: 1, statsFile, snapshotFile });
  writeResult(legacy.exactResultPath, { handNo: 1, text: '증거 없는 accept' });
  const legacyAccepted = await cc.accept({
    gameDir: dir, owner, handNo: 1, generation: legacy.generation,
  });
  assert.equal(legacyAccepted.ok, true, JSON.stringify(legacyAccepted));
  assert.equal(
    cc.loadAuthority(dir).retiredAttempts.find((row) => row.handNo === 1).acceptEvidence,
    undefined,
  );

  const closedChild = await cc.reserve({ gameDir: dir, owner, handNo: 2, statsFile, snapshotFile });
  writeResult(closedChild.exactResultPath, { handNo: 2, text: 'closed-child accept' });
  const closedChildAccepted = await cc.accept({
    gameDir: dir, owner, handNo: 2, generation: closedChild.generation, acceptEvidence: 'closed-child',
  });
  assert.equal(closedChildAccepted.ok, true, JSON.stringify(closedChildAccepted));
  assert.equal(
    cc.loadAuthority(dir).retiredAttempts.find((row) => row.handNo === 2).acceptEvidence,
    'closed-child',
  );

  const noSpawn = await cc.reserve({ gameDir: dir, owner, handNo: 3, statsFile, snapshotFile });
  writeResult(noSpawn.exactResultPath, { handNo: 3, text: 'no-spawn accept' });
  const noSpawnAccepted = await cc.accept({
    gameDir: dir, owner, handNo: 3, generation: noSpawn.generation, acceptEvidence: 'no-spawn',
  });
  assert.equal(noSpawnAccepted.ok, true, JSON.stringify(noSpawnAccepted));
  assert.equal(
    cc.loadAuthority(dir).retiredAttempts.find((row) => row.handNo === 3).acceptEvidence,
    'no-spawn',
  );
});

test('#192 S3: accept는 알 수 없는 acceptEvidence를 USAGE로 거부하고 행을 손대지 않는다', async () => {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  fs.writeFileSync(statsFile, JSON.stringify({ perPlayer: { user: { sample: 1, vpip: 0.2 } } }));
  const reserved = await cc.reserve({ gameDir: dir, owner, handNo: 1, statsFile, snapshotFile });
  writeResult(reserved.exactResultPath, { handNo: 1, text: '잘못된 evidence' });
  await assert.rejects(
    cc.accept({
      gameDir: dir, owner, handNo: 1, generation: reserved.generation, acceptEvidence: 'bogus-value',
    }),
    (error) => error.code === 'USAGE',
  );
  assert.ok(cc.loadAuthority(dir).hands['1'], 'USAGE 거부가 살아 있는 행을 retire했다');
});

test('#192 S3: accept CLI는 --accept-evidence 값을 authority retired row에 남긴다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const dir = tmpGame();
  writeLock(dir, 'tok-accept-evidence');
  const owner = '11111111-1111-4111-8111-111111111111';
  const cc = createCoachControl();
  const snapshotFile = writeSnapshot(dir, []);
  const statsFile = writeStats(dir, { sample: 1, vpip: 0.2 });
  const reserved = await cc.reserve({ gameDir: dir, owner, handNo: 1, statsFile, snapshotFile });
  const deny = path.join(dir, '.coach-deny.json');
  fs.writeFileSync(deny, JSON.stringify([]));
  writeResult(reserved.exactResultPath, { handNo: 1, text: 'CLI accept-evidence' });
  const { stdout } = await execFileAsync(process.execPath, [
    path.resolve('tools/coach-control.js'),
    'accept',
    '--game-dir', dir,
    '--owner', owner,
    '--hand', '1',
    '--generation', String(reserved.generation),
    '--forbidden-file', deny,
    '--accept-evidence', 'no-spawn',
  ], { encoding: 'utf8', timeout: 10000 });
  const json = JSON.parse(stdout.trim());
  assert.equal(json.ok, true, JSON.stringify(json));
  const row = cc.loadAuthority(dir).retiredAttempts.find((entry) => entry.handNo === 1);
  assert.equal(row.acceptEvidence, 'no-spawn');
});

// #192 O1/L1: operator fallback for a foreign retired row (e.g. a legacy row automatic
// recovery — game-loop.js's judgment g — could not resolve on its own).
async function seedForeignRetiredRow() {
  const { dir, owner, cc, snapshotFile, statsFile } = setup();
  const reserved = await cc.reserve({ gameDir: dir, owner, handNo: 1, statsFile, snapshotFile });
  await cc.fence({ gameDir: dir, owner, handNo: 1, generation: reserved.generation, reason: 'test-fence' });
  const newOwner = '22222222-2222-4222-8222-222222222222';
  await cc.beginOwner({ gameDir: dir, owner: newOwner, completed: 0, statsFile, snapshotFile });
  return { dir, cc, oldOwner: owner, newOwner, generation: reserved.generation };
}

test('#192 L1: cleanup-result CLI는 --operator-confirmed 1 없이 --row-owner를 쓰면 USAGE이고 authority를 바꾸지 않는다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { dir, oldOwner, newOwner, generation } = await seedForeignRetiredRow();
  const authorityBefore = fs.readFileSync(path.join(dir, '.coach-authority.json'));

  let caught = null;
  try {
    await execFileAsync(process.execPath, [
      path.resolve('tools/coach-control.js'),
      'cleanup-result',
      '--game-dir', dir,
      '--owner', newOwner,
      '--hand', '1',
      '--generation', String(generation),
      '--cleanup-state', 'released',
      '--row-owner', oldOwner,
    ], { encoding: 'utf8', timeout: 10000 });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, '--operator-confirmed 없이 --row-owner가 성공하면 안 된다');
  const json = JSON.parse(String(caught.stdout ?? '').trim());
  assert.equal(json.ok, false);
  assert.equal(json.code, 'USAGE');
  assert.equal(
    fs.readFileSync(path.join(dir, '.coach-authority.json')).equals(authorityBefore),
    true,
    'USAGE 거부인데 .coach-authority.json 바이트가 바뀌었다',
  );
});

test('#192 J1: cleanup-result CLI는 --owner 없이 --row-owner/--operator-confirmed 1을 쓰면 USAGE이고 authority를 바꾸지 않는다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { dir, oldOwner, generation } = await seedForeignRetiredRow();
  const authorityBefore = fs.readFileSync(path.join(dir, '.coach-authority.json'));

  let caught = null;
  try {
    await execFileAsync(process.execPath, [
      path.resolve('tools/coach-control.js'),
      'cleanup-result',
      '--game-dir', dir,
      '--hand', '1',
      '--generation', String(generation),
      '--cleanup-state', 'released',
      '--row-owner', oldOwner,
      '--operator-confirmed', '1',
    ], { encoding: 'utf8', timeout: 10000 });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, '--owner 없이 --row-owner가 성공하면 안 된다');
  const json = JSON.parse(String(caught.stdout ?? '').trim());
  assert.equal(json.ok, false);
  assert.equal(json.code, 'USAGE');
  assert.equal(
    fs.readFileSync(path.join(dir, '.coach-authority.json')).equals(authorityBefore),
    true,
    '--owner 없는 USAGE 거부인데 .coach-authority.json 바이트가 바뀌었다',
  );
});

test('#192 J1: cleanup-result CLI --row-owner + --operator-confirmed 1은 --owner가 active owner가 아니면 STALE_OWNER이고 authority를 바꾸지 않는다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { dir, oldOwner, generation } = await seedForeignRetiredRow();
  const authorityBefore = fs.readFileSync(path.join(dir, '.coach-authority.json'));
  const notActiveOwner = '33333333-3333-4333-8333-333333333333';

  let caught = null;
  try {
    await execFileAsync(process.execPath, [
      path.resolve('tools/coach-control.js'),
      'cleanup-result',
      '--game-dir', dir,
      '--owner', notActiveOwner,
      '--hand', '1',
      '--generation', String(generation),
      '--cleanup-state', 'released',
      '--row-owner', oldOwner,
      '--operator-confirmed', '1',
    ], { encoding: 'utf8', timeout: 10000 });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'active owner가 아닌 --owner로 성공하면 안 된다');
  const json = JSON.parse(String(caught.stdout ?? '').trim());
  assert.equal(json.ok, false);
  assert.equal(json.code, 'STALE_OWNER');
  assert.equal(
    fs.readFileSync(path.join(dir, '.coach-authority.json')).equals(authorityBefore),
    true,
    'STALE_OWNER 거부인데 .coach-authority.json 바이트가 바뀌었다',
  );
});

test('#192 J1: recordCleanup API도 --owner 없이 rowOwner를 쓰면 USAGE이고 authority를 바꾸지 않는다', async () => {
  const { dir, cc, oldOwner, generation } = await seedForeignRetiredRow();
  const authorityBefore = fs.readFileSync(path.join(dir, '.coach-authority.json'));

  await assert.rejects(
    cc.recordCleanup({
      gameDir: dir,
      owner: undefined,
      handNo: 1,
      generation,
      cleanupState: 'released',
      rowOwner: oldOwner,
      operatorConfirmed: true,
    }),
    (error) => error.code === 'USAGE',
  );
  assert.equal(
    fs.readFileSync(path.join(dir, '.coach-authority.json')).equals(authorityBefore),
    true,
    'API의 USAGE 거부인데 .coach-authority.json 바이트가 바뀌었다',
  );
});

test('#192 L1: cleanup-result CLI --row-owner + --operator-confirmed 1은 foreign 행만 released로 만든다', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const { dir, cc, oldOwner, newOwner, generation } = await seedForeignRetiredRow();

  const { stdout } = await execFileAsync(process.execPath, [
    path.resolve('tools/coach-control.js'),
    'cleanup-result',
    '--game-dir', dir,
    '--owner', newOwner,
    '--hand', '1',
    '--generation', String(generation),
    '--cleanup-state', 'released',
    '--row-owner', oldOwner,
    '--operator-confirmed', '1',
  ], { encoding: 'utf8', timeout: 10000 });
  const json = JSON.parse(stdout.trim());
  assert.equal(json.ok, true, JSON.stringify(json));
  assert.equal(json.cleanupState, 'released');
  const row = cc.loadAuthority(dir).retiredAttempts.find((entry) => entry.handNo === 1);
  assert.equal(row?.cleanupState, 'released');
  assert.equal(row?.ownerSessionId, oldOwner, 'released된 행이 foreign owner의 행이 아니다');
});

async function cleanup205Fixture() {
  const fixture = setup();
  const { dir, owner, cc, snapshotFile, statsFile } = fixture;
  const reserved = await cc.reserve({ gameDir: dir, owner, handNo: 1, statsFile, snapshotFile });
  // #214: the writer verifies an IDENTITY_DEAD declaration itself, so the row carries an
  // identity that is really gone (a pid above every platform's pid range).
  await cc.bindHandle({ gameDir: dir, owner, handNo: 1, generation: reserved.generation, handle: '4194303:Mon Sep 28 12:00:00 2026' });
  await cc.fence({ gameDir: dir, owner, handNo: 1, generation: reserved.generation, reason: 'test' });
  return { ...fixture, generation: reserved.generation };
}

async function cleanup205Cli(fixture, cleanupState, flags = []) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const args = [path.resolve('tools/coach-control.js'), 'cleanup-result', '--game-dir', fixture.dir,
    '--owner', fixture.owner, '--hand', '1', '--generation', String(fixture.generation), '--cleanup-state', cleanupState, ...flags];
  try {
    const { stdout } = await promisify(execFile)(process.execPath, args, { encoding: 'utf8', timeout: 10_000 });
    return JSON.parse(stdout.trim());
  } catch (error) {
    if (!error.stdout) throw error;
    return JSON.parse(error.stdout.trim());
  }
}

for (const flags of [[], ['--evidence', 'IDENTITY_DEAD', '--operator-confirmed', '1'], ['--evidence', 'NOT_A_REASON']]) {
  test(`#205 released CLI rejects invalid declaration ${JSON.stringify(flags)} without writes`, async () => {
    const f = await cleanup205Fixture();
    const authority = fs.readFileSync(path.join(f.dir, '.coach-authority.json'));
    const tracePath = path.join(f.dir, '.coach-adapter-trace.jsonl');
    const trace = fs.existsSync(tracePath) ? fs.readFileSync(tracePath) : null;
    const result = await cleanup205Cli(f, 'released', flags);
    assert.equal(result.code, 'USAGE');
    assert.match(result.message, /--operator-confirmed 1/);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, '.coach-authority.json')), authority);
    assert.deepEqual(fs.existsSync(tracePath) ? fs.readFileSync(tracePath) : null, trace);
  });
}

for (const declaration of [{ evidence: 'IDENTITY_DEAD' }, { operatorConfirmed: true }]) {
  test(`#205 released CLI records declaration ${JSON.stringify(declaration)}`, async () => {
    const f = await cleanup205Fixture();
    const flags = declaration.evidence ? ['--evidence', declaration.evidence] : ['--operator-confirmed', '1'];
    assert.equal((await cleanup205Cli(f, 'released', flags)).cleanupState, 'released');
    const trace = fs.readFileSync(path.join(f.dir, '.coach-adapter-trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1);
    assert.equal(trace.evidence, declaration.evidence);
    assert.equal(trace.operatorConfirmed, declaration.operatorConfirmed);
  });
}

for (const cleanupState of ['termination_unconfirmed', 'release_failed', 'cancelled', 'pending']) {
  test(`#205 ${cleanupState} needs no release declaration in API or CLI`, async () => {
    const f = await cleanup205Fixture();
    assert.equal((await cleanup205Cli(f, cleanupState)).cleanupState, cleanupState);
    assert.equal((await f.cc.recordCleanup({ gameDir: f.dir, owner: f.owner, handNo: 1, generation: f.generation, cleanupState })).cleanupState, cleanupState);
  });
}

test('#205 recordCleanup rejects invalid declarations before lock acquisition', async () => {
  const f = await cleanup205Fixture();
  const before = fs.readFileSync(path.join(f.dir, '.coach-authority.json'));
  // A missing directory proves invalid input is rejected before any filesystem/lock work.
  const absent = path.join(f.dir, 'absent');
  for (const declaration of [{}, { evidence: 'IDENTITY_DEAD', operatorConfirmed: true }, { evidence: 'NOT_A_REASON' },
    { operatorConfirmed: 'true' }, { operatorConfirmed: 1 }, { operatorConfirmed: {} }]) {
    for (const gameDir of [absent, f.dir]) {
      await assert.rejects(f.cc.recordCleanup({ gameDir, owner: f.owner, handNo: 1, generation: f.generation, cleanupState: 'released', ...declaration }), { code: 'USAGE' });
    }
    assert.deepEqual(fs.readFileSync(path.join(f.dir, '.coach-authority.json')), before);
    assert.equal(fs.existsSync(absent), false);
  }
  assert.equal((await f.cc.recordCleanup({ gameDir: f.dir, owner: f.owner, handNo: 1, generation: f.generation, cleanupState: 'released', operatorConfirmed: true })).cleanupState, 'released');
});

test('#205 CLI and loop release reason sets agree with the contract', async () => {
  const { RELEASE_EVIDENCE_REASONS } = await import('../tools/coach-control.js');
  const { LOOP_RELEASE_REASONS } = await import('../tools/game-loop.js');
  const expected = new Set(['IDENTITY_DEAD', 'IDENTITY_REPLACED', 'NOT_SPAWNED', 'OWNER_RUNTIME_CLOSED', 'CLOSED_CONFIRMED', 'ACCEPT_EVIDENCE', 'LEGACY_NO_RUNTIME_PROCESS']);
  assert.deepEqual(new Set(RELEASE_EVIDENCE_REASONS), expected);
  assert.deepEqual(new Set(LOOP_RELEASE_REASONS), expected);
});

// #265 C: an unexpected exception is still INTERNAL, now with a closed-set cause/syscall.
test('#265 failure envelope: INTERNAL carries a closed-set cause and syscall, coach errors stay as they were', async () => {
  const eperm = Object.assign(new Error('EPERM: operation not permitted, rename \'C:\\x.tmp\''), { code: 'EPERM', syscall: 'rename', path: 'C:\\x.tmp' });
  const internal = failureEnvelope(eperm);
  assert.equal(internal.code, 'INTERNAL');
  assert.equal(internal.cause, 'EPERM');
  assert.equal(internal.syscall, 'rename');
  assert.equal(Object.hasOwn(internal, 'path'), false);
  assert.equal(failureEnvelope(new SyntaxError('Unexpected token')).cause, 'JSON_PARSE');
  const odd = failureEnvelope(Object.assign(new Error('x'), { code: 'ESOMETHING', syscall: 'ioctl' }));
  assert.equal(odd.cause, 'OTHER');
  assert.equal(Object.hasOwn(odd, 'syscall'), false);
  const coded = failureEnvelope(new CoachError('STALE_GENERATION', 'stale'));
  assert.deepEqual(coded, { ok: false, code: 'STALE_GENERATION', message: 'stale' }, 'a CoachError keeps its own envelope');
});
