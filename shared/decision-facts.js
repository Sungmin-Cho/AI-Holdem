// Deterministic decision facts from a public decision snapshot (engine
// decision.js shape): prices, stack depth, made hand, draws and Monte Carlo
// equity. Pure and browser-safe; every number here is arithmetic or a seeded
// simulation, never a strategy verdict.
import { describeMadeHand, drawsOf, equityVs, seedFrom } from './poker-eval.js';

const round = (value, digits = 1) => {
  const k = 10 ** digits;
  return Math.round(value * k) / k;
};

function seatOf(snapshot, playerId) {
  return (snapshot.publicSeats ?? []).find((seat) => seat.playerId === playerId) ?? null;
}

/** The big-blind ante (issue 406) of a rules v3 hand: dead money in the first pot,
 * which every player still in the hand can win. It counts once, outside the capped
 * contributions. 0 for a hand without an ante or a value that is not a chip count. */
export function deadAnteChips(snapshot) {
  return Number.isSafeInteger(snapshot?.anteChips) && snapshot.anteChips > 0 ? snapshot.anteChips : 0;
}

// Pot structure if hero calls: every contribution is capped at hero's total, so
// the unmatched part of a larger bet is excluded. When an opponent still in the
// hand is all-in for less than hero's total, hero contests several pots (main
// and side) whose odds differ, so no single required equity is stated.
function potStructure(snapshot, heroTotal) {
  const seats = snapshot.publicSeats ?? [];
  const contribution = (seat) => (seat.playerId === snapshot.actorId ? heroTotal : seat.contribution);
  const dead = deadAnteChips(snapshot);
  const winnable = seats.reduce((sum, seat) => sum + Math.min(contribution(seat), heroTotal), 0) + dead;
  const live = seats.filter((seat) => !seat.folded && !seat.out && seat.playerId !== snapshot.actorId);
  const heroLevels = new Set(live.map((seat) => Math.min(seat.contribution, heroTotal)).filter((c) => c > 0 && c < heroTotal));
  const multiPot = live.some((seat) => seat.allIn && seat.contribution < heroTotal) && heroLevels.size > 0;
  // Pots above hero's cap need two or more players reaching them; one player's
  // excess alone is returned to that player.
  const above = [...new Set(live.map((seat) => seat.contribution).filter((c) => c > heroTotal))].sort((a, b) => a - b);
  let otherSidePots = 0;
  for (const level of above) if (live.filter((seat) => seat.contribution >= level).length >= 2) otherSidePots += 1;
  return { winnable, multiPot, otherSidePots };
}

/** The pot hero contests by calling: every contribution capped at hero's total
 * after the call (the unmatched part of a larger bet is returned). Null without
 * a hero seat. With side pots it is the sum of every pot hero can win. */
export function winnablePotAfterCall(snapshot) {
  const hero = seatOf(snapshot, snapshot.actorId);
  if (!hero) return null;
  return potStructure(snapshot, hero.contribution + (snapshot.toCall ?? 0)).winnable;
}

