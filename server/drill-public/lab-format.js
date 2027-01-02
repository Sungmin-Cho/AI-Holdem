// Words and view models of the solver lab (pure: no DOM, no network). Every
// number shown comes from the study service; this module only says how it
// reads on screen. Nothing here is a verdict: a gap is a comparison inside one
// solve of a simplified game.
import { chartClassAt } from './spot-chart.js';

const BOUNDS_KO = '레인지는 기준표와 공개 행동으로 추정한 값이고(보정되지 않음. 레인지 편집으로 고쳤다면 직접 고친 값), 실제 상대는 이대로 플레이하지 않습니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가에 들어가지 않습니다.';
export const LAB_HONESTY_KO = `이 풀이는 입력한 레인지와 벳 크기만 있는 단순화한 게임의 균형 근사입니다. ${BOUNDS_KO}`;
/** Of a spot of three players (#521): what solves it is not known to come to an equilibrium. */
export const LAB_THREE_HONESTY_KO = `이 풀이는 입력한 레인지와 벳 크기만 있는 단순화한 3인 게임의 근사입니다. 3인 게임은 이 방법이 균형에 이른다는 보장이 없습니다. ${BOUNDS_KO}`;
export const LAB_CHIP_EV_KO = '값은 칩(BB) 기준입니다. 토너먼트 핸드에서도 상금 가치(ICM)는 반영하지 않습니다.';
/** In its place where the service solves a played hand for the prizes of its game (`labHandPrizes`). */
export const LAB_HAND_PRIZES_KO = '토너먼트 핸드는 상금 구조가 여러 자리이고 그 스택에 적용할 수 있으면 상금으로 풉니다. 그 밖에는 칩(BB) 기준이고 상금 가치(ICM)는 반영하지 않습니다. 어느 쪽으로 풀었는지는 스팟마다 적습니다.';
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

const POT_TYPES = { limped: '림프 팟', srp: '싱글 레이즈 팟', '3bp': '3벳 팟', '4bp': '4벳 팟' };
const STREETS = { flop: '플랍', turn: '턴', river: '리버' };
const LINES = { xx: '체크-체크', 'bet33-call': '벳 33% - 콜', 'bet75-call': '벳 75% - 콜' };
const TREES = { minimal: '최소 · 벳 50%, 레이즈 없음', custom: '직접 정한 크기', light: '가벼움 · 벳 50%, 레이즈 1회', standard: '표준 · 벳 33/75%, 레이즈 2회', big: '큰 벳 · 벳 33/75/125%, 레이즈 1회' };
const REASONS = {
  street: '이 목록에서는 턴·리버의 결정만 풉니다.',
  forced: '시간 초과 등으로 자동 처리된 행동이 있는 핸드입니다.',
  multiway: '플랍을 세 명 이상이 본 핸드입니다(헤즈업만 풉니다).',
  'all-in': '더 베팅할 칩이 없는 상황입니다.',
  'no-preflop-range': '기준표가 다루지 않는 프리플랍 라인·크기·스택 깊이이거나 2인 테이블입니다.',
  action: '모델 게임에 없는 행동입니다(콜할 것이 없는데 폴드).',
  limit: '이 스트리트의 레이즈가 모델이 따라가는 한도보다 많습니다.',
  legacy: '이전 규칙 버전으로 기록된 핸드라 풀지 않습니다.',
  evidence: '기록이 불완전하거나 서로 맞지 않거나, 팟·남은 스택·베팅 금액을 모델이 그대로 담지 못하는 핸드입니다.',
  // (Said by a service from before #587, or one that was not asked for ante hands.)
  ante: '앤티가 있는 핸드입니다. 이런 핸드를 푸는 학습 서비스인지 확인되지 않아 풀지 않습니다. 이 화면을 새로 고치고, 그래도 같으면 학습 서비스를 다시 시작하세요.',
  // A decision asked for with the ranges of a finished preflop solve (#498 PR-C3).
  'no-solved-range': '프리플랍 풀이로 옮길 수 없는 핸드입니다(2인 테이블만. 작은 쪽 스택 15~100BB, 작은 블라인드가 큰 블라인드의 절반, 앤티는 없거나 BB의 10~100%, 트리에 있는 프리플랍 행동과 비슷한 크기, 올인 없음).',
  'preflop-unsolved': '이 핸드의 판을 푼 프리플랍 결과가 아직 없습니다.',
  'preflop-unconverged': '이 판의 프리플랍 풀이가 목표 이득에 닿지 못해 그 레인지로 풀지 않습니다.',
};
/** Why a hand with an ante is not solved where its depth alone rules it out (`depthBb` of its row). */
const depthReason = (depth) => `스택 깊이 때문에 풀지 않습니다(앤티 때문이 아닙니다). 두 사람 가운데 작은 시작 스택이 ${outsideOf(depth, 25, 250)}인데, 기준표의 레인지는 25~250BB만 다룹니다.`;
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
  // (The page's own: a flop solve or its spot is gone, and the flop's place is back to where a spot is made.)
  FLOP_LOST: '이 플랍 풀이나 스팟을 더 쓸 수 없습니다(풀이가 실패했거나, 15분 동안 보지 않아 내려갔거나, 다른 창에서 다른 풀이를 시작했거나, 스팟을 많이 만들었거나, 연구실이 닫혔을 수 있습니다). 폼에 남은 입력으로 스팟을 다시 만들어 주세요(무작위 보드면 새 보드가 나오고, 고친 레인지는 다시 고쳐야 합니다).',
  // (The page's own: the preflop solve a spot was to be made from is no longer held, #498 PR-C3.)
  SOURCE_GONE: '레인지를 가져올 프리플랍 풀이의 결과가 더 없습니다. 프리플랍 탭에서 그 판을 다시 푼 뒤 골라 주세요.',
  THREE_LOST: '이 3인 풀이나 스팟을 더 쓸 수 없습니다(풀이가 실패했거나, 15분 동안 보지 않아 내려갔거나, 다른 창에서 다른 풀이를 시작했거나, 스팟을 많이 만들었거나, 연구실이 닫혔을 수 있습니다). 폼에 남은 입력으로 스팟을 다시 만들어 주세요(무작위 보드면 새 보드가 나오고, 고친 레인지는 다시 고쳐야 합니다).',
  LAB_NOT_READY: '아직 풀고 있습니다. 풀이가 멈춘 뒤에 볼 수 있습니다.',
  LAB_STALE: '풀이가 더 진행되어 이전 내용과 맞지 않습니다. 다시 불러옵니다.',
  LAB_NO_QUESTION: '이번에는 그 자리의 결정이 뽑히지 않았습니다. 다시 시도해 주세요.',
  LAB_QUESTION_GONE: '이 문제는 더 이상 답할 수 없습니다. 다음 문제를 눌러 주세요.',
  LAB_ANSWERED: '이 문제의 답은 이미 받았습니다(다른 창이거나 응답이 끊겼습니다). 다음 문제로 넘어가 주세요.',
  LAB_OCCUPIED: '다른 창에서 연 풀이가 있습니다.',
  LAB_FAILED: '풀이가 실패했습니다. 다시 시도해 주세요.',
  LAB_STUCK: '이전 풀이가 끝난 것을 확인하지 못해 새 풀이를 시작하지 않았습니다. 잠시 뒤에도 같으면 학습 서비스를 다시 시작하면 풀립니다: 터미널에서 node tools/study-service.js stop \'<store 절대 경로>\'를 실행한 뒤 node tools/study-service.js open \'<store 절대 경로>\'로 다시 엽니다. 또는 학습실 페이지를 모두 닫고 그 store에서 게임이 돌지 않는 채로 10분이 지나면 서비스가 스스로 내려가니, 그 뒤 학습실을 다시 엽니다.',
  LAB_RECORD_FAILED: '차트 열람 기록을 쓰지 못해 내용을 보여 주지 않았습니다. 잠시 뒤 다시 시도해 주세요.',
  GRID_LOCKED: '평가·재평가·일반화 연습이 진행 중이라 연구실 내용을 볼 수 없습니다. 그 실행을 마친 뒤 다시 열어 주세요.',
  STUDY_BUSY: '학습실의 연습 상태를 확인할 수 없어 내용을 보여 주지 않았습니다. 학습실에서 현재 상태를 확인해 주세요.',
  LOCKED: '학습 서비스가 바쁩니다. 잠시 뒤 다시 시도해 주세요.',
  USAGE: '요청 형식이 올바르지 않습니다.',
  // (The page's own: a refusal about a flop that came when the flop was not on the screen any more is not said.)
  FLOP_LATE: '플랍 화면을 떠나 있는 동안 거절된 요청이 있습니다. 이유를 보려면 다시 시도해 주세요.',
  THREE_LATE: '3인 스팟 화면을 떠나 있는 동안 거절된 요청이 있습니다. 이유를 보려면 "스팟 풀이" 탭에서 다시 시도해 주세요.',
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
/**
 * A failed request in words. `answer`, when it is the one that failed, may say why (`reason`) and in what numbers, and what was
 * asked for (`asked`: { players, street, tree, takes }, of a request about three players; `takes` as threeTakesText has it).
 */
export const labError = (code, answer = null) => (answer?.code === code ? (answer.asked?.players === 3 ? threeReasonOf(answer) : reasonOf(answer)) : null) ?? ERRORS[code] ?? '요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
// What only a flop is refused for (#445): the shape of its tree, its memory, and what the lab does not do on a flop.
function reasonOf({ code, reason, actions, maxActions, depth, needed, limit }) {
  if (code === 'LAB_TOO_LARGE' && reason === 'shape') {
    const size = Number.isFinite(actions) ? `행동 ${count(actions)}개` : '셀 수 없을 만큼 많은 행동';
    return `이 트리와 스택 깊이${Number.isFinite(depth) ? `(${bb(depth)}BB)` : ''}는 이 연구실이 푸는 플랍의 크기를 넘습니다(${size}, 상한 ${count(maxActions)}개). 더 가벼운 벳 크기 설정이나 얕은 스택을 골라 주세요.`;
  }
  if (code === 'LAB_TOO_LARGE' && reason === 'memory') return `이 풀이에는 메모리 ${bytesLabel(needed)}가 필요한데 한도는 ${limitLabel(limit)}입니다. 메모리 한도를 올리거나 더 가벼운 벳 크기 설정을 골라 주세요.`;
  if (code === 'LAB_SPEC_INVALID' && reason === 'flop-option') return '이 스트리트에서 쓸 수 없는 설정입니다. 스택 깊이와 벳 크기를 확인해 주세요.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'flop-trainer') return '트레이너는 턴·리버 풀이에서만 씁니다.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'flop-hand') return '플랍 풀이에서는 한 패를 가정해 견주지 않습니다.';
  // A solve against a bot (#487).
  if (code === 'LAB_SPEC_INVALID' && reason === 'exploit') return '이 연구실이 아는 봇이 아닙니다. 목록에서 골라 주세요.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'exploit-spot') return LAB_BOT_SPOT_KO;
  if (code === 'LAB_TOO_LARGE' && reason === 'policy-calls') return '이 트리에서는 봇 정책을 너무 많이 불러야 합니다. 더 가벼운 벳 크기 설정을 골라 주세요.';
  // (#445 PR-D: an equity that would take too long, and a tournament spot's inputs as the service refused them.)
  if (code === 'LAB_SPEC_INVALID' && reason === 'equity-cost') {
    return `이 노드의 에퀴티는 계산이 오래 걸려(약 ${durationLabel(needed)}, 한도 ${durationLabel(limit)}) 보이지 않습니다. 다른 보기는 그대로 쓸 수 있습니다.`;
  }
  if (code === 'LAB_SPEC_INVALID' && reason === 'icm-stacks') return '좌석별 스택이 맞지 않습니다. 두 사람 가운데 작은 스택이 시작 스택과 같아야 하고, 다른 자리도 블라인드·앤티를 낼 수 있어야 합니다.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'icm-payouts') return '상금 구조를 이 인원에 쓸 수 없습니다. 입상 자리 수와 지분(합 10000)을 확인해 주세요.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'icm-chip') return '승자 독식은 칩 EV와 같습니다. 칩 EV를 고르거나 다른 상금 구조를 골라 주세요.';
  if (code === 'LAB_SPEC_INVALID' && reason === 'icm-flat') return '이 상금 구조에서는 상금 가치가 칩에 따라 달라지지 않아 토너먼트($EV)로 풀 수 없습니다.';
  // (#498 PR-C3: an end of a preflop solve that no spot is made from.)
  if (code === 'LAB_SPEC_INVALID' && Object.hasOwn(PREFLOP_SOURCE_REASONS_KO, reason)) return PREFLOP_SOURCE_REASONS_KO[reason];
  if (code === 'LAB_SPEC_INVALID' && reason === 'depth') return '프리플랍과 앞 스트리트의 행동 뒤에 남는 스택이 없습니다. 시작 스택을 늘려 주세요.';
  // Locks set by hand and an opponent's observed tendencies (#487 PR-C).
  const own = LOCK_REASONS_KO[`${code}:${reason}`];
  if (own) return own;
  return null;
}
const PREFLOP_SOURCE_REASONS_KO = {
  'preflop-icm': '상금 구조(ICM)로 푼 프리플랍 결과의 레인지로는 아직 스팟을 만들지 않습니다. 칩 EV로 푼 결과에서 골라 주세요.',
  'preflop-end': '두 좌석이 플랍에 가는 자리가 아닙니다. 세 좌석이 가는 플랍은 풀지 않습니다.',
  'preflop-unconverged': '이 프리플랍 풀이는 목표 이득에 닿지 못했습니다. 그 레인지로는 스팟을 만들지 않습니다.',
  'preflop-line': '림프 팟은 먼저 벳하는 쪽을 정할 근거가 없어, 이전 라인은 체크-체크만 고를 수 있습니다.',
};
const LOCK_REASONS_KO = {
  'LAB_SPEC_INVALID:lock-bot': '봇 공략 풀이에는 노드를 직접 고정하지 않습니다. 봇 없이 푼 풀이에서 고정해 주세요.',
  'LAB_SPEC_INVALID:lock-spot': '노드 고정은 칩 EV로 푼 턴·리버 풀이에서만 씁니다(플랍·토너먼트 스팟은 고정하지 않습니다).',
  'LAB_SPEC_INVALID:locks': '고정할 노드나 빈도가 올바르지 않습니다. 빈도의 합이 100%인지, 한 번에 한 노드만 새로 고정하는지 확인해 주세요.',
  'LAB_SPEC_INVALID:lock-blocking': '두 레인지가 이 보드에서 서로 거의 다 막혀 노드를 고정해 풀 수 없습니다. 레인지나 보드를 바꿔 주세요.',
  'LAB_SPEC_INVALID:lock-unreached': '이 노드에 오는 패가 없어 고정할 전략을 만들 수 없습니다. 다른 노드를 골라 주세요.',
  'LAB_STALE:lock-basis': '고정하려던 풀이가 그사이 바뀌었습니다(다른 창에서 바꿨거나 더 풀었거나 다시 시작했습니다). 지금 풀이를 보고 다시 고정해 주세요.',
  'LAB_TOO_LARGE:locks': '고정한 노드나 숫자가 너무 많습니다(노드 64개, 숫자 65,536개까지). 고정을 몇 개 풀어 주세요.',
  'LAB_SPEC_INVALID:tendency': '고른 좌석이나 게임이 올바르지 않습니다. 목록에서 다시 골라 주세요.',
  'LAB_SPEC_INVALID:tendency-seat': '그 게임에 그 좌석이 없거나 내 좌석입니다. 상대 좌석만 고를 수 있습니다.',
  'LAB_SPEC_INVALID:tendency-running': '게임이 진행 중이라 그 게임의 행동을 세지 않습니다. 게임을 멈추거나 끝낸 뒤 다시 읽어 주세요.',
  'LAB_TOO_LARGE:tendency-size': '고른 게임의 기록이 너무 커서 한 번에 읽을 수 없습니다. 게임을 줄여 주세요.',
};

// ---- locks set by hand and observed tendencies (#487 PR-C) ----------------------------------------------------
/** What a solve with locks set by hand is, and is not. */
export const LAB_LOCK_HONESTY_KO = '직접 고정한 노드가 있는 풀이입니다. 고정은 강도 순으로 채워 블러프가 없고, 빈도는 고정할 때 풀이의 도달 기준입니다. 최적 대응은 착취 전략이라 상대가 바뀌면 손해일 수 있습니다.';
/** How many decisions a solve may hold locked by hand (the lab's limit, training/solver/locks.js `LOCK_LIMITS.nodes`; the route
 * refuses a longer list for its form). */
export const LAB_LOCK_NODES = 64;
/** What the lock of a node says when the solve on screen holds as many locks as it may. */
export const LAB_LOCK_FULL_KO = `고정은 노드 ${LAB_LOCK_NODES}개까지입니다. 이 노드를 고정하려면 다른 고정을 먼저 풀어 주세요.`;
/** What a decision of the host's in a played hand says when it is locked by hand (design 4.5): it is not compared. */
export const LAB_LOCK_UNGRADED_KO = '고정한 노드는 채점하지 않습니다. 이 결정의 전략은 풀어서 나온 것이 아니라 직접 정한 것이라 내 선택과 견주지 않습니다.';
/** What a decision whose strategy was set by hand says of itself (`basis`: the iterations of the solve it was made from, when known), or ''. */
export function manualNodeLine(node, basis = null) {
  if (!node?.locked) return '';
  const from = Number.isSafeInteger(basis) && basis > 0 ? `반복 ${count(basis)}회 풀이` : '고정할 때 풀이';
  return `직접 정한 고정입니다: 강도 순으로 채워 블러프가 없습니다. 빈도는 ${from}의 도달 기준입니다.`;
}
/** What an exact best response to locks set by hand found (a content answer's `exploit`), in lines. */
export function manualSummaryLines(exploit, positions = null) {
  if (!exploit || exploit.method !== 'best-response' || !Number.isFinite(exploit.value)) return [];
  const who = positions?.[exploit.hero] ?? (exploit.hero === 0 ? '먼저 행동하는 쪽' : '나중에 행동하는 쪽');
  return [
    `한쪽의 결정을 모두 고정해 다른 쪽(${who})의 정확한 최적 대응을 풀었습니다.`,
    `최적 대응 값: 쌍당 ${bb(exploit.value)}BB`,
    '최적 대응은 착취 전략이라 상대가 바뀌면 손해일 수 있습니다.',
  ];
}
/**
 * A node's overall frequencies as percentages with one decimal that sum to exactly 100.0 (the largest remainder
 * method, in tenths). Null when there are none.
 */
export function lockPercents(shares) {
  if (!Array.isArray(shares) || shares.length === 0 || !shares.every((x) => Number.isFinite(x) && x >= 0)) return null;
  const sum = shares.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return null;
  const tenths = shares.map((x) => (x / sum) * 1000);
  const floors = tenths.map(Math.floor);
  let left = 1000 - floors.reduce((a, b) => a + b, 0);
  const order = tenths.map((x, a) => [x - floors[a], a]).sort((x, y) => y[0] - x[0] || x[1] - y[1]);
  for (const [, a] of order) { if (left <= 0) break; floors[a] += 1; left -= 1; }
  return floors.map((x) => x / 10);
}
/** How far from 100 the percentages a lock is sent with may sum. */
export const LOCK_PERCENT_SLACK = 0.05;
/**
 * The frequencies a lock is sent with, from the percentages typed: each in [0, 100], summing to 100 within
 * LOCK_PERCENT_SLACK, each divided by the sum. { frequencies } or { error } in words.
 */
export function lockFrequencies(texts) {
  const values = texts.map((text) => (typeof text === 'number' ? text : String(text ?? '').trim() === '' ? NaN : Number(text)));
  if (!values.every((x) => Number.isFinite(x) && x >= 0 && x <= 100)) return { error: '각 행동의 빈도를 0에서 100 사이의 숫자로 적어 주세요.' };
  const sum = values.reduce((a, b) => a + b, 0);
  if (!(Math.abs(sum - 100) <= LOCK_PERCENT_SLACK)) return { error: `빈도의 합이 100%여야 합니다(지금 ${Math.round(sum * 100) / 100}%).` };
  return { frequencies: values.map((x) => x / sum) };
}
const AGGRESSIVE = new Set(['bet', 'raise', 'allin']);
/**
 * Which of the observed situations a decision is (#487 PR-C design 4.7): facing a bet, the first action of its street (the
 * spot's first decision, or the first after a card), or checked to. `path` is the node's path on the tree.
 */
export function situationOf(node, path) {
  if (node.toCall > 0) return 'facing';
  return path.length === 0 || typeof path.at(-1) === 'string' ? 'first' : 'checkedTo';
}
/** The least sample a tendency is used at. */
export const TENDENCY_MIN = 20;
/**
 * The percentages an observed tendency fills a lock's inputs with (design 4.7), for a decision `node` at `path`: the
 * situation's heads-up count when it has TENDENCY_MIN samples, else all of them (multiway included), else nothing. Folds,
 * calls and checks go to the same action; the share of bets and raises is divided evenly among the node's aggressive
 * actions. A share with no action of the node to go to fills nothing. { percents, scope: 'headsUp' | 'all', cell } or
 * { error } in words.
 */
export function tendencyFill(tendency, node, path) {
  const situation = situationOf(node, path);
  const cells = tendency?.streets?.[node.street]?.[situation];
  if (!cells) return { error: '이 스트리트와 상황의 관측이 없습니다.' };
  const scope = cells.headsUp?.n >= TENDENCY_MIN ? 'headsUp' : cells.all?.n >= TENDENCY_MIN ? 'all' : null;
  if (!scope) return { error: `관측이 ${TENDENCY_MIN}번보다 적어(헤즈업 ${count(cells.headsUp?.n ?? 0)}번, 전체 ${count(cells.all?.n ?? 0)}번) 채우지 않았습니다.` };
  const cell = cells[scope];
  const shares = new Array(node.actions.length).fill(0);
  const aggressive = node.actions.map((action, a) => (AGGRESSIVE.has(action.kind) ? a : -1)).filter((a) => a >= 0);
  for (const [kind, row] of Object.entries(cell.actions ?? {})) {
    const share = row?.share ?? 0;
    if (!(share > 0)) continue;
    if (kind === 'bet' || kind === 'raise') {
      if (aggressive.length === 0) return { error: `관측한 ${kind === 'bet' ? '벳이' : '레이즈가'} 갈 행동이 이 노드에 없어 채우지 않았습니다.` };
      for (const a of aggressive) shares[a] += share / aggressive.length;
      continue;
    }
    const a = node.actions.findIndex((action) => action.kind === kind);
    if (a < 0) return { error: `관측한 ${{ fold: '폴드가', call: '콜이', check: '체크가' }[kind] ?? kind} 갈 행동이 이 노드에 없어 채우지 않았습니다.` };
    shares[a] += share;
  }
  const percents = lockPercents(shares);
  if (!percents) return { error: '관측한 빈도가 없어 채우지 않았습니다.' };
  return { percents, scope, cell };
}
const SITUATIONS_KO = { first: '첫 행동', checkedTo: '체크를 받음', facing: '베팅을 마주함' };
const TENDENCY_ACTIONS_KO = { fold: '폴드', call: '콜', raise: '레이즈', check: '체크', bet: '벳' };
/** An observed tendency as rows to show: street, situation, scope, sample, and each action's share with its interval. */
export function tendencyRows(tendency) {
  const rows = [];
  for (const street of ['flop', 'turn', 'river']) {
    for (const situation of ['first', 'checkedTo', 'facing']) {
      for (const scope of ['headsUp', 'all']) {
        const cell = tendency?.streets?.[street]?.[situation]?.[scope];
        if (!cell) continue;
        const actions = Object.entries(cell.actions ?? {}).map(([kind, row]) => (row.share === null ? `${TENDENCY_ACTIONS_KO[kind] ?? kind} —`
          : `${TENDENCY_ACTIONS_KO[kind] ?? kind} ${pct(row.share, 0)}(${pct(row.low, 0)}–${pct(row.high, 0)})`));
        rows.push({ street: streetLabel(street), situation: SITUATIONS_KO[situation], scope: scope === 'headsUp' ? '헤즈업' : '멀티웨이 포함',
          n: cell.n, low: cell.n < TENDENCY_MIN, actions: actions.join(' · ') });
      }
    }
  }
  return rows;
}
/** What an observed tendency is, in words. */
export const LAB_TENDENCY_NOTE_KO = '고른 상대 좌석의 공개된 행동만 센 빈도입니다(카드·쇼다운은 쓰지 않습니다). 괄호는 95% 윌슨 구간이고, 20번보다 적게 본 칸은 채우기에 쓰지 않습니다. 채운 값은 입력일 뿐이니 고친 뒤 고정해도 됩니다.';
/** Errors after which the lab's content must come off the screen. */
export const hidesContent = (code) => code === 'GRID_LOCKED' || code === 'STUDY_BUSY';
/** Errors after which the same request can simply be made again. */
export const retryable = (code) => code === 'LOCKED' || code === 'LAB_BUSY' || code === 'LAB_RECORD_FAILED' || code === 'LAB_NO_QUESTION';
export const LAB_STALLED_KO = '풀이의 상태를 확인하지 못해 읽기를 멈췄습니다. "진행 상태 다시 보기"를 눌러 주세요.';
export const LAB_NOTHING_SOLVED_KO = '한 번도 반복하지 않고 멈춘 풀이입니다. "더 풀기"를 누르면 이어서 풉니다.';
/** Errors that mean the service itself is gone (another address or token may be needed). */
export const serviceLost = (code) => code === 'CONNECTION' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN';

/**
 * An amount rounded to `places` decimals: the one rounding of every amount on the page, the half away from zero on both sides. A
 * half is a half although the number that carries it is a hair less (4.225 times a hundred is 422.49999999999994).
 */
const rounded = (value, places = 2) => { const unit = 10 ** places; return Math.sign(value) * Math.round(Number((Math.abs(value) * unit).toFixed(6))) / unit; };
/** An amount in big blinds as it is shown: two decimals at most. */
export const bb = (value) => (Number.isFinite(value) ? `${rounded(value)}` : '—');
/** A value of the solve, always with two decimals: `+1.50` where its sign is said (`sign`), `1.50` where it is not. */
export const evText = (value, { sign = false, none = '값 없음' } = {}) => (Number.isFinite(value) ? `${value < 0 ? '-' : sign ? '+' : ''}${Math.abs(rounded(value)).toFixed(2)}` : none);
/**
 * An amount that two decimals may say nothing of (a grade's gap, what a tournament pot is worth to a short stack), with its
 * unit: two decimals, three where two would round it to nothing, and "less than a thousandth" below that.
 */
export const fineAmount = (value, unit) => {
  if (!Number.isFinite(value)) return '—';
  if (value === 0 || rounded(value) !== 0) return `${bb(value)}${unit}`;
  const third = rounded(value, 3);
  return third !== 0 ? `${third}${unit}` : `0.001${unit} 미만`;
};
/** One that was rounded to thousandths before it came here (the service's gaps): under a hundredth it is said as it is, for rounding it again could double it. */
const roundedAmount = (value, unit) => (value < 0.01 && rounded(value, 3) !== 0 ? `${value}${unit}` : fineAmount(value, unit));
export const pct = (share, digits = 0) => (Number.isFinite(share) ? `${(share * 100).toFixed(digits)}%` : '—');
/**
 * An amount in big blinds that a sentence says is outside `low` to `high`: with as many decimals as it takes not to read as one
 * inside. One that came here rounded to the very bound is said to be under it, or over it.
 */
const outsideOf = (value, low, high) => {
  if (!Number.isFinite(value)) return `${bb(value)}BB`;
  if (value === low) return `${bb(value)}BB 미만`;
  if (value === high) return `${bb(value)}BB 초과`;
  let places = 2;
  if (value < low || value > high) while (rounded(value, places) >= low && rounded(value, places) <= high) places += 1;
  return `${rounded(value, places)}BB`;
};
const topic = (text) => `${text}${text.endsWith('미만') ? '은' : '는'}`;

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
 * label. `mode` is 'strategy' (the acting range) or 'opponent' (who it faces; of three players, the range `rows` of the seat
 * `name`).
 */
