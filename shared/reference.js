export const LEGACY_REFERENCE_SOURCE = Object.freeze({
  id: 'local-preflop-baseline',
  version: '1.0.0',
  contentSha256: '7df129ed8503a3df45058a13a52e05b1f8db8d8dd029dd65c31d98c94a9e9eaf',
});
export const V2_REFERENCE_SOURCE = Object.freeze({
  id: 'local-preflop-baseline', version: '2.0.0',
  contentSha256: '1147b530a398c0b424379689d966d9be1fb60b665600b2600993689212fe02f7',
});
// Reference v3 (schema 3): learning-calibration charts and push/fold. Registered
// for reading and evaluation; new sessions switch to it with CANONICAL below.
export const V3_REFERENCE_SOURCE = Object.freeze({
  id: 'local-preflop-baseline', version: '3.0.0',
  contentSha256: '0c04d64b5ea4db3ec9f73a394d85ef80bd0ba00a4309930610be35d6d6f0e2a7',
});
export const KNOWN_REFERENCE_SOURCES = Object.freeze([LEGACY_REFERENCE_SOURCE, V2_REFERENCE_SOURCE, V3_REFERENCE_SOURCE]);
// New sessions use v2; legacy sessions and policy retain their explicit v1 pin.
// New sessions use reference v3; recorded sessions keep the source they bound.
export const CANONICAL_REFERENCE_SOURCE = V3_REFERENCE_SOURCE;
export function sameReferenceSource(a, b) {
  return Boolean(a && b && ['id','version','contentSha256'].every(k=>a[k]===b[k]));
}


const HEX64_RE = /^[0-9a-f]{64}$/;
const ACTIONS = new Set(['fold', 'check', 'call', 'bet', 'raise']);
const ALLOWED_GRADES = new Set(['preferred', 'mixed', 'low-frequency']);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function referenceQuality(source) {
  if (!plainObject(source)) return { quality: 'unverified', reason: 'SOURCE_MISSING' };
  if (source.id === 'fake-solver') return { quality: 'synthetic', reason: 'SYNTHETIC_SOURCE' };
  if (KNOWN_REFERENCE_SOURCES.some(known => sameReferenceSource(source, known))) {
    return { quality: 'heuristic-reference', reason: null };
  }
  return { quality: 'unverified', reason: 'SOURCE_IDENTITY_UNVERIFIED' };
}

export function isAllowedGrade(grade) {
  return ALLOWED_GRADES.has(grade);
}

export function actionKey(action) {
  if (!plainObject(action) || !ACTIONS.has(action.action)) {
    throw coded('MIX_OBSERVATION_INVALID', 'action is not in the supported vocabulary');
  }
  if (action.sizeBb !== undefined
    && (typeof action.sizeBb !== 'number' || !Number.isFinite(action.sizeBb) || action.sizeBb < 0)) {
    throw coded('MIX_OBSERVATION_INVALID', 'action sizeBb is invalid');
  }
  return action.sizeBb === undefined ? action.action : `${action.action}@${action.sizeBb}`;
}

// The same chip-rounding tolerance applies to spot eligibility and every
// reference comparison. This only projects a match; it never edits raw choices.
export const REFERENCE_SIZE_TOLERANCE_BB = 0.05;
export function referenceSizeMatches(left, right) {
  return typeof left === 'number' && Number.isFinite(left) && left >= 0
    && typeof right === 'number' && Number.isFinite(right) && right >= 0
    && Math.abs(left - right) <= REFERENCE_SIZE_TOLERANCE_BB
      + Number.EPSILON * Math.max(1, Math.abs(left), Math.abs(right));
}

export function matchReferenceAction(actions, chosen) {
  if (!Array.isArray(actions) || !plainObject(chosen) || !ACTIONS.has(chosen.action)) return null;
  const matches = actions.filter((row) => {
    if (!plainObject(row) || row.action !== chosen.action) return false;
    if (['raise', 'bet'].includes(chosen.action)) return referenceSizeMatches(row.sizeBb, chosen.sizeBb);
    return row.sizeBb === undefined && chosen.sizeBb === undefined;
  });
  // Never choose the first of overlapping reference sizes, including an exact
  // match that also lies in another row's tolerance interval.
  return matches.length === 1 ? matches[0] : null;
}

