import { evaluate7 } from './evaluator.js';
import { anteForBlind, assertLastHandRules, assertRecordOfGame, blindsForLevel, legalFor } from './hand.js';
import { seatedFromButton, positionsOf } from './positions.js';
import { addDeadMoney, buildPots } from './sidepots.js';
import { SAFE_ACTION_KEYS, rulesOfRecord } from '../shared/hand-replay.js';
import {dealSelectionFields} from '../shared/deal-selection.js';
import { HOST_ID, isHumanSeat, seatLabel } from '../shared/seat-roles.js';
import { shownStackOf } from '../shared/final-stacks.js';

export { SAFE_ACTION_KEYS };

function currentHandData(state) {
  if (state.hand) return state.hand;
  if (state.lastHand) {
    // A completed record's rules come from the same allow-list as every other reader, and
    // are this game's (its ante shown beside the record's).
    const rules = rulesOfRecord(state.lastHand);
    assertLastHandRules(state);
    return {
      street: ['preflop', null, null, 'flop', 'turn', 'river'][state.lastHand.board?.length ?? 0] ?? null,
      board: state.lastHand.board ?? [],
      holes: state.lastHand.holes ?? {},
      bets: {},
      folded: state.lastHand.folded ?? [],
      allIn: state.lastHand.allIn ?? [],
      contribs: new Map(),
      pots: state.lastHand.pots ?? [],
      ...(rules.rulesVersion === 3 ? { antes: rules.antes } : {}),
    };
  }
  return null;
}

function publicPots(hand) {
  if (!hand) return [];
  if (Array.isArray(hand.pots)) {
    return structuredClone(hand.pots).map((pot, potIndex) => ({
      potIndex: pot.potIndex ?? potIndex,
      amount: pot.amount,
      eligible: [...(pot.eligible ?? [])],
      winners: (pot.winners ?? []).map((winner) => ({ ...winner })),
    }));
  }
  const live = Object.keys(hand.holes ?? {}).filter((pid) => !(hand.folded ?? []).includes(pid));
  const dead = (hand.antes ?? []).reduce((sum, row) => sum + row.amount, 0);
  const pots = addDeadMoney(buildPots(
    new Map(Object.entries(hand.contribs ?? {})),
    new Set(hand.folded ?? []),
  ), dead, live);
  return pots.map((pot, potIndex) => ({ potIndex, winners: [], ...pot }));
}

function publicSeat(state, hand, seat) {
  return {
    playerId: seat.playerId,
    name: seat.name,
    // A game ended inside a hand shows the stacks that hand began with (issue 426).
    stack: shownStackOf(state, seat),
    out: Boolean(seat.out),
    bet: hand?.bets?.[seat.playerId] ?? 0,
    folded: Boolean(hand?.folded?.includes(seat.playerId)),
    allIn: Boolean(hand?.allIn?.includes(seat.playerId)),
    isButton: state.seats[state.button]?.playerId === seat.playerId,
    kind: isHumanSeat(seat) ? 'human' : 'ai',
  };
}

function displayName(state, pid) {
  const seat = state.seats.find((entry) => entry.playerId === pid);
  if (seat && isHumanSeat(seat)) return seatLabel(seat);
  return seat?.name ?? pid;
}

export function viewFor(state, playerId) {
  const hand = currentHandData(state);
  const legal = state.hand ? legalFor(state) : null;
  const blinds = state.hand
    ? blindsForLevel(state.level, state.config.blinds0)
    : (state.lastHand?.blinds ? [...state.lastHand.blinds] : blindsForLevel(state.level, state.config.blinds0));
  const view = {
    handNo: state.handNo,
    handInProgress: Boolean(state.hand && state.phase === 'in_hand'),
    level: state.level,
    levelEvery: state.config.levelEvery,
    blinds,
    // The ante that goes with the blinds shown (rules v3 games only).
    ...(state.config.ante ? { ante: anteForBlind(blinds[1], state.config.ante) } : {}),
    street: hand?.street ?? null,
    board: [...(hand?.board ?? [])],
    pots: publicPots(hand),
    seats: state.seats.map((seat) => publicSeat(state, hand, seat)),
    toAct: legal?.toAct ?? null,
    myCards: [...(hand?.holes?.[playerId] ?? [])],
    gameOver: Boolean(state.gameOver),
    viewer: playerId,
  };

  if (state.hand && legal?.toAct === playerId) view.legal = structuredClone(legal);
  if (state.result != null) view.result = state.result;
  if (state.winnerId) view.winnerId = state.winnerId;
  if(playerId===HOST_ID && state.config?.dealSelectionContractVersion===1) view.dealBias=state.config.dealBias;
  if (state.config?.mode) view.mode = state.config.mode;
  if (state.config?.handLimit != null) view.handLimit = state.config.handLimit;
  if (state.sessionNet) view.sessionNet = structuredClone(state.sessionNet);
  return view;
}

