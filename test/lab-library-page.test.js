// The tab of the precomputed library on the solver lab page (#577 PR-B): what it asks the service and when, what of the answers it keeps
// and for how long, and what is on screen. The page is the real one on a small DOM; what it is told is what the lab's own part of the
// library says (test/helpers/lab-library-page.mjs). The words by themselves are test/lab-library-format.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_LIVE_KO, LAB_HONESTY_KO, LIBRARY_EXPOSURE_KO, LIBRARY_HONESTY_KO, LIBRARY_REPLACE_KO, LIBRARY_SLEEP_KO, LIBRARY_STALLED_KO, LIBRARY_BOUND_STAR_KO, LIBRARY_ESTIMATE_KO, LIBRARY_STAR_KO, LIBRARY_STOP_SENT_KO, libraryBundleRows, libraryConfigLabel, libraryError, libraryNodeView, libraryPlace, libraryReportView } from '../server/drill-public/lab-format.js';
import { CONFIG, libraryService, libraryTab, reported } from './helpers/lab-library-page.mjs';
import { HTML, PRESETS, flopSpot, riverThenFlopForm, stoppedFlop } from './helpers/lab-page-harness.mjs';

const OTHER = 'btn-bb-srp-40-light';
const LOST = { ok: false, code: 'CONNECTION' };
const PREFLOP = `preflop-${'a'.repeat(24)}`;
const cells = (page) => [...page.$('lab-view').querySelectorAll('tr')].map((tr) => tr.children.map((cell) => cell.textContent));
/** Nothing that came through the gate is on the tab. */
const bare = (page, why) => {
  const { there, report, compare, flop, occupied } = page.lib();
  assert.deepEqual([there, report, compare, flop, occupied, page.$('lib-bundles').children.length, page.$('lib-config').children.length, page.buttons().filter((b) => b.dataset.labCell?.startsWith('lib:')).length], [null, null, null, null, null, 0, 0, 0], why);
  assert.doesNotMatch(page.view(), /BTN|플랍 25개|착취 가능성/, why);
};

test('the tab is there when the service says it has a library, and what there is is asked for as it is opened: no value is', async (t) => {
  for (const capabilities of [undefined, {}, { labLibrary: 2 }, { labLibrary: true }, { labAnalysis: 2 }]) {
    const page = await libraryTab(t, { tab: false, svc: libraryService({ answers: { '/api/health': () => ({ ok: true, ...(capabilities ? { capabilities } : {}) }) } }) });
    assert.equal(page.$('tab-library').hidden, true, JSON.stringify(capabilities));
  }
  // (What a service can do is asked of one with a play record only.)
  assert.equal((await libraryTab(t, { tab: false, presets: { ...PRESETS, replay: false } })).$('tab-library').hidden, true);
  const page = await libraryTab(t, { tab: false });
  assert.deepEqual([page.$('tab-library').hidden, page.$('lib-panel').hidden, page.$('help-lib').hidden, page.svc.asked()], [false, true, true, []]);
  const pressed = () => ['spot', 'trainer', 'mine', 'icm', 'pushfold', 'preflop', 'fieldIcm', 'analysis', 'library'].filter((mode) => page.$(`tab-${mode}`).getAttribute('aria-pressed') === 'true');
  assert.deepEqual(pressed(), ['spot']);
  page.$('tab-library').click();
  await page.settled();
  assert.deepEqual(pressed(), ['library'], 'one tab at a time');
  assert.deepEqual(page.svc.asked(), ['library']);
  assert.deepEqual([page.$('tab-library').getAttribute('aria-pressed'), page.$('help-lib').hidden, page.$('lab-honesty').textContent, page.$('lib-sleep').textContent, page.$('lib-exposure').textContent],
    ['true', false, LIBRARY_HONESTY_KO, LIBRARY_SLEEP_KO, LIBRARY_EXPOSURE_KO]);
  assert.deepEqual(['spot-form', 'solve-panel', 'hand-panel', 'pf-form', 'pre-form', 'an-panel', 'lib-panel'].map((id) => page.$(id).hidden), [true, true, true, true, true, true, false]);
  const postflop = [...HTML.matchAll(/<li id="(help-post-[a-z-]+)"/g)].map(([, id]) => id);
  assert.deepEqual([postflop.length > 0, postflop.filter((id) => !page.$(id).hidden)], [true, []]);
  assert.deepEqual([page.$('lib-bundles').children.length, page.$('lib-config').children.length, page.$('lib-stop').hidden, page.live().length], [5, 19, true, 0]);
  assert.deepEqual([page.$('lib-config').disabled, page.$('lib-config').value, page.lib().there.configs[0].id], [false, 'btn-bb-srp-10-light', 'btn-bb-srp-10-light']);
  assert.equal(page.bundle('icm-20').getAttribute('aria-label'), `${page.lib().there.bundles.find(({ id }) => id === 'icm-20').name} 풀기`);
  assert.match(page.view(), /구성을 고르고 "리포트 보기"를 누르세요/);
  await page.controller.setMode('spot');
  assert.deepEqual([page.$('lib-panel').hidden, page.$('help-lib').hidden, page.$('lab-honesty').textContent, page.$('spot-form').hidden], [true, true, LAB_HONESTY_KO, false]);
  assert.deepEqual(pressed(), ['spot']);
});

test('a bundle is started once and looked at as it goes; its stop is asked for once, and what is solved stays', async (t) => {
  const page = await libraryTab(t);
  const { svc } = page;
  const held = svc.hold('/api/lab/library-start');
  page.bundle('base').click();
  await held.reached;
  assert.equal(page.runLine(), '시작하고 있습니다.');
  assert.equal(page.bundle('icm-20').disabled, true);
  await page.controller.libStart('icm-20');
  held.go();
  await page.settled();
  assert.deepEqual([svc.sent('/api/lab/library-start').map(({ body }) => body), svc.lib.begun], [[{ bundle: 'base' }], [735]]);
  assert.match(page.runLine(), /^기본 — 735개 가운데 0개 있음 · 푸는 중/);
  assert.deepEqual([page.$('lib-stop').hidden, page.bundle('icm-20').disabled], [false, true]);
  svc.lib.fill(CONFIG, 3);
  svc.lib.to({ done: 3, state: 'waiting', waiting: 'game', skipped: [{ config: OTHER, items: 49, needed: 5.8 * 1024 ** 3, limit: 3.2 * 1024 ** 3 }] });
  await page.poll();
  assert.match(page.runLine(), /3개 있음 · 게임/);
  assert.match(page.notes(), /BTN 대 BB 싱글레이즈 40BB light: 메모리가 모자라 49개를 건너뛰었습니다/);
  assert.equal(page.$('lib-stop').hidden, false, 'one that waits can be stopped');
  const stop = svc.hold('/api/lab/library-stop');
  page.$('lib-stop').click();
  assert.equal(page.$('lib-stop').disabled, true);
  await page.controller.libStop();
  await stop.reached;
  stop.go();
  await page.settled();
  assert.deepEqual([svc.sent('/api/lab/library-stop').length, page.$('lib-stop').hidden], [1, true]);
  assert.match(page.runLine(), /중단했습니다.*푼 것은 남아 있고/);
  // The next batch is stopped as the first was.
  await page.begin('base');
  assert.equal(page.$('lib-stop').disabled, false);
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([svc.sent('/api/lab/library-stop').length, page.$('lib-stop').hidden], [2, true]);
  // Ended, and the service could not say so: that it was asked is said. (A start waits for the solve before it to be let go.)
  const waits = t.mock.method(globalThis, 'setTimeout');
  await page.begin('base');
  const { streets, queueMs } = page.controller.state.presets.limits;
  assert.ok(waits.mock.calls.some(({ arguments: [, ms] }) => ms === streets.river.replyMs + queueMs + 10_000));
  waits.mock.restore();
  svc.refusals['/api/lab/library-stop'] = { ok: false, code: 'LOCKED' };
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([page.runLine(), page.$('lib-stop').hidden], [LIBRARY_STOP_SENT_KO, true]);
  assert.deepEqual(svc.values(), []);
});

test('it looks again only while there is something to wait for: a batch, or files that have not been read', async (t) => {
  const svc = libraryService();
  svc.lib.fill(CONFIG, 26);
  const page = await libraryTab(t, { svc });
  assert.equal(page.runLine(), '푼 파일을 확인하고 있습니다.');
  assert.deepEqual(page.live().map(({ ms }) => ms), [5000]);
  await svc.lib.known();
  await page.poll();
  assert.deepEqual([page.runLine(), page.live().length, svc.asked()], ['', 0, ['library', 'library']]);
  assert.match(page.$('lib-bundles').children[0].textContent, /735개 가운데 26개 있음/);
  assert.equal(page.lib().config, CONFIG, 'the first with a report is picked');
  assert.equal(page.$('lib-config').value, CONFIG);
  await page.begin('base');
  assert.equal(page.live().length, 1);
  svc.lib.to({ state: 'done', leftMs: 0 });
  await page.poll();
  assert.deepEqual([page.live().length, page.$('lib-stop').hidden], [0, true]);
  assert.match(page.runLine(), /끝까지 풀었습니다/);
  // Left, it asks no more; a look that was due does nothing.
  await page.begin('base');
  await page.controller.setMode('spot');
  assert.equal(page.live().length, 0);
});

