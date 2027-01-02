import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
import {startHand} from '../engine/hand.js';
import {commitTmp} from '../engine/state.js';
import {resolveSessionReference} from '../tools/reference-source.js';
import {gameEpochOf} from '../publish-contract.js';
import {hintFixture} from './helpers/hint-fixture.mjs';
import {evaluateReference} from '../training/reference-evaluator.js';
import {loadReferenceDataset} from '../tools/preflop-dataset.js';
import {CANONICAL_REFERENCE_SOURCE} from '../shared/reference.js';
import {createTrainingControl,materializeLearningEvaluation} from '../tools/training-control.js';
import {eventFromEvaluation} from '../training/profile-store.js';
import {verifyEvaluationAssistance} from '../tools/assistance-proof.js';
import {REPLACED_READ_TRIES} from '../tools/training-store.js';
import {runSolveTask} from '../tools/training-pipeline.js';

test('canonical hinted archive survives accept/materialize and rejects omitted or false assistance',async t=>{
 const f=await hintFixture(t);await f.prepare();
 let e=f.cli('apply','user','fold');
 while(f.state().hand){const next=f.cli('step').next;e=f.cli('apply',next.toAct,'fold');}
 const record=f.state().lastHand,s=record.decisions.find(row=>row.actorId==='user');
 const evaluated=evaluateReference(s,loadReferenceDataset(CANONICAL_REFERENCE_SOURCE),{gameEpoch:f.epoch});
 const tc=createTrainingControl();
 for(const assistance of [undefined,{schemaVersion:1,hintShown:false,exposureId:null}]) {
  await assert.rejects(()=>tc.acceptEvaluations(f.dir,{gameEpoch:f.epoch,owner:'hint-test',handNo:record.handNo,evaluations:[{...evaluated,assistance}]}),{code:'ASSISTANCE_INVALID'});
 }
 await tc.acceptEvaluations(f.dir,{gameEpoch:f.epoch,owner:'hint-test',handNo:record.handNo,evaluations:[evaluated]});
 const item=tc.loadAuthority(f.dir).items[evaluated.evaluationId];
 const materialized=materializeLearningEvaluation(f.dir,item);
 assert.equal(materialized.assistance.hintShown,true);
 assert.equal(eventFromEvaluation(materialized,'2026-09-08T00:00:00.000Z').assistance.hintShown,true);
 const archive=path.join(f.dir,'hands',`hand-${String(record.handNo).padStart(4,'0')}.json`);
 if(fs.existsSync(archive))fs.unlinkSync(archive);
 assert.equal(materializeLearningEvaluation(f.dir,item).assistance.hintShown,true,'lastHand fallback remains authoritative');
 const state=f.state();delete state.lastHand.hintExposures;fs.writeFileSync(path.join(f.dir,'state.json'),JSON.stringify(state));
 assert.throws(()=>materializeLearningEvaluation(f.dir,item),{code:'ASSISTANCE_INVALID'});
});

test('default off contract archives explicit false and remains independently learnable',async t=>{
 const f=await hintFixture(t,{hints:'off'});const e=await f.prepare();assert.equal(e.hint,undefined);
 f.cli('apply','user','fold');while(f.state().hand){const next=f.cli('step').next;f.cli('apply',next.toAct,'fold');}
 const record=f.state().lastHand;assert.deepEqual(record.hintExposures,{});
 const s=record.decisions.find(row=>row.actorId==='user'),tc=createTrainingControl();
 const ev=evaluateReference(s,loadReferenceDataset(CANONICAL_REFERENCE_SOURCE),{gameEpoch:f.epoch});
 await tc.acceptEvaluations(f.dir,{gameEpoch:f.epoch,owner:'off-test',handNo:1,evaluations:[ev]});
 const m=materializeLearningEvaluation(f.dir,tc.loadAuthority(f.dir).items[ev.evaluationId]);
 assert.deepEqual(m.assistance,{schemaVersion:1,hintShown:false,exposureId:null});
 const {independentAssessmentEligibility}=await import('../shared/assistance.js');
 assert.equal(independentAssessmentEligibility(m).metricEligible,true);
 const {assistance,...undeclared}=m;
 assert.throws(()=>eventFromEvaluation({...undeclared,origin:'practice'},'2026-09-08T00:00:00.000Z'),{code:'ASSISTANCE_INVALID'});
});

