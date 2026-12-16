import {actionVerbs} from './replay-format.js';
/** No private cards or replay objects are accepted by this state projector. */
export const viewerId = view => Object.hasOwn(view ?? {}, 'viewer') ? view.viewer : 'user';
export const isSpectating = view => viewerId(view) === null && Object.hasOwn(view ?? {}, 'holeCardsByPlayerId');
// Issue 430: the one value a lobby form sends for what spectators are shown: anything but exactly
// "public" is the default (the server stores the key only for "public").
export const spectatorCardsChoice = value => value === 'public' ? 'public' : 'all';
export function seatPresentation(view, seat) {
  const out = view?.mode !== 'cash-training' && seat.out === true;
  const playing = view?.handInProgress !== false;
  const active = !out && playing && !view?.gameOver && view?.toAct === seat.playerId;
  // A fold stays marked through the hand's result until the next hand's view.
  const folded = !out && (playing || view?.handNo > 0) && Boolean(seat.folded);
  const allIn = !out && playing && Boolean(seat.allIn);
  const status = out ? '탈락' : allIn ? '올인' : folded ? '폴드' : active ? (seat.playerId === viewerId(view) ? '내 차례' : '행동 중')
    : view?.mode !== 'cash-training' && typeof seat.out !== 'boolean' ? '상태 확인 불가' : '플레이 중';
  return {out, active, folded, allIn, status, showBacks: !out && playing && !folded && Boolean(view?.street),
    showButton: !out && playing && Boolean(seat.isButton),
    showBet: !out && playing && Number.isSafeInteger(seat.bet) && seat.bet > 0};
}
export function participantSummary(view) {
  const seats = view?.seats ?? [];
  if (view?.mode === 'cash-training') return `참가자 ${seats.length}명`;
  if (!seats.every(s => typeof s.out === 'boolean')) return `참가자 ${seats.length}명 · 상태 확인 불가`;
  return `남은 인원 ${seats.filter(s => !s.out).length} / ${seats.length}`;
}
const POINTS = {H:[50,100],L3:[0,78],L2:[0,54],L1:[0,29],T1:[28,4],T2:[72,4],TC:[50,4],R1:[100,29],R2:[100,54],R3:[100,78]};
const SLOTS = {2:['TC'],3:['T1','T2'],4:['L2','TC','R2'],5:['L2','T1','T2','R2'],6:['L3','L1','TC','R1','R3'],7:['L3','L1','T1','T2','R1','R3'],8:['L3','L2','L1','TC','R1','R2','R3'],9:['L3','L2','L1','T1','T2','R1','R2','R3']};
// The slot name also places the seat on a phone (table-mobile.css, `data-slot`);
// x/y keep the scrolling tablet layout's coordinates.
export function mobileSeatSlot(index, count) {
  const slot = index === 0 ? 'H' : SLOTS[count]?.[index-1] ?? 'H';
  const [x,y] = POINTS[slot];
  return {x,y,slot};
}

// Stadium rail coordinates, clockwise from the hero at the bottom.
export function ovalPoint(index, count, rx, ry) {
  const angle = (Math.PI * 2 * index) / count;
  const bulge = (v) => Math.sign(v) * Math.abs(v) ** (2 / 3);
  return {
    x: 50 - rx * bulge(Math.sin(angle)),
    y: 52 + ry * bulge(Math.cos(angle)),
  };
}

/** Public seat order and the dealer remain stable throughout a hand, even when
 * a blind folds or goes all-in. Never infer blind identity from the bet size. */
export function blindPositions(view) {
  if (view?.handInProgress === false || !view?.street) return {};
  const seats = view.seats ?? [];
  if (!seats.every(seat => typeof seat.out === 'boolean')) return {};
  const live = seats.filter(seat => !seat.out);
  const dealers = live.filter(seat => seat.isButton);
  if (live.length < 2 || dealers.length !== 1) return {};
  const at = live.indexOf(dealers[0]);
  const next = offset => live[(at + offset) % live.length].playerId;
  if (live.length === 2) return {[next(0)]: 'D/SB', [next(1)]: 'BB'};
  return {[next(0)]: 'D', [next(1)]: 'SB', [next(2)]: 'BB'};
}


export function lastActionsBySeat(log) {
  const rows=Array.isArray(log)?log:[];
  const verbs=actionVerbs(rows);
  const labels={check:'체크',call:'콜',fold:'폴드',bet:'벳',raise:'레이즈'};
  let actions={};
  for(const event of rows) {
    // Blinds are not actions: the position badge and the felt chips already show
    // them, and repeating "SB 0.5 BB" beside the bet marker doubled the number.
    if(event.type==='hand_start' || event.type==='street')actions={};
    else if(event.type==='action') {
      const verb=verbs.get(event);
      if(!labels[verb])continue;
      actions[event.playerId]={label:event.allIn?'올인':labels[verb],
        amount:['bet','raise'].includes(verb) && Number.isSafeInteger(event.amount)?event.amount:null};
    }
  }
  return actions;
}
