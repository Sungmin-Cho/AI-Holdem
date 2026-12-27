import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadWorkflow, expandMatrix, substituteMatrix, jobLegs, evaluateCondition, legSteps } from './helpers/workflow-matrix.mjs';
import {
  checkLegMatrices, checkNoContinueOnError, checkLegSteps, checkPreRunSteps, checkWindowsNamedFiles, checkFreshRetry,
  checkLinuxPartitionRun, checkSetupNode, checkAggregates, checkNpmAndUi, checkWorkflowContract,
} from './helpers/workflow-contract.mjs';
import { repoRootFrom } from './helpers/ci-shards.mjs';

const ROOT = repoRootFrom();
const TEST_DIR = path.join(ROOT, 'test');
const TEXT = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
const wfOf = (text) => loadWorkflow(text);

// ---- matrix expansion ----

const matrixOf = (yaml) => expandMatrix(loadWorkflow(`strategy:\n  matrix:\n${yaml.split('\n').map((line) => `    ${line}`).join('\n')}\n`).strategy);

test('a matrix is the product of its axes, in order', () => {
  assert.deepEqual(matrixOf('a:\n  - x\n  - y\nb:\n  - "p"\n  - "q"'), [
    { a: 'x', b: 'p' }, { a: 'x', b: 'q' }, { a: 'y', b: 'p' }, { a: 'y', b: 'q' },
  ]);
  assert.deepEqual(expandMatrix(undefined), [{}]);
  assert.deepEqual(expandMatrix({ 'fail-fast': 'false' }), [{}]);
});

test('exclude removes every combination all its keys match, and an unknown key matches nothing', () => {
  const base = 'a:\n  - x\n  - y\nb:\n  - "p"\n  - "q"\n';
  assert.deepEqual(matrixOf(`${base}exclude:\n  - a: x`), [{ a: 'y', b: 'p' }, { a: 'y', b: 'q' }]);
  assert.deepEqual(matrixOf(`${base}exclude:\n  - a: x\n    b: "q"`), [{ a: 'x', b: 'p' }, { a: 'y', b: 'p' }, { a: 'y', b: 'q' }]);
  assert.equal(matrixOf(`${base}exclude:\n  - c: z`).length, 4);
});

test('include adds keys to the combinations it does not contradict, or becomes a combination of its own', () => {
  const base = 'a:\n  - x\n  - y\n';
  assert.deepEqual(matrixOf(`${base}include:\n  - extra: e`), [{ a: 'x', extra: 'e' }, { a: 'y', extra: 'e' }]);
  assert.deepEqual(matrixOf(`${base}include:\n  - a: x\n    extra: e`), [{ a: 'x', extra: 'e' }, { a: 'y' }]);
  assert.deepEqual(matrixOf(`${base}include:\n  - a: z\n    extra: e`), [{ a: 'x' }, { a: 'y' }, { a: 'z', extra: 'e' }]);
  // An include never overwrites an original value; a value an include added can be overwritten by a later one.
  assert.deepEqual(matrixOf(`${base}include:\n  - extra: one\n  - extra: two`), [{ a: 'x', extra: 'two' }, { a: 'y', extra: 'two' }]);
  // Excluded combinations are gone before include looks at them.
  assert.deepEqual(matrixOf(`${base}exclude:\n  - a: x\ninclude:\n  - a: x\n    extra: e`), [{ a: 'y' }, { a: 'x', extra: 'e' }]);
});

test('an expression-valued matrix, axis or entry is not guessed at', () => {
  for (const strategy of [
    { matrix: '${{ fromJSON(needs.x.outputs.m) }}' },
    { matrix: { a: '${{ fromJSON(x) }}' } },
    { matrix: { a: [] } },
    { matrix: { a: [{ b: 'c' }] } },
    { matrix: { a: ['x'], include: [{ b: ['c'] }] } },
    { matrix: { a: ['x'], exclude: 'a' } },
    { matrix: { a: ['x'], include: [{ opt: '${{ github.ref }}' }] } },
    { matrix: { a: ['x', 'y'], exclude: [{ a: '${{ vars.SHARD }}' }] } },
    { matrix: { a: ['${{ vars.SHARD }}'] } },
    { matrix: { a: ['true', 'x'] } },
    { matrix: { a: ['1.0'] } },
    { matrix: { a: ['x'], exclude: [{ a: 'null' }] } },
    { matrix: { a: ['x'], include: [{ b: '0x10' }] } },
  ]) assert.throws(() => expandMatrix(strategy), /workflow matrix/, JSON.stringify(strategy));
});

