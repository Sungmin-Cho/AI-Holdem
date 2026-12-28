// #446: what the lobby says of a study service whose code is not the disk's, and what its two clicks send. The page's own
// source is run against stand-ins for the page and the app, so what is tested is the shipped lobby.js, not a copy of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lobbySource = fs.readFileSync(path.join(ROOT, 'server/public/lobby.js'), 'utf8');
const lobbyHtml = fs.readFileSync(path.join(ROOT, 'server/public/lobby.html'), 'utf8');
const between = (source, from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return source.slice(start, end);
};
const SLICE = between(lobbySource, '// #446: the study service\'s version notice', '$("study").onclick = ');
const STUDY_CLICK = between(lobbySource, '$("study").onclick = ', 'for(const dialog');
const API_SOURCE = between(lobbySource, 'async function api(', 'let interruptBusy');

function page(answers, { without = [] } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (without.includes(id)) return null;
    if (!elements.has(id)) elements.set(id, { id, hidden: true, disabled: false, textContent: '', onclick: null });
    return elements.get(id);
  };
  const calls = [];
  const errors = [];
  const tab = { opener: 'x', location: '', closed: false, close() { this.closed = true; } };
  const context = vm.createContext({
    $: element,
    api: async (url, options) => {
      calls.push({ url, body: options?.body === undefined ? undefined : JSON.parse(options.body), timeoutMs: options?.timeoutMs });
      const answer = await answers(url, calls.length);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    showError: (error) => errors.push(error),
    window: { open: () => tab },
  });
  vm.runInContext(`${SLICE}\n${STUDY_CLICK}\nglobalThis.__study = { note: noteStudyVersion, state: () => studyVersion, restart: restartStudy };`, context);
  return { element, calls, errors, tab, study: context.__study, click: (id) => element(id).onclick() };
}
const refusal = (code, extra = {}) => Object.assign(new Error(code), { status: 409, ...extra });
const visible = (page_) => page_.element('study-version') === null ? null : ({
  box: !page_.element('study-version').hidden,
  text: page_.element('study-version-text').textContent,
  restart: page_.element('study-restart').hidden ? null : page_.element('study-restart').textContent,
  cancel: !page_.element('study-restart-cancel').hidden,
});
const STALE = 'abcdef01-0000-4000-8000-000000000001';

test('#446: a stale answer shows the facts and one button; anything else shows nothing', () => {
  const p = page(async () => ({}));
  p.study.note({ state: 'stale', instanceId: STALE });
  const shown = visible(p);
  assert.equal(shown.box, true);
  assert.equal(shown.restart, '다시 시작');
  assert.equal(shown.cancel, false);
  assert.match(shown.text, /^실행 중인 학습 서비스의 코드가 지금 디스크의 코드와 다릅니다\. 다시 시작하면 디스크의 코드로 뜹니다\./);
  assert.doesNotMatch(shown.text, /새 버전|옛 버전|최신|업데이트|오래된|구버전/, 'a notice about a difference, not about which is newer');
  for (const version of [undefined, null, {}, { state: 'current' }, { state: 'unknown' }, { state: 'stale' }, { state: 'stale', instanceId: 5 }]) {
    p.study.note(version);
    assert.equal(visible(p).box, false, JSON.stringify(version));
  }
});

test('#446: the first click names the instance of the notice; an open run is said before a second, confirmed click', async () => {
  const p = page(async (url, n) => (n === 1 ? refusal('OPEN_RUN', { measuredRunOpen: true }) : { url: 'http://127.0.0.1:1/', version: { state: 'current' } }));
  p.study.note({ state: 'stale', instanceId: STALE });
  await p.click('study-restart');
  assert.deepEqual(p.calls[0], { url: '/api/study/restart', body: { expectedInstanceId: STALE }, timeoutMs: 300000 });
  let shown = visible(p);
  assert.match(shown.text, /^측정 실행이 열려 있습니다\. 다시 시작하면 열린 학습 창의 연결이 끊기고 풀이 중인 계산이 멈춥니다\. 기록은 디스크에 남습니다\.$/);
  assert.equal(shown.restart, '그래도 다시 시작');
  assert.equal(shown.cancel, true);
  await p.click('study-restart');
  assert.deepEqual(p.calls[1].body, { expectedInstanceId: STALE, confirmOpenRun: true }, 'the same instance, now confirmed');
  shown = visible(p);
  assert.equal(shown.text, '학습 서비스를 다시 시작했습니다.');
  assert.equal(shown.restart, null);
  assert.equal(p.errors.length, 0);
});

