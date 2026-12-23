// #408: the contract tests' checks on .github/workflows/test.yml, over the workflow read as a structure
// (workflow-yaml.mjs, workflow-matrix.mjs) instead of by line and regex. Every check throws an
// AssertionError whose message starts with the check's name. test/workflow-contract.test.js applies the
// checks to the real workflow and to mutated copies that each must fail.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PRE_RUN, GATE, RELAY_GATE, SHARD_NAMES, partition } from './ci-shards.mjs';
import { LINUX_PARTITION_NAMES } from './ci-linux-partitions.mjs';
import { AGENT_BROWSER, STEP_BUDGET_MS } from './ci-browser-install.mjs';
import { loadWorkflow, jobLegs, legSteps } from './workflow-matrix.mjs';

export const NODE_VERSIONS = ['20.x', '22.x'];
export const CHECKOUT_USES = /^actions\/checkout@[0-9a-f]{40}$/;
const GATE_RUN = `node --test --test-concurrency=1 test/${GATE}`;
const RELAY_RUN = `node --test --test-concurrency=1 ${RELAY_GATE.map((name) => `test/${name}`).join(' ')}`;
const DIAGNOSTICS_RUN = [
  "$dir = Join-Path $env:RUNNER_TEMP 'holdem-diag'",
  'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
  'echo "AI_HOLDEM_PLATFORM_DIAGNOSTICS=$dir" >> $env:GITHUB_ENV',
  '',
].join('\n');
const FRESH_RETRY_RUN = 'node --test --test-name-pattern="fresh retry command forwards" test/app-command-store.test.js';
const LINUX_RUN = 'node test/helpers/ci-linux-partitions.mjs run ${{ matrix.partition }}';
const WINDOWS_RUN = 'npm run test:ci:windows -- ${{ matrix.shard }}';
const SETUP_NODE = /^actions\/setup-node@[0-9a-f]{40}$/;
const TEST_JOBS = ['test', 'windows', 'linux-suite', 'windows-suite'];
// #509: the browser journeys run in three jobs; together they run each journey once.
export const UI_JOBS = ['ui-presentation', 'ui-sessions', 'ui-study'];
const UI_NAMES = { 'ui-presentation': 'UI browser (presentation)', 'ui-sessions': 'UI browser (sessions)', 'ui-study': 'UI browser (study)' };
const INSTALL_STEP = 'Install pinned browser and dependencies';
const INSTALL_RUN = 'node test/helpers/ci-browser-install.mjs';
const NPM_CI = 'npm ci --no-audit --no-fund';
// The journeys that need the second Node setup of their job (#221).
const NODE_26_JOURNEYS = ['learning-journey.mjs', 'replay-library-journey.mjs'];