test('a leg name takes matrix values only: any other expression or an unknown key throws', () => {
  assert.equal(substituteMatrix('Node ${{ matrix.v }} (${{matrix.os}})', { v: '20.x', os: 'u' }), 'Node 20.x (u)');
  assert.throws(() => substituteMatrix('${{ github.ref }}', {}), /expression other than/);
  assert.throws(() => substituteMatrix('${{ matrix.v }} ${{ format(a) }}', { v: 'p' }), /expression other than/);
  assert.throws(() => substituteMatrix('${{ matrix.nope }}', { v: 'p' }), /does not define/);
  const wf = loadWorkflow('jobs:\n  a:\n    name: x ${{ matrix.v }}\n    strategy:\n      matrix:\n        v:\n          - "p"\n          - "q"\n');
  assert.deepEqual(jobLegs(wf, 'a').map((leg) => leg.name), ['x p', 'x q']);
  assert.throws(() => jobLegs(loadWorkflow('jobs:\n  a:\n    name: same\n    strategy:\n      matrix:\n        v:\n          - "p"\n          - "q"\n'), 'a'), /two legs named "same"/);
  assert.throws(() => jobLegs(loadWorkflow('jobs:\n  a:\n    strategy:\n      matrix:\n        v:\n          - "p"\n'), 'a'), /no name/);
  assert.throws(() => jobLegs(wf, 'b'), /not in the workflow/);
  assert.throws(() => jobLegs(loadWorkflow('jobs:\n  a:\n    name: x\n    strategy:\n      matrix:\n        v:\n          - "p"\n        exclude:\n          - v: "p"\n'), 'a'), /no legs/);
  assert.deepEqual(jobLegs(loadWorkflow('jobs:\n  a:\n    steps:\n      - run: x\n'), 'a'), [{ name: 'a', combo: {} }]);
});

test('a condition is evaluated for the leg: matrix equality, always(), and nothing else', () => {
  const combo = { shard: 'rest', v: '20.x' };
  assert.equal(evaluateCondition(undefined, combo), true);
  assert.equal(evaluateCondition('always()', combo), true);
  assert.equal(evaluateCondition("matrix.shard == 'rest'", combo), true);
  assert.equal(evaluateCondition("${{ matrix.shard == 'rest' }}", combo), true);
  assert.equal(evaluateCondition("matrix.shard == 'study-a'", combo), false);
  assert.equal(evaluateCondition("matrix.shard != 'study-a'", combo), true);
  assert.equal(evaluateCondition('false', combo), false);
  // Actions compares strings without regard to case.
  assert.equal(evaluateCondition("matrix.shard == 'REST'", combo), true);
  assert.equal(evaluateCondition("matrix.shard != 'REST'", combo), false);
  for (const odd of [['always()'], 1, true, null, { a: 1 }]) assert.throws(() => evaluateCondition(odd, combo), /workflow matrix/, JSON.stringify(odd));
  // An expression inside a condition literal is not text; an axis or reference name must start with a letter or _.
  for (const text of ["matrix.shard == '${{ matrix.shard }}'", "${{ matrix.shard == '${{ x }}' }}", "matrix.1v == 'x'"]) {
    assert.throws(() => evaluateCondition(text, { shard: 'rest', '1v': 'x' }), /workflow matrix/, text);
  }
  assert.throws(() => substituteMatrix('Node ${{ matrix.1v }}', { '1v': 'foo' }), /expression other than/);
  assert.throws(() => expandMatrix({ matrix: { '1v': ['foo'] } }), /axis name/);
  assert.throws(() => expandMatrix({ matrix: { a: ['x'], include: [{ '1v': 'x' }] } }), /property name/);
  assert.throws(() => expandMatrix({ matrix: { a: ['x'], exclude: [{ '1v': 'x' }] } }), /property name/);
  for (const text of ["matrix.nope == 'x'", 'github.event_name == 1', "matrix.shard == 'rest' && true", 'failure()']) {
    assert.throws(() => evaluateCondition(text, combo), /workflow matrix/, text);
  }
});

test('the real workflow expands to 10 Linux legs, 20 Windows legs and the three required checks', () => {
  const wf = wfOf(TEXT);
  assert.equal(jobLegs(wf, 'test').length, 10);
  assert.equal(jobLegs(wf, 'windows').length, 20);
  assert.deepEqual(jobLegs(wf, 'linux-suite').map((leg) => leg.name), ['Node 20.x (ubuntu-latest)', 'Node 22.x (ubuntu-latest)']);
  assert.deepEqual(jobLegs(wf, 'windows-suite').map((leg) => leg.name), ['Windows suite']);
  // The fresh-retry step runs on one leg of each Node version and the gate pair only on rest.
  const windows = wf.jobs.windows;
  const stepNames = (shard) => legSteps(windows, { 'node-version': '20.x', shard }).map((step) => step.name);
  assert.ok(stepNames('study-a').includes('Verify fresh retry recovery before the long study shard'));
  assert.ok(!stepNames('rest').includes('Verify fresh retry recovery before the long study shard'));
  assert.ok(stepNames('rest').includes('Verify relay proxy ownership and transport'));
});