export function chipFacts(snapshot) {
  const bb = snapshot.blinds?.[1];
  const hero = seatOf(snapshot, snapshot.actorId);
  if (!hero || !(bb > 0)) return null;
  const toCall = snapshot.toCall ?? 0;
  const owed = Math.max(0, (snapshot.currentBet ?? 0) - (snapshot.actorBet ?? 0));
  const partialCall = toCall > 0 && toCall < owed;
  const pots = potStructure(snapshot, hero.contribution + toCall);
  const potAfterCall = toCall > 0 ? pots.winnable : snapshot.potBefore;
  const opponents = (snapshot.publicSeats ?? []).filter((seat) => seat.playerId !== snapshot.actorId && !seat.folded && !seat.out);
  // Remaining stack that can still be bet against hero after this decision.
  const effectiveBehind = Math.min(hero.stack, Math.max(0, ...opponents.map((seat) => seat.stack)));
  const pot = snapshot.potBefore;
  const single = toCall > 0 && !pots.multiPot;
  const facts = {
    bb,
    potBb: round(pot / bb),
    toCallBb: round(toCall / bb),
    requiredEquity: single ? round((100 * toCall) / potAfterCall) : toCall > 0 ? null : 0,
    potOdds: single ? `${round((potAfterCall - toCall) / toCall)}:1` : null,
    partialCall,
    multiPot: toCall > 0 && pots.multiPot,
    otherSidePots: pots.otherSidePots,
    effectiveBb: round(effectiveBehind / bb),
    spr: pot > 0 ? round(effectiveBehind / pot) : null,
    opponents: opponents.length,
  };
  const chosen = snapshot.chosenAction;
  if (chosen && (chosen.action === 'raise' || chosen.action === 'bet') && pot > 0) {
    const put = chosen.amount - (snapshot.actorBet ?? 0);
    facts.chosenPutBb = round(put / bb);
    facts.chosenPctOfPot = round((100 * put) / pot, 0);
    facts.chosenAllIn = chosen.amount >= (snapshot.maxRaiseTo ?? Infinity);
  }
  return facts;
}

export function handFacts(snapshot) {
  const board = snapshot.board ?? [];
  if (!Array.isArray(snapshot.holeCards) || snapshot.holeCards.length !== 2) return null;
  const made = describeMadeHand(snapshot.holeCards, board);
  const draws = drawsOf(snapshot.holeCards, board);
  return {
    made: board.length >= 3 ? made.label : null,
    madeCategory: made.category,
    madeDetail: made.detail,
    flushDraw: draws.flushDraw,
    straightDraw: draws.straightDraw,
    outs: draws.outs,
  };
}

// Equity against `opponents` hands. `ranges` (one per opponent, null = any two
// cards) lets a caller supply estimated ranges; the default is random hands.
export function equityFacts(snapshot, { ranges = null, samples = 1500, minDealt = 1 } = {}) {
  const chips = chipFacts(snapshot);
  if (!chips || chips.opponents < 1) return null;
  const count = Math.min(chips.opponents, 8);
  const opponentRanges = ranges ?? Array(count).fill(null);
  const equity = equityVs({ holeCards: snapshot.holeCards, boardCards: snapshot.board ?? [],
    ranges: opponentRanges, samples, minDealt, seed: seedFrom(`${snapshot.decisionId}:${count}:${ranges ? 'ranges' : 'random'}`) });
  return round(100 * equity);
}

// ---- closed decisions -----------------------------------------------------
// Required equity against showdown equity describes a call or a fold only when
// no betting can follow the call: hero closes the action (every opponent with
// chips has matched the bet) and either it is the river, or at most one player
// still has chips once hero has called (the rest of the board is then dealt
// without betting, to the same contestants). Two opponents with chips can still
// bet each other out of hero's pot, so an all-in call against them is not
// closed. Several pots with different prices have no single required equity.
// The comparison is in chips: it says nothing about tournament survival or
// about whether a raise would have been better.

/** Reporting threshold in percentage points. The range is an uncalibrated
 * estimate and this is not a bound on its error: a smaller gap is simply
 * reported as near the price. */
export const PRICE_MARGIN = 10;

export function closureOf(snapshot) {
  const hero = seatOf(snapshot, snapshot?.actorId);
  const bb = snapshot?.blinds?.[1];
  const toCall = snapshot?.toCall ?? 0;
  if (!hero || !(bb > 0) || !(toCall > 0)) return null;
  const live = (snapshot.publicSeats ?? []).filter((seat) => seat.playerId !== snapshot.actorId && !seat.folded && !seat.out);
  if (!live.length) return null;
  if (potStructure(snapshot, hero.contribution + toCall).multiPot) return null;
  const currentBet = snapshot.currentBet ?? 0;
  const withChips = live.filter((seat) => !seat.allIn);
  if (!withChips.every((seat) => Number.isSafeInteger(seat.bet) && seat.bet === currentBet)) return null;
  // Who can still bet once hero has called. With one player or none the rest of
  // the board is dealt without betting. That also covers the blinds: a big blind
  // keeps its option only while someone else has chips to be raised.
  const heroAllIn = toCall >= hero.stack;
  if (withChips.length + (heroAllIn ? 0 : 1) <= 1) return { kind: withChips.length ? 'hero-all-in' : 'opponents-all-in' };
  // Otherwise only the last call of the hand is closed. (Before the flop two
  // players with chips always leave betting to come: the blind's option, the flop.)
  return snapshot.street === 'river' ? { kind: 'river' } : null;
}

