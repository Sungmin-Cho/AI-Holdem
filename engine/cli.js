#!/usr/bin/env node
import { validateJevConfig } from '../shared/opponent-runtime.js';
import { exposeHint } from './hint-exposure.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newDeck } from './cards.js';
import { initGameDir, isAlive, readLock } from './game-archive.js';
import { snapshotDecision } from './decision.js';
import { applyAction, blindsForLevel, forceDefault, legalFor, MAX_LEVEL_MINUTES, startHand, tournamentRulesOf } from './hand.js';
import {
  loadState, readHand, readOwnedLock, withMutation, writeHandArchive, writeJsonAtomic,
} from './state.js';
import { redactRecord, statsReport, turnSummary, viewFor } from './views.js';
import { replayRecord } from '../shared/hand-replay.js';
import {
  META_FILE_MAX_BYTES, NOTE_MAX_BYTES, NOTE_MAX_CHARS,
  normalizeFreeText, REASON_MAX_BYTES, REASON_MAX_CHARS,
} from '../shared/free-text.js';
import { HOST_ID, humanIdsOf, isHumanSeat, validateParticipantList } from '../shared/seat-roles.js';

const BOOL_FLAGS = new Set(['force', 'force-default', 'redacted', 'new-hand', 'replay']);
const VALUE_FLAGS = new Set([
  'operation-id', 'game-dir', 'lock-dir', 'ai', 'stack', 'blinds', 'level-every',
  'expect-version', 'for', 'result', 'deck', 'mode', 'stack-bb', 'hands',
  'opponent-runtime', 'policy-meta', 'jev-config-file',
  'showdown-policy', 'replay-reveal', 'meta-file', 'hints', 'hint-meta-file', 'decision-id', 'deal-bias',
  'participants-file', 'level-minutes', 'play-ms', 'ante', 'ante-bb-percent', 'payouts',
]);

const FAIL_MESSAGES = {
  ILLEGAL_ACTION: '허용되지 않는 액션입니다.',
  GAME_OVER: '게임이 종료되었습니다.',
  LOCKED: '다른 명령이 상태를 사용 중입니다.',
  VERSION_MISMATCH: 'stateVersion이 일치하지 않습니다.',
  NO_GAME: '게임 상태가 없습니다.',
  ACTIVE_GAME: '이미 진행 중인 게임이 있습니다.',
  ARCHIVE_FAILED: '직전 게임을 보관하지 못했습니다.',
  SERVER_ALIVE: '게임 서버가 아직 종료되지 않았습니다.',
  HAND_NOT_FOUND: '핸드를 찾을 수 없습니다.',
  SNAPSHOT_INVALID: '결정 스냅샷을 만들 수 없습니다.',
  BAD_CONFIG: '게임 설정이 올바르지 않습니다.',
  LOOP_ALIVE: '게임 루프가 아직 실행 중입니다. 사이드카를 먼저 정지하세요.',
};

function reply(envelope, exitCode) {
  fs.writeSync(1, `${JSON.stringify(envelope)}\n`);
  process.exit(exitCode);
}

function succeed(fields) {
  const events = Array.isArray(fields.events) ? fields.events : [];
  reply({ ...fields, ok: true, events }, 0);
}

function fail(code, message, exitCode = 1) {
  // The turn command redirects stdout to a file, so stderr is the dealer's only view of a refusal.
  try { fs.writeSync(2, `${JSON.stringify({ ok: false, code, message })}\n`); } catch { /* closed */ }
  reply({ ok: false, code, message }, exitCode);
}

function usage(message) {
  fail('USAGE', message, 2);
}

function throwCoded(code, message) {
  const error = new Error(message || FAIL_MESSAGES[code] || code);
  error.code = code;
  throw error;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) usage(`옵션 --${name}의 값이 필요합니다.`);
      flags[name] = value;
      i += 1;
      continue;
    }
    usage(`알 수 없는 옵션: --${name}`);
  }
  return { flags, positional };
}

function parseIntArg(value, label) {
  if (!/^-?\d+$/.test(String(value))) usage(`${label}는 정수여야 합니다.`);
  return Number(value);
}