test('#446: a run that cannot be ruled out is said as that, and a late refusal after the confirmation is confirmed again for the same instance', async () => {
  const p = page(async (url, n) => (n <= 2 ? refusal('OPEN_RUN', { measuredRunOpen: n === 1 ? null : true }) : { version: { state: 'current' } }));
  p.study.note({ state: 'stale', instanceId: STALE });
  await p.click('study-restart');
  assert.match(visible(p).text, /^측정 실행이 열려 있는지 확인하지 못했습니다\./);
  await p.click('study-restart');
  assert.match(visible(p).text, /^측정 실행이 열려 있습니다\./, 'refused again after the confirmation: said again, nothing assumed');
  await p.click('study-restart');
  assert.deepEqual(p.calls.map((call) => call.body), [{ expectedInstanceId: STALE }, { expectedInstanceId: STALE, confirmOpenRun: true }, { expectedInstanceId: STALE, confirmOpenRun: true }]);
  assert.equal(visible(p).text, '학습 서비스를 다시 시작했습니다.');
});

test('#446: cancel sends nothing and goes back to the first notice', async () => {
  const p = page(async () => refusal('OPEN_RUN', { measuredRunOpen: true }));
  p.study.note({ state: 'stale', instanceId: STALE });
  await p.click('study-restart');
  await p.click('study-restart-cancel');
  assert.equal(p.calls.length, 1);
  assert.equal(visible(p).restart, '다시 시작');
  assert.match(visible(p).text, /^실행 중인 학습 서비스의 코드가/);
});

test('#446: another service than the one named, a release that failed, and any other error', async () => {
  for (const [code, expected] of [['STALE_SERVICE', /^그 사이 학습 서비스가 바뀌었습니다\./], ['UNVERSIONED_SERVICE', /^그 사이 학습 서비스가 바뀌었습니다\./]]) {
    const p = page(async () => refusal(code));
    p.study.note({ state: 'stale', instanceId: STALE });
    await p.click('study-restart');
    assert.match(visible(p).text, expected);
    assert.equal(visible(p).restart, null, 'nothing to click for a service that is no longer the one named');
  }
  const released = page(async (url, n) => (n === 1 ? refusal('STUDY_RESTART_RELEASE_FAILED') : { version: { state: 'current' } }));
  released.study.note({ state: 'stale', instanceId: STALE });
  await released.click('study-restart');
  assert.equal(visible(released).text, '학습 서비스가 드릴 잠금을 놓지 못했습니다. 학습 서비스를 다시 시작하면 풀립니다.');
  assert.equal(visible(released).restart, '그래도 다시 시작');
  await released.click('study-restart');
  assert.deepEqual(released.calls[1].body, { expectedInstanceId: STALE, confirmOpenRun: true });
  const other = page(async () => refusal('APP_UNAVAILABLE'));
  other.study.note({ state: 'stale', instanceId: STALE });
  await other.click('study-restart');
  assert.equal(other.errors.length, 1);
  assert.equal(visible(other).restart, '다시 시작', 'the notice stays, ready to try again');
});

test('#446: a click while one is being answered does nothing', async () => {
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const p = page(async () => { await waiting; return { version: { state: 'current' } }; });
  p.study.note({ state: 'stale', instanceId: STALE });
  const first = p.click('study-restart');
  assert.equal(p.element('study-restart').disabled, true);
  await p.click('study-restart');
  assert.equal(p.calls.length, 1);
  finish();
  await first;
  assert.equal(p.calls.length, 1);
});

test('#446: the study button hands the answer\'s version to the notice; an answer without one claims nothing', () => {
  const handler = between(lobbySource, '$("study").onclick = ', '\n};');
  assert.match(handler, /const result = await api\("\/api\/study", \{ method: "POST", timeoutMs: 150000 \}\);\s*\/\/[^\n]*\n\s*noteStudyVersion\(result\.version\);/);
  const p = page(async () => ({}));
  p.study.note({ state: 'stale', instanceId: STALE });
  assert.equal(visible(p).box, true);
  p.study.note(undefined);
  assert.equal(visible(p).box, false, 'an answer of `{ url }` alone clears it and claims nothing');
});

