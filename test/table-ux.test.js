import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

test('REQ-007: pot preset includes the call in pot size', async () => {
  const module = new URL('../server/public/table-controls.js', import.meta.url);
  let potRaiseTo;
  if (existsSync(module)) ({ potRaiseTo } = await import(module));
  else {
    const { runInNewContext } = await import('node:vm');
    const src = readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
    potRaiseTo = runInNewContext(`${src.slice(src.indexOf('function clampRaiseTo('), src.indexOf('function myBetOf('))}; potRaiseTo`);
  }
  assert.equal(potRaiseTo({ potTotal: 150, callAmount: 50, minRaiseTo: 100, maxRaiseTo: 1000 }, 0, 1), 250, 'pot-sized raise must include the call in its base');
});

import { clampRaiseTo, potRaiseTo, bbRaiseTo, studyLink } from '../server/public/table-controls.js';
import * as tableControls from '../server/public/table-controls.js';
import { createActionController } from '../server/public/action-controller.js';
import './helpers/owned-fixtures.mjs';

const legal = { decisionId: 'd-1-preflop-1', potTotal: 150, callAmount: 50, minRaiseTo: 100, maxRaiseTo: 1000, canRaise: true };
test('half pot includes call and prior street contribution', () => {
  assert.equal(potRaiseTo(legal, 0, 0.5), 150);
  assert.equal(potRaiseTo(legal, 25, 1), 275);
});
test('postflop third and three-quarter presets share the pot rule', () => {
  const flop = { ...legal, potTotal: 300, callAmount: 0 };
  assert.equal(potRaiseTo(flop, 0, 1 / 3), 100);
  assert.equal(potRaiseTo(flop, 0, 0.75), 225);
  assert.equal(potRaiseTo(legal, 0, 1 / 3), 117, 'facing a bet the call joins the base, rounded to chips');
});
test('short all-in returns only reachable maximum', () => {
  const short = { ...legal, minRaiseTo: 400, maxRaiseTo: 175 };
  assert.equal(clampRaiseTo(400, short), 175);
  assert.equal(potRaiseTo(short, 0, 1), 175);
  assert.equal(clampRaiseTo('bad', short), 175);
});
test('typed raise-to clamps invalid, below minimum, above maximum and fractions', () => {
  assert.equal(clampRaiseTo('bad', legal), 100);
  assert.equal(clampRaiseTo(-1, legal), 100);
  assert.equal(clampRaiseTo(1001, legal), 1000);
  assert.equal(clampRaiseTo(124.7, legal), 125);
});
test('reference BB presets appear only at exact legal sizes', () => {
  assert.equal(bbRaiseTo(legal, 100, 2.5), 250);
  assert.equal(bbRaiseTo(legal, 100, 8.5), 850);
  assert.equal(bbRaiseTo({ ...legal, minRaiseTo: 900 }, 100, 8.5), null);
  assert.equal(bbRaiseTo({ ...legal, canRaise: false }, 100, 2.5), null);
});
test('study navigation accepts only loopback capability fragments', () => {
  const url = `http://127.0.0.1:1234/#token=${'a'.repeat(64)}`;
  assert.equal(studyLink(url, { mode: 'free', handClass: 'AJo' }), `http://127.0.0.1:1234/?mode=free&handClass=AJo#token=${'a'.repeat(64)}`);
  for (const value of ['javascript:alert(1)', url.replace('127.0.0.1', 'evil.test'), url.replace('#token', '?token'), `${url}&control=x`, url.replace('/#', '/private#')]) assert.equal(studyLink(value), null);
});
test('review publications preserve explicit dismissal until the user reopens', () => {
  assert.equal(typeof tableControls.reviewDismissalAfterUpdate, 'function');
  assert.equal(tableControls.reviewDismissalAfterUpdate(false, undefined, 'first review'), false);
  assert.equal(tableControls.reviewDismissalAfterUpdate(true, undefined, 'replayed review'), true);
  assert.equal(tableControls.reviewDismissalAfterUpdate(true, 'same review', 'same review'), true);
  assert.equal(tableControls.reviewDismissalAfterUpdate(true, 'old review', 'updated review'), true);
  assert.equal(tableControls.reviewDismissalAfterUpdate(true, 'review', undefined), true);
});

function fixture(options = {}) {
  const values = options.values ?? new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  let snapshot = { gameEpoch: 'game-a', view: { legal, gameOver: false } };
  // Match the production action-status contract. Explicit null cases below retain
  // compatibility coverage for a response from an older relay.
  let status = { ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived' };
  const sent = [];
  let serial = 0;
  const controller = createActionController({
    gameEpoch: 'game-a', storage, uuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    timeoutMs: 15, onState: options.onState,
    postAction: async (body) => { sent.push(body); return options.post ? options.post(body) : { ok: true }; },
    getSnapshot: async () => (options.snapshot ? options.snapshot() : snapshot),
    getStatus: async () => { if (options.status) return options.status(); if (status instanceof Error) throw status; return status; },
  });
  return { controller, values, sent, snapshot, setSnapshot: (value) => { snapshot = value; }, setStatus: (value) => { status = value; } };
}

test('accepted input blocks duplicates and same-decision view-only refresh', async () => {
  const f = fixture(); await f.controller.connect(f.snapshot);
  const result = await f.controller.send('call');
  assert.equal(result.phase, 'accepted');
  await f.controller.send('fold');
  f.controller.observe(f.snapshot.view);
  assert.equal(f.controller.state.disabled, true);
  assert.equal(f.sent.length, 1);
});
test('lost HTTP response reconciles delivered receipt without retransmission', async () => {
  const f = fixture({ post: () => { throw new Error('response lost'); } }); await f.controller.connect(f.snapshot);
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: '00000000-0000-4000-8000-000000000001', phase: 'delivered' });
  await f.controller.send('call');
  assert.equal(f.controller.state.phase, 'delivered');
  assert.equal(f.controller.state.disabled, true);
  assert.equal(f.sent.length, 1);
});
test('timeout reconciles accepted state without waiting indefinitely', async () => {
  const f = fixture({ post: () => new Promise(() => {}) }); await f.controller.connect(f.snapshot);
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: '00000000-0000-4000-8000-000000000001', phase: 'accepted' });
  await f.controller.send('call');
  assert.equal(f.controller.state.phase, 'accepted');
  assert.equal(f.sent.length, 1);
});
test('refresh keeps request identity and secrets out of session storage', async () => {
  const f = fixture(); await f.controller.connect(f.snapshot); await f.controller.send('call');
  const requestId = f.sent[0].requestId;
  const restored = fixture({ values: f.values });
  restored.setStatus({ ok: true, decisionId: legal.decisionId, requestId, phase: 'accepted' });
  await restored.controller.connect(restored.snapshot);
  assert.equal(restored.controller.state.requestId, requestId);
  assert.equal(restored.controller.state.disabled, true);
  assert.equal(restored.sent.length, 0);
  assert.doesNotMatch([...f.values.values()].join(''), /token|credential/);
});
test('engine rejection permits a corrected request with a new identity', async () => {
  const f = fixture(); await f.controller.connect(f.snapshot); await f.controller.send('raise', 900);
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: f.sent[0].requestId, phase: 'rejected' });
  await f.controller.reconcile();
  assert.equal(f.controller.state.disabled, false);
  await f.controller.send('call');
  assert.notEqual(f.sent[1].requestId, f.sent[0].requestId);
});
test('unreceived status keeps correction locked while allowing exact retry with original identity', async () => {
  const f = fixture({ post: () => { throw new Error('offline'); } }); await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  assert.equal(f.controller.state.disabled, true);
  await f.controller.send('call');
  assert.equal(f.sent[1].requestId, f.sent[0].requestId);
});
test('unavailable or mismatched receipt evidence never enables controls', async () => {
  const f = fixture({ post: () => { throw new Error('offline'); } }); await f.controller.connect(f.snapshot);
  f.setStatus(new Error('relay unavailable'));
  await f.controller.send('call');
  assert.equal(f.controller.state.phase, 'unknown');
  assert.equal(f.controller.state.disabled, true);
  f.setStatus({ ok: true, decisionId: 'd-2-preflop-1', phase: null, requestId: null });
  await f.controller.reconcile();
  assert.equal(f.controller.state.disabled, true);
});
test('new authoritative decision clears prior waiting after reconciliation', async () => {
  const f = fixture(); await f.controller.connect(f.snapshot); await f.controller.send('call');
  const nextLegal = { ...legal, decisionId: 'd-2-preflop-1' };
  f.setSnapshot({ gameEpoch: 'game-a', view: { legal: nextLegal } });
  f.setStatus({ ok: true, decisionId: nextLegal.decisionId, requestId: null, phase: null });
  await f.controller.reconcile();
  assert.equal(f.controller.state.disabled, false);
  await f.controller.send('fold');
  assert.equal(f.sent[1].decisionId, nextLegal.decisionId);
  assert.notEqual(f.sent[1].requestId, f.sent[0].requestId);
});
test('a consumed receipt on the same decision remains disabled', async () => {
  const f = fixture(); f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: 'prior', phase: 'consumed' });
  await f.controller.connect(f.snapshot);
  assert.equal(f.controller.state.disabled, true);
});
test('storage failure prevents sending an unresumable action', async () => {
  let sent = false;
  const c = createActionController({ gameEpoch: 'a', storage: { getItem: () => null, setItem: () => { throw new Error('quota'); } }, uuid: () => 'id', postAction: async () => { sent = true; }, getSnapshot: async () => ({ gameEpoch: 'a', view: { legal } }), getStatus: async () => ({ ok: true, decisionId: legal.decisionId, requestId: null, phase: null }) });
  await c.connect({ gameEpoch: 'a', view: { legal } }); await c.send('call');
  assert.equal(sent, false); assert.equal(c.state.disabled, true);
});

test('reconciliation does not roll back a newer authenticated SSE revision', async () => {
  let release;
  const firstSnapshot = { revision: 1, view: { legal } };
  let later = false;
  const f = createActionController({ gameEpoch: 'game-a', storage: { getItem: () => null, setItem() {} },
    getSnapshot: async () => later ? new Promise((resolve) => { release = resolve; }) : firstSnapshot,
    getStatus: async () => ({ ok: true, decisionId: legal.decisionId, requestId: null, phase: null }),
    postAction: async () => ({ ok: true }) });
  await f.connect(firstSnapshot); later = true;
  const reconcile = f.reconcile();
  await new Promise((resolve) => setImmediate(resolve));
  f.observe({ legal: { ...legal, decisionId: 'd-2-preflop-1' } }, { revision: 2 });
  release(firstSnapshot); await reconcile;
  assert.equal(f.state.decisionId, 'd-2-preflop-1');
  assert.equal(f.state.disabled, true);
});

