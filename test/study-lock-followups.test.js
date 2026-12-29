// #388 and #393: follow-ups of PR 389 — the study service's reads of lock records (read on to the record's size), the
// checkpoint's completed but unproven read of a parent's own lock directory, and tests for boundaries PR 389 left
// without one (the attach deadline after a pause, a fractional mutex wait, removeDeletedLockDir on a real directory,
// the parent record watcher after its directory moved, a byte-range lock on the descriptor).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';
import { descriptorPath, lockPath, launch, service, until } from './helpers/study-service-fixtures.mjs';
import { plainIdOf } from '../shared/exact-stat.js';
import { acquireOwnedLock, releaseOwnedLock, readOwnedLock, removeDeletedLockDir, withNamedLock } from '../engine/state.js';
import { withPlatformDeadline } from '../shared/platform-files.js';
import { watchParentRecord } from './helpers/parent-record-watch.mjs';

const WIN32 = process.platform === 'win32';
const STOP_BUDGET = studyBudget({ coldStarts: 1, warmCalls: 3, extraMs: 30_000 });
const failureOf = (promise) => promise.then(() => null, (error) => error);

// A lock of `name` in `dir` whose owner has exited: a child takes it and exits without releasing it.
async function deadOwnedLock(dir, name) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { acquireOwnedLock } from ${JSON.stringify(href)}; acquireOwnedLock(process.argv[1], process.argv[2]);`,
    dir, name], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, err);
  assert.equal(readOwnedLock(dir, name)?.status, 'dead');
}

// A store whose study service was stopped, left with a dead owner's study lock and no descriptor.
async function stoppedWithDeadLock(t) {
  const first = await launch(t);
  const api = await service();
  await api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'), 'study.lock.d');
  return { storeDir: first.storeDir, api };
}

// A store whose study service child was killed: its lock (now a dead owner's) and its descriptor left as they were.
async function killedService(t) {
  const { storeDir, api, children } = await launch(t);
  assert.equal(children.length, 1, 'one service child');
  const [child] = children;
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
  assert.equal(readOwnedLock(path.join(storeDir, '.training'), 'study.lock.d')?.status, 'dead');
  return { storeDir, api };
}

// This process's reads of the file whose path `matches`: `transfer({ nth, length, read })` answers each `readSync` of an
// fd opened on it — `nth` counts the transfers since that open, `length` is what was asked for, and `read(n)` reads at
// most `n` bytes of it for real. `seen.transfers` counts every transfer, `seen.opens` the opens; a run past `limit`
// transfers throws (a read that never ends is a failure, not a hang). `beforeOpen(file)` runs just before each open of it;
// `afterStat({ nth, file })` just after each `fstatSync` of such an fd returns (`nth` counts them since that open).
function fileReads(t, matches, transfer, { limit = 200, beforeOpen = null, afterStat = null } = {}) {
  const original = {
    open: fs.openSync.bind(fs), read: fs.readSync.bind(fs), close: fs.closeSync.bind(fs), fstat: fs.fstatSync.bind(fs),
  };
  const fds = new Map();
  const seen = { opens: 0, transfers: 0, perOpen: [] };
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (beforeOpen && matches(String(file))) beforeOpen(String(file));
    const fd = original.open(file, ...rest);
    if (matches(String(file))) { fds.set(fd, { file: String(file), stats: 0 }); seen.opens += 1; seen.perOpen.push(0); }
    return fd;
  });
  t.mock.method(fs, 'closeSync', (fd, ...rest) => { fds.delete(fd); return original.close(fd, ...rest); });
  if (afterStat) {
    t.mock.method(fs, 'fstatSync', (fd, ...rest) => {
      const stat = original.fstat(fd, ...rest);
      const open = fds.get(fd);
      if (open) { open.stats += 1; afterStat({ nth: open.stats, file: open.file }); }
      return stat;
    });
  }
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (!fds.has(fd)) return original.read(fd, buffer, offset, length, position);
    seen.transfers += 1;
    seen.perOpen[seen.perOpen.length - 1] += 1;
    if (seen.transfers > limit) throw new Error(`more than ${limit} transfers`);
    return transfer({ nth: seen.perOpen.at(-1), length, read: (n) => original.read(fd, buffer, offset, Math.min(length, n), position) });
  });
  return seen;
}
const isStudyLockRecord = (file) => path.basename(file) === 'pid' && path.basename(path.dirname(file)) === 'study.lock.d';
const isDescriptor = (file) => path.basename(file) === 'study-service.json';

// ---------------------------------------------------------------------------------------------------------------------
// #388 (3a): a lock record is read on to its opened size or end of file.

test('#388 (3a): a lock record whose name is replaced after the read\'s last stat is not used', {
  timeout: STOP_BUDGET, skip: WIN32 && 'the check is the same code on every platform; replacing a name held open differs on Windows',
}, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' }, 'the dead owner and its descriptor');
  // Just after the read's last fd stat (the second: opened, then after the transfers) the name `pid` is renamed over by
  // another dead owner's record. The bytes read are of a record no longer at that name: the read refuses them
  // (`replaced`, then absent), so the lock is one without a proved owner (`unknown`) and inspect fails at once — not
  // the dead owner of the bytes read, which would be a stopped service.
  const record = path.join(lockPath(storeDir), 'pid');
  const other = ['2147480000', ...fs.readFileSync(record, 'utf8').split('\n').slice(1)].join('\n');
  let replaced = false;
  fileReads(t, isStudyLockRecord, ({ read, length }) => read(length), {
    afterStat: ({ nth, file }) => {
      if (nth !== 2 || replaced) return;
      replaced = true;
      fs.writeFileSync(`${file}.next`, other);
      fs.renameSync(`${file}.next`, file);
    },
  });
  const error = await failureOf(api.inspectStudyService(storeDir));
  assert.ok(replaced, 'the name was replaced');
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', 'an owner not proved: inspect fails');
});

test('#388 (3a): a lock record that is empty when opened is read as it is: no owner, not a read cut short', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  // A writer from before #157 that stopped after creating its file and before writing its record leaves it empty. Read
  // whole (there is nothing to read), it parses to no owner (`unknown`): inspect fails at once as for any owner not proved
  // (`waitForLiveService` refuses an owner that is not alive, with no detail) — on a
  // parent's lock the same read ends a registration (`checkParents`) and refuses an attach as a mismatch — not as a read
  // cut short (`read:after:short`), which a checkpoint would keep a registration through.
  fs.writeFileSync(path.join(lockPath(storeDir), 'pid'), '');
  const error = await failureOf(api.inspectStudyService(storeDir));
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
  assert.equal(error?.message, 'STUDY_DESCRIPTOR_CORRUPT', 'an owner not proved, refused at once — not a read refused');
});

test('#388 (3a): a lock record whose name is replaced between finding and opening it is not used', {
  timeout: STOP_BUDGET, skip: WIN32 && 'the check is the same code on every platform; replacing a name held open differs on Windows',
}, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  // Just before the open (after the path stat), `pid` is renamed over by another dead owner's record, which stays. The
  // file opened is not the one found: the read refuses it (`replaced`, then absent), so the lock is one without a proved
  // owner (`unknown`) and inspect fails at once — not the other dead owner, which would be a stopped service.
  const record = path.join(lockPath(storeDir), 'pid');
  const other = ['2147480000', ...fs.readFileSync(record, 'utf8').split('\n').slice(1)].join('\n');
  let replaced = false;
  fileReads(t, isStudyLockRecord, ({ read, length }) => read(length), {
    beforeOpen: (file) => {
      if (replaced) return;
      replaced = true;
      fs.writeFileSync(`${file}.next`, other);
      fs.renameSync(`${file}.next`, file);
    },
  });
  const error = await failureOf(api.inspectStudyService(storeDir));
  assert.ok(replaced, 'the name was replaced');
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', 'an owner not proved: inspect fails');
});

test('#388 (3a): a dead owner\'s lock record that comes back in short transfers is read whole', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  const size = fs.statSync(path.join(lockPath(storeDir), 'pid')).size;
  assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' }, 'read in one transfer');
  for (const cap of [1, 7]) {
    await t.test(`${cap} byte(s) per transfer`, async (t) => {
      const seen = fileReads(t, isStudyLockRecord, ({ read }) => read(cap));
      assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
      assert.ok(seen.opens >= 1, 'the lock record was read');
      assert.deepEqual([...new Set(seen.perOpen)], [Math.ceil(size / cap)], `transfers per read of a ${size}-byte record`);
    });
  }
});

test('#388 (3a): a live service\'s lock record cut short in its first transfer still reads alive', {
  timeout: STOP_BUDGET, skip: WIN32 && 'a live service on Windows costs a minute; the read is the same code',
}, async (t) => {
  const { storeDir, api, handle } = await launch(t);
  const seen = fileReads(t, isStudyLockRecord, ({ nth, length, read }) => read(nth === 1 ? length - 1 : length));
  const found = await api.inspectStudyService(storeDir);
  assert.deepEqual([found.status, found.instanceId], ['running', handle.instanceId]);
  assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 2), `two transfers per read: ${seen.perOpen}`);
});

test('#388 (3a): a parent\'s lock record cut short in its first transfer still proves the parent for an attach', {
  timeout: STOP_BUDGET, skip: WIN32 && 'a live service on Windows costs a minute; the read is the same code',
}, async (t) => {
  // The client proves the parent from its lock record (`validateParent`) before it sends the attach: the same read as
  // the service's own lock, read on to its opened size. Cut short there, the record would be a prefix: one that does not
  // parse (the attach refused before it is sent, PARENT_IDENTITY_MISMATCH), or a four-line record cut inside its last
  // number, which can parse and, where only the start time to the second can be compared, still read alive. The two
  // transfers per read is what tells the read on from a single read on every platform.
  const storeDir = createOwnedTempDir('holdem-parent-short');
  const parent = acquireOwnedLock(storeDir, 'loop.lock.d');
  t.after(() => releaseOwnedLock(parent));
  const { api, handle } = await launch(t, {}, storeDir);
  const isParentRecord = (file) => path.basename(file) === 'pid' && path.basename(path.dirname(file)) === 'loop.lock.d';
  const seen = fileReads(t, isParentRecord, ({ nth, length, read }) => read(nth === 1 ? length - 1 : length));
  const attached = await api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true });
  assert.equal(attached.instanceId, handle.instanceId, 'attached to the running service');
  assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 2), `two transfers per read of the parent's record: ${seen.perOpen}`);
});

