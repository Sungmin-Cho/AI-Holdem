import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../server/public/app-transport.js',import.meta.url),'utf8');
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
function fixture(request) {
  let now=0,id=0;const timers=new Map();
  const schedule=(fn,ms)=>{timers.set(++id,{at:now+ms,fn});return id;};
  const cancel=id=>timers.delete(id);
  const context={URLSearchParams,Headers,AbortController,DOMException,TextDecoderStream,Promise,Math,location:{search:''},sessionStorage:{getItem:()=>''},fetch:request,setTimeout:schedule,clearTimeout:cancel};
  vm.runInNewContext(source.replace(/^export /gm,'')+'\nthis.start=eventStream;this.recover=typeof recoverFinalSnapshot===\'function\'?recoverFinalSnapshot:null;',context);
  return {context,timers,start:()=>context.start('events',{request,schedule,cancel,random:()=>.5}),
    async advance(ms){const end=now+ms;for(;;){await flush();const rows=[...timers].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at);if(!rows.length)break;const [key,t]=rows[0];now=t.at;timers.delete(key);t.fn();}now=end;await flush();}};
}
// Work that should be over by now; one that is not fails here instead of holding the file.
const settled=async work=>{let over=false;const mark=()=>{over=true;};work.then(mark,mark);await flush();assert.ok(over,'the work is over');return work;};
const failed=(status,code)=>({ok:false,status,json:async()=>code?{code}:{}});

test('SSE retries transient 404 and 503, but only terminal response codes stop it',async()=>{
  const calls=[];const f=fixture(async()=>{calls.push(1);return calls.length===1?failed(404):calls.length===2?failed(503,'SESSION_UNAVAILABLE'):failed(409,'SESSION_INACTIVE');});
  const stream=f.start();let fatal;stream.onfatal=code=>{fatal=code;};
  await flush();assert.equal(calls.length,1);
  await f.advance(1500);assert.equal(calls.length,2);
  await f.advance(3000);assert.equal(calls.length,3);assert.equal(fatal,'SESSION_INACTIVE');
  await f.advance(60000);assert.equal(calls.length,3);stream.close();
});
test('429 waits at least five seconds; exponential retries cap at fifteen seconds',async()=>{
  let calls=0;const f=fixture(async()=>{calls++;return failed(429);});const stream=f.start();await flush();
  await f.advance(4999);assert.equal(calls,1);await f.advance(1);assert.equal(calls,2);
  await f.advance(5000);assert.equal(calls,3);await f.advance(6000);assert.equal(calls,4);
  await f.advance(12000);assert.equal(calls,5);await f.advance(15000);assert.equal(calls,6);stream.close();
});
test('watchdog aborts the current attempt and its stalled onopen before reconnect',async()=>{
  let active=0,max=0,calls=0;const signals=[];
  const f=fixture(async(_url,{signal})=>{calls++;active++;max=Math.max(max,active);signal.addEventListener('abort',()=>active--,{once:true});return {ok:true,body:new ReadableStream({start(){}})};});
  const stream=f.start();stream.onopen=({signal})=>{signals.push(signal);return new Promise(()=>{});};
  await flush();assert.equal(calls,1);await f.advance(35000);assert.equal(signals[0].aborted,true);assert.equal(active,0);
  await f.advance(1500);assert.equal(calls,2);assert.equal(max,1);stream.close();await flush();assert.equal(active,0);
});
test('heartbeat bytes reset watchdog, and gameOver data does not terminate SSE',async()=>{
  let body,calls=0;const f=fixture(async()=>{calls++;return {ok:true,body:new ReadableStream({start(controller){body=controller;}})};});
  const stream=f.start();const messages=[];stream.onmessage=e=>messages.push(JSON.parse(e.data));await flush();
  await f.advance(30000);body.enqueue(new TextEncoder().encode(':heartbeat\n\n'));await flush();
  await f.advance(30000);assert.equal(calls,1);body.enqueue(new TextEncoder().encode('data: {"view":{"gameOver":true}}\n\n'));await flush();assert.equal(messages.length,1);
  body.close();await flush();await f.advance(1500);assert.equal(calls,2);stream.close();
});
test('terminal snapshot recovery is bounded even when fetch ignores abort',async()=>{
  const f=fixture(()=>{});assert.equal(typeof f.context.recover,'function');let attempts=0;
  const work=f.context.recover({getSnapshot:()=>{attempts++;return new Promise(()=>{});},schedule:f.context.setTimeout,cancel:f.context.clearTimeout});
  await flush();await f.advance(60000);assert.equal(await work,null);assert.equal(attempts,5);
});