test('#446: the notice has a place of its own: outside the notice list that is repainted whole, hidden until it is raised', () => {
  const header = between(lobbyHtml, '<header', '</header>');
  assert.ok(!header.includes('study-version'), 'beside the header, not inside the repainted notice list');
  const section = between(lobbyHtml, '<section id="study-version"', '</section>');
  assert.match(section, /hidden/);
  assert.ok(!between(lobbyHtml, '<section id="notices"', '</section>').includes('study-version'));
  const paint = between(lobbySource, 'function paintNotices', '\nfunction ');
  assert.ok(!paint.includes('study-version') && !paint.includes('studyVersion'), 'paintNotices never touches it');
  assert.match(lobbySource, /\$\("study-restart"\)\.onclick = /);
});

test('#446: an older lobby.html (no notice markup) loaded with this lobby.js: nothing throws and nothing is shown', () => {
  const p = page(async () => ({}), { without: ['study-version', 'study-version-text', 'study-restart', 'study-restart-cancel'] });
  assert.doesNotThrow(() => p.study.note({ state: 'stale', instanceId: STALE }));
  assert.doesNotThrow(() => p.study.note(undefined));
  assert.equal(visible(p), null);
  assert.equal(p.errors.length, 0);
});

test('#446: opening the study room while a restart is being answered neither resets it nor allows a second request', async () => {
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const p = page(async () => { await waiting; return { version: { state: 'current' } }; });
  p.study.note({ state: 'stale', instanceId: STALE });
  const first = p.click('study-restart');
  p.study.note({ state: 'stale', instanceId: STALE });
  assert.equal(p.element('study-restart').disabled, true, 'still busy');
  await p.click('study-restart');
  assert.equal(p.calls.length, 1);
  finish();
  await first;
  assert.equal(visible(p).text, '학습 서비스를 다시 시작했습니다.');
});

test('#446: the Study button opens the tab the answer names whether or not the answer says a version, and shows the notice it was given', async () => {
  const a = page(async () => ({ url: 'http://127.0.0.1:1/study' }));
  await a.click('study');
  assert.equal(a.tab.location, 'http://127.0.0.1:1/study');
  assert.equal(a.tab.opener, null);
  assert.deepEqual(a.errors, []);
  assert.deepEqual(a.calls.map((call) => [call.url, call.timeoutMs]), [['/api/study', 150000]]);
  assert.equal(visible(a).box, false);
  const b = page(async () => ({ url: 'http://127.0.0.1:2/study', version: { state: 'stale', instanceId: STALE } }));
  await b.click('study');
  assert.equal(b.tab.location, 'http://127.0.0.1:2/study');
  assert.equal(visible(b).box, true);
  assert.equal(visible(b).restart, '다시 시작');
});

test('#446: the shipped api() carries what a refused restart found: an open measured run is known (true) or only not ruled out (null)', async () => {
  const run = async (data, status = 409) => {
    const context = vm.createContext({
      sessionStorage: { getItem: () => 'token', removeItem() {} },
      fetch: async () => ({ ok: status < 400, status, json: async () => data }),
      AbortSignal, remoteHost: false, HOST_TOKEN_KEY: 'k', goToLogin() {},
    });
    vm.runInContext(`${API_SOURCE}\nglobalThis.__api = api;`, context);
    return context.__api('/api/study/restart', { method: 'POST' }).then(() => null, (error) => error);
  };
  assert.equal((await run({ code: 'OPEN_RUN', measuredRunOpen: true })).measuredRunOpen, true);
  assert.equal((await run({ code: 'OPEN_RUN', measuredRunOpen: false })).measuredRunOpen, null);
  assert.equal((await run({ code: 'OPEN_RUN' })).measuredRunOpen, null);
  const other = await run({ code: 'STALE_SERVICE' });
  assert.equal(other.message, 'STALE_SERVICE');
  assert.equal(Object.hasOwn(other, 'measuredRunOpen'), false);
});