/** Comparison of a closed call or fold with the estimated-range equity, or
 * null: an open decision, no single price, a raise, or no range equity.
 * Equities are percentages. It is an observation conditional on the range
 * estimate, never a statement of the correct play. */
export function priceVerdict({ chips, closure, action, equityRange = null } = {}) {
  const required = chips?.requiredEquity;
  if (!closure || !Number.isFinite(required) || !(required > 0) || (action !== 'call' && action !== 'fold')
    || !Number.isFinite(equityRange)) return null;
  const low = equityRange <= required - PRICE_MARGIN;
  const high = equityRange >= required + PRICE_MARGIN;
  const verdict = action === 'call' ? (low ? 'call-below-price' : high ? 'call-above-price' : 'near-price')
    : (high ? 'fold-above-price' : low ? 'fold-below-price' : 'near-price');
  return { closure: closure.kind, basis: 'range', required, equity: equityRange, verdict };
}

/** Facing a bet with nothing but a draw: the chance that one of the present outs
 * falls. It is not the chance to win (other cards can win, a completed draw can
 * lose) nor every way to improve. One card, or both when the call is followed by
 * no more betting on the flop. */
export function drawOdds(snapshot) {
  const chips = chipFacts(snapshot);
  const street = snapshot?.street;
  if (!chips || !Number.isFinite(chips.requiredEquity) || !(chips.requiredEquity > 0) || (street !== 'flop' && street !== 'turn')) return null;
  const hand = handFacts(snapshot);
  if (!hand || hand.madeCategory !== 0 || !(hand.outs > 0)) return null;
  // Cards hero cannot see at the decision: 47 on the flop, 46 on the turn.
  const unseen = 52 - 2 - snapshot.board.length;
  const both = street === 'flop' && closureOf(snapshot) !== null;
  const miss = both ? ((unseen - hand.outs) * (unseen - hand.outs - 1)) / (unseen * (unseen - 1)) : (unseen - hand.outs) / unseen;
  return { outs: hand.outs, cards: both ? 2 : 1, hit: round(100 * (1 - miss)), required: chips.requiredEquity };
}

const VERDICT_KO = Object.freeze({
  'call-below-price': '필요 승률에 못 미친 콜',
  'call-above-price': '필요 승률을 넘긴 콜',
  'fold-above-price': '필요 승률을 넘겼던 폴드',
  'fold-below-price': '필요 승률에 못 미친 폴드',
  'near-price': '필요 승률과 비슷함',
});

/** "가격 비교: …" for a verdict, in wording the coaching filter accepts. */
export function priceVerdictKo(verdict) {
  if (!verdict) return null;
  return `가격 비교(칩 기준 · 추정 레인지는 보정되지 않은 참고값): 필요 승률 ${verdict.required}% · 추정 승률 ${verdict.equity}% — ${VERDICT_KO[verdict.verdict]}`;
}

/** "드로 아웃이 나올 확률 …" for a draw facing a price. With two cards to come it
 * is the chance that at least one of the present outs falls, not every way the
 * hand can improve by the river. */
export function drawOddsKo(odds) {
  if (!odds) return null;
  return `드로 아웃이 나올 확률(승률과 다름): ${odds.cards === 2 ? '남은 두 장 중 한 장 이상' : '다음 카드'} ${odds.hit}% · 필요 승률 ${odds.required}%`;
}

// Why a range equity was left out, in Korean (reasons come from the coaching estimator).
const RANGE_OMIT_KO = Object.freeze({
  'no-acted-opponent': '이번 스트리트에 행동한 상대가 없음',
  'range-evidence-missing': '남아 있는 상대 중 레인지 근거가 없거나 불완전한 상대가 있음',
  'no-estimate': '레인지 추정 불가',
  'equity-failed': '호환되는 콤보가 없어 계산 불가',
});

