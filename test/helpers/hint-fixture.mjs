import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir } from './owned-fixtures.mjs';
import { startHand } from '../../engine/hand.js';
import { startServer } from '../../server/server.js';
import { resolveSessionReference } from '../../tools/reference-source.js';
import { createHintControl } from '../../tools/hint-control.js';
import { gameEpochOf } from '../../publish-contract.js';
const PREPARE_RETRIES=3;
// `serverOptions` reach every relay this fixture starts (#347 C: the hint initialization clock).
export async function hintFixture(t,{hints='on',dealBias,serverOptions={}}={}) {
  const dir=createOwnedTempDir('holdem-hint');
  const engine=fileURLToPath(new URL('../../engine/cli.js',import.meta.url));
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[engine,...args,'--game-dir',dir],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  cli('init','--ai','5','--mode','cash-training','--hints',hints,...(dealBias===undefined?[]:['--deal-bias',dealBias]));
  const state=JSON.parse(fs.readFileSync(path.join(dir,'state.json')));
  state.button=2;
  const started=startHand(state).state;
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(started));
  resolveSessionReference(dir,{createNew:true});
  const token=state.sessionToken,epoch=gameEpochOf(token);
  let relay=await startServer({gameDir:dir,port:0,token,...serverOptions});
  t.after(async()=>{if(relay.server.listening)await relay.close();});
  const request=async(endpoint,body)=>{
    const response=await fetch(`http://127.0.0.1:${relay.port}/api/${endpoint}?token=${token}`,{
      ...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000)});
    return {status:response.status,body:await response.json()};
  };
  // #320 D7: what made a hint unavailable (closed codes only), for a test's failure message.
  const logged=[];
  const control=createHintControl({sessionDir:dir,runCli:async args=>cli(...args),ready:async()=>{
    const result=await request('health');return result.body.capabilities?.preActionHintsReady===true;
  },log:(event,fields)=>logged.push({event,...fields})});
  const restart=async()=>{await relay.close();relay=await startServer({gameDir:dir,port:0,token,...serverOptions});};
  return {dir,cli,request,epoch,token,control,logged,
    prepare:()=>control.prepare(cli('step')),
    state:()=>JSON.parse(fs.readFileSync(path.join(dir,'state.json'))),
    restart,
    // #465: the relay's hint reads are bounded to 1 s each (tools/hint-proof.js); on a loaded host its first
    // initialization can miss that bound and the relay then reports its hints unready: the prepared hint is
    // `unavailable` with HINT_RELAY_UNAVAILABLE — the product's contract, but not the premise of a test that needs a
    // supported hint. Only that answer is retried (on a fresh relay, a bounded number of times); any other answer, and
    // the last one, is returned as it is, so a hint that never supports, or fails otherwise, still fails the test.
    prepareSupported:async()=>{
      let prepared=await control.prepare(cli('step'));
      for(let retry=0;retry<PREPARE_RETRIES&&prepared.hint?.code==='HINT_RELAY_UNAVAILABLE';retry+=1){
        await restart();
        prepared=await control.prepare(cli('step'));
      }
      return prepared;
    },
    url:()=>`http://127.0.0.1:${relay.port}`,
  };
}
