// Solver lab journey: a turn spot is made and solved by the real study server and its real worker thread, solved
// further, and walked through down to a river decision in a real browser; then a flop of the smallest tree, started once
// what it takes was shown, and read down to a turn decision; then the preflop tab (#498): the refusal of prizes that pay every
// seat the same in its own words, a heads-up solve of two stacks (PR-B2a) by the real service and child from an empty result
// cache, read down an action, the same request to a new service, answered from the cache on disk, and the same stacks solved
// in prize money (PR-B2b), its values in prize-equivalent big blinds; and last a river of three players (#521) on a service with a
// played hand: what it takes, its solve, what each could gain, the range of each, a node below, its own help, and a narrow window.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { createLabService } from '../../tools/lab-service.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { playScriptedHands } from '../helpers/solver-replay-fixture.mjs';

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
  'preflop-flat-prizes-refused-in-its-words',
  'preflop-solve-finishes',
  'preflop-stacks-per-seat-said',
  'preflop-loss-of-a-decision',
  'preflop-node-after-an-action',
  'preflop-result-cached',
  'preflop-cache-hit-from-disk',
  'preflop-icm-solve-in-prize-money',
  'three-players-introduced',
  'three-estimate-shown',
  'three-solve-finishes',
  'three-gains-of-each',
  'three-ranges-of-each',
  'three-node-after-an-action',
  'three-help-is-its-own',
  'three-nothing-reaches-over',
  'three-said-from-a-played-hand',
  'three-depths-not-taken',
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
// One read of what the page shows of the preflop tab.
const PRE_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  return { form: q('#pre-form')?.hidden === false && q('#pre-seats').options.length > 0, line: text('#pre-line'), error: text('#pre-error'), view: text('#lab-view'),
    claim: text('#lab-view .lab-pf-claim strong'), seats: [...document.querySelectorAll('#lab-view .lab-pre-seats tr')].map((row) => row.textContent),
    abstraction: [...document.querySelectorAll('#lab-view .lab-pre-abstraction li')].map((node) => node.textContent), head: text('#lab-view .lab-pre-where .lab-node-head'),
    loss: [...document.querySelectorAll('#lab-view .lab-pre-loss p')].map((node) => node.textContent),
    back: document.querySelectorAll('#lab-view .lab-pre-where button').length, cells: document.querySelectorAll('#lab-view [data-lab-cell^="pre:"]').length,
    actions: [...document.querySelectorAll('#lab-view .lab-actions .lab-action')].map((node) => [node.querySelector('.lab-action-label').textContent, node.querySelector('button') ? 'down' : 'ends']) };
})())`;
// Sets the preflop form: the seat count (its stack fields made anew), the stacks, the value basis (and the custom prize list when it
// is 'custom'); then submits it.
const PRE_SUBMIT = (seats, stacks, payouts, custom = '') => `(() => { const seatsNode = document.querySelector('#pre-seats'); seatsNode.value = ${JSON.stringify(String(seats))}; seatsNode.dispatchEvent(new Event('change'));
  const inputs = [...document.querySelectorAll('#pre-stacks input')]; ${JSON.stringify(stacks)}.forEach((value, i) => { inputs[i].value = String(value); });
  const basis = document.querySelector('#pre-payouts'); basis.value = ${JSON.stringify(payouts)}; basis.dispatchEvent(new Event('change'));
  document.querySelector('#pre-custom').value = ${JSON.stringify(custom)};
  document.querySelector('#pre-submit').click(); return inputs.length; })()`;
// How wide the window is, the order down the page (the seats' gains, what the decision loses (#626), the grid, as each box ends and begins), and how the lines of the loss are set.
const PRE_ORDER = `JSON.stringify((() => { const at = (selector) => document.querySelector(selector).getBoundingClientRect();
  const [gains, loss, grid] = [at('#lab-view .lab-pre-seats'), at('#lab-view .lab-pre-loss'), at('#lab-view .lab-matrix')];
  const read = [...document.querySelectorAll('#lab-view .lab-pre-loss p')].map((node) => node.getBoundingClientRect());
  const box = getComputedStyle(document.querySelector('#lab-view .lab-pre-loss'));
  return { width: innerWidth, spaced: box.display === 'grid' && parseFloat(box.rowGap) > 0, digits: box.fontVariantNumeric, read: read.length > 1 && read.every((line) => line.height >= 10 && line.width >= 100), ordered: gains.height > 0 && loss.height > 0 && gains.bottom <= loss.top && loss.bottom <= grid.top }; })())`;
// The files of the user's cache folder, under any subfolder: the results', and those of what the decisions of each lose (#626).
const allFiles = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name));
const lossFiles = (dir) => allFiles(dir).filter((file) => file.includes('node-loss'));
const cacheFiles = (dir) => allFiles(dir).filter((file) => !file.includes('node-loss'));
// One hand of six at cash, two of them to the river: enough for the page to have a played hand to speak of.
const PLAYED = { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
  script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check']], BTN: [['check']] }, turn: { BB: [['check']], BTN: [['check']] }, river: { BB: [['check']], BTN: [['check']] } } }] };
// What the page says of a spot of three, with the names a reader hears, as far as it is drawn: words that hold of two players only
// are in none of it.
const HEADS_UP = /균형까지|균형 근사|착취|(?<!다른 |나머지 |그 뒤 )두 사람|(?<!모)두 레인지|두 쪽|상대 레인지|한쪽|수렴했|균형에 도달/;
const THREE_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const drawn = (node) => node !== null && node.getClientRects().length > 0;
  const text = (selector) => (drawn(q(selector)) ? q(selector).innerText : '');
  const named = [...document.querySelectorAll('#lab-view, #lab-view *, #flop-panel, #flop-panel *')].filter(drawn).map((node) => [node.getAttribute('aria-label'), node.getAttribute('title')]).flat().filter(Boolean);
  const box = (node) => node.getBoundingClientRect();
  return { hand: [...document.querySelectorAll('#hand-panel .lab-decisions button')].filter((node) => drawn(node) && !node.disabled).length, intro: text('.lab-setup > p.ui-muted'), offered: drawn(q('#f-players')), panel: q('#flop-panel')?.getAttribute('aria-label') ?? '', line: text('#solve-line'),
    said: ['#solve-line', '#solve-note', '#flop-estimate', '#lab-view', '#lab-status', '#lab-honesty', ...[...document.querySelectorAll('[id^="help-three-"]')].map((node) => '#' + node.id), ...[...document.querySelectorAll('[id^="f-three-"][id$="-field"]')].map((node) => '#' + node.id)].map(text).concat(named).join('\\n'),
    gains: [...document.querySelectorAll('#lab-view .lab-gains tr')].map((row) => [...row.children].map((cell) => cell.textContent)),
    seats: [...document.querySelectorAll('#lab-view .lab-node .ui-segmented button')].map((node) => [node.textContent, node.getAttribute('aria-pressed') === 'true']),
    cells: [...document.querySelectorAll('#lab-view .lab-node .lab-cell')].map((node) => node.getAttribute('aria-label')),
    shown: [...document.querySelectorAll('.lab-explain > li')].filter(drawn).map((node) => node.id || node.querySelector('strong')?.textContent),
    depths: [...(q('#f-three-depth')?.options ?? [])].map((node) => [node.value, node.textContent, node.disabled]), depth: q('#f-three-depth')?.value ?? null, why: text('#f-three-why'), moved: text('#f-three-moved'),
    view: text('#lab-view'), width: innerWidth, page: document.documentElement.scrollWidth,
    over: [...document.querySelectorAll('#lab-view .lab-gains, #lab-view .lab-gains td, #lab-view .lab-node .ui-segmented button')].filter((node) => box(node).right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent),
    drawnGains: drawn(q('#lab-view .lab-gains')) };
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
  let workspace; let cacheSpace; let handSpace; let server; let browserStarted = false; let failure;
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
  async function waitUi(accept, label, timeoutMs = 90_000, read = ui) {
    const deadline = Date.now() + timeoutMs;
    let value;
    for (;;) {
      value = await read();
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
  const waitPre = async (accept, label, timeoutMs) => waitUi(accept, label, timeoutMs, async () => JSON.parse(await evaluate(PRE_EXPRESSION)));
  // A study server whose lab keeps its preflop results in this run's own cache folder (empty when the run starts).
  const labServer = () => startDrillServer({ storeDir: workspace.root, token, labService: createLabService({ storeDir: workspace.root, preflopCacheDir: cacheSpace.root }) });
  try {
    workspace = createBrowserWorkspace();
    cacheSpace = createBrowserWorkspace();
    server = await labServer();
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

    // The preflop tab: prizes that pay every seat the same (nothing to solve, #498 PR-B2b) are said so in the tab's own words,
    // through the real form and the real service.
    await browser(['click', '#tab-preflop']);
    await waitPre((value) => value.form, 'the preflop form');
    await evaluate(PRE_SUBMIT(2, [15, 20], 'custom', '5000, 5000'));
    const flat = await waitPre((value) => value.view.includes('풀 것이 없습니다'), 'the refusal of flat prizes');
    assert.match(flat.view, /모든 자리의 상금이 같아 풀 것이 없습니다\./);
    assert.doesNotMatch(flat.view, /아직|다음 단계에서 지원합니다|학습 서비스를 다시 띄운/);
    check('preflop-flat-prizes-refused-in-its-words', { view: flat.view });
    // A heads-up solve of two stacks (20 and 15 BB, #498 PR-B2a) from an empty cache: its summary with each seat's stack, its
    // simplifications with the tree v2's showdown rule and the first decision's grid; down an action.
    // (An ante percentage out of its range, left in its field once the ante is turned off: the browser's own check of the form
    // must not stop the submission, as it would for a field it checks that is hidden.)
    assert.deepEqual(allFiles(cacheSpace.root), [], 'the cache folder is empty');
    assert.equal(await evaluate(`(() => { const box = document.querySelector('#pre-ante'); box.checked = true; box.dispatchEvent(new Event('change'));
      document.querySelector('#pre-ante-pct').value = '9'; box.checked = false; box.dispatchEvent(new Event('change'));
      return document.querySelector('#pre-ante-pct').disabled; })()`), true);
    await evaluate(PRE_SUBMIT(2, [20, 15], 'chips'));
    const preSolved = await waitPre((value) => value.cells === 169 && value.actions.length > 1 && value.seats.length === 3, 'the preflop solve and its first decision', SOLVE_MS);
    assert.match(preSolved.line, /^풀이 완료 · 반복 \d+ · [^·]+ 경과$/, 'solved here, not read');
    assert.ok(preSolved.abstraction.length > 0 && preSolved.abstraction.every((line) => !line.startsWith('단순화: ')), 'every simplification is said in words');
    assert.match(preSolved.head, /^첫 행동 · SB의 결정$/);
    check('preflop-solve-finishes', { line: preSolved.line, claim: preSolved.claim, seats: preSolved.seats, abstraction: preSolved.abstraction, actions: preSolved.actions });
    assert.match(preSolved.view, /2인 · 스택 SB 20 · BB 15BB · 앤티 없음 · 칩 EV/);
    assert.ok(preSolved.abstraction.some((line) => /팟에 두 좌석 이상이 남은 채 한 좌석이라도 칩을 다 넣고 베팅이 끝나면/.test(line)), 'the tree v2\'s showdown rule is said');
    check('preflop-stacks-per-seat-said', { abstraction: preSolved.abstraction });
    // (#626) what this decision alone loses, under the seats' gains its words point up to and above the grid, on a wide page and a narrow one
    assert.match(preSolved.loss[0] ?? '', /^이 자리의 평균 손실 \d+\.\d{3}BB( 미만)?$/);
    assert.match(preSolved.loss.at(-1), /^이 결정 하나만 .+ 위의 좌석별 이득은 .+ 서로 다른 수입니다\.$/);
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      await browser(['set', 'viewport', String(width), String(height)]);
      assert.deepEqual(JSON.parse(await evaluate(PRE_ORDER)), { width, spaced: true, digits: 'tabular-nums', read: true, ordered: true });
      if (width === 390) await browser(['screenshot', path.join(outDir, 'preflop-loss-390.png')]);
    }
    check('preflop-loss-of-a-decision', { loss: preSolved.loss });
    const down = preSolved.actions.findIndex(([, way]) => way === 'down');
    assert.ok(down >= 0 && preSolved.actions.some(([, way]) => way === 'ends'), 'an action with a decision after it and one that ends the hand');
    assert.equal(await evaluate(`(() => { const item = document.querySelectorAll('#lab-view .lab-actions .lab-action')[${down}]; item?.querySelector('button')?.click(); return Boolean(item); })()`), true);
    const after = await waitPre((value) => value.back === 2 && value.cells === 169 && value.head !== preSolved.head, 'the decision after an action');
    assert.match(after.head, /^SB .+ · BB의 결정$/);
    check('preflop-node-after-an-action', { head: after.head, actions: after.actions });
    await browser(['screenshot', path.join(outDir, 'preflop-decision.png')]);
    const [cached] = cacheFiles(cacheSpace.root);
    assert.deepEqual([cacheFiles(cacheSpace.root).length, lossFiles(cacheSpace.root).length], [1, 1], 'one result in the cache, and what its decisions lose');
    const written = { bytes: fs.readFileSync(cached), mtimeMs: fs.statSync(cached).mtimeMs };
    check('preflop-result-cached', { bytes: written.bytes.length });
    // A new service on the same cache folder answers the same request from the disk: nothing is solved, the file stays as it was.
    await server.close();
    server = null;
    server = await labServer();
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    await waitUi((value) => value.form, 'the form of the new service');
    await browser(['click', '#tab-preflop']);
    await waitPre((value) => value.form, 'the preflop form of the new service');
    await evaluate(PRE_SUBMIT(2, [20, 15], 'chips'));
    const hit = await waitPre((value) => value.cells === 169 && value.seats.length === 3, 'the cached result', 60_000);
    assert.match(hit.line, /^풀이 완료 · 반복 \d+$/, 'read, not solved: no time was spent');
    assert.equal(hit.line, preSolved.line.replace(/ · [^·]+ 경과$/, ''), 'the same iterations');
    assert.deepEqual([hit.seats, hit.abstraction, hit.head, hit.loss], [preSolved.seats, preSolved.abstraction, preSolved.head, preSolved.loss]);
    assert.deepEqual(cacheFiles(cacheSpace.root), [cached]);
    assert.ok(fs.readFileSync(cached).equals(written.bytes) && fs.statSync(cached).mtimeMs === written.mtimeMs, 'the cached file was not written again');
    // the cached result says the stacks it solved, seat by seat; the form edited without a solve does not change what it says
    assert.match(hit.view, /2인 · 스택 SB 20 · BB 15BB · 앤티 없음 · 칩 EV/);
    assert.equal(await evaluate(`(() => { const inputs = [...document.querySelectorAll('#pre-stacks input')];
      inputs.forEach((input) => { input.value = '30'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); }); return inputs.length; })()`), 2);
    // (a repaint after the edit: down the same action as before, so the page paints the result anew while the form says 30)
    const downHit = hit.actions.findIndex(([, way]) => way === 'down');
    assert.ok(downHit >= 0, 'an action with a decision after it');
    assert.equal(await evaluate(`(() => { const item = document.querySelectorAll('#lab-view .lab-actions .lab-action')[${downHit}]; item?.querySelector('button')?.click(); return Boolean(item); })()`), true);
    const edited = await waitPre((value) => value.back === 2 && value.cells === 169 && value.head !== hit.head, 'the decision after an action, painted after the form was edited');
    assert.equal(await evaluate(`[...document.querySelectorAll('#pre-stacks input')].map((input) => input.value).join(',')`), '30,30', 'the form still says 30');
    assert.match(edited.view, /2인 · 스택 SB 20 · BB 15BB · 앤티 없음 · 칩 EV/);
    assert.doesNotMatch(edited.view, /스택 30BB|SB 30/);
    check('preflop-cache-hit-from-disk', { line: hit.line });
    // The same stacks in prize money (60/40, #498 PR-B2b): a solve of its own (another result in the cache), every value in
    // prize-equivalent big blinds, the setup with its prizes, the outcome model's sentence (linear prizes heads-up: chip EV times a
    // constant).
    await evaluate(PRE_SUBMIT(2, [20, 15], 'custom', '6000, 4000'));
    const icm = await waitPre((value) => value.cells === 169 && value.seats.length === 3 && value.view.includes('· ICM'), 'the preflop solve in prize money', SOLVE_MS);
    assert.match(icm.line, /^풀이 완료 · 반복 \d+ · [^·]+ 경과$/, 'solved here, not read');
    assert.match(icm.view, /2인 · 스택 SB 20 · BB 15BB · 앤티 없음 · 상금 60\/40 · ICM/);
    assert.equal(icm.seats[0], '자리EV이득');
    assert.match(icm.view, /좌석별 EV\(기대 상금 가치의 변화, 상금 등가 BB\)와 이 모델 안 최적 대응 이득/);
    for (const row of icm.seats.slice(1)) assert.match(row, /^(SB|BB)[+-]\d+\.\d{2} 상금 등가 BB\d+\.\d{4} 상금 등가 BB$/, row);
    assert.doesNotMatch(icm.view, /시작 스택에서의 변화|이 모델에서 이득 ≤ 0\.01BB/);
    assert.match(icm.loss[0] ?? '', /^이 자리의 평균 손실 \d+\.\d{3} 상금 등가 BB( 미만)?$/);
    assert.equal(icm.abstraction[0], 'ICM(icm-outcome-v1): 순위별로 정산한 스택의 기대 상금 가치로 풉니다. 이 상금 구조에서는 정산 결과마다 기대 상금 가치의 변화가 칩 변화에 비례합니다. 그래서 값은 칩 EV의 상수배입니다.');
    assert.equal(cacheFiles(cacheSpace.root).length, 2, 'its own result in the cache');
    check('preflop-icm-solve-in-prize-money', { line: icm.line, claim: icm.claim, seats: icm.seats, abstraction: icm.abstraction });
    await browser(['screenshot', path.join(outDir, 'preflop-icm.png')]);

    // Three players (#521), on a service with a played hand, which the page reads before anything else.
    assert.deepEqual((await browser(['errors']))?.errors, []);
    await server.close();
    server = null;
    handSpace = createBrowserWorkspace();
    const { gameId } = await playScriptedHands(handSpace.root, PLAYED);
    server = await startDrillServer({ storeDir: handSpace.root, token });
    const three = async (accept, label, timeoutMs) => waitUi(accept, label, timeoutMs, async () => JSON.parse(await evaluate(THREE_EXPRESSION)));
    const press = async (selector) => assert.equal(await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || node.disabled || node.hidden) return false; node.click(); return true; })()`), true, `${selector} can be pressed`);
    const pressSeat = (label) => evaluate(`(() => { const node = [...document.querySelectorAll('#lab-view .lab-node .ui-segmented button')].find((one) => one.textContent === ${JSON.stringify(label)}); node?.click(); return Boolean(node); })()`);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html?game=${gameId}&hand=1#token=${token}`]);
    await three((value) => value.hand > 0, 'a decision of the played hand to pick');
    await press('#tab-spot');
    const intro = await three((value) => value.offered, 'the choice of three players');
    assert.match(intro.intro, /^두 사람이나 세 사람이 남은 플랍 이후의 상황을 풀어/);
    check('three-players-introduced', { intro: intro.intro });
    await evaluate(`(() => { const set = (id, value) => { const node = document.querySelector(id); node.value = value; node.dispatchEvent(new Event('change')); };
      set('#f-players', '3'); set('#f-street', 'river'); set('#f-three-tree', 'small'); set('#f-three-depth', '5'); const random = document.querySelector('#f-random'); random.checked = false; random.dispatchEvent(new Event('change'));
      document.querySelector('#f-board').value = 'Ks 9d 4c 7h 2s'; return true; })()`);
    await press('#spot-submit');
    const asked = await waitUi((value) => value.mayStart && /메모리/.test(value.estimate), 'the spot of three and what it takes');
    const before = await three((value) => value.panel === '3인 풀이 시작', 'the panel by its name');
    assert.deepEqual([before.drawnGains, HEADS_UP.exec(before.said)?.[0] ?? null], [false, null]);
    check('three-estimate-shown', { estimate: asked.estimate });
    await press('#flop-solve');
    const solvedThree = await waitUi((value) => value.more && value.iteration > 0 && isStrategy(value), 'the solve of three and its first node', SOLVE_MS);
    check('three-solve-finishes', { line: solvedThree.line, head: solvedThree.head, actions: solvedThree.actions });
    const root = await three((value) => value.gains.length === 4 && value.seats.length === 4, 'the gains and the ranges');
    assert.match(root.line, /플레이어별 최적 대응 이득 최대 팟의 \d+\.\d\d%/);
    assert.deepEqual([root.gains[0], root.gains.slice(1).map(([seat]) => seat)], [['자리', '이득', '팟 대비'], ['BB', 'CO', 'BTN']]);
    assert.equal(HEADS_UP.exec(root.said)?.[0] ?? null, null);
    check('three-gains-of-each', { gains: root.gains });
    await browser(['screenshot', path.join(outDir, 'three-gains.png')]);
    assert.deepEqual(root.seats, [['전략', true], ['BB 레인지', false], ['CO 레인지', false], ['BTN 레인지', false]]);
    const held = {};
    for (const seat of ['BB', 'CO', 'BTN']) {
      assert.equal(await pressSeat(`${seat} 레인지`), true);
      const range = await three((value) => value.seats.some(([label, on]) => on && label === `${seat} 레인지`) && value.cells.some((label) => label?.includes(`: ${seat} 레인지의 `)), `the range of ${seat}`);
      assert.equal(HEADS_UP.exec(range.said)?.[0] ?? null, null);
      held[seat] = range.cells.filter((label) => label.includes(' 레인지의 ')).length;
    }
    check('three-ranges-of-each', held);
    assert.equal(await pressSeat('전략'), true);
    await waitUi(isStrategy, 'the strategy again');
    assert.equal(await descend('/체크/'), true, 'a check of the big blind');
    const below = await waitUi((value) => value.crumbs.length === 2 && isStrategy(value), 'the node after a check');
    // (The head begins with the board.)
    assert.match(below.head, / CO 차례 · 팟 8BB$/);
    assert.deepEqual(below.crumbs, ['처음', 'BB 체크']);
    check('three-node-after-an-action', { head: below.head, crumbs: below.crumbs });

    await evaluate("document.querySelector('.lab-foot details').open = true");
    const help = await three((value) => value.shown.length > 0, 'the help');
    assert.deepEqual(help.shown, ['help-three-solve', 'help-three-gain', 'help-three-value', 'help-three-use', 'help-record']);
    assert.equal(HEADS_UP.exec(help.said)?.[0] ?? null, null);
    assert.match(help.said, /칩 스팟의 폴드는 드물게 쓰여도 0이고, 그 뒤에 다른 사람의 결정이 없는 행동은 드물게 쓰여도 값을 냅니다/);
    assert.match(help.said, /사이드팟까지 계산합니다/);
    check('three-help-is-its-own', { shown: help.shown });

    await browser(['set', 'viewport', '360', '800']);
    const narrow = await three((value) => value.width === 360 && value.gains.length === 4 && value.seats.length === 4, 'the narrow page');
    assert.deepEqual([narrow.over, narrow.page <= 360], [[], true], JSON.stringify([narrow.over, narrow.page]));
    check('three-nothing-reaches-over', { page: narrow.page });
    await browser(['screenshot', path.join(outDir, 'three-narrow.png')]);
    await browser(['set', 'viewport', '1280', '900']);

    await press('#tab-mine');
    const mine = await three((value) => /지금 풀어 둔 프리셋 스팟은/.test(value.view), 'the played hand\'s tab');
    assert.match(mine.view, /지금 풀어 둔 프리셋 스팟은 "스팟 풀이" 탭에 있습니다\./);
    assert.equal(mine.drawnGains, false);
    check('three-said-from-a-played-hand', { view: mine.view.slice(0, 300) });

    await press('#tab-spot');
    await evaluate("(() => { const node = document.querySelector('#f-street'); node.value = 'flop'; node.dispatchEvent(new Event('change')); return true; })()");
    const flopDepths = await three((value) => value.depths.length === 6, 'the depths of a flop');
    assert.deepEqual(flopDepths.depths.slice(0, 4), [['5', '5BB', false], ['10', '10BB', false], ['20', '20BB (일부만 받음)', false], ['40', '40BB (받지 않음)', true]]);
    assert.equal(flopDepths.depth, '5');
    assert.match(flopDepths.why, /작은 트리는 시작 스택 5~10BB와, 20BB 가운데 팟이 큰 일부를 받습니다\./);
    check('three-depths-not-taken', { depths: flopDepths.depths, why: flopDepths.why });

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
      () => { handSpace?.close(); },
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
