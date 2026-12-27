// Solver lab views journey (#445 PR-D), on the real study server, its real solver child and a real browser:
//   the views  a river spot solved, its node read as EV and as equity, and the range filtered by a hand category;
//   the trainer of a flop  a flop of the smallest tree solved, a question of it dealt on the trainer tab and answered;
//   a played hand's flop decision  a scripted 40BB hand in the store, its flop decision listed, made into a spot of the
//              smallest tree, solved for a while, stopped, and the host's own action compared with the solution.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { LAB_EQUITY_NOTE_KO, LAB_EV_NOTE_KO } from '../../server/drill-public/lab-format.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { playScriptedHands } from '../helpers/solver-replay-fixture.mjs';

export const requiredJourneyChecks = Object.freeze([
  'lab-form-ready',
  'river-solve-finishes',
  'ev-view-shown',
  'equity-view-shown',
  'category-filter-picked',
  'flop-solve-finishes',
  'flop-question-dealt',
  'flop-question-answered',
  'played-flop-decision-listed',
  'played-flop-estimate-shown',
  'played-flop-compared',
  'no-uncaught-errors',
  'owned-cleanup',
]);

const RIVER_BOARD = 'Ks 9d 4c 7h 2s';
const FLOP_BOARD = 'Ks 9d 4c';
// 40BB (blinds 25/50): BTN opens to 2.5BB and BB calls; on the flop BB checks and the host bets 1.8BB, BB calls; then checks.
const PLAYED = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['check']] } } };

