import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createGame,startHand,applyAction,legalFor} from '../engine/hand.js';
import {newDeck} from '../engine/cards.js';
import {viewFor,spectatorView} from '../engine/views.js';
import {saveState,writeJsonAtomic} from '../engine/state.js';
import {startServer,loadUiState,publicSnapshot} from '../server/server.js';
import {viewerRole,SPECTATOR_ID} from '../shared/viewer-access.js';
import {startAppServer} from '../tools/app-server.js';
import {createRoomManager} from '../tools/room-manager.js';
import {createOwnedTempDir,registerOwnedServer} from './helpers/owned-fixtures.mjs';

const TOKEN='spectator-relay-token';
// Multiplayer seats are shuffled by default; tests pin the host-first ring unless they ask for another.
function game(seatOrder=['user','h1','p1'],extra={}) {
  const state=createGame({aiCount:1,participants:[{playerId:'h1',name:'Guest',participantId:'guest'}],hostName:'Host',names:['AI'],seatOrder,...extra});
  state.sessionToken=TOKEN;state.button=2;
  return startHand(state,{deck:newDeck()}).state;
}

async function fixture(t,{fault,seatOrder,spectatorCards}={}) {
  const dir=createOwnedTempDir('spectator-relay');
  const state=game(seatOrder,spectatorCards===undefined?{}:{spectatorCards});saveState(dir,state);
  writeJsonAtomic(path.join(dir,'players.json'),state.seats.map((s,i)=>({...s,seat:i,...(s.playerId==='h1'?{participantId:'guest'}:{})})));
  const relay=await startServer({gameDir:dir,port:0,token:TOKEN,publishCheckpoint:stage=>fault?.(stage)});
  registerOwnedServer(relay.server,'spectator-relay');t.after(()=>relay.close());
  const request=async(endpoint,{seat='user',body,headers={}}={})=>{
    const response=await fetch(`http://127.0.0.1:${relay.port}/api/${endpoint}?token=${TOKEN}`,{
      method:body?'POST':'GET',headers:{'x-seat':seat,'content-type':'application/json',...headers},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,body:await response.json()};
  };
  // The relay initializes hint evidence with asynchronous file reads. This
  // in-process fixture must let that reader close before its synchronous engine
  // writes: Windows otherwise holds state.json open while renameSync retries
  // block the same event loop needed to finish the reader. A host snapshot waits
  // for initialization (no timer guess or weakening of atomic state writes).
  assert.equal((await request('snapshot')).status,200);
  // The response as the wire carries it: leak checks read these bytes, not a parsed copy.
  const raw=async(endpoint,{seat='user',headers={}}={})=>{
    const response=await fetch(`http://127.0.0.1:${relay.port}/api/${endpoint}?token=${TOKEN}`,{headers:{'x-seat':seat,...headers}});
    return {status:response.status,text:await response.text()};
  };
  // The first snapshot frame of a stream opened now, as raw text.
  const frame=async(seat,after)=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),process.platform==='win32'?30000:5000);
    try {
      const response=await fetch(`http://127.0.0.1:${relay.port}/api/events?token=${TOKEN}${after===undefined?'':`&after=${after}`}`,{headers:{'x-seat':seat},signal:controller.signal});
      assert.equal(response.status,200);
      const reader=response.body.getReader();let text='';
      // A whole frame: it ends at the blank line, so a frame sent in pieces is read to its end.
      while(!/"snapshot"[\s\S]*\n\n/.test(text)){const chunk=await reader.read();assert.equal(chunk.done,false,'the stream ended before a whole frame');text+=new TextDecoder().decode(chunk.value);}
      return text;
    } finally {clearTimeout(timer);controller.abort();}
  };
  let publishId=0;
  const publish=async(engine=state,events=[],extra={})=>{
    saveState(dir,engine);
    const views=Object.fromEntries(['user','h1'].map(id=>[id,viewFor(engine,id)]));
    return request('publish',{body:{token:TOKEN,publishId:++publishId,viewFor:'user',view:views.user,views,events,...extra}});
  };
  return {dir,state,relay,request,raw,frame,publish};
}