export function matrixModel(node, mode = 'strategy', { rows = node.opponent, name = '상대' } = {}) {
  const slots = actionSlots(node.actions);
  const classes = new Map((mode === 'opponent' ? rows : node.classes).map((row) => [row.cls, row]));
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
        cells.push({ cls, row, col, present: true, weight, segments: [], label: `${cls}: ${name} 레인지의 ${pct(entry.share, 1)}` });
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

// How a solve ended, as its status says it.
const ENDED = { goal: '목표 도달', target: '반복 완료', deadline: '시간 한도', stopped: '중지함' };
/** Of a played hand solved for the prizes: how close it is, and how it ended, are said with its result alone (`accuracyLine`). */
const LAB_PRIZE_UNTOLD_KO = '정확도는 결과와 함께 보입니다';
/**
 * One line on where a solve stands (`stopping`: it was asked to stop and has not answered; its `limitMs`, what its time may come
 * to, is said of a flop's; `untold`: it is a played hand's for the prizes).
 */
export function solveLine(solve, { stopping = false, untold = false } = {}) {
  if (!solve) return '';
  if (solve.state === 'failed') return '풀이가 실패했습니다.';
  if (stopping) return '멈추는 중입니다. 진행 중인 반복이 끝나면 멈춥니다.';
  if (solve.state === 'unseen') return LAB_FLOP_UNSEEN_KO;
  if (solve.state === 'starting') return '풀이를 시작하는 중입니다. 메모리를 잡고 스레드를 준비합니다.';
  if (solve.players === 3) return threeSolveLine(solve);
  // (A tournament spot's is the mean of the two players' shares, each of what the starting pot is worth to that player: both are said.)
  const shares = solve.icm?.gainShares;
  const gap = untold ? LAB_PRIZE_UNTOLD_KO : solve.exploitabilityShare == null ? '측정 전' : Array.isArray(shares) && shares.length === 2
    ? `균형까지 두 사람 몫의 평균 ${pct(solve.exploitabilityShare, 2)}(각 ${pct(shares[0], 2)}·${pct(shares[1], 2)})` : `균형까지 팟의 ${pct(solve.exploitabilityShare, 2)}`;
  if (solve.running || solve.state === 'running') return `푸는 중 · 반복 ${solve.iteration ?? 0}/${solve.target ?? '?'} · ${gap}${Number.isFinite(solve.limitMs) ? timeLeft(solve) : ''}`;
  if (untold) return `끝났습니다 · 반복 ${solve.iteration} · ${gap}`;
  const why = ENDED[solve.stopped] ?? '완료';
  return `${why} · 반복 ${solve.iteration} · ${gap}${solve.converged ? '' : ' · 덜 풀림'}`;
}

// How long a solve has taken of what it may take, and how long the iterations left take at the pace of those made: at
// most, as it ends sooner when it reaches its goal, and is stopped when its time is over. (`pace`: words that say so.)
function timeLeft({ elapsedMs, iteration, target, limitMs }, pace = '') {
  if (!Number.isFinite(elapsedMs)) return '';
  // (Its time is over, and the iteration in hand is not.)
  if (elapsedMs > limitMs) return ` · ${durationLabel(elapsedMs)}`;
  const spent = ` · ${durationLabel(elapsedMs)}/${durationLabel(limitMs)}`;
  if (!(iteration > 0) || !Number.isFinite(target)) return spent;
  return `${spent} · ${pace}길어야 ${durationLabel(Math.min((target - iteration) * (elapsedMs / iteration), limitMs - elapsedMs))} 남음`;
}

/** What "the solve's distance from equilibrium" means, said next to the number. */
export const EXPLOITABILITY_NOTE_KO = '균형까지의 거리는 이 풀이 전체(레인지 평균)의 수치입니다. 개별 손패 값의 오차 한계가 아닙니다.';

/** Whether the spot is of a played hand with a big-blind ante (#587): solved with the ranges of a chart that knows none. */
export const playedAnte = (context) => context.origin === 'replay' && (context.ranges?.projection ?? []).includes('ante');
/** The spot in one paragraph: who, where, how much, and where the ranges come from. */
export function spotLines(spec, context) {
  if (fromSolve(context)) return solvedSpotLines(spec, context);
  const lines = [];
  const where = context.positions ? `${context.positions[0]}(먼저 행동) 대 ${context.positions[1]}` : '';
  lines.push(`${context.seated}인 · ${potTypeLabel(context.potType)} · ${where} · ${streetLabel(spec.street)}`);
  lines.push(`시작 팟 ${bb(spec.pot)}BB${playedAnte(context) ? '(BB 앤티 포함)' : ''} · 남은 스택 ${bb(spec.stack)}BB · ${context.tree === 'custom' ? customTreeLabel(spec.tree) : treeLabel(context.tree)}`);
  if (Number.isFinite(context.depth)) lines.push(`시작 스택 ${bb(context.depth)}BB${context.depth === 100 ? '' : ' · 레인지는 100BB 기준표 그대로입니다(얕은 스택의 실제 레인지는 다릅니다)'}`);
  if (context.origin === 'preset' && context.lines.length) lines.push(`이전 라인: ${context.lines.map((entry) => `${streetLabel(entry.street)} ${lineLabel(entry.line)}`).join(', ')}`);
  const estimated = '기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정)';
  const edited = Array.isArray(context.edited) ? context.edited : [false, false];
  const who = (side) => context.positions?.[side] ?? (side === 0 ? '먼저 행동하는 쪽' : '나중에 행동하는 쪽');
  const notes = [edited[0] && edited[1] ? '레인지: 두 쪽 모두 직접 고침'
    : edited[0] || edited[1] ? `레인지: ${[0, 1].map((side) => `${who(side)} ${edited[side] ? '직접 고침' : estimated}`).join(' · ')}`
      : `레인지: ${estimated}`];
  const projection = context.ranges?.projection ?? [];
  if (projection.includes('depth')) notes.push(`스택 깊이 ${topic(outsideOf(context.ranges.depthBb, 80, 150))} 기준표 범위(80~150BB) 밖이라 투영입니다`);
  if (projection.includes('open-size')) notes.push(`오픈 ${topic(outsideOf(context.openBb, 2, 3))} 기준표 크기(2~3BB) 밖이라 투영입니다`);
  if (projection.includes('3bet-size')) notes.push(`3벳 ${topic(outsideOf(context.threeBetBb, 6, 12))} 기준표 크기(6~12BB) 밖이라 투영입니다`);
  lines.push(notes.join(' · '));
  return lines;
}

// ---- ranges from a finished preflop solve (#498 PR-C3, DESIGN §14.4.6) --------------------------------------------------
// A spot whose ranges come from the chart and one whose ranges come from a solve are told apart by the context the service made, and every
// sentence on the page that says where ranges come from, what is recorded or what the ranges are fitted to is read from `rangeSourceTexts`.
const fromSolve = (context) => context?.ranges?.source === 'preflop-solver';
/** The game a solve's ranges are of, in the form preflopSetupLabel and abstractionLine read a summary (chip EV: no other solve is a source). */
const solvedGame = ({ seats, stacksBb, anteBbPercent, abstraction }) => ({ seats, stacksBb, anteBbPercent, abstraction, positions: preflopPositions(seats), utility: { kind: 'chip' } });
const sideNames = (context) => [0, 1].map((side) => context.positions?.[side] ?? (side === 0 ? '먼저 행동하는 쪽' : '나중에 행동하는 쪽'));
const RAISE_NAMES = { 'open-size': '오픈', '3bet-size': '3벳', '4bet-size': '4벳' };
/** Whether `chips` of a big blind of `blind` are not the `solved` big blinds (whole hundredths) of the solve: in whole numbers, for a quotient of large chips can be the same. */
const differs = (chips, blind, solved) => BigInt(chips) * 100n !== BigInt(Math.round(solved * 100)) * BigInt(blind);
/** Such a size beside the solve's: rounded once (the half up), in whole numbers, to four places or to as many as tell the two apart. */
function apart(chips, blind, solved) {
  const one = BigInt(blind);
  for (let places = 4, unit = 10_000n; ; places += 1, unit *= 10n) {
    const told = (2n * BigInt(chips) * unit + one) / (2n * one);
    const text = `${told / unit}.${String(told % unit).padStart(places, '0')}`.replace(/\.?0+$/, '');
    if (text !== bb(solved)) return `실제 ${text}BB, 푼 판 ${bb(solved)}BB`;
  }
}
/**
 * What of a played hand was not as it was solved: the stacks and each raise, with both sizes, and that the pot or what was behind as the flop came was
 * another. Of those two the solve's are said alone: the hand's own are the spot's, said as every spot's are, and are not said again in another rounding.
 */
function playedLines({ played }) {
  if (!played) return [];
  const { blind, stacks, raises, pot, behind } = played;
  const lines = [];
  const others = (list, nameOf) => list.filter((one) => differs(one.chips, blind, one.solved)).map((one) => `${nameOf(one)} ${apart(one.chips, blind, one.solved)}`);
  const started = others(stacks, ({ position }) => position);
  if (started.length) lines.push(`시작 스택: ${started.join(' · ')}`);
  const raised = others(raises, ({ name }) => RAISE_NAMES[name] ?? name);
  if (raised.length) lines.push(`프리플랍 크기: ${raised.join(' · ')}`);
  if ([pot, behind].some((one) => differs(one.chips, blind, one.solved))) lines.push(`플랍에 들어갈 때의 팟·남은 스택이 푼 판(팟 ${bb(pot.solved)}BB·남은 스택 ${bb(behind.solved)}BB)과 다릅니다. 팟과 스택은 실제 값으로 풀고 레인지만 푼 판에서 가져왔습니다`);
  return lines;
}
function solvedSpotLines(spec, context) {
  const { ranges } = context;
  const [first, second] = sideNames(context);
  const lines = [`${context.seated}인 · ${potTypeLabel(context.potType)} · ${first}(먼저 행동) 대 ${second} · ${streetLabel(spec.street)}`,
    `시작 팟 ${bb(spec.pot)}BB · 남은 스택 ${bb(spec.stack)}BB · ${context.tree === 'custom' ? customTreeLabel(spec.tree) : treeLabel(context.tree)}`];
  if (Number.isFinite(context.depth)) lines.push(`시작 스택 ${bb(context.depth)}BB(두 좌석 가운데 작은 쪽)`);
  if (context.lines?.length) lines.push(`이전 라인: ${context.lines.map((entry) => `${streetLabel(entry.street)} ${lineLabel(entry.line)}`).join(', ')}`);
  const edited = Array.isArray(context.edited) ? context.edited : [false, false];
  const solved = '프리플랍 풀이의 결과';
  lines.push(edited[0] && edited[1] ? '레인지: 두 쪽 모두 직접 고침' : edited[0] || edited[1] ? `레인지: ${[first, second].map((who, side) => `${who} ${edited[side] ? '직접 고침' : solved}`).join(' · ')}` : `레인지: ${solved}`);
  lines.push(`푼 판: ${preflopSetupLabel(solvedGame(ranges))}`, `프리플랍 행동: ${preflopHistoryLine(ranges.history, preflopPositions(ranges.seats))}`, ...playedLines(ranges));
  // (Of what was edited nothing of this is so.)
  const taken = [first, second].filter((_, side) => !edited[side]);
  if (taken.length === 2) lines.push(ranges.method ? '두 레인지는 플랍 이후의 공개 행동으로 다시 어림한 상대적인 무게입니다(보정되지 않은 휴리스틱이며, 푼 플랍 전략이 아닙니다)' : '레인지의 무게는 그 풀이에서 각 패가 플랍까지 온 비율 그대로입니다');
  if (taken.length === 1) lines.push(ranges.method ? `${taken[0]}의 레인지는 플랍 이후의 공개 행동으로 다시 어림한 상대적인 무게입니다(보정되지 않은 휴리스틱이며, 푼 플랍 전략이 아닙니다)` : `${taken[0]}의 레인지의 무게는 그 풀이에서 각 패가 플랍까지 온 비율 그대로입니다`);
  if (ranges.seats > 2) lines.push(`${['', '옮긴 레인지와 ', '옮긴 두 레인지와 '][taken.length]}포스트플랍 풀이에는 접은 좌석의 카드 제거를 반영하지 않습니다(두 레인지 사이의 카드는 셉니다)`);
  return lines;
}
export const LAB_SOLVED_HONESTY_KO = '이 풀이는 입력한 레인지와 벳 크기만 있는 단순화한 게임의 균형 근사입니다. 레인지는 프리플랍 풀이의 결과에서 왔고(그 풀이의 단순화는 스팟 요약에 하나씩 적습니다. 레인지 편집으로 고쳤다면 직접 고친 값), 실제 상대는 이대로 플레이하지 않습니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가에 들어가지 않습니다.';
export const LAB_SOLVED_LIST_KO = '아래 목록에서는 프리플랍 풀이의 레인지로 풀 수 있습니다.';
/** The help items that speak of the chart, as they read while a spot of a solve is on screen: { id of the item: [its name, its text] }. */
const SOLVED_HELP = Object.freeze({
  'help-post-solve': ['풀이', ': 고른 벳 크기만 있는 2인 게임을 반복 계산(CFR)으로 푼 근사 균형입니다. 이 스팟의 두 레인지는 프리플랍 탭에서 끝난 풀이가 그 자리까지 데려온 것입니다(플랍은 그대로, 턴·리버는 플랍 이후의 공개 행동으로 다시 어림한 것. 레인지 편집으로 고쳤다면 그 레인지). 세 명 이상이 남은 팟은 풀지 않습니다.'],
  'help-post-edit': ['레인지 편집', ': "스팟 풀이" 탭에서 두 시작 레인지를 13×13 격자로 고쳐 새 스팟으로 풀 수 있습니다. 한쪽만 고치면 다른 쪽은 고치기 전 그대로입니다. 고친 레인지는 저장되지 않고(새로고침하면 사라집니다), 편집기를 열어도 아무것도 기록하지 않습니다.'],
  'help-post-mine': ['내 핸드', ': 프리플랍 풀이의 레인지로는 2인 테이블의 플랍·턴·리버 결정을 풉니다(림프 팟부터 4벳 팟까지, 앤티가 있어도 됩니다). 그 핸드의 스택과 앤티로 푼 프리플랍 결과가 있어야 하고, 없으면 그 판부터 풀 수 있습니다. 상대의 실제 패는 쓰지 않습니다. 토너먼트 핸드도 칩 EV로 풉니다. 내 패가 그 레인지에 없으면 그 패가 이후를 스스로 가장 좋게 플레이한다고 가정한 가상 비교로 표시합니다(업데이트 뒤 학습 서비스를 아직 다시 시작하지 않았다면 플랍에서는 견주지 않고 그 결정의 레인지 노드를 보입니다).'],
  'help-record': ['기록', ': 연구실은 점수·목표·복습·학습 효과 평가·플레이 리포트에 아무것도 넣지 않습니다. 이 스팟은 기준표의 레인지를 쓰지 않으므로 열람도 트레이너의 답도 남기지 않습니다(답은 이 창에서만 셉니다). 평가·재평가·일반화 연습이 진행 중일 때는 연구실의 내용을 볼 수 없습니다.'],
});
/**
 * Everything the page says of where the ranges of the spot on screen come from: { solved, lines, simplified, honesty, caveat, editedNote, kept, help }.
 * `lines` is the spot's summary, `simplified` a sentence for each simplification of the preflop solve (under a head of their own), `caveat` the
 * notice that the chart is of another depth (null where it is not the chart's), `kept` what becomes of a trainer answer (null: as the service
 * said), `help` the help items to say otherwise (null: as the page has them). No context, or the chart's: the texts there always were.
 */
export function rangeSourceTexts(context = null, spec = null) {
  const lines = context === null || spec === null ? [] : spotLines(spec, context);
  if (!fromSolve(context)) return { solved: false, lines, simplified: [], honesty: LAB_HONESTY_KO, caveat: LAB_RANGE_CAVEAT_KO, editedNote: LAB_EDITED_NOTE_KO, kept: null, help: null };
  const edited = Array.isArray(context.edited) ? context.edited : [false, false];
  const names = sideNames(context);
  const game = solvedGame(context.ranges);
  return { solved: true, lines, simplified: (context.ranges.abstraction ?? []).map((label) => abstractionLine(label, game)), honesty: LAB_SOLVED_HONESTY_KO, caveat: null,
    editedNote: edited[0] && edited[1] ? '이 풀이는 직접 고친 두 레인지 기준입니다. 프리플랍 풀이의 결과나 실제 상대의 레인지가 아닙니다.'
      : `${names[edited[0] ? 0 : 1]}의 레인지는 직접 고친 값이고, ${names[edited[0] ? 1 : 0]}의 레인지는 프리플랍 풀이의 결과입니다. 실제 상대의 레인지가 아닙니다.`,
    kept: LAB_WINDOW_ONLY_KO, help: SOLVED_HELP };
}
/** The end of a solve a spot is to be made from, as the form says it: { stacksBb, …, history, seats, pot, behind }. */
export function solvedSourceLines(source) {
  return [`레인지: 프리플랍 풀이의 결과 · ${preflopSetupLabel(solvedGame(source))}`, `프리플랍 행동: ${preflopHistoryLine(source.history, preflopPositions(source.seats))} · 팟 ${bb(source.pot)}BB · 남은 스택 ${bb(source.behind)}BB`];
}
/** What follows an action of a preflop node that ends the play before the flop, by its end (`{ seats, pot, behind }`): the words, and whether a spot can be made of it. */
export function preflopEndView(end, summary) {
  if (!end) return { text: '여기서 끝', offered: false };
  const offered = end.seats === 2 && summary?.converged === true && !preflopUnits(summary).icm;
  const why = offered ? '' : end.seats !== 2 ? ' · 세 좌석이 가는 플랍은 풀지 않습니다' : preflopUnits(summary).icm ? ' · 상금 구조로 푼 결과에서는 아직 플랍을 풀지 않습니다' : ' · 목표 이득에 닿지 못한 결과에서는 플랍을 풀지 않습니다';
  return { text: `플랍으로 · 팟 ${bb(end.pot)}BB · 남은 스택 ${bb(end.behind)}BB${why}`, offered };
}

// ---- the flop -------------------------------------------------------------------------------------------------
export const LAB_FLOP_LOCKED_KO = '측정 실행 중에는 플랍 풀이를 보이지 않습니다. 그 실행이 끝나면 다시 보입니다.';
export const LAB_FLOP_ELSEWHERE_KO = '플랍 풀이의 상태는 "스팟 풀이" 탭에서 봅니다.';
export const LAB_FLOP_UNSEEN_KO = '풀이의 상태를 다시 확인하고 있습니다.';
export const LAB_FLOP_STALLED_KO = '풀이의 상태를 알지 못합니다.';
export const LAB_FLOP_UNSOLVED_KO = '"풀기"를 누르면 이 스팟을 풉니다.';
// What solving a flop spot takes was not told: it is solved only once it is (`flopStartable`, lab.js).
export const LAB_FLOP_ESTIMATE_AGAIN_KO = '이 풀이에 드는 메모리를 확인해야 풀 수 있습니다. "다시 계산"을 눌러 주세요.';
export const LAB_FLOP_STREET_NOTE_KO = '플랍은 "스팟 풀이" 탭에서만 씁니다. 트레이너에는 턴이나 리버를 골라 주세요.';
export const LAB_FLOP_NO_TRAINER_KO = '지금 만들어 둔 것은 플랍 스팟입니다. "스팟 풀이" 탭에서 봅니다. 트레이너는 턴·리버 풀이에서만 씁니다.';
const count = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '—');
// Bytes in the binary units memory is sold in. What is needed is never said smaller than it is, nor a limit larger.
function bytesText(bytes, round) {
  if (!Number.isFinite(bytes)) return '—';
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${(round(gib * 10) / 10).toFixed(1)}GB` : `${round(bytes / 1024 ** 2)}MB`;
}
export const bytesLabel = (bytes) => bytesText(bytes, Math.ceil);
export const limitLabel = (bytes) => bytesText(bytes, Math.floor);
/** A duration to the second, or to the tenth of one below ten. */
export function durationLabel(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}초`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}초` : seconds % 60 === 0 ? `${minutes}분` : `${minutes}분 ${seconds % 60}초`;
}
const sizesLabel = (sizes) => (sizes.length ? `${sizes.map((size) => Number((size * 100).toFixed(2))).join('/')}%` : '없음');
export const customTreeLabel = (tree) => `직접 정한 크기 · 벳 ${sizesLabel(tree.bet)}, 레이즈 ${sizesLabel(tree.raise)}(${tree.maxRaises}회)`;
/** What a solve of the flop spot takes, line by line: `fits` says whether it may be started, the last line why not. */
export function flopEstimateLines(estimate) {
  const lines = [`필요한 메모리 ${bytesLabel(estimate.bytes)} · 한도 ${limitLabel(estimate.limit)} · 스레드 ${estimate.threads}개`,
    `행동 ${count(estimate.actions)}개(상한 ${count(estimate.maxActions)}개) · 반복 한 번에 약 ${durationLabel(estimate.perIterationMs)}`];
  if (!estimate.fits) lines.push(`스레드 하나로도 메모리 한도를 넘어 풀 수 없습니다(필요 ${bytesLabel(estimate.bytes)}, 한도 ${limitLabel(estimate.limit)}). 메모리 한도를 올리거나 더 가벼운 벳 크기 설정으로 스팟을 만들어 주세요.`);
  return lines;
}
/** What is said under a flop solve's estimate: how far its time is to be taken, and of a tournament spot's, that it is rougher still. */
export function flopEstimateNotes({ icm = false } = {}) {
  return ['시간은 크기의 차수이지 약속이 아닙니다(이 컴퓨터의 다른 일과 수렴 속도에 따라 달라집니다).',
    ...(icm ? ['토너먼트($EV) 스팟의 시간은 칩보다 거친 추정이고 실제보다 길게 나올 수 있습니다.',
      '기준 컴퓨터에서 잰 토너먼트 스팟(JavaScript)의 반복 시간은 플랍이 WebAssembly로 푼 칩 스팟의 약 4배, 턴·리버가 JavaScript로 푼 칩 스팟의 약 1.3~1.6배였습니다.'] : [])];
}

// ---- three players (#521) -------------------------------------------------------------------------------------
export const LAB_THREE_LOCKED_KO = '측정 실행 중에는 3인 풀이를 보이지 않습니다. 그 실행이 끝나면 다시 보입니다.';
export const LAB_THREE_ELSEWHERE_KO = '3인 풀이의 상태는 "스팟 풀이" 탭에서 봅니다.';
export const LAB_THREE_STREET_NOTE_KO = '3인 스팟은 "스팟 풀이" 탭에서만 씁니다. 트레이너는 두 명이 남은 팟에서만 씁니다.';
export const LAB_THREE_NO_TRAINER_KO = '지금 만들어 둔 것은 3인 스팟입니다. "스팟 풀이" 탭에서 봅니다. 트레이너는 두 명이 남은 팟에서만 씁니다.';
/** What a small gain says and what it does not, next to the number. */
export const LAB_THREE_GAIN_NOTE_KO = '이득이 작다는 것은 혼자 전략을 바꿔 더 얻을 것이 적다는 뜻입니다. 다른 근사해가 없다는 뜻은 아닙니다.';
/** That the sizes of a tree are where it starts from: the choices themselves are the node's (threeway-tree.js). */
export const LAB_THREE_ALLIN_KO = '기본 크기입니다. 남은 스택이 팟에 비해 깊지 않은 자리에서는 이 크기가 올인으로 바뀌거나 올인이 따로 들어갈 수 있습니다. 전략을 보여 주는 노드에서 실제 선택지를 확인할 수 있습니다.';
/** Where two of the three stacks may differ by more than a side pot left out (a tournament), what the marks of the form do not say. */
export const LAB_THREE_STACKS_KO = '세 사람의 남은 스택이 1BB 넘게 다르면 위 표시와 달리 받지 않을 수 있습니다. 스팟을 만들 때 트리의 크기로 정합니다.';
export const LAB_THREE_NO_COMBO_KO = '가질 수 없는 콤보이거나, 함께 올 수 있는 다른 두 사람의 패가 너무 적어 값을 내지 않은 콤보입니다.';
const THREE_TREES = { small: '작은 트리', medium: '중간 트리', large: '큰 트리' };
const THREE_LINES = { xx: '세 명 모두 체크', 'bet33-call': '오픈한 사람이 벳 33%, 두 명 모두 콜', 'bet75-call': '오픈한 사람이 벳 75%, 두 명 모두 콜' };
const STREET_TOPICS = { flop: '플랍은', turn: '턴은', river: '리버는' };
const STREET_OBJECTS = { flop: '플랍을', turn: '턴을', river: '리버를' };
export const threeLineLabel = (line) => THREE_LINES[line] ?? line;
export const threeTrioLabel = ({ opener, caller }) => `${opener} 오픈 · ${caller} 콜 · BB 콜`;
export const threeTreeName = (tree) => THREE_TREES[tree] ?? tree;
/** A tree with its sizes, as the service gives them: { 3: { bet, raise, maxRaises }, 2: { … } }, by how many are still in. */
export function threeTreeLabel(tree, sizes) {
  const [three, two] = [sizes?.[3], sizes?.[2]];
  if (!three || !two) return threeTreeName(tree);
  const raises = ({ raise, maxRaises }) => (raise.length === 0 || maxRaises === 0 ? null : [sizesLabel(raise), `${maxRaises}회`]);
  const [a, b] = [raises(three), raises(two)];
  const bets = [sizesLabel(three.bet), sizesLabel(two.bet)];
  const bet = bets[0] === bets[1] ? `벳 ${bets[0]}` : `벳 세 명 ${bets[0]}·두 명 ${bets[1]}`;
  const raise = a === null && b === null ? '레이즈 없음'
    : a === null ? `레이즈는 두 명일 때만 ${b.join(' ')}`
      : b === null ? `레이즈는 세 명일 때만 ${a.join(' ')}`
        : a[0] !== b[0] ? `레이즈 세 명 ${a.join(' ')}·두 명 ${b.join(' ')}`
          : a[1] === b[1] ? `레이즈 ${a.join(' ')}` : `레이즈 ${a[0]} 세 명 ${a[1]}·두 명 ${b[1]}`;
  return `${threeTreeName(tree)} · ${bet}, ${raise}`;
}
// Stacks as a list, those next to each other in what is offered as one stretch: "5~20BB·60BB".
function depthsText(chosen, offered) {
  const runs = [];
  for (const depth of offered) {
    if (!chosen.includes(depth)) { runs.push(null); continue; }
    if (runs.at(-1)) runs.at(-1).push(depth); else runs.push([depth]);
  }
  return runs.filter(Boolean).map((run) => (run.length === 1 ? `${run[0]}BB` : `${run[0]}~${run.at(-1)}BB`)).join('·');
}
/**
 * What is solved of a street and a tree, in a sentence. `takes`: { all, some, depths } — the starting stacks of which every spot
 * is, those of which some are, and those that are offered — or null from a service that does not say. `refused`: it is said of
 * a spot that was refused for its tree.
 */
export function threeTakesText({ street, tree, takes }, { refused = false } = {}) {
  const topic = `3인 ${STREET_TOPICS[street] ?? street}`;
  const first = `${topic} 목표 시간 안에 풀리는 것을 확인한 크기까지만 받습니다.`;
  if (!takes) return first;
  if (takes.all.length === 0 && takes.some.length === 0) return `${topic} ${threeTreeName(tree)}로 풀지 않습니다. 목표 시간 안에 풀리는 것을 확인한 크기가 없습니다.`;
  const all = depthsText(takes.all, takes.depths);
  const some = depthsText(takes.some, takes.depths);
  const range = all === '' ? `${some} 가운데 팟이 큰 일부를` : some === '' ? `${all}를` : `${all}와, ${some} 가운데 팟이 큰 일부를`;
  return `${first}${refused ? ' 이 스팟의 트리는 그보다 큽니다.' : ''} ${threeTreeName(tree)}는 시작 스택 ${range} 받습니다.`;
}
/**
 * Why a spot with a side pot has no tree: how large its own is and the largest that is solved, then which starting stacks such a tree is
 * taken of. `sideTakes` as `takes` of threeTakesText, of spots with a side pot; null from a service that does not say.
 */
function threeSideText({ street, tree, sideTakes }, { ends, mostEnds }) {
  if (!(mostEnds > 0)) return `사이드팟이 있으면 ${threeTreeName(tree)}로 ${STREET_OBJECTS[street] ?? street} 풀지 않습니다. 목표 시간 안에 풀리는 것을 확인한 크기가 없습니다.`;
  const first = `이 스팟의 트리는 핸드가 끝나는 자리가 ${count(ends)}개이고, 목표 시간 안에 풀리는 것을 확인한 크기는 ${count(mostEnds)}개까지입니다.`;
  if (!sideTakes) return first;
  const [all, some] = [depthsText(sideTakes.all, sideTakes.depths), depthsText(sideTakes.some, sideTakes.depths)];
  if (all === '' && some === '') return first;
  const range = all === '' ? `${some}의 일부를` : some === '' ? `${all}를` : `${all}와, ${some}의 일부를`;
  return `${first} 사이드팟이 있으면 ${threeTreeName(tree)}는 시작 스택(세 사람 가운데 가장 작은 쪽) ${range} 받습니다.`;
}
// (A duration ends in minutes or in seconds.)
const byDuration = (label, minutes, seconds) => `${label}${label.endsWith('분') ? minutes : seconds}`;
const shortTime = (ms) => (ms < 100 ? '0.1초 미만' : `약 ${durationLabel(ms)}`);
// What a request about three players is refused for, in its own words; null where the words for any request say it. None of them
// says that another setting would be solved. `estimated`: the threads of the estimate that says so (a refused start does not tell).
function threeReasonOf({ code, reason, asked, needed, limit, hands, mostHands, solveBound, solveMs, limitMs, ends, mostEnds, sidePots = 0, estimated = null }) {
  if (code === 'LAB_RANGE_EMPTY') return '이 보드에서는 세 레인지를 함께 나눠 줄 수 없거나, 나눌 수 있는 경우가 너무 적습니다(한 사람에게 남는 패가 없거나 서로 겹칩니다).';
  if (code === 'LAB_TOO_LARGE') {
    if (reason === 'threeway-tree') return sidePots === 1 ? threeSideText(asked, { ends, mostEnds }) : threeTakesText(asked, { refused: true });
    if (reason === 'threeway-game') return '게임이 진행 중인 동안에는 3인 플랍 풀이를 시작하지 않습니다.';
    if (reason === 'memory') return `스레드 하나로도 필요한 메모리 ${bytesLabel(needed)}가 한도 ${limitLabel(limit)}를 넘어 시작하지 않습니다.`;
    if (reason === 'threeway-time' && solveBound === 'at-least') {
      return `세 레인지의 손이 모두 ${count(hands)}개라 시작하지 않습니다. 목표 시간 안에 풀리는 것을 확인한 계산량으로 셈하면 이 트리에서는 ${count(mostHands)}개까지입니다.`;
    }
    if (reason === 'threeway-time') {
      const [takes, may] = [durationLabel(solveMs), durationLabel(limitMs)];
      const told = estimated === null ? '' : ` 스레드 ${estimated}개로 낸 예상입니다.`;
      return `${takes === may ? `다 푸는 데 시한 ${byDuration(may, '을', '를')} 조금 넘을 것으로 예상되어 시작하지 않습니다.`
        : `다 푸는 데 약 ${byDuration(takes, '으로', '로')} 예상되어 시한 ${byDuration(may, '을', '를')} 넘으므로 시작하지 않습니다.`}${told}`;
    }
    return '이 3인 스팟은 풀이 한도를 넘습니다.';
  }
  if (code !== 'LAB_SPEC_INVALID') return null;
  // (A service that plays for side pots does not say this one.)
  if (reason === 'side-pot') return '이 스트리트를 시작할 때 세 사람에게 남은 스택 가운데 작은 두 개의 차이가 1BB를 넘어 풀지 않습니다. 사이드팟은 다루지 않습니다.';
  if (reason === 'depth') return '앞 스트리트의 벳과 콜 뒤에 남는 스택이 없거나 너무 적어 만들 수 없습니다.';
  if (reason === 'threeway-line') return '이 세 자리나 이전 라인으로는 3인 스팟을 만들 수 없습니다.';
  if (reason === 'icm-stacks') return '좌석별 스택이 맞지 않습니다. 세 사람 가운데 가장 작은 스택이 시작 스택과 같아야 하고, 다른 자리도 블라인드·앤티를 내고 0.01BB 이상 남아야 합니다. 핸드를 시작할 때의 스택은 어느 자리든 2,000BB 이하여야 합니다.';
  if (reason === 'icm-flat') return '팟을 따도 세 사람 가운데 누군가의 상금 가치가 거의 달라지지 않아 토너먼트($EV)로 풀 수 없습니다.';
  return reason === 'icm-payouts' || reason === 'icm-chip' ? reasonOf({ code, reason }) : null;
}
/**
 * What a solve of three takes, line by line, with what each is: 'need' (memory), 'size', 'time' (not said of a size that was not
 * solved in time: what there is of it is a least), 'refused' (why it is not started) or 'note'. `asked` as labError has it.
 */
export function threeEstimateLines(estimate, asked, { icm = false } = {}) {
  const timed = estimate.solveBound === 'about';
  return [
    { kind: 'need', text: `필요한 메모리 ${bytesLabel(estimate.bytes)} · 한도 ${limitLabel(estimate.limit)} · 스레드 ${estimate.threads}개` },
    { kind: 'size', text: `끝나는 자리 ${count(estimate.ends)}개 · 세 레인지의 손 ${count(estimate.hands)}개${timed ? ` · 반복 한 번에 ${shortTime(estimate.perIterationMs)}` : ''}` },
    ...(timed ? [{ kind: 'time', text: `다 푸는 데 ${shortTime(estimate.solveMs)} · 시한 ${durationLabel(estimate.limitMs)}(반복이 끝날 때마다 확인하고, 넘으면 그 자리에서 멈춥니다)` }] : []),
    ...(estimate.fits ? [] : [{ kind: 'refused', text: threeReasonOf({ ...estimate, code: 'LAB_TOO_LARGE', asked, needed: estimate.bytes, estimated: estimate.threads }) }]),
    { kind: 'note', text: flopEstimateNotes()[0] },
    ...(icm ? [{ kind: 'note', text: '토너먼트($EV) 스팟의 시간은 칩보다 거친 추정입니다.' }] : []),
  ];
}
// Where a solve of three stands. What each player could gain is measured now and then: what was measured before the last iteration
// is said with when. "Not solved as far as shown" is said of one that is over, and only where its last iteration was measured.
function threeSolveLine(solve) {
  const measured = Array.isArray(solve.gainShares) && Number.isFinite(solve.maxGainShare);
  const gap = `플레이어별 최적 대응 이득 ${measured ? `최대 ${solve.icm ? '팟 값의' : '팟의'} ${pct(solve.maxGainShare, 2)}${solve.measuredAt === solve.iteration ? '' : `(반복 ${solve.measuredAt}에서 잰 값)`}` : '측정 전'}`;
  if (solve.running || solve.state === 'running') return `푸는 중 · 반복 ${solve.iteration ?? 0}/${solve.target ?? '?'} · ${gap}${Number.isFinite(solve.limitMs) ? timeLeft(solve, '지금 속도로 ') : ''}`;
  return `${ENDED[solve.stopped] ?? '완료'} · 반복 ${solve.iteration} · ${gap}${solve.converged === false ? ' · 덜 풀림' : ''}`;
}
/**
 * The table of what each of the three could gain by changing alone: { head, rows: [{ seat, gain, share, most }], note }, or null where
 * nothing was measured. `most` is the largest share, which is what a solve ends by (in prize money another may have the largest gain).
 */
export function gainTable(solve, positions, unit = 'BB') {
  if (solve?.players !== 3 || !Array.isArray(solve.gains) || !Array.isArray(solve.gainShares)) return null;
  const top = solve.gainShares.indexOf(Math.max(...solve.gainShares));
  const base = solve.icm ? '비율은 시작 팟을 그 사람이 혼자 가졌을 때와 나머지 둘이 똑같이 나눠 가졌을 때의 상금 가치 차이(더 거는 칩 없이)에 대한 것입니다.' : '비율은 시작 팟에 대한 것입니다.';
  return { head: ['자리', '이득', solve.icm ? '팟 값 대비' : '팟 대비'],
    rows: solve.gains.map((gain, p) => ({ seat: positions[p], gain: fineAmount(gain, unit), share: `${pct(solve.gainShares[p], 2)}${p === top ? ' · 최대' : ''}`, most: p === top })),
    note: `한 사람만 전략을 바꿔 더 얻을 수 있는 최대치입니다. 반복 ${solve.measuredAt}에서 쟀고, 이 풀이 전체의 수치이지 손패 하나의 오차가 아닙니다. ${base}` };
}
const subjectOf = (seat) => `${seat}${/[N1]$/.test(seat) ? '이' : '가'}`;
// (By the ten-thousandth of a big blind, as the solver has it: training/solver/threeway-spot.js.)
const tenThousandths = (value) => Math.round(value * 10_000);
// An amount beside another that is not the same: by the ten-thousandth where two decimals would have them look alike.
const besides = (value, other) => `${rounded(value, bb(value) === bb(other) ? 4 : 2)}`;
// Who of the three has the least, how much that is and how much the second least; `capped`: the game leaves out what the two others have above it.
function leastOf({ stacks, sidePot }) {
  const [least, next] = [...stacks].sort((a, b) => a - b);
  return { short: stacks.indexOf(least), least, next, capped: sidePot === undefined && tenThousandths(next) > tenThousandths(least) };
}
// How high the three can go, one of three: to the smallest stack; for a side pot too; or to the smallest although two have more (said by a
// service that plays for side pots where it can, `sidePots`; what an older one left out is said further down, as it was).
function threeStackLines(spec, context, { raises, sidePots }) {
  const { short, least, next, capped } = leastOf(spec);
  if (spec.sidePot !== undefined) {
    const seat = context.positions[short];
    const others = context.positions.filter((_, p) => p !== short).join('·');
    return [`사이드팟까지 계산합니다. 걸 수 있는 돈은 ${seat} ${besides(least, next)}BB, ${others} ${besides(next, least)}BB입니다. ${subjectOf(seat)} 올인해 남아 있으면, 나머지 두 사람이 ${seat}보다 더 건 칩은 둘만 다투는 사이드팟입니다.`,
      ...(raises ? [] : ['세 명이 남아 있으면 레이즈가 없습니다. 올인한 사람도 남은 사람으로 세므로 그 뒤 두 사람도 서로 레이즈하지 못합니다.'])];
  }
  if (!capped || !sidePots) return ['올인의 한도는 이 스팟을 시작할 때 세 사람에게 남은 스택 가운데 가장 작은 것이고, 그 사람이 접어도 그대로입니다.'];
  return [`스택이 달라 사이드팟이 생길 수 있지만, 사이드팟까지 나누면 받는 크기를 넘어 가장 작은 스택까지만 거는 게임으로 근사했습니다.${spec.utility == null ? ''
    : ' 이 근사에서는 나머지 두 사람에게 그 차이만큼의 칩이 늘 남으므로, 그 둘이 탈락하는 경우가 상금 계산에 들어가지 않습니다.'}`];
}
/**
 * The spot of three in lines: who, in which order, how much, which sizes, whose ranges, and the cautions that hold of it. `trees`: the sizes, as
 * the service gives them; `sidePots`: whether that service plays for side pots.
 */
export function threeSpotLines(spec, context, trees = {}, { sidePots = false } = {}) {
  const roles = context.positions.map((seat) => `${seat}(${seat === context.opener ? '오픈' : '콜'})`);
  const { stacks } = spec;
  const behind = stacks.every((stack) => stack === stacks[0]) ? `${bb(stacks[0])}BB` : context.positions.map((seat, p) => `${seat} ${bb(stacks[p])}BB`).join(' · ');
  const icm = spec.utility != null;
  const lines = [`${context.seated}인 · ${potTypeLabel(context.potType)} · 3명이 남은 ${streetLabel(spec.street)}`, `행동 순서: ${roles.join(' → ')}`, `시작 팟 ${bb(spec.pot)}BB · 남은 스택 ${behind}`,
    `${threeTreeLabel(context.tree, trees[context.tree])}${trees[context.tree]?.[3]?.maxRaises === 0 ? ' · 세 명이 남아 있으면 벳에 콜과 폴드만 합니다' : ''}`, LAB_THREE_ALLIN_KO,
    ...threeStackLines(spec, context, { raises: trees[context.tree]?.[3]?.maxRaises !== 0, sidePots }),
    `시작 스택 ${bb(context.depth)}BB${icm ? '(세 사람 가운데 가장 작은 쪽)' : ''}${context.ante ? ' · 빅블라인드 앤티 1BB' : ''}`];
  if (context.lines.length > 0) lines.push(`이전 라인: ${context.lines.map((entry) => `${streetLabel(entry.street)} — ${threeLineLabel(entry.line)}`).join(' · ')}`);
  const estimated = '기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정)';
  const edited = Array.isArray(context.edited) ? context.edited : [false, false, false];
  const own = edited.filter(Boolean).length;
  lines.push(`레인지: ${own === 3 ? '세 자리 모두 직접 고침' : own === 0 ? estimated : context.positions.map((seat, p) => `${seat} ${edited[p] ? '직접 고침' : estimated}`).join(' · ')}`);
  if (own < 3 && (context.depth !== 100 || context.ante || icm)) lines.push(own === 0 ? LAB_RANGE_CAVEAT_KO : `고치지 않은 자리의 ${LAB_RANGE_CAVEAT_KO}`);
  if (context.ranges?.overcall) lines.push('BB의 레인지는 오픈에만 콜하는 기준표 칸입니다. 앞사람의 콜은 반영하지 않은 추정입니다.');
  if (leastOf(spec).capped && !sidePots) lines.push('스택이 달라 사이드팟이 생길 수 있지만, 가장 작은 스택까지만 거는 게임으로 근사했습니다.');
  lines.push(icm ? '토너먼트($EV) 스팟입니다. 행동 값은 상금 등가 BB이고, 0은 스팟을 시작할 때 팟을 셋이 똑같이 나눈 상태입니다. 폴드도 0이 아닐 수 있습니다.' : '행동 값은 이 결정부터의 기대 칩 변화(BB)이고 폴드가 0입니다.',
    '3인 게임은 이 방법이 균형에 이른다는 보장이 없습니다. 보이는 전략은 여러 근사해 가운데 하나일 수 있습니다.');
  return lines;
}
/**
 * The pot of a node of three, for its head. Where who has the least is all in and still in the hand, that is said, and what both others have
 * put in above it is the side pot; what one of them has put in above the other is in no pot yet, as it goes back if the other folds. (Of a spot
 * whose side pot is not played for nobody can put in more than who has the least.) The parts add up to the pot as they are read: where two
 * decimals would not have them do so, or one of them would be nothing, all are said by the ten-thousandth.
 */
export function threePotText(node, spec, positions) {
  const { short, least } = leastOf(spec);
  if (spec.sidePot === undefined || seatRange(node, short).folded || tenThousandths(node.commit[short]) < tenThousandths(least)) return `팟 ${bb(node.pot)}BB`;
  const [less, more] = node.commit.filter((_, p) => p !== short).map((chips) => Math.max(0, tenThousandths(chips) - tenThousandths(least))).sort((a, b) => a - b);
  const all = tenThousandths(node.pot);
  const parts = [['메인', all - less - more], ['사이드', 2 * less], ['아직 아무도 맞추지 않은 칩', more - less]].filter(([, chips], k) => k === 0 || chips > 0);
  const hundredths = (chips) => Math.round(rounded(chips / 10_000) * 100);
  const whole = parts.every(([, chips]) => hundredths(chips) > 0) && parts.reduce((sum, [, chips]) => sum + hundredths(chips), 0) === hundredths(all);
  const said = (chips) => rounded(chips / 10_000, whole ? 2 : 4);
  return `팟 ${said(all)}BB${parts.length > 1 ? `(${parts.map(([name, chips]) => `${name} ${said(chips)}`).join(' · ')})` : ''} · ${positions[short]} 올인`;
}
/** The range of a seat at a node of three: { classes, folded }, by who it is (the one who acts has the node's own). */
export function seatRange(node, seat) {
  if (seat === node.player) return { classes: node.classes, folded: false };
  return node.opponents.find((other) => other.player === seat) ?? { classes: [], folded: false };
}
/** What the range of a seat that folded is. */
export const threeFoldedText = (seat) => `지금 보드와 여기까지의 행동을 전제로, 폴드한 ${subjectOf(seat)} 들고 있었을 패입니다. 이 카드들은 남은 사람들이 가질 수 없어 계산에 들어갑니다.`;

// ---- the lab's views (#445 PR-D) -----------------------------------------------------------------------------------
export const ICM_UNIT_KO = ' 상금 등가 BB';
/** The same where part of the prize pool is certain already: of what is still played for. */
export const PRIZE_UNIT_KO = ' 다투는 상금 기준 BB';
const WHOLE_POOL = 10_000;
/** What a spot's values are in (`spec` and `context`, as the service says them). */
export const spotUnit = (spec, context) => (spec?.utility == null ? 'BB' : Number.isFinite(context?.prizes?.contested) && context.prizes.contested !== WHOLE_POOL ? PRIZE_UNIT_KO : ICM_UNIT_KO);
export const VIEW_LABELS = Object.freeze({ strategy: '전략', ev: 'EV', equity: '에퀴티', opponent: '상대 레인지' });
const MADE_LABELS = { 'plays-board': '보드 플레이', 'straight-flush': '스트레이트 플러시', quads: '포카드', 'full-house': '풀하우스', flush: '플러시',
  straight: '스트레이트', set: '셋', trips: '트립스', 'board-trips': '보드 트리플', 'two-pair': '투페어', overpair: '오버페어', 'top-pair': '탑페어',
  'middle-pair': '미들 포켓페어', 'second-pair': '세컨드페어', underpair: '언더페어', 'weak-pair': '약한 페어', 'board-pair': '보드 페어', 'high-card': '하이카드' };
const DRAW_LABELS = { 'flush-draw': '플러시 드로', 'open-ended': '오픈엔드 스트레이트 드로', 'double-gutshot': '더블 거트샷', gutshot: '거트샷' };
/** How a played hand's solve for the prizes ended and how close it is, as an answer that brought its result said. */
export const accuracyLine = ({ stopped, exploitabilityShare, converged }) => `${ENDED[stopped] ?? '완료'} · ${exploitabilityShare == null ? '균형까지의 거리는 재지 못함'
  : `균형까지 두 사람 몫의 평균 ${measureOf(exploitabilityShare, SHARE_BOUND, (share) => pct(share, 2))}`}${converged ? '' : ' · 덜 풀림'}`;

/** A hand category's name: `group` 'made' (one per hand) or 'draws' (a hand may have several). */
export const categoryLabel = (group, id) => (group === 'made' ? MADE_LABELS : DRAW_LABELS)[id] ?? id;
export const LAB_EV_NOTE_KO = '칸마다 그 패가 이 노드에서 실제로 섞어 쓰는 전략의 값(콤보별 빈도×값을 도달 무게로 모은 것)입니다. 근사 균형에서 두 사람 모두 이 풀이의 평균 전략으로 이후를 플레이한다고 볼 때의 값이며, 값 없는 행동을 쓰는 콤보가 있는 패는 "값 없음"입니다.';
/** A trainer answer's hand: its equity at the question's node (design 3.2), to a tenth of a percent; null when it meets no hand. */
export const handEquityLine = (value) => (Number.isFinite(value)
  ? `내 패의 에퀴티: ${pct(value, 1)}(그 풀이에서 이 노드까지 온 상대 레인지에 대한 승률이며, 베팅은 보지 않습니다).`
  : '내 패의 에퀴티: 값 없음(이 노드까지 온 상대 레인지와 만나는 패가 없습니다).');
export const LAB_EQUITY_NOTE_KO = '칸마다 그 풀이에서 이 노드까지 온 상대 레인지에 대한 승률(남은 카드를 모두 깔았을 때, 비기면 절반)입니다. 베팅은 보지 않으므로 EV와 다릅니다. 표시는 반올림 경계에서 한 단위 다를 수 있습니다.';
export const LAB_FILTER_NOTE_KO = '분류는 이 노드의 보드에서 행동하는 쪽 레인지의 패를 나눈 것입니다. 메이드 핸드는 한 패가 한 곳에만, 드로는 여러 곳에 들 수 있습니다. 비율은 이 노드에 오는 무게 기준입니다.';
export const LAB_ICM_SPOT_KO = '토너먼트($EV) 스팟입니다. 행동 값·EV·차이는 상금 등가 BB이고, 벳·팟·스택은 칩 BB입니다.';
export const LAB_PRIZE_SPOT_KO = '토너먼트($EV) 스팟입니다. 행동 값·EV·차이는 다투는 상금을 100%로 본 상금 등가 BB이고, 벳·팟·스택은 칩 BB입니다.';
export const LAB_RANGE_CAVEAT_KO = '레인지는 100BB 현금 기준표에서 추정한 것입니다. 앤티나 다른 스택 깊이, 토너먼트 상황에 맞춘 레인지가 아닙니다.';
export const LAB_EXPLOIT_SHARES_KO = '토너먼트 스팟의 균형까지의 거리는 두 사람 몫의 평균입니다.';
export const LAB_MINE_CHIP_ONLY_KO = '칩 EV로 풀었습니다(ICM 아님). 토너먼트 핸드지만 상금 가치는 반영하지 않았습니다.';
/** What a played tournament hand's spot is solved for, before its solve and after (`context.prizes` of it, { basis, contested }); null for a basis this page does not know. */
export function prizesLine({ basis, contested }) {
  const part = `다투는 상금은 전체의 ${partOf(contested / WHOLE_POOL)}`;
  if (basis === 'icm') return `이 게임의 상금(ICM)으로 푸는 스팟입니다.${contested === WHOLE_POOL ? '' : ` ${part}이고, 나머지는 이미 정해졌습니다.`}`;
  if (basis === 'linear') return `칩 EV로 푸는 스팟입니다. 이 자리에서 $EV의 변화는 칩에 비례하므로(${part}) 상금으로 풀어도 같은 전략입니다.`;
  if (basis === 'flat') return '칩 EV로 푸는 스팟입니다. 남은 상금이 모두 같아 $EV 손실이 없습니다.';
  if (basis === 'rounded') return '칩 EV로 푸는 스팟입니다(ICM 아님). 이 핸드에는 칩을 조금 남긴 벳·레이즈가 있는데, 반올림하면 남은 스택 전부라 모델에서는 올인으로 봅니다. 실제로 한 행동과 다르므로 상금 기준의 차이는 내지 않습니다. 아래는 칩 값뿐입니다.';
  if (basis === 'unsolvable') return '칩 EV로 푸는 스팟입니다(ICM 아님). 상금 순위가 여럿이지만 이 핸드의 스택으로는 상금 풀이를 만들 수 없어, 아래는 칩 값뿐입니다.';
  return null;
}
/** Said with it of a hand with a big-blind ante, before its solve and after. */
export const LAB_HAND_ANTE_KO = 'BB 앤티를 낸 핸드입니다. 앤티는 팟에 넣어 풀고, 레인지는 앤티 없는 기준표의 것입니다.';
/** Said in its place while whether the played hand is a tournament's is not known (its flop list was refused). */
export const LAB_MINE_CHIP_UNKNOWN_KO = '칩 EV로 풀었습니다(ICM 아님). 이 핸드가 토너먼트 핸드인지 아직 확인하지 못했습니다. 토너먼트 핸드라면 상금 가치는 반영하지 않은 값입니다.';
export const LAB_FLOP_ROW_WAIT_KO = '플랍 결정은 연구실 내용을 보여도 되는지 확인한 뒤에 읽습니다.';
export const LAB_FLOP_ELSEWHERE_VIEWS_KO = '플랍 풀이의 상태는 그 스팟을 보이는 탭에서 봅니다.';

/**
 * The 13x13 view of a node's values for the lab's views: `values` a Map of class to a number or null, `kind` 'ev' (in `unit`)
 * or 'equity' (a share). Cells are of the acting range (matrixModel's presence and weight); `heat` in [0, 1] is how high the
 * value is (an equity itself, an EV between the lowest and highest shown), null for a class without a value.
 */
export function valueMatrixModel(node, values, kind, { unit = 'BB' } = {}) {
  // (A line too rare for the strategy display has no class rows: its cells are the classes the values name, at one weight.)
  const base = node.reached === false ? rareMatrix(values) : matrixModel(node, 'strategy');
  const known = [...values.values()].filter((value) => Number.isFinite(value));
  const low = known.length ? Math.min(...known) : 0;
  const high = known.length ? Math.max(...known) : 0;
  const cells = base.cells.map((cell) => {
    // (A class the views give a value or an explicit none of is in the acting range here, even when the strategy display has no
    // row for it — every hand of it meets too little of the opponent's range for a strategy: it is shown, faint.)
    if (!cell.present && values.has(cell.cls)) cell = { cls: cell.cls, row: cell.row, col: cell.col, present: true, weight: 0.25, segments: [], label: cell.cls };
    if (!cell.present) return { ...cell, heat: null };
    const value = values.has(cell.cls) ? values.get(cell.cls) : null;
    const heat = !Number.isFinite(value) ? null : kind === 'equity' ? value : high > low ? (value - low) / (high - low) : 0.5;
    const text = !Number.isFinite(value) ? '값 없음' : kind === 'equity' ? `승률 ${pct(value, 0)}` : `전략의 값 ${evText(value, { sign: true })}${unit}`;
    return { ...cell, heat, value, segments: [], label: `${cell.cls}: ${text}` };
  });
  return { cells };
}
function rareMatrix(values) {
  const cells = [];
  for (let row = 0; row < 13; row += 1) {
    for (let col = 0; col < 13; col += 1) {
      const cls = chartClassAt(row, col);
      cells.push(values.has(cls) ? { cls, row, col, present: true, weight: 1, segments: [], label: cls } : { cls, row, col, present: false, label: `${cls}: 이 자리에 없음` });
    }
  }
  return { cells };
}
/** Said in a view's place while what it shows of the node on screen is on its way. */
export const LAB_VIEWS_READING_KO = '이 노드의 값을 읽는 중입니다.';
// Said only while a read of that very view waits or is out; otherwise why its values are not there, with its own "read again"
// (#445 PR-D design 3.2, 10). The same of a trainer answer's own read (the answered hand's equity, what the pot is worth there).
export const LAB_VIEWS_MISSED_KO = '이 노드의 값을 읽지 못했습니다.';
export const LAB_VIEWS_UNREAD_KO = '이 노드의 값을 아직 읽지 않았습니다.';
export const LAB_HAND_READING_KO = '이 패의 에퀴티를 읽는 중입니다.';
export const LAB_HAND_MISSED_KO = '이 패의 에퀴티를 읽지 못했습니다.';
export const LAB_HAND_UNREAD_KO = '이 패의 에퀴티를 아직 읽지 않았습니다.';
export const LAB_READ_AGAIN_KO = '다시 읽기';
/** What a line too rare for the strategy display shows of the lab's views, said where a view has nothing of it. */
export const LAB_RARE_VIEWS_KO = '이 라인은 드물어 전략·EV·상대 레인지를 보이지 않습니다. 패 분류와 에퀴티는 이 라인에 오는 레인지로 봅니다.';
/** Whether a hand of the listed detail is of the category picked (`filter` { group, id }), by what the views said of it. */
export function inCategory(filter, kinds) {
  if (!filter || !kinds) return true;
  return filter.group === 'made' ? kinds.made === filter.id : Array.isArray(kinds.draws) && kinds.draws.includes(filter.id);
}

/** Bet sizes as typed, "33, 75" (percent of the pot), as the shares the service takes; null when it is not such a list. */
export function parseSizes(text) {
  const parts = text.split(',').map((part) => part.trim().replace(/%$/, '').trim());
  if (parts.length === 1 && parts[0] === '') return [];
  if (!parts.every((part) => /^\d{1,4}(\.\d{1,2})?$/.test(part))) return null;
  return parts.map((part) => Number((Number(part) / 100).toFixed(4)));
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
export function gradeView(grade, { own = '고른 행동', icm = false, potValue = null, unit = icm ? ICM_UNIT_KO : 'BB', fine = false } = {}) {
  const node = grade.node;
  // A tournament spot's values are in prize-equivalent big blinds, and its gap a share of what the pot at this decision is worth
  // to the player who acts (`potValue`, read with the lab's views; said when it is known).
  // (`unit`: of a played hand's, those of what is still played for, spotUnit. `fine`: of one solved for the prizes, a gap under a
  // hundredth is said in the thousandths it came in.)
  const shareOf = (share) => (!icm ? `팟의 ${pct(share, 1)}` : Number.isFinite(potValue)
    ? `그 사람 몫의 팟 값 ${fineAmount(potValue, unit)} 대비 ${pct(share, 1)}` : `그 사람 몫의 팟 값 대비 ${pct(share, 1)}`);
  const chosen = actionLabel(node.actions[grade.action], node);
  const notes = [];
  if (!grade.comparable) return { title: `${own}: ${chosen}`, comparable: false, band: null, lines: [INCOMPARABLE[grade.reason] ?? '견줄 수 없습니다.'], notes, rows: [] };
  const best = actionLabel(node.actions[grade.bestAction], node);
  const lines = [];
  // Best is what the grade says is best (`bestAction`), never a gap that rounds to nothing (#445 PR-D design 5).
  if (grade.alternatives < 2) lines.push('이 자리에서 값이 있는 행동이 이것뿐이라 견줄 다른 행동이 없습니다.');
  else if (grade.bestAction === grade.action) lines.push('이 패에서 값이 가장 높은 행동을 골랐습니다.');
  // (Of a tournament spot, a gap of nothing in prize-equivalent big blinds can be much of what a short stack's pot is worth:
  // its share and that worth are said all the same, dd3.)
  else if (grade.gap === 0) lines.push(`이 패에서 값이 가장 높은 행동: ${best}. 고른 행동과의 차이: 0.001${unit} 미만${icm ? `(${shareOf(grade.gapShare)})` : ''}.`);
  else lines.push(`이 패에서 값이 가장 높은 행동: ${best}. 고른 행동과의 차이: ${(fine ? roundedAmount : fineAmount)(grade.gap, unit)}(${shareOf(grade.gapShare)}).`);
  // (What the same gap is of the whole prize pool, where the service says it. A loss that rounds to nothing is not one of nothing.)
  if (grade.prize && grade.alternatives >= 2 && grade.bestAction !== grade.action) {
    const { gap } = grade.prize;
    lines.push(`전체 상금을 100%로 보면 그 차이는 ${gap === 0 ? `0.001${ICM_UNIT_KO} 미만` : roundedAmount(gap, ICM_UNIT_KO)}입니다.`);
  }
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
    evText: node.hand.ev[a] === null ? '값 없음' : `${evText(node.hand.ev[a], { sign: true })}${unit}`,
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
  // Answers against a bot are graded against the best answer to that bot, not against equilibrium play: they are not
  // counted with the rest, and said apart (#487).
  const kept = results.filter((result) => !result.locked);
  const locked = results.length - kept.length;
  // Answers in chips and answers of a tournament spot are of two units: each is summed on its own (#445 PR-D design 5).
  const chips = kept.filter((result) => result.icm !== true);
  const prizes = kept.filter((result) => result.icm === true);
  const counted = (list) => {
    const comparable = list.filter((result) => result.comparable && result.converged);
    const loose = list.filter((result) => result.comparable && !result.converged).length;
    const mean = comparable.length ? comparable.reduce((sum, result) => sum + result.gapShare, 0) / comparable.length : null;
    return { comparable, loose, mean };
  };
  const chip = counted(chips);
  const parts = [`이 창의 연습: 문제 ${kept.length}개`];
  if (!prizes.length) {
    parts.push(`견줄 수 있었던 답 ${chip.comparable.length}개`);
    if (chip.mean !== null) parts.push(`그 답들의 평균 차이 팟의 ${pct(chip.mean, 1)}`);
    if (chip.loose) parts.push(`덜 풀린 풀이에서 답한 ${chip.loose}개는 평균에서 뺐습니다`);
    if (locked) parts.push(`고정한 상대로 답한 ${locked}개는 이 평균과 따로입니다`);
    return parts.join(' · ');
  }
  const prize = counted(prizes);
  parts.push(`칩 EV 문제 ${chips.length}개(견줄 수 있었던 답 ${chip.comparable.length}개${chip.mean === null ? '' : `, 평균 차이 팟의 ${pct(chip.mean, 1)}`})`);
  parts.push(`토너먼트($EV) 문제 ${prizes.length}개(견줄 수 있었던 답 ${prize.comparable.length}개${prize.mean === null ? '' : `, 평균 차이 각자 몫의 팟 값의 ${pct(prize.mean, 1)}`})`);
  const loose = chip.loose + prize.loose;
  if (loose) parts.push(`덜 풀린 풀이에서 답한 ${loose}개는 평균에서 뺐습니다`);
  if (locked) parts.push(`고정한 상대로 답한 ${locked}개는 이 평균과 따로입니다`);
  return parts.join(' · ');
}

// ---- a solve against a bot (#487) -----------------------------------------------------------------------------
/** The bots a solve may be asked against: personas of the catalog, by the names this page gives them. */
export const LAB_BOTS_KO = Object.freeze({
  'baseline-v3': '기본형', 'tag-v3': '타이트·공격적(TAG)', 'lag-v3': '루즈·공격적(LAG)', 'nit-v3': '매우 타이트(Nit)',
  'calling-station-v3': '콜을 많이 하는 유형(콜링 스테이션)', 'maniac-v3': '매우 공격적(Maniac)', 'trickster-v3': '변칙형(Trickster)',
});
export const botLabel = (policyId) => LAB_BOTS_KO[policyId] ?? String(policyId);
const BOT_PHASES_KO = Object.freeze({ convert: '봇 전략을 트리로 옮기는 중', solve: '균형 풀이 중', done: '최적 대응까지 끝' });
export const LAB_BOT_SPOT_KO = '봇 공략은 100BB·앤티 없음·칩 기준의 턴·리버 프리셋 스팟에서, 고치지 않은 레인지로만 합니다(봇 정책은 레인지 편집을 모릅니다).';
export const LAB_BOT_UNREAD_KO = '봇 공략은 최적 대응까지 끝나야 내용을 보입니다. "더 풀기"를 누르면 멈춘 단계부터 이어 갑니다.';
export const LAB_BOT_HONESTY_KO = '봇 공략 값은 봇 정책을 이 트리의 벳 크기로 옮긴 단순화한 게임에서의 칩(BB) 비교입니다. 실제 봇 상대 수익의 증명이 아닙니다. ± 값은 봇 정책의 시드에서 오는 오차만 담고 크기 옮김·레인지 추정의 차이는 담지 않으며, 최적 대응은 시드 잡음에 맞춘 만큼 값이 위로 치우칩니다(턴은 묶음이 2개라 오차 자체가 거칩니다).';
/** Where a solve against a bot is, said before the rest of its line; '' for a solve without one. */
export function botPhaseLine(solve) {
  if (!solve?.exploit) return '';
  return `${botLabel(solve.exploit.policyId)} 상대 · ${BOT_PHASES_KO[solve.exploit.phase] ?? '단계 모름'}`;
}
/** The summary a content answer of a finished solve against a bot carries, in lines (design 3.4, 3.6). */
export function botSummaryLines(summary) {
  if (!summary) return [];
  const { value, valueSe, eqValue, eqVsBot, gain, gainSe, indistinguishable, eq, blocks, sizes, shares } = summary;
  const lines = [
    `최적 대응 값: 쌍당 ${bb(value)}BB ± ${bb(valueSe)}(팟의 ${pct(shares?.value, 1)}, 시드 묶음 ${count(blocks)}개)`,
    `균형 전략을 그대로 쓸 때 봇 상대 값: ${bb(eqVsBot)}BB · 균형 게임 값: ${bb(eqValue)}BB`,
    `공략 이득: ${bb(gain)}BB ± ${bb(gainSe)}(팟의 ${pct(shares?.gain, 1)})${indistinguishable ? ' — 시드 편차와 구분되지 않음' : ''}`,
  ];
  if (eq && !eq.converged) lines.push(`균형 풀이가 덜 풀려(균형까지 팟의 ${pct(eq.gapShare, 2)}) 이득은 참고값입니다.`);
  lines.push(sizesLine(sizes, '봇의 레이즈를 트리 크기로 옮긴 것'));
  return lines;
}
function sizesLine({ mapped, unmapped, p50, p90, max }, what) {
  const moved = mapped > 0 ? ` · 오차(팟 대비) 중앙 ${pct(p50, 1)} · 90% ${pct(p90, 1)} · 최대 ${pct(max, 1)}` : '';
  return `${what}: ${count(mapped)}건${unmapped > 0 ? `, 옮기지 못한 것 ${count(unmapped)}건` : ''}${moved}`;
}
/** What a decision of the bot says of itself (its node carries `locked` and its own size summary), or ''. */
export function botNodeLine(node) {
  if (!node?.locked) return '';
  return `봇의 결정입니다: 봇 정책을 이 트리로 옮긴 고정 전략입니다.${node.sizes ? ` ${sizesLine(node.sizes, '이 결정에서 옮긴 레이즈')}` : ''}`;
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
  return { decisionId: row.decisionId, eligible: row.eligible, text: `${streetLabel(row.street)} · ${action}${amount}`, reason: row.eligible ? null : Number.isFinite(row.depthBb) ? depthReason(row.depthBb) : reasonText(row.reason) };
}

const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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
  const analysis = url.searchParams.get('analysis');
  url.searchParams.delete('token');
  url.hash = token ? new URLSearchParams({ token }).toString() : '';
  return {
    token,
    cleanUrl: url.href,
    studyUrl: `/drill.html#${new URLSearchParams({ token })}`,
    replayUrl: `/replay.html#${new URLSearchParams({ token })}`,
    game: GAME_ID.test(game ?? '') ? game : null,
    hand: /^[1-9][0-9]{0,8}$/.test(hand ?? '') ? Number(hand) : null,
    // A finished tournament whose analysis is asked about (the play record links to it): chosen on its tab, and nothing read.
    analysis: GAME_ID.test(analysis ?? '') ? analysis : null,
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
// (`of`: what a gap is a share of. A tournament spot's is what the pot is worth to whoever answered, as its grading says.)
const countedIn = (of) => (cell) => `답 ${cell.answers}개, 견줄 수 있었던 답 ${cell.comparable}개${cell.comparable
  ? ` · 평균 차이 ${of} ${pct(cell.meanGapShare, 1)} · 거의 같음 ${pct(cell.closeShare)}` : ''}`;