test('what the user picked stays picked when a report comes for another; what nobody picked moves on to the first with one, once', async (t) => {
  const svc = libraryService();
  const page = await libraryTab(t, { svc });
  const first = page.lib().config;
  assert.notEqual(first, OTHER);
  await page.begin('base');
  const comes = async (id) => { svc.lib.fill(id, 25); await page.poll(); await svc.lib.known(); await page.poll(); return [page.lib().config, page.$('lib-config').value]; };
  assert.deepEqual(await comes(OTHER), [OTHER, OTHER]);
  assert.deepEqual(await comes(CONFIG), [OTHER, OTHER], 'it has a report: it stays, though one before it has one now');
  const both = libraryService();
  for (const id of [OTHER, 'btn-bb-srp-100-light']) both.lib.fill(id, 25);
  await both.lib.known();
  assert.equal((await libraryTab(t, { svc: both })).lib().config, OTHER, 'the first of those with one');
  const other = libraryService();
  const chosen = await libraryTab(t, { svc: other });
  chosen.pick('lib-config', 'btn-bb-srp-100-light');
  other.lib.fill(CONFIG, 25);
  await chosen.begin('base');
  await other.lib.known();
  await chosen.poll();
  assert.deepEqual([chosen.lib().config, chosen.$('lib-config').value], ['btn-bb-srp-100-light', 'btn-bb-srp-100-light']);
});

test('a solve that is open is closed for a batch at the user’s word only, and the page lets go of its own', async (t) => {
  const page = await libraryTab(t, { tab: false });
  await riverThenFlopForm(page);
  const { solveId } = page.controller.state.solve;
  page.$('tab-library').click();
  await page.settled();
  assert.equal(page.$('solve-panel').hidden, true, 'it is not drawn here');
  page.svc.lib.holder = { solveId };
  await page.begin('base');
  assert.deepEqual(page.svc.lib.begun, [], 'nothing was closed unasked');
  assert.equal(page.controller.state.solve.solveId, solveId);
  assert.ok(page.view().includes(LIBRARY_REPLACE_KO));
  page.press('그 풀이를 닫고 라이브러리 풀기');
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/library-start').map(({ body }) => body), [{ bundle: 'base' }, { bundle: 'base', replace: solveId }]);
  assert.deepEqual([page.svc.lib.begun, page.lib().occupied], [[735], null]);
  assert.equal(page.controller.state.node ?? null, null, 'nothing that was read of the closed solve is kept');
  // Another's: an analysis is called what it is.
  const two = await libraryTab(t);
  two.svc.lib.holder = { solveId: 'flop-run-9', kind: 'analysis' };
  await two.begin('icm-20');
  assert.ok(two.view().includes(ANALYSIS_LIVE_KO));
  two.press('분석을 멈추고 라이브러리 풀기');
  await two.settled();
  assert.deepEqual(two.svc.sent('/api/lab/library-start').at(-1).body, { bundle: 'icm-20', replace: 'flop-run-9' });
});

test('an offer to close a solve for the library goes as a start of this page’s, tried again from this tab, takes the place', async (t) => {
  const page = await libraryTab(t, { tab: false });
  page.pick('f-street', 'river');
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(page.controller.state.solve, null);
  page.$('tab-library').click();
  await page.settled();
  page.svc.lib.holder = { solveId: 'other-1' };
  await page.begin('base');
  assert.equal(page.lib().occupied.id, 'other-1');
  assert.ok(page.view().includes(LIBRARY_REPLACE_KO));
  page.$('lab-retry-change').click();
  await page.settled();
  assert.deepEqual([page.controller.state.mode, typeof page.controller.state.solve?.solveId, page.lib().occupied], ['library', 'string', null]);
  assert.ok(!page.view().includes(LIBRARY_REPLACE_KO));
});

test('a preflop solve of the page’s own that a batch takes the place of is not kept as one that could be read', async (t) => {
  const page = await libraryTab(t, { tab: false });
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: true, preflop: { solveId: PREFLOP, specHash: 'f'.repeat(64), state: 'done', phase: null, iteration: 150, maxIterations: null, elapsedMs: 0, limitMs: 60_000, code: null } };
  page.$('tab-preflop').click();
  await page.settled();
  await page.controller.preStart({ seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null });
  assert.equal(page.controller.state.pre.solve.solveId, PREFLOP);
  page.$('tab-library').click();
  await page.settled();
  page.svc.lib.holder = { solveId: PREFLOP };
  await page.begin('base');
  assert.equal(page.controller.state.pre.solve.solveId, PREFLOP);
  page.press('그 풀이를 닫고 라이브러리 풀기');
  await page.settled();
  assert.deepEqual([page.svc.lib.begun, page.controller.state.pre.solve], [[735], null]);
  // One the preflop tab shows no more (the start after it was refused) is let go of too: the next start does not name it.
  const two = await libraryTab(t, { tab: false });
  const asks = '/api/lab/preflop-solve';
  const game = { seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null };
  const starts = () => two.svc.sent(asks, 'POST').map(({ body }) => body.replace);
  two.svc.refusals[asks] = { ok: true, preflop: { solveId: PREFLOP, specHash: 'f'.repeat(64), state: 'done', phase: null, iteration: 150, maxIterations: null, elapsedMs: 0, limitMs: 60_000, code: null } };
  two.$('tab-preflop').click();
  await two.settled();
  await two.controller.preStart(game);
  two.svc.refusals[asks] = { ok: false, code: 'LAB_BUSY' };
  await two.controller.preStart(game);
  assert.deepEqual([two.controller.state.pre.solve, starts()], [null, [undefined, PREFLOP]]);
  two.$('tab-library').click();
  await two.settled();
  two.svc.lib.holder = { solveId: PREFLOP };
  await two.begin('base');
  two.press('그 풀이를 닫고 라이브러리 풀기');
  await two.settled();
  two.$('tab-preflop').click();
  await two.settled();
  await two.controller.preStart(game);
  assert.deepEqual(starts(), [undefined, PREFLOP, undefined]);
  // Another solve that is closed for the batch leaves the result of one that is over where it is; the next start names neither.
  const three = await libraryTab(t, { tab: false });
  three.svc.refusals[asks] = { ok: true, preflop: { solveId: PREFLOP, specHash: 'f'.repeat(64), state: 'done', phase: null, iteration: 150, maxIterations: null, elapsedMs: 0, limitMs: 60_000, code: null } };
  three.$('tab-preflop').click();
  await three.settled();
  await three.controller.preStart(game);
  three.$('tab-library').click();
  await three.settled();
  three.svc.lib.holder = { solveId: 'another-solve' };
  await three.begin('base');
  three.press('그 풀이를 닫고 라이브러리 풀기');
  await three.settled();
  assert.deepEqual([three.svc.lib.begun, three.controller.state.pre.solve?.solveId], [[735], PREFLOP]);
  three.$('tab-preflop').click();
  await three.settled();
  await three.controller.preStart(game);
  assert.deepEqual(three.svc.sent(asks, 'POST').map(({ body }) => body.replace), [undefined, undefined]);
});

test('what a start is refused for is said, and the next one can be made', async (t) => {
  const page = await libraryTab(t);
  page.svc.lib.same = false;
  await page.begin('base');
  assert.match(page.view(), /학습 서비스를 다시 시작한 뒤/);
  assert.doesNotMatch(page.view(), /구성을 고르고/);
  assert.equal(page.$('lib-stop').hidden, true);
  page.svc.lib.same = true;
  page.svc.refusals['/api/lab/library-start'] = { ok: false, code: 'LIBRARY_BUSY' };
  await page.begin('base');
  assert.match(page.view(), /다른 묶음을 풀고 있습니다/);
  await page.begin('base');
  assert.doesNotMatch(page.view(), /다른 묶음을 풀고 있습니다/);
  assert.deepEqual(page.svc.lib.begun, [735]);
});

