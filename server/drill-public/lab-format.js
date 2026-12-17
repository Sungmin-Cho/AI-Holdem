// Words and view models of the solver lab (pure: no DOM, no network). Every
// number shown comes from the study service; this module only says how it
// reads on screen. Nothing here is a verdict: a gap is a comparison inside one
// solve of a simplified game.
import { chartClassAt } from './spot-chart.js';

export const LAB_HONESTY_KO = '이 풀이는 입력한 레인지와 벳 크기만 있는 단순화한 게임의 균형 근사입니다. 레인지는 기준표와 공개 행동으로 추정한 값이고(보정되지 않음. 레인지 편집으로 고쳤다면 직접 고친 값), 실제 상대는 이대로 플레이하지 않습니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가에 들어가지 않습니다.';
export const LAB_CHIP_EV_KO = '값은 칩(BB) 기준입니다. 토너먼트 핸드에서도 상금 가치(ICM)는 반영하지 않습니다.';
export const LAB_FOCUS_MENU_KO = '이 자리의 비교는 프리셋 벳 크기들과 실제로 쓴 크기 가운데서 한 것입니다(실제 크기가 프리셋과 거의 같으면 그 프리셋 자리를 대신합니다). 다른 크기는 이 풀이에 없고, 모델이 실제 크기를 거의 쓰지 않으면 값을 견줄 수 없습니다.';
export const LAB_SAMPLING_KO = '문제는 고른 자리(무작위면 두 자리 중 하나를 반반으로)에서, 모델이 스스로 플레이할 때 그 자리의 결정이 나오는 빈도대로 뽑습니다.';
// What becomes of an answer: kept in the lab's trainer record (a service that says so), or nowhere but this window.
export const LAB_TRAINER_SAVED_KO = '"이 창의 연습"은 이 창에서만 셉니다. 답은 학습 서비스의 연구실 트레이너 기록에도 남습니다 — 점수·목표·복습·학습 효과 평가·플레이 리포트와 별개의 집계입니다.';
export const LAB_SESSION_ONLY_KO = '"이 창의 연습"은 이 창에서만 셉니다. 이 학습 서비스는 답을 저장하지 않습니다.';
export const LAB_WINDOW_ONLY_KO = '"이 창의 연습"은 이 창에서만 셉니다.';
export const LAB_NOT_RECORDED_KO = '이 답은 트레이너 기록에 남기지 못했습니다(채점은 그대로입니다).';
export const LAB_RECORD_UNCONFIRMED_KO = '"이 창의 연습"은 이 창에서만 셉니다. 이 답이 트레이너 기록에 남았는지는 확인하지 못했습니다.';
export const LAB_TRAINER_HISTORY_NOTE_KO = '모델과의 비교(추정 레인지 기준 근사 균형)입니다. 실력·수익·GTO 정답의 증명이 아니며, 점수·목표·복습·학습 효과 평가·플레이 리포트에 들어가지 않습니다. 답하지 않고 넘긴 문제는 기록되지 않습니다. 기록은 최대 약 40일치(하루 50문제 기준)가 남고, 실제로 남은 수를 아래에 적습니다.';
export const TRAINER_PERIOD_LABELS = Object.freeze({ '7d': '최근 7일', '30d': '최근 30일', all: '남아 있는 전체' });

