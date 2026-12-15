import {test,mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
import {startAppServer} from '../tools/app-server.js';
import {createRoomManager} from '../tools/room-manager.js';
import {createGame, startHand, applyAction, legalFor} from '../engine/hand.js';
import {writeJsonAtomic} from '../engine/state.js';
import {hudFromState, revealFromPlayers} from '../tools/host-insights.js';

const gameId='00000000-0000-4000-8000-000000000019',epoch='cd'.repeat(32);

// One engine hand where the user folds while a check is free (a process check).
function playedHand() {
  const game=createGame({aiCount:2,startStack:2000,levelEvery:50});
  game.button=1;
  let state=startHand(game).state;
  while(!legalFor(state).handOver){
    const legal=legalFor(state);
    const action=legal.toAct==='user'&&legal.canCheck?'fold':legal.canCheck?'check':'call';
    state=applyAction(state,legal.toAct,action).state;
  }
  return state;
}

async function fixture(t) {
  const root=createOwnedTempDir('insights-api'),room=createRoomManager({storeDir:root});
  room.open({totalSeats:3});const guest=room.join({code:room.load().joinCode,name:'Guest',addr:'1'});
  const state=playedHand();
  state.seats[1].name='Alice';state.seats[2].name='Bob';
  fs.writeFileSync(path.join(root,'state.json'),JSON.stringify(state));
  fs.mkdirSync(path.join(root,'hands'));
  fs.writeFileSync(path.join(root,'hands','hand-0001.json'),JSON.stringify(state.lastHand));
  fs.writeFileSync(path.join(root,'players.json'),JSON.stringify([
    {playerId:'user',name:'Host',kind:'human'},
    {playerId:'p1',name:'Alice',archetype:'LAG'},
    {playerId:'p2',name:'Bob',archetype:'Nit'},
  ]));
  let phase='playing';
  // Match the producer's atomic commit: equal-length phases can share timestamps.
  const writeLoop=()=>writeJsonAtomic(path.join(root,'loop-state.json'),{phase,lastPublishId:0});
  writeLoop();
  const manager={room,current:{gameId,sessionDir:root},snapshot:()=>({gameId,gameEpoch:epoch,state:'playing'})};
  const app=await startAppServer({manager,token:'host',storeDir:root,publicPort:0});t.after(()=>app.close());
  const headers={authorization:'Bearer host','x-game-epoch':epoch};
  return {app,root,state,guest,headers,setPhase:value=>{phase=value;writeLoop();}};
}

test('host learning aids are authenticated, bound to the current game and epoch, and absent for participants',async t=>{
  const f=await fixture(t);
  for(const kind of ['hud','report','reveal']){
    const url=f.app.origin+`/api/game/${gameId}/${kind}`;
    assert.equal((await fetch(url)).status,401,kind);
    assert.equal((await fetch(url,{headers:{...f.headers,'x-game-epoch':'old'}})).status,409,kind);
    assert.equal((await fetch(url.replace(gameId,'00000000-0000-4000-8000-000000000018'),{headers:f.headers})).status,409,kind);
    assert.equal((await fetch(url,{method:'POST',headers:f.headers})).status,405,kind);
    // The participant listener has no such route, with or without the host token.
    const participantUrl=f.app.publicOrigin+`/api/p/game/${gameId}/${kind}`;
    assert.notEqual((await fetch(participantUrl,{headers:{authorization:`Bearer ${f.guest.participantToken}`,'x-game-epoch':epoch}})).status,200,kind);
    assert.notEqual((await fetch(f.app.publicOrigin+`/api/game/${gameId}/${kind}`,{headers:f.headers})).status,200,kind);
  }
});

test('the HUD returns the engine counts the AI players read, for every seat',async t=>{
  const f=await fixture(t);
  const body=await (await fetch(f.app.origin+`/api/game/${gameId}/hud`,{headers:f.headers})).json();
  assert.deepEqual(body,hudFromState(f.state));
  assert.deepEqual(body.players.map(row=>row.playerId),['user','p1','p2']);
  assert.ok(body.players.every(row=>row.sample===1));
  assert.deepEqual(Object.keys(body.players[1]).sort(),['af','name','pfr','playerId','sample','vpip']);
});

test('the report lists deterministic process checks over completed hands',async t=>{
  const f=await fixture(t);
  const body=await (await fetch(f.app.origin+`/api/game/${gameId}/report`,{headers:f.headers})).json();
  assert.equal(body.hands,1);
  assert.equal(body.unreadable,0);
  assert.ok(body.decisions>=1);
  assert.ok(body.checks.some(line=>/체크할 수 있는데 폴드한 결정 1회\(핸드 1\)/.test(line)),body.checks.join('\n'));
});

test('identities are revealed only after the final review is published, and only for AI seats',async t=>{
  const f=await fixture(t),url=f.app.origin+`/api/game/${gameId}/reveal`;
  for(const phase of ['playing','finalizing','review_generated']){
    f.setPhase(phase);
    const res=await fetch(url,{headers:f.headers});
    assert.equal(res.status,409,phase);assert.equal((await res.json()).code,'REVEAL_NOT_READY');
  }
  for(const phase of ['review_published','done']){
    f.setPhase(phase);
    const body=await (await fetch(url,{headers:f.headers})).json();
    assert.deepEqual(body,{schemaVersion:1,players:[{playerId:'p1',name:'Alice',archetype:'LAG'},{playerId:'p2',name:'Bob',archetype:'Nit'}]});
  }
  assert.deepEqual(revealFromPlayers([{playerId:'h1',kind:'human',archetype:'TAG'}]).players,[]);
});

// Issue 406: the host report is built again when a hand archive changes under the same
// state (here hand 1 restored as a record of unknown rules, which the report cannot read).
test('the host report is read again when a hand archive is restored under an unchanged state',async t=>{
  const f=await fixture(t);
  const url=f.app.origin+`/api/game/${gameId}/report`;
  const before=await (await fetch(url,{headers:f.headers})).json();
  assert.deepEqual([before.hands,before.unreadable],[1,0]);
  const swap=path.join(f.root,'hands','hand-0001.json.swap');
  fs.writeFileSync(swap,JSON.stringify({...f.state.lastHand,rulesVersion:4}));
  fs.renameSync(swap,path.join(f.root,'hands','hand-0001.json'));
  const after=await (await fetch(url,{headers:f.headers})).json();
  assert.deepEqual([after.hands,after.unreadable],[0,1]);
});

// Issue 406 (round i22): the HUD reads the state alone, and the report's archive identities
// never cost the response: an archive gone since the listing is not there, and archives that
// cannot be listed leave the report uncached.
test('the HUD and report answer while an archive vanishes or the archive folder cannot be listed',async t=>{
  const f=await fixture(t);
  const hands=path.join(f.root,'hands');
  // Creating a symlink needs a privilege on Windows, and the mode bits below do not apply there.
  if(process.platform==='win32')return;
  // An entry that names nothing by the time it is read (a restore in progress).
  fs.symlinkSync(path.join(f.root,'gone.json'),path.join(hands,'hand-0002.json'));
  for(const kind of ['hud','report']) {
    const response=await fetch(f.app.origin+`/api/game/${gameId}/${kind}`,{headers:f.headers});
    assert.equal(response.status,200,kind);
  }
  fs.unlinkSync(path.join(hands,'hand-0002.json'));
  if(process.getuid?.()===0) return;
  // Searchable, not listable: the state and each named archive can still be read.
  fs.chmodSync(hands,0o300);
  t.after(()=>fs.chmodSync(hands,0o755));
  const hud=await fetch(f.app.origin+`/api/game/${gameId}/hud`,{headers:f.headers});
  assert.equal(hud.status,200);
  const url=f.app.origin+`/api/game/${gameId}/report`;
  const before=await (await fetch(url,{headers:f.headers})).json();
  assert.deepEqual([before.hands,before.unreadable],[1,0]);
  // Uncached: hand 1 restored as a record of unknown rules is read on the next request.
  const swap=path.join(hands,'hand-0001.json.swap');
  fs.writeFileSync(swap,JSON.stringify({...f.state.lastHand,rulesVersion:4}));
  fs.renameSync(swap,path.join(hands,'hand-0001.json'));
  const after=await (await fetch(url,{headers:f.headers})).json();
  assert.deepEqual([after.hands,after.unreadable],[0,1]);
});

// Issue 406 (round i23): the report is built once while the state and every archive it reads
// are unchanged. An entry gone since the listing is not one of them; one that cannot be
// described (a link that loops) leaves the report uncached.
test('the host report is reused while every archive it reads is unchanged, and read again while one cannot be described',async t=>{
  const f=await fixture(t);
  // Links need a privilege on Windows.
  if(process.platform==='win32')return;
  const hands=path.join(f.root,'hands'),url=f.app.origin+`/api/game/${gameId}/report`;
  let opens=0;
  const open=fs.openSync;
  mock.method(fs,'openSync',(file,...rest)=>{if(String(file).endsWith('hand-0001.json'))opens+=1;return open(file,...rest);});
  t.after(()=>mock.restoreAll());
  const reads=async()=>{opens=0;const body=await (await fetch(url,{headers:f.headers})).json();assert.deepEqual([body.hands,body.unreadable],[1,0]);return opens;};
  assert.ok(await reads()>0);
  assert.equal(await reads(),0);
  // A link to nothing (a restore in progress) is not an archive: the report is still reused.
  fs.symlinkSync(path.join(f.root,'gone.json'),path.join(hands,'hand-0002.json'));
  assert.equal(await reads(),0);
  fs.unlinkSync(path.join(hands,'hand-0002.json'));
  // A link that loops cannot be described: each request reads the archives again.
  fs.symlinkSync(path.join(hands,'hand-0002.json'),path.join(hands,'hand-0002.json'));
  assert.ok(await reads()>0);
  assert.ok(await reads()>0);
  fs.unlinkSync(path.join(hands,'hand-0002.json'));
  assert.equal(await reads(),0);
});
