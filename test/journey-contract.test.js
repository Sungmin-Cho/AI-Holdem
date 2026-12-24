import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readWorkflow, UI_JOBS } from './helpers/workflow-contract.mjs';

const journeys = fs.readdirSync(new URL('./browser/', import.meta.url)).filter(name => name.endsWith('-journey.mjs'));
test('all seven required browser journeys exist', () => {
  const required = ['fresh-session', 'learning', 'lobby-session', 'multiplayer', 'recovery-exit', 'spectator', 'ui-presentation'];
  for (const name of required) assert.ok(journeys.includes(`${name}-journey.mjs`), `${name} journey is missing`);
});
for (const name of journeys) {
  test(`${name}: required checks and executable self-test controls`, async () => {
    const module = await import(`./browser/${name}`);
    const required = module.requiredJourneyChecks;
    assert.ok(Array.isArray(required) && required.length > 0);
    assert.equal(new Set(required).size, required.length);
    const source = fs.readFileSync(new URL(`./browser/${name}`, import.meta.url), 'utf8');
    assert.match(source, /selfTestJourney\(requiredJourneyChecks/);
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const run = (...args) => spawnSync(process.execPath, [`test/browser/${name}`, '--self-test', ...args], { env, encoding: 'utf8', timeout: 30000 });
    const control = run();
    assert.equal(control.status, 0, control.error?.message || control.stderr);
    for (const check of required.slice(0, 1)) {
      const omitted = run('--omit', check);
      assert.notEqual(omitted.status, 0);
      assert.ok(omitted.stderr.includes(`MISSING_REQUIRED_CHECKS: ${check}`), omitted.stderr);
    }
    if (name === 'learning-journey.mjs') {
      assert.match(source, /else if \(direct[^]*finishJourney\(\{ required: requiredJourneyChecks, recorded: result.checks.map/);
    } else {
      assert.match(source, /\n  }\n  finishJourney\(\{ required: requiredJourneyChecks, recorded: checks, failure }\);\n}/);
    }
  });
}
test('shared completion prioritizes the original failure and rejects omissions', async () => {
  const { finishJourney } = await import('./browser/journey-exit.mjs');
  assert.doesNotThrow(() => finishJourney({ required: ['a'], recorded: ['a'] }));
  assert.throws(() => finishJourney({ required: ['a', 'b'], recorded: ['a'] }), /MISSING_REQUIRED_CHECKS: b/);
  const failure = new Error('original failure');
  assert.throws(() => finishJourney({ required: ['a'], recorded: [], failure }), error => error === failure);
});
test('UI browser CI executes every journey exactly once across its jobs', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const wf = readWorkflow(root);
  const scripts = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).scripts;
  const expand = (run) => run.replace(/npm run ([\w:]+)/g, (_, name) => scripts[name] || '');
  const commands = [];
  for (const id of UI_JOBS) {
    const steps = wf.jobs[id].steps;
    assert.doesNotMatch(JSON.stringify(wf.jobs[id]), /continue-on-error/, id);
    assert.deepEqual(steps.filter((step) => step.if !== undefined).map((step) => step.if), ['always()'], `${id}: conditions`);
    for (const step of steps.filter((step) => typeof step.run === 'string')) commands.push(expand(step.run));
  }
  for (const line of commands.filter((line) => line.includes('test/browser/'))) {
    assert.doesNotMatch(line, /\|\||;|&&/, 'journey failures must propagate');
  }
  // #509: each job prepares its own protected default store before its first journey.
  for (const id of UI_JOBS) {
    const runs = wf.jobs[id].steps.filter((step) => typeof step.run === 'string').map((step) => expand(step.run));
    const made = runs.indexOf('mkdir -p "$GITHUB_WORKSPACE/game"');
    assert.ok(made >= 0 && made < runs.findIndex((line) => line.includes('test/browser/')), `${id}: the store is prepared before the journeys`);
  }
  // A journey step runs the real checks: no self-test controls, and the presentation checks in CI mode.
  for (const line of commands.filter((line) => line.includes('test/browser/'))) assert.doesNotMatch(line, /--self-test|--omit/);
  // Every journey but the presentation checks is told where its evidence goes; most stop without it.
  for (const line of commands.filter((line) => line.includes('test/browser/') && !line.includes('/ui-presentation-journey.mjs '))) {
    assert.match(line, / --out-dir output\//, line);
  }
  assert.ok(commands.includes('node test/browser/ui-presentation-journey.mjs -- --ci'));
  // The journeys of one job share an artifact, so each writes into its own directory of the uploaded folder.
  for (const id of UI_JOBS) {
    const dirs = wf.jobs[id].steps.filter((step) => typeof step.run === 'string').map((step) => expand(step.run))
      .filter((line) => line.includes('test/browser/')).map((line) => line.match(/--out-dir (\S+)/)?.[1] ?? 'output/playwright/ui-journey');
    for (const dir of dirs) assert.match(dir, /^output\/playwright\/ui-journey(\/[\w-]+)?$/, `${id}: ${dir}`);
    assert.equal(new Set(dirs).size, dirs.length, `${id}: one evidence directory per journey`);
  }
  assert.ok(commands.some((line) => line.includes('--user-store-dir "$GITHUB_WORKSPACE/game"')));
  for (const name of journeys) {
    assert.equal(commands.filter((line) => line.startsWith(`node test/browser/${name} `)).length, 1, `${name}: runs in browser CI`);
  }
});

test('cleanup runs every step and preserves the original error', async () => {
  const { cleanupJourney } = await import('./browser/journey-exit.mjs');
  const original = new Error('original');
  const closed = [];
  const steps = [() => { closed.push('app'); throw new Error('close'); },
    () => { closed.push('study'); throw new Error('stop'); }, () => { closed.push('workspace'); }];
  const result = await cleanupJourney({ steps, failure: original });
  assert.equal(result.failure, original);
  assert.equal(result.errors.length, 2);
  assert.deepEqual(closed, ['app', 'study', 'workspace']);
  const first = await cleanupJourney({ steps });
  assert.equal(first.failure.message, 'close');
});

test('self-test rejects unknown or missing omitted checks', async () => {
  const { selfTestJourney } = await import('./browser/journey-exit.mjs');
  assert.throws(() => selfTestJourney(['a'], ['--self-test','--omit']), /UNKNOWN_REQUIRED_CHECK/);
  assert.throws(() => selfTestJourney(['a'], ['--self-test','--omit','b']), /UNKNOWN_REQUIRED_CHECK/);
  assert.equal(selfTestJourney(['a'], []), false);
});