export function readWorkflow(root) {
  return loadWorkflow(fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8'));
}

const keysOf = (value) => Object.keys(value ?? {}).sort();
const canon = (combo) => JSON.stringify(Object.entries(combo).sort(([a], [b]) => (a < b ? -1 : 1)));
const jobOf = (wf, id) => {
  assert.ok(wf?.jobs && Object.hasOwn(wf.jobs, id), `job "${id}" is missing`);
  return wf.jobs[id];
};
const stepsOf = (job) => {
  assert.ok(Array.isArray(job.steps), 'job has no steps');
  return job.steps;
};
const stepNamed = (job, name) => {
  const found = stepsOf(job).filter((step) => step.name === name);
  assert.equal(found.length, 1, `step "${name}": ${found.length} found`);
  return found[0];
};
const runsOf = (job) => stepsOf(job).filter((step) => typeof step.run === 'string');
const mentions = (step, text) => typeof step.run === 'string' && step.run.includes(text);
const hasKeyDeep = (value, key) => {
  if (Array.isArray(value)) return value.some((item) => hasKeyDeep(item, key));
  if (value !== null && typeof value === 'object') return Object.keys(value).some((own) => own === key || hasKeyDeep(value[own], key));
  return false;
};
const check = (name, fn) => (...args) => {
  try {
    return fn(...args);
  } catch (error) {
    if (error?.name === 'AssertionError' || error?.name === 'WorkflowMatrixError') error.message = `[${name}] ${error.message}`;
    throw error;
  }
};

// The legs each job expands to, include/exclude applied, and the job-level keys that could drop or
// change a leg (an `if`, an `env`, a `continue-on-error`, a `max-parallel`) are not there.
export const checkLegMatrices = check('matrix', (wf) => {
  const expected = {
    test: NODE_VERSIONS.flatMap((v) => LINUX_PARTITION_NAMES.map((p) => ({ name: `Node ${v} (ubuntu-latest, ${p})`, combo: { os: 'ubuntu-latest', 'node-version': v, partition: p } }))),
    windows: NODE_VERSIONS.flatMap((v) => SHARD_NAMES.map((s) => ({ name: `Node ${v} (windows-latest, ${s})`, combo: { 'node-version': v, shard: s } }))),
    'linux-suite': NODE_VERSIONS.map((v) => ({ name: `Node ${v} (ubuntu-latest)`, combo: { 'node-version': v } })),
    'windows-suite': [{ name: 'Windows suite', combo: {} }],
  };
  for (const [id, legs] of Object.entries(expected)) {
    const actual = jobLegs(wf, id);
    assert.deepEqual(actual.map((leg) => leg.name).sort(), legs.map((leg) => leg.name).sort(), `${id}: the legs it expands to`);
    assert.deepEqual(actual.map((leg) => canon(leg.combo)).sort(), legs.map((leg) => canon(leg.combo)).sort(), `${id}: the combinations behind the legs`);
  }
  const legKeys = ['name', 'runs-on', 'timeout-minutes', 'strategy', 'steps'];
  const aggregateKeys = ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'permissions', 'steps'];
  assert.deepEqual(keysOf(jobOf(wf, 'test')), [...legKeys].sort(), 'test: job keys');
  assert.deepEqual(keysOf(jobOf(wf, 'windows')), [...legKeys].sort(), 'windows: job keys');
  assert.deepEqual(keysOf(jobOf(wf, 'linux-suite')), [...aggregateKeys, 'strategy'].sort(), 'linux-suite: job keys');
  assert.deepEqual(keysOf(jobOf(wf, 'windows-suite')), [...aggregateKeys].sort(), 'windows-suite: job keys');
  for (const id of ['test', 'windows', 'linux-suite']) {
    assert.deepEqual(keysOf(jobOf(wf, id).strategy), ['fail-fast', 'matrix'], `${id}: strategy keys`);
    assert.equal(jobOf(wf, id).strategy['fail-fast'], 'false', `${id}: fail-fast`);
  }
  assert.deepEqual(keysOf(jobOf(wf, 'test').strategy.matrix), ['node-version', 'os', 'partition'], 'test: matrix keys');
  assert.deepEqual(keysOf(jobOf(wf, 'windows').strategy.matrix), ['node-version', 'shard'], 'windows: matrix keys');
  assert.deepEqual(keysOf(jobOf(wf, 'linux-suite').strategy.matrix), ['node-version'], 'linux-suite: matrix keys');
  assert.deepEqual(jobOf(wf, 'test').strategy.matrix.os, ['ubuntu-latest']);
  assert.deepEqual(jobOf(wf, 'test').strategy.matrix['node-version'], NODE_VERSIONS);
  assert.deepEqual(jobOf(wf, 'test').strategy.matrix.partition, LINUX_PARTITION_NAMES);
  assert.deepEqual(jobOf(wf, 'windows').strategy.matrix['node-version'], NODE_VERSIONS);
  assert.deepEqual(jobOf(wf, 'windows').strategy.matrix.shard, SHARD_NAMES, 'windows: the shard list, in order');
  assert.equal(new Set(jobOf(wf, 'windows').strategy.matrix.shard).size, SHARD_NAMES.length, 'windows: a shard listed twice');
  assert.deepEqual(jobOf(wf, 'linux-suite').strategy.matrix['node-version'], NODE_VERSIONS);
  assert.equal(jobOf(wf, 'test')['runs-on'], '${{ matrix.os }}');
  assert.equal(jobOf(wf, 'windows')['runs-on'], 'windows-latest');
  assert.equal(jobOf(wf, 'test')['timeout-minutes'], '40');
  assert.equal(jobOf(wf, 'windows')['timeout-minutes'], '60');
  assert.equal(jobOf(wf, 'test').name, 'Node ${{ matrix.node-version }} (${{ matrix.os }}, ${{ matrix.partition }})');
  assert.equal(jobOf(wf, 'windows').name, 'Node ${{ matrix.node-version }} (windows-latest, ${{ matrix.shard }})');
  assert.equal(jobOf(wf, 'linux-suite').name, 'Node ${{ matrix.node-version }} (ubuntu-latest)');
  assert.equal(jobOf(wf, 'windows-suite').name, 'Windows suite');
});

