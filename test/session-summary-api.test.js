import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
import {startAppServer} from '../tools/app-server.js';
import {createRoomManager} from '../tools/room-manager.js';
import {applyAction,createGame,legalFor,startHand} from '../engine/hand.js';
import {saveState,writeHandArchive} from '../engine/state.js';
const gameId='00000000-0000-4000-8000-000000000009',epoch='ab'.repeat(32);
async function fixture(t,{initial='playing',mode='cash-training',summaryCache}={}) {
 const root=createOwnedTempDir('summary-api'),room=createRoomManager({storeDir:root});
 room.open({totalSeats:2});const guest=room.join({code:room.load().joinCode,name:'Guest',addr:'1'});
 room.lockForStart({requestId:'start-1'});room.bind(gameId,[{participantId:guest.participantId,playerId:'h1'}]);
 const state={handNo:2,gameOver:true,result:'abort',config:{mode,startStack:100,blinds0:[25,50]},sessionNet:{user:20,h1:-20},
  seats:[{playerId:'user',name:'Host',kind:'human',stack:105},{playerId:'h1',name:'Guest',kind:'human',stack:75}],
  lastHand:{handNo:1,startStacks:{user:100,h1:100},endStacks:{user:120,h1:80},pots:[{amount:40,winners:[{playerId:'user',share:40}]}]}};
 fs.writeFileSync(path.join(root,'state.json'),JSON.stringify(state));
 let status=initial;const manager={room,current:{gameId,sessionDir:root},snapshot:()=>({gameId,gameEpoch:epoch,state:status})};
 const app=await startAppServer({manager,token:'host',storeDir:root,publicPort:0,summaryCache});t.after(()=>app.close());
 const headers={authorization:'Bearer host','x-game-epoch':epoch};
 const participant={authorization:`Bearer ${guest.participantToken}`,'x-game-epoch':epoch};
 return {app,root,room,manager,state,guest,headers,participant,setStatus:value=>{status=value;}};
}
test('summary host route is local and gated, authenticated, epoch-bound and origin-protected',async t=>{
 const f=await fixture(t),url=f.app.origin+`/api/game/${gameId}/summary`;
 assert.equal((await fetch(url)).status,401);
 assert.equal((await fetch(url,{headers:{...f.headers,origin:'https://evil.test'}})).status,403);
 assert.equal((await fetch(url,{headers:{...f.headers,'x-game-epoch':'old'}})).status,409);
 for(const status of ['playing','paused']){f.setStatus(status);assert.equal((await fetch(url,{headers:f.headers})).status,409);}
 for(const status of ['finalizing','completed','ended']){
  f.setStatus(status);const res=await fetch(url,{headers:f.headers});assert.equal(res.status,200);const body=await res.json();
  assert.equal(body.complete,true);assert.deepEqual(body.players.map(row=>row.net),[20,-20]);
 }
 assert.equal((await fetch(url,{method:'POST',headers:f.headers})).status,405);
});
test('participant summary keeps seat binding and per-token two second throttle; spectator may read',async t=>{
 const f=await fixture(t,{initial:'completed'}),url=f.app.publicOrigin+`/api/p/game/${gameId}/summary`;
 assert.equal((await fetch(url)).status,401);
 assert.equal((await fetch(url,{headers:{...f.participant,origin:'https://evil.test'}})).status,403);
 assert.equal((await fetch(url,{headers:f.participant})).status,200);
 const second=await fetch(url,{headers:f.participant});assert.equal(second.status,429);assert.equal((await second.json()).code,'RATE_LIMIT');
 const wrong=url.replace(gameId,'00000000-0000-4000-8000-000000000008');assert.equal((await fetch(wrong,{headers:f.participant})).status,409);
 const watch=f.room.join({code:f.room.load().joinCode,name:'Watcher',addr:'2',game:{state:'playing',gameId}});
 // A new member is unbound to this completed table and cannot impersonate its seats.
 const fresh=await fetch(url,{headers:{authorization:`Bearer ${watch.participantToken}`,'x-game-epoch':epoch}});
 assert.equal(fresh.status,200);
 await new Promise(resolve=>setTimeout(resolve,2050));
 assert.equal((await fetch(url,{headers:f.participant})).status,200);
});
test('participant final never starts an archive build and uses completed cash net, omitting unverified tournament net',async t=>{
 for(const mode of ['cash-training','tournament']) {
  let reads=0;const summaryCache={get:()=>{reads++;return Promise.resolve(null);},peek:()=>null,clear(){}};
  const f=await fixture(t,{mode,summaryCache}),url=f.app.publicOrigin+'/api/p/state';f.setStatus('ended');
  // Server started while playing; no prebuild callback. If final triggered summary,
  // the missing early archive would instead mark it incomplete.
  f.state.handNo=3;f.state.lastHand.handNo=2;fs.writeFileSync(path.join(f.root,'state.json'),JSON.stringify(f.state));
  const json=await (await fetch(url,{headers:f.participant})).json();assert.equal(reads,0);assert.equal(json.game.final.stacks.length,2);
  assert.equal(json.game.final.mode,mode);assert.equal(Number.isSafeInteger(json.game.final.bigBlind),mode==='cash-training');
  if(mode==='cash-training')assert.deepEqual(json.game.final.stacks.map(row=>[row.net,row.rank]),[[20,1],[-20,2]]);
  else assert.ok(json.game.final.stacks.every(row=>!Object.hasOwn(row,'net')&&!Object.hasOwn(row,'rank')));
 }
});

