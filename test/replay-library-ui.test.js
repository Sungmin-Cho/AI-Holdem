import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createReplaySelection, readReplayEntry, startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { replayEntryState } from '../server/drill-public/drill.js';
import { mountReplayLibrary } from '../server/drill-public/replay.js';
import { createMiniDocument } from './helpers/mini-dom.js';

test('late hand responses and errors cannot replace new selection, and old player disposes immediately', async () => {
  const pending = [], states = []; let disposed = 0;
  const selection = createReplaySelection({ api: (path, {signal}) => new Promise((resolve,reject) => pending.push({path,signal,resolve,reject})), onState: value => states.push(value), disposePlayer: () => disposed++ });
  const old = selection.hand('game-a', 1), next = selection.hand('game-b', 1);
  assert.equal(pending[0].signal.aborted, true); assert.equal(disposed, 2);
  pending[1].resolve({ok:true, revision:'b'}); await next;
  pending[0].resolve({ok:true, revision:'a'}); await old;
  assert.equal(selection.state().gameId, 'game-b'); assert.equal(selection.state().value.revision, 'b');
  const late = selection.hand('game-a',2); selection.dispose(); pending[2].reject(new Error('late')); await late;
  assert.equal(states.at(-1).kind, 'loading'); assert.equal(disposed, 4);
});
test('replay entry removes legacy query token and uses fragment for round trip', () => {
  const result = readReplayEntry({href:'http://127.0.0.1:123/replay.html?token=secret&x=1'});
  assert.equal(new URL(result.cleanUrl).searchParams.has('token'),false);
  assert.equal(result.studyUrl,'/drill.html#token=secret');
  assert.equal(readReplayEntry({href:'http://localhost/replay.html?token=old#token=new'}).token,'new');
});
test('old service capability never enables replay navigation and requires stop then reopen', () => {
  assert.equal(replayEntryState({ok:true,capabilities:{study:true}},'secret').href,undefined);
  assert.match(replayEntryState({ok:true},'secret').message,/종료한 뒤 다시/);
  assert.equal(replayEntryState(null,'secret').retry,true);
  assert.equal(replayEntryState({ok:true,capabilities:{replayLibrary:1}},'secret').href,'/replay.html#token=secret');
});
test('heartbeat skips hidden pages, serializes requests and disposes timer', async () => {
  let tick, active=true, calls=0, stopped=false, resolve;
  const stop = startReplayHeartbeat({ api: () => {calls++;return new Promise(r=>resolve=r);}, visible:()=>active, setInterval:(fn,ms)=>{tick=fn;assert.equal(ms,30000);return 9;}, clearInterval:id=>{assert.equal(id,9);stopped=true;} });
  active=false; await tick(); assert.equal(calls,0);
  active=true;const first=tick();await tick();assert.equal(calls,1);resolve({ok:true});await first;
  stop();await tick();assert.equal(calls,1);assert.equal(stopped,true);
});

test('portable abort composition works without AbortSignal.any and removes listeners', async () => {
  const {createAbortScope}=await import('../server/drill-public/replay-library-state.js');
  const a=new AbortController(), b=new AbortController();
  const scope=createAbortScope([a.signal,b.signal]);assert.equal(scope.signal.aborted,false);
  b.abort();assert.equal(scope.signal.aborted,true);scope.dispose();
  const c=new AbortController(), done=createAbortScope([c.signal]);done.dispose();c.abort();assert.equal(done.signal.aborted,false);
  assert.equal(createAbortScope([a.signal,b.signal]).signal.aborted,true);
});
test('explicit smaller-page retry preserves its limit through list and hand navigation', async () => {
  const paths=[];const selection=createReplaySelection({api:async(path)=>{paths.push(path);return {ok:true};}});
  await selection.games(0,12);assert.equal(selection.state().limit,12);
  await selection.hands('g',0,20);assert.equal(selection.state().limit,20);
  await selection.hand('g',1,0,20);assert.equal(selection.state().limit,20);
  assert.deepEqual(paths,['/api/replays/games?offset=0&limit=12','/api/replays/games/g/hands?offset=0&limit=20','/api/replays/games/g/hands/1']);
});