function parseAi(value) {
  const n = parseIntArg(value, '--ai');
  if (n < 0 || n > 8) usage('--ai는 0에서 8 사이여야 합니다.');
  return n;
}

function readParticipantsFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    usage('--participants-file을 읽을 수 없습니다.');
  }
  if (!stat.isFile() || stat.size > META_FILE_MAX_BYTES) usage('--participants-file이 너무 큽니다.');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    usage('--participants-file이 JSON이 아닙니다.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1
    || !Array.isArray(parsed.participants)) {
    usage('--participants-file 형식이 올바르지 않습니다.');
  }
  try {
    validateParticipantList(parsed.participants, { hostName: parsed.hostName });
  } catch {
    usage('--participants-file의 참가자 목록이 올바르지 않습니다.');
  }
  return parsed;
}

function parseBlinds(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) usage('--blinds는 SB/BB 형식이어야 합니다.');
  const blinds = [Number(match[1]), Number(match[2])];
  if (blinds[0] < 1 || blinds[1] < 1) usage('--blinds 값이 올바르지 않습니다.');
  return blinds;
}

function parseDeck(value) {
  const cards = String(value).split(',').map((card) => card.trim()).filter(Boolean);
  const valid = new Set(newDeck());
  if (cards.length !== 52 || new Set(cards).size !== 52 || cards.some((card) => !valid.has(card))) {
    usage('--deck은 중복 없는 52장이어야 합니다.');
  }
  return cards;
}

function requireState(state) {
  if (!state) throwCoded('NO_GAME');
  return state;
}

function applyEnvelope(state, events) {
  const legal = legalFor(state);
  const response = {
    events,
    handOver: legal.handOver,
    gameOver: legal.gameOver,
  };
  if (legal.gameOver) {
    if (legal.result != null) response.result = legal.result;
    if (legal.bustedPlayerIds) response.bustedPlayerIds = legal.bustedPlayerIds;
  }
  return response;
}

function mutate(gameDir, fn) {
  const result = withMutation(gameDir, (state) => {
    const beforeHandNo = state?.lastHand?.handNo ?? null;
    const inner = fn(state);
    return { state: inner.state, response: inner.response, beforeHandNo };
  });
  const envelope = result.response ?? {};
  envelope.stateVersion = result.state.stateVersion;
  // The response is built inside the mutation, before saveState bumps the version;
  // leaving the nested copy behind would hand out a version that is already stale.
  if (envelope.view?.legal?.stateVersion !== undefined) {
    envelope.view.legal.stateVersion = envelope.stateVersion;
  }
  if (envelope.views) {
    for (const view of Object.values(envelope.views)) {
      if (view?.legal?.stateVersion !== undefined) {
        view.legal.stateVersion = envelope.stateVersion;
      }
    }
  }
  const lastHand = result.state.lastHand;
  if (lastHand && lastHand.handNo !== result.beforeHandNo) {
    envelope.handReplay = { handNos: [lastHand.handNo] };
    try {
      writeHandArchive(gameDir, lastHand);
    } catch {
      envelope.archivePending = true;
    }
  }
  return envelope;
}

function rebuildArchive(gameDir, state) {
  if (!state.lastHand) return false;
  if (readHand(gameDir, state.lastHand.handNo)) return false;
  writeHandArchive(gameDir, state.lastHand);
  return true;
}

function parseSafePositive(value, label) {
  const n = parseIntArg(value, label);
  if (!Number.isSafeInteger(n) || n < 1) usage(`${label}는 양의 안전 정수여야 합니다.`);
  return n;
}