/** Reference schema of a source: 1, 2 or 3 for the bundled baselines, else null. */
export function referenceSchemaOf(source) {
  if (source?.id !== 'local-preflop-baseline') return null;
  return { '1.0.0': 1, '2.0.0': 2, '3.0.0': 3 }[source.version] ?? null;
}
/** Sources whose evaluations carry a closed coverage projection (v2 and v3). */
export function isCoverageReferenceSource(source) {
  const schema = referenceSchemaOf(source);
  return schema === 2 || schema === 3;
}
/** v3 compares action classes: the one reference row of the chosen action. The
 * chosen size was already judged by the coverage's choice band. */
export function matchReferenceActionV3(actions, chosen) {
  if (!Array.isArray(actions) || !plainObject(chosen) || !ACTIONS.has(chosen.action)) return null;
  const rows = actions.filter((row) => plainObject(row) && row.action === chosen.action);
  return rows.length === 1 ? rows[0] : null;
}
/** The comparison contract of the source: v3 by action class, v1/v2 unchanged. */
export function matchReferenceActionFor(source, actions, chosen) {
  return referenceSchemaOf(source) === 3 ? matchReferenceActionV3(actions, chosen) : matchReferenceAction(actions, chosen);
}

function normalizeReferenceAction(action) {
  const key = actionKey(action);
  if (typeof action.frequency !== 'number'
    || !Number.isFinite(action.frequency)
    || action.frequency < 0
    || action.frequency > 1) {
    throw coded('MIX_OBSERVATION_INVALID', 'reference frequency is invalid');
  }
  if (Object.hasOwn(action, 'evBb')
    && action.evBb !== null
    && (typeof action.evBb !== 'number' || !Number.isFinite(action.evBb))) {
    throw coded('MIX_OBSERVATION_INVALID', 'reference evBb is invalid');
  }
  return {
    action: action.action,
    ...(action.sizeBb !== undefined ? { sizeBb: action.sizeBb } : {}),
    frequency: action.frequency,
    ...(Object.hasOwn(action, 'evBb') ? { evBb: action.evBb ?? null } : {}),
    key,
  };
}

export function validateMixObservation(value) {
  if (!plainObject(value)
    || typeof value.spotKey !== 'string' || value.spotKey.length === 0
    || typeof value.handClass !== 'string' || value.handClass.length === 0
    || !Array.isArray(value.referenceActions) || value.referenceActions.length === 0
    || !plainObject(value.chosenAction)
    || !plainObject(value.sourceIdentity)) {
    throw coded('MIX_OBSERVATION_INVALID', 'mix observation is incomplete');
  }
  const actions = value.referenceActions.map(normalizeReferenceAction);
  const keys = new Set();
  let total = 0;
  for (const action of actions) {
    if (keys.has(action.key)) throw coded('MIX_OBSERVATION_INVALID', 'reference action is duplicated');
    keys.add(action.key);
    total += action.frequency;
  }
  if (Math.abs(total - 1) > 1e-9) {
    throw coded('MIX_OBSERVATION_INVALID', 'reference frequencies must sum to one');
  }
  actionKey(value.chosenAction);
  if (value.chosenAction.frequency !== undefined
    && (typeof value.chosenAction.frequency !== 'number'
      || !Number.isFinite(value.chosenAction.frequency)
      || value.chosenAction.frequency < 0
      || value.chosenAction.frequency > 1)) {
    throw coded('MIX_OBSERVATION_INVALID', 'chosen frequency is invalid');
  }
  if (Object.hasOwn(value.chosenAction, 'evBb')
    && value.chosenAction.evBb !== null
    && (typeof value.chosenAction.evBb !== 'number' || !Number.isFinite(value.chosenAction.evBb))) {
    throw coded('MIX_OBSERVATION_INVALID', 'chosen evBb is invalid');
  }
  const source = value.sourceIdentity;
  if (typeof source.id !== 'string' || source.id.length === 0
    || typeof source.version !== 'string' || source.version.length === 0
    || typeof source.contentSha256 !== 'string' || !HEX64_RE.test(source.contentSha256)) {
    throw coded('MIX_OBSERVATION_INVALID', 'source identity is invalid');
  }
  if (value.detailSha256 !== undefined
    && (typeof value.detailSha256 !== 'string' || !HEX64_RE.test(value.detailSha256))) {
    throw coded('MIX_OBSERVATION_INVALID', 'detail evidence hash is invalid');
  }
  return {
    spotKey: value.spotKey,
    handClass: value.handClass,
    referenceActions: actions
      .sort((left, right) => left.key.localeCompare(right.key))
      .map(({ key, ...action }) => action),
    chosenAction: {
      action: value.chosenAction.action,
      ...(value.chosenAction.sizeBb !== undefined ? { sizeBb: value.chosenAction.sizeBb } : {}),
      ...(value.chosenAction.frequency !== undefined ? { frequency: value.chosenAction.frequency } : {}),
      ...(Object.hasOwn(value.chosenAction, 'evBb') ? { evBb: value.chosenAction.evBb ?? null } : {}),
    },
    sourceIdentity: {
      id: source.id,
      version: source.version,
      contentSha256: source.contentSha256,
    },
    ...(value.detailSha256 !== undefined ? { detailSha256: value.detailSha256 } : {}),
  };
}