test('cold summary build rechecks the game after yielding and never discloses a stale result',async t=>{
 let release,entered;const started=new Promise(resolve=>{entered=resolve;});
 const summaryCache={get:()=>{entered();return new Promise(resolve=>{release=resolve;});},peek:()=>null,clear(){}};
 const f=await fixture(t,{summaryCache});f.setStatus('finalizing');
 const pending=fetch(f.app.publicOrigin+`/api/p/game/${gameId}/summary`,{headers:f.participant});
 await started;f.manager.current={...f.manager.current,gameId:'00000000-0000-4000-8000-000000000010'};
 release({complete:true,privateSentinel:'STALE_SUMMARY'});
 const response=await pending;assert.equal(response.status,409);assert.equal((await response.json()).code,'NOT_SEATED');
});
test('revoking a participant during a cold summary build closes its response',async t=>{
 let release,entered;const started=new Promise(resolve=>{entered=resolve;});
 const summaryCache={get:()=>{entered();return new Promise(resolve=>{release=resolve;});},peek:()=>null,clear(){}};
 const f=await fixture(t,{summaryCache});f.setStatus('finalizing');
 const watcher=f.room.join({code:f.room.load().joinCode,name:'Watcher',addr:'revoke',game:{state:'playing',gameId}});
 const request=fetch(f.app.publicOrigin+`/api/p/game/${gameId}/summary`,{headers:{authorization:`Bearer ${watcher.participantToken}`,'x-game-epoch':epoch}});
 const rejected=assert.rejects(request);await started;f.room.remove(watcher.participantId);
 release({complete:true,privateSentinel:'REVOKED_SUMMARY'});await rejected;
});
test('participant final uses complete cached net and rank without triggering a build',async t=>{
 let builds=0;
 const summary={complete:true,players:[{playerId:'user',name:'Host',finalStack:105,net:-10},{playerId:'h1',name:'Guest',finalStack:75,net:10}]};
 const f=await fixture(t,{summaryCache:{get(){builds++;return Promise.resolve(summary);},peek:()=>summary,clear(){}}});f.setStatus('completed');
 const response=await fetch(f.app.publicOrigin+'/api/p/state',{headers:f.participant});
 const data=await response.json();assert.equal(builds,0);
 assert.deepEqual(data.game.final.stacks.map(row=>[row.playerId,row.net,row.rank]),[['user',-10,2],['h1',10,1]]);
});

