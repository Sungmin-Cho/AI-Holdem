// Precomputed library journey (#577), on the real study server, its real solver and a real browser: a library that lacks one flop of its
// first bundle (the others made up, for a solve of all of them takes hours) is looked at on the lab's own tab, the missing flop solved,
// the report read, depths compared, the solved flop looked at, and that flop opened as a spot of the lab's own.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { labChart } from '../../tools/drill-cli.js';
import { startDrillServer } from '../../tools/drill-server.js';
import { serviceLibrary } from '../../tools/library-lab.js';
import { bundleItems, bundleOf } from '../../training/solver/library/grid.js';
import { LIBRARY_WEIGHT_KO } from '../../server/drill-public/lab-format.js';
import { createBrowserWorkspace, runOwnedCommand } from '../helpers/learning-browser-fixture.mjs';
import { madeUpItem } from '../helpers/library-item.mjs';

export const requiredJourneyChecks = Object.freeze([
  'tab-offered',
  'what-there-is-listed',
  'missing-flop-solved',
  'no-value-until-asked',
  'report-shown',
  'depths-compared',
  'flop-opened',
  'nothing-reaches-over',
  'opened-as-a-spot',
  'no-uncaught-errors',
  'owned-cleanup',
]);

const CONFIG = 'co-btn-3bp-20-light'; // the shortest there is
const ITEMS = bundleItems(bundleOf('base'), labChart);
const MISSING = ITEMS.find(({ config }) => config === CONFIG);

// One read of what the page shows, and what it asked of the library so far.
const UI_EXPRESSION = `JSON.stringify((() => {
  const q = (selector) => document.querySelector(selector);
  const text = (selector) => q(selector)?.textContent ?? '';
  const shown = (selector) => q(selector) !== null && q(selector).hidden === false;
  return { offered: shown('#tab-library'), tab: q('#tab-library')?.getAttribute('aria-pressed') === 'true' && shown('#lib-panel'), spotTab: q('#tab-spot')?.getAttribute('aria-pressed') === 'true',
    bundles: [...document.querySelectorAll('#lib-bundles li')].map((node) => node.textContent), configs: [...(q('#lib-config')?.options ?? [])].map((node) => node.textContent), config: q('#lib-config')?.value ?? null,
    line: text('#lib-line'), mayStop: shown('#lib-stop'), mayRead: shown('#lib-panel') && q('#lib-read').disabled === false, mayCompare: shown('#lib-panel') && q('#lib-compare').disabled === false, view: text('#lab-view'),
    flops: [...document.querySelectorAll('#lab-view [data-lab-cell^="lib:"]')].map((node) => node.dataset.labCell).filter((key) => /^lib:[2-9TJQKA][cdhs]/.test(key)),
    places: [...document.querySelectorAll('#lab-view [data-lab-cell^="lib:at:"]')].map((node) => node.getAttribute('aria-pressed')), estimate: text('#flop-estimate'),
    asked: performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((name) => name.startsWith('/api/lab/library-')) };
})())`;
// What reaches out of where it belongs: the page over the window, a control over the column it is in, a button's words over the button.
const LAYOUT_EXPRESSION = `JSON.stringify((() => {
  const box = (node) => node.getBoundingClientRect();
  const drawn = (selector) => [...document.querySelectorAll(selector)].filter((node) => box(node).width > 0);
  const edge = box(document.querySelector('.lab-setup')).right + 1;
  const name = (node) => node.id || node.textContent.slice(0, 40);
  return { width: innerWidth, page: document.documentElement.scrollWidth, tabs: drawn('.lab-tabs button').length, rows: drawn('#lab-view [data-lab-cell^="lib:"]').length,
    overColumn: drawn('.lab-setup *').filter((node) => box(node).right > edge).map(name), overButton: drawn('.lab button').filter((node) => node.scrollWidth > node.clientWidth + 1).map(name) };
})())`;
const reads = (ui) => ui.asked.filter((name) => name === '/api/lab/library-report' || name === '/api/lab/library-flop').length;

