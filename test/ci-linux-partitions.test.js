import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GATE, PRE_RUN, NAMED, SHARD_WARN_MINUTES, unnamedFiles, repoRootFrom } from './helpers/ci-shards.mjs';
import { expectedLegNames, main as aggregate } from './helpers/ci-aggregate.mjs';
import { readWorkflow, checkLegMatrices, checkLegSteps, checkLinuxPartitionRun, checkAggregates } from './helpers/workflow-contract.mjs';
import {
  LINUX_FILE_TIMEOUT_MS, LINUX_NAMED_PARTITION, LINUX_PARTITION_NAMES, LINUX_SPREAD, linuxFiles, linuxPartition, linuxRunArgv, main, spreadPartition, testInventory,
} from './helpers/ci-linux-partitions.mjs';

const ROOT = repoRootFrom();
const TEST_DIR = path.join(ROOT, 'test');
const HELPER = fileURLToPath(new URL('./helpers/ci-linux-partitions.mjs', import.meta.url));
const NAMED_FILES = Object.values(NAMED).flat();
// The NAMED files of the shards LINUX_NAMED_PARTITION gives a partition, in NAMED order.
const namedFilesOf = (partition) => Object.entries(NAMED)
  .filter(([shard]) => LINUX_NAMED_PARTITION[shard] === partition)
  .flatMap(([, group]) => group);

// Independent of the helper: the partition whose share of the hash range holds the first 32 bits of the name's SHA-256.
function hashPartition(name) {
  const total = Object.values(LINUX_SPREAD).reduce((sum, weight) => sum + weight, 0);
  const point = parseInt(crypto.createHash('sha256').update(name).digest('hex').slice(0, 8), 16) / 2 ** 32;
  let upTo = 0;
  return Object.entries(LINUX_SPREAD).find(([, weight]) => { upTo += weight; return point < upTo / total; })[0];
}
const isUnnamedTest = (name) => /^[^/]+\.test\.js$/.test(name) && !PRE_RUN.includes(name) && !NAMED_FILES.includes(name);

// Independent of the helper: every .js/.mjs/.cjs under test/, recursively, as
// node --test auto-discovery sees it (no symlinks, no node_modules).
function realInventory() {
  const found = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) found.push(relative);
    }
  };
  walk(TEST_DIR, '');
  return found.sort();
}

function tempDirWith(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-partitions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), '');
  }
  return dir;
}

function cliEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// The stubs are `.js` files under a temporary root: modules because the root's package.json says so, not
// because Node guesses from `import` (that guess needs Node 20.19+ or 22.7+; #408). Where Node can switch
// the guess off, it is off.
function writeEsmStubRoot(root) {
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
}
function noDetectEnv() {
  const env = cliEnv();
  if (process.allowedNodeEnvironmentFlags.has('--no-experimental-detect-module')) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --no-experimental-detect-module`.trim();
  }
  return env;
}

// Records spawn calls and emits one scripted child outcome per call.
function fakeSpawn(outcome = {}) {
  const calls = [];
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => {
      if (outcome.error) child.emit('error', outcome.error);
      else child.emit('exit', outcome.code ?? null, outcome.signal ?? null);
    });
    return child;
  };
  return { calls, spawnFn };
}

function quietStderr() {
  const chunks = [];
  return { chunks, write: (text) => chunks.push(text) };
}

test('linux partitions cover the full recursive inventory exactly once with PRE_RUN outside them', () => {
  const files = realInventory();
  const parts = LINUX_PARTITION_NAMES.map((name) => linuxPartition(files, name));
  const all = parts.flat();
  assert.equal(new Set(all).size, all.length, 'duplicate across partitions');
  assert.deepEqual([...all, ...PRE_RUN].sort(), files);
  assert.equal(PRE_RUN.some((name) => all.includes(name)), false);
  for (const [index, part] of parts.entries()) assert.ok(part.length > 0, LINUX_PARTITION_NAMES[index]);
  assert.deepEqual(testInventory(TEST_DIR), files);
});

test('the inventory keeps helper, browser and fixture modules that auto-discovery executed', () => {
  const files = realInventory();
  const rest = linuxPartition(files, 'rest');
  const nonTop = files.filter((name) => name.includes('/'));
  assert.ok(nonTop.length > 0, 'expected nested modules under test/');
  assert.ok(nonTop.some((name) => name.startsWith('browser/')), 'browser modules present');
  assert.ok(nonTop.some((name) => name.startsWith('helpers/')), 'helper modules present');
  for (const name of nonTop) assert.ok(rest.includes(name), name);
  const topNonTests = files.filter((name) => !name.includes('/') && !name.endsWith('.test.js'));
  for (const name of topNonTests) assert.ok(rest.includes(name), name);
});

test('a partition is its NAMED groups in order, then its hashed test files, and rest also has every other module', () => {
  const files = realInventory();
  const unnamed = files.filter(isUnnamedTest);
  const others = files.filter((name) => !/^[^/]+\.test\.js$/.test(name));
  for (const partition of LINUX_PARTITION_NAMES) {
    const unnamedHere = [...unnamed.filter((name) => hashPartition(name) === partition), ...(partition === 'rest' ? others : [])].sort();
    // The order is the helper's, whatever order the inventory came in.
    for (const inventory of [files, [...files].reverse()]) assert.deepEqual(linuxPartition(inventory, partition), [...namedFilesOf(partition), ...unnamedHere], partition);
  }
  // The files Linux hashes are exactly the ones Windows hashes.
  assert.deepEqual(unnamedFiles(files.filter((name) => !name.includes('/'))), unnamed);
});

test('the hash assignments stay fixed', () => {
  // future-area-55696 is on the mixed-b side of the last boundary by its first 16 bits and on the rest side by its first 32;
  // hash-width-4267729 is in loops by its first 24 bits and in mixed by its first 32.
  assert.deepEqual(['archive.test.js', 'cards.test.js', 'lab-kernel.test.js', 'policy-v2.test.js', 'future-area-55696.test.js', 'hash-width-4267729.test.js'].map((name) => [name, spreadPartition(name)]), [
    ['archive.test.js', 'rest'], ['cards.test.js', 'mixed-b'], ['lab-kernel.test.js', 'mixed-b'], ['policy-v2.test.js', 'mixed-b'], ['future-area-55696.test.js', 'rest'],
    ['hash-width-4267729.test.js', 'mixed'],
  ]);
});

// #550: every unnamed file used to run in rest, so each new one grew that partition until it was cancelled at the cap.
test('unnamed test files spread over every partition by a stable hash, so a new file neither piles onto one nor moves another', () => {
  const files = realInventory();
  assert.deepEqual(Object.keys(LINUX_SPREAD), LINUX_PARTITION_NAMES);
  for (const [partition, weight] of Object.entries(LINUX_SPREAD)) assert.ok(Number.isInteger(weight) && weight > 0, partition);
  const unnamed = files.filter(isUnnamedTest);
  for (const partition of LINUX_PARTITION_NAMES) assert.ok(unnamed.some((name) => linuxPartition(files, partition).includes(name)), `${partition} has an unnamed file`);
  // 400 files nobody pinned, as future ones will be: each partition gets its weight's share of them, within 8 points.
  const added = Array.from({ length: 400 }, (_, index) => `future-area-${index}.test.js`);
  // Any basename is hashed, whatever it is spelled with.
  added.push('a_b.test.js', 'Upper.Case.test.js', 'with space.test.js');
  const grown = [...files, ...added].sort();
  for (const name of added) assert.ok(linuxPartition(grown, hashPartition(name)).includes(name), name);
  assert.deepEqual([...LINUX_PARTITION_NAMES.flatMap((name) => linuxPartition(grown, name)), ...PRE_RUN].sort(), grown, 'every new file runs exactly once');
  const total = Object.values(LINUX_SPREAD).reduce((sum, weight) => sum + weight, 0);
  for (const partition of LINUX_PARTITION_NAMES) {
    const before = linuxPartition(files, partition);
    const after = linuxPartition(grown, partition);
    assert.deepEqual(after.filter((name) => !added.includes(name)), before, `${partition}: an existing file moved`);
    const share = (after.length - before.length) / added.length;
    assert.ok(Math.abs(share - LINUX_SPREAD[partition] / total) < 0.08, `${partition} got ${(100 * share).toFixed(1)}% of the new files`);
  }
});

test('future helper, fixture, browser and nested modules are assigned to rest', () => {
  const added = ['newdir/deep/thing.test.js', 'helpers/new-helper.mjs', 'fixtures/new-fixture.cjs', 'helpers/study-service.test.js', 'new-top-level.mjs', 'helper.js'];
  const files = [...realInventory(), ...added].sort();
  for (const name of added) {
    assert.deepEqual(LINUX_PARTITION_NAMES.filter((partition) => linuxPartition(files, partition).includes(name)), ['rest'], name);
  }
  assert.deepEqual([...LINUX_PARTITION_NAMES.flatMap((name) => linuxPartition(files, name)), ...PRE_RUN].sort(), files);
});

test('testInventory walks recursively, skips symlinks and node_modules, and keeps only js/mjs/cjs', (t) => {
  const dir = tempDirWith(t, [
    'a.test.js', 'helper.mjs', 'legacy.cjs', 'notes.md', 'data.json',
    'nested/b.test.js', 'nested/deeper/c.mjs', 'node_modules/pkg/index.js',
  ]);
  const outside = tempDirWith(t, ['linked.js']);
  try {
    fs.symlinkSync(outside, path.join(dir, 'linkdir'), 'dir');
    fs.symlinkSync(path.join(outside, 'linked.js'), path.join(dir, 'link.js'));
  } catch {
    // Symlinks unavailable on this platform; the remaining assertions still apply.
  }
  assert.deepEqual(testInventory(dir), [
    'a.test.js', 'helper.mjs', 'legacy.cjs', 'nested/b.test.js', 'nested/deeper/c.mjs',
  ]);
});

test('partition rejects unknown names and a named file missing from the inventory', () => {
  const files = realInventory();
  assert.throws(() => linuxPartition(files, 'shard'), /unknown linux partition/);
  assert.throws(() => linuxPartition(files, undefined), /unknown linux partition/);
  const withoutLoopB = files.filter((name) => name !== NAMED['loop-b'][0]);
  assert.throws(() => linuxPartition(withoutLoopB, 'mixed'), /named test file missing: game-loop-multiplayer\.test\.js/);
  assert.doesNotThrow(() => linuxPartition(withoutLoopB, 'services'));
  assert.doesNotThrow(() => linuxPartition(withoutLoopB, 'loops'));
  const withoutStudy = files.filter((name) => name !== NAMED['study-a'][0]);
  assert.throws(() => linuxPartition(withoutStudy, 'rest'), /named test file missing: app-command-store\.test\.js/);
  assert.doesNotThrow(() => linuxPartition(withoutStudy, 'loops'));
  assert.doesNotThrow(() => linuxPartition(withoutStudy, 'mixed'));
});

test('every NAMED shard has one partition and each partition gets a shard', () => {
  // The layout of #550 written out on its own: a mapping edited in the helper alone must not slip through the checks below,
  // which derive their expectations from it (a Linux partition at 36.8 min was one edit away). The weights are part of it.
  assert.deepEqual(LINUX_NAMED_PARTITION, {
    'study-a': 'rest', 'study-b': 'mixed', 'learning-a': 'mixed', 'learning-b': 'services',
    loop: 'mixed-b', 'loop-b': 'mixed', 'loop-c': 'services', recovery: 'services', 'study-c': 'loops',
  });
  assert.deepEqual(Object.entries(LINUX_SPREAD), [['services', 2], ['loops', 5], ['mixed', 4], ['mixed-b', 6], ['rest', 5]]);
  // The test.yml header states the same weights.
  const header = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
  assert.ok(header.includes(`${Object.keys(LINUX_SPREAD).join(':')} = ${Object.values(LINUX_SPREAD).join(':')};`), 'the header has other weights');
  // And the number of jobs a run has: every leg of every job of the workflow.
  const wf = readWorkflow(ROOT);
  const jobs = Object.keys(wf.jobs).reduce((sum, id) => sum + (wf.jobs[id].strategy ? expectedLegNames(header, id).length : 1), 0);
  assert.ok(header.includes(` ${jobs} jobs\n`), `the header does not say a run has ${jobs} jobs`);
  assert.deepEqual(Object.keys(LINUX_NAMED_PARTITION).sort(), Object.keys(NAMED).sort());
  for (const [shard, partition] of Object.entries(LINUX_NAMED_PARTITION)) {
    assert.ok(LINUX_PARTITION_NAMES.includes(partition), `${shard} -> ${partition}`);
  }
  for (const partition of LINUX_PARTITION_NAMES) {
    assert.ok(Object.values(LINUX_NAMED_PARTITION).includes(partition), partition);
  }
});

// Runs fn with NAMED temporarily changed by edit, restoring every group afterwards.
function withNamed(edit, fn) {
  const saved = Object.fromEntries(Object.entries(NAMED).map(([shard, group]) => [shard, [...group]]));
  try {
    edit(NAMED);
    return fn();
  } finally {
    for (const shard of Object.keys(NAMED)) if (!(shard in saved)) delete NAMED[shard];
    for (const [shard, group] of Object.entries(saved)) NAMED[shard] = group;
  }
}

test('a file pinned in a NAMED shard runs in the partition of that shard and nowhere else', () => {
  const files = [...realInventory(), 'pinned-study.test.js', 'pinned-recovery.test.js'].sort();
  withNamed((named) => {
    named['study-a'].push('pinned-study.test.js');
    named.recovery.push('pinned-recovery.test.js');
  }, () => {
    const runs = (name) => LINUX_PARTITION_NAMES.filter((partition) => linuxPartition(files, partition).includes(name));
    assert.deepEqual(runs('pinned-study.test.js'), ['rest']);
    assert.deepEqual(runs('pinned-recovery.test.js'), ['services']);
  });
  assert.equal(NAMED['study-a'].includes('pinned-study.test.js'), false);
  assert.equal(NAMED.recovery.includes('pinned-recovery.test.js'), false);
});

test('a NAMED shard with no named partition fails every partition instead of dropping its files', () => {
  const files = [...realInventory(), 'orphan.test.js'].sort();
  withNamed((named) => { named['new-shard'] = ['orphan.test.js']; }, () => {
    for (const name of LINUX_PARTITION_NAMES) {
      assert.throws(() => linuxPartition(files, name), /NAMED shard has no linux partition: new-shard/, name);
    }
  });
  assert.equal(Object.hasOwn(NAMED, 'new-shard'), false);
  for (const name of LINUX_PARTITION_NAMES) assert.doesNotThrow(() => linuxPartition(realInventory(), name));
});

test('a NAMED shard mapped to a name that is no partition fails every partition instead of dropping its files', () => {
  const saved = LINUX_NAMED_PARTITION.recovery;
  LINUX_NAMED_PARTITION.recovery = 'servcies';
  try {
    for (const name of LINUX_PARTITION_NAMES) assert.throws(() => linuxPartition(realInventory(), name), /NAMED shard has no linux partition: recovery/, name);
  } finally {
    LINUX_NAMED_PARTITION.recovery = saved;
  }
  for (const name of LINUX_PARTITION_NAMES) assert.doesNotThrow(() => linuxPartition(realInventory(), name));
});

test('a share of the hash range that names no partition fails every partition instead of dropping its files', () => {
  LINUX_SPREAD.gone = 1;
  try {
    for (const name of LINUX_PARTITION_NAMES) assert.throws(() => linuxPartition(realInventory(), name), /LINUX_SPREAD names no linux partition: gone/, name);
  } finally {
    delete LINUX_SPREAD.gone;
  }
  for (const name of LINUX_PARTITION_NAMES) assert.doesNotThrow(() => linuxPartition(realInventory(), name));
});

test('an empty partition throws instead of letting node --test run its default glob', (t) => {
  const testDir = tempDirWith(t, [GATE]);
  // With every NAMED group empty and no unnamed file, no partition has anything to run.
  withNamed((named) => { for (const shard of Object.keys(named)) named[shard] = []; }, () => {
    for (const name of LINUX_PARTITION_NAMES) {
      assert.throws(() => linuxFiles(testDir, name), new RegExp(`linux partition is empty: ${name}$`));
      assert.throws(() => linuxRunArgv(name, { testDir }), new RegExp(`linux partition is empty: ${name}$`));
    }
  });
});

test('rest argv lists nested modules as absolute paths without the gate', () => {
  const argv = linuxRunArgv('rest', { testDir: TEST_DIR, execPath: '/usr/bin/node' });
  const files = argv.slice(4);
  assert.deepEqual(files, linuxPartition(realInventory(), 'rest').map((name) => path.join(TEST_DIR, ...name.split('/'))));
  assert.ok(files.every((file) => fs.statSync(file).isFile()));
  assert.ok(files.some((file) => file.includes(`${path.sep}browser${path.sep}`)));
  assert.equal(files.some((file) => file.endsWith(GATE)), false);
});

test('linux run argv gives an explicit file list with concurrency 1 and the 15-minute file timeout', () => {
  const argv = linuxRunArgv('services', { testDir: TEST_DIR, execPath: '/usr/bin/node' });
  assert.equal(argv[0], '/usr/bin/node');
  assert.deepEqual(argv.slice(1, 4), ['--test', '--test-concurrency=1', `--test-timeout=${LINUX_FILE_TIMEOUT_MS}`]);
  assert.deepEqual(argv.slice(4), linuxPartition(realInventory(), 'services').map((name) => path.join(TEST_DIR, name)));
  assert.equal(argv.some((arg) => arg.endsWith(GATE)), false);
  assert.equal(LINUX_FILE_TIMEOUT_MS, 900_000);
});

test('linux per-file timeout matches the existing test:ci budget', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['test:ci'].includes(`--test-timeout=${LINUX_FILE_TIMEOUT_MS}`));
});

test('linux partition names are exactly services, loops, mixed, mixed-b and rest', () => {
  assert.deepEqual(LINUX_PARTITION_NAMES, ['services', 'loops', 'mixed', 'mixed-b', 'rest']);
});

test('main spawns the partition once with inherited stdio, the repo cwd, and no shell', async () => {
  const { calls, spawnFn } = fakeSpawn({ code: 0 });
  const code = await main(['run', 'services'], { cwd: ROOT, root: ROOT, spawnFn, stderr: quietStderr() });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.command, process.execPath);
  assert.deepEqual(call.args, linuxRunArgv('services', { testDir: TEST_DIR }).slice(1));
  assert.deepEqual(call.options, { stdio: 'inherit', cwd: ROOT });
  assert.equal('shell' in call.options, false);
});

test('main propagates a nonzero exit code, a signal as failure, and a spawn error as failure', async () => {
  const nonzero = await main(['run', 'rest'], {
    cwd: ROOT, root: ROOT, spawnFn: fakeSpawn({ code: 7 }).spawnFn, stderr: quietStderr(),
  });
  assert.equal(nonzero, 7);
  const signalled = await main(['run', 'rest'], {
    cwd: ROOT, root: ROOT, spawnFn: fakeSpawn({ code: null, signal: 'SIGKILL' }).spawnFn, stderr: quietStderr(),
  });
  assert.equal(signalled, 1);
  const stderr = quietStderr();
  const errored = await main(['run', 'rest'], {
    cwd: ROOT, root: ROOT, spawnFn: fakeSpawn({ error: new Error('spawn ENOENT') }).spawnFn, stderr,
  });
  assert.equal(errored, 1);
  assert.match(stderr.chunks.join(''), /spawn ENOENT/);
});

// Runs `run <name>` against a scripted child that takes `elapsed` minutes: half of them pass while it is
// started and half before it ends, and reading the clock does not move it.
async function runWithClock({ name = 'services', elapsed, env = { GITHUB_ACTIONS: 'true' }, outcome = { code: 0 }, late = null }) {
  const writes = [];
  const child = new EventEmitter();
  let clock = 1000;
  const spawnFn = () => {
    clock += elapsed * 30_000;
    setImmediate(() => {
      clock += elapsed * 30_000;
      if (outcome.error) child.emit('error', outcome.error);
      else child.emit('exit', outcome.code ?? null, outcome.signal ?? null);
      if (late === 'exit') child.emit('exit', 0, null);
      if (late === 'error') child.emit('error', new Error('late error'));
    });
    return child;
  };
  const sink = { write: (text) => writes.push(text) };
  const code = await main(['run', name], { cwd: ROOT, root: ROOT, spawnFn, env, now: () => clock, stdout: sink, stderr: sink });
  return { code, output: writes.join('') };
}

test('a partition over 35 minutes writes one warning on Actions when it ends, and keeps the outcome of its run', async () => {
  assert.equal(SHARD_WARN_MINUTES, 35);
  for (const name of LINUX_PARTITION_NAMES) {
    for (const exit of [0, 7]) {
      const over = await runWithClock({ name, elapsed: 36, outcome: { code: exit } });
      assert.equal(over.code, exit);
      assert.match(over.output, new RegExp(`^::warning title=Linux partition test time::${name} ran its tests for 36\\.0 min \\(over 35\\);[^\\n]*\\n$`));
    }
  }
  for (const elapsed of [34, 35]) assert.deepEqual(await runWithClock({ elapsed, outcome: { code: 3 } }), { code: 3, output: '' });
  // Over the line by a millisecond is over: the minutes are compared as measured, not rounded.
  for (const [elapsed, shown] of [[35 + 1 / 60_000, '35.0'], [35.01, '35.0'], [35.26, '35.3']]) {
    assert.ok((await runWithClock({ elapsed })).output.startsWith(`::warning title=Linux partition test time::services ran its tests for ${shown} min (over 35);`), String(elapsed));
  }
  for (const env of [{}, { GITHUB_ACTIONS: 'false' }]) assert.equal((await runWithClock({ elapsed: 36, env })).output, '');
  const signal = await runWithClock({ elapsed: 36, outcome: { signal: 'SIGTERM' } });
  assert.equal(signal.code, 1);
  assert.match(signal.output, /^::warning /);
  const error = await runWithClock({ elapsed: 36, outcome: { error: new Error('spawn ENOENT') }, late: 'exit' });
  assert.deepEqual(error, { code: 1, output: 'spawn ENOENT\n' });
  const exitThenError = await runWithClock({ elapsed: 36, late: 'error' });
  assert.equal(exitThenError.code, 0);
  assert.doesNotMatch(exitThenError.output, /late error/);
});

test('main rejects bad commands, names, and extra args before spawning', async () => {
  const bad = [
    [],
    ['list', 'rest'],
    ['run'],
    ['run', 'shard'],
    ['run', 'services', '--test-timeout=1'],
    ['run', 'rest', 'extra.test.js'],
  ];
  for (const argv of bad) {
    const { calls, spawnFn } = fakeSpawn({ code: 0 });
    const stderr = quietStderr();
    const code = await main(argv, { cwd: ROOT, root: ROOT, spawnFn, stderr });
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(calls.length, 0, JSON.stringify(argv));
    assert.match(stderr.chunks.join(''), /usage: ci-linux-partitions/);
  }
});

test('main refuses to run from a cwd other than the repo root', async () => {
  const { calls, spawnFn } = fakeSpawn({ code: 0 });
  const stderr = quietStderr();
  const code = await main(['run', 'rest'], { cwd: os.tmpdir(), root: ROOT, spawnFn, stderr });
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  assert.match(stderr.chunks.join(''), /must run from repo root/);
});

test('importing the helper runs nothing', () => {
  const url = pathToFileURL(HELPER).href;
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], {
    cwd: ROOT, encoding: 'utf8', env: cliEnv(),
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
});

// The process exit status is the partition run's, so a failing partition fails the workflow step.
test('the CLI exits with the status of the partition it ran', (t) => {
  for (const [label, body, ok] of [
    ['passing', "import test from 'node:test';\ntest('passes', () => {});\n", true],
    ['failing', "import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n", false],
  ]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-linux-cli-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const helpers = path.join(root, 'test', 'helpers');
    fs.mkdirSync(helpers, { recursive: true });
    writeEsmStubRoot(root);
    fs.copyFileSync(HELPER, path.join(helpers, 'ci-linux-partitions.mjs'));
    fs.copyFileSync(path.join(path.dirname(HELPER), 'ci-shards.mjs'), path.join(helpers, 'ci-shards.mjs'));
    // A file the hash sends to rest, which runs alongside the two helper modules (they define no tests).
    // The NAMED files of rest have to exist; they are empty here.
    for (const name of namedFilesOf('rest')) fs.writeFileSync(path.join(root, 'test', name), '');
    const stub = Array.from({ length: 1000 }, (_, index) => `cli-status-${index}.test.js`).find((name) => spreadPartition(name) === 'rest');
    fs.writeFileSync(path.join(root, 'test', stub), body);
    const run = spawnSync(process.execPath, [path.join(helpers, 'ci-linux-partitions.mjs'), 'run', 'rest'], { cwd: root, encoding: 'utf8', env: noDetectEnv() });
    if (ok) assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    else assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
  }
});

// The real command with its own environment, clock and stdout. In the command's process only, a preload moves Date.now on by 35
// minutes and a millisecond between its two readings and holds the warning's write back, as a full log pipe does: the command must not end before
// its output is out, whether its tests passed or failed.
test('the CLI warns on Actions by its own clock and does not end before the log has taken the warning', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-linux-warn-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helpers = path.join(root, 'test', 'helpers');
  fs.mkdirSync(helpers, { recursive: true });
  writeEsmStubRoot(root);
  for (const file of ['ci-linux-partitions.mjs', 'ci-shards.mjs']) fs.copyFileSync(path.join(path.dirname(HELPER), file), path.join(helpers, file));
  const stubs = namedFilesOf('rest').map((name) => path.join(root, 'test', name));
  const preload = path.join(root, 'preload.mjs');
  fs.writeFileSync(preload, `if (process.argv[1]?.endsWith('ci-linux-partitions.mjs') && process.argv[2] === 'run') {
  let readings = 0;
  Date.now = () => (35 * 60_000 + 1) * readings++;
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (text, ...rest) => (String(text).startsWith('::warning') ? (setTimeout(() => write(text, ...rest), 300), false) : write(text, ...rest));
}
`);
  const run = (actions) => {
    const env = { ...noDetectEnv(), GITHUB_ACTIONS: actions };
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim();
    return spawnSync(process.execPath, [path.join(helpers, 'ci-linux-partitions.mjs'), 'run', 'rest'], { cwd: root, encoding: 'utf8', env });
  };
  for (const [body, status] of [['', 0], ["import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n", 1]]) {
    for (const stub of stubs) fs.writeFileSync(stub, body);
    const warned = run('true');
    assert.equal(warned.status, status, warned.stdout + warned.stderr);
    assert.equal(warned.stdout.match(/^::warning title=Linux partition test time::rest ran its tests for 35\.0 min \(over 35\);/gm)?.length, 1, warned.stdout);
    const quiet = run('false');
    assert.equal(quiet.status, status, quiet.stdout + quiet.stderr);
    assert.doesNotMatch(quiet.stdout, /::warning/);
  }
});

test('the CLI rejects bad input and a foreign cwd without running any test', () => {
  const badName = spawnSync(process.execPath, [HELPER, 'run', 'shard'], { cwd: ROOT, encoding: 'utf8', env: cliEnv() });
  assert.equal(badName.status, 2);
  const outside = spawnSync(process.execPath, [HELPER, 'run', 'rest'], { cwd: os.tmpdir(), encoding: 'utf8', env: cliEnv() });
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /must run from repo root/);
});

test('linux workflow job has the five partitions, unchanged Node versions, and the 40 minute cap', () => {
  const wf = readWorkflow(ROOT);
  checkLegMatrices(wf);
  const job = wf.jobs.test;
  assert.equal(job['timeout-minutes'], '40');
  assert.deepEqual(job.strategy.matrix.partition, LINUX_PARTITION_NAMES);
  assert.equal(Object.hasOwn(job.strategy.matrix, 'shard'), false);
  assert.deepEqual(job.strategy.matrix['node-version'], ['20.x', '22.x']);
});

test('linux workflow runs the platform gate before the partition run', () => {
  const wf = readWorkflow(ROOT);
  // Whole `run:` commands, so a suffix such as `|| true` cannot hide a failing partition.
  checkLinuxPartitionRun(wf);
  checkLegSteps(wf);
  const commands = wf.jobs.test.steps.map((step) => step.run).filter(Boolean);
  const gate = commands.indexOf(`node --test --test-concurrency=1 test/${GATE}`);
  const run = commands.indexOf('node test/helpers/ci-linux-partitions.mjs run ${{ matrix.partition }}');
  assert.ok(gate >= 0 && run > gate, 'gate must precede partition run');
  assert.equal(commands.filter((command) => command.includes('ci-linux-partitions.mjs')).length, 1);
});

test('main gives each Linux partition its own modules, and the partitions together run every module once', async () => {
  const inventory = realInventory();
  const ran = [];
  for (const name of LINUX_PARTITION_NAMES) {
    const { calls, spawnFn } = fakeSpawn({ code: 0 });
    assert.equal(await main(['run', name], { cwd: ROOT, root: ROOT, spawnFn, stderr: quietStderr() }), 0, name);
    assert.equal(calls.length, 1, name);
    const { args } = calls[0];
    assert.deepEqual(args.slice(0, 3), ['--test', '--test-concurrency=1', `--test-timeout=${15 * 60_000}`], name);
    const files = args.slice(3).map((file) => path.relative(TEST_DIR, file).split(path.sep).join('/'));
    assert.deepEqual(files, linuxPartition(inventory, name), name);
    ran.push(...files);
  }
  assert.equal(new Set(ran).size, ran.length, 'a module ran in two partitions');
  assert.deepEqual([...ran, ...PRE_RUN].sort(), inventory);
});

test('Linux aggregate preserves both required check names and passes only through the aggregate script', () => {
  const wf = readWorkflow(ROOT);
  checkLegMatrices(wf);
  checkAggregates(wf);
  const suite = wf.jobs['linux-suite'];
  // The node-version axis renders exactly the two required check names.
  assert.deepEqual(suite.strategy.matrix['node-version'], ['20.x', '22.x']);
  assert.deepEqual(suite.strategy.matrix['node-version'].map((version) => suite.name.replaceAll('${{ matrix.node-version }}', version)),
    ['Node 20.x (ubuntu-latest)', 'Node 22.x (ubuntu-latest)']);
  assert.equal(suite.needs, 'test');
  assert.equal(suite.if, 'always()');
  // The command the workflow runs, with the two inputs it judges by: the needs result and the token.
  assert.equal(suite.steps.at(-1).run, 'node test/helpers/ci-aggregate.mjs test');
  assert.deepEqual(suite.steps.at(-1).env, { NEEDS_RESULT: '${{ needs.test.result }}', GITHUB_TOKEN: '${{ github.token }}' });
});

// The required checks `Node 20.x (ubuntu-latest)` and `Node 22.x (ubuntu-latest)` are green only when every partition of both Node
// versions is: a partition the aggregate did not wait for (mixed-b is the newest, #550) could fail behind a green check.
test('the Linux required checks fail when any one partition did not succeed or never ran', async () => {
  const workflowText = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
  const expected = ['20.x', '22.x'].flatMap((version) => ['services', 'loops', 'mixed', 'mixed-b', 'rest'].map((name) => `Node ${version} (ubuntu-latest, ${name})`));
  assert.deepEqual(expectedLegNames(workflowText, 'test'), expected);
  const judge = async (jobs) => {
    const sink = { text: '', write(text) { this.text += text; } };
    const code = await aggregate(['test'], {
      env: { NEEDS_RESULT: 'success', GITHUB_TOKEN: 'token', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1' },
      root: ROOT, stdout: sink, stderr: sink, sleep: async () => {},
      fetchFn: async () => ({ status: 200, headers: new Headers(), json: async () => ({ total_count: jobs.length, jobs }) }),
    });
    return { code, text: sink.text };
  };
  const green = expected.map((name, index) => ({ id: index + 1, name, run_id: 9, run_attempt: 1, status: 'completed', conclusion: 'success' }));
  const passed = await judge(green);
  assert.equal(passed.code, 0, passed.text);
  for (const [index, name] of expected.entries()) {
    for (const over of [...['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', null].map((conclusion) => ({ conclusion })),
      { status: 'in_progress', conclusion: null }, { status: 'queued', conclusion: null }]) {
      const run = await judge(green.map((job, at) => (at === index ? { ...job, ...over } : job)));
      assert.equal(run.code, 1, `${name} ${JSON.stringify(over)}`);
      assert.ok(run.text.includes(`FAIL ${name} |`), `${name} ${JSON.stringify(over)}: ${run.text}`);
      assert.equal(run.text.match(/^ok {3}Node /gm).length, expected.length - 1, `${name} ${JSON.stringify(over)}: the other legs stay ok`);
    }
    const absent = await judge(green.filter((_, at) => at !== index));
    assert.equal(absent.code, 1, `${name} absent`);
    assert.ok(absent.text.includes(`FAIL ${name} |`), `${name} absent: ${absent.text}`);
  }
});