function cmdInit(gameDir, flags) {
  if (flags.ai == null) usage('--ai가 필요합니다.');
  const aiCount = parseAi(flags.ai);
  let participants;
  let hostName;
  if (flags['participants-file'] != null) {
    const file = readParticipantsFile(path.resolve(flags['participants-file']));
    participants = file.participants;
    hostName = file.hostName;
  } else if (aiCount === 0) {
    usage('--ai 0은 --participants-file이 필요합니다.');
  }
  const mode = flags.mode;
  if (mode != null && mode !== 'tournament' && mode !== 'cash-training') {
    usage('--mode는 tournament 또는 cash-training이어야 합니다.');
  }
  const cash = mode === 'cash-training';
  if (!cash && (flags['stack-bb'] != null || flags.hands != null)) {
    usage('--stack-bb와 --hands는 cash-training에서만 쓸 수 있습니다.');
  }
  if (cash && flags['level-every'] != null) {
    usage('cash-training은 --level-every를 쓰지 않습니다.');
  }
  if (cash && flags['level-minutes'] != null) {
    usage('cash-training은 --level-minutes를 쓰지 않습니다.');
  }
  if (flags['level-every'] != null && flags['level-minutes'] != null) {
    usage('--level-every와 --level-minutes는 함께 쓸 수 없습니다.');
  }
  if (cash && flags.stack != null && flags['stack-bb'] != null) {
    usage('--stack과 --stack-bb는 함께 쓸 수 없습니다.');
  }
  // Issue 406: `--ante bb [--ante-bb-percent N]` and `--payouts <preset id | n,n,...>`,
  // tournament only, checked here before initGameDir can move the current game away.
  if (flags.ante != null && flags.ante !== 'bb') usage('--ante는 bb입니다.');
  if (flags['ante-bb-percent'] != null && flags.ante !== 'bb') usage('--ante-bb-percent는 --ante bb와 함께 씁니다.');
  if (cash && (flags.ante != null || flags.payouts != null)) usage('cash-training은 --ante와 --payouts를 쓰지 않습니다.');
  const ante = flags.ante === 'bb'
    ? { format: 'bb', ...(flags['ante-bb-percent'] != null ? { bbPercent: parseIntArg(flags['ante-bb-percent'], '--ante-bb-percent') } : {}) }
    : undefined;
  let payouts;
  if (flags.payouts != null) {
    payouts = /^\d+(,\d+)*$/.test(flags.payouts)
      ? flags.payouts.split(',').map((share) => parseIntArg(share, '--payouts'))
      : flags.payouts;
  }
  if (ante !== undefined || payouts !== undefined) {
    try {
      tournamentRulesOf({ mode: mode ?? 'tournament', ante, payouts, seats: 1 + (participants?.length ?? 0) + aiCount });
    } catch (error) {
      if (error.code !== 'BAD_CONFIG') throw error;
      usage(error.message);
    }
  }
  const blinds0 = flags.blinds != null ? parseBlinds(flags.blinds) : [25, 50];
  let startStack;
  let startStackBb;
  let levelEvery;
  let levelMinutes;
  let handLimit;
  if (cash) {
    if (flags['stack-bb'] != null) {
      startStackBb = parseSafePositive(flags['stack-bb'], '--stack-bb');
      startStack = startStackBb * blinds0[1];
    } else {
      startStack = flags.stack != null ? parseSafePositive(flags.stack, '--stack') : 100 * blinds0[1];
      startStackBb = startStack / blinds0[1];
    }
    levelEvery = null;
    if (flags.hands != null) handLimit = parseSafePositive(flags.hands, '--hands');
  } else if (flags['level-minutes'] != null) {
    startStack = flags.stack != null ? parseIntArg(flags.stack, '--stack') : 5000;
    levelEvery = null;
    levelMinutes = parseIntArg(flags['level-minutes'], '--level-minutes');
    if (startStack < 1) usage('--stack은 1 이상이어야 합니다.');
    if (levelMinutes < 1 || levelMinutes > MAX_LEVEL_MINUTES) usage(`--level-minutes는 1~${MAX_LEVEL_MINUTES} 정수여야 합니다.`);
  } else {
    startStack = flags.stack != null ? parseIntArg(flags.stack, '--stack') : 5000;
    levelEvery = flags['level-every'] != null
      ? parseIntArg(flags['level-every'], '--level-every')
      : 8;
    if (startStack < 1) usage('--stack은 1 이상이어야 합니다.');
    if (levelEvery < 1) usage('--level-every는 1 이상이어야 합니다.');
  }
  // Every chip on the table must stay a safe integer (issue 406); checked here, before
  // --force archives the current game.
  if (!Number.isSafeInteger(startStack * (1 + (participants?.length ?? 0) + aiCount))) {
    usage('시작 스택 합계는 안전 정수여야 합니다.');
  }
  const result = initGameDir(gameDir, {
    aiCount, startStack, blinds0, levelEvery, levelMinutes, force: flags.force,
    mode: cash ? 'cash-training' : undefined,
    startStackBb: cash ? startStackBb : undefined,
    handLimit,
    hints: flags.hints,
    dealBias: flags['deal-bias'],
    opponentRuntime: parseOpponentRuntime(flags['opponent-runtime']),
    jevConfig: readJevConfig(flags),
    showdownPolicy: parseShowdownPolicy(flags['showdown-policy']),
    replayReveal: parseReplayReveal(flags['replay-reveal']),
    participants,
    hostName,
    ...(ante !== undefined ? { ante } : {}),
    ...(payouts !== undefined ? { payouts } : {}),
  });
  succeed({
    stateVersion: result.stateVersion,
    sessionToken: result.sessionToken,
    players: result.players,
    archivedTo: result.archivedTo,
  });
}