export const checkNoContinueOnError = check('continue-on-error', (wf) => {
  for (const id of TEST_JOBS) assert.equal(hasKeyDeep(jobOf(wf, id), 'continue-on-error'), false, `${id} has a continue-on-error`);
});

// Steps of the two leg jobs: only these keys, and the critical steps with exactly their keys and command.
export const checkLegSteps = check('leg-steps', (wf) => {
  const allowed = ['name', 'uses', 'with', 'run', 'if', 'timeout-minutes'];
  for (const id of ['test', 'windows']) {
    for (const step of stepsOf(jobOf(wf, id))) {
      assert.ok(keysOf(step).every((key) => allowed.includes(key)), `${id}: step "${step.name}" has keys ${keysOf(step)}`);
      assert.ok(typeof step.run === 'string' || typeof step.uses === 'string', `${id}: step "${step.name}" does nothing`);
      assert.ok(!(typeof step.run === 'string' && typeof step.uses === 'string'), `${id}: step "${step.name}" has both run and uses`);
    }
    // Every step condition must be one the evaluator understands for every leg.
    for (const leg of jobLegs(wf, id)) legSteps(jobOf(wf, id), leg.combo);
  }
  const pinned = (job, label, name, shape, run, condition) => {
    const matching = stepsOf(job).filter((step) => step.run === run);
    assert.equal(matching.length, 1, `${label}: ${matching.length} steps run "${run}"`);
    const [step] = matching;
    assert.deepEqual(keysOf(step), shape.sort(), `${label}: keys of "${name}"`);
    if (name) assert.equal(step.name, name, `${label}: name of the step that runs "${run}"`);
    assert.equal(step.if, condition, `${label}: if of "${run}"`);
  };
  const linux = jobOf(wf, 'test');
  pinned(linux, 'test', 'Verify learning runtime on the runner platform', ['name', 'run'], GATE_RUN);
  pinned(linux, 'test', 'Verify relay proxy ownership and transport', ['name', 'run'], RELAY_RUN);
  pinned(linux, 'test', 'Run tests', ['name', 'run'], LINUX_RUN);
  const windows = jobOf(wf, 'windows');
  pinned(windows, 'windows', 'Verify learning runtime on the runner platform', ['name', 'if', 'run'], GATE_RUN, "matrix.shard == 'rest'");
  pinned(windows, 'windows', 'Verify relay proxy ownership and transport', ['name', 'if', 'run'], RELAY_RUN, "matrix.shard == 'rest'");
  pinned(windows, 'windows', 'Verify fresh retry recovery before the long study shard', ['name', 'if', 'run'], FRESH_RETRY_RUN, "matrix.shard == 'study-a'");
  pinned(windows, 'windows', 'Run tests', ['name', 'run'], WINDOWS_RUN);
  // Nothing else in either job runs a node test command, a shard or a partition.
  for (const [id, job] of [['test', linux], ['windows', windows]]) {
    const testRuns = runsOf(job).filter((step) => /node --test|ci-shards|ci-linux-partitions|test:ci/.test(step.run));
    assert.equal(testRuns.length, id === 'test' ? 3 : 4, `${id}: test-running steps: ${testRuns.map((step) => step.run).join(' | ')}`);
  }
});