test('a report is read when it is asked for, says what it is of, and goes as another configuration is picked', async (t) => {
  const page = await reported(t);
  const { svc } = page;
  assert.deepEqual(svc.values(), [`library-report?config=${CONFIG}`]);
  const { report, source } = page.lib().report;
  assert.deepEqual([report.set, report.rows.length], ['fs1-25', 25]);
  for (const text of ['BTN 대 BB 싱글레이즈 20BB light · 플랍 25개', `${source.id}@${source.version}`, '재지 않았습니다', '질감별', '플랍마다']) assert.ok(page.view().includes(text), text);
  assert.equal(page.buttons().filter((b) => b.dataset.labCell?.startsWith('lib:')).length, 25);
  const { flop } = report.rows[0];
  assert.deepEqual([page.cell(`lib:${flop}`).getAttribute('aria-label'), page.cell(`lib:${flop}`).querySelectorAll('.lab-cards').length], [`${flop} 플랍 보기`, 1]);
  page.pick('lib-config', CONFIG);
  assert.ok(page.lib().report, 'the same one again: what is shown of it stays');
  page.pick('lib-config', OTHER);
  assert.deepEqual([page.lib().report, svc.values().length], [null, 1]);
  assert.doesNotMatch(page.view(), /질감별/);
  await page.read();
  assert.match(page.view(), /25개가 다 풀리지 않아.* 25개가 더 필요/);
  assert.doesNotMatch(page.view(), /구성을 고르고/, 'one thing is said at a time');
  assert.equal(page.$('lib-read').disabled, false);
  await page.read(CONFIG);
  assert.doesNotMatch(page.view(), /더 필요/);
  assert.match(page.view(), /질감별/);
});

test('each bundle, configuration, flop and decision on screen is drawn with what is said of it', async (t) => {
  const svc = libraryService();
  svc.lib.fill('btn-bb-srp-20-light-icm', 49);
  const page = await reported(t, { svc });
  const { bundles, configs } = page.lib().there;
  const text = (nodes) => [...nodes].map((node) => node.textContent);
  const rows = libraryBundleRows(bundles);
  assert.deepEqual([...new Set(rows.map(({ action }) => action))], ['이어서 풀기', null, '풀기']);
  assert.deepEqual([...page.$('lib-bundles').children].map((item) => [...text(item.querySelectorAll('span')), ...[...item.querySelectorAll('button')].map((b) => [b.textContent, b.getAttribute('aria-label')])]),
    rows.map(({ id, text: said, action }) => [said, ...(action === null ? [] : [[action, `${bundles.find((one) => one.id === id).name} ${action}`]])]));
  assert.deepEqual([...page.$('lib-config').children].map((one) => [one.value, one.textContent]), configs.map((config) => [config.id, libraryConfigLabel(config)]));
  // The flops of a report: the cards, the name for who does not see them, and the numbers.
  const view = libraryReportView(page.lib().report);
  const lines = [...page.$('lab-view').querySelectorAll('tr')].filter((tr) => tr.querySelectorAll('button').length > 0);
  assert.equal(new Set(view.flops.rows.map(({ cells: said }) => said.join())).size, 25);
  assert.deepEqual(lines.map((tr) => { const [b] = tr.querySelectorAll('button'); return [b.getAttribute('aria-label'), b.dataset.labCell, text(tr.children).slice(1)]; }),
    view.flops.rows.map(({ flop, cells: said }) => [`${flop} 플랍 보기`, `lib:${flop}`, said]));
  const drawn = lines.map((tr) => [...tr.querySelectorAll('.lab-cards')[0].children].map((card) => card.getAttribute('aria-label')).join());
  assert.equal(new Set(drawn).size, 25, drawn[0]);
  // The decisions of a flop, and what the whole range does at the one that is looked at.
  page.cell(`lib:${view.flops.rows[3].flop}`).click();
  await page.settled();
  const { nodes, config } = page.lib().flop;
  const places = () => page.buttons().filter((b) => b.dataset.labCell?.startsWith('lib:at:'));
  assert.deepEqual(places().map((b) => [b.dataset.labCell, b.textContent]), nodes.map((_, at) => [`lib:at:${at}`, libraryPlace(nodes, at, config)]));
  const at = nodes.findIndex(({ actions, overall }) => actions.length > 2 && overall !== null);
  places()[at].click();
  const { mix } = libraryNodeView(nodes[at], config);
  assert.ok(mix.length > 2);
  assert.deepEqual(text([...page.$('lab-view').querySelectorAll('.lab-pre-freq')][0].children), mix.map(({ label, share }) => `${label} ${share}`));
});

test('only the latest reading is shown: not one of a configuration that is no longer picked', async (t) => {
  const svc = libraryService();
  svc.lib.fill(OTHER, 25);
  const page = await reported(t, { svc });
  const late = svc.hold('/api/lab/library-report');
  page.$('lib-read').click();
  await late.reached;
  assert.match(page.view(), /리포트를 읽고 있습니다/);
  assert.equal(page.$('lib-read').disabled, true);
  // (Nothing else is to be asked for meanwhile.)
  assert.deepEqual([page.lib().report, page.$('lib-compare').disabled], [null, true]);
  page.pick('lib-config', OTHER);
  late.go();
  await page.settled();
  assert.deepEqual([page.lib().report, page.lib().reading], [null, false]);
  await page.read();
  assert.equal(page.lib().report.config.id, OTHER);
  // Another picked and read while the one before is on its way: what that one says is not shown for it.
  const [before, after] = [svc.hold('/api/lab/library-report'), svc.hold('/api/lab/library-report')];
  page.$('lib-read').click();
  await before.reached;
  page.pick('lib-config', CONFIG);
  page.$('lib-read').click();
  before.go();
  await after.reached;
  assert.deepEqual([page.lib().report, page.lib().reading], [null, true]);
  after.go();
  await page.settled();
  assert.equal(page.lib().report.config.id, CONFIG);
});

test('depths are set side by side over the largest set every one of them has', async (t) => {
  const svc = libraryService();
  svc.lib.fill(OTHER, 49);
  svc.lib.fill('btn-bb-srp-100-light', 30);
  svc.lib.fill('btn-bb-srp-10-light', 24);
  await svc.lib.known();
  const page = await reported(t, { svc });
  assert.equal(page.$('lib-compare').disabled, false);
  page.$('lib-compare').click();
  await page.settled();
  const three = [CONFIG, OTHER, 'btn-bb-srp-100-light'];
  assert.deepEqual(svc.values().slice(1), [...['btn-bb-srp-10-light', ...three].map((id) => `library-report?config=${id}`), ...three.map((id) => `library-report?config=${id}&most=25`)]);
  assert.match(page.view(), /스택 깊이별 비교 · 플랍 25개/);
  assert.deepEqual(cells(page)[0], ['무엇', '20BB', '40BB', '100BB']);
  assert.ok(page.lib().report, 'the report stays under it');
  // Asked for from a flop of the report: that goes, and the depths are shown.
  page.buttons().find((b) => /플랍 보기/.test(b.getAttribute('aria-label') ?? '')).click();
  await page.settled();
  assert.deepEqual([page.lib().flop !== null, page.$('lib-compare').disabled], [true, false]);
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual([page.lib().flop, page.lib().compare.length], [null, 3]);
  assert.match(page.view(), /스택 깊이별 비교 · 플랍 25개/);
  const before = svc.values().length;
  // One of them that cannot be read: said, and none is shown in its place. (The first asked is one that was short when they were counted.)
  let asked = 0;
  const second = svc.hold((route) => route === '/api/lab/library-report' && (asked += 1) === 2);
  page.$('lib-compare').click();
  await second.reached;
  svc.answerWith = { ok: false, code: 'LIBRARY_SET_MISSING', missing: 2 };
  second.go();
  await page.settled();
  assert.deepEqual([page.lib().compare, svc.values().length - before], [null, 2]);
  assert.match(page.view(), /2개가 더 필요/);
  // One that was short may be so still, and nothing else: what else it says is said.
  svc.refusals['/api/lab/library-report'] = { ok: false, code: 'LIBRARY_ITEM_MISSING' };
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual([page.lib().compare, page.lib().error, svc.values().length - before], [null, 'LIBRARY_ITEM_MISSING', 3]);
  // The configuration changes while the first of them is on its way: the others are not asked for, and none is shown.
  const late = svc.hold('/api/lab/library-report');
  page.$('lib-compare').click();
  await late.reached;
  page.pick('lib-config', OTHER);
  late.go();
  await page.settled();
  assert.deepEqual([page.lib().compare, svc.values().length - before], [null, 4]);
  // Two depths are enough, one is not.
  for (const [filled, able] of [[[CONFIG], false], [[CONFIG, OTHER], true]]) {
    const few = libraryService();
    for (const id of filled) few.lib.fill(id, 25);
    const at = await reported(t, { svc: few });
    assert.equal(at.$('lib-compare').disabled, !able, String(filled));
    await at.controller.libCompare();
    assert.equal(few.values().length, able ? 5 : 1, String(filled));
    assert.equal(/스택 깊이별 비교/.test(at.view()), able);
  }
  // Nothing to compare: nothing is asked.
  page.pick('lib-config', 'sb-bb-srp-20-light');
  assert.equal(page.$('lib-compare').disabled, true);
  await page.controller.libCompare();
  assert.equal(svc.values().length - before, 4);
});

