import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
import {untilPremiseHolds} from './helpers/premise-retry.mjs';
import {createSessionManager} from '../tools/session-manager.js';
import {prepareGameSession} from '../tools/game-loop.js';
import {JEV_CONFIG,JEV_CONFIG_LEGACY} from '../shared/opponent-runtime.js';
import {JEV_ROLL_FORWARD_NOTICE} from '../tools/game-loop.js';
import {boundJevDiagnostics} from '../tools/jev-diagnostics.js';
const read=f=>JSON.parse(fs.readFileSync(f));
const resolver=async()=>({player:null,upper:null,notices:[]});
async function wait(fn){const deadline=Date.now()+(process.platform==='win32'?120000:15000);while(Date.now()<deadline){const r=await fn();if(r)return r;await new Promise(r=>setTimeout(r,20));}throw new Error('wait timeout');}
function payload(m,kind,extra={}){const s=m.snapshot();return {requestId:randomUUID(),expectedInstanceId:s.instanceId,expectedAppRevision:s.appRevision,expectedGameId:s.gameId,expectedSelectionVersion:s.selectionVersion,kind,...extra};}
// #320 D2: the game below was given 15 s in all to play two hands, and that was its work, not a stall:
// every decision runs engine and publish children, and on ubuntu Node 20 passing runs spent 15.2 s at
// the median on this test. The same bound now runs from the last time the game moved (its loop log
// grew, its loop or engine state was written, or the manager's state changed), so a stall still
// fails, and says what it was waiting for.
async function waitMoving(fn,moved,label,quiet=process.platform==='win32'?120000:15000){let mark=moved(),since=Date.now();for(;;){const r=await fn();if(r)return r;const now=moved();if(now!==mark){mark=now;since=Date.now();}if(Date.now()-since>quiet)throw new Error(`wait timeout: ${label} (nothing moved for ${quiet} ms)`);await new Promise(r=>setTimeout(r,20));}}
async function command(m,kind,extra){const row=m.command(payload(m,kind,extra));return wait(()=>{const r=m.receipt(row.requestId);return r.status!=='accepted'?r:null;});}
test('app journals pinned JEV, pauses, ends without key and restarts with same descriptor', {timeout:process.platform==='win32'?180000:30000},async t=>{
 const oldKey=process.env.TYPESAFE_API_KEY,oldFetch=globalThis.fetch;process.env.TYPESAFE_API_KEY='synthetic';
 globalThis.fetch=async(url,opts)=>{
  if(String(url).startsWith('https://api.typesafe.ai/')){const body=JSON.parse(opts.body);const keys=Object.keys(body.questions.action.criteria),choice=keys.includes('check')?'check':'call';return new Response(JSON.stringify({model:JEV_CONFIG.model,answers:{action:{type:'choice',choice,confidence:1,probabilities:Object.fromEntries(keys.map(k=>[k,Number(k===choice)]))}}}),{headers:{'content-type':'application/json'}});}return oldFetch(url,opts);
 };
 const root=createOwnedTempDir('jev-session'),m=createSessionManager({storeDir:root,resolver});
 t.after(async()=>{await m.close();globalThis.fetch=oldFetch;if(oldKey===undefined)delete process.env.TYPESAFE_API_KEY;else process.env.TYPESAFE_API_KEY=oldKey;});await m.initialize();
 const started=await command(m,'start',{setup:{opponentRuntime:'jev',aiCount:1,hands:2,pace:'instant'}});assert.equal(started.status,'succeeded');assert.deepEqual(started.jevConfig,JEV_CONFIG);
 const first=m.current.gameId;assert.deepEqual(read(path.join(m.current.sessionDir,'state.json')).config.jev,JEV_CONFIG);
 assert.equal((await command(m,'pause')).status,'succeeded');delete process.env.TYPESAFE_API_KEY;
 assert.equal((await command(m,'end')).status,'succeeded');process.env.TYPESAFE_API_KEY='synthetic';
 const restarted=await command(m,'restart');assert.equal(restarted.status,'succeeded');assert.deepEqual(restarted.jevConfig,JEV_CONFIG);assert.notEqual(m.current.gameId,first);
 assert.deepEqual(read(path.join(m.current.sessionDir,'state.json')).config.jev,JEV_CONFIG);
});
test('AI-zero JEV preparation never runs provider preflight',async t=>{
 const root=createOwnedTempDir('jev-zero');let calls=0;
 const result=await prepareGameSession({storeDir:root,opponentRuntime:'jev',ai:0,participants:[{playerId:'h1',participantId:'part-1',name:'Guest'}],mode:'cash-training',port:0},
 {resolver,loopOptions:{controlProtocolVersion:1,jevPreflight:()=>{calls++;throw new Error('must not run');}}});
 t.after(()=>result.loop.requestStop());assert.equal(calls,0);
});
test('engine rejects unsupported descriptor, oversize and symlink before existing state mutation',()=>{
 const root=createOwnedTempDir('jev-config');const cli=(...args)=>execFileSync(process.execPath,['engine/cli.js',...args,'--game-dir',root],{stdio:['ignore','pipe','pipe']});
 cli('init','--ai','1');const before=fs.readFileSync(path.join(root,'state.json'));
 const file=path.join(root,'config.json');for(const value of [{...JEV_CONFIG,model:'latest'},{...JEV_CONFIG,extra:true}]){
  fs.writeFileSync(file,JSON.stringify(value));assert.throws(()=>cli('init','--ai','1','--opponent-runtime','jev','--jev-config-file',file));assert.deepEqual(fs.readFileSync(path.join(root,'state.json')),before);
 }
 fs.writeFileSync(file,' '.repeat(4097));assert.throws(()=>cli('init','--ai','1','--opponent-runtime','jev','--jev-config-file',file));
 fs.writeFileSync(file,JSON.stringify(JEV_CONFIG));assert.throws(()=>cli('init','--ai','1','--opponent-runtime','policy','--jev-config-file',file));
 if(process.platform!=='win32'){const link=path.join(root,'link.json');fs.symlinkSync(file,link);assert.throws(()=>cli('init','--ai','1','--opponent-runtime','jev','--jev-config-file',link));}
 assert.deepEqual(fs.readFileSync(path.join(root,'state.json')),before);
});
test('private diagnostics count/bytes never exceed app reader budget; dropped is cumulative',()=>{
 const entries=Array.from({length:6000},(_,i)=>({decisionId:`d-${i}`,probabilities:{check:0.57,raise_to_150:0.43},model:JEV_CONFIG.model,confidence:0.1}));
 const state={metrics:'x'.repeat(1850000),jevDiagnostics:{schemaVersion:1,entries,dropped:9}};boundJevDiagnostics(state);
 assert.ok(state.jevDiagnostics.entries.length<5000);assert.equal(state.jevDiagnostics.entries.length+state.jevDiagnostics.dropped,6009);
 assert.ok(Buffer.byteLength(JSON.stringify(state))<2*1024*1024-60000);assert.equal(state.jevDiagnostics.entries.at(-1).decisionId,'d-5999');
});
test('unsupported JEV version preserves records and still permits explicit app End', {timeout:process.platform==='win32'?300000:30000},async t=>{
 const oldKey=process.env.TYPESAFE_API_KEY;process.env.TYPESAFE_API_KEY='synthetic';
 const root=createOwnedTempDir('jev-invalid-resume');let m=createSessionManager({storeDir:root,resolver});
 t.after(async()=>{await m.close();if(oldKey===undefined)delete process.env.TYPESAFE_API_KEY;else process.env.TYPESAFE_API_KEY=oldKey;});
 await m.initialize();assert.equal((await command(m,'start',{setup:{opponentRuntime:'jev',aiCount:1,pace:'slow'}})).status,'succeeded');
 await m.close();const file=path.join(m.current.sessionDir,'state.json'),engine=read(file);engine.config.jev.model='unsupported-model';fs.writeFileSync(file,JSON.stringify(engine));
 const unsupportedBytes=fs.readFileSync(file);
 m=createSessionManager({storeDir:root,resolver});await m.initialize();
 assert.equal((await command(m,'resume')).status,'failed');assert.deepEqual(fs.readFileSync(file),unsupportedBytes);assert.equal(m.snapshot().error,'JEV_CONFIG_UNSUPPORTED');assert.ok(m.snapshot().allowedCommands.includes('end'));
 assert.equal((await command(m,'end')).status,'succeeded');assert.equal(read(file).config.jev.model,'unsupported-model');assert.equal(read(file).result,'abort');
});
const V1=JEV_CONFIG_LEGACY[0],V2=JEV_CONFIG_LEGACY[1];
const loopLog=dir=>fs.existsSync(path.join(dir,'loop.log'))?fs.readFileSync(path.join(dir,'loop.log'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
const rolledLogs=dir=>loopLog(dir).filter(r=>r.event==='jev-config-rolled-forward');
function oneHotFetch(){
 const oldFetch=globalThis.fetch;
 globalThis.fetch=async(url,opts)=>{
  if(String(url).startsWith('https://api.typesafe.ai/')){const body=JSON.parse(opts.body);const keys=Object.keys(body.questions.action.criteria),choice=keys.includes('check')?'check':'call';return new Response(JSON.stringify({model:JEV_CONFIG.model,answers:{action:{type:'choice',choice,confidence:1,probabilities:Object.fromEntries(keys.map(k=>[k,Number(k===choice)]))}}}),{headers:{'content-type':'application/json'}});}return oldFetch(url,opts);
 };
 return ()=>{globalThis.fetch=oldFetch;};
}
async function jevApp(t,label,setup={}){
 const oldKey=process.env.TYPESAFE_API_KEY;process.env.TYPESAFE_API_KEY='synthetic';const restoreFetch=oneHotFetch();
 const root=createOwnedTempDir(label);const box={m:createSessionManager({storeDir:root,resolver})};
 t.after(async()=>{await box.m.close();restoreFetch();if(oldKey===undefined)delete process.env.TYPESAFE_API_KEY;else process.env.TYPESAFE_API_KEY=oldKey;});
 await box.m.initialize();assert.equal((await command(box.m,'start',{setup:{opponentRuntime:'jev',aiCount:1,pace:'slow',...setup}})).status,'succeeded');
 box.dir=box.m.current.sessionDir;
 box.reopen=async()=>{await box.m.close();box.m=createSessionManager({storeDir:root,resolver});await box.m.initialize();return box.m;};
 return box;
}
// Rewrites a freshly started v2 store as if v1 code had created it.
function downgradeToV1(dir,entries){
 const engine=read(path.join(dir,'state.json'));engine.config.jev={...V1};fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(engine));
 const loop=read(path.join(dir,'loop-state.json'));loop.jev={...V1};loop.jevDiagnostics={schemaVersion:1,entries,dropped:0};
 delete loop.jevRolledForward;fs.writeFileSync(path.join(dir,'loop-state.json'),JSON.stringify(loop));
}
const v1Entry={decisionId:'d-0-preflop-0',generation:1,actor:'seat_1',model:'jev-1.13.0',confidence:1,probabilitySum:1,probabilities:{fold:0,call:1},usage:null,
 questionVersion:'poker-choice-v1',candidateVersion:'legal-menu-v1',projectionVersion:1};
async function actHost(dir){
 const lock=read(path.join(dir,'lock.json'));const res=await fetch(`http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`);const legal=(await res.json()).view?.legal;
 if(legal?.toAct==='user')await fetch(`http://127.0.0.1:${lock.port}/api/action?token=${lock.sessionToken}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({decisionId:legal.decisionId,action:legal.canCheck?'check':'call'})});
}
test('known v1 store rolls forward once on resume; engine descriptor and old entries stay', {timeout:process.platform==='win32'?300000:60000},async t=>{
 const box=await jevApp(t,'jev-roll-forward');await box.reopen();downgradeToV1(box.dir,[v1Entry]);
 const engineV1=read(path.join(box.dir,'state.json'));
 let m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
 const first=read(path.join(box.dir,'loop-state.json'));
 assert.deepEqual(first.jev,JEV_CONFIG);assert.deepEqual(first.jevRolledForward.from,V1);assert.ok(Number.isFinite(Date.parse(first.jevRolledForward.at)));
 assert.equal(first.notices.filter(n=>n===JEV_ROLL_FORWARD_NOTICE).length,1);
 const logs=rolledLogs(box.dir);assert.equal(logs.length,1);
 assert.deepEqual(logs[0].from,{questionVersion:'poker-choice-v1',candidateVersion:'legal-menu-v1',projectionVersion:1});
 assert.deepEqual(logs[0].to,{questionVersion:'poker-choice-v3',candidateVersion:'legal-menu-v3',projectionVersion:2,selectionVersion:'class-sample-v2'});
 const engine=read(path.join(box.dir,'state.json'));assert.deepEqual(engine.config.jev,V1);assert.equal(Object.hasOwn(engine,'jevRolledForward'),false);
 assert.equal(engine.handNo>=engineV1.handNo,true);assert.deepEqual(first.jevDiagnostics.entries[0],v1Entry);
 // The next AI decision is recorded under the current versions, beside the v1 entry.
 await wait(async()=>{await actHost(box.dir);return read(path.join(box.dir,'loop-state.json')).jevDiagnostics.entries.length>1;});
 const entries=read(path.join(box.dir,'loop-state.json')).jevDiagnostics.entries;
 assert.deepEqual(entries[0],v1Entry);assert.equal(entries.at(-1).questionVersion,'poker-choice-v3');assert.equal(entries.at(-1).selectionVersion,'class-sample-v2');
 assert.equal(entries.at(-1).selection.rule,'class-sample-v2');
 assert.ok(entries.at(-1).selection);
 // A second resume keeps the marker, its time, one notice and one log line.
 assert.equal((await command(m,'pause')).status,'succeeded');m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
 const second=read(path.join(box.dir,'loop-state.json'));
 assert.deepEqual(second.jevRolledForward,first.jevRolledForward);assert.equal(second.notices.filter(n=>n===JEV_ROLL_FORWARD_NOTICE).length,1);
 assert.equal(rolledLogs(box.dir).length,1);assert.deepEqual(read(path.join(box.dir,'state.json')).config.jev,V1);
 // Same-setup restart is a new game on the current descriptor, without a marker.
 assert.equal((await command(m,'pause')).status,'succeeded');assert.equal((await command(m,'end')).status,'succeeded');
 const restarted=await command(m,'restart');assert.equal(restarted.status,'succeeded');assert.deepEqual(restarted.jevConfig,JEV_CONFIG);
 assert.deepEqual(read(path.join(m.current.sessionDir,'state.json')).config.jev,JEV_CONFIG);
 assert.equal(Object.hasOwn(read(path.join(m.current.sessionDir,'loop-state.json')),'jevRolledForward'),false);
});
// #234: a v2-born store, and a v1-born store already rolled to v2, both move to v3 once.
test('v2 stores (born v2, or v1 already rolled to v2) roll forward to v3 once', {timeout:process.platform==='win32'?300000:60000},async t=>{
 for(const [label,born] of [['born-v2',V2],['v1-then-v2',V1]])await t.test(label,async st=>{
  const box=await jevApp(st,`jev-roll-v3-${label}`);await box.reopen();
  const engine=read(path.join(box.dir,'state.json'));engine.config.jev={...born};fs.writeFileSync(path.join(box.dir,'state.json'),JSON.stringify(engine));
  const loop=read(path.join(box.dir,'loop-state.json'));loop.jev={...V2};
  if(born===V1)loop.jevRolledForward={from:{...V1},at:'2026-09-23T00:00:00.000Z'};else delete loop.jevRolledForward;
  fs.writeFileSync(path.join(box.dir,'loop-state.json'),JSON.stringify(loop));
  const m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
  const after=read(path.join(box.dir,'loop-state.json'));
  assert.deepEqual(after.jev,JEV_CONFIG);assert.deepEqual(after.jevRolledForward.from,V2,'the marker names the latest transition');
  assert.equal(after.notices.filter(n=>n===JEV_ROLL_FORWARD_NOTICE).length,1);
  assert.deepEqual(rolledLogs(box.dir).at(-1).from,{questionVersion:'poker-choice-v2',candidateVersion:'legal-menu-v2',projectionVersion:2,selectionVersion:'class-sample-v1'});
  assert.deepEqual(read(path.join(box.dir,'state.json')).config.jev,born,'the engine keeps its birth descriptor');
 });
});
test('pending-free v1 store keeps a single marker across resumes; a failed marker write is redone', {timeout:process.platform==='win32'?300000:60000},async t=>{
 const box=await jevApp(t,'jev-roll-crash');await box.reopen();downgradeToV1(box.dir,[]);
 const target=path.join(box.dir,'loop-state.json'),original=fs.renameSync;let failed=0;
 fs.renameSync=function(from,to,...rest){
  if(to===target&&!failed&&JSON.parse(fs.readFileSync(from,'utf8')).jevRolledForward){failed++;throw Object.assign(new Error('injected marker write failure'),{code:'EIO'});}
  return original.call(this,from,to,...rest);
 };
 let m;
 try{m=await box.reopen();assert.equal((await command(m,'resume')).status,'failed');}finally{fs.renameSync=original;}
 assert.equal(failed,1);assert.equal(rolledLogs(box.dir).length,1);
 const crashed=read(target);assert.equal(Object.hasOwn(crashed,'jevRolledForward'),false);assert.deepEqual(crashed.jev,V1);
 m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
 const first=read(target);assert.deepEqual(first.jev,JEV_CONFIG);assert.deepEqual(first.jevRolledForward.from,V1);assert.equal(rolledLogs(box.dir).length,2);
 assert.equal(first.notices.filter(n=>n===JEV_ROLL_FORWARD_NOTICE).length,1);
 assert.equal((await command(m,'pause')).status,'succeeded');m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
 const second=read(target);assert.deepEqual(second.jevRolledForward,first.jevRolledForward);assert.equal(rolledLogs(box.dir).length,2);
 assert.equal(second.notices.filter(n=>n===JEV_ROLL_FORWARD_NOTICE).length,1);
});
test('current-born JEV and non-JEV stores record no roll-forward on resume', {timeout:process.platform==='win32'?300000:60000},async t=>{
 const box=await jevApp(t,'jev-v2-resume');let m=await box.reopen();assert.equal((await command(m,'resume')).status,'succeeded');
 const ls=read(path.join(box.dir,'loop-state.json'));assert.equal(Object.hasOwn(ls,'jevRolledForward'),false);
 assert.equal(ls.notices.includes(JEV_ROLL_FORWARD_NOTICE),false);assert.equal(rolledLogs(box.dir).length,0);
 const root=createOwnedTempDir('policy-resume');let p=createSessionManager({storeDir:root,resolver});t.after(async()=>{await p.close();});await p.initialize();
 assert.equal((await command(p,'start',{setup:{opponentRuntime:'policy',aiCount:1,pace:'slow'}})).status,'succeeded');
 const dir=p.current.sessionDir;await p.close();p=createSessionManager({storeDir:root,resolver});await p.initialize();
 assert.equal((await command(p,'resume')).status,'succeeded');
 const policy=read(path.join(dir,'loop-state.json'));
 for(const key of ['jev','jevRolledForward','jevDiagnostics'])assert.equal(Object.hasOwn(policy,key),false,key);
 assert.equal((policy.notices??[]).includes(JEV_ROLL_FORWARD_NOTICE),false);assert.equal(rolledLogs(dir).length,0);
});
const CANARY=0.4321;
const FORBIDDEN=[/0\.4321/,/probabilities/,/classMass/,/selectedKey/,/"selection"\s*:/,/apiChoice/,/"unit"\s*:/];
// #475: while a game is played, a read through the app's relay proxy can be refused with 503 RELAY_UNAVAILABLE on any of
// its channels, host and seated and spectator alike: the proxy re-proves the relay on every request (tools/relay-access.js,
// #270) and reads the engine's state.json to do it, which the loop replaces (rename) at every step — a request that meets
// the replacement can be refused, and by the proxy's own contract is retryable (the cause of the refusal is not told to the
// client; the reasons of tools/relay-access.js all say the relay could not be proved for this request, and the request
// may be made again). That is not what this test is about (what the channels carry), so a read refused so — the body is
// exactly {"code":"RELAY_UNAVAILABLE"} and the game was played before and after — is read again at once, three reads in
// all, then the test fails with what each said. Any other answer is judged at once.
async function readLiveOnce({kind,url,headers,fetchFn}){
 if(kind==='snapshot'){const res=await fetchFn(`${url}/snapshot`,{headers});return {status:res.status,text:await res.text()};}
 const ac=new AbortController();
 try{
  const res=await fetchFn(`${url}/events`,{headers,signal:ac.signal});
  if(res.status!==200)return {status:res.status,text:await res.text()};
  const reader=res.body.getReader(),decoder=new TextDecoder();let text='';const deadline=Date.now()+10000;
  while(!/(^|\n)data:.*\n\n/.test(text)&&Date.now()<deadline){const {value,done}=await reader.read();if(done)break;text+=decoder.decode(value,{stream:true});}
  return {status:200,text};
 }finally{ac.abort();}
}
async function readLive({kind,url,headers,name,state,fetchFn=(...args)=>globalThis.fetch(...args)}){
 const outcome=await untilPremiseHolds(async run=>{
  if(run>1)await new Promise(r=>setImmediate(r));
  const before=state(),got=await readLiveOnce({kind,url,headers,fetchFn}),after=state();
  // The refusal itself, as the proxy writes it and nothing more (a body that says more is judged), of a game played throughout.
  let exact=false;try{exact=got.status===503&&assert.deepEqual(JSON.parse(got.text),{code:'RELAY_UNAVAILABLE'})===undefined;}catch{exact=false;}
  const refused=exact&&before==='playing'&&after==='playing';
  return {ok:got.status===200,premise:!refused,status:got.status,text:got.text,detail:`${name} ${kind} ${got.status} ${got.status===200?'':got.text.slice(0,120)} while the game was ${before} (then ${after})`};
 },{what:`${name} ${kind}`});
 assert.equal(outcome.status,200,`${outcome.detail}${outcome.unmet.length?` (after ${outcome.unmet.join(' | ')})`:''}`);
 if(kind==='events')assert.match(outcome.text,/(^|\n)data:/,`no SSE frame from ${url}`);
 return {text:outcome.text,reads:outcome.run};
}
async function canaryRun(t,{refuseOnce=false}={}){
 const {startAppServer}=await import('../tools/app-server.js');
 const TOKEN='c'.repeat(64),oldKey=process.env.TYPESAFE_API_KEY,oldFetch=globalThis.fetch;process.env.TYPESAFE_API_KEY='synthetic';
 globalThis.fetch=async(url,opts)=>{
  if(!String(url).startsWith('https://api.typesafe.ai/'))return oldFetch(url,opts);
  const keys=Object.keys(JSON.parse(opts.body).questions.action.criteria);
  const probabilities=Object.fromEntries(keys.map((k,i)=>[k,i===0?1-CANARY:i===1?CANARY:0]));
  return new Response(JSON.stringify({model:JEV_CONFIG.model,answers:{action:{type:'choice',choice:keys[0],confidence:0.1,probabilities}}}),{headers:{'content-type':'application/json'}});
 };
 const storeDir=createOwnedTempDir('jev-canary'),m=createSessionManager({storeDir,resolver});
 let app;t.after(async()=>{await app?.close();await m.close();globalThis.fetch=oldFetch;if(oldKey===undefined)delete process.env.TYPESAFE_API_KEY;else process.env.TYPESAFE_API_KEY=oldKey;});
 await m.initialize();app=await startAppServer({manager:m,token:TOKEN,storeDir,port:0,publicPort:0});
 const host={authorization:`Bearer ${TOKEN}`,'content-type':'application/json'},pub=`http://127.0.0.1:${app.publicPort}`;
 const opened=await fetch(`${app.origin}/api/room`,{method:'POST',headers:host,body:JSON.stringify({op:'open',hostName:'Host',totalSeats:3,actionTimeoutSec:60})});
 const room=await opened.json();assert.equal(opened.status,200,JSON.stringify(room));
 const join=async name=>{const res=await fetch(`${pub}/api/join`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:room.joinCode,name})});const body=await res.json();assert.equal(res.status,200,JSON.stringify(body));return body.participantToken;};
 const seated=await join('Guest');
 const started=await command(m,'start',{setup:{mode:'cash-training',totalSeats:3,opponentRuntime:'jev',hints:'off',dealBias:'off',hands:2,pace:'instant'}});
 assert.equal(started.status,'succeeded',JSON.stringify(started));
 const watcher=await join('Watcher');
 const gameId=m.current.gameId,dir=m.current.sessionDir,epoch=()=>m.snapshot().gameEpoch;
 const hostGame=()=>({...host,'x-game-epoch':epoch()}),as=token=>({authorization:`Bearer ${token}`,'x-game-epoch':epoch()});
 assert.equal((await (await fetch(`${pub}/api/p/state`,{headers:as(watcher)})).json()).me.roomRole,'spectator');
 const ls=()=>read(path.join(dir,'loop-state.json'));
 const mark=(name,key)=>{try{return fs.statSync(path.join(dir,name))[key];}catch{return null;}};
 const moved=()=>`${m.snapshot().state}:${mark('loop.log','size')}:${mark('loop-state.json','mtimeMs')}:${mark('state.json','mtimeMs')}`;
 const canaryStored=()=>ls().jevDiagnostics?.entries?.some(e=>Object.values(e.probabilities).includes(CANARY)&&e.selection);
 const act=async()=>{
  if(m.snapshot().state!=='playing')return;
  for(const [base,headers,seat] of [[`${app.origin}/api/game/${gameId}`,hostGame(),'user'],[`${pub}/api/p/game/${gameId}`,as(seated),'h1']]){
   const res=await fetch(`${base}/snapshot`,{headers});if(res.status!==200)continue;const legal=(await res.json()).view?.legal;
   if(legal?.toAct===seat)await fetch(`${base}/action`,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({decisionId:legal.decisionId,action:legal.canCheck?'check':'call'})});
  }
 };
 // Positive first: the canary is stored privately and its decision was accepted.
 await waitMoving(async()=>{await act();return canaryStored()&&ls().metrics.some(x=>x.outcome==='jev_accepted');},moved,'the canary decision');
 const live={admin:JSON.stringify(m.snapshot()),app:await (await fetch(`${app.origin}/api/app`,{headers:host})).text()};
 const state=()=>m.snapshot().state,reads={};
 let refusals=0;
 // The seam (#475): the proxy's read of state.json is refused once, as when the loop replaced it just then.
 const refuseNextStateRead=()=>{
  const real=fs.lstatSync;let spent=false;
  const mocked=t.mock.method(fs,'lstatSync',function lstatSeen(file,...rest){
   if(!spent&&path.resolve(String(file))===path.join(dir,'state.json')&&new Error().stack.includes('relay-access.js')){spent=true;refusals++;throw Object.assign(new Error('state.json is being replaced'),{code:'EIO'});}
   return real.call(this,file,...rest);
  });
  return ()=>mocked.mock.restore();
 };
 for(const [name,url,headers] of [['host',`${app.origin}/api/game/${gameId}`,hostGame()],['seated',`${pub}/api/p/game/${gameId}`,as(seated)],['spectator',`${pub}/api/p/game/${gameId}`,as(watcher)]]){
  const unarm=refuseOnce&&name==='spectator'?refuseNextStateRead():()=>{};
  try{const got=await readLive({kind:'snapshot',url,headers,name,state});live[`${name}-snapshot`]=got.text;reads[`${name}-snapshot`]=got.reads;}finally{unarm();}
  const sse=await readLive({kind:'events',url,headers,name,state});live[`${name}-events`]=sse.text;
 }
 if(refuseOnce){assert.equal(refusals,1,'the refusal was injected once');assert.ok(reads['spectator-snapshot']>=2,`and the refused read was read again (${reads['spectator-snapshot']} reads)`);}
 else assert.ok(Object.values(reads).every(n=>n>=1));
 const lock=read(path.join(dir,'lock.json'));
 live.relay=await (await fetch(`http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`)).text();
 await waitMoving(async()=>{await act();return ['completed','ended'].includes(m.snapshot().state);},moved,'the end of the game');
 const done={};
 for(const [name,url,headers] of [['host',`${app.origin}/api/game/${gameId}`,hostGame()],['seated',`${pub}/api/p/game/${gameId}`,as(seated)],['spectator',`${pub}/api/p/game/${gameId}`,as(watcher)]]){
  const snap=await fetch(`${url}/snapshot`,{headers});assert.equal(snap.status,200,`${name} final snapshot`);done[`${name}-final`]=await snap.text();
  const summary=await fetch(`${url}/summary`,{headers});assert.equal(summary.status,200,`${name} summary`);done[`${name}-summary`]=await summary.text();
 }
 assert.ok(fs.readdirSync(path.join(dir,'hands')).some(n=>/^hand-.*\.json$/.test(n)));
 assert.match(done['host-final'],/handReplays|history/);
 const out=path.join(createOwnedTempDir('jev-canary-export'),'session.json');
 execFileSync(process.execPath,['tools/export-hh.js','--game-dir',dir,'--out',out]);done.export=fs.readFileSync(out,'utf8');
 execFileSync(process.execPath,['tools/export-hh.js','--game-dir',dir,'--format','pokerstars','--out',out+'.txt']);done.pokerstars=fs.readFileSync(out+'.txt','utf8');
 assert.ok(JSON.parse(done.export).hands.length>=1);
 // Positive control: every forbidden pattern does occur in the private loop-state.
 const privateText=fs.readFileSync(path.join(dir,'loop-state.json'),'utf8');for(const pattern of FORBIDDEN)assert.match(privateText,pattern);
 for(const [name,text] of Object.entries({...live,...done}))for(const pattern of FORBIDDEN)assert.doesNotMatch(text,pattern,`${name} leaks ${pattern}`);
 const log=fs.readFileSync(path.join(dir,'loop.log'),'utf8');for(const pattern of FORBIDDEN)assert.doesNotMatch(log,pattern,`loop.log leaks ${pattern}`);
}
const CANARY_TIMEOUT=process.platform==='win32'?300000:90000;
test('private JEV values never reach host, participant, spectator, summary, export or replay channels', {timeout:CANARY_TIMEOUT},t=>canaryRun(t));
// #475, deterministically: the same game with one read of the spectator's snapshot refused as the proxy refuses a request that
// meets the loop's replacement of state.json. The read is read again and the channels are searched all the same.
test('#475 a spectator read refused with 503 RELAY_UNAVAILABLE while the game is played is read again, and the channels still carry no private JEV value', {timeout:CANARY_TIMEOUT},t=>canaryRun(t,{refuseOnce:true}));