test('in-process fixture drains asynchronous startup readers before atomic engine writes',async t=>{
  const opened=new Set();
  let observedOpen;
  const startupRead=new Promise(resolve=>{observedOpen=resolve;});
  const realOpen=fs.promises.open.bind(fs.promises);
  const realRename=fs.renameSync.bind(fs);
  t.mock.method(fs.promises,'open',async(file,...args)=>{
    const handle=await realOpen(file,...args);
    if(path.basename(String(file))==='state.json') {
      const key=path.resolve(String(file));opened.add(key);observedOpen();
      const close=handle.close.bind(handle);
      handle.close=async()=>{await delay(100);try{return await close();}finally{opened.delete(key);}};
    }
    return handle;
  });
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(opened.has(path.resolve(to)))throw Object.assign(Error('Windows reader sharing violation'),{code:'EPERM'});
    return realRename(from,to);
  });
  const f=await fixture(t);
  await startupRead;
  assert.equal(opened.size,0,'fixture readiness includes closing the hint startup reader');
  assert.equal((await f.publish()).status,200);
  assert.equal((await f.publish()).status,200);
});

test('spectator projection includes folded holes, never private state or future cards',()=>{
  const state=game();state.hand.folded.push('h1');
  const view=spectatorView(state);
  assert.deepEqual(view.holeCardsByPlayerId,state.hand.holes);
  assert.deepEqual(view.myCards,[]);assert.equal(view.viewer,null);
  for(const key of ['legal','deck','seed','sessionToken','hint','coach'])assert.equal(key in view,false,key);
  assert.deepEqual(view.board,[]);
  const next=structuredClone(state);delete next.hand.holes.h1;delete next.hand.startStacks.h1;next.seats[1].out=true;
  assert.equal('h1' in spectatorView(next).holeCardsByPlayerId,false);
});

test('only settled tournament elimination changes viewer role; game over wins',()=>{
  const state=game();state.seats[0].stack=0;
  assert.equal(viewerRole(viewFor(state,'user'),'user'),'player');
  state.seats[0].out=true;
  assert.equal(viewerRole(viewFor(state,'user'),'user'),'spectator');
  state.config.mode='cash-training';
  assert.equal(viewerRole(viewFor(state,'user'),'user'),'player');
  state.gameOver=true;
  assert.equal(viewerRole(viewFor(state,'user'),SPECTATOR_ID),'finished');
});

