import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startAppService } from '../../tools/app-service.js';
import { inspectStudyService, stopStudyService } from '../../tools/study-service.js';
import { createBrowserWorkspace, hashTree } from '../helpers/learning-browser-fixture.mjs';
import { makeBrowser } from './multiplayer-journey.mjs';

// Issue 427: the setup form and the server, the open room and its guests agree. Real production app,
// a real host page and a real guest page; no state is written behind the app's back except a seat
// count change that the room itself accepts.
export const requiredJourneyChecks = ['server-refusal-marks-field', 'guest-room-self-check', 'room-seats-fixed-and-restored', 'real-user-store-unchanged', 'owned-cleanup'];

export async function runLobbyFormSyncJourney(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const workspace = createBrowserWorkspace();
  const before = hashTree(path.resolve('game'));
  const browsers = Object.fromEntries(['user', 'guest'].map((id) => [id, makeBrowser(`form-sync-${id}-${randomUUID()}`)]));
  const checks = [];
  let app, failure;
  const evaluate = async (id, expr) => { const data = await browsers[id](['eval', expr]); return data?.result ?? data; };
  const wait = async (predicate, label) => {
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      if (app?.manager.snapshot().state === 'error') throw Error(`app error during ${label}: ${app.manager.snapshot().error}`);
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw Error(`lobby form sync journey timeout: ${label}`);
  };
  const click = async (id, selector) => { await browsers[id](['snapshot', '-i']); await browsers[id](['click', selector]); };
  const marked = (name) => evaluate('user', `document.querySelector('#setup-form [name="${name}"]')?.getAttribute('aria-invalid') === 'true'`);
  const setSelf = (mirror, exploit) => evaluate('user', `(() => { const f = document.querySelector('#setup-form');
    f.elements.mirrorSelf.checked = ${mirror}; f.elements.exploitSelf.checked = ${exploit}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  try {
    app = await startAppService(workspace.root, { resolver: async () => ({ player: null, upper: null, notices: [] }), publicPort: 0 });
    app.manager.setPrefill({ pace: 'instant' });
    await browsers.user(['open', app.url]);
    await browsers.user(['set', 'viewport', '1280', '1000']);
    await wait(() => evaluate('user', "document.querySelector('#status')?.textContent==='로비'"), 'lobby');
    await browsers.user(['snapshot', '-i']);

    // 1. The page's own check passes; the server refuses the hands count and the form marks that input.
    await evaluate('user', `(() => { const original = window.fetch; window.__originalFetch = original;
      window.fetch = (url, options) => original(url, String(url).endsWith('/api/commands') && options?.method === 'POST'
        ? { ...options, body: options.body.replace(/"hands":\\d+/, '"hands":0') } : options); return true; })()`);
    await click('user', '#start');
    await wait(() => marked('hands'), 'server refusal marks hands');
    assert.equal(app.manager.snapshot().state, 'lobby', 'a refused start starts no game');
    await evaluate('user', 'window.fetch = window.__originalFetch; true');
    checks.push('server-refusal-marks-field');

    // 2. A three-seat room with one guest has one AI seat: both "my tendency" kinds are refused in the form.
    await browsers.user(['select', '#total-seats', '3']);
    await click('user', '#room-open');
    await wait(() => app.manager.room.load()?.status === 'open', 'room open');
    const href = `http://127.0.0.1:${app.publicPort}/join?code=${app.manager.room.load().joinCode}`;
    await setSelf(true, true);
    await wait(() => evaluate('user', "!document.querySelector('#setup-summary').textContent.startsWith('설정 확인 필요')"), 'summary valid with no guest');
    await browsers.guest(['open', href]);
    await browsers.guest(['snapshot', '-i']);
    await browsers.guest(['fill', '#join-name', '민준']);
    await click('guest', '#join-submit');
    await wait(() => app.manager.room.load().participants.some((row) => row.status === 'active'), 'guest seated');
    await wait(() => evaluate('user', "document.querySelector('#setup-summary').textContent.startsWith('설정 확인 필요 · 내 성향')"), 'summary refuses with a guest seated');
    await click('user', '#start');
    await wait(() => marked('mirrorSelf'), 'mirrorSelf marked');
    assert.equal(app.manager.snapshot().state, 'lobby');
    await setSelf(true, false);
    await wait(() => evaluate('user', "!document.querySelector('#setup-summary').textContent.startsWith('설정 확인 필요')"), 'one kind is enough for one AI seat');
    checks.push('guest-room-self-check');

    // 3. The room's seat count is shown and fixed; closing the room gives the earlier choice back.
    assert.equal(await evaluate('user', "document.querySelector('#total-seats').disabled"), true);
    app.manager.room.update({ totalSeats: 5 });
    await wait(() => evaluate('user', "document.querySelector('#total-seats').value === '5'"), 'room seats shown');
    assert.equal(await evaluate('user', "document.querySelector('#total-seats').disabled"), true);
    await click('user', '#room-close');
    await wait(() => evaluate('user', "document.querySelector('#total-seats').value === '3' && !document.querySelector('#total-seats').disabled"), 'earlier choice back');
    checks.push('room-seats-fixed-and-restored');
  } catch (error) {
    failure = error;
    await browsers.user(['screenshot', path.join(outDir, 'failure-host.png')]).catch(() => {});
  } finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      ...Object.values(browsers).map((browser) => () => browser(['close'])),
      () => app?.close(),
      async () => { const study = await inspectStudyService(workspace.root);
        if (study.status === 'running') await stopStudyService(workspace.root, { expectedInstanceId: study.instanceId }); },
      () => { assert.equal(hashTree(path.resolve('game')), before); checks.push('real-user-store-unchanged'); },
      () => workspace.close(),
    ] });
    failure = cleanup.failure;
    if (!cleanup.errors.length) checks.push('owned-cleanup');
    try { finishJourney({ required: requiredJourneyChecks, recorded: checks, failure }); }
    catch (error) { failure = error; }
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ pass: !failure, checks, cleanupErrors: cleanup.errors.map((error) => error.message), error: failure?.stack }, null, 2));
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!selfTestJourney(requiredJourneyChecks)) {
    const i = process.argv.lastIndexOf('--out-dir'); if (i < 0) throw Error('--out-dir required');
    await runLobbyFormSyncJourney(path.resolve(process.argv[i + 1])); console.log('Lobby form sync browser journey PASS');
  }
}
