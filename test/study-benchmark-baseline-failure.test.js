import {test} from 'node:test';
import assert from 'node:assert/strict';
import {evaluatePairedRecords,BENCHMARK_BASELINE} from './helpers/study-benchmark-evidence.mjs';
import {runPairedBenchmark} from './helpers/run-paired-study-benchmark.mjs';

const OPS=['cold-ensure','bad-token','stop','warm-ensure','inspect','http-summary'];
const record=(label,{sha,ok=true,failOp}={})=>({
  label,sha:sha??(label.startsWith('baseline')?BENCHMARK_BASELINE:'a'.repeat(40)),
  complete:true,passed:ok,node:'v22',platform:'win32',release:'win',image:'runner1',powershell:'5.1',
  rows:OPS.flatMap(operation=>Array.from({length:['warm-ensure','inspect','http-summary'].includes(operation)?10:1},(_,i)=>({
    operation,rep:0,sample:i,ok:!(failOp===operation&&i===0),code:failOp===operation&&i===0?'ERR_ASSERTION':null,
    ms:1,proofs:[{side:'client',ms:1}]})))});
const full=()=>['baseline','candidate'].flatMap(side=>[0,1,2].map(n=>record(`${side}-${n}`)));
const failing=(label)=>record(label,{ok:false,failOp:'bad-token'});
const swap=(records,label,next)=>records.map(r=>r.label===label?next:r);

test('no failure is PASS with no retries recorded',()=>{
  const r=evaluatePairedRecords(full());
  assert.equal(r.verdict,'PASS');assert.equal(r.passed,true);
  assert.deepEqual(r.baseline.attempts.filter(a=>!a.passed),[]);
});
test('baseline-only failure recovered by its retry passes and keeps the first failure',()=>{
  const recs=[...swap(full(),'baseline-2',failing('baseline-2')),record('baseline-2-retry1')];
  const r=evaluatePairedRecords(recs);
  assert.equal(r.verdict,'PASS');assert.equal(r.passed,true);
  const first=r.baseline.attempts.find(a=>a.label==='baseline-2');
  assert.equal(first.passed,false);assert.deepEqual(first.failures,[{operation:'bad-token',code:'ERR_ASSERTION'}]);
  assert.equal(r.baseline.attempts.find(a=>a.label==='baseline-2-retry1').passed,true);
  assert.equal(r.baseline.summary['bad-token'].successes,3);
});
test('baseline failing again after its retry is INCOMPLETE, not FAIL',()=>{
  const recs=[...swap(full(),'baseline-2',failing('baseline-2')),failing('baseline-2-retry1')];
  const r=evaluatePairedRecords(recs);
  assert.equal(r.verdict,'INCOMPLETE');assert.equal(r.passed,false);
});
test('baseline failure with no retry evidence or a missing baseline file is INCOMPLETE',()=>{
  assert.equal(evaluatePairedRecords(swap(full(),'baseline-1',failing('baseline-1'))).verdict,'INCOMPLETE');
  assert.equal(evaluatePairedRecords(full().filter(r=>r.label!=='baseline-1')).verdict,'INCOMPLETE');
});
test('candidate failure is FAIL and a baseline retry cannot rescue it',()=>{
  const recs=[...swap(full(),'candidate-1',failing('candidate-1')),record('candidate-1-retry1')];
  assert.equal(evaluatePairedRecords(recs).verdict,'FAIL');
  assert.equal(evaluatePairedRecords(swap(full(),'candidate-1',failing('candidate-1'))).verdict,'FAIL');
});
test('both sides failing is FAIL',()=>{
  const recs=swap(swap(full(),'candidate-0',failing('candidate-0')),'baseline-2',failing('baseline-2'));
  const r=evaluatePairedRecords([...recs,failing('baseline-2-retry1')]);
  assert.equal(r.verdict,'FAIL');assert.equal(r.passed,false);
});
test('missing candidate evidence and unattributable records are FAIL',()=>{
  assert.equal(evaluatePairedRecords(full().filter(r=>r.label!=='candidate-2')).verdict,'FAIL');
  assert.equal(evaluatePairedRecords([...full(),null]).verdict,'FAIL');
  assert.equal(evaluatePairedRecords([...full(),{label:'baseline-9'}]).verdict,'FAIL');
});
test('retries beyond the limit or duplicated labels are FAIL',()=>{
  const base=swap(full(),'baseline-2',failing('baseline-2'));
  assert.equal(evaluatePairedRecords([...base,failing('baseline-2-retry1'),record('baseline-2-retry2')]).verdict,'FAIL');
  assert.equal(evaluatePairedRecords([...full(),record('baseline-0')]).verdict,'FAIL');
});
test('baseline sha drift and environment drift stay FAIL even when recovered',()=>{
  const recs=[...swap(full(),'baseline-2',failing('baseline-2')),record('baseline-2-retry1',{sha:'c'.repeat(40)})];
  assert.equal(evaluatePairedRecords(recs).verdict,'FAIL');
  const env=full();env[0].node='v20';assert.equal(evaluatePairedRecords(env).verdict,'FAIL');
});

