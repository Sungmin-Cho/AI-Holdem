import {finishJourney,selfTestJourney,cleanupJourney} from './journey-exit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {startAppService} from '../../tools/app-service.js';
import {inspectStudyService,stopStudyService} from '../../tools/study-service.js';
import {createBrowserWorkspace,runOwnedCommand,hashTree} from '../helpers/learning-browser-fixture.mjs';
export const requiredJourneyChecks=['jev-selection','soft-cancel','retry-no-fresh-session','end-without-key','private-diagnostics','user-store-unchanged','owned-cleanup'];
export async function runJevJourney(outDir){
 const workspace=createBrowserWorkspace(),root=workspace.root,userStore=path.resolve('game'),before=hashTree(userStore),checks=[];
 const session=`jev-recovery-${randomUUID()}`,originalFetch=globalThis.fetch,originalKey=process.env.TYPESAFE_API_KEY;let app,failure,calls=0;
 // Milliseconds since the journey started (monotonic), per browser command, cancel step and failure:
 // the evidence that places a failed cancel (result.json, the cancel assertion).
 const started=performance.now(),since=at=>Math.round(performance.now()-at),timeline=[],mark=(event,detail={})=>timeline.push({ms:since(started),event,...detail});
 fs.mkdirSync(outDir,{recursive:true});
 const browser=async args=>{const at=performance.now(),r=await runOwnedCommand('npx',['--yes','--prefer-offline','agent-browser@0.36.0','--session',session,'--json',...args],{timeoutMs:45000});mark('browser',{cmd:args[0],...(args[0]==='click'?{target:args[1]}:{}),tookMs:since(at),exitCode:r.exitCode});assert.equal(r.exitCode,0,`browser ${args[0]} failed`);const d=JSON.parse(r.stdout);assert.notEqual(d.success,false);return d.data;};
 const evaluate=async expr=>{const d=await browser(['eval',expr]);return d?.result??d;};
 const wait=async(fn,label)=>{const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw new Error(`JEV recovery browser timeout: ${label}`);};
 // agent-browser 0.36 clicks a CSS selector without waiting for it to show: a hidden element's empty
 // box resolves to (0,0), and when the element there contains it (the lobby header holds
 // #interrupt-decision) the click lands on that element and still reports success. The lobby draws
 // its controls from a 1 s poll, so click a control only once the page shows and enables it (#370).
 const shown=selector=>evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});return !!n&&!n.hidden&&!n.disabled&&n.getClientRects().length>0;})()`);
 const click=async selector=>{await wait(()=>shown(selector),`${selector} shown`);await browser(['click',selector]);};
 // The check is the user's cancel, so the decision's hard deadline is the budget's maximum (1 h,
 // shared/player-budget.js), past the UI job's 30-minute limit: however slow the runner, the deadline
 // cannot end the decision before the cancel does. No step waits for it; closing the app aborts the
 // held request.
 const hardMs=3600000;
 // Evidence only: the record's startedAt is wall-clock while the loop's deadline timer is monotonic.
 const deadlineLeftMs=()=>{try{const p=app.manager.session?.loop?.pendingDecision;return p?.startedAt&&Number.isFinite(p.budget?.hardMs)?Date.parse(p.startedAt)+p.budget.hardMs-Date.now():null;}catch{return null;}};
 process.env.TYPESAFE_API_KEY='synthetic-browser-test';
 globalThis.fetch=async(url,options)=>{
  if(!String(url).startsWith('https://api.typesafe.ai/'))return originalFetch(url,options);
  calls++;
  if(calls===1)return new Promise((resolve,reject)=>{options.signal.addEventListener('abort',()=>reject(new DOMException('synthetic abort','AbortError')),{once:true});});
  const request=JSON.parse(options.body),keys=Object.keys(request.questions.action.criteria),choice=keys.includes('check')?'check':keys.includes('call')?'call':keys[0];
  return new Response(JSON.stringify({model:'jev-1.13.0',answers:{action:{type:'choice',choice,confidence:1,probabilities:Object.fromEntries(keys.map(k=>[k,Number(k===choice)]))}}}),{headers:{'content-type':'application/json'}});
 };
 try {
  app=await startAppService(root,{resolver:async()=>({player:null,upper:null,notices:[]})});app.manager.setPrefill({aiCount:2,hands:2,pace:'instant',playerSoftMs:100,playerHardMs:hardMs});
  await browser(['open',app.url]);await browser(['snapshot','-i']);await wait(()=>evaluate("document.querySelector('#status').textContent==='로비'"),'lobby');
  // TEMPORARY #370 reproduction (removed before merge): until the journey lifts it, the lobby's
  // /api/app replies hide the decision's soft wait, so the lobby keeps #interrupt-decision hidden
  // whoever acts first, the state a fast runner can reach before the lobby's next poll.
  await evaluate("(()=>{const f=window.fetch;window.__hideSoftWait=true;window.fetch=async(u,o)=>{const r=await f(u,o);if(String(u)!=='/api/app'||!window.__hideSoftWait)return r;const d=await r.clone().json();if(d?.pendingDecision)d.pendingDecision={...d.pendingDecision,softWait:false};return new Response(JSON.stringify(d),{status:r.status,headers:{'content-type':'application/json'}});};return true;})()");
  await evaluate("document.querySelector('details').open=true");await browser(['snapshot','-i']);await browser(['select','[name=opponentRuntime]','jev']);await click('#start');
  await wait(()=>app.manager.snapshot().state==='playing','playing');checks.push('jev-selection');await browser(['snapshot','-i']);
  // Whether a cancel reached the loop's handler and what the handler returned (a request the server
  // refuses before the handler leaves no entry).
  const loop=app.manager.session.loop,interrupt=loop.interruptDecision;
  loop.interruptDecision=async(...request)=>{mark('interrupt-handler-entered');const reply=await interrupt(...request);mark('interrupt-handler-returned',{interrupted:reply?.interrupted===true});return reply;};
  await evaluate("window.__jevDriver=setInterval(()=>{const d=document.querySelector('#table')?.contentDocument;const b=d?.getElementById('btn-call');const c=d?.getElementById('btn-check');for(const x of [c,b])if(x&&!x.disabled&&!x.hidden&&x.getClientRects().length){x.click();break;}},100)");
  await wait(()=>app.manager.snapshot().pendingDecision?.softWait&&calls===1,'soft wait');mark('soft-wait',{deadlineLeftMs:deadlineLeftMs()});await evaluate('clearInterval(window.__jevDriver)');await browser(['snapshot','-i']);
  // TEMPORARY #370 reproduction: the click the journey made before the fix, on the hidden button.
  const hiddenAtFirstCheck=!(await shown('#interrupt-decision'));
  const blind=await browser(['click','#interrupt-decision']);await new Promise(r=>setTimeout(r,1500));
  const blindReached=timeline.some(e=>e.event==='interrupt-handler-entered'),blindState=app.manager.snapshot().pendingDecision?.status;
  console.log('370-GREEN blind click',JSON.stringify({hiddenAtFirstCheck,clicked:blind?.clicked??null,reachedHandler:blindReached,decision:blindState}));
  assert.equal(hiddenAtFirstCheck,true,'370-GREEN: the lobby must still hide the button');assert.equal(blindReached,false,'370-GREEN: the blind click must not reach the loop');assert.equal(blindState,'running');
  await evaluate('window.__hideSoftWait=false');const waitFrom=timeline.length;
  await wait(()=>shown('#interrupt-decision'),'#interrupt-decision shown');
  console.log('370-GREEN shown after',JSON.stringify({hiddenChecks:timeline.slice(waitFrom).filter(e=>e.cmd==='eval').length-1}));
  mark('cancel-click',{deadlineLeftMs:deadlineLeftMs()});await browser(['click','#interrupt-decision']);
  await wait(()=>app.manager.snapshot().state==='paused','paused after cancel');const code=app.manager.snapshot().pendingDecision.code;mark('paused',{code});
  assert.equal(code,'INTERRUPTED',`cancel did not end the decision: ${JSON.stringify(timeline)}`);checks.push('soft-cancel');await wait(()=>evaluate("document.querySelector('#status').textContent.includes('일시정지')"),'paused status');await browser(['snapshot','-i']);await click('#menu');
  assert.equal(await evaluate("document.querySelector('#retry-fresh-session').hidden"),true);await browser(['screenshot',path.join(outDir,'jev-recovery.png')]);
  await browser(['snapshot','-i']);await click('#retry-decision');await wait(()=>calls>=2,'retried call');await click('#menu');await wait(()=>app.manager.snapshot().state==='paused','paused after retry');checks.push('retry-no-fresh-session');
  assert.equal(JSON.stringify(app.manager.snapshot()).includes('probabilities'),false);assert.equal(JSON.stringify(app.manager.snapshot()).includes('synthetic-browser-test'),false);checks.push('private-diagnostics');
  delete process.env.TYPESAFE_API_KEY;await browser(['snapshot','-i']);await click('#end');await browser(['snapshot','-i']);
  // The existing end dialog uses a separate confirmation button.
  await click('#confirm-yes');await wait(()=>app.manager.snapshot().state==='ended','ended');checks.push('end-without-key');
 }catch(error){failure=error;
  // The failure is on the log before the screenshot and cleanup.
  console.error(`JEV recovery browser journey failed: ${error?.message}`);
  mark('failed',{message:String(error?.message).slice(0,200)});
  try{await browser(['screenshot',path.join(outDir,'failure.png')]);}catch{}}
 finally{
  const cleanup=await cleanupJourney({failure,steps:[()=>browser(['close']),()=>app?.close(),async()=>{const study=await inspectStudyService(root);if(study.status==='running')await stopStudyService(root,{expectedInstanceId:study.instanceId});},()=>{assert.equal(hashTree(userStore),before);checks.push('user-store-unchanged');},()=>workspace.close()]});
  failure=cleanup.failure;if(!cleanup.errors.length)checks.push('owned-cleanup');globalThis.fetch=originalFetch;if(originalKey===undefined)delete process.env.TYPESAFE_API_KEY;else process.env.TYPESAFE_API_KEY=originalKey;
  // A failed write of the evidence must not replace the journey's own failure.
  try{fs.writeFileSync(path.join(outDir,'result.json'),JSON.stringify({pass:!failure&&requiredJourneyChecks.every(c=>checks.includes(c)),checks,calls,error:failure?.message,timeline},null,2));}catch(error){failure??=error;}
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}
if(!process.env.NODE_TEST_CONTEXT&&process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 if(!selfTestJourney(requiredJourneyChecks)){const i=process.argv.indexOf('--out-dir');if(i<0)throw new Error('--out-dir required');await runJevJourney(path.resolve(process.argv[i+1]));console.log('JEV recovery browser PASS');}
}