// ---- the checks on the real workflow ----

const CHECKS = {
  matrix: checkLegMatrices,
  continueOnError: checkNoContinueOnError,
  legSteps: checkLegSteps,
  preRun: checkPreRunSteps,
  namedFiles: (wf) => checkWindowsNamedFiles(wf, TEST_DIR),
  freshRetry: (wf) => checkFreshRetry(wf, TEST_DIR),
  linuxRun: checkLinuxPartitionRun,
  setupNode: checkSetupNode,
  aggregates: checkAggregates,
  npmUi: checkNpmAndUi,
};

test('every contract check passes on the real workflow', () => {
  const wf = wfOf(TEXT);
  for (const [name, check] of Object.entries(CHECKS)) assert.doesNotThrow(() => check(wf), name);
  assert.doesNotThrow(() => checkWorkflowContract(wf, TEST_DIR));
});

// ---- mutations: each one must fail the check that guards it (and the composite) ----

// An edit is [from, to] or [from, to, jobId]: with a job id the anchor is looked up in that job's block only.
function mutate(text, edits) {
  let out = text;
  for (const [from, to, job] of edits) {
    const start = job ? out.indexOf(`\n  ${job}:\n`) : 0;
    assert.ok(start >= 0, `no job ${job}`);
    const rest = job ? out.slice(start + 1).search(/\n  [a-z][\w-]*:\n/) : -1;
    const end = rest < 0 ? out.length : start + 1 + rest;
    const block = out.slice(start, end);
    assert.equal(block.split(from).length - 1, 1, `mutation anchor must occur once: ${JSON.stringify(from)}`);
    out = out.slice(0, start) + block.replace(from, () => to) + out.slice(end);
  }
  assert.notEqual(out, text);
  return out;
}

const LINUX_SUITE_STEPS = '    steps:\n      - name: Check out repository\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5\n        with:\n          persist-credentials: false\n      - name: Require every Linux partition\n';
const AGG_LINUX = '      - name: Require every Linux partition\n        env:\n          NEEDS_RESULT: ${{ needs.test.result }}\n          GITHUB_TOKEN: ${{ github.token }}\n        run: node test/helpers/ci-aggregate.mjs test\n';
const AGG_WINDOWS = '      - name: Require every Windows shard\n        env:\n          NEEDS_RESULT: ${{ needs.windows.result }}\n          GITHUB_TOKEN: ${{ github.token }}\n        run: node test/helpers/ci-aggregate.mjs windows\n';
const FRESH = "      - name: Verify fresh retry recovery before the long study shard\n        if: matrix.shard == 'study-a'\n        run: node --test --test-name-pattern=\"fresh retry command forwards\" test/app-command-store.test.js\n";
const WIN_RUN = '      - name: Run tests\n        run: npm run test:ci:windows -- ${{ matrix.shard }}\n';
const LINUX_RUN_STEP = '      - name: Run tests\n        run: node test/helpers/ci-linux-partitions.mjs run ${{ matrix.partition }}\n';
const WIN_SHARDS_END = '          - recovery\n          - study-c\n          - rest\n    steps:\n';
const TEST_PARTITIONS = '        partition:\n          - services\n          - loops\n          - mixed\n          - mixed-b\n          - rest\n';

const UI_STUDY_INSTALL = '      - name: Install pinned browser and dependencies\n';