export async function runLabLibraryJourney(outDir) {
  assert.ok(outDir, '--out-dir is required');
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const evidence = {};
  const session = `solver-lab-library-${randomUUID()}`;
  const token = randomBytes(16).toString('hex');
  const redact = (text) => String(text ?? '').replaceAll(token, '[redacted]');
  let workspace; let shelf; let server; let browserStarted = false; let failure;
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
      if (Date.now() >= deadline) throw new Error(`${label} timed out: ${JSON.stringify({ ...value, view: value.view.slice(0, 400), configs: undefined }).slice(0, 1200)}`);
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
    shelf = createBrowserWorkspace(); // (a folder of its own: a library in the store's is refused)
    const labLibrary = serviceLibrary({ storeDir: workspace.root, dir: path.join(shelf.root, 'library') });
    for (const item of ITEMS) if (item !== MISSING) assert.ok(labLibrary.store.write(item.hash, madeUpItem(item)));
    server = await startDrillServer({ storeDir: workspace.root, token, labLibrary });
    browserStarted = true;
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${server.port}/lab.html#token=${token}`]);
    check('tab-offered', { offered: (await waitUi((value) => value.offered, 'the tab the service offers')).offered });
    await click('#tab-library');
    const listed = await waitUi((value) => value.tab && /734개 있음/.test(value.bundles[0] ?? ''), 'what there is');
    assert.deepEqual([listed.bundles.length, listed.configs.length], [5, 19]);
    assert.ok(listed.configs.some((name) => /CO 대 BTN.*20BB light · 아직 없음\(25개 가운데 24개\)/.test(name)), listed.configs.join('\n'));
    check('what-there-is-listed', { bundles: listed.bundles });

    await press('#lib-bundles li:first-child button');
    const done = await waitUi((value) => /끝까지 풀었습니다/.test(value.line), 'the batch', 180_000);
    assert.match(done.line, /735개 가운데 735개 있음/);
    assert.equal(done.mayStop, false);
    check('missing-flop-solved', { line: done.line });
    assert.equal(reads(done), 0);
    check('no-value-until-asked', { asked: done.asked });

    await browser(['select', '#lib-config', CONFIG]);
    await waitUi((value) => value.config === CONFIG && value.mayRead, 'the configuration');
    await click('#lib-read');
    const report = await waitUi((value) => value.flops.length > 0, 'the report');
    assert.equal(report.flops.length, 49);
    for (const text of ['플랍 49개가 1,755개를 대신', '재지 않았습니다', '질감별', LIBRARY_WEIGHT_KO]) assert.ok(report.view.includes(text), text);
    assert.equal(reads(report), 1);
    check('report-shown', { view: report.view.slice(0, 600) });
    await browser(['screenshot', path.join(outDir, 'report.png')]);

    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await browser(['set', 'viewport', String(width), String(height)]);
      const layout = JSON.parse(await evaluate(LAYOUT_EXPRESSION));
      assert.deepEqual(layout, { width, page: width, tabs: 9, rows: 49, overColumn: [], overButton: [] });
      await browser(['screenshot', path.join(outDir, `report-${width}.png`)]);
    }
    await browser(['set', 'viewport', '1280', '900']);

    assert.equal(report.mayCompare, true);
    await click('#lib-compare');
    const compared = await waitUi((value) => /스택 깊이별 비교 · 플랍 49개/.test(value.view), 'the depths');
    assert.equal(reads(compared), 5, 'one report of each of the four depths');
    check('depths-compared', { view: compared.view.slice(0, 400) });

    await press(`#lab-view [data-lab-cell="lib:${MISSING.flop}"]`);
    const flop = await waitUi((value) => value.places.length > 0, 'the flop that was solved');
    assert.equal(flop.places.indexOf('true'), 0);
    assert.match(flop.view, /착취 가능성\(시작 팟 대비\) 0\.[0-3]\d%/);
    await press('#lab-view [data-lab-cell="lib:at:1"]');
    assert.equal((await waitUi((value) => value.places[1] === 'true', 'the next decision')).asked.length, flop.asked.length, 'looking at what was read asks for nothing');
    check('flop-opened', { view: flop.view.slice(0, 300) });
    await browser(['screenshot', path.join(outDir, 'flop.png')]);
    await browser(['set', 'viewport', '390', '844']);
    const narrow = JSON.parse(await evaluate(LAYOUT_EXPRESSION));
    assert.deepEqual([narrow.page, narrow.overColumn, narrow.overButton], [390, [], []]);
    await browser(['screenshot', path.join(outDir, 'flop-390.png')]);
    await browser(['set', 'viewport', '1280', '900']);
    check('nothing-reaches-over', {});

    assert.equal(await evaluate(`(() => { const node = [...document.querySelectorAll('#lab-view button')].find((one) => one.textContent === '이 플랍을 스팟 풀이에서 열기'); node?.click(); return Boolean(node); })()`), true);
    const spot = await waitUi((value) => value.spotTab && value.estimate !== '', 'the flop as a spot');
    check('opened-as-a-spot', { estimate: spot.estimate });

    const errors = await browser(['errors']);
    assert.deepEqual(errors?.errors, []);
    check('no-uncaught-errors', {});
  } catch (error) { failure = error; }
  finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      async () => { if (browserStarted) await browser(['close']); },
      async () => { if (server) await server.close(); },
      () => { workspace?.close(); },
      () => { shelf?.close(); },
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
    await runLabLibraryJourney(path.resolve(outDir));
    console.log('Precomputed library browser journey PASS');
  }
}