/** `--play-ms`: the loop's play time for a new hand. Required by timed levels. */
function parsePlayMs(flags) {
  if (flags['play-ms'] == null) return undefined;
  if (!/^\d+$/.test(String(flags['play-ms'])) || !Number.isSafeInteger(Number(flags['play-ms']))) {
    usage('--play-ms는 0 이상의 안전한 정수(ms)여야 합니다.');
  }
  return Number(flags['play-ms']);
}

function newHandOptions(state, deck, playMs) {
  if (Number.isInteger(state.config?.levelMinutes) && playMs === undefined) {
    throwCoded('USAGE', '시간 기반 레벨 게임의 새 핸드에는 --play-ms가 필요합니다.');
  }
  return { ...(deck ? { deck } : {}), ...(playMs !== undefined ? { playMs } : {}) };
}

function cmdNewHand(gameDir, flags) {
  const deck = flags.deck != null ? parseDeck(flags.deck) : undefined;
  const playMs = parsePlayMs(flags);
  const envelope = mutate(gameDir, (state) => {
    requireState(state);
    if (state.hand) throwCoded('ILLEGAL_ACTION', '진행 중인 핸드가 있습니다.');
    const result = startHand(state, newHandOptions(state, deck, playMs));
    return { state: result.state, response: applyEnvelope(result.state, result.events) };
  });
  succeed(envelope);
}

function cmdLegal(gameDir) {
  const state = requireState(loadState(gameDir));
  succeed({ ...legalFor(state) });
}

function cmdApply(gameDir, flags, rest) {
  const playerId = rest[0];
  if (!playerId) usage('apply에는 playerId가 필요합니다.');
  rejectForceDefaultWithMeta(flags);
  const expectVersion = flags['expect-version'] != null
    ? parseIntArg(flags['expect-version'], '--expect-version')
    : null;
  let action;
  let amount;
  if (!flags['force-default']) {
    action = rest[1];
    if (!action) usage('apply에는 action이 필요합니다.');
    amount = rest[2] != null ? parseIntArg(rest[2], 'amount') : undefined;
  }
  const envelope = mutate(gameDir, (state) => {
    requireState(state);
    if (expectVersion != null && state.stateVersion !== expectVersion) {
      throwCoded('VERSION_MISMATCH');
    }
    const metaResult = flags['force-default']
      ? null
      : readMetaFlag(flags, legalFor(state), playerId, state);
    const result = flags['force-default']
      ? forceDefault(state, playerId)
      : applyAction(state, playerId, action, amount, {
        policyMeta: parsePolicyMeta(flags['policy-meta']),
        meta: metaResult?.meta,
      });
    const response = applyEnvelope(result.state, result.events);
    attachMeta(response, metaResult);
    return { state: result.state, response };
  });
  succeed(envelope);
}