// The pre-steps (PRE_RUN) run once per Linux leg and, in Windows, only in the rest shard.
export const checkPreRunSteps = check('pre-run', (wf) => {
  for (const leg of jobLegs(wf, 'test')) {
    const steps = legSteps(jobOf(wf, 'test'), leg.combo);
    for (const [run, files] of [[GATE_RUN, [GATE]], [RELAY_RUN, RELAY_GATE]]) {
      assert.equal(steps.filter((step) => step.run === run).length, 1, `${leg.name}: "${run}"`);
      for (const file of files) assert.equal(steps.filter((step) => mentions(step, `test/${file}`)).length, 1, `${leg.name}: ${file}`);
    }
  }
  for (const leg of jobLegs(wf, 'windows')) {
    const steps = legSteps(jobOf(wf, 'windows'), leg.combo);
    const expected = leg.combo.shard === 'rest' ? 1 : 0;
    for (const [run, files] of [[GATE_RUN, [GATE]], [RELAY_RUN, RELAY_GATE]]) {
      assert.equal(steps.filter((step) => step.run === run).length, expected, `${leg.name}: "${run}"`);
      for (const file of files) assert.equal(steps.filter((step) => mentions(step, `test/${file}`)).length, expected, `${leg.name}: ${file}`);
    }
  }
  assert.deepEqual(PRE_RUN, [GATE, ...RELAY_GATE]);
});

// A Windows step that names a test file runs in the shard that owns it, and in no other.
export const checkWindowsNamedFiles = check('named-files', (wf, testDir) => {
  const parts = partition(fs.readdirSync(testDir).filter((name) => name.endsWith('.test.js')));
  const owner = (file) => (PRE_RUN.includes(file) ? 'rest' : Object.entries(parts).find(([, files]) => files.includes(file))?.[0]);
  let checked = 0;
  const windows = jobOf(wf, 'windows');
  for (const step of runsOf(windows)) {
    if (step.run.includes('test:ci:windows')) continue;
    const files = [...step.run.matchAll(/test\/([\w.-]+\.test\.js)/g)].map((match) => match[1]);
    for (const file of files) {
      const shards = jobLegs(wf, 'windows').filter((leg) => legSteps(windows, leg.combo).includes(step)).map((leg) => leg.combo.shard);
      assert.deepEqual([...new Set(shards)], [owner(file)], `${file}: ${step.run}`);
      checked += 1;
    }
  }
  assert.ok(checked > PRE_RUN.length, `only ${checked} targeted files checked`);
});