test('actual table onopen ignores a late snapshot from an aborted connection attempt',async()=>{
  const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const block=app.slice(app.indexOf('  es.onopen = async'),app.indexOf('  const poll = setInterval'));
  assert.ok(block.includes('openingAttempt'));
  const pending=[],rendered=[];
  const context={es:{},openingAttempt:0,ui:{sessionEnded:false},revision:0,booted:false,buffer:[],actionController:null,
    getSnapshot:()=>new Promise(resolve=>pending.push(resolve)),isSpectating:()=>true,renderSnapshot:s=>rendered.push(s.revision),
    setConn:()=>{},applyMessage:()=>{},appGameId:'test'};
  vm.runInNewContext(block,context);
  const first=new AbortController(),second=new AbortController();
  const stale=context.es.onopen({signal:first.signal});first.abort();
  const fresh=context.es.onopen({signal:second.signal});pending[1]({revision:2,view:{viewer:null}});await fresh;
  pending[0]({revision:100,view:{viewer:null}});await stale;
  assert.deepEqual(rendered,[2]);assert.equal(context.revision,2);assert.equal(context.booted,true);
});
test('actual table terminal transition locks controls before retrieving the final snapshot, without reopening SSE',async()=>{
  const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const block=app.slice(app.indexOf('  es.onopen = async'),app.indexOf('  const poll = setInterval'));
  for(const snapshot of [{revision:5,view:{gameOver:true},review:'final review'},null,'render-failure']) {
    const calls=[];const context={es:{},openingAttempt:0,ui:{sessionEnded:false},revision:1,booted:true,poll:1,
      actionController:{disconnect:()=>calls.push('disconnect')},clearInterval:()=>{},getSnapshot:()=>{},
      recoverFinalSnapshot:async()=>{calls.push('recover');return snapshot==='render-failure'?{revision:5}:snapshot;},renderSnapshot:()=>{calls.push('render');if(snapshot==='render-failure')throw Error('UI_RENDER_FAILED');},paint:()=>calls.push('paint'),paintEndedControls:()=>calls.push('ended-controls'),
      setConn:(_on,text)=>calls.push(text),appGameId:'test'};
    vm.runInNewContext(block,context);await context.es.onfatal('SESSION_INACTIVE',{signal:new AbortController().signal});
    assert.equal(context.ui.sessionEnded,true);assert.equal(calls.at(-1),'게임 종료');assert.ok(calls.includes('ended-controls'));
    assert.equal(calls.includes('render'),!!snapshot);assert.ok(calls.indexOf('recover')<calls.indexOf('paint'));assert.ok(calls.indexOf('ended-controls')<calls.indexOf('recover'));
  }
});

test('every terminal code stops retries even if the final handler throws',async()=>{
 for(const code of ['UNAUTHORIZED','STALE_GAME','SESSION_INACTIVE','NOT_SEATED']) {
  let calls=0;const f=fixture(async()=>{calls++;return failed(503,code);});const stream=f.start();
  let seen;stream.onfatal=value=>{seen=value;throw Error('render failed');};
  await flush();await f.advance(60000);assert.equal(seen,code);assert.equal(calls,1);stream.close();
 }
});
test('watchdog also bounds an unresponsive SSE fetch',async()=>{
 let calls=0;const signals=[];const f=fixture((_url,{signal})=>{calls++;signals.push(signal);return new Promise(()=>{});});
 const stream=f.start();await flush();await f.advance(35000);assert.equal(signals[0].aborted,true);
 await f.advance(1500);assert.equal(calls,2);stream.close();assert.equal(signals[1].aborted,true);
});
test('final snapshot recovery retries then succeeds, and external cancellation stops it',async()=>{
 const f=fixture(()=>{});let attempts=0;
 const work=f.context.recover({getSnapshot:async()=>{attempts++;if(attempts===1)throw Error('offline');return {view:{gameOver:true},review:'saved'};},schedule:f.context.setTimeout,cancel:f.context.clearTimeout});
 await flush();await f.advance(3000);assert.equal((await work).review,'saved');assert.equal(attempts,2);
 const controller=new AbortController();let signal;
 const cancelled=f.context.recover({signal:controller.signal,getSnapshot:input=>{signal=input.signal;return new Promise(()=>{});},schedule:f.context.setTimeout,cancel:f.context.clearTimeout});
 await flush();controller.abort();assert.equal(await cancelled,null);assert.equal(signal.aborted,true);
});

