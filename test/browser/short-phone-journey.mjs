// #429: a low phone screen. A finished game's result buttons and the records sheet's tabs, the
// game's own buttons under an open observer row, a crowded header's menus, a filled seat list and
// the guest and spectator pages are each reached the way a person reaches them: the page scrolls
// only where its overflow lets a person scroll it, then the point under the control is the control
// (elementFromPoint), and a real press does what the control says.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startAppService } from '../../tools/app-service.js';
import { createBrowserWorkspace, hashTree } from '../helpers/learning-browser-fixture.mjs';
import { PHONE_LANDSCAPE_QUERY, PHONE_PORTRAIT_QUERY } from '../../server/public/layout-mode.js';
import { HOST_TURN_OPEN } from './lobby-engine-fault.mjs';
import { makeBrowser } from './multiplayer-journey.mjs';

export const requiredJourneyChecks = [
  'finished-568x320',
  'finished-440x320',
  'finished-360x360',
  'finished-320x405',
  'layout-boundaries',
  'result-restart-pressed',
  'observer-row-actions',
  'crowded-header-menus',
  'filled-seat-management',
  'result-modes-pressed',
  'guest-table-frame',
  'spectator-table-frame',
  'owned-cleanup',
];

// The sizes the issue names and the layout each must get: a phone held sideways keeps the rail, a
// frame too narrow for the rail gets the upright layout.
export const FINISHED_SIZES = [[568, 320, 'L'], [440, 320, 'L'], [360, 360, 'P'], [320, 405, 'P']];
// Viewports either side of the width where the rail no longer leaves room for the records tabs
// (the table frame is as wide as the page and lower by the header and the result bar).
export const BOUNDARY_SIZES = [[439, 320], [440, 320], [439, 480], [440, 480], [470, 460], [600, 700], [601, 400], [844, 390], [1023, 500], [1024, 500], [390, 667], [1280, 800]];
// What a frame of this size gets, written from the issue's rule and not from the stylesheet: the
// rail where a phone is held sideways and has room for it, the upright layout where it is narrow
// (or upright), the desktop table otherwise.
export const expectedLayout = (width, height) => {
  if (width > height && height <= 500 && width >= 440 && width <= 1023) return 'L';
  if (width < 440 || (width <= 600 && (height >= width || height >= 501))) return 'P';
  return 'D';
};

// Shared page code. `reachTop` works on the page the script runs in, `reachFrame` on the table
// frame inside it. A person scrolls the top page only where its overflow allows (a script scrolls any).
export const HELPERS = `
const shown = (node) => Boolean(node) && !node.hidden && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
const topScrolls = () => getComputedStyle(document.documentElement).overflowY !== 'hidden' && getComputedStyle(document.body).overflowY !== 'hidden';
const bringTop = (node) => { if (topScrolls()) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); };
const inTop = (x, y) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
const centre = (rect) => [rect.left + rect.width / 2, rect.top + rect.height / 2];
const reachTop = (node) => {
  if (!shown(node)) return 'hidden';
  bringTop(node);
  const rect = node.getBoundingClientRect(), [x, y] = centre(rect);
  if (rect.width < 1 || rect.height < 1 || !inTop(x, y)) return 'off-screen';
  return node.contains(document.elementFromPoint(x, y)) ? 'ok' : 'covered';
};
const reachFrame = (frame, node) => {
  const doc = frame.contentDocument, win = frame.contentWindow;
  if (!shown(node)) return 'hidden';
  const rect = node.getBoundingClientRect(), [x, y] = centre(rect);
  if (!(x >= 0 && y >= 0 && x < win.innerWidth && y < win.innerHeight)) return 'off-frame';
  if (!node.contains(doc.elementFromPoint(x, y))) return 'covered-in-frame';
  bringTop(frame);
  const box = frame.getBoundingClientRect(), tx = box.left + x, ty = box.top + y;
  if (!inTop(tx, ty)) return 'frame-off-screen';
  return document.elementFromPoint(tx, ty) === frame ? 'ok' : 'frame-covered';
};
const layoutOf = (win) => (win.matchMedia(${JSON.stringify(PHONE_LANDSCAPE_QUERY)}).matches ? 'L' : '') + (win.matchMedia(${JSON.stringify(PHONE_PORTRAIT_QUERY)}).matches ? 'P' : '') || 'D';
`;
const page = (body) => `(async () => { ${HELPERS} ${body} })()`;
const FRAME = `const frame = document.querySelector('#table'), doc = frame.contentDocument, win = frame.contentWindow;`;

