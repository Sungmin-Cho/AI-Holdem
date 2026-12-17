// The new-game options of `engine/cli.js init`, read from its flags (issue 406, 428). The
// CLI and the game loop's check before it stops or archives anything use this one
// reading, so a value the loop accepts is a value init accepts. Refusals throw a USAGE
// error that names the flag (`flag`); no file is read or written here (the CLI reads its
// files itself and hands them over).
import { META_FILE_MAX_BYTES } from '../shared/free-text.js';
import { validateParticipantList } from '../shared/seat-roles.js';
import { MAX_LEVEL_MINUTES, createGame, tournamentRulesOf } from './hand.js';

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

// The count of AI seats as the CLI reads it: any whole number, so one too long to count
// with is out of range (not unsafe).
export function parseAiFlag(value) {
  if (value == null) usage('--ai가 필요합니다.', '--ai');
  if (!/^-?\d+$/.test(String(value))) usage('--ai는 정수여야 합니다.', '--ai');
  const n = Number(value);
  if (n < 0 || n > 8) usage('--ai는 0에서 8 사이여야 합니다.', '--ai');
  return n;
}

export function parseOpponentRuntimeFlag(value) {
  if (value == null) return undefined;
  if (!['llm', 'policy', 'jev'].includes(value)) usage('--opponent-runtime는 llm, policy 또는 jev입니다.', '--opponent-runtime');
  return value;
}

export function parseShowdownPolicyFlag(value) {
  if (value == null) return undefined;
  if (value !== 'open' && value !== 'standard') usage('--showdown-policy는 open 또는 standard여야 합니다.', '--showdown-policy');
  return value;
}

export function parseReplayRevealFlag(value) {
  if (value == null) return undefined;
  if (value !== 'all' && value !== 'showdown') usage('--replay-reveal는 all 또는 showdown이어야 합니다.', '--replay-reveal');
  return value;
}

export function parseSpectatorCardsFlag(value) {
  if (value == null) return undefined;
  if (value !== 'all' && value !== 'public') usage('--spectator-cards는 all 또는 public이어야 합니다.', '--spectator-cards');
  return value;
}

/** The document the launcher writes for `--participants-file`: one function, so that what is
 * measured before the launcher stops anything is the file it writes. */
export function participantsDocumentOf({ hostName, participants }) {
  return { schemaVersion: 1, hostName: hostName ?? '호스트', participants };
}

export const PARTICIPANTS_FILE_MAX_BYTES = META_FILE_MAX_BYTES;

/** `--participants-file` as init reads it: its text and its size in bytes. */
export function parseParticipantsFile(text, bytes) {
  if (bytes > PARTICIPANTS_FILE_MAX_BYTES) usage('--participants-file이 너무 큽니다.', '--participants-file');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    usage('--participants-file이 JSON이 아닙니다.', '--participants-file');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1
    || !Array.isArray(parsed.participants)) {
    usage('--participants-file 형식이 올바르지 않습니다.', '--participants-file');
  }
  try {
    validateParticipantList(parsed.participants, { hostName: parsed.hostName });
  } catch {
    usage('--participants-file의 참가자 목록이 올바르지 않습니다.', '--participants-file');
  }
  return parsed;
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

/** Everything `init` reads, in the order the CLI reads it (issue 428). The CLI and the
 * launcher's check before it locks, stops or archives anything both call this, each with
 * its own way of getting the two things that live in files: `readParticipantsFile(path)`
 * gives `{ text, bytes }` of the participants file (a USAGE error when it cannot), and
 * `readJevConfig()` the JEV config the flags name, if any. */
export function resolveNewGame(flags, { readParticipantsFile, readJevConfig }) {
  if (flags.ai == null) usage('--ai가 필요합니다.', '--ai');
  const aiCount = parseAiFlag(flags.ai);
  let participants;
  let hostName;
  if (flags['participants-file'] != null) {
    const { text, bytes } = readParticipantsFile(flags['participants-file']);
    const file = parseParticipantsFile(text, bytes);
    participants = file.participants;
    hostName = file.hostName;
  }
  const options = resolveInitOptions(flags, { aiCount, participants });
  const opponentRuntime = parseOpponentRuntimeFlag(flags['opponent-runtime']);
  const jevConfig = readJevConfig();
  return {
    aiCount,
    ...options,
    opponentRuntime,
    jevConfig,
    showdownPolicy: parseShowdownPolicyFlag(flags['showdown-policy']),
    replayReveal: parseReplayRevealFlag(flags['replay-reveal']),
    spectatorCards: parseSpectatorCardsFlag(flags['spectator-cards']),
    hints: flags.hints,
    dealBias: flags['deal-bias'],
    participants,
    hostName,
  };
}

/** What `createGame` says to the game `init` would build from `options` (resolveNewGame's
 * answer), without building one for use: nothing is written, no process is started, and no
 * seat order or button is drawn (both are given). The one random value left is the trial
 * game's session token, taken from the operating system; it has no seed to move and no
 * game ever reads it. Throws createGame's own BAD_CONFIG. */
export function dryRunNewGame(options) {
  const { aiCount, participants, hostName } = options;
  const roster = Array.isArray(participants) ? participants : [];
  // init's own default for the host's name, which the roster is checked against.
  const resolvedHostName = hostName ?? (roster.length ? '호스트' : '나');
  const names = Array.from({ length: aiCount }, (_, index) => `p${index + 1}`);
  createGame({
    aiCount,
    startStack: options.startStack,
    blinds0: options.blinds0,
    levelEvery: options.levelEvery,
    levelMinutes: options.levelMinutes,
    mode: options.mode,
    startStackBb: options.mode === 'cash-training' ? options.startStackBb : undefined,
    handLimit: options.handLimit,
    hints: options.hints,
    dealBias: options.dealBias,
    showdownPolicy: options.showdownPolicy,
    replayReveal: options.replayReveal,
    spectatorCards: options.spectatorCards,
    participants: roster.length ? roster : undefined,
    hostName: resolvedHostName,
    ...(options.ante !== undefined ? { ante: options.ante } : {}),
    ...(options.payouts !== undefined ? { payouts: options.payouts } : {}),
    names,
    button: 0,
    seatOrder: ['user', ...roster.map((row) => row?.playerId), ...names.map((_, index) => `p${index + 1}`)],
  });
}