// #475: what a refused live read costs, on any platform.
test('#475 a live read is read again only for the proxy\'s retryable refusal of a game that is played, three reads in all', async()=>{
 const answer=(status,body)=>()=>new Response(typeof body==='string'?body:JSON.stringify(body),{status});
 const script=(...steps)=>{const calls=[];return {calls,fetchFn:async()=>{const step=steps[calls.length];calls.push(step.name);return step();}};};
 const refused=Object.assign(answer(503,{code:'RELAY_UNAVAILABLE'}),{});
 const ok=answer(200,{view:{}});
 const read=(seen,state='playing')=>readLive({kind:'snapshot',url:'http://x/y',headers:{},name:'spectator',state:()=>state,fetchFn:seen.fetchFn});
 // Refused once, then served: the second read is the one that counts.
 let seen=script(refused,ok);
 assert.equal((await read(seen)).reads,2);assert.equal(seen.calls.length,2);
 // Refused every time: it fails after three reads, with what they said — not skipped, not passed.
 seen=script(refused,refused,refused,ok);
 await assert.rejects(read(seen),/the premise did not hold in 3 runs \(it is not skipped\).*RELAY_UNAVAILABLE.*while the game was playing/s);
 assert.equal(seen.calls.length,3);
 // A game that left `playing` while the read was made is not retried, though the read says the same.
 let states=['playing','finalizing'];seen=script(refused,ok);
 await assert.rejects(readLive({kind:'snapshot',url:'http://x/y',headers:{},name:'spectator',state:()=>states.shift()??'finalizing',fetchFn:seen.fetchFn}),/spectator snapshot 503/);
 assert.equal(seen.calls.length,1);
 // Anything else is the product's answer, judged at once: a view that is not ready, a stale game, a refusal of a game that is over.
 for(const [label,step,state] of [['view not ready',answer(503,{code:'VIEW_NOT_READY'}),'playing'],['stale game',answer(409,{code:'STALE_GAME'}),'playing'],['unavailable after the game ended',refused,'finalizing'],['unavailable without a code',answer(503,'down'),'playing'],['unavailable with more than its code',answer(503,{code:'RELAY_UNAVAILABLE',probabilities:[0.4321]}),'playing']]){
  seen=script(step,ok);
  await assert.rejects(read(seen,state),/spectator snapshot (503|409)/,label);
  assert.equal(seen.calls.length,1,`${label}: not read again`);
 }
});

test('#320 D2: the JEV game wait fails only when nothing moved for its quiet period', async () => {
 let ticks=0;
 // Moving on every check, it waits past several quiet periods until the condition holds.
 const started=Date.now();
 assert.equal(await waitMoving(()=>Date.now()-started>400?'done':null,()=>ticks++,'moving',100),'done');
 // Nothing moving, it fails after one quiet period and names what it waited for.
 await assert.rejects(waitMoving(()=>null,()=>'still','the stalled step',100),/wait timeout: the stalled step \(nothing moved for 100 ms\)/);
});