// One read of what the page shows.
const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const line = text('#solve-line');
  const [, done] = /반복 (\\d+)/.exec(line) ?? [];
  const view = q('#lab-view');
  return { form: q('#spot-form')?.hidden === false && q('#f-tree').options.length > 0, formReady: (q('#f-tree')?.options.length ?? 0) > 0,
    status: text('#lab-status'), line, view: view?.textContent ?? '',
    iteration: done === undefined ? null : Number(done), running: line.startsWith('푸는 중'), more: q('#solve-more')?.hidden === false && !q('#solve-more').disabled,
    head: text('#lab-view .lab-node .lab-node-head'),
    segments: [...document.querySelectorAll('#lab-view .ui-segmented button')].map((node) => [node.textContent, node.getAttribute('aria-pressed')]),
    filters: [...document.querySelectorAll('#lab-view .lab-filter')].map((node) => [node.textContent, node.getAttribute('aria-pressed')]),
    actions: [...document.querySelectorAll('#lab-view .lab-node .lab-action')].map((node) => [node.querySelector('.lab-action-label').textContent, node.querySelector('.lab-action-share').textContent]),
    cells: document.querySelectorAll('#lab-view .lab-node [data-lab-cell]').length,
    choices: [...document.querySelectorAll('#lab-view .lab-choices button')].map((node) => [node.textContent, node.disabled]),
    flopHand: q('#flop-hand-panel')?.hidden === false ? [...document.querySelectorAll('#flop-hand-panel button')].map((node) => [node.textContent, node.disabled]) : null,
    estimate: q('#flop-panel')?.hidden === false ? text('#flop-estimate') : '', mayStart: q('#flop-solve')?.hidden === false && !q('#flop-solve').disabled,
    mayStop: q('#solve-stop')?.hidden === false && !q('#solve-stop').disabled,
    occupied: q('#occupied')?.hidden === false && q('#occupied-replace')?.disabled === false };
})())`;
const total = (actions) => actions.reduce((sum, [, share]) => sum + Number.parseFloat(share), 0);
const isStrategy = (ui) => ui.actions.length > 1 && ui.cells > 0 && Math.abs(total(ui.actions) - 100) < 0.5;
const pressed = (ui, list, label) => ui[list].some(([text, on]) => text === label && on === 'true');

export async function runLabViewsJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-views-${randomUUID()}`;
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
      if (Date.now() >= deadline) throw new Error(`${label} timed out: ${JSON.stringify({ ...value, view: value.view.slice(0, 400) }).slice(0, 1200)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const check = (name, details) => {
    assert.ok(requiredJourneyChecks.includes(name), `unknown journey check: ${name}`);
    assert.equal(checks.includes(name), false, `duplicate journey check: ${name}`);
    checks.push(name); evidence[name] = details;
  };
  // A button that stands across the lower edge of the window is pressed at its middle, below the edge, where nothing hears it: it is
  // brought into the window first.
  const click = async (selector) => { await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center' })`); await browser(['click', selector]); };
  // Presses the first button under `selector` whose text matches (found and pressed in one step: the page may draw it anew).
  const press = (selector, pattern) => evaluate(`(() => { for (const node of document.querySelectorAll(${JSON.stringify(selector)})) {
    if (!${pattern}.test(node.textContent) || node.disabled) continue; node.click(); return true; } return false; })()`);
  const pressExact = (selector, label) => evaluate(`(() => { for (const node of document.querySelectorAll(${JSON.stringify(selector)})) {
    if (node.textContent !== ${JSON.stringify(label)} || node.disabled) continue; node.click(); return true; } return false; })()`);
  const setForm = (fields) => evaluate(`(() => { const set = (id, value) => { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); };
    for (const [id, value] of ${JSON.stringify(Object.entries(fields))}) set(id, value); return true; })()`);
  const SOLVE_MS = 180_000;
  try {
    workspace = createBrowserWorkspace();
    const game = await playScriptedHands(workspace.root, { startStack: 2000, hands: [PLAYED] });
    server = await startDrillServer({ storeDir: workspace.root, token });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    const ready = await waitUi((value) => value.form, 'the form with its choices');
    check('lab-form-ready', { status: ready.status });

    // The views: a river node's strategy, what each hand is worth there, what it holds against the other range, and a category.
    await setForm({ '#f-street': 'river', '#f-tree': 'light' });
    await evaluate(`(() => { const random = document.querySelector('#f-random'); random.checked = false; random.dispatchEvent(new Event('change'));
      document.querySelector('#f-board').value = ${JSON.stringify(RIVER_BOARD)}; return true; })()`);
    await click('#spot-submit');
    const river = await waitUi((value) => value.more && value.iteration > 0 && isStrategy(value), 'the river solve and its first node', SOLVE_MS);
    assert.deepEqual(river.segments.map(([text]) => text), ['전략', 'EV', '에퀴티', '상대 레인지']);
    check('river-solve-finishes', { line: river.line, segments: river.segments });
    assert.equal(await pressExact('#lab-view .ui-segmented button', 'EV'), true, 'the EV view');
    const ev = await waitUi((value) => pressed(value, 'segments', 'EV') && value.view.includes(LAB_EV_NOTE_KO) && value.cells > 0, 'the EV view');
    check('ev-view-shown', { cells: ev.cells });
    assert.equal(await pressExact('#lab-view .ui-segmented button', '에퀴티'), true, 'the equity view');
    const equity = await waitUi((value) => pressed(value, 'segments', '에퀴티') && value.view.includes(LAB_EQUITY_NOTE_KO) && value.cells > 0, 'the equity view');
    check('equity-view-shown', { cells: equity.cells });
    assert.ok(equity.filters.length > 1, 'categories to filter by');
    const [category] = equity.filters[1];
    assert.equal(await pressExact('#lab-view .lab-filter', category), true, 'a category');
    const filtered = await waitUi((value) => pressed(value, 'filters', category), 'the category picked');
    check('category-filter-picked', { category, filters: filtered.filters });
    await browser(['screenshot', path.join(outDir, 'river-equity-filtered.png')]);

    // The trainer of a flop: a 5BB flop of the smallest tree, solved; a question of it on the trainer tab, answered.
    await setForm({ '#f-street': 'flop', '#f-depth': '5', '#f-tree': 'minimal' });
    await evaluate(`(() => { document.querySelector('#f-board').value = ${JSON.stringify(FLOP_BOARD)}; return true; })()`);
    await click('#spot-submit');
    await waitUi((value) => value.mayStart && /메모리/.test(value.estimate), 'the flop spot and what it takes');
    await click('#flop-solve');
    const flop = await waitUi((value) => value.more && value.iteration > 0 && isStrategy(value), 'the flop solve and its first node', SOLVE_MS);
    check('flop-solve-finishes', { line: flop.line });
    await click('#tab-trainer');
    const dealt = await waitUi((value) => value.choices.length > 1 && value.choices.every(([, disabled]) => !disabled) && value.view.includes('내 패'), 'a flop question');
    check('flop-question-dealt', { choices: dealt.choices.map(([text]) => text) });
    assert.equal(await press('#lab-view .lab-choices button', '/./'), true, 'an answer');
    const answered = await waitUi((value) => value.view.includes('고른 행동:'), 'the answer graded');
    check('flop-question-answered', { graded: answered.view.slice(answered.view.indexOf('고른 행동:'), answered.view.indexOf('고른 행동:') + 120) });
    await browser(['screenshot', path.join(outDir, 'flop-question-answered.png')]);

    // A played hand's flop decision: listed apart from the turn and river ones, made with the smallest flop tree, solved, compared.
    // (The replay opens on the My Hand tab, where the spot form is hidden: its choices are there all the same, and set as they are.)
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html?game=${game.gameId}&hand=1#token=${token}`]);
    await waitUi((value) => value.formReady, 'the form\'s choices');
    const listed = await waitUi((value) => Array.isArray(value.flopHand) && value.flopHand.length > 0 && value.flopHand.some(([, disabled]) => !disabled), 'the played hand\'s flop decisions');
    check('played-flop-decision-listed', { rows: listed.flopHand });
    await setForm({ '#f-street': 'flop', '#f-tree': 'minimal' });
    assert.equal(await press('#flop-hand-panel button', '/./'), true, 'the flop decision');
    const estimate = await waitUi((value) => value.mayStart && /메모리/.test(value.estimate), 'what solving the played flop takes');
    check('played-flop-estimate-shown', { estimate: estimate.estimate });
    await click('#flop-solve');
    // The trainer's flop solve is still the service's, and this page (another document) did not start it: it is asked to take
    // that solve's place.
    const placed = await waitUi((value) => value.occupied || value.iteration > 0, 'the played flop solve, or the solve in its place', SOLVE_MS);
    if (placed.occupied) await click('#occupied-replace');
    await waitUi((value) => value.iteration > 0 && value.mayStop, 'the played flop solve under way', SOLVE_MS);
    await click('#solve-stop');
    const compared = await waitUi((value) => value.view.includes('내 선택:'), 'the host\'s action compared', SOLVE_MS);
    check('played-flop-compared', { line: compared.line, graded: compared.view.slice(compared.view.indexOf('내 선택:'), compared.view.indexOf('내 선택:') + 120) });
    await browser(['screenshot', path.join(outDir, 'played-flop-compared.png')]);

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
    await runLabViewsJourney(path.resolve(outDir));
    console.log('Solver lab views browser journey PASS');
  }
}
