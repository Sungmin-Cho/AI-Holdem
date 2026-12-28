// Solver lab journey of spots with a preflop solve's ranges (#498 PR-C3), on the real study server, its real solver child and a real browser:
//   a played hand   a scripted heads-up hand of 20BB with an ante, opened from its link: a turn decision the chart's ranges cannot solve is asked
//                   for with a preflop solve's; its game has none yet, so it is solved first (the real preflop solver), and back at the hand the
//                   decision is solved and the host's own action compared;
//   a preset spot   from that same solve, down to the flop end after a raise and a call, a river spot is made and solved.
// Everything said of both is of the preflop solve and not of the chart, and neither chart views nor trainer answers are on record at the end.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { createLabService } from '../../tools/lab-service.js';
import { createReplayLibrary } from '../../tools/replay-library.js';
import { LAB_SOLVED_HONESTY_KO, reasonText } from '../../server/drill-public/lab-format.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { playScriptedHands } from '../helpers/solver-replay-fixture.mjs';

export const requiredJourneyChecks = Object.freeze([
  'ante-hand-refused-with-the-charts-ranges',
  'decision-without-a-solve-says-so',
  'its-game-is-solved-first',
  'back-at-the-hand-it-is-compared',
  'flop-end-offers-a-spot',
  'form-is-of-the-solve',
  'preset-spot-solved',
  'nothing-on-record',
  'no-uncaught-errors',
  'owned-cleanup',
]);

const RIVER_BOARD = 'Ks 9d 4c 7h 2s';
// 20BB (blinds 25/50, the big blind's ante 50): the host opens to 2.5BB on the button and the big blind calls; checked to the river.
const PLAYED = { hero: 'BTN/SB', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
  script: { preflop: { 'BTN/SB': [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], 'BTN/SB': [['check']] }, turn: { BB: [['check']], 'BTN/SB': [['check']] }, river: { BB: [['check']], 'BTN/SB': [['check']] } } };
const CHARTY = /기준표 v3|기준표에서|기준표 내용|100BB 현금|열람으로 기록/;

