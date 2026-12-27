// Tournament analysis journey (#545), on the real study server, its real solver and a real browser: a finished heads-up tournament of
// three hands is chosen on the lab's own tab, analysed (its decisions are push/fold ones, solved in seconds and with no table to
// build), its record read, a decision opened, the hand of that decision opened in the play record, and the tab opened from there again.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrillServer } from '../../tools/drill-server.js';
import { ANALYSIS_BOUNDS_KO, ANALYSIS_NO_VALUE_KO } from '../../server/drill-public/lab-format.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { playScriptedHands } from '../helpers/solver-replay-fixture.mjs';

export const requiredJourneyChecks = Object.freeze([
  'tournament-listed',
  'nothing-asked-unasked',
  'analysis-finishes',
  'no-value-until-asked',
  'record-shown',
  'valueless-listed',
  'decision-opened',
  'nothing-reaches-over',
  'hand-opened-in-the-play-record',
  'tab-opened-from-the-hand',
  'no-uncaught-errors',
  'owned-cleanup',
]);

// Fifteen big blinds against ten, the host on the button with aces: folded, raised to two big blinds (no part of a push/fold
// game), and all in and called, which ends the tournament.
const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
const hand = (script) => ({ hero: 'BTN/SB', holes: { user: ['As', 'Ad'], p1: ['Qh', '3h'] }, board: BOARD, script: { preflop: script } });
const TOURNAMENT = { aiCount: 1, startStack: 1000, blinds0: [50, 100], stacks: { user: 1500, p1: 1000 },
  hands: [hand({ 'BTN/SB': [['fold']] }), hand({ 'BTN/SB': [['raise', 200]] }), hand({ 'BTN/SB': [['raise', 1500]], BB: [['call']] })] };

