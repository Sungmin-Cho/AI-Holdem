// Solver lab journey: a turn spot is made and solved by the real study server and its real worker thread, solved
// further, and walked through down to a river decision in a real browser; then a flop of the smallest tree, started once
// what it takes was shown, and read down to a turn decision.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';

export const requiredJourneyChecks = Object.freeze([
  'lab-form-ready',
  'solve-finishes',
  'root-strategy-shown',
  'solve-goes-on',
  'root-strategy-shown-after-more',
  'node-after-an-action',
  'river-card-dealt',
  'river-decision-shown',
  'flop-estimate-shown',
  'flop-solve-finishes',
  'flop-turn-decision-shown',
  'no-uncaught-errors',
  'owned-cleanup',
]);

const BOARD = 'Ks 9d 4c 7h';
const FLOP_BOARD = 'Ks 9d 4c';

// One read of what the page shows of the solve and of the node.
const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const line = text('#solve-line');
  const [, done] = /반복 (\\d+)/.exec(line) ?? [];
  return { form: q('#spot-form')?.hidden === false && q('#f-tree').options.length > 0, status: text('#lab-status'), error: text('#f-board-error'), line,
    iteration: done === undefined ? null : Number(done), running: line.startsWith('푸는 중'), more: q('#solve-more')?.hidden === false && !q('#solve-more').disabled,
    head: text('#lab-view .lab-node .lab-node-head'), crumbs: [...document.querySelectorAll('#lab-view .lab-crumbs button')].map((node) => node.textContent),
    actions: [...document.querySelectorAll('#lab-view .lab-node .lab-action')].map((node) => [node.querySelector('.lab-action-label').textContent, node.querySelector('.lab-action-share').textContent]),
    cards: document.querySelectorAll('#lab-view .lab-picker button').length, cells: document.querySelectorAll('#lab-view .lab-node [data-lab-cell]').length,
    estimate: q('#flop-panel')?.hidden === false ? text('#flop-estimate') : '', mayStart: q('#flop-solve')?.hidden === false && !q('#flop-solve').disabled };
})())`;
const total = (actions) => actions.reduce((sum, [, share]) => sum + Number.parseFloat(share), 0);
const isStrategy = (ui) => ui.actions.length > 1 && ui.cells > 0 && Math.abs(total(ui.actions) - 100) < 0.5;

export async function runLabJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-${randomUUID()}`;
  const token = randomBytes(16).toString('hex');
  const redact = (text) => String(text ?? '').replaceAll(token, '[redacted]');
  let workspace; let server; let browserStarted = false; let failure;
  async function browser(args) {
    const receipt = await runOwnedCommand('npx', ['--yes', 'agent-browser@0.36.0', '--session', session, '--json', ...args], { timeoutMs: 45_000 });
    assert.equal(receipt.exitCode, 0, `agent-browser ${args[0]} failed (timeout=${receipt.timedOut}): ${redact(receipt.stdout).slice(0, 2000)}`);
    const response = JSON.parse(receipt.stdout);
    assert.notEqual(response.success, false, 'browser command rejected');
    return response.data;
  }
  const evaluate = async (expression) => { const data = await browser(['eval', expression]); return data?.result ?? data; };
  const ui = async () => JSON.parse(await evaluate(UI_EXPRESSION));
  // The page waits 40 seconds for an answer, and a question can stand behind another: longer than both.
  async function waitUi(accept, label, timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    let value;
    for (;;) {
      value = await ui();
      if (accept(value)) return value;
      if (Date.now() >= deadline) throw new Error(`${label} timed out: ${JSON.stringify(value).slice(0, 800)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const check = (name, details) => {
    assert.ok(requiredJourneyChecks.includes(name), `unknown journey check: ${name}`);
    assert.equal(checks.includes(name), false, `duplicate journey check: ${name}`);
    checks.push(name); evidence[name] = details;
  };
  // Presses the button of the first action whose label matches.
  const descend = (pattern) => evaluate(`(() => { for (const item of document.querySelectorAll('#lab-view .lab-node .lab-action')) {
    if (!${pattern}.test(item.querySelector('.lab-action-label').textContent)) continue; item.querySelector('button').click(); return true; } return false; })()`);
  // A solve may take its own time limit (two minutes) on a slow host, and the page asks once a second.
  const SOLVE_MS = 180_000;
  try {
    workspace = createBrowserWorkspace();
    server = await startDrillServer({ storeDir: workspace.root, token });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    const ready = await waitUi((value) => value.form, 'the form with its choices');
    check('lab-form-ready', { status: ready.status });

    await evaluate(`(() => { const set = (id, value) => { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); };
      set('#f-street', 'turn'); set('#f-tree', 'light'); const random = document.querySelector('#f-random'); random.checked = false; random.dispatchEvent(new Event('change'));
      document.querySelector('#f-board').value = ${JSON.stringify(BOARD)}; return true; })()`);
    await browser(['click', '#spot-submit']);
    const solved = await waitUi((value) => value.more && value.iteration > 0 && isStrategy(value), 'the solve and its first node', SOLVE_MS);
    assert.equal(solved.running, false);
    check('solve-finishes', { line: solved.line });
    check('root-strategy-shown', { head: solved.head, actions: solved.actions });

    await browser(['click', '#solve-more']);
    const further = await waitUi((value) => value.more && value.iteration > solved.iteration && isStrategy(value), 'the solve taken further', SOLVE_MS);
    check('solve-goes-on', { from: solved.iteration, to: further.iteration, line: further.line });
    check('root-strategy-shown-after-more', { actions: further.actions });

    // Check, check: the turn is over and a river card is to be dealt.
    assert.equal(await descend('/체크/'), true, 'a check at the root');
    const second = await waitUi((value) => value.crumbs.length === 2 && isStrategy(value) && value.head !== further.head, 'the node after a check');
    check('node-after-an-action', { head: second.head, actions: second.actions });
    assert.equal(await descend('/체크/'), true, 'a check behind');
    const picker = await waitUi((value) => value.cards > 0, 'the river cards');
    assert.equal(picker.cards, 48);
    check('river-card-dealt', { cards: picker.cards });
    // Found and pressed in one step: the page draws the picker anew while it checks that answers may be shown.
    assert.equal(await evaluate(`(() => { const card = document.querySelector('#lab-view .lab-picker button'); card?.click(); return Boolean(card); })()`), true, 'a river card');
    const river = await waitUi((value) => value.crumbs.length === 4 && isStrategy(value), 'the river decision');
    check('river-decision-shown', { head: river.head, crumbs: river.crumbs, actions: river.actions });
    await browser(['screenshot', path.join(outDir, 'river-decision.png')]);

    // A flop is not solved as it is made: what it takes is shown first.
    await evaluate(`(() => { const set = (id, value) => { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); };
      set('#f-street', 'flop'); set('#f-depth', '5'); set('#f-tree', 'minimal'); document.querySelector('#f-board').value = ${JSON.stringify(FLOP_BOARD)}; return true; })()`);
    await browser(['click', '#spot-submit']);
    const made = await waitUi((value) => value.mayStart && /메모리/.test(value.estimate), 'the flop spot and what it takes');
    assert.equal(made.actions.length, 0, 'nothing of the turn solve is on screen');
    check('flop-estimate-shown', { estimate: made.estimate });
    await browser(['click', '#flop-solve']);
    const flop = await waitUi((value) => value.more && value.iteration > 0 && value.crumbs.length === 1 && isStrategy(value), 'the flop solve and its first node', SOLVE_MS);
    check('flop-solve-finishes', { line: flop.line, head: flop.head, actions: flop.actions });
    assert.equal(await descend('/체크/'), true, 'a check on the flop');
    await waitUi((value) => value.crumbs.length === 2 && isStrategy(value), 'the flop after a check');
    assert.equal(await descend('/체크/'), true, 'a check behind on the flop');
    assert.equal((await waitUi((value) => value.cards > 0, 'the turn cards')).cards, 49);
    assert.equal(await evaluate(`(() => { const card = document.querySelector('#lab-view .lab-picker button'); card?.click(); return Boolean(card); })()`), true, 'a turn card');
    const turn = await waitUi((value) => value.crumbs.length === 4 && isStrategy(value), 'the turn decision');
    check('flop-turn-decision-shown', { head: turn.head, crumbs: turn.crumbs, actions: turn.actions });
    await browser(['screenshot', path.join(outDir, 'flop-turn-decision.png')]);

    const errors = await browser(['errors']);
    assert.deepEqual(errors?.errors, []);
    check('no-uncaught-errors', {});
  } catch (error) { failure = error; }
  finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      async () => { if (browserStarted) await browser(['close']); },
      async () => { if (server) await server.close(); },
      () => { workspace?.close(); },
    ] });
    failure = cleanup.failure;
    if (!cleanup.errors.length) checks.push('owned-cleanup');
    try { finishJourney({ required: requiredJourneyChecks, recorded: checks, failure }); }
    catch (error) { failure = error; }
    fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ schemaVersion: 1, pass: !failure, checks, evidence,
      cleanupErrors: cleanup.errors.map((error) => redact(error.message)), error: failure ? redact(failure.message) : undefined,
      node: process.version, browser: 'agent-browser@0.36.0' }, null, 2)}\n`, { mode: 0o600 });
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}

if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!selfTestJourney(requiredJourneyChecks)) {
    const index = process.argv.indexOf('--out-dir');
    const outDir = index < 0 ? null : process.argv[index + 1];
    if (!outDir) throw new Error('--out-dir required');
    await runLabJourney(path.resolve(outDir));
    console.log('Solver lab browser journey PASS');
  }
}