// #408 (1): the fresh-retry pre-step is one exact command, its file is one the study-a shard owns,
// and the name pattern picks at least one test of that file.
export const checkFreshRetry = check('fresh-retry', (wf, testDir) => {
  const step = stepNamed(jobOf(wf, 'windows'), 'Verify fresh retry recovery before the long study shard');
  assert.deepEqual(keysOf(step), ['if', 'name', 'run']);
  assert.equal(step.if, "matrix.shard == 'study-a'");
  assert.equal(step.run, FRESH_RETRY_RUN);
  const [, pattern, file] = /--test-name-pattern="([^"]+)" test\/([\w.-]+\.test\.js)$/.exec(step.run);
  assert.ok(partition(fs.readdirSync(testDir).filter((name) => name.endsWith('.test.js')))['study-a'].includes(file), `${file} is not in study-a`);
  // A failure or a timeout of the long shard must not stop the pre-step from running: it comes first.
  const steps = stepsOf(jobOf(wf, 'windows'));
  const runAt = steps.findIndex((other) => other.run?.includes('test:ci:windows'));
  const at = steps.indexOf(step);
  assert.ok(runAt > at && at >= 0, 'the fresh-retry step must run before the shard run');
  // And after the Windows preparation: each prerequisite is one step, found once by its name, with exactly the pinned
  // command and no condition (a placeholder under the real name, or the real step moved below, is not accepted).
  const prerequisites = [
    ['Prepare Windows diagnostics directory', null],
    ['Prepare cold Windows privacy dependencies', 'node test/helpers/windows-privacy-probe.mjs --cold-start'],
    ['Verify Windows private directory creation', 'node test/helpers/windows-privacy-probe.mjs'],
    ['Verify the Windows child environment can prove privacy', 'node test/helpers/windows-child-environment-probe.mjs'],
  ];
  for (const [name, command] of prerequisites) {
    const found = steps.filter((other) => other.name === name);
    assert.equal(found.length, 1, `"${name}" must be one step`);
    assert.deepEqual(keysOf(found[0]).filter((key) => key !== 'timeout-minutes'), ['name', 'run'], `"${name}": keys (no if, shell, env)`);
    if (command) assert.equal(found[0].run, command, `"${name}": command`);
    else assert.equal(found[0].run, DIAGNOSTICS_RUN, `"${name}": command`);
    assert.ok(steps.indexOf(found[0]) < at, `the fresh-retry step must come after "${name}"`);
  }
  // Titles and comments do not count. The block of the matching test (up to the next top-level test) must hold no
  // skip, todo or only, whether in its options (also on later lines) or called as t.skip() inside.
  const source = fs.readFileSync(path.join(testDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const starts = [...source.matchAll(/^(?:test|it)\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gm)];
  const tests = starts.map((match, index) => ({ title: match[2], block: source.slice(match.index, starts[index + 1]?.index ?? source.length) }));
  const picked = tests.filter(({ title, block }) => new RegExp(pattern).test(title) && !/(?:["']?\b(?:skip|todo|only)\b["']?\s*:|[{,]\s*(?:skip|todo|only)\s*[,}]|\.(?:skip|todo|only)\b|\[\s*["'`](?:skip|todo|only)["'`]\s*\])/.test(block));
  assert.ok(picked.length >= 1, `--test-name-pattern="${pattern}" picks no test of ${file}`);
});

// Linux: the platform gate runs before the partition run, which is one exact command.
export const checkLinuxPartitionRun = check('linux-run', (wf) => {
  const job = jobOf(wf, 'test');
  const steps = stepsOf(job);
  const gate = steps.findIndex((step) => step.run === GATE_RUN);
  const run = steps.findIndex((step) => step.run === LINUX_RUN);
  assert.ok(gate >= 0 && run > gate, 'the gate must precede the partition run');
  assert.equal(steps.filter((step) => mentions(step, 'ci-linux-partitions.mjs')).length, 1);
});