const POT_TYPES = { srp: '싱글 레이즈 팟', '3bp': '3벳 팟' };
const STREETS = { flop: '플랍', turn: '턴', river: '리버' };
const LINES = { xx: '체크-체크', 'bet33-call': '벳 33% - 콜', 'bet75-call': '벳 75% - 콜' };
const TREES = { light: '가벼움 · 벳 50%, 레이즈 1회', standard: '표준 · 벳 33/75%, 레이즈 2회', big: '큰 벳 · 벳 33/75/125%, 레이즈 1회' };
const REASONS = {
  street: '플랍 결정은 아직 풀지 않습니다(턴·리버만).',
  forced: '시간 초과 등으로 자동 처리된 행동이 있는 핸드입니다.',
  multiway: '플랍을 세 명 이상이 본 핸드입니다(헤즈업만 풉니다).',
  'all-in': '더 베팅할 칩이 없는 상황입니다.',
  'no-preflop-range': '기준표가 다루지 않는 프리플랍 라인·크기·스택 깊이이거나 2인 테이블입니다.',
  action: '모델 게임에 없는 행동입니다(콜할 것이 없는데 폴드).',
  limit: '이 스트리트의 레이즈가 모델이 따라가는 한도보다 많습니다.',
  legacy: '이전 규칙 버전으로 기록된 핸드라 풀지 않습니다.',
  evidence: '기록이 불완전하거나 서로 맞지 않습니다.',
  ante: '앤티가 있는 핸드는 아직 풀지 않습니다.',
};
const INCOMPARABLE = {
  'line-not-reached': '모델에서는 이 라인이 거의 나오지 않아(이 보드에서 0.1% 미만) 견줄 전략이 없습니다.',
  'hand-not-possible': '이 자리에서 가질 수 없는 패입니다(깔린 카드와 겹치거나 상대 레인지와 양립하지 않음).',
  'action-not-supported': '모델 레인지 전체가 이 행동을 거의 쓰지 않아(0.5% 미만) 그 뒤의 상대 대응이 풀리지 않았습니다. 값을 견줄 수 없습니다.',
};
const ERRORS = {
  LAB_SPEC_INVALID: '입력한 스팟을 만들 수 없습니다. 선택과 보드를 확인해 주세요.',
  LAB_RANGE_EMPTY: '이 보드에서는 두 레인지를 함께 나눠 줄 수 없습니다(한쪽에 남는 패가 없거나 서로 겹칩니다). 보드나 레인지를 바꿔 주세요.',
  LAB_TOO_LARGE: '이 스팟은 풀이 한도를 넘습니다. 레인지를 줄이거나 더 가벼운 벳 크기 설정을 골라 주세요.',
  LAB_BUSY: '요청이 밀려 있습니다. 잠시 뒤 다시 시도해 주세요.',
  LAB_NOT_FOUND: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.',
  LAB_NOT_READY: '아직 풀고 있습니다. 풀이가 멈춘 뒤에 볼 수 있습니다.',
  LAB_STALE: '풀이가 더 진행되어 이전 내용과 맞지 않습니다. 다시 불러옵니다.',
  LAB_NO_QUESTION: '이번에는 그 자리의 결정이 뽑히지 않았습니다. 다시 시도해 주세요.',
  LAB_QUESTION_GONE: '이 문제는 더 이상 답할 수 없습니다. 다음 문제를 눌러 주세요.',
  LAB_ANSWERED: '이 문제의 답은 이미 받았습니다(다른 창이거나 응답이 끊겼습니다). 다음 문제로 넘어가 주세요.',
  LAB_OCCUPIED: '다른 창에서 연 풀이가 있습니다.',
  LAB_FAILED: '풀이가 실패했습니다. 다시 시도해 주세요.',
  LAB_STUCK: '이전 풀이가 끝난 것을 확인하지 못해 새 풀이를 시작하지 않았습니다. 잠시 뒤에도 같으면 학습 서비스를 다시 시작하면 풀립니다: 터미널에서 npm run study:stop -- <store 절대 경로>를 실행한 뒤 npm run study -- <store 절대 경로>로 다시 엽니다. 또는 학습실 페이지를 모두 닫고 그 store에서 게임이 돌지 않는 채로 10분이 지나면 서비스가 스스로 내려가니, 그 뒤 학습실을 다시 엽니다.',
  LAB_RECORD_FAILED: '차트 열람 기록을 쓰지 못해 내용을 보여 주지 않았습니다. 잠시 뒤 다시 시도해 주세요.',
  GRID_LOCKED: '평가·재평가·일반화 연습이 진행 중이라 연구실 내용을 볼 수 없습니다. 그 실행을 마친 뒤 다시 열어 주세요.',
  STUDY_BUSY: '학습실의 연습 상태를 확인할 수 없어 내용을 보여 주지 않았습니다. 학습실에서 현재 상태를 확인해 주세요.',
  LOCKED: '학습 서비스가 바쁩니다. 잠시 뒤 다시 시도해 주세요.',
  USAGE: '요청 형식이 올바르지 않습니다.',
  LAB_HISTORY_MISMATCH: '요청한 기간과 다른 기록이 와서 보여 주지 않았습니다. 다시 불러와 주세요.',
  NOT_FOUND: '이 학습 서비스에서는 쓸 수 없는 기능입니다.',
  UNAUTHORIZED: '접속 토큰이 만료되었거나 유효하지 않습니다. 학습실 링크를 다시 열어 주세요.',
  FORBIDDEN: '이 주소에서는 연구실을 열 수 없습니다.',
  CONNECTION: '학습 서비스에 연결하지 못했습니다. 서비스가 내려갔을 수 있으니 학습실 링크를 다시 열어 주세요.',
  REPLAY_NOT_FOUND: '그 핸드를 찾을 수 없습니다.',
  REPLAY_BAD_REQUEST: '핸드 주소가 올바르지 않습니다.',
  REPLAY_UNAVAILABLE: '그 핸드의 기록을 확인할 수 없습니다.',
  REPLAY_BUSY: '기록을 읽는 중입니다. 잠시 뒤 다시 시도해 주세요.',
};