test('#388 (3a): a lock record read on stops at end of file, and a later transfer\'s failure is the read\'s', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  const record = path.join(lockPath(storeDir), 'pid');
  const original = fs.readFileSync(record);
  await t.test('end of file at the first transfer', async (t) => {
    // A record opened with its size that gives nothing at all: refused as short, not parsed as an empty record.
    const seen = fileReads(t, isStudyLockRecord, () => 0);
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:after:short/);
    assert.deepEqual([...new Set(seen.perOpen)], [1], 'end of file at once');
  });
  await t.test('end of file after the first transfer', async (t) => {
    const seen = fileReads(t, isStudyLockRecord, ({ nth, read }) => (nth === 1 ? read(3) : 0));
    const error = await failureOf(api.inspectStudyService(storeDir));
    // End of file before the size the record was opened at: the read is refused, the prefix never parsed (a prefix of
    // a four-line record cut inside its tick parses as another owner's record).
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:after:short/);
    assert.deepEqual([...new Set(seen.perOpen)], [2], 'one transfer more, then end of file');
  });
  await t.test('end of file one byte early', async (t) => {
    const seen = fileReads(t, isStudyLockRecord, ({ nth, read, length }) => (nth === 1 ? read(length - 1) : 0));
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:after:short/);
    assert.deepEqual([...new Set(seen.perOpen)], [2]);
  });
  await t.test('the second transfer fails', async (t) => {
    const seen = fileReads(t, isStudyLockRecord, ({ nth, read }) => {
      if (nth === 1) return read(3);
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.deepEqual([error?.code, error?.fsCode], ['STUDY_DESCRIPTOR_CORRUPT', 'EIO']);
    assert.deepEqual(seen.perOpen, [2]);
  });
  await t.test('end of file one byte early, the record cut to that length meanwhile', async (t) => {
    // The record shrank between the open and the read: the size it was opened at, not the size it has after, is what
    // the read must reach.
    const writable = fs.openSync(record, 'r+');
    t.after(() => fs.closeSync(writable));
    const seen = fileReads(t, isStudyLockRecord, ({ nth, read, length }) => {
      if (nth > 1) return read(length);
      const got = read(length - 1);
      fs.ftruncateSync(writable, got);
      return got;
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:after:short/);
    assert.deepEqual([...new Set(seen.perOpen)], [2]);
  });
  fs.writeFileSync(record, original);
  await t.test('a record one byte shorter when opened than when found is read to the size it was opened at', async (t) => {
    // Found with a byte more (a newline, which would not parse), cut back to the record just before the open: the
    // whole record, as opened, is read and judged.
    fs.writeFileSync(record, Buffer.concat([original, Buffer.from('\n')]));
    const writable = fs.openSync(record, 'r+');
    t.after(() => fs.closeSync(writable));
    const seen = fileReads(t, isStudyLockRecord, ({ read, length }) => read(length), {
      beforeOpen: () => { if (fs.fstatSync(writable).size > original.length) fs.ftruncateSync(writable, original.length); },
    });
    assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
    assert.ok(seen.opens >= 1, 'the lock record was read');
    // Whole at the first transfer: the read stops at the size it was opened at, not the larger size found before.
    assert.ok(seen.perOpen.every((n) => n === 1), `one transfer per read: ${seen.perOpen}`);
  });
  fs.writeFileSync(record, original);
  // The reader's limit for a lock record is 256 bytes: a 256-byte record is read (it holds no record here, so its owner
  // cannot be proved: refused with no read detail), a 257-byte one is refused before it is read.
  for (const [size, detail] of [[256, null], [257, /read:before:size/]]) {
    await t.test(`a ${size}-byte record`, async () => {
      fs.writeFileSync(record, '9'.repeat(size));
      const error = await failureOf(api.inspectStudyService(storeDir));
      assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
      if (detail) assert.match(error.message, detail);
      else assert.equal(error.message, 'STUDY_DESCRIPTOR_CORRUPT');
    });
  }
  await t.test('a 256-byte record that grows past the limit before it is opened', async (t) => {
    // Found at the limit, grown past it just before the open: the open file's size is checked before any transfer.
    fs.writeFileSync(record, '9'.repeat(256));
    const writable = fs.openSync(record, 'r+');
    t.after(() => fs.closeSync(writable));
    const seen = fileReads(t, isStudyLockRecord, ({ read, length }) => read(length), {
      beforeOpen: () => { if (fs.fstatSync(writable).size === 256) fs.ftruncateSync(writable, 257); },
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:opened:size/);
    assert.equal(seen.transfers, 0, 'refused before a transfer');
  });
  await t.test('a 256-byte record that grows past the limit while it is read', async (t) => {
    // The size is checked again after the read, on the open file: a record grown past the limit is refused then.
    fs.writeFileSync(record, '9'.repeat(256));
    const writable = fs.openSync(record, 'r+');
    t.after(() => fs.closeSync(writable));
    fileReads(t, isStudyLockRecord, ({ read, length }) => {
      const got = read(length);
      fs.ftruncateSync(writable, 257);
      return got;
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(String(error?.message), /read:after:size/);
  });
  fs.writeFileSync(record, original);
});

test('#388 (3a): a lock record is not read on once the caller\'s budget is spent', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await stoppedWithDeadLock(t);
  // A clock that stands still until the `spentAt`-th transfer of the lock record, then jumps to the end of the budget;
  // every transfer gives three bytes. Each further transfer checks the budget first, not only the first one.
  for (const spentAt of [1, 2]) {
    await t.test(`spent at transfer ${spentAt}`, async (t) => {
      const start = performance.now();
      const budget = 600_000;
      let clock = start;
      const seen = fileReads(t, isStudyLockRecord, ({ nth, read }) => {
        if (nth === spentAt) clock = start + budget;
        return read(3);
      });
      const error = await failureOf(withPlatformDeadline(start + budget, () => api.inspectStudyService(storeDir), { now: () => clock }));
      assert.deepEqual([error?.code, error?.budgetSpent], ['STUDY_DESCRIPTOR_CORRUPT', true]);
      assert.deepEqual(seen.perOpen, [spentAt], 'no transfer after the budget was spent');
    });
  }
});

// #388 (3a′): the descriptor, rewritten in place, keeps its single read — a short transfer is a corrupt descriptor, as
// it always was (two transfers could join two generations of it).
test('#388 (3a′): a descriptor that comes back short is read once and judged corrupt', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, api } = await killedService(t);
  assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' }, 'read in one transfer');
  await t.test('a short transfer that holds the whole JSON is used as it is', async (t) => {
    // A descriptor whose JSON is followed by a byte the transfer leaves out (here a newline added to the file): only
    // the bytes transferred are parsed — not the rest of the buffer.
    fs.appendFileSync(descriptorPath(storeDir), '\n');
    t.after(() => fs.writeFileSync(descriptorPath(storeDir), fs.readFileSync(descriptorPath(storeDir), 'utf8').trimEnd()));
    const seen = fileReads(t, isDescriptor, ({ read, length }) => read(length - 1));
    assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
    assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 1), `one transfer per read: ${seen.perOpen}`);
  });
  await t.test('a descriptor that grows, below the limit, while it is read is used as it was read', async (t) => {
    // The size checked after the read is the limit, not the size at open: a file still below the limit after its read
    // (here a newline added once the whole JSON is transferred) is used as transferred.
    t.after(() => fs.writeFileSync(descriptorPath(storeDir), fs.readFileSync(descriptorPath(storeDir), 'utf8').trimEnd()));
    const seen = fileReads(t, isDescriptor, ({ read, length }) => {
      const got = read(length);
      fs.appendFileSync(descriptorPath(storeDir), '\n');
      return got;
    });
    assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
    assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 1), `one transfer per read: ${seen.perOpen}`);
  });
  await t.test('a descriptor of exactly the limit is read', async (t) => {
    // 4096 bytes is within the limit (an oversized descriptor is one past it): its JSON, padded with spaces to the limit,
    // is read in its one transfer and used.
    const file = descriptorPath(storeDir);
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    fs.writeFileSync(file, text.padEnd(4096, ' '));
    t.after(() => fs.writeFileSync(file, text));
    assert.equal(fs.statSync(file).size, 4096);
    const seen = fileReads(t, isDescriptor, ({ read, length }) => read(length));
    assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
    assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 1), `one transfer per read: ${seen.perOpen}`);
  });
  await t.test('a descriptor one byte past the limit is not read', async (t) => {
    // 4097 bytes is oversized: judged corrupt without a transfer (the dead owner beside it then fails inspect), as main.
    const file = descriptorPath(storeDir);
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    fs.writeFileSync(file, text.padEnd(4097, ' '));
    t.after(() => fs.writeFileSync(file, text));
    const seen = fileReads(t, isDescriptor, ({ read, length }) => read(length));
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.ok(seen.opens >= 1, 'the descriptor was opened');
    assert.equal(seen.transfers, 0, 'no transfer of an oversized descriptor');
  });
  await t.test('a descriptor of the limit that grows past it before it is opened is not read', async (t) => {
    // Found at 4096 bytes, one more byte by the open: the size that decides is the opened one — judged oversized
    // (corrupt) without a transfer.
    const file = descriptorPath(storeDir);
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    fs.writeFileSync(file, text.padEnd(4096, ' '));
    t.after(() => fs.writeFileSync(file, text));
    let grown = false;
    const seen = fileReads(t, isDescriptor, ({ read, length }) => read(length), {
      beforeOpen: (name) => { if (!grown) { grown = true; fs.appendFileSync(name, ' '); } },
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.ok(grown, 'the descriptor grew before it was opened');
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.equal(seen.transfers, 0, 'no transfer of a descriptor opened oversized');
  });
  await t.test('a descriptor of the limit that grows past it while it is read is judged oversized, and what was read is not used', async (t) => {
    // #537: a whole, valid descriptor is transferred and the file is one byte past the limit at the second look. The
    // answer is the one for a file already too big (the service writes it anew): not a refusal of the read, which stops
    // the service, and not the bytes read, which here would say its dead owner left a stopped service.
    const file = descriptorPath(storeDir);
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    fs.writeFileSync(file, text.padEnd(4096, ' '));
    t.after(() => fs.writeFileSync(file, text));
    const opens = [];
    let grown = false;
    let descriptorTransfers = 0;
    fileReads(t, (name) => {
      const kind = isDescriptor(name) ? 'descriptor' : isStudyLockRecord(name) ? 'lock' : null;
      if (kind) opens.push(kind);
      return kind !== null;
    }, ({ read, length }) => {
      const of = opens.at(-1);
      const got = read(length);
      if (of === 'descriptor') {
        descriptorTransfers += 1;
        if (!grown) { fs.appendFileSync(file, ' '); grown = true; }
      }
      return got;
    });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.ok(grown, 'the descriptor grew while it was read');
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.doesNotMatch(error.message, /read:/);
    // The lock record is read after the descriptor only if the descriptor read came back with an answer.
    assert.ok(opens.slice(opens.indexOf('descriptor')).includes('lock'), `the inspect went on to the lock record: ${opens}`);
    assert.equal(descriptorTransfers, 1, 'only the read it grew under transferred anything of the descriptor');
  });
  await t.test('a descriptor grown past the limit and replaced at its name while it is read is taken as gone, not as oversized', {
    skip: WIN32 && 'the check is the same code on every platform; replacing a name held open differs on Windows',
  }, async (t) => {
    // The control for #537: the size allowance is for the file still at the name. One replaced under the read is gone,
    // as before, and with its dead owner that is a stopped service; taken as oversized it would fail the inspect.
    const file = descriptorPath(storeDir);
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    const aside = `${file}.aside`;
    fs.writeFileSync(file, text.padEnd(4096, ' '));
    t.after(() => { fs.rmSync(aside, { force: true }); fs.writeFileSync(file, text); });
    let replaced = false;
    fileReads(t, isDescriptor, ({ read, length }) => {
      const got = read(length);
      if (!replaced) {
        fs.renameSync(file, aside);
        fs.appendFileSync(aside, ' ');
        fs.writeFileSync(file, text, { mode: 0o600 });
        replaced = true;
      }
      return got;
    });
    assert.deepEqual(await api.inspectStudyService(storeDir), { status: 'stopped' });
    assert.ok(replaced, 'the descriptor was replaced while it was read');
  });
  await t.test('one byte per transfer', async (t) => {
    // Room for a whole descriptor read byte by byte, so a read on would end in a parsed descriptor, not this bound.
    const seen = fileReads(t, isDescriptor, ({ read }) => read(1), { limit: 4 * fs.statSync(descriptorPath(storeDir)).size });
    const error = await failureOf(api.inspectStudyService(storeDir));
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.ok(seen.perOpen.length >= 1 && seen.perOpen.every((n) => n === 1), `one transfer per read: ${seen.perOpen}`);
  });
});