const REASONS = Object.freeze({
  MODE_UNSUPPORTED: '이 게임 모드는 현재 기준표에서 지원하지 않습니다.',
  SEAT_COUNT_UNSUPPORTED: '기준표는 6인, 8인, 9인 테이블을 지원합니다.',
  POSITION_INVALID: '현재 액션 순서와 위치는 지원 트리 밖입니다.',
  STACK_OUT_OF_RANGE: '현재 스택은 기준표의 참고 범위 밖입니다.',
  UNSUPPORTED_STACK_CONFIGURATION: '참여자의 스택이 서로 달라 기준표 비교를 제공하지 않습니다.',
  LIMP_OR_CALLER: '림프 또는 콜러가 있는 팟은 현재 기준표에서 지원하지 않습니다.',
  FOUR_BET_PLUS: '여러 번 레이즈된 팟은 현재 기준표에서 지원하지 않습니다.',
  FACING_SIZE_OUT_OF_RANGE: '직면한 오픈 사이즈가 기준표의 참고 범위 밖입니다.',
  CHOICE_SIZE_OUT_OF_RANGE: '선택한 사이즈는 직접 비교 범위 밖이며 점수에서 제외됩니다.',
  DATASET_SPOT_MISSING: '이 상황에 대응하는 기준표 자료가 없습니다.',
  REFERENCE_ACTION_ILLEGAL: '기준표의 행동을 현재 합법 액션으로 제공할 수 없습니다.',
  STACK_PROJECTED: '스택을 기준 깊이에 투영한 참고 자료이며 점수에서 제외됩니다.',
  FACING_SIZE_PROJECTED: '오픈 사이즈를 투영한 참고 자료이며 점수에서 제외됩니다.',
  CHOICE_SIZE_PROJECTED: '선택 사이즈는 투영 참고이며 점수에서 제외됩니다.',
  LEARNING_AUTHORITY_UNAVAILABLE: '봉인된 출처 상세를 확인할 수 없어 기준표 비교를 제공하지 않습니다.',
  SOURCE_MISSING: '출처 정보가 없어 기준표 비교를 제공할 수 없습니다.',
  SOURCE_IDENTITY_UNVERIFIED: '출처 식별값이 확인되지 않아 기준표 비교에서 제외했습니다.',
  SYNTHETIC_SOURCE: '테스트용 합성 출처는 학습 집계에서 제외됩니다.',
  UNSUPPORTED_SPOT: '현재 기준표에서 지원되지 않는 상황입니다.',
  NO_DECISION: '비교할 결정 기록이 없습니다.',
  MID_STACK_UNSUPPORTED: '15.5~25BB 중간 스택은 기준표 비교 범위 밖입니다.',
  FORCED_STACK: '1BB 이하 스택은 선택지가 사실상 정해져 있어 비교하지 않습니다.',
  FACING_ALLIN_UNMODELED: '이 올인에 대한 대응은 기준표 모델 밖입니다.',
  OPENER_RANGE_UNREACHABLE: '이 손패는 기준표의 오픈 범위 밖이라 3벳 대응을 비교하지 않습니다.',
  PUSHFOLD_PROJECTED: '스택 구성이 푸시/폴드 모델과 달라 투영 참고이며 점수에서 제외됩니다.',
  CHOICE_OUT_OF_TREE: '선택한 행동(림프·소액 레이즈 등)은 기준표 트리 밖이라 비교하지 않습니다.',
  DEEP_ALLIN_UNMODELED: '깊은 스택 올인 4벳은 기준표 모델 밖이라 비교하지 않습니다.',
  NOT_LEARNABLE: '현재 정량 학습 범위 밖의 상황입니다.',
  ANTE_UNSUPPORTED: '앤티가 있는 핸드는 기준표가 가정하지 않는 구조라 비교하지 않습니다.',
  PAYOUTS_UNSUPPORTED: '상금이 여러 순위에 나뉘는 토너먼트는 칩 기준인 기준표와 정답이 달라 비교하지 않습니다.',
});