test('timeout plus unreceived receipt cannot replace an unsettled action', async () => {
  let finish;
  const f = fixture({ post: () => new Promise((resolve) => { finish = resolve; }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  const first = { ...f.sent[0] };
  await f.controller.send('fold');
  assert.deepEqual(f.sent, [first], 'an unreceived read is not a cancellation fence for the outstanding POST');
  assert.equal(f.controller.state.disabled, true);
  finish({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.state.phase, 'accepted', 'late acknowledgement still binds to the captured request');
});

test('unknown network outcome locks correction across refresh and retries only the captured body', async () => {
  const f = fixture({ post: () => { throw new Error('response lost'); } });
  await f.controller.connect(f.snapshot); await f.controller.send('raise', 250);
  const first = { ...f.sent[0] };
  const restored = fixture({ values: f.values }); await restored.controller.connect(restored.snapshot);
  await restored.controller.send('fold');
  assert.equal(restored.sent.length, 0, 'refresh must not turn an unknown outcome into a fresh action');
  await restored.controller.retry();
  assert.deepEqual(restored.sent, [first]);
});

test('same-decision null status cannot downgrade an observed acceptance', async () => {
  const f = fixture(); await f.controller.connect(f.snapshot); await f.controller.send('call');
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase, 'accepted');
  assert.equal(f.controller.state.disabled, true);
  assert.equal(f.controller.state.canRetry, false);
});

// #319: the POST stays in flight across a reconcile — that is this test's premise, not the fixture's
// 15 ms bound (production waits 8 s). A runner stall past 15 ms let the bound win, so `pending` settled
// as unreceived before the late success was applied. setTimeout is mocked: the bound cannot fire unless
// a test moves the clock, which "timeout plus unreceived receipt…" covers.
test('reconciliation while POST is in flight keeps its immutable request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish;
  const f = fixture({ post: () => new Promise((resolve) => { finish = resolve; }) });
  await f.controller.connect(f.snapshot); const pending = f.controller.send('call');
  await new Promise((resolve) => setImmediate(resolve));
  await f.controller.reconcile(); await f.controller.send('fold');
  assert.equal(f.sent.length, 1);
  finish({ ok: true }); await pending;
  assert.equal(f.controller.state.phase, 'accepted');
});

test('late POST settlement cannot overwrite a terminal rejection or newer decision', async () => {
  let finish;
  const f = fixture({ post: () => new Promise((resolve) => { finish = resolve; }) });
  await f.controller.connect(f.snapshot); await f.controller.send('call');
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: f.sent[0].requestId, phase: 'rejected' });
  await f.controller.reconcile();
  finish({ ok: true }); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.state.phase, 'rejected'); assert.equal(f.controller.state.disabled, false);
  let finishNew;
  const g = fixture({ post: () => new Promise((resolve) => { finishNew = resolve; }) });
  await g.controller.connect(g.snapshot); await g.controller.send('call');
  const next = { ...legal, decisionId: 'd-2-preflop-1' };
  g.setSnapshot({ revision: 2, view: { legal: next } });
  g.setStatus({ ok: true, decisionId: next.decisionId, requestId: null, phase: null });
  await g.controller.reconcile(); finishNew({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.controller.state.phase, 'idle'); assert.equal(g.controller.state.requestId, null);
});

test('HTTP validation, capacity and conflict errors cannot cancel a prior uncertain action', async () => {
  for (const code of ['BAD_ACTION', 'ACTION_ALREADY_RECEIVED', 'ACTION_RECEIPT_CAPACITY', 'ERROR']) {
    const f = fixture({ post: () => ({ ok: false, code }) });
    await f.controller.connect(f.snapshot); await f.controller.send('call');
    await f.controller.send('fold');
    assert.equal(f.sent.length, 1, code); assert.equal(f.controller.state.disabled, true);
    await f.controller.retry(); assert.deepEqual(f.sent[1], f.sent[0]);
  }
});

test('late HTTP acceptance cannot downgrade a delivered or consumed receipt', async () => {
  for (const phase of ['delivered', 'consumed']) {
    let finish;
    const f = fixture({ post: () => new Promise((resolve) => { finish = resolve; }) });
    await f.controller.connect(f.snapshot); await f.controller.send('call');
    f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: f.sent[0].requestId, phase });
    await f.controller.reconcile(); finish({ ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.controller.state.phase, phase); assert.equal(f.controller.state.canRetry, false);
  }
});

test('failed initial storage read must recover captured intent before unreceived unlock', async () => {
  const original = { decisionId: 'd1', requestId: 'old-intent', action: 'raise', amount: 250 };
  let value = JSON.stringify(original), unavailable = true;
  const posts = [];
  const snapshot = { view: { legal: { decisionId: 'd1' } } };
  const c = createActionController({ gameEpoch: 'storage-recovery',
    storage: { getItem: () => { if (unavailable) throw new Error('STORAGE'); return value; },
      setItem: (_key, next) => { value = next; }, removeItem: () => { value = null; } },
    uuid: () => 'new-intent', getSnapshot: async () => snapshot,
    getStatus: async () => ({ ok: true, decisionId: 'd1', requestId: null, phase: 'unreceived' }),
    postAction: async (body) => { posts.push(body); return { ok: true }; },
  });
  await c.connect(snapshot); assert.equal(c.state.disabled, true);
  await c.reconcile(); assert.equal(c.state.disabled, true, 'ongoing storage failure must stay locked');
  unavailable = false; await c.reconcile();
  assert.equal(c.state.phase, 'unreceived'); assert.equal(c.state.requestId, 'old-intent');
  await c.send('fold'); assert.equal(posts.length, 0); assert.deepEqual(JSON.parse(value), original);
  await c.retry(); assert.deepEqual(posts, [original]);
});

import { formatTurnDeadline, formatNarration } from '../server/public/table-controls.js';