// The publisher's read of the descriptor it is about to rewrite keeps its single transfer too: a service child started
// over a killed service's lock and descriptor reclaims the lock and publishes; a preload gives that read one byte per
// transfer and logs how many transfers it made. (Its bytes are not used — only the file's identity — so a short read
// changes nothing there; reading on would only add transfers.)
const SHORT_PRELOAD = new URL('./helpers/short-descriptor-preload.mjs', import.meta.url).href;
test('#388 (3a′): the publisher reads an existing descriptor in one transfer', {
  timeout: STOP_BUDGET, skip: WIN32 && 'the read is the same code on every platform; a second service start on Windows costs a minute',
}, async (t) => {
  const { storeDir } = await killedService(t);
  const before = fs.readFileSync(descriptorPath(storeDir), 'utf8');
  const { instanceId: oldInstance } = JSON.parse(before);
  const log = path.join(createOwnedTempDir('holdem-short-descriptor'), 'reads.log');
  const root = fs.realpathSync(storeDir);
  const training = path.join(root, '.training');
  const identity = (file, stat) => createHash('sha256').update(JSON.stringify([file, plainIdOf(stat.dev), plainIdOf(stat.ino)])).digest('hex');
  const store = identity(root, fs.lstatSync(path.resolve(storeDir), { bigint: true }));
  const trainingId = identity(training, fs.lstatSync(training, { bigint: true }));
  const child = registerOwnedProcess(spawn(process.execPath, ['--import', SHORT_PRELOAD,
    fileURLToPath(new URL('../tools/study-service.js', import.meta.url)), '--serve', root,
    JSON.stringify({ idleTimeoutMs: 600_000, checkpointMs: 1000 }), store, trainingId], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, HOLDEM_TEST_SHORT_DESCRIPTOR: descriptorPath(storeDir), HOLDEM_TEST_SHORT_LOG: log },
  }), 'study service');
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await closed; });
  // Published: the descriptor, rewritten in place, parses and names the new child and a new instance (not just truncated
  // or changed; the old one names the killed child, whose pid the new child may have been given again).
  const published = () => {
    try {
      const value = JSON.parse(fs.readFileSync(descriptorPath(storeDir), 'utf8'));
      return value.pid === child.pid && value.instanceId !== oldInstance;
    } catch { return false; }
  };
  // A cold start of the child: given the service's own cold-start allowance, not the warm convergence wait.
  const { COLD_START_MS } = await service();
  await until(() => fs.existsSync(log) && published(), COLD_START_MS);
  assert.notEqual(fs.readFileSync(descriptorPath(storeDir), 'utf8'), before);
  const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length >= 1, err);
  for (const line of lines) assert.deepEqual(line.split(' ').slice(0, 3), ['publish-read', '1', '1'], `${line} ${err}`);
  assert.equal(readOwnedLock(path.join(storeDir, '.training'), 'study.lock.d')?.pid, child.pid, 'the new child holds the lock');
});