test('depths that have more flops than when they were counted are set side by side over what they have now', async (t) => {
  const svc = libraryService();
  for (const id of [CONFIG, OTHER]) svc.lib.fill(id, 25);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  page.pick('lib-config', CONFIG);
  for (const id of [CONFIG, OTHER]) svc.lib.fill(id, 49);
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual(page.lib().compare.map(({ config, report }) => [config.id, report.set]), [CONFIG, OTHER].map((id) => [id, 'fs1-49']));
  assert.equal(svc.values().length, 4, 'each is asked for once');
});

test('a depth that got its last flop since they were counted is one of those set side by side', async (t) => {
  const svc = libraryService();
  for (const id of [CONFIG, OTHER]) svc.lib.fill(id, 49);
  svc.lib.fill('btn-bb-srp-100-light', 24);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  page.pick('lib-config', CONFIG);
  svc.lib.fill('btn-bb-srp-100-light', 25);
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual(page.lib().compare.map(({ config, report }) => [config.id, report.set]), [CONFIG, OTHER, 'btn-bb-srp-100-light'].map((id) => [id, 'fs1-25']));
  assert.deepEqual(cells(page)[0], ['무엇', '20BB', '40BB', '100BB']);
});

test('a depth that made the set smaller and is gone as it is read again: that is said, and the others are not shown over so few', async (t) => {
  const svc = libraryService();
  for (const id of [CONFIG, OTHER]) svc.lib.fill(id, 49);
  svc.lib.fill('btn-bb-srp-100-light', 24);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  page.pick('lib-config', CONFIG);
  svc.lib.fill('btn-bb-srp-100-light', 25);
  // (The fifth question is the first of those over twenty-five flops.)
  let asked = 0;
  const again = svc.hold((route) => route === '/api/lab/library-report' && (asked += 1) === 5);
  page.$('lib-compare').click();
  await again.reached;
  svc.lib.lose('btn-bb-srp-100-light', 24);
  again.go();
  await page.settled();
  assert.deepEqual([page.lib().compare, page.lib().error], [null, 'LIBRARY_SET_MISSING']);
  assert.match(page.view(), /1개가 더 필요/);
  // Asked for once more it is one that is short, and the two are shown over what they have.
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual(page.lib().compare.map(({ config, report }) => [config.id, report.set]), [CONFIG, OTHER].map((id) => [id, 'fs1-49']));
});

test('a depth that is gone as the depths are read is said to be, also when what there is was looked at again since the button was pressed', async (t) => {
  const svc = libraryService();
  for (const id of [CONFIG, OTHER]) svc.lib.fill(id, 25);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  await page.begin('base'); // (so that it goes on looking)
  page.pick('lib-config', CONFIG);
  const look = svc.hold('/api/lab/library');
  await page.poll({ wait: false });
  await look.reached;
  page.$('lib-compare').click();
  svc.lib.lose(OTHER, 24);
  look.go();
  await page.settled();
  assert.deepEqual([page.lib().compare, page.lib().error], [null, 'LIBRARY_SET_MISSING']);
  assert.match(page.view(), /1개가 더 필요/);
});

test('a depth that has lost a flop since they were counted: all of them are read over the set they still have', async (t) => {
  const svc = libraryService();
  for (const id of [CONFIG, OTHER, 'btn-bb-srp-100-light']) svc.lib.fill(id, 95);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  page.pick('lib-config', CONFIG);
  svc.lib.lose(OTHER, 60);
  page.$('lib-compare').click();
  await page.settled();
  const ids = [CONFIG, OTHER, 'btn-bb-srp-100-light'];
  assert.deepEqual(svc.values(), [...['btn-bb-srp-10-light', ...ids].map((id) => `library-report?config=${id}`), ...ids.map((id) => `library-report?config=${id}&most=49`)]);
  assert.deepEqual(page.lib().compare.map(({ config, report }) => [config.id, report.set]), ids.map((id) => [id, 'fs1-49']));
  assert.match(page.view(), /스택 깊이별 비교 · 플랍 49개/);
  assert.match(page.view(), /보통 1\.4%p, 클 때 3\.5%p/);
  assert.match(page.view(), /푼 정확도\(가장 큰 플랍 · 평균\)/);
});

test('one flop: its decisions, a class of one, and back to the report; nothing more is asked for', async (t) => {
  const page = await reported(t);
  const { flop } = page.lib().report.report.rows[1];
  const late = page.svc.hold('/api/lab/library-flop');
  page.cell(`lib:${flop}`).click();
  await late.reached;
  assert.equal(page.cell(`lib:${flop}`).disabled, true, 'one at a time');
  late.go();
  await page.settled();
  assert.deepEqual(page.svc.values().slice(1), [`library-flop?config=${CONFIG}&board=${flop}`]);
  const { nodes } = page.lib().flop;
  const places = () => page.buttons().filter((b) => b.dataset.labCell?.startsWith('lib:at:'));
  assert.deepEqual([places().length, places().map((b) => b.getAttribute('aria-pressed')).indexOf('true')], [nodes.length, 0]);
  assert.match(page.view(), /이 자리에 이르는 몫 100\.0%/);
  assert.ok(page.view().includes('착취 가능성(시작 팟 대비) 0.28% · 반복 120번'), page.view().slice(0, 300));
  const group = page.$('lab-view').querySelectorAll('.lab-pf-nodes')[0];
  assert.deepEqual([group.getAttribute('role'), group.getAttribute('aria-label')], ['group', '플랍의 결정 자리']);
  places()[1].click();
  assert.equal(places()[1].getAttribute('aria-pressed'), 'true');
  assert.match(page.view(), /BB 체크 → BTN의 차례이 자리에 이르는 몫/);
  const aces = page.buttons().find((b) => b.dataset.labCell?.startsWith('lib:1') && /^AA/.test(b.textContent));
  aces.click();
  assert.match(page.view(), /AA — 이 자리에 온 레인지의 33\.3%/);
  places()[0].click();
  assert.doesNotMatch(page.view(), /AA — /, 'a class of another decision');
  assert.match(page.view(), /칸을 누르면/);
  // A decision hardly anything comes to has no classes, and none is to be picked.
  Object.assign(nodes[2], { overall: null, worth: null, classes: [] });
  places()[2].click();
  assert.match(page.view(), /거의 이르지 않아/);
  assert.doesNotMatch(page.view(), /칸을 누르면/);
  page.press('리포트로 돌아가기');
  await page.settled();
  assert.match(page.view(), /질감별/);
  assert.equal(page.svc.values().length, 2);
  // One that is gone from the folder: said over the report, which stays.
  page.svc.refusals['/api/lab/library-flop'] = { ok: false, code: 'LIBRARY_ITEM_MISSING' };
  page.cell(`lib:${flop}`).click();
  await page.settled();
  assert.match(page.view(), /이 플랍은 아직 풀지 않았거나.*질감별/s);
});

test('another configuration is set beside its own depths, and its flops are read, looked into and opened as its own', async (t) => {
  const [it, deeper] = ['btn-bb-3bp-20-light', 'btn-bb-3bp-40-light'];
  const svc = libraryService();
  for (const id of [it, deeper]) svc.lib.fill(id, 25);
  const page = await reported(t, { svc });
  await page.read(it);
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual(svc.values().slice(2), [20, 40, 60, 100].map((depth) => `library-report?config=btn-bb-3bp-${depth}-light`));
  assert.deepEqual(page.lib().compare.map(({ config }) => config.id), [it, deeper]);
  const { rows } = page.lib().report.report;
  const { flop } = rows[2];
  assert.ok(![LIBRARY_STAR_KO, LIBRARY_BOUND_STAR_KO, LIBRARY_ESTIMATE_KO].some((said) => page.view().includes(said)));
  page.cell(`lib:${flop}`).click();
  await page.settled();
  assert.equal(svc.values().at(-1), `library-flop?config=${it}&board=${flop}`);
  const { end, board } = page.lib().flop;
  assert.ok(page.view().startsWith('BTN 대 BB 3벳 20BB light'), page.view().slice(0, 120));
  // Any class can be picked, and is put back by picking it again; the next one takes its place.
  const press = (cls) => page.buttons().find((b) => b.dataset.labCell?.startsWith('lib:0') && b.textContent.startsWith(cls)).click();
  const picked = () => /(\S+) — 이 자리에 온 레인지의/.exec(page.view())?.[1] ?? null;
  const seen = ['AKs', 'AKs', '72o', 'AA', 'AA'].map((cls) => { press(cls); return picked(); });
  assert.deepEqual(seen.map((cls) => cls?.replace(/^.*(AKs|72o|AA)$/, '$1') ?? null), ['AKs', null, '72o', 'AA', null]);
  assert.match(page.view(), /칸을 누르면/);
  // How well a flop was solved is said of that flop; and what the star is, as soon as a row of the report has one.
  Object.assign(end, { iterations: 80, gapShare: 0.0017 });
  press('AKs');
  assert.ok(page.view().includes('착취 가능성(시작 팟 대비) 0.17% · 반복 80번'));
  rows[2].ev[1] = { ...rows[2].ev[1], value: 1, bound: 0.25, missing: 0.002 };
  // And of the decision on screen, when its value is estimated: what it may be off by, and once what that leaves out.
  Object.assign(page.lib().flop.nodes[0], { worth: { value: 1.5, bound: 0.25, missing: 0.002, unread: 0 } });
  press('AKs');
  press('AKs');
  assert.match(page.view(), /이 자리의 값 1\.50BB — 어림, ±0\.25BB\(시작 팟의 1\.5%\)까지\./);
  assert.equal(page.view().split(LIBRARY_ESTIMATE_KO).length, 2);
  page.press('리포트로 돌아가기');
  await page.settled();
  assert.ok(page.view().includes(LIBRARY_BOUND_STAR_KO) && !page.view().includes(LIBRARY_STAR_KO));
  assert.equal(page.view().split(LIBRARY_ESTIMATE_KO).length, 2);
  page.cell(`lib:${flop}`).click();
  await page.settled();
  page.press('이 플랍을 스팟 풀이에서 열기');
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/spot').map(({ body }) => body), [{ seated: 6, potType: '3bp', opener: 'BTN', defender: 'BB', street: 'flop', tree: 'light', depth: 20, board }]);
});

