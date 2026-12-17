import fs from 'node:fs';
import path from 'node:path';
import {openContained} from './training-store.js';
import {isHumanSeat} from '../shared/seat-roles.js';
import {lstatExact} from '../shared/exact-stat.js';
import {recordOfGameHolds,rulesOfRecord} from '../shared/hand-replay.js';
import {finalStackOf} from '../shared/final-stacks.js';
import {placementsOf} from '../shared/tournament-equity.js';
import {createHash} from 'node:crypto';

const MAX_BYTES=256*1024,MAX_HANDS=1000,BATCH=25;
const integer=value=>Number.isSafeInteger(value);
const seatsOf=engine=>Array.isArray(engine?.seats)?engine.seats:[];
// What a hand is projected under: the game's ante (its format and share, read by field, so the
// key order of a restored state does not matter), or none, and the seats whose chips it counts.
const rulesKeyOf=engine=>{
  const ante=Object.hasOwn(engine?.config??{},'ante')?[engine.config.ante?.format??null,engine.config.ante?.bbPercent??null]:null;
  return JSON.stringify([ante,seatsOf(engine).map(seat=>seat.playerId)]);
};
// Issue 406: a hand is summed as one of this game's only through the record allow-list
// and under the game's rules (its ante, or none).
function projectHand(record,handNo,playerIds,config) {
  if(record?.handNo!==handNo || !record.startStacks || !record.endStacks || !Array.isArray(record.pots))throw Error('BAD_HAND_SUMMARY');
  try {rulesOfRecord(record);} catch {throw Error('BAD_HAND_SUMMARY');}
  if(!recordOfGameHolds(config,record))throw Error('BAD_HAND_SUMMARY');
  const net={};
  for(const playerId of playerIds) {
    if(!Object.hasOwn(record.startStacks,playerId))continue;
    const start=record.startStacks[playerId],end=record.endStacks[playerId];
    if(!integer(start)||!integer(end)||start<0||end<0)throw Error('BAD_HAND_SUMMARY');
    net[playerId]=end-start;
  }
  if(!Object.keys(net).length)throw Error('BAD_HAND_SUMMARY');
  let potTotal=0;const shares=new Map();
  for(const pot of record.pots) {
    if(!integer(pot.amount)||pot.amount<0||!Array.isArray(pot.winners))throw Error('BAD_HAND_SUMMARY');
    potTotal+=pot.amount;let paid=0;
    for(const winner of pot.winners) {
      if(!playerIds.has(winner.playerId)||!integer(winner.share)||winner.share<0)throw Error('BAD_HAND_SUMMARY');
      paid+=winner.share;shares.set(winner.playerId,(shares.get(winner.playerId)??0)+winner.share);
    }
    if(paid!==pot.amount)throw Error('BAD_HAND_SUMMARY');
  }
  if(!integer(potTotal))throw Error('BAD_HAND_SUMMARY');
  return {handNo,potTotal,winners:[...shares].map(([playerId,share])=>({playerId,share})),net};
}
function archiveIdentity(sessionDir,name) {
  for(const directory of [sessionDir,path.join(sessionDir,'hands')]) {
    const dir=fs.lstatSync(directory);if(!dir.isDirectory()||dir.isSymbolicLink())throw Error('UNSAFE_ARCHIVE');
  }
  // Exact identity (#308): a Number-valued ino past 2^53 (Windows) can match a replacement.
  const stat=lstatExact(path.join(sessionDir,'hands',name));
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>MAX_BYTES)throw Error('UNSAFE_ARCHIVE');
  return [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
}

const nameOf=handNo=>'hand-'+String(handNo).padStart(4,'0')+'.json';
const lastSourceOf=hand=>'last:'+createHash('sha256').update(JSON.stringify(hand)).digest('hex');
// What a summary read for one hand: its archive (by exact identity, under the rules), the
// state's last hand while that archive is not written yet, or nothing readable.
function sourceOf(sessionDir,name,handNo,engine,rules) {
  try {return archiveIdentity(sessionDir,name)+'|'+rules;}
  catch(error) {
    if(error.code==='ENOENT'&&engine.lastHand?.handNo===handNo)return lastSourceOf(engine.lastHand);
    return 'unreadable';
  }
}
const completedOf=engine=>engine?.lastHand?.handNo ?? (engine?.result==='abort'?Math.max(0,engine.handNo-1):engine?.handNo);
const handCountOf=engine=>{
  const completed=completedOf(engine);
  return integer(completed)&&completed>=0?completed:0;
};
// What a summary gives beside its hands, all of it read from the state. A tournament's places
// and prizes are public; ICM equities are the host's own displays' (tools/host-insights.js).
// A game ended inside a hand gives the stacks that hand began with (issue 426), null where they cannot be read.
const finalStackIn=(engine,seat)=>{const stack=finalStackOf(engine,seat);return integer(stack)?stack:null;};
const headOf=engine=>({mode:engine?.config?.mode??'tournament',handCount:handCountOf(engine),
  startStack:integer(engine?.config?.startStack)?engine.config.startStack:null,
  players:seatsOf(engine).map(seat=>({playerId:seat.playerId,name:seat.name,kind:isHumanSeat(seat)?'human':'ai',net:null,
    finalStack:finalStackIn(engine,seat),out:seat.out===true})),
  tournament:placementsOf(engine)});

/** Cache only explicitly selected public fields; keep one game, and one build for each state
 * of it that is being asked about. */
