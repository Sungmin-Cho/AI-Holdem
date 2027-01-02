import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  GATE, RELAY_GATE, PRE_RUN, NAMED, SPREAD, SHARD_NAMES, SHARD_WARN_MINUTES, DEFAULT_FILE_TIMEOUT_MS, partition, shardFiles, runArgv, repoRootFrom, unnamedFiles, spreadShard, main,
} from './helpers/ci-shards.mjs';
import { LINUX_PARTITION_NAMES, linuxPartition, testInventory } from './helpers/ci-linux-partitions.mjs';
import {
  readWorkflow, checkLegMatrices, checkNoContinueOnError, checkLegSteps, checkPreRunSteps, checkWindowsNamedFiles, checkSetupNode, checkAggregates, checkNpmAndUi,
} from './helpers/workflow-contract.mjs';

const ROOT = repoRootFrom();
const TEST_DIR = path.join(ROOT, 'test');
const HELPER = fileURLToPath(new URL('./helpers/ci-shards.mjs', import.meta.url));

function cliEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// The stub test files are `.js` files written under a temporary root; they are ES modules because the
// root says so, not because the Node version guesses from `import` (#408: that guess needs Node 20.19+ or 22.7+).
function writeEsmStubRoot(root) {
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
}

// cliEnv, and where Node can switch the guess off, with it off: the stubs must run on their package.json alone.
function noDetectEnv() {
  const env = cliEnv();
  if (process.allowedNodeEnvironmentFlags.has('--no-experimental-detect-module')) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --no-experimental-detect-module`.trim();
  }
  return env;
}

test('partition covers every test file exactly once and keeps PRE_RUN out of shards', () => {
  const files = fs.readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.js')).sort();
  const parts = partition(files);
  const shards = Object.values(parts).flat();
  assert.deepEqual([...shards, ...PRE_RUN].sort(), files);
  const seen = new Set();
  for (const name of shards) {
    assert.equal(seen.has(name), false, name);
    seen.add(name);
  }
  for (const name of PRE_RUN) assert.equal(shards.includes(name), false, name);
});

test('every NAMED shard file exists', () => {
  for (const [shard, list] of Object.entries(NAMED)) {
    for (const name of list) {
      assert.equal(fs.existsSync(path.join(TEST_DIR, name)), true, `${shard}:${name}`);
    }
  }
});

test('list rest stdout matches partition().rest', () => {
  const listed = spawnSync(process.execPath, [HELPER, 'list', 'rest'], {
    cwd: ROOT, encoding: 'utf8', env: cliEnv(),
  });
  assert.equal(listed.status, 0, listed.stderr);
  const files = fs.readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.js')).sort();
  assert.deepEqual(listed.stdout.split('\n').filter(Boolean), partition(files).rest);
});

test('run rejects an unknown shard and a non-root cwd', () => {
  const nope = spawnSync(process.execPath, [HELPER, 'run', 'nope'], {
    cwd: ROOT, encoding: 'utf8', env: cliEnv(),
  });
  assert.equal(nope.status, 2);
  const outside = spawnSync(process.execPath, [HELPER, 'run', 'rest'], {
    cwd: os.tmpdir(), encoding: 'utf8', env: cliEnv(),
  });
  assert.equal(outside.status, 2);
});

test('run argv includes concurrency 1 and the 45-minute file timeout', () => {
  const argv = runArgv('study-a', { testDir: TEST_DIR });
  assert.equal(argv.includes('--test-concurrency=1'), true);
  assert.equal(argv.includes(`--test-timeout=${DEFAULT_FILE_TIMEOUT_MS}`), true);
  assert.equal(DEFAULT_FILE_TIMEOUT_MS, 2_700_000);
});


test('#206 named partitions reserve headroom for Windows recovery', () => {
  assert.deepEqual(new Set(Object.keys(NAMED)), new Set(['study-a', 'study-b', 'study-c', 'learning-a', 'learning-b', 'loop', 'loop-b', 'loop-c', 'recovery']));
  assert.deepEqual(NAMED.loop, ['game-loop.test.js', 'solver-kernel.test.js', 'lab-trainer-log.test.js', 'game-loop-identity-changed.test.js', 'lab-analysis-service.test.js',
    'study-lock-permission.test.js']);
  assert.deepEqual(NAMED['loop-b'], ['game-loop-multiplayer.test.js', 'pace-loop.test.js', 'jev-loop.test.js', 'jev-session.test.js', 'game-loop-body-deadline.test.js', 'policy-v3-gates.test.js',
    'lab-flop-service.test.js', 'lab-flop-child.test.js', 'lab-page.test.js', 'server-security-gates.test.js', 'study-restart.test.js',
    'solver-threeway-reference.test.js', 'library-batch.test.js', 'library-child.test.js', 'library-report-truth.test.js']);
  assert.deepEqual(NAMED['loop-c'], ['participant-api.test.js', 'retained-session-resume.test.js', 'table-display-contract.test.js', 'timed-levels-loop.test.js',
    'preflop-solver-eqr.test.js', 'preflop-solver-lowrank.test.js', 'preflop-solver-model.test.js', 'preflop-solver-oracle.test.js',
    'preflop-solver-p2.test.js', 'preflop-solver-real.test.js', 'preflop-solver-runner.test.js', 'preflop-solver-settle.test.js', 'preflop-solver-solve.test.js',
    'preflop-solver-split.test.js', 'preflop-solver-tree.test.js', 'lab-solver-match.test.js']);
  assert.deepEqual(NAMED.recovery, ['app-recovery-exit.test.js', 'release-verifier.test.js', 'relay-seat-scoping.test.js', 'study-service-recovery.test.js', 'mutex-release.test.js', 'study-lock-followups.test.js', 'fold-resume-sweep-depth.test.js', 'solver-kernel-workers.test.js',
    'solver-hot-workers.test.js', 'solver-kernel-hot.test.js',
    'lab-solver-threeway.test.js', 'lab-threeway-job.test.js', 'lab-threeway-service.test.js', 'solver-threeway-headsup.test.js', 'solver-threeway-limits.test.js', 'solver-threeway-oracle.test.js',
    'solver-threeway-presets.test.js', 'solver-threeway-properties.test.js', 'solver-threeway-solution.test.js', 'solver-threeway-spot.test.js',
    'solver-threeway-terminals.test.js']);
  assert.deepEqual(NAMED['study-a'], ['app-command-store.test.js', 'lobby-engine-fault.test.js', 'game-loop-publish-rejection.test.js', 'lab-solver-policy.test.js', 'lab-preflop-service.test.js']);
  assert.deepEqual(NAMED['study-b'], ['room-manager.test.js', 'session-summary.test.js', 'session-summary-api.test.js', 'final-summary.test.js', 'owned-release-delete-pending.test.js']);
  assert.deepEqual(NAMED['study-c'], ['game-loop-finalize.test.js', 'lab-service.test.js', 'policy-loop.test.js', 'lab-solver-process.test.js',
    'lab-turn-river-golden.test.js', 'solver-kernel-query.test.js', 'lab-solver-differential.test.js', 'study-version-service.test.js',
    'table-display-sweeps.test.js', 'library-service.test.js', 'library-study-service.test.js', 'lab-library-page.test.js']);
  assert.deepEqual(NAMED['learning-a'], ['learning-integration.test.js', 'mistake-bank.test.js', 'publish.test.js', 'multi-human-engine.test.js', 'study-service.test.js']);
  assert.deepEqual(NAMED['learning-b'], ['learning-integration-session.test.js', 'action-receipts.test.js', 'drill-generator.test.js', 'drill-cli.test.js', 'coach-prospective-input.test.js', 'upper-background-resolve.test.js']);
});

// The workflow is read as a structure (helpers/workflow-yaml.mjs), so a key inserted into a step, an
// `exclude:` or `include:` in a matrix, or a moved line cannot slip past a line or regex match (#408).
const workflow = () => readWorkflow(ROOT);

test('#206 Windows workflow matrix includes every shard exactly once', () => {
  const wf = workflow();
  checkLegMatrices(wf);
  const names = wf.jobs.windows.strategy.matrix.shard;
  assert.deepEqual(new Set(names), new Set(SHARD_NAMES));
  assert.equal(names.length, SHARD_NAMES.length);
});


test('unnamed files are stably spread by weighted basename hash', () => {
  const files = fs.readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.js')).sort();
  const spread = unnamedFiles(files);
  for (const name of spread) assert.ok(SPREAD[spreadShard(name)] > 0, name);
  for (const shard of SHARD_NAMES.filter((name) => !(name in SPREAD))) assert.deepEqual(partition(files)[shard], NAMED[shard]);
  for (const shard of Object.keys(SPREAD)) {
    const expected = [...(NAMED[shard] ?? []), ...spread.filter((name) => spreadShard(name) === shard)];
    assert.deepEqual(partition(files)[shard], expected);
    assert.ok(expected.length > (NAMED[shard] ?? []).length, shard);
  }
  for (const [shard, weight] of Object.entries(SPREAD)) {
    assert.ok(SHARD_NAMES.includes(shard));
    assert.ok(Number.isInteger(weight) && weight > 0);
  }
  const before = Object.fromEntries(spread.map((name) => [name, spreadShard(name)]));
  const after = partition([...files, 'brand-new.test.js', 'heavy-new.test.js']);
  for (const [name, shard] of Object.entries(before)) assert.ok(after[shard].includes(name), name);
  for (const name of ['brand-new.test.js', 'heavy-new.test.js']) assert.ok(Object.keys(SPREAD).some((shard) => after[shard].includes(name)));
});

test('the Windows shard list is the one #514 measured and the spread weights the ones #470 did', () => {
  assert.deepEqual(SHARD_NAMES, ['study-a', 'study-b', 'learning-a', 'learning-b', 'loop', 'loop-b', 'loop-c', 'recovery', 'study-c', 'rest']);
  assert.deepEqual(Object.entries(SPREAD), [['learning-a', 3], ['study-b', 2], ['learning-b', 2], ['rest', 3]]);
});

test('spread hash assignments stay fixed', () => {
  assert.deepEqual(['archive.test.js', 'ui-token-usage.test.js', 'policy-v2.test.js', 'retained-session-resume.test.js'].map((name) => [name, spreadShard(name)]), [
    ['archive.test.js', 'rest'], ['ui-token-usage.test.js', 'study-b'], ['policy-v2.test.js', 'rest'], ['retained-session-resume.test.js', 'learning-a'],
  ]);
});

// Runs `ci-shards.mjs run rest` against a scripted child and a clock that reports `elapsed` minutes.
async function runWithClock({ elapsed, env = { GITHUB_ACTIONS: 'true' }, outcome = { code: 0 }, thenExit = false }) {
  const writes = [];
  const child = new EventEmitter();
  const spawnFn = () => {
    setImmediate(() => {
      if (outcome.error) child.emit('error', outcome.error);
      else child.emit('exit', outcome.code ?? null, outcome.signal ?? null);
      // A late exit after error, or a late error after exit, must not change the result.
      if (thenExit) child.emit(outcome.error ? 'exit' : 'error', ...(outcome.error ? [0, null] : [new Error('late error')]));
    });
    return child;
  };
  const times = [1000, 1000 + elapsed * 60_000];
  const sink = { write: (text) => writes.push(text) };
  const code = await main(['run', 'rest'], { cwd: ROOT, root: ROOT, spawnFn, env, now: () => times.shift(), stdout: sink, stderr: sink });
  return { code, output: writes.join('') };
}

test('run warns only over 35 minutes on Actions and preserves child outcomes', async () => {
  assert.equal(SHARD_WARN_MINUTES, 35);
  for (const exit of [0, 7]) {
    const over = await runWithClock({ elapsed: 36, outcome: { code: exit } });
    assert.equal(over.code, exit);
    assert.match(over.output, /^::warning title=Windows shard test time::rest ran its tests for 36\.0 min \(over 35\);.*\n$/);
    assert.equal(over.output.split('\n').filter(Boolean).length, 1);
  }
  for (const elapsed of [34, 35]) {
    const quiet = await runWithClock({ elapsed, outcome: { code: 3 } });
    assert.equal(quiet.code, 3);
    assert.equal(quiet.output, '');
  }
  // Just over the line warns too: the comparison is with the minutes as measured, not rounded.
  for (const elapsed of [35.01, 35.25]) {
    const justOver = await runWithClock({ elapsed, outcome: { code: 0 } });
    assert.equal(justOver.code, 0);
    assert.match(justOver.output, /^::warning title=Windows shard test time::rest ran its tests for 35\.\d min \(over 35\);/);
  }
  for (const env of [{}, { GITHUB_ACTIONS: 'false' }]) assert.equal((await runWithClock({ elapsed: 36, env })).output, '');
  const signal = await runWithClock({ elapsed: 36, outcome: { signal: 'SIGTERM' } });
  assert.equal(signal.code, 1);
  assert.match(signal.output, /::warning title=Windows shard test time::/);
  const error = await runWithClock({ elapsed: 36, outcome: { error: new Error('spawn ENOENT') } });
  assert.equal(error.code, 1);
  assert.doesNotMatch(error.output, /::warning/);
  assert.match(error.output, /spawn ENOENT/);
  const errorThenExit = await runWithClock({ elapsed: 36, outcome: { error: new Error('spawn ENOENT') }, thenExit: true });
  assert.equal(errorThenExit.code, 1);
  assert.doesNotMatch(errorThenExit.output, /::warning/);
  const exitThenError = await runWithClock({ elapsed: 36, outcome: { code: 0 }, thenExit: true });
  assert.equal(exitThenError.code, 0);
  assert.doesNotMatch(exitThenError.output, /late error/);
  assert.equal(exitThenError.output.split('\n').filter(Boolean).length, 1);
});

test('run hands the child the 45-minute file timeout unless --test-timeout overrides it', async () => {
  const calls = [];
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  const sink = { write: () => {} };
  const run = (argv) => main(argv, { cwd: ROOT, root: ROOT, spawnFn, env: {}, stdout: sink, stderr: sink });
  assert.equal(await run(['run', 'study-b']), 0);
  assert.equal(await run(['run', 'study-b', '--test-timeout=1234']), 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args, runArgv('study-b', { testDir: TEST_DIR }).slice(1));
  assert.ok(calls[0].args.includes(`--test-timeout=${DEFAULT_FILE_TIMEOUT_MS}`));
  assert.deepEqual(calls[1].args, runArgv('study-b', { testDir: TEST_DIR, timeoutMs: 1234 }).slice(1));
  assert.deepEqual(calls[0].options, { stdio: 'inherit', cwd: ROOT });
});

test('run gives each Windows shard its own files, and the shards together run every file once', async () => {
  const inventory = fs.readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.js')).sort();
  const expected = partition(inventory);
  const sink = { write: () => {} };
  const ran = [];
  for (const shard of SHARD_NAMES) {
    const calls = [];
    const spawnFn = (command, args) => {
      calls.push(args);
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    };
    assert.equal(await main(['run', shard], { cwd: ROOT, root: ROOT, spawnFn, env: {}, stdout: sink, stderr: sink }), 0);
    assert.equal(calls.length, 1, shard);
    const [args] = calls;
    assert.deepEqual(args.slice(0, 3), ['--test', '--test-concurrency=1', `--test-timeout=${45 * 60_000}`], shard);
    const files = args.slice(3);
    for (const file of files) assert.equal(path.dirname(file), TEST_DIR, file);
    assert.deepEqual(files.map((file) => path.basename(file)), expected[shard], shard);
    ran.push(...files.map((file) => path.basename(file)));
  }
  assert.equal(new Set(ran).size, ran.length, 'a file ran in two shards');
  assert.deepEqual([...ran, ...PRE_RUN].sort(), inventory);
});

test('each Windows job runs its own matrix shard under the 60-minute cap', () => {
  const wf = workflow();
  checkLegMatrices(wf);
  checkLegSteps(wf);
  const windows = wf.jobs.windows;
  assert.equal(windows.name, 'Node ${{ matrix.node-version }} (windows-latest, ${{ matrix.shard }})');
  assert.equal(windows['timeout-minutes'], '60');
  assert.deepEqual(windows.steps.filter((step) => step.run?.includes('test:ci:windows')).map((step) => step.run), ['npm run test:ci:windows -- ${{ matrix.shard }}']);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['test:ci:windows'], 'node test/helpers/ci-shards.mjs run');
});

test('Linux and Windows jobs run on their matrix OS and set up the matrix Node version first', () => {
  const wf = workflow();
  checkLegMatrices(wf);
  checkSetupNode(wf);
  assert.equal(wf.jobs.test['runs-on'], '${{ matrix.os }}');
  assert.deepEqual(wf.jobs.test.strategy.matrix.os, ['ubuntu-latest']);
  assert.equal(wf.jobs.windows['runs-on'], 'windows-latest');
  assert.deepEqual(wf.jobs.windows.strategy.matrix['node-version'], ['20.x', '22.x']);
  // No continue-on-error at any depth of the four jobs the required checks wait for.
  checkNoContinueOnError(wf);
});

test('a Windows step that runs a named test file runs in the shard that owns it', () => {
  checkWindowsNamedFiles(workflow(), TEST_DIR);
});

// The process exit status is the shard run's, so a failing shard fails the workflow step.
// The package.json is what makes the stubs modules: without it, where Node can switch its guess off, the
// same passing stub does not run (so deleting writeEsmStubRoot fails the CLI tests below).
test('the stub root needs its package.json: without it and without the guess a passing stub fails', (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--no-experimental-detect-module')) return t.skip('this Node has no module-syntax detection to switch off');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shards-stub-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
  fs.copyFileSync(HELPER, path.join(root, 'test', 'helpers', 'ci-shards.mjs'));
  for (const file of NAMED.loop) fs.writeFileSync(path.join(root, 'test', file), "import test from 'node:test';\ntest('passes', () => {});\n");
  const run = (env) => spawnSync(process.execPath, [path.join(root, 'test', 'helpers', 'ci-shards.mjs'), 'run', 'loop'], { cwd: root, encoding: 'utf8', env });
  assert.notEqual(run(noDetectEnv()).status, 0, 'a stub with no package.json must not run as a module');
  writeEsmStubRoot(root);
  assert.equal(run(noDetectEnv()).status, 0);
});

test('the CLI exits with the status of the shard it ran', (t) => {
  for (const [label, body, ok] of [
    ['passing', "import test from 'node:test';\ntest('passes', () => {});\n", true],
    ['failing', "import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n", false],
  ]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shards-cli-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
    writeEsmStubRoot(root);
    const helper = path.join(root, 'test', 'helpers', 'ci-shards.mjs');
    fs.copyFileSync(HELPER, helper);
    // `loop` is a NAMED shard with no hash-spread files: each file it lists gets the case's body.
    assert.deepEqual(NAMED.loop, ['game-loop.test.js', 'solver-kernel.test.js', 'lab-trainer-log.test.js', 'game-loop-identity-changed.test.js', 'lab-analysis-service.test.js',
      'study-lock-permission.test.js']);
    for (const file of NAMED.loop) fs.writeFileSync(path.join(root, 'test', file), body);
    const run = spawnSync(process.execPath, [helper, 'run', 'loop'], { cwd: root, encoding: 'utf8', env: noDetectEnv() });
    if (ok) assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    else assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
  }
});

test('Windows suite keeps its required name and passes only through the aggregate script', () => {
  const wf = workflow();
  checkLegMatrices(wf);
  checkAggregates(wf);
  const suite = wf.jobs['windows-suite'];
  assert.equal(suite.name, 'Windows suite');
  assert.equal(suite.needs, 'windows');
  assert.equal(suite.if, 'always()');
  assert.equal(suite.steps.at(-1).run, 'node test/helpers/ci-aggregate.mjs windows');
  assert.equal(suite.steps.at(-1).env.NEEDS_RESULT, '${{ needs.windows.result }}');
});

test('workflow runs every PRE_RUN file once per Linux partition job and once in Windows rest', () => {
  const wf = workflow();
  checkPreRunSteps(wf);
  assert.equal(SHARD_NAMES.includes('rest'), true);
  // Nothing else in either job names a PRE_RUN file, so the pre-steps are the only runs.
  for (const name of PRE_RUN) {
    for (const id of ['test', 'windows']) {
      assert.equal(wf.jobs[id].steps.filter((step) => step.run?.includes(`test/${name}`)).length, 1, `${id} mentions ${name}`);
    }
  }
  // The pre-step files are exactly PRE_RUN, and none of them is listed again by a shard or partition.
  assert.deepEqual(PRE_RUN, [GATE, ...RELAY_GATE]);
  const files = fs.readdirSync(TEST_DIR).filter((file) => file.endsWith('.test.js'));
  for (const name of [GATE, ...RELAY_GATE]) {
    assert.equal(Object.values(partition(files)).flat().includes(name), false, `Windows shard lists ${name}`);
    for (const partitionName of LINUX_PARTITION_NAMES) {
      assert.equal(linuxPartition(testInventory(TEST_DIR), partitionName).includes(name), false, `Linux ${partitionName} lists ${name}`);
    }
  }
});

test('workflow installs without audit and pins UI npm cache contract', () => {
  checkNpmAndUi(workflow());
});