test('a flop is opened as the lab’s own spot, by the form of its configuration', async (t) => {
  const page = await reported(t);
  const { flop } = page.lib().report.report.rows[0];
  page.cell(`lib:${flop}`).click();
  await page.settled();
  const { board } = page.lib().flop;
  page.press('이 플랍을 스팟 풀이에서 열기');
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/spot').map(({ body }) => body), [{ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', tree: 'light', depth: 20, board }]);
  assert.equal(page.controller.state.mode, 'spot');
  assert.ok(page.controller.state.spot.spotId);
  assert.deepEqual([page.lib().report, page.lib().flop, page.lib().there], [null, null, null]);
});

test('what came through the gate goes with the view: a minute without it, out of sight, another tab, a lock, a refused authorization', async (t) => {
  const ways = {
    minute: (page) => page.endMinute(),
    hidden: (page) => page.hide(),
    tab: (page) => page.$('tab-trainer').click(),
    lock: async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); },
    refused: async (page) => { page.svc.refusals['/api/lab/gate'] = { ok: false, code: 'UNAUTHORIZED' }; page.checkGate(); await page.settled(); },
  };
  for (const [name, away] of Object.entries(ways)) {
    const page = await reported(t);
    page.cell(`lib:${page.lib().report.report.rows[0].flop}`).click();
    await page.settled();
    await away(page);
    bare(page, name);
    assert.equal(page.live().length, 0, name);
  }
});

test('a cover that is lifted, and a lock that is over: what there is is asked for again, and no value', async (t) => {
  const page = await reported(t);
  const values = page.svc.values().length;
  page.hide();
  page.back();
  await page.settled();
  assert.deepEqual([page.$('lib-bundles').children.length, page.lib().report, page.svc.values().length, page.lib().config], [5, null, values, CONFIG]);
  page.svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  bare(page, 'locked');
  assert.equal(page.$('lib-read').disabled, true);
  page.svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.$('lib-bundles').children.length, page.svc.values().length], [5, values]);
});

test('an answer that was on its way when the view was covered or locked is not shown', async (t) => {
  for (const [name, away] of Object.entries({ hidden: (page) => page.hide(), tab: (page) => { page.$('tab-trainer').click(); page.$('tab-library').click(); } })) {
    const page = await reported(t);
    const held = page.svc.hold('/api/lab/library-report');
    page.$('lib-read').click();
    await held.reached;
    away(page);
    held.go();
    await page.settled();
    assert.equal(page.lib().report, null, name);
    assert.doesNotMatch(page.view(), /질감별/, name);
  }
  // A measurement run that is open when the reading comes: the page is locked by the answer.
  const page = await reported(t);
  page.svc.locked = 'GRID_LOCKED';
  page.$('lib-read').click();
  await page.settled();
  assert.equal(page.controller.state.locked, true);
  bare(page, 'the answer locks');
});

test('a batch is stopped while a measurement run keeps everything from being said, and told once it is over', async (t) => {
  const page = await libraryTab(t);
  await page.begin('base');
  page.svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.$('lib-stop').hidden, page.$('lib-stop').disabled, page.runLine()], [false, false, '']);
  page.$('lib-stop').click();
  await page.settled();
  assert.equal(page.svc.lib.status.code, 'USER');
  assert.deepEqual([page.runLine(), page.$('lib-stop').hidden], [LIBRARY_STOP_SENT_KO, false]);
  page.svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.match(page.runLine(), /중단했습니다/);
});

test('a page opened while a measurement run keeps everything from being said can stop a batch it knows nothing of', async (t) => {
  const svc = libraryService();
  svc.lib.lab.begin('base');
  svc.locked = 'GRID_LOCKED';
  const page = await libraryTab(t, { svc });
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden, page.$('lib-stop').disabled, page.runLine()], [null, false, false, '']);
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([svc.lib.status.code, page.runLine(), page.$('lib-stop').hidden, svc.sent('/api/lab/library-stop').length], ['USER', LIBRARY_STOP_SENT_KO, false, 1]);
  svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden], [false, true]);
  assert.match(page.runLine(), /중단했습니다/);
});

test('that a batch was told to go is said of the lock it was told in: behind the next one there may be another', async (t) => {
  const svc = libraryService();
  const page = await libraryTab(t, { svc });
  await page.begin('base');
  svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  page.$('lib-stop').click();
  await page.settled();
  assert.equal(page.runLine(), LIBRARY_STOP_SENT_KO);
  // The gate is looked at again, and is closed as it was: this is the same lock.
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.controller.state.locked, page.runLine(), page.$('lib-stop').hidden], [true, LIBRARY_STOP_SENT_KO, false]);
  // The run ends while another tab is on, another page begins a batch, and another run is opened.
  page.$('tab-trainer').click();
  svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.equal(page.controller.state.locked, false);
  svc.lib.lab.begin('icm-20');
  svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  page.$('tab-library').click();
  await page.settled();
  assert.deepEqual([page.controller.state.locked, page.runLine(), page.$('lib-stop').hidden], [true, '', false]);
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([svc.lib.status.code, page.runLine(), page.$('lib-stop').hidden], ['USER', LIBRARY_STOP_SENT_KO, false]);
});

test('a batch another page began behind a gate this one never saw open: it can be stopped too', async (t) => {
  const svc = libraryService();
  const page = await libraryTab(t, { svc });
  await page.begin('base');
  svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  page.$('lib-stop').click();
  await page.settled();
  assert.equal(svc.lib.status.code, 'USER');
  // The run ended, the other page began a batch and another run was opened, all while this page was hidden.
  svc.lib.lab.begin('icm-20');
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.controller.state.locked, svc.lib.status.state], [true, 'running']);
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([svc.lib.status.code, svc.sent('/api/lab/library-stop').length], ['USER', 2]);
});

test('a batch another page began since this one heard of none: it can be stopped behind the gate, and is looked for when a start is refused for it', async (t) => {
  const svc = libraryService();
  const page = await libraryTab(t, { svc });
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden, page.live().length], [false, true, 0]);
  svc.lib.lab.begin('icm-20');
  page.svc.refusals['/api/lab/library-start'] = { ok: false, code: 'LIBRARY_BUSY' };
  await page.begin('base');
  assert.deepEqual([page.lib().live, page.live().length], [false, 1], 'refused for another: it looks again');
  await page.poll();
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden, page.bundle('base').disabled], [true, false, true]);
  svc.lib.to({ state: 'done', leftMs: 0 });
  await page.poll();
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden, page.live().length], [false, true, 0]);
  svc.lib.lab.begin('icm-20');
  svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden, page.$('lib-stop').disabled], [false, false, false]);
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([svc.lib.status.code, page.runLine(), page.$('lib-stop').hidden, svc.sent('/api/lab/library-stop').length], ['USER', LIBRARY_STOP_SENT_KO, false, 1]);
});

