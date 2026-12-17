import { randomBytes, randomInt } from 'node:crypto';
import { newDeck, shuffle } from './cards.js';
import { snapshotDecision } from './decision.js';
import { compareScore, evaluate7 } from './evaluator.js';
import { positionsOf } from './positions.js';
import { addDeadMoney, awardPots, buildPots } from './sidepots.js';
import { selectedDeck } from './deal-selection.js';
import { DEAL_BIAS_MODES, checkDealBiasResume, dealSelectionFields } from '../shared/deal-selection.js';
import { HOST_ID, isHumanSeat, validateParticipantList } from '../shared/seat-roles.js';
import { isWinnerTakeAll, normalizePayouts, placeBusts } from '../shared/payouts.js';
import { anteConfigured, anteRowsMatch, anteShareOf, recordOfGameHolds } from '../shared/hand-replay.js';

const DEFAULT_BLINDS = [25, 50];
const BASE_BLINDS = [
  [25, 50],
  [50, 100],
  [75, 150],
  [100, 200],
  [150, 300],
  [200, 400],
  [300, 600],
  [400, 800],
  [500, 1000],
  [700, 1400],
  [1000, 2000],
];

export function blindsForLevel(level, blinds0 = DEFAULT_BLINDS) {
  const lastBase = BASE_BLINDS.length - 1;
  let [sb, bb] = BASE_BLINDS[Math.min(level, lastBase)];
  for (let i = lastBase; i < level; i += 1) {
    sb = Math.round(sb * 1.5);
    bb = Math.round(bb * 1.5);
  }
  const [sb0, bb0] = blinds0;
  return [Math.round(sb * (sb0 / 25)), Math.round(bb * (bb0 / 50))];
}

// Rules v3 (issue 406): a big-blind ante. The ante is a share of the level's big blind,
// rounded half up, never below one chip, and never reduced as the field shrinks (TDA
// RP-11). The share is taken in integers: `bb * percent` can pass 2^53 well before the
// ante does, and a float product would round a .5 the wrong way.
export function anteForBlind(bb, ante) {
  if (ante?.format !== 'bb') return 0;
  return anteShareOf(bb, ante);
}

function normalizeAnte(ante) {
  if (ante === undefined || ante === null) return null;
  if (!ante || typeof ante !== 'object' || Array.isArray(ante)
    || Object.keys(ante).some((key) => key !== 'format' && key !== 'bbPercent') || ante.format !== 'bb') {
    throwBadConfig('ante는 { format: "bb", bbPercent } 형식이어야 합니다.', 'ante');
  }
  // The default share applies to an omitted value only: an explicit null is refused.
  const { bbPercent = 100 } = ante;
  if (!Number.isInteger(bbPercent) || bbPercent < 10 || bbPercent > 100) {
    throwBadConfig('ante.bbPercent는 10~100 정수여야 합니다.', 'anteBbPercent');
  }
  return { format: 'bb', bbPercent };
}

/** The issue-406 rules of a new game, validated: `{ ante, payouts }`, each null when
 * the game has none (no ante; winner-take-all, which is not stored). Throws BAD_CONFIG
 * with the setting's `field`. createGame calls it; engine/init-options.js calls it while
 * it reads init's flags. Input: plain JSON values (defined at rulesOfRecord,
 * shared/hand-replay.js). */
export function tournamentRulesOf({ mode = 'tournament', ante, payouts, seats } = {}) {
  // An unknown mode is refused rather than read as one without payout rules.
  if (mode !== 'tournament' && mode !== 'cash-training') throwBadConfig('mode는 tournament 또는 cash-training이어야 합니다.', 'mode');
  const anteConfig = normalizeAnte(ante);
  if (mode === 'cash-training' && (anteConfig || payouts !== undefined)) {
    throwBadConfig('앤티와 상금 구조는 tournament 전용입니다.', 'mode');
  }
  // A new tournament validates its payout structure but stores it only when it pays more
  // than one place: no config.payouts reads as winner-take-all, as for older games.
  let payoutsRecord = null;
  if (mode === 'tournament') {
    let normalized;
    try {
      // Winner-take-all is the default of an omitted value only: an explicit null is refused.
      normalized = normalizePayouts(payouts === undefined ? 'winner-take-all' : payouts, { seats });
    } catch (error) {
      if (error.code !== 'PAYOUTS_INVALID') throw error;
      throwBadConfig(error.message, 'payouts');
    }
    if (!isWinnerTakeAll(normalized)) payoutsRecord = normalized;
  }
  return { ante: anteConfig, payouts: payoutsRecord };
}

function emptyStats() {
  return {
    hands: 0,
    vpip: 0,
    pfr: 0,
    betsRaises: 0,
    calls: 0,
    showdowns: 0,
    showdownWins: 0,
    net: 0,
    // Hands with a preflop decision (walks and blind-only all-ins excluded), and
    // postflop-only aggression. Older stats objects lack these and keep `hands`.
    vpipHands: 0,
    postflopBetsRaises: 0,
    postflopCalls: 0,
  };
}