export const potTypeLabel = (potType) => POT_TYPES[potType] ?? potType;
export const streetLabel = (street) => STREETS[street] ?? street;
export const lineLabel = (line) => LINES[line] ?? line;
export const treeLabel = (tree) => TREES[tree] ?? tree;
export const reasonText = (reason) => REASONS[reason] ?? REASONS.evidence;
export const labError = (code) => ERRORS[code] ?? '요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
/** Errors after which the lab's content must come off the screen. */
export const hidesContent = (code) => code === 'GRID_LOCKED' || code === 'STUDY_BUSY';
/** Errors after which the same request can simply be made again. */
export const retryable = (code) => code === 'LOCKED' || code === 'LAB_BUSY' || code === 'LAB_RECORD_FAILED' || code === 'LAB_NO_QUESTION';
export const LAB_STALLED_KO = '풀이의 상태를 확인하지 못해 읽기를 멈췄습니다. "진행 상태 다시 보기"를 눌러 주세요.';
export const LAB_NOTHING_SOLVED_KO = '한 번도 반복하지 않고 멈춘 풀이입니다. "더 풀기"를 누르면 이어서 풉니다.';
/** Errors that mean the service itself is gone (another address or token may be needed). */
export const serviceLost = (code) => code === 'CONNECTION' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN';

