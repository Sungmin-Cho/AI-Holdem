import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { writeJsonAtomic } from '../engine/state.js';
import { ensureSessionStore, prepareSession, commitSession, resolveCurrentSession } from '../engine/session-catalog.js';
import { readPrivateJson } from '../tools/app-files.js';
import { createSessionManager } from '../tools/session-manager.js';

// #486, #483: the engine commits state.json from its own process by renaming a new file over the name. A read that
// opened the old file just before that is not looking at an unsafe file, only at the previous one, so readPrivateJson
// opens the name again. Everything that is not such a replacement is still refused at the first look.
const REFUSED = { code: 'APP_FILE_INVALID' };
const ATTEMPTS = 5;
const POSIX = process.platform !== 'win32';

// Another writer's replacement, at the one moment under test. A rename over a file this process holds open fails on
// Windows with Node 20, so there the opened file is moved aside first: its descriptor keeps one link, as it does when
// the reader's fstat comes before the rename.
let asides = 0;
function replaceFile(file, value) {
  if (POSIX) { writeJsonAtomic(file, value); return; }
  fs.renameSync(file, `${file}.aside-${asides += 1}`);
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

// Runs `steps[n]` right after the n-th open of `file` and before anything is checked, and counts what is opened,
// closed and read through it.
function duringOpens(file, steps, run) {
  const original = { openSync: fs.openSync, closeSync: fs.closeSync, readFileSync: fs.readFileSync };
  const seen = { opens: 0, reads: 0, open: new Set() };
  let inside = false;
  fs.openSync = function (target, ...rest) {
    const fd = original.openSync.call(fs, target, ...rest);
    if (inside || target !== file) return fd;
    seen.open.add(fd);
    const step = typeof steps === 'function' ? steps : steps[seen.opens];
    seen.opens += 1;
    inside = true;
    try { step?.(seen.opens); } finally { inside = false; }
    return fd;
  };
  fs.closeSync = function (fd) { if (!inside) seen.open.delete(fd); return original.closeSync.call(fs, fd); };
  fs.readFileSync = function (target, ...rest) { if (!inside && seen.open.has(target)) seen.reads += 1; return original.readFileSync.call(fs, target, ...rest); };
  try { return { value: run(), seen }; } catch (error) { return { error, seen }; } finally { Object.assign(fs, original); }
}

function fixture(value = { n: 0 }) {
  const root = createOwnedTempDir('holdem-json-replace');
  const file = path.join(root, 'state.json');
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return { root, file };
}

function assertRefused({ value, error, seen }, opens, label) {
  assert.equal(value, undefined, `${label}: nothing is returned`);
  assert.equal(error?.code, REFUSED.code, `${label}: ${error?.stack}`);
  assert.deepEqual({ opens: seen.opens, reads: seen.reads, left: seen.open.size }, { opens, reads: 0, left: 0 }, label);
}

test('#486 a private JSON read that a replacement overtakes returns the file that replaced it', () => {
  const { file } = fixture();
  const { value, error, seen } = duringOpens(file, [() => replaceFile(file, { n: 1 })], () => readPrivateJson(file));
  assert.ifError(error);
  assert.deepEqual(value, { n: 1 });
  assert.deepEqual({ opens: seen.opens, reads: seen.reads, left: seen.open.size }, { opens: 2, reads: 1, left: 0 });
});

test('#486 an undisturbed private JSON read opens the file once', () => {
  const { file } = fixture();
  const { value, seen } = duringOpens(file, [], () => readPrivateJson(file));
  assert.deepEqual(value, { n: 0 });
  assert.equal(seen.opens, 1);
});

test('#486 replacements at every open but the last still give the last file, and one more is refused', () => {
  const { file } = fixture();
  const steps = Array.from({ length: ATTEMPTS - 1 }, (_, i) => () => replaceFile(file, { n: i + 1 }));
  const settled = duringOpens(file, steps, () => readPrivateJson(file));
  assert.ifError(settled.error);
  assert.deepEqual(settled.value, { n: ATTEMPTS - 1 });
  assert.deepEqual({ opens: settled.seen.opens, left: settled.seen.open.size }, { opens: ATTEMPTS, left: 0 });

  assertRefused(duringOpens(file, (n) => replaceFile(file, { n }), () => readPrivateJson(file)), ATTEMPTS, 'never settles');
});

// Each shape is refused where it is first seen: at the first look, and at the second one after a plain replacement.
const linkTo = (file) => fs.linkSync(file, `${file}.link-${asides += 1}`);
const big = (n) => ({ n, pad: 'x'.repeat(200) });
const UNSAFE = [
  ['the replacement has a second link', (file) => { replaceFile(file, { n: 1 }); linkTo(file); }],
  ['the opened file gets a second link', (file) => linkTo(file)],
  ['the opened file keeps two other links and its name moves on', (file) => { linkTo(file); linkTo(file); replaceFile(file, { n: 1 }); }],
  ['a directory takes the name', (file) => { fs.renameSync(file, `${file}.aside-${asides += 1}`); fs.mkdirSync(file); }],
  ['a symbolic link takes the name', (file) => {
    const aside = `${file}.aside-${asides += 1}`;
    fs.renameSync(file, aside);
    fs.symlinkSync(aside, file);
  }, !POSIX && 'a symbolic link needs a privilege on Windows'],
];
for (const [name, change, skip] of UNSAFE) {
  test(`#486 a private JSON read refuses at once: ${name}`, { skip: skip || false }, () => {
    const first = fixture();
    assertRefused(duringOpens(first.file, [() => change(first.file)], () => readPrivateJson(first.file)), 1, 'at the first look');
    const second = fixture();
    assertRefused(duringOpens(second.file, [() => replaceFile(second.file, { n: 1 }), () => change(second.file)], () => readPrivateJson(second.file)), 2, 'after a replacement');
  });
}

test('#486 a private JSON read refuses a file over its size at once, also one that replaced the opened file', () => {
  const large = fixture(big(0));
  assertRefused(duringOpens(large.file, [], () => readPrivateJson(large.file, 100)), 1, 'opened');
  // The opened file is over the size and its name has moved on: the size decides, not the replacement.
  assertRefused(duringOpens(large.file, [() => replaceFile(large.file, { n: 1 })], () => readPrivateJson(large.file, 100)), 1, 'opened and replaced');
  const small = fixture();
  assertRefused(duringOpens(small.file, [() => replaceFile(small.file, big(1))], () => readPrivateJson(small.file, 100)), 2, 'the replacement');
});

test('#486 a private JSON read refuses a second link, a symbolic link and a directory that were there before it', () => {
  const linked = fixture();
  linkTo(linked.file);
  assertRefused(duringOpens(linked.file, [], () => readPrivateJson(linked.file)), 1, 'second link');
  if (POSIX) {
    const { root, file } = fixture();
    const link = path.join(root, 'link.json');
    fs.symlinkSync(file, link);
    assert.throws(() => readPrivateJson(link), { code: 'ELOOP' });
    assertRefused(duringOpens(root, [], () => readPrivateJson(root)), 1, 'directory');
  }
});

test('#486 a private JSON read refuses an opened FIFO at once, also when a regular file has taken its name', { skip: !POSIX && 'Windows has no FIFO' }, () => {
  const root = createOwnedTempDir('holdem-json-fifo'), file = path.join(root, 'state.json');
  execFileSync('mkfifo', ['-m', '600', file]);
  assertRefused(duringOpens(file, [], () => readPrivateJson(file)), 1, 'a FIFO');
  assertRefused(duringOpens(file, [() => replaceFile(file, { n: 1 })], () => readPrivateJson(file)), 1, 'a FIFO replaced by a file');
});

test('#486 a missing file and one deleted under the read keep their own error', () => {
  const { root, file } = fixture();
  assert.throws(() => readPrivateJson(path.join(root, 'none.json')), { code: 'ENOENT' });
  const gone = duringOpens(file, [() => fs.renameSync(file, `${file}.gone`)], () => readPrivateJson(file));
  assert.equal(gone.error?.code, 'ENOENT');
  assert.deepEqual({ opens: gone.seen.opens, left: gone.seen.open.size }, { opens: 1, left: 0 });
});

// What the name gives, as the stat of it reads: `nlink` links, and another file's ID when `other`.
function nameReads(file, { nlink, other = false }, run) {
  const original = fs.lstatSync;
  fs.lstatSync = function (target, ...rest) {
    const stat = original.call(fs, target, ...rest);
    if (target !== file) return stat;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { nlink }, other ? { ino: stat.ino + 1n } : {});
  };
  try { return run(); } finally { fs.lstatSync = original; }
}