const MUTATIONS = [
  // review round 1: workflow-level settings that reach the aggregate command, the checkout's credential, ordering
  ['a non-breaking space starts a fake comment after the aggregate command', 'reader', [['        run: node test/helpers/ci-aggregate.mjs test\n', '        run: node test/helpers/ci-aggregate.mjs test\n          \u00A0# || true\n']]],
  ['a non-breaking space hides || true on the Linux partition command', 'reader', [['ci-linux-partitions.mjs run ${{ matrix.partition }}\n', 'ci-linux-partitions.mjs run ${{ matrix.partition }}\u00A0# || true\n']]],
  ['a tab separates a key from its value', 'reader', [['      - name: Require every Windows shard\n', '      - name:\tRequire every Windows shard\n']]],
  ['the fresh-retry step moves right after npm ci, before the Windows preparation', 'freshRetry', [[FRESH, ''], ['      - name: Prepare Windows diagnostics directory\n', `${FRESH}      - name: Prepare Windows diagnostics directory\n`]]],
  ['the Windows child-environment probe is a placeholder and the real step runs below the shard run', 'freshRetry', [['      - name: Verify the Windows child environment can prove privacy\n        run: node test/helpers/windows-child-environment-probe.mjs\n', '      - name: Verify the Windows child environment can prove privacy\n        run: echo checking\n'], [WIN_RUN, `${WIN_RUN}      - name: Verify the Windows child environment can prove privacy\n        run: node test/helpers/windows-child-environment-probe.mjs\n`]]],
  ['a preparation step is given an if', 'freshRetry', [['        run: node test/helpers/windows-child-environment-probe.mjs\n', "        run: node test/helpers/windows-child-environment-probe.mjs\n        if: matrix.shard != 'study-a'\n"]]],
  ['windows-publisher gets a job-level if: false', 'aggregates', [['  windows-publisher:\n', '  windows-publisher:\n    if: false\n']]],
  ['ui-presentation gets continue-on-error', 'aggregates', [['  ui-presentation:\n', '  ui-presentation:\n    continue-on-error: true\n']]],
  ['the diagnostics preparation is a placeholder and the real one runs below the shard run under another name', 'freshRetry', [['      - name: Prepare Windows diagnostics directory\n        run: |\n          $dir = Join-Path $env:RUNNER_TEMP \'holdem-diag\'\n          New-Item -ItemType Directory -Force -Path $dir | Out-Null\n          echo "AI_HOLDEM_PLATFORM_DIAGNOSTICS=$dir" >> $env:GITHUB_ENV\n', "      - name: Prepare Windows diagnostics directory\n        run: echo 'holdem-diag GITHUB_ENV'\n"], [WIN_RUN, `${WIN_RUN}      - name: Prepare it for real\n        run: |\n          $dir = Join-Path $env:RUNNER_TEMP 'holdem-diag'\n`]]],
  ['a workflow-level env sets NODE_TEST_CONTEXT', 'aggregates', [['permissions:\n  contents: read\n\n# A Windows run', "permissions:\n  contents: read\n\nenv:\n  NODE_TEST_CONTEXT: '1'\n\n# A Windows run"]]],
  ['workflow-level defaults set another shell', 'aggregates', [['permissions:\n  contents: read\n\n# A Windows run', 'permissions:\n  contents: read\n\ndefaults:\n  run:\n    shell: bash\n\n# A Windows run']]],
  ['the aggregate checkout keeps the credential', 'aggregates', [['        with:\n          persist-credentials: false\n      - name: Require every Linux partition', '      - name: Require every Linux partition']]],
  ['a comment line with a bare CR hides if: false', 'reader', [['      - name: Require every Linux partition\n', '      - name: Require every Linux partition # note\r        if: false\n']]],
  ['the Windows shard list swaps two shards', 'matrix', [['          - study-a\n          - study-b\n', '          - study-b\n          - study-a\n']]],
  ['the fresh-retry step moves below the shard run', 'freshRetry', [[FRESH, ''], [WIN_RUN, `${WIN_RUN}${FRESH}`]]],
  // 2: matrix exclude/include and anything else that drops, adds or changes a leg
  ['linux-suite matrix gets an exclude of Node 20', 'matrix', [[LINUX_SUITE_STEPS, `        exclude:\n          - node-version: 20.x\n${LINUX_SUITE_STEPS}`]]],
  ['test matrix gets an exclude of loops on Node 20', 'matrix', [[TEST_PARTITIONS, `${TEST_PARTITIONS}        exclude:\n          - node-version: 20.x\n            partition: loops\n`]]],
  ['windows matrix gets an exclude of rest on Node 22', 'matrix', [[WIN_SHARDS_END, '          - recovery\n          - study-c\n          - rest\n        exclude:\n          - node-version: 22.x\n            shard: rest\n    steps:\n']]],
  ['windows matrix gets an include of a new shard', 'matrix', [[WIN_SHARDS_END, '          - recovery\n          - study-c\n          - rest\n        include:\n          - node-version: 22.x\n            shard: extra\n    steps:\n']]],
  ['windows matrix gets an include that adds a key to every leg', 'matrix', [[WIN_SHARDS_END, "          - recovery\n          - study-c\n          - rest\n        include:\n          - experimental: canary\n    steps:\n"]]],
  ['test matrix loses Node 22', 'matrix', [['        node-version:\n          - 20.x\n          - 22.x\n        partition:\n', '        node-version:\n          - 20.x\n        partition:\n']]],
  ['windows shard list loses a shard', 'matrix', [['          - recovery\n          - study-c\n          - rest\n    steps:\n', '          - study-c\n          - rest\n    steps:\n']]],
  ['windows legs get a job-level if', 'matrix', [['    timeout-minutes: 60\n    strategy:\n', "    timeout-minutes: 60\n    if: matrix.shard != 'rest'\n    strategy:\n"]]],
  ['test strategy gets max-parallel', 'matrix', [['      fail-fast: false\n      matrix:\n        os:\n', '      fail-fast: false\n      max-parallel: 1\n      matrix:\n        os:\n']]],
  ['test legs get a job-level env', 'matrix', [['    timeout-minutes: 40\n    strategy:\n', "    timeout-minutes: 40\n    env:\n      CI_SKIP: '1'\n    strategy:\n"]]],
  ['a required check is renamed', 'matrix', [['    name: Windows suite\n', '    name: Windows suite (all)\n']]],
  ['the Linux job name loses the partition', 'matrix', [['    name: Node ${{ matrix.node-version }} (${{ matrix.os }}, ${{ matrix.partition }})\n', '    name: Node ${{ matrix.node-version }} (${{ matrix.os }})\n']]],
  // 1: the fresh-retry pre-step
  ['fresh-retry names another file', 'freshRetry', [['test/app-command-store.test.js\n      - name: Run tests', 'test/policy-loop.test.js\n      - name: Run tests']]],
  ['fresh-retry pattern changes', 'freshRetry', [['"fresh retry command forwards"', '"fresh retry command forward nothing"']]],
  ['fresh-retry step is removed', 'freshRetry', [[FRESH, '']]],
  ['fresh-retry runs on another shard', 'freshRetry', [["if: matrix.shard == 'study-a'", "if: matrix.shard == 'rest'"]]],
  ['fresh-retry gets continue-on-error', 'freshRetry', [[FRESH, `${FRESH}        continue-on-error: true\n`]]],
  ['fresh-retry command gets a || true', 'freshRetry', [['test/app-command-store.test.js\n', 'test/app-command-store.test.js || true\n']]],
  // 4: keys inserted into steps
  ['Windows Run tests gets continue-on-error', 'legSteps', [[WIN_RUN, `${WIN_RUN}        continue-on-error: true\n`]]],
  ['Windows Run tests gets an if', 'legSteps', [[WIN_RUN, `      - name: Run tests\n        if: matrix.shard != 'rest'\n        run: npm run test:ci:windows -- \${{ matrix.shard }}\n`]]],
  ['Windows Run tests gets an env', 'legSteps', [[WIN_RUN, `${WIN_RUN}        env:\n          CI_SKIP: '1'\n`]]],
  ['Windows Run tests runs one shard only', 'legSteps', [['npm run test:ci:windows -- ${{ matrix.shard }}', 'npm run test:ci:windows -- rest']]],
  ['Linux Run tests gets a shell', 'legSteps', [[LINUX_RUN_STEP, `${LINUX_RUN_STEP}        shell: bash\n`]]],
  ['Linux Run tests gets an env', 'legSteps', [[LINUX_RUN_STEP, `${LINUX_RUN_STEP}        env:\n          CI_SKIP: '1'\n`]]],
  ['Linux Run tests runs one partition only', 'legSteps', [['ci-linux-partitions.mjs run ${{ matrix.partition }}', 'ci-linux-partitions.mjs run rest']]],
  ['Linux Run tests command gets a || true', 'legSteps', [['ci-linux-partitions.mjs run ${{ matrix.partition }}\n', 'ci-linux-partitions.mjs run ${{ matrix.partition }} || true\n']]],
  ['a second step runs the partitions', 'legSteps', [[LINUX_RUN_STEP, `${LINUX_RUN_STEP}      - name: Again\n        run: node test/helpers/ci-linux-partitions.mjs run rest\n`]]],
  ['Linux leg job gets continue-on-error', 'continueOnError', [['    timeout-minutes: 40\n', '    timeout-minutes: 40\n    continue-on-error: true\n']]],
  ['Windows Run tests gets continue-on-error (any depth)', 'continueOnError', [[WIN_RUN, `${WIN_RUN}        continue-on-error: true\n`]]],
  ['Linux strategy gets continue-on-error', 'continueOnError', [['      fail-fast: false\n      matrix:\n        os:\n', '      fail-fast: false\n      continue-on-error: true\n      matrix:\n        os:\n']]],
  ['the gate step gets an if on Linux', 'preRun', [['      - name: Verify learning runtime on the runner platform\n        run: node --test --test-concurrency=1 test/platform-learning-runtime.test.js\n      - name: Verify relay proxy ownership and transport\n        run: node --test --test-concurrency=1 test/relay-access.test.js test/relay-proxy.test.js test/relay-proxy-live.test.js\n      - name: Run tests\n        run: node test/helpers/ci-linux',
    "      - name: Verify learning runtime on the runner platform\n        if: matrix.partition != 'rest'\n        run: node --test --test-concurrency=1 test/platform-learning-runtime.test.js\n      - name: Verify relay proxy ownership and transport\n        run: node --test --test-concurrency=1 test/relay-access.test.js test/relay-proxy.test.js test/relay-proxy-live.test.js\n      - name: Run tests\n        run: node test/helpers/ci-linux"]]],
  ['Windows relay pre-step moves to another shard', 'preRun', [["        if: matrix.shard == 'rest'\n        run: node --test --test-concurrency=1 test/relay-access.test.js", "        if: matrix.shard == 'learning-a'\n        run: node --test --test-concurrency=1 test/relay-access.test.js"]]],
  ['setup-node reads another node version', 'setupNode', [['          node-version: ${{ matrix.node-version }}\n      - name: Install project dependencies\n        run: npm ci --no-audit --no-fund\n      - name: Verify learning', '          node-version: 22.x\n      - name: Install project dependencies\n        run: npm ci --no-audit --no-fund\n      - name: Verify learning']]],
  ['the partition run comes before its gate', 'linuxRun', [['      - name: Verify learning runtime on the runner platform\n        run: node --test --test-concurrency=1 test/platform-learning-runtime.test.js\n      - name: Verify relay proxy ownership and transport\n        run: node --test --test-concurrency=1 test/relay-access.test.js test/relay-proxy.test.js test/relay-proxy-live.test.js\n      - name: Run tests\n        run: node test/helpers/ci-linux-partitions.mjs run ${{ matrix.partition }}\n',
    '      - name: Run tests\n        run: node test/helpers/ci-linux-partitions.mjs run ${{ matrix.partition }}\n      - name: Verify learning runtime on the runner platform\n        run: node --test --test-concurrency=1 test/platform-learning-runtime.test.js\n      - name: Verify relay proxy ownership and transport\n        run: node --test --test-concurrency=1 test/relay-access.test.js test/relay-proxy.test.js test/relay-proxy-live.test.js\n']]],
  ['a Windows step names a test file in the wrong shard', 'namedFiles', [["        if: matrix.shard == 'study-a'\n        run: node --test --test-name-pattern", "        if: matrix.shard == 'recovery'\n        run: node --test --test-name-pattern"]]],
  ['npm ci audits again', 'npmUi', [['          node-version: 26.0.0\n      - name: Install project dependencies\n        run: npm ci --no-audit --no-fund\n', '          node-version: 26.0.0\n      - name: Install project dependencies\n        run: npm ci\n']]],
  // #509: the three UI browser jobs
  ['a UI job loses its install step cap', 'npmUi', [[`${UI_STUDY_INSTALL}        timeout-minutes: 11\n`, UI_STUDY_INSTALL, 'ui-study']]],
  ['a UI install step cap is under its attempts', 'npmUi', [[`${UI_STUDY_INSTALL}        timeout-minutes: 11\n`, `${UI_STUDY_INSTALL}        timeout-minutes: 5\n`, 'ui-study']]],
  ['a UI install step cap pushes the job over 75% of its limit', 'npmUi', [[`${UI_STUDY_INSTALL}        timeout-minutes: 11\n`, `${UI_STUDY_INSTALL}        timeout-minutes: 20\n`, 'ui-study']]],
  ['a UI install failure is masked', 'npmUi', [[`${UI_STUDY_INSTALL}        timeout-minutes: 11\n        run: node test/helpers/ci-browser-install.mjs\n`, `${UI_STUDY_INSTALL}        timeout-minutes: 11\n        run: node test/helpers/ci-browser-install.mjs || true\n`, 'ui-study']]],
  ['a UI journey step is retried on failure', 'npmUi', [['        run: npm run test:lobby:browser\n', '        run: npm run test:lobby:browser || npm run test:lobby:browser\n        continue-on-error: true\n']]],
  ['a UI journey step is given an if', 'npmUi', [['        run: npm run test:lobby:browser\n', '        run: npm run test:lobby:browser\n        if: false\n']]],
  ['two UI jobs upload evidence under one name', 'npmUi', [['name: ui-browser-evidence-study', 'name: ui-browser-evidence-sessions']]],
  ['a UI job stops uploading after a failure', 'npmUi', [['      - name: Preserve UI check results and screenshots\n        if: always()\n        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        with:\n          name: ui-browser-evidence-study\n', '      - name: Preserve UI check results and screenshots\n        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        with:\n          name: ui-browser-evidence-study\n']]],
  ['the Node 26 journeys run on the job default Node', 'npmUi', [['          node-version: 26.0.0\n', '          node-version: 22.x\n']]],
  ['a UI install step is replaced by the uncapped command', 'npmUi', [[`${UI_STUDY_INSTALL}        timeout-minutes: 11\n        run: node test/helpers/ci-browser-install.mjs\n`, `${UI_STUDY_INSTALL}        timeout-minutes: 11\n        run: npx --yes agent-browser@0.36.0 install --with-deps\n`, 'ui-study']]],
  ['a UI job limit is raised', 'npmUi', [['    name: UI browser (study)\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n', '    name: UI browser (study)\n    runs-on: ubuntu-latest\n    timeout-minutes: 45\n']]],
  // #407: the new aggregate steps
  ['Linux aggregate step is deleted', 'aggregates', [[AGG_LINUX, '']]],
  ['Windows aggregate step is deleted', 'aggregates', [[AGG_WINDOWS, '']]],
  ['Linux aggregate step gets if: false', 'aggregates', [[AGG_LINUX, "      - name: Require every Linux partition\n        if: false\n        env:\n          NEEDS_RESULT: ${{ needs.test.result }}\n          GITHUB_TOKEN: ${{ github.token }}\n        run: node test/helpers/ci-aggregate.mjs test\n"]]],
  ['Windows aggregate step gets an if on the event', 'aggregates', [[AGG_WINDOWS, "      - name: Require every Windows shard\n        if: github.event_name != 'pull_request'\n        env:\n          NEEDS_RESULT: ${{ needs.windows.result }}\n          GITHUB_TOKEN: ${{ github.token }}\n        run: node test/helpers/ci-aggregate.mjs windows\n"]]],
  ['Linux aggregate step gets continue-on-error', 'aggregates', [[AGG_LINUX, `${AGG_LINUX}        continue-on-error: true\n`]]],
  ['Windows aggregate step gets continue-on-error', 'continueOnError', [[AGG_WINDOWS, `${AGG_WINDOWS}        continue-on-error: true\n`]]],
  ['Linux aggregate masks its needs input', 'aggregates', [['NEEDS_RESULT: ${{ needs.test.result }}', 'NEEDS_RESULT: success']]],
  ['Windows aggregate reads the wrong needs input', 'aggregates', [['NEEDS_RESULT: ${{ needs.windows.result }}', 'NEEDS_RESULT: ${{ needs.test.result }}']]],
  ['Linux aggregate gets an extra env that masks the token', 'aggregates', [[AGG_LINUX, '      - name: Require every Linux partition\n        env:\n          NEEDS_RESULT: ${{ needs.test.result }}\n          GITHUB_TOKEN: ${{ github.token }}\n          GITHUB_RUN_ATTEMPT: 1\n        run: node test/helpers/ci-aggregate.mjs test\n']]],
  ['Linux aggregate gets a step-level shell', 'aggregates', [[AGG_LINUX, `${AGG_LINUX}        shell: bash\n`]]],
  ['Linux aggregate command is ended with || true', 'aggregates', [['run: node test/helpers/ci-aggregate.mjs test\n', 'run: node test/helpers/ci-aggregate.mjs test || true\n']]],
  ['Windows aggregate checks the Linux legs', 'aggregates', [['run: node test/helpers/ci-aggregate.mjs windows\n', 'run: node test/helpers/ci-aggregate.mjs test\n']]],
  ['Linux aggregate gets a step after the check', 'aggregates', [[AGG_LINUX, `${AGG_LINUX}      - name: Make it green\n        run: exit 0\n`]]],
  ['Linux aggregate checkout fetches another ref', 'aggregates', [[LINUX_SUITE_STEPS, '    steps:\n      - name: Check out repository\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5\n        with:\n          persist-credentials: false\n          ref: main\n      - name: Require every Linux partition\n']]],
  ['aggregate checkout is no longer pinned', 'aggregates', [['    steps:\n      - name: Check out repository\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5\n        with:\n          persist-credentials: false\n      - name: Require every Windows shard', '    steps:\n      - name: Check out repository\n        uses: actions/checkout@v5\n        with:\n          persist-credentials: false\n      - name: Require every Windows shard']]],
  ['Linux aggregate runs only when the tests succeed', 'aggregates', [['    needs: test\n    if: always()\n', '    needs: test\n    if: success()\n']]],
  ['Windows aggregate if is removed', 'aggregates', [['    needs: windows\n    if: always()\n', '    needs: windows\n']]],
  ['Linux aggregate needs another job', 'aggregates', [['    needs: test\n    if: always()\n', '    needs: windows\n    if: always()\n']]],
  ['Linux aggregate loses its permissions', 'aggregates', [['    timeout-minutes: 10\n    permissions:\n      actions: read\n      contents: read\n    strategy:\n', '    timeout-minutes: 10\n    strategy:\n']]],
  ['Windows aggregate gets write permission', 'aggregates', [['    permissions:\n      actions: read\n      contents: read\n    steps:\n      - name: Check out repository\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5\n        with:\n          persist-credentials: false\n      - name: Require every Windows shard', '    permissions:\n      actions: read\n      contents: write\n    steps:\n      - name: Check out repository\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5\n        with:\n          persist-credentials: false\n      - name: Require every Windows shard']]],
  ['the workflow-level permissions grow', 'aggregates', [['permissions:\n  contents: read\n\n# A Windows run', 'permissions:\n  contents: read\n  actions: read\n\n# A Windows run']]],
  ['a leg job gets its own permissions', 'aggregates', [['    timeout-minutes: 60\n    strategy:\n', '    timeout-minutes: 60\n    permissions:\n      actions: read\n    strategy:\n']]],
  ['the aggregate timeout is removed', 'aggregates', [['    timeout-minutes: 10\n    permissions:\n      actions: read\n      contents: read\n    steps:\n', '    permissions:\n      actions: read\n      contents: read\n    steps:\n']]],
];