test('a connection that is gone: it stops looking and says so, and looks again when asked', async (t) => {
  const page = await libraryTab(t);
  await page.begin('base');
  page.svc.refusals['/api/lab/library'] = LOST;
  await page.poll();
  assert.deepEqual([page.runLine(), page.live().length, page.$('lib-recheck').hidden], [LIBRARY_STALLED_KO, 0, false]);
  page.$('lib-recheck').click();
  await page.settled();
  assert.match(page.runLine(), /푸는 중/);
  assert.deepEqual([page.$('lib-recheck').hidden, page.live().length], [true, 1]);
  // A stop that was not heard: the batch is still there to be stopped.
  page.svc.refusals['/api/lab/library-stop'] = LOST;
  page.$('lib-stop').click();
  await page.settled();
  assert.deepEqual([page.lib().live, page.$('lib-stop').hidden], [true, false]);
  // A start that was not heard: it may have begun, and what there is is looked at when asked.
  const svc = libraryService();
  svc.lib.fill(CONFIG, 3);
  const three = await libraryTab(t, { svc });
  assert.equal(three.live().length, 1, 'the files have not been read: another look is due');
  const sent = svc.hold('/api/lab/library-start');
  three.bundle('base').click();
  await sent.reached; // (the service has done it)
  svc.answerWith = LOST;
  sent.go();
  await three.settled();
  assert.deepEqual([three.$('lab-lost').hidden, three.lib().error], [false, null], 'the page says it, as of any look');
  assert.deepEqual([three.svc.lib.begun.length, three.lib().live, three.$('lib-stop').hidden, three.runLine(), three.$('lib-recheck').hidden, three.live().length], [1, false, true, LIBRARY_STALLED_KO, false, 0]);
  three.$('lib-recheck').click();
  await three.settled();
  assert.match(three.runLine(), /푸는 중/);
  assert.equal(three.$('lab-lost').hidden, true);
  assert.deepEqual([three.$('lib-stop').hidden, three.$('lib-recheck').hidden, three.live().length], [false, true, 1]);
  // A busy service is asked again by itself.
  const two = await libraryTab(t);
  await two.begin('base');
  two.svc.refusals['/api/lab/library'] = { ok: false, code: 'LAB_BUSY' };
  await two.poll();
  assert.equal(two.live().length, 1);
  // So is one that is busy as the page is told to look again.
  two.svc.refusals['/api/lab/library'] = LOST;
  await two.poll();
  two.svc.refusals['/api/lab/library'] = { ok: false, code: 'LAB_BUSY' };
  two.$('lib-recheck').click();
  await two.settled();
  assert.deepEqual([two.$('lib-recheck').hidden, two.live().length], [true, 1]);
});

test('whatever the service says of the batch after an answer that was lost, the page goes on from there', async (t) => {
  const goesOn = async (page, name) => {
    assert.match(page.runLine(), /푸는 중/, name);
    assert.deepEqual([page.$('lib-recheck').hidden, page.$('lib-stop').hidden, page.$('lab-lost').hidden, page.lib().error], [true, false, true, null], name);
    for (const done of [7, 8]) {
      page.svc.lib.to({ done });
      await page.poll();
      assert.match(page.runLine(), new RegExp(`735개 가운데 ${done}개 있음`), name);
    }
  };
  // The start is pressed again, and that is heard.
  const again = await libraryTab(t);
  again.svc.refusals['/api/lab/library-start'] = LOST;
  await again.begin('base');
  assert.deepEqual([again.runLine(), again.live().length], [LIBRARY_STALLED_KO, 0]);
  await again.begin('base');
  await goesOn(again, 'started again');
  // A look was due as the start was on its way, and has its turn after it.
  const svc = libraryService();
  svc.lib.fill(CONFIG, 3);
  const queued = await libraryTab(t, { svc });
  const start = svc.hold('/api/lab/library-start');
  queued.bundle('base').click();
  await start.reached;
  await queued.poll({ wait: false });
  svc.answerWith = LOST;
  start.go();
  await queued.settled();
  await goesOn(queued, 'looked at');
  // A stop is heard.
  const stopped = await libraryTab(t);
  await stopped.begin('base');
  stopped.svc.refusals['/api/lab/library'] = LOST;
  await stopped.poll();
  stopped.$('lib-stop').click();
  await stopped.settled();
  assert.match(stopped.runLine(), /중단했습니다/);
  assert.deepEqual([stopped.$('lib-recheck').hidden, stopped.$('lib-stop').hidden, stopped.live().length], [true, true, 0]);
});

test('what was read stays as the page looks again, and a start that is refused by a busy service takes no look away', async (t) => {
  const page = await reported(t);
  const before = page.svc.values();
  page.svc.refusals['/api/lab/library-start'] = LOST;
  await page.begin('base');
  page.$('lib-recheck').click();
  await page.settled();
  assert.match(page.view(), /플랍 25개가 1,755개를 대신/);
  assert.deepEqual([page.lib().report?.config.id, page.svc.values()], [CONFIG, before], 'nothing is read for it');
  // (A batch of another page is going on, so that this one looks.)
  const svc = libraryService();
  svc.lib.fill(CONFIG, 3);
  const busy = await libraryTab(t, { svc });
  for (const code of ['LAB_BUSY', 'LOCKED']) {
    svc.refusals['/api/lab/library-start'] = { ok: false, code };
    assert.equal(busy.live().length, 1);
    await busy.begin('base');
    assert.deepEqual([busy.lib().error, busy.runLine() === LIBRARY_STALLED_KO, busy.$('lib-recheck').hidden, busy.live().length], [code, false, true, 1], code);
  }
});

test('the tab opened again goes on looking as it did the first time; a reading that is refused to the whole page takes the tab’s content with it', async (t) => {
  const page = await libraryTab(t);
  await page.begin('base');
  await page.controller.setMode('spot');
  page.$('tab-library').click();
  await page.settled();
  for (const done of [7, 8]) {
    page.svc.lib.to({ done });
    await page.poll();
    assert.match(page.runLine(), new RegExp(`735개 가운데 ${done}개 있음`));
  }
  page.svc.refusals['/api/lab/library'] = LOST;
  await page.poll();
  assert.equal(page.runLine(), LIBRARY_STALLED_KO);
  page.svc.lib.to({ done: 9 });
  page.$('lib-recheck').click();
  await page.settled();
  assert.match(page.runLine(), /735개 가운데 9개 있음/);
  page.svc.refusals['/api/lab/library-report'] = { ok: false, code: 'UNAUTHORIZED' };
  await page.read(CONFIG);
  assert.equal(page.controller.state.readError, 'UNAUTHORIZED');
  bare(page, 'no longer let in');
});

test('a paint that fails leaves nothing of the library on screen', async (t) => {
  const page = await reported(t);
  const mend = page.breakPaint('lib-read');
  page.controller.repaint();
  assert.deepEqual([page.view(), page.$('lib-bundles').children.length, page.$('lib-config').children.length, page.$('lib-from').children.length, page.$('lib-stop').hidden], ['', 0, 0, 0, true]);
  mend();
  assert.match(page.view(), /질감별/);
  assert.deepEqual([page.$('lib-bundles').children.length, page.$('lib-config').children.length, page.$('lib-from').children.length], [5, 19, 1]);
});

test('a page that is left, or is no longer let in, keeps nothing of the library on it and looks no more', async (t) => {
  const ways = {
    left: (page) => page.doc.defaultView.fire('pagehide', { persisted: false }),
    // (No paint gets as far as this tab: what takes things off does it by itself.)
    refused: async (page) => {
      const mend = page.breakPaint();
      page.svc.refusals['/api/lab/gate'] = { ok: false, code: 'UNAUTHORIZED' };
      page.checkGate();
      await page.settled();
      mend({ paint: false });
    },
  };
  for (const [name, away] of Object.entries(ways)) {
    const page = await libraryTab(t);
    await page.begin('base');
    Object.assign(page.svc.lib.status, { failed: 2 });
    await page.poll();
    const drawn = () => [page.runLine() !== '', page.notes() !== '', page.$('lib-stop').hidden, page.$('lib-bundles').children.length, page.$('lib-config').children.length, page.$('lib-from').children.length, page.live().length];
    assert.deepEqual(drawn(), [true, true, false, 5, 19, 1, 1], name);
    await away(page);
    assert.deepEqual(drawn(), [false, false, true, 0, 0, 0, 0], name);
    assert.deepEqual([page.lib().there, page.lib().live], [null, null], name);
  }
});

test('the help says what is so of the library while its tab is open, not what is so of a spot of a preflop solve', async (t) => {
  const ranges = { source: 'preflop-solver', method: 'coach', specHash: 'f'.repeat(64), seats: 2, stacksBb: [40, 40], anteBbPercent: 0, history: '0r300 1c', eqr: { id: 'v1', status: 'uncalibrated' }, abstraction: [], projection: [] };
  const page = await libraryTab(t, { tab: false, answers: { '/api/lab/spot': (body, query, _svc, base) => { const made = base(body, query); return { ...made, context: { ...made.context, ranges } }; } } });
  const record = () => page.$('help-record').textContent;
  const before = record();
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.match(record(), /열람도 트레이너의 답도 남기지 않습니다/);
  page.$('tab-library').click();
  await page.settled();
  assert.equal(record(), before, 'a report of the library is recorded as a look at the chart');
});