// Both leg jobs set Node up once, from the matrix, before their first run step.
export const checkSetupNode = check('setup-node', (wf) => {
  for (const id of ['test', 'windows']) {
    const steps = stepsOf(jobOf(wf, id));
    const setups = steps.map((step, index) => ({ step, index })).filter(({ step }) => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@'));
    assert.equal(setups.length, 1, `${id}: one setup-node step`);
    const [{ step, index }] = setups;
    assert.match(step.uses, SETUP_NODE, `${id}: setup-node is pinned to a commit`);
    assert.deepEqual(step.with, { 'node-version': '${{ matrix.node-version }}' }, `${id}: setup-node input`);
    assert.equal(step.if, undefined);
    assert.ok(steps.findIndex((other) => typeof other.run === 'string') > index, `${id}: Node is set up before the first run step`);
  }
});

// The two required aggregates: shape, permissions, the exact command, the exact inputs.
export const checkAggregates = check('aggregate', (wf) => {
  for (const [id, needs, command] of [['linux-suite', 'test', 'node test/helpers/ci-aggregate.mjs test'], ['windows-suite', 'windows', 'node test/helpers/ci-aggregate.mjs windows']]) {
    const job = jobOf(wf, id);
    assert.equal(job.needs, needs, `${id}: needs`);
    assert.equal(job.if, 'always()', `${id}: if`);
    assert.equal(job['runs-on'], 'ubuntu-latest', `${id}: runs-on`);
    assert.equal(job['timeout-minutes'], '10', `${id}: timeout`);
    assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' }, `${id}: permissions`);
    const steps = stepsOf(job);
    assert.equal(steps.length, 2, `${id}: steps are the checkout and the aggregate, ${steps.length} found`);
    assert.deepEqual(keysOf(steps[0]), ['name', 'uses', 'with'], `${id}: checkout keys`);
    assert.match(steps[0].uses, CHECKOUT_USES, `${id}: checkout is pinned to a commit`);
    assert.deepEqual(steps[0].with, { 'persist-credentials': 'false' }, `${id}: the checkout leaves no credential behind and takes no other input`);
    assert.deepEqual(keysOf(steps[1]), ['env', 'name', 'run'], `${id}: aggregate step keys (no if, continue-on-error, shell, with)`);
    assert.deepEqual(steps[1].env, { NEEDS_RESULT: `\${{ needs.${needs}.result }}`, GITHUB_TOKEN: '${{ github.token }}' }, `${id}: aggregate step env`);
    assert.equal(steps[1].run, command, `${id}: aggregate command`);
  }
  assert.deepEqual(wf.permissions, { contents: 'read' }, 'the workflow-level permissions stay contents: read');
  // Nothing set for the whole workflow can reach the aggregate command: no env (NODE_TEST_CONTEXT, NODE_OPTIONS ...), no defaults (shell).
  assert.deepEqual(keysOf(wf), ['concurrency', 'jobs', 'name', 'on', 'permissions'], 'workflow-level keys');
  for (const id of Object.keys(wf.jobs)) {
    assert.equal(hasKeyDeep(jobOf(wf, id), 'continue-on-error'), false, `${id}: continue-on-error`);
    if (id !== 'linux-suite' && id !== 'windows-suite') assert.equal(jobOf(wf, id).if, undefined, `${id}: a job-level if would silently disable it`);
    assert.equal(jobOf(wf, id).defaults, undefined, `${id}: job-level defaults`);
    if (!UI_JOBS.includes(id)) assert.equal(jobOf(wf, id).env, undefined, `${id}: job-level env`);
  }
  for (const id of Object.keys(wf.jobs)) {
    if (id === 'linux-suite' || id === 'windows-suite') continue;
    assert.equal(jobOf(wf, id).permissions, undefined, `${id}: only the aggregates hold a job-level permissions block`);
  }
});

// npm ci never audits, and each UI browser job keeps its cache, timeout, install-step and evidence contract.
export const checkNpmAndUi = check('npm-ui', (wf) => {
  let installs = 0;
  for (const [id, job] of Object.entries(wf.jobs)) {
    for (const step of runsOf(job)) {
      if (/^npm ci/.test(step.run)) {
        installs += 1;
        assert.equal(step.run, NPM_CI, `${id}: ${step.run}`);
      }
    }
  }
  assert.ok(installs > 0);
  const version = AGENT_BROWSER.split('@')[1];
  const artifacts = [];
  for (const id of UI_JOBS) {
    const job = jobOf(wf, id);
    assert.equal(job.name, UI_NAMES[id], `${id}: name`);
    assert.deepEqual(keysOf(job), ['env', 'name', 'runs-on', 'steps', 'timeout-minutes'], `${id}: job keys`);
    assert.equal(job['runs-on'], 'ubuntu-latest', `${id}: runs-on`);
    assert.equal(job['timeout-minutes'], '30', `${id}: timeout`);
    assert.deepEqual(job.env, { npm_config_audit: 'false', npm_config_fund: 'false', npm_config_prefer_offline: 'true' }, `${id}: env`);
    const steps = stepsOf(job);
    const cacheAt = steps.findIndex((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/cache@'));
    assert.ok(cacheAt >= 0, `${id}: cache step`);
    const cache = steps[cacheAt];
    assert.match(cache.uses, /^actions\/cache@caa296126883cff596d87d8935842f9db880ef25$/);
    assert.equal(cache.with.path, '~/.npm');
    assert.match(cache.with.key, /^ui-browser-npm-\$\{\{ runner\.os \}\}-agent-browser-0\.36\.0-\$\{\{ hashFiles\('package-lock\.json'\) \}\}$/);
    assert.equal(/agent-browser-([0-9.]+)-/.exec(cache.with.key)?.[1], version, `${id}: the cache key names the installed version`);
    assert.ok(!steps.some((step) => /\.agent-browser/.test(step.with?.path ?? '')), `${id}: the browser itself is not cached`);
    assert.ok(steps.findIndex((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')) < cacheAt, `${id}: setup-node first`);
    const npmAt = steps.findIndex((step) => step.run === NPM_CI);
    assert.ok(cacheAt < npmAt, `${id}: npm ci after the cache`);

    // One install step, the capped helper, after npm ci and before the first journey.
    const install = stepNamed(job, INSTALL_STEP);
    assert.deepEqual(keysOf(install), ['name', 'run', 'timeout-minutes'], `${id}: install step keys (no if, shell, env, continue-on-error)`);
    assert.equal(install.run, INSTALL_RUN, `${id}: install command`);
    assert.ok(Number(install['timeout-minutes']) * 60_000 >= STEP_BUDGET_MS, `${id}: the install step cap is under the attempts it holds`);
    assert.ok(Number(install['timeout-minutes']) <= 11, `${id}: the install step cap keeps the job under 75% of its limit`);
    const installAt = steps.indexOf(install);
    assert.ok(installAt > npmAt, `${id}: install after npm ci`);
    assert.equal(steps.filter((step) => mentions(step, 'agent-browser') || mentions(step, 'ci-browser-install')).length, 1, `${id}: one install`);
    const firstJourney = steps.findIndex((step) => mentions(step, 'test/browser/') || mentions(step, ':browser'));
    assert.ok(firstJourney > installAt, `${id}: journeys after the install`);
    // Only the upload is conditional; a run step carries no key that could skip or mask it.
    for (const step of steps) {
      if (typeof step.run === 'string') {
        assert.deepEqual(keysOf(step).filter((key) => !(step === install && key === 'timeout-minutes')), ['name', 'run'], `${id}: run step "${step.name}" keys`);
      } else {
        assert.equal(step.if, step.uses?.startsWith('actions/upload-artifact@') ? 'always()' : undefined, `${id}: if of "${step.uses}"`);
      }
    }

    // The Node 26 journeys follow their own setup-node and npm ci, in the job that holds them.
    const setups = steps.map((step, at) => ({ step, at })).filter(({ step }) => step.uses?.startsWith('actions/setup-node@'));
    const needs26 = steps.map((step, at) => ({ step, at })).filter(({ step }) => NODE_26_JOURNEYS.some((name) => mentions(step, `test/browser/${name}`)));
    assert.deepEqual(setups.map(({ step }) => step.with['node-version']), needs26.length ? ['22.x', '26.0.0'] : ['22.x'], `${id}: Node versions`);
    for (const { step, at } of needs26) {
      assert.ok(setups.length === 2 && setups[1].at < at, `${id}: "${step.name}" runs under Node 26`);
      assert.ok(steps.slice(setups[1].at, at).some((other) => other.run === NPM_CI), `${id}: "${step.name}" after the Node 26 npm ci`);
    }

    // Evidence: one upload, last, its own name, the whole journey output folder.
    const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(uploads.length, 1, `${id}: one upload`);
    assert.equal(steps.indexOf(uploads[0]), steps.length - 1, `${id}: the upload is the last step`);
    assert.equal(uploads[0].with.path, 'output/playwright/ui-journey/', `${id}: evidence path`);
    artifacts.push(uploads[0].with.name);
  }
  assert.equal(new Set(artifacts).size, artifacts.length, `artifact names collide: ${artifacts}`);
  for (const [id, job] of Object.entries(wf.jobs)) {
    if (!UI_JOBS.includes(id)) assert.ok(!runsOf(job).some((step) => mentions(step, 'test/browser/') || mentions(step, ':browser')), `${id}: a browser journey outside the UI jobs`);
  }
});

export function checkWorkflowContract(wf, testDir) {
  checkLegMatrices(wf);
  checkNoContinueOnError(wf);
  checkLegSteps(wf);
  checkPreRunSteps(wf);
  checkWindowsNamedFiles(wf, testDir);
  checkFreshRetry(wf, testDir);
  checkLinuxPartitionRun(wf);
  checkSetupNode(wf);
  checkAggregates(wf);
  checkNpmAndUi(wf);
}