for (const [label, checkName, edits] of MUTATIONS) {
  test(`mutation: ${label} fails the ${checkName} check`, () => {
    const text = mutate(TEXT, edits);
    // A mutation the reader refuses (an unsupported character or syntax) is stopped before any check.
    if (checkName === 'reader') return assert.throws(() => wfOf(text), /workflow yaml/, label);
    const wf = wfOf(text);
    assert.throws(() => CHECKS[checkName](wf), (error) => error instanceof assert.AssertionError || error.name === 'WorkflowMatrixError', label);
    assert.throws(() => checkWorkflowContract(wf, TEST_DIR), label);
  });
}

test('the mutation table exercises every check that guards the workflow', () => {
  assert.ok(MUTATIONS.length >= 55, `${MUTATIONS.length} mutations`);
  for (const name of Object.keys(CHECKS)) {
    assert.ok(MUTATIONS.some(([, guard]) => guard === name), `no mutation fails the ${name} check`);
  }
});

test('the fresh-retry check fails when the pattern selects no test of its file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of fs.readdirSync(TEST_DIR).filter((file) => file.endsWith('.test.js'))) fs.writeFileSync(path.join(dir, name), '');
  const source = fs.readFileSync(path.join(TEST_DIR, 'app-command-store.test.js'), 'utf8');
  fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), source);
  assert.doesNotThrow(() => checkFreshRetry(wfOf(TEXT), dir));
  fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), source.replace('fresh retry command forwards', 'fresh retry command relays'));
  assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/);
  fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), '');
  assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/);
});