/** An amount in big blinds as it is shown: two decimals at most. */
export const bb = (value) => (Number.isFinite(value) ? `${Math.round(value * 100) / 100}` : '—');
export const pct = (share, digits = 0) => (Number.isFinite(share) ? `${(share * 100).toFixed(digits)}%` : '—');
const signed = (value) => (Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${(Math.round(value * 100) / 100).toFixed(2)}` : '—');

/**
 * "체크", "벳 3.3", "레이즈 12.5까지", "올인 30", "콜 4.5". The tree counts what a player has put in since the spot
 * began (`to`, `commit`); a table counts a bet from the start of its street. `node.base` is what both had in when
 * the street began, so a raise "to" and an all-in are read from there.
 */
export function actionLabel(action, node = null) {
  const own = node ? node.commit[node.player] : 0;
  const base = node?.base ?? 0;
  if (action.kind === 'fold') return '폴드';
  if (action.kind === 'check') return '체크';
  if (action.kind === 'call') return `콜 ${bb(node ? node.toCall : action.to - own)}`;
  if (action.kind === 'bet') return `벳 ${bb(action.to - own)}`;
  if (action.kind === 'raise') return `레이즈 ${bb(action.to - base)}까지`;
  return `올인 ${bb(action.to - base)}`;
}

/**
 * A colour slot for every action of a node: fold, the passive action, the
 * sized actions from small to large, the all-in. Slots are names, the colours
 * are in lab.css; every place that uses one also carries a text label.
 */
export function actionSlots(actions) {
  let sized = 0;
  return actions.map((action) => {
    if (action.kind === 'fold') return 'fold';
    if (action.kind === 'check' || action.kind === 'call') return 'passive';
    if (action.kind === 'allin') return 'allin';
    sized += 1;
    return `size-${Math.min(sized, 3)}`;
  });
}

/**
 * The 13x13 view of a decision node: one cell per hand class, with the share
 * of each action, how much of the class is still here and an accessible
 * label. `mode` is 'strategy' (the acting range) or 'opponent' (who it faces).
 */
export function matrixModel(node, mode = 'strategy') {
  const slots = actionSlots(node.actions);
  const classes = new Map((mode === 'opponent' ? node.opponent : node.classes).map((row) => [row.cls, row]));
  const top = Math.max(0, ...[...classes.values()].map((row) => row.share));
  const cells = [];
  for (let row = 0; row < 13; row += 1) {
    for (let col = 0; col < 13; col += 1) {
      const cls = chartClassAt(row, col);
      const entry = classes.get(cls);
      if (!entry) { cells.push({ cls, row, col, present: false, label: `${cls}: 이 자리에 없음` }); continue; }
      // Faint for a class that is a small part of the range here, so the eye goes to what matters.
      const weight = top > 0 ? 0.25 + 0.75 * Math.sqrt(entry.share / top) : 1;
      if (mode === 'opponent') {
        cells.push({ cls, row, col, present: true, weight, segments: [], label: `${cls}: 상대 레인지의 ${pct(entry.share, 1)}` });
        continue;
      }
      const segments = entry.freq.map((share, a) => ({ slot: slots[a], share })).filter((segment) => segment.share > 0.0005);
      const parts = entry.freq.map((share, a) => (share >= 0.005 ? `${actionLabel(node.actions[a], node)} ${pct(share)}` : null)).filter(Boolean);
      cells.push({ cls, row, col, present: true, weight, segments, label: `${cls}: ${parts.join(', ')}` });
    }
  }
  return { cells, slots };
}

/** CSS background of a cell: its action shares side by side, in slot colours. */
export function cellBackground(segments) {
  if (!segments.length) return '';
  let at = 0;
  const stops = segments.map((segment) => {
    const from = at;
    at += segment.share * 100;
    return `var(--lab-${segment.slot}) ${from.toFixed(1)}% ${Math.min(100, at).toFixed(1)}%`;
  });
  return `linear-gradient(to right, ${stops.join(', ')})`;
}

/** The legend rows of a node: every action with its range-wide frequency. */
export function actionRows(node) {
  const slots = actionSlots(node.actions);
  return node.actions.map((action, a) => ({
    index: a,
    slot: slots[a],
    label: actionLabel(action, node),
    share: node.overall ? node.overall[a] : null,
    supported: action.supported !== false,
    note: action.supported === false ? '모델이 거의 쓰지 않음 · 값 없음' : null,
  }));
}

/** One line on where a solve stands. */
export function solveLine(solve) {
  if (!solve) return '';
  if (solve.state === 'failed') return '풀이가 실패했습니다.';
  const gap = solve.exploitabilityShare == null ? '측정 전' : `균형까지 팟의 ${pct(solve.exploitabilityShare, 2)}`;
  if (solve.running || solve.state === 'running') return `푸는 중 · 반복 ${solve.iteration ?? 0}/${solve.target ?? '?'} · ${gap}`;
  const why = { goal: '목표 도달', target: '반복 완료', deadline: '시간 한도', stopped: '중지함' }[solve.stopped] ?? '완료';
  return `${why} · 반복 ${solve.iteration} · ${gap}${solve.converged ? '' : ' · 덜 풀림'}`;
}

/** What "the solve's distance from equilibrium" means, said next to the number. */
export const EXPLOITABILITY_NOTE_KO = '균형까지의 거리는 이 풀이 전체(레인지 평균)의 수치입니다. 개별 손패 값의 오차 한계가 아닙니다.';

/** The spot in one paragraph: who, where, how much, and where the ranges come from. */
export function spotLines(spec, context) {
  const lines = [];
  const where = context.positions ? `${context.positions[0]}(먼저 행동) 대 ${context.positions[1]}` : '';
  lines.push(`${context.seated}인 · ${potTypeLabel(context.potType)} · ${where} · ${streetLabel(spec.street)}`);
  lines.push(`시작 팟 ${bb(spec.pot)}BB · 남은 스택 ${bb(spec.stack)}BB · ${treeLabel(context.tree)}`);
  if (context.origin === 'preset') lines.push(`이전 라인: ${context.lines.map((entry) => `${streetLabel(entry.street)} ${lineLabel(entry.line)}`).join(', ')}`);
  const estimated = '기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정)';
  const edited = Array.isArray(context.edited) ? context.edited : [false, false];
  const who = (side) => context.positions?.[side] ?? (side === 0 ? '먼저 행동하는 쪽' : '나중에 행동하는 쪽');
  const notes = [edited[0] && edited[1] ? '레인지: 두 쪽 모두 직접 고침'
    : edited[0] || edited[1] ? `레인지: ${[0, 1].map((side) => `${who(side)} ${edited[side] ? '직접 고침' : estimated}`).join(' · ')}`
      : `레인지: ${estimated}`];
  const projection = context.ranges?.projection ?? [];
  if (projection.includes('depth')) notes.push(`스택 깊이 ${bb(context.ranges.depthBb)}BB는 기준표 범위(80~150BB) 밖이라 투영입니다`);
  if (projection.includes('open-size')) notes.push(`오픈 ${bb(context.openBb)}BB는 기준표 크기(2~3BB) 밖이라 투영입니다`);
  if (projection.includes('3bet-size')) notes.push(`3벳 ${bb(context.threeBetBb)}BB는 기준표 크기(6~12BB) 밖이라 투영입니다`);
  lines.push(notes.join(' · '));
  return lines;
}

// ---- the range editor -----------------------------------------------------------------------------------------
export const LAB_EDITED_BADGE_KO = '직접 고친 레인지';
export const LAB_EDITED_NOTE_KO = '이 풀이는 직접 고친 레인지 기준입니다. 기준표나 실제 상대의 레인지가 아닙니다.';
export const LAB_EDIT_EXPIRED_KO = '이 스팟은 서비스에서 만료되어 고칠 수 없습니다. 스팟을 새로 만들어 주세요.';
export const EDITOR_BRUSHES = Object.freeze([0, 0.25, 0.5, 0.75, 1]);
/** A weight as the editor shows it: up to two decimals of a percent, so a small weight never reads as 0%. */
export const weightLabel = (weight) => (weight > 0 ? `${Number((weight * 100).toFixed(2))}%` : '0%');
// Combos of a hand class, counted from its name (no board): a pair 6, suited 4, offsuit 12.
const combosOf = (cls) => (cls.length === 2 ? 6 : cls.endsWith('s') ? 4 : 12);
/** A range as the service keeps it: weights to four decimals, zeros left out. */
export function normalizeDraft(range) {
  const out = {};
  for (const [cls, weight] of Object.entries(range ?? {})) {
    const kept = Math.round(Math.min(1, Math.max(0, Number(weight) || 0)) * 10000) / 10000;
    if (kept > 0) out[cls] = kept;
  }
  return out;
}
/** Two ranges hold the same weights once normalized ("no key" and 0 are the same). */
export function sameDraft(a, b) {
  const x = normalizeDraft(a);
  const y = normalizeDraft(b);
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((cls) => y[cls] === x[cls]);
}
/** The share of all 1,326 starting hands a range holds (the board left out). */
export function rangeSize(range) {
  let combos = 0;
  for (const [cls, weight] of Object.entries(normalizeDraft(range))) combos += weight * combosOf(cls);
  return combos / 1326;
}
/** The 169 cells of the editor's grid for one side, in the chart's order. */
export function editorCells(range) {
  const weights = normalizeDraft(range);
  const cells = [];
  for (let row = 0; row < 13; row += 1) {
    for (let col = 0; col < 13; col += 1) {
      const cls = chartClassAt(row, col);
      const weight = weights[cls] ?? 0;
      cells.push({ cls, weight, text: `${cls} ${weightLabel(weight)}`, label: `${cls}: 가중치 ${weightLabel(weight)}. 누르면 고른 붓 가중치로 바꿉니다.` });
    }
  }
  return cells;
}

/** The play so far as text: "BB 체크, BTN 벳 3.3, 리버 7♥". */
export function historyLine(history, positions) {
  // Commitments run on from the start of the spot; a new street starts counting from what both have in.
  const commit = [0, 0];
  let base = 0;
  return history.map((entry) => {
    if (entry.deal) { base = Math.max(commit[0], commit[1]); return `${entry.deal} 딜`; }
    const who = positions?.[entry.player] ?? (entry.player === 0 ? '선' : '후');
    const other = commit[1 - entry.player];
    let text;
    if (entry.kind === 'check' || entry.kind === 'fold') text = entry.kind === 'check' ? '체크' : '폴드';
    else if (entry.kind === 'call') { text = `콜 ${bb(other - commit[entry.player])}`; commit[entry.player] = other; }
    else {
      text = entry.kind === 'bet' ? `벳 ${bb(entry.to - commit[entry.player])}` : entry.kind === 'raise' ? `레이즈 ${bb(entry.to - base)}까지` : `올인 ${bb(entry.to - base)}`;
      commit[entry.player] = entry.to;
    }
    return `${who} ${text}`;
  }).join(' → ');
}

const BANDS = { close: '거의 같음', clear: '차이 있음', wide: '큰 차이' };

/**
 * A graded action as lines of text. `title` says what was compared, `lines`
 * give the numbers, `notes` the caveats that apply to this very answer.
 */
export function gradeView(grade, { own = '고른 행동' } = {}) {
  const node = grade.node;
  const chosen = actionLabel(node.actions[grade.action], node);
  const notes = [];
  if (!grade.comparable) return { title: `${own}: ${chosen}`, comparable: false, band: null, lines: [INCOMPARABLE[grade.reason] ?? '견줄 수 없습니다.'], notes, rows: [] };
  const best = actionLabel(node.actions[grade.bestAction], node);
  const lines = [];
  if (grade.alternatives < 2) lines.push('이 자리에서 값이 있는 행동이 이것뿐이라 견줄 다른 행동이 없습니다.');
  else if (grade.gap === 0) lines.push('이 패에서 값이 가장 높은 행동을 골랐습니다.');
  else lines.push(`이 패에서 값이 가장 높은 행동: ${best}. 고른 행동과의 차이: ${bb(grade.gap)}BB(팟의 ${pct(grade.gapShare, 1)}).`);
  if (grade.frequency != null) lines.push(`모델이 이 패로 고른 행동을 쓰는 빈도: ${pct(grade.frequency)}.`);
  // What the gap is a gap of depends on how the hand's values were computed: one explanation, never both.
  if (grade.outside) notes.push('이 패는 추정 레인지에 없습니다. 상대는 이 풀이의 평균 전략 그대로, 이 패는 이후를 스스로 가장 좋게 플레이한다고 가정한 가상 비교입니다. 레인지 안의 패와 같은 기준이 아니고, 오차 한계도 아닙니다.');
  else {
    if (grade.band === null && grade.alternatives >= 2) notes.push('풀이가 덜 풀려 차이의 크기를 구간으로 나누지 않았습니다(수치만 참고).');
    notes.push('차이는 두 사람 모두 이 풀이의 평균 전략으로 이후를 플레이한다고 볼 때의 행동 간 차이입니다. 오차 한계가 아닙니다.');
  }
  const rows = node.actions.map((action, a) => ({
    label: actionLabel(action, node),
    ev: node.hand.ev[a],
    evText: node.hand.ev[a] === null ? '값 없음' : `${signed(node.hand.ev[a])}BB`,
    freq: node.hand.freq ? node.hand.freq[a] : null,
    chosen: a === grade.action,
    best: a === grade.bestAction,
  }));
  return { title: `${own}: ${chosen}`, comparable: true, band: grade.band, bandText: grade.band ? BANDS[grade.band] : null, lines, notes, rows };
}

/**
 * Running summary of a training session. Only answers that could be compared, on a solve that had converged when
 * they were graded, enter the mean: a gap on an unfinished solve is a number of another kind.
 */
export function sessionSummary(results) {
  const comparable = results.filter((result) => result.comparable && result.converged);
  const loose = results.filter((result) => result.comparable && !result.converged).length;
  const mean = comparable.length ? comparable.reduce((sum, result) => sum + result.gapShare, 0) / comparable.length : null;
  const parts = [`이 창의 연습: 문제 ${results.length}개`];
  parts.push(`견줄 수 있었던 답 ${comparable.length}개`);
  if (mean !== null) parts.push(`그 답들의 평균 차이 팟의 ${pct(mean, 1)}`);
  if (loose) parts.push(`덜 풀린 풀이에서 답한 ${loose}개는 평균에서 뺐습니다`);
  return parts.join(' · ');
}

/** "Ks 9d 4c 7h" -> cards, or null when it is not `count` different cards. */
export function parseBoard(text, count) {
  const cards = String(text ?? '').trim().split(/[\s,]+/).filter(Boolean).map((card) => `${card[0]?.toUpperCase() ?? ''}${card.slice(1).toLowerCase()}`);
  if (cards.length !== count || new Set(cards).size !== count || !cards.every((card) => /^[2-9TJQKA][shdc]$/.test(card))) return null;
  return cards;
}

/** One step of a recorded line as a breadcrumb label. */
export function stepLabel(step) {
  if (step.kind === 'check') return '체크';
  if (step.kind === 'call') return '콜';
  if (step.kind === 'fold') return '폴드';
  // A bet beyond what the shorter stack can call is the all-in of the modeled game; what was recorded is said too.
  return `${step.kind === 'bet' ? '벳' : step.kind === 'raise' ? '레이즈' : '올인'} ${bb(step.to)}까지${step.raw === undefined ? '' : `(기록 ${bb(step.raw)})`}`;
}

/** A decision of a played hand as a list row; amounts are shown in big blinds when the blind is known. */
export function decisionRow(row, bigBlind) {
  const size = (chips) => (bigBlind > 0 ? `${bb(chips / bigBlind)}BB` : `${chips}칩`);
  const amount = row.action === 'raise' ? ` ${size(row.amount)}까지` : row.action === 'call' ? ` ${size(row.amount)}` : '';
  const action = { fold: '폴드', check: '체크', call: '콜', raise: '벳/레이즈' }[row.action] ?? row.action;
  return { decisionId: row.decisionId, eligible: row.eligible, text: `${streetLabel(row.street)} · ${action}${amount}`, reason: row.eligible ? null : reasonText(row.reason) };
}

/**
 * The lab's entry from the address. The token is read from the fragment only (a query string would have gone to the
 * server and into its logs); a played hand may be named in the query.
 */
export function readLabEntry(location) {
  const url = new URL(location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const token = fragment.get('token') ?? '';
  const game = url.searchParams.get('game');
  const hand = url.searchParams.get('hand');
  url.searchParams.delete('token');
  url.hash = token ? new URLSearchParams({ token }).toString() : '';
  return {
    token,
    cleanUrl: url.href,
    studyUrl: `/drill.html#${new URLSearchParams({ token })}`,
    replayUrl: `/replay.html#${new URLSearchParams({ token })}`,
    game: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(game ?? '') ? game : null,
    hand: /^[1-9][0-9]{0,8}$/.test(hand ?? '') ? Number(hand) : null,
  };
}