// While a rename is in flight the name can still give the old file with no link left (seen on macOS).
test('#486 a name that still gives the opened file without a link is that file, and another one without a link is refused', () => {
  const { file } = fixture();
  assert.deepEqual(nameReads(file, { nlink: 0n }, () => readPrivateJson(file)), { n: 0 });
  assertRefused(nameReads(file, { nlink: 0n, other: true }, () => duringOpens(file, [], () => readPrivateJson(file))), 1, 'another file');
});

test('#486 a second link made between the two looks at the opened file is refused', () => {
  const { file } = fixture();
  assertRefused(nameReads(file, { nlink: 2n }, () => duringOpens(file, [], () => readPrivateJson(file))), 1, 'the same file');
});

test('#486 a commit of the same game under the app\'s read keeps its game epoch, and an unsafe state file has none', async (t) => {
  const root = createOwnedTempDir('holdem-epoch-replace');
  ensureSessionStore(root);
  const prepared = prepareSession(root), sessionToken = 'b'.repeat(64);
  const state = (stateVersion) => ({ sessionToken, stateVersion, seats: [] });
  fs.writeFileSync(path.join(prepared.stagingDir, 'state.json'), JSON.stringify(state(1)), { mode: 0o600 });
  commitSession(root, prepared);
  const file = path.join(resolveCurrentSession(root).sessionDir, 'state.json');
  const manager = createSessionManager({ storeDir: root, resolver: async () => ({ player: null, upper: null, notices: [] }) });
  t.after(() => manager.close?.());
  const epoch = createHash('sha256').update(sessionToken).digest('hex');
  assert.equal(manager.snapshot().gameEpoch, epoch);

  const { value, error, seen } = duringOpens(file, [() => replaceFile(file, state(2))], () => manager.snapshot());
  assert.ifError(error);
  assert.ok(seen.opens >= 2, 'the snapshot read the state file through the replacement');
  assert.deepEqual({ gameId: value.gameId, gameEpoch: value.gameEpoch }, { gameId: prepared.gameId, gameEpoch: epoch });

  linkTo(file);
  assert.equal(manager.snapshot().gameEpoch, null);
});