function cmdView(gameDir, flags) {
  if (flags.for == null) usage('view에는 --for가 필요합니다.');
  const state = requireState(loadState(gameDir));
  succeed({ stateVersion: state.stateVersion, ...viewFor(state, flags.for) });
}

function readPlayers(gameDir) {
  try {
    const players = JSON.parse(fs.readFileSync(path.join(gameDir, 'players.json'), 'utf8'));
    return Array.isArray(players) ? players : [];
  } catch {
    return [];
  }
}

function nextBlock(gameDir, state, legal) {
  if (legal.handOver) return null;
  const next = {
    toAct: legal.toAct,
    decisionId: legal.decisionId,
    kind: isHumanSeat(state.seats.find((seat) => seat.playerId === legal.toAct) ?? { playerId: legal.toAct })
      ? 'user'
      : 'ai',
  };
  if (next.kind === 'ai') {
    const record = readPlayers(gameDir).find((player) => player.playerId === legal.toAct);
    next.agentHandle = record?.agentHandle ?? `player-${legal.toAct}`;
    next.summary = turnSummary(state, legal.toAct);
  }
  return next;
}

// One dealer round: mutate at most once, then hand back everything the turn needs —
// events to publish, the user view, and the next actor's self-contained summary.
function stepEnvelope(gameDir, state, events) {
  const response = applyEnvelope(state, events);
  const views = {};
  for (const id of humanIdsOf(state.seats)) views[id] = viewFor(state, id);
  if (!views[HOST_ID]) views[HOST_ID] = viewFor(state, HOST_ID);
  response.views = views;
  response.view = views[HOST_ID];
  // Marks whose view this is: publishing any other player's view would expose their hole cards.
  response.viewFor = HOST_ID;
  response.next = nextBlock(gameDir, state, legalFor(state));
  return response;
}

function cmdStep(gameDir, flags, rest) {
  const newHand = Boolean(flags['new-hand']);
  const playerId = rest[0];
  if (newHand && (playerId != null || flags['force-default'] || flags['meta-file'] != null)) {
    usage('step은 --new-hand와 액션을 동시에 받지 않습니다.');
  }
  rejectForceDefaultWithMeta(flags);
  if (!newHand && flags['play-ms'] != null) usage('--play-ms는 --new-hand와 함께만 씁니다.');
  const playMs = parsePlayMs(flags);

  const expectVersion = flags['expect-version'] != null
    ? parseIntArg(flags['expect-version'], '--expect-version')
    : null;

  if (!newHand && playerId == null) {
    if (flags['force-default']) usage('--force-default에는 playerId가 필요합니다.');
    const state = requireState(loadState(gameDir));
    if (expectVersion != null && state.stateVersion !== expectVersion) throwCoded('VERSION_MISMATCH');
    succeed({ stateVersion: state.stateVersion, ...stepEnvelope(gameDir, state, []) });
    return;
  }

  const deck = flags.deck != null ? parseDeck(flags.deck) : undefined;
  let action;
  let amount;
  if (!newHand && !flags['force-default']) {
    action = rest[1];
    if (!action) usage('step에는 action이 필요합니다.');
    amount = rest[2] != null ? parseIntArg(rest[2], 'amount') : undefined;
  }

  const envelope = mutate(gameDir, (state) => {
    requireState(state);
    if (expectVersion != null && state.stateVersion !== expectVersion) throwCoded('VERSION_MISMATCH');
    let result;
    let metaResult = null;
    if (newHand) {
      if (state.hand) throwCoded('ILLEGAL_ACTION', '진행 중인 핸드가 있습니다.');
      result = startHand(state, newHandOptions(state, deck, playMs));
    } else if (flags['force-default']) {
      result = forceDefault(state, playerId);
    } else {
      metaResult = readMetaFlag(flags, legalFor(state), playerId, state);
      result = applyAction(state, playerId, action, amount, {
        policyMeta: parsePolicyMeta(flags['policy-meta']),
        meta: metaResult?.meta,
      });
    }
    const response = stepEnvelope(gameDir, result.state, result.events);
    attachMeta(response, metaResult);
    return { state: result.state, response };
  });
  succeed(envelope);
}

