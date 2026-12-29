// #520: on Windows createOwnedTempDir makes its private directories in batches (one PowerShell child for several) and
// renames one per call. What a test receives must be what createPrivateDirectory gives it: the same owner and DACL,
// empty, directly under the temp root, and removed again. The pool is platform independent, so a fake batch maker
// runs it everywhere; the DACL itself is compared on Windows only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fixtures from './helpers/owned-fixtures.mjs';
import { aclProofScript, createPrivateDirectory, isPrivatePath, windowsPowerShellEnvironment } from '../shared/platform-files.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = pathToFileURL(path.join(HERE, 'helpers', 'owned-fixtures.mjs')).href;
const identity = (dir) => {
  const stat = fs.lstatSync(dir, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};
const childOfTmp = (dir) => path.dirname(fs.realpathSync(dir)) === fs.realpathSync(os.tmpdir());

// A batch maker that needs no PowerShell: plain directories directly under the root it is given.
function recordingBatch() {
  const counts = [];
  const roots = new Set();
  const made = new Set();
  const make = (root, count) => {
    counts.push(count);
    roots.add(root);
    return Array.from({ length: count }, () => {
      const dir = path.join(root, `owned-fake-pool-${randomBytes(16).toString('hex')}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      made.add(identity(dir));
      const stat = fs.lstatSync(dir, { bigint: true });
      return { dir, dev: stat.dev, ino: stat.ino };
    });
  };
  return { counts, roots, made, make };
}

test('a pooled directory is one of the batch renamed: requested prefix, direct child of the temp root, empty, owned', () => {
  const batch = recordingBatch();
  const dirs = Array.from({ length: 22 }, () => fixtures.createOwnedTempDir('holdem-pooled', { createBatch: batch.make }));
  assert.deepEqual(batch.counts, [1, 4, 16, 16], 'first one alone, then 4, then 16 at a time');
  assert.deepEqual([...batch.roots], [os.tmpdir()]);
  assert.equal(new Set(dirs).size, 22);
  for (const dir of dirs) {
    assert.match(path.basename(dir), /^holdem-pooled-[0-9a-f]{32}$/);
    assert.equal(childOfTmp(dir), true);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.ok(batch.made.has(identity(dir)), 'the rename kept the directory the batch made');
    assert.equal(fixtures.inspectOwnedTempDir(dir), 'owned');
  }
});

test('a pooled directory that changed before it was handed out is refused and not renamed', () => {
  for (const change of [
    (entry) => fs.writeFileSync(path.join(entry, 'x'), 'x'),
    (entry) => { fs.renameSync(entry, `${entry}-moved`); fs.mkdirSync(entry, { mode: 0o700 }); },
  ]) {
    const batch = recordingBatch();
    const pooled = [];
    const make = (root, count) => {
      const entries = batch.make(root, count);
      pooled.push(...entries);
      return entries;
    };
    fixtures.createOwnedTempDir('holdem-first', { createBatch: make });
    fixtures.createOwnedTempDir('holdem-second', { createBatch: make });
    // The second batch holds four; one was handed out, so pooled[2] is the next one.
    const next = pooled[2].dir;
    change(next);
    assert.throws(() => fixtures.createOwnedTempDir('holdem-third', { createBatch: make }), /changed before it was handed out/);
    // Put it back the way it was made, so the file's own cleanup removes it.
    if (fs.existsSync(`${next}-moved`)) {
      fs.rmdirSync(next);
      fs.renameSync(`${next}-moved`, next);
    } else fs.rmSync(path.join(next, 'x'));
  }
});

test('a pooled directory whose device or file identity is not the recorded one is refused', () => {
  for (const [index, field] of ['dev', 'ino'].entries()) {
    const batch = recordingBatch();
    const real = [];
    const make = (root, count) => batch.make(root, count).map((entry) => {
      real.push(entry.dir);
      return { ...entry, [field]: entry[field] + 1n };
    });
    assert.throws(() => fixtures.createOwnedTempDir(`holdem-identity-${index}`, { createBatch: make }),
      /changed before it was handed out/, field);
    // Removed here: the cleanup would take a directory with another identity than recorded for a replacement.
    for (const dir of real) fs.rmdirSync(dir);
  }
});

test('a rename that is refused is thrown to the caller', { skip: process.platform === 'win32' }, () => {
  const locked = fixtures.createOwnedTempDir('holdem-locked');
  const batch = recordingBatch();
  const make = (_root, count) => {
    const entries = batch.make(locked, count);
    fs.chmodSync(locked, 0o500);
    return entries;
  };
  try {
    assert.throws(() => fixtures.createOwnedTempDir('holdem-refused', { createBatch: make }), { code: 'EACCES' });
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('a directory that is not the one of the batch once it has its name is not registered', (t) => {
  const batch = recordingBatch();
  const realpath = fs.realpathSync;
  let dir;
  t.mock.method(fs, 'realpathSync', (file, ...rest) => {
    if (!dir && path.basename(String(file)).startsWith('holdem-swapped-')) {
      dir = String(file);
      fs.renameSync(dir, `${dir}-moved`);
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    return realpath(file, ...rest);
  });
  try {
    assert.throws(() => fixtures.createOwnedTempDir('holdem-swapped', { createBatch: batch.make }), /changed while it was handed out/);
    assert.throws(() => fixtures.inspectOwnedTempDir(dir), /not registered/);
  } finally {
    t.mock.restoreAll();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}-moved`, { recursive: true, force: true });
    }
  }
});

// The cleanup runs in the after() hook of the file that used the helper, so it is checked from outside one. A hook
// that throws does not change the exit status of `node file`, so what it did is read from what it printed.
const CLEANUP_THREW = /owned fixture cleanup failed/;
function runChild(t, body) {
  const dir = fixtures.createOwnedTempDir('holdem-pool-child');
  const out = path.join(dir, 'out.json');
  const script = path.join(dir, 'child.test.mjs');
  fs.writeFileSync(script, `
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { createOwnedTempDir } from ${JSON.stringify(HELPER)};
const pooled = [];
const handed = [];
const make = (root, count) => Array.from({ length: count }, () => {
  const dir = path.join(root, 'owned-fake-pool-' + randomBytes(16).toString('hex'));
  fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir, { bigint: true });
  pooled.push(dir);
  return { dir, dev: stat.dev, ino: stat.ino };
});
test('use the pool', () => {
  for (let i = 0; i < 2; i += 1) handed.push(createOwnedTempDir('holdem-child', { createBatch: make }));
  ${body}
  fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ pooled, handed }));
});
`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env, timeout: 60_000 });
  return { result, out: JSON.parse(fs.readFileSync(out, 'utf8')) };
}