// `field` (issues 406, 428) names the setting a refusal is about, for callers that report
// it (engine/init-options.js, the game loop's check before init): the lobby's key for it.
// The CLI answers with the code and message only.
function throwBadConfig(message, field) {
  const error = new Error(message);
  error.code = 'BAD_CONFIG';
  if (field !== undefined) error.field = field;
  throw error;
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function createGame({
  aiCount,
  startStack = 5000,
  blinds0 = DEFAULT_BLINDS,
  levelEvery: requestedLevelEvery,
  levelMinutes,
  names,
  mode,
  startStackBb,
  handLimit,
  showdownPolicy,
  replayReveal,
  spectatorCards,
  hints,
  dealBias,
  participants,
  hostName,
  button,
  seatOrder,
  ante,
  payouts,
} = {}) {
  const resolvedMode = mode ?? 'tournament';
  const timed = levelMinutes != null;
  // A missing period keeps the old default of eight hands, unless the game
  // levels up by time instead.
  const levelEvery = requestedLevelEvery === undefined && !timed ? 8 : requestedLevelEvery;
  if (dealBias !== undefined && !DEAL_BIAS_MODES.includes(dealBias)) throwBadConfig('dealBias는 off/light/strong이어야 합니다.', 'dealBias');
  if (resolvedMode !== 'tournament' && resolvedMode !== 'cash-training') {
    throwBadConfig('mode는 tournament 또는 cash-training이어야 합니다.');
  }
  if (resolvedMode === 'tournament' && timed) {
    if (!Number.isInteger(levelMinutes) || levelMinutes < 1 || levelMinutes > MAX_LEVEL_MINUTES) {
      throwBadConfig(`tournament의 levelMinutes는 1~${MAX_LEVEL_MINUTES} 정수여야 합니다.`);
    }
    if (levelEvery != null) throwBadConfig('levelEvery와 levelMinutes는 함께 쓸 수 없습니다.');
  } else if (resolvedMode === 'tournament') {
    if (!Number.isSafeInteger(levelEvery) || levelEvery < 1) {
      throwBadConfig('tournament의 levelEvery는 1 이상 안전 정수여야 합니다.');
    }
  } else if (levelEvery != null) {
    throwBadConfig('cash-training의 levelEvery는 null이어야 합니다.');
  } else if (timed) {
    throwBadConfig('cash-training의 levelMinutes는 null이어야 합니다.');
  }
  if (handLimit != null && (!Number.isSafeInteger(handLimit) || handLimit < 1)) {
    throwBadConfig('handLimit은 양의 안전 정수여야 합니다.');
  }
  if (resolvedMode === 'tournament' && handLimit != null) {
    throwBadConfig('handLimit은 cash-training 전용입니다.');
  }
  // Issue 406: a tournament's stack is given in chips (a BB depth is a cash option), and
  // the starting blinds are two positive safe integers - read once, so a one-shot list
  // is not consumed twice. An ante is a share of the big blind.
  if (resolvedMode === 'tournament' && startStackBb != null) {
    throwBadConfig('startStackBb는 cash-training 전용입니다.');
  }
  let blindPair;
  try {
    blindPair = [...blinds0];
  } catch {
    throwBadConfig('blinds0는 [SB, BB] 목록이어야 합니다.');
  }
  if (blindPair.length !== 2 || !blindPair.every((blind) => Number.isSafeInteger(blind) && blind >= 1)) {
    throwBadConfig('blinds0는 양의 안전 정수 두 개여야 합니다.');
  }

  const participantList = Array.isArray(participants) ? participants : [];
  const K = participantList.length;
  if (K > 0) {
    try {
      validateParticipantList(participantList, { hostName });
    } catch (error) {
      throwBadConfig(error.message);
    }
  }
  if (!Number.isInteger(aiCount) || aiCount < 0 || aiCount > 8) {
    throwBadConfig('aiCount는 0에서 8 사이여야 합니다.');
  }
  const totalSeats = 1 + K + aiCount;
  if (totalSeats < 2 || totalSeats > 9) {
    throwBadConfig('총 좌석은 2에서 9 사이여야 합니다.');
  }
  if (K === 0 && aiCount === 0) {
    throwBadConfig('AI 0명은 참가자가 있을 때만 허용됩니다.');
  }
  // One refusal, one text; the field is the setting that is not allowed.
  if (K >= 1 && hints === 'on') throwBadConfig('참가자가 있는 게임은 힌트와 편향 딜을 쓸 수 없습니다.', 'hints');
  if (K >= 1 && (dealBias ?? 'off') !== 'off') throwBadConfig('참가자가 있는 게임은 힌트와 편향 딜을 쓸 수 없습니다.', 'dealBias');
  // Every chip on the table must stay a safe integer: pots, the ICM and the summaries
  // add stacks up (a new game only; resume never calls createGame).
  if (!Number.isSafeInteger(startStack) || startStack < 1 || !Number.isSafeInteger(startStack * totalSeats)) {
    throwBadConfig('시작 스택 합계는 안전 정수여야 합니다.');
  }
  const { ante: anteConfig, payouts: payoutsRecord } = tournamentRulesOf({ mode: resolvedMode, ante, payouts, seats: totalSeats });
  // An ante game's small blind is at most half its big blind, so the two stay ordered at
  // every level: a small blind over the big blind lets a raise go below the poster's own
  // bet, which no ante record can pay (issue 406).
  if (anteConfig && blindPair[0] * 2 > blindPair[1]) throwBadConfig('앤티 게임의 small blind는 big blind의 절반 이하여야 합니다.', 'blinds');

  const resolvedHostName = hostName ?? (K >= 1 ? '호스트' : '나');
  const seats = [{
    playerId: HOST_ID, name: resolvedHostName, stack: startStack, out: false, kind: 'human',
  }];
  for (const row of participantList) {
    seats.push({
      playerId: row.playerId,
      name: row.name.trim(),
      stack: startStack,
      out: false,
      kind: 'human',
    });
  }
  for (let i = 1; i <= aiCount; i += 1) {
    seats.push({
      playerId: `p${i}`,
      name: names?.[i - 1] ?? `p${i}`,
      stack: startStack,
      out: false,
      kind: 'ai',
    });
  }
  if (seatOrder !== undefined) {
    const byId = new Map(seats.map((seat) => [seat.playerId, seat]));
    const exact = Array.isArray(seatOrder)
      && seatOrder.length === seats.length
      && new Set(seatOrder).size === seats.length
      // Array.from visits the holes of a sparse array, which every() skips.
      && Array.from(seatOrder).every((id) => byId.has(id));
    if (!exact) {
      throwBadConfig('seatOrder는 모든 좌석 playerId를 정확히 한 번씩 담은 배열이어야 합니다.');
    }
    const ordered = seatOrder.map((id) => byId.get(id));
    seats.splice(0, seats.length, ...ordered);
  } else if (K >= 1) {
    // Fisher-Yates with a CSPRNG: multiplayer seats are drawn uniformly at random.
    for (let i = seats.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [seats[i], seats[j]] = [seats[j], seats[i]];
    }
  }
  const stats = {};
  for (const seat of seats) stats[seat.playerId] = emptyStats();
  // 시뮬레이션처럼 결정적이어야 하는 호출자만 첫 버튼 좌석을 넘긴다. 없으면 무작위다.
  // 참가자가 있는 게임은 좌석 순서도 무작위로 섞으며, 결정적이어야 하는 호출자는 seatOrder를 넘긴다.
  if (button != null && (!Number.isInteger(button) || button < 0 || button >= seats.length)) {
    throwBadConfig('button은 좌석 번호여야 합니다.');
  }

  const resolvedShowdown = showdownPolicy ?? 'standard';
  if (resolvedShowdown !== 'open' && resolvedShowdown !== 'standard') {
    throwBadConfig('showdownPolicy는 open 또는 standard여야 합니다.', 'showdownPolicy');
  }
  const resolvedReplay = replayReveal ?? 'showdown';
  if (resolvedReplay !== 'all' && resolvedReplay !== 'showdown') {
    throwBadConfig('replayReveal는 all 또는 showdown이어야 합니다.', 'replayReveal');
  }

  // Issue 430: what a spectating audience (an eliminated player, a late joiner) is shown.
  // Only 'public' is written: a game without the key is 'all', which is also what every
  // earlier game is, so an all game stores the bytes it always did.
  if (spectatorCards !== undefined && spectatorCards !== 'all' && spectatorCards !== 'public') {
    throwBadConfig('spectatorCards는 all 또는 public이어야 합니다.', 'spectatorCards');
  }
  const config = {
    aiCount,
    startStack,
    blinds0: blindPair,
    levelEvery: resolvedMode === 'cash-training' || timed ? null : levelEvery,
    showdownPolicy: resolvedShowdown,
    replayReveal: resolvedReplay,
  };
  if (timed) config.levelMinutes = levelMinutes;
  if (spectatorCards === 'public') config.spectatorCards = 'public';
  if (K >= 1) config.humanCount = 1 + K;
  if (dealBias !== undefined) { config.dealBias=dealBias; config.dealSelectionContractVersion=1; }
  if (hints !== undefined) {
    if (!['on', 'off'].includes(hints)) throwBadConfig('hints는 on 또는 off여야 합니다.', 'hints');
    config.hintContractVersion = 1; config.hints = hints;
  }
  if (resolvedMode === 'cash-training') {
    config.mode = 'cash-training';
    if (startStackBb != null) config.startStackBb = startStackBb;
    if (handLimit != null) config.handLimit = handLimit;
  }
  if (anteConfig) config.ante = anteConfig;
  if (payoutsRecord) config.payouts = payoutsRecord;

  return {
    // An ante game is schema 3 so that readers from before rules v3, which accept only
    // 1 and 2, refuse it instead of misreading its pots (issue 406 roll-forward boundary).
    schemaVersion: anteConfig || payoutsRecord ? 3 : (K >= 1 ? 2 : 1),
    stateVersion: 0,
    config,
    sessionToken: randomBytes(16).toString('hex'),
    level: 0,
    handNo: 0,
    phase: 'idle',
    button: button ?? randomInt(seats.length),
    seats,
    hand: null,
    lastHand: null,
    stats,
    gameOver: false,
    result: null,
    bustedPlayerIds: [],
    // Every new tournament records placements; older games and cash games have no key.
    ...(resolvedMode === 'tournament' ? { placements: [] } : {}),
    ...(resolvedMode === 'cash-training'
      ? { sessionNet: Object.fromEntries(seats.map((seat) => [seat.playerId, 0])) }
      : {}),
  };
}

function isLive(seat) {
  return !seat.out && seat.stack > 0;
}

function nextLiveIndex(seats, fromIdx) {
  const n = seats.length;
  for (let step = 1; step <= n; step += 1) {
    const idx = (fromIdx + step) % n;
    if (isLive(seats[idx])) return idx;
  }
  return fromIdx;
}

function throwGameOver() {
  const error = new Error('GAME_OVER');
  error.code = 'GAME_OVER';
  throw error;
}

function emit(events, visibility, type, payload) {
  events.push({ seq: events.length, visibility, type, ...payload });
}

export const MAX_LEVEL_MINUTES = 60;

function isTimedLevels(state) {
  return Number.isInteger(state.config?.levelMinutes);
}

/** Time-based levels: a level lasts `levelMinutes` of play time from the hand
 * it took effect. A new hand raises at most one level, so a long hand never
 * skips levels; the play time the loop reports never moves the clock back. */
function advanceTimedLevel(next, playMs) {
  if (!Number.isSafeInteger(playMs) || playMs < 0) throwBadConfig('시간 기반 레벨은 플레이 시간(playMs)이 필요합니다.');
  const clock = next.levelClock;
  const at = Math.max(playMs, clock?.playMs ?? 0);
  if (!clock) {
    next.levelClock = { levelStartedMs: at, playMs: at };
  } else if (at - clock.levelStartedMs >= next.config.levelMinutes * 60_000) {
    next.level += 1;
    next.levelClock = { levelStartedMs: at, playMs: at };
  } else {
    next.levelClock = { levelStartedMs: clock.levelStartedMs, playMs: at };
  }
}

function isCashTraining(state) {
  return state.config?.mode === 'cash-training';
}

function handLimitReached(state) {
  const limit = state.config?.handLimit;
  return Number.isInteger(limit) && limit >= 1 && state.handNo >= limit;
}

export function startHand(state, options = {}) {
  const cash = isCashTraining(state);
  if (state.gameOver) throwGameOver();
  assertStoredTournamentRules(state);
  const liveHumans = state.seats.filter((seat) => isHumanSeat(seat) && isLive(seat));
  if (!cash && liveHumans.length === 0) throwGameOver();
  if (cash && handLimitReached(state)) {
    const next = structuredClone(state);
    next.gameOver = true;
    next.result = 'completed';
    const events = [];
    emit(events, 'public', 'game_over', { result: 'completed' });
    return { state: next, events };
  }

  const next = structuredClone(state);
  next.handNo += 1;
  const previousLevel = next.level;
  if (cash) next.level = 0;
  else if (isTimedLevels(next)) advanceTimedLevel(next, options.playMs);
  else next.level = Math.floor((next.handNo - 1) / next.config.levelEvery);
  const [sb, bb] = blindsForLevel(next.level, next.config.blinds0);

  next.button = nextLiveIndex(next.seats, next.button);
  const liveCount = next.seats.filter(isLive).length;
  // Heads-up: button posts SB and acts first preflop. Multiway: SB is left of button.
  const sbIdx = liveCount === 2 ? next.button : nextLiveIndex(next.seats, next.button);
  const bbIdx = nextLiveIndex(next.seats, sbIdx);
  const toActIdx = nextLiveIndex(next.seats, bbIdx);

  // Snapshot live seats before posting: all-in blind posters still receive hole cards.
  const dealOrder = [];
  let walk = sbIdx;
  for (let i = 0; i < liveCount; i += 1) {
    dealOrder.push(walk);
    walk = nextLiveIndex(next.seats, walk);
  }

  const contribs = {};
  const bets = {};
  const holes = {};
  const allIn = [];
  for (const seatIdx of dealOrder) {
    const pid = next.seats[seatIdx].playerId;
    contribs[pid] = 0;
    bets[pid] = 0;
  }

  const posts = [];
  const post = (idx, amount) => {
    const seat = next.seats[idx];
    const posted = Math.min(seat.stack, amount);
    seat.stack -= posted;
    contribs[seat.playerId] = posted;
    bets[seat.playerId] = posted;
    const wentAllIn = seat.stack === 0;
    if (wentAllIn) allIn.push(seat.playerId);
    posts.push({ playerId: seat.playerId, amount: posted, allIn: wentAllIn });
  };
  const startStacks = {};
  for (const seatIdx of dealOrder) {
    const seat = next.seats[seatIdx];
    startStacks[seat.playerId] = seat.stack;
  }

  post(sbIdx, sb);
  post(bbIdx, bb);
  // Blinds first, then the big blind pays the ante from what is left (TDA 2024 RP-11).
  // The ante is dead money: it stays out of contribs and bets, so calls, raises and
  // the uncalled return see only live chips.
  const anteRules = next.config.ante?.format === 'bb';
  const antes = [];
  if (anteRules) {
    const seat = next.seats[bbIdx];
    const paid = Math.min(seat.stack, anteForBlind(bb, next.config.ante));
    if (paid > 0) {
      seat.stack -= paid;
      const wentAllIn = seat.stack === 0;
      if (wentAllIn) allIn.push(seat.playerId);
      antes.push({ playerId: seat.playerId, amount: paid, allIn: wentAllIn });
    }
  }

  const dealBias = checkDealBiasResume(state.config);
  if(options.deck && dealBias !== 'off') throwBadConfig('편향 딜은 명시적 테스트 덱과 함께 사용할 수 없습니다.');
  const deck = options.deck ? [...options.deck] : selectedDeck(dealBias,dealOrder.findIndex(index=>next.seats[index].playerId===HOST_ID),dealOrder.length,options.rng);
  for (let round = 0; round < 2; round += 1) {
    for (const seatIdx of dealOrder) {
      const pid = next.seats[seatIdx].playerId;
      if (!holes[pid]) holes[pid] = [];
      holes[pid].push(deck.shift());
    }
  }

  next.phase = 'in_hand';
  next.hand = {
    street: 'preflop',
    deck,
    board: [],
    holes,
    contribs,
    bets,
    folded: [],
    allIn,
    toActIdx,
    actionIndex: 0,
    currentBet: bb,
    lastRaiseSize: bb,
    lastAggressor: null,
    lastBettingAggressor: null,
    reopenEligible: true,
    acted: [],
    // Rules v2: TDA cumulative short all-in reopening, the lone player left to act
    // only matches what others can still win, and all-in showdowns are tabled.
    rulesVersion: anteRules ? 3 : 2,
    actedAt: {},
    preflopActed: [],
    actions: [],
    decisions: [],
    ...(state.config.dealSelectionContractVersion === 1 ? {dealSelectionContractVersion:1,
      dealSelection:{schemaVersion:1,algorithmVersion:'weighted-holes-v1',mode:dealBias}} : {}),
    ...(state.config.hintContractVersion === 1 ? { hintContractVersion: 1, hintExposures: {} } : {}),
    posts,
    ...(anteRules ? { antes } : {}),
    startStacks,
    vpipped: [],
    pfrd: [],
    raiseCount: {},
    callCount: {},
    postflopRaiseCount: {},
    postflopCallCount: {},
  };

  const events = [];
  emit(events, 'public', 'hand_start', {
    handNo: next.handNo,
    level: next.level,
    blinds: [sb, bb],
    button: next.seats[next.button].playerId,
  });
  if (next.level !== previousLevel) {
    emit(events, 'public', 'level_up', { level: next.level, sb, bb });
  }
  emit(events, 'public', 'blinds_posted', { sb, bb, posts, ...(anteRules ? { antes: antes.map((row) => ({ ...row })) } : {}) });
  for (const seatIdx of dealOrder) {
    const pid = next.seats[seatIdx].playerId;
    emit(events, `actor:${pid}`, 'deal_hole', { playerId: pid, cards: [...holes[pid]] });
  }

  if (legalSnapshot(next).handOver) finishHand(next, events);

  return { state: next, events };
}

function throwIllegal(message) {
  const error = new Error(message);
  error.code = 'ILLEGAL_ACTION';
  throw error;
}

function deadChips(hand) {
  return (hand.antes ?? []).reduce((sum, row) => sum + row.amount, 0);
}

function potTotal(hand) {
  if (!hand) return 0;
  return Object.values(hand.contribs).reduce((sum, chips) => sum + chips, 0) + deadChips(hand);
}

function inPotPids(hand) {
  return Object.keys(hand.holes).filter((pid) => !hand.folded.includes(pid));
}

function canPutChips(state, pid) {
  const hand = state.hand;
  if (!hand?.holes[pid]) return false;
  if (hand.folded.includes(pid)) return false;
  if (hand.allIn.includes(pid)) return false;
  const seat = state.seats.find((s) => s.playerId === pid);
  return Boolean(seat && seat.stack > 0);
}

function actionablePids(state) {
  return inPotPids(state.hand).filter((pid) => canPutChips(state, pid));
}

// The bet a player must match. With rules v2, a player who is the only one left
// able to act never has to put in more than the largest bet another in-pot player
// made (e.g. a big blind all-in for less than the small blind).
function betToMatch(state, pid) {
  const hand = state.hand;
  if (!(hand.rulesVersion >= 2)) return hand.currentBet;
  const actionable = actionablePids(state);
  if (actionable.length !== 1 || actionable[0] !== pid) return hand.currentBet;
  const others = inPotPids(hand).filter(id => id !== pid).map(id => hand.bets[id] ?? 0);
  return others.length ? Math.min(hand.currentBet, Math.max(...others)) : hand.currentBet;
}

function needsAction(state, idx) {
  const seat = state.seats[idx];
  if (!seat) return false;
  const pid = seat.playerId;
  if (!canPutChips(state, pid)) return false;
  const matched = (state.hand.bets[pid] ?? 0) >= betToMatch(state, pid);
  if (actionablePids(state).length === 1) return !matched;
  if (state.hand.acted.includes(pid) && matched) return false;
  return true;
}

function nextNeedingAction(state, fromIdx) {
  const n = state.seats.length;
  for (let step = 1; step <= n; step += 1) {
    const idx = (fromIdx + step) % n;
    if (needsAction(state, idx)) return idx;
  }
  return null;
}

function bettingRoundClosed(state) {
  const inPot = inPotPids(state.hand);
  if (inPot.length <= 1) return true;
  const actionable = actionablePids(state);
  if (actionable.length === 0) return true;
  if (actionable.length === 1) {
    const pid = actionable[0];
    return (state.hand.bets[pid] ?? 0) >= betToMatch(state, pid);
  }
  return actionable.every(
    (pid) => state.hand.acted.includes(pid) && (state.hand.bets[pid] ?? 0) >= state.hand.currentBet,
  );
}

const NEXT_STREET = { preflop: 'flop', flop: 'turn', turn: 'river' };
const STREET_CARDS = { flop: 3, turn: 1, river: 1 };

function bbAmount(state) {
  return blindsForLevel(state.level, state.config.blinds0)[1];
}

function advanceStreet(state) {
  const nextStreet = NEXT_STREET[state.hand.street];
  const n = STREET_CARDS[nextStreet];
  for (let i = 0; i < n; i += 1) state.hand.board.push(state.hand.deck.shift());
  state.hand.street = nextStreet;
  for (const pid of Object.keys(state.hand.bets)) state.hand.bets[pid] = 0;
  state.hand.currentBet = 0;
  state.hand.lastRaiseSize = bbAmount(state);
  state.hand.lastAggressor = null;
  state.hand.reopenEligible = true;
  state.hand.acted = [];
  if (state.hand.actedAt) state.hand.actedAt = {};
  state.hand.toActIdx = nextNeedingAction(state, state.button);
}

function runout(state, events) {
  while (NEXT_STREET[state.hand.street]) {
    advanceStreet(state);
    emit(events, 'public', 'street', {
      street: state.hand.street,
      board: [...state.hand.board],
    });
  }
}

function clockwiseFrom(state, startIdx, inPot) {
  const n = state.seats.length;
  const order = [];
  for (let i = 0; i < n; i += 1) {
    const pid = state.seats[(startIdx + i) % n].playerId;
    if (!inPot || inPot.includes(pid)) order.push(pid);
  }
  return order;
}

function oddChipOrder(state) {
  return clockwiseFrom(state, (state.button + 1) % state.seats.length);
}

function revealOrder(state, inPot, lastAggressor) {
  if (lastAggressor && inPot.includes(lastAggressor)) {
    const startIdx = state.seats.findIndex((seat) => seat.playerId === lastAggressor);
    return clockwiseFrom(state, startIdx, inPot);
  }
  return clockwiseFrom(state, (state.button + 1) % state.seats.length, inPot);
}

function potWinnersOf(pot, scores) {
  let best = null;
  for (const pid of pot.eligible) {
    const score = scores.get(pid);
    if (best == null || compareScore(score, best) > 0) best = score;
  }
  return pot.eligible.filter((pid) => compareScore(scores.get(pid), best) === 0);
}

function buildShowdown(state, hand, inPot, pots, scores, evals, allInShowdown = false) {
  const winnerSet = new Set();
  for (const pot of pots) {
    for (const pid of potWinnersOf(pot, scores)) winnerSet.add(pid);
  }
  const order = revealOrder(state, inPot, hand.lastBettingAggressor);
  const shown = [];
  const reveals = [];
  const mucks = [];
  const allInOnly = [];
  for (const pid of order) {
    const mustShow = winnerSet.has(pid) || pots.some((pot) => {
      if (!pot.eligible.includes(pid)) return false;
      const shownInPot = shown.filter((id) => pot.eligible.includes(id));
      if (shownInPot.length === 0) return true;
      let bestShown = scores.get(shownInPot[0]);
      for (const id of shownInPot.slice(1)) {
        if (compareScore(scores.get(id), bestShown) > 0) bestShown = scores.get(id);
      }
      return compareScore(scores.get(pid), bestShown) > 0;
    });
    const revealSeat = state.seats.find((seat) => seat.playerId === pid);
    const forcedReveal = state.config?.showdownPolicy === 'open' && !isHumanSeat(revealSeat ?? { playerId: pid });
    // reveals and shown stay in lockstep; otherwise a losing user hand leaks
    // when a prior forced AI reveal is not counted as shown.
    if (forcedReveal || mustShow || allInShowdown) {
      reveals.push({
        playerId: pid,
        cards: [...hand.holes[pid]],
        handName: evals[pid].name,
      });
      shown.push(pid);
      if (!forcedReveal && !mustShow) allInOnly.push(pid);
    } else {
      mucks.push(pid);
    }
  }
  return { reveals, mucks, allInOnly };
}

function returnUncalled(state) {
  const contribs = state.hand.contribs;
  let max = -1;
  let second = -1;
  let maxPid = null;
  let maxCount = 0;
  for (const [pid, raw] of Object.entries(contribs)) {
    const value = raw ?? 0;
    if (value > max) {
      second = max;
      max = value;
      maxPid = pid;
      maxCount = 1;
    } else if (value === max) {
      maxCount += 1;
    } else if (value > second) {
      second = value;
    }
  }
  if (maxCount !== 1 || maxPid == null || max <= 0) return {};
  const excess = max - Math.max(0, second);
  if (excess <= 0) return {};
  contribs[maxPid] -= excess;
  state.seats.find((s) => s.playerId === maxPid).stack += excess;
  return { [maxPid]: excess };
}

function updateStats(state, hand, inPot, contested, contestedWinners) {
  for (const pid of Object.keys(hand.holes)) {
    const stats = state.stats[pid] ?? (state.stats[pid] = emptyStats());
    stats.hands += 1;
    if (hand.vpipped.includes(pid)) stats.vpip += 1;
    if (hand.pfrd.includes(pid)) stats.pfr += 1;
    stats.betsRaises += hand.raiseCount[pid] ?? 0;
    stats.calls += hand.callCount[pid] ?? 0;
    if ('vpipHands' in stats && hand.preflopActed) {
      if (hand.preflopActed.includes(pid)) stats.vpipHands += 1;
      stats.postflopBetsRaises += hand.postflopRaiseCount?.[pid] ?? 0;
      stats.postflopCalls += hand.postflopCallCount?.[pid] ?? 0;
    }
    if (contested && inPot.includes(pid)) {
      stats.showdowns += 1;
      if (contestedWinners.has(pid)) stats.showdownWins += 1;
    }
    const start = hand.startStacks[pid] ?? 0;
    const seat = state.seats.find((s) => s.playerId === pid);
    stats.net += seat.stack - start;
  }
}

function finishHand(state, events) {
  const hand = state.hand;
  const inPot = inPotPids(hand);
  const contested = inPot.length >= 2;
  const uncalledReturns = returnUncalled(state);
  if (contested) runout(state, events);

  const pots = addDeadMoney(buildPots(new Map(Object.entries(hand.contribs)), new Set(hand.folded)), deadChips(hand), inPot);
  const evals = {};
  const scores = new Map();
  if (contested) {
    for (const pid of inPot) {
      const result = evaluate7([...hand.holes[pid], ...hand.board]);
      evals[pid] = result;
      scores.set(pid, result.score);
    }
  } else {
    for (const pid of inPot) scores.set(pid, [1]);
  }

  let showdown = null;
  let allInRevealed = [];
  if (contested) {
    // TDA: once a player is all-in and the betting is over, every hand is tabled.
    const allInShowdown = hand.rulesVersion >= 2 && inPot.some(pid => hand.allIn.includes(pid));
    const built = buildShowdown(state, hand, inPot, pots, scores, evals, allInShowdown);
    allInRevealed = built.allInOnly;
    showdown = { reveals: built.reveals, mucks: built.mucks };
    emit(events, 'public', 'showdown', {
      reveals: showdown.reveals,
      mucks: showdown.mucks,
    });
  }

  const order = oddChipOrder(state);
  const contestedWinners = new Set();
  const potRecords = [];
  for (let i = 0; i < pots.length; i += 1) {
    const pot = pots[i];
    const part = awardPots([pot], scores, order);
    const winners = [];
    for (const pid of order) {
      const share = part.get(pid) ?? 0;
      if (share <= 0) continue;
      winners.push({ playerId: pid, share });
      state.seats.find((s) => s.playerId === pid).stack += share;
    }
    if (pot.eligible.length >= 2) {
      for (const winner of winners) contestedWinners.add(winner.playerId);
    }
    emit(events, 'public', 'pot_award', {
      potIndex: i,
      amount: pot.amount,
      winners,
    });
    potRecords.push({
      potIndex: i,
      amount: pot.amount,
      eligible: [...pot.eligible],
      winners,
    });
  }

  updateStats(state, hand, inPot, contested, contestedWinners);

  const endStacks = {};
  for (const seat of state.seats) endStacks[seat.playerId] = seat.stack;

  state.lastHand = {
    handNo: state.handNo,
    level: state.level,
    blinds: blindsForLevel(state.level, state.config.blinds0),
    button: state.seats[state.button].playerId,
    holes: structuredClone(hand.holes),
    board: [...hand.board],
    folded: [...hand.folded],
    allIn: [...hand.allIn],
    actions: structuredClone(hand.actions),
    decisions: structuredClone(hand.decisions ?? []),
    ...dealSelectionFields(hand),
    ...(hand.hintContractVersion === 1 ? { hintContractVersion: 1, hintExposures: structuredClone(hand.hintExposures) } : {}),
    pots: potRecords,
    showdown,
    startStacks: { ...hand.startStacks },
    endStacks,
    posts: structuredClone(hand.posts ?? []),
    uncalledReturns,
    positions: positionsOf(state),
    ...(hand.rulesVersion >= 2 ? { rulesVersion: hand.rulesVersion, allInRevealed, tableSeats: state.seats.map((seat) => seat.playerId) } : {}),
    ...(hand.rulesVersion === 3 ? { antes: structuredClone(hand.antes) } : {}),
  };

  if (isCashTraining(state)) {
    const startStack = state.config.startStack;
    if (!state.sessionNet) state.sessionNet = {};
    for (const seat of state.seats) {
      state.sessionNet[seat.playerId] = (state.sessionNet[seat.playerId] ?? 0)
        + endStacks[seat.playerId] - startStack;
    }
    if (handLimitReached(state)) {
      state.gameOver = true;
      state.result = 'completed';
      emit(events, 'public', 'game_over', { result: 'completed' });
    } else {
      for (const seat of state.seats) {
        seat.stack = startStack;
        seat.out = false;
      }
    }
  } else {
    const bustedPlayerIds = [];
    for (const seat of state.seats) {
      if (!seat.out && seat.stack === 0) {
        seat.out = true;
        bustedPlayerIds.push(seat.playerId);
        emit(events, 'public', 'bust', { playerId: seat.playerId });
      }
    }

    const live = state.seats.filter((seat) => !seat.out && seat.stack > 0);
    if (Array.isArray(state.placements)) recordPlacements(state, hand, bustedPlayerIds, live);
    const liveHumans = live.filter((seat) => isHumanSeat(seat));
    if (liveHumans.length === 0) {
      state.gameOver = true;
      state.result = 'lose';
      state.bustedPlayerIds = bustedPlayerIds;
      emit(events, 'public', 'game_over', { result: 'lose', bustedPlayerIds });
    } else if (live.length <= 1) {
      const survivor = live[0];
      state.gameOver = true;
      state.bustedPlayerIds = bustedPlayerIds;
      if (survivor.playerId === HOST_ID) {
        state.result = 'win';
        emit(events, 'public', 'game_over', { result: 'win', bustedPlayerIds });
      } else {
        state.result = 'completed';
        state.winnerId = survivor.playerId;
        emit(events, 'public', 'game_over', {
          result: 'completed', bustedPlayerIds, winnerId: survivor.playerId,
        });
      }
    }
  }

  state.phase = 'idle';
  state.hand = null;
}

// Placements (issue 406): the rule lives in shared/payouts.js (placeBusts) so the replay
// and the push/fold module rank busts the same way.
function recordPlacements(state, hand, bustedPlayerIds, live) {
  const startOf = (pid) => hand.startStacks[pid] ?? 0;
  const rows = placeBusts({
    busted: bustedPlayerIds.map((playerId) => ({ playerId, startStack: startOf(playerId) })),
    survivors: live.map((seat) => ({ playerId: seat.playerId, startStack: startOf(seat.playerId) })),
  });
  for (const row of rows) {
    state.placements.push({ playerId: row.playerId, place: row.place, placeTo: row.placeTo, handNo: state.handNo, startStack: row.startStack });
  }
}

function afterAction(state, events) {
  if (inPotPids(state.hand).length <= 1) {
    finishHand(state, events);
    return;
  }
  if (!bettingRoundClosed(state)) {
    state.hand.toActIdx = nextNeedingAction(state, state.hand.toActIdx);
    return;
  }
  state.hand.lastBettingAggressor = state.hand.lastAggressor;
  if (actionablePids(state).length <= 1) {
    finishHand(state, events);
    return;
  }
  if (!NEXT_STREET[state.hand.street]) {
    finishHand(state, events);
    return;
  }
  advanceStreet(state);
  emit(events, 'public', 'street', {
    street: state.hand.street,
    board: [...state.hand.board],
  });
}

function decisionIdOf(state) {
  const hand = state.hand;
  if (!hand) return null;
  return `d-${state.handNo}-${hand.street}-${hand.actionIndex}`;
}

// Issue 406: a finished hand shown or replayed as one of a game's is played under its
// rules (shared/hand-replay.js recordOfGameHolds, which the study library and the
// exporter read too).
export function assertRecordOfGame(config, record) {
  if (!recordOfGameHolds(config, record)) {
    throw Object.assign(new Error('STATE_INVALID: a finished hand is not played under the game\'s rules'), { code: 'STATE_INVALID' });
  }
}

// The last finished hand a state shows.
export function assertLastHandRules(state) {
  if (state.lastHand) assertRecordOfGame(state.config, state.lastHand);
}

// Issue 406: the tournament rules a state stores are ones createGame stores. Schema 3 is
// exactly a tournament with an ante, { format: 'bb', bbPercent 10..100 }, or with payouts, a
// normalized structure paying two places or more. The chart exclusion marks of a decision come
// from these settings, so any other state is refused before a hand is dealt and before a
// decision is written; the relay refuses it too.
// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function assertStoredTournamentRules(state) {
  const config = state.config ?? {};
  const hasAnte = Object.hasOwn(config, 'ante');
  const hasPayouts = Object.hasOwn(config, 'payouts');
  let valid = (state.schemaVersion === 3) === (hasAnte || hasPayouts)
    && !((hasAnte || hasPayouts) && config.mode === 'cash-training');
  if (valid && hasAnte) valid = anteConfigured(config.ante) && Object.keys(config.ante).length === 2;
  if (valid && hasPayouts) {
    try {
      const normalized = normalizePayouts(config.payouts, { seats: state.seats.length });
      valid = normalized.shares.length >= 2 && normalized.presetId === config.payouts.presetId;
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw Object.assign(new Error('STATE_INVALID: the stored ante or payouts are not a tournament\'s'), { code: 'STATE_INVALID' });
  }
}

// Issue 406: the live hand's rules, checked before any of its chips are read (every
// view, legal-move list and action goes through legalSnapshot). The rules version is
// the game's: 3 exactly in a game with an ante, else 2 or none (legacy). A v3 hand
// carries the one ante row startHand wrote: the big blind's, the configured share of
// the blind it posted, capped by what it had left — or none when the blind took its
// whole stack. A state that disagrees is refused rather than settled.
export function assertLiveHandRules(state) {
  const hand = state.hand;
  const refuse = (message) => {
    const error = new Error(`STATE_INVALID: ${message}`);
    error.code = 'STATE_INVALID';
    throw error;
  };
  const anteGame = Object.hasOwn(state.config ?? {}, 'ante');
  // A seat is dealt in only with chips, and a new tournament ranks its busts by the stacks
  // its seats started the hand with: an ante hand, or any hand of a new tournament, lists
  // one positive chip count for each seat dealt in and no other.
  if (Array.isArray(state.placements) || hand.rulesVersion === 3) {
    const starts = hand.startStacks && typeof hand.startStacks === 'object' ? hand.startStacks : {};
    const dealtIn = Object.keys(hand.holes ?? {});
    if (Object.keys(starts).length !== dealtIn.length
      || dealtIn.some((playerId) => !Number.isSafeInteger(starts[playerId]) || starts[playerId] <= 0)) {
      refuse('the starting stacks are not the chips of the seats dealt in');
    }
  }
  // An ante hand's record is read seat by seat, out seats included: the seats dealt in are
  // the seats still in the tournament (a seat is marked out only when a hand ends with it
  // bust), and a seat out of it holds no chips, so the record ends it with none.
  // Out is read as the engine reads it (isLive, positionsOf: a truthy flag).
  if (hand.rulesVersion === 3) {
    const stillIn = state.seats.filter((seat) => !seat.out);
    if (stillIn.length !== Object.keys(hand.holes ?? {}).length || stillIn.some((seat) => !Object.hasOwn(hand.holes ?? {}, seat.playerId))
      || state.seats.some((seat) => seat.out && seat.stack !== 0)) {
      refuse('the seats dealt in are not the seats still in the tournament');
    }
  }
  if (hand.rulesVersion !== 3) {
    if ((hand.rulesVersion !== undefined && hand.rulesVersion !== 2) || anteGame || Object.hasOwn(hand, 'antes')) {
      refuse('the hand rules do not match the game');
    }
    return;
  }
  const ante = state.config?.ante;
  if (!anteGame || !anteConfigured(ante) || !Array.isArray(hand.posts) || hand.posts.length !== 2 || !Array.isArray(hand.antes)) {
    refuse('an ante hand needs the ante game, its two blinds and its ante rows');
  }
  // The two blind rows are this hand's blind seats (from the button, among the seats dealt
  // in; heads-up the button posts the small blind), each posting the level's blind or its
  // whole starting stack when that is less. The ante below is then the level's.
  const dealt = state.seats.flatMap((seat, index) => (Object.hasOwn(hand.startStacks ?? {}, seat.playerId) ? [index] : []));
  const at = dealt.indexOf(state.button);
  const small = dealt.length === 2 ? at : (at + 1) % dealt.length;
  const blindIndexes = [dealt[small], dealt[(small + 1) % dealt.length]];
  const levelBlinds = blindsForLevel(state.level, state.config.blinds0);
  if (at < 0 || dealt.length < 2 || [0, 1].some((i) => {
    const post = hand.posts[i];
    const playerId = state.seats[blindIndexes[i]].playerId;
    const start = hand.startStacks[playerId];
    return post?.playerId !== playerId || post.amount !== Math.min(start, levelBlinds[i]) || post.allIn !== (post.amount === start);
  })) {
    refuse('the blinds are not this hand\'s');
  }
  const blind = hand.posts[1];
  const start = hand.startStacks?.[blind?.playerId];
  if (!blind || !Number.isSafeInteger(blind.amount) || !Number.isSafeInteger(start) || blind.amount > start) {
    refuse('the big blind is not recorded');
  }
  const rows = hand.antes;
  if (!anteRowsMatch(rows, blind, start, ante)) refuse('the ante rows are not the big blind\'s ante');
  // Every chip a dealt seat brought is in its stack, its live contribution or its ante.
  if (Object.keys(hand.startStacks).some((playerId) => {
    const seat = state.seats.find((row) => row.playerId === playerId);
    const ante = rows.find((row) => row.playerId === playerId)?.amount ?? 0;
    return seat?.stack + (hand.contribs?.[playerId] ?? 0) + ante !== hand.startStacks[playerId];
  })) {
    refuse('the stacks do not hold the chips the hand started with');
  }
}

function legalSnapshot(state) {
  const hand = state.hand;
  if (hand) {
    assertStoredTournamentRules(state);
    assertLiveHandRules(state);
  }
  const idle = !hand || state.phase !== 'in_hand';
  const toActIdx = idle ? null : hand.toActIdx;
  const toAct = toActIdx != null && needsAction(state, toActIdx)
    ? state.seats[toActIdx].playerId
    : null;
  const handOver = idle || toAct == null;
  const base = {
    stateVersion: state.stateVersion,
    decisionId: idle ? null : decisionIdOf(state),
    handNo: state.handNo,
    street: hand?.street ?? null,
    toAct,
    canCheck: false,
    callAmount: 0,
    canRaise: false,
    minRaiseTo: 0,
    maxRaiseTo: 0,
    potTotal: potTotal(hand),
    handOver,
    gameOver: state.gameOver,
  };
  if (state.result != null) base.result = state.result;
  if (state.bustedPlayerIds) base.bustedPlayerIds = state.bustedPlayerIds;
  if (handOver) return base;

  const seat = state.seats[toActIdx];
  const pid = seat.playerId;
  const myBet = hand.bets[pid] ?? 0;
  const callRaw = Math.max(0, betToMatch(state, pid) - myBet);
  const callAmount = Math.min(callRaw, seat.stack);
  const minRaiseTo = hand.currentBet + hand.lastRaiseSize;
  const maxRaiseTo = myBet + seat.stack;
  // TDA: a player who already acted may raise again only when the raises since
  // their action add up to at least one full raise (several short all-ins can).
  const reopenBlocked = hand.acted.includes(pid) && (hand.actedAt
    ? hand.currentBet - (hand.actedAt[pid] ?? hand.currentBet) < hand.lastRaiseSize
    : !hand.reopenEligible);
  const hasRespondent = actionablePids(state).some((id) => id !== pid);
  const canRaise = !reopenBlocked && hasRespondent && maxRaiseTo > hand.currentBet;
  return {
    ...base,
    canCheck: callRaw === 0,
    callAmount,
    canRaise,
    minRaiseTo,
    maxRaiseTo,
  };
}

export function legalFor(state) {
  return legalSnapshot(state);
}

function putChips(seat, hand, pid, put) {
  seat.stack -= put;
  hand.bets[pid] = (hand.bets[pid] ?? 0) + put;
  hand.contribs[pid] = (hand.contribs[pid] ?? 0) + put;
  if (seat.stack === 0 && !hand.allIn.includes(pid)) hand.allIn.push(pid);
}

function markActed(hand, pid) {
  if (!hand.acted.includes(pid)) hand.acted.push(pid);
  if (hand.actedAt) hand.actedAt[pid] = hand.currentBet;
}

export function applyAction(state, playerId, action, amount, { forced = false, policyMeta = null, meta } = {}) {
  const legal = legalSnapshot(state);
  if (legal.toAct !== playerId) throwIllegal('not your turn');
  if (action !== 'fold' && action !== 'check' && action !== 'call' && action !== 'raise') {
    throwIllegal('unknown action');
  }
  if (action === 'check' && !legal.canCheck) throwIllegal('cannot check');
  if (action === 'call' && (legal.callAmount <= 0 || legal.canCheck)) throwIllegal('cannot call');
  if (action === 'raise') {
    if (!legal.canRaise) throwIllegal('cannot raise');
    if (!Number.isInteger(amount)) throwIllegal('raise-to must be an integer');
    if (legal.minRaiseTo > legal.maxRaiseTo) {
      if (amount !== legal.maxRaiseTo) throwIllegal('only all-in raise is legal');
    } else if (amount < legal.minRaiseTo || amount > legal.maxRaiseTo) {
      throwIllegal('raise-to out of range');
    }
  }

  const next = structuredClone(state);
  const hand = next.hand;
  const street = hand.street;
  const seat = next.seats.find((s) => s.playerId === playerId);
  const myBet = hand.bets[playerId] ?? 0;

  const record = {
    decisionId: legal.decisionId,
    playerId,
    action,
    amount: action === 'raise' ? amount : action === 'call' ? legal.callAmount : 0,
    street,
    potTotal: legal.potTotal,
    callAmount: legal.callAmount,
    minRaiseTo: legal.minRaiseTo,
    maxRaiseTo: legal.maxRaiseTo,
    currentBet: hand.currentBet,
    board: [...hand.board],
    stacks: Object.fromEntries(next.seats.map((s) => [s.playerId, s.stack])),
  };
  if (forced) record.forced = true;
  if (policyMeta && !isHumanSeat(seat)) {
    for (const key of ['policyId', 'policyVersion', 'sampledProbability', 'reasonCode']) {
      if (policyMeta[key] !== undefined) record[key] = policyMeta[key];
    }
  }
  if (meta) {
    if (!isHumanSeat(seat) && meta.reason != null) record.reason = meta.reason;
    if (playerId === HOST_ID && meta.note != null) record.note = meta.note;
  }
  if (playerId === HOST_ID) {
    if (!hand.decisions) hand.decisions = [];
    hand.decisions.push(snapshotDecision(next, playerId, {
      action,
      amount: record.amount,
    }, {
      forced,
      blinds: blindsForLevel(next.level, next.config.blinds0),
      legal,
    }));
  }
  hand.actions.push(record);
  if (street === 'preflop' && hand.preflopActed && !hand.preflopActed.includes(playerId)) hand.preflopActed.push(playerId);

  if (action === 'fold') {
    hand.folded.push(playerId);
    markActed(hand, playerId);
  } else if (action === 'check') {
    markActed(hand, playerId);
  } else if (action === 'call') {
    putChips(seat, hand, playerId, legal.callAmount);
    markActed(hand, playerId);
    hand.callCount[playerId] = (hand.callCount[playerId] ?? 0) + 1;
    if (street !== 'preflop' && hand.postflopCallCount) hand.postflopCallCount[playerId] = (hand.postflopCallCount[playerId] ?? 0) + 1;
    if (street === 'preflop' && !hand.vpipped.includes(playerId)) hand.vpipped.push(playerId);
  } else {
    const put = amount - myBet;
    const raiseBy = amount - hand.currentBet;
    const fullRaise = amount >= hand.currentBet + hand.lastRaiseSize;
    putChips(seat, hand, playerId, put);
    hand.lastAggressor = playerId;
    hand.currentBet = amount;
    if (fullRaise) {
      hand.lastRaiseSize = raiseBy;
      hand.reopenEligible = true;
      hand.acted = [playerId];
      if (hand.actedAt) hand.actedAt = { [playerId]: amount };
    } else {
      hand.reopenEligible = false;
      markActed(hand, playerId);
    }
    hand.raiseCount[playerId] = (hand.raiseCount[playerId] ?? 0) + 1;
    if (street !== 'preflop' && hand.postflopRaiseCount) hand.postflopRaiseCount[playerId] = (hand.postflopRaiseCount[playerId] ?? 0) + 1;
    if (street === 'preflop') {
      if (!hand.vpipped.includes(playerId)) hand.vpipped.push(playerId);
      if (!hand.pfrd.includes(playerId)) hand.pfrd.push(playerId);
    }
  }

  hand.actionIndex += 1;
  const wentAllIn = hand.allIn.includes(playerId);
  const events = [];
  const payload = { playerId, action, street };
  if (action === 'raise') payload.amount = amount;
  if (wentAllIn) payload.allIn = true;
  emit(events, 'public', 'action', payload);
  afterAction(next, events);
  return { state: next, events };
}

export function forceDefault(state, playerId) {
  const legal = legalSnapshot(state);
  if (legal.toAct !== playerId) throwIllegal('not your turn');
  if (legal.canCheck) return applyAction(state, playerId, 'check', undefined, { forced: true });
  return applyAction(state, playerId, 'fold', undefined, { forced: true });
}