// Issue 406 (round i22): with the real summary cache, a participant's final net and rank come
// only from a summary built under the state's rules and from the archives it read.
test('participant final net follows the state rules and the archives the cached summary read; a place comes from the state alone',async t=>{
 const f=await fixture(t,{initial:'completed',mode:'tournament'});
 // Heads-up host against the guest at 25/50: the small blind raises to 150, the big blind folds
 // its blind and its ante.
 const handAt=bbPercent=>{
  let state=createGame({aiCount:0,mode:'tournament',participants:[{playerId:'h1',participantId:'pa',name:'Guest'}],hostName:'Host',seatOrder:['user','h1'],
   button:0,startStack:1000,ante:{format:'bb',bbPercent}});
  state=startHand(state).state;
  const opener=legalFor(state).toAct;
  state=applyAction(state,opener,'raise',150).state;
  return applyAction(state,legalFor(state).toAct,'fold').state;
 };
 const game=handAt(50);
 fs.rmSync(path.join(f.root,'state.json'));
 writeHandArchive(f.root,game.lastHand);
 saveState(f.root,game);
 const host=await fetch(f.app.origin+`/api/game/${gameId}/summary`,{headers:f.headers});
 assert.equal(host.status,200);
 const built=await host.json();
 assert.equal(built.complete,true);
 const winner=game.lastHand.pots[0].winners[0].playerId;
 const finalOf=async()=>(await (await fetch(f.app.publicOrigin+'/api/p/state',{headers:f.participant})).json()).game.final.stacks;
 // Both are still in play, so neither has a place yet, whether or not a summary is kept.
 const ranked=rows=>rows.map(row=>[row.playerId,row.net??null,row.rank]).sort((a,b)=>a[0].localeCompare(b[0]));
 const absent=rows=>rows.every(row=>!Object.hasOwn(row,'net')&&row.rank===null);
 const expected=[['h1',winner==='h1'?75:-75,null],['user',winner==='user'?75:-75,null]];
 assert.deepEqual(ranked(await finalOf()),expected);
 // The state restored under a 100% ante: the 50% summary is not this game's.
 const stateFile=path.join(f.root,'state.json'),saved=fs.readFileSync(stateFile);
 const restored=JSON.parse(saved);restored.config.ante={format:'bb',bbPercent:100};
 fs.writeFileSync(stateFile,JSON.stringify(restored));
 assert.ok(absent(await finalOf()));
 fs.writeFileSync(stateFile,saved);
 assert.deepEqual(ranked(await finalOf()),expected);
 // The same state, hand 1's archive restored from a 100% ante game: not what the summary read.
 const archive=path.join(f.root,'hands','hand-0001.json'),swap=`${archive}.swap`;
 const genuine=fs.readFileSync(archive);
 fs.writeFileSync(swap,JSON.stringify(handAt(100).lastHand));fs.renameSync(swap,archive);
 assert.ok(absent(await finalOf()));
 // The genuine hand restored (another file, the same record) is read by the next build; the
 // participant's poll starts none and reads what the host's request built.
 fs.writeFileSync(swap,genuine);fs.renameSync(swap,archive);
 assert.ok(absent(await finalOf()));
 assert.equal((await (await fetch(f.app.origin+`/api/game/${gameId}/summary`,{headers:f.headers})).json()).complete,true);
 assert.deepEqual(ranked(await finalOf()),expected);
 // The last hand read from the state while its archive was not written: the archive written
 // since, the same record, holds; another record in its place does not.
 fs.rmSync(archive);
 assert.equal((await (await fetch(f.app.origin+`/api/game/${gameId}/summary`,{headers:f.headers})).json()).complete,true);
 assert.deepEqual(ranked(await finalOf()),expected);
 writeHandArchive(f.root,game.lastHand);
 assert.deepEqual(ranked(await finalOf()),expected);
 const other=handAt(50).lastHand;other.actions[0].policyId='another record';
 fs.writeFileSync(swap,JSON.stringify(other));fs.renameSync(swap,archive);
 assert.ok(absent(await finalOf()));
});

// Issue 426: a game ended inside a hand gives its participants the stacks that hand began with.
test('participant final stacks of a game ended inside a hand are the stacks before that hand, and null where they cannot be read',async t=>{
 const finalOf=async f=>(await (await fetch(f.app.publicOrigin+'/api/p/state',{headers:f.participant})).json()).game.final.stacks;
 const stacksOf=rows=>Object.fromEntries(rows.map(row=>[row.playerId,row.stack]));
 // A tournament: the last finished hand's end stacks (the stored seats are what the open hand left).
 const tournament=await fixture(t,{initial:'completed',mode:'tournament'});
 assert.deepEqual(stacksOf(await finalOf(tournament)),{user:120,h1:80});
 // The chips of the open hand are in no seat, and the two add up to what was dealt.
 assert.equal(Object.values(stacksOf(await finalOf(tournament))).reduce((a,b)=>a+b,0),200);
 // A cash game: the starting stack.
 const cash=await fixture(t,{initial:'completed',mode:'cash-training'});
 assert.deepEqual(stacksOf(await finalOf(cash)),{user:100,h1:100});
 // A record that does not give a seat's stack is not guessed, and the answer is still given.
 const broken=JSON.parse(fs.readFileSync(path.join(tournament.root,'state.json')));
 delete broken.lastHand.endStacks.h1;
 fs.writeFileSync(path.join(tournament.root,'state.json'),JSON.stringify(broken));
 assert.deepEqual(stacksOf(await finalOf(tournament)),{user:120,h1:null});
 // Players still in play are ranked by those stacks, not by what the open hand left in their seats.
 const flipped=JSON.parse(fs.readFileSync(path.join(tournament.root,'state.json')));
 flipped.lastHand.endStacks={user:70,h1:130};flipped.placements=[];// no seat is out: the places are recorded and the rows are ranked by the final stack
 fs.writeFileSync(path.join(tournament.root,'state.json'),JSON.stringify(flipped));
 assert.deepEqual((await finalOf(tournament)).map(row=>[row.playerId,row.stack]),[['h1',130],['user',70]]);
 // A game that ended by itself is as stored.
 const done=JSON.parse(fs.readFileSync(path.join(cash.root,'state.json')));
 done.result='completed';
 fs.writeFileSync(path.join(cash.root,'state.json'),JSON.stringify(done));
 assert.deepEqual(stacksOf(await finalOf(cash)),{user:105,h1:75});
});