export function createSessionSummaryCache({openFile=openContained,yieldTurn=()=>new Promise(setImmediate)}={}) {
  let current=null;
  // What each built summary read: the rules key, what it took from the state and, hand by hand,
  // the source it projected.
  const built=new WeakMap();
  // A summary holds for a state while it was built under that state's rules, gives that state's
  // seats and hand count, and every hand it read is still what it read.
  const holds=(summary,sessionDir,state)=>{
    const read=built.get(summary);
    if(!read)return false;
    try {
      const rules=rulesKeyOf(state);
      if(rules!==read.rules||JSON.stringify(headOf(state))!==read.head)return false;
      for(let handNo=1;handNo<=Math.min(summary.handCount,MAX_HANDS);handNo++) {
        const name=nameOf(handNo),was=read.sources[handNo-1],now=sourceOf(sessionDir,name,handNo,state,rules);
        if(now===was)continue;
        // A hand read from the state's last hand whose archive is written since holds while
        // that archive is the same record.
        if(was.startsWith('last:')&&now!=='unreadable'&&!now.startsWith('last:')
          &&lastSourceOf(JSON.parse(openFile(sessionDir,['hands',name],{maxBytes:MAX_BYTES})))===was)continue;
        return false;
      }
      return true;
    } catch {return false;}
  };
  // One pass over the game's hands, for this state.
  const build=async(entry,sessionDir,engine,rules)=>{
    const head=headOf(engine);
    const {mode,handCount,startStack,players,tournament}=head;
    const playerIds=new Set(players.map(player=>player.playerId));
    const completed=completedOf(engine);
    let complete=integer(completed)&&completed>=0&&completed<=MAX_HANDS&&players.length>=2;
    const hands=[];
    const sources=[];
    for(let handNo=1;handNo<=Math.min(handCount,MAX_HANDS);handNo++) {
      if(handNo>1&&(handNo-1)%BATCH===0)await yieldTurn();
      const name=nameOf(handNo);
      // The source is taken where the record is chosen, from the same read.
      let projected,source='unreadable';
      try {
        let identity;
        try {identity=archiveIdentity(sessionDir,name)+'|'+rules;}
        catch(error) {
          if(error.code!=='ENOENT' || engine.lastHand?.handNo!==handNo)throw error;
          source=lastSourceOf(engine.lastHand);
          projected=projectHand(engine.lastHand,handNo,playerIds,engine.config);
        }
        if(identity) {
          source=identity;
          const cached=entry.records.get(handNo);
          if(cached?.identity===identity)projected=cached.projected;
          else {
            projected=projectHand(JSON.parse(openFile(sessionDir,['hands',name],{maxBytes:MAX_BYTES})),handNo,playerIds,engine.config);
            entry.records.set(handNo,{identity,projected});
          }
        }
        hands.push(projected);
      } catch {entry.records.delete(handNo);}
      sources.push(source);
    }
    // A hand that could not be read is missing here.
    if(hands.length!==handCount)complete=false;
    const read={rules,head:JSON.stringify(head),sources};
    for(const player of players) {
      player.net=0;
      if(complete)for(const hand of hands)player.net+=hand.net[player.playerId]??0;
      if(!integer(player.net))complete=false;
    }
    if(!complete)for(const player of players)player.net=null;
    const summary={schemaVersion:1,mode,handCount,startStack,complete,players,hands,...(tournament?{tournament}:{})};
    built.set(summary,read);
    return summary;
  };
  // The answer for one state. A build yields between batches, so a hand it read may have been
  // replaced when it ends: it is then built once more, from what is there now, and a summary
  // that still does not hold does not claim to be complete. The last check, the end of the
  // flight and the keeping of its answer are one step with no turn between them, so no request
  // joins a build that has read its hands for the last time.
  const answer=async(entry,sessionDir,engine,rules,asked,token)=>{
    let answered=null;
    try {
      let summary=await build(entry,sessionDir,engine,rules),fresh=holds(summary,sessionDir,engine);
      if(!fresh) {
        summary=await build(entry,sessionDir,engine,rules);
        fresh=holds(summary,sessionDir,engine);
      }
      answered=fresh?summary:{...summary,complete:false,players:summary.players.map(player=>({...player,net:null}))};
      return answered;
    } finally {
      entry.flights.delete(asked);
      if(entry.token===token)entry.summary=answered;
    }
  };
  const get=({gameId,sessionDir,state})=>{
    const key=gameId+':'+path.resolve(sessionDir);
    if(current?.key!==key)current={key,gameId,sessionDir,records:new Map(),summary:null,flights:new Map(),token:null};
    const entry=current;
    let engine,rules,asked;
    try {
      engine=state??JSON.parse(openFile(sessionDir,['state.json'],{maxBytes:2*1024*1024}));
      rules=rulesKeyOf(engine);
      asked=createHash('sha256').update(JSON.stringify(engine)).digest('hex');
    } catch(error) {entry.summary=null;return Promise.reject(error);}
    // A build in flight answers only requests that read the very same state: its rules, seats,
    // hand count and last hand are all in the answer.
    const waiting=entry.flights.get(asked);
    // The latest request's answer alone is kept, a request that joins a build included.
    const token=waiting?.token??{};
    entry.token=token;
    if(waiting)return waiting.flight;
    const flight=answer(entry,sessionDir,engine,rules,asked,token);
    entry.flights.set(asked,{flight,token});
    return flight;
  };
  // With the state it is read against, a finished summary is given only while it holds for
  // that state (its rules, its hands, every hand it read unchanged); a restored archive, or an
  // archive written over the state's last hand, is for get to read.
  const peek=(gameId,state)=>{
    if(current?.gameId!==gameId)return null;
    if(state!==undefined)return current.summary&&holds(current.summary,current.sessionDir,state)?current.summary:null;
    return current.summary;
  };
  return {get,peek,clear(){current=null;}};
}