// ---------------------------------------------------------------------------------------------------------------------
// #388 (1): a completed read of the parent's own lock that cannot prove its owner (`unknown`) is not an observation.

const PARENT = { pid: 4242, startTime: 'utc-v1:Mon Dec  7 10:00:00 2026', stat: { dev: 1n, ino: 2n }, pidStat: { dev: 1n, ino: 3n } };
// The same record as `entry` (directory, pid file, pid, start time, evidence line, each identity an object of its own),
// owner unproven.
const unproved = (entry) => ({ ...entry, stat: { ...entry.stat }, pidStat: { ...entry.pidStat }, evidence: entry.evidence ?? null, exact: { ...entry.stat }, status: 'unknown' });

test('#388 (1): an unproven read of the parent\'s own directory notes the registration as unread, once', async () => {
  const { checkParents } = await service();
  const refused = Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', fsCode: 'EBUSY' });
  const notes = [];
  const errors = [];
  const unread = new WeakSet();
  const registered = { ...PARENT };
  const note = (kind, key, parent, error) => {
    notes.push(`${kind}:${key}:${kind === 'unread' ? error?.code : '-'}`);
    errors.push([kind, parent === registered, error?.code, error?.fsCode]);
  };
  const parents = new Map([['k', registered]]);
  const step = (read) => [checkParents(parents, read, { unread, note }), parents.has('k')];
  assert.deepEqual(step(() => unproved(PARENT)), [false, true]);
  assert.deepEqual(step(() => unproved(PARENT)), [false, true]);
  assert.deepEqual(step(() => { throw refused; }), [false, true]);
  assert.deepEqual(step(() => unproved(PARENT)), [false, true]);
  assert.deepEqual(step(() => ({ ...PARENT, stat: { ...PARENT.stat }, pidStat: { ...PARENT.pidStat }, status: 'alive' })), [true, true]);
  assert.deepEqual(notes, ['unread:k:unknown', 'read:k:-']);
  // The unread note names the registration's own entry, with the code `unknown` and no file system code.
  assert.deepEqual(errors, [['unread', true, 'unknown', undefined], ['read', true, undefined, undefined]]);
  // A registration already unread (its last read threw): an unproven read leaves it so, and says nothing.
  const quiet = [];
  const already = new WeakSet();
  const entry = { ...PARENT };
  already.add(entry);
  const kept = new Map([['q', entry]]);
  assert.deepEqual([checkParents(kept, () => unproved(PARENT), { unread: already, note: (kind, key) => quiet.push(`${kind}:${key}`) }), kept.has('q')], [false, true]);
  assert.deepEqual([quiet, already.has(entry)], [[], true]);
  // Then a read that ends it: noted once as read, and gone.
  assert.deepEqual([checkParents(kept, () => ({ ...PARENT, status: 'dead' }), { unread: already, note: (kind, key) => quiet.push(`${kind}:${key}`) }), kept.has('q')], [false, false]);
  assert.deepEqual(quiet, ['read:q']);
});