test('directories left in the pool are removed by the cleanup, with those handed out', (t) => {
  const { result, out } = runChild(t, '');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /OWNED_FIXTURE_CLEANUP_FAILED/);
  assert.doesNotMatch(result.stdout, CLEANUP_THREW);
  assert.equal(out.pooled.length, 5, 'one, then four');
  assert.equal(out.handed.length, 2);
  for (const dir of [...out.pooled, ...out.handed]) assert.equal(fs.existsSync(dir), false, dir);
});

test('the cleanup does not remove what took the place of a directory left in the pool, and says so', (t) => {
  const { result, out } = runChild(t, `
  const left = pooled[2];
  fs.renameSync(left, left + '-moved');
  fs.mkdirSync(left, { mode: 0o700 });
  fs.writeFileSync(path.join(left, 'theirs'), 'x');
`);
  const left = out.pooled[2];
  try {
    assert.match(result.stdout, CLEANUP_THREW);
    assert.match(result.stdout, /OWNED_FIXTURE_CLEANUP_FAILED kind=directory/);
    assert.equal(fs.readFileSync(path.join(left, 'theirs'), 'utf8'), 'x');
    assert.equal(fs.existsSync(`${left}-moved`), true);
    for (const dir of [...out.handed, out.pooled[3], out.pooled[4]]) assert.equal(fs.existsSync(dir), false, dir);
  } finally {
    fs.rmSync(left, { recursive: true, force: true });
    fs.rmSync(`${left}-moved`, { recursive: true, force: true });
  }
});

