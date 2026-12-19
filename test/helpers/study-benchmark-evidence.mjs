export function completeProofRows(bytes) {
  const rows=bytes.slice(0,bytes.lastIndexOf('\n')+1).split('\n').filter(Boolean).map(JSON.parse);
  for(const row of rows) if(!Number.isSafeInteger(row.pid)||row.pid<=0||!Number.isFinite(row.ms)||row.ms<0
    ||!['acl','identity','create','listener'].includes(row.kind)||typeof row.timedOut!=='boolean'
    ||!(row.status===null||Number.isInteger(row.status))||!(row.phase===null||typeof row.phase==='string')) {
    throw Object.assign(new Error('invalid proof schema'),{code:'BENCHMARK_DIAGNOSTICS_INVALID'});
  }
  return rows;
}

export const BENCHMARK_BASELINE='477728fcc5b5341a8faa7f29499c7f4e19d0e737';
export const BASELINE_RETRY_LIMIT=1;
const LABEL=/^(baseline|candidate)-([0-2])(?:-retry([1-9]))?$/;
const isGood=row=>row?.complete===true&&row.passed===true&&row.platform==='win32'&&Array.isArray(row.rows);
const failuresOf=row=>(Array.isArray(row?.rows)?row.rows:[]).filter(r=>r&&r.ok===false).map(r=>({operation:r.operation,code:r.code??null}));
// Verdicts: PASS; FAIL (candidate side failed or the measurement is invalid);
// INCOMPLETE (only the fixed baseline lacks a passing sample for some slot even
// after its bounded retry, and nothing else is wrong). A baseline slot is
// satisfied by its first passing attempt; candidate slots have no retry.
export function evaluatePairedRecords(records,{expectedCandidate}={}) {
  let invalid=false;
  const slots={baseline:[[],[],[]],candidate:[[],[],[]]};
  for(const row of records) {
    const m=typeof row?.label==='string'?LABEL.exec(row.label):null;
    const attempt=m?(m[3]?Number(m[3]):0):-1;
    if(!m||attempt>(m[1]==='baseline'?BASELINE_RETRY_LIMIT:0)||slots[m[1]][Number(m[2])][attempt]) {invalid=true;continue;}
    slots[m[1]][Number(m[2])][attempt]=row;
  }
  const effective={},failedSlots={},attempts={};
  for(const side of ['baseline','candidate']) {
    effective[side]=[];failedSlots[side]=0;attempts[side]=[];
    for(const slot of slots[side]) {
      const present=slot.filter(Boolean),good=present.find(isGood);
      if(!good) failedSlots[side]++;
      const pick=good??present.at(-1);
      if(pick&&Array.isArray(pick.rows)) effective[side].push(pick);
      for(const row of present) attempts[side].push({label:row.label,passed:isGood(row),failures:failuresOf(row)});
    }
  }
  const valid=[...effective.baseline,...effective.candidate].filter(row=>typeof row.label==='string');
  for(const key of ['node','platform','release','image','powershell']) if(new Set(valid.map(row=>row[key])).size>1) invalid=true;
  const sides={};
  for(const side of ['baseline','candidate']) {
    const runs=effective[side];
    const summary=summarizeStudyRows(runs.flatMap(row=>row.rows));
    const sha=runs[0]?.sha??null;
    if(new Set(runs.map(row=>row.sha)).size>1||!runs.every(row=>/^[a-f0-9]{40}$/.test(row.sha))) invalid=true;
    if(failedSlots[side]===0) {
      for(const op of ['cold-ensure','bad-token','stop']) if(summary[op]?.successes!==3) invalid=true;
      for(const op of ['warm-ensure','inspect','http-summary']) if(summary[op]?.successes!==30) invalid=true;
      for(const op of ['cold-ensure','warm-ensure','inspect','stop']) if(!(summary[op]?.sideTotals.client.calls>0)) invalid=true;
    }
    sides[side]={sha,summary,attempts:attempts[side].sort((a,b)=>a.label.localeCompare(b.label))};
  }
  const {baseline,candidate}=sides;
  if(baseline.sha!==null&&baseline.sha!==BENCHMARK_BASELINE) invalid=true;
  if(baseline.sha!==null&&baseline.sha===candidate.sha) invalid=true;
  if(candidate.sha!==null&&expectedCandidate&&candidate.sha!==expectedCandidate) invalid=true;
  const verdict=invalid||failedSlots.candidate>0?'FAIL':failedSlots.baseline>0?'INCOMPLETE':'PASS';
  return {schemaVersion:2,verdict,passed:verdict==='PASS',baseline,candidate};
}
export function medianDelta(b,c) {
  return Number.isFinite(b?.medianMs)&&Number.isFinite(c?.medianMs)?c.medianMs-b.medianMs:null;
}
export function summarizeStudyRows(rows) {
  const quantile=(values,q)=>values.sort((a,b)=>a-b)[Math.ceil(values.length*q)-1]??null;
  return Object.fromEntries([...new Set(rows.map(row=>row.operation))].map(operation=>{
    const group=rows.filter(row=>row.operation===operation),ok=group.filter(row=>row.ok);
    const sideTotals=Object.fromEntries(['client','service'].map(side=>{
      const events=group.flatMap(row=>row.proofs).filter(p=>p.side===side);
      return [side,{calls:events.length,cumulativeMs:events.reduce((s,p)=>s+p.ms,0)}];
    }));
    return [operation,{n:group.length,successes:ok.length,failures:group.length-ok.length,
      medianMs:quantile(ok.map(row=>row.ms),0.5),p95Ms:quantile(ok.map(row=>row.ms),0.95),
      maxObservedMs:Math.max(...group.map(row=>row.ms)),sideTotals,
      okProofCalls:ok.reduce((s,row)=>s+row.proofs.length,0),
      proofCalls:group.reduce((s,row)=>s+row.proofs.length,0),
      cumulativeProofMs:group.reduce((s,row)=>s+row.proofs.reduce((n,p)=>n+p.ms,0),0)}];
  }));
}