// #648: the engine replaces state.json and the hand records by rename while a proof reads them. The proof reads
// (tools/assistance-proof.js and the reference check of tools/training-control.js) take such a read again.
const REPLACED_MOMENTS=['before the open','after the open'];
/** Replaces `target` with the engine's own rename (it waits a Windows sharing violation out) around the opens `when(nth)` picks. */
function replaceOnOpen(t,target,moment,when) {
 const open=fs.openSync,seen={opens:0};
 const replace=()=>{fs.copyFileSync(target,`${target}.next`);commitTmp(`${target}.next`,target);};
 const mock=t.mock.method(fs,'openSync',(file,...rest)=>{
  if(file!==target)return open(file,...rest);
  const hit=when(++seen.opens);
  if(hit&&moment==='before the open')replace();
  const fd=open(file,...rest);
  // Windows refuses a rename over an open file; only the POSIX readers meet this moment.
  if(hit&&moment==='after the open')replace();
  return fd;
 });
 return {seen,restore:()=>mock.mock.restore()};
}
const ENGINE=fileURLToPath(new URL('../engine/cli.js',import.meta.url));
/**
 * A finished hand of a session that carries the hint contract (hints off), with the reference evaluation of its one
 * user decision. No relay: one would read state.json while the engine writes it, which these tests have no use for.
 */
async function finishedHand() {
 const dir=createOwnedTempDir('holdem-replaced');
 const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[ENGINE,...args,'--game-dir',dir],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
 const current=()=>JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8'));
 cli('init','--ai','5','--mode','cash-training','--hints','off');
 const opening=current();opening.button=2;
 fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(startHand(opening).state));
 resolveSessionReference(dir,{createNew:true});
 cli('step');cli('apply','user','fold');
 while(current().hand){const next=cli('step').next;cli('apply',next.toAct,'fold');}
 const epoch=gameEpochOf(opening.sessionToken),f={dir,epoch};
 const record=current().lastHand,s=record.decisions.find(row=>row.actorId==='user');
 const evaluation=evaluateReference(s,loadReferenceDataset(CANONICAL_REFERENCE_SOURCE),{gameEpoch:epoch});
 const state=path.join(f.dir,'state.json');
 const archive=path.join(f.dir,'hands',`hand-${String(record.handNo).padStart(4,'0')}.json`);
 const owner='replaced-test',handNo=record.handNo;
 const accept=tc=>tc.acceptEvaluations(f.dir,{gameEpoch:f.epoch,owner,handNo,evaluations:[evaluation]});
 const forget=()=>fs.rmSync(path.join(f.dir,'training'),{recursive:true,force:true});
 return {f,record,evaluation,state,archive,owner,handNo,accept,forget};
}
const moments=process.platform==='win32'?REPLACED_MOMENTS.slice(0,1):REPLACED_MOMENTS;

test('#648 an evaluation is accepted when a proof read meets a replaced file once',async t=>{
 const h=await finishedHand(),tc=createTrainingControl();
 assert.ok(fs.existsSync(h.archive),'the premise: the hand is archived');
 // The archive is read by the assistance proof first and by the reference check second.
 const reads=[['state.json, assistance proof',h.state,1,false],['hand record, assistance proof',h.archive,1,false],
  ['hand record, reference check',h.archive,2,false],['state.json, reference check without an archive',h.state,2,true]];
 const saved=fs.readFileSync(h.archive);
 for(const [name,target,nth,withoutArchive] of reads)for(const moment of moments) {
  h.forget();
  if(withoutArchive)fs.rmSync(h.archive,{force:true});else fs.writeFileSync(h.archive,saved);
  const injected=replaceOnOpen(t,target,moment,count=>count===nth);
  try {
   const {accepted}=await h.accept(tc);
   assert.equal(accepted.length,1,`${name}, ${moment}`);
  } finally { injected.restore(); }
  assert.equal(injected.seen.opens>nth,true,`${name}, ${moment}: the read was taken again (${injected.seen.opens} opens)`);
 }
});