test('the cleanup does not empty a pooled directory that something was written into, and says so', (t) => {
  const { result, out } = runChild(t, `
  fs.writeFileSync(path.join(pooled[2], 'theirs'), 'x');
`);
  const left = out.pooled[2];
  try {
    assert.match(result.stdout, CLEANUP_THREW);
    assert.match(result.stdout, /OWNED_FIXTURE_CLEANUP_FAILED kind=directory/);
    assert.equal(fs.readFileSync(path.join(left, 'theirs'), 'utf8'), 'x');
    for (const dir of [...out.handed, out.pooled[3], out.pooled[4]]) assert.equal(fs.existsSync(dir), false, dir);
  } finally {
    fs.rmSync(left, { recursive: true, force: true });
  }
});

const owner = 'S-1-5-21-7';
const proof = (sid = owner) => ({ user: owner, tokenOwner: owner, owner, reparse: false, rules: [{ sid, type: 'Allow', rights: 2032127 }] });
// Everyone may read: accepted for a shared path, never for a private one.
const readableByAll = () => ({ ...proof(), rules: [...proof().rules, { sid: 'S-1-1-0', type: 'Allow', rights: 1179817 }] });
const made = (dirs, output = JSON.stringify(dirs.map(() => proof()))) => {
  dirs.forEach((dir) => fs.mkdirSync(dir));
  return { status: 0, stdout: output, stderr: '' };
};
// The script names each directory twice, to create it and to prove it.
const pathsOf = (script) => [...new Set([...script.matchAll(/'([^']*ai-holdem-pool-[0-9a-f]{32})'/g)].map((match) => match[1]))];

// By its name alone a directory of the batch cannot be told from one already there or put in its place.
test('a batch that is not proved fails and removes nothing', () => {
  const root = fixtures.createOwnedTempDir('holdem-batch-failure');
  const outcomes = [
    ['the child failed', (dirs) => ({ status: 1, stdout: '', stderr: 'boom' })],
    ['the child timed out', () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) })],
    ['a failure after some directories were made', (dirs) => { fs.mkdirSync(dirs[0]); return { status: 1, stdout: '', stderr: '' }; }],
    ['output that is not the proofs', (dirs) => { dirs.forEach((dir) => fs.mkdirSync(dir)); return { status: 0, stdout: 'nope', stderr: '' }; }],
    ['a proof short', (dirs) => { dirs.forEach((dir) => fs.mkdirSync(dir)); return { status: 0, stdout: JSON.stringify([proof()]), stderr: '' }; }],
    ['the second name was already taken', (dirs) => { dirs.forEach((dir) => fs.mkdirSync(dir)); return { status: 2, stdout: '', stderr: '' }; }],
    ['a proof too many', (dirs) => made(dirs, JSON.stringify([proof(), proof(), proof()]))],
    ['one proof for someone else too', (dirs) => { dirs.forEach((dir) => fs.mkdirSync(dir)); return { status: 0, stdout: JSON.stringify([proof(), proof('S-1-1-0')]), stderr: '' }; }],
    ['a success that made nothing', () => ({ status: 0, stdout: JSON.stringify([proof(), proof()]), stderr: '' })],
    ['a success that left a directory with something in it', (dirs) => {
      const answer = made(dirs);
      fs.writeFileSync(path.join(dirs[1], 'x'), 'x');
      return answer;
    }],
    ['complete output from a child that timed out', (dirs) => ({ ...made(dirs), status: null, error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) })],
    ['complete output with something on stderr', (dirs) => ({ ...made(dirs), stderr: 'warning' })],
    ['one directory everyone may read', (dirs) => made(dirs, JSON.stringify([proof(), readableByAll()]))],
    ['the first directory everyone may read', (dirs) => made(dirs, JSON.stringify([readableByAll(), proof()]))],
    ['a success that left a link to a directory', (dirs) => {
      const answer = made([dirs[0]], JSON.stringify([proof(), proof()]));
      fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
      fs.symlinkSync(path.join(root, 'elsewhere'), dirs[1], 'junction');
      return answer;
    }],
  ];
  const there = (dirs) => dirs.filter((dir) => fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined);
  for (const [name, answer] of outcomes) {
    let dirs = [];
    let before = [];
    const spawn = (_exe, args) => {
      dirs = pathsOf(args.at(-1));
      assert.equal(dirs.length, 2, name);
      const answered = answer(dirs);
      before = there(dirs);
      return answered;
    };
    assert.throws(() => fixtures.createPrivateBatch(root, 2, { spawn }), /PRIVATE_FIXTURE_BATCH_FAILED/, name);
    assert.deepEqual(there(dirs), before, name);
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a proved batch is returned with the identity of each directory', () => {
  const root = fixtures.createOwnedTempDir('holdem-batch-ok');
  let dirs = [];
  const spawn = (exe, args, options) => {
    assert.equal(path.basename(exe.replaceAll('\\', '/')), 'powershell.exe');
    assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.deepEqual(options, { env: windowsPowerShellEnvironment(), encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
    dirs = pathsOf(args.at(-1));
    // Every directory is proved, each by its own path: as many rows for fewer paths would look the same.
    assert.ok(args.at(-1).endsWith(`; ${aclProofScript(dirs)}`), 'the script proves the paths it creates');
    dirs.forEach((dir) => fs.mkdirSync(dir));
    return { status: 0, stdout: `﻿${JSON.stringify([proof(), proof(), proof()])}`, stderr: '' };
  };
  const batch = fixtures.createPrivateBatch(root, 3, { spawn });
  assert.deepEqual(batch.map((entry) => entry.dir), dirs);
  for (const entry of batch) {
    assert.equal(path.dirname(entry.dir), root);
    assert.equal(`${entry.dev}:${entry.ino}`, identity(entry.dir));
  }
});

// What the DACL of a directory is, as one string: owner, group, DACL with its protection flags.
const sddl = (dir) => {
  const done = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; [System.IO.Directory]::GetAccessControl('${dir.replaceAll("'", "''")}').GetSecurityDescriptorSddlForm('Access,Owner,Group')`],
    { encoding: 'utf8', env: windowsPowerShellEnvironment(), timeout: 60_000 });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
};

test('Windows: a directory of a batch has the owner, group and DACL createPrivateDirectory gives', { skip: process.platform !== 'win32', timeout: 180_000 }, () => {
  const product = path.join(os.tmpdir(), `holdem-product-${randomBytes(16).toString('hex')}`);
  createPrivateDirectory(product);
  try {
    const expected = sddl(product);
    // (SDDL writes a well-known SID, such as the built-in administrator, by its short name.)
    assert.match(expected, /^O:[A-Z]{2}|^O:S-1-/);
    assert.match(expected, /D:P/, 'the reference is protected from inheritance');
    // The comparison must tell a directory that inherits the temp root's DACL from the reference.
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-plain-'));
    try {
      assert.notEqual(sddl(plain), expected);
    } finally {
      fs.rmdirSync(plain);
    }
    const batch = fixtures.createPrivateBatch(os.tmpdir(), 3);
    try {
      for (const entry of batch) assert.equal(sddl(entry.dir), expected);
      // Renaming keeps the DACL and the directory.
      const renamed = `${batch[0].dir}-renamed`;
      fs.renameSync(batch[0].dir, renamed);
      batch[0].dir = renamed;
      assert.equal(sddl(renamed), expected);
      assert.equal(identity(renamed), `${batch[0].dev}:${batch[0].ino}`);
    } finally {
      for (const entry of batch) fs.rmdirSync(entry.dir);
    }
    // And what a test receives, the first of a file and a later one.
    for (let i = 0; i < 3; i += 1) {
      const dir = fixtures.createOwnedTempDir('holdem-windows-owned');
      assert.equal(sddl(dir), expected);
      assert.equal(isPrivatePath(dir), true);
      assert.deepEqual(fs.readdirSync(dir), []);
      assert.equal(childOfTmp(dir), true);
    }
  } finally {
    fs.rmdirSync(product);
  }
});

test('Windows: the batch script refuses a name that is taken', { skip: process.platform !== 'win32', timeout: 180_000 }, () => {
  const root = fixtures.createOwnedTempDir('holdem-batch-taken');
  let theirs;
  const spawn = (exe, args, options) => {
    theirs = pathsOf(args.at(-1))[1];
    fs.mkdirSync(theirs);
    return spawnSync(exe, args, options);
  };
  assert.throws(() => fixtures.createPrivateBatch(root, 2, { spawn }), /PRIVATE_FIXTURE_BATCH_FAILED status=2 /);
  assert.equal(fs.existsSync(theirs), true);
});
