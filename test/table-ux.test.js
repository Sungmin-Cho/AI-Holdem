import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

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
// The sweep test after this one (test/helpers/fold-resume-sweep.mjs) explores paths 1 and 3 against
// a model of the relay, through the outage and the resume, and checks these columns by rule in every
// state it reaches, including orderings no row names (its header gives the alphabet and bounds), and the
// drive's press of the retry during the outage. Every mutation in the legend fails it too.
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
// u   1    unreceived    — (a read saw no receipt: path 1 after   m25         —       m28 m29   2: m28           m31 m39 m41
//                        a 503 to the retry, then a reconnect
//                        attempt fails; the sweep reaches it)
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
//   m53 a 503 RELAY_UNAVAILABLE to the retry releases the request
//   m55 a GAME_PAUSED with no cancellation proof, answering a retry pressed after another refusal,
//       releases the request (the journey's drive can press the retry during the outage)
//   m56 a read's snapshot older than the table's view is applied when neither has a host decision
//   m57 a read refused as STALE_SNAPSHOT releases the request
//   m58 a closed-decision answer that arrives while a read is pending does not close the decision
//   m59 app.js's retry button is disabled while the notice is GAME_PAUSED (test/lobby-engine-fault.test.js)
//   m60 a snapshot with no host decision is applied with an action status of another decision
//   m61 app.js's retry button reads the action status instead of retrying (test/lobby-engine-fault.test.js)
//   m63 app.js renders no notice for STALE_DECISION (test/lobby-engine-fault.test.js)
//   m64 app.js's render skips observe() while the notice is STALE_DECISION (test/lobby-engine-fault.test.js)
//   m65 app.js's onopen marks the table disconnected while a retry is offered (test/lobby-engine-fault.test.js)
//   m66 app.js's applyMessage drops the stream's views (test/lobby-engine-fault.test.js)
//   m67 app.js's paint after render paints the action bar from no view (test/lobby-engine-fault.test.js)
//   m68 app.js's 2.5 s poll does not read again in 'unknown' (test/lobby-engine-fault.test.js; the sweep reads
//       that poll's phases from app.js)
//   m69 app.js's onopen returns before connecting while the notice is STALE_DECISION (test/lobby-engine-fault.test.js)
//   m70 app.js's onopen returns before connecting while the fold is accepted (test/lobby-engine-fault.test.js)
//   m71 app.js's onopen marks the table connected only on a host decision (test/lobby-engine-fault.test.js)
//   m73 app.js's onopen does not rethrow a failed read once the controller exists (test/lobby-engine-fault.test.js)
//   m74 app-transport.js treats RELAY_UNAVAILABLE as terminal and stops trying (test/lobby-engine-fault.test.js)
//   m75 app-transport.js treats SESSION_UNAVAILABLE as terminal and stops trying (test/lobby-engine-fault.test.js)
//   m76 app.js's 2.5 s poll reads while the table is disconnected (test/lobby-engine-fault.test.js; the sweep
//       also fails, because it no longer finds the poll it models)
//   m77 app.js's onopen returns after its snapshot read while the controller is sending
//       (test/lobby-engine-fault.test.js)
//   m78 app.js's onopen returns after its snapshot read while the controller is in one phase, for each
//       phase #383's paths reach then: unknown, idle, sending, reconciling, unreceived, accepted
//       (test/lobby-engine-fault.test.js; paused, rejected, delivered and consumed survive, as no #383 path
//       reaches them at a reconnect)
//   m79 app.js's onmessage drops a frame whose hint is null after the first opening
//       (test/lobby-engine-fault.test.js)
//   m80 app.js's hint-clear handler marks the table disconnected after the first opening
//       (test/lobby-engine-fault.test.js)
//   m81 app.js's onmessage drops a frame of a later hand after the first opening
//       (test/lobby-engine-fault.test.js)
//   m82 app.js's onmessage drops a frame that carries events after the first opening
//       (test/lobby-engine-fault.test.js)
//   m83 app.js's onopen returns after connect() when the controller is 'paused'
//       (test/lobby-engine-fault.test.js)
//   m84 app.js's getStatus marks the table disconnected on an 'accepted' receipt
//       (test/lobby-engine-fault.test.js)
//   m85 app.js's postAction reads a GAME_PAUSED body without `ok` as DECISION_CLOSED
//       (test/lobby-engine-fault.test.js)
//   m86 app.js's getStatus marks the table disconnected and not booted on `paused: null`
//       (test/lobby-engine-fault.test.js)
//   m87 app.js's onmessage drops a frame whose decision carries a saved state version after the first
//       opening (test/lobby-engine-fault.test.js)
//   m88 app.js's onmessage drops a later hand's frames in a game with the strong deal after the first
//       opening (test/lobby-engine-fault.test.js)
//   m89 app.js's onmessage clears booted when a reconnected table, its controller 'accepted', receives a
//       view with no host decision (test/lobby-engine-fault.test.js)
//   m90 app.js's onopen returns before connecting when the snapshot holds a decision and the
//       controller is 'reconciling' (test/lobby-engine-fault.test.js)
//   m91 reconcile's catch goes idle on a resume read's 503 RELAY_UNAVAILABLE while the request is for
//       another decision than the one in view (the sweep)
//   m92 reconcile goes idle on a status with `paused: false` and a snapshot older than the view while
//       the request is for another decision than the one in view (the sweep)
//   m93 reconcile releases the request when its status read meets 503 RELAY_UNAVAILABLE (the sweep)
//   m94 a send refused with 503 RELAY_UNAVAILABLE releases the request when the notice is the empty
//       body's 'Unexpected end of JSON input' (the sweep)
//   m95 reconcile releases the request on an unreceived status whose gate flag is `paused: null` (the sweep)
//   m96 reconcile's catch releases the request on a read cut by the relay's shutdown, 409 APP_UNAVAILABLE
//       (the sweep)
//   m97 reconcile's catch releases the request on a SyntaxError (a 200 read whose body the app withheld)
//       (the sweep)
//   m98 reconcile's catch releases the request on a TypeError (a 200 read whose connection the app ended)
//       (the sweep)
//   m99 reconcile's catch releases the request on a 503 RELAY_UNAVAILABLE while a POST is pending and
//       before the stream has dropped (the loop's stop refusing a hint-clear's read before forwarding
//       it) (the sweep)
//   m100 app.js's hint-clear handler drops the stream's boot and marks the table disconnected on an
//       epoch shaped like the relay's, a SHA-256 hex (test/lobby-engine-fault.test.js)
//   m101 reconcile releases a request for a decision the snapshot no longer holds only on a status whose
//       gate flag is not `paused: null` (test/lobby-engine-fault.test.js)
//   m102 app.js's onopen returns, after a reconnect's snapshot read, on a view that is an object of the
//       table's realm (test/lobby-engine-fault.test.js)
//   m103 app.js's stream handler drops, after a reconnect, a frame whose event is an object of the table's
//       realm (test/lobby-engine-fault.test.js)
//   m104 reconcile's catch releases the request on a read that outlasted the controller's deadline,
//       TIMEOUT (the sweep)
//   m105 send's catch releases the request on a retry that outlasted the controller's deadline, TIMEOUT,
//       after a GAME_PAUSED (the sweep)
//   m106 app.js's notice painter hides a STALE_DECISION notice that is an object of the table's realm
//       (test/lobby-engine-fault.test.js)
//   m107 app-transport.js assigns the stream's cursor to a misspelled, undeclared name, which only a
//       module's strict mode refuses (test/lobby-engine-fault.test.js)
//   m108 send's catch releases the request and goes idle when a retry after a GAME_PAUSED times out and
//       the read that follows finds the relay's receipt for it (the sweep)
//   m109 a receipt read accepted with the gate closed releases the request and goes idle (the sweep;
//       test/lobby-engine-fault.test.js path 3 'reconnect before the fold drained')
//   m110 app.js's postAction takes an error answer's HTTP reason phrase over its JSON code, so the
//       retry's STALE_DECISION shows no closed-decision notice (test/lobby-engine-fault.test.js path 3)
//   m111 app.js's postAction sends a fold as a call (test/lobby-engine-fault.test.js, the first POST of
//       paths 1 and 3)
//   m112 action-controller.js gives STALE_DECISION the GAME_PAUSED notice's words (test/lobby-engine-fault.test.js
//       path 3 and the journey's closed-decision notices)
//   m113 app.js marks the feedback row routine while a GAME_PAUSED retry is offered, so a phone clips
//       the retry (test/lobby-engine-fault.test.js path 1)
//   m114 app.js keeps the retry button shown once the next decision is open (test/lobby-engine-fault.test.js
//       paths 1 and 3, app orders)
//   m115 app.js's setConn(true) hides the notice; m116 it marks the feedback row routine (a phone clips
//       the retry) (test/lobby-engine-fault.test.js, the table checked against what the controller
//       painted at each of the poll's evaluations)
//   m117 app.js hides the retry's feedback row while it offers the retry; m118 makes the retry inert; m119
//       empties its label (test/lobby-engine-fault.test.js, the retry as the player sees it: the nodes it
//       sits in, what hides them, and its label)
//   m120 app.js sends the retry as a PUT; m121 app-transport.js sends no game epoch (test/lobby-engine-fault.test.js,
//       the requests through app-transport.js's own appFetch and the app server's gate)
//   m122 app.js puts the offered retry off screen (sr-only); m123 hides its row by attribute; m124 by its
//       style's text (test/lobby-engine-fault.test.js, the retry as the player sees it)
//   m125 app.js sends the retry only from the cache, which fetch refuses (test/lobby-engine-fault.test.js,
//       each request built as fetch builds it)
//   m126 app.js hides the action bar by its style after a reconnect; m127 the fold button's visibility;
//       m128 the bar off screen (sr-only) (test/lobby-engine-fault.test.js, the dock as the player sees it)
//   m129 app.js hides the action bar on a later publication of the open decision; m130 shows the notice
//       row there (test/lobby-engine-fault.test.js, the table checked each time app.js runs to quiescence)
//   m131 app.js sends a call for a fold whose intent note is empty; m132 for one whose note is typed;
//       m133 the fold button's handler sends a call (test/lobby-engine-fault.test.js, the fold pressed as
//       the journey presses it, through app.js's handler and the note's field)
//   m134 app.js's fold handler does nothing after a reconnect (on a strong deal bias); m135 after any
//       reconnect (test/lobby-engine-fault.test.js, the player folding on the recovered next decision)
//   m136 app.js's 2.5 s poll folds the open decision by itself after a reconnect; m137 checks it
//       (test/lobby-engine-fault.test.js, no action without a press, and the poll run on the open decision)
//   m138 app.js's fold arms itself again on every press when a check is free, so it never folds; m139 it
//       arms itself on any decision (test/lobby-engine-fault.test.js, a free-check fold decision per path)
//   m140 app.js's fold re-arms itself on every press of a free-check decision after a reconnect
//       (test/lobby-engine-fault.test.js, a free check on the recovered next decision per path)
//   m141 app.js's onopen drops a reconnect's snapshot that brings a new free-check decision
//       (test/lobby-engine-fault.test.js, every named order of paths 1 and 3 on each free-check view set)
//   m142 app.js's fold arms itself in a later microtask, so the drive's two clicks in one evaluation cancel
//       out (test/lobby-engine-fault.test.js, pressFold dispatching both clicks synchronously)
//   m143 app.js's armed fold disables itself, so the drive's second click is not dispatched; m144 hides it
//       (test/lobby-engine-fault.test.js, a click on a disabled button doing nothing, as HTMLElement.click())
//   m145 app.js marks the table disconnected when an old retry's STALE_DECISION arrives on a new free-check
//       decision; m146 on a decision with a call to face (test/lobby-engine-fault.test.js, app orders per view set)
//   m147 app.js keeps the old view on a reconnect's snapshot of a new decision; m148 across hands
//       (test/lobby-engine-fault.test.js, an open dock painted for the controller's decision at every settle)
//   m149 app.js keeps the old hand's view with the new decision's legal actions on a reconnect; m150 keeps the
//       old hand number (test/lobby-engine-fault.test.js, an open dock painted from the decision's whole view)
//   m151 app.js labels the recovered fold button as a check or a call; m152 labels the armed fold as a check
//       (test/lobby-engine-fault.test.js, an open dock's fold labelled as the action it takes)
//   m153 app.js stops applying the relay's frames once the recovered decision is idle; m154 once its fold is
//       pending (test/lobby-engine-fault.test.js, stillOpen's later publications reaching the table)
//   m155 app.js disables check, call, raise and all-in on the recovered hand; m156 hides call after a reconnect
//       (test/lobby-engine-fault.test.js, an open dock offering the decision's legal actions)
//   m157 app.js offers only the all-in on the recovered hand, its raise range hidden; m158 after any reconnect
//       (test/lobby-engine-fault.test.js, the raise and the short all-in each checked against the legal range)
//   m159 app.js leaves call enabled while a request is held after a reconnect; m160 the same for check
//       (test/lobby-engine-fault.test.js, a dock that is down or blocked offering no action)
//   m161 app.js's poll marks the recovered table disconnected once its decision is idle; m162 once it holds none
//       (test/lobby-engine-fault.test.js, stillOpen's connection mark through each step and poll)
//   m163 app.js marks the reconnected table disconnected while the held retry of a paused fold is pending
//       (test/lobby-engine-fault.test.js, a table connected on a stream staying so while that stream is attached)
//   m165 app.js hides the dock after a reconnect while a request is pending; m166 while a refused one awaits retry
//       (test/lobby-engine-fault.test.js, the dock up exactly while the table holds the host's decision)
//   m167 app.js disables check once fold arms itself on the recovered hand; m168 hides check whenever fold arms
//       (test/lobby-engine-fault.test.js, the legal actions checked between the armed fold's two clicks)
//   m169 app.js keeps the recovered dock's input open while the next decision's fold is accepted
//       (test/lobby-engine-fault.test.js, an up dock taking input exactly when the controller's painted state allows it)
//   m171 action-controller.js leaves the dock open once the recovered hand's fold is accepted
//       (test/lobby-engine-fault.test.js, the dock locked while the relay has accepted an action for the shown decision)
//   m173 action-controller.js leaves the dock open while the recovered hand's fold is on its way to the relay
//       (test/lobby-engine-fault.test.js, stillOpen holding that fold, and the dock locked while an action is on its way)
//   m175 action-controller.js offers the retry of the recovered hand's fold once the relay has accepted it
//       (test/lobby-engine-fault.test.js, no retry while an action for the shown decision is on its way or accepted)
//   m177 action-controller.js lets a fold with a note through on the decision the relay has closed
//       (test/lobby-engine-fault.test.js, path 3 pressing fold through app.js's handler on every stale view)
//   m179 action-controller.js lets a fold with a typed note through on the closed decision; m180 the same, spelled apart
//       (test/lobby-engine-fault.test.js, those presses made with the note field empty and with a note typed)
//   m181 app.js takes the recovered free-check decision as already confirmed, so its first fold click sends
//       (test/lobby-engine-fault.test.js, app.js's own adoptDecision run in the VM)
//   m183 action-controller.js drops the GAME_PAUSED notice once a status read says the game is no longer paused;
//   m184 the same, inside the unreceived branch
//       (test/lobby-engine-fault.test.js, the paused refusal's notice and retry kept while its decision is shown)
//   m185 action-controller.js shows no notice when the network loses an action's answer; m186 drops it after the read
//       (test/lobby-engine-fault.test.js, the lost answer's notice kept while its decision is shown)
//   m187 action-controller.js shows no notice for a 503 RELAY_UNAVAILABLE answer to an action; m188 none but for two codes
//       (test/lobby-engine-fault.test.js, any refusal's notice kept while its decision is shown)
//   m190 app.js's 2.5 s interval hides the STALE_DECISION notice; m191 hides any notice while the controller is idle
//       (test/lobby-engine-fault.test.js, path 3 running that interval on the stale view)
//   m195 app.js's interval hides the GAME_PAUSED notice after its reconciliation starts; m196 the lost answer's;
//   m197 the 503's (test/lobby-engine-fault.test.js, the interval run on the connected table that shows the refused
//       decision, its first read held). m192–m194, the same hides before the reconciliation starts, are shown again
//       within the interval's own task, by the reconciliation's paint
//   m198 action-controller.js offers the paused refusal's retry while its reconciliation is on its way; m199 any retry
//       (test/lobby-engine-fault.test.js, no retry while a read of the table's is on its way)
//   m200 app.js marks the table connected as soon as the stream reopens; m201 once the opening snapshot is read
//       (test/lobby-engine-fault.test.js, the mark put on only on an attached stream, the table's reads answered)
//   m202 app.js marks the reopened table connected before its opening read when the controller is idle
//       (test/lobby-engine-fault.test.js, the mark put on only once a snapshot read started on that stream is answered)
//   m204 app.js marks the reopened table connected before connect() reconciles when the controller is idle; m207 the
//       first opening's the same way (test/lobby-engine-fault.test.js, every opening let through one read at a time,
//       the mark off while any is on its way)
//   m208 app.js's interval takes the connection mark off while an accepted action waits (test/lobby-engine-fault.test.js,
//       the interval fired once after every accepted action on a connected table); m211 the mark put on before
//       connect() on every reopening (the back-off's own attempts open one read at a time as well)
//   m212 app.js's interval takes the connection mark off while an action is on its way; m213-m215, m217-m219 the
//       same in each other phase the VM reaches (test/lobby-engine-fault.test.js, the interval fired on a connected
//       table at every settle with a request on its way, after an acceptance, and after a paused status read)
//   m220 app.js takes the connection mark off when an earlier retry's STALE_DECISION arrives while the next fold is
//       on its way (test/lobby-engine-fault.test.js, a still-held earlier answer let through while that fold is held)
//   m222 the same once the next fold is accepted (the sweep's orders let a still-held answer through while the next
//       fold is on its way, once it is accepted, or once the view after it is applied)
//   m226 the same while the next decision is reconciling (the sweep's orders let a held answer through the first time
//       the connected table's controller is in a phase, spread over the phases, while it holds another decision)
//   m229 the same while the connected table reconciles the view with no host decision (path 3's named cases whose
//       retry is answered late); m233 the controller shows a GAME_PAUSED notice on an accepted action in hand 2
//       (test/lobby-engine-fault.test.js, no notice while the shown decision's action is accepted)
//   m234 the controller shows a late STALE_DECISION's notice on the view with no host decision (test/lobby-engine-fault
//       .test.js, no notice while the table shows a decision it sent no action for, or none)
//   m237 the same on the recovered decision while its own first fold is on its way (a notice only on a decision whose
//       own last answered action the network refused or lost the answer to)
//   m240 app.js sends a call for the retry when the note field changed since the fold; m241 the retry takes the edited
//       note (test/lobby-engine-fault.test.js, the player edits the note after each reopening, where a case asks)
//   m242 app.js's retry listener retries only while the note's field holds text (test/lobby-engine-fault.test.js, each
//       named order also runs with the field left empty)
//   m244 app.js marks the table connected when a late STALE_DECISION reaches it reconciling inside a reopening
//       (test/lobby-engine-fault.test.js, a held answer let through at a reopening read by the controller's phase there)
//   m246 app.js sends a call for the retry once the player cleared a typed note (each named order also runs with a
//       typed note cleared after the reopening)
//   m249 app.js withdraws the refused fold's retry while a reopening's snapshot read is on its way (test/lobby-engine
//       -fault.test.js, path 1's poll presses the retry during that read)
//   m251 app.js sends a call for the recovered decision's fold when it carries a note (the recovered fold also runs
//       with a note typed for it)
//   m253 app.js hides the retry once a reopening's snapshot is parsed, while its hint-status read is on its way
//       (test/lobby-engine-fault.test.js, paths 1 and 3 poll during each of an opening's own reads)
//   m255 app.js closes the transport when its stream ends with the controller reconciling; m256 it leaves that
//       reconciliation standing (test/lobby-engine-fault.test.js, path 3's stream dropped while the fold's
//       reconciliation and the fold are on their way, that reconciliation's reads failing or answered)
//   m257 app.js closes the transport when its stream ends with the fold read delivered (path 3's fold read delivered
//       by its 'hint-clear' reconciliation before the stream dropped)
//   m259 app.js closes the transport when its stream ends with the refusal's notice shown (path 1's refusal reaching
//       the table before the stream dropped, after its reconciliation or while that reconciliation's read is on its way)
//   m260 app-transport.js gives up once the outage refuses a second attempt; m261, a sixth (test/lobby-engine-fault.test.js,
//       every named order of paths 1 and 3 with the outage refusing two attempts and twenty)
//   m262–m265 app.js closes the transport when its stream ends at a point among path 3's fold events that no case ended it at
//       before: the fold's reconciliation failed, the fold on its way (m262); the lost fold's reconciliation on its way (m263);
//       the fold read delivered after its answer was lost (m264); the fold read accepted (m265) (lostFold's LOSS_SCHEDULES)
//   m266 app.js disables fold on a later hand's decision that faces a raise; m267, on any decision that does; m268 it
//       disables call there (test/lobby-engine-fault.test.js, RAISED_VIEWS and RAISED_NEXT_VIEWS in every named order
//       of paths 1 and 3 and in the order sweep; now RAISE_SETS)
//   m269 app.js disables fold, after the table's first opening, on a decision that cannot be raised; m270 on any; m271 on one
//       raised only all-in (test/lobby-engine-fault.test.js, RAISE_SETS: the least raise, a raise answered all-in only, and
//       an all-in covering the host, each on the fold's decision and on the recovered next decision)
//   m272 app.js disables fold for the big blind facing a raise (test/lobby-engine-fault.test.js, SHAPE_SETS: the button on
//       each seat, and calls or each shape of raise before the host; SHAPES_MET holds each position against each thing it
//       can face, on the fold's decision and the recovered next decision, in every named order of paths 1 and 3)
//   m275 app.js disables fold, after the table's first opening, on a decision past hand 2; m276 on any (SHAPE_SETS' walk sets:
//       hand 2 won by the host's big blind without a decision, the recovered next decision the host's first in hand 3)
//   m277 app.js clears the intent note on a new decision only before the table's first reopening; m278 never (test/lobby-
//       engine-fault.test.js stillOpen: the recovered fold with its note field left as the table holds it, empty, and
//       NOTE_EDITS' typed note left in its field to the next decision)
//   m279 app.js disables fold, after the table's first reopening, on a hand-3 decision outside the blinds; m280 on any
//       decision past hand 1 before it (SHAPE_SETS' opening walk: hand 1 won by the host's big blind without a decision,
//       the fold's decision in hand 2 and the recovered one in hand 3)
//   m282 app.js disables fold, after the table's first reopening, where two seats have bet more than the big blind (a raise
//       and a flat call); m284 where two seats' raises differ (a 3-bet) (test/lobby-engine-fault.test.js POLICY_SETS: the
//       lobby's policy v3 personas, a run for each decision shape a sweep of 1000 seeds found, POLICY_SHAPES)
//   m285 app.js's onretry labels the disconnected mark 연결됨; m286 drops the attempt from its words; m287 shows the attempt
//       one below the transport's; m288 swaps setConn's default words (test/lobby-engine-fault.test.js appTable settle: the
//       mark's words agree with its class, the attempt from the 1st since connected; outageAttempt and refusedAttempt: one
//       more for each refused attempt)
//   m289 app.js's setConn leaves the mark's `off` class as it was; m290 inverts it; m291 always adds it
//       (test/lobby-engine-fault.test.js appTable settle: the mark is `off` exactly while it is not `on`)
// Not pinned here, because no #383 path produces them: a disconnect in paused, rejected or consumed;
// a terminal answer at the disconnect (ACTION_CANCELLED, ACTION_REJECTED, GAME_PAUSED with its
// cancellation proof, DECISION_CLOSED); another tab's receipts; a storage failure; actions other
// than fold; a POST that times out before the disconnect (the relay answers the POST in the same
// synchronous section that hands the fold to the loop, and once the relay is gone the app fails the
// POST at once, so no #383 path leaves it unanswered for the controller's timeout; 3c pins TIMEOUT
// after the disconnect as the catch branch's third input). They belong to a contract test of the
// controller's whole disconnect state machine: test/action-controller-disconnect.test.js (#396).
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
  // A hint-clear's read (app.js: hint-clear → reconcile) starts while the POST is pending. The POST is
  // cut after the disconnect; the read it then starts (#396: not the stale hint-clear read) reaches
  // no relay, as every read started after the relay closed, and fails.
  const hintClearRead=(answers=false)=>async(f,io)=>{const post=deferred();const read=deferred();io.post=()=>post.promise;const sent=f.controller.send('fold',undefined,NOTE);
    await until('the POST went out',()=>f.sent.length===1);
    f.setStatus(read.promise);const reading=f.controller.reconcile();
    // Let that read reach its status request (the relay's), before any later read is answered.
    for(let turns=0;turns<20;turns+=1)await Promise.resolve();
    return {settle:async()=>{f.setStatus(unavailable());post.reject(cut());endRead(read,f,answers);await sent;await reading;}};};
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
// #383 sweep: test/helpers/fold-resume-sweep.mjs explores paths 1 and 3 from the fold to the next
// decision, through the outage and the resume, against a model of the relay; its header is the spec
// (the alphabet, the bounds, the dedup rule and the checks). Each path runs in its own worker thread.
test('#383 sweep: every reachable state of paths 1 and 3, through the outage and the resume, keeps or ends the request as the relay allows, never resends an accepted one, and opens the next decision',async(t)=>{
  const sweep=(path)=>new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./helpers/fold-resume-sweep.mjs',import.meta.url),{workerData:{foldResumeSweep:true,path}});
    worker.once('message',(result)=>{resolve(result);void worker.terminate();});
    worker.once('error',reject);
    worker.once('exit',(code)=>reject(new Error(`the path ${path} sweep exited with ${code} before it answered`)));
  });
  const results=await Promise.all([1,3].map(sweep));
  for(const [i,path] of [1,3].entries())await t.test(`path ${path}`,()=>{
    const {states,transitions,replays,ms,ends,failures,failed}=results[i];
    t.diagnostic(`path ${path}: ${states} states, ${transitions} transitions (${replays} replayed from the start, ${ms} ms), ${ends} reach the next decision`);
    assert.deepEqual(failed,[],`${failures} failures in ${transitions} transitions`);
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