export const RESULT_REACH = page(`
  window.scrollTo({ top: 0, behavior: 'instant' });
  const out = {};
  for (const id of ['review', 'result-restart', 'result-modes']) out[id] = reachTop(document.getElementById(id));
  const box = document.querySelector('#table').getBoundingClientRect(), bar = document.querySelector('#result').getBoundingClientRect();
  return JSON.stringify({ out, covered: Math.max(0, Math.round(box.bottom - bar.top)), scrollX: document.documentElement.scrollWidth - innerWidth, scrollable: topScrolls(), frame: [Math.round(box.width), Math.round(box.height)] });`);
export const TABS_REACH = page(`${FRAME}
  const tabs = [...doc.querySelectorAll('.side .tab')];
  return JSON.stringify({ layout: layoutOf(win), open: Boolean(doc.querySelector('.side.is-open')), reach: tabs.map((tab) => reachFrame(frame, tab)), scrollX: doc.documentElement.scrollWidth - win.innerWidth });`);
// The observer row as a room with spectators draws it: open, with three people to send out.
const OBSERVER_ROW = (on) => `(() => {
  const row = document.querySelector('#live-observers'); row.hidden = !${on}; row.open = ${on};
  document.querySelector('#live-spectators').replaceChildren(...(${on} ? ['관전자 하나', '관전자 둘', '관전자 셋'] : []).map((name) => { const item = document.createElement('li'); item.textContent = name + ' ● '; const out = document.createElement('button'); out.type = 'button'; out.textContent = '내보내기'; item.append(out); return item; }));
  return true; })()`;
const reachOf = (selector) => page(`${FRAME} const node = doc.querySelector(${JSON.stringify(selector)}); return node ? reachFrame(frame, node) : 'missing';`);
const frameState = (expression) => page(`${FRAME} return JSON.stringify((() => { ${expression} })());`);

