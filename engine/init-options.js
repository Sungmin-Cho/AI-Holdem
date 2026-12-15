// The new-game options of `engine/cli.js init`, read from its flags (issue 406). The
// CLI and the game loop's check before it stops or archives anything use this one
// reading, so a value the loop accepts is a value init accepts. Refusals throw a USAGE
// error that names the flag (`flag`); no file is read or written here.
import { MAX_LEVEL_MINUTES, tournamentRulesOf } from './hand.js';

// The flag of each setting tournamentRulesOf names in a refusal.
const RULE_FLAGS = { mode: '--mode', ante: '--ante', anteBbPercent: '--ante-bb-percent', payouts: '--payouts' };

function usage(message, flag) {
  throw Object.assign(new Error(message), { code: 'USAGE', flag });
}

// A whole number the engine can count with: a longer digit string would read as an
// unsafe integer or Infinity (issue 406).
export function parseIntFlag(value, label) {
  if (!/^-?\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) usage(`${label}는 안전 정수여야 합니다.`, label);
  return Number(value);
}

export function parseAiFlag(value) {
  if (value == null) usage('--ai가 필요합니다.', '--ai');
  const n = parseIntFlag(value, '--ai');
  if (n < 0 || n > 8) usage('--ai는 0에서 8 사이여야 합니다.', '--ai');
  return n;
}

function parseBlindsFlag(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) usage('--blinds는 SB/BB 형식이어야 합니다.', '--blinds');
  const blinds = [Number(match[1]), Number(match[2])];
  if (!blinds.every((blind) => Number.isSafeInteger(blind) && blind >= 1)) usage('--blinds 값이 올바르지 않습니다.', '--blinds');
  return blinds;
}

function parseSafePositiveFlag(value, label) {
  const n = parseIntFlag(value, label);
  if (!Number.isSafeInteger(n) || n < 1) usage(`${label}는 양의 안전 정수여야 합니다.`, label);
  return n;
}

/** `flags` as engine/cli.js parses them (string values); `participants` is the roster of
 * the participants file, or undefined without one. */
export function resolveInitOptions(flags, { aiCount, participants } = {}) {
  if (participants === undefined && aiCount === 0) usage('--ai 0은 --participants-file이 필요합니다.', '--ai');
  const mode = flags.mode;
  if (mode != null && mode !== 'tournament' && mode !== 'cash-training') {
    usage('--mode는 tournament 또는 cash-training이어야 합니다.', '--mode');
  }
  const cash = mode === 'cash-training';
  if (!cash && (flags['stack-bb'] != null || flags.hands != null)) {
    usage('--stack-bb와 --hands는 cash-training에서만 쓸 수 있습니다.', '--mode');
  }
  if (cash && flags['level-every'] != null) usage('cash-training은 --level-every를 쓰지 않습니다.', '--mode');
  if (cash && flags['level-minutes'] != null) usage('cash-training은 --level-minutes를 쓰지 않습니다.', '--mode');
  if (flags['level-every'] != null && flags['level-minutes'] != null) {
    usage('--level-every와 --level-minutes는 함께 쓸 수 없습니다.', '--level-minutes');
  }
  if (cash && flags.stack != null && flags['stack-bb'] != null) usage('--stack과 --stack-bb는 함께 쓸 수 없습니다.', '--stack');
  // `--ante bb [--ante-bb-percent N]` and `--payouts <preset id | n,n,...>`, tournament only.
  if (flags.ante != null && flags.ante !== 'bb') usage('--ante는 bb입니다.', '--ante');
  if (flags['ante-bb-percent'] != null && flags.ante !== 'bb') usage('--ante-bb-percent는 --ante bb와 함께 씁니다.', '--ante-bb-percent');
  if (cash && (flags.ante != null || flags.payouts != null)) usage('cash-training은 --ante와 --payouts를 쓰지 않습니다.', '--mode');
  const ante = flags.ante === 'bb'
    ? { format: 'bb', ...(flags['ante-bb-percent'] != null ? { bbPercent: parseIntFlag(flags['ante-bb-percent'], '--ante-bb-percent') } : {}) }
    : undefined;
  let payouts;
  if (flags.payouts != null) {
    payouts = /^\d+(,\d+)*$/.test(flags.payouts)
      ? flags.payouts.split(',').map((share) => parseIntFlag(share, '--payouts'))
      : flags.payouts;
  }
  const seats = 1 + (participants?.length ?? 0) + aiCount;
  if (ante !== undefined || payouts !== undefined) {
    try {
      tournamentRulesOf({ mode: mode ?? 'tournament', ante, payouts, seats });
    } catch (error) {
      if (error.code !== 'BAD_CONFIG') throw error;
      usage(error.message, RULE_FLAGS[error.field] ?? '--ante');
    }
  }
  const blinds0 = flags.blinds != null ? parseBlindsFlag(flags.blinds) : [25, 50];
  // An ante game's blinds stay ordered at every level (createGame says why).
  if (ante !== undefined && blinds0[0] * 2 > blinds0[1]) usage('앤티 게임의 --blinds는 SB가 BB의 절반 이하여야 합니다.', '--blinds');
  let startStack;
  let startStackBb;
  let levelEvery;
  let levelMinutes;
  let handLimit;
  if (cash) {
    if (flags['stack-bb'] != null) {
      startStackBb = parseSafePositiveFlag(flags['stack-bb'], '--stack-bb');
      startStack = startStackBb * blinds0[1];
    } else {
      startStack = flags.stack != null ? parseSafePositiveFlag(flags.stack, '--stack') : 100 * blinds0[1];
      startStackBb = startStack / blinds0[1];
    }
    levelEvery = null;
    if (flags.hands != null) handLimit = parseSafePositiveFlag(flags.hands, '--hands');
  } else if (flags['level-minutes'] != null) {
    startStack = flags.stack != null ? parseIntFlag(flags.stack, '--stack') : 5000;
    levelEvery = null;
    levelMinutes = parseIntFlag(flags['level-minutes'], '--level-minutes');
    if (startStack < 1) usage('--stack은 1 이상이어야 합니다.', '--stack');
    if (levelMinutes < 1 || levelMinutes > MAX_LEVEL_MINUTES) usage(`--level-minutes는 1~${MAX_LEVEL_MINUTES} 정수여야 합니다.`, '--level-minutes');
  } else {
    startStack = flags.stack != null ? parseIntFlag(flags.stack, '--stack') : 5000;
    levelEvery = flags['level-every'] != null
      ? parseIntFlag(flags['level-every'], '--level-every')
      : 8;
    if (startStack < 1) usage('--stack은 1 이상이어야 합니다.', '--stack');
    if (levelEvery < 1) usage('--level-every는 1 이상이어야 합니다.', '--level-every');
  }
  // Every chip on the table must stay a safe integer (issue 406).
  if (!Number.isSafeInteger(startStack * seats)) usage('시작 스택 합계는 안전 정수여야 합니다.', '--stack');
  return { mode: cash ? 'cash-training' : undefined, ante, payouts, blinds0, startStack, startStackBb, levelEvery, levelMinutes, handLimit };
}
