/** Shared public result calculations. Missing totals remain unknown. */
export function finalScreen({view,sessionEnded=false,terminal=false,review=null,holding=false}) {
  // `holding`: the last hand's result is still on the table (finalResultHolding).
  return {open:!!(view?.gameOver||sessionEnded||terminal)&&!holding,review:review?'ready':sessionEnded||terminal?'absent':'pending'};
}
/** A tournament that recorded its places (issue 406) is ranked by them; its players still in
 * play have none yet (rank null). One whose places are incomplete is ranked by its chips, any
 * other game by its totals or its chips. */
export function rankPlayers({summary,view,tournament=summary?.tournament}) {
  const complete=summary?.complete===true;
  const rows=complete?summary.players:(view?.seats??[]).map(seat=>({
    playerId:seat.playerId,name:seat.name,kind:seat.kind,finalStack:seat.stack,out:seat.out===true,
    net:view?.mode==='cash-training'&&Number.isSafeInteger(view.sessionNet?.[seat.playerId])?view.sessionNet[seat.playerId]:null,
  }));
  const withNet=rows.length>0&&rows.every(row=>Number.isSafeInteger(row.net));
  const ordered=rows.map(row=>({playerId:row.playerId,name:row.name,finalStack:row.finalStack,out:row.out===true,...(withNet?{net:row.net}:{})}));
  if(tournament?.ranking==='recorded') {
    const places=new Map(tournament.placements.map(row=>[row.playerId,row]));
    const placed=ordered.map(row=>{const at=places.get(row.playerId);return {...row,rank:at?.place??null,rankTo:at?.placeTo??null,prize:at?.prize??null};});
    return placed.sort((a,b)=>(a.rank??0)-(b.rank??0)||(b.finalStack??0)-(a.finalStack??0)||a.playerId.localeCompare(b.playerId));
  }
  const byNet=withNet&&tournament?.ranking!=='incomplete',score=row=>byNet?row.net:row.finalStack??0;
  ordered.sort((a,b)=>(!byNet?Number(a.out)-Number(b.out):0)||score(b)-score(a)||a.playerId.localeCompare(b.playerId));
  let rank=0,previous=null;
  return ordered.map((row,index)=>{const key=[!byNet&&row.out,score(row)].join(':');if(key!==previous)rank=index+1;previous=key;return {...row,rank};});
}
/** A share of the prize pool (parts of 10000) in percent, at most `digits` decimals. ICM sums
 * the same stacks in another order to a value a few last bits away: a half is rounded up from
 * either side of it, so that equal equities read the same wherever they are shown. */
export const shareText=(parts,digits=2)=>`${Number((parts/100+1e-6).toFixed(digits))}%`;
/** A payout structure by place, first place first. */
export const payoutText=payouts=>payouts.shares.length===1?'승자 독식':payouts.shares.map(share=>shareText(share)).join(' / ');
const EQUITY_BASIS={'hand-start':'핸드 시작 스택',settled:'현재 스택','last-hand':'마지막으로 끝난 핸드의 스택'};
/** What the host's prize equities were computed from, or null when there are none. */
export const equityText=standings=>standings?.basis?`지분은 ${EQUITY_BASIS[standings.basis]} 기준 ICM 추정`:null;
/** "3", "3–4" for a shared place, and no place yet for a player still in play. */
export function rankLabel({rank,rankTo}) {
  if(rank===undefined)return '—';
  if(rank===null)return '미확정';
  return rankTo>rank?`${rank}–${rankTo}`:String(rank);
}
export function summarizeHands(summary,viewer) {
  if(summary?.complete!==true)return null;
  const hands=summary.hands??[],mine=viewer?hands.filter(hand=>Number.isSafeInteger(hand.net?.[viewer])):[];
  let total=0;
  const series=mine.map(hand=>({handNo:hand.handNo,value:total+=hand.net[viewer]}));
  const positive=mine.filter(hand=>hand.net[viewer]>0).sort((a,b)=>b.net[viewer]-a.net[viewer]||a.handNo-b.handNo);
  const negative=mine.filter(hand=>hand.net[viewer]<0).sort((a,b)=>a.net[viewer]-b.net[viewer]||a.handNo-b.handNo);
  return {series,best:positive[0]??null,worst:negative[0]??null,topPots:[...hands].sort((a,b)=>b.potTotal-a.potTotal||a.handNo-b.handNo).slice(0,3)};
}
export function graphPoints(series,{width=320,height=100,padding=8}={}) {
  if(!series?.length)return [];
  const values=series.map(row=>row.value),lo=Math.min(0,...values),hi=Math.max(0,...values),span=hi-lo||1;
  return series.map((row,index)=>({x:series.length===1?width/2:padding+index/(series.length-1)*(width-2*padding),y:height-padding-(row.value-lo)/span*(height-2*padding)}));
}