export function userView(state) {
  return viewFor(state, 'user');
}

// Deliberately constructed from public fields; never spread a private hand/state.
export function spectatorView(state) {
  const view = viewFor(state, null);
  delete view.legal;
  view.viewerRole = state.gameOver ? 'finished' : 'spectator';
  view.holeCardsByPlayerId = {};
  // Issue 430: hole cards go out only for a game without the key or exactly 'all'. Any other
  // value (a game that chose 'public', or a config this code does not know) carries none, and
  // names itself with the one closed field the client reads for its wording.
  const spectatorCards = state.config?.spectatorCards;
  const showsHoles = spectatorCards === undefined || spectatorCards === 'all';
  if (!showsHoles) view.spectatorCards = 'public';
  const hand = currentHandData(state);
  if (!state.gameOver && showsHoles) {
    for (const seat of state.seats) {
      if (hand?.holes?.[seat.playerId]) view.holeCardsByPlayerId[seat.playerId] = [...hand.holes[seat.playerId]];
    }
  }
  return view;
}

const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버' };
const ACTION_KO = { fold: '폴드', check: '체크', call: '콜', raise: '레이즈' };

function completedHandObservation(state) {
  const record = state.lastHand;
  if (!record || !Number.isInteger(record.handNo)) return null;
  // The previous hand is read through the record allow-list and as one of this game's
  // (issue 406); a record either refuses gives the summary no observation rather than a
  // reading of other rules.
  try {
    rulesOfRecord(record);
    assertRecordOfGame(state.config, record);
  } catch {
    return null;
  }
  const nameOf = (pid) => displayName(state, pid);
  const actions = (record.actions ?? []).slice(-12).map((entry) => {
    const amount = entry.action === 'raise' || entry.action === 'call' ? ` ${entry.amount}` : '';
    return `${STREET_KO[entry.street] ?? entry.street} ${nameOf(entry.playerId)} ${ACTION_KO[entry.action] ?? entry.action}${amount}`;
  });
  // A human hand tabled only by the all-in rule is not handed to opponent models.
  const allInOnly = new Set(record.allInRevealed ?? []);
  const reveals = (record.showdown?.reveals ?? []).filter((entry) => !(allInOnly.has(entry.playerId)
    && isHumanSeat(state.seats.find((seat) => seat.playerId === entry.playerId) ?? { playerId: entry.playerId })))
    .slice(0, state.seats.length).map((entry) => (
    `${nameOf(entry.playerId)} ${Array.isArray(entry.cards) ? entry.cards.join(' ') : ''}`.trim()
  ));
  const publicStats = state.seats.slice(0, state.seats.length).map((seat) => {
    const raw = state.stats?.[seat.playerId] ?? {};
    const sample = raw.hands ?? 0;
    const rate = preflopRates(raw);
    const vpip = rate.vpip;
    const pfr = rate.pfr;
    const af = aggressionFactor(raw);
    return `${displayName(state, seat.playerId)}(표본 ${sample}, VPIP ${vpip.toFixed(2)}, PFR ${pfr.toFixed(2)}, AF ${af.toFixed(2)})`;
  });
  return [
    `최근 완료 핸드 공개 관측: 핸드 ${record.handNo}; 액션 ${actions.length ? actions.join(' → ') : '없음'}; 공개 쇼다운 ${reveals.length ? reveals.join(' / ') : '없음'}`,
    `누적 공개 관측 통계: ${publicStats.join(' / ')}`,
  ];
}