// One read of what the page shows (the lab's or the play record's), and what it asked of the analysis so far.
const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const shown = (selector) => q(selector) !== null && q(selector).hidden === false;
  return { path: location.pathname, offered: shown('#tab-analysis'), tab: q('#tab-analysis')?.getAttribute('aria-pressed') === 'true' && shown('#an-panel'),
    games: [...(q('#an-games')?.options ?? [])].map((node) => node.value), game: q('#an-games')?.value ?? null, mayStart: shown('#an-panel') && q('#an-start').disabled === false,
    line: text('#an-line'), mayStop: shown('#an-stop'), view: text('#lab-view'),
    rows: [...document.querySelectorAll('#lab-view [data-lab-cell^="an:row:"]')].map((node) => [node.dataset.labCell.slice('an:row:'.length), node.textContent, node.getAttribute('aria-expanded')]),
    decision: text('#lab-view .lab-an-decision'), hand: text('#library-player'), status: text('#library-status'), analysisLink: shown('#lab-analysis-link'),
    asked: performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((name) => name.startsWith('/api/lab/analys')) };
})())`;
// What reaches out of where it belongs: the page over the window, a control over the column it is in, a button's words over the button.
const LAYOUT_EXPRESSION = `JSON.stringify((() => {
  const box = (node) => node.getBoundingClientRect();
  const drawn = (selector) => [...document.querySelectorAll(selector)].filter((node) => box(node).width > 0);
  const edge = box(document.querySelector('.lab-setup')).right + 1;
  const name = (node) => node.id || node.textContent.slice(0, 40);
  return { width: innerWidth, page: document.documentElement.scrollWidth, tabs: drawn('.lab-tabs button').length, rows: drawn('#lab-view .lab-an-row').length,
    overColumn: drawn('.lab-setup *').filter((node) => box(node).right > edge).map(name), overButton: drawn('.lab button').filter((node) => node.scrollWidth > node.clientWidth + 1).map(name) };
})())`;
const reads = (ui) => ui.asked.filter((name) => name === '/api/lab/analysis' || name === '/api/lab/analyses').length;

export async function runLabAnalysisJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-analysis-${randomUUID()}`;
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
  // Presses the one element `selector` names, in the page (found and pressed in one step: the page may draw it anew).
  const press = async (selector) => assert.equal(await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || node.disabled || node.hidden) return false; node.click(); return true; })()`), true, `${selector} can be pressed`);
  try {
    workspace = createBrowserWorkspace();
    const { gameId } = await playScriptedHands(workspace.root, TOURNAMENT);
    server = await startDrillServer({ storeDir: workspace.root, token });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    await waitUi((value) => value.offered, 'the tab the service offers');
    await click('#tab-analysis');
    const listed = await waitUi((value) => value.tab && value.games.length > 0 && value.mayStart, 'the finished tournaments');
    assert.deepEqual([listed.games, listed.game], [[gameId], gameId]);
    check('tournament-listed', { games: listed.games.length });
    assert.deepEqual(listed.asked, []);
    check('nothing-asked-unasked', {});

    await click('#an-start');
    const done = await waitUi((value) => /분석이 끝났습니다/.test(value.line), 'the analysis');
    assert.match(done.line, /결정 3\/3개까지/);
    assert.equal(done.mayStop, false);
    check('analysis-finishes', { line: done.line });
    assert.equal(reads(done), 0);
    assert.doesNotMatch(done.view, /손실/);
    check('no-value-until-asked', { asked: done.asked.length });

    await click('#an-read');
    const record = await waitUi((value) => value.rows.length > 0, 'the record');
    assert.match(record.view, /전체 3개 결정 가운데 지원 2개\(이 기록에서 값이 나온 결정\)\. 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 0개입니다\./);
    assert.match(record.view, /합계에 든 결정 2개의 손실: 칩 EV 손실 [1-9][\d.]*BB · \$EV 손실 [1-9][\d.]*BB/, 'aces folded for fifteen big blinds are a loss');
    for (const text of [ANALYSIS_NO_VALUE_KO, ...ANALYSIS_BOUNDS_KO]) assert.ok(record.view.includes(text), text);
    assert.deepEqual(record.rows.map(([id]) => id), ['1:0', '3:0'], 'the largest loss first');
    assert.equal(reads(record), 1);
    check('record-shown', { view: record.view.slice(0, 400) });
    await browser(['screenshot', path.join(outDir, 'record.png')]);

    await press('#lab-view [data-lab-cell="an:valueless"]');
    const all = await waitUi((value) => value.rows.length === 3, 'the decision without a value');
    assert.match(all.rows[2][1], /핸드 2 .*내 행동이 푸는 게임에 없음/);
    check('valueless-listed', { row: all.rows[2][1] });

    await press('#lab-view [data-lab-cell="an:row:1:0"]');
    const opened = await waitUi((value) => value.decision !== '', 'the decision');
    assert.match(opened.decision, /고른 행동 폴드 → 값이 가장 높은 행동 올인/);
    assert.match(opened.decision, /푼 게임: /);
    assert.equal(opened.rows[0][2], 'true');
    assert.equal(reads(opened), 1, 'looking at what was read asks for nothing');
    check('decision-opened', { decision: opened.decision });
    await browser(['screenshot', path.join(outDir, 'decision.png')]);

    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await browser(['set', 'viewport', String(width), String(height)]);
      const layout = JSON.parse(await evaluate(LAYOUT_EXPRESSION));
      assert.deepEqual(layout, { width, page: width, tabs: 8, rows: 3, overColumn: [], overButton: [] });
      await browser(['screenshot', path.join(outDir, `layout-${width}.png`)]);
    }
    await browser(['set', 'viewport', '1280', '900']);
    check('nothing-reaches-over', {});

    await press('#lab-view [data-lab-cell="an:replay"]');
    const replay = await waitUi((value) => value.path === '/replay.html' && value.hand !== '' && value.analysisLink, 'the hand in the play record');
    check('hand-opened-in-the-play-record', { status: replay.status });
    await browser(['screenshot', path.join(outDir, 'replay.png')]);

    await press('#lab-analysis-link');
    const back = await waitUi((value) => value.path === '/lab.html' && value.tab && value.mayStart, 'the tab, opened from the hand');
    assert.deepEqual([back.game, back.asked, back.rows], [gameId, [], []], 'chosen, and nothing read or started');
    check('tab-opened-from-the-hand', { view: back.view });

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
    await runLabAnalysisJourney(path.resolve(outDir));
    console.log('Tournament analysis browser journey PASS');
  }
}