async function assertFullCardsOnlyReachObserver(t,f) {
  assert.equal((await f.publish()).status,200);
  const observer=await f.request('snapshot',{seat:SPECTATOR_ID});
  assert.equal(observer.status,200);assert.deepEqual(observer.body.view.holeCardsByPlayerId,f.state.hand.holes);
  for(const seat of ['user','h1']) {
    const snap=await f.request('snapshot',{seat});
    assert.equal('holeCardsByPlayerId' in snap.body.view,false);
    assert.deepEqual(snap.body.view.myCards,f.state.hand.holes[seat]);
  }
  assert.equal((await f.request('action-status',{seat:SPECTATOR_ID})).status,403);
  assert.equal((await f.request('action',{seat:SPECTATOR_ID,body:{token:TOKEN,action:'fold',decisionId:'d-1-preflop-0'}})).status,403);
  const controller=new AbortController();t.after(()=>controller.abort());
  const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}&after=999999`,{headers:{'x-seat':SPECTATOR_ID},signal:controller.signal});
  const reader=response.body.getReader();let text='';
  while(!text.includes('holeCardsByPlayerId'))text+=new TextDecoder().decode((await reader.read()).value);
  assert.ok(text.includes('snapshot'));controller.abort();
  const raw=JSON.parse(fs.readFileSync(path.join(f.dir,'ui-snapshot.json'),'utf8'));
  assert.ok(raw.projectionAnchor);
  for(const card of f.state.hand.holes.h1)assert.equal(JSON.stringify(raw).includes(JSON.stringify(card)),false);
  assert.equal(JSON.stringify(raw).includes('holeCardsByPlayerId'),false);
}

test('full cards only reach observer snapshot/SSE and do not persist in host history',async t=>{
  await assertFullCardsOnlyReachObserver(t,await fixture(t));
});

// Random seating can put the host last, an AI between the humans, or the ring in the other direction.
for(const seatOrder of [['p1','user','h1'],['h1','p1','user'],['user','p1','h1'],['p1','h1','user']]) {
  test(`full cards only reach the observer in seat order ${seatOrder.join(',')}`,async t=>{
    await assertFullCardsOnlyReachObserver(t,await fixture(t,{seatOrder}));
  });
}

test('exact durable anchor restores spectators; ahead engine and legacy snapshots fail closed',async t=>{
  const f=await fixture(t);await f.publish();
  const restored=loadUiState(f.dir,TOKEN);
  assert.deepEqual(publicSnapshot(restored,null,SPECTATOR_ID).view.holeCardsByPlayerId,f.state.hand.holes);
  const next=applyAction(f.state,legalFor(f.state).toAct,'fold').state;saveState(f.dir,next);
  assert.equal(publicSnapshot(loadUiState(f.dir,TOKEN),null,SPECTATOR_ID).code,'VIEW_NOT_READY');
  const file=path.join(f.dir,'ui-snapshot.json');const raw=JSON.parse(fs.readFileSync(file,'utf8'));
  delete raw.projectionAnchor;fs.writeFileSync(file,JSON.stringify(raw));saveState(f.dir,f.state);
  assert.equal(publicSnapshot(loadUiState(f.dir,TOKEN),null,SPECTATOR_ID).code,'VIEW_NOT_READY');
});

test('failed publication never exposes a candidate observer snapshot or replay frame',async t=>{
  let fail=false;const f=await fixture(t,{fault:stage=>{if(fail&&stage==='before-ui-commit')throw Error('fault');}});
  await f.publish();fail=true;
  const next=applyAction(f.state,legalFor(f.state).toAct,'fold').state;
  assert.equal((await f.publish(next)).status,500);
  assert.equal((await f.request('snapshot',{seat:SPECTATOR_ID})).status,503);
  const player=await f.request('snapshot');assert.equal(player.status,200);
  assert.equal(player.body.view.seats.some(s=>s.folded),false);
  const raw=JSON.parse(fs.readFileSync(path.join(f.dir,'ui-snapshot.json'),'utf8'));
  assert.equal(raw.projectionAnchor.stateVersion,f.state.stateVersion);
});

test('eliminated host loop identity probe survives a failed commit and permits retry',async t=>{
  let fail=false;const f=await fixture(t,{fault:stage=>{if(fail&&stage==='before-ui-commit')throw Error('fault');}});
  f.state.seats[0].out=true;await f.publish();fail=true;
  assert.equal((await f.publish()).status,500);
  assert.equal((await f.request('snapshot')).status,503);
  const probe=await f.request('snapshot',{headers:{'x-loop-probe':'1'}});
  assert.equal(probe.status,200);assert.ok(Array.isArray(probe.body.coach));
  assert.equal(probe.body.view.holeCardsByPlayerId,undefined);
  fail=false;assert.equal((await f.publish()).status,200);
  assert.equal((await f.request('snapshot')).body.viewerRole,'spectator');
});

for(const viewless of [false,true]) {
  test(`recovery clears rejected projection before ${viewless?'viewless':'invalid'} retry`,async t=>{
    let fail=false;
    const f=await fixture(t,{fault:stage=>{if(fail&&stage==='before-ui-commit')throw Error('fault');}});
    await f.publish();fail=true;
    const next=applyAction(f.state,legalFor(f.state).toAct,'fold').state;
    assert.equal((await f.publish(next)).status,500);fail=false;
    const retried=await f.request('publish',{body:{token:TOKEN,publishId:viewless?2:0,events:[]}});
    assert.equal(retried.status,viewless?200:400);
    const observer=await f.request('snapshot',{seat:SPECTATOR_ID});
    assert.equal(observer.status,503);
    assert.equal(observer.body.code,'VIEW_NOT_READY');
    assert.equal(observer.body.view,null);
    assert.equal((await f.publish(next)).status,200);
    assert.equal((await f.request('snapshot',{seat:SPECTATOR_ID})).status,200);
  });
}

for (const stage of ['after-ui-commit','after-receipt-commit']) {
  test(`app role and leave authority wait for confirmed publish after ${stage}`,async t=>{
    let fail=false;
    const f=await fixture(t,{fault:at=>{if(fail&&at===stage)throw Error('fault');}});
    const room=createRoomManager({storeDir:f.dir});room.open({totalSeats:3});
    const guest=room.join({code:room.load().joinCode,name:'Guest',addr:'1'});
    room.lockForStart({requestId:'start'});room.bind('game-a',[{participantId:guest.participantId,playerId:'h1'}]);
    const manager={room,current:{gameId:'game-a',sessionDir:f.dir},session:null,snapshot:()=>({state:'paused',gameId:'game-a',gameEpoch:'epoch'})};
    const app=await startAppServer({manager,storeDir:f.dir,token:'host-token',port:0,publicPort:0});
    registerOwnedServer(app.server,'role-authority-app');t.after(()=>app.close());
    const participant=async endpoint=>{
      const response=await fetch(`http://127.0.0.1:${app.publicPort}/api/p/${endpoint}`,{method:endpoint==='leave'?'POST':'GET',headers:{authorization:`Bearer ${guest.participantToken}`}});
      return {status:response.status,body:await response.json()};
    };
    await f.publish();writeJsonAtomic(path.join(f.dir,'loop-state.json'),{lastPublishId:1});
    assert.equal((await participant('state')).body.me.viewerRole,'player');
    fail=true;const next=structuredClone(f.state);next.seats.find(s=>s.playerId==='h1').out=true;next.stateVersion++;
    assert.equal((await f.publish(next)).status,500);
    assert.notEqual((await participant('state')).body.me.viewerRole,'spectator');
    assert.equal((await participant('leave')).status,409);
    assert.equal(room.authenticate(guest.participantToken).playerId,'h1');
    fail=false;assert.equal((await f.request('publish',{body:{token:TOKEN,publishId:2,view:viewFor(next,'user')}})).status,200);
    writeJsonAtomic(path.join(f.dir,'loop-state.json'),{lastPublishId:2});
    assert.equal((await participant('state')).body.me.viewerRole,'spectator');
    assert.equal((await f.request('publish',{body:{token:TOKEN,publishId:3,events:[]}})).status,200);
    assert.equal((await participant('state')).body.me.viewerRole,'spectator','viewless publication keeps the confirmed view authority');
    assert.equal((await participant('leave')).status,200);
    assert.throws(()=>room.authenticate(guest.participantToken),{code:'UNAUTHORIZED'});
  });
  test(`post-commit guest stream recovers its private snapshot after ${stage}`,async t=>{
    let fail=false;
    const f=await fixture(t,{fault:at=>{if(fail&&at===stage)throw Error('fault');}});
    await f.publish();
    const controller=new AbortController();t.after(()=>controller.abort());
    const timer=setTimeout(()=>controller.abort(),process.platform==='win32'?30000:5000);t.after(()=>clearTimeout(timer));
    const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}`,{headers:{'x-seat':'h1'},signal:controller.signal});
    const reader=response.body.getReader();let text='';
    while(!text.includes('id: 1'))text+=new TextDecoder().decode((await reader.read()).value);
    fail=true;
    const step=applyAction(f.state,legalFor(f.state).toAct,'fold');
    assert.equal((await f.publish(step.state,step.events)).status,500);
    fail=false;
    assert.equal((await f.request('publish',{body:{token:TOKEN,publishId:2,view:viewFor(step.state,'user')}})).status,200);
    text='';while(!text.includes('"snapshot"'))text+=new TextDecoder().decode((await reader.read()).value);
    const payload=JSON.parse(text.split('\n').find(line=>line.startsWith('data: ')).slice(6)).snapshot;
    assert.deepEqual(payload.view,viewFor(step.state,'h1'));
    assert.equal(payload.view.holeCardsByPlayerId,undefined);
    assert.deepEqual(payload.log,step.events);
    controller.abort();
  });
  test(`durable publication recovers observer delivery after ${stage}`,async t=>{
    let fail=false;
    const f=await fixture(t,{fault:at=>{if(fail&&at===stage)throw Error('fault');}});
    await f.publish();
    const controller=new AbortController();t.after(()=>controller.abort());
    const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}`,{headers:{'x-seat':SPECTATOR_ID},signal:controller.signal});
    const reader=response.body.getReader();
    await reader.read();
    fail=true;
    const next=applyAction(f.state,legalFor(f.state).toAct,'fold').state;
    assert.equal((await f.publish(next)).status,500);
    assert.equal((await f.request('snapshot',{seat:SPECTATOR_ID})).status,503);
    fail=false;
    // Retrying the same publishId recovers the durable state and must wake an
    // already-open observer stream even though the publication is a duplicate.
    assert.equal((await f.request('publish',{body:{token:TOKEN,publishId:2,view:viewFor(next,'user')}})).status,200);
    const chunk=await reader.read();
    assert.match(new TextDecoder().decode(chunk.value),/"snapshot"/);
    assert.equal((await f.request('snapshot',{seat:SPECTATOR_ID})).body.view.seats.some(s=>s.folded),true);
    controller.abort();
  });
}