// ---- the trainer record's trends ---------------------------------------------------------------------------------
const HISTORY_UNAVAILABLE = {
  newer: '더 새 버전의 학습 서비스가 쓴 기록이라 읽지 않았습니다.',
  corrupt: '기록 파일이 손상되어 읽을 수 없습니다. 다음 답을 기록할 때 원본을 따로 보관하고 새로 시작합니다.',
  unavailable: '기록 파일을 읽을 수 없습니다(너무 크거나 접근할 수 없습니다).',
  charts: '지금 쓰는 기준표를 읽지 못해 답을 견줄 수 없습니다.',
};
const SEATS = { ip: '나중에 행동(IP)', oop: '먼저 행동(OOP)' };
const day = (iso) => { const at = new Date(iso); return Number.isNaN(at.getTime()) ? '—' : `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`; };
const counted = (cell) => `답 ${cell.answers}개, 견줄 수 있었던 답 ${cell.comparable}개${cell.comparable
  ? ` · 평균 차이 팟의 ${pct(cell.meanGapShare, 1)} · 거의 같음 ${pct(cell.closeShare)}` : ''}`;

/**
 * The trends of the trainer record as lines of text: `unavailable` (why it cannot be read), or a headline, what was
 * left out, the rows by kind of spot, bet sizes and day (those with answers), and what the record still holds.
 */