test('#648 a file replaced under every read is refused after a bounded number of reads',async t=>{
 const h=await finishedHand(),tc=createTrainingControl();
 for(const [target,expected] of [[h.state,'state.json'],[h.archive,'hand record']])for(const moment of moments) {
  h.forget();
  const injected=replaceOnOpen(t,target,moment,()=>true);
  try {
   await assert.rejects(()=>h.accept(tc),error=>error.code==='ASSISTANCE_INVALID'&&error.causeCode==='UNSAFE_PATH',expected);
  } finally { injected.restore(); }
  assert.equal(injected.seen.opens,REPLACED_READ_TRIES,`${expected}, ${moment}`);
  assert.deepEqual(Object.keys(tc.loadAuthority(h.f.dir)?.items??{}),[],`${expected}, ${moment}`);
 }
});

test('#648 a linked proof file stays refused however often it is read, and is never waited for',async t=>{
 const h=await finishedHand(),tc=createTrainingControl();
 for(const target of [h.state,h.archive]) {
  const real=`${target}.real`,saved=fs.readFileSync(target);
  // A file symlink needs a privilege on Windows (test/training-store.test.js skips its symlink fixtures there).
  for(const link of process.platform==='win32'?['hard link']:['symlink','hard link']) {
   h.forget();
   fs.writeFileSync(real,saved);fs.rmSync(target);
   if(link==='symlink')fs.symlinkSync(real,target);else fs.linkSync(real,target);
   // One consumption pass reads the proof for every item under the training lock: a wait per read would add up
   // there. The proof read alone is watched; the lock around an acceptance may wait on its own.
   const wait=t.mock.method(Atomics,'wait');
   try { assert.throws(()=>verifyEvaluationAssistance(h.f.dir,h.evaluation,h.handNo,h.f.epoch),{code:'ASSISTANCE_INVALID',causeCode:'UNSAFE_PATH'}); }
   finally { wait.mock.restore(); }
   assert.equal(wait.mock.callCount(),0);
   await assert.rejects(()=>h.accept(tc),{code:'ASSISTANCE_INVALID',causeCode:'UNSAFE_PATH'},`${path.basename(target)}, ${link}`);
   fs.rmSync(target);fs.writeFileSync(target,saved);
  }
  assert.equal((await h.accept(tc)).accepted.length,1,'the premise: the same file, unlinked, is accepted');
 }
});