export async function runShortPhoneJourney(outDir, browserFactory = makeBrowser) {
  fs.mkdirSync(outDir, { recursive: true });
  const workspace = createBrowserWorkspace();
  const userStore = path.resolve('game');
  const before = hashTree(userStore);
  const tag = randomUUID();
  const browsers = Object.fromEntries(['host', 'guest', 'observer'].map((id) => [id, browserFactory(`short-phone-${id}-${tag}`)]));
  const { host } = browsers;
  const checks = [];
  const evidence = {};
  let app; let failure;
  const check = (name, detail) => { checks.push(name); if (detail !== undefined) evidence[name] = detail; };
  const evaluate = async (browser, expression) => { const data = await browser(['eval', expression]); return data?.result ?? data; };
  const hostEval = (expression) => evaluate(host, expression);
  const wait = async (predicate, label, timeoutMs = 30000) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (app?.manager.snapshot().state === 'error') throw new Error(`app error during ${label}: ${app.manager.snapshot().error}`);
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`short-phone journey timeout: ${label}`);
  };
  const state = (expected, label = expected) => wait(() => app.manager.snapshot().state === expected && !app.manager.snapshot().pendingRequestId, `state ${label}`, 60000);
  const viewport = async (browser, width, height) => { await browser(['set', 'viewport', String(width), String(height)]); await new Promise((resolve) => setTimeout(resolve, 400)); };
  // A real press: the browser's own pointer at the control's point, in the table frame when asked.
  const press = async (browser, selector, inFrame = false) => {
    if (inFrame) await browser(['frame', '#table']);
    try {
      // The pointer lands where the control is. A person scrolls it clear of the sticky header first, so do the same:
      // the middle of the viewport (not the browser's own scroll, which can leave it right under the header).
      await browser(['eval', `(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (n) n.scrollIntoView({ block: 'center', inline: 'nearest' }); return Boolean(n); })()`]);
      await browser(['snapshot', '-i']); await browser(['click', selector]);
    } finally { if (inFrame) await browser(['frame', 'main']); }
  };
  const tableReady = (browser) => wait(async () => (await evaluate(browser, `(() => { const d = document.querySelector('#table')?.contentDocument; return Boolean(d && d.readyState !== 'loading' && d.body && d.querySelector('.table')); })()`)) === true, 'table document');
  const overlayOpen = async () => JSON.parse(await hostEval(frameState(`return doc.querySelector('#review-overlay')?.hidden === false;`)));
  const coverOf = (selector) => hostEval(page(`${FRAME} const node = doc.querySelector(${JSON.stringify(selector)}); const r = node.getBoundingClientRect(); const e = doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return JSON.stringify({ reach: reachFrame(frame, node), over: e && (e.id || e.className || e.tagName), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });`));
  const closeOverlay = async () => {
    if (await overlayOpen()) { await press(host, '#review-close', true); await wait(async () => !(await overlayOpen()), 'review overlay closes'); }
  };
  try {
    app = await startAppService(workspace.root, { resolver: async () => ({ player: null, upper: null, notices: [] }), publicPort: 0 });
    app.manager.setPrefill({ pace: 'instant' });
    await host(['open', app.url]);
    await viewport(host, 1280, 900);
    await wait(() => hostEval("document.querySelector('#status').textContent==='로비'"), 'lobby');

    // ---- The guest's page and a spectator's page use the same table frame ----
    // A room for one guest; the spectator comes in late. Then the game is ended from the menu.
    await hostEval("document.querySelector('.lobby-details').open = true");
    await host(['fill', 'input[name="hands"]', '20']);
    await host(['select', '#total-seats', '2']);
    await press(host, '#room-open');
    await wait(() => Boolean(app.manager.room.load()?.joinCode), 'the room opens').catch(async (error) => {
      throw new Error(`${error.message}: ${await hostEval("JSON.stringify({ error: document.querySelector('#error').textContent, state: document.querySelector('#status').textContent, room: document.querySelector('#room-open')?.disabled })")} ${app.manager.snapshot().state}`);
    });
    const href = `http://127.0.0.1:${app.publicPort}/join?code=${app.manager.room.load().joinCode}`;
    const join = async (id, name) => {
      const browser = browsers[id];
      await browser(['open', href]); await browser(['snapshot', '-i']);
      await browser(['fill', '#join-name', name]); await press(browser, '#join-submit');
    };
    await join('guest', '민준');
    await wait(() => (app.manager.room.load().participants?.length ?? 0) >= 1, 'guest seated');
    await press(host, '#start');
    await state('playing', 'room game');
    await join('observer', '관전자');
    for (const [id, width, height, layout] of [['guest', 360, 360, 'P'], ['observer', 568, 320, 'L']]) {
      const browser = browsers[id];
      await viewport(browser, width, height);
      await tableReady(browser);
      await press(browser, '#side-open', true);
      await wait(async () => JSON.parse(await evaluate(browser, TABS_REACH)).open, `${id} records sheet`);
      const tabs = JSON.parse(await evaluate(browser, TABS_REACH));
      assert.equal(tabs.layout, layout, `${id} layout at ${width}x${height}`);
      // A guest's sheet has the tabs a guest may see (the coach and study tabs are the host's).
      const shownTabs = tabs.reach.filter((value) => value !== 'hidden');
      assert.ok(shownTabs.length >= 2 && shownTabs.every((value) => value === 'ok'), `${id} records tabs at ${width}x${height}: ${JSON.stringify(tabs)}`);
      const sideways = Number(await evaluate(browser, 'document.documentElement.scrollWidth - innerWidth'));
      assert.ok(sideways <= 1, `${id} page has no sideways scroll at ${width}x${height}`);
      await browser(['screenshot', path.join(outDir, `${id}-${width}x${height}.png`)]);
      check(id === 'guest' ? 'guest-table-frame' : 'spectator-table-frame', tabs);
    }
    // The room game stands as it is; a second app, on its own store, serves the single-player
    // parts (a room reopens after its game and would keep waiting for its guest).
    await app.close();
    app = await startAppService(fs.mkdtempSync(path.join(workspace.root, 'solo-')), { resolver: async () => ({ player: null, upper: null, notices: [] }), publicPort: 0 });
    app.manager.setPrefill({ pace: 'instant' });
    await host(['open', app.url]);
    await viewport(host, 1280, 900);
    await wait(() => hostEval("document.querySelector('#status').textContent==='로비'"), 'the second lobby');

    // ---- A finished game on a low screen ----
    await host(['snapshot', '-i']);
    await hostEval("document.querySelector('.lobby-details').open = true");
    await host(['fill', 'input[name="hands"]', '1']);
    await press(host, '#start');
    await state('playing').catch(async (error) => {
      throw new Error(`${error.message}: ${await hostEval("JSON.stringify({ error: document.querySelector('#error').textContent, start: [document.querySelector('#start').disabled, document.querySelector('#start').textContent], status: document.querySelector('#status').textContent, summary: document.querySelector('#setup-summary')?.textContent })")} ${JSON.stringify(app.manager.snapshot().state)}`);
    });
    for (let i = 0; i < 150 && app.manager.snapshot().state !== 'completed'; i++) {
      await hostEval("(()=>{const d=document.querySelector('#table').contentDocument;const b=d?.querySelector('#btn-fold');if(b&&!b.disabled){b.click();if(b.classList.contains('is-armed'))b.click();}})()").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await state('completed');
    await wait(() => hostEval("!document.querySelector('#result').hidden"), 'result bar');
    // The table shows the last hand for its hold, then lays the final result over it: let that
    // happen before the first close, or the overlay arrives after it.
    await tableReady(host);
    await wait(async () => (await overlayOpen()) === true, 'the final result over the table', 45000);
    for (const [width, height, layout] of FINISHED_SIZES) {
      await viewport(host, width, height);
      await tableReady(host);
      await closeOverlay();
      const result = JSON.parse(await hostEval(RESULT_REACH));
      assert.deepEqual(result.out, { review: 'ok', 'result-restart': 'ok', 'result-modes': 'ok' }, `result buttons at ${width}x${height}: ${JSON.stringify(result)}`);
      assert.ok(result.scrollX <= 1, `no sideways scroll at ${width}x${height}: ${JSON.stringify(result)}`);
      assert.equal(result.covered, 0, `the result bar covers none of the table at ${width}x${height}: ${JSON.stringify(result)}`);
      // A real press lands on the button (a pressed button takes focus); the review itself is the
      // table frame's own page, already shown for a game that has just ended.
      await hostEval("document.activeElement?.blur?.()");
      await press(host, '#review');
      assert.equal(await hostEval('document.activeElement?.id'), 'review', `a press of the result button at ${width}x${height} landed`);
      // The press may bring the review back over the table: put it away the way a person would.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await closeOverlay();
      // The records sheet: its four tabs are in reach and a press selects the tab.
      const before = await coverOf('#side-open');
      await press(host, '#side-open', true);
      await wait(async () => JSON.parse(await hostEval(TABS_REACH)).open, `records sheet opens (the button: ${before})`);
      // The final result comes back over the table by itself now and then (a poll of the finished
      // game); a person closes it again. Only that cover is retried: any other cover fails.
      let tabs = JSON.parse(await hostEval(TABS_REACH));
      for (let attempt = 0; attempt < 3 && await overlayOpen(); attempt++) {
        await closeOverlay();
        if (!JSON.parse(await hostEval(TABS_REACH)).open) await press(host, '#side-open', true);
        tabs = JSON.parse(await hostEval(TABS_REACH));
      }
      assert.equal(tabs.layout, layout, `layout at ${width}x${height}`);
      assert.deepEqual(tabs.reach, ['ok', 'ok', 'ok', 'ok'], `records tabs at ${width}x${height}: ${JSON.stringify(tabs)}`);
      await press(host, '#tab-coach', true);
      assert.equal(await hostEval(frameState(`return doc.querySelector('#tab-coach').getAttribute('aria-selected');`)), '"true"');
      await host(['screenshot', path.join(outDir, `finished-${width}x${height}.png`)]);
      await press(host, '#side-close', true);
      await wait(async () => !JSON.parse(await hostEval(TABS_REACH)).open, 'records sheet closes');
      // With the observer row open (a room with spectators) the frame still ends above the result bar.
      await hostEval(OBSERVER_ROW(true));
      const withRow = JSON.parse(await hostEval(RESULT_REACH));
      await hostEval(OBSERVER_ROW(false));
      assert.deepEqual(withRow.out, { review: 'ok', 'result-restart': 'ok', 'result-modes': 'ok' }, `result buttons under the observer row at ${width}x${height}: ${JSON.stringify(withRow)}`);
      assert.equal(withRow.covered, 0, `the result bar covers none of the table under the observer row at ${width}x${height}: ${JSON.stringify(withRow)}`);
      check(`finished-${width}x${height}`, { result, tabs });
    }

    // The layout a frame gets is exactly one of the two phone layouts or the desktop one, either
    // side of every boundary.
    const boundaries = [];
    for (const [width, height] of BOUNDARY_SIZES) {
      await viewport(host, width, height);
      await tableReady(host);
      const got = JSON.parse(await hostEval(page(`${FRAME}
        const landscape = win.matchMedia(${JSON.stringify(PHONE_LANDSCAPE_QUERY)}).matches, portrait = win.matchMedia(${JSON.stringify(PHONE_PORTRAIT_QUERY)}).matches;
        return JSON.stringify({ layout: layoutOf(win), both: landscape && portrait, frame: [win.innerWidth, win.innerHeight] });`)));
      assert.equal(got.both, false, `one phone layout at ${width}x${height}`);
      assert.equal(got.layout, expectedLayout(got.frame[0], got.frame[1]), `layout of a ${got.frame.join('x')} frame in a ${width}x${height} page`);
      boundaries.push([width, height, got.frame, got.layout]);
    }
    check('layout-boundaries', boundaries);

    // The mode button, on the lowest screen: a press goes back to the setup, and a game starts from it.
    await viewport(host, 320, 405);
    await tableReady(host);
    await press(host, '#result-modes');
    await wait(() => hostEval("!document.querySelector('#setup').hidden && document.querySelector('#game').hidden"), 'setup after result-modes');
    check('result-modes-pressed');
    await viewport(host, 1280, 900);
    await hostEval("document.querySelector('.lobby-details').open = true");
    await host(['fill', 'input[name="hands"]', '20']);
    await press(host, '#start');
    await state('playing', 'second game');

    // ---- A game being played on a short, wide screen with the observer row open ----
    await viewport(host, 844, 390);
    await tableReady(host);
    await hostEval(OBSERVER_ROW(true));
    const posts = async () => JSON.parse(await hostEval(`JSON.stringify(document.querySelector('#table').contentWindow.__posts ?? [])`));
    await hostEval(page(`${FRAME}
      if (!win.__posts) { const seen = win.__posts = [], original = win.fetch; win.fetch = function (url, options) { if (options?.method === 'POST' && /\\/action$/.test(String(url))) seen.push(JSON.parse(options.body).action); return original.apply(this, arguments); }; }
      return true;`));
    const observerSteps = [];
    for (const kind of ['raise', 'call', 'fold']) {
      await wait(() => hostEval(HOST_TURN_OPEN), `host turn for ${kind}`, 60000);
      const checkOffered = (await hostEval(reachOf('#btn-check'))) !== 'hidden';
      const target = kind === 'call' ? (checkOffered ? '#btn-check' : '#btn-call') : `#btn-${kind}`;
      // Every game button is reached here, whichever is pressed.
      const reach = {};
      for (const id of ['#btn-fold', '#btn-raise', '#btn-call', '#btn-check']) reach[id] = await hostEval(reachOf(id));
      for (const [id, value] of Object.entries(reach)) assert.ok(value === 'ok' || value === 'hidden', `${id} at 844x390 with the observer row open: ${JSON.stringify(reach)}`);
      assert.equal(reach[target], 'ok', `${target} reachable: ${JSON.stringify(reach)}`);
      const count = (await posts()).length;
      // One press sends the action. With a check available the first press of fold or raise only
      // arms the button (D13): then the very next press sends, and that is the only second one.
      let presses = 1;
      await press(host, target, true);
      await new Promise((resolve) => setTimeout(resolve, 500));
      let armed = null;
      if ((await posts()).length === count) {
        armed = JSON.parse(await hostEval(frameState(`return doc.querySelector(${JSON.stringify(target)}).classList.contains('is-armed');`)));
        assert.equal(armed, true, `the first press of ${target} sent nothing and did not arm it: a press was lost`);
        presses = 2;
        await press(host, target, true);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const sent = await posts();
      assert.ok(sent.length === count + 1, `${presses} press(es) of ${target} sent one action: ${JSON.stringify(sent)}`);
      observerSteps.push([target, sent.at(-1), presses]);
    }
    await host(['screenshot', path.join(outDir, 'observer-row-844x390.png')]);
    check('observer-row-actions', observerSteps);

    // ---- A crowded header on a low phone: the notices and the help menu's inner buttons ----
    await viewport(host, 320, 405);
    // The fake notices are put in and measured in ONE synchronous script (no await between): the
    // lobby's paintNotices runs on every snapshot and would replace the list and, with no stored
    // open state, hide it between two separate hostEval calls (#454). The help menu is wired by
    // help-panel.js and is not repainted by snapshots, so its click and reads can follow in-script.
    const header = JSON.parse(await hostEval(page(`
      document.querySelector('#notices').hidden = false;
      document.querySelector('#notices-count').textContent = '3';
      document.querySelector('#notices-toggle').setAttribute('aria-expanded', 'true');
      const noticeList = document.querySelector('#notices-list'); noticeList.hidden = false;
      noticeList.replaceChildren(...['첫 알림', '둘째 알림', '셋째 알림'].map((text) => { const item = document.createElement('li'); item.textContent = text; return item; }));
      window.scrollTo({ top: 0, behavior: 'instant' });
      const out = { notices: reachTop(document.querySelector('#notices-toggle')), list: [...document.querySelectorAll('#notices-list li')].map((node) => reachTop(node)) };
      document.querySelector('#help-menu').click();
      out.helpOpen = !document.querySelector('#help-menu-list').hidden;
      out.help = [...document.querySelectorAll('#help-menu-list button')].filter(shown).map((node) => node.id + ':' + reachTop(node));
      return JSON.stringify(out);`)));
    assert.equal(header.notices, 'ok', JSON.stringify(header));
    assert.ok(header.list.length === 3 && header.list.every((value) => value === 'ok'), JSON.stringify(header));
    assert.ok(header.helpOpen && header.help.length >= 2 && header.help.every((entry) => entry.endsWith(':ok')), JSON.stringify(header));
    await press(host, '#open-help');
    await wait(() => hostEval("!!document.querySelector('#help-panel[open]')"), 'help panel opens from its menu');
    await hostEval("document.querySelector('#help-panel .help-close').click()");
    await host(['screenshot', path.join(outDir, 'crowded-header-320x405.png')]);
    check('crowded-header-menus', header);

    // ---- A filled seat list ----
    const seats = JSON.parse(await hostEval(page(`
      document.querySelector('#seat-management').hidden = false;
      document.querySelector('#managed-seats').replaceChildren(...Array.from({ length: 8 }, (_, index) => {
        const item = document.createElement('li'); item.textContent = '참가자 ' + (index + 1) + ' ● ';
        for (const label of ['재입장 링크', '좌석 비우기']) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; item.append(button); }
        return item; }));
      window.scrollTo({ top: 0, behavior: 'instant' });
      const buttons = [...document.querySelectorAll('#managed-seats button')];
      return JSON.stringify({ reach: buttons.map((node) => reachTop(node)), scrollX: document.documentElement.scrollWidth - innerWidth });`)));
    assert.equal(seats.reach.length, 16);
    assert.ok(seats.reach.every((value) => value === 'ok'), JSON.stringify(seats));
    assert.ok(seats.scrollX <= 1, JSON.stringify(seats));
    check('filled-seat-management', seats);
    await hostEval("(() => { document.querySelector('#seat-management').hidden = true; document.querySelector('#managed-seats').replaceChildren(); return true; })()");

    // ---- The ended game's result bar on the lowest screen: its restart button starts the next game ----
    await viewport(host, 1280, 900);
    // The fixtures above stand until the page redraws them; put the page back first.
    await hostEval("(() => { document.querySelector('#notices').hidden = true; document.querySelector('#notices-list').hidden = true; document.querySelector('#notices-toggle').setAttribute('aria-expanded', 'false'); document.querySelector('#live-observers').hidden = true; document.querySelector('#live-observers').open = false; const menu = document.querySelector('#help-menu'); if (menu.getAttribute('aria-expanded') === 'true') menu.click(); return true; })()");
    assert.equal(await hostEval(page("return reachTop(document.querySelector('#menu'));")), 'ok', 'the pause menu button is reachable');
    await press(host, '#menu');
    await state('paused');
    await press(host, '#end');
    await press(host, '#confirm-yes');
    await wait(() => ['ended', 'completed'].includes(app.manager.snapshot().state), 'the game ends');
    await wait(() => hostEval("!document.querySelector('#result').hidden && !document.querySelector('#result-restart').hidden"), 'the result bar');
    const endedGame = app.manager.snapshot().gameId;
    await viewport(host, 320, 405);
    await tableReady(host);
    assert.equal(JSON.parse(await hostEval(RESULT_REACH)).out['result-restart'], 'ok');
    await press(host, '#result-restart');
    await wait(() => app.manager.snapshot().gameId !== endedGame, 'a new game after restart');
    await state('playing', 'restarted game');
    check('result-restart-pressed');
    assert.equal(hashTree(userStore), before, 'the real user store is untouched');
  } catch (error) {
    failure = error;
    for (const [id, browser] of Object.entries(browsers)) await browser(['screenshot', path.join(outDir, `failure-${id}.png`)]).catch(() => {});
  } finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      ...Object.values(browsers).map((browser) => async () => { await browser(['close']).catch(() => {}); }),
      async () => { await app?.close(); },
      () => { workspace.close(); },
    ] });
    failure = cleanup.failure;
    if (!cleanup.errors.length) checks.push('owned-cleanup');
    try { finishJourney({ required: requiredJourneyChecks, recorded: checks, failure }); } catch (error) { failure = error; }
    fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ schemaVersion: 1, pass: !failure, checks, evidence, error: failure ? String(failure.message).replace(/token=[^\s"&]+/g, 'token=[redacted]') : undefined, node: process.version }, null, 2)}\n`, { mode: 0o600 });
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}

if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!selfTestJourney(requiredJourneyChecks)) {
    const index = process.argv.lastIndexOf('--out-dir');
    if (index < 0) throw new Error('--out-dir required');
    await runShortPhoneJourney(path.resolve(process.argv[index + 1]));
    console.log('Short phone browser journey PASS');
  }
}