/** The trends of one set of answers: why they cannot be read, or their headline, what was left out, their rows and what is held. */
function historyBody(summary, of = '팟의') {
  if (!summary?.available) return { unavailable: HISTORY_UNAVAILABLE[summary?.reason] ?? HISTORY_UNAVAILABLE.unavailable };
  const counted = countedIn(of);
  const { totals, metrics, retention } = summary;
  const headline = metrics.answers
    ? `견줄 수 있었던 답 ${metrics.answers}개 · 모델과의 평균 차이 ${of} ${pct(metrics.meanGapShare, 1)} · 거의 같음(${of} 1% 이하) ${pct(metrics.closeShare)}`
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

export const LAB_HISTORY_PRIZE_SHARE_KO = '차이는 그 팟이 자신에게 갖는 상금 가치에 대한 비율이라 짧은 스택에서는 100%를 넘을 수 있습니다.';
const APART_SECTIONS = [['flop', '플랍 스팟(칩 EV) 답', '팟의', null], ['tournament', '토너먼트($EV) 스팟 답', '각자 몫의 팟 값의', LAB_HISTORY_PRIZE_SHARE_KO]];

/** What is said of the answers kept apart: how many, and their own trends (a service that sends none says only how many). */
function apartView(apart) {
  if (typeof apart?.unavailable === 'string') {
    return { apart: `플랍·토너먼트($EV) 스팟의 답을 따로 남긴 기록을 읽을 수 없습니다. ${HISTORY_UNAVAILABLE[apart.unavailable] ?? HISTORY_UNAVAILABLE.unavailable}` };
  }
  if (!Number.isSafeInteger(apart?.answers) || apart.answers <= 0) return {};
  const said = `플랍·토너먼트($EV) 스팟의 답 ${apart.answers}개는 따로 남겼고 위 추세`;
  // (A section is shown when it has answers, whatever the period holds of them.)
  const sections = APART_SECTIONS.filter(([name]) => apart[name] && !(apart[name].available && apart[name].retention.kept === 0))
    .map(([name, title, of, caption]) => ({ key: name, title, caption, ...historyBody(apart[name], of) }));
  if (!sections.length) return { apart: `${said}에 넣지 않았습니다.` };
  const { dropped, skippedRows } = apart.retention;
  const whole = [dropped ? `따로 남긴 기록에서 오래되어 지운 행 ${dropped}개` : null, skippedRows ? `따로 남긴 기록에서 읽지 못한 행 ${skippedRows}개` : null].filter(Boolean).join(' · ');
  return { apart: `${said}와 섞지 않고 아래에 따로 셉니다.`, sections, ...(whole ? { apartKept: whole } : {}) };
}

/**
 * The trends of the trainer record as lines of text: `unavailable` (why it cannot be read), or a headline, what was
 * left out, the rows by kind of spot, bet sizes and day (those with answers), and what the record still holds. Of the
 * answers to flop and tournament spots, kept in a file of their own and counted in none of those: `apart` (how many, or why
 * that file cannot be read), and `sections`, their own trends — said also when the first record cannot be read.
 */
export function trainerHistoryView(summary) {
  return { ...historyBody(summary), ...apartView(summary?.flopIcm) };
}

// ---- the push/fold and ICM tabs (#413 PR-C) ------------------------------------------------------------------
// Words and view models for the ICM calculator, the push/fold grid and its trainer. What the service gives is the
// solve job's view (training/pushfold/pf-lab-job.js) and the calculator's answer (training/pushfold/pf-lab-icm.js).
// Nothing here says "GTO answer": a gain is the best-response gain inside the model that is named next to it.
export const PF_HONESTY_KO = '푸시/폴드 풀이는 올인 아니면 폴드만 있는 단순화한 게임의 균형 근사입니다. 위 이득은 이름 붙은 모델 안에서만 재 본 값이고(실제 덱의 최적 대응 이득이 아닙니다), GTO 정답·실제 수익·실력을 증명하지 않습니다. 점수·목표·복습·학습 효과 평가·플레이 리포트에 아무것도 넣지 않고, 기준표를 쓰지도 견주지도 않으며, 아무것도 저장하지 않습니다.';
export const PF_QUEUE_NOTE_KO = '틀린 칸의 복습 목록은 이 창에만 있습니다. 새로 고치면 사라집니다.';
export const ICM_NOTE_KO = 'Malmuth–Harville ICM 모형(칩 비율로 다음 순위가 정해진다는 모형)의 기대 상금 지분입니다. 칸마다 위는 버블 팩터(같은 칩을 걸었을 때 잃는 가치 ÷ 얻는 가치), 아래는 올인에서 필요한 승률 bf/(bf+1)입니다(칩 EV라면 50%). 리스크 프리미엄은 필요한 승률에서 50%를 뺀 값입니다.';
export const PF_REAL_DECK_KO = '실제 덱 진단(고정 사례 4·6·9인, 13만 핸드 표본): 한 자리만 전략을 바꿨을 때의 이득 추정이 모두 0.006BB 이하(표준오차 0.004~0.011BB)였습니다. 추정이며 실제 덱의 최적 대응 이득이 아닙니다.';
const PF_ERRORS = {
  PFLAB_INVALID: '입력을 확인해 주세요(좌석 2~9, 스택 5~25BB, 상금 구조는 좌석 수에 맞아야 합니다).',
  PFLAB_TABLE_MISSING: '이 풀이에 필요한 올인 에퀴티 표가 없습니다.',
  PFLAB_TABLE_MISMATCH: '올인 에퀴티 표가 저장소에 고정된 값과 달라 쓰지 않았습니다.',
  PFLAB_TOO_LARGE: '이 설정의 풀이는 푸시/폴드 풀이가 쓸 수 있는 메모리를 넘어 시작하지 않았습니다.',
  PFLAB_NOT_READY: '아직 풀고 있습니다. 풀이가 끝나거나 멈춘 뒤에 볼 수 있습니다.',
  ICM_INVALID: '스택과 상금 구조를 확인해 주세요(스택은 1 이상의 정수, 2~9개).',
  PAYOUTS_INVALID: '상금 구조를 확인해 주세요(합 10000, 위 순위가 더 크거나 같게, 좌석 수 이하).',
};
export const pfError = (code) => PF_ERRORS[code] ?? labError(code);

/** Position names the page uses when a service did not send them. */
const PF_NAMES = { 2: ['SB', 'BB'], 3: ['BTN', 'SB', 'BB'], 4: ['UTG', 'BTN', 'SB', 'BB'], 5: ['UTG', 'CO', 'BTN', 'SB', 'BB'], 6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 9: ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'] };
export const pfPositions = (seats) => (PF_NAMES[seats] ? [...PF_NAMES[seats]] : []);
/** The position names of the preflop solver (shared/preflop-key.js PREFLOP_ORDERS_V3, which the result's positions are; copied here:
 * the page loads no module of shared/), for the stacks of its form. */
const PRE_NAMES = { 2: ['SB', 'BB'], 3: ['BTN', 'SB', 'BB'], 4: ['CO', 'BTN', 'SB', 'BB'], 5: ['HJ', 'CO', 'BTN', 'SB', 'BB'], 6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 8: ['UTG', 'UTG1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 9: ['UTG', 'UTG1', 'UTG2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'] };
export const preflopPositions = (seats) => (PRE_NAMES[seats] ? [...PRE_NAMES[seats]] : []);

/** What was solved, in words: seats, stacks, ante and the value basis (from `result.request`, never from the form). */
export function pfRequestLabel(request) {
  const stacks = request.stacksBb.map((bb) => String(bb)).join('·');
  const basis = request.payouts === null ? '칩 EV' : `ICM 상금 ${request.payouts.join('/')}`;
  return `${request.seats}인 · 스택 ${stacks}BB · ${request.ante ? '빅블라인드 앤티 1BB' : '앤티 없음'} · ${basis}`;
}
/**
 * Two results hold the same strategies when this is the same string: the same request, solved to the same point (a solve is
 * deterministic in its request and its iteration count, and a solve stopped early has other frequencies than a finished one).
 */
export const pfSetupKey = (result) => JSON.stringify([result.request.seats, result.request.stacksBb, result.request.ante, result.request.payouts, result.phase, result.iterations]);
/** What a miss says about the solve it was missed in. */
export const pfSetupLabel = (result) => `${pfRequestLabel(result.request)}${result.phase === 'stopped' ? ` · 반복 ${result.iterations}에서 중지` : ''}`;

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 8) : '?');
const BB4 = (value) => (Number.isFinite(value) ? (Math.round(value * 10000) / 10000).toFixed(4) : '—');

/** The name of the model a solve is exact in, in words. */
export function pfModelName(result) {
  const kind = result?.modelKind;
  if (kind === 'exact-pair') return '정확한 2인 표';
  if (kind === 'table-triple') return `표본 3인 표(팟 지분 표준오차 상한 ${(Math.round((result.tableStdErrBound ?? 0) * 10000) / 100).toFixed(2)}%p)`;
  if (kind === 'independent-seats') return `좌석 독립 근사 + 팟 최대 ${result.model?.maxIn ?? 3}인(그보다 많은 올인은 모델에 없음)`;
  return '모델 이름 없음';
}

/**
 * What the grid's header says. The claim line is there only for a solve that converged with a gain inside 0.01BB;
 * otherwise the exact in-model gain is shown as "덜 풀림". `files` are the table files the result is exact in.
 */
export function pfClaimView(result) {
  if (!result || result.gains === null || result.gains === undefined) return null;
  const files = Object.values(result.model?.tables ?? {}).map((entry) => `${entry.file} ${short(entry.sha256)}`);
  const model = pfModelName(result);
  const icm = result.request?.payouts !== null && result.request?.payouts !== undefined;
  const bySeat = Array.isArray(result.gains) && result.gains.length > 1 && Array.isArray(result.positions)
    ? ` (${result.gains.map((g, i) => `${result.positions[i] ?? `좌석 ${i + 1}`} ${BB4(g)}`).join(' · ')})` : '';
  const gain = `모델 안 최대 이득 ${BB4(result.maxGain)}BB/핸드${bySeat}${icm ? '(ICM 칩 환산 효용 기준)' : ''}`;
  const setup = result.request ? pfRequestLabel(result.request) : null;
  const progress = `반복 ${result.iterations}/${result.maxIterations}`;
  if (result.claim) {
    return { tone: 'ok', claim: '이 모델에서 이득 ≤ 0.01BB', model, setup, gain, files, progress,
      diagnostic: result.modelKind === 'independent-seats' ? PF_REAL_DECK_KO : null };
  }
  return { tone: 'warn', claim: null, model, setup, gain: `덜 풀림 — ${gain}`, files, progress, diagnostic: result.modelKind === 'independent-seats' ? PF_REAL_DECK_KO : null,
    stopped: result.phase === 'stopped' };
}

/** "UTG 푸시" or "BB 콜 · SB 올인에 대해". */
export function pfNodeLabel(node) {
  if (node.kind === 'push') return `${node.position} 푸시`;
  // the first seat that went in shoved; the seats after it called (a call can be for less than the shove)
  const [shover, ...callers] = node.facing;
  return `${node.position} 콜 · ${[`${shover} 올인`, ...callers.map((position) => `${position} 콜`)].join('·')}에 대해`;
}

/** The progress line of a running solve. */
export function pfProgressLine(progress) {
  if (!progress) return '';
  if (progress.phase === 'running') return `푸시/폴드 풀이 중 · 반복 ${progress.iterations}/${progress.maxIterations}`;
  if (progress.phase === 'stopped') return `중지됨 · 반복 ${progress.iterations}`;
  return progress.converged ? `풀이 완료 · 반복 ${progress.iterations}` : `반복 한도(${progress.maxIterations})까지 풀었지만 수렴하지 못했습니다.`;
}

/** The two shares a cell shows side by side: fold, and the action the node asks for (all-in, or the call). */
export function pfCellSegments(p, kind) {
  const go = Math.max(0, Math.min(1, p));
  return [{ slot: 'fold', share: 1 - go }, { slot: kind === 'push' ? 'allin' : 'passive', share: go }].filter((s) => s.share > 0.0005);
}
export function pfCellLabel(cls, p, kind) {
  const word = kind === 'push' ? '푸시' : '콜';
  return `${cls}: ${word} ${pct(p, 1)}, 폴드 ${pct(1 - p, 1)}`;
}

/** One question of the trainer: a hand class drawn by how many combos it has, at the node on screen. */
export function pfQuestion(grid, kind, random = Math.random) {
  const cells = grid.rows.flat();
  const combos = (cls) => (cls.length === 2 ? 6 : cls.endsWith('s') ? 4 : 12);
  const total = cells.reduce((sum, cell) => sum + combos(cell.cls), 0);
  let draw = random() * total;
  let picked = cells[cells.length - 1];
  for (const cell of cells) { draw -= combos(cell.cls); if (draw < 0) { picked = cell; break; } }
  return { key: grid.key, seat: grid.seat, kind, cls: picked.cls, p: picked.p };
}
/** The grade of an answer ('go' or 'fold'): a mixed cell (between 10% and 90%) takes either answer, the rest has one. */
export function pfGrade(question, answer) {
  const { p } = question;
  const mixed = p > 0.1 && p < 0.9;
  const best = p >= 0.5 ? 'go' : 'fold';
  const verdict = mixed ? 'mixed' : answer === best ? 'correct' : 'wrong';
  const word = question.kind === 'push' ? '푸시' : '콜';
  // near a limit of the mixed range one decimal can read the same on both sides of it: then two decimals say which side it is on
  const near = Math.abs(p - 0.1) < 0.0005 || Math.abs(p - 0.9) < 0.0005;
  const pc = (share) => pct(share, near ? 2 : 1);
  const text = mixed ? `혼합 전략 칸입니다(${word} ${pc(p)}; ${word} 확률이 10%보다 크고 90%보다 작으면 어느 쪽도 틀리지 않습니다).`
    : verdict === 'correct' ? `맞았습니다. 이 칸은 ${best === 'go' ? word : '폴드'}(${word} ${pc(p)})입니다.`
      : `이 칸은 ${best === 'go' ? word : '폴드'}입니다(${word} ${pc(p)}).`;
  return { verdict, text, best };
}

/** The calculator's answer as table rows of text. */
export function icmRows(answer) {
  return answer.seats.map((seat, i) => ({
    seat: i + 1,
    stack: String(seat.stack),
    chips: pct(seat.chipShare, 1),
    prize: pct(seat.prizeShare, 1),
    gap: `${seat.prizeShare >= seat.chipShare ? '+' : '−'}${(Math.abs(seat.prizeShare - seat.chipShare) * 100).toFixed(1)}%p`,
  }));
}
/** The bubble factors of the calculator's answer: row seat risking against column seat. */
export function icmBubbleRows(answer) {
  return answer.bubble.map((row, i) => ({
    seat: i + 1,
    cells: row.map((entry, j) => {
      if (entry === null) return { text: '—', detail: '', note: '' };
      if (entry.status === 'ok') return { text: entry.bf.toFixed(2), detail: `필요 ${pct(entry.breakEvenEquity, 1)} · +${(entry.riskPremium * 100).toFixed(1)}%p`, note: `필요한 승률 ${pct(entry.breakEvenEquity, 1)} (칩 EV 50% + 리스크 프리미엄 ${(entry.riskPremium * 100).toFixed(1)}%p)` };
      return { text: '—', detail: '', note: entry.status === 'flat' ? '모든 입상 순위의 상금이 같아 견줄 수 없습니다' : '계산 한계로 값을 내지 않았습니다' };
    }),
  }));
}

/** The payout structure of a calculator answer, as it was computed. */
export const icmPayoutLabel = (payouts) => (payouts.presetId === 'custom' ? payouts.shares.join('/') : `${payouts.presetId} (${payouts.shares.join('/')})`);

// ---- Large-field ICM and the game simulation (#472 PR-C) ----------------------------------------------------------------
// What the two computations answer, as lines of text and cells the page draws (no DOM here). Every number is an estimate of an
// expected prize in the prize list's own unit under named model assumptions, never chips or BB, and never a proof of skill,
// profit or a GTO answer. Where a number is exact the page says so and shows no sample notation; where it is sampled it shows
// its standard error and sample count; where it cannot say, it says that instead of a number.
export const FIELD_ICM_NOTE_KO = '표시한 값은 상금 목록의 단위로 잰 기대 상금의 추정치입니다(칩이나 BB가 아닙니다). 필드 모형 가정(아래)에서 계산한 근사이며, 실력·수익·GTO 정답의 증명이 아닙니다. 버블 팩터는 단위 없는 비율, 위험 프리미엄은 확률 차이, 지분은 비율입니다.';
export const FGS_NOTE_KO = '게임 시뮬레이션은 모든 자리가 푸시/폴드 균형 정책으로 플레이한다는 가정에서 표본으로 잰 기대 상금(상금 목록의 단위)입니다. 근사이며, 실제 상대의 플레이·실력·수익·GTO 정답의 증명이 아닙니다.';
export const FGS_DEPTH0_NOTE_KO = '깊이 0은 지금 스택에 대한 표 ICM 값 그 자체입니다. 표본·푸시/폴드 가정·절단이 없는 정의된 값이며, 실력·수익·GTO 정답의 증명이 아닙니다.';
export const FGS_DEPTH0_ASSUMPTIONS = ['값은 shared/icm.js 표 ICM(스택 비례 확률의 Malmuth-Harville)이 지금 스택에 대해 계산한 기대 상금입니다.', '앞으로의 핸드는 보지 않습니다(깊이 0).'];
export const FIELD_MODEL_RANGE_NOTE_KO = '필드 모형을 바꾸면 이만큼 달라진다는 민감도이며 오차 한계가 아닙니다.';
const COMPUTE_ERRORS = {
  LAB_ICM_INVALID: '입력이 맞지 않습니다.',
  LAB_ICM_LIMIT: '이 입력은 계산 한도(작업량)를 넘습니다. 표본이나 상금 칸을 줄여 주세요.',
  LAB_FGS_OUT_OF_RANGE: '첫 핸드가 푸시/폴드 정책의 범위 밖입니다(둘째로 큰 스택 25BB 이하, 가장 큰 스택 1000BB 이하여야 합니다).',
  LAB_FGS_UNREACHED: '그 이력은 정책이 거의 가지 않아 비교할 표본을 모으지 못했습니다.',
  LAB_TIMEOUT: '시간 안에 끝나지 않았습니다(필드 30초·게임 시뮬레이션 90초). 표본이나 깊이를 줄여 주세요. 부분 추정은 내지 않습니다.',
  LAB_TOO_LARGE: '이 기계의 남는 메모리로는 이 계산을 할 수 없습니다.',
  LAB_FAILED: '계산이 끝나지 못했습니다(메모리 부족일 수 있습니다). 입력을 줄여 주세요.',
  LAB_BUSY: '다른 계산이 진행 중입니다. 끝난 뒤에 다시 눌러 주세요.',
  LAB_STUCK: '이전 계산을 멈춘 것을 확인하지 못해 새 계산을 시작하지 않았습니다. 학습 서비스를 다시 시작하면 풀립니다.',
  GRID_LOCKED: ERRORS.GRID_LOCKED,
  PAYLOAD_TOO_LARGE: '요청이 너무 큽니다(상금 칸이 많습니다).',
  USAGE: '요청 형식이 올바르지 않습니다.',
};
/** The sentence for a refusal of the large-field routes; `detail` is the module's own sentence (printable text) or the counts of an unreached history. */
export function computeError(code, detail = null) {
  const base = COMPUTE_ERRORS[code] ?? labError(code);
  if (code === 'LAB_ICM_INVALID' && typeof detail === 'string' && /^[\x20-\x7e]{1,200}$/.test(detail)) return `${base} (${detail})`;
  if (code === 'LAB_FGS_UNREACHED' && detail && Number.isSafeInteger(detail.accepted) && Number.isSafeInteger(detail.attempts) && detail.attempts > 0) {
    return `${base} (시도 ${detail.attempts}회 가운데 이력과 맞은 것 ${detail.accepted}회)`;
  }
  return base;
}

const sig = (value) => (Number.isFinite(value) ? String(Number(value.toPrecision(6))) : '—');
// A guaranteed prize and a total are shown as they are (the shortest text that reads back to the same number): rounding them would show a sum that is not the one it stands for.
const full = (value) => (Number.isFinite(value) ? String(value) : '—');
// A sampled estimate is written with the decimals its own error needs (two significant digits of the error), never fewer than the
// six significant digits of the value: an error of 0.1 on a value of a billion is not shown as a rounded billion. An exact value is
// written in full (the shortest text that reads back to the same number).
const MAX_DECIMALS = 15;
const decimalsFor = (value, se) => {
  const ofValue = value === 0 || !Number.isFinite(value) ? 0 : Math.max(0, 5 - Math.floor(Math.log10(Math.abs(value))));
  const ofError = Number.isFinite(se) && se > 0 ? Math.max(0, 1 - Math.floor(Math.log10(se))) : 0;
  return Math.min(MAX_DECIMALS, Math.max(ofValue, ofError));
};
const fixed = (value, decimals) => String(Number(value.toFixed(Math.min(MAX_DECIMALS, decimals))));
// (a value that is not zero is not written as zero: where the decimals would erase it it is scientific)
const est = (value, se, least = 0) => {
  if (!Number.isFinite(value)) return '—';
  const text = fixed(value, Math.max(decimalsFor(value, se), least));
  return Number(text) === 0 && value !== 0 ? value.toExponential(3) : text;
};
/** The decimals two point estimates that are compared share, raised until the order they show is the order they have (equal stay equal). */
function commonDecimals(a, b, resolved = true) {
  let decimals = Math.max(decimalsFor(a.value, a.se), decimalsFor(b.value, b.se));
  // (a difference that is not resolved is not made visible: the two are written with the most decimals at which they read the same, so that
  // neither more digits nor a rounding boundary between them shows the numerical noise as a direction)
  if (!resolved) {
    let same = decimals;
    while (same > 0 && fixed(a.value, same) !== fixed(b.value, same)) same -= 1;
    return { exactly: same };
  }
  const want = Math.sign(a.value - b.value);
  while (decimals < MAX_DECIMALS && Math.sign(Number(a.value.toFixed(decimals)) - Number(b.value.toFixed(decimals))) !== want) decimals += 1;
  return decimals;
}
/** A share of a total as a percentage with the decimals its error needs (at least three). */
const pctDecimals = (se) => Math.min(MAX_DECIMALS, Math.max(3, Number.isFinite(se) && se > 0 ? 1 - Math.floor(Math.log10(se * 100)) : 0));
// (a positive number that the decimals would write as zero is written in scientific notation: a share or an error is never erased)
const fixedOrExp = (x, decimals) => { const text = x.toFixed(decimals); return Number(text) === 0 && x !== 0 ? x.toExponential(3) : text; };
function pctEst(share, se) {
  if (!Number.isFinite(share)) return '—';
  const x = share * 100;
  let text = fixedOrExp(x, pctDecimals(se));
  // (a share below the whole is not written as the whole)
  if (x < 100 && Number(text) === 100) {
    text = String(x);
    for (let decimals = pctDecimals(se) + 1; decimals <= MAX_DECIMALS; decimals += 1) { if (Number(x.toFixed(decimals)) < 100) { text = x.toFixed(decimals); break; } }
  }
  return `${text}%`;
}
const pctExp = (share, digits) => (Number.isFinite(share) ? `${fixedOrExp(share * 100, digits)}%` : '—');
const pctPair = (share, se) => `${pctEst(share, se)} ± ${fixedOrExp(se * 100, pctDecimals(se))}%`;
const exactMethod = (method) => method === 'closed-form' || method === 'exact';
/** Splits a value into the guaranteed prize and the part above it; the total is shown only when it gives the part back exactly. */
function splitText(value, excess, floor, se, exact) {
  const part = exact ? full(excess) : `${est(excess, se)} ± ${sig(se)}`;
  if (!(floor > 0)) return { text: exact ? `${full(value)} (정확)` : `${est(value, se)} ± ${sig(se)}`, total: true };
  const back = value - floor === excess;
  const body = excess === 0 ? `보장 ${full(floor)} + 초과분 0` : `보장 ${full(floor)} + 초과분 ${part}`;
  return { text: back ? `${body} (합계 ${full(value)})` : `${body} (합산하면 정밀도 때문에 초과분이 정확하게 남지 않아 합계는 보이지 않습니다)`, total: back };
}
const effective = (samples) => samples - Math.floor(samples / 2);

function seatRows(result) {
  const exact = exactMethod(result.method);
  const samples = result.sampling?.samples ?? null;
  return result.seats.map((seat) => {
    const split = splitText(seat.equity.value, seat.equity.excess, result.floor, seat.equity.se, exact);
    const share = !split.total ? '—' : exact ? pctEst(seat.share, 0) : pctPair(seat.share, seat.equity.se / result.pool);
    return {
      seat: seat.seat + 1,
      hero: seat.seat === result.hero,
      stack: full(seat.stack),
      value: split.text,
      share,
      notes: [exact ? '필드 모형 가정에서 정확' : `표본 ${samples}개`, ...(seat.thin ? ['희귀 상금은 표본이 못 봤을 수 있습니다'] : [])],
    };
  });
}
function fieldLine(result) {
  const exact = exactMethod(result.method);
  const people = result.players - result.seats.length;
  if (!exact) return '필드 전체의 합은 표본 오차를 산출하지 않아 보이지 않습니다(좌석별 값만 보입니다).';
  const { fieldEquity: field, floor } = result;
  if (!(floor > 0)) return `필드 ${people}명의 합: ${full(field.value)} (정확)`;
  const back = field.value - people * floor === field.excess;
  return `필드 ${people}명의 합: 보장 ${people}×${full(floor)} + 초과분 ${full(field.excess)}${back ? ` (합계 ${full(field.value)})` : ' (합산하면 정밀도 때문에 초과분이 정확하게 남지 않아 합계는 보이지 않습니다)'}`;
}
function bubbleRows(result) {
  const exact = exactMethod(result.method);
  const samples = result.sampling?.samples ?? null;
  return result.bubble.map((row) => {
    const out = { villain: row.villain + 1, lines: [] };
    if (row.status === 'flat') { out.lines.push('모든 상금이 같거나 위험이 없어 정의되지 않습니다(숫자 없음).'); return out; }
    if (row.status === 'noisy') { out.lines.push('표본이 너무 적어 비율을 정할 수 없습니다(숫자 없음).'); return out; }
    if (row.status !== 'ok') { out.lines.push('수치 한계로 값을 내지 않았습니다(숫자 없음).'); return out; }
    // A row of a sampled run says itself whether its ratio is exact (`source`). An older service's rows do not say: they are
    // not called exact unless the whole result is.
    if (exact || row.source === 'exact') {
      out.lines.push(`버블 팩터 ${sig(row.bf)} (정확) · 위험 프리미엄 ${sig(row.riskPremium)} (정확)`);
      return out;
    }
    // (no observed variance is not an error of 0: neither ± 0 nor an interval of one point is shown)
    if (row.se === 0) {
      out.lines.push(`버블 팩터 ${sig(row.bf)} · 위험 프리미엄 ${sig(row.riskPremium)}`);
      out.lines.push(`관측된 분산 0(표본 ${samples} 가운데 뒤 절반 ${effective(samples)}개): 값이 같을 뿐 정확하다는 뜻이 아닙니다`);
      return out;
    }
    out.lines.push(`버블 팩터 ${sig(row.bf)} ± ${sig(row.se)} · 위험 프리미엄 ${sig(row.riskPremium)} ± ${sig(row.riskPremiumSe)}`);
    if (Array.isArray(row.sampling95)) out.lines.push(`95% 구간 [${sig(row.sampling95[0])}, ${sig(row.sampling95[1])}] (표본 ${samples} 가운데 뒤 절반 ${effective(samples)}개로 추정)`);
    return out;
  });
}
/** One answer of the field route ({ kind: 'field' | 'models', ... }) as sections of rows and lines. */
export function fieldIcmView(answer) {
  const sections = [];
  const notes = [FIELD_ICM_NOTE_KO];
  const one = (title, result) => ({
    title,
    method: result.method,
    sampling: exactMethod(result.method) ? '정확' : `표본 ${result.sampling.samples}개 · 시드 ${result.sampling.seed}`,
    model: result.model,
    seats: seatRows(result),
    field: fieldLine(result),
    bubble: bubbleRows(result),
  });
  if (answer.kind === 'models') {
    sections.push(one('같은 폭 모형(필드가 같은 스택)', answer.equal), one('퍼진 모형(필드 스택이 흩어짐)', answer.spread));
    const range = answer.modelRange.map((row, i) => {
      const right = answer.spread.seats[i];
      const both = exactMethod(answer.equal.method) && exactMethod(answer.spread.method);
      // (an endpoint of an exact answer is its exact value; a sampled one has the decimals of its error)
      // (the exact model's endpoint is its exact value)
      const exactEnd = exactMethod(answer.equal.method) ? answer.equal.seats[i].equity.excess : null;
      const edge = (x, roundTrip = false) => (x === exactEnd || roundTrip || !(row.gapSe > 0) ? full(x) : est(x, row.gapSe));
      // (the rendered ends are what is compared: where they would read as one or in the wrong order, they are written round-trip)
      let lowText = edge(row.low);
      let highText = edge(row.high);
      if (row.low < row.high && !(Number(lowText) < Number(highText))) { lowText = edge(row.low, true); highText = edge(row.high, true); }
      const base = { seat: row.seat + 1, floor: row.floor > 0 ? `보장 ${full(row.floor)}` : null, span: `초과분 ${lowText} … ${highText}` };
      if (both) return { ...base, diff: `정확한 차이 ${full(row.diff)}`, note: null };
      // a thin endpoint gives no number of sensitivity either (the span would be read as one)
      if (right.thin) return { ...base, span: '—', diff: null, note: '희귀 상금의 관측이 충분하지 않아 모형 간 차이를 정할 수 없습니다.' };
      return { ...base, diff: `차이(퍼진−같은 폭) ${est(row.diff, row.gapSe)} ± ${sig(row.gapSe)}`, note: `퍼진 모형 표본 ${answer.spread.sampling.samples}개 · 같은 폭 모형은 ${exactMethod(answer.equal.method) ? '정확' : '표본'}` };
    });
    return { kind: 'models', sections, range, rangeNote: FIELD_MODEL_RANGE_NOTE_KO, assumptions: answer.equal.assumptions, notes };
  }
  sections.push(one(`필드 모형: ${answer.model.kind}`, answer));
  return { kind: 'field', sections, range: [], rangeNote: null, assumptions: answer.assumptions, notes };
}

// The resolution rule, the same for every number of the game simulation: a value with a resolution is judged against it.
function noiseText(value, se, resolution, samples, least = null) {
  // (`least`: the decimals the value shares with the one it is compared to; none for a value that stands alone, which is written as it is)
  const exactly = least !== null && typeof least === 'object' ? least.exactly : null;
  const plain = (x) => (least === null ? full(x) : exactly !== null ? fixed(x, exactly) : fixed(x, least));
  const sampled = (x) => (exactly !== null ? fixed(x, exactly) : est(x, se, least ?? 0));
  if (!Number.isFinite(value)) return '—';
  if (resolution !== undefined) {
    if (Math.abs(value) <= resolution) return { text: `${sig(value)}`, gray: true, note: `해상도(${sig(resolution)}) 아래(차이로 쓰지 않습니다)` };
    if (se === 0 && samples > 0) return { text: plain(value), gray: false, note: `관측된 분산 0(표본 ${samples}): 값이 같을 뿐 정확하다는 뜻이 아닙니다 · 해상도 ${sig(resolution)}` };
    if (se > 0 && se <= resolution) return { text: plain(value), gray: false, note: `표준오차는 double 해상도(${sig(resolution)}) 아래입니다` };
    return { text: `${sampled(value)} ± ${sig(se)}`, gray: false, note: `해상도 ${sig(resolution)}` };
  }
  return { text: `${sampled(value)} ± ${sig(se)}`, gray: false, note: null };
}
const asCell = (x) => (typeof x === 'string' ? { text: x, gray: false, note: null } : x);
const total = (list) => (Array.isArray(list) ? list.reduce((a, b) => a + b, 0) : 0);
/** One answer of the game-simulation route ({ kind: 'fgs' | 'fgsDecision', ... }) as rows and lines. */
export function fgsView(answer) {
  const notes = [FGS_NOTE_KO];
  if (answer.kind === 'fgs') {
    if (answer.depth === 0) {
      return { kind: 'fgs', exact: true, headline: '정확(ICM 정의, 깊이 0: 표본이 없습니다)', values: answer.values.map((row) => ({ seat: row.seat + 1, cell: { text: full(row.value), gray: false, note: null } })), diagnostics: [], assumptions: FGS_DEPTH0_ASSUMPTIONS, notes: [FGS_DEPTH0_NOTE_KO] };
    }
    const values = answer.values.map((row) => ({ seat: row.seat + 1, cell: asCell(noiseText(row.value, row.se, row.resolution, answer.samples)) }));
    return { kind: 'fgs', exact: false, headline: `깊이 ${answer.depth} · 표본 ${answer.samples}개 · 시드 ${answer.seed}`, values, diagnostics: diagnostics(answer, answer.samples), assumptions: answer.assumptions, notes };
  }
  const horizon = (view, title) => {
    const decimals = Number.isFinite(view.fold.value) && Number.isFinite(view.shove.value) ? commonDecimals(view.fold, view.shove, view.gain.resolved !== false) : null;
    return {
    title,
    // (fold and shove share their decimals: what is shown never orders them otherwise than they are)
    fold: asCell(noiseText(view.fold.value, view.fold.se, view.fold.resolution, answer.accepted, decimals)),
    shove: asCell(noiseText(view.shove.value, view.shove.se, view.shove.resolution, answer.accepted, decimals)),
    gain: view.gain.resolved === false
      ? { text: '이 계산으로는 두 선택의 차이를 정할 수 없습니다', gray: true, note: null, unresolved: true }
      : { ...asCell(noiseText(view.gain.value, view.gain.se, view.gain.resolution, answer.accepted)), unresolved: false },
    };
  };
  const rolls = [];
  if (answer.heroOutside === true) rolls.push('이 비교는 정책 결정이 아니라 강제된 푸시와 폴드의 비교(off-policy)입니다.');
  return {
    kind: 'fgsDecision',
    exact: false,
    headline: `${answer.hand} · 깊이 ${answer.depth} · 채택 ${answer.accepted}/${answer.attempts} · 시드 ${answer.seed}`,
    horizons: [horizon(answer.afterOneHand, '한 핸드 뒤'), horizon(answer.afterDepth, `깊이 ${answer.depth} 뒤`)],
    diagnostics: [...rolls, ...diagnostics(answer, 2 * answer.accepted)],
    assumptions: answer.assumptions,
    notes,
  };
}
function diagnostics(answer, rollouts) {
  const lines = [];
  const range = total(answer.truncated?.range);
  const policySet = total(answer.truncated?.policySet);
  lines.push(`범위 밖으로 나가 표 ICM으로 끝낸 롤아웃: ${range}/${rollouts}`);
  lines.push(`정책 집합에 풀이가 없어 끝낸 롤아웃: ${policySet}/${rollouts}${answer.lowCoverage ? ' — 정책 집합이 이 계산을 충분히 덮지 못합니다' : ''}`);
  lines.push(answer.decisionVisits === 0 ? '결정이 한 번도 일어나지 않았습니다(비율 없음).' : `결정 방문 ${answer.decisionVisits}번 가운데 정책 행이 없는 비율: ${pctExp(answer.outsideModel, 1)}`);
  lines.push(`수렴하지 못한 풀이: ${answer.unconverged}/${answer.solves}`);
  return lines;
}

// ---- the forms of the two computations -------------------------------------------------------------------------------
// Text fields read into the request body the routes take (shapes only; the service and the modules say what the numbers mean).
const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
/** A list of numbers separated by commas or spaces, at most `max` of them. */
export function parseNumberList(text, max) {
  const parts = String(text ?? '').split(/[\s,]+/).filter((part) => part !== '');
  if (parts.length === 0 || parts.length > max || !parts.every((part) => NUMBER.test(part))) return null;
  const list = parts.map(Number);
  return list.every(Number.isFinite) ? list : null;
}
const optionalWhole = (text) => {
  const value = String(text ?? '').trim();
  if (value === '') return undefined;
  return /^\d{1,15}$/.test(value) ? Number(value) : null;
};
/** The request of the field route from the form's values (text), or the sentence for what is wrong. */
export function readFieldIcmForm(values) {
  const players = optionalWhole(values.players);
  const totalChips = Number(String(values.totalChips ?? '').trim());
  const stacks = parseNumberList(values.stacks, 9);
  const prizes = parseNumberList(values.prizes, 10000);
  // (an empty field is the default, text that is not a whole number is an error: null must not turn into the default)
  const asked = optionalWhole(values.hero);
  const seat = asked === undefined ? 1 : asked;
  const hero = seat === null ? null : seat - 1;
  if (players === undefined || players === null) return { ok: false, message: '총 인원은 정수로 적어 주세요.' };
  if (!Number.isFinite(totalChips) || String(values.totalChips ?? '').trim() === '') return { ok: false, message: '필드 전체의 총 칩을 숫자로 적어 주세요.' };
  if (stacks === null) return { ok: false, message: '앞 테이블의 스택을 쉼표로 구분한 숫자(9개까지)로 적어 주세요.' };
  if (prizes === null) return { ok: false, message: '상금 목록을 쉼표로 구분한 숫자(1등부터, 10,000칸까지)로 적어 주세요.' };
  if (hero === null || hero < 0 || hero >= stacks.length) return { ok: false, message: '영웅 좌석은 앞 테이블 스택의 순번(1부터)이어야 합니다.' };
  const samples = optionalWhole(values.samples);
  const seed = optionalWhole(values.seed);
  if (samples === null || seed === null) return { ok: false, message: '표본 수와 시드는 비워 두거나 정수로 적어 주세요.' };
  const body = { players, totalChips, table: { stacks, hero }, prizes };
  if (samples !== undefined) body.samples = samples;
  if (seed !== undefined) body.seed = seed;
  if (values.models === 'one') {
    const field = { model: values.model };
    if (values.model === 'spread') {
      const cv = String(values.cv ?? '').trim();
      if (cv !== '' && !NUMBER.test(cv)) return { ok: false, message: '변동계수는 숫자로 적어 주세요.' };
      field.cv = cv === '' ? 1 : Number(cv);
    }
    if (values.model === 'groups') {
      const groups = [];
      for (const piece of String(values.groups ?? '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean)) {
        const pair = parseNumberList(piece.replace(/[x×:]/gi, ' '), 2);
        if (pair === null || pair.length !== 2) return { ok: false, message: '그룹은 "인원 스택" 쌍을 세미콜론으로 구분해 적어 주세요(예: 50 40; 20 90).' };
        groups.push({ count: pair[0], stack: pair[1] });
      }
      if (groups.length === 0) return { ok: false, message: '그룹 모형에는 그룹이 하나 이상 필요합니다.' };
      field.groups = groups;
    }
    body.models = 'one';
    body.field = field;
  }
  return { ok: true, body };
}
/** The request of the game-simulation route from the form's values (text), or the sentence for what is wrong. */
export function readFgsForm(values) {
  const stacks = parseNumberList(values.stacks, 9);
  const prizes = parseNumberList(values.prizes, 9);
  if (stacks === null) return { ok: false, message: '스택을 쉼표로 구분한 숫자(9개까지)로 적어 주세요.' };
  if (prizes === null) return { ok: false, message: '상금 목록을 쉼표로 구분한 숫자(9개까지)로 적어 주세요.' };
  const blinds = [];
  for (const piece of String(values.blinds ?? '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean)) {
    const triple = parseNumberList(piece, 3);
    if (triple === null || triple.length < 2) return { ok: false, message: '블라인드는 "SB BB 앤티" 레벨을 세미콜론으로 구분해 적어 주세요(예: 50 100 0; 100 200 25). 앤티는 생략하면 0입니다.' };
    blinds.push({ sb: triple[0], bb: triple[1], ante: triple[2] ?? 0 });
  }
  if (blinds.length === 0 || blinds.length > 64) return { ok: false, message: '블라인드 레벨을 1개 이상 64개까지 적어 주세요.' };
  const askedButton = optionalWhole(values.button);
  const seatOfButton = askedButton === undefined ? 1 : askedButton;
  const button = seatOfButton === null || seatOfButton < 1 ? null : seatOfButton - 1;
  const depth = optionalWhole(values.depth);
  const samples = optionalWhole(values.samples);
  const maxSolves = optionalWhole(values.maxSolves);
  const seed = optionalWhole(values.seed);
  if (button === null || depth === undefined || depth === null) return { ok: false, message: '버튼 좌석(1부터)과 깊이를 정수로 적어 주세요(깊이 0이면 ICM 자체).' };
  if (samples === null || maxSolves === null || seed === null) return { ok: false, message: '표본 수·풀이 수·시드는 비워 두거나 정수로 적어 주세요.' };
  const body = { stacks, prizes, blinds, button, depth };
  if (samples !== undefined) body.samples = samples;
  if (maxSolves !== undefined) body.maxSolves = maxSolves;
  if (seed !== undefined) body.seed = seed;
  if (values.decision === true) {
    const seatOfHero = optionalWhole(values.hero);
    const hero = typeof seatOfHero === 'number' && seatOfHero >= 1 ? seatOfHero - 1 : null;
    const hand = String(values.hand ?? '').trim();
    const history = String(values.history ?? '').trim();
    if (hero === null || !/^[2-9TJQKA]{2}[so]?$/.test(hand) || !/^[01]{0,8}$/.test(history)) {
      return { ok: false, message: '결정은 영웅 좌석(1부터), 손패 종류(예: AKs, 77, 72o), 앞선 행동(0=폴드·1=푸시를 이어 쓴 문자열; 첫 행동이면 비움)으로 적어 주세요.' };
    }
    body.decision = { hero, hand, history };
  }
  return { ok: true, body };
}


// ---- the preflop tab (#498) ------------------------------------------------------------------------------------
// Words and view models for the deep preflop solve. What the service gives is the summary and the nodes of a finished result
// (training/preflop-solver/lab-view.js); this file reads them and never computes a value of its own. Nothing here says "GTO
// answer": the gains are best-response gains inside the simplified game the labels name.
export const PREFLOP_HONESTY_KO = '프리플랍 풀이는 좌석마다 15~100BB인 판을 칩 EV 또는 ICM(상금 구조)으로, 정해 둔 벳 크기만 있는 단순화한 게임으로 푼 근사 균형입니다. EV는 칩 EV면 시작 스택에서의 변화(BB), ICM이면 기대 상금 가치의 변화를 칩으로 환산한 값(상금 등가 BB)이고, 이득은 그 단순화한 게임 안에서 잰 최적 대응 이득입니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가·플레이 리포트에 아무것도 넣지 않고 기준표를 쓰지도 견주지도 않습니다. 끝난 풀이의 결과는 이 컴퓨터의 사용자 캐시 폴더에 남아 같은 설정을 다시 풀 때 쓰입니다(지워도 됩니다).';
export const PREFLOP_UNSUPPORTED_KO = '이 판은 아직 프리플랍 풀이가 받지 않습니다.';
// (#498 PR-B2a, PR-B2b: only a study service of before B2a still says 'stacks', and one of before B2b 'payouts'; with the new files on
// disk it cannot solve a new preflop request at all — its solve child is the new one — so the words say to start it again before
// solving)
const PREFLOP_OLD_SERVICE_KO = '지금 떠 있는 학습 서비스가 이전 판입니다. 학습 서비스를 다시 띄운 뒤 푸세요.';
const PREFLOP_UNSUPPORTED_REASONS = { stacks: `좌석마다 스택이 다릅니다 — ${PREFLOP_OLD_SERVICE_KO}`, payouts: `상금 구조의 ICM은 아직 풀지 않습니다 — ${PREFLOP_OLD_SERVICE_KO}` };
/** Prizes that pay every seat the same (#498 PR-B2b, reason 'icm-flat'): ICM values every seat at 0, so there is nothing to solve. */
export const PREFLOP_ICM_FLAT_KO = '모든 자리의 상금이 같아 풀 것이 없습니다.';
export const PREFLOP_GONE_KO = '결과가 더 이상 없습니다 — 다시 풀기';
export const PREFLOP_CLAIM_KO = '이 모델에서 이득 ≤ 0.01BB';
/** The claim of a result in prize money (#498 PR-B2b, DESIGN §13.8): its gains are prize-equivalent big blinds. */
export const PREFLOP_ICM_CLAIM_KO = '이 모델에서 이득 ≤ 0.01 상금 등가 BB';
/**
 * The unit a finished result's values are in, by the summary's utility (#498 PR-B2b, DESIGN §13.8): chip EV in big blinds, the
 * change from the starting stack; ICM in prize-equivalent big blinds, the change of the expected prize value. Never the form's:
 * what was solved says it. (A summary of before B2b has no utility: chip EV.)
 */
export function preflopUnits(summary) {
  if (summary?.utility?.kind === 'icm') return { icm: true, unit: ' 상금 등가 BB', change: '기대 상금 가치의 변화, 상금 등가 BB' };
  return { icm: false, unit: 'BB', change: '시작 스택에서의 변화' };
}
// (Rounded alike on both sides of zero: two seats' EVs of a zero-sum game read as opposites.)
const evLabel = (value) => evText(value, { sign: true, none: '—' });
const PREFLOP_ERRORS = {
  LAB_SPEC_INVALID: '입력을 확인해 주세요(인원 2~9, 스택 15~100BB·소수 둘째 자리까지, 앤티는 끔 또는 BB의 10~100%).',
  LAB_TIMEOUT: '시한 안에 끝나지 않아 멈췄습니다. 값은 보이지 않습니다.',
  LAB_FAILED: '풀이가 끝나지 못했습니다. 값은 보이지 않습니다.',
  LAB_NOT_FOUND: '그 풀이를 찾을 수 없습니다. 다시 풀어 주세요.',
  LAB_NOT_READY: '아직 풀고 있습니다. 풀이가 끝난 뒤에 볼 수 있습니다.',
  LAB_TOO_LARGE: '이 판의 풀이는 쓸 수 있는 메모리를 넘어 시작하지 않았습니다.',
};
/** A refused preflop request in words; `answer`, when it is the one that was refused, may say why (`reason`, `needed`, `limit`). */
export function preflopError(code, answer = null) {
  const own = answer?.code === code ? answer : {};
  if (code === 'PREFLOP_UNSUPPORTED') {
    // (prizes that pay every seat the same are not a request to be taken later: there is nothing to solve)
    if (own.reason === 'icm-flat') return PREFLOP_ICM_FLAT_KO;
    return [PREFLOP_UNSUPPORTED_KO, PREFLOP_UNSUPPORTED_REASONS[own.reason], own.reason in PREFLOP_UNSUPPORTED_REASONS ? null : '다음 단계에서 지원합니다.'].filter(Boolean).join(' ');
  }
  if (code === 'LAB_NOT_FOUND' && own.reason === 'gone') return PREFLOP_GONE_KO;
  if (code === 'LAB_TOO_LARGE' && Number.isFinite(own.needed) && Number.isFinite(own.limit)) {
    return `이 풀이에는 메모리 ${bytesLabel(own.needed)}가 필요한데 허용량은 ${limitLabel(own.limit)}입니다. 허용량은 이 컴퓨터의 물리 메모리로 정해져(40%, 최대 16 GiB) 다른 프로그램을 닫아도 늘지 않으니, 인원이나 스택을 줄여 주세요.`;
  }
  return PREFLOP_ERRORS[code] ?? pfError(code);
}

const PREFLOP_PHASE_WORDS = { preparing: '준비하는 중', iterating: '반복하는 중', encoding: '결과를 부호화하는 중' };
/** One line on where a preflop solve stands, from its metadata (`{ state, phase, iteration, maxIterations, elapsedMs, limitMs, code }`). */
export function preflopStateLine(meta) {
  if (!meta) return '';
  const counted = Number.isSafeInteger(meta.maxIterations) ? `반복 ${meta.iteration ?? 0}/${meta.maxIterations}` : `반복 ${meta.iteration ?? 0}`;
  const elapsed = Number.isFinite(meta.elapsedMs) ? ` · ${durationLabel(meta.elapsedMs)} 경과` : '';
  if (meta.state === 'starting') return '프리플랍 풀이를 시작합니다. 표를 읽고 트리를 만듭니다.';
  if (meta.state === 'running' || meta.state === 'finishing') return `${PREFLOP_PHASE_WORDS[meta.phase] ?? '진행 중'} · ${counted}${elapsed}`;
  if (meta.state === 'done') return `풀이 완료 · 반복 ${meta.iteration ?? 0}${elapsed}`;
  if (meta.state === 'stopped') return `중지했습니다 · 반복 ${meta.iteration ?? 0}. 중지한 풀이의 값은 보이지 않습니다.`;
  if (meta.state === 'failed') {
    if (meta.code === 'LAB_TIMEOUT' && Number.isFinite(meta.limitMs)) return `시한(${durationLabel(meta.limitMs)}) 안에 끝나지 않아 멈췄습니다. 값은 보이지 않습니다.`;
    return preflopError(meta.code ?? 'LAB_FAILED');
  }
  return '';
}

/** What was solved, in words (from the summary, never from the form): one stack for all, or each seat's by its position (#498 PR-B2a). */
export function preflopSetupLabel(summary) {
  const ante = summary.anteBbPercent > 0 ? `BB 앤티 ${summary.anteBbPercent}%` : '앤티 없음';
  const stacks = summary.stacksBb;
  // equal in chips (a summary of an older service may carry a stack with float noise, 15.1 + 0.2 for 15.3)
  const chips = stacks.map((stack) => Math.round(stack * 100));
  const same = chips.every((value) => value === chips[0]);
  const stack = same ? `${bb(stacks[0])}BB(모든 좌석 같음)` : `${stacks.map((value, s) => `${summary.positions?.[s] ?? `${s + 1}번`} ${bb(value)}`).join(' · ')}BB`;
  // (#498 PR-B2b: the prizes it was solved for, in percent of the pool by place, and ICM)
  const basis = preflopUnits(summary).icm ? `상금 ${summary.utility.prizes.map((share) => share / 100).join('/')} · ICM` : '칩 EV';
  return `${summary.seats}인 · 스택 ${stack} · ${ante} · ${basis}`;
}

/** Whether prizes pay every place after the first the same, to the last seat (DESIGN §13.1): ICM then changes with chips linearly. */
const linearPrizes = (prizes, seats) => Array.isArray(prizes) && prizes.length === seats && prizes.slice(1).every((share) => share === prizes[1]);
/** The reached share of the clipped three-seat flop mass (the summary's icmClip, DESIGN §13.8), in words. */
function clipShareLabel(clip) {
  if (!clip || typeof clip !== 'object') return '알 수 없음';
  const share = clip.clippedShare;
  if (share === null) return '해당 없음(3인 플랍 끝에 오지 않음)';
  if (share === 0) return '0%';
  if (share < 0.0001) return '0.01% 미만';
  return `${(share * 100).toFixed(2)}%`;
}
// (#498 PR-B2b, DESIGN §13.3 and §13.8: the outcome model in prize money, and beside it the direction of its flop-end bias; prizes
// that pay every place after the first the same change linearly with chips, so they have no bias, and two seats are then chip EV
// times a constant)
const ICM_OUTCOME_KO = 'ICM(icm-outcome-v1): 끝마다 순위(결과)별로 팟을 정산한 스택에 ICM을 매겨 기대 상금 가치로 풉니다. 올인 끝의 순위 확률은 쇼다운 표에서 옵니다(이 풀이가 쓴 표와 근사는 아래 문장들이 밝힙니다). 플랍 끝은 팟 전체를 실현 몫(EQR)의 확률로 한 좌석에 주고 남은 스택은 그대로 둡니다 — 플랍 뒤에 남은 칩이 걸리는 위험이 빠져, 플랍까지 가는 선택을 대개 실제보다 좋게 봅니다.';
const ICM_LINEAR_KO = 'ICM(icm-outcome-v1): 순위별로 정산한 스택의 기대 상금 가치로 풉니다. 이 상금 구조에서는 정산 결과마다 기대 상금 가치의 변화가 칩 변화에 비례합니다.';
function icmOutcomeLine(summary) {
  const seats = summary?.seats;
  if (!linearPrizes(summary?.utility?.prizes, seats)) return ICM_OUTCOME_KO;
  return `${ICM_LINEAR_KO} ${seats === 2 ? '그래서 값은 칩 EV의 상수배입니다.' : '다만 3인 플랍 끝의 음의 몫은 ICM에서만 0에서 잘라 다시 나누므로 값이 칩 EV의 상수배와 조금 다를 수 있습니다.'}`;
}

// (#498 PR-B2b until #583) Six seats in prize money took the caps table icm-v1, where chip EV keeps three seats at every level, and a
// service from then may still give such a result: the sentence names the first level that keeps two, from the result's own caps. Caps
// that keep two at no level (caps-3333, what six seats in prize money are solved on) get no sentence (the closed check of PR-B2b).
const CAPS_LEVELS_KO = ['블라인드', '오픈', '3벳', '4벳'];
function icmSixCapsLine(digits) {
  const from = CAPS_LEVELS_KO[[...digits].findIndex((cap) => cap === '2')];
  return from === undefined ? '' : ` ICM 6인은 칩 EV 6인(단계마다 3명)과 달리 ${from}부터 두 좌석까지만 팟에 남깁니다. 세 좌석이 남는 끝은 ICM 계산이 무거워 풀이 시간을 맞추려고 줄였고, 이 상한이 ICM 값을 얼마나 바꾸는지는 재지 않았습니다.`;
}

// (#498 PR-C2: one thing that was measured of table v1, tools/eqr-v2/result.json; what of and how is in docs/operations.ko.md. A test reads both numbers
// where they come from.)
const EQR_V1_KO = '블라인드가 콜하는 레인지가 실제보다 크게 넓게 나올 수 있습니다(6인 100BB 버튼 오픈에 BB 콜 84%, 기준표 39%).';

/**
 * The sentence of one simplification label (DESIGN §7): every label the result carries is said, one sentence each. `summary`, the
 * result's: some labels say more of a result in prize money (#498 PR-B2b, DESIGN §13.8); without it a label is said as for chip EV.
 */
export function abstractionLine(label, summary = null) {
  // (`labels.map(abstractionLine)` passes an index here: not a summary of a result in prize money, so the chip sentences)
  const icm = preflopUnits(summary).icm;
  if (label === 'tree-v1') return '행동을 줄였습니다: 림프는 SB만, 단계마다 레이즈 크기 하나(크기 표 v1), 유효 스택의 40% 이상인 레이즈는 올인, 4벳을 만나면 폴드·콜·올인만, 올인 뒤에는 레이즈가 없습니다. 올인을 콜한 뒤 남은 칩은 쓰지 않고 바로 쇼다운합니다.';
  // (#498 PR-B2a, DESIGN §12.3: the mixed end of a stack per seat, and its limit by an example; the sentence of v1 stays for an old
  // service's result)
  if (label === 'tree-v2') return '행동을 줄였습니다: 림프는 SB만, 단계마다 레이즈 크기 하나(크기 표 v1), 유효 스택의 40% 이상인 레이즈는 올인, 4벳을 만나면 폴드·콜·올인만, 올인 레이즈 뒤에는 레이즈가 없습니다. 짧은 스택이 콜로 올인한 뒤에도 남은 좌석은 레이즈할 수 있고, 팟에 두 좌석 이상이 남은 채 한 좌석이라도 칩을 다 넣고 베팅이 끝나면 남은 좌석도 더 걸지 않고 바로 쇼다운합니다. 예를 들어 100·100·100·15BB(앤티 100%)에서 두 좌석이 30.36BB씩 넣은 뒤 15BB인 BB가 콜로 올인해 베팅이 끝나면, 두 좌석은 69.64BB씩 남긴 채 쇼다운합니다.';
  const caps = /^caps-([0-9]+)$/.exec(label);
  // (DESIGN §7, J4: what the caps change, as the prototype before the design measured it, and what it did not measure)
  if (caps) return `팟에 들어가는 인원에 상한을 두었습니다(레이즈 단계마다 ${caps[1].split('').join('/')}명). 상한에 닿으면 폴드·올인만 합니다. 설계 전 시제품에서 3벳부터 2명으로 줄이면 상한 3과 견줘 블라인드 밖 좌석의 EV가 6인 100BB에서 최대 0.018BB, 9인 100BB에서 최대 0.032BB 달라졌습니다(블라인드의 차이와 상한 3 자체의 효과는 재지 않았습니다).${icm && summary?.seats === 6 ? icmSixCapsLine(caps[1]) : ''}`;
  if (label === 'independent-seats') return '좌석 사이의 카드 제거를 무시한 독립 좌석 근사입니다.';
  if (label === 'triple-table-sampled') return '3인 쇼다운 확률은 표본으로 만든 표에서 옵니다(몬테카를로 잡음 RMS 0.45%p). 3인 테이블에서는 한 좌석이 접은 뒤 두 좌석의 올인도 이 표에서 옵니다. 4인 이상에서 두 좌석만 남은 올인은 정확한 2인 표의 값입니다.';
  const rank = /^three-way-rank-([0-9]+)$/.exec(label);
  // (DESIGN §7: the errors of the 16-term decomposition as #498 PR-A's B9 measured them on the product model and the committed
  // tables, so said of 16 terms only)
  // (#498 PR-B2b: in prize money the seats' order of a three-way all-in is decomposed into five order families, and the three-way
  // showdown share S that a three-seat flop end's realized share reads is decomposed too; their errors as the ICM B9 measured them on
  // the product model and the committed tables, against the same tables evaluated without decomposition — not the chip errors of
  // the shares and their minimum; (implementation review r2) the largest error of one cell over the cells that can be dealt and over
  // every cell, since the independent-seat model weights cells whose hands share a card too)
  if (rank && icm) return `3인 끝값은 클래스 분해 근사(${rank[1]}항)입니다.${rank[1] === '16' ? ' ICM에서는 3인 올인의 순위 확률을 순서 가족 다섯(A1~A4·T1)으로, 3인 플랍 끝의 실현 몫이 쓰는 3인 쇼다운 몫을 S로 분해하며, 그 오차(실측, 6인 15BB 앤티 100%·상금 50/30/20): 가족과 S 각각의 무게 RMS는 0.07%p~0.68%p, 클래스별 RMS 최악 0.76%p(22), 딜할 수 있는 칸 하나에서 최대 15.8%p(독립 좌석 모델이 무게를 주는, 함께 딜할 수 없는 칸까지 넣으면 36.3%p)이고, 같은 전략을 분해하지 않고 같은 표로 평가한 EV와의 차는 최대 0.00015 상금 등가 BB였습니다.' : ''}`;
  if (rank) return `3인 끝값은 클래스 분해 근사(${rank[1]}항)입니다.${rank[1] === '16' ? ' 그 오차(PR-A 실측): 3인 주 팟 몫은 무게 RMS 0.67%p, 클래스별 RMS 최악 0.76%p(22), 딜할 수 있는 칸 하나에서 최대 15.44%p, 사이드 팟 몫은 무게 RMS 0.40%p, 클래스별 RMS 최악 0.42%p(22), 칸 하나에서 최대 2.61%p입니다. 분해한 몫의 최소는 주 팟 0.0088, 사이드 팟 0.029로 0보다 작지 않습니다.' : ''}`;
  // (DESIGN §7: the folded hand's cards are taken out through the weights alone, not through the pair's equity)
  if (label === 'three-seat-flop-pair-equity') return '3인 테이블에서 한 좌석이 접은 플랍 끝의 에퀴티는 남은 두 좌석의 2인 표 값입니다(접은 패의 카드 제거는 무게에만 반영합니다).';
  // (#498 PR-B2b: in prize money a negative share is clipped at 0 and the rest renormalized; how much reached mass that was, and — for
  // a decomposed result only — that the linear part keeps its decomposition error)
  if (label === 'eqr-three-additive' && icm) {
    const decomposed = (summary.abstraction ?? []).some((other) => /^three-way-rank-/.test(other));
    return `3인 실현 몫은 덧셈 정규화라 드물게 0보다 작고, ICM에서는 그 몫을 0에서 잘라 다시 나눕니다. 이 풀이에서 잘린 칸의 도달 비율: ${clipShareLabel(summary.icmClip)}.${decomposed ? ' (보정은 정확한 몫으로 만들고, 분해한 선형 부분의 오차는 남습니다.)' : ''}`;
  }
  if (label === 'eqr-three-additive') return '3인 실현 에퀴티(EQR)는 덧셈 정규화로 맞췄습니다(몫이 드물게 0보다 조금 작습니다. 정확한 에퀴티에서 표 v1의 최소는 −0.057, PR-A가 잰 6인 15BB 앤티 100% 풀이의 3인 플랍 끝에서 분해한 몫의 최소는 −0.0084입니다).';
  const eqr = /^eqr-(.+)-([a-z]+)$/.exec(label);
  if (eqr) return `플랍까지 간 끝의 실현 에퀴티(EQR)는 표 ${eqr[1]}의 값이고, ${eqr[2] === 'uncalibrated' ? '보정 전' : eqr[2]}입니다.${eqr[1] === 'v1' ? ` ${EQR_V1_KO}` : ''}`;
  if (label === 'icm-outcome-v1') return icmOutcomeLine(summary);
  if (label.startsWith('icm-outcome-')) return 'ICM 결과 분포는 근사입니다.';
  if (label === 'no-equilibrium-guarantee') return '3인 이상의 풀이에는 균형 보장이 없습니다.';
  return `단순화: ${label}`;
}

/**
 * The summary card of a finished result. The claim line is there only for a solve that converged with every seat's gain inside
 * 0.01BB (as the service says, and as the numbers say); the exploitability only for two seats.
 */
export function preflopSummaryView(summary) {
  const { icm, unit, change } = preflopUnits(summary);
  const gains = Array.isArray(summary.gains) ? summary.gains : [];
  const claimed = summary.claim === true && summary.converged === true && gains.length === summary.seats && gains.every((gain) => Number.isFinite(gain) && gain <= 0.01);
  const seats = (summary.positions ?? []).map((position, s) => ({ position, ev: `${evLabel(summary.ev?.[s])}${unit}`, gain: `${BB4(gains[s])}${unit}` }));
  const exploitability = summary.seats === 2 && Number.isFinite(summary.exploitability) ? `착취 가능성 ${BB4(summary.exploitability)}${unit}/핸드(두 자리 최적 대응 이득의 평균)` : null;
  const progress = `반복 ${summary.iterations} · ${summary.converged ? `목표 이득(${summary.gainTarget}${unit})에 닿았습니다` : '반복 한도까지 풀었지만 목표 이득에 닿지 못했습니다'}`;
  return { tone: claimed ? 'ok' : 'warn', claim: claimed ? (icm ? PREFLOP_ICM_CLAIM_KO : PREFLOP_CLAIM_KO) : null,
    unsolved: claimed ? null : `덜 풀림 — 이득이 0.01${unit}를 넘는 좌석이 있거나 목표에 닿지 못했습니다.`,
    caption: `좌석별 EV(${change})와 이 모델 안 최적 대응 이득`,
    setup: preflopSetupLabel(summary), seats, exploitability, progress, abstraction: (summary.abstraction ?? []).map((label) => abstractionLine(label, summary)) };
}

/** A preflop action code in words, as the service labels it ("r250" is a raise to 2.5BB). */
export function preflopActionLabel(code) {
  const named = { f: '폴드', c: '콜', k: '체크', l: '림프', a: '올인' };
  if (Object.hasOwn(named, code)) return named[code];
  const raise = /^r([1-9][0-9]*)$/.exec(code);
  return raise ? `레이즈 ${Number(raise[1]) / 100}BB` : code;
}
/** The play that led to a node ("0r250 1c" with the positions of the seats), in words: "UTG 레이즈 2.5BB → BB 콜". */
export function preflopHistoryLine(history, positions) {
  if (!history) return '첫 행동';
  return history.split(' ').map((step) => {
    const at = /^([0-9])(.+)$/.exec(step);
    return at ? `${positions[Number(at[1])] ?? `좌석 ${Number(at[1]) + 1}`} ${preflopActionLabel(at[2])}` : step;
  }).join(' → ');
}
/** A colour slot for every action of a preflop node: fold, the passive actions, the raises from small to large, the all-in. */
export function preflopSlots(actions) {
  let sized = 0;
  return actions.map(({ code }) => {
    if (code === 'f') return 'fold';
    if (code === 'c' || code === 'k' || code === 'l') return 'passive';
    if (code === 'a') return 'allin';
    sized += 1;
    return `size-${Math.min(sized, 3)}`;
  });
}
/**
 * The 13x13 view of a preflop node: each cell found by its class name, coloured by the acting seat's action shares, faint for a
 * class that does not come here (its mass is 0), and how much of the range is here otherwise.
 */
export function preflopCells(node) {
  const slots = preflopSlots(node.actions);
  const top = Math.max(0, ...Object.values(node.classes).map((entry) => (Number.isFinite(entry.mass) ? entry.mass : 0)));
  const cells = [];
  for (let row = 0; row < 13; row += 1) {
    for (let col = 0; col < 13; col += 1) {
      const cls = chartClassAt(row, col);
      const entry = node.classes[cls];
      if (!entry || !(entry.mass > 0)) { cells.push({ cls, row, col, present: false, weight: 0.15, segments: [], label: `${cls}: 이 자리에 오지 않음` }); continue; }
      const weight = top > 0 ? 0.25 + 0.75 * Math.sqrt(entry.mass / top) : 1;
      const segments = entry.strategy.map((share, a) => ({ slot: slots[a], share })).filter((segment) => segment.share > 0.0005);
      const parts = entry.strategy.map((share, a) => (share >= 0.005 ? `${node.actions[a].label} ${pct(share)}` : null)).filter(Boolean);
      cells.push({ cls, row, col, present: true, weight, segments, label: `${cls}: ${parts.join(', ')}` });
    }
  }
  return { cells, slots };
}
/** From when a node's frequencies are called rough (big blinds, of the number as it is shown), and under what reach the node is said to be hardly come to (#626). */
const PREFLOP_ROUGH = 0.05;
const PREFLOP_RARE = 1e-6;
/**
 * (#626) What a node says of itself: what a hand that comes here would gain were this decision alone changed to the best action per
 * class (`loss`), that its frequencies are rough when that is much, and that hardly any hand comes here (`reach`). `loss` null: no
 * average can be had, and the last is all there is to say. Null for a node that says neither: of a result kept before the service
 * gave them, or of a service of before. A small loss is never said to mean more than it does.
 */
export function preflopLossView(node, summary = null) {
  if (!Number.isFinite(node.reach)) return null;
  const lines = [];
  const known = Number.isFinite(node.loss);
  if (known) {
    const shown = node.loss.toFixed(3);
    lines.push(`이 자리의 평균 손실 ${Number(shown) > 0 ? shown : '0.001'}${preflopUnits(summary).unit}${Number(shown) > 0 ? '' : ' 미만'}`);
    if (Number(shown) >= PREFLOP_ROUGH) lines.push('이 자리의 빈도는 거칩니다.');
  }
  if (node.reach < PREFLOP_RARE) lines.push('거의 이르지 않는 자리입니다(100만 핸드에 한 번 미만). 풀이가 이런 자리의 빈도는 거의 다듬지 않습니다.');
  const note = known ? '이 결정 하나만 패마다 가장 나은 행동으로 바꾸고 나머지는 풀이대로 둘 때, 이 자리에 온 핸드 하나가 더 얻는 값입니다. 위의 좌석별 이득은 나눠 받은 핸드 하나당 값이라 서로 다른 수입니다.' : null;
  return { lines, note };
}
/**
 * What a picked class shows: its action shares and its EV at this node (conditional on reaching it), or why there is none. `summary`:
 * the result's, whose utility says the unit (#498 PR-B2b); without it, chip EV.
 */
export function preflopDetail(node, cls, summary = null) {
  const entry = node.classes[cls];
  if (!entry) return null;
  const rows = node.actions.map((action, a) => ({ label: action.label, share: pct(entry.strategy[a], 1) }));
  const basis = preflopUnits(summary).icm ? ' 상금 등가 BB(기대 상금 가치의 변화, 이 자리에 왔을 때)' : 'BB(시작 스택 기준, 이 자리에 왔을 때)';
  const value = entry.mass > 0 && Number.isFinite(entry.value) ? `이 자리에서 ${cls}의 EV ${evLabel(entry.value)}${basis}` : `${cls}는 이 자리에 오지 않아 값이 없습니다.`;
  return { cls, rows, value };
}

// ---- the analysis of a finished tournament (#545) ------------------------------------------------------------
// What the record of an analysis says, in words. A loss is always said by its two names; a decision without a value is said to
// have none, and never to have lost nothing; a sum is never said without how many decisions it leaves out.

export const ANALYSIS_SOURCE_KO = '솔버 분석 — 연구실 풀이기로 푼 단순화한 게임과 내 선택을 견준 것입니다.';
export const ANALYSIS_HONESTY_KO = '이 분석은 단순화한 게임의 근사 균형과 견준 것입니다. 플랍·턴·리버는 추정 레인지와 정해 둔 벳 크기만 있는 게임이고, 전 좌석이 5~25BB인 프리플랍은 올인·콜·폴드만 있는 게임입니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가·플레이 리포트에 들어가지 않습니다.';
export const ANALYSIS_EXPOSURE_KO = '플랍·턴·리버의 값이 있으면 그 결정의 기준표를 본 것으로 기록됩니다.';
export const ANALYSIS_RESUME_KO = '같은 규칙과 입력으로 이미 답이 정해진 결정은 다시 풀지 않습니다.';
export const ANALYSIS_NO_VALUE_KO = '값이 없다는 것이 손실이 없다는 뜻은 아닙니다.';
export const ANALYSIS_SMALL_KO = '표본이 작아 경향의 증거가 아닙니다.';
export const ANALYSIS_ROUNDED_KO = '합계는 0.001BB 단위로 적어 둔 손실의 합이라, 화면에 보이는 수를 더한 것과 끝자리가 다를 수 있습니다.';
export const ANALYSIS_WHOLE_KO = '푼 게임 전체의 수이고 이 결정의 오차가 아닙니다.';
export const ANALYSIS_LIVE_KO = '토너먼트 분석이 돌고 있습니다. 계속하면 분석은 멈춥니다. 이미 답이 정해진 결정은 기록에 남고 나중에 이어서 할 수 있습니다.';
export const ANALYSIS_FOUND_KO = '이미 돌고 있는 분석이 있어 새로 시작하지 않았습니다.';
export const ANALYSIS_UNSURE_KO = '분석이 시작됐는지 알 수 없습니다. 다시 누르면 도는 분석을 찾고, 돌고 있지 않으면 이어서 시작합니다.';
export const ANALYSIS_STOP_SENT_KO = '중단을 요청했습니다. 상태는 연구실 내용을 다시 볼 수 있을 때 보입니다.';
export const ANALYSIS_UNKNOWN_KO = '서비스가 이 분석의 상태를 더 알지 못합니다. 기록된 데까지는 "결과 보기"로 볼 수 있습니다.';
/** What the box says where another solve holds the place of the one asked for (an analysis: ANALYSIS_LIVE_KO). */
export const LAB_OCCUPIED_KO = '다른 창에서 연 풀이가 있습니다. 풀이는 한 번에 하나만 열 수 있어, 계속하면 그 풀이는 닫힙니다.';
/** What the page knows of a run while it may not say, or has not heard, how it stands. */
export const ANALYSIS_UNSEEN_KO = '이 창이 아는 분석이 있습니다. 지금 상태는 확인할 수 없습니다.';
export const ANALYSIS_STALLED_KO = '분석의 상태를 확인하지 못해 읽기를 멈췄습니다.';
export const ANALYSIS_NONE_KO = '저장된 분석 기록이 없습니다. "분석 시작"을 누르면 이 토너먼트의 내 결정을 하나씩 풉니다.';
export const ANALYSIS_OUTDATED_KO = '다른 규칙으로 푼 기록이라 값을 보이지 않습니다. 분석을 시작하면 새로 풉니다.';
/** What every view of an analysis says of what it is worth. */
export const ANALYSIS_BOUNDS_KO = Object.freeze([
  '플랍·턴·리버: 두 사람의 레인지는 기준표와 공개 행동으로 추정한 것이고, 정해 둔 벳 크기와 실제로 쓴 크기만 있는 게임입니다.',
  '플랍·턴·리버: 풀이에서 그 패가 거의 하지 않는 행동의 손실은 크기가 불확실합니다. 그 행동 뒤의 전략은 풀이가 거의 다듬지 않습니다.',
  '푸시/폴드: 처음 들어가는 사람은 올인하거나 폴드하고, 그 뒤는 앞의 올인에 콜하거나 폴드합니다(더 올릴 수 없습니다). 한 자리는 많아야 한 번 결정하고, 네 명부터는 셋까지만 팟에 들어갑니다. 레인지는 추정하지 않고 풀이가 정합니다.',
  '둘 다 근사 균형입니다. 같은 결정을 다른 트리로 풀어 본 시험에서 손실이 0.7BB까지 달랐습니다.',
  '상대의 실제 패는 공개됐더라도 쓰지 않습니다.',
  '점수·목표·복습·학습 효과 평가·플레이 리포트에 아무것도 넣지 않습니다.',
]);
/** What a loss of prize money is in where it is no loss of chips by another name. */
export const ANALYSIS_UNIT_KO = '$EV 손실의 BB는 상금을 환산한 것입니다. 전체 상금을 그 테이블의 칩 전부와 같다고 보았습니다.';
export const ANALYSIS_ANTE_RANGES_KO = '앤티 핸드의 플랍·턴·리버 레인지는 앤티 없는 기준표의 것입니다.';
/**
 * The same with what is so of what is on screen alone. One game's (`decisions`) are those that show a value or how well they were
 * solved; of several games the sums say it.
 */
export function analysisBounds({ totals, decisions = null }) {
  const paid = decisions === null ? totals.by !== undefined && totals.by['winner-take-all'] < totals.counted : decisions.some((row) => row.value !== null && basisOf(row) !== 'winner-take-all');
  const icm = decisions === null ? totals.by?.icm ?? 0 : decisions.filter(({ measured }) => Boolean(measured?.prize)).length;
  const ante = decisions === null ? (totals.anteRanges ?? 0) > 0 : decisions.some(({ kind, measured, shown }) => kind === 'postflop' && measured !== null && shown.projected.includes('ante'));
  return [...ANALYSIS_BOUNDS_KO, ...(paid ? [ANALYSIS_UNIT_KO] : []),
    ...(icm > 0 ? [`$EV 풀이를 따로 한 결정 ${icm}개는 ICM으로 상금을 환산했습니다. 칩 비율로 순위 확률을 정하는 가정이고, 다음 핸드의 블라인드와 실력 차이는 넣지 않습니다.`] : []),
    ...(ante ? [ANALYSIS_ANTE_RANGES_KO] : [])];
}

const ANALYSIS_ERRORS = {
  LAB_ANALYSIS_UNSUPPORTED: '끝난 토너먼트만 분석합니다.',
  LAB_ANALYSIS_TOO_LARGE: '이 토너먼트에는 내 결정이 분석 한도(2,000개)보다 많아 분석하지 않습니다. 다시 눌러도 같습니다.',
  LAB_ANALYSIS_NEWER: '더 새 버전의 학습 서비스가 쓴 분석 기록이라 읽지도 고쳐 쓰지도 않습니다.',
  LAB_ANALYSIS_CORRUPT: '분석 기록 파일이 손상되어 읽을 수 없습니다. 분석을 시작하면 새로 씁니다(손상된 파일은 남기지 않습니다).',
  LAB_ANALYSIS_UNAVAILABLE: '분석 기록을 읽을 수 없습니다(너무 크거나 접근할 수 없습니다).',
  LAB_OCCUPIED: '열려 있는 풀이가 있습니다. 풀이는 한 번에 하나만 열 수 있어, 계속하면 그 풀이는 닫힙니다.',
  LAB_FAILED: '분석이 실패했습니다. 다시 시도해 주세요.',
  LAB_NOT_FOUND: ANALYSIS_UNKNOWN_KO,
  ANALYSIS_FOUND: ANALYSIS_FOUND_KO,
  ANALYSIS_UNSURE: ANALYSIS_UNSURE_KO,
  REPLAY_NOT_FOUND: '그 토너먼트의 기록을 찾을 수 없습니다.',
  REPLAY_UNAVAILABLE: '그 토너먼트의 기록을 확인할 수 없습니다.',
  REPLAY_UNSUPPORTED: '지원하지 않는 형식의 기록이라 분석하지 않습니다.',
  REPLAY_LIMIT_EXCEEDED: '플레이 기록이 한 번에 읽을 수 있는 양을 넘었습니다.',
};
export const analysisError = (code) => ANALYSIS_ERRORS[code] ?? labError(code);

// (To the minute: more than one tournament can be of a day.)
const savedText = (iso) => {
  const at = new Date(typeof iso === 'string' ? iso : NaN);
  return Number.isNaN(at.getTime()) ? null : `${day(iso)} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
};
/** A tournament of the play record as a row to choose from. */
export function analysisGameLabel(game) {
  const parts = [savedText(game.savedAt) ?? `게임 ${game.gameId.slice(0, 8)}`];
  if (Number.isSafeInteger(game.seatCount)) parts.push(`${game.seatCount}인`);
  if (Number.isSafeInteger(game.completedHandCount)) parts.push(`${game.completedHandCount}핸드`);
  return parts.join(' · ');
}

const STREETS_ALL = { preflop: '프리플랍', ...STREETS };
const RUN_ENDS = {
  USER: '분석을 중단했습니다.', REPLACED: '다른 풀이가 시작되어 분석이 멈췄습니다.', CLOSED: '연구실이 닫히면서 분석이 멈췄습니다.',
  GRID_LOCKED: '측정 실행이 열려 분석이 멈췄습니다.', STUDY_BUSY: '학습실의 연습 상태를 확인할 수 없어 분석이 멈췄습니다.',
  LAB_STUCK: '앞 풀이가 끝난 것을 확인하지 못해 분석을 이어 가지 못했습니다.', LAB_ANALYSIS_UNWRITTEN: '분석 기록을 쓰지 못해 멈췄습니다.', LAB_FAILED: '분석이 실패해 멈췄습니다.',
};
/** How far a run got, or how it ended. It holds no value. */
export function analysisRunLine(run) {
  if (!run) return '';
  if (run.state === 'unknown') return ANALYSIS_UNKNOWN_KO;
  const far = `${run.done}/${run.total}개`;
  if (run.state === 'running') {
    const at = run.current ? ` · 지금 ${STREETS_ALL[run.current.street]} 결정을 풀고 있습니다` : '';
    return `분석 중 · 결정 ${far}${at}`;
  }
  const how = run.state === 'done' ? '분석이 끝났습니다.' : RUN_ENDS[run.code] ?? '분석이 멈췄습니다.';
  return `${how} 결정 ${far}까지 기록했습니다. "결과 보기"를 누르세요.`;
}

// A service of before the prizes (its answers name no `rules`) solves no ante hand and no tournament of several paid places: what it
// has a value for is winner-take-all, and the two reasons are wider ones. The page reads both, each for what it is.
/** Why a decision has no value, in the order of the record's closed list: each says no more than is so of every decision it is said of. */
export const ANALYSIS_REASON_LABELS = Object.freeze({
  'legacy-record': '옛 규칙으로 기록된 핸드', unreadable: '기록이 불완전하거나 서로 맞지 않음',
  forced: '시간 초과 등으로 자동 처리된 행동이 있음', multiway: '플랍을 세 명 이상이 봄', 'stack-range': '프리플랍에서 5~25BB 밖인 좌석이 있음(더 깊은 판의 프리플랍 풀이는 아직 분석에 잇지 않음), 또는 플랍부터의 스택·팟이 푸는 범위 밖', ante: '앤티를 BB의 100%로 정하지 않은 게임의 푸시/폴드', 'no-preflop-range': '기준표가 다루지 않는 프리플랍 라인·크기·스택 깊이이거나 2인 테이블',
  'line-not-in-tree': '앞의 행동이나 블라인드 비율이 푸는 게임에 없음', 'action-not-in-tree': '내 행동이 푸는 게임에 없음', 'hand-outside-range': '플랍에서 내 패가 추정 레인지 밖', payouts: '여러 순위 상금인데 이 스택과 상금으로 $EV 풀이를 만들 수 없음', 'table-missing': '3인 올인 표가 없음',
  'rarely-played': '풀이에서 이 라인·패·행동이 거의 나오지 않음',
});
const REASONS_BEFORE = Object.freeze({ ...ANALYSIS_REASON_LABELS, ante: '앤티가 있는 핸드', payouts: '여러 순위에 상금이 있는 토너먼트' });
// (What was said before the prizes is known by the fields it does not have: the sums `by` basis, and a decision's `prizes`.)
const reasonsOf = (old) => (old ? REASONS_BEFORE : ANALYSIS_REASON_LABELS);
/** Why a decision was not solved, and whether trying again can change it. */
export const ANALYSIS_CAUSE_LABELS = Object.freeze({
  accuracy: '정확도 기준에 이르지 못함(다시 해도 같습니다)', 'too-large': '이 연구실이 푸는 크기를 넘음(다시 해도 같습니다)', deadline: '시한 안에 풀지 못함(다시 하면 풀릴 수 있습니다)',
  memory: '메모리가 모자람(다른 프로그램을 닫고 다시 하면 풀릴 수 있습니다)', failed: '풀이가 실패함(다시 하면 풀릴 수 있습니다)',
});
const AXES = Object.freeze({
  street: { label: '거리', names: STREETS_ALL },
  position: { label: '자리', names: null },
  depth: { label: '유효 스택', names: { '0-10': '10BB 이하', '10-15': '10BB 초과 15BB 이하', '15-25': '15BB 초과 25BB 이하', '25-50': '25BB 초과 50BB 이하', '50+': '50BB 초과' } },
  seats: { label: '인원', names: { 2: '2인', 3: '3인', '4-6': '4~6인', '7-9': '7~9인' } },
  shift: { label: '어떻게 달랐나($EV 기준)', names: { 'folded-too-much': '폴드했는데 더 나은 행동이 있었음', 'called-too-much': '콜했는데 폴드가 나았음', 'too-passive': '체크·콜했는데 벳·레이즈가 나았음', 'too-aggressive': '벳·레이즈했는데 체크·콜·폴드가 나았음', sizing: '벳·레이즈의 크기가 달랐음', none: '기록된 $EV 손실 없음(0.001BB 미만 포함)' } },
  pressure: { label: '상금까지', names: { 'before-bubble': '버블 전', bubble: '버블', 'in-the-money': '상금권', 'winner-take-all': '승자 독식' } },
  hand: { label: '시작 패', names: { pair: '포켓 페어', broadway: '두 장 모두 T 이상', ace: 'A와 9 이하', suited: '그 밖의 같은 무늬', offsuit: '그 밖의 다른 무늬' } },
});
/** The axes a record's sums (`leaks`) are divided by, in the order they are offered: { name, label, names }. */
export const analysisAxes = (leaks) => Object.entries(AXES).filter(([name]) => Object.hasOwn(leaks, name)).map(([name, axis]) => ({ name, ...axis }));
// A page that was loaded before the prizes offers every axis of this list, and its service has no `pressure`.
const { pressure: _since, ...axesBefore } = AXES;
export const ANALYSIS_AXES = Object.freeze(axesBefore);

// (The record's losses are thousandths: `roundedAmount`.)
const amountBb = (value) => roundedAmount(value, 'BB');
const both = ({ chip, prize }) => `칩 EV 손실 ${amountBb(chip)} · $EV 손실 ${amountBb(prize)}`;
// What a loss is of the whole prize pool, from the record's ten-billionths of it.
const ofPool = (parts) => (parts === 0 ? '0%' : parts < 1e6 ? '0.01% 미만' : `${(parts / 1e8).toFixed(2)}%`);
// What the counted decisions of a record of the prizes lost: in both units, and of the pool. A sum is of losses that were each rounded.
function summedLoss({ counted, lossBb, lossPool, by }) {
  const unseen = lossBb.prize === 0 && lossPool > 0 ? '(결정마다 반올림한 값의 합입니다. 0으로 반올림된 손실이 있었습니다)' : '';
  return `${both(lossBb)}${unseen} · 전체 상금의 ${ofPool(lossPool)}${by['winner-take-all'] === counted ? ' (승자 독식이라 두 값이 같습니다)' : ''}.`;
}
const partOf = (share) => (share > 0 && Math.round(share * 1e4) === 0 ? '0.01% 미만' : `${Math.round(share * 1e4) / 1e2}%`);
/** What a tournament was played for and where the host finished, in a line. */
export function analysisTermsLine({ shares, result }) {
  const paid = shares.length === 1 ? '승자 독식' : `1위부터 ${shares.map((share) => partOf(share / 1e4)).join(' · ')}`;
  const placed = result === null ? '기록에 없습니다' : `${result.place === result.placeTo ? `${result.place}위` : `${result.place}~${result.placeTo}위 공동`}, 전체 상금의 ${partOf(result.share)}`;
  return `상금: ${paid}. 실제 결과: ${placed}. 손실의 합이 실제 결과를 설명하지는 않습니다.`;
}
/**
 * The sums of one record, or of several (`merged`), as text: `head` how much of the tournament they speak of, `loss` what the
 * counted decisions lost, `lines` what is not in the sum. `causes` names why decisions were not solved and `terms` what the
 * tournament was played for (one record only).
 */
export function analysisSummaryView({ totals, unreadableHands = 0, causes = null, terms = null, merged = false }) {
  const old = totals.by === undefined;
  const { decisions, counted, hypothetical, uncompared, notSolved, pending, lossBb } = totals;
  const lines = [];
  if (merged && !old && counted > 0) lines.push('전체 상금의 비율은 토너먼트마다 그 상금 전체를 100%로 본 손실의 합입니다.');
  if (terms) lines.push(analysisTermsLine(terms));
  if (hypothetical > 0) lines.push(`레인지 밖 가상 비교 ${hypothetical}개는 합계에 넣지 않았습니다(견줄 행동이 없던 것도 여기에 셉니다).`);
  if (pending > 0) lines.push(`이 기록에 아직 결과가 없는 결정이 ${pending}개 있습니다. ${merged ? '분석은 게임마다 따로 시작합니다.' : '이 게임을 고르고 "분석 시작"을 누르면 이어서 합니다.'}`);
  if (notSolved > 0) lines.push(`풀이 결과가 없는 결정이 ${notSolved}개 있습니다${causes?.length ? `: ${causes.map(({ label, count: n }) => `${label} ${n}개`).join(' · ')}` : ''}.`);
  if (unreadableHands > 0) lines.push(`읽지 못한 핸드 ${unreadableHands}개의 결정은 전체 수에 들어 있지 않습니다.`);
  return {
    head: `전체 ${decisions}개 결정 가운데 지원 ${counted + hypothetical + uncompared}개(이 기록에서 값이 나온 결정). 그 가운데 레인지 안인데 견줄 행동이 없던 결정은 ${uncompared}개입니다.`,
    loss: counted === 0 ? '합계에 든 결정이 없습니다.' : `합계에 든 결정 ${counted}개의 손실: ${old ? `${both(lossBb)} (승자 독식이라 두 값이 같습니다).` : summedLoss(totals)}`,
    lines,
  };
}
/** Of the decisions without a value, how many there are for each reason (those there are; the most first, then the list's order). */
export function analysisReasonRows(totals) {
  return Object.entries(reasonsOf(totals.by === undefined)).map(([reason, label]) => ({ reason, label, count: totals.excluded[reason] ?? 0 })).filter((row) => row.count > 0).sort((a, b) => b.count - a.count);
}
/** Of the decisions that were not solved, how many there are for each cause. */
export function analysisCauseRows(decisions) {
  return Object.entries(ANALYSIS_CAUSE_LABELS).map(([cause, label]) => ({ cause, label, count: decisions.filter((row) => row.status === 'not-solved' && row.cause === cause).length })).filter((row) => row.count > 0);
}
/** The cells of one axis as rows; `largest`, one of `decisions`, is there where the record names it (one game's): by its loss of prize money. */
export function analysisLeakRows(leaks, axis, decisions = []) {
  const { names } = AXES[axis];
  return (leaks?.[axis] ?? []).map((cell) => ({ name: names ? names[cell.name] ?? cell.name : cell.name ?? '자리 없음', decisions: cell.decisions, loss: both(cell.lossBb),
    largest: cell.largest ? { id: cell.largest.id, text: prizeText(decisions.find(({ id }) => id === cell.largest.id)) } : null }));
}

// (With something to compare the action with in either solve: as the sums count, analysis-record.js.)
const compares = (row) => row.status === 'solved' && row.value.compared >= 2 && !(row.value.prize?.compared < 2);
const inSum = (row) => compares(row) && !row.value.outside;
const inOrder = (a, b) => a.hand - b.hand || a.at - b.at;
/** The decisions of a record in the order they are listed: the counted by their loss of prize money and then of chips, what is compared but not counted, then those without a value. */
export function analysisOrder(decisions) {
  const solved = decisions.filter((row) => row.status === 'solved');
  return {
    valued: [...solved.filter(inSum).sort((a, b) => b.value.lossBb.prize - a.value.lossBb.prize || b.value.lossBb.chip - a.value.lossBb.chip || inOrder(a, b)), ...solved.filter((row) => !inSum(row)).sort(inOrder)],
    valueless: decisions.filter((row) => row.status !== 'solved').sort(inOrder),
  };
}

// An action of the solved game. What it is raised to counts from the start of the street, as the solve does.
const stepText = ({ kind, to }, toCallBb = null) => {
  if (kind === 'fold') return '폴드';
  if (kind === 'check') return '체크';
  if (kind === 'call') return Number.isFinite(toCallBb) && toCallBb > 0 ? `콜 ${fineAmount(toCallBb, 'BB')}` : '콜';
  const name = kind === 'bet' ? '벳' : kind === 'raise' ? '레이즈' : '올인';
  return Number.isFinite(to) ? `${name} ${fineAmount(to, 'BB')}${kind === 'raise' ? '까지' : ''}` : name;
};
const playedText = ({ street, shown }) => {
  if (shown.action !== 'raise') return stepText({ kind: shown.action }, shown.toCallBb);
  return stepText({ kind: street !== 'preflop' && shown.toCallBb === 0 ? 'bet' : 'raise', to: shown.toBb });
};
const sameStep = (a, b) => a.kind === b.kind && a.to === b.to;
// What a decision was played for (winner-take-all, of a service of before the prizes, whose rows do not say it).
const basisOf = (row) => row.prizes?.basis ?? 'winner-take-all';
// A loss of a decision whose best action is another one is there, however small: it was rounded to thousandths. (Of the prizes the
// record says of the whole pool whether there was one; winner-take-all, it is the very loss of the chips.)
const SMALL_LOSS = '0.001BB 미만';
const chipText = ({ value }) => (value.lossBb.chip === 0 && !sameStep(value.chosen, value.best) ? SMALL_LOSS : amountBb(value.lossBb.chip));
const prizeText = (row) => (basisOf(row) === 'winner-take-all' ? chipText(row) : row.value.lossBb.prize === 0 && row.value.lossPool > 0 ? SMALL_LOSS : amountBb(row.value.lossBb.prize));
const lossText = (row) => (basisOf(row) === 'flat' ? `칩 EV 손실 ${chipText(row)} · $EV 손실 없음(남은 상금이 모두 같음)` : `칩 EV 손실 ${chipText(row)} · $EV 손실 ${prizeText(row)}`);
// (The list has one reason for both; of one decision it is known which. The lab has a solver for a deeper table before the flop,
// 15 to 100 big blinds: the analysis does not ask it yet.)
const OUT_OF_RANGE = (street) => (street === 'preflop' ? '프리플랍은 모든 좌석이 5~25BB일 때만 분석함(더 깊은 판의 풀이는 아직 분석에 잇지 않음)' : '스택이나 팟이 플랍부터 푸는 범위 밖');
/** What the record says of a decision, in a few words: its loss, or why it has none. */
export function analysisOutcome(row) {
  if (row.status === 'pending') return '이 기록에 아직 결과가 없습니다';
  if (row.status === 'not-solved') return ANALYSIS_CAUSE_LABELS[row.cause] ?? '풀이 결과가 없습니다';
  if (row.status === 'excluded') return (row.reason === 'stack-range' ? OUT_OF_RANGE(row.street) : reasonsOf(row.prizes === undefined)[row.reason]) ?? '분석하지 않는 결정';
  if (!compares(row)) {
    // (Of two solves, whichever had nothing to compare it with.)
    const { compared, prize } = row.value;
    const which = !prize || (compared < 2 && prize.compared < 2) ? '' : compared < 2 ? '(칩 EV 풀이)' : '($EV 풀이)';
    return `견줄 행동 없음${which}${row.value.outside ? ' · 레인지 밖' : ''}`;
  }
  return `${lossText(row)}${row.value.outside ? ' · 레인지 밖 가상 비교(합계 밖)' : ''}`;
}
/** One line of the list of decisions. */
export const analysisRowLabel = (row) => `핸드 ${row.hand} · ${STREETS_ALL[row.street] ?? '거리 모름'} · ${playedText(row)}`;

// The bounds a solve must meet to give a value (training/solver/solution.js CONVERGED_SHARE, pf-lab-job.js GAIN_CLAIM_BB): a measure
// over its bound that reads as the bound once it is rounded is said to be over it.
const SHARE_BOUND = 0.005;
const GAIN_BOUND = 0.01;
const measureOf = (value, bound, say) => (Number.isFinite(value) ? value > bound && say(value) === say(bound) ? `${say(bound)} 초과` : say(value) : '—');
// (Thousandths and ten-thousandths: finer than the bounds.)
const sharePct = (value) => `${(value * 100).toFixed(3)}%`;
const gainBb = (value) => `${value.toFixed(4)}BB`;
const tableSeats = (count) => (count === 2 ? ['BTN/SB', 'BB'] : Array.from({ length: count }, (_, k) => {
  const last = k - (count - 3);
  if (last >= 0) return ['BTN', 'SB', 'BB'][last];
  return last === -1 && count >= 5 ? 'CO' : `UTG${k === 0 ? '' : `+${k}`}`;
}));
const whole = (chips) => chips.toLocaleString('ko-KR');
// (The record names the model and holds no error bound of the three-seat table: none is said.)
const modelName = (model) => (model.kind === 'table-triple' ? '표본으로 만든 3인 올인 표' : pfModelName({ modelKind: model.kind, model }));
const CHIP_SOLVE = '칩 EV 풀이';
const PRIZE_SOLVE = '$EV 풀이';
const ACCURACY_MISSED = Object.freeze({ postflop: '정확도 기준에 이르지 못해 값을 내지 않았습니다. 기준은 착취 가능성 0.5% 이하입니다.', pushfold: '정확도 기준에 이르지 못해 값을 내지 않았습니다. 기준은 풀이가 수렴하고 이득이 0.01BB 이하인 것입니다.' });
/**
 * How the game was solved that a decision was compared in: accuracy, and for push/fold what each stack was solved as. Of a
 * decision that was solved for the prizes as well, how well each of the two was, by its name.
 */
function solvedLines(row) {
  const { kind, cause, measured, shown } = row;
  if (measured === null) return [];
  const { prize = null } = measured;
  const two = basisOf(row) === 'icm';
  // (Which of two missed its bound is said with what became of the other: `sideLines`.)
  const missed = cause === 'accuracy' && !two ? [ACCURACY_MISSED[kind]] : [];
  const name = two ? `${CHIP_SOLVE} — ` : '';
  if (kind === 'postflop') {
    return [...missed,
      `${name}푼 게임: 트리 ${treeLabel(measured.tree)} · 착취 가능성 ${measureOf(measured.exploitability, SHARE_BOUND, sharePct)}(그 거리를 시작할 때의 팟 대비) · 반복 ${measured.iterations}번. ${ANALYSIS_WHOLE_KO}`,
      ...(prize === null ? [] : [`${PRIZE_SOLVE} — 같은 트리 · 착취 가능성 ${measureOf(prize.exploitability, SHARE_BOUND, sharePct)}(두 사람의 이득을 저마다 거리 시작 팟의 자기 상금 가치로 나눈 것의 평균) · 반복 ${prize.iterations}번. ${ANALYSIS_WHOLE_KO}`]),
      ...(shown.projected.includes('ante') ? ['레인지는 앤티 없는 기준표의 것입니다.'] : [])];
  }
  const { stacks, model } = measured;
  const names = tableSeats(stacks.played.length);
  return [...missed,
    `${name}푼 게임: ${modelName(model)} · 이 모델에서 한 자리가 혼자 바꿔 얻는 이득은 최대 ${measureOf(measured.maxGainBb, GAIN_BOUND, gainBb)} · 반복 ${measured.iterations}번. ${ANALYSIS_WHOLE_KO}`,
    ...(prize === null ? [] : [`${PRIZE_SOLVE} — 같은 모델 · 이득은 최대 ${measureOf(prize.maxGainBb, GAIN_BOUND, gainBb)}(다투는 상금을 100%로 본 BB) · 반복 ${prize.iterations}번. ${ANALYSIS_WHOLE_KO}`]),
    `스택(빅 블라인드 ${whole(stacks.bb)}칩): ${stacks.played.map((chips, k) => `${names[k]} ${whole(chips)}칩 → 푼 스택 ${(stacks.solved[k] / 100).toFixed(2)}BB`).join(' · ')}`,
    ...(stacks.rounded ? ['푼 스택은 0.01BB로 반올림했습니다.'] : []), ...(stacks.tied ? [`반올림으로 서로 다른 두 스택이 같아졌습니다${Number.isFinite(shown.anteBb) ? '(BB는 앤티를 낸 뒤의 스택으로도 견줍니다)' : ''}.`] : [])];
}
// What INCOMPARABLE says of a board, of a game that has none yet.
const PUSHFOLD_INCOMPARABLE = {
  'line-not-reached': '모델에서는 이 라인이 거의 나오지 않아(0.1% 미만) 견줄 전략이 없습니다.',
  'hand-not-possible': '모델에서는 이 패를 들고 이 자리에 오는 일이 사실상 없습니다.',
};
const rareText = ({ kind, detail }) => (kind === 'pushfold' && PUSHFOLD_INCOMPARABLE[detail]) || INCOMPARABLE[detail];
const CAUSE_TEXT = { deadline: '시한 안에 끝나지 않아 값을 내지 않았습니다.', memory: '메모리가 모자라 풀지 못했습니다.', failed: '풀이가 실패했습니다.' };
// Which of the two solves a decision has no value for, and what became of the other.
function sideLines(row) {
  const why = row.detail !== null ? rareText(row) : row.cause === 'accuracy' ? ACCURACY_MISSED[row.kind] : CAUSE_TEXT[row.cause];
  if (row.side === 'chip') return [`${CHIP_SOLVE}: ${why}`, `${PRIZE_SOLVE}는 하지 않았습니다.`];
  const { measured } = row;
  const ended = row.kind === 'postflop' ? `착취 가능성 ${measureOf(measured.exploitability, SHARE_BOUND, sharePct)}로` : `이득 최대 ${measureOf(measured.maxGainBb, GAIN_BOUND, gainBb)}로`;
  return [`${CHIP_SOLVE}: ${ended} 끝났습니다.`, `${PRIZE_SOLVE}: ${why}`];
}
// What one solve says of the action that was taken: which was the best, what it lost, how often the solve takes it.
const comparedText = ({ frequency, compared }, actions) => `균형에서 고른 행동의 빈도 ${pct(frequency, 1)} · 모형의 행동 ${actions}개 가운데 견준 것 ${compared}개.`;
const bestText = (chosen, best, say) => (sameStep(chosen, best) ? `이 풀이에서 값이 가장 높은 행동을 골랐습니다: ${say(chosen)}.` : `고른 행동 ${say(chosen)} → 값이 가장 높은 행동 ${say(best)}.`);
function valueLines(row) {
  const { value, shown, prizes } = row;
  const say = (action) => stepText(action, shown.toCallBb);
  if (basisOf(row) === 'icm') {
    const { prize } = value;
    const one = (name, of, loss) => `${name}: ${of.compared < 2 ? '견줄 다른 행동이 없습니다.' : `${bestText(value.chosen, of.best, say)} 손실 ${loss}.`} ${comparedText(of, value.actions)}`;
    return [one('칩 EV', value, chipText(row)), one('$EV', prize, prizeText(row)),
      ...(compares(row) && !sameStep(value.best, prize.best) ? [`칩으로는 ${say(value.best)}, $EV로는 ${say(prize.best)} 쪽이 높습니다.`] : []),
      ...(compares(row) || value.outside ? [] : ['두 풀이 가운데 하나라도 견줄 행동이 없는 결정은 합계에 넣지 않습니다.'])];
  }
  if (value.compared < 2) return ['견줄 행동 없음 — 이 자리에서 값이 있는 행동이 하나뿐이라 손실을 말할 수 없습니다.', comparedText(value, value.actions)];
  const lost = basisOf(row) === 'flat' ? [`칩 EV 손실 ${chipText(row)}.`, '남은 상금이 모두 같아 $EV 손실이 없습니다.'] : [`${lossText(row)}.`];
  return [bestText(value.chosen, value.best, say), ...lost, ...(basisOf(row) === 'linear' ? [`이 자리에서 $EV의 변화는 칩에 비례합니다(다투는 상금은 전체의 ${partOf(prizes.contested / 1e4)}).`] : []), comparedText(value, value.actions)];
}
/** One decision: `title`, the `cards` and the situation it was made in, `result` (what the comparison says), and how it was solved. */
export function analysisDecisionView(row) {
  const { shown, value } = row;
  const situation = [shown.position, Number.isSafeInteger(shown.seats) && shown.seats > 0 ? `${shown.seats}인` : null, Number.isFinite(shown.potBb) ? `팟 ${bb(shown.potBb)}BB` : null,
    Number.isFinite(shown.toCallBb) ? `콜 금액 ${fineAmount(shown.toCallBb, 'BB')}` : null, Number.isFinite(shown.depthBb) ? `결정 때의 유효 스택 ${fineAmount(shown.depthBb, 'BB')}` : null, Number.isFinite(shown.anteBb) ? `BB 앤티 ${fineAmount(shown.anteBb, 'BB')}` : null, shown.potType ? potTypeLabel(shown.potType) : null];
  const result = [];
  if (value === null) {
    const outcome = analysisOutcome(row);
    result.push(row.status === 'excluded' || row.status === 'not-solved' ? `값 없음 — ${outcome}.` : `${outcome}.`);
    if (row.side && basisOf(row) === 'icm') result.push(...sideLines(row));
    else if (row.reason === 'rarely-played') result.push(rareText(row));
    if (row.status !== 'pending') result.push(ANALYSIS_NO_VALUE_KO);
  } else {
    if (value.outside) result.push('레인지 밖 가상 비교 — 내 패가 추정 레인지에 없습니다. 합계에 넣지 않습니다.');
    result.push(...valueLines(row));
  }
  return { title: `핸드 ${row.hand} · ${STREETS_ALL[row.street] ?? '거리 모름'}`, hole: shown.hole ?? [], board: shown.board, situation: situation.filter(Boolean).join(' · '), played: `내 행동: ${playedText(row)}`,
    result, solved: solvedLines(row), inHand: row.kind === 'postflop' && value !== null };
}

const MERGED_STATES = { outdated: '다른 규칙으로 푼 기록', newer: '더 새 버전의 기록', corrupt: '손상된 기록', unavailable: '읽지 못한 기록' };
/** The games of the merged view: a line each, how many were added, and what the sum leaves out. */
export function analysisMergedView({ games, unread }) {
  const added = games.filter((game) => game.state === 'ok').length;
  return {
    head: `합친 토너먼트 ${added}개. 분석을 저장하지 않은 토너먼트는 들어 있지 않습니다.`,
    left: [...Object.entries(MERGED_STATES).map(([state, label]) => [label, games.filter((game) => game.state === state).length]), ['한도 때문에 열지 않은 기록', unread]]
      .filter(([, n]) => n > 0).map(([label, n]) => `${label} ${n}개는 합계에 들어 있지 않습니다.`),
    games: games.map(({ gameId, state, savedAt }) => ({ gameId, text: [savedText(savedAt) ?? `게임 ${gameId.slice(0, 8)}`, MERGED_STATES[state]].filter(Boolean).join(' · ') })),
  };
}

// ---- the precomputed library (#577) -------------------------------------------------------------------------------
// What the library's tab says: which bundles there are and how the one being solved stands, and the report over the solved flops of
// a configuration. A rate is of the times its decision is reached; what a value was read of, how many flops stand for all and how far
// that was off where it was measured are said with the numbers.

export const LIBRARY_HONESTY_KO = '미리 푼 라이브러리는 추정 레인지와 정해 둔 벳 크기만 있는 단순화한 게임을 대표 플랍마다 푼 근사 균형입니다. GTO 정답·실제 수익·실력을 증명하지 않으며, 점수·목표·복습·학습 효과 평가·플레이 리포트에 들어가지 않습니다.';
export const LIBRARY_SLEEP_KO = '컴퓨터가 잠들면 멈춥니다. 게임이 돌거나 연구실에서 다른 것을 풀면 비켰다가 이어서 풉니다. 이 화면을 닫아도 계속 풀고, 학습 서비스가 꺼지면 멈춥니다(푼 것은 남습니다).';
export const LIBRARY_EXPOSURE_KO = '리포트와 플랍을 보면 그 레인지의 기준표를 본 것으로 기록됩니다.';
export const LIBRARY_WEIGHT_KO = '플랍 하나의 "대표하는 몫"은 전체를 근사하도록 맞춘 무게이지 그 플랍이 깔릴 확률이 아닙니다.';
export const LIBRARY_UNCHECKED_KO = '가져온 파일의 값은 다시 풀어 확인하지 않았습니다.';
export const LIBRARY_STALLED_KO = '라이브러리의 상태를 확인하지 못해 읽기를 멈췄습니다.';
export const LIBRARY_STOP_SENT_KO = '중단을 요청했습니다. 상태는 연구실 내용을 다시 볼 수 있을 때 보입니다.';
export const LIBRARY_REPLACE_KO = '연구실에 풀이가 열려 있습니다. 계속하면 그 풀이를 닫고 라이브러리를 풉니다.';

const LIBRARY_ERRORS = {
  LIBRARY_BUSY: '다른 묶음을 풀고 있습니다. 그것을 중단하거나 끝난 뒤에 시작해 주세요.',
  LIBRARY_CODE_CHANGED: '학습 서비스가 뜬 뒤 프로그램 파일이 바뀌었습니다. 학습 서비스를 다시 시작한 뒤 풀어 주세요.',
  LIBRARY_ITEM_MISSING: '이 플랍은 아직 풀지 않았거나 파일을 읽을 수 없습니다.',
  LIBRARY_IMPORT_MISSING: '가져온 파일이 없거나 온전하지 않습니다. 다시 가져와 주세요.',
  LIBRARY_SET_MISSING: '이 구성은 플랍 25개가 다 풀리지 않아 리포트를 내지 않습니다.',
  LAB_SPEC_INVALID: '이 학습 서비스가 아는 구성이나 묶음이 아닙니다. 화면을 새로 열어 주세요.',
};
/** A refusal of the library's; `answer` may say how many flops are missing. */
export function libraryError(code, answer = null) {
  if (code === 'LIBRARY_SET_MISSING' && Number.isSafeInteger(answer?.missing)) return `${LIBRARY_ERRORS[code]} 앞으로 ${answer.missing}개가 더 필요합니다.`;
  return LIBRARY_ERRORS[code] ?? labError(code);
}

const aboutHours = (hours) => (hours < 1 ? `${Math.max(1, Math.round(hours * 60))}분` : `${hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours)}시간`);
/** The bundles to choose from: { id, text, action } (`action` null when all of it is there). */
export function libraryBundleRows(bundles) {
  return bundles.map(({ id, name, after, hours, total, have }) => ({ id,
    text: `${name} — ${total}개 가운데 ${have}개 있음${have === total ? '' : ` · 모두 푸는 데 약 ${aboutHours(hours[0])}~${aboutHours(hours[1])}(참고 장비에서 잰 어림${after === null ? '' : ', 앞 묶음은 뺀 시간'})`}`,
    action: have === total ? null : have === 0 ? '풀기' : '이어서 풀기' }));
}

const LIBRARY_WAITS = {
  game: '게임이 진행 중이거나, 비정상으로 끝난 게임의 락이 남아 있어 기다립니다. 게임이 끝나면 이어서 풉니다.',
  place: '연구실의 다른 풀이나 계산이 자리를 쓰고 있어 기다립니다. 다 풀었거나 실패한 풀이도 15분 동안 자리를 지킵니다.',
  locked: '평가·재평가·일반화 연습이 진행 중이거나 그 상태를 확인할 수 없어 기다립니다.',
};
const LIBRARY_ENDS = {
  USER: '중단했습니다.', CODE_CHANGED: '프로그램 파일이 바뀌어 멈췄습니다. 학습 서비스를 다시 시작한 뒤 이어서 풀어 주세요.', SOLVER: '이어서 세 번 풀지 못해 멈췄습니다.',
  STUCK: '앞 풀이가 끝난 것을 확인하지 못해 멈췄습니다.', DISK: '파일을 쓰지 못해 멈췄습니다. 디스크의 빈 자리와 권한을 확인해 주세요.', FULL: '라이브러리 폴더의 용량 한도에 닿아 멈췄습니다.',
};
/** How the batch stands, or how it ended: { line, notes }. It names no flop and no value. */
export function libraryRunView(run, { bundles = [], configs = [] } = {}) {
  if (!run) return { line: '', notes: [] };
  const nameOf = (list, id) => list.find((one) => one.id === id)?.name ?? id;
  const far = `${nameOf(bundles, run.bundle)} — ${run.total}개 가운데 ${run.done}개 있음`;
  const left = `남은 시간 약 ${aboutHours(run.leftMs / 3600_000)}(${run.basis === 'measured' ? '이 장비에서 잰 속도로' : '참고 장비에서 잰 어림'})`;
  const line = run.state === 'running' ? `${far} · 푸는 중 · ${left}` : run.state === 'waiting' ? `${far} · ${LIBRARY_WAITS[run.waiting] ?? '기다립니다.'} ${left}`
    : run.state === 'done' ? `${far} · 끝까지 풀었습니다.` : `${far} · ${LIBRARY_ENDS[run.code] ?? '멈췄습니다.'} 푼 것은 남아 있고, 이어서 풀 수 있습니다.`;
  return { line, notes: [
    ...run.skipped.map(({ config, items, needGiB, limitGiB }) => `${nameOf(configs, config)}: 메모리가 모자라 ${items}개를 건너뛰었습니다(필요 ${needGiB}GiB, 이 장비의 한도 ${limitGiB}GiB).`),
    ...(run.failed > 0 ? [`${run.failed}개는 풀지 못했습니다. 다시 누르면 없는 것부터 풉니다.`] : []),
  ] };
}

/** How many flops the report of a configuration can be of now (0: none yet), of `have` { [set size]: how many of it are there }. */
export const libraryWhole = (have) => Math.max(0, ...Object.entries(have).map(([size, n]) => (n === Number(size) ? n : 0)));
/** An imported file as the command line calls it too. */
const fileName = (id) => id.slice(0, 12);
/** Where what is reported on was solved, as [id, name]: this machine (''), then each file that came from elsewhere. */
export function libraryOrigins(imports) {
  const two = (n) => String(n).padStart(2, '0');
  return [['', '이 컴퓨터에서 푼 것'], ...imports.map(({ id, at, items }) => {
    const when = new Date(at);
    return [id, `가져온 파일 ${fileName(id)} · ${day(at)} ${two(when.getHours())}:${two(when.getMinutes())} · 항목 ${items}개`];
  })];
}
/** The configurations with what one origin has of them (`from`: an imported file's id, or null for this machine). */
export function libraryConfigs({ configs, imports = [] }, from) {
  if (from === null) return configs;
  const held = imports.find(({ id }) => id === from)?.have ?? {};
  return configs.map((config) => ({ ...config, have: held[config.id] ?? Object.fromEntries(Object.keys(config.have).map((size) => [size, 0])) }));
}
/** A configuration as one to choose. */
export function libraryConfigLabel({ name, have }) {
  const whole = libraryWhole(have);
  const least = Math.min(...Object.keys(have).map(Number));
  return `${name} · ${whole > 0 ? `플랍 ${whole}개` : `아직 없음(${least}개 가운데 ${have[least]}개)`}`;
}
/** The configurations of the same situation, tree and prizes at other depths, and itself, the shallowest first: those there is a report of, or `all`. */
export function libraryDepths(configs, id, { all = false } = {}) {
  const kind = (config) => config.id.replace(`-${config.depth}-`, '-*-');
  const own = configs.find((config) => config.id === id);
  return own ? configs.filter((config) => kind(config) === kind(own) && (all || libraryWhole(config.have) > 0)).sort((a, b) => a.depth - b.depth) : [];
}

const unitOf = (config) => (config.icm ? ' 상금 등가 BB' : 'BB');
const rateText = (one) => (one.rate === null ? '거의 이르지 않음' : pct(one.rate, 1));
/** What a report counts, as it is called of a configuration: whoever raised last before the flop bets "on", anyone else leads. */
export function libraryMeasures({ positions, aggressor }) {
  const betting = (player, where) => `${positions[player]} ${player === aggressor ? '컨티뉴에이션 벳' : player === 0 ? '돈크 벳' : '벳'}(${where})`;
  return [{ key: 'first', name: betting(0, '첫 행동') }, { key: 'checked', name: betting(1, '체크를 받은 뒤') }, { key: 'checkRaise', name: `${positions[0]} 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)` }];
}
const measured = (sums, key) => (sums[key] === null ? '레이즈할 수 없음' : rateText(sums[key]));
/** "벳 2.75BB(팟의 50%) 80% · 올인 17.5BB 20%": the sizes of the bets that were made. */
function sizesText({ sizes }, { pot }) {
  return sizes.map(({ kind, to, rate }) => `${kind === 'allin' ? `올인 ${bb(to)}BB` : `벳 ${bb(to)}BB(팟의 ${Math.round(to / pot * 100)}%)`} ${rate === null ? '—' : pct(rate, 0)}`).join(' · ');
}
/** The same in a cell, of the pot alone: "33% 80 · 올인 20", in parts of a hundred of the bets. */
const sizesCell = ({ sizes }, { pot }) => sizes.map(({ kind, to, rate }) => `${kind === 'allin' ? '올인' : `${Math.round(to / pot * 100)}%`} ${rate === null ? '—' : Math.round(rate * 100)}`).join(' · ') || '—';
/*
 * A value comes in one of two shapes. A study service of before #640 says what it was read of ({ value, mixed, one, none }, of a
 * decision { how, value, action }), and that is said as it was. Now it says what the value may be off by
 * ({ value, bound, missing, unread }: `bound` in big blinds, the shares of the weight that took an action without a value and,
 * of that, of which nothing was read).
 */
const bounded = (said) => typeof said.bound === 'number';
/** Rounded up to `digits` places: what is shown of a bound is never less than it. */
const up = (x, digits) => (Math.ceil(x * 10 ** digits - 1e-7) / 10 ** digits).toFixed(digits);
const estimated = (said) => bounded(said) && said.value !== null && said.bound > 0;
/** The value as the lab says it, with what it may be off by beside it, or why it is not said. */
function boundedText({ value, bound, missing, unread }, config) {
  const off = `±${up(bound, 2)}${unitOf(config)}(시작 팟의 ${up(bound / config.pot * 100, 1)}%)까지`;
  const share = `${up(missing * 100, 2)}%`;
  if (value === null) {
    const why = unread > 0 ? `값을 읽을 수 없는 자리가 ${share}여서` : `레인지가 거의 쓰지 않는 행동(${share})에 값이 없어`;
    return `내지 않음 — ${why} ${off} 틀릴 수 있습니다. 3%를 넘으면 값을 내지 않습니다.`;
  }
  const said = `${value.toFixed(2)}${unitOf(config)}`;
  if (bound === 0) return said;
  return `${said} — 어림, ${off}. ${unread > 0 ? `값을 읽을 수 없는 자리가 ${share} 있습니다.` : `레인지가 거의 쓰지 않는 행동(${share})에는 값이 없습니다.`}`;
}
/** The value of the spot to a player over some flops. */
export function libraryValueText(said, config) {
  if (bounded(said)) return boundedText(said, config);
  const { value, mixed, one, none } = said;
  return `${value === null ? '내지 않음' : `${value.toFixed(2)}${unitOf(config)}`} — 플랍 무게의 ${pct(mixed, 1)}는 섞은 전략의 값, ${
    pct(one, 1)}는 모든 패가 한 행동만 한다고 친 값, ${pct(none, 1)}는 값 없음`;
}
/** What is said once where an estimated value is shown: the bound leaves out what reading a class of hands by its means leaves out. */
export const LIBRARY_ESTIMATE_KO = '어림한 값에는 손패 분류의 평균을 쓰는 데서 오는 차이가 더 있습니다. 값이 다 있는 첫 결정 607곳에서 잰 차이는 시작 팟의 0.21% 안이었습니다.';

const GROUP_NAMES = {
  suit: { rainbow: '세 무늬', two: '두 무늬', mono: '한 무늬' }, pair: { none: '페어 없음', paired: '페어 있음' },
  high: { A: 'A 하이', K: 'K 하이', Q: 'Q 하이', JT: 'J·T 하이', low: '9 이하' }, straights: { none: '스트레이트 불가', some: '스트레이트 1~2가지', many: '스트레이트 3가지' },
};
const gapText = (share) => pct(share, 2);
/** What says how well a flop was solved: in a tournament it is no share of the pot. */
const gapName = (config) => (config.icm ? '균형까지의 거리(두 사람의 이득을 저마다 시작 팟의 자기 상금 가치로 나눈 것의 평균)' : '착취 가능성(시작 팟 대비)');
// Where the values on screen were solved: said with every one of them.
const originLine = (from) => (from === null ? '이 컴퓨터에서 푼 것으로 냈습니다.' : `가져온 파일(${fileName(from)})로 냈습니다. ${LIBRARY_UNCHECKED_KO}`);
/** How well one flop was solved, and where. */
export const libraryFlopEnd = ({ config, end, from = null }) => `${gapName(config)} ${gapText(end.gapShare)} · 반복 ${end.iterations}번. ${originLine(from)}`;
// What is said of a report wherever its numbers are: how far so few flops may be from all of them, and where the ranges come from.
const flopsLine = ({ flops, errors }, more) => `플랍 ${flops}개가 1,755개를 대신합니다. 그 차이는 1,755개를 모두 푼 작은 게임 둘(BTN 대 BB 싱글레이즈 5BB, 3벳 20BB)에서만 재었습니다. 플랍의 일부에서 다시 고르기를 열여섯 번 하니 베팅 빈도의 차이가 보통 ${
  errors.all.usual}%p, 클 때 ${errors.all.worst}%p였고, 이 묶음으로 낸 BB의 값은 팟의 ${errors.value}% 안에서 맞았습니다. ${more}`;
// (What a tree is called is what it is made with: the stack decides what of it there is.)
const treeLine = (tree) => `벳 크기: ${treeLabel(tree)}. 스택이 얕으면 올인이 더해지거나 벳과 레이즈가 올인으로 바뀝니다. 실제로 고를 수 있던 벳의 크기는 표에 있습니다.`;
const rangesLine = (source, depths) => `레인지: 기준표 ${source.id}@${source.version}과 공개 행동으로 추정한 것입니다(보정되지 않음).${depths.every((depth) => depth === 100) ? '' : ' 100BB 기준표 그대로라 얕은 스택의 실제 레인지와 다릅니다.'}`;
const PRIZES_LINE = '6인이 같은 스택으로 남아 상금 50·30·20%를 다투는 한 가지 경우만 풀었습니다. 값은 지금 접는 것에 견준 것입니다.';
/** A flop's name ('Kc9d4h') as its three cards. */
export const flopCards = (flop) => flop.match(/../g) ?? [];
/** The report of a configuration as text: what it is of and what it is not (`lines`), and its three tables. */
export function libraryReportView({ config, source, from = null, report }) {
  const values = [...report.all.ev, ...report.rows.flatMap(({ ev }) => ev)];
  const byBound = report.all.ev.every(bounded);
  const { all, groups, rows, accuracy, errors, flops } = report;
  const measures = libraryMeasures(config);
  // (Where there is more than one size to bet, which were chosen has a column of its own beside how often a bet was made.)
  const sized = (key) => all[key]?.sizes?.length > 1;
  const head = measures.flatMap(({ key, name }) => [name, ...(sized(key) ? ['그 크기(팟의 %와 고른 몫)'] : [])]);
  const cells = (sums) => measures.flatMap(({ key }) => [measured(sums, key), ...(sized(key) ? [sizesCell(sums[key], config)] : [])]);
  return {
    title: `${config.name} · 플랍 ${flops}개`,
    lines: [
      flopsLine(report, `질감별 베팅 빈도의 차이는 이 묶음으로 보통 ${errors.groups.usual}%p, 클 때 ${errors.groups.worst}%p였습니다. 체크레이즈와 크기의 차이는 재지 않았습니다.`),
      originLine(from),
      `푼 정확도: ${gapName(config)} 가장 큰 플랍 ${gapText(accuracy.most)}, 평균 ${gapText(accuracy.mean)}.${accuracy.unconverged > 0 ? ` 덜 풀린 플랍이 ${accuracy.unconverged}개 있습니다.` : ''}`,
      rangesLine(source, [config.depth]),
      `시작 팟 ${bb(config.pot)}BB, 남은 스택 ${bb(config.stack)}BB. ${treeLine(config.tree)}`,
      ...(config.icm ? [PRIZES_LINE] : []),
    ],
    all: {
      heads: ['무엇', '빈도', '이르는 몫', '크기'],
      rows: measures.map(({ key, name }) => [name, measured(all, key), all[key] === null ? '—' : pct(all[key].reached, 1), all[key]?.sizes ? sizesText(all[key], config) : '—']),
    },
    values: config.positions.map((position, player) => `${position}의 값: ${libraryValueText(all.ev[player], config)}`),
    note: values.some(estimated) ? LIBRARY_ESTIMATE_KO : null,
    groups: {
      heads: ['질감', '플랍', ...head],
      rows: groups.map(({ by, key, flops: n, few, ...sums }) => [GROUP_NAMES[by][key], `${n}개`, ...(few ? ['표본 적음', ...head.slice(1).map(() => '—')] : cells(sums))]),
    },
    flops: {
      heads: ['플랍', '대표하는 몫', ...head, ...config.positions.map((position) => `${position}의 값`), config.icm ? '균형까지의 거리' : '착취 가능성'],
      rows: rows.map(({ flop, share, gapShare, ...sums }) => ({ flop, cells: [pct(share, 1), ...cells(sums),
        ...sums.ev.map(cellText), gapText(gapShare)] })),
      starred: rows.some(({ ev }) => ev.some(starred)),
      starNote: byBound ? LIBRARY_BOUND_STAR_KO : LIBRARY_STAR_KO,
    },
  };
}
export const LIBRARY_STAR_KO = '* 모든 패가 한 행동만 한다고 쳤을 때의 값입니다.';
export const LIBRARY_BOUND_STAR_KO = '* 어림한 값입니다. ±는 값이 없는 행동 때문에 틀릴 수 있는 폭입니다.';
const starred = (said) => (bounded(said) ? estimated(said) : said.value !== null && said.one > 0);
/** A value in a cell of the table of flops. */
const cellText = (said) => (said.value === null ? '—' : `${said.value.toFixed(2)}${estimated(said) ? ` ±${up(said.bound, 2)}` : ''}${starred(said) ? '*' : ''}`);
/**
 * Reports of one situation at several depths, over the same set, side by side: { title, lines, heads, rows }. What a report says
 * of its own numbers is said here too, of these: they may be of fewer flops than the one that is read below them.
 */
export function libraryCompareView(reports) {
  const [{ config: first, source, from = null, report: { flops, all: { ev: [sample] } } }] = reports;
  const byBound = bounded(sample);
  const measures = libraryMeasures(first);
  const row = (name, of) => [name, ...reports.map(of)];
  return {
    title: `스택 깊이별 비교 · 플랍 ${flops}개`,
    lines: [
      `모든 깊이를 같은 플랍 묶음으로 냈습니다. ${flopsLine(reports[0].report, '체크레이즈와 크기의 차이, 깊이를 견준 차이가 얼마나 맞는지는 재지 않았습니다.')}`,
      originLine(from),
      `${first.icm ? '값은 상금 등가 BB를 저마다의 시작 팟(칩, BB)으로 나눈 것입니다.' : '값은 저마다의 시작 팟에 대한 비율입니다.'} ${
        byBound ? '값이 없는 행동 때문에 시작 팟의 3%를 넘게 틀릴 수 있으면 내지 않습니다.' : '값이 있는 플랍이 무게의 90%보다 적으면 내지 않습니다.'}`,
      ...(reports.some(({ report }) => report.all.ev.some(estimated)) ? [LIBRARY_ESTIMATE_KO] : []),
      rangesLine(source, reports.map(({ config }) => config.depth)),
      treeLine(first.tree),
      ...(first.icm ? [PRIZES_LINE] : []),
      `푼 정확도는 ${gapName(first)}입니다.`,
    ],
    heads: row('무엇', ({ config }) => `${config.depth}BB`),
    rows: [...measures.flatMap(({ key, name }) => [row(name, ({ report }) => measured(report.all, key)),
      ...(reports[0].report.all[key]?.sizes ? [row(`${name}의 크기(팟의 %와 고른 몫)`, ({ config, report }) => sizesCell(report.all[key], config))] : [])]),
      ...first.positions.flatMap((position, player) => [row(`${position}의 값(팟 대비)`, ({ config, report }) => {
        const said = report.all.ev[player];
        const off = bounded(said) && said.bound > 0 ? `±${up(said.bound / config.pot * 100, 1)}%` : null;
        if (said.value === null) return off === null ? '내지 않음' : `내지 않음(${off})`;
        // (Beside what it may be off by, the value is said as finely as that is: 22% ±0.1% would leave a value of 22.4% outside.)
        return off === null ? pct(said.value / config.pot, 0) : `${pct(said.value / config.pot, 1)} ${off}`;
      }),
      // (A service of before #640 says what its values were read of instead of what they may be off by.)
      ...(byBound ? [] : [row(`${position}의 값을 낸 플랍의 무게(섞은 전략의 값 · 모든 패가 한 행동만 한다고 친 값 · 값 없음)`, ({ report }) => { const { mixed, one, none } = report.all.ev[player]; return [mixed, one, none].map((share) => pct(share, 1)).join(' · '); })])]),
      row('시작 팟 · 남은 스택', ({ config }) => `${bb(config.pot)} · ${bb(config.stack)}BB`),
      row('푼 정확도(가장 큰 플랍 · 평균)', ({ report: { accuracy } }) => `${gapText(accuracy.most)} · ${gapText(accuracy.mean)}`),
      ...(reports.some(({ report }) => report.accuracy.unconverged > 0) ? [row('덜 풀린 플랍', ({ report }) => `${report.accuracy.unconverged}개`)] : [])],
  };
}

/** Where a decision of a flop is: "BB 체크 → BTN 벳 2.75 → BB의 차례". */
export function libraryPlace(nodes, at, { positions }) {
  const words = [];
  for (let node = nodes[at], i = at; i >= 0; i = node.from, node = nodes[i]) {
    if (i === at) words.unshift(`${positions[node.player]}의 차례`);
    if (node.from >= 0) { const before = nodes[node.from]; words.unshift(`${positions[before.player]} ${actionLabel(before.actions[node.by], before)}`); }
  }
  return words.join(' → ');
}
/** What a decision of a flop says of the whole range that makes it: { reached, mix: [{ label, share }], value }. */
export function libraryNodeView(node, config) {
  const own = `이 자리에 이르는 몫 ${pct(node.reach, 1)}`;
  if (node.overall === null) return { reached: `${own} — 거의 이르지 않아 전략을 싣지 않았습니다.`, mix: [], value: '' };
  const { worth } = node;
  const value = worth === null ? '이 자리에서는 값을 내지 않습니다.'
    : bounded(worth) ? `이 자리의 값${worth.value === null ? ':' : ''} ${boundedText(worth, config)}`
      : worth.how === 'mixed' ? `이 자리의 값 ${worth.value.toFixed(2)}${unitOf(config)}` : `모두가 ${actionLabel(node.actions[worth.action], node)}만 한다고 쳤을 때의 값 ${worth.value.toFixed(2)}${unitOf(config)}`;
  return { reached: own, mix: node.overall.map((share, a) => ({ label: actionLabel(node.actions[a], node), share: pct(share, 1) })), value,
    ...(worth !== null && estimated(worth) ? { note: LIBRARY_ESTIMATE_KO } : {}) };
}
/** What a picked class does at a decision, action by action; null for one that is not there. */
export function libraryClassView(node, cls, config) {
  const row = node.classes.find((one) => one.cls === cls);
  if (!row) return null;
  const said = (value) => (value === null ? '값 없음' : `${value.toFixed(2)}${unitOf(config)}`);
  return { head: `${cls} — 이 자리에 온 레인지의 ${pct(row.share, 1)} · ${row.value === null ? '패 전체의 값 없음' : `값 ${said(row.value)}`}`, rows: row.freq.map((share, a) => [actionLabel(node.actions[a], node), pct(share, 1), said(row.ev[a])]) };
}