function fakeRun(failures){
  const calls=[];
  const run=(revision,label,out)=>{calls.push([revision,label,out]);return failures.includes(label)?1:0;};
  return {calls,run};
}
test('driver alternates order per rep and does nothing extra when all pass',()=>{
  const {calls,run}=fakeRun([]);
  const r=runPairedBenchmark({run});
  assert.deepEqual(calls.map(c=>c[1]),['baseline-0','candidate-0','candidate-1','baseline-1','baseline-2','candidate-2']);
  assert.deepEqual(calls.map(c=>c[2]),calls.map(c=>`evidence/${c[1]}.json`));
  assert.deepEqual(r,{candidateFailed:false,baselineUnrecovered:false});
});
test('driver retries a failed baseline once in its own slot, evidence kept separate',()=>{
  const {calls,run}=fakeRun(['baseline-1']);
  const r=runPairedBenchmark({run});
  assert.deepEqual(calls.map(c=>c[1]),['baseline-0','candidate-0','candidate-1','baseline-1','baseline-1-retry1','baseline-2','candidate-2']);
  assert.deepEqual(r,{candidateFailed:false,baselineUnrecovered:false});
});
test('driver never retries more than once and reports an unrecovered baseline',()=>{
  const {calls,run}=fakeRun(['baseline-0','baseline-0-retry1','baseline-0-retry2']);
  const r=runPairedBenchmark({run});
  assert.equal(calls.filter(c=>c[1].startsWith('baseline-0')).length,2);
  assert.deepEqual(r,{candidateFailed:false,baselineUnrecovered:true});
});
test('driver never retries a candidate failure',()=>{
  const {calls,run}=fakeRun(['candidate-1']);
  const r=runPairedBenchmark({run});
  assert.equal(calls.filter(c=>c[1].startsWith('candidate-1')).length,1);
  assert.deepEqual(r,{candidateFailed:true,baselineUnrecovered:false});
});

import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
function report(records){
  const root=createOwnedTempDir('holdem-benchmark-report-411');
  for(const r of records) fs.writeFileSync(path.join(root,r.label+'.json'),JSON.stringify(r));
  const env={...process.env,BENCHMARK_CANDIDATE_SHA:'a'.repeat(40)};delete env.NODE_TEST_CONTEXT;delete env.GITHUB_STEP_SUMMARY;
  const out=spawnSync(process.execPath,['test/helpers/report-study-benchmark.mjs',root],{encoding:'utf8',env,timeout:10000});
  return {status:out.status,stdout:out.stdout,summary:JSON.parse(fs.readFileSync(path.join(root,'paired-summary.json')))};
}
test('report CLI words INCOMPLETE and FAIL differently, keeps the first failure, and exits nonzero for both',()=>{
  const inc=report([...swap(full(),'baseline-2',failing('baseline-2')),failing('baseline-2-retry1')]);
  assert.equal(inc.status,1);assert.match(inc.stdout,/Complete measurement: INCOMPLETE/);
  assert.match(inc.stdout,/baseline-2: failed \(bad-token:ERR_ASSERTION\)/);assert.equal(inc.summary.verdict,'INCOMPLETE');
  const bad=report(swap(full(),'candidate-0',failing('candidate-0')));
  assert.equal(bad.status,1);assert.match(bad.stdout,/Complete measurement: FAIL/);
  const rec=report([...swap(full(),'baseline-2',failing('baseline-2')),record('baseline-2-retry1')]);
  assert.equal(rec.status,0);assert.match(rec.stdout,/Complete measurement: PASS/);
  assert.match(rec.stdout,/baseline-2-retry1: passed/);
});