test('#648 a momentary Windows refusal is read again, and never loosens what the proof asks',async t=>{
 const h=await finishedHand(),tc=createTrainingControl();
 // `lstat` and `open` are the two calls of a read that can be refused; `times` 0 only counts them.
 const refuse=(method,target,code,times=1)=>{
  const real=fs[method],seen={calls:0};
  const mock=t.mock.method(fs,method,(file,...rest)=>{
   if(file===target&&++seen.calls<=times)throw Object.assign(new Error(code),{code});
   return real(file,...rest);
  });
  return {seen,restore:()=>mock.mock.restore()};
 };
 const moment=[['lstatSync','ENOENT'],['openSync','ENOENT'],['openSync','EPERM'],['openSync','EACCES'],['openSync','EBUSY']];
 for(const target of [h.state,h.archive])for(const [method,code] of moment) {
  const name=`${path.basename(target)} ${method} ${code}`;
  const accepted=async times=>{
   h.forget();
   const injected=refuse(method,target,code,times);
   try { assert.equal((await h.accept(tc)).accepted.length,1,name); } finally { injected.restore(); }
   return injected.seen.calls;
  };
  // Read again where it was refused: one call more, not a fallback (an archived hand also stands in state.json).
  const plain=await accepted(0);
  assert.equal(await accepted(1),plain+1,name);
 }
 // The state alone says this game carries the hint contract: read as absent, the undeclared hand would pass.
 const record=JSON.parse(fs.readFileSync(h.archive,'utf8'));
 delete record.hintContractVersion;delete record.hintExposures;
 fs.writeFileSync(h.archive,JSON.stringify(record));
 const {assistance,...undeclared}=h.evaluation;
 const verify=()=>verifyEvaluationAssistance(h.f.dir,undeclared,h.handNo,h.f.epoch);
 assert.throws(verify,{code:'ASSISTANCE_INVALID'});
 for(const method of ['lstatSync','openSync']) {
  const injected=refuse(method,h.state,'ENOENT');
  try { assert.throws(verify,{code:'ASSISTANCE_INVALID'},`a state.json missing for a moment is read again (${method})`); }
  finally { injected.restore(); }
 }
});

test('#648 a proof file that is really not there is read no more than the bound, without a wait',async t=>{
 const h=await finishedHand();
 const empty=path.join(h.f.dir,'no-such-session');
 fs.mkdirSync(empty);
 const lstat=fs.lstatSync,looks=[];
 const mock=t.mock.method(fs,'lstatSync',(file,...rest)=>{
  if(String(file).startsWith(empty+path.sep))looks.push(path.relative(empty,String(file)));
  return lstat(file,...rest);
 });
 const wait=t.mock.method(Atomics,'wait');
 const {assistance,...undeclared}=h.evaluation;
 try { assert.equal(verifyEvaluationAssistance(empty,undeclared,h.handNo,h.f.epoch),undefined); }
 finally { mock.mock.restore(); }
 assert.equal(wait.mock.callCount(),0);
 // Each is read again at once, and no more often than the bound (the hand record's walk ends at its directory).
 assert.deepEqual(looks,[...Array(REPLACED_READ_TRIES).fill('state.json'),...Array(REPLACED_READ_TRIES).fill('hands')]);
});

test('#648 a refused solve leaves the code of what could not be read on the pending decision',async t=>{
 const h=await finishedHand(),tc=createTrainingControl();
 const {decisionId}=h.evaluation;
 await tc.recordPending(h.f.dir,decisionId,{handNo:h.handNo,reason:'solve',adapterId:'fixture-solver',gameEpoch:h.f.epoch,owner:h.owner});
 const injected=replaceOnOpen(t,h.state,'before the open',()=>true);
 try {
  const result=await runSolveTask({sessionDir:h.f.dir,decisionId,handNo:h.handNo,adapterId:'fixture-solver',gameEpoch:h.f.epoch,owner:h.owner,
   solve:()=>Promise.resolve({ok:true,evaluations:[h.evaluation]})});
  assert.deepEqual(result,{ok:false,code:'ASSISTANCE_INVALID'});
 } finally { injected.restore(); }
 const pending=tc.loadAuthority(h.f.dir).pending[decisionId];
 assert.deepEqual([pending.reason,pending.causeCode,pending.adapterId],['ASSISTANCE_INVALID','UNSAFE_PATH','fixture-solver']);
 assert.deepEqual(Object.keys(pending).sort(),['adapterId','attempts','causeCode','handNo','lastTriedAt','reason'],'codes only: no path, no content');
 // A later attempt that fails otherwise does not keep the old cause.
 await tc.recordPending(h.f.dir,decisionId,{handNo:h.handNo,reason:'SOLVE_FAILED',adapterId:'fixture-solver',gameEpoch:h.f.epoch,owner:h.owner});
 assert.equal('causeCode' in tc.loadAuthority(h.f.dir).pending[decisionId],false);
});