test('a flop solve of the page’s own is let go of as a batch takes its place, and the tab where spots are solved says nothing of it', async (t) => {
  const page = await libraryTab(t, { tab: false });
  await stoppedFlop(page);
  const { solveId } = page.controller.state.solve;
  page.$('tab-library').click();
  await page.settled();
  page.svc.lib.holder = { solveId };
  await page.begin('base');
  page.press('그 풀이를 닫고 라이브러리 풀기');
  await page.settled();
  page.svc.solve = null;
  page.$('tab-spot').click();
  await page.settled();
  assert.doesNotMatch(page.view(), /팟 40001BB/);
  await flopSpot(page);
  assert.ok(page.controller.state.spot.spotId);
});

test('nothing is asked for from another tab, under a cover or a lock, or before the page knows what there is', async (t) => {
  const page = await libraryTab(t);
  const asked = () => page.svc.asked().filter((route) => route !== 'library' && route !== 'library-stop');
  const all = async () => { const { controller } = page; for (const act of [() => controller.libStart('base'), () => controller.libRead(), () => controller.libCompare(), () => controller.libFlop('Tc8d3c'), () => controller.libRecheck(), () => controller.libSpot(), () => controller.libView({ at: 1 }), () => controller.libStop()]) { act(); await page.settled(); } };
  const looks = page.svc.asked().length;
  page.controller.libRecheck();
  await page.settled();
  assert.equal(page.svc.asked().length, looks, 'it has not stopped looking');
  // No report and no flop is shown: there is nothing of one to look at.
  const still = JSON.stringify(page.lib());
  await page.controller.libFlop('Tc8d3c');
  page.controller.libView({ at: 1 });
  await page.controller.libSpot();
  await page.settled();
  assert.deepEqual([JSON.stringify(page.lib()), page.controller.state.mode, page.svc.asked().length], [still, 'library', looks]);
  page.$('tab-trainer').click();
  await page.settled();
  const before = page.svc.requests.length;
  await all();
  assert.deepEqual([asked(), page.svc.requests.length], [[], before], 'another tab');
  page.$('tab-library').click();
  await page.settled();
  page.hide();
  await all();
  assert.deepEqual(asked(), [], 'under a cover');
  page.back();
  await page.settled();
  page.svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  await all();
  assert.deepEqual(asked(), [], 'under a lock');
  // What there is has not been said yet.
  const early = await libraryTab(t, { tab: false });
  const held = early.svc.hold('/api/lab/library');
  early.$('tab-library').click();
  await held.reached;
  assert.deepEqual([early.$('lib-stop').hidden, early.$('lib-read').disabled, early.$('lib-config').disabled, early.runLine()], [true, true, true, '']);
  void early.controller.libRead();
  held.go();
  await early.settled();
  assert.deepEqual(early.svc.asked(), ['library']);
});

test('a look, a start and a stop that were on their way as the view was covered leave nothing on it, and what waited behind them is not asked', async (t) => {
  // A look.
  const page = await libraryTab(t);
  await page.begin('base');
  const look = page.svc.hold('/api/lab/library');
  await page.poll({ wait: false });
  await look.reached;
  page.hide();
  look.go();
  await page.settled();
  bare(page, 'a look');
  assert.deepEqual([page.live().length, page.$('lib-stop').hidden], [0, false], 'there is a batch to stop');
  // A stop: how the batch ended is told by the next look.
  const stop = page.svc.hold('/api/lab/library-stop');
  page.back();
  await page.settled();
  page.$('lib-stop').click();
  await stop.reached;
  page.hide();
  stop.go();
  await page.settled();
  bare(page, 'a stop');
  assert.deepEqual([page.lib().live, page.lib().stopSent], [false, true]);
  // A start: one that is taken, and one that is refused.
  for (const refused of [null, { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'flop-run-9', kind: 'analysis' } }, { ok: false, code: 'LIBRARY_BUSY' }]) {
    const at = await libraryTab(t);
    if (refused) at.svc.refusals['/api/lab/library-start'] = refused;
    const start = at.svc.hold('/api/lab/library-start');
    at.bundle('base').click();
    await start.reached;
    at.hide();
    start.go();
    await at.settled();
    bare(at, `a start ${refused?.code}`);
    assert.deepEqual([at.lib().live, at.lib().error, at.live().length], [refused === null, null, 0], refused?.code);
  }
  // Behind something else that is on its way: what was clicked before the cover is not asked after it.
  for (const act of [(at) => at.bundle('base').click(), (at) => at.$('lib-read').click(), (at) => { void at.poll({ wait: false }); }]) {
    const svc = libraryService();
    svc.lib.fill(CONFIG, 25); // (Not read yet: a look is due.)
    const at = await libraryTab(t, { svc });
    const gate = svc.hold('/api/lab/gate');
    at.checkGate();
    await gate.reached;
    act(at);
    const before = svc.asked().length;
    at.hide();
    gate.go();
    await at.settled();
    assert.equal(svc.asked().length, before, String(act));
  }
});

test('one reading at a time is shown, and one that waits is not made for a configuration that is no longer picked', async (t) => {
  const page = await reported(t);
  const values = () => page.svc.values().slice(1);
  const gate = page.svc.hold('/api/lab/gate');
  page.checkGate();
  await gate.reached;
  page.$('lib-read').click();
  page.pick('lib-config', OTHER);
  gate.go();
  await page.settled();
  assert.deepEqual([values(), page.lib().reading, page.lib().report], [[], false, null]);
  // Two asked for at once: the last.
  page.pick('lib-config', CONFIG);
  void page.controller.libRead();
  void page.controller.libRead();
  await page.settled();
  assert.deepEqual([values().length, page.lib().report.config.id], [1, CONFIG]);
  // Read, though nobody picked it: it stays when another gets a report first.
  const svc = libraryService();
  const at = await libraryTab(t, { svc });
  const first = at.lib().config;
  assert.deepEqual([at.lib().chosen, first === OTHER], [false, false]);
  at.$('lib-read').click();
  await at.settled();
  assert.match(at.view(), /25개가 더 필요/);
  svc.lib.fill(OTHER, 25);
  await at.begin('base');
  await svc.lib.known();
  await at.poll();
  assert.equal(at.lib().config, first);
});

test('the minute begins with what the gate let through, and a look that says nothing new paints nothing', async (t) => {
  const page = await libraryTab(t);
  const minutes = async (answer, act) => { const before = page.minutes(); page.svc.refusals['/api/lab/library-report'] = answer; page.$('lib-read').click(); await page.settled(); return page.minutes() - before; };
  assert.equal(await minutes({ ok: false, code: 'LIBRARY_SET_MISSING', missing: 3 }), 1);
  assert.equal(await minutes({ ok: false, code: 'LAB_BUSY' }), 0, 'said before the gate');
  assert.equal(await minutes({ ok: false, code: 'LOCKED' }), 0, 'said before the gate');
  await page.begin('base');
  const rows = [...page.$('lib-bundles').children];
  const painted = page.views.length;
  await page.poll();
  assert.deepEqual([page.views.length, page.live().length], [painted, 1], 'nothing new');
  page.svc.lib.to({ done: 2 });
  await page.poll();
  assert.ok(page.views.length > painted);
  assert.match(page.runLine(), /2개 있음/);
  assert.ok(rows.every((row, at) => row === page.$('lib-bundles').children[at]), 'the buttons are those that were there');
  // A paint that failed is made good by the next look, whatever it says.
  const mend = page.breakPaint('lib-read');
  page.controller.repaint();
  assert.equal(page.$('lib-bundles').children.length, 0);
  mend({ paint: false });
  await page.poll();
  assert.equal(page.$('lib-bundles').children.length, 5);
  // The connection is still gone as the user looks again: that is said again.
  page.svc.refusals['/api/lab/library'] = LOST;
  await page.poll();
  page.svc.refusals['/api/lab/library'] = LOST;
  page.$('lib-recheck').click();
  await page.settled();
  assert.deepEqual([page.runLine(), page.$('lib-recheck').hidden], [LIBRARY_STALLED_KO, false]);
});

test('one look is due at a time, though a batch begins while the files are still read', async (t) => {
  const svc = libraryService();
  svc.lib.fill(CONFIG, 26);
  const page = await libraryTab(t, { svc });
  assert.equal(page.live().length, 1);
  await page.begin('base');
  assert.equal(page.live().length, 1);
});