function cmdHand(gameDir, flags, rest) {
  if (rest[0] == null) usage('hand에는 핸드 번호가 필요합니다.');
  if (flags.replay && flags.redacted) usage('--replay와 --redacted는 함께 쓸 수 없습니다.');
  const n = parseIntArg(rest[0], 'hand');
  const state = requireState(loadState(gameDir));
  let record = state.lastHand?.handNo === n ? state.lastHand : readHand(gameDir, n);
  if (!record) throwCoded('HAND_NOT_FOUND', `핸드 ${n}을 찾을 수 없습니다.`);
  if (flags.replay) {
    const reveal = state.config?.replayReveal ?? 'showdown';
    succeed({ stateVersion: state.stateVersion, ...replayRecord(record, { reveal, humanIds: humanIdsOf(state.seats) }) });
    return;
  }
  if (flags.redacted) record = redactRecord(record);
  succeed({ stateVersion: state.stateVersion, ...record });
}

function cmdStats(gameDir) {
  const state = requireState(loadState(gameDir));
  succeed({ stateVersion: state.stateVersion, ...statsReport(state) });
}

function cmdEnd(gameDir, flags) {
  if (flags.result !== 'abort') usage('end는 --result abort만 지원합니다.');
  const operationId = flags['operation-id'];
  if (operationId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) usage('invalid operation id');
  const prior = loadState(gameDir);
  if (operationId && prior?.result === 'abort') {
    if (prior.abortOperationId !== operationId) fail('OPERATION_CONFLICT', '이미 종료된 게임입니다.');
    succeed({gameOver:true,result:'abort',events:[],stateVersion:prior.stateVersion});
  }
  const envelope = mutate(gameDir, (state) => {
    requireState(state);
    if (operationId) {
      const auditPath = path.join(gameDir,'.aborted-hand.json');
      if (!fs.existsSync(auditPath)) writeJsonAtomic(auditPath,{schemaVersion:1,operationId,stateVersion:state.stateVersion,hand:state.hand,completedHands:state.lastHand?.handNo ?? 0});
      else if (JSON.parse(fs.readFileSync(auditPath,'utf8')).operationId !== operationId) {
        const priorBytes=fs.readFileSync(auditPath);
        const prior=JSON.parse(priorBytes);
        if(!/^[A-Za-z0-9_-]{1,128}$/.test(prior.operationId??''))throw Object.assign(new Error('abort audit invalid'),{code:'OPERATION_CONFLICT'});
        const preserved=path.join(gameDir,`.aborted-hand.${prior.operationId}.json`);
        if(fs.existsSync(preserved)){
          if(!fs.readFileSync(preserved).equals(priorBytes))throw Object.assign(new Error('abort audit conflict'),{code:'OPERATION_CONFLICT'});
          fs.unlinkSync(auditPath);
        }else fs.renameSync(auditPath,preserved);
        writeJsonAtomic(auditPath,{schemaVersion:1,operationId,stateVersion:state.stateVersion,hand:state.hand,completedHands:state.lastHand?.handNo??0});
      }
    }
    const next = structuredClone(state);
    if (operationId) next.abortOperationId = operationId;
    next.gameOver = true;
    next.result = 'abort';
    next.phase = 'idle';
    next.hand = null;
    return {
      state: next,
      response: { gameOver: true, result: 'abort', events: [] },
    };
  });
  succeed(envelope);
}

