// Solver lab lock journey (#487 PR-C): in a real browser against the real study server and solver child, a river spot is
// solved, its first decision is locked at frequencies typed into the node's own panel and the spot is solved again with it;
// the locked decision says what it is (a lock set by hand, filled by strength, no bluffs, of the basis's reach — and nothing
// of a bot), the solve goes on as itself, and the lock is let go of. Then an opponent seat of a played game is counted: its
// seats by name, its counts with their sample under the rule, and a fill that sample is too small for, refused in words.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { playScriptedHands } from '../helpers/solver-replay-fixture.mjs';

export const requiredJourneyChecks = Object.freeze([
  'lab-form-ready',
  'solve-finishes',
  'lock-editor-filled',
  'lock-solve-finishes',
  'locked-node-said-as-set-by-hand',
  'lock-goes-on',
  'lock-released',
  'tendency-seats-listed',
  'tendency-counted-below-the-rule',
  'tendency-fill-refused-in-words',
  'no-uncaught-errors',
  'owned-cleanup',
]);

const BOARD = 'Ks 9d 4c 7h 2s';
const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const line = text('#solve-line');
  const [, done] = /반복 (\\d+)/.exec(line) ?? [];
  return { form: q('#spot-form')?.hidden === false && q('#f-tree').options.length > 0, line, iteration: done === undefined ? null : Number(done),
    running: line.startsWith('푸는 중'), more: q('#solve-more')?.hidden === false && !q('#solve-more').disabled,
    head: text('#lab-view .lab-node .lab-node-head'), crumbs: document.querySelectorAll('#lab-view .lab-crumbs button').length,
    actions: [...document.querySelectorAll('#lab-view .lab-node .lab-action')].map((node) => [node.querySelector('.lab-action-label').textContent, node.querySelector('.lab-action-share').textContent]),
    lockOpen: Boolean(q('#lab-view [data-lab="lock-open"]')), inputs: [...document.querySelectorAll('#lab-view [data-lab^="lock-pct-"]')].map((node) => node.value),
    held: text('#lab-view .lab-lock-held'), unlock: Boolean(q('#lab-view [data-lab="unlock"]')), lockLine: text('#lab-view .lab-lock-node'), botLine: text('#lab-view .lab-bot-node'),
    locks: text('#lab-view [data-lab="locks"]'), lockError: text('#lab-view .lab-lock .ui-banner'), honesty: text('#lab-honesty'),
    seats: [...document.querySelectorAll('#lab-view .lab-tendency-seat')].map((node) => node.textContent), table: [...document.querySelectorAll('#lab-view [data-lab="tendency-table"] tr')].map((row) => row.textContent),
    fill: Boolean(q('#lab-view [data-lab="lock-fill"]')) };
})())`;
const total = (actions) => actions.reduce((sum, [, share]) => sum + Number.parseFloat(share), 0);
const isStrategy = (ui) => ui.actions.length > 1 && Math.abs(total(ui.actions) - 100) < 0.5;

export async function runLabLockJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-lock-${randomUUID()}`;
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
  async function waitUi(accept, label, timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    let value;
    for (;;) {
      value = await ui();
      if (accept(value)) return value;
      if (Date.now() >= deadline) throw new Error(`${label} timed out: ${JSON.stringify(value).slice(0, 1200)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const check = (name, details) => {
    assert.ok(requiredJourneyChecks.includes(name), `unknown journey check: ${name}`);
    assert.equal(checks.includes(name), false, `duplicate journey check: ${name}`);
    checks.push(name); evidence[name] = details;
  };
  const click = (selector) => evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; node.click(); return true; })()`);
  const SOLVE_MS = 180_000;
  try {
    workspace = createBrowserWorkspace();
    // A played game in the store, for an opponent's counts (its loop is not running: the fixture holds no loop lock).
    const game = await playScriptedHands(workspace.root, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
      script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
        turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
    server = await startDrillServer({ storeDir: workspace.root, token });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    check('lab-form-ready', { form: (await waitUi((value) => value.form, 'the form with its choices')).form });

    await evaluate(`(() => { const set = (id, value) => { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); };
      set('#f-street', 'river'); set('#f-tree', 'light'); const random = document.querySelector('#f-random'); random.checked = false; random.dispatchEvent(new Event('change'));
      document.querySelector('#f-board').value = ${JSON.stringify(BOARD)}; return true; })()`);
    await browser(['click', '#spot-submit']);
    const solved = await waitUi((value) => value.more && value.iteration > 0 && isStrategy(value) && value.lockOpen, 'the solve, its first node and the way to lock it', SOLVE_MS);
    check('solve-finishes', { line: solved.line, actions: solved.actions });

    // The node's own panel: its inputs start at its overall frequencies, one decimal, summing to 100.
    assert.equal(await click('#lab-view [data-lab="lock-open"]'), true);
    const editor = await waitUi((value) => value.inputs.length === solved.actions.length, 'the lock editor');
    assert.ok(Math.abs(editor.inputs.reduce((sum, value) => sum + Number(value), 0) - 100) < 1e-9, `${editor.inputs}`);
    // A sum other than 100 is not sent: the panel says so.
    await evaluate(`(() => { const inputs = [...document.querySelectorAll('#lab-view [data-lab^="lock-pct-"]')]; inputs.forEach((input, k) => { input.value = k === 0 ? '90' : '0'; input.dispatchEvent(new Event('input')); }); return inputs.length; })()`);
    await click('#lab-view [data-lab="lock-go"]');
    const short = await waitUi((value) => value.lockError.length > 0, 'a sum short of 100 refused on the page');
    assert.match(short.lockError, /합이 100%/);
    await evaluate(`(() => { const inputs = [...document.querySelectorAll('#lab-view [data-lab^="lock-pct-"]')]; inputs.forEach((input, k) => { input.value = k === 0 ? '100' : '0'; input.dispatchEvent(new Event('input')); }); return inputs.length; })()`);
    check('lock-editor-filled', { from: editor.inputs, refused: short.lockError });
    await click('#lab-view [data-lab="lock-go"]');
    const locked = await waitUi((value) => value.more && value.iteration > 0 && value.held.length > 0 && value.lockLine.length > 0, 'the solve with the lock', SOLVE_MS);
    check('lock-solve-finishes', { line: locked.line, actions: locked.actions });
    assert.match(locked.lockLine, /직접 정한 고정입니다/);
    assert.match(locked.lockLine, /블러프가 없습니다/);
    assert.match(locked.lockLine, new RegExp(`반복 ${solved.iteration}회 풀이의 도달 기준`));
    assert.doesNotMatch(locked.lockLine, /봇|옮긴/);
    assert.equal(locked.botLine, '');
    assert.match(locked.locks, /고정한 노드 1개/);
    assert.match(locked.honesty, /직접 고정한 노드가 있는 풀이/);
    assert.ok(Number.parseFloat(locked.actions[0][1]) > 99.9, `${locked.actions}`);
    check('locked-node-said-as-set-by-hand', { lockLine: locked.lockLine, actions: locked.actions });

    await browser(['click', '#solve-more']);
    const further = await waitUi((value) => value.more && value.iteration > locked.iteration && value.held.length > 0, 'the locked solve taken further', SOLVE_MS);
    assert.match(further.lockLine, new RegExp(`반복 ${solved.iteration}회 풀이의 도달 기준`), 'the lock is still of its basis');
    check('lock-goes-on', { from: locked.iteration, to: further.iteration });

    assert.equal(await click('#lab-view [data-lab="unlock"]'), true);
    const released = await waitUi((value) => value.more && value.iteration > 0 && value.lockOpen && value.held === '' && isStrategy(value), 'the solve without the lock', SOLVE_MS);
    assert.equal(released.locks.includes('고정한 노드'), false);
    check('lock-released', { line: released.line });

    // An opponent's counts: the game's seats by name, then the picked seat's counts (one hand: below the rule).
    await evaluate(`(() => { const panel = document.querySelector('#lab-view [data-lab="tendency"]'); panel.open = true; const input = document.querySelector('#lab-view [data-lab="tendency-game"]');
      input.value = ${JSON.stringify(game.gameId)}; return true; })()`);
    await click('#lab-view [data-lab="tendency-seats"]');
    const listed = await waitUi((value) => value.seats.length > 0, 'the game\'s seats');
    assert.equal(listed.seats.some((name) => name === '나'), false);
    check('tendency-seats-listed', { seats: listed.seats });
    await evaluate(`(() => { for (const box of document.querySelectorAll('#lab-view .lab-tendency-seat input')) { box.checked = true; box.dispatchEvent(new Event('change')); } return true; })()`);
    await click('#lab-view [data-lab="tendency-read"]');
    const counted = await waitUi((value) => value.table.length > 1, 'the counts');
    assert.ok(counted.table.some((row) => row.includes('기준 미만')), 'a sample under the rule is marked');
    check('tendency-counted-below-the-rule', { rows: counted.table.slice(0, 4) });
    assert.equal(await click('#lab-view [data-lab="lock-open"]'), true);
    await waitUi((value) => value.fill, 'the way to fill from the counts');
    await click('#lab-view [data-lab="lock-fill"]');
    const refused = await waitUi((value) => value.lockError.length > 0, 'a fill the sample is too small for');
    assert.match(refused.lockError, /20번보다 적어|관측이 없습니다/);
    check('tendency-fill-refused-in-words', { error: refused.lockError });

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
    await runLabLockJourney(path.resolve(outDir));
    console.log('Solver lab lock browser journey PASS');
  }
}