test('a file that came from elsewhere is reported on by itself: its own counts, its own readings, and a line that says so', async (t) => {
  const svc = libraryService();
  svc.lib.fill(CONFIG, 25);
  svc.lib.fill(OTHER, 25);
  const at = Date.UTC(2026, 11, 29, 3, 4);
  const id = svc.lib.came({ [OTHER]: 26, 'btn-bb-srp-100-light': 25 }, at);
  const page = await libraryTab(t, { svc });
  assert.equal(page.$('lib-from-field').hidden, true, 'it has not been read yet');
  await svc.lib.known();
  await page.poll();
  assert.deepEqual([page.$('lib-from-field').hidden, page.$('lib-from').children.map((one) => one.value), page.$('lib-from').value], [false, ['', id], '']);
  assert.match(page.$('lib-from').children[1].textContent, /^가져온 파일 [0-9a-f]{12} · 2026-12-\d\d \d\d:\d\d · 항목 51개$/);
  await page.read();
  assert.match(page.view(), /이 컴퓨터에서 푼 것으로 냈습니다/);
  assert.equal(page.lib().config, CONFIG);
  // Picked: what was shown of this machine's goes, and nothing is asked for yet.
  const asked = svc.asked().length;
  page.pick('lib-from', id);
  assert.deepEqual([page.lib().report, svc.asked().length, page.lib().config], [null, asked, CONFIG], 'a configuration that was read stays picked');
  const label = (config) => page.$('lib-config').children.find((one) => one.value === config).textContent;
  assert.match(label(CONFIG), /아직 없음\(25개 가운데 0개\)/);
  assert.match(label(OTHER), /플랍 25개/);
  await page.read();
  assert.match(page.view(), /25개가 더 필요/, 'none of this machine’s stands in for it');
  await page.read(OTHER);
  assert.match(page.view(), /가져온 파일\([0-9a-f]{12}\)로 냈습니다\. 가져온 파일의 값은 다시 풀어 확인하지 않았습니다\./);
  assert.equal(svc.values().at(-1), `library-report?config=${OTHER}&from=${id}`);
  page.pick('lib-from', id);
  assert.ok(page.lib().report, 'what is picked already is not turned to anew');
  const { flop } = page.lib().report.report.rows[0];
  page.cell(`lib:${flop}`).click();
  await page.settled();
  assert.equal(svc.values().at(-1), `library-flop?config=${OTHER}&board=${flop}&from=${id}`);
  assert.match(page.view(), /반복 \d+번\. 가져온 파일\([0-9a-f]{12}\)로 냈습니다\. 가져온 파일의 값은/);
  // Side by side: only what the file has.
  page.press('리포트로 돌아가기');
  page.$('lib-compare').click();
  await page.settled();
  assert.deepEqual(svc.values().slice(-2), [OTHER, 'btn-bb-srp-100-light'].map((one) => `library-report?config=${one}&from=${id}`));
  assert.match(page.view(), /얼마나 맞는지는 재지 않았습니다\.\s*가져온 파일\([0-9a-f]{12}\)로 냈습니다\. 가져온 파일의 값은 다시 풀어 확인하지 않았습니다\.\s*값은 저마다의 시작 팟에 대한 비율입니다\./);
  // Back to this machine's, and the file again, which is then gone from the folder.
  page.pick('lib-from', '');
  assert.deepEqual([page.lib().from, page.lib().compare, page.lib().report], [null, null, null]);
  page.pick('lib-from', id);
  await page.read(OTHER);
  svc.lib.drop(id);
  await page.begin('base');
  await page.poll();
  assert.deepEqual([page.lib().from, page.lib().report, page.$('lib-from-field').hidden, page.$('lib-from').value], [null, null, true, '']);
});

test('of two files that came from elsewhere the one that was picked stays so, and is told by its own counts', async (t) => {
  const svc = libraryService();
  const ids = [svc.lib.came({ [CONFIG]: 25 }, 2000), svc.lib.came({ [OTHER]: 25, [CONFIG]: 3 }, 1000)];
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  assert.deepEqual(page.$('lib-from').children.map((one) => one.value), ['', ...ids]);
  const label = (config) => page.$('lib-config').children.find((one) => one.value === config).textContent;
  for (const [id, mine, others] of [[ids[1], /25개 가운데 3개/, /플랍 25개/], [ids[0], /플랍 25개/, /25개 가운데 0개/]]) {
    page.pick('lib-from', id);
    const now = () => [page.lib().from, page.$('lib-from').value];
    assert.deepEqual(now(), [id, id]);
    const drawn = [...page.$('lib-from').children];
    page.controller.repaint();
    assert.ok(drawn.every((one, at) => one === page.$('lib-from').children[at]), 'a list somebody has open is not drawn anew under them');
    page.hide();
    page.back();
    await page.settled();
    assert.deepEqual(now(), [id, id], 'another look at what there is changes nothing of it');
    assert.match(label(CONFIG), mine);
    assert.match(label(OTHER), others);
  }
});

test('what was asked of one origin is not shown once another is picked: a report, depths side by side, a flop', async (t) => {
  const DEEP = 'btn-bb-srp-100-light';
  const svc = libraryService();
  for (const id of [OTHER, DEEP]) svc.lib.fill(id, 25);
  const ids = [svc.lib.came({ [OTHER]: 25, [DEEP]: 25 }, 2000), svc.lib.came({ [OTHER]: 26, [DEEP]: 26 }, 1000)];
  const page = await reported(t, { svc });
  const flopOf = () => { const { flop } = page.lib().report.report.rows[0]; return () => page.cell(`lib:${flop}`).click(); };
  for (const [from, to] of [[ids[0], ids[1]], [ids[1], ''], ['', ids[0]]]) {
    for (const [route, press] of [['library-report', () => () => page.$('lib-read').click()], ['library-report', () => () => page.$('lib-compare').click()], ['library-flop', flopOf]]) {
      page.pick('lib-from', from);
      await page.read(OTHER);
      const late = svc.hold(`/api/lab/${route}`);
      press()();
      await late.reached;
      page.pick('lib-from', to);
      late.go();
      await page.settled();
      const { report, compare, flop, reading, from: now } = page.lib();
      assert.deepEqual([report, compare, flop, reading, now], [null, null, null, false, to || null], `${route} ${from} ${to}`);
      assert.doesNotMatch(page.view(), /로 냈습니다/);
    }
  }
});

test('where the values were solved is said with them, though nothing came from elsewhere and no report was read before', async (t) => {
  const svc = libraryService();
  for (const id of [OTHER, 'btn-bb-srp-100-light']) svc.lib.fill(id, 25);
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  assert.equal(page.$('lib-from-field').hidden, true);
  page.$('lib-compare').click();
  await page.settled();
  assert.ok(page.lib().compare);
  assert.match(page.view(), /이 컴퓨터에서 푼 것으로 냈습니다/);
  await page.read(OTHER);
  page.cell(`lib:${page.lib().report.report.rows[0].flop}`).click();
  await page.settled();
  assert.ok(page.lib().flop);
  assert.match(page.view(), /반복 \d+번\. 이 컴퓨터에서 푼 것으로 냈습니다/);
});

test('a service that knows of no files from elsewhere says nothing of them, and is asked for none', async (t) => {
  const svc = libraryService();
  for (const id of [OTHER, 'btn-bb-srp-100-light']) svc.lib.fill(id, 25);
  for (const [route, more] of [['library', 'imports'], ['library-report', 'from'], ['library-flop', 'from']]) {
    const own = svc.answers[`/api/lab/${route}`];
    svc.answers[`/api/lab/${route}`] = async (...asked) => { const told = { ...await own(...asked) }; assert.ok(Object.hasOwn(told, more), route); delete told[more]; return told; };
  }
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  page.$('lib-compare').click();
  await page.settled();
  await page.read(OTHER);
  const { flop } = page.lib().report.report.rows[0];
  page.cell(`lib:${flop}`).click();
  await page.settled();
  assert.ok(page.lib().flop);
  assert.ok(svc.values().every((asked) => !asked.includes('from')), svc.values().join());
  assert.equal(svc.values().at(-1), `library-flop?config=${OTHER}&board=${flop}`);
  assert.match(page.view(), /이 컴퓨터에서 푼 것으로 냈습니다/);
});

test('a file that is gone takes what was said of it along, a refusal too', async (t) => {
  const svc = libraryService();
  svc.lib.fill(OTHER, 25);
  const id = svc.lib.came({ [OTHER]: 3 });
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  // (While a batch runs the page looks by itself at what there is.)
  await page.begin('base');
  page.pick('lib-from', id);
  await page.read(OTHER);
  assert.match(page.view(), /22개가 더 필요/);
  svc.lib.drop(id);
  await page.poll();
  assert.deepEqual([page.lib().from, page.lib().error, page.lib().errorAnswer], [null, null, null]);
  assert.doesNotMatch(page.view(), /더 필요/);
});

test('nobody picked a configuration: the first that the origin has a report of is shown', async (t) => {
  const svc = libraryService();
  const id = svc.lib.came({ [OTHER]: 25 });
  const page = await libraryTab(t, { svc });
  await svc.lib.known();
  await page.poll();
  assert.equal(page.lib().config, 'btn-bb-srp-10-light');
  page.pick('lib-from', id);
  assert.deepEqual([page.lib().config, page.$('lib-config').value], [OTHER, OTHER]);
  // A cover takes what was said off, and the origin stays picked.
  page.hide();
  assert.deepEqual([page.$('lib-from').children.length, page.$('lib-from-field').hidden], [1, true]);
  page.back();
  await page.settled();
  assert.deepEqual([page.lib().from, page.$('lib-from').value], [id, id]);
});