test('#388 (1): an unproven read beside a live registration keeps both, in either order', async () => {
  const { checkParents } = await service();
  const B = { ...PARENT, pid: 4243, startTime: 'utc-v1:Mon Dec  7 11:00:00 2026', stat: { dev: 1n, ino: 12n }, pidStat: { dev: 1n, ino: 13n } };
  const read = (parent) => (parent.pid === PARENT.pid ? unproved(PARENT)
    : { ...B, stat: { ...B.stat }, pidStat: { ...B.pidStat }, status: 'alive' });
  for (const order of [[['a', { ...PARENT }], ['b', { ...B }]], [['b', { ...B }], ['a', { ...PARENT }]]]) {
    const parents = new Map(order);
    assert.deepEqual([checkParents(parents, read), [...parents.keys()].sort()], [true, ['a', 'b']], order.map(([key]) => key).join(' then '));
  }
  // An unproven read of anything but the registered lock observes that the lock is not there: it ends the registration —
  // another directory, or the same directory without its pid file (released or reclaimed between unlink and rmdir: a
  // lock installed there later is not counted under this registration) or with another record.
  for (const [shape, current] of [
    ['no pid file, another directory', { status: 'unknown', stat: { dev: 1n, ino: 8n }, exact: { dev: 1n, ino: 8n } }],
    ['no pid file, another device', { status: 'unknown', stat: { dev: 2n, ino: PARENT.stat.ino }, exact: { dev: 2n, ino: PARENT.stat.ino } }],
    ['no pid file, the same directory', { status: 'unknown', stat: { ...PARENT.stat }, exact: { ...PARENT.stat } }],
    ['start time not proved, another directory', { ...unproved(PARENT), stat: { dev: 1n, ino: 8n }, exact: { dev: 1n, ino: 8n } }],
    ['start time not proved, another device', { ...unproved(PARENT), stat: { dev: 2n, ino: PARENT.stat.ino }, exact: { dev: 2n, ino: PARENT.stat.ino } }],
    ['start time not proved, another pid file', { ...unproved(PARENT), pidStat: { dev: 1n, ino: 9n } }],
  ]) {
    const parents = new Map([['a', { ...PARENT }]]);
    assert.deepEqual([checkParents(parents, () => current), parents.has('a')], [false, false], shape);
  }
  // Unproven, then dead: ended.
  const parents = new Map([['a', { ...PARENT }]]);
  checkParents(parents, () => unproved(PARENT));
  assert.deepEqual([checkParents(parents, () => ({ ...PARENT, status: 'dead' })), parents.has('a')], [false, false]);
  // A Linux replacement whose identities all compare equal (inode numbers and pid given out again, a start time to the
  // same second) but whose evidence line differs is another owner's record: met unproven, or met unproven as the
  // registered record and then alive as the other, it is not counted under the registration.
  const first = { ...PARENT, evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000001;pidns=4026531836;timens=none;start=10' };
  const other = { ...unproved(first), evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000001;pidns=4026531836;timens=none;start=20' };
  const replaced = new Map([['a', { ...first }]]);
  assert.deepEqual([checkParents(replaced, () => other), replaced.has('a')], [false, false], 'the other record, unproven');
  const later = new Map([['a', { ...first }]]);
  assert.deepEqual([checkParents(later, () => unproved(first)), later.has('a')], [false, true], 'the registered record, unproven');
  assert.deepEqual([checkParents(later, () => ({ ...other, status: 'alive' })), later.has('a')], [false, false], 'then the other, alive');
  // The same in the other lexical order: a later tick that gains a digit (999, then 1000) sorts before the registered line.
  const before = { ...PARENT, evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000001;pidns=4026531836;timens=none;start=999' };
  const after = { ...unproved(before), evidence: 'linux-v1:boot=00000000-0000-4000-8000-000000000001;pidns=4026531836;timens=none;start=1000' };
  const sortsFirst = new Map([['a', { ...before }]]);
  assert.deepEqual([checkParents(sortsFirst, () => after), sortsFirst.has('a')], [false, false], 'a line that sorts first, unproven');
  const sortsFirstAlive = new Map([['a', { ...before }]]);
  assert.deepEqual([checkParents(sortsFirstAlive, () => ({ ...after, status: 'alive' })), sortsFirstAlive.has('a')], [false, false], 'a line that sorts first, alive');
  // The other direction: the registration has the line, the read has none (a three-line record) — another record.
  const bare = { ...first, evidence: null };
  const lost = new Map([['a', { ...first }]]);
  assert.deepEqual([checkParents(lost, () => unproved(bare)), lost.has('a')], [false, false], 'a three-line record, unproven');
  const lostAlive = new Map([['a', { ...first }]]);
  assert.deepEqual([checkParents(lostAlive, () => ({ ...unproved(bare), status: 'alive' })), lostAlive.has('a')], [false, false], 'a three-line record, alive');
  // A record equal in every field — the same process holding the same names again, inode numbers given out again — is
  // not told apart: met unproven and then alive, it is counted under the registration, which is keyed to that process.
  const same = new Map([['a', { ...first }]]);
  assert.deepEqual([checkParents(same, () => unproved(first)), same.has('a')], [false, true], 'the same record, unproven');
  assert.deepEqual([checkParents(same, () => ({ ...unproved(first), status: 'alive' })), same.has('a')], [true, true], 'then alive');
});

test('#388 (1): a note that throws on an unproven read leaves the registration unread and the checkpoint going', async () => {
  const { checkParents } = await service();
  const B = { ...PARENT, pid: 4243, startTime: 'utc-v1:Mon Dec  7 11:00:00 2026', stat: { dev: 1n, ino: 12n }, pidStat: { dev: 1n, ino: 13n } };
  const read = (parent) => (parent.pid === PARENT.pid ? unproved(PARENT)
    : { ...B, stat: { ...B.stat }, pidStat: { ...B.pidStat }, status: 'alive' });
  const unread = new WeakSet();
  const registered = { ...PARENT };
  const noted = [];
  // The note is told after the registration is marked unread, and what it throws is only a note's: the live parent
  // after it is still examined.
  const note = (kind, key, parent) => { noted.push([kind, key, unread.has(parent)]); throw new Error('a note that throws'); };
  const parents = new Map([['a', registered], ['b', { ...B }]]);
  assert.deepEqual([checkParents(parents, read, { unread, note }), [...parents.keys()]], [true, ['a', 'b']]);
  assert.deepEqual([noted, unread.has(registered)], [[['unread', 'a', true]], true]);
});

// ---------------------------------------------------------------------------------------------------------------------
// #393 (1): a resend that wakes at the attach deadline but inside the caller's budget is refused before it is sent.

test('#393 (1): an attach resend at the attach deadline is refused before fetch', { timeout: STOP_BUDGET }, async (t) => {
  const storeDir = createOwnedTempDir('holdem-attach-pause');
  const parent = acquireOwnedLock(storeDir, 'loop.lock.d');
  t.after(() => releaseOwnedLock(parent));
  const { api } = await launch(t, {}, storeDir);
  const { CLIENT_WAIT_MS } = await service();
  const J = 50;
  // Whole milliseconds, so the resend can wake at the attach deadline itself: there the request's own budget is exactly
  // zero (`studyHttpTimeout` floors what is left), and one millisecond more would already send.
  const start = Math.ceil(performance.now());
  let clock = start;
  let lost = false;
  let jumped = false;
  let afterJump = 0;
  // The caller of the function that read the clock (`platformNow` or `platformTimeout`), from a fixed depth of the stack.
  const callerOf = () => {
    const frames = new Error().stack.split('\n').slice(1).map((line) => /^\s*at (?:async )?([^\s(]+)/.exec(line)?.[1] ?? '');
    // frames[0] is this function, frames[1] the clock, frames[2] platformNow/platformTimeout, frames[3] their caller.
    return [frames[2], frames[3]];
  };
  let deadline = null;
  // The clock never runs backwards: it stands at T, moves to T + J at the attach deadline's second read, and to D, the
  // attach deadline itself, at the resend's admission.
  const now = () => {
    const [reader, caller] = callerOf();
    if (jumped) { afterJump += 1; return clock; }
    // ① The attach deadline: platformNow() + platformTimeout(WAIT_MS) — the second read is J later, so the deadline
    // falls J before the end of the budget.
    if (deadline === null && reader === 'platformTimeout' && caller === 'attachExistingWithinBudget') {
      deadline = start + CLIENT_WAIT_MS - J;
      clock = start + J;
      return clock;
    }
    // ② After the first request was lost: the resend's own HTTP admission wakes at the deadline.
    if (lost && caller === 'studyHttpTimeout') { jumped = true; clock = deadline; afterJump += 1; return clock; }
    return clock;
  };
  // Every request is lost (none reaches the service): the first turns the jump on; a second — sent only if the resend
  // was not refused — is lost too, so nothing in this test depends on a real answer.
  const watch = watchParentRecord(storeDir, {
    answer: () => () => { lost = true; return Promise.reject(new TypeError('fetch failed')); },
  });
  let error;
  try {
    error = await failureOf(withPlatformDeadline(start + CLIENT_WAIT_MS,
      () => api.ensureStudyService(storeDir, { parentIdentity: { pid: parent.pid, startTime: parent.startTime }, existingOnly: true }),
      { now }));
  } finally { watch.restore(); }
  assert.equal(deadline, start + CLIENT_WAIT_MS - J, 'the attach deadline was computed under the driven clock');
  assert.equal(jumped, true, 'the resend reached its HTTP admission');
  assert.ok(afterJump >= 1);
  assert.deepEqual([watch.posts, error?.code], [1, 'STUDY_DESCRIPTOR_CORRUPT'], String(error?.message));
});

// ---------------------------------------------------------------------------------------------------------------------
// #393 (3): a fractional wait ends at its exact monotonic cap.

test('#393 (3): a mutex wait of 0.75 ms ends at its exact cap, on either clock', async (t) => {
  for (const driven of ['monotonic', 'wall']) {
    await t.test(driven, async (t) => {
      const root = createOwnedTempDir('holdem-wait-bounds');
      const dir = path.join(root, 'held.lock.d');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
      const marks = [0.5, 0.75, 1.0];
      const fixed = Date.now();
      let wall = fixed;
      let mono = 0;
      let judged = 0;
      const tick = () => {
        if (judged > 4) throw new Error('a fifth judgement');
        const next = marks[judged - 1] ?? 9;
        if (driven === 'monotonic') mono = next; else wall = fixed + next;
      };
      t.mock.method(Date, 'now', () => wall);
      const hooks = {
        monotonic: () => mono,
        judgeRead: (stage) => { if (stage === 'present') { judged += 1; tick(); } },
        sleep: () => {},
      };
      const error = await failureOf(withNamedLock(root, 'held.lock.d', () => assert.fail('entered a live lock'), { timeoutMs: 0.75, hooks }));
      assert.deepEqual([error?.code, judged], ['LOCKED', 2]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// #393 (6): removeDeletedLockDir on a real directory waits only for names it can see are pending deletion.

test('#393 (6): removeDeletedLockDir does not wait on a readable name, nor on a foreign one', async (t) => {
  const cases = [
    ['a readable pid file', ['pid'], false],
    ['a readable reclaim name', [`pid.reclaim.${process.pid}.abcd1234`], false],
    ['a foreign name only', ['notes.txt'], false],
    ['nothing left', [], true],
  ];
  for (const [label, names, removed] of cases) {
    await t.test(label, () => {
      const dir = path.join(createOwnedTempDir('holdem-deleted-lock-dir'), 'x.lock.d');
      fs.mkdirSync(dir);
      for (const name of names) fs.writeFileSync(path.join(dir, name), 'x');
      const judged = fs.statSync(dir, { bigint: true });
      let sleeps = 0;
      let clock = 0;
      const outcome = removeDeletedLockDir(dir, { dev: judged.dev, ino: judged.ino },
        { platform: 'win32', now: () => clock, sleep: (ms) => { sleeps += 1; clock += ms; } });
      assert.deepEqual([outcome, sleeps, fs.existsSync(dir)], [removed, 0, !removed]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// #393 (5): the parent record watcher counts an open of the record after its lock directory moved away.

test('#393 (5): the parent record watcher counts an open whose lock directory is gone', () => {
  const store = createOwnedTempDir('holdem-record-watch');
  const dir = path.join(store, 'loop.lock.d');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'pid'), 'x');
  const watch = watchParentRecord(store);
  let code;
  try {
    fs.renameSync(dir, path.join(store, 'moved.lock.d'));
    try { fs.closeSync(fs.openSync(path.join(dir, 'pid'), 'r')); } catch (error) { code = error.code; }
  } finally { watch.restore(); }
  assert.deepEqual([code, watch.opens], ['ENOENT', 1]);
});

// ---------------------------------------------------------------------------------------------------------------------
// #393 (7), P4: a byte-range lock on the descriptor refuses the read itself (EBUSY after a successful open); the client
// reads it again. Windows only.

test('#393 (7): a descriptor whose bytes another program has locked is read again once they are unlocked', {
  timeout: STOP_BUDGET, skip: !WIN32 && 'byte-range locks refusing a read are Windows behaviour',
}, async (t) => {
  const { holdRange } = await import('./helpers/range-lock-holder.mjs');
  const { storeDir, api } = await killedService(t);
  const gate = path.join(createOwnedTempDir('holdem-range-gate'), 'release');
  const holder = holdRange(descriptorPath(storeDir), { goFile: gate });
  t.after(() => holder.stop());
  await holder.held;
  let refused = 0;
  fileReads(t, isDescriptor, ({ read, length }) => {
    try { return read(length); } catch (error) {
      if (error.code === 'EBUSY') { refused += 1; holder.go(); }
      throw error;
    }
  });
  const found = await api.inspectStudyService(storeDir).then((value) => value, (error) => error);
  assert.deepEqual(found, { status: 'stopped' }, `${found?.message ?? ''} ${holder.output()}`);
  assert.ok(refused >= 1, 'a read of the descriptor met the byte-range lock');
  assert.equal(await holder.closed, 0, holder.output());
});