function decisionAid(state, playerId, legal, view, evaluate) {
  try {
    const hand = state.hand;
    const me = state.seats.find(seat => seat.playerId === playerId);
    const opponents = state.seats.filter(seat => seat.playerId !== playerId && !seat.out && !hand.folded.includes(seat.playerId));
    const bb = view.blinds[1];
    const remainingEffectiveStack = Math.min(me.stack, Math.max(0, ...opponents.map(seat => seat.stack)));
    const partialCall = hand.currentBet - (hand.bets[playerId] ?? 0) > me.stack;
    const call = legal.callAmount;
    // Rules v3 (issue 406): a call past an all-in opponent's chips puts them in a side
    // pot the opponent cannot win, so no single price fits, as in the host's aid. A v2
    // hand keeps its line unchanged.
    const splitPot = hand.rulesVersion === 3 && opponents.some((seat) => hand.allIn.includes(seat.playerId)
      && (hand.contribs[seat.playerId] ?? 0) < (hand.contribs[playerId] ?? 0) + call);
    const parts = [partialCall ? '부분 올인 콜(필요 승률 생략)' : call === 0 ? '콜 비용 없음'
      : splitPot ? '팟이 나뉨(필요 승률 생략)'
      : `필요 승률 ${Math.round(100 * call / (legal.potTotal + call))}% (콜 ${call} / 최종 팟 ${legal.potTotal + call})`,
    `내 스택 ${(me.stack / bb).toFixed(1)}BB`, `유효 잔여 스택 ${(remainingEffectiveStack / bb).toFixed(1)}BB`];
    if (legal.potTotal > 0) parts.push(`SPR ${(remainingEffectiveStack / legal.potTotal).toFixed(1)}`);
    parts.push(`남은 상대 ${opponents.length}명(올인 ${opponents.filter(seat => hand.allIn.includes(seat.playerId)).length}명)`);
    const cards = [...view.myCards, ...view.board];
    if (cards.length >= 5) parts.push(`현재 메이드: ${evaluate(cards).name}`);
    return `판단 보조: ${parts.join(' | ')}`;
  } catch { return null; } // Optional advice must never prevent the policy/LLM turn.
}

export function turnSummary(state, playerId, { evaluate = evaluate7 } = {}) {
  const legal = legalFor(state);
  if (legal.handOver || legal.toAct !== playerId) return null;

  const view = viewFor(state, playerId);
  const pos = positionsOf(state);
  const hand = state.hand;
  const me = state.seats.find((seat) => seat.playerId === playerId);
  const nameOf = (pid) => displayName(state, pid);
  const [sb, bb] = view.blinds;
  // A rules v3 hand names the ante actually paid (a short big blind may pay less).
  const antePaid = hand?.rulesVersion === 3 ? (hand.antes ?? []).reduce((sum, row) => sum + row.amount, 0) : null;

  // Unequal blinds split the pot too; the breakdown only informs a decision once someone is all-in.
  const sidePots = hand?.allIn?.length && view.pots.length > 1;
  const pots = sidePots
    ? `${legal.potTotal} (${view.pots.map((pot) => `팟${pot.potIndex} ${pot.amount}`).join(', ')})`
    : String(legal.potTotal);

  const survivors = seatedFromButton(state).map((seat) => {
    const status = hand?.folded?.includes(seat.playerId) ? '폴드'
      : hand?.allIn?.includes(seat.playerId) ? '올인' : '참여';
    const bet = hand?.bets?.[seat.playerId] ?? 0;
    return `${nameOf(seat.playerId)}(${pos[seat.playerId]}, 스택 ${seat.stack}, 이번 스트리트 ${bet}, ${status})`;
  });

  const actions = (hand?.actions ?? []).map((entry) => {
    const amount = entry.action === 'raise' || entry.action === 'call' ? ` ${entry.amount}` : '';
    return `${STREET_KO[entry.street] ?? entry.street} ${nameOf(entry.playerId)} ${ACTION_KO[entry.action] ?? entry.action}${amount}`;
  });

  const choices = ['fold'];
  if (legal.canCheck) choices.push('check');
  else choices.push(`call ${legal.callAmount}`);
  if (legal.canRaise) {
    // Short stack: the raise clears the current bet but not the minimum, so all-in
    // is the only legal amount. Printing "150~120" would read as no legal raise.
    choices.push(legal.minRaiseTo > legal.maxRaiseTo
      ? `raise ${legal.maxRaiseTo} (올인, 유일한 합법 레이즈)`
      : `raise ${legal.minRaiseTo}~${legal.maxRaiseTo}${(hand?.currentBet ?? 0) === 0 ? " (이 스트리트 첫 베팅도 raise)" : ""}`);
  }

  const lines = [
    `[핸드 ${view.handNo} / ${STREET_KO[view.street] ?? view.street}] 당신: ${nameOf(playerId)} (${pos[playerId]}, 스택 ${me.stack}) | decisionId: ${legal.decisionId}`,
    `홀카드: ${view.myCards.join(' ')} | 보드: ${view.board.length ? view.board.join(' ') : '없음'}`,
    `팟: ${pots} | 블라인드 ${sb}/${bb}${antePaid === null ? '' : ` 앤티 ${antePaid}`} | 내 이번 스트리트 베팅: ${hand?.bets?.[playerId] ?? 0}`,
    `생존자: ${survivors.join(' / ')}`,
    `이번 핸드 공개 액션: ${actions.length ? actions.join(' → ') : '없음'}`,
    ...[decisionAid(state, playerId, legal, view, evaluate)].filter(Boolean),
    `가능한 액션: ${choices.join(' / ')}`,
    `legal 수치: canCheck=${legal.canCheck} callAmount=${legal.callAmount} canRaise=${legal.canRaise} minRaiseTo=${legal.minRaiseTo} maxRaiseTo=${legal.maxRaiseTo} currentBet=${hand.currentBet ?? 0}`,
  ];
  if (legal.canRaise && legal.minRaiseTo > legal.maxRaiseTo) {
    lines.push(`minRaiseTo>maxRaiseTo 이므로 합법 레이즈는 ${legal.maxRaiseTo}(올인)뿐이다.`);
  }
  const observation = completedHandObservation(state);
  if (observation) lines.push(...observation);
  lines.push(`JSON 한 줄로 응답: {"decisionId":"${legal.decisionId}","reason":"한 줄 사유(선택)","action":"fold|check|call|raise","amount":숫자?}`);
  return lines.join('\n');
}