test('actual table initial snapshot failure rejects its SSE attempt and reconnects',async()=>{
 const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
 const block=app.slice(app.indexOf('  es.onopen = async'),app.indexOf('  const poll = setInterval'));
 let calls=0,snapshots=0;const f=fixture(async()=>{calls++;return {ok:true,body:new ReadableStream({start(){}})};});
 const stream=f.start();const context={es:stream,openingAttempt:0,ui:{sessionEnded:false},revision:0,booted:false,buffer:[],actionController:null,
  getSnapshot:async()=>{if(++snapshots===1)throw Error('503');return {revision:1,view:{viewer:null}};},isSpectating:()=>true,renderSnapshot(){},setConn(){},applyMessage(){},appGameId:'test',$:()=>({}),recoverFinalSnapshot(){}};
 vm.runInNewContext(block,context);
 await flush();await f.advance(1500);assert.equal(calls,2);assert.equal(context.booted,true);stream.close();
});

// #499 A: the record of an ended game (terminal=1) asks again after a failure that can pass, with the
// stream's own waits and an end, and stops at once at a refusal for good. The page's own branch is what
// runs: from the opener to the end of the branch that a record takes.
const recordBlock=()=>{
  const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const start=app.indexOf('async function openRecord('),end=app.indexOf('\nelse {\n',start);
  assert.ok(start>0&&end>start,'the record has its own opener');
  const block=app.slice(start,end);
  assert.match(block,/\nelse if \(appGameId && .*terminal/);
  return block;
};
function recordPage(answers,random=.5,prepare=()=>{}) {
  const f=fixture(()=>{}),asked=[],shown=[],elements={};
  const context={ui:{},AbortController,URLSearchParams,token:'t',appGameId:'g',location:{search:'?terminal=1'},recoverFinalSnapshot:(options)=>f.context.recover({...options,schedule:f.context.setTimeout,cancel:f.context.clearTimeout,random:()=>random}),
    TERMINAL_CODES:new Set(['UNAUTHORIZED','STALE_GAME','SESSION_INACTIVE','NOT_SEATED']),
    $:id=>elements[id]??={textContent:''},
    getSnapshot:async({signal})=>{asked.push(signal);const answer=answers[Math.min(asked.length,answers.length)-1];if(answer instanceof Error)throw answer;return answer;},
    renderSnapshot:s=>shown.push(['render',s.revision]),paintEndedControls:()=>shown.push(['controls']),
    setConn:(on,text)=>shown.push(['conn',on,text]),showBootError:text=>shown.push(['error',text])};
  prepare(context,f);
  vm.runInNewContext(`this.opened=(async()=>{${recordBlock()}\n})();`,context);
  return {f,context,asked,shown,elements};
}
const refusal=code=>Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code});
const RECORD={revision:4,view:{gameOver:true}},FAILED=['error','기록을 불러오지 못했습니다.'];