// Label for the coaching range estimate: what it is, who it covers, what it omits.
// `meta` is { acted, excluded, reason } (counts and a machine reason, no cards).
export function rangeLabelKo(meta, equityRange) {
  if (!meta) return null;
  const scope = `공개 행동 기반 휴리스틱·미보정, 행동한 ${meta.acted ?? 0}명 대상${meta.excluded ? `, 아직 행동 전 ${meta.excluded}명 제외` : ''}`;
  if (equityRange !== null && equityRange !== undefined) return `(${scope})`;
  return `레인지 에퀴티 생략(${RANGE_OMIT_KO[meta.reason] ?? '근거 부족'}${meta.excluded ? `, 아직 행동 전 ${meta.excluded}명 제외` : ''})`;
}

// Always shown beside a simulated equity: it is a showdown simulation, not an
// action EV, and a price comparison cannot settle what future betting does.
export const EQUITY_CAVEAT_KO = '에퀴티는 추가 베팅 없이 끝까지 패를 비교한다는 가정의 시뮬레이션이며 행동 EV가 아님(이후 베팅·멀티웨이·리오픈된 콜은 가격 비교만으로 판정 불가)';

// Korean one-line summary used by coach/review prompts and the machine review.
// `rangeMeta` (optional) labels the range equity: see rangeLabelKo.
export function factsLineKo(snapshot, { equityRandom = null, equityRange = null, rangeMeta = null } = {}) {
  const chips = chipFacts(snapshot);
  if (!chips) return null;
  const hand = handFacts(snapshot);
  const parts = [`팟 ${chips.potBb}BB`];
  if (chips.toCallBb > 0) {
    parts.push(`콜 ${chips.toCallBb}BB`);
    if (chips.multiPot) parts.push('메인·사이드팟이 나뉘어 단일 필요 승률 없음(팟별 판단)');
    else parts.push(`팟 오즈 ${chips.potOdds}`, `필요 승률 ${chips.requiredEquity}%`);
    if (chips.partialCall) parts.push('부분 올인 콜(이길 수 있는 팟 기준)');
    if (chips.otherSidePots) parts.push(`이길 수 없는 사이드팟 ${chips.otherSidePots}개 별도`);
  }
  parts.push(`유효 스택 ${chips.effectiveBb}BB`);
  if (chips.spr !== null) parts.push(`SPR ${chips.spr}`);
  if (hand?.made) parts.push(`메이드 ${hand.made}`);
  if (hand?.outs) parts.push(`드로 아웃 ${hand.outs}장`);
  if (equityRandom !== null) parts.push(`무작위 ${chips.opponents}명 대비 에퀴티 ${equityRandom}%${chips.multiPot ? '(전원 상대, 참고)' : ''}`);
  if (equityRange !== null) parts.push(`추정 레인지 대비 에퀴티 ${equityRange}%${rangeMeta ? ` ${rangeLabelKo(rangeMeta, equityRange)}` : ''}`);
  else if (rangeMeta) parts.push(rangeLabelKo(rangeMeta, null));
  if (chips.chosenPctOfPot !== undefined) parts.push(`선택 크기 ${chips.chosenPutBb}BB(팟의 ${chips.chosenPctOfPot}%)${chips.chosenAllIn ? ' 올인' : ''}`);
  const closure = closureOf(snapshot);
  if (closure) {
    parts.push('닫힌 결정(콜하면 이후 베팅 없음)');
    const verdict = priceVerdictKo(priceVerdict({ chips, closure, action: snapshot.chosenAction?.action, equityRange }));
    if (verdict) parts.push(verdict);
  }
  const odds = drawOddsKo(drawOdds(snapshot));
  if (odds) parts.push(odds);
  if (equityRandom !== null || equityRange !== null) parts.push(EQUITY_CAVEAT_KO);
  return parts.join(', ');
}