const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const shown = (selector) => { const node = q(selector); return Boolean(node) && node.hidden === false; };
  const line = text('#solve-line');
  const [, done] = /반복 (\\d+)/.exec(line) ?? [];
  return { status: text('#lab-status'), line, view: text('#lab-view'), honesty: text('#lab-honesty'), tab: q('.lab-tabs [aria-pressed="true"]')?.id ?? '', preLine: text('#pre-line'),
    iteration: done === undefined ? null : Number(done), more: shown('#solve-more') && !q('#solve-more').disabled,
    hand: shown('#hand-panel') ? text('#hand-panel') : '', solved: shown('#solved-hand-panel') ? text('#solved-hand-panel') : '',
    solvedRows: shown('#solved-hand-panel') ? [...document.querySelectorAll('#solved-hand-panel button')].map((node) => [node.textContent, node.disabled]) : [],
    buttons: [...document.querySelectorAll('#lab-view button')].filter((node) => !node.dataset.labCell).map((node) => [node.textContent, node.disabled]),
    actions: [...document.querySelectorAll('#lab-view .lab-actions .lab-action')].map((node) => node.textContent),
    cells: document.querySelectorAll('#lab-view [data-lab-cell]').length,
    source: shown('#f-source') ? text('#f-source-text') : '', seats: shown('#f-seated-field'), form: shown('#spot-form') };
})())`;

export async function runLabSolvedRangesJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-solved-${randomUUID()}`;
  const token = randomBytes(16).toString('hex');
  const redact = (text) => String(text ?? '').replaceAll(token, '[redacted]');
  let workspace; let cacheSpace; let server; let browserStarted = false; let failure;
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
    for (;;) {
      const value = await ui();
      if (accept(value)) return value;
      if (Date.now() >= deadline) throw new Error(`${label} timed out: ${JSON.stringify({ ...value, view: value.view.slice(0, 500) }).slice(0, 1800)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const check = (name, details) => {
    assert.ok(requiredJourneyChecks.includes(name), `unknown journey check: ${name}`);
    assert.equal(checks.includes(name), false, `duplicate journey check: ${name}`);
    checks.push(name); evidence[name] = details;
  };
  // Presses the first button under `selector` whose text matches (found and pressed in one step: the page may draw it anew).
  const press = (selector, pattern) => evaluate(`(() => { for (const node of document.querySelectorAll(${JSON.stringify(selector)})) {
    if (!${pattern}.test(node.textContent) || node.disabled) continue; node.click(); return true; } return false; })()`);
  const setForm = (fields) => evaluate(`(() => { for (const [id, value] of ${JSON.stringify(Object.entries(fields))}) { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); } return true; })()`);
  // A solve may take its own time limit on a slow host, and the page asks once a second.
  const SOLVE_MS = 180_000;
  try {
    workspace = createBrowserWorkspace();
    cacheSpace = createBrowserWorkspace();
    const game = await playScriptedHands(workspace.root, { aiCount: 1, startStack: 1000, ante: 100, hands: [PLAYED] });
    // (The lab's own preflop results are kept in this run's folder: empty when it starts.)
    const library = createReplayLibrary(workspace.root);
    server = await startDrillServer({ storeDir: workspace.root, token, labService: createLabService({ storeDir: workspace.root, preflopCacheDir: cacheSpace.root, readHand: (gameId, handNo) => library.readHand(gameId, handNo) }) });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html?game=${game.gameId}&hand=1#token=${token}`]);

    // The played hand: no hand of a two-seat table has the chart's ranges, and this one is offered with a solve's.
    const listed = await waitUi((value) => value.solvedRows.some(([text, disabled]) => /^턴/.test(text) && !disabled), 'the decisions that may be asked for with a solve\'s ranges');
    assert.ok(listed.hand.includes(reasonText('no-preflop-range')), listed.hand);
    check('two-seat-hand-has-no-chart-ranges', { rows: listed.solvedRows });
    assert.equal(await press('#solved-hand-panel button', '/^턴/'), true, 'the turn decision');
    const unsolved = await waitUi((value) => value.solved.includes(reasonText('preflop-unsolved')), 'the answer that its game has no solve');
    check('decision-without-a-solve-says-so', { row: unsolved.solved });
    assert.equal(await press('#solved-hand-panel button', '/^이 판부터 풀기$/'), true, 'the way to solve it first');
    await waitUi((value) => value.tab === 'tab-preflop' && /2인 · 스택 20BB\(모든 좌석 같음\) · BB 앤티 100% · 칩 EV/.test(value.view), 'the preflop tab with the hand\'s game');
    const solved = await waitUi((value) => value.buttons.some(([text, disabled]) => text === '내 핸드로 돌아가기' && !disabled), 'the preflop solve of the hand\'s game', SOLVE_MS);
    assert.match(solved.preLine, /^풀이 완료 · 반복 \d+/);
    check('its-game-is-solved-first', { line: solved.preLine });
    await browser(['screenshot', path.join(outDir, 'preflop-solved-for-the-hand.png')]);
    assert.equal(await press('#lab-view button', '/^내 핸드로 돌아가기$/'), true, 'the way back');
    const compared = await waitUi((value) => value.tab === 'tab-mine' && value.view.includes('내 선택:'), 'the host\'s action compared', SOLVE_MS);
    assert.match(compared.view, /레인지: 프리플랍 풀이의 결과/);
    assert.match(compared.view, /프리플랍 행동: SB 레이즈 2\.5BB → BB 콜/);
    assert.doesNotMatch(compared.view, CHARTY);
    assert.equal(compared.honesty, LAB_SOLVED_HONESTY_KO);
    check('back-at-the-hand-it-is-compared', { graded: compared.view.slice(compared.view.indexOf('내 선택:'), compared.view.indexOf('내 선택:') + 120) });
    await browser(['screenshot', path.join(outDir, 'played-turn-compared.png')]);

    // A preset spot from the same solve: after a raise and a call, on the river.
    // (The solve of the turn took the preflop solve's place on the page: its game is asked for again, and is there already.)
    const kept = () => fs.readdirSync(cacheSpace.root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name)).map((file) => `${path.basename(file)} ${fs.statSync(file).mtimeMs}`).sort().join();
    const keptBefore = kept();
    assert.notEqual(keptBefore, '');
    await browser(['click', '#tab-preflop']);
    assert.equal(await evaluate(`(() => { const seats = document.querySelector('#pre-seats'); seats.value = '2'; seats.dispatchEvent(new Event('change'));
      for (const input of document.querySelectorAll('#pre-stacks input')) input.value = '20';
      const ante = document.querySelector('#pre-ante'); ante.checked = true; ante.dispatchEvent(new Event('change')); document.querySelector('#pre-ante-pct').value = '100';
      document.querySelector('#pre-submit').click(); return document.querySelectorAll('#pre-stacks input').length; })()`), 2);
    const again = await waitUi((value) => value.cells === 169 && value.actions.some((text) => text.startsWith('레이즈')), 'the first preflop decision');
    const iterations = (line) => /반복 (\d+)/.exec(line)?.[1];
    assert.deepEqual([iterations(again.preLine), kept()], [iterations(solved.preLine), keptBefore], 'the result that was kept, not another solve');
    assert.equal(await evaluate(`(() => { for (const item of document.querySelectorAll('#lab-view .lab-actions .lab-action')) { if (!item.textContent.startsWith('레이즈')) continue; item.querySelector('button').click(); return true; } return false; })()`), true);
    const end = await waitUi((value) => value.actions.some((text) => /^콜플랍으로 · 팟 6BB · 남은 스택 16\.5BB/.test(text)) && value.buttons.some(([text]) => text === '이 레인지로 플랍부터 풀기'), 'the flop end after the call');
    check('flop-end-offers-a-spot', { actions: end.actions });
    assert.equal(await press('#lab-view button', '/^이 레인지로 플랍부터 풀기$/'), true, 'the spot from the end');
    const form = await waitUi((value) => value.tab === 'tab-spot' && value.form && value.source !== '', 'the form of the solve\'s end');
    assert.deepEqual([form.seats, /SB 레이즈 2\.5BB → BB 콜 · 팟 6BB/.test(form.source)], [false, true], form.source);
    check('form-is-of-the-solve', { source: form.source });
    await setForm({ '#f-street': 'river', '#f-tree': 'light', '#f-flop': 'xx', '#f-turn': 'xx' });
    await evaluate(`(() => { const random = document.querySelector('#f-random'); random.checked = false; random.dispatchEvent(new Event('change')); document.querySelector('#f-board').value = ${JSON.stringify(RIVER_BOARD)};
      document.querySelector('#spot-submit').scrollIntoView({ block: 'center' }); return true; })()`);
    await browser(['click', '#spot-submit']);
    const river = await waitUi((value) => value.more && value.iteration > 0 && value.cells > 0 && value.view.includes('레인지: 프리플랍 풀이의 결과'), 'the river solve and its first node', SOLVE_MS);
    assert.match(river.view, /2인 · 싱글 레이즈 팟 · BB\(먼저 행동\) 대 SB · 리버/);
    assert.doesNotMatch(river.view, CHARTY);
    check('preset-spot-solved', { line: river.line });
    await browser(['screenshot', path.join(outDir, 'river-from-the-solve.png')]);

    const training = path.join(workspace.root, '.training');
    const written = ['grid-exposure-log.json', 'grid-exposures.json', 'lab-trainer.json', 'lab-trainer-flop-icm.json'].filter((name) => fs.existsSync(path.join(training, name)));
    assert.deepEqual(written, []);
    check('nothing-on-record', { files: fs.existsSync(training) ? fs.readdirSync(training) : [] });
    const errors = await browser(['errors']);
    assert.deepEqual(errors?.errors, []);
    check('no-uncaught-errors', {});
  } catch (error) { failure = error; }
  finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      async () => { if (browserStarted) await browser(['close']); },
      async () => { if (server) await server.close(); },
      () => { workspace?.close(); },
      () => { cacheSpace?.close(); },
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
    await runLabSolvedRangesJourney(path.resolve(outDir));
    console.log('Solver lab solved-ranges browser journey PASS');
  }
}