// ---- the hand a link names, and the link to a tournament's analysis (#545) ----
const LINKED = '11111111-1111-4111-8111-111111111111';
const LISTS = '/api/replays/games?offset=0&limit=25';
/** The page on a small DOM; `answer` gives what the service says of a path of the play record. */
async function replayPage(t, { search = '', capabilities = { replayLibrary: 1, solverLab: 1, labAnalysis: 2 }, answer = () => ({ ok: true, game: { mode: 'tournament', status: 'completed', seats: [] }, replay: { handNo: 1, unavailable: true, reason: 'REPLAY_UNAVAILABLE' } }), without = [] } = {}) {
  const doc = createMiniDocument(), asked = [];
  const html = fs.readFileSync(new URL('../server/drill-public/replay.html', import.meta.url), 'utf8');
  for (const [, tag, attrs, id] of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    if (without.includes(id)) continue;
    const el = doc.createElement(tag); el.id = id; el.hidden = /(^|\s)hidden(\s|$)/.test(attrs); doc.body.append(el);
  }
  const page = await mountReplayLibrary({ doc, location: { href: `http://127.0.0.1:1/replay.html${search}#token=tok` }, history: { replaceState() {} }, heartbeatFactory: () => () => {},
    fetcher: async (path) => { asked.push(path); const body = path === '/api/health' ? { ok: true, capabilities } : path.startsWith('/api/replays/games?') ? { ok: true, games: [] } : answer(path); return { ok: body.ok, status: 200, json: async () => body }; } });
  t.after(() => page.dispose());
  const link = (id) => { const el = doc.getElementById(id); return el.hidden ? null : el.href; };
  return { page, asked: asked.slice(1), link, doc };
}

test('an address names a hand by both its parts in their one form, or names none', () => {
  const of = (query) => readReplayEntry({ href: `http://127.0.0.1:1/replay.html?${query}#token=tok` }).hand;
  assert.deepEqual(of(`game=${LINKED}&hand=12`), { gameId: LINKED, handNo: 12 });
  for (const query of ['', `game=${LINKED}`, 'hand=12', `game=${LINKED}&hand=0`, `game=${LINKED}&hand=-1`, `game=${LINKED}&hand=1.5`, `game=${LINKED}&hand=012`, `game=${LINKED}&hand=1234567890`, 'game=../x&hand=1', `game=${LINKED.toUpperCase().replace('1', 'A')}&hand=1`, `game=${LINKED}/..&hand=1`]) assert.equal(of(query), null, query);
});
test('a link that names a hand opens it first, its page of the list a step back; any other address opens the list', async (t) => {
  const { asked, page } = await replayPage(t, { search: `?game=${LINKED}&hand=60` });
  assert.deepEqual(asked, [`/api/replays/games/${LINKED}/hands/60`]);
  assert.deepEqual([page.selection.state().kind, page.selection.state().page, page.selection.state().offset], ['ready', 'hand', 50]);
  for (const search of ['', `?game=${LINKED}`, `?game=${LINKED}&hand=x`]) assert.deepEqual((await replayPage(t, { search })).asked, [LISTS], search);
  // One that is not there says so, with the lists still at hand.
  const gone = await replayPage(t, { search: `?game=${LINKED}&hand=2`, answer: () => ({ ok: false, code: 'REPLAY_NOT_FOUND' }) });
  assert.match(gone.doc.getElementById('library-status').textContent, /찾을 수 없습니다/);
  assert.deepEqual([...gone.doc.getElementById('library-nav').querySelectorAll('button')].slice(0, 2).map((b) => b.textContent), ['게임 목록', '핸드 목록']);
});
test('a hand of a finished tournament links to its analysis where the service offers it, and no other hand does', async (t) => {
  const search = `?game=${LINKED}&hand=1`;
  const of = (game) => () => ({ ok: true, game: { seats: [], ...game }, replay: { handNo: 1, unavailable: true, reason: 'REPLAY_UNAVAILABLE' } });
  const shown = await replayPage(t, { search });
  assert.equal(shown.link('lab-analysis-link'), `/lab.html?analysis=${LINKED}#token=tok`);
  assert.equal(shown.link('lab-hand-link'), `/lab.html?game=${LINKED}&hand=1#token=tok`);
  await shown.page.selection.games();
  assert.deepEqual([shown.link('lab-analysis-link'), shown.link('lab-hand-link')], [null, null], 'nor does a list');
  for (const game of [{ mode: 'cash-training', status: 'completed' }, { mode: 'tournament', status: 'unfinished' }, { mode: 'tournament', status: 'aborted' }]) {
    const { link } = await replayPage(t, { search, answer: of(game) });
    assert.deepEqual([link('lab-analysis-link'), link('lab-hand-link') !== null], [null, true], JSON.stringify(game));
  }
  const old = await replayPage(t, { search, capabilities: { replayLibrary: 1, solverLab: 1 } });
  assert.deepEqual([old.link('lab-analysis-link'), old.link('lab-hand-link') !== null], [null, true]);
  // A service of before the prizes offers it as well, one of a later answer this page cannot read does not.
  for (const [labAnalysis, offered] of [[1, true], [3, false], [true, false]]) assert.equal((await replayPage(t, { search, capabilities: { replayLibrary: 1, solverLab: 1, labAnalysis } })).link('lab-analysis-link') !== null, offered, String(labAnalysis));
  // The markup of before it (a page kept by an old service) has no such element: nothing of the page fails for it.
  const bare = await replayPage(t, { search, without: ['lab-analysis-link', 'lab-hand-link'] });
  assert.equal(bare.page.selection.state().kind, 'ready');
});
