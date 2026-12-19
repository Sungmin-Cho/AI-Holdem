import {spawnSync} from 'node:child_process';
import {BASELINE_RETRY_LIMIT} from './study-benchmark-evidence.mjs';

// Rep r measures baseline first when r is even and candidate first when odd.
// A failed baseline run is measured again right after it, in the same slot,
// at most BASELINE_RETRY_LIMIT times. The failed run's evidence file stays.
// A failed candidate run is never measured again.
export function runPairedBenchmark({run,reps=3}) {
  let candidateFailed=false,baselineUnrecovered=false;
  const measure=(revision,label)=>run(revision,label,`evidence/${label}.json`)===0;
  for(let rep=0;rep<reps;rep++) {
    const order=rep%2===0?['baseline','candidate']:['candidate','baseline'];
    for(const revision of order) {
      const label=`${revision}-${rep}`;
      let ok=measure(revision,label);
      if(revision==='baseline') {
        for(let retry=1;!ok&&retry<=BASELINE_RETRY_LIMIT;retry++) ok=measure(revision,`${label}-retry${retry}`);
        if(!ok) baselineUnrecovered=true;
      } else if(!ok) candidateFailed=true;
    }
  }
  return {candidateFailed,baselineUnrecovered};
}

function main() {
  const run=(revision,label,out)=>spawnSync(process.execPath,['candidate/test/helpers/benchmark-study-lifecycle.mjs',
    '--implementation',revision,'--label',label,'--repeats','1','--warm','10','--out',out],{stdio:'inherit'}).status??1;
  const {candidateFailed,baselineUnrecovered}=runPairedBenchmark({run});
  // The report step is the verdict; this exit code only marks the step red.
  process.exitCode=candidateFailed||baselineUnrecovered?1:0;
}
if(!process.env.NODE_TEST_CONTEXT) main();