for(const seat of ['user','h1']) {
  test(`open ${seat} stream switches on settled elimination, with terminal precedence`,async t=>{
    const f=await fixture(t);await f.publish();
    const controller=new AbortController();t.after(()=>controller.abort());
    const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}`,{headers:{'x-seat':seat},signal:controller.signal});
    const reader=response.body.getReader();await reader.read();
    const next=structuredClone(f.state);next.seats.find(s=>s.playerId===seat).out=true;next.stateVersion++;
    await f.publish(next);
    let text='';while(!text.includes('holeCardsByPlayerId'))text+=new TextDecoder().decode((await reader.read()).value);
    assert.match(text,/"viewerRole":"spectator"/);
    assert.equal((await f.request('action-status',{seat})).status,403);
    next.gameOver=true;next.hand=null;next.phase='idle';next.result='abort';next.stateVersion++;
    const terminal=await f.publish(next);assert.equal(terminal.status,200,JSON.stringify(terminal.body));
    assert.equal((await f.request('snapshot',{seat})).body.viewerRole,'finished');
    assert.deepEqual((await f.request('snapshot',{seat:SPECTATOR_ID})).body.view.holeCardsByPlayerId,{});
    controller.abort();
  });
}

test('published result hold reaches every audience and the real snapshot message adapter',async t=>{
  let loseAck=false;
  const f=await fixture(t,{fault:stage=>{if(loseAck && stage==='after-ui-commit'){loseAck=false;throw new Error('lost ack');}}});let state=f.state,publishId=1;
  const hold={handNo:1,startAt:'2026-01-01T00:00:00.000Z',until:'2026-01-01T00:00:03.500Z',runoutStepMs:800,runoutStreets:0};
  assert.equal((await f.publish(state)).status,200);
  while(!legalFor(state).handOver) {
    const step=applyAction(state,legalFor(state).toAct,'fold');state=step.state;
    const completed=legalFor(state).handOver;loseAck=completed;publishId++;
    const published=await f.publish(state,step.events,completed?{resultHold:hold}:{});
    assert.equal(published.status,completed?500:200,JSON.stringify(published.body));
    if(completed) {
      const retry=await f.request('publish',{body:{token:TOKEN,publishId,viewFor:'user',view:viewFor(state,'user'),
        views:Object.fromEntries(['user','h1'].map(id=>[id,viewFor(state,id)])),events:step.events,resultHold:hold}});
      assert.equal(retry.status,200);assert.equal(retry.body.applied,false);
    }
  }
  assert.equal((await f.request('publish',{body:{token:TOKEN,publishId:++publishId,messages:[]}})).status,200);
  for(const seat of ['user','h1',SPECTATOR_ID]) {
    const snap=await f.request('snapshot',{seat});assert.equal(snap.status,200);
    assert.deepEqual(snap.body.resultHold,hold);
  }
  const controller=new AbortController();t.after(()=>controller.abort());
  const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}&after=999999`,{
    headers:{'x-seat':SPECTATOR_ID},signal:controller.signal});
  const reader=response.body.getReader();let text='';
  while(!text.includes('"resultHold"'))text+=new TextDecoder().decode((await reader.read()).value);
  controller.abort();
  const payload=JSON.parse(text.split('\n').find(line=>line.startsWith('data:')).slice(5));
  const source=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const adapter=source.slice(source.indexOf('function applyMessage(m) {'),source.indexOf('if (!token) showBootError'));
  const seen=[];const context={revision:0,booted:true,actionController:null,setConn:()=>{},render:()=>assert.fail('snapshot expected'),renderSnapshot:snap=>seen.push(snap.resultHold)};
  vm.runInNewContext(adapter+'\nthis.deliver=applyMessage;',context);
  context.deliver({revision:payload.snapshot.revision,...payload});
  assert.deepEqual(seen,[hold]);
});

