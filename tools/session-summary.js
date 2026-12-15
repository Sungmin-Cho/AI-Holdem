import fs from 'node:fs';
import path from 'node:path';
import {openContained} from './training-store.js';
import {isHumanSeat} from '../shared/seat-roles.js';
import {lstatExact} from '../shared/exact-stat.js';
import {recordOfGameHolds,rulesOfRecord} from '../shared/hand-replay.js';
import {createHash} from 'node:crypto';

const MAX_BYTES=256*1024,MAX_HANDS=1000,BATCH=25;
const integer=value=>Number.isSafeInteger(value);
// The rules a summary is built under: the game's ante (its format and share, read by field, so
// the key order of a restored state does not matter), or none.
const rulesKeyOf=config=>{
  if(!Object.hasOwn(config??{},'ante'))return 'none';
  const ante=config.ante;
  return JSON.stringify([ante?.format??null,ante?.bbPercent??null]);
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
const handCountOf=engine=>{
  const completed=engine.lastHand?.handNo ?? (engine.result==='abort'?Math.max(0,engine.handNo-1):engine.handNo);
  return integer(completed)&&completed>=0?completed:0;
};

/** Cache only explicitly selected public fields; keep one game and one build. */
export function createSessionSummaryCache({openFile=openContained,yieldTurn=()=>new Promise(setImmediate)}={}) {
  let current=null;
  // What each built summary read: the rules key and, hand by hand, the source it projected.
  const built=new WeakMap();
  // Each build's answers, by what a request's state gives the check below: requests that read
  // the same rules, hand count and last hand wait on one answer.
  const answersOf=new WeakMap();
  // A summary holds for a state while it was built under that state's rules, for its hand
  // count, and every hand it read is still what it read.
  const holds=(summary,sessionDir,state)=>{
    const read=built.get(summary);
    if(!read)return false;
    try {
      const rules=rulesKeyOf(state?.config);
      if(rules!==read.rules||handCountOf(state)!==summary.handCount)return false;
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
  const get=({gameId,sessionDir,state},retry=true)=>{
    const key=gameId+':'+path.resolve(sessionDir);
    if(current?.key!==key)current={key,gameId,sessionDir,records:new Map(),summary:null,flight:null,flightRules:null,token:null};
    const entry=current;
    // A projection holds for the game's rules it was checked under (its ante, or none), so a
    // build in flight answers only a request read under the same rules.
    let engine,rules,asked;
    try {
      engine=state??JSON.parse(openFile(sessionDir,['state.json'],{maxBytes:2*1024*1024}));
      rules=rulesKeyOf(engine.config);
      asked=JSON.stringify([rules,handCountOf(engine),engine.lastHand?lastSourceOf(engine.lastHand):null]);
    } catch(error) {entry.summary=null;return Promise.reject(error);}
    // A build, shared or this request's own, answers only while every hand it read is still
    // what it read for this request's state; otherwise the request builds once more from what
    // is there now.
    const settle=flight=>{
      if(!retry)return flight;
      let answers=answersOf.get(flight);
      if(!answers)answersOf.set(flight,answers=new Map());
      if(!answers.has(asked))answers.set(asked,flight.then(summary=>holds(summary,sessionDir,engine)?summary:get({gameId,sessionDir,state},false)));
      return answers.get(asked);
    };
    if(entry.flight&&entry.flightRules===rules)return settle(entry.flight);
    // The latest build alone publishes its summary and clears the flight.
    const token={};
    entry.token=token;
    const flight=(async()=>{
      const seats=Array.isArray(engine.seats)?engine.seats:[];
      const playerIds=new Set(seats.map(seat=>seat.playerId));
      const completed=engine.lastHand?.handNo ?? (engine.result==='abort'?Math.max(0,engine.handNo-1):engine.handNo);
      const handCount=integer(completed)&&completed>=0?completed:0;
      let complete=integer(completed)&&completed>=0&&completed<=MAX_HANDS&&seats.length>=2;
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
        } catch {complete=false;entry.records.delete(handNo);}
        sources.push(source);
      }
      if(hands.length!==handCount)complete=false;
      const players=seats.map(seat=>{
        let net=0;
        if(complete)for(const hand of hands)net+=hand.net[seat.playerId]??0;
        if(!integer(net))complete=false;
        return {playerId:seat.playerId,name:seat.name,kind:isHumanSeat(seat)?'human':'ai',net,
          finalStack:integer(seat.stack)?seat.stack:null,out:seat.out===true};
      });
      if(!complete)for(const player of players)player.net=null;
      const summary={schemaVersion:1,mode:engine.config?.mode??'tournament',handCount,
        startStack:integer(engine.config?.startStack)?engine.config.startStack:null,complete,players,hands};
      built.set(summary,{rules,sources});
      if(entry.token===token)entry.summary=summary;
      return summary;
    })().catch(error=>{if(entry.token===token)entry.summary=null;throw error;}).finally(()=>{if(entry.token===token){entry.flight=null;entry.flightRules=null;}});
    entry.flight=flight;
    entry.flightRules=rules;
    return settle(flight);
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