// Tournament rules the reference charts do not model (issue 406). A decision from a
// rules v3 (ante) hand carries `anteChips` - even 0 when a short big blind paid none -
// and one from a tournament paying two or more places carries `paidPlaces`; the charts
// are chip-EV, which matches only winner-take-all. Every chart resolver calls this
// right after its street check, so such a decision is never graded.
export function tournamentScopeReason(snapshot) {
  if (snapshot && Object.hasOwn(snapshot, 'anteChips')) return 'ANTE_UNSUPPORTED';
  if (Number.isInteger(snapshot?.paidPlaces) && snapshot.paidPlaces >= 2) return 'PAYOUTS_UNSUPPORTED';
  return null;
}

export function formatReferenceReason(code, reason) {
  if (REASONS[code]) return REASONS[code];
  if (typeof reason === 'string' && reason.trim()) return `기준표 비교 불가: ${reason.trim()}`;
  return '기준표 비교를 제공할 수 없습니다.';
}

export function referenceClaimAllowed(value) {
  if (typeof value !== 'string' || value.length === 0) return true;
  const normalized = value.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  const authority = new RegExp([
    // Match the complete attribution noun phrase before checking its predicate.
    // This keeps "GTO-based strategy is not verified" bound to its own negation,
    // while conjunctions/other predicates cannot become part of that phrase.
    String.raw`(?:verified\s+|검증된\s*)?GTO(?:[\s_-]*(?:based|기반(?:의)?|최적(?:의)?|optimal(?:ity)?|optimum|정답|전략|해법|정책|플레이|분석|결과|answer|strategy|solution|policy|play|move|analysis|result|correct(?:ness)?)){0,4}`,
    String.raw`solver[\s_-]*(?:verified|certified|proven)`,
    String.raw`(?:verified\s+)?(?:optimal(?:ity)?|optimum)(?:\s+(?:play|choice|move|result|strategy|answer))?`,
    String.raw`(?:검증된\s*)?최적(?:해|성|의)?(?:\s*(?:플레이|선택|행동|전략|결과|답))?`,
    String.raw`확정(?:된|적)?\s*누수|정답(?:표)?|포커\s*실수`,
    String.raw`기대(?:값|수익)|expected\s+value|\bEV\b(?:\s*(?:손실|loss))?`,
  ].join('|'), 'gi');
  const claims = [...normalized.matchAll(authority)];
  const allowed = [];
  const claimAllowed = (claim, index) => {
    const prior = normalized.slice(0, claim.index);
    const before = prior.slice(Math.max(...['.', '!', '?', '\r', '\n', '\u2028', '\u2029'].map((boundary) => prior.lastIndexOf(boundary))) + 1);
    const tail = normalized.slice(claim.index + claim[0].length, claims[index + 1]?.index);
    // Negation must describe this claim directly, never a different proposition later
    // in a compound sentence ("optimal and not a bad choice" is still an optimum claim).
    const after = tail.split(/[.!?\r\n\u2028\u2029]/, 1)[0];
    if (/(?:\bEV\b|기대(?:값|수익)|expected\s+value)/i.test(claim[0]) && /[+−-]?\d+(?:\.\d+)?/.test(before + after)) return false;
    // A coordinated noun phrase shares the following predicate, but only when
    // there is no intervening proposition or sentence boundary.
    if (claims[index + 1] && /^[^\S\r\n\u2028\u2029]*(?:이나|나|와|과|또는|·)[^\S\r\n\u2028\u2029]*$/.test(tail)) {
      return allowed[index + 1];
    }
    // A complete contrastive meta predicate, not a blanket exception for 아니라.
    // Requiring its ending rejects reported and double-negated judgments.
    if (/^\s*판정이\s*아니라\s+(?:공개\s*정보에\s*근거한\s+)?정성적\s*과정\s*평가(?:다|입니다)\s*$/.test(after)) return true;
    // A comparison of what to inspect is not a declaration of a correct answer.
    // Keep the complete meta predicate, rather than allowing every '여부' noun.
    if (claim[0] === '정답' && /^\s*여부보다\s*(?:사전\s*)?계획을\s*점검(?:한다|합니다)\s*$/.test(after)) return true;
    if (/(?:not\s+(?:(?:a|an|the)\s+)?|no\s+|unverified\s+|검증되지\s*않은\s*)$/i.test(before)) return true;
    const negative = /^(?:\s*(?:결과|기준|수치|여부|answer|result))?\s*(?:(?:이라고|이라는|라고|으로|로|[이가은는을를의])\s*)?(?:아닙니다|아니다|아님|아니며|근거(?:가|는)?\s*없(?:습니다|다|음)|없(?:습니다|다|음)|아닌\s*(?:참고|기준)|검증한\s*것이\s*아닙니다|검증하지\s*않(?:습니다|음)|(?:으로\s*)?볼\s*수(?:는)?\s*없(?:습니다|다|음)|(?:으로\s*)?단정할\s*수(?:는)?\s*없(?:습니다|다|음)|판정할\s*(?:수(?:는)?|근거(?:가|는)?)\s*없(?:습니다|다|음)|외우는\s*것이\s*아니라\s*근거를\s*세운다\s*$|확정할\s*수\s*없(?:습니다|다|음)|(?:수치를?\s*)?(?:제공하지|제공되지|계산하지|산출하지|추정하지)\s*않(?:았습니다|습니다|음)|(?:계산|산출)할\s*수\s*없(?:습니다|다|음)|(?:is\s+not|isn't|is\s+unavailable)\b|not\s+verified\b|unverified\b)/i;
    if (!negative.test(after)) return false;
    return !/(?:아니(?:라는|라고|란)|아닌\s*것|없다는|없다고|없다(?:는)?\s*(?:말|주장)|not\s+unverified)/i.test(after);
  };
  for (let index = claims.length - 1; index >= 0; index -= 1) {
    allowed[index] = claimAllowed(claims[index], index);
  }
  return allowed.every(Boolean);
}

// ---- coaching text (learning calibration D9) ------------------------------
// Coaching may use EV as a qualitative concept ("이 콜은 기대값이 낮다") but never
// attach a number to it, and may not claim GTO/solver/optimal authority. The
// coaching predicate accepts everything referenceClaimAllowed accepts (so stored
// proofs stay valid) and additionally a sentence whose only authority words are
// qualitative EV vocabulary, provided the sentence has no digit, is not a bare
// EV fragment, and is not followed by a line that starts with a number.
const QUALITATIVE_CLAIM_RE = /\bEV\b|기대\s*(?:값|수익)|expected\s+value|포커\s*실수/giu;
const LINE_PREFIX_RE = /^(\s*(?:#{1,6}\s+|>\s*|[-*•]\s+|\d{1,3}[.)]\s+)?)(.*)$/u;
// A sentence ends at . ! ? or 。 followed by whitespace; "0.5" and "1.5bb" never split.
const SENTENCE_SPLIT_RE = /(?<=[.!?。])\s+/u;
// New coaching output also drops Korean solver-authority claims, which the
// legacy predicate never matched; validation of stored text stays unchanged.
const NEW_OUTPUT_AUTHORITY_RE = /솔버\s*(?:가|로|의|에서)?\s*(?:검증|확인|계산|증명)|GTO\s*(?:기준|상|적으로)\s*(?:정답|최적)/u;
// A limit stated as such ("솔버가 검증한 전략은 아닙니다", "솔버로 검증하지 않은
// 휴리스틱입니다", "GTO 정답은 아닙니다") is kept: the negation attaches to the
// authority phrase itself, not anywhere later in the sentence.
const NEGATED_AUTHORITY_RE = /솔버\s*(?:가|로|의|에서)?\s*(?:검증|확인|계산|증명)\s*(?:(?:하지|되지)\s*않[은았는]|(?:한|된)\s*(?:\S{1,8}\s*)?(?:은|는|이|가)?\s*(?:아닙니다|아니다|아님|아니에요))|GTO\s*(?:기준|상|적으로)?\s*(?:정답|최적)\s*(?:은|는|이|가)?\s*(?:아닙니다|아니다|아님|아니에요)/u;
// Each authority phrase is judged on its own: a negated one does not excuse
// another claim in the same sentence.
const AUTHORITY_ALL_RE = new RegExp(NEW_OUTPUT_AUTHORITY_RE.source, 'gu');
const NEGATED_AT_RE = new RegExp(NEGATED_AUTHORITY_RE.source, 'uy');
function assertsAuthority(sentence) {
  for (const match of sentence.matchAll(AUTHORITY_ALL_RE)) {
    NEGATED_AT_RE.lastIndex = match.index;
    if (!NEGATED_AT_RE.test(sentence)) return true;
  }
  return false;
}
// New output only: an expected-value word with a number in the same sentence,
// spaced or not ("기대 수익은 +2BB", "EV 1.5") — no such figure is computed here.
// An expected-value word, spaced or not; with a number on the next line it is a figure too.
const EV_WORD_RE = /기대\s*(?:수익|값|가치|이익)|(?<![A-Za-z])EV(?![A-Za-z])|expected\s+value/iu;
const QUANTITATIVE_EV_RE = /(?:기대\s*(?:수익|값|가치|이익)|(?<![A-Za-z])EV(?![A-Za-z]))[^.!?。]*\d|\d[^.!?。]*(?:기대\s*(?:수익|값|가치|이익)|(?<![A-Za-z])EV(?![A-Za-z]))/iu;

// Same normalisation the legacy predicate applies before matching.
const normalizeClaimText = (text) => text.normalize('NFKC').replace(/[​-‍⁠﻿]/g, '');
const startsWithNumber = (line) => /^\s*(?:[#>*•-]\s*)*[+−-]?\d/u.test(normalizeClaimText(line ?? ''));

function coachingSentenceAllowed(sentence) {
  if (referenceClaimAllowed(sentence)) return true;
  const normalized = normalizeClaimText(sentence);
  if (/\d/u.test(normalized)) return false;
  return referenceClaimAllowed(normalized.replace(QUALITATIVE_CLAIM_RE, ' '));
}

// A bare "EV" heading or fragment could pair with a number on the next line.
function evOnlyFragment(sentence) {
  const normalized = normalizeClaimText(sentence);
  QUALITATIVE_CLAIM_RE.lastIndex = 0;
  if (!QUALITATIVE_CLAIM_RE.test(normalized)) return false;
  return normalized.replace(QUALITATIVE_CLAIM_RE, '').replace(/[^\p{L}\p{N}]/gu, '').length < 6;
}

function coachingLines(text) {
  return text.split(/\r\n|\r|\n|\u2028|\u2029/).map((line) => {
    const [, prefix, body] = LINE_PREFIX_RE.exec(line);
    return { raw: line, prefix, sentences: body.trim() ? body.split(SENTENCE_SPLIT_RE) : [] };
  });
}

// The sentences of one line that coaching may keep. A sentence allowed only
// through the qualitative-EV mask must not be a bare fragment, and must not be
// the line's last sentence when the next non-empty line starts with a number.
function keptSentences(lines, index, extra = () => true) {
  const line = lines[index];
  const nextNumeric = startsWithNumber(lines.slice(index + 1).find((row) => row.raw.trim())?.raw);
  return line.sentences.filter((sentence, i) => {
    const last = nextNumeric && i === line.sentences.length - 1;
    if (!coachingSentenceAllowed(sentence) || !extra(sentence, last)) return false;
    if (referenceClaimAllowed(sentence)) return true;
    if (evOnlyFragment(sentence)) return false;
    return !(nextNumeric && i === line.sentences.length - 1);
  });
}

export function coachingClaimAllowed(text) {
  if (typeof text !== 'string' || text.length === 0) return true;
  if (referenceClaimAllowed(text)) return true;
  const lines = coachingLines(text);
  return lines.every((line, index) => keptSentences(lines, index).length === line.sentences.length);
}

// Removes only the sentences that coachingClaimAllowed would reject (plus new
// Korean solver-authority claims); headings and list items are checked like any
// other text. A line left without a sentence is dropped. Returns the kept text
// and the removed/total sentence counts.
export function sanitizeCoachingText(text) {
  if (typeof text !== 'string') return { text, removed: 0, total: 0 };
  // Removing a line can make an EV sentence and a numeric line adjacent, so the
  // pass repeats until nothing more is removed.
  let pass = sanitizePass(text);
  const total = pass.total;
  let removed = pass.removed;
  for (let round = 0; round < 8 && pass.removed; round += 1) {
    pass = sanitizePass(pass.text);
    removed += pass.removed;
  }
  return { text: pass.text, removed, total };
}

// A line that is only a figure ("+2BB", "- 1.5 BB", "３%"): the value of a label above it.
const FIGURE_LINE_RE = /^\s*(?:[#>*•-]\s*)*[+−-]?\s*\d[\d.,]*\s*(?:bb|칩|%)?\s*[.!]?\s*$/iu;

function sanitizePass(text) {
  let removed = 0;
  let total = 0;
  const kept = [];
  const lines = coachingLines(text);
  // An expected-value label whose figure sits alone on the next line goes with it.
  const figureOfLabel = new Set();
  lines.forEach((line, index) => {
    const label = line.sentences.at(-1);
    const next = lines.findIndex((row, j) => j > index && row.raw.trim());
    if (label && next > 0 && EV_WORD_RE.test(normalizeClaimText(label)) && FIGURE_LINE_RE.test(normalizeClaimText(lines[next].raw))) figureOfLabel.add(next);
  });
  lines.forEach((line, index) => {
    if (!line.sentences.length) { kept.push(line.prefix.trimEnd()); return; }
    total += line.sentences.length;
    if (figureOfLabel.has(index)) { removed += line.sentences.length; return; }
    const ok = keptSentences(lines, index, (sentence, beforeNumber) => {
      const normalized = normalizeClaimText(sentence);
      return !assertsAuthority(normalized) && !QUANTITATIVE_EV_RE.test(normalized)
        && !(beforeNumber && EV_WORD_RE.test(normalized));
    });
    removed += line.sentences.length - ok.length;
    if (ok.length) kept.push(`${line.prefix}${ok.join(' ')}`);
  });
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed, total };
}