test('DECISION_CLOSED discards the request and blocks the same decision', async () => {
  const f = fixture({ post: () => ({ ok: false, code: 'DECISION_CLOSED' }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  assert.equal(f.controller.state.canRetry, false);
  assert.equal(f.controller.state.phase, 'idle');
  assert.equal(f.sent.length, 1);
  await f.controller.send('fold');
  assert.equal(f.sent.length, 1);
  f.controller.observe({ legal: { decisionId: 'd-2-preflop-1' } }, { revision: 2 });
  f.setSnapshot({ revision: 2, view: { legal: { decisionId: 'd-2-preflop-1' } } });
  f.setStatus({ ok: true, decisionId: 'd-2-preflop-1', requestId: null, phase: 'unreceived' });
  await f.controller.reconcile();
  await f.controller.send('check');
  assert.equal(f.sent.length, 2);
});

test('turnDeadline and structured narration formatters are pure', () => {
  assert.equal(formatTurnDeadline(null), null);
  assert.equal(formatTurnDeadline({ at: new Date(0).toISOString() }, 10_000), '제한 시간 종료');
  assert.equal(formatTurnDeadline({ at: new Date(25_000).toISOString() }, 10_000), '남은 시간 15초');
  assert.equal(formatNarration({ code: 'TIMEOUT_FOLD', params: { playerId: 'h1' } }, [{ playerId: 'h1', name: '민준' }]), '민준 시간 초과로 폴드했습니다.');
  assert.equal(formatNarration({ code: 'ILLEGAL_RETRY' }), '잘못된 행동이 있어 다시 시도합니다.');
  assert.equal(formatNarration({ code: 'RESYNC' }), '상태를 다시 맞췄습니다.');
  assert.equal(formatNarration({ code: 'LEVEL_UP', params: { sb: 50, bb: 100 } }), '블라인드가 50/100로 올랐습니다.');
  assert.equal(formatNarration({ text: '레거시 문구' }), '레거시 문구');
});

test('turn deadline state follows actor and decision identity for every audience', async () => {
  const {retainTurnDeadline,serverClockOffset}=await import('../server/public/table-controls.js');
  const deadline={decisionId:'d1',at:new Date(25000).toISOString()};
  const view={viewer:'user',toAct:'user',handNo:1,handInProgress:true,legal:{decisionId:'d1'}};
  assert.deepEqual(retainTurnDeadline(null,deadline,null,view),deadline);
  assert.deepEqual(retainTurnDeadline(deadline,undefined,view,view),deadline);
  assert.equal(retainTurnDeadline(deadline,undefined,view,{...view,toAct:'h1'}),null);
  assert.equal(retainTurnDeadline(deadline,undefined,view,{...view,handNo:2}),null);
  assert.equal(retainTurnDeadline(deadline,undefined,view,{...view,handInProgress:false}),null);
  assert.equal(retainTurnDeadline(deadline,undefined,view,{...view,legal:{decisionId:'d2'}}),null);
  assert.deepEqual(retainTurnDeadline(null,deadline,null,{...view,viewer:'h1',legal:null}),deadline);
  assert.equal(serverClockOffset(null,5000),0);
  assert.equal(serverClockOffset('bad',5000),0);
  assert.equal(serverClockOffset(new Date(10000).toUTCString(),5000),5500);
  assert.equal(formatTurnDeadline(deadline,5000+serverClockOffset(new Date(10000).toUTCString(),5000)),'남은 시간 15초');
});

test('real deadline painter ticks without a new frame and announces urgency once', async()=>{
  const fs=await import('node:fs'),vm=await import('node:vm');
  const {formatTurnDeadline}=await import('../server/public/table-controls.js');
  const source=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const painter=source.slice(source.indexOf('function paintTurnDeadline()'),source.indexOf('function renderSnapshot(snap)'));
  const node=()=>({textContent:'',hidden:false,classList:{toggle(name,value){this[name]=value;}}});
  const label=node(),plate=node();let announced=0,clock=1000,interval;
  const announcements=[];
  const announcement={set textContent(value){announcements.push(value);if(value)announced++;}};
  const ui={view:{viewer:'user',toAct:'user'},turnDeadline:{decisionId:'d1',at:new Date(12000).toISOString()}};
  const context={ui,viewerId:view=>Object.hasOwn(view??{},'viewer')?view.viewer:'user',serverOffsetMs:0,announcedDeadline:null,renderedDeadlineKey:null,formatTurnDeadline,
    Date:{now:()=>clock,parse:Date.parse},Math,
    $:id=>id==='turn-deadline'?label:announcement,
    paintThinking:()=>{},document:{querySelectorAll:()=>[plate]},setInterval:(fn,ms)=>{assert.equal(interval,undefined);assert.equal(ms,1000);interval=fn;}};
  vm.runInNewContext(painter,context);assert.equal(typeof interval,'function');
  interval();assert.equal(label.textContent,'남은 시간 11초');assert.equal(plate.textContent,label.textContent);assert.equal(announced,0);
  clock=2000;interval();assert.equal(announced,1);assert.equal(label.classList['is-urgent'],true);
  clock=3000;interval();assert.equal(label.textContent,'남은 시간 9초');assert.equal(announced,1);
  ui.turnDeadline=null;interval();assert.equal(label.hidden,true);assert.equal(plate.hidden,true);
  assert.equal(announcements.at(-1),'');
  ui.turnDeadline={decisionId:'d2',at:new Date(13000).toISOString()};interval();
  assert.equal(announced,2);assert.equal(announcements.at(-2),'');
  ui.view={viewer:null,toAct:'h1'};ui.turnDeadline={decisionId:'d3',at:new Date(13000).toISOString()};interval();
  assert.equal(announced,2);assert.equal(plate.hidden,false);
});

test('Date-header offset accounts for rounding and round-trip midpoint',async()=>{
  const {serverClockOffset,retainTurnDeadline}=await import('../server/public/table-controls.js');
  assert.equal(serverClockOffset(new Date(10000).toUTCString(),10600,10400),0);
  const d={decisionId:'d1',at:new Date(20000).toISOString()};
  const v={toAct:'user',handNo:1,handInProgress:true,legal:{decisionId:'d2'}};
  assert.equal(retainTurnDeadline(d,undefined,v,v),null);
});

test('action notice survives reconcile without changing authority and clears on success',async()=>{
  let response={ok:false,code:'GAME_PAUSED'};const f=fixture({post:()=>response});await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  assert.deepEqual(f.controller.state.notice,{code:'GAME_PAUSED'});
  assert.equal(f.controller.state.phase,'unreceived');assert.equal(f.controller.state.disabled,true);
  const requestId=f.controller.state.requestId;await f.controller.reconcile();
  assert.equal(f.controller.state.notice.code,'GAME_PAUSED');assert.equal(f.controller.state.requestId,requestId);
  response={ok:true};await f.controller.retry();assert.equal(f.controller.state.notice,null);
  assert.equal(f.sent.length,2);assert.equal(f.sent[0].requestId,f.sent[1].requestId);
});
// #383 path 1 (the lobby journey's engine fault): the loop has failed, so the app server refuses
// the fold before it reaches the relay (GAME_PAUSED without cancellation proof) and every read of
// the authority fails. The fold stays locked with only its retry offered, across the outage and
// after resume, and the retry resends the very request the relay never received.
test('#383: a fold refused while the loop failed is retried after resume with its original request',async()=>{
  let response={ok:false,code:'GAME_PAUSED'};const f=fixture({post:()=>response});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  await f.controller.send('fold');
  const [refused]=f.sent;
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,disabled:f.controller.state.disabled,notice:f.controller.state.notice},
    {phase:'unknown',canRetry:true,disabled:true,notice:{code:'GAME_PAUSED'}});
  f.controller.disconnect();
  assert.equal(f.controller.state.canRetry,true,'the outage keeps the retry on offer');
  // Resume: the same decision is open again and the relay has no receipt for it.
  f.setStatus({ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'});
  await f.controller.connect(f.snapshot);
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,disabled:f.controller.state.disabled},{phase:'unreceived',canRetry:true,disabled:true});
  response={ok:true};await f.controller.retry();
  assert.equal(f.sent.length,2);assert.deepEqual(f.sent[1],refused);
  assert.deepEqual({phase:f.controller.state.phase,notice:f.controller.state.notice},{phase:'accepted',notice:null});
});
// #383 path 1 in the browser's order: the dying relay closes the event stream while the fold's
// POST is still pending, so the table disconnects before the refusal arrives. The request is
// still the table's: the refusal is shown on it, the retry stays on offer, and after resume the
// retry resends it.
test('#383: a fold whose POST is pending when the table disconnects keeps its request through the refusal and resume',async()=>{
  let answer=null;let held=true;
  const f=fixture({post:()=>held?new Promise((resolve)=>{answer=resolve;}):{ok:true}});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  const sending=f.controller.send('fold');
  // The controller starts the POST a microtask later (its bounded race); waiting on microtasks
  // alone lets no timer run, so the request's own timeout cannot fire meanwhile.
  for(let turns=0;answer===null&&turns<20;turns+=1)await Promise.resolve();
  const [pending]=f.sent;
  assert.ok(answer!==null&&pending!==undefined,'the POST has gone out');
  assert.equal(f.controller.state.phase,'sending','the POST waits for its answer');
  f.controller.disconnect();
  answer({ok:false,code:'GAME_PAUSED'});await sending;
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,disabled:f.controller.state.disabled,requestId:f.controller.state.requestId,notice:f.controller.state.notice},
    {phase:'unknown',canRetry:true,disabled:true,requestId:pending.requestId,notice:{code:'GAME_PAUSED'}});
  // Resume: the same decision is open again and the relay has no receipt for it.
  f.setStatus({ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'});
  await f.controller.connect(f.snapshot);
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,disabled:f.controller.state.disabled},{phase:'unreceived',canRetry:true,disabled:true});
  held=false;await f.controller.retry();
  assert.equal(f.sent.length,2);assert.deepEqual(f.sent[1],pending);
  assert.deepEqual({phase:f.controller.state.phase,notice:f.controller.state.notice},{phase:'accepted',notice:null});
});
// #383 path 3: the relay accepted the fold but the response was lost while the loop failed. The
// resumed loop applies that fold, so the retry the table offered meanwhile is answered
// STALE_DECISION. The controller is then idle on the old view: its decision still shows input as
// enabled (state.disabled false: on the table the bar and fold), while it sends nothing for that
// decision, until the new view arrives. The lobby journey's resume poll must not take that for an
// open decision (test/lobby-engine-fault.test.js).
test('#383: a retry of a fold the resumed loop already applied is answered STALE_DECISION; the old view sends nothing until the new one',async()=>{
  let response=()=>{throw new TypeError('Failed to fetch');};const f=fixture({post:()=>response()});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  await f.controller.send('fold');
  const [lost]=f.sent;
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry},{phase:'unknown',canRetry:true});
  f.controller.disconnect();
  response=()=>({ok:false,code:'STALE_DECISION'});await f.controller.retry();
  assert.deepEqual(f.sent[1],lost);
  assert.deepEqual({phase:f.controller.state.phase,decisionId:f.controller.state.decisionId,disabled:f.controller.state.disabled,canRetry:f.controller.state.canRetry,notice:f.controller.state.notice},
    {phase:'idle',decisionId:legal.decisionId,disabled:false,canRetry:false,notice:{code:'STALE_DECISION'}});
  await f.controller.send('fold');await f.controller.send('call');
  assert.equal(f.sent.length,2,'the closed decision sends nothing');
  // The new view: the next decision is open and input goes out again.
  response=()=>({ok:true});
  f.setSnapshot({revision:3,view:{legal:{decisionId:'d-2-preflop-1'}}});
  f.setStatus({ok:true,decisionId:'d-2-preflop-1',requestId:null,phase:'unreceived'});
  await f.controller.connect({revision:3,view:{legal:{decisionId:'d-2-preflop-1'}}});
  assert.deepEqual({phase:f.controller.state.phase,decisionId:f.controller.state.decisionId,notice:f.controller.state.notice},{phase:'idle',decisionId:'d-2-preflop-1',notice:null});
  await f.controller.send('check');assert.equal(f.sent.length,3);assert.equal(f.sent[2].decisionId,'d-2-preflop-1');
});
// #383 path 3 in the browser's order: the event stream closes while the accepted fold's POST is
// pending, then the POST fails. The request is still the table's: after resume its retry resends
// it and meets the closed decision.
test('#383: a fold whose POST is pending when the table disconnects and then fails keeps its request; its retry meets STALE_DECISION',async()=>{
  let fail=null;let held=true;
  const f=fixture({post:()=>held?new Promise((_,reject)=>{fail=reject;}):{ok:false,code:'STALE_DECISION'}});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  const sending=f.controller.send('fold');
  // The POST starts a microtask later; microtasks alone let no timer (the request's timeout) run.
  for(let turns=0;fail===null&&turns<20;turns+=1)await Promise.resolve();
  const [lost]=f.sent;
  assert.ok(fail!==null&&lost!==undefined,'the POST has gone out');
  assert.equal(f.controller.state.phase,'sending','the POST waits for its answer');
  f.controller.disconnect();
  fail(new TypeError('Failed to fetch'));await sending;
  assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,disabled:f.controller.state.disabled,requestId:f.controller.state.requestId},
    {phase:'unknown',canRetry:true,disabled:true,requestId:lost.requestId});
  held=false;await f.controller.retry();
  assert.equal(f.sent.length,2);assert.deepEqual(f.sent[1],lost);
  assert.deepEqual({phase:f.controller.state.phase,decisionId:f.controller.state.decisionId,disabled:f.controller.state.disabled,canRetry:f.controller.state.canRetry,notice:f.controller.state.notice},
    {phase:'idle',decisionId:legal.decisionId,disabled:false,canRetry:false,notice:{code:'STALE_DECISION'}});
});
// The third outcome of a POST pending at the disconnect: its answer arrives (the relay accepted the
// fold and the app passed the answer on). The table holds it as accepted and never sends it again.
test('#383: a fold whose POST is answered after the table disconnected is accepted and never sent again',async()=>{
  let answer=null;const f=fixture({post:()=>new Promise((resolve)=>{answer=resolve;})});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  const sending=f.controller.send('fold');
  for(let turns=0;answer===null&&turns<20;turns+=1)await Promise.resolve();
  const [accepted]=f.sent;
  assert.ok(answer!==null&&accepted!==undefined,'the POST has gone out');
  assert.equal(f.controller.state.phase,'sending','the POST waits for its answer');
  f.controller.disconnect();
  answer({ok:true});await sending;
  assert.deepEqual({phase:f.controller.state.phase,requestId:f.controller.state.requestId,canRetry:f.controller.state.canRetry,notice:f.controller.state.notice},
    {phase:'accepted',requestId:accepted.requestId,canRetry:false,notice:null});
  await f.controller.retry();await f.controller.send('fold');
  assert.equal(f.sent.length,1,'the accepted request is not sent again');
});
// #383 disconnect table. These tests pin the disconnect orderings that #383's four paths produce in
// the browser. They do not enumerate the controller's whole state machine.
//
// The table disconnects whenever its event stream closes (server/public/app.js: onerror, fatal):
// while the fold's POST is pending, while a read is pending (a hint-clear starts one while the POST
// is pending; a refusal or a failure starts one before the send settles), or after both settled.
// Path 2 (mutex contention) adds no ordering here: it lies in the engine (lobby-engine-fault.test.js).
// Path 4 (a retry just after the post-resume deadline) decides only whether the lobby journey
// presses the retry these rows offer (pollResumedTurn, lobby-engine-fault.test.js).
// Each answer path 3's fold POST can get is pinned at all three times the stream can close: with the
// POST pending, after it settled while the read it started is pending, and after that read failed:
// a cut (TypeError: 3a, 3g, 3j), a 200 whose body is empty or cut (SyntaxError: 3b, 3n, 3o), the
// app's 409 APP_UNAVAILABLE once the relay is gone (3d, 3p, 3q), and 200 ok (3e, 3m with the
// hint-clear's read, since an ok answer starts none, 3k). Path 1's GAME_PAUSED refusal: 1a, 1b, 1c.
// A read pending at the disconnect fails afterwards in its base row and, in path 3, also answers
// afterwards with the fold's receipt in the row marked + (3f+, 3g+, 3m+, 3n+, 3p+): a read the app
// forwarded before the relay went can still answer after the stream closed. Path 1's relay is gone
// before the POST, so its reads only fail.
// The sweep test after this one explores paths 1 and 3 against a model of the relay, through the
// outage and the resume, and checks these columns by rule in every state it reaches, including
// orderings no row names (its header gives the alphabet and bounds). Every mutation in the legend
// fails it too, except two. m25 in unreceived: no #383 path disconnects in that phase (row u pins it).
// m50 is equivalent within the sweep's alphabet: a closed-decision answer meets 'unknown' while its
// request is current only when the stream failed while the retry was pending (observe() moves the view
// first otherwise), and the reconcile that follows reads the next decision from the relay that
// answered and releases the request. The r25 sweep caught m50 only because its reads failed while the
// relay was up.
// After resume, path 1 reopens the same decision with no receipt, and the retry is accepted. In
// path 3 the resumed loop has applied the fold: a retry pressed on the old view meets
// STALE_DECISION, and that decision then sends nothing.
//
// Each row is a case of the test below, which checks every column. A cell lists the one-line
// mutations of server/public/action-controller.js (legend below) that make that case fail;
// "—" marks a property the row does not have.
//   kept     the request survives the disconnect and the settlement
//   pending  while the first POST or a read is still pending: no retry offered, a press sends nothing
//   offered  once settled the retry is offered (path 1: also after resume); accepted rows never offer it
//   POSTs    POSTs in all: path 1 one retry (2); path 3 one retry, then none on the closed decision
//            (2+0); accepted rows never send again (1)
//   same     the POST carries the fold's intent note, and the retry resends the identical request
//
// row path phase at the  pending at the disconnect, then          kept        pending offered   POSTs            same
//          disconnect
// 1a  1    sending       POST; refused GAME_PAUSED                m25 m32     m26     m28 m29   2: m26 m28       m31 m39 m41
// 1b  1    reconciling   the read after the refusal; it fails     m25 m27     m26     m28 m29   2: m26 m28       m31 m39 m41
// 1c  1    unknown       — (refused; the read failed)             m25         —       m28 m29   2: m28           m31 m39 m41
// 3a  3    sending       POST; cut (TypeError)                    m25 m23     m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3b  3    sending       POST; 200 with an empty or cut body      m25 m23 m34 m26     m29       2+0: m26 m29 m36 m31 m39 m41
//                        (SyntaxError)
// 3c  3    sending       POST; no answer (TIMEOUT)                m25 m23 m35 m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3d  3    sending       POST; refused 409 APP_UNAVAILABLE        m25 m32 m33 m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3e  3    sending       POST; answered 200 ok                    m25         m26     never m24 1: m24 m26       m41
// 3f  3    reconciling   POST and a hint-clear's read; both fail  m25 m23 m27 m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3g  3    reconciling   the read after the cut; it fails         m25 m27     m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3h  3    accepted      POST, after a hint-clear's read saw      m25 m23     m37     never m30 1: m30 m37       m41
//                        `accepted`; the POST is then cut
// 3i  3    delivered     as 3h, the read saw `delivered`          m25 m23     m37     never m30 1: m30 m37       m41
// 3j  3    unknown       — (cut; the read failed)                 m25         —       m29       2+0: m29 m36     m31 m39 m41
// 3k  3    accepted      — (answered 200 ok)                      m25         —       never m30 1: m30           m41
// 3l  3    delivered     — (answered; a read saw `delivered`)     m25         —       never m30 1: m30           m41
// 3m  3    accepted      a hint-clear's read, the POST answered   m25 m27 m40 m30     never m30 1: m30           m41
//                        200 ok before the disconnect; the read then fails
// 3n  3    reconciling   the read after a 200, empty body; fails  m25 m27 m34 m26     m29       2+0: m26 m29 m36 m31 m39 m41
//                                                                 m44
// 3o  3    unknown       — (a 200, empty body; the read failed)   m25 m34 m44 —       m29       2+0: m29 m36     m31 m39 m41
// 3p  3    reconciling   the read after a 409 APP_UNAVAILABLE;    m25 m27 m33 m26     m29       2+0: m26 m29 m36 m31 m39 m41
//                        it fails                                 m43
// 3q  3    unknown       — (409 APP_UNAVAILABLE; read failed)     m25 m33 m43 —       m29       2+0: m29 m36     m31 m39 m41
// 3f+ 3    reconciling   as 3f; the read answers late             m25 m23 m46 m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3g+ 3    reconciling   as 3g; the read answers late             m25 m46     m26     m29       2+0: m26 m29 m36 m31 m39 m41
// 3m+ 3    accepted      as 3m; the read answers late             m25 m46     m30     never m30 1: m30 m45       m41
//                                                                                           m45
// 3n+ 3    reconciling   as 3n; the read answers late             m25 m34 m44 m26     m29       2+0: m26 m29 m36 m31 m39 m41
//                                                                 m46
// 3p+ 3    reconciling   as 3p; the read answers late             m25 m33 m43 m26     m29       2+0: m26 m29 m36 m31 m39 m41
//                                                                 m46
// u   1    unreceived    — (a read saw no receipt: no #383 path   m25         —       m28 m29   2: m28           m31 m39 m41
//                        makes it; pinned as the last waiting phase)
//
// Mutations, each one line:
//   m23 sendAction's catch releases the request while the table is disconnected (phase unknown)
//   m24 sendAction ignores an ok answer while the table is disconnected
//   m25 disconnect() releases the request in the row's phase
//   m26 canRetry ignores a send still in progress (drops !sendingCount)
//   m27 a read that the disconnect superseded releases the request (reconcile's stale-ticket catch)
//   m28 canRetry leaves out 'unreceived'          m29 canRetry leaves out 'unknown'
//   m30 canRetry ignores a known receipt (drops !knownReceipt)
//   m31 the retry goes out under a fresh requestId
//   m32 a refusal answered while the table is disconnected releases the request
//   m33 APP_UNAVAILABLE is terminal for the request, like ACTION_REJECTED
//   m34 sendAction's catch releases the request on a SyntaxError
//   m35 sendAction's catch releases the request on TIMEOUT
//   m36 STALE_DECISION does not close the decision
//   m37 canRetry drops both !sendingCount and !knownReceipt
//   m39 the retry goes out without the fold's intent note
//   m40 a read the disconnect superseded releases a request already accepted
//   m41 the request is captured without the fold's intent note
//   m43 an APP_UNAVAILABLE answered before the disconnect releases the request
//   m44 a SyntaxError raised before the disconnect releases the request
//   m45 a read the disconnect superseded, answering, drops the known receipt
//   m46 a read the disconnect superseded, answering, releases the request
//   m47 an ok answer is ignored while a read is pending on a disconnected table
//   m49 a disconnect releases the request while a read an earlier disconnect superseded is pending
//   m50 a closed-decision answer that arrives after a disconnect does not close the decision
//   m51 a read of the next decision keeps the request of the one it replaced
//   m52 a STALE_DECISION answer to a request that is no longer current still closes the decision
// Not pinned here, because no #383 path produces them: a disconnect in paused, rejected or consumed;
// a terminal answer at the disconnect (ACTION_CANCELLED, ACTION_REJECTED, GAME_PAUSED with its
// cancellation proof, DECISION_CLOSED); another tab's receipts; a storage failure; actions other
// than fold; a POST that times out before the disconnect (the relay answers the POST in the same
// synchronous section that hands the fold to the loop, and once the relay is gone the app fails the
// POST at once, so no #383 path leaves it unanswered for the controller's timeout; 3c pins TIMEOUT
// after the disconnect as the catch branch's third input). They belong to a contract test of the
// controller's whole disconnect state machine (follow-up).
test('#383: every disconnect ordering of paths 1 and 3 keeps the request; its retry resends it unchanged, an accepted one is never resent',async(t)=>{
  const unavailable=()=>Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'});
  const deferred=()=>{const d={};d.promise=new Promise((resolve,reject)=>{d.resolve=resolve;d.reject=reject;});return d;};
  // Microtasks only: no timer runs meanwhile, so the controller's request timeout cannot fire.
  const until=async(what,done)=>{for(let turns=0;!done()&&turns<50;turns+=1)await Promise.resolve();assert.ok(done(),what);};
  const cut=()=>new TypeError('Failed to fetch');
  // app.js sends the fold with the intent note's text; the note is part of the request a retry resends.
  const NOTE='folding to the 3-bet';
  // The POST has gone out and is pending at the disconnect; `answer` settles it after.
  const pendingPost=(answer)=>async(f,io)=>{const post=deferred();io.post=()=>post.promise;const sent=f.controller.send('fold',undefined,NOTE);
    await until('the POST went out',()=>f.sent.length===1);
    return {settle:async()=>{answer(post);await sent;}};};
  // The POST has settled and the read the send started is pending at the disconnect; it fails after.
  // A read pending at the disconnect then fails or, in the rows marked +, answers with the fold's
  // receipt: in path 3 a read the app forwarded before the relay went can still answer after the
  // stream closed. The disconnect superseded it either way, so the table does not act on it.
  const endRead=(read,f,answers)=>answers?read.resolve({ok:true,decisionId:legal.decisionId,requestId:f.sent[0].requestId,phase:'delivered'}):read.reject(unavailable());
  const pendingRead=(post,answers=false)=>async(f,io)=>{const read=deferred();io.post=post;f.setStatus(read.promise);const sent=f.controller.send('fold',undefined,NOTE);
    await until('the read after the POST is pending',()=>f.sent.length===1&&f.controller.state.phase==='reconciling');
    return {settle:async()=>{endRead(read,f,answers);await sent;}};};
  // A hint-clear's read (app.js: hint-clear → reconcile) starts while the POST is pending.
  const hintClearRead=(answers=false)=>async(f,io)=>{const post=deferred();const read=deferred();io.post=()=>post.promise;const sent=f.controller.send('fold',undefined,NOTE);
    await until('the POST went out',()=>f.sent.length===1);
    f.setStatus(read.promise);const reading=f.controller.reconcile();
    return {settle:async()=>{post.reject(cut());endRead(read,f,answers);await sent;await reading;}};};
  // That read saw the relay's receipt while the POST is pending; the POST is cut after the disconnect.
  const receiptSeen=(receipt)=>async(f,io)=>{const post=deferred();io.post=()=>post.promise;const sent=f.controller.send('fold',undefined,NOTE);
    await until('the POST went out',()=>f.sent.length===1);
    f.setStatus({ok:true,decisionId:legal.decisionId,requestId:f.sent[0].requestId,phase:receipt});await f.controller.reconcile();
    return {settle:async()=>{f.setStatus(unavailable());post.reject(cut());await sent;}};};
  // The relay emits hint-clear before it answers the POST (server/server.js), so the read can start
  // first; the POST is then answered 200 ok, and the read is still pending at the disconnect.
  const answeredDuringRead=(answers=false)=>async(f,io)=>{const post=deferred();const read=deferred();io.post=()=>post.promise;const sent=f.controller.send('fold',undefined,NOTE);
    await until('the POST went out',()=>f.sent.length===1);
    f.setStatus(read.promise);const reading=f.controller.reconcile();
    post.resolve({ok:true});await sent;
    return {settle:async()=>{endRead(read,f,answers);await reading;}};};
  // Everything settled before the disconnect.
  const settled=(post,status=null,after=async()=>{})=>async(f,io)=>{io.post=post;if(status)f.setStatus(status);await f.controller.send('fold',undefined,NOTE);await after(f);return {settle:async()=>{}};};
  const refused=(code)=>()=>({ok:false,code});
  const rows=[
    {row:'1a',path:1,phase:'sending',pending:true,reach:pendingPost((post)=>post.resolve(refused('GAME_PAUSED')()))},
    {row:'1b',path:1,phase:'reconciling',pending:true,reach:pendingRead(refused('GAME_PAUSED'))},
    {row:'1c',path:1,phase:'unknown',reach:settled(refused('GAME_PAUSED'))},
    {row:'3a',path:3,phase:'sending',pending:true,reach:pendingPost((post)=>post.reject(cut()))},
    {row:'3b',path:3,phase:'sending',pending:true,reach:pendingPost((post)=>post.reject(new SyntaxError('Unexpected end of JSON input')))},
    // Nothing answers: the request's own timeout ends the send.
    {row:'3c',path:3,phase:'sending',pending:true,reach:pendingPost(()=>{})},
    // app.js postAction: a 409 answer {code} becomes {code, ok:false}.
    {row:'3d',path:3,phase:'sending',pending:true,reach:pendingPost((post)=>post.resolve(refused('APP_UNAVAILABLE')()))},
    {row:'3e',path:3,phase:'sending',pending:true,accepted:true,reach:pendingPost((post)=>post.resolve({ok:true}))},
    {row:'3f',path:3,phase:'reconciling',pending:true,reach:hintClearRead()},
    {row:'3g',path:3,phase:'reconciling',pending:true,reach:pendingRead(()=>{throw cut();})},
    {row:'3h',path:3,phase:'accepted',pending:true,accepted:true,reach:receiptSeen('accepted')},
    {row:'3i',path:3,phase:'delivered',pending:true,accepted:true,reach:receiptSeen('delivered')},
    {row:'3j',path:3,phase:'unknown',reach:settled(()=>{throw cut();})},
    {row:'3k',path:3,phase:'accepted',accepted:true,reach:settled(()=>({ok:true}))},
    {row:'3l',path:3,phase:'delivered',accepted:true,reach:settled(()=>({ok:true}),null,async(f)=>{
      f.setStatus({ok:true,decisionId:legal.decisionId,requestId:f.sent[0].requestId,phase:'delivered'});await f.controller.reconcile();})},
    {row:'3m',path:3,phase:'accepted',pending:true,accepted:true,reach:answeredDuringRead()},
    {row:'3n',path:3,phase:'reconciling',pending:true,reach:pendingRead(()=>{throw new SyntaxError('Unexpected end of JSON input');})},
    {row:'3o',path:3,phase:'unknown',reach:settled(()=>{throw new SyntaxError('Unexpected end of JSON input');})},
    {row:'3p',path:3,phase:'reconciling',pending:true,reach:pendingRead(refused('APP_UNAVAILABLE'))},
    {row:'3q',path:3,phase:'unknown',reach:settled(refused('APP_UNAVAILABLE'))},
    {row:'3f+',path:3,phase:'reconciling',pending:true,reach:hintClearRead(true)},
    {row:'3g+',path:3,phase:'reconciling',pending:true,reach:pendingRead(()=>{throw cut();},true)},
    {row:'3m+',path:3,phase:'accepted',pending:true,accepted:true,reach:answeredDuringRead(true)},
    {row:'3n+',path:3,phase:'reconciling',pending:true,reach:pendingRead(()=>{throw new SyntaxError('Unexpected end of JSON input');},true)},
    {row:'3p+',path:3,phase:'reconciling',pending:true,reach:pendingRead(refused('APP_UNAVAILABLE'),true)},
    {row:'u',path:1,phase:'unreceived',reach:settled(()=>{throw cut();},{ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'})},
  ];
  for(const {row,path,phase,pending=false,accepted=false,reach} of rows)await t.test(`${row}: path ${path}, ${phase} at the disconnect`,async()=>{
    const io={post:()=>({ok:true})};const f=fixture({post:(body)=>io.post(body)});await f.controller.connect(f.snapshot);
    f.setStatus(unavailable());
    const at=await reach(f,io);
    const [request]=f.sent;
    assert.equal(request.note,NOTE,`${row}: the fold carries its intent note`);
    assert.equal(f.controller.state.phase,phase,`${row}: the phase at the disconnect`);
    f.controller.disconnect();
    if(pending){
      assert.equal(f.controller.state.canRetry,false,`${row}: no retry while the first POST or a read is pending`);
      await f.controller.retry();
      assert.equal(f.sent.length,1,`${row}: a press while pending sends nothing`);
    }
    await at.settle();
    assert.equal(f.controller.state.requestId,request.requestId,`${row}: the request is kept`);
    if(accepted){
      assert.equal(f.controller.state.canRetry,false,`${row}: an accepted request offers no retry`);
      await f.controller.retry();await f.controller.send('fold');
      assert.equal(f.sent.length,1,`${row}: an accepted request is never sent again`);
      return;
    }
    assert.equal(f.controller.state.canRetry,true,`${row}: the retry is offered`);
    if(path===1){
      // Resume: the same decision is open and the relay has no receipt; the retry is accepted.
      f.setStatus({ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'});
      await f.controller.connect(f.snapshot);
      assert.equal(f.controller.state.canRetry,true,`${row}: the retry is offered after resume`);
      io.post=()=>({ok:true});await f.controller.retry();
      assert.equal(f.sent.length,2,`${row}: one retry`);assert.deepEqual(f.sent[1],request,`${row}: the retry is the same request`);
      assert.equal(f.controller.state.phase,'accepted',`${row}: the retry is accepted`);
    }else{
      // The resumed loop applied the fold: the retry, pressed on the old view, meets the closed decision.
      io.post=refused('STALE_DECISION');await f.controller.retry();
      assert.equal(f.sent.length,2,`${row}: one retry`);assert.deepEqual(f.sent[1],request,`${row}: the retry is the same request`);
      assert.deepEqual({phase:f.controller.state.phase,canRetry:f.controller.state.canRetry,notice:f.controller.state.notice},
        {phase:'idle',canRetry:false,notice:{code:'STALE_DECISION'}},`${row}: the decision is closed`);
      await f.controller.send('fold');
      assert.equal(f.sent.length,2,`${row}: the closed decision sends nothing`);
    }
  });
});
// #383 sweep: paths 1 and 3 from the fold to the next decision, through the outage and the resume,
// against a model of the relay. The rows above are named cases; this test explores states.
//
// Scope. This sweep explores every state reachable with the event alphabet and bounds below, and every
// event enabled in each state, and nothing beyond them. Orderings that reach a state already explored
// continue as one. The dedup key is the controller's observable state (phase, whether it holds the
// fold's request or none, decision, canRetry, disabled, notice class), the relay's world, the sends
// and the read still pending with what that read may yet answer, and the counters that bound what may
// still happen. So it checks every reachable state and transition, not every path between them. There
// is no depth cut: the bounds make the graph finite, and more than 20,000 transitions fails the test
// instead of truncating it. Events outside the alphabet are not covered: a second outage after the
// resume, a retry the network cuts after the relay is back, another tab, other actions.
//
// The model. The relay's world is up or down, its open decision (the fold's, or the next one) and the
// fold's receipt. Each rule names the code it follows, where it is applied below.
//
// Alphabet. Stage 1, the outage, lasts until the first POST is answered and settled and the stream has
// failed at least once:
//   A:<answer>  the first POST's answer. Path 1: GAME_PAUSED. Path 3: 200 ok, a cut connection, an
//               empty body, APP_UNAVAILABLE, and after a disconnect the 8 s TIMEOUT.
//   H           path 3: the hint-clear's read, once, before the first disconnect
//   Q           the 2.5 s poll's read, in a waiting phase, before the first disconnect
//   D           the stream failing (the relay closes); a second time only while the POST or a read is
//               pending
// Stage 2, the resume:
//   UP          the resumed relay listening, once every read from the outage has settled
//   D           a reconnect attempt failing before the stream reopens, once
//   C           the stream reopening on the relay's current view, once
//   P           the journey's press of the retry the table offers, once, after UP. A second press
//               cannot happen: with the relay back the retry is answered 200 ok (the acceptance is then
//               known) or STALE_DECISION (the decision is then closed).
//   S, Y        the relay meeting that retry, then its answer arriving
//   APPLY       the resumed loop applying the fold (path 1: after its retry; path 3: at once) and
//               opening the next decision
//   O           the stream's view of the next decision, once, while the table still shows the old one
//   H           the hint-clear after the retry is accepted, once
//   Q           the 2.5 s poll's read, in a waiting phase, after C
// Both stages:
//   R<i>:<seen> read i settling. An outage read fails, or (path 3, started before the first
//               disconnect) answers the receipt. A resume read answers what the relay held at some
//               moment while it was pending.
// A read starts only while no read is pending: a start while one is pending joins it (reconcile).
//
// Checks. After each event: every POST is the fold's request; on the next decision no notice; on the
// old one the request is kept unless path 3's STALE_DECISION closed it; no retry is offered while a
// send is unsettled, after the acceptance was seen, or on a closed decision, and a press then sends
// nothing; the event's work has settled (twelve more turns change nothing). When the outage settles:
// one POST, and the retry is offered exactly when no 200 ok and no receipt read before the first
// disconnect was seen. At the end (the next decision open on a reopened stream, nothing pending, no
// poll due): no request, idle, input enabled, no notice, and a fold sends a new request for the next
// decision. Liveness: from every state reached, some ordering still ends there; a state that only
// cycles (a poll that keeps reading the same answer) fails.
test('#383 sweep: every reachable state of paths 1 and 3, through the outage and the resume, keeps or ends the request as the relay allows, never resends an accepted one, and opens the next decision',async(t)=>{
  const deferred=()=>{const d={};d.promise=new Promise((resolve,reject)=>{d.resolve=resolve;d.reject=reject;});return d;};
  // Microtasks only, as in the rows: no timer runs during an ordering, so the request timeout cannot fire.
  // Every event's work settles within twelve turns (ten do not); settledAfter checks it for each event.
  const flush=async()=>{for(let turn=0;turn<12;turn+=1)await Promise.resolve();};
  // The replay's last event must have settled: twelve more turns change nothing. Every event of an
  // ordering was the last event of an ordering explored before it, so this covers every event.
  const settledAfter=async(w,at)=>{
    const look=()=>JSON.stringify([w.f.controller.state,w.f.sent.length,w.posts.length,w.reads.length]);
    const before=look();await flush();
    if(look()!==before)w.errors.push(`${at}: the event was still running after the flush`);
  };
  const NOTE='folding to the 3-bet';
  const NEXT_ID='d-2-preflop-1';
  const VIEWS={D0:{gameEpoch:'game-a',revision:1,view:{legal,gameOver:false}},
    NEXT:{gameEpoch:'game-a',revision:3,view:{legal:{...legal,decisionId:NEXT_ID},gameOver:false}}};
  // app.js postAction: a non-2xx answer {code} becomes {code, ok:false}; response.json() throws a
  // SyntaxError on an empty or cut body, fetch a TypeError on a cut connection.
  const RESULT={paused:{ok:false,code:'GAME_PAUSED'},ok:{ok:true},cut:new TypeError('Failed to fetch'),
    empty:new SyntaxError('Unexpected end of JSON input'),unavailable:{ok:false,code:'APP_UNAVAILABLE'},
    timeout:new Error('TIMEOUT'),stale:{ok:false,code:'STALE_DECISION'}};
  const answer=(post,name)=>RESULT[name] instanceof Error?post.reject(RESULT[name]):post.resolve(RESULT[name]);
  const RANK={accepted:1,delivered:2};
  const POLLED=new Set(['unknown','unreceived','accepted','delivered','consumed','paused']);
  // The relay's action-status (server.js:1781-1798): the receipt it holds for the open decision, or
  // unreceived with no request (the next decision has none).
  const status=(w,name)=>{
    if(name==='NEXT')return {ok:true,decisionId:NEXT_ID,requestId:null,phase:'unreceived'};
    const receipt=name.split(':')[1];
    return receipt==='none'?{ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'}
      :{ok:true,decisionId:legal.decisionId,requestId:w.request.requestId,phase:receipt};
  };
  // The world one read can see: the relay's state at some moment while the read was pending.
  const seenAs=(world)=>world.relay==='down'?'fail':world.decision==='NEXT'?'NEXT':`D0:${world.receipt??'none'}`;
  const setWorld=(w,change)=>{Object.assign(w.world,change);for(const read of w.reads)if(!read.done)read.window.add(seenAs(w.world));};
  const pendingRetry=(w)=>w.retries.find((retry)=>!retry.delivered);
  const stage1Done=(w)=>w.answered&&w.disconnects>0&&w.firstSettled;
  const replay=async(path,events)=>{
    // Path 1: the app server refuses the fold while the loop is down (app-server.js:684-689), so the
    // relay holds no receipt for it. Path 3: the relay accepted the fold before the fault and keeps its
    // receipt (server.js:1689-1694 records it before the POST answers), which the resumed loop applies
    // (lobby-engine-fault.mjs:41-43); its relay closes at the outage, as path 1's already has.
    const w={path,events,world:{relay:path===1?'down':'up',decision:'D0',receipt:path===3?'delivered':null},stage:1,stage2At:null,
      posts:[],reads:[],retries:[],answered:null,firstSettled:false,hinted:false,disconnects:0,since:0,
      reconnected:false,observed:false,hinted2:false,disconnects2:0,accepted:false,known:0,checkedPosts:0,errors:[]};
    w.post=()=>{const post=deferred();w.posts.push(post);return post.promise;};
    w.status=()=>status(w,'D0:none');
    const f=fixture({post:()=>w.post(),status:()=>w.status(),snapshot:()=>VIEWS[w.world.decision]});w.f=f;
    await f.controller.connect(VIEWS.D0);
    w.status=()=>{const read={d:deferred(),stage:w.stage,disconnects:w.disconnects,beforeFirstDisconnect:!w.disconnects,
      window:new Set([seenAs(w.world)]),done:false};w.reads.push(read);return read.d.promise;};
    f.controller.send('fold',undefined,NOTE).then(()=>{w.firstSettled=true;});
    await flush();
    w.request=f.sent[0];
    if(w.request?.note!==NOTE)w.errors.push('the fold does not carry its intent note');
    // The checks run after the replay's last event only: an earlier event's were run, and reported, when
    // its ordering was the one explored, and a press that sends nothing changes nothing (sendAction and
    // retry() return before any change).
    if(!events.length){await settledAfter(w,'the POST went out');await probe(w,'the POST went out');}
    w.lastMark=0;
    for(const [i,event] of events.entries()){
      w.lastMark=w.errors.length;await apply(w,event);await flush();if(i===events.length-1){await settledAfter(w,event);await probe(w,event);}
      if(w.stage===1&&stage1Done(w)){
        w.stage=2;w.stage2At=i+1;
        // The outage's end: one POST, and the retry is offered exactly when no 200 ok and no
        // receipt read before the first disconnect was seen.
        if(f.sent.length!==1)w.errors.push(`${f.sent.length} POSTs when the outage settled`);
        if(f.controller.state.canRetry===w.accepted)w.errors.push(`the retry is ${w.accepted?'':'not '}offered when the outage settled`);
      }
    }
    return w;
  };
  const apply=async(w,event)=>{
    const {controller}=w.f;const [kind,...rest]=event.split(':');const end=rest.join(':');const d0=controller.state.decisionId===legal.decisionId;
    // The stream fails when the relay closes (server.js:1911-1920 ends every SSE client; app-transport.js
    // calls onerror, app.js disconnect()), and again on a reconnect attempt before the relay is back.
    if(kind==='D'){w.disconnects+=1;w.since=0;if(w.stage===2)w.disconnects2+=1;else setWorld(w,{relay:'down'});controller.disconnect();return;}
    w.since+=1;
    if(kind==='A'){answer(w.posts[0],end);w.answered=end;if(end==='ok')w.accepted=true;}
    else if(kind==='Q')void controller.reconcile();
    else if(kind==='H'){if(w.stage===1)w.hinted=true;else w.hinted2=true;void controller.reconcile();}
    else if(kind==='UP')setWorld(w,{relay:'up'});
    else if(kind==='APPLY')setWorld(w,{decision:'NEXT',receipt:null});
    else if(kind==='P'){const retry={post:w.posts.length,settled:false,result:null,delivered:false};w.retries.push(retry);
      controller.retry().then(()=>{retry.settled=true;});}
    else if(kind==='S'){
      // The relay meets the retry: on the open decision it accepts the request, or answers the
      // same request again, 200 ok (action-receipts.js:366-369); on the next decision
      // STALE_DECISION (action-receipts.js:356). The relay is back by then (see P).
      const retry=pendingRetry(w);
      retry.result=w.world.decision==='NEXT'?'stale':'ok';
      if(retry.result==='ok'&&!w.world.receipt)setWorld(w,{receipt:'accepted'});
    }
    else if(kind==='Y'){const retry=pendingRetry(w);const current=d0&&controller.state.requestId===w.request.requestId;
      answer(w.posts[retry.post],retry.result);retry.delivered=true;
      if(retry.result==='ok'&&current){w.accepted=true;w.known=Math.max(w.known,RANK.accepted);}}
    else if(kind==='C'){w.reconnected=true;void controller.connect(VIEWS[w.world.decision]);}
    else if(kind==='O'){w.observed=true;controller.observe(VIEWS.NEXT.view,{revision:VIEWS.NEXT.revision});}
    else{
      const read=w.reads[Number(kind.slice(1))];read.done=true;
      if(end==='fail'){read.d.reject(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));return;}
      read.d.resolve(status(w,end));
      const receipt=end.split(':')[1];
      if(RANK[receipt]&&read.disconnects===w.disconnects&&d0){w.accepted=true;w.known=Math.max(w.known,RANK[receipt]);}
    }
  };
  const probe=async(w,at)=>{
    const {controller,sent}=w.f;const state=controller.state;
    for(;w.checkedPosts<sent.length;w.checkedPosts+=1)
      if(JSON.stringify(sent[w.checkedPosts])!==JSON.stringify(w.request))w.errors.push(`${at}: POST ${w.checkedPosts+1} is not the fold's request`);
    if(sent.length!==1+w.retries.length)w.errors.push(`${at}: ${sent.length} POSTs for ${w.retries.length} retries`);
    if(state.decisionId===NEXT_ID){if(state.notice)w.errors.push(`${at}: the next decision shows ${state.notice.code}`);return;}
    const closed=w.path===3&&state.notice?.code==='STALE_DECISION';
    if(state.requestId!==w.request.requestId&&!closed)w.errors.push(`${at}: the request was released`);
    const unsettled=!w.firstSettled||w.retries.some((retry)=>!retry.settled);
    if(state.canRetry&&(unsettled||w.accepted||closed))
      w.errors.push(`${at}: a retry is offered ${unsettled?'while a send is unsettled':w.accepted?'after the acceptance was seen':'on the closed decision'}`);
    if(unsettled||w.accepted||closed){
      // Neither is awaited: a press that wrongly sends leaves its POST pending.
      const before=sent.length;void controller.retry();void controller.send('fold');await flush();
      if(sent.length!==before){w.errors.push(`${at}: a press sent a POST`);w.retries.push({settled:true,delivered:true});}
    }
  };
  const enabled=(w)=>{
    const {state}=w.f.controller;const next=[];const reading=w.reads.some((read)=>!read.done);
    if(w.stage===1){
      if(!w.answered)for(const name of (w.path===1?['paused']:['ok','cut','empty','unavailable',...(w.disconnects?['timeout']:[])]))next.push(`A:${name}`);
      // A read starts while the table is connected: the hint-clear the relay emits on accepting the
      // fold (server.js:1694, app.js:2437; path 3, once, in any phase), or the 2.5 s poll in a
      // waiting phase (app.js:2495), as often as it fires. A start while a read is pending joins it.
      if(!w.disconnects&&w.path===3&&!w.hinted&&!reading)next.push('H');
      if(!w.disconnects&&POLLED.has(state.phase)&&!reading)next.push('Q');
      if(!w.disconnects||(w.disconnects===1&&w.since>0&&(!w.answered||reading)))next.push('D');
    }else{
      const retry=pendingRetry(w);
      // A read started before the outage is answered before the resumed relay listens: the relay
      // answers a status read synchronously (server.js:1781-1798), the app server answers at once
      // when the relay is gone (app-server.js:691-712), and the closing relay ends every connection
      // (server.js:1919), which the app server answers APP_UNAVAILABLE (app-server.js openUpstream).
      if(w.world.relay==='down'&&!w.reads.some((read)=>!read.done&&read.stage===1))next.push('UP');
      if(w.world.relay==='up'&&w.world.decision==='D0'&&w.world.receipt)next.push('APPLY');
      // The journey polls only once the game is playing again (lobby-session-journey.mjs:300,
      // await state('playing')), and presses the retry the table offers (lobby-engine-fault.mjs).
      if(!w.retries.length&&w.world.relay==='up'&&state.canRetry)next.push('P');
      if(retry&&!retry.result)next.push('S');
      if(retry&&retry.result)next.push('Y');
      // The stream reopens once the relay is back (app.js:2451-2461: getSnapshot, then connect).
      if(!w.reconnected&&w.world.relay==='up')next.push('C');
      // A reconnect attempt that began before the relay came back can still fail (app-transport.js:98).
      if(!w.reconnected&&w.disconnects2<1)next.push('D');
      // The stream brings the next decision's view (app.js:2423 observe).
      if(w.reconnected&&!w.observed&&w.world.decision==='NEXT'&&state.decisionId!==NEXT_ID)next.push('O');
      if(w.reconnected&&POLLED.has(state.phase)&&!reading)next.push('Q');
      if(w.reconnected&&!w.hinted2&&w.retries.some((retry)=>retry.result==='ok')&&!reading)next.push('H');
    }
    w.reads.forEach((read,i)=>{
      if(read.done)return;
      // An outage read fails (app-server.js:691-712, or the closing relay's cut connection); in path 3
      // a read the app forwarded before the relay closed can still answer with the receipt after the
      // stream failed, as in the rows marked +.
      if(read.stage===1){next.push(`R${i}:fail`);if(w.path===3&&read.beforeFirstDisconnect)next.push(`R${i}:D0:accepted`,`R${i}:D0:delivered`);}
      else for(const seen of read.window)next.push(`R${i}:${seen}`);
    });
    return next;
  };
  const finished=(w)=>w.stage===2&&w.reconnected&&w.world.decision==='NEXT'&&w.f.controller.state.decisionId===NEXT_ID
    &&!POLLED.has(w.f.controller.state.phase)
    &&!w.reads.some((read)=>!read.done)&&!pendingRetry(w)&&w.retries.every((retry)=>retry.settled);
  // The dedup key (see the header). A pending read's ticket is current exactly when no disconnect came
  // after it: while a read is pending only disconnect() moves the controller's revision (the bump in
  // sendAction's GAME_PAUSED branch needs a cancellation proof, which no answer here carries).
  const signature=(w)=>{const state=w.f.controller.state;return JSON.stringify([state.phase,state.requestId===w.request.requestId,
    state.requestId===null,state.decisionId,state.canRetry,state.disabled,
    state.notice?(['STALE_DECISION','DECISION_CLOSED'].includes(state.notice.code)?'closed':'shown'):null,
    w.stage,w.world,Boolean(w.answered),w.firstSettled,w.accepted,w.known,w.hinted,w.disconnects,w.stage===1&&w.since>0,
    w.hinted2,w.disconnects2,w.reconnected,w.observed,w.retries.map((retry)=>[retry.result,retry.delivered,retry.settled]),
    w.reads.filter((read)=>!read.done).map((read)=>[read.stage,read.beforeFirstDisconnect,read.disconnects===w.disconnects,[...read.window].sort()])]);};
  const finish=async(w)=>{
    const {controller,sent}=w.f;const state=controller.state;
    if(state.requestId!==null||state.phase!=='idle'||state.canRetry||state.disabled||state.notice)
      w.errors.push(`the next decision ends ${JSON.stringify({requestId:state.requestId,phase:state.phase,canRetry:state.canRetry,disabled:state.disabled,notice:state.notice})}`);
    const before=sent.length;const folding=controller.send('fold');await flush();
    if(sent.length!==before+1||sent.at(-1).decisionId!==NEXT_ID||sent.at(-1).requestId===w.request.requestId)w.errors.push('a fold on the next decision is not a new request');
    else answer(w.posts.at(-1),'ok');
    await folding;
  };
  for(const path of [1,3])await t.test(`path ${path}`,async()=>{
    const seen=new Set();const failed=[];let transitions=0,ends=0;
    // The explored graph: each state's successors and the first ordering that reached it.
    const next=new Map(),first=new Map(),endStates=new Set();
    const fail=(events,errors)=>{if(errors.length)failed.push(`${events.join(' ')} → ${[...new Set(errors)].join('; ')}`);};
    const queue=[[[],null]];
    while(queue.length){
      const [events,parent]=queue.pop();
      let w;transitions+=1;
      // An ordering whose replay throws is a failure of that ordering, not of the sweep.
      try{w=await replay(path,events);}catch(error){fail(events,[`threw ${error.message}`]);continue;}
      assert.ok(transitions<=20000,`path ${path}: more than 20000 transitions`);
      fail(events,w.errors.slice(w.lastMark));
      const key=signature(w);
      if(parent!==null)next.get(parent).add(key);
      if(seen.has(key))continue;
      seen.add(key);first.set(key,events);next.set(key,new Set());
      if(finished(w)){ends+=1;endStates.add(key);const mark=w.errors.length;await finish(w);fail(events,w.errors.slice(mark));continue;}
      const possible=enabled(w);
      if(!possible.length){fail(events,[`stuck: ${JSON.stringify(w.f.controller.state)} ${JSON.stringify(w.world)}`]);continue;}
      for(const event of possible)queue.push([[...events,event],key]);
    }
    // Liveness: from every state the sweep reached, some ordering still opens the next decision. A
    // state that only cycles (a poll that keeps reading the same answer) fails here.
    const back=new Map([...seen].map((state)=>[state,[]]));
    for(const [state,successors] of next)for(const successor of successors)back.get(successor).push(state);
    const live=new Set(endStates);const work=[...endStates];
    while(work.length)for(const state of back.get(work.pop()))if(!live.has(state)){live.add(state);work.push(state);}
    for(const state of seen)if(!live.has(state))fail(first.get(state),['from here the next decision never opens']);
    t.diagnostic(`path ${path}: ${seen.size} states, ${transitions} transitions, ${ends} reach the next decision`);
    assert.deepEqual(failed.slice(0,3),[],`${failed.length} failures in ${transitions} transitions`);
  });
});
test('#383: after STALE_DECISION, the next decision arriving as a view update (observe) clears the notice and reopens input',async()=>{
  const states=[];let reopen;const reopened=new Promise((resolve)=>{reopen=resolve;});
  const onState=(state)=>{states.push(state);if(state.decisionId==='d-2-preflop-1'&&state.phase==='idle')reopen(state);};
  let response=()=>{throw new TypeError('Failed to fetch');};const f=fixture({post:()=>response(),onState});await f.controller.connect(f.snapshot);
  f.setStatus(Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}));
  await f.controller.send('fold');
  response=()=>({ok:false,code:'STALE_DECISION'});await f.controller.retry();
  assert.deepEqual({phase:f.controller.state.phase,notice:f.controller.state.notice},{phase:'idle',notice:{code:'STALE_DECISION'}});
  response=()=>({ok:true});
  const next={revision:3,view:{legal:{decisionId:'d-2-preflop-1'}}};
  f.setSnapshot(next);f.setStatus({ok:true,decisionId:'d-2-preflop-1',requestId:null,phase:'unreceived'});
  // observe() alone takes the new decision up: the test starts no reconcile, it only waits for the
  // state the controller emits (resolved by onState itself, so a late timer cannot miss it).
  states.length=0;f.controller.observe(next.view,{revision:3});
  let timer;
  const emitted=await Promise.race([reopened,new Promise((resolve)=>{timer=setTimeout(()=>resolve(null),2000);})]).finally(()=>clearTimeout(timer));
  assert.ok(emitted,`observe() reopened the next decision: ${JSON.stringify(states)}`);
  assert.deepEqual({disabled:emitted.disabled,notice:emitted.notice},{disabled:false,notice:null});
  await f.controller.send('check');assert.equal(f.sent.at(-1).decisionId,'d-2-preflop-1');
});
test('R3: a paused refusal keeps the request; after resume the poll adopts a late accept, and a reload keeps it too',async()=>{
  const f=fixture({post:()=>({ok:false,code:'GAME_PAUSED'})});await f.controller.connect(f.snapshot);
  await f.controller.send('raise',400);
  const requestId=f.controller.state.requestId;
  assert.equal(f.controller.state.phase,'unreceived');assert.equal(f.controller.state.notice.code,'GAME_PAUSED');
  // A reload or a second tab restores the same request from storage, not a fresh one.
  const again=createActionController({gameEpoch:'game-a',storage:{getItem:(key)=>f.values.get(key)??null,setItem:(key,value)=>f.values.set(key,value),removeItem:(key)=>f.values.delete(key)},
    postAction:async()=>({ok:true}),getSnapshot:async()=>f.snapshot,getStatus:async()=>({ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived'}),timeoutMs:15});
  await again.connect(f.snapshot);assert.equal(again.state.requestId,requestId);
  // The earlier send did land once play resumed: the regular poll adopts it.
  f.setStatus({ok:true,decisionId:legal.decisionId,requestId,phase:'accepted'});
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase,'accepted');assert.equal(f.controller.state.requestId,requestId);
  assert.equal(f.sent.length,1,'no second send was needed');
});
// #235: only durable server proof for this exact request releases it.
test('#235: pause refusal with cancellation proof releases the request and locks until resume', async () => {
  let response = null;
  const f = fixture({ post: (body) => response ?? { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: body.decisionId, requestId: body.requestId } } });
  await f.controller.connect(f.snapshot);
  await f.controller.send('raise', 400);
  const first = f.sent[0].requestId;
  assert.equal(f.controller.state.phase, 'paused');
  assert.equal(f.controller.state.requestId, null);
  assert.equal(f.controller.state.disabled, true, 'locked while paused');
  assert.equal(f.controller.state.canRetry, false);
  assert.deepEqual(f.controller.state.notice, { code: 'ACTION_CANCELLED' });
  assert.equal(f.values.size, 0, 'the released request leaves session storage');
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', cancelled: [first], paused: true });
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase, 'paused', 'the poll keeps the lock while the gate is closed');
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', cancelled: [first], paused: false });
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase, 'idle');
  assert.equal(f.controller.state.disabled, false);
  response = { ok: true };
  await f.controller.send('fold');
  assert.equal(f.sent[1].action, 'fold', 'a different action is allowed after resume');
  assert.notEqual(f.sent[1].requestId, first);
});
test('#235: proof for another request, or a plain refusal, keeps the request', async () => {
  const f = fixture({ post: () => ({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: legal.decisionId, requestId: 'someone-else' } }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  assert.equal(f.controller.state.phase, 'unreceived');
  assert.equal(f.controller.state.requestId, f.sent[0].requestId);
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', cancelled: ['someone-else'], paused: true });
  await f.controller.reconcile();
  assert.equal(f.controller.state.requestId, f.sent[0].requestId, 'another id in the list is not proof for this request');
  assert.equal(f.controller.state.phase, 'unreceived');
});
test('#235: a restored request is released by the status list, and a late retry by ACTION_CANCELLED', async () => {
  const f = fixture({ post: () => ({ ok: false, code: 'GAME_PAUSED' }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  const requestId = f.sent[0].requestId;
  // A duplicated tab restores the same request from storage and learns of the
  // cancellation (recorded for the other tab's POST) from its poll.
  const restored = fixture({ values: new Map(f.values) });
  restored.setStatus({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', cancelled: [requestId], paused: false });
  await restored.controller.connect(restored.snapshot);
  assert.equal(restored.controller.state.requestId, null);
  assert.equal(restored.controller.state.phase, 'idle');
  assert.deepEqual(restored.controller.state.notice, { code: 'ACTION_CANCELLED' });
  // The original tab never saw the proof; its retry after resume is refused for good.
  const late = fixture({ values: new Map(f.values), post: () => ({ ok: false, code: 'ACTION_CANCELLED' }) });
  await late.controller.connect(late.snapshot);
  assert.equal(late.controller.state.requestId, requestId);
  await late.controller.retry();
  assert.equal(late.controller.state.requestId, null);
  assert.equal(late.controller.state.phase, 'idle');
  assert.deepEqual(late.controller.state.notice, { code: 'ACTION_CANCELLED' });
});
test('#235: a request whose rejection another tab superseded is released by the rejected list', async () => {
  const f = fixture({ post: () => { throw new Error('response lost'); } });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  const mine = f.sent[0].requestId;
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: 'other-tab', phase: 'rejected', reason: 'ILLEGAL_ACTION', rejected: [mine] });
  await f.controller.reconcile();
  assert.equal(f.controller.state.requestId, null);
  assert.equal(f.controller.state.phase, 'rejected');
  assert.equal(f.controller.state.disabled, false, 'no RECEIPT_MISMATCH lock');
});
test('#235: an older rejected receipt does not reopen input while paused', async () => {
  const f = fixture({ post: (body) => ({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: body.decisionId, requestId: body.requestId } }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('call');
  const cancelled = f.sent[0].requestId;
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: 'older-rejected', phase: 'rejected', reason: 'ILLEGAL_ACTION', cancelled: [cancelled], paused: true });
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase, 'paused');
  assert.equal(f.controller.state.disabled, true);
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: 'older-rejected', phase: 'rejected', reason: 'ILLEGAL_ACTION', cancelled: [cancelled], paused: false });
  await f.controller.reconcile();
  assert.equal(f.controller.state.phase, 'rejected');
  assert.equal(f.controller.state.disabled, false);
});
test('#235: a status read started before the cancellation proof cannot unlock input', async () => {
  // e.g. a hint-clear event reconciles while the POST is still in flight.
  let resolvePost, resolveStatus;
  let statusCalls = 0;
  const values = new Map();
  const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: (k) => values.delete(k) };
  const snapshot = { gameEpoch: 'game-a', view: { legal, gameOver: false } };
  const controller = createActionController({
    gameEpoch: 'game-a', storage, timeoutMs: 1000,
    uuid: () => '00000000-0000-4000-8000-000000000001',
    postAction: (body) => new Promise((resolve) => { resolvePost = () => resolve({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: body.decisionId, requestId: body.requestId } }); }),
    getSnapshot: async () => snapshot,
    getStatus: () => {
      statusCalls += 1;
      if (statusCalls === 1) return Promise.resolve({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', paused: false });
      return new Promise((resolve) => { resolveStatus = () => resolve({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', paused: false }); });
    },
  });
  await controller.connect(snapshot);
  const sending = controller.send('call');
  await new Promise((resolve) => setImmediate(resolve));
  const staleRead = controller.reconcile();
  await new Promise((resolve) => setImmediate(resolve));
  resolvePost();
  await sending;
  assert.equal(controller.state.phase, 'paused');
  resolveStatus();
  await staleRead;
  assert.equal(controller.state.phase, 'paused', 'the stale open-gate read is discarded');
  assert.equal(controller.state.disabled, true);
});
test('#235: an ACTION_REJECTED POST alone is terminal for that request', async () => {
  const f = fixture({ post: () => ({ ok: false, code: 'ACTION_REJECTED' }) });
  await f.controller.connect(f.snapshot);
  await f.controller.send('raise', 400);
  assert.equal(f.controller.state.requestId, null, 'released without any status evidence');
  assert.equal(f.controller.state.disabled, false);
  assert.deepEqual(f.controller.state.notice, { code: 'ACTION_REJECTED' });
});
test('#235: a late cancellation for an earlier request never releases the current one', async () => {
  // Q1's POST is still pending (not timed out) when a poll proves Q1 cancelled and the
  // player sends Q2; Q1's response then arrives and must not touch Q2.
  let resolveFirst;
  const posts = [];
  const values = new Map();
  const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: (k) => values.delete(k) };
  const snapshot = { gameEpoch: 'game-a', view: { legal, gameOver: false } };
  let status = { ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', paused: false };
  let serial = 0;
  const controller = createActionController({
    gameEpoch: 'game-a', storage, timeoutMs: 5_000,
    uuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    postAction: (body) => {
      posts.push(body.requestId);
      if (posts.length === 1) return new Promise((resolve) => { resolveFirst = () => resolve({ ok: false, code: 'ACTION_CANCELLED' }); });
      return new Promise(() => {});
    },
    getSnapshot: async () => snapshot,
    getStatus: async () => status,
  });
  await controller.connect(snapshot);
  const firstSend = controller.send('call');
  await new Promise((resolve) => setImmediate(resolve));
  status = { ...status, cancelled: [posts[0]] };
  await controller.reconcile();
  assert.equal(controller.state.requestId, null, 'the poll proves Q1 cancelled');
  void controller.send('fold');
  await new Promise((resolve) => setImmediate(resolve));
  const second = controller.state.requestId;
  assert.ok(second && second !== posts[0]);
  resolveFirst();
  await firstSend;
  assert.equal(controller.state.requestId, second, 'the late proof for the first request is ignored');
  assert.equal(values.size, 1, 'Q2 stays persisted');
});
test('#235: a storage failure while releasing never strands the controller in sending', async () => {
  const values = new Map();
  const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: () => { throw new Error('quota'); } };
  const controller = createActionController({
    gameEpoch: 'game-a', storage, timeoutMs: 50,
    postAction: async (body) => ({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: body.decisionId, requestId: body.requestId } }),
    getSnapshot: async () => ({ gameEpoch: 'game-a', view: { legal, gameOver: false } }),
    getStatus: async () => ({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived' }),
  });
  await controller.connect({ gameEpoch: 'game-a', view: { legal, gameOver: false } });
  await controller.send('call');
  assert.equal(controller.state.phase, 'paused');
  assert.equal(controller.state.requestId, null);
});
test('#235: an idle tab locks while paused instead of spending cancellation slots', async () => {
  const f = fixture();
  f.setStatus({ ok: true, decisionId: legal.decisionId, requestId: null, phase: 'unreceived', paused: true });
  await f.controller.connect(f.snapshot);
  assert.equal(f.controller.state.phase, 'paused');
  await f.controller.send('call');
  assert.equal(f.sent.length, 0);
  const { formatActionNotice } = await import('../server/public/action-controller.js');
  assert.match(formatActionNotice({ code: 'ACTION_CANCELLED' }), /취소/);
});
test('asynchronous rejected receipt exposes a bounded reason as an informational notice',async()=>{
  const f=fixture();await f.controller.connect(f.snapshot);await f.controller.send('call');
  f.setStatus({ok:true,decisionId:legal.decisionId,requestId:f.sent[0].requestId,phase:'rejected',reason:'ILLEGAL_ACTION'});
  await f.controller.reconcile();assert.equal(f.controller.state.phase,'rejected');assert.equal(f.controller.state.disabled,false);
  assert.deepEqual(f.controller.state.notice,{code:'ILLEGAL_ACTION'});
  f.controller.observe({legal:{...legal,decisionId:'d-2-preflop-1'}});assert.equal(f.controller.state.notice,null);
});
test('action notice formatter maps expected failures without displaying raw error text',async()=>{
  const {formatActionNotice}=await import('../server/public/action-controller.js');
  assert.equal(typeof formatActionNotice,'function');assert.match(formatActionNotice({code:'GAME_PAUSED'}),/일시정지/);
  assert.match(formatActionNotice({code:'ILLEGAL_ACTION'}),/가능한/);
  assert.doesNotMatch(formatActionNotice({code:'arbitrary private value'}),/arbitrary/);
});

 test('action notice codes never resolve inherited object properties', async () => {
  const {formatActionNotice}=await import('../server/public/action-controller.js');
  for(const code of ['toString','constructor','__proto__']) assert.equal(formatActionNotice({code}), '요청 결과를 확인하지 못했습니다. 연결 상태를 확인해 주세요.');
 });
