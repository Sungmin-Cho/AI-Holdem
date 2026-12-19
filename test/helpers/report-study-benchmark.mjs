import fs from 'node:fs';
import path from 'node:path';
import {evaluatePairedRecords,medianDelta} from './study-benchmark-evidence.mjs';
function main() {
const dir=path.resolve(process.argv[2]??'evidence');
const files=fs.existsSync(dir)?fs.readdirSync(dir).filter(name=>/^(baseline|candidate)-[0-2](-retry[1-9])?\.json$/.test(name)):[];
const records=files.map(name=>{try{return JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch{return null;}});
const unreadable=records.filter(row=>row===null).length;
let result;
try {result=evaluatePairedRecords(records,{expectedCandidate:process.env.BENCHMARK_CANDIDATE_SHA});}
catch {result={schemaVersion:2,verdict:'FAIL',passed:false,baseline:{sha:null,summary:{},attempts:[]},candidate:{sha:null,summary:{},attempts:[]}};}
const {passed,verdict,...sides}=result;
const headline={PASS:'PASS',INCOMPLETE:'INCOMPLETE (baseline-only failure after its bounded retry; candidate runs passed)',
  FAIL:'FAIL (candidate side failed or the measurement is invalid)'}[verdict];
const lines=['## Paired Windows study lifecycle', '',`Complete measurement: ${headline}`,'',
  `Baseline: ${sides.baseline.sha}; candidate: ${sides.candidate.sha}`,'',
  '| Operation | Baseline median / p95 ms | Candidate median / p95 ms | Median delta ms | Client proof calls B / C |',
  '|---|---:|---:|---:|---:|'];
const fmt=n=>Number.isFinite(n)?n.toFixed(1):'unavailable';
for(const op of ['cold-ensure','warm-ensure','inspect','http-summary','stop']) {
  const b=sides.baseline.summary[op],c=sides.candidate.summary[op];
  lines.push(`| ${op} | ${fmt(b?.medianMs)} / ${fmt(b?.p95Ms)} | ${fmt(c?.medianMs)} / ${fmt(c?.p95Ms)} | ${fmt(medianDelta(b,c))} | ${b?.sideTotals.client.calls??'?'} / ${c?.sideTotals.client.calls??'?'} |`);
}
for(const side of ['baseline','candidate']) {
  const bad=sides[side].attempts.filter(a=>!a.passed);
  const retried=sides[side].attempts.filter(a=>/-retry/.test(a.label));
  if(bad.length||retried.length||unreadable) {
    lines.push('',`${side} attempts that did not pass or were measured again:`);
    for(const a of sides[side].attempts) if(!a.passed||/-retry/.test(a.label)) lines.push(`- ${a.label}: ${a.passed?'passed':'failed'}${a.failures.length?' ('+a.failures.map(f=>f.operation+(f.code?':'+f.code:'')).join(', ')+')':''}`);
    if(unreadable) lines.push(`- ${unreadable} unreadable evidence file(s)`);
  }
}
lines.push('','A baseline run that failed is measured again at most once in the same pair slot (the failed run stays in the evidence); only the first passing run of a slot enters the medians. A candidate failure is never retried and always fails the gate.');
lines.push('','Success-only percentiles; failures and max observed latency remain in raw evidence. Proof counts include censored rows. Fresh canonical stores, diagnostics enabled, same runner; no cold-OS or user-experience proof. PASS validates measurement completeness, not performance improvement.');
const markdown=lines.join('\n')+'\n';
process.stdout.write(markdown);
if(process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,markdown);
fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'paired-summary.json'),JSON.stringify(result,null,2));
process.exitCode=passed?0:1;
}
if(!process.env.NODE_TEST_CONTEXT) main();