function safeAction(action) {
  const result = {};
  for (const key of SAFE_ACTION_KEYS) {
    if (key in action) result[key] = structuredClone(action[key]);
  }
  return result;
}

export function redactRecord(record, viewerId = 'user') {
  if (!record) return null;
  const result = {};
  for (const key of [
    'handNo', 'level', 'blinds', 'button', 'board', 'folded', 'allIn',
    'startStacks', 'endStacks', 'posts', 'uncalledReturns',
  ]) {
    if (key in record) result[key] = structuredClone(record[key]);
  }
  result.holes = {};
  if (record.holes?.[viewerId]) result.holes[viewerId] = [...record.holes[viewerId]];
  result.actions = (record.actions ?? []).map(safeAction);
  result.pots = (record.pots ?? []).map((pot) => ({
    potIndex: pot.potIndex,
    amount: pot.amount,
    eligible: [...(pot.eligible ?? [])],
    winners: (pot.winners ?? []).map((winner) => ({ ...winner })),
  }));
  if (record.showdown) {
    result.showdown = {
      reveals: (record.showdown.reveals ?? []).map((reveal) => ({
        playerId: reveal.playerId,
        cards: [...reveal.cards],
        ...(reveal.handName == null ? {} : { handName: reveal.handName }),
      })),
      mucks: [...(record.showdown.mucks ?? [])],
    };
  } else {
    result.showdown = null;
  }
  if (record.hintContractVersion === 1) result.hintContractVersion = 1;
  const rules = rulesOfRecord(record);
  if (rules.rulesVersion === 3) {
    result.rulesVersion = 3;
    result.antes = rules.antes;
    // The seats' position labels are public, and every reader binds an ante hand's blind
    // rows to them (shared/hand-replay.js).
    result.positions = { ...record.positions };
  }
  Object.assign(result,dealSelectionFields(record));
  if (Array.isArray(record.decisions)) {
    result.decisions = record.decisions
      .filter((snap) => snap.actorId === viewerId)
      .map((snap) => {
        const copy = structuredClone(snap);
        copy.priorActions = (copy.priorActions ?? []).map(safeAction);
        return copy;
      });
  }
  return result;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

// VPIP/PFR over hands with a preflop decision (walks and blind-only all-ins
// excluded) when the stats track them; older stats objects fall back to hands.
export function preflopRates(raw) {
  const sample = 'vpipHands' in raw ? raw.vpipHands : raw.hands ?? 0;
  return { vpip: ratio(raw.vpip ?? 0, sample), pfr: ratio(raw.pfr ?? 0, sample), sample };
}

// Postflop bets and raises per postflop call when tracked; otherwise all streets.
export function aggressionFactor(raw) {
  const postflop = 'postflopCalls' in raw;
  const calls = postflop ? raw.postflopCalls : raw.calls ?? 0;
  const raises = postflop ? raw.postflopBetsRaises : raw.betsRaises ?? 0;
  return calls > 0 ? raises / calls : raises;
}

export function statsReport(state) {
  const perPlayer = {};
  for (const seat of state.seats) {
    const raw = state.stats?.[seat.playerId] ?? {};
    const sample = raw.hands ?? 0;
    const rates = preflopRates(raw);
    perPlayer[seat.playerId] = {
      vpip: rates.vpip,
      pfr: rates.pfr,
      af: aggressionFactor(raw),
      showdownWin: ratio(raw.showdownWins ?? 0, raw.showdowns ?? 0),
      net: raw.net ?? 0,
      sample,
      ...('vpipHands' in raw ? { decisionSample: raw.vpipHands } : {}),
    };
  }
  return { perPlayer };
}