function readJevConfig(flags) {
  const file = flags['jev-config-file'];
  if (file === undefined) return undefined;
  if (flags['opponent-runtime'] !== 'jev' || !path.isAbsolute(file)) usage('invalid JEV config file');
  let fd;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error();
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error();
    const buffer = Buffer.alloc(4097);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (size > 4096) throw new Error();
    return validateJevConfig(JSON.parse(buffer.subarray(0, size).toString('utf8')));
  } catch { usage('invalid JEV config file'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function parseOpponentRuntime(value) {
  if (value == null) return undefined;
  if (!['llm', 'policy', 'jev'].includes(value)) usage('--opponent-runtime는 llm, policy 또는 jev입니다.');
  return value;
}

function parseShowdownPolicy(value) {
  if (value == null) return undefined;
  if (value !== 'open' && value !== 'standard') usage('--showdown-policy는 open 또는 standard여야 합니다.');
  return value;
}

function parseReplayReveal(value) {
  if (value == null) return undefined;
  if (value !== 'all' && value !== 'showdown') usage('--replay-reveal는 all 또는 showdown이어야 합니다.');
  return value;
}

function rejectForceDefaultWithMeta(flags) {
  if (flags['meta-file'] != null && flags['force-default']) {
    usage('--meta-file과 --force-default는 함께 쓸 수 없습니다.');
  }
}

const META_KEYS = new Set(['decisionId', 'reason', 'note']);

function readDecisionMeta(metaPath, legal, playerId, actorRow) {
  let stat;
  try {
    stat = fs.statSync(metaPath);
  } catch {
    return { dropped: 'META_MISSING' };
  }
  if (stat.size > META_FILE_MAX_BYTES) return { dropped: 'META_TOO_LARGE' };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return { dropped: 'META_PARSE' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { dropped: 'META_SHAPE' };
  }
  if (Object.keys(parsed).some((key) => !META_KEYS.has(key))) return { dropped: 'META_SHAPE' };
  if (parsed.decisionId !== legal.decisionId) return { dropped: 'META_STALE' };
  if (parsed.reason !== undefined && typeof parsed.reason !== 'string') return { dropped: 'META_TYPE' };
  if (parsed.note !== undefined && typeof parsed.note !== 'string') return { dropped: 'META_TYPE' };
  const human = isHumanSeat(actorRow ?? { playerId });
  if (parsed.reason !== undefined && human) return { dropped: 'META_ACTOR' };
  if (parsed.note !== undefined && playerId !== HOST_ID) return { dropped: 'META_ACTOR' };

  const meta = {};
  const applied = [];
  if (parsed.reason !== undefined) {
    const reason = normalizeFreeText(parsed.reason, {
      maxChars: REASON_MAX_CHARS, maxBytes: REASON_MAX_BYTES,
    });
    if (reason == null) return { dropped: 'META_EMPTY' };
    meta.reason = reason;
    applied.push('reason');
  }
  if (parsed.note !== undefined) {
    const note = normalizeFreeText(parsed.note, {
      maxChars: NOTE_MAX_CHARS, maxBytes: NOTE_MAX_BYTES,
    });
    if (note == null) return { dropped: 'META_EMPTY' };
    meta.note = note;
    applied.push('note');
  }
  return { meta, applied };
}

function readMetaFlag(flags, legal, playerId, state) {
  if (flags['meta-file'] == null) return null;
  const actorRow = state?.seats?.find((seat) => seat.playerId === playerId);
  return readDecisionMeta(flags['meta-file'], legal, playerId, actorRow);
}

function attachMeta(response, metaResult) {
  if (!metaResult) return;
  if (metaResult.dropped) response.meta = { dropped: metaResult.dropped };
  else response.meta = { applied: metaResult.applied };
}

function parsePolicyMeta(raw) {
  if (raw == null) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    usage('--policy-meta는 JSON 객체여야 합니다.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    usage('--policy-meta는 JSON 객체여야 합니다.');
  }
  return parsed;
}

function cmdDecisionPeek(gameDir, flags) {
  if (flags.for == null) usage('decision-peek에는 --for가 필요합니다.');
  const state = requireState(loadState(gameDir));
  const expectVersion = flags['expect-version'] != null
    ? parseIntArg(flags['expect-version'], '--expect-version')
    : null;
  if (expectVersion != null && state.stateVersion !== expectVersion) throwCoded('VERSION_MISMATCH');
  const legal = legalFor(state);
  if (legal.toAct !== flags.for) throwCoded('SNAPSHOT_INVALID', '지금 행동자가 아닙니다.');
  const snapshot = snapshotDecision(state, flags.for, null, {
    blinds: blindsForLevel(state.level, state.config.blinds0),
    legal,
  });
  succeed({
    stateVersion: state.stateVersion,
    snapshot,
    legal: structuredClone(legal),
  });
}

function cmdHintExpose(gameDir, flags) {
  if (flags.for !== 'user' || flags['expect-version'] == null || !flags['decision-id'] || !flags['hint-meta-file']) usage('hint-expose identity required');
  const file = path.resolve(flags['hint-meta-file']);
  if (!path.isAbsolute(flags['hint-meta-file'])) usage('hint meta path must be absolute');
  let meta; let fd;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throwCoded('HINT_SNAPSHOT_INVALID');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throwCoded('HINT_SNAPSHOT_INVALID');
    const bytes = Buffer.alloc(4097); const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (n > 4096) throwCoded('HINT_SNAPSHOT_INVALID');
    meta = JSON.parse(bytes.subarray(0,n).toString('utf8'));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  const envelope = mutate(gameDir, state => {
    requireState(state);
    const marker = exposeHint(state, meta, { playerId: flags.for, decisionId: flags['decision-id'],
      expectVersion: parseIntArg(flags['expect-version'],'--expect-version') });
    return { state, response: { ...stepEnvelope(gameDir,state,[]), exposureId: marker.exposureId } };
  });
  succeed(envelope);
}

function cmdResumeCheck(gameDir, lockDir = gameDir) {
  const state = requireState(loadState(gameDir));
  const lock = readLock(gameDir);
  const loop = readOwnedLock(lockDir, 'loop.lock.d');
  let archiveRepaired = false;
  // `false` alone cannot say whether the archive was already fine or the repair failed,
  // and the caller must block the next hand only in the second case.
  let archiveStatus = 'healthy';
  try {
    archiveRepaired = rebuildArchive(gameDir, state);
    if (archiveRepaired) archiveStatus = 'repaired';
  } catch {
    archiveRepaired = false;
    archiveStatus = 'repair_failed';
  }
  succeed({
    stateVersion: state.stateVersion,
    serverPidAlive: Boolean(lock && isAlive(lock.serverPid)),
    loopPidAlive: loop?.status === 'alive',
    port: lock?.port ?? null,
    sessionToken: state.sessionToken,
    phase: state.phase,
    toAct: legalFor(state).toAct,
    archiveRepaired,
    archiveStatus,
    preActionHints: 1, hintContractVersion: 1,
  });
}

function main() {
  try {
    const { flags, positional } = parseArgs(process.argv.slice(2));
    const cmd = positional[0];
    if (!cmd) usage('명령이 필요합니다.');
    const rest = positional.slice(1);
    const gameDir = path.resolve(flags['game-dir'] ?? 'game');
    switch (cmd) {
      case 'capabilities':
        succeed({ preActionHints: 1, hintContractVersion: 1 });
        break;
      case 'hint-expose':
        cmdHintExpose(gameDir, flags);
        break;
      case 'init':
        cmdInit(gameDir, flags);
        break;
      case 'new-hand':
        cmdNewHand(gameDir, flags);
        break;
      case 'legal':
        cmdLegal(gameDir);
        break;
      case 'apply':
        cmdApply(gameDir, flags, rest);
        break;
      case 'view':
        cmdView(gameDir, flags);
        break;
      case 'step':
        cmdStep(gameDir, flags, rest);
        break;
      case 'hand':
        cmdHand(gameDir, flags, rest);
        break;
      case 'stats':
        cmdStats(gameDir);
        break;
      case 'end':
        cmdEnd(gameDir, flags);
        break;
      case 'resume-check':
        cmdResumeCheck(gameDir, path.resolve(flags['lock-dir'] ?? gameDir));
        break;
      case 'decision-peek':
        cmdDecisionPeek(gameDir, flags);
        break;
      default:
        usage(`알 수 없는 명령: ${cmd}`);
    }
  } catch (error) {
    const inner = error.cause?.code;
    const code = (inner === 'LOCKED' || inner === 'NO_GAME')
      ? inner
      : (error.code || 'ERROR');
    fail(code, FAIL_MESSAGES[code] || error.message || '오류가 발생했습니다.', code === 'USAGE' ? 2 : 1);
  }
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === thisFile) {
  main();
}
