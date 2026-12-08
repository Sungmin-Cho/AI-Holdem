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
    getSnapshot: async () => snapshot,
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
// The sweep test after this one runs every ordering of the two paths' events and checks these
// columns by rule, including orderings no row names: the hint-clear's read and the POST both pending
// at the disconnect, the POST then answered (m47); the stream failing again while the POST or a read
// is pending, since it retries through the outage (m49); and every way the outage ends, among them
// the stream failing again while the retry is pending (m50) and a reconnect to the next decision (m51).
// Every mutation in the legend fails the sweep too, except m25 in unreceived (row u) and m35 (row
// 3c): the sweep makes neither that phase nor a TIMEOUT.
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
// #383 sweep. The rows above are named cases; this test runs every ordering of the events below and
// checks the same columns by rule, so an ordering no row names is still checked. The events are a
// superset of what paths 1 and 3 make in the browser, from the fold's POST to the end of the outage:
//   A:<answer>  the fold's POST is answered. Path 1: GAME_PAUSED (the loop is down; no relay holds
//               the fold). Path 3: 200 ok, a cut (TypeError), a 200 whose body is empty or cut
//               (SyntaxError), or 409 APP_UNAVAILABLE.
//   H           a hint-clear arrives and starts a read (app.js: hint-clear → reconcile, joining a read
//               already pending). Path 3 only, at most once (the relay emits it on accepting the fold,
//               before it answers the POST), and only before the first disconnect.
//   D           the event stream fails and the table disconnects (app.js onerror, onfatal). It can fail
//               again on each reconnect attempt of the outage (app-transport.js), so a second D may
//               follow once anything happened since the first, while the POST or a read is pending.
//   R<i>:<end>  read i settles: it fails, or (path 3, a read started before the first disconnect) it
//               answers with the fold's receipt, accepted or delivered. Path 1's reads only fail, and
//               so do path 3's reads started after a disconnect (no relay answers them).
// An ordering ends once the POST is answered, every read settled and the table disconnected. Checked
// after every event: the request is kept, and while the fold's send is unsettled (its POST, or the
// read its answer started or joined) no retry is offered and a press sends nothing. At the end: one
// POST carrying the fold's note, and the retry is offered exactly when no 200 ok and no receipt read
// before the first disconnect was seen. Then, from each end, every way the outage can end:
//   path 1, offered: reconnect then retry; retry while disconnected; retry, the stream failing again
//               while it is pending. The retry is accepted; it is the identical request.
//   path 3, offered: retry while disconnected, or with the stream failing again while it is pending
//               (the resumed loop applied the fold: STALE_DECISION closes the decision, which then
//               sends nothing); reconnect to the next decision (the request is released, input opens).
//   path 3, accepted: a press on the old view sends nothing; reconnect to the next decision.
test('#383 sweep: every ordering of path 1 and 3 events keeps the request, offers the retry exactly when no 200 ok or receipt was seen, and resends it unchanged',async(t)=>{
  const deferred=()=>{const d={};d.promise=new Promise((resolve,reject)=>{d.resolve=resolve;d.reject=reject;});return d;};
  // Microtasks only, as in the rows: no timer runs during an ordering, so the request timeout cannot fire.
  const flush=async()=>{for(let turn=0;turn<60;turn+=1)await Promise.resolve();};
  const unavailable=()=>Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'});
  const NOTE='folding to the 3-bet';
  const NEXT={revision:3,view:{legal:{...legal,decisionId:'d-2-preflop-1'},gameOver:false}};
  const unreceived=(decisionId)=>()=>({ok:true,decisionId,requestId:null,phase:'unreceived'});
  const ANSWER={paused:{ok:false,code:'GAME_PAUSED'},ok:{ok:true},cut:new TypeError('Failed to fetch'),
    empty:new SyntaxError('Unexpected end of JSON input'),unavailable:{ok:false,code:'APP_UNAVAILABLE'},stale:{ok:false,code:'STALE_DECISION'}};
  const answer=(post,name)=>ANSWER[name] instanceof Error?post.reject(ANSWER[name]):post.resolve(ANSWER[name]);
  const PATHS={1:{answers:['paused'],hint:false,receipts:[]},3:{answers:['ok','cut','empty','unavailable'],hint:true,receipts:['accepted','delivered']}};
  const pending=(w)=>!w.answered||w.reads.some((read)=>!read.done);
  const replay=async(path,events)=>{
    const w={path,events,posts:[],reads:[],answered:null,hint:false,disconnects:0,since:0,receipt:false,sendDone:false,errors:[]};
    w.post=()=>{const post=deferred();w.posts.push(post);return post.promise;};
    w.status=unreceived(legal.decisionId);
    const f=fixture({post:()=>w.post(),status:()=>w.status()});w.f=f;
    await f.controller.connect(f.snapshot);
    w.status=()=>{const read=deferred();w.reads.push({read,afterDisconnect:w.disconnects>0,done:false});return read.promise;};
    f.controller.send('fold',undefined,NOTE).then(()=>{w.sendDone=true;});
    await flush();
    w.request=f.sent[0];
    if(w.request?.note!==NOTE)w.errors.push('the fold does not carry its intent note');
    await probe(w,'the POST went out');
    for(const event of events){apply(w,event);await flush();await probe(w,event);}
    return w;
  };
  const apply=(w,event)=>{
    const [kind,end]=event.split(':');
    if(kind==='D'){w.disconnects+=1;w.since=0;w.f.controller.disconnect();return;}
    w.since+=1;
    if(kind==='A'){answer(w.posts[0],end);w.answered=end;}
    else if(kind==='H'){w.hint=true;void w.f.controller.reconcile();}
    else{
      const read=w.reads[Number(kind.slice(1))];read.done=true;
      if(end==='fail')read.read.reject(unavailable());
      else{read.read.resolve({ok:true,decisionId:legal.decisionId,requestId:w.request.requestId,phase:end});if(!w.disconnects)w.receipt=true;}
    }
  };
  const probe=async(w,at)=>{
    const {state}=w.f.controller;
    if(state.requestId!==w.request?.requestId)w.errors.push(`${at}: the request was released`);
    if(w.sendDone)return;
    if(state.canRetry)w.errors.push(`${at}: a retry is offered while the fold's send is unsettled`);
    await w.f.controller.retry();
    if(w.f.sent.length!==1)w.errors.push(`${at}: a press while the fold's send is unsettled sent a POST`);
  };
  const enabled=(w)=>{
    const {answers,hint,receipts}=PATHS[w.path];
    const next=[];
    if(!w.answered)for(const name of answers)next.push(`A:${name}`);
    if(hint&&!w.hint&&!w.disconnects)next.push('H');
    if(!w.disconnects||(w.disconnects===1&&w.since>0&&pending(w)))next.push('D');
    w.reads.forEach((read,i)=>{if(read.done)return;next.push(`R${i}:fail`);if(!read.afterDisconnect)for(const r of receipts)next.push(`R${i}:${r}`);});
    return next;
  };
  const ends=async(path)=>{
    const found=[];
    const explore=async(events)=>{
      const w=await replay(path,events);
      const next=enabled(w);
      if(!pending(w)&&w.disconnects)found.push(events);
      else if(!next.length)throw new Error(`stuck after ${events.join(' ')}`);
      for(const event of next)await explore([...events,event]);
    };
    await explore([]);
    return found;
  };
  const sameRequest=(w,at)=>{
    if(w.f.sent.length!==2)w.errors.push(`${at}: ${w.f.sent.length} POSTs, not the fold and one retry`);
    else if(JSON.stringify(w.f.sent[1])!==JSON.stringify(w.request))w.errors.push(`${at}: the retry is not the identical request`);
  };
  const OUTCOMES={
    'reconnect, then retry':async(w)=>{
      w.status=unreceived(legal.decisionId);await w.f.controller.connect(w.f.snapshot);
      if(!w.f.controller.state.canRetry)w.errors.push('no retry offered after reconnecting');
      w.post=()=>ANSWER.ok;await w.f.controller.retry();
    },
    'retry while disconnected':async(w)=>{w.post=()=>ANSWER[w.path===1?'ok':'stale'];await w.f.controller.retry();},
    'retry, the stream failing again while it is pending':async(w)=>{
      const post=deferred();w.post=()=>post.promise;const pressing=w.f.controller.retry();await flush();
      w.f.controller.disconnect();await flush();
      if(w.f.controller.state.canRetry)w.errors.push('a retry is offered while the retry is pending');
      answer(post,w.path===1?'ok':'stale');await pressing;
    },
    'reconnect to the next decision':async(w)=>{
      w.f.setSnapshot(NEXT);w.status=unreceived(NEXT.view.legal.decisionId);await w.f.controller.connect(NEXT);
    },
    'a press on the old view':async(w)=>{await w.f.controller.retry();await w.f.controller.send('fold');},
  };
  // Path 3's retry closes the decision: a fold pressed on it afterwards sends nothing.
  const RETRYING=new Set(['retry while disconnected','retry, the stream failing again while it is pending']);
  const pressOnClosed=async(w)=>{if(w.path===3&&RETRYING.has(w.outcome)){await w.f.controller.send('fold');await flush();}};
  const expect=(w,outcome)=>{
    const {state}=w.f.controller;const at=outcome;
    if(outcome==='reconnect to the next decision'){
      if(state.requestId!==null||state.decisionId!==NEXT.view.legal.decisionId||state.phase!=='idle'||w.f.sent.length!==1)
        w.errors.push(`${at}: ${JSON.stringify({requestId:state.requestId,decisionId:state.decisionId,phase:state.phase,posts:w.f.sent.length})}`);
    }else if(outcome==='a press on the old view'){
      if(w.f.sent.length!==1)w.errors.push(`${at}: an accepted request was sent again`);
    }else if(w.path===1){
      sameRequest(w,at);if(state.phase!=='accepted')w.errors.push(`${at}: the retry ends ${state.phase}, not accepted`);
    }else{
      sameRequest(w,at);
      if(state.phase!=='idle'||state.canRetry||state.notice?.code!=='STALE_DECISION')
        w.errors.push(`${at}: ${JSON.stringify({phase:state.phase,canRetry:state.canRetry,notice:state.notice})}, not the closed decision`);
    }
  };
  for(const path of [1,3])await t.test(`path ${path}`,async()=>{
    const failed=[];let checked=0;
    for(const events of await ends(path)){
      const base=await replay(path,events);
      const offered=base.answered!=='ok'&&!base.receipt;
      if(base.f.sent.length!==1)base.errors.push(`${base.f.sent.length} POSTs at the end`);
      if(base.f.controller.state.canRetry!==offered)base.errors.push(`retry ${offered?'not ':''}offered at the end`);
      const outcomes=offered?(path===1?['reconnect, then retry','retry while disconnected','retry, the stream failing again while it is pending']
        :['retry while disconnected','retry, the stream failing again while it is pending','reconnect to the next decision'])
        :['a press on the old view','reconnect to the next decision'];
      const errors=[...base.errors];
      for(const outcome of outcomes){
        const w=await replay(path,events);w.outcome=outcome;await OUTCOMES[outcome](w);await flush();await pressOnClosed(w);expect(w,outcome);
        errors.push(...w.errors.filter((error)=>!base.errors.includes(error)));
      }
      checked+=1;
      if(errors.length)failed.push(`${events.join(' ')} → ${[...new Set(errors)].join('; ')}`);
    }
    assert.deepEqual(failed.slice(0,3),[],`${failed.length} of ${checked} orderings fail`);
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