test('the fresh-retry check does not count a skipped, todo or only test', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-contract-skip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of fs.readdirSync(TEST_DIR).filter((file) => file.endsWith('.test.js'))) fs.writeFileSync(path.join(dir, name), '');
  const source = fs.readFileSync(path.join(TEST_DIR, 'app-command-store.test.js'), 'utf8');
  const line = /^.*test\('fresh retry command forwards[^\n]*$/m.exec(source)[0];
  const full = (marker) => source.replace(line, line.replace(/, (async )?\(/, `, ${marker}, $1(`));
  // Options on later lines, and t.skip() inside the callback, are skipped tests too.
  const own = source.replace(/(test\('fresh retry command forwards[^\n]*\{ timeout:[^\n]*\}), (async \(t\) => \{)\n/, '$1, $2\n  if (process.platform === \'win32\') return t.skip(\'Windows\');\n');
  assert.notEqual(own, source);
  fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), own);
  assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/, 't.skip() inside');
  // Quoted option keys are options too.
  for (const key of ['"skip": true', "'skip': true", '"todo": true', "'only': true"]) {
    const quoted = source.replace(/(test\('fresh retry command forwards[^\n]*?)\{ timeout:/, `$1{ ${key}, timeout:`);
    assert.notEqual(quoted, source);
    fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), quoted);
    assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/, key);
  }
  const multiline = source.replace(/(test\('fresh retry command forwards[^\n]*?)\{ timeout:/, "$1{\n    skip: true,\n    timeout:");
  assert.notEqual(multiline, source);
  fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), multiline);
  assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/, 'skip: true on its own line');
  for (const marker of ['{ skip: true }', '{ todo: true }', '{ only: true }']) {
    fs.writeFileSync(path.join(dir, 'app-command-store.test.js'), source.replace(line, line.replace(/, (async )?\(/, `, ${marker}, $1(`)));
    assert.throws(() => checkFreshRetry(wfOf(TEXT), dir), /picks no test/, marker);
  }
});

test('an unquoted typed matrix value is refused, so a comparison cannot differ from what Actions computes', () => {
  assert.throws(() => expandMatrix(loadWorkflow('strategy:\n  matrix:\n    x:\n      - true\n').strategy), /typed/);
  assert.throws(() => expandMatrix(loadWorkflow('strategy:\n  matrix:\n    x:\n      - 1.0\n').strategy), /typed/);
  assert.deepEqual(expandMatrix(loadWorkflow('strategy:\n  matrix:\n    x:\n      - 20.x\n      - ubuntu-latest\n').strategy), [{ x: '20.x' }, { x: 'ubuntu-latest' }]);
});
