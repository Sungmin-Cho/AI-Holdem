import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GATE, PRE_RUN, NAMED, unnamedFiles, repoRootFrom } from './helpers/ci-shards.mjs';
import { readWorkflow, checkLegMatrices, checkLegSteps, checkLinuxPartitionRun, checkAggregates } from './helpers/workflow-contract.mjs';
import {
  LINUX_FILE_TIMEOUT_MS, LINUX_NAMED_PARTITION, LINUX_PARTITION_NAMES, linuxFiles, linuxPartition, linuxRunArgv, main, testInventory,
} from './helpers/ci-linux-partitions.mjs';

const ROOT = repoRootFrom();
const TEST_DIR = path.join(ROOT, 'test');
const HELPER = fileURLToPath(new URL('./helpers/ci-linux-partitions.mjs', import.meta.url));
const NAMED_FILES = Object.values(NAMED).flat();
// The NAMED files of the shards LINUX_NAMED_PARTITION gives a partition, in NAMED order.
const namedFilesOf = (partition) => Object.entries(NAMED)
  .filter(([shard]) => LINUX_NAMED_PARTITION[shard] === partition)
  .flatMap(([, group]) => group);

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

test('services, loops and mixed are the NAMED groups LINUX_NAMED_PARTITION gives them, in order, and rest is everything else except PRE_RUN', () => {
  const files = realInventory();
  assert.deepEqual(linuxPartition(files, 'services'), namedFilesOf('services'));
  assert.deepEqual(linuxPartition(files, 'loops'), namedFilesOf('loops'));
  assert.deepEqual(linuxPartition(files, 'mixed'), namedFilesOf('mixed'));
  assert.deepEqual([...linuxPartition(files, 'services'), ...linuxPartition(files, 'loops'), ...linuxPartition(files, 'mixed')].sort(), [...NAMED_FILES].sort());
  const expectedRest = files.filter((name) => !PRE_RUN.includes(name) && !NAMED_FILES.includes(name));
  assert.deepEqual(linuxPartition(files, 'rest'), expectedRest);
  // The files Windows spreads over its shards are exactly Linux rest's top-level *.test.js.
  assert.deepEqual(unnamedFiles(files.filter((name) => !name.includes('/'))),
    linuxPartition(files, 'rest').filter((name) => !name.includes('/') && name.endsWith('.test.js')));
  for (const name of NAMED_FILES) assert.equal(linuxPartition(files, 'rest').includes(name), false, name);
});

test('future, unknown and nested modules are assigned to rest', () => {
  const files = [
    ...realInventory(), 'future-area.test.js', 'zz-unknown-new.test.js', 'newdir/deep/thing.test.js',
    'helpers/new-helper.mjs', 'fixtures/new-fixture.cjs', 'helpers/study-service.test.js',
  ].sort();
  const named = [...linuxPartition(files, 'services'), ...linuxPartition(files, 'loops'), ...linuxPartition(files, 'mixed')];
  const rest = linuxPartition(files, 'rest');
  for (const name of ['future-area.test.js', 'zz-unknown-new.test.js', 'newdir/deep/thing.test.js',
    'helpers/new-helper.mjs', 'fixtures/new-fixture.cjs', 'helpers/study-service.test.js']) {
    assert.ok(rest.includes(name), name);
    assert.equal(named.includes(name), false, name);
  }
  assert.deepEqual([...named].sort(), [...NAMED_FILES].sort());
  assert.deepEqual([...named, ...rest, ...PRE_RUN].sort(), files);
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
  assert.throws(() => linuxPartition(withoutStudy, 'services'), /named test file missing: app-command-store\.test\.js/);
  assert.doesNotThrow(() => linuxPartition(withoutStudy, 'loops'));
  assert.doesNotThrow(() => linuxPartition(withoutStudy, 'mixed'));
});

test('every NAMED shard has one named partition and each named partition gets a shard', () => {
  // The layout of #514 written out on its own: a mapping edited in the helper alone must not slip through the checks below,
  // which derive their expectations from it (a Linux partition at 36.8 min was one edit away).
  assert.deepEqual(LINUX_NAMED_PARTITION, {
    'study-a': 'services', 'study-b': 'mixed', 'learning-a': 'mixed', 'learning-b': 'services',
    loop: 'loops', 'loop-b': 'mixed', 'loop-c': 'services', recovery: 'mixed', 'study-c': 'loops',
  });
  assert.deepEqual(Object.keys(LINUX_NAMED_PARTITION).sort(), Object.keys(NAMED).sort());
  for (const [shard, partition] of Object.entries(LINUX_NAMED_PARTITION)) {
    assert.ok(['services', 'loops', 'mixed'].includes(partition), `${shard} -> ${partition}`);
  }
  for (const partition of ['services', 'loops', 'mixed']) {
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
    assert.equal(linuxPartition(files, 'services').includes('pinned-study.test.js'), true);
    assert.equal(linuxPartition(files, 'loops').includes('pinned-study.test.js'), false);
    assert.equal(linuxPartition(files, 'rest').includes('pinned-study.test.js'), false);
    assert.equal(linuxPartition(files, 'mixed').includes('pinned-recovery.test.js'), true);
    assert.equal(linuxPartition(files, 'services').includes('pinned-recovery.test.js'), false);
    assert.equal(linuxPartition(files, 'loops').includes('pinned-recovery.test.js'), false);
    assert.equal(linuxPartition(files, 'rest').includes('pinned-recovery.test.js'), false);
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

test('an empty partition throws instead of letting node --test run its default glob', (t) => {
  const testDir = tempDirWith(t, [...NAMED_FILES, GATE]);
  assert.throws(() => linuxFiles(testDir, 'rest'), /linux partition is empty: rest/);
  assert.throws(() => linuxRunArgv('rest', { testDir }), /linux partition is empty: rest/);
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
  assert.deepEqual(argv.slice(4), namedFilesOf('services').map((name) => path.join(TEST_DIR, name)));
  assert.equal(argv.some((arg) => arg.endsWith(GATE)), false);
  assert.equal(LINUX_FILE_TIMEOUT_MS, 900_000);
});

test('linux per-file timeout matches the existing test:ci budget', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['test:ci'].includes(`--test-timeout=${LINUX_FILE_TIMEOUT_MS}`));
});

test('linux partition names are exactly services, loops, mixed and rest', () => {
  assert.deepEqual(LINUX_PARTITION_NAMES, ['services', 'loops', 'mixed', 'rest']);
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
    // An unnamed file runs in rest, alongside the two helper modules (which define no tests).
    fs.writeFileSync(path.join(root, 'test', 'cli-status.test.js'), body);
    const run = spawnSync(process.execPath, [path.join(helpers, 'ci-linux-partitions.mjs'), 'run', 'rest'], { cwd: root, encoding: 'utf8', env: noDetectEnv() });
    if (ok) assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    else assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
  }
});

test('the CLI rejects bad input and a foreign cwd without running any test', () => {
  const badName = spawnSync(process.execPath, [HELPER, 'run', 'shard'], { cwd: ROOT, encoding: 'utf8', env: cliEnv() });
  assert.equal(badName.status, 2);
  const outside = spawnSync(process.execPath, [HELPER, 'run', 'rest'], { cwd: os.tmpdir(), encoding: 'utf8', env: cliEnv() });
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /must run from repo root/);
});

test('linux workflow job has the three partitions, unchanged Node versions, and the 40 minute cap', () => {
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
