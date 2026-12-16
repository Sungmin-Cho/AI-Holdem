import { finishJourney, selfTestJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {startServer} from '../../server/server.js';
import {createGame,startHand,applyAction,legalFor} from '../../engine/hand.js';
import {newDeck} from '../../engine/cards.js';
import {userView} from '../../engine/views.js';
import {fixedDeck} from '../helpers/fixtures.js';
import {handRecordFixture,writeSecurityFixtures,defaultPlayers} from '../helpers/security-fixtures.js';
import {parseCard,cardLabel} from '../../server/public/card-render.js';
import {formatAmount,formatSignedAmount} from '../../server/public/chip-format.js';
import {formatBbInput} from '../../server/public/amount-editor.js';
import {stepRaiseTo} from '../../server/public/table-controls.js';
import {heroHandLabel} from '../../server/public/decision-aid.js';
import {COMPACT_QUERY} from '../../server/public/layout-mode.js';
import {createBrowserWorkspace,runOwnedCommand,hashTree} from '../helpers/learning-browser-fixture.mjs';

export const requiredJourneyChecks=['assets','bb-toggle','historical-bb','replay-arrival-focus','replay-fallback','replay-visual','replay-keyboard','replay-list-toggle','replay-mobile-sheet','replay-close-stops','replay-timeline-scroll','replay-crowded-layout','onboarding','help-display','help-over-replay','help-touch-targets','real-settlement','final-overlay-immediate','final-overlay-finalizing-reload','final-overlay-review-after-disconnect','final-overlay-terminal','final-hand-hold','hand-result-banner','hand-result-detail','last-result-recap','final-last-hand','seat-status-compact','hand-result-survives-side-frames','hand-result-reconnect','runout-staged','last-action-badge','cash-reset','top-bar-ante','pot-recovery','invalid-input','clamp-confirmation','chip-payload','amount-text-press','elimination','pot-total','keyboard-dialog','reading','responsive','geometry-matrix','embedded-state-matrix','state-matrix','onboarding-timed-turn','final-geometry','plate-status-row','computed-contrast','mobile-raise-sheet','mobile-dock','mobile-turn-stability','mobile-drawer','mobile-hand-strength','mobile-landscape','layout-boundaries','desktop-viewport-fit','very-short-desktop','desktop-log-follow','log-hand-fold','motion-decoration','award-motion','turn-layout-stability','bet-owner-spacing','blind-and-bet-markers','large-values','reload','owned-cleanup'];
export const browserCliEnabled=(env=process.env)=>!env.NODE_TEST_CONTEXT;
// The geometry matrix (design A5): every width × table size × height the gate
// runs. The journey records what it measured and fails if that differs.
export const GEOMETRY_WIDTHS=[360,390,768,1024,1280,1440];
// The table as it sits inside the lobby or join page: the handshake adds
// body.embedded (no top bar) and the viewport is the iframe under a header.
export const EMBEDDED_SIZES=[[1280,744],[390,590]];
export const embeddedStates=()=>['turn','result'].flatMap(state=>EMBEDDED_SIZES.map(([w,h])=>`${state}-${w}x${h}`));
const EMBEDDED_TABLE_SCRIPT=`(()=>{
  const visible=n=>n&&!n.hidden&&n.getClientRects().length>0;
  const rect=n=>n.getBoundingClientRect();
  const hit=(a,b)=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1;
  const plates=[...document.querySelectorAll('.plate')].filter(visible).map(rect);
  const strip=document.querySelector('#hand-result');
  const blockers=[...document.querySelectorAll('#board .card, #pots, .seat .plate')].filter(visible);
  const bar=document.querySelector('#action-bar');let dock=null;
  if(visible(bar)){bar.scrollIntoView({block:'end'});const r=rect(bar);dock=r.top>=0&&r.bottom<=innerHeight+1;}
  let result=null;
  if(visible(strip)){const r=rect(strip),t=rect(document.querySelector('.table'));result={inside:r.left>=0&&r.right<=innerWidth+1&&((r.top>=0&&r.bottom<=innerHeight+1)||r.top>=t.bottom-1),hits:blockers.filter(n=>hit(r,rect(n))).map(n=>n.id||n.className)};}
  return {scrollX:document.documentElement.scrollWidth-innerWidth,topbar:getComputedStyle(document.querySelector('.topbar')).display,overlap:plates.some((a,i)=>plates.slice(i+1).some(b=>hit(a,b))),dock,result};
})()`;
// Layout overlaps a gate must see: plates with each other, plates with the board
// and pot, bet markers with the board, pot or another player's plate, small plate
// text, and a visible result strip over any of them (it must be on screen or in
// the flow under the table).
const STATE_SCRIPT=`(()=>{
  const vis=n=>n.getClientRects().length>0&&getComputedStyle(n).display!=='none'&&getComputedStyle(n).visibility!=='hidden';
  const R=n=>n.getBoundingClientRect(),hit=(a,b)=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1;
  const owner=n=>n.closest('[data-player-id]')?.dataset.playerId??null;
  const plates=[...document.querySelectorAll('.seat .plate')].filter(vis);
  const center=[...document.querySelectorAll('#board .card, #pots')].filter(vis);
  const markers=[...document.querySelectorAll('.bet-marker')].filter(vis);
  const plateOverlaps=[];plates.forEach((a,i)=>plates.slice(i+1).forEach(b=>{if(hit(R(a),R(b)))plateOverlaps.push([owner(a),owner(b)]);}));
  const tableHits=[];plates.forEach(p=>center.forEach(c=>{if(hit(R(p),R(c)))tableHits.push([owner(p),c.id||c.className]);}));
  const markerHits=[];markers.forEach(m=>{const who=m.dataset.playerId;[...center,...plates.filter(p=>owner(p)!==who)].forEach(t=>{if(hit(R(m),R(t)))markerHits.push([who,t.id||t.className||owner(t)]);});});
  const small=[...document.querySelectorAll('.table *, #action-bar *, #result-dock *')].filter(n=>vis(n)&&[...n.childNodes].some(c=>c.nodeType===3&&c.textContent.trim())).filter(n=>parseFloat(getComputedStyle(n).fontSize)<12).map(n=>n.className||n.id||n.tagName);
  const strip=document.querySelector('#hand-result'),table=R(document.querySelector('.table'));let result=null;
  if(vis(strip)){const r=R(strip);result={inside:r.left>=0&&r.right<=innerWidth+1&&((r.top>=0&&r.bottom<=innerHeight+1)||r.top>=table.bottom-1),hits:[...center,...plates].filter(n=>hit(r,R(n))).map(n=>n.id||n.className)};}
  return {scroll:document.documentElement.scrollWidth,plateOverlaps,tableHits,markerHits,small,result};
})()`;
export const STATE_SIZES=[[390,667],[1280,800]];
export const stateMatrix=()=>['turn','turn-fold-allin-out','ai-thinking','fold-allin-out','showdown-result'].flatMap(state=>STATE_SIZES.map(([w,h])=>`${state}-${w}x${h}`));
export const geometryCounts=({ci=false}={})=>ci?[2,6,9]:[2,6,8,9];
export function geometryCombos({ci=false}={}) {
  const combos=[];
  for(const count of geometryCounts({ci})) {
    for(const width of GEOMETRY_WIDTHS)for(const height of [667,900])combos.push(`${count}p-${width}x${height}`);
    for(const width of [1024,1280])combos.push(`${count}p-${width}x800`);
    // A phone held sideways (the table and its rail).
    for(const [width,height] of [[667,375],[844,390]])combos.push(`${count}p-${width}x${height}`);
  }
  return combos;
}
// Computed-colour contrast (design A2): text colour against the composited
// background under it (translucent layers over the felt or page), with the
// ancestors' opacity applied to both, judged at the WCAG size threshold.
export const CONTRAST_SCRIPT=`((selectors)=>{
  const hex=(v)=>{const m=/^#([0-9a-f]{6})$/i.exec(v.trim());return m?[0,2,4].map(i=>parseInt(m[1].slice(i,i+2),16)).concat(1):null;};
  const parse=(c)=>{if(!c||c==='transparent')return [0,0,0,0];let m=c.match(/^rgba?\\(([^)]+)\\)/);if(m){const p=m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number);return [p[0],p[1],p[2],p[3]??1];}m=c.match(/^color\\(srgb ([^)]+)\\)/);if(m){const p=m[1].split(/[\\s\\/]+/).filter(Boolean).map(Number);return [p[0]*255,p[1]*255,p[2]*255,p[3]??1];}return hex(c);};
  const over=(top,bottom)=>{const a=top[3]+bottom[3]*(1-top[3]);if(!a)return [0,0,0,0];return [0,1,2].map(i=>(top[i]*top[3]+bottom[i]*bottom[3]*(1-top[3]))/a).concat(a);};
  const mix=(c,back,o)=>[0,1,2].map(i=>c[i]*o+back[i]*(1-o)).concat(1);
  const lum=(c)=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;};return 0.2126*f(c[0])+0.7152*f(c[1])+0.0722*f(c[2]);};
  const root=getComputedStyle(document.documentElement);
  const page=hex(root.getPropertyValue('--c-bg'))??[0,0,0,1],felt=hex(root.getPropertyValue('--c-felt-mid'))??page;
  const out=[];let checked=0;
  for(const selector of selectors)for(const el of document.querySelectorAll(selector)){
    if(!el.getClientRects().length||!el.textContent.trim())continue;
    // WCAG exempts disabled controls (they wear opacity on purpose).
    if(el.disabled||el.closest('[disabled],[aria-disabled="true"]'))continue;
    const cs=getComputedStyle(el);if(cs.visibility==='hidden')continue;
    const layers=[];let opacity=1,backdrop=page,stopped=false;
    for(let n=el;n;n=n.parentElement){const s=getComputedStyle(n);opacity*=Number(s.opacity);
      if(stopped)continue;
      if(n.classList.contains('table')||n.classList.contains('replayer-felt')){backdrop=felt;stopped=true;continue;}
      const bg=parse(s.backgroundColor);layers.push(bg);if(bg[3]>=1)stopped=true;}
    let base=backdrop;for(const layer of layers.reverse())base=over(layer,base);
    let text=over(parse(cs.color),base);
    if(opacity<1){text=mix(text,backdrop,opacity);base=mix(base,backdrop,opacity);}
    checked+=1;
    const [hi,lo]=[lum(text),lum(base)].sort((a,b)=>b-a),ratio=(hi+0.05)/(lo+0.05);
    const size=parseFloat(cs.fontSize),bold=Number(cs.fontWeight)>=700,need=size>=24||(bold&&size>=18.66)?3:4.5;
    if(ratio<need)out.push({selector,text:el.textContent.trim().slice(0,24),ratio:Math.round(ratio*100)/100,need,size});
  }
  return {checked,out};
})`;
export async function runUiJourney(outDir,{ci=false}={}) {
  fs.mkdirSync(outDir,{recursive:true});
  const workspace=createBrowserWorkspace(),session=`ui-${randomUUID()}`,token=randomUUID();
  const checks=[],measurements=[];let relay,failure,publishId=0,view;
  const protectedStore=path.resolve('game'),before=hashTree(protectedStore);
  const browser=async(args)=>{
    const r=await runOwnedCommand('npx',['--yes','agent-browser@0.36.0','--session',session,'--json',...args],{timeoutMs:45000});
    assert.equal(r.exitCode,0,`${args[0]} failed: ${r.stderr}`);
    const result=JSON.parse(r.stdout);assert.notEqual(result.success,false,`${args[0]}: ${JSON.stringify(result).replaceAll(token,'[fixture]')}`);return result.data;
  };
  const evaluate=async(expr)=>{const value=await browser(['eval',expr]);return value?.result??value;};
  const publish=async(events=[],extra={})=>{
    const response=await fetch(`http://127.0.0.1:${relay.port}/api/publish`,{method:'POST',headers:{'content-type':'application/json',connection:'close'},body:JSON.stringify({token,publishId:++publishId,view,events,...extra})});
    const result=await response.json();
    assert.equal(response.status,200,`publish ${publishId}: ${result.code??response.status}`);return result;
  };
  const ready=async()=>{
    for(let i=0;i<25;i++){if(await evaluate("document.querySelector('#btn-raise')?.disabled===false"))return;await new Promise(r=>setTimeout(r,100));}
    const why=await evaluate("({raise:document.querySelector('#btn-raise')?.disabled,bar:document.querySelector('#action-bar')?.hidden,status:document.querySelector('#action-status')?.textContent,notice:document.querySelector('#action-notice')?.textContent,conn:document.querySelector('#conn-text')?.textContent,hand:document.querySelector('#hand-no')?.textContent,result:document.querySelector('#hand-result')?.hidden})");
    throw Error(`action readiness unavailable: ${JSON.stringify(why)}`);
  };
  const click=async(selector)=>{await browser(['snapshot','-i']);await browser(['click',selector]);};
  try {
    const historical=handRecordFixture(1,{actions:[{playerId:'user',street:'preflop',action:'raise',amount:125}]});historical.blinds=[25,50];
    // An engine-settled heads-up hand (same seats as the fixture) for the visual replayer.
    let settledState=createGame({aiCount:1,startStack:5000,levelEvery:10});settledState.handNo=2;
    settledState=startHand(settledState,{deck:fixedDeck()}).state;
    while(!legalFor(settledState).handOver){const legal=legalFor(settledState);const raise=legal.canCheck&&legal.street==='turn'&&legal.canRaise;
      settledState=applyAction(settledState,legal.toAct,raise?'raise':legal.canCheck?'check':'call',raise?legal.minRaiseTo:undefined).state;}
    const settledHand=settledState.lastHand;
    // A nine-handed engine hand for the crowded replayer layout.
    let fullState=createGame({aiCount:8,startStack:5000,levelEvery:10});fullState.handNo=3;
    fullState=startHand(fullState,{deck:fixedDeck()}).state;
    // Raises and folds, so bet pills and tags sit on seats at the same time.
    for(let turn=0;!legalFor(fullState).handOver;turn+=1){const legal=legalFor(fullState);
      const raise=legal.canRaise&&turn%5===0,fold=!raise&&!legal.canCheck&&turn%3===1;
      fullState=applyAction(fullState,legal.toAct,raise?'raise':fold?'fold':legal.canCheck?'check':'call',raise?legal.minRaiseTo:undefined).state;}
    const fullHand=fullState.lastHand;
    // A six-handed hand: two seats per side on a short desktop viewport.
    let sixState=createGame({aiCount:5,startStack:5000,levelEvery:10});sixState.handNo=4;
    sixState=startHand(sixState,{deck:fixedDeck()}).state;
    while(!legalFor(sixState).handOver){const legal=legalFor(sixState);const raise=legal.canRaise&&legal.street==='flop'&&legal.canCheck;
      sixState=applyAction(sixState,legal.toAct,raise?'raise':legal.canCheck?'check':'call',raise?legal.minRaiseTo:undefined).state;}
    const sixHand=sixState.lastHand;
    const fixturePlayers=[...defaultPlayers(),...['p2','p3','p4','p5','p6','p7','p8'].map(playerId=>({...defaultPlayers()[1],playerId}))];
    writeSecurityFixtures(workspace.root,{players:fixturePlayers,hands:[historical,handRecordFixture(2),settledHand,fullHand,sixHand],config:{replayReveal:'all'},state:{sessionToken:token}});
    relay=await startServer({gameDir:workspace.root,port:0,token});
    const origin=`http://127.0.0.1:${relay.port}`;
    for(const asset of ['design-tokens.css','ui-base.css','table.css','theme-boot.js','card-render.js','shell-embed.js','motion.js','chip-format.js','seat-format.js','amount-editor.js','dialog-controller.js','hand-result.js','replay-model.js','replayer.js','help-panel.js','display-settings.js','onboarding.js'])assert.equal((await fetch(`${origin}/${asset}`)).status,200);
    checks.push('assets');
    // The same table sizes the expected matrix names (CI included).
    for(const count of geometryCounts({ci})) {
      let state=createGame({aiCount:count-1});state.button=count===2?1:count-4;
      const dealt=startHand(state,{deck:fixedDeck()});state=dealt.state;view=userView(state);
      assert.ok(view.legal);
      await publish(dealt.events);
      await browser(['open',`${origin}/?token=${token}`]);await ready();
      if(!checks.includes('onboarding')) {
        // First turn in this browser: the guide sits in the side panel, outlines the
        // seat, leaves focus alone, ends on Esc and does not come back.
        const guide=await evaluate("(()=>{const card=document.querySelector('aside.side .onboarding-card');return {card:!!card,inCard:!!card&&card.contains(document.activeElement),seat:!!document.querySelector('.seat.is-hero .plate.onboarding-focus'),step:card?.querySelector('.onboarding-count')?.textContent}})()");
        assert.ok(guide.card&&!guide.inCard&&guide.seat&&guide.step==='처음 안내 1 / 3',JSON.stringify(guide));
        await browser(['press','Escape']);
        assert.equal(await evaluate("!!document.querySelector('.onboarding-card')||!!document.querySelector('.onboarding-focus')"),false);
        await browser(['reload']);await ready();
        assert.equal(await evaluate("!!document.querySelector('.onboarding-card')"),false,'seen once per browser');
        checks.push('onboarding');
      }
      for(const combo of geometryCombos({ci}).filter(key=>key.startsWith(`${count}p-`))) {
        const [width,height]=combo.slice(combo.indexOf('-')+1).split('x').map(Number);
        await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
        const metrics=await evaluate(`(()=>{const plates=[...document.querySelectorAll('.plate')].map(n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,size:parseFloat(getComputedStyle(n.querySelector('.amount-primary')).fontSize)}});const overlaps=[];for(let i=0;i<plates.length;i++)for(let j=i+1;j<plates.length;j++){const a=plates[i],b=plates[j];if(a.x<b.x+b.w-1&&a.x+a.w>b.x+1&&a.y<b.y+b.h-1&&a.y+a.h>b.y+1)overlaps.push([i,j]);}return {width:innerWidth,scroll:document.documentElement.scrollWidth,plates,overlaps};})()`);
        const markers=await evaluate(`(()=>{const visible=n=>!!n&&n.getClientRects().length>0&&getComputedStyle(n).display!=='none';return ${JSON.stringify(state.hand.posts)}.map(post=>{const seat=document.querySelector('.seat[data-player-id="'+post.playerId+'"]'),badge=seat.querySelector('.dealer-btn'),bet=document.querySelector('.bet-marker[data-player-id="'+post.playerId+'"]');return {role:badge?.textContent,betVisible:visible(bet)||visible(seat.querySelector('.seat-bet'))}})})()`);
        assert.equal(markers[0].role,count===2?'D/SB':'SB');
        assert.equal(markers[1].role,'BB');
        assert.ok(markers.every(m=>m.betVisible),JSON.stringify({count,width,markers}));
        measurements.push({combo,count,height,...metrics});
        await browser(['screenshot',path.join(outDir,`table-${combo}.png`)]);
        const crossings=await evaluate(STATE_SCRIPT);
        assert.ok(crossings.tableHits.length===0&&crossings.markerHits.length===0&&crossings.small.length===0,`seat/board/pot/marker overlap or text under 12px ${combo}: ${JSON.stringify(crossings)}`);
        assert.ok(metrics.scroll<=width,`horizontal overflow ${count}/${width}: ${metrics.scroll}`);
        assert.equal(metrics.plates.length,count);assert.deepEqual(metrics.overlaps,[],`seat overlap ${count}/${width}`);
        assert.ok(metrics.plates.every(p=>p.size>=12),`stack font ${count}/${width}`);
        if(count>2) assert.ok(metrics.plates[1].x<metrics.plates.at(-1).x,`seat order ${count}/${width}`);
      }
    }
    checks.push('responsive');
    checks.push('blind-and-bet-markers');
    assert.deepEqual(measurements.map(row=>row.combo),geometryCombos({ci}),'the geometry matrix ran exactly the expected combinations');
    checks.push('geometry-matrix');
    // Contrast on the live turn: plates on the felt, secondary amounts, the action bar.
    const contrastPass=async(label,selectors,minimum)=>{
      const failures=[];
      for(const theme of ['b','a','c']){
        await evaluate(theme==='b'?"document.documentElement.removeAttribute('data-theme')":`document.documentElement.setAttribute('data-theme','${theme}')`);
        // Theme colours change immediately but button backgrounds transition.
        // Measure the settled theme, preserving all contrast thresholds.
        await evaluate("Promise.all(document.getAnimations().filter(animation => 'transitionProperty' in animation).map(animation => animation.finished.catch(() => {})))");
        const {checked,out}=await evaluate(`${CONTRAST_SCRIPT}(${JSON.stringify(selectors)})`);
        assert.ok(checked>=minimum,`${label}/${theme}: only ${checked} elements measured`);
        measurements.push({contrast:label,theme,checked});
        for(const row of out)failures.push({label,theme,...row});
      }
      await evaluate("document.documentElement.removeAttribute('data-theme')");
      return failures;
    };
    await browser(['set','viewport','1280','800']);await browser(['snapshot','-i']);
    // Embedded turn: no page overflow, no plate overlap, the dock within reach.
    const embedded=[];
    const measureEmbedded=async(stateName,expectResult)=>{
      await evaluate("document.body.classList.add('embedded')");
      for(const [width,height] of EMBEDDED_SIZES){
        await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
        const fit=await evaluate(EMBEDDED_TABLE_SCRIPT);
        assert.ok(fit.scrollX<=1&&fit.topbar==='none'&&!fit.overlap&&fit.dock!==false,JSON.stringify({stateName,width,height,fit}));
        if(expectResult)assert.deepEqual(fit.result&&{inside:fit.result.inside,hits:fit.result.hits},{inside:true,hits:[]},JSON.stringify({stateName,width,height,fit}));
        await browser(['screenshot',path.join(outDir,`embedded-${stateName}-${width}x${height}.png`)]);
        embedded.push(`${stateName}-${width}x${height}`);
      }
      await evaluate("document.body.classList.remove('embedded')");
    };
    await measureEmbedded('turn',false);
    await browser(['set','viewport','1280','800']);await browser(['snapshot','-i']);
    const turnContrast=await contrastPass('turn',['.plate-name','.plate-stack .amount-primary','.plate .amount-secondary','.plate-tag','.bet-amount','.pot-label','.pot-amount','#action-bar button','.action-summary','.table-context','.tabs button'],20);
    assert.deepEqual(turnContrast,[],JSON.stringify(turnContrast));
    await browser(['set','viewport','1094','500']);await browser(['snapshot','-i']);
    const veryShort=await evaluate(`(()=>{const plates=[...document.querySelectorAll('.plate')].map(n=>n.getBoundingClientRect());return {overflow:getComputedStyle(document.body).overflowY,width:document.documentElement.scrollWidth,overlap:plates.some((a,i)=>plates.slice(i+1).some(b=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1))}})()`);
    assert.notEqual(veryShort.overflow,'hidden');
    assert.equal(veryShort.overlap,false,JSON.stringify(veryShort));
    assert.ok(veryShort.width<=1094,JSON.stringify(veryShort));
    checks.push('very-short-desktop');
    // Include the user's short desktop frame (outer lobby header already removed).
    for (const [width,height] of [[1094,559],[1440,720],[1280,640]]) {
      await browser(['set','viewport',String(width),String(height)]);
      await browser(['snapshot','-i']);
      const fit=await evaluate(`(()=>{const body=document.body,a=document.querySelector('#action-bar').getBoundingClientRect(),plates=[...document.querySelectorAll('.plate')].map(n=>n.getBoundingClientRect());return {height:innerHeight,width:innerWidth,scrollWidth:document.documentElement.scrollWidth,scroll:body.scrollHeight,bottom:a.bottom,top:a.top,plates:plates.every(r=>r.top>=0&&r.bottom<=a.top),overlap:plates.some((r,i)=>plates.slice(i+1).some(s=>r.left<s.right-1&&r.right>s.left+1&&r.top<s.bottom-1&&r.bottom>s.top+1))}})()`);
      assert.ok(fit.scroll<=height+1,JSON.stringify({width,height,fit}));
      assert.ok(fit.scrollWidth<=width+1,JSON.stringify(fit));
      assert.ok(fit.bottom<=height&&fit.top>=0,JSON.stringify(fit));
      assert.equal(fit.plates,true,JSON.stringify(fit));
      assert.equal(fit.overlap,false,JSON.stringify(fit));
      const spacing=await evaluate(`(()=>{const shapes=[...document.querySelectorAll('.seat .plate,.seat .card,.seat .dealer-btn')].filter(n=>n.getClientRects().length).map(n=>({player:n.closest('.seat').dataset.playerId,kind:n.className,...n.getBoundingClientRect().toJSON()}));let minGap=Infinity,closest=null;for(let i=0;i<shapes.length;i++)for(let j=i+1;j<shapes.length;j++){const a=shapes[i],b=shapes[j];if(a.player!==b.player){const gap=Math.hypot(Math.max(a.left-b.right,b.left-a.right,0),Math.max(a.top-b.bottom,b.top-a.bottom,0));if(gap<minGap){minGap=gap;closest=[a,b];}}}const hero=document.querySelector('.seat.is-hero'),cards=[...hero.querySelectorAll('.card--hero')].map(n=>n.getBoundingClientRect());return {minGap,closest,cardToPlate:hero.querySelector('.plate').getBoundingClientRect().top-Math.max(...cards.map(r=>r.bottom))}})()`);
      assert.ok(spacing.minGap>=8,JSON.stringify({width,height,spacing}));
      assert.ok(spacing.cardToPlate>=8,JSON.stringify({width,height,spacing}));
      await browser(['screenshot',path.join(outDir,`desktop-fit-${width}-${height}.png`)]);
    }
    const classic=await evaluate(`(()=>{const t=document.querySelector('.table').getBoundingClientRect(),cards=[...document.querySelectorAll('.card--hero')].map(n=>({width:n.offsetWidth,height:n.offsetHeight,rank:parseFloat(getComputedStyle(n.querySelector('.card-rank')).fontSize)}));return {ratio:t.width/t.height,cards}})()`);
    assert.ok(Math.abs(classic.ratio-1.83)<0.01,JSON.stringify(classic));
    assert.equal(classic.cards.length,2);
    assert.ok(classic.cards.every(c=>c.width>=56&&c.width<=64&&c.height>=80&&c.height<=90&&c.rank>=22),JSON.stringify(classic));
    checks.push('desktop-viewport-fit');
    // Desktop log scrolling must use the same element as paintLog and log-new.
    await click('#tab-log');
    await evaluate("const n=document.querySelector('#log-list');n.scrollTop=n.scrollHeight");
    await publish(Array.from({length:60},(_,i)=>({type:'narration',text:`Desktop reading fixture ${i}`})));
    const logPosition=()=>evaluate("(()=>{const n=document.querySelector('#log-list');return {top:n.scrollTop,remaining:n.scrollHeight-n.clientHeight-n.scrollTop}})()");
    assert.ok((await logPosition()).remaining<2,'desktop log should follow new events');
    await evaluate("document.querySelector('#log-list').scrollTop=0");
    await publish([{type:'narration',text:'Desktop unread event'}]);
    assert.equal((await logPosition()).top,0,'desktop reading position preserved');
    assert.equal(await evaluate("document.querySelector('#log-new').hidden"),false);
    await click('#log-new');
    assert.ok((await logPosition()).remaining<2,'latest event button scrolls the visible log');
    await publish([{type:'narration',text:'Desktop follow event'}]);
    assert.ok((await logPosition()).remaining<2,'desktop log keeps following');
    checks.push('desktop-log-follow');

    const ownView=view;
    let turnState=createGame({aiCount:8});turnState.button=5;
    turnState=startHand(turnState,{deck:fixedDeck()}).state;
    const opponentView=userView(applyAction(turnState,'user','call').state);
    const tableRect=()=>evaluate("document.querySelector('.table').getBoundingClientRect().toJSON()");
    for(const [width,height] of [[1094,559],[1280,640],[1440,720]]) {
      await browser(['set','viewport',String(width),String(height)]);
      view=ownView;await publish();await browser(['snapshot','-i']);
      const before=await tableRect();
      view=opponentView;await publish();await browser(['snapshot','-i']);
      const during=await tableRect();
      assert.equal(await evaluate("document.querySelector('#action-bar').hidden"),true);
      for(const field of ['x','y','width','height'])assert.ok(Math.abs(before[field]-during[field])<1,JSON.stringify({width,height,before,during}));
      view=ownView;await publish();await browser(['snapshot','-i']);
      const after=await tableRect();
      for(const field of ['x','y','width','height'])assert.ok(Math.abs(before[field]-after[field])<1);
    }
    checks.push('turn-layout-stability');
    // Presentation stress: every seat has committed chips at once.
    view={...ownView,seats:ownView.seats.map(seat=>({...seat,bet:125}))};await publish();
    for(const [width,height] of [[1094,559],[1440,900]]) {
      await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
      const bets=await evaluate(`(()=>{const visible=n=>n.getClientRects().length&&getComputedStyle(n).display!=='none',targets=[...document.querySelectorAll('.plate,.seat .card,#board .card,#pots')].filter(visible),overlaps=[],gaps=[];for(const m of [...document.querySelectorAll('.bet-marker')].filter(visible)){const a=m.getBoundingClientRect(),plate=m.closest('.plate'),p=plate.getBoundingClientRect();gaps.push(Math.hypot(Math.max(a.left-p.right,p.left-a.right,0),Math.max(a.top-p.bottom,p.top-a.bottom,0)));for(const n of targets){if(n===plate)continue;const b=n.getBoundingClientRect();if(a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1)overlaps.push({player:m.dataset.playerId,target:n.className,targetPlayer:n.closest('.seat')?.dataset.playerId,marker:a.toJSON(),targetRect:b.toJSON()});}}return {gaps,overlaps}})()`);
      assert.equal(bets.gaps.length,ownView.seats.length,'every betting seat, the viewer included, shows one marker');
      assert.ok(bets.gaps.every(gap=>gap>=4&&gap<=9),JSON.stringify(bets));
      assert.deepEqual(bets.overlaps,[],JSON.stringify({width,height,bets}));
      await browser(['screenshot',path.join(outDir,`bet-spacing-${width}-${height}.png`)]);
    }
    view=ownView;await publish();checks.push('bet-owner-spacing');
    // The phone dock (mobile table design §2.6): one height under the table in every
    // state, the buttons on the screen's bottom edge and really pressable, clear of
    // every plate, and no page scroll. The table box does not move between turns.
    const DOCK_SCRIPT=`(()=>{const vis=n=>!!n&&n.getClientRects().length>0&&getComputedStyle(n).display!=='none';const hit=(x,y)=>x.left<y.right-1&&x.right>y.left+1&&x.top<y.bottom-1&&x.bottom>y.top+1;
      const a=document.querySelector('#action-bar'),r=a.getBoundingClientRect(),plates=[...document.querySelectorAll('.seat .plate')].filter(vis).map(n=>n.getBoundingClientRect());
      const buttons=[...a.querySelectorAll('button'),...document.querySelectorAll('.table-context button,.table-context select')].filter(vis);
      const pressable=['#btn-fold',document.querySelector('#btn-check').hidden?'#btn-call':'#btn-check','#btn-raise'].map(sel=>{const b=document.querySelector(sel),q=b.getBoundingClientRect(),h=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return !!h&&b.contains(h);});
      return {hidden:a.hidden,compact:matchMedia(${JSON.stringify(COMPACT_QUERY)}).matches,top:r.top,bottom:r.bottom,height:innerHeight,scrollY:document.documentElement.scrollHeight-innerHeight,scrollX:document.documentElement.scrollWidth-innerWidth,
        clear:plates.every(p=>!hit(p,r)),controls:buttons.every(n=>n.getBoundingClientRect().height>=44)&&[...a.querySelectorAll('input,select'),...document.querySelectorAll('.table-context select')].filter(vis).every(n=>{const q=n.getBoundingClientRect();return q.width>=44&&q.height>=44;}),pressable,table:JSON.stringify(document.querySelector('.table').getBoundingClientRect())};})()`;
    const phoneTables={};
    for(const [width,height] of [[390,667],[360,640],[390,844]]) {
      await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
      const dock=await evaluate(DOCK_SCRIPT);
      assert.ok(!dock.hidden&&dock.compact&&dock.top>=0&&dock.bottom<=dock.height+1&&dock.bottom>=dock.height-24&&dock.scrollY<=1&&dock.scrollX<=1&&dock.clear&&dock.controls&&dock.pressable.every(Boolean),JSON.stringify({width,height,dock}));
      phoneTables[`${width}x${height}`]=dock.table;
      await browser(['screenshot',path.join(outDir,`mobile-dock-${width}x${height}.png`)]);
    }
    // A recovery state that overflows the dock starts at its top: scrolling reaches
    // the status and its button first, and the buttons at the end.
    const overflow=await evaluate(`(()=>{const area=document.querySelector('.action-area'),status=document.querySelector('#action-status'),fb=status.closest('.action-feedback'),retry=document.querySelector('#action-retry');
      const saved={text:status.textContent,routine:fb.classList.contains('is-routine'),retry:retry.hidden};
      fb.classList.remove('is-routine');status.textContent='응답을 확인하지 못했습니다 · '.repeat(12);retry.hidden=false;
      area.scrollTop=0;const a=area.getBoundingClientRect(),top=fb.getBoundingClientRect().top>=a.top-1,scrolls=area.scrollHeight>area.clientHeight+1;
      area.scrollTop=area.scrollHeight;const bottom=document.querySelector('#btn-raise').getBoundingClientRect().bottom<=area.getBoundingClientRect().bottom+1;
      status.textContent=saved.text;fb.classList.toggle('is-routine',saved.routine);retry.hidden=saved.retry;area.scrollTop=0;
      return {scrolls,top,bottom};})()`);
    assert.deepEqual(overflow,{scrolls:true,top:true,bottom:true},JSON.stringify(overflow));
    // The viewer's turn, another's turn and back: the phone table box stays put.
    for(const [width,height] of [[390,667],[360,640]]) {
      await browser(['set','viewport',String(width),String(height)]);
      view=opponentView;await publish();await browser(['snapshot','-i']);
      assert.equal(await evaluate("document.querySelector('#action-bar').hidden"),true);
      assert.equal(await evaluate("JSON.stringify(document.querySelector('.table').getBoundingClientRect())"),phoneTables[`${width}x${height}`],`${width}x${height}: another's turn`);
      view=ownView;await publish();await ready();
      assert.equal(await evaluate("JSON.stringify(document.querySelector('.table').getBoundingClientRect())"),phoneTables[`${width}x${height}`],`${width}x${height}: own turn again`);
    }
    checks.push('mobile-turn-stability');
    // A phone held sideways: the dock is a rail; its sheet stays in the rail.
    for(const [width,height] of [[667,375],[844,390]]) {
      await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
      const rail=await evaluate(DOCK_SCRIPT);
      assert.ok(!rail.hidden&&rail.compact&&rail.top>=0&&rail.bottom<=rail.height+1&&rail.scrollY<=1&&rail.scrollX<=1&&rail.clear&&rail.controls&&rail.pressable.every(Boolean),JSON.stringify({width,height,rail}));
      await evaluate("document.querySelector('#action-options-toggle').click()");
      const open=await evaluate(DOCK_SCRIPT);
      assert.ok(open.scrollY<=1&&open.scrollX<=1&&open.controls&&open.pressable.every(Boolean)&&open.table===rail.table,JSON.stringify({width,height,open}));
      // A rejection's status and notice stay in the rail above the sheet: the rail
      // scrolls to the amount field and the memo, and the buttons stay pressable.
      const crowded=await evaluate(`(()=>{const status=document.querySelector('#action-status'),fb=status.closest('.action-feedback'),notice=document.querySelector('#action-notice'),area=document.querySelector('.action-area');
        const saved={text:status.textContent,routine:fb.classList.contains('is-routine'),notice:notice.textContent,hidden:notice.hidden};
        fb.classList.remove('is-routine');status.textContent='액션이 거부됐습니다. 현재 가능한 액션을 다시 고르세요.';notice.textContent='엔진이 이 액션을 받지 않았습니다 · '.repeat(3);notice.hidden=false;
        const press=n=>{n.scrollIntoView({block:'center'});const q=n.getBoundingClientRect(),h=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return !!h&&n.contains(h);};
        const reach=['#raise-amount','#intent-note','#btn-fold','#btn-raise'].map(sel=>press(document.querySelector(sel)));
        const panel=document.querySelector('.raise-panel').getBoundingClientRect().height;
        const mirror=document.querySelector('#sheet-status'),mirrorSaved={text:mirror.textContent,hidden:mirror.hidden};
        mirror.textContent=notice.textContent;mirror.hidden=false;const mirrorDisplay=getComputedStyle(mirror).display;
        mirror.textContent=mirrorSaved.text;mirror.hidden=mirrorSaved.hidden;
        status.textContent=saved.text;fb.classList.toggle('is-routine',saved.routine);notice.textContent=saved.notice;notice.hidden=saved.hidden;area.scrollTop=0;
        return {reach,panel,mirrorDisplay};})()`);
      // Sideways the rail leaves the dock's own lines in view, so the mirror stays hidden.
      assert.ok(crowded.reach.every(Boolean)&&crowded.panel>=120&&crowded.mirrorDisplay==='none',JSON.stringify({width,height,crowded}));
      await browser(['screenshot',path.join(outDir,`mobile-landscape-sheet-${width}x${height}.png`)]);
      await evaluate("document.querySelector('#action-options-toggle').click()");
    }
    checks.push('mobile-landscape');
    // Layout boundaries: the phone shell exactly where layout-mode.js says, and a
    // records sheet left open across the boundary closes and frees the table.
    for(const [width,height,compact] of [[600,900,true],[601,900,false],[844,500,true],[844,501,false],[1024,500,false],[390,667,true]]) {
      await browser(['set','viewport',String(width),String(height)]);
      const at=await evaluate(`({query:matchMedia(${JSON.stringify(COMPACT_QUERY)}).matches,button:getComputedStyle(document.querySelector('#side-open')).display!=='none'})`);
      assert.deepEqual(at,{query:compact,button:compact},JSON.stringify({width,height}));
    }
    await evaluate("document.querySelector('#side-open').click()");
    assert.equal(await evaluate("document.querySelector('.table-wrap').inert"),true);
    // A sheet left open across the boundary is re-placed on the way back.
    await evaluate("document.querySelector('#side-close').click();document.querySelector('#action-options-toggle').click();true");
    await browser(['set','viewport','601','900']);await publish();
    await browser(['set','viewport','390','667']);await evaluate("dispatchEvent(new Event('resize'));true");
    const replaced=await evaluate("(()=>{const bar=document.querySelector('#action-bar'),stage=document.querySelector('.stage').getBoundingClientRect(),bottom=Math.max(...[...document.querySelectorAll('#board .card, #pots')].map(n=>n.getBoundingClientRect().bottom));return {open:bar.classList.contains('options-expanded'),top:Math.round(bar.getBoundingClientRect().top-stage.top),want:Math.round(bottom-stage.top+8)};})()");
    assert.ok(replaced.open&&Math.abs(replaced.top-replaced.want)<=1,JSON.stringify(replaced));
    await evaluate("document.querySelector('#action-options-toggle').click();document.querySelector('#side-open').click();true");
    await browser(['set','viewport','601','900']);
    // The media query's change event comes with the next rendered frame (late in a
    // hidden window); any repaint settles it too.
    await publish();
    await browser(['wait','--fn',"!document.querySelector('#side-panel').classList.contains('is-open')"]);
    assert.deepEqual(await evaluate("({open:document.querySelector('#side-panel').classList.contains('is-open'),inert:document.querySelector('.table-wrap').inert,expanded:document.querySelector('#side-open').getAttribute('aria-expanded')})"),{open:false,inert:false,expanded:'false'});
    await browser(['set','viewport','390','667']);await browser(['snapshot','-i']);
    checks.push('layout-boundaries');

    await evaluate("window.actionBodies=[];window.originalFetch=window.fetch;window.fetch=(url,options)=>{if(url==='/api/action'&&options?.body)window.actionBodies.push(JSON.parse(options.body));return window.originalFetch(url,options);}");
    assert.match(await evaluate("document.querySelector('#pots').textContent"),/1.5 BB/);checks.push('pot-total');
    // A size in the dock only selects: the raise button shows it, nothing is sent.
    const raiseLabelBefore=await evaluate("document.querySelector('#btn-raise').textContent");
    await evaluate("[...document.querySelectorAll('#action-bar .preset')].find(n=>n.getClientRects().length&&!n.disabled&&n.dataset.preset==='pot').click()");
    assert.equal(await evaluate('window.actionBodies.length'),0,'a size press sends nothing');
    assert.notEqual(await evaluate("document.querySelector('#btn-raise').textContent"),raiseLabelBefore,'the raise button shows the chosen size');
    checks.push('mobile-dock');
    await click('#action-options-toggle');
    assert.notEqual(await evaluate('document.activeElement?.id'),'raise-amount','opening the sheet raises no keyboard');
    await browser(['fill','#intent-note','fixture intention']);
    // Big blinds are the default unit: the field reads and writes BB, the payload stays chips.
    const bbText=chips=>formatBbInput(chips,view.blinds[1]);
    assert.equal(await evaluate("document.querySelector('#raise-amount-label').textContent"),'총액 (BB)');
    assert.equal(await evaluate("document.querySelector('#raise-amount').getAttribute('inputmode')"),'decimal');
    await browser(['fill','#raise-amount',bbText(view.legal.minRaiseTo)]);
    await browser(['fill','#raise-amount','9999999']);await browser(['press','ArrowUp']);
    assert.equal(await evaluate("document.querySelector('#raise-amount').value"),bbText(Math.min(view.legal.minRaiseTo+view.blinds[1],view.legal.maxRaiseTo)));
    assert.equal(await evaluate("document.querySelector('#btn-raise .amount-secondary').textContent"),`${Math.min(view.legal.minRaiseTo+view.blinds[1],view.legal.maxRaiseTo).toLocaleString('ko-KR')} 칩`);
    for(const invalid of ['-5','1e3','1,2','','１２３','2.555']) {
      await browser(['fill','#raise-amount',invalid]);await browser(['press','Enter']);await publish();
      assert.equal(await evaluate("document.querySelector('#raise-amount').value"),invalid);
      assert.equal(await evaluate('window.actionBodies.length'),0);
    }
    // A malformed amount survives the unit toggle as typed and is never sent.
    await browser(['fill','#raise-amount','2.555']);await browser(['press','Tab']);await publish();
    await browser(['select','#display-unit','chips']);
    assert.equal(await evaluate("document.querySelector('#raise-amount').value"),'2.555');
    assert.equal(await evaluate("document.querySelector('#raise-amount-label').textContent"),'총액 (칩)');
    assert.equal(await evaluate("document.querySelector('#intent-note').value"),'fixture intention');
    await click('#btn-raise');
    const receipt=await fetch(`${origin}/api/action-status?token=${token}`).then(r=>r.json());
    assert.notEqual(receipt.phase,'accepted');assert.notEqual(receipt.phase,'delivered');
    assert.equal(await evaluate('window.actionBodies.length'),0);
    checks.push('invalid-input','bb-toggle');
    await browser(['fill','#raise-amount','9999999']);await browser(['press','Tab']);await click('#btn-raise');
    const first=await fetch(`${origin}/api/action-status?token=${token}`).then(r=>r.json());assert.notEqual(first.phase,'accepted');
    assert.equal(Number((await evaluate("document.querySelector('#raise-amount').value")).replaceAll(',','')),view.legal.maxRaiseTo);
    assert.equal(await evaluate('window.actionBodies.length'),0);
    checks.push('clamp-confirmation');
    assert.match(await evaluate("document.querySelector('#amount-error').textContent"),/다시 눌러 제출/);
    await publish();assert.match(await evaluate("document.querySelector('#amount-error').textContent"),/다시 눌러 제출/);
    // The raise sheet (design §2.7): the same table box, the board and pot uncovered
    // (whole boxes), the summary on screen with this view's numbers, every sheet
    // control a pressable 44px target, and the stepper inside the legal range.
    const SHEET_SCRIPT=`(()=>{const vis=n=>!!n&&n.getClientRects().length>0&&getComputedStyle(n).display!=='none';const hit=(x,y)=>x.left<y.right-1&&x.right>y.left+1&&x.top<y.bottom-1&&x.bottom>y.top+1;
      const a=document.querySelector('#action-bar'),r=a.getBoundingClientRect(),s=document.querySelector('#action-summary'),sr=s.getBoundingClientRect();
      const press=n=>{const q=n.getBoundingClientRect(),h=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return !!h&&n.contains(h);};
      return {open:a.classList.contains('options-expanded'),inside:r.top>=0&&r.bottom<=innerHeight+1,covered:[...document.querySelectorAll('#board .card, #pots')].filter(vis).filter(n=>hit(n.getBoundingClientRect(),r)).map(n=>n.id||n.className),
        summary:s.textContent,summaryShown:sr.width>40&&sr.height>8&&sr.top>=r.top-1&&sr.bottom<=r.bottom+1,controls:[...a.querySelectorAll('button')].filter(vis).every(n=>n.getBoundingClientRect().height>=44)&&[...a.querySelectorAll('input,select')].filter(vis).every(n=>{const q=n.getBoundingClientRect();return q.width>=44&&q.height>=44;}),
        pressable:['#btn-fold','#btn-raise','#raise-dec','#raise-inc','#action-options-toggle'].map(sel=>press(document.querySelector(sel))),table:JSON.stringify(document.querySelector('.table').getBoundingClientRect())};})()`;
    const raiseSheet=await evaluate(SHEET_SCRIPT);
    const sheetHero=view.seats.find(seat=>seat.playerId==='user');
    assert.ok(raiseSheet.open&&raiseSheet.inside&&raiseSheet.covered.length===0&&raiseSheet.summaryShown&&raiseSheet.controls&&raiseSheet.pressable.every(Boolean)&&raiseSheet.table===phoneTables['390x667'],JSON.stringify(raiseSheet));
    assert.ok(raiseSheet.summary.includes(sheetHero.stack.toLocaleString('ko-KR'))&&raiseSheet.summary.includes(cardLabel(parseCard(view.myCards[0]))),raiseSheet.summary);
    await browser(['screenshot',path.join(outDir,'mobile-raise-sheet-390x667.png')]);
    // Upright the sheet covers the dock's status line, so a status shows in its own row.
    const mirrorRow=await evaluate(`(()=>{const m=document.querySelector('#sheet-status'),saved={text:m.textContent,hidden:m.hidden};m.textContent='액션이 거부됐습니다. 현재 가능한 액션을 다시 고르세요.';m.hidden=false;
      const R=n=>n.getBoundingClientRect(),hit=(a,b)=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1,r=R(m);
      const out={display:getComputedStyle(m).display,clear:[...document.querySelectorAll('#action-summary,#decision-aid,#action-options-toggle,.raise-panel')].filter(n=>n.getClientRects().length).every(n=>!hit(r,R(n)))};
      m.textContent=saved.text;m.hidden=saved.hidden;return out;})()`);
    assert.deepEqual(mirrorRow,{display:'block',clear:true},JSON.stringify(mirrorRow));
    const fieldChips=()=>evaluate("Number(document.querySelector('#raise-amount').value.replaceAll(',',''))");
    await evaluate("document.querySelector('#raise-inc').click()");
    assert.equal(await fieldChips(),view.legal.maxRaiseTo,'＋ at the maximum stays there');
    await evaluate("document.querySelector('#raise-dec').click()");
    assert.equal(await fieldChips(),Math.max(view.legal.minRaiseTo,view.legal.maxRaiseTo-view.blinds[1]),'− takes one big blind off in chips');
    await browser(['select','#display-unit','bb']);
    const sliderChips=()=>evaluate("Number(document.querySelector('#raise-slider').value)");
    const beforeBb=await sliderChips();
    await evaluate("document.querySelector('#raise-dec').click()");
    assert.equal(await sliderChips(),stepRaiseTo(beforeBb,view.legal,view.blinds[1],-1),'− in big blinds steps half a big blind');
    await browser(['select','#display-unit','chips']);
    assert.equal(await evaluate('window.actionBodies.length'),0,'stepping sends nothing');
    // Other phones, the lobby frame and a keyboard-short screen: the board and pot stay
    // uncovered; with too little room the whole sheet scrolls under fixed buttons.
    for(const [width,height,embedded] of [[360,640,false],[390,590,true],[390,480,false]]) {
      await browser(['set','viewport',String(width),String(height)]);
      await evaluate(`document.body.classList.toggle('embedded',${embedded});dispatchEvent(new Event('resize'));true`);
      const small=await evaluate(`(()=>{const r=${SHEET_SCRIPT};const a=document.querySelector('#action-bar');a.scrollTop=a.scrollHeight;const press=sel=>{const n=document.querySelector(sel),q=n.getBoundingClientRect(),h=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return !!h&&n.contains(h);};const end=['#btn-fold','#btn-raise'].map(press);a.scrollTop=0;return {...r,cramped:a.classList.contains('is-cramped'),end};})()`);
      assert.ok(small.open&&small.inside&&small.covered.length===0&&small.controls&&small.end.every(Boolean)&&small.pressable[0]&&small.pressable[1],JSON.stringify({width,height,small}));
      if(height===480)assert.equal(small.cramped,true,'a keyboard-short screen scrolls the whole sheet');
      await browser(['screenshot',path.join(outDir,`mobile-raise-sheet-${width}x${height}.png`)]);
    }
    await evaluate("document.body.classList.remove('embedded');true");
    await browser(['set','viewport','390','667']);await evaluate("dispatchEvent(new Event('resize'));true");
    await evaluate("document.querySelector('#action-options-toggle').click()");
    assert.equal(await evaluate("document.querySelector('#action-bar').classList.contains('options-expanded')"),false);
    checks.push('mobile-raise-sheet');
    view={...view,seats:view.seats.map((s,i)=>i===1?{...s,out:true,stack:0}:s)};await publish();
    assert.equal(await evaluate("document.querySelector('.seat[data-player-id=p1]').classList.contains('is-out')"),true);
    assert.equal(await evaluate("document.querySelectorAll('[data-player-id=p1] .card--back').length"),0);checks.push('elimination');
    await evaluate("document.querySelector('[data-player-id=p1] .plate').scrollIntoView({block:'center'})");
    await click('[data-player-id=p1] .plate');
    assert.equal(await evaluate("document.querySelector('#seat-overlay').hidden"),false);
    assert.equal(await evaluate("document.querySelector('main').inert"),true);
    await browser(['press','Tab']);assert.equal(await evaluate('document.activeElement.id'),'seat-close');
    await browser(['press','Shift+Tab']);assert.equal(await evaluate('document.activeElement.id'),'seat-close');
    await browser(['press','Escape']);assert.equal(await evaluate("document.activeElement.closest('[data-player-id]')?.dataset.playerId"),'p1');
    assert.equal(await evaluate("document.querySelector('main').inert"),false);
    await publish();assert.equal(await evaluate("document.activeElement.closest('[data-player-id]')?.dataset.playerId"),'p1');
    checks.push('keyboard-dialog');
    // On a phone the panels live in the records sheet: open it first.
    const openRecords=async()=>{if(await evaluate("getComputedStyle(document.querySelector('#side-open')).display!=='none'&&document.querySelector('#side-open').getAttribute('aria-expanded')!=='true'"))await click('#side-open');};
    await openRecords();
    await click('#tab-log');
    await publish(Array.from({length:40},(_,i)=>({type:'narration',text:`Reading fixture ${i}`})));
    await evaluate("document.querySelector('#log-list').scrollTop=0");await publish([{type:'narration',text:'New event'}]);
    assert.equal(await evaluate("document.querySelector('#log-list').scrollTop"),0);
    assert.equal(await evaluate("document.querySelector('#log-new').hidden"),false);checks.push('reading');
    await publish([{type:'narration',text:'Second new event'}]);
    assert.match(await evaluate("document.querySelector('#log-new').textContent"),/2개/);
    await browser(['select','#display-unit','bb']);
    assert.equal(await evaluate("document.querySelector('#log-list').scrollTop"),0);
    // The records sheet (design §2.8) covers the table only: the dock stays usable
    // and covered seats leave the tab order; Esc closes it and focus comes home.
    const drawer=await evaluate(`(()=>{const side=document.querySelector('#side-panel'),r=side.getBoundingClientRect(),dock=document.querySelector('.action-area').getBoundingClientRect(),hud=document.querySelector('.table-context').getBoundingClientRect();
      const fold=document.querySelector('#btn-fold'),q=fold.getBoundingClientRect(),h=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);
      return {open:side.classList.contains('is-open'),expanded:document.querySelector('#side-open').getAttribute('aria-expanded'),inert:document.querySelector('.table-wrap').inert,overDock:r.bottom>dock.top+1,underHud:r.top>=hud.bottom-1,foldPressable:!!h&&fold.contains(h),tab:document.querySelector('#tab-log').getClientRects().length>0};})()`);
    assert.deepEqual(drawer,{open:true,expanded:'true',inert:true,overDock:false,underHud:true,foldPressable:true,tab:true},JSON.stringify(drawer));
    await browser(['screenshot',path.join(outDir,'mobile-drawer-390x667.png')]);
    // The two sheets never share the screen; the close button and the scrim close it too.
    const sheets="({raise:document.querySelector('#action-bar').classList.contains('options-expanded'),records:document.querySelector('#side-panel').classList.contains('is-open')})";
    await evaluate("document.querySelector('#action-options-toggle').click()");
    assert.deepEqual(await evaluate(sheets),{raise:true,records:false},'adjusting closes the records sheet');
    await evaluate("document.querySelector('#side-open').click()");
    assert.deepEqual(await evaluate(sheets),{raise:false,records:true},'the records sheet folds the raise sheet');
    await evaluate("document.querySelector('#side-close').click()");
    assert.deepEqual(await evaluate(sheets),{raise:false,records:false});
    await evaluate("document.querySelector('#side-open').click()");await evaluate("document.querySelector('#side-scrim').click()");
    assert.deepEqual(await evaluate(sheets),{raise:false,records:false});
    await evaluate("document.querySelector('#side-open').click()");
    await evaluate("document.querySelector('#tab-log').focus()");await browser(['press','Escape']);
    assert.deepEqual(await evaluate("({open:document.querySelector('#side-panel').classList.contains('is-open'),inert:document.querySelector('.table-wrap').inert,focus:document.activeElement?.id})"),{open:false,inert:false,focus:'side-open'});
    await browser(['reload']);await ready();
    assert.equal(await evaluate("document.querySelector('.seat[data-player-id=p1]').classList.contains('is-out')"),true);checks.push('reload');
    // Motion is decoration over the final DOM: the reduce setting creates nothing, a live bet
    // pops its marker, a street change flies chips to the pot, and nothing lingers after 300ms.
    const mover=view.seats.find(s=>s.playerId!=='user'&&!s.out).playerId;
    const bumped={...view,seats:view.seats.map(s=>s.playerId===mover?{...s,bet:s.bet+view.blinds[1]}:s)};
    await evaluate("window.__motion=[];window.__animate=Element.prototype.animate;Element.prototype.animate=function(...args){window.__motion.push(this.className);return window.__animate.apply(this,args);}");
    await evaluate("document.documentElement.dataset.motion='reduce'");
    await publish([],{view:bumped});
    await browser(['wait','--fn',`[...document.querySelectorAll('.bet-marker')].some(n=>n.dataset.playerId===${JSON.stringify(mover)}&&n.textContent.includes(${JSON.stringify(String((bumped.seats.find(s=>s.playerId===mover).bet)/view.blinds[1]))}))`]);
    assert.deepEqual(await evaluate('window.__motion'),[],'reduced motion creates no animation');
    await publish([],{view});
    await evaluate("delete document.documentElement.dataset.motion;window.__motion=[]");
    await publish([],{view:bumped});
    await browser(['wait','--fn','window.__motion.includes("bet-marker")']);
    await publish([],{view:{...bumped,street:'flop',seats:bumped.seats.map(s=>({...s,bet:0}))}});
    await browser(['wait','--fn','window.__motion.includes("motion-chip")']);
    await browser(['wait','400']);
    // motion.js animations (Element.animate) are what must end; a CSS animation such as
    // the active seat's timer ring is a state indicator (shown on phones too) and stays.
    assert.deepEqual(await evaluate("({animations:document.getAnimations().filter(a=>!(a instanceof CSSAnimation)&&a.effect?.target?.closest?.('#table')).length,chips:document.querySelectorAll('.motion-chip').length})"),{animations:0,chips:0});
    await evaluate("Element.prototype.animate=window.__animate");
    await publish([],{view});await ready();
    checks.push('motion-decoration');
    await evaluate("window.actionBodies=[];window.originalFetch=window.fetch;window.fetch=(url,options)=>{if(url==='/api/action'&&options?.body)window.actionBodies.push(JSON.parse(options.body));return window.originalFetch(url,options);}");
    await click('#action-options-toggle');
    await browser(['fill','#raise-amount','9999999']);await browser(['press','Tab']);await click('#btn-raise');
    assert.equal(await evaluate('window.actionBodies.length'),0);
    await click('#btn-raise');
    const action=await evaluate('window.actionBodies.map(({action,amount})=>({action,amount}))');
    assert.deepEqual(action,[{action:'raise',amount:view.legal.maxRaiseTo}]);checks.push('chip-payload');
    // After a send the phone sheet folds (the status takes the dock) and cannot be
    // reopened over it until the next ordinary turn.
    if(await evaluate(`matchMedia(${JSON.stringify(COMPACT_QUERY)}).matches`)){
      const folded=await evaluate("(()=>{const t=document.querySelector('#action-options-toggle');t.click();return {open:document.querySelector('#action-bar').classList.contains('options-expanded'),disabled:t.disabled,status:!document.querySelector('.action-feedback').classList.contains('is-routine')};})()");
      assert.deepEqual(folded,{open:false,disabled:true,status:true},JSON.stringify(folded));
    }
    // #329: the press on the button's amount text is what blurs the field, so that
    // one press sends — in big blinds and in chips. An out-of-range amount still
    // shows the correction first and sends on the second press. Each case is a
    // fresh decision; the field keeps focus until a real mouse press at the amount
    // text (element.click() would skip mousedown and the blur). The label is
    // updated in place: it follows the amount and unit, and the pressed nodes stay.
    const freshDecision=async(tag)=>{
      view={...view,legal:{...view.legal,decisionId:`${view.legal.decisionId}-${tag}`}};await publish();await ready();
      // A send folds the phone sheet (the status line takes the dock); typing reopens it.
      if(await evaluate("getComputedStyle(document.querySelector('#action-options-toggle')).display!=='none'&&!document.querySelector('#action-bar').classList.contains('options-expanded')"))await evaluate("document.querySelector('#action-options-toggle').click()");
      await evaluate('window.actionBodies=[]');
    };
    const sentRaises=()=>evaluate('window.actionBodies.map(({action,amount})=>({action,amount}))');
    const buttonLabel=id=>evaluate(`(()=>{const b=document.querySelector('#${id}');return {nodes:b.childNodes.length,label:b.firstChild?.data,primary:b.querySelector('.amount-primary')?.textContent,secondary:b.querySelector('.amount-secondary')?.textContent}})()`);
    const expectedLabel=(label,amount,unit)=>{const parts=formatAmount(amount,view.blinds[1],unit);return {nodes:2,label:`${label} `,primary:parts.primary,secondary:parts.secondary};};
    const raiseVerb=amount=>amount>=view.legal.maxRaiseTo?'올인':'레이즈';
    const assertLabels=async(unit,raiseTo,why)=>{
      assert.deepEqual(await buttonLabel('btn-raise'),expectedLabel(raiseVerb(raiseTo),raiseTo,unit),why);
      if(!view.legal.canCheck)assert.deepEqual(await buttonLabel('btn-call'),expectedLabel('콜',view.legal.callAmount,unit),why);
    };
    const fillAmount=async(text)=>{await browser(['fill','#raise-amount',text]);assert.equal(await evaluate('document.activeElement?.id'),'raise-amount');};
    const pressAmountText=async()=>{
      const at=await evaluate("(()=>{const n=document.querySelector('#btn-raise .amount-primary');n.scrollIntoView({block:'center'});const r=n.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);window.__raisePair=n.parentElement;return {x,y,inButton:!!document.elementFromPoint(x,y)?.closest('#btn-raise')};})()");
      assert.equal(at.inButton,true,JSON.stringify(at));
      await browser(['mouse','move',String(at.x),String(at.y)]);await browser(['mouse','down']);await browser(['mouse','up']);
    };
    const keptPressedNodes=()=>evaluate("document.querySelector('#btn-raise .amount-pair')===window.__raisePair");
    const typedTo=Math.min(view.legal.minRaiseTo+view.blinds[1],view.legal.maxRaiseTo);
    for(const unit of ['chips','bb']) {
      await freshDecision(`amount-text-${unit}`);await browser(['select','#display-unit',unit]);
      await assertLabels(unit,Number(await evaluate("document.querySelector('#raise-slider').value")),`${unit}: new decision`);
      await fillAmount(unit==='bb'?bbText(typedTo):String(typedTo));
      await assertLabels(unit,typedTo,`${unit}: typed amount`);
      await pressAmountText();
      assert.deepEqual(await sentRaises(),[{action:'raise',amount:typedTo}],`${unit}: one press on the amount text sends once`);
      assert.equal(await keptPressedNodes(),true,`${unit}: the press keeps the amount nodes`);
    }
    await freshDecision('amount-text-clamp');
    await fillAmount('9999999');
    await pressAmountText();
    assert.deepEqual(await sentRaises(),[],'out of range: the first press only confirms the correction');
    assert.match(await evaluate("document.querySelector('#amount-error').textContent"),/다시 눌러 제출/);
    assert.equal(await keptPressedNodes(),true,'out of range: the press keeps the amount nodes');
    await assertLabels('bb',view.legal.maxRaiseTo,'out of range: corrected amount');
    await pressAmountText();
    assert.deepEqual(await sentRaises(),[{action:'raise',amount:view.legal.maxRaiseTo}]);
    checks.push('amount-text-press');
    view={...view,blinds:[50,100]};
    await publish([{type:'hand_start',handNo:1,blinds:[25,50]},{type:'action',playerId:'user',action:'raise',amount:125,street:'preflop'},{type:'hand_start',handNo:2,blinds:[50,100]},{type:'action',playerId:'user',action:'raise',amount:125,street:'preflop'}],{handReplay:{handNos:[1]}});
    await openRecords();
    await click('#tab-log');
    await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-2).focus();window.focusedReplay=document.activeElement");
    await publish([],{handReplay:{handNos:[2]}});
    assert.equal(await evaluate('document.activeElement===window.focusedReplay'),true);checks.push('replay-arrival-focus');
    await browser(['press','Enter']);
    assert.match(await evaluate("document.querySelector('#replay-body .replay-amount').textContent"),/2.5 BB/);
    // A display fixture (posts: []) cannot be rebuilt: an explained text list, no drawing.
    assert.equal(await evaluate("!!document.querySelector('#replay-body .replay-fallback')&&!document.querySelector('#replay-body .replayer')&&!!document.querySelector('#replay-body .replay-list .replay-row')"),true);checks.push('replay-fallback');
    await browser(['press','Escape']);
    // A dialog opened from the records sheet closes back into it.
    assert.deepEqual(await evaluate("({open:document.querySelector('#side-panel').classList.contains('is-open'),focus:document.activeElement===window.focusedReplay})"),{open:true,focus:true});
    checks.push('mobile-drawer');
    const historyAmounts=await evaluate("[...document.querySelectorAll('#log-list .log-amount')].slice(-2).map(n=>n.textContent)");
    assert.match(historyAmounts[0],/2.5 BB/);assert.match(historyAmounts[1],/1.25 BB/);checks.push('historical-bb');
    // Hand 2 started, so hand 1 folds to its divider; the toggle reopens it.
    const folded=await evaluate("(()=>{const heads=[...document.querySelectorAll('#log-list .log-divider.is-past')];return {heads:heads.length,expanded:heads.map(n=>n.querySelector('.log-hand-toggle')?.getAttribute('aria-expanded')),summary:heads.at(-1)?.querySelector('.log-hand-summary')?.textContent,hidden:document.querySelectorAll('#log-list > .is-collapsed').length,latest:[...document.querySelectorAll('#log-list .log-divider')].at(-1).classList.contains('is-past')}})()");
    assert.ok(folded.heads>0&&folded.expanded.every(value=>value==='false')&&folded.hidden>0&&folded.latest===false,JSON.stringify(folded));
    assert.equal(folded.summary,'결과 기록 없음');
    await evaluate("[...document.querySelectorAll('#log-list .log-hand-toggle')].at(-1).click()");
    assert.equal(await evaluate("[...document.querySelectorAll('#log-list .log-hand-toggle')].at(-1).getAttribute('aria-expanded')"),'true');
    assert.ok(await evaluate("document.querySelectorAll('#log-list > .is-collapsed').length")<folded.hidden);
    checks.push('log-hand-fold');
    // The engine-settled hand draws the visual replayer (design §10.1).
    const beforeViewport=await evaluate('[innerWidth,innerHeight]');
    await publish([{type:'hand_start',handNo:3,blinds:settledHand.blinds}],{handReplay:{handNos:[3]}});
    await browser(['set','viewport','1280','800']);
    await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-1).click()");
    await browser(['wait','#replay-body .replayer']);
    const visual=await evaluate("(()=>({steps:document.querySelectorAll('.replayer-jump').length,seats:document.querySelectorAll('.replayer-seat').length,hero:document.querySelector('.replayer-seat')?.dataset.playerId,progress:document.querySelector('.replayer-progress').textContent,amount:!!document.querySelector('.replayer-timeline .replay-amount'),fallback:!!document.querySelector('.replay-fallback'),backs:document.querySelectorAll('.replayer-seat .card--back').length}))()");
    assert.ok(visual.steps>=6&&visual.seats===2&&visual.hero==='user'&&visual.progress===`1 / ${visual.steps}`&&visual.amount&&!visual.fallback&&visual.backs===0,JSON.stringify(visual));
    await browser(['screenshot',path.join(outDir,'replayer-1280.png')]);
    checks.push('replay-visual');
    await evaluate("document.querySelector('.replayer-next').focus()");
    await browser(['press','ArrowRight']);await browser(['press','ArrowRight']);
    assert.equal(await evaluate("document.querySelector('.replayer-progress').textContent"),`3 / ${visual.steps}`);
    await browser(['press','End']);
    const ended=await evaluate("({progress:document.querySelector('.replayer-progress').textContent,title:document.querySelector('.replayer-now-title').textContent,winners:document.querySelectorAll('.replayer-seat.is-winner').length,next:document.querySelector('.replayer-next').disabled,inDialog:document.querySelector('#replay-overlay').contains(document.activeElement)})");
    assert.ok(ended.progress===`${visual.steps} / ${visual.steps}`&&ended.title==='결과'&&ended.winners>0&&ended.next&&ended.inDialog,JSON.stringify(ended));
    await browser(['press','Home']);
    assert.equal(await evaluate("document.querySelector('.replayer-progress').textContent"),`1 / ${visual.steps}`);
    await evaluate("document.querySelector('.replayer-play').click()");
    assert.equal(await evaluate("document.querySelector('.replayer-play').textContent"),'일시정지');
    assert.equal(await evaluate("document.querySelector('.replayer-now-title').getAttribute('aria-live')"),'off','autoplay does not queue announcements');
    await browser(['wait','--fn',"document.querySelector('.replayer-progress').textContent.startsWith('2 /')"]);
    await evaluate("document.querySelector('.replayer-play').click()");
    assert.equal(await evaluate("document.querySelector('.replayer-play').textContent"),'재생');
    // Space plays and pauses when no control has focus.
    await evaluate("document.activeElement.blur()");await browser(['press','Space']);
    assert.equal(await evaluate("document.querySelector('.replayer-play').textContent"),'일시정지');
    await browser(['press','Space']);
    assert.equal(await evaluate("document.querySelector('.replayer-play').textContent"),'재생');
    // A held key repeats: repeats never flip playback again.
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown',{key:' ',repeat:true,bubbles:true,cancelable:true}))");
    assert.equal(await evaluate("document.querySelector('.replayer-play').textContent"),'재생');
    checks.push('replay-keyboard');
    // The timeline keeps its own scroll position when the replay is rebuilt (unit change).
    await evaluate("document.querySelector('.replayer-timeline').scrollTop=60");
    const timelineBefore=await evaluate("document.querySelector('.replayer-timeline').scrollTop");
    assert.ok(timelineBefore>0,'the timeline scrolls on its own');
    await browser(['select','#display-unit','chips']);
    assert.equal(await evaluate("document.querySelector('.replayer-timeline').scrollTop"),timelineBefore);
    await browser(['select','#display-unit','bb']);
    checks.push('replay-timeline-scroll');
    await evaluate("document.querySelector('.replayer-list-toggle').focus()");await browser(['press','Enter']);
    const listed=await evaluate("({rows:document.querySelectorAll('.replay-list .replay-row').length,expanded:document.querySelector('.replayer-list-toggle').getAttribute('aria-expanded'),focus:document.activeElement?.classList.contains('replayer-list-toggle')})");
    assert.ok(listed.rows>0&&listed.expanded==='true'&&listed.focus,JSON.stringify(listed));
    checks.push('replay-list-toggle');
    // The help drawer opened from the replay's ⓘ keeps Tab and Esc to itself;
    // the replay's own focus trap stands aside until it closes.
    await evaluate("document.querySelector('#replay-disclaimer + .help-info').click()");
    await browser(['wait','#help-panel[open]']);
    // Without the fix the replay's trap took Tab and sent focus back under the drawer.
    // (Past the drawer's last control a native modal may hand focus to the browser.)
    for(const key of ['Tab','Shift+Tab']) {
      await browser(['press',key]);
      const where=await evaluate("({inHelp:!!document.activeElement?.closest('#help-panel'),inReplay:!!document.activeElement?.closest('#replay-overlay')})");
      assert.deepEqual(where,{inHelp:true,inReplay:false},`${key} stays in the help drawer`);
    }
    await evaluate("document.querySelector('#help-panel').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
    assert.equal(await evaluate("document.querySelector('#replay-overlay').hidden"),false,'Esc meant for the drawer leaves the replay open');
    await evaluate("document.querySelector('#help-panel .help-close').click()");
    assert.equal(await evaluate("!document.querySelector('dialog[open]') && !document.querySelector('#replay-overlay').hidden && !!document.activeElement?.closest('#replay-overlay')"),true,'focus comes back to the replay');
    // The drawer now exists: reopening the replay must not leave it inert.
    await evaluate("document.querySelector('#replay-close').click()");
    await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-1).click()");
    await browser(['wait','#replay-body .replayer']);
    await evaluate("document.querySelector('#replay-disclaimer + .help-info').click()");
    await browser(['wait','#help-panel[open]']);
    await browser(['press','Tab']);
    const drawerReopened=await evaluate("({inert:document.querySelector('#help-panel').inert,inHelp:!!document.activeElement?.closest('#help-panel')})");
    assert.deepEqual(drawerReopened,{inert:false,inHelp:true},'the reopened drawer is usable');
    await evaluate("document.querySelector('#help-panel .help-close').click()");
    checks.push('help-over-replay');
    await browser(['set','viewport','390','844']);
    const sheet=await evaluate("(()=>{const r=document.querySelector('.replay-card').getBoundingClientRect();const low=[...document.querySelectorAll('.replayer-controls .btn,.replayer-speed select,.replayer-jump')].map(n=>Math.round(n.getBoundingClientRect().height)).filter(h=>h<44);return {w:Math.round(r.width),h:Math.round(r.height),fits:document.documentElement.scrollWidth<=innerWidth,low}})()");
    assert.ok(sheet.w===390&&sheet.h===844&&sheet.fits&&sheet.low.length===0,JSON.stringify(sheet));
    await browser(['screenshot',path.join(outDir,'replayer-390.png')]);
    checks.push('replay-mobile-sheet');
    // Phone: the ⓘ, the drawer's contents links and the settings rows are 44px targets.
    const infoSize=await evaluate("(()=>{const r=document.querySelector('#replay-disclaimer + .help-info').getBoundingClientRect();return Math.min(r.width,r.height)})()");
    await evaluate("document.querySelector('#replay-disclaimer + .help-info').click()");
    await browser(['wait','#help-panel[open]']);
    const navSizes=await evaluate("[...document.querySelectorAll('#help-panel .help-nav-link')].map(n=>Math.round(n.getBoundingClientRect().height))");
    await evaluate("document.querySelector('.help-display-open').click()");
    await browser(['wait','#display-settings[open]']);
    const optionSizes=await evaluate("[...document.querySelectorAll('#display-settings .display-option')].map(n=>Math.round(n.getBoundingClientRect().height))");
    await evaluate("document.querySelector('#display-settings .display-close').click()");
    await evaluate("document.querySelector('#help-panel .help-close').click()");
    assert.ok(infoSize>=44&&navSizes.length>0&&navSizes.every(h=>h>=44)&&optionSizes.length>0&&optionSizes.every(h=>h>=44),JSON.stringify({infoSize,navSizes,optionSizes}));
    checks.push('help-touch-targets');
    // Closing while playing stops the timer; reopening starts from the first step.
    await evaluate("document.querySelector('.replayer-play').click()");
    await browser(['press','Escape']);
    await browser(['wait','1800']);
    await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-1).click()");
    await browser(['wait','#replay-body .replayer']);
    const reopened=await evaluate("({progress:document.querySelector('.replayer-progress').textContent,play:document.querySelector('.replayer-play').textContent})");
    await browser(['wait','1600']);
    assert.ok(reopened.progress.startsWith('1 /')&&reopened.play==='재생'&&(await evaluate("document.querySelector('.replayer-progress').textContent")).startsWith('1 /'),JSON.stringify(reopened));
    await browser(['press','Escape']);
    checks.push('replay-close-stops');
    // Nine seats with long names, and six seats on a short desktop: at every
    // step (tags and bet pills included) no two seats overlap or leave the stage.
    // (Later checks publish their own views; the closed decision of the earlier
    // view is never re-opened, which the receipt store would refuse.)
    const longNames=(seats)=>seats.map(seat=>({...seat,name:'매우 긴 플레이어 이름 접근성 확인'}));
    // Seats and their tag/bet pills: nothing of one seat may cover another seat's, nor leave the stage.
    const layoutAtEveryStep="(()=>{const measure=()=>{const boxes=[...document.querySelectorAll('.replayer-seat')].map(seat=>[seat,...seat.querySelectorAll('.replayer-seat-tag,.replayer-seat-bet')].map(n=>n.getBoundingClientRect()).filter(r=>r.width>0));let hits=0;for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++)for(const a of boxes[i])for(const b of boxes[j])if(a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1)hits++;const stage=document.querySelector('.replayer-stage').getBoundingClientRect();return hits+100*boxes.flat().filter(x=>x.left<stage.left-1||x.right>stage.right+1).length;};const steps=document.querySelectorAll('.replayer-jump').length;let worst=0,at=-1;for(let i=0;i<steps;i++){if(i)document.querySelector('.replayer-next').click();const v=measure();if(v>worst){worst=v;at=i;}}return {seats:document.querySelectorAll('.replayer-seat').length,worst,at,steps,board:Math.round(document.querySelector('.replayer-board .card').getBoundingClientRect().width),fits:document.documentElement.scrollWidth<=innerWidth};})()";
    view={...userView(fullState),seats:longNames(userView(fullState).seats)};
    await publish([{type:'hand_start',handNo:4,blinds:fullHand.blinds},{type:'hand_start',handNo:5,blinds:sixHand.blinds}],{handReplay:{handNos:[4,5]}});
    for(const [w,h] of [[390,844],[700,1000],[1280,800],[1366,640]]) {
      await browser(['set','viewport',String(w),String(h)]);
      await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-2).click()");
      await browser(['wait','#replay-body .replayer.is-crowded']);
      const crowd=await evaluate(layoutAtEveryStep);
      assert.ok(crowd.seats===9&&crowd.worst===0&&crowd.board===(w<600?24:32)&&crowd.fits,`${w}x${h} ${JSON.stringify(crowd)}`);
      if(w===1280){
        assert.ok(await evaluate("document.querySelectorAll('.replayer-seat.is-folded').length>0"),'the last step has folded seats');
        const replayContrast=await contrastPass('replay',['.replayer-seat-name','.replayer-seat-stack','.replayer-seat-pos','.replayer-seat-tag','.replayer-seat-bet','.replayer-pot','.replayer-now-title','.replayer-seat .card-rank'],20);
        assert.deepEqual(replayContrast,[],JSON.stringify(replayContrast));
      }
      await browser(['screenshot',path.join(outDir,`replayer-9-${w}x${h}.png`)]);
      await browser(['press','Escape']);
    }
    view={...userView(sixState),seats:longNames(userView(sixState).seats)};await publish();
    for(const [w,h] of [[390,844],[1366,640]]) {
      await browser(['set','viewport',String(w),String(h)]);
      await evaluate("[...document.querySelectorAll('#log-list .replay-open')].at(-1).click()");
      await browser(['wait','#replay-body .replayer']);
      const six=await evaluate(layoutAtEveryStep);
      assert.ok(six.seats===6&&six.worst===0&&six.fits,`${w}x${h} ${JSON.stringify(six)}`);
      await browser(['screenshot',path.join(outDir,`replayer-6-${w}x${h}.png`)]);
      await browser(['press','Escape']);
    }
    checks.push('replay-crowded-layout');
    // Help drawer from the learning notice's ⓘ, and the display settings from it.
    await evaluate("document.querySelector('#learning-scope + .help-info').click()");
    await browser(['wait','#help-panel[open]']);
    assert.equal(await evaluate("document.activeElement?.id"),'help-learning-title');
    // The rules' ranking cards keep their own size inside the table document too.
    const rankingCards=await evaluate("[...document.querySelectorAll('#help-panel .help-ranking-cards .card')].map(n=>{const r=n.getBoundingClientRect();return [Math.round(r.width),Math.round(r.height)]})");
    assert.ok(rankingCards.length===50&&rankingCards.every(([w,h])=>w>=20&&h>=28),JSON.stringify(rankingCards.slice(0,5)));
    const rankSizes=await evaluate("[...document.querySelectorAll('#help-panel .help-ranking-cards .card-rank')].map(n=>parseFloat(getComputedStyle(n).fontSize))");
    assert.ok(rankSizes.length===50&&rankSizes.every(size=>size>=12),JSON.stringify(rankSizes.slice(0,5)));
    await evaluate("document.querySelector('.help-display-open').click()");
    await browser(['wait','#display-settings[open]']);
    await evaluate("document.querySelector('#display-settings input[name=display-theme][value=c]').click()");
    assert.equal(await evaluate("document.documentElement.dataset.theme"),'c');
    await evaluate("document.querySelector('#display-settings input[name=display-theme][value=b]').click()");
    assert.equal(await evaluate("!document.documentElement.hasAttribute('data-theme')"),true);
    // Closed with their buttons: Esc on a native dialog under viewport emulation
    // can hang headless Chrome (a harness issue; the dialog's own Esc still works).
    await evaluate("document.querySelector('#display-settings .display-close').click()");
    await evaluate("document.querySelector('#help-panel .help-close').click()");
    assert.equal(await evaluate("!document.querySelector('dialog[open]')"),true);
    checks.push('help-display');
    await browser(['set','viewport',String(beforeViewport[0]),String(beforeViewport[1])]);
    view={...view,seats:view.seats.map(s=>({...s,name:'매우 긴 플레이어 이름 접근성 확인',stack:9007199254740991}))};await publish();
    for(const unit of ['chips','bb']) {
      await browser(['select','#display-unit',unit]);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
    }
    // A turn of the viewer's, so the zoomed check below also reaches real action buttons.
    const largeView=view;
    view={...ownView,legal:{...ownView.legal,decisionId:`${ownView.legal.decisionId}-zoom`},seats:ownView.seats.map(s=>({...s,name:'매우 긴 플레이어 이름 접근성 확인',stack:9007199254740991}))};
    await publish();await browser(['wait','#btn-fold:not([disabled])']);
    assert.ok(await evaluate("[...document.querySelectorAll('#action-bar :is(#btn-fold,#btn-check,#btn-call,#btn-raise,#btn-allin-only)')].filter(n=>!n.hidden).length>=3"),'the zoomed turn has its action buttons');
    await evaluate("document.body.style.zoom='2'");
    const zoomWidth=await evaluate("({scroll:document.documentElement.scrollWidth,inner:innerWidth,wide:[...document.querySelectorAll('body *')].filter(n=>n.getClientRects().length&&n.getBoundingClientRect().right>innerWidth+1).slice(0,6).map(n=>(n.id||String(n.className))+':'+Math.round(n.getBoundingClientRect().right))})");
    assert.ok(zoomWidth.scroll<=zoomWidth.inner,JSON.stringify(zoomWidth));
    // Zoomed on a phone the seats become a list and the page scrolls to everything.
    const zoomed=await evaluate(`(()=>{const plates=[...document.querySelectorAll('.seat .plate')],rects=plates.map(n=>n.getBoundingClientRect());
      const shown=n=>!!n&&n.getClientRects().length>0&&n.textContent.trim().length>0;
      const reach=plates.every(p=>{p.scrollIntoView({block:'center'});const r=p.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+Math.min(r.height/2,16));return !!h&&p.contains(h);});
      const actions=[...document.querySelectorAll('#action-bar:not([hidden]) :is(#btn-fold,#btn-check,#btn-call,#btn-raise,#btn-allin-only)')].filter(n=>!n.hidden).every(b=>{b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!h&&b.contains(h);});
      scrollTo(0,0);
      return {names:plates.every(p=>shown(p.querySelector('.plate-name'))),stacks:[...document.querySelectorAll('.seat:not(.is-out) .plate')].every(p=>shown(p.querySelector('.plate-stack'))),overlap:rects.some((a,i)=>rects.slice(i+1).some(b=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1)),reach,actions};})()`);
    assert.deepEqual(zoomed,{names:true,stacks:true,overlap:false,reach:true,actions:true},JSON.stringify(zoomed));
    view=largeView;
    await browser(['screenshot',path.join(outDir,'large-values-zoom.png')]);
    await evaluate("document.body.style.zoom='1'");checks.push('large-values');
    let settlement=createGame({aiCount:2,startStack:100});settlement.button=2;settlement.handNo=2;
    const prefix=['7s','2c','As','8s','3d','Ah','Ks','Kd','Kh','9c','6d'];
    const deal=startHand(settlement,{deck:[...prefix,...newDeck().filter(c=>!prefix.includes(c))]});settlement=deal.state;
    view=userView(settlement);await publish(deal.events);
    const allIn=applyAction(settlement,'user','raise',100);settlement=allIn.state;view=userView(settlement);await publish(allIn.events);
    assert.equal(await evaluate("document.querySelector('.seat.is-hero').classList.contains('is-out')"),false);
    assert.match(await evaluate("document.querySelector('.seat.is-hero .plate-tag').textContent"),/올인/);
    while(!legalFor(settlement).handOver){const legal=legalFor(settlement);const step=applyAction(settlement,legal.toAct,legal.canCheck?'check':'call');settlement=step.state;view=userView(settlement);await publish(step.events);}
    const eliminated=view.seats.filter(s=>s.out).length;assert.equal(eliminated,2);
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),false);
    assert.equal(await evaluate("document.querySelector('#final-last-hand').hidden"),false);
    checks.push('final-overlay-immediate');
    // The last hand on the final screen: who collected what, with which five, on which board.
    const finalHand=await evaluate("(()=>{const box=document.querySelector('#final-last-hand');return {winners:[...box.querySelectorAll('.hand-result-winner')].map(n=>({text:n.textContent,cards:n.querySelectorAll('.hand-result-cards .mini-card').length})),streets:[...box.querySelectorAll('.hand-result-street-label')].map(n=>n.textContent),reason:box.querySelector('.hand-result-reason')?.textContent}})()");
    assert.ok(finalHand.reason==='쇼다운'&&finalHand.winners.length>0&&finalHand.winners.every(row=>/팟 .+ 획득/.test(row.text)&&row.cards===5)
      &&finalHand.streets.join()==='플랍,턴,리버',JSON.stringify(finalHand));
    checks.push('final-last-hand');
    // The final result on a phone and a laptop: no sideways scroll, the card inside the viewport width.
    const finalRuns=[];
    for(const [width,height] of STATE_SIZES){
      await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
      const fit=await evaluate("(()=>{const card=document.querySelector('#review-overlay .review-card').getBoundingClientRect();return {open:!document.querySelector('#review-overlay').hidden,scroll:document.documentElement.scrollWidth,left:card.left,right:card.right,innerWidth}})()");
      await browser(['screenshot',path.join(outDir,`final-${width}x${height}.png`)]);
      assert.ok(fit.open&&fit.scroll<=width&&fit.left>=0&&fit.right<=width+1,JSON.stringify({width,height,fit}));
      finalRuns.push(`final-${width}x${height}`);
    }
    assert.deepEqual(finalRuns,STATE_SIZES.map(([w,h])=>`final-${w}x${h}`));
    await browser(['set','viewport','390','667']);await browser(['snapshot','-i']);
    checks.push('final-geometry');
    await click('#review-close');
    assert.equal(await evaluate("document.querySelectorAll('.seat.is-out').length"),eliminated);
    assert.equal(await evaluate("document.querySelectorAll('.seat.is-out .card--back,.seat.is-out .dealer-btn,.seat.is-out.is-to-act').length"),0);
    assert.match(await evaluate("document.querySelector('#seat-announcement').textContent"),/탈락/);
    await browser(['reload']);await browser(['wait','.seat.is-out']);
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),false);
    assert.match(await evaluate("document.querySelector('#review-body').textContent"),/종합 리뷰 생성 중/);
    checks.push('final-overlay-finalizing-reload');
    assert.equal(await evaluate("document.querySelectorAll('.seat.is-out').length"),eliminated);
    assert.equal(await evaluate("document.querySelector('#seat-announcement').textContent"),'');checks.push('real-settlement');
    await click('#review-close');
    assert.equal(await evaluate("document.querySelector('#session-net').closest('.meta-seg').hidden"),true);
    // With an ante (issue 406) the blinds are the longest item of the top bar: on the smallest
    // phone the bar scrolls sideways, and no item runs into the next one.
    const beforeAnte=view;view={...view,blinds:[3200,6400],ante:6400};await browser(['set','viewport','320','568']);await publish();
    await browser(['wait','--fn',"document.querySelector('#blinds').textContent.includes('앤티 6,400')"]);
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify((()=>{const items=[...document.querySelectorAll('.topbar .meta-seg')].filter(n=>n.getClientRects().length).map(n=>{const range=document.createRange();range.selectNodeContents(n);const box=range.getBoundingClientRect();return {text:n.textContent,left:box.left,right:box.right};});const blinds=items.findIndex(item=>item.text.includes('앤티'));return {after:blinds>=0&&blinds+1<items.length,overlaps:items.filter((item,i)=>items[i+1]&&item.right>items[i+1].left+0.5).map(item=>item.text)};})())")),{after:true,overlaps:[]});
    view=beforeAnte;await browser(['set','viewport','390','667']);await publish();checks.push('top-bar-ante');
    const settledView=view;view={...view,pots:[]};await publish();assert.match(await evaluate("document.querySelector('#pots').textContent"),/팟 정보 없음/);
    view={...settledView,legal:{potTotal:1}};await publish();assert.match(await evaluate("document.querySelector('#pots').textContent"),/팟 정보 확인 중/);
    view=settledView;await publish();assert.match(await evaluate("document.querySelector('#pots').textContent"),/팟 합계/);checks.push('pot-recovery');
    view={...settledView,pots:[{amount:100},{amount:200}],legal:{potTotal:300}};await publish();
    await click('#pots summary');await publish();
    assert.equal(await evaluate("document.querySelector('#pots details').open && document.activeElement.matches('#pots summary')"),true);
    await evaluate("document.querySelector('#display-unit').value='chips';document.querySelector('#display-unit').dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelector('#pots details').open && document.activeElement.matches('#pots summary')"),true);
    view={...view,handNo:view.handNo+1};await publish();
    assert.equal(await evaluate("document.querySelector('#pots details').open"),false);
    // Close the real relay connection, publish the review before reconnect, and
    // require the persisted snapshot to restore the missed review frame.
    const reconnectPort=relay.port;
    await relay.close();
    relay=await startServer({gameDir:workspace.root,port:reconnectPort,token});
    await publish([],{review:'UI review fixture'});
    await browser(['wait','--fn',"document.querySelector('#review-reopen').textContent.includes(' ·')"]);
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),true,'late review must not reopen dismissed final result');
    await click('#review-reopen');
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),false);
    assert.match(await evaluate("document.querySelector('#review-body').textContent"),/UI review fixture/);
    checks.push('final-overlay-review-after-disconnect');
    await publish([],{review:null});
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),false);
    assert.match(await evaluate("document.querySelector('#review-body').textContent"),/종합 리뷰 생성 중/);
    await browser(['open',`${origin}/?token=${token}&terminal=1`]);await ready();
    assert.equal(await evaluate("document.querySelector('#review-overlay').hidden"),false);
    assert.match(await evaluate("document.querySelector('#review-body').textContent"),/종합 리뷰가 없습니다/);
    checks.push('final-overlay-terminal');
    await browser(['open',`${origin}/?token=${token}`]);await ready();
    await click('#review-close');
    // The hand that ends the game is held like any other: its showdown stays on the
    // table, counting down to the final result, which "결과 보기" opens at once; a
    // reload during the hold waits again and the final result opens when it runs out.
    let ending=createGame({aiCount:2,startStack:100,levelEvery:1000});ending.button=2;ending.handNo=90;
    const endingDeal=startHand(ending,{deck:[...prefix,...newDeck().filter(c=>!prefix.includes(c))]});ending=endingDeal.state;
    view=userView(ending);await publish(endingDeal.events);
    // A fresh page: the dismissal above belongs to that page.
    await browser(['open',`${origin}/?token=${token}`]);await ready();
    let endingEvents;
    for(let first=true;!legalFor(ending).handOver;first=false){
      const legal=legalFor(ending);const step=applyAction(ending,legal.toAct,first?'raise':legal.canCheck?'check':'call',first?100:undefined);
      ending=step.state;view=userView(ending);
      if(legalFor(ending).handOver)endingEvents=step.events;else await publish(step.events);
    }
    assert.equal(view.gameOver,true,'the fixture hand ends the game');
    const endingAt=Date.now();
    await publish(endingEvents,{resultHold:{handNo:view.handNo,startAt:new Date(endingAt).toISOString(),until:new Date(endingAt+30000).toISOString(),runoutStepMs:0,runoutStreets:0}});
    await browser(['wait','--fn',"document.querySelector('#hand-result')?.hidden===false"]);
    const HELD="({overlay:document.querySelector('#review-overlay').hidden,reopen:document.querySelector('#review-reopen').hidden,countdown:document.querySelector('.hand-result-countdown')?.textContent,skip:document.querySelector('.hand-result-skip')?.hidden,label:document.querySelector('.hand-result-skip')?.textContent,board:document.querySelectorAll('#board .card[role=img]').length,shown:document.querySelectorAll('.seat:not(.is-hero) .card[role=img]').length})";
    const held=await evaluate(HELD);
    assert.ok(held.overlay&&held.reopen&&/^최종 결과 \d+초$/.test(held.countdown)&&held.skip===false&&held.label==='결과 보기'&&held.board===5&&held.shown>0,JSON.stringify(held));
    await click('.hand-result-skip');
    // "결과 보기" opens the final result now, with focus inside it.
    await browser(['wait','--fn',"!document.querySelector('#review-overlay').hidden && document.querySelector('#review-overlay').contains(document.activeElement)"]);
    await click('#review-close');
    assert.equal(await evaluate("document.querySelector('#hand-result').hidden===false && document.querySelector('.hand-result-skip').hidden && document.querySelector('.hand-result-countdown').textContent===''"),true,'the last hand stays on the table');
    // A finished game's record is opened for its result: it never waits.
    await browser(['open',`${origin}/?token=${token}&terminal=1`]);await browser(['wait','#review-overlay:not([hidden])']);
    assert.equal(await evaluate("document.querySelector('.hand-result-countdown')?.textContent??''"),'','the record shows no countdown');
    assert.ok(Date.now()<endingAt+30000,'the record opened while the hold still ran');
    await browser(['open',`${origin}/?token=${token}`]);await browser(['wait','#board .card[role=img]']);
    const reloaded=await evaluate(HELD);
    assert.ok(reloaded.overlay&&/^최종 결과 \d+초$/.test(reloaded.countdown)&&reloaded.skip===false,JSON.stringify(reloaded));
    // agent-browser waits at most 25 s (its default action timeout) and the hold runs 30 s from
    // endingAt, so a fast runner reaches this line with more than 25 s left. Sleep until 5 s
    // before the end; an overlay opened early still fails the assertion below.
    await new Promise((resolve)=>setTimeout(resolve,Math.max(0,endingAt+25000-Date.now())));
    await browser(['wait','--fn',"document.querySelector('#review-overlay')?.hidden===false"]);
    assert.ok(Date.now()>=endingAt+29000,'the final result waited for the hold');
    assert.equal(await evaluate("document.querySelector('.hand-result-countdown').textContent===''&&document.querySelector('.hand-result-skip').hidden"),true);
    checks.push('final-hand-hold');
    await click('#review-close');
    // This synthetic scenario shares a relay; never reuse a retired decision ID.
    let cash=createGame({mode:'cash-training',aiCount:2,startStack:5000,levelEvery:null,handLimit:102});cash.handNo=100;
    const cashDeal=startHand(cash,{deck:fixedDeck()});cash=cashDeal.state;view=userView(cash);await publish(cashDeal.events);
    // The first actor raises and the rest fold: the raiser keeps a last-action
    // badge after the hand, and the folds stay marked until the next hand.
    for(let first=true;!legalFor(cash).handOver;first=false){const legal=legalFor(cash);const step=applyAction(cash,legal.toAct,first?'raise':'fold',first?legal.minRaiseTo:undefined);cash=step.state;view=userView(cash);await publish(step.events);}
    assert.equal(await evaluate("document.querySelector('#cash-reset-note').hidden"),false);
    assert.match(await evaluate("document.querySelector('#participants-summary').textContent"),/^참가자 3명$/);
    assert.equal(await evaluate("document.querySelectorAll('.seat.is-out,.seat .dealer-btn,.seat .is-allin,.seat .card--back').length"),0);checks.push('cash-reset');
    assert.equal(await evaluate("document.querySelector('#hand-result').hidden"),false);
    assert.match(await evaluate("document.querySelector('#hand-result').textContent"),/상대 전원 폴드/);
    // On desktop the strip sits above the board and leaves the cards and settled pot visible.
    await browser(['set','viewport','1280','800']);await browser(['snapshot','-i']);
    const strip=await evaluate("(()=>{const r=document.querySelector('#hand-result').getBoundingClientRect();return {hidden:document.querySelector('#hand-result').hidden,text:document.querySelector('#hand-result').textContent,hits:[...document.querySelectorAll('#board .card, #pots, .seat .plate')].filter(n=>{const b=n.getBoundingClientRect();return b.width&&r.left<b.right-1&&r.right>b.left+1&&r.top<b.bottom-1&&r.bottom>b.top+1;}).map(n=>n.id||n.className)}})()");
    assert.equal(strip.hidden,false);assert.deepEqual(strip.hits,[],JSON.stringify(strip));
    const winnerLines=await evaluate("[...document.querySelectorAll('#hand-result .hand-result-winner')].map(n=>n.textContent)");
    assert.ok(winnerLines.length>0&&winnerLines.every(line=>/팟 .+ 획득/.test(line)&&!/\+\d/.test(line)),`a winner line is the pot collected, never a signed profit: ${JSON.stringify(winnerLines)}`);
    await browser(['screenshot',path.join(outDir,'hand-result-1280.png')]);
    // Every size: the strip never covers the board, the settled pot or a plate, and
    // is on screen (fitted desktop action area) or in the flow under the table.
    for(const [width,height] of [[390,667],[768,900],[1024,800],[1440,900]]) {
      await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
      const placed=await evaluate("(()=>{const node=document.querySelector('#hand-result'),r=node.getBoundingClientRect(),t=document.querySelector('.table').getBoundingClientRect();return {hidden:node.hidden,inside:r.left>=0&&r.right<=innerWidth+1&&((r.top>=0&&r.bottom<=innerHeight+1)||r.top>=t.bottom-1),hits:[...document.querySelectorAll('#board .card, #pots, .seat .plate')].filter(n=>{const b=n.getBoundingClientRect();return b.width&&r.left<b.right-1&&r.right>b.left+1&&r.top<b.bottom-1&&r.bottom>b.top+1;}).map(n=>n.id||n.className)}})()");
      await browser(['screenshot',path.join(outDir,`hand-result-${width}x${height}.png`)]);
      assert.deepEqual({hidden:placed.hidden,inside:placed.inside,hits:placed.hits},{hidden:false,inside:true,hits:[]},JSON.stringify({width,height,placed}));
      // On a phone the result shares the reserved dock: the table box is the turn's.
      if(width===390)assert.equal(await evaluate("JSON.stringify(document.querySelector('.table').getBoundingClientRect())"),phoneTables['390x667'],'the result does not move the phone table');
    }
    await measureEmbedded('result',true);
    assert.deepEqual(embedded,embeddedStates(),'the embedded state matrix ran exactly the expected states');
    checks.push('embedded-state-matrix');
    await browser(['set','viewport','390','667']);await browser(['snapshot','-i']);
    checks.push('hand-result-banner');
    assert.ok(await evaluate("document.querySelectorAll('.plate-action').length>0"));
    assert.equal(await evaluate("document.querySelectorAll('.seat.is-folded .plate-tag.is-fold').length"),2,'both folds stay marked through the result');
    checks.push('last-action-badge');
    // A short desktop (the lobby or join page iframe at 1280×600): the status line
    // takes its own row, so a name and stack never wrap letter by letter beside it.
    await browser(['set','viewport','1280','544']);await browser(['snapshot','-i']);
    const statusRows=await evaluate("[...document.querySelectorAll('.plate')].filter(p=>p.querySelector('.plate-action')).map(p=>{const info=p.querySelector('.plate-info').getBoundingClientRect(),status=p.querySelector('.plate-status').getBoundingClientRect(),stack=p.querySelector('.plate-stack .amount-primary');return {below:status.top>=info.bottom-1,infoWidth:Math.round(info.width),stackLines:Math.round(stack.getBoundingClientRect().height/parseFloat(getComputedStyle(stack).fontSize))}})");
    assert.ok(statusRows.length>0&&statusRows.every(row=>row.below&&row.infoWidth>=40&&row.stackLines<=2),JSON.stringify(statusRows));
    await browser(['screenshot',path.join(outDir,'plate-status-1280x544.png')]);
    checks.push('plate-status-row');
    // Contrast after the hand: folded plates (opacity), last actions, the result strip.
    await browser(['set','viewport','1280','800']);await browser(['snapshot','-i']);
    const resultContrast=await contrastPass('result',['.seat.is-folded .plate-name','.seat.is-folded .plate-stack .amount-primary','.plate-action','.plate-tag','#hand-result','.hand-result-winner','.hand-result-title','.hand-result-reason','.hand-result-won','.hand-result-board','.hand-result-net','.pot-label','.pot-amount','.log-name','.log-act','.last-result-open'],8);
    assert.deepEqual(resultContrast,[],JSON.stringify(resultContrast));
    checks.push('computed-contrast');
    await browser(['set','viewport','390','667']);await browser(['snapshot','-i']);
    await evaluate("window.__resultNode=document.querySelector('#hand-result').firstChild");
    await publish([],{view:undefined});
    assert.equal(await evaluate("window.__resultNode===document.querySelector('#hand-result').firstChild"),true);
    checks.push('hand-result-survives-side-frames');
    // A held hand without a runout plays pot → winner once; the same paint's
    // motion.play() (which ends running motion) must not cancel it, and neither
    // may the action controller's reconcile read of that same revision — heads-up
    // with the user first to act, so the user's own fold ends the hand and the
    // decision leaving the view triggers that read at once.
    await evaluate("window.__motion=[];window.__cancelled=[];window.__animate=Element.prototype.animate;Element.prototype.animate=function(...args){const a=window.__animate.apply(this,args),target=this,cancel=a.cancel.bind(a);window.__motion.push(String(target.getAttribute('class')));a.cancel=()=>{window.__cancelled.push(String(target.getAttribute('class')));cancel();};return a;}");
    let award=createGame({mode:'cash-training',aiCount:1,startStack:5000,levelEvery:null,handLimit:152});award.handNo=150;award.button=1;
    const awardDeal=startHand(award,{deck:fixedDeck()});award=awardDeal.state;view=userView(award);await publish(awardDeal.events);
    assert.equal(legalFor(award).toAct,'user');
    await browser(['wait','--fn',"document.querySelector('#btn-fold')?.disabled===false"]);
    const awardStep=applyAction(award,'user','fold');award=awardStep.state;view=userView(award);assert.equal(legalFor(award).handOver,true);
    const awardEvents=awardStep.events;
    const awardAt=Date.now();
    await publish(awardEvents,{resultHold:{handNo:view.handNo,startAt:new Date(awardAt).toISOString(),until:new Date(awardAt+4000).toISOString(),runoutStepMs:0,runoutStreets:0}});
    await browser(['wait','--fn',"window.__motion.some(name=>/\\bplate\\b/.test(name))"]);
    await browser(['wait','500']);
    assert.equal(await evaluate("window.__cancelled.some(name=>/\\bplate\\b/.test(name))"),false,'the award pulse is cancelled neither by its own paint nor by the reconcile read of the same revision');
    await evaluate("Element.prototype.animate=window.__animate");
    checks.push('award-motion');
    let runout=createGame({mode:'cash-training',aiCount:2,startStack:100,levelEvery:null,handLimit:202});runout.handNo=200;
    const runoutDeal=startHand(runout,{deck:fixedDeck()});runout=runoutDeal.state;view=userView(runout);await publish(runoutDeal.events);
    const STAGE_SAMPLE="{const r=document.querySelector('#hand-result'),chip=document.querySelector('.seat.is-hero .hero-hand');window.__stages.push({cards:document.querySelectorAll('#board .card[role=img]').length,visible:!r.hidden,recap:document.querySelector('#last-result-open').disabled,shown:document.querySelector('#board').dataset.cards,hand:chip&&!chip.hidden?chip.textContent:null});}";
    await evaluate(`window.__stages=[];window.__stageTimer=setInterval(()=>${STAGE_SAMPLE},50)`);
    let finalEvents;
    while(!legalFor(runout).handOver){
      const legal=legalFor(runout);const action=legal.canRaise?'raise':legal.canCheck?'check':'call';
      const step=applyAction(runout,legal.toAct,action,action==='raise'?legal.maxRaiseTo:undefined);runout=step.state;view=userView(runout);
      if(legalFor(runout).handOver)finalEvents=step.events;else await publish(step.events);
    }
    const count=finalEvents.filter(row=>row.type==='street').length;assert.equal(count,3,'preflop all-in must exercise all three streets');
    const start=Date.now()+1000;
    const hold={handNo:view.handNo,startAt:new Date(start).toISOString(),until:new Date(start+25000).toISOString(),runoutStepMs:5000,runoutStreets:count};
    await publish(finalEvents,{resultHold:hold});
    await evaluate("window.__stages=[]");
    await new Promise(resolve=>setTimeout(resolve,6500));
    const beforeReload=await evaluate("clearInterval(window.__stageTimer);({stages:window.__stages,cards:document.querySelectorAll('#board .card[role=img]').length})");
    assert.equal(beforeReload.cards,3,'flop stage before reconnect');
    await browser(['reload']);await browser(['wait','#board .card[role=img]']);
    const afterReload=await evaluate("({cards:document.querySelectorAll('#board .card[role=img]').length,hidden:document.querySelector('#hand-result').hidden})");
    assert.ok(afterReload.cards>=3 && afterReload.cards<5 && afterReload.hidden,'reconnect preserves current runout position');
    checks.push('hand-result-reconnect');
    await evaluate(`window.__stages=[];window.__stageTimer=setInterval(()=>${STAGE_SAMPLE},50)`);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,start+count*5000+750-Date.now())));
    const stages=[...beforeReload.stages,...await evaluate("clearInterval(window.__stageTimer);window.__stages")];
    assert.ok(stages.some(row=>row.cards===3&&!row.visible),JSON.stringify(stages));
    assert.ok(stages.some(row=>row.cards===4&&!row.visible),JSON.stringify(stages));
    // "직전 결과" waits while the runout stages, so it cannot show the result early.
    assert.ok(stages.filter(row=>!row.visible).every(row=>row.recap===true)&&stages.some(row=>row.visible&&row.recap===false),JSON.stringify(stages));
    assert.ok(stages.some(row=>row.cards===5&&row.visible),JSON.stringify(stages));
    // The phone's made-hand chip reads only the board on screen: at each street of
    // the staged runout it names that street's hand, never the full board's.
    const runoutCards=view.myCards;
    assert.ok(await evaluate(`matchMedia(${JSON.stringify(COMPACT_QUERY)}).matches`),'the runout is watched on a phone');
    assert.ok(stages.every(row=>row.hand===heroHandLabel(runoutCards,JSON.parse(row.shown??'[]'))),JSON.stringify(stages));
    assert.ok([3,4,5].every(n=>stages.some(row=>row.cards===n&&row.hand)),JSON.stringify(stages));
    assert.notEqual(heroHandLabel(runoutCards,view.board.slice(0,3)),heroHandLabel(runoutCards,view.board),'the fixture tells streets apart');
    await evaluate("localStorage.setItem('holdem.decision-aid.v1','off');dispatchEvent(new CustomEvent('holdem:display-learning'))");
    assert.equal(await evaluate("document.querySelector('.seat.is-hero .hero-hand')?.hidden"),true,'the aid setting off hides the chip');
    await evaluate("localStorage.removeItem('holdem.decision-aid.v1');dispatchEvent(new CustomEvent('holdem:display-learning'))");
    const phoneViewport=await evaluate('[innerWidth,innerHeight]');
    await browser(['set','viewport','1280','800']);
    assert.equal(await evaluate("(()=>{const n=document.querySelector('.hero-hand');return !n||getComputedStyle(n).display==='none'})()"),true,'no chip on a desktop');
    await browser(['set','viewport',String(phoneViewport[0]),String(phoneViewport[1])]);
    checks.push('mobile-hand-strength');
    assert.match(await evaluate("document.querySelector('.hand-result-countdown').textContent"),/다음 핸드 [0-9]+초/);
    checks.push('runout-staged');
    // A5 state matrix: a crowded (nine-seat) table through the states of a hand,
    // on a phone and a laptop.
    const stateRuns=[];
    const measureState=async(name)=>{
      for(const [width,height] of STATE_SIZES){
        await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
        const m=await evaluate(STATE_SCRIPT);
        await browser(['screenshot',path.join(outDir,`state-${name}-${width}x${height}.png`)]);
        assert.ok(m.scroll<=width&&m.plateOverlaps.length===0&&m.tableHits.length===0&&m.markerHits.length===0&&m.small.length===0
          &&(!m.result||(m.result.inside&&m.result.hits.length===0)),JSON.stringify({name,width,height,m}));
        stateRuns.push(`${name}-${width}x${height}`);
      }
    };
    // Tournament mode (so an out seat shows), blinds held at level 1 despite the hand number.
    let crowded=createGame({aiCount:8,levelEvery:1000});crowded.handNo=400;crowded.button=5;
    const crowdedDeal=startHand(crowded,{deck:fixedDeck()});crowded=crowdedDeal.state;view=userView(crowded);
    assert.equal(legalFor(crowded).toAct,'user','the matrix starts on the viewer\'s turn');
    // The runout's 25-second result hold above must end before a new hand can act.
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(hold.until)-Date.now()+500)));
    await publish(crowdedDeal.events);await browser(['reload']);await ready();
    // The first-turn guide on a desktop: an Esc that closes the seat detail is not a
    // skip, and a timed turn moves keyboard focus from the guide to a visible action.
    await browser(['set','viewport','1280','800']);
    await evaluate("localStorage.removeItem('holdem.onboarding.v1');true");await browser(['reload']);await ready();
    await browser(['wait','aside.side .onboarding-card']);
    await click('[data-player-id=p1] .plate');
    assert.equal(await evaluate("document.querySelector('#seat-overlay').hidden"),false);
    await browser(['press','Escape']);
    assert.deepEqual(await evaluate("({detail:document.querySelector('#seat-overlay').hidden,guide:!!document.querySelector('.onboarding-card'),stored:localStorage.getItem('holdem.onboarding.v1')})"),{detail:true,guide:true,stored:null},'closing the detail leaves the guide');
    await evaluate("document.querySelector('.onboarding-next').focus();true");
    await publish([],{turnDeadline:{decisionId:view.legal.decisionId,at:new Date(Date.now()+120000).toISOString()}});
    await browser(['wait','--fn',"!document.querySelector('.onboarding-card')"]);
    const timedFocus=await evaluate("(()=>{const a=document.activeElement;return {inBar:!!a?.closest('#action-bar'),visible:!!a&&a.getClientRects().length>0,enabled:!!a&&!a.disabled}})()");
    assert.deepEqual(timedFocus,{inBar:true,visible:true,enabled:true},'focus moved to a visible action');
    checks.push('onboarding-timed-turn');
    await measureState('turn');
    // The user's turn with folded, all-in and eliminated seats: on a phone every
    // status stays readable and nothing is hidden to make room (the dock is reserved).
    const turnView=view;
    view={...turnView,seats:turnView.seats.map((seat,index)=>index===2?{...seat,folded:true}:index===3?{...seat,allIn:true,bet:seat.bet+seat.stack,stack:0}:index===4?{...seat,out:true,stack:0}:seat)};
    await publish();
    await browser(['wait','--fn',"!!document.querySelector('.seat.is-out')&&!!document.querySelector('.seat.is-allin')&&!!document.querySelector('.seat.is-folded')"]);
    await measureState('turn-fold-allin-out');
    for(const [width,height] of [[390,667],[360,640]]){
    await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);
    const compact=await evaluate("(()=>{const vis=n=>n.getClientRects().length>0&&getComputedStyle(n).display!=='none';const bar=document.querySelector('#action-bar');return {collapsed:vis(bar)&&!bar.classList.contains('options-expanded'),tags:[...document.querySelectorAll('.plate-tag')].filter(vis).map(n=>n.className.replace('plate-tag ','')+':'+n.textContent).sort(),outCompact:document.querySelectorAll('.seat.is-out .plate-stack,.seat.is-out .avatar').length,foldStackShown:[...document.querySelectorAll('.seat.is-folded .plate-stack,.seat.is-allin .plate-stack')].every(n=>vis(n))}})()");
    assert.deepEqual(compact,{collapsed:true,tags:['is-allin:올인','is-fold:폴드','is-out:탈락','is-turn:내 차례'],outCompact:0,foldStackShown:true},JSON.stringify({width,compact}));
    const crossings=await evaluate(STATE_SCRIPT);
    assert.ok(crossings.plateOverlaps.length===0&&crossings.tableHits.length===0&&crossings.small.length===0,JSON.stringify({width,crossings}));
    await browser(['screenshot',path.join(outDir,`seat-status-compact-${width}x${height}.png`)]);
    }
    checks.push('seat-status-compact');
    view=turnView;await publish();
    let step=applyAction(crowded,'user','call');crowded=step.state;view=userView(crowded);await publish(step.events);
    const aiActor=legalFor(crowded).toAct;
    assert.ok(aiActor&&aiActor!=='user'&&view.seats.find(seat=>seat.playerId===aiActor)?.kind==='ai','an AI seat acts next');
    await browser(['wait','--fn',`(()=>{const tag=document.querySelector('.seat[data-player-id="${aiActor}"] .plate-thinking');return !!tag&&tag.getClientRects().length>0&&document.querySelector('#action-bar').hidden})()`]);
    await measureState('ai-thinking');
    // The table box just before a result (an AI acting), on the fitted desktops.
    const FIT_SIZES=[[1280,800],[1440,900],[1094,559]],tableBox="JSON.stringify(document.querySelector('.table').getBoundingClientRect())",beforeResult=[];
    for(const [width,height] of FIT_SIZES){await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);beforeResult.push(await evaluate(tableBox));}
    const thinkingView=view;
    view={...thinkingView,seats:thinkingView.seats.map((seat,index)=>index===2?{...seat,folded:true}:index===3?{...seat,allIn:true,bet:seat.bet+seat.stack,stack:0}:index===4?{...seat,out:true,stack:0}:seat)};
    await publish();
    await browser(['wait','--fn',"!!document.querySelector('.seat.is-out')&&!!document.querySelector('.plate-tag.is-allin')&&!!document.querySelector('.seat.is-folded')"]);
    await measureState('fold-allin-out');
    view=thinkingView;await publish();
    while(!legalFor(crowded).handOver){const legal=legalFor(crowded);step=applyAction(crowded,legal.toAct,legal.canCheck?'check':'call');crowded=step.state;view=userView(crowded);await publish(step.events);}
    await browser(['wait','--fn',"document.querySelector('#hand-result')?.hidden===false&&document.querySelectorAll('.seat:not(.is-hero) .seat-cards .card[role=img]').length>=4"]);
    await measureState('showdown-result');
    assert.deepEqual(stateRuns,stateMatrix(),'the state matrix ran exactly the expected states');
    // The result shares the reserved action area: the table neither moves nor
    // shrinks, and a long result scrolls under a head that stays in view.
    const withResult=[];
    for(const [width,height] of FIT_SIZES){await browser(['set','viewport',String(width),String(height)]);await browser(['snapshot','-i']);withResult.push(await evaluate(tableBox));}
    assert.deepEqual(withResult,beforeResult,'showing the result never moves or shrinks the table');
    await browser(['set','viewport','1280','800']);await browser(['snapshot','-i']);
    const sticky=await evaluate(`(()=>{const dock=document.querySelector('#result-dock'),list=document.querySelector('#hand-result .hand-result-winners'),extra=[];
      for(let i=0;i<8;i+=1){const copy=list.firstElementChild.cloneNode(true);list.append(copy);extra.push(copy);}
      dock.scrollTop=dock.scrollHeight;const d=dock.getBoundingClientRect(),h=document.querySelector('#hand-result .hand-result-head').getBoundingClientRect();
      const out={scrolls:dock.scrollHeight>dock.clientHeight+1,scrolled:dock.scrollTop>0,headInside:h.top>=d.top-1&&h.bottom<=d.bottom+1,table:JSON.stringify(document.querySelector('.table').getBoundingClientRect())};
      for(const node of extra)node.remove();dock.scrollTop=0;return out;})()`);
    assert.deepEqual(sticky,{scrolls:true,scrolled:true,headInside:true,table:beforeResult[0]},JSON.stringify(sticky));
    checks.push('state-matrix');
    // The result card: the reason, every winner's collected amount and best five,
    // and the board by street.
    const detail=await evaluate("(()=>{const box=document.querySelector('#hand-result');return {reason:box.querySelector('.hand-result-reason')?.textContent,winners:[...box.querySelectorAll('.hand-result-winner')].map(n=>({text:n.textContent,cards:n.querySelectorAll('.hand-result-cards .mini-card').length})),streets:[...box.querySelectorAll('.hand-result-street-label')].map(n=>n.textContent),net:box.querySelector('.hand-result-net')?.textContent??null}})()");
    assert.ok(detail.reason==='쇼다운'&&detail.streets.join()==='플랍,턴,리버'&&detail.winners.length>0
      &&detail.winners.every(row=>/팟 .+ 획득/.test(row.text)&&row.cards===5)&&(detail.net===null||/^내 순손익 /.test(detail.net)),JSON.stringify(detail));
    // The names are the engine's award recipients; every shown card is public
    // (that hand's tabled hole cards or its board).
    const settled=crowded.lastHand;
    const expectedNames=[...new Set(settled.pots.flatMap(pot=>pot.winners.map(row=>row.playerId)))].map(id=>id==='user'?'나':view.seats.find(seat=>seat.playerId===id)?.name??id).sort();
    const shown=await evaluate("({names:[...document.querySelectorAll('#hand-result .hand-result-name')].map(n=>n.textContent).sort(),labels:[...document.querySelectorAll('#hand-result .hand-result-cards .mini-card')].map(n=>n.getAttribute('aria-label'))})");
    const publicLabels=new Set([...settled.board,...settled.showdown.reveals.flatMap(row=>row.cards)].map(code=>cardLabel(parseCard(code))));
    assert.deepEqual(shown.names,expectedNames);
    // The user played this hand from its start: the net is exact, never omitted.
    const unit=await evaluate("document.querySelector('#display-unit').value");
    assert.equal(detail.net,`내 순손익 ${formatSignedAmount(settled.endStacks.user-settled.startStacks.user,settled.blinds[1],unit).primary}`);
    assert.ok(shown.labels.length>0&&shown.labels.every(label=>publicLabels.has(label)),JSON.stringify({shown,publicLabels:[...publicLabels]}));
    checks.push('hand-result-detail');
    // The next hand: the strip goes, "직전 결과" reopens that hand in a dialog;
    // Esc returns focus to the button, and the user's next decision closes it.
    const recapHand=view.handNo;
    const recapDeal=startHand(crowded,{deck:fixedDeck()});crowded=recapDeal.state;view=userView(crowded);await publish(recapDeal.events);
    await browser(['wait','--fn',"document.querySelector('#hand-result').hidden===true&&document.querySelector('#last-result-open').disabled===false"]);
    await click('#last-result-open');
    const recap=await evaluate("({open:!document.querySelector('#last-result-overlay').hidden,text:document.querySelector('#last-result-body').textContent,inside:document.querySelector('#last-result-overlay').contains(document.activeElement)})");
    assert.ok(recap.open&&recap.inside&&recap.text.includes(`핸드 ${recapHand} 결과`)&&/팟 .+ 획득/.test(recap.text),JSON.stringify(recap));
    for(const [width,height] of [[1280,800],[390,667],[1094,500]]){
      await browser(['set','viewport',String(width),String(height)]);
      const fit=await evaluate("(()=>{const card=document.querySelector('#last-result-overlay .review-card').getBoundingClientRect(),vis=n=>n.getClientRects().length>0;const small=[...document.querySelectorAll('#last-result-overlay *')].filter(n=>vis(n)&&[...n.childNodes].some(c=>c.nodeType===3&&c.textContent.trim())&&parseFloat(getComputedStyle(n).fontSize)<12).map(n=>n.className||n.tagName);return {inside:card.top>=0&&card.bottom<=innerHeight+1&&card.left>=0&&card.right<=innerWidth+1,small}})()");
      await browser(['screenshot',path.join(outDir,`last-result-${width}x${height}.png`)]);
      assert.deepEqual(fit,{inside:true,small:[]},JSON.stringify({width,height,fit}));
    }
    await browser(['set','viewport','1280','800']);
    await browser(['press','Escape']);
    assert.deepEqual(await evaluate("({hidden:document.querySelector('#last-result-overlay').hidden,focus:document.activeElement?.id})"),{hidden:true,focus:'last-result-open'});
    if(legalFor(crowded).toAct==='user'){step=applyAction(crowded,'user','call');crowded=step.state;view=userView(crowded);await publish(step.events);}
    await click('#last-result-open');
    assert.equal(await evaluate("document.querySelector('#last-result-overlay').hidden"),false);
    while(!legalFor(crowded).handOver&&legalFor(crowded).toAct!=='user'){const legal=legalFor(crowded);step=applyAction(crowded,legal.toAct,legal.canCheck?'check':'call');crowded=step.state;view=userView(crowded);await publish(step.events);}
    assert.equal(legalFor(crowded).toAct,'user','the user acts again in this hand');
    await browser(['wait','--fn',"document.querySelector('#last-result-overlay').hidden===true&&!!document.activeElement?.closest('#action-bar')"]);
    // The game ends while the recap is open: it closes so the final screen shows;
    // after the final screen it reopens and stays.
    await click('#last-result-open');
    assert.equal(await evaluate("document.querySelector('#last-result-overlay').hidden"),false);
    const {legal:_legal,...lastView}=view;view={...lastView,toAct:null,gameOver:true,result:"completed"};await publish();
    await browser(['wait','--fn',"document.querySelector('#last-result-overlay').hidden===true&&document.querySelector('#review-overlay').hidden===false"]);
    await click('#review-close');
    await click('#last-result-open');
    await new Promise(resolve=>setTimeout(resolve,600));
    assert.equal(await evaluate("document.querySelector('#last-result-overlay').hidden"),false,'after the game the recap stays open');
    await browser(['press','Escape']);
    checks.push('last-result-recap');

  } catch(error) {failure=error;try{await browser(['screenshot',path.join(outDir,'failure.png')]);}catch{}}
  finally {
    const cleanupErrors=[];
    for(const cleanup of [()=>browser(['close']),()=>relay?.close(),()=>assert.equal(hashTree(protectedStore),before),()=>workspace.close()]) {
      try{await cleanup();}catch(error){cleanupErrors.push(error);}
    }
    if(cleanupErrors.length) failure=new AggregateError([...(failure?[failure]:[]),...cleanupErrors],'UI journey or cleanup failed');
    else checks.push('owned-cleanup');
    const pending=requiredJourneyChecks.filter(n=>!checks.includes(n));
    try { finishJourney({ required: requiredJourneyChecks, recorded: checks, failure }); }
    catch (error) { failure = error; }
    fs.writeFileSync(path.join(outDir,'result.json'),JSON.stringify({pass:!failure&&!pending.length,checks,pending,measurements,error:failure?.message,errors:failure instanceof AggregateError?failure.errors.map(e=>e.message):[],browser:'agent-browser@0.36.0',scope:'Real relay/public engine views; synthetic out, bet amounts and events; lifecycle covered separately by lobby journey'},null,2));

  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(!browserCliEnabled())console.log('BROWSER_CLI_DISABLED_UNDER_NODE_TEST_CONTEXT');
  else if (!selfTestJourney(requiredJourneyChecks)) {const index=process.argv.indexOf('--out-dir');await runUiJourney(path.resolve(index<0?'output/playwright/ui-journey':process.argv[index+1]),{ci:process.argv.includes('--ci')});console.log('UI presentation journey PASS');}
}