// Issue 430: `spectatorCards` ('all' | 'public'; a game without the key is 'all') decides what
// the spectator projection carries. The table below is the set of responses that can reach a
// spectating audience (a late spectator, an eliminated participant, an eliminated host); under
// 'public' none of their raw bytes holds a hole card of a hand in play, and the same passage in
// an 'all' game does (the positive control: a changed card notation cannot make this pass empty).
const mentions=(text,cards)=>cards.filter(card=>text.includes(`"${card}"`));
const holeCards=(state,ids)=>(ids??Object.keys(state.hand?.holes??{})).flatMap(id=>state.hand?.holes?.[id]??[]);
function expectCards(mode,label,text,cards) {
  const found=mentions(text,cards);
  if(mode==='all')assert.deepEqual(found.sort(),[...cards].sort(),`${label}: positive control`);
  else assert.deepEqual(found,[],`${label}: no hole card`);
}

for(const mode of ['public','all']) {
  test(`${mode}: every response a spectating audience can read, in raw bytes, while a hand is in play`,async t=>{
    const late=await fixture(t,{spectatorCards:mode});await late.publish();
    const cards=holeCards(late.state);assert.equal(cards.length,6);
    expectCards(mode,'late spectator snapshot',(await late.raw('snapshot',{seat:SPECTATOR_ID})).text,cards);
    expectCards(mode,'late spectator first frame',await late.frame(SPECTATOR_ID,999999),cards);
    expectCards(mode,'late spectator frame from the start',await late.frame(SPECTATOR_ID,0),cards);
    expectCards(mode,'late spectator reconnect',await late.frame(SPECTATOR_ID,1),cards);
    // The seats that are still playing keep their own cards in either mode.
    for(const seat of ['user','h1']) {
      const own=(await late.raw('snapshot',{seat})).text;
      assert.deepEqual(mentions(own,late.state.hand.holes[seat]).sort(),[...late.state.hand.holes[seat]].sort(),`${seat} sees its own cards`);
      const others=holeCards(late.state,Object.keys(late.state.hand.holes).filter(id=>id!==seat));
      assert.deepEqual(mentions(own,others),[],`${seat} sees no one else's cards`);
    }
    for(const out of ['user','h1']) {
      const f=await fixture(t,{spectatorCards:mode});f.state.seats.find(s=>s.playerId===out).out=true;await f.publish();
      const all=holeCards(f.state);
      expectCards(mode,`eliminated ${out} snapshot`,(await f.raw('snapshot',{seat:out})).text,all);
      expectCards(mode,`eliminated ${out} first frame`,await f.frame(out,999999),all);
      expectCards(mode,`eliminated ${out} reconnect`,await f.frame(out,1),all);
      if(out==='user')expectCards(mode,'eliminated host loop-independent snapshot',(await f.raw('snapshot',{seat:'user'})).text,all);
    }
  });

  test(`${mode}: the frame that turns a playing seat into a spectator`,async t=>{
    for(const seat of ['user','h1']) {
      const f=await fixture(t,{spectatorCards:mode});await f.publish();
      const controller=new AbortController();t.after(()=>controller.abort());
      const timer=setTimeout(()=>controller.abort(),process.platform==='win32'?30000:8000);t.after(()=>clearTimeout(timer));
      const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}`,{headers:{'x-seat':seat},signal:controller.signal});
      const reader=response.body.getReader();
      const decoder=new TextDecoder();let buffer=decoder.decode((await reader.read()).value);
      const next=structuredClone(f.state);next.seats.find(s=>s.playerId===seat).out=true;next.stateVersion++;
      await f.publish(next);
      // Whole frames only: the playing seat's own first frame may arrive in pieces.
      const spectatorFrame=()=>buffer.split('\n\n').slice(0,-1).find(part=>part.includes('"viewerRole":"spectator"'));
      while(!spectatorFrame()){const chunk=await reader.read();assert.equal(chunk.done,false,'the stream ended before the spectator frame');buffer+=decoder.decode(chunk.value);}
      const text=spectatorFrame();
      controller.abort();
      assert.match(text,/"viewerRole":"spectator"/);
      expectCards(mode,`transition frame of ${seat}`,text,holeCards(next));
      if(mode==='public')assert.match(text,/"holeCardsByPlayerId":\{\}/,'the client still reads a spectator view');
    }
  });

  test(`${mode}: a restarted relay restores the same projection from the durable anchor`,async t=>{
    const f=await fixture(t,{spectatorCards:mode});f.state.seats[0].out=true;await f.publish();
    const cards=holeCards(f.state);
    const restored=loadUiState(f.dir,TOKEN);
    expectCards(mode,'restored spectator',JSON.stringify(publicSnapshot(restored,null,SPECTATOR_ID)),cards);
    expectCards(mode,'restored eliminated host',JSON.stringify(publicSnapshot(restored,null,'user')),cards);
    const file=fs.readFileSync(path.join(f.dir,'ui-snapshot.json'),'utf8');
    // The host's own cards are in the host view it stores; no other seat's are.
    for(const card of holeCards(f.state,['h1','p1']))assert.equal(file.includes(`"${card}"`),false,`ui-snapshot.json keeps no ${card}`);
  });
}

function playOut(state,events,{until,action}) {
  const sent=[];
  while(!legalFor(state).handOver&&!until?.(state)) {
    const legal=legalFor(state);
    const step=applyAction(state,legal.toAct,action(legal));
    state=step.state;sent.push(step.events);
  }
  events.push(...sent);return {state,sent};
}

for(const mode of ['public','all']) {
  test(`${mode}: a hand settled without a showdown, the next deal and a showdown`,async t=>{
    const f=await fixture(t,{spectatorCards:mode});await f.publish();
    const view=async()=>(await f.raw('snapshot',{seat:SPECTATOR_ID})).text;
    let state=f.state;const seen=[];
    // Folded out: nobody's cards are shown by the hand, so none may reach the audience.
    const first=holeCards(state);
    for(;!legalFor(state).handOver;) {
      const step=applyAction(state,legalFor(state).toAct,'fold');state=step.state;
      assert.equal((await f.publish(state,step.events)).status,200);seen.push(await view());
    }
    assert.equal(state.hand,null);assert.ok(state.lastHand);
    expectCards(mode,'settled fold-out hand (last record holds every hole)',seen.at(-1),first);
    // The next deal.
    // This deal makes two seats lose at the showdown and muck, so the cards a showdown leaves unseen exist.
    const muckDeck=newDeck();[muckDeck[0],muckDeck[8]]=[muckDeck[8],muckDeck[0]];
    const dealt=startHand(state,{deck:muckDeck});state=dealt.state;
    const published=await f.publish(state);assert.equal(published.status,200,JSON.stringify(published.body));
    expectCards(mode,'next hand in play',await view(),holeCards(state));
    // A hand played to a showdown: only what the showdown shows may be read.
    while(!legalFor(state).handOver) {
      const legal=legalFor(state);
      const step=applyAction(state,legal.toAct,legal.callAmount>0?'call':'check');state=step.state;
      assert.equal((await f.publish(state,step.events)).status,200);
    }
    const text=await view();
    const shown=new Set((state.lastHand.showdown?.reveals??[]).map(row=>row.playerId));
    const unseen=holeCards({hand:{holes:state.lastHand.holes}},Object.keys(state.lastHand.holes).filter(id=>!shown.has(id)));
    const tabled=holeCards({hand:{holes:state.lastHand.holes}},[...shown]);
    assert.ok(tabled.length>0,'the fixture reaches a showdown');
    assert.ok(unseen.length>0,'the showdown leaves hands unseen, so the check below is not empty');
    for(const card of tabled)assert.ok(text.includes(`"${card}"`),`the public showdown shows ${card} in either mode`);
    if(mode==='public') {
      assert.deepEqual(mentions(text,unseen),[],'a hand that was not tabled stays unseen');
      assert.equal(JSON.parse(text).view.spectatorCards,'public');
    } else assert.deepEqual(mentions(text,unseen).sort(),[...unseen].sort(),'all still shows the whole last hand');
  });
}

test('a game without the key and an all game give the audience the same bytes as before the key existed',async t=>{
  const keyless=await fixture(t);const chosen=await fixture(t,{spectatorCards:'all'});
  assert.equal(Object.hasOwn(keyless.state.config,'spectatorCards'),false);
  assert.equal(JSON.stringify(chosen.state.config),JSON.stringify(keyless.state.config),'the saved engine config is the same');
  await keyless.publish();await chosen.publish();
  const a=(await keyless.raw('snapshot',{seat:SPECTATOR_ID})).text,b=(await chosen.raw('snapshot',{seat:SPECTATOR_ID})).text;
  assert.equal(a,b);
  assert.equal(fs.readFileSync(path.join(keyless.dir,'state.json'),'utf8'),fs.readFileSync(path.join(chosen.dir,'state.json'),'utf8'),'the stored engine state is byte-identical');
  // The view an earlier version projected, written out here independently of the code under test.
  const legacy=viewFor(keyless.state,null);delete legacy.legal;
  legacy.viewerRole='spectator';legacy.holeCardsByPlayerId=structuredClone(keyless.state.hand.holes);
  assert.deepEqual(JSON.parse(a).view,JSON.parse(JSON.stringify(legacy)));
  assert.equal(Object.hasOwn(JSON.parse(a).view,'spectatorCards'),false);
  // Pinned bytes: these hashes were taken from the code of main before the key existed, for this
  // exact deterministic game (compare the same script run on a copy of main), so a reordered or
  // added field in the default projection fails here and not only against itself.
  const sha=value=>createHash('sha256').update(value).digest('hex');
  assert.equal(sha(JSON.stringify(spectatorView(keyless.state))),'966083057a5d69143feaf5228605de75bf8ffa12aa28bc606c21cf1f0286c618');
  assert.equal(sha(JSON.stringify(chosen.state.config)),'a365730cde998672737b4c3d39a510fd7ffa15534d838227f96fe5eb01954f48');
});

for(const mode of ['public','all']) {
  test(`${mode}: a stream that is already a spectator's reads each later frame whole`,async t=>{
    const f=await fixture(t,{spectatorCards:mode});f.state.seats.find(s=>s.playerId==='h1').out=true;await f.publish();
    const controller=new AbortController();t.after(()=>controller.abort());
    const timer=setTimeout(()=>controller.abort(),process.platform==='win32'?30000:8000);t.after(()=>clearTimeout(timer));
    const response=await fetch(`http://127.0.0.1:${f.relay.port}/api/events?token=${TOKEN}`,{headers:{'x-seat':'h1'},signal:controller.signal});
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
    // Only frames the blank line has closed count; a stream that ends first is a failure.
    const whole=()=>buffer.split('\n\n').slice(0,-1).filter(part=>part.includes('"snapshot"'));
    const frames=async count=>{while(whole().length<count){const chunk=await reader.read();assert.equal(chunk.done,false,'the stream ended before the frame was complete');buffer+=decoder.decode(chunk.value);}
      return whole();};
    await frames(1);
    // The next action of the hand, published while the spectator's stream is open.
    const step=applyAction(f.state,legalFor(f.state).toAct,'call');
    assert.equal((await f.publish(step.state,step.events)).status,200);
    const later=(await frames(2)).at(-1);
    controller.abort();
    assert.match(later,/"viewerRole":"spectator"/);
    expectCards(mode,'a later frame of a spectator stream',later,holeCards(step.state));
  });
}

test('an engine config that names a value other than all projects no hole cards',async t=>{
  for(const value of ['none','PUBLIC',1,true,null,{}]) {
    const f=await fixture(t);f.state.config.spectatorCards=value;await f.publish();
    const text=(await f.raw('snapshot',{seat:SPECTATOR_ID})).text;
    assert.deepEqual(mentions(text,holeCards(f.state)),[],JSON.stringify(value));
    assert.match(text,/"holeCardsByPlayerId":\{\}/);
  }
});