export function trainerHistoryView(summary) {
  if (!summary?.available) return { unavailable: HISTORY_UNAVAILABLE[summary?.reason] ?? HISTORY_UNAVAILABLE.unavailable };
  const { totals, metrics, retention } = summary;
  const headline = metrics.answers
    ? `견줄 수 있었던 답 ${metrics.answers}개 · 모델과의 평균 차이 팟의 ${pct(metrics.meanGapShare, 1)} · 거의 같음(팟의 1% 이하) ${pct(metrics.closeShare)}`
      + ` · 구간: 거의 같음 ${metrics.bands.close} · 차이 있음 ${metrics.bands.clear} · 큰 차이 ${metrics.bands.wide}`
    : totals.answers ? '이 기간에 견줄 수 있었던 답이 없습니다.' : '이 기간에 기록된 답이 없습니다.';
  const { otherVersion, edited, incomparable, unconverged } = totals.excluded;
  const left = [['다른 버전', otherVersion], ['직접 고친 레인지', edited], ['견줄 수 없음', incomparable], ['덜 풀린 풀이', unconverged]].filter(([, n]) => n > 0);
  const excluded = left.length ? `기록된 답 ${totals.answers}개 중 빠진 답: ${left.map(([name, n]) => `${name} ${n}`).join(' · ')}` : null;
  const kinds = summary.byKind.filter((cell) => cell.answers > 0)
    .map((cell) => ({ label: `${streetLabel(cell.street)} · ${potTypeLabel(cell.potType)} · ${SEATS[cell.seat] ?? cell.seat}`, text: counted(cell) }));
  const trees = summary.byTree.filter((cell) => cell.answers > 0).map((cell) => ({ label: treeLabel(cell.tree), text: counted(cell) }));
  const days = summary.byDay.filter((cell) => cell.answers > 0).map((cell) => ({ label: cell.date, text: counted(cell) }));
  // Rows that could not be read are counted apart, not as answers; dates are the service's (those of the day table).
  const kept = [`남아 있는 답 ${Math.max(0, retention.kept - (retention.skippedRows || 0))}개`];
  // (What was cut off is counted in rows: an unreadable row cut off with the oldest ones is one of them.)
  if (retention.dropped) kept.push(`오래되어 지운 행 ${retention.dropped}개`);
  if (typeof retention.oldestKeptDate === 'string') kept.push(`가장 오래된 답 ${retention.oldestKeptDate}`);
  else if (retention.oldestKeptAt) kept.push(`가장 오래된 답 ${day(retention.oldestKeptAt)}`);
  if (retention.skippedRows) kept.push(`읽지 못한 행 ${retention.skippedRows}개`);
  return { unavailable: null, headline, excluded, kinds, trees, days, retention: kept.join(' · ') };
}