test('#499 the record page asks again after a retryable failure and then shows the record',async()=>{
  for(const failure of [refusal('RELAY_UNAVAILABLE'),refusal('NETWORK_ERROR'),new TypeError('fetch failed'),{}]) {
    const page=recordPage([failure,failure,RECORD]);
    await flush();assert.equal(page.asked.length,1);
    assert.equal(page.elements['action-status'].textContent,'기록을 불러오는 중…');
    let over=false;page.context.opened.then(()=>{over=true;});
    await page.f.advance(1499);assert.equal(page.asked.length,1);assert.equal(over,false,'the page waits for its record');
    await page.f.advance(1);assert.equal(page.asked.length,2,'the stream waits 1.5 s first');
    await page.f.advance(2999);assert.equal(page.asked.length,2);await page.f.advance(1);assert.equal(page.asked.length,3,'then 3 s');
    await settled(page.context.opened);
    assert.deepEqual(page.shown.filter(([kind])=>kind!=='conn'),[['render',4],['controls']]);
    assert.deepEqual(page.shown.at(-1),['conn',false,'게임 종료']);
    assert.equal(page.context.ui.sessionEnded,true);assert.equal(page.elements['action-status'].textContent,'종료된 게임 기록입니다.');
    await page.f.advance(120000);assert.equal(page.asked.length,3);
  }
});
test('#499 the record page and the stream spread their waits by a fifth either way',async()=>{
  // 1500 * (.8 + .4) is a hair over 1800 in floating point, so the far side is looked at 1 ms later.
  for(const [random,wait] of [[0,1200],[1,1800]]) {
    const page=recordPage([refusal('RELAY_UNAVAILABLE'),RECORD],random);
    await page.f.advance(wait-1);assert.equal(page.asked.length,1,`record ${random}`);await page.f.advance(2);assert.equal(page.asked.length,2,`record ${random}`);
    await settled(page.context.opened);
    let calls=0;const request=async()=>{calls++;return failed(503);},f=fixture(request);
    const stream=f.context.start('events',{request,schedule:f.context.setTimeout,cancel:f.context.clearTimeout,random:()=>random});
    await f.advance(wait-1);assert.equal(calls,1,`stream ${random}`);await f.advance(2);assert.equal(calls,2,`stream ${random}`);stream.close();
  }
});
test('#499 the record page stops at once at a refusal for good, and after five failures otherwise',async()=>{
  for(const code of ['UNAUTHORIZED','STALE_GAME','SESSION_INACTIVE','NOT_SEATED']) {
    const page=recordPage([refusal(code),RECORD]);await flush();await settled(page.context.opened);
    assert.equal(page.asked.length,1,code);assert.deepEqual(page.shown.filter(([kind])=>kind!=='conn'),[FAILED],code);
    await page.f.advance(120000);assert.equal(page.asked.length,1,code);
  }
  const page=recordPage([refusal('RELAY_UNAVAILABLE')]);await page.f.advance(120000);await settled(page.context.opened);
  assert.equal(page.asked.length,5);assert.deepEqual(page.shown.filter(([kind])=>kind!=='conn'),[FAILED]);
  assert.ok(page.asked.every(signal=>signal.aborted),'no attempt outlives its turn');
  // A record that cannot be drawn is not asked for again.
  const broken=recordPage([RECORD]);broken.context.renderSnapshot=()=>{throw Error('UI_RENDER_FAILED');};
  await flush();await settled(broken.context.opened);assert.equal(broken.asked.length,1);assert.deepEqual(broken.shown.at(-1),FAILED);
});
test('#499 a record request that hangs is cut after eight seconds before the next one starts',async()=>{
  const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const start=app.indexOf('async function getSnapshot('),source=app.slice(start,app.indexOf('\n}\n',start)+3);
  const page=recordPage([RECORD],.5,(context,f)=>{
    const signals=context.signals=[];
    Object.assign(context,{hintState:{capture:()=>0},hintRequests:new Map(),serverOffsetMs:0,serverClockOffset:()=>0,
      appFetch:async(_path,{signal})=>{signals.push(signal);return signals.length===1?new Promise(()=>{}):{ok:true,headers:new Headers(),json:async()=>RECORD};}});
    vm.runInNewContext(source,context);
  });
  await page.f.advance(7999);assert.deepEqual(page.context.signals.map(signal=>signal.aborted),[false]);
  await page.f.advance(1);assert.deepEqual(page.context.signals.map(signal=>signal.aborted),[true]);
  await page.f.advance(1499);assert.equal(page.context.signals.length,1);await page.f.advance(1);assert.equal(page.context.signals.length,2);
  await settled(page.context.opened);assert.deepEqual(page.shown[0],['render',4]);
});
test('#499 a repaint while the record is still being asked for opens no final screen',async()=>{
  const app=fs.readFileSync(new URL('../server/public/app.js',import.meta.url),'utf8');
  const start=app.indexOf('function finalState(view)'),source=app.slice(start,app.indexOf('\n}\n',start)+3);
  const {finalScreen}=await import('../server/public/final-summary.js');
  const context={ui:{sessionEnded:false},appGameId:'g',terminalRecord:true,finalScreen,finalHolding:()=>false};
  vm.runInNewContext(source,context);
  assert.equal(context.finalState(null).open,false);
  context.ui.sessionEnded=true;assert.deepEqual({...context.finalState(null)},{open:true,review:'absent'},'the answer opens it, with or without a table');
  // A record opened at the relay itself has no such answer to wait for, and no review on its way.
  Object.assign(context,{appGameId:null,ui:{sessionEnded:false}});
  assert.deepEqual({...context.finalState({gameOver:true})},{open:true,review:'absent'});
});
test('#499 a record whose table cannot be restored is shown as before, with the log it carries',async()=>{
  // An old game's saved screen without a projection anchor: asking again would bring the same answer.
  const page=recordPage([{revision:4,view:null,log:[{seq:1}],code:'VIEW_NOT_READY'}]);
  await flush();await settled(page.context.opened);assert.equal(page.asked.length,1);
  assert.deepEqual(page.shown,[['render',4],['controls'],['conn',false,'게임 종료']]);
});
test('#499 the end of a live table still recovers its last snapshot as before',async()=>{
  const f=fixture(()=>{});let calls=0;
  const work=f.context.recover({getSnapshot:async()=>{calls++;if(calls<3)throw refusal('SESSION_INACTIVE');return {revision:1,view:null};},schedule:f.context.setTimeout,cancel:f.context.clearTimeout});
  await flush();assert.equal(calls,1);await f.advance(2999);assert.equal(calls,1);await f.advance(1);assert.equal(calls,2);
  await f.advance(3000);assert.deepEqual(await settled(work),{revision:1,view:null});assert.equal(calls,3);
});
