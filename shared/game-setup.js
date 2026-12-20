// Browser-safe settings. CLI and lobby profiles deliberately differ for tournament.
import { playerBudget } from './player-budget.js';
import { PACE_PRESETS, validResultHoldSec } from './pace.js';
import { normalizePayouts, snapshotShares } from './payouts.js';
export const SETUP_KEYS = Object.freeze([
  "mode",
  "pace",
  "resultHoldSec",
  "aiCount",
  "opponentRuntime",
  "stack",
  "stackBb",
  "hands",
  "levelEvery",
  "levelMinutes",
  "blinds",
  "mirrorSelf",
  "exploitSelf",
  "hints",
  "dealBias",
  "showdownPolicy",
  "replayReveal",
  "playerSoftMs",
  "playerHardMs",
  "totalSeats",
  "actionTimeoutSec",
  // Issue 430: the room's choice of what spectators are shown. Written only as 'public';
  // 'all' is the absent key, so an older .app-setup.json gains none.
  "spectatorCards",
  "hostName",
  "participants",
  // Issue 406, tournament only and never filled in: absent means no ante and
  // winner-take-all, so an older .app-setup.json gains no key.
  "ante",
  "anteBbPercent",
  "payouts",
]);
export function setupError(field) {
  return Object.assign(new Error(`게임 설정을 확인하세요: ${field}`), {
    code: "INVALID_SETUP",
    field,
  });
}
export function cliModeDefaults(args) {
  const next = { ...args };
  const fresh = next.storeDir !== undefined && !next.resume;
  // A tournament-only option without a mode keeps the tournament, as --stack does.
  if (
    fresh &&
    next.mode === undefined &&
    next.stack === undefined &&
    next.levelEvery === undefined &&
    next.levelMinutes === undefined &&
    (next.ante === undefined || next.ante === "off") &&
    next.anteBbPercent === undefined &&
    next.payouts === undefined
  )
    next.mode = "cash-training";
  if (!next.resume && next.mode === "cash-training" && next.ai === undefined)
    next.ai = 5;
  if (fresh && next.mode === "cash-training") {
    if (next.stack === undefined && next.stackBb === undefined)
      next.stackBb = 100;
    next.hands ??= 20;
    next.opponentRuntime ??= "policy";
  }
  if (fresh) {
    next.showdownPolicy ??= "open";
    next.replayReveal ??= "all";
    next.hints ??= "off";
    next.dealBias ??= "off";
  }
  return next;
}
// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function normalizeSetup(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw setupError("setup");
  for (const key of Object.keys(input))
    if (!SETUP_KEYS.includes(key)) throw setupError(key);
  if (input.pace !== undefined && !Object.hasOwn(PACE_PRESETS, input.pace)) throw setupError('pace');
  if (input.resultHoldSec !== undefined && !validResultHoldSec(input.resultHoldSec)) throw setupError('resultHoldSec');
  const value = {
    mode: "cash-training",
    aiCount: 5,
    opponentRuntime: "policy",
    hints: "off",
    dealBias: "off",
    showdownPolicy: "open",
    replayReveal: "all",
    mirrorSelf: false,
    exploitSelf: false,
    ...input,
  };
  // Issue 406: the setup holds its own copy of a payout list, read by index (not through its
  // iterator), so what is checked is the caller's list and a caller that keeps the array it
  // passed cannot change a setup after it was checked.
  if (Array.isArray(value.payouts)) {
    try { value.payouts = snapshotShares(value.payouts); } catch { throw setupError("payouts"); }
  }
  let budget;
  try { budget = playerBudget({
    ...(value.playerSoftMs !== undefined ? { softMs: value.playerSoftMs } : {}),
    ...(value.playerHardMs !== undefined ? { hardMs: value.playerHardMs } : {}),
  }); } catch { throw setupError('playerSoftMs/playerHardMs'); }
  value.playerSoftMs = budget.softMs;
  value.playerHardMs = budget.hardMs;
  for (const [key, allowed] of Object.entries({
    mode: ["cash-training", "tournament"],
    opponentRuntime: ["policy", "llm", "jev"],
    hints: ["on", "off"],
    dealBias: ["off", "light", "strong"],
    showdownPolicy: ["open", "standard"],
    replayReveal: ["all", "showdown"],
  })) {
    if (!allowed.includes(value[key])) throw setupError(key);
  }
  if (value.spectatorCards !== undefined) {
    if (value.spectatorCards !== "all" && value.spectatorCards !== "public") throw setupError("spectatorCards");
    if (value.spectatorCards === "all") delete value.spectatorCards;
  }
  for (const key of ["mirrorSelf", "exploitSelf"])
    if (typeof value[key] !== "boolean") throw setupError(key);
  for (const key of ["aiCount", "stack", "stackBb", "hands", "levelEvery", "levelMinutes"])
    if (
      value[key] !== undefined &&
      (!Number.isSafeInteger(value[key]) || value[key] < (key === "aiCount" && Array.isArray(value.participants) && value.participants.length >= 1 ? 0 : 1))
    )
      throw setupError(key);
  if (value.aiCount > 8) throw setupError("aiCount");
  if (value.stack !== undefined && value.stackBb !== undefined)
    throw setupError("stackBb");
  if (value.mode === "cash-training") {
    if (value.levelEvery !== undefined) throw setupError("levelEvery");
    if (value.levelMinutes !== undefined) throw setupError("levelMinutes");
    if (value.stack === undefined) value.stackBb ??= 100;
    value.hands ??= 20;
  } else {
    if (value.stackBb !== undefined) throw setupError("stackBb");
    if (value.hands !== undefined) throw setupError("hands");
    value.stack ??= 5000;
    // Lobby tournaments level up by time unless a hand period is chosen; the
    // CLI keeps its own default of eight hands (cliModeDefaults adds none).
    if (value.levelEvery !== undefined && value.levelMinutes !== undefined) throw setupError("levelMinutes");
    if (value.levelEvery === undefined) value.levelMinutes ??= 2;
    if (value.levelMinutes !== undefined && value.levelMinutes > 60) throw setupError("levelMinutes");
  }
  value.blinds ??= "25/50";
  if (typeof value.blinds !== "string" || !/^\d+\/\d+$/.test(value.blinds))
    throw setupError("blinds");
  const [sb, bb] = value.blinds.split("/").map(Number);
  if (![sb, bb].every((n) => Number.isSafeInteger(n) && n > 0) || sb > bb)
    throw setupError("blinds");
  // Issue 428: the chip total is judged over the seats the setup ends up with (below), not
  // over the AI count it had before the room's seats were known (five when it said none).
  // What this version read is still read: a setup is refused only when it is unsafe over
  // both, so reading a saved setup never refuses one it read (a new game's strict check is
  // the game loop's assertNewGameRules, over the seats it really starts with).
  const chipsEach = value.stack ?? value.stackBb * bb;
  const readBefore = Number.isSafeInteger(chipsEach * (value.aiCount + 1));
  const selfCount = Number(value.mirrorSelf) + Number(value.exploitSelf);
  if (
    selfCount &&
    (value.opponentRuntime !== "policy" || selfCount > value.aiCount)
  )
    throw setupError("mirrorSelf");
  if (value.participants !== undefined) {
    if (!Array.isArray(value.participants)) throw setupError("participants");
    const k = value.participants.length;
    if (value.totalSeats === undefined) throw setupError("totalSeats");
    if (!Number.isInteger(value.totalSeats) || value.totalSeats < 2 || value.totalSeats > 9) {
      throw setupError("totalSeats");
    }
    const aiCount = value.totalSeats - 1 - k;
    if (Object.hasOwn(input, "aiCount") && value.aiCount !== aiCount) throw setupError("aiCount");
    if (aiCount < 0 || aiCount > 8) throw setupError("aiCount");
    value.aiCount = aiCount;
    if (k >= 1) {
      if (value.hints !== "off") throw setupError("hints");
      if (value.dealBias !== "off") throw setupError("dealBias");
      if (aiCount === 0 && (value.mirrorSelf || value.exploitSelf)) throw setupError("mirrorSelf");
      if (value.actionTimeoutSec === 0) throw setupError("actionTimeoutSec");
      value.actionTimeoutSec ??= 60;
      if (!Number.isInteger(value.actionTimeoutSec) || value.actionTimeoutSec < 10 || value.actionTimeoutSec > 600) {
        throw setupError("actionTimeoutSec");
      }
    } else {
      if (value.actionTimeoutSec !== undefined && value.actionTimeoutSec !== 0) {
        throw setupError("actionTimeoutSec");
      }
      value.actionTimeoutSec = 0;
      delete value.participants;
    }
  } else if (value.actionTimeoutSec !== undefined && value.actionTimeoutSec !== 0
    && (value.participants === undefined || value.participants.length === 0)) {
    throw setupError("actionTimeoutSec");
  }
  if (value.totalSeats !== undefined && value.participants === undefined) {
    if (!Number.isInteger(value.totalSeats) || value.totalSeats < 2 || value.totalSeats > 9) {
      throw setupError("totalSeats");
    }
    value.aiCount = value.totalSeats - 1;
  }
  // The chip total over the resolved roster (participants sit too) is checked strictly where
  // a new game starts (the game loop's assertNewGameRules, the engine), not here: a saved
  // setup is read back through this function on resume and must read as it did.
  if (!readBefore && !Number.isSafeInteger(chipsEach * (1 + value.aiCount + (Array.isArray(value.participants) ? value.participants.length : 0)))) {
    throw setupError("stack");
  }
  tournamentRules(value);
  return value;
}

// Issue 406: the ante and payout structure, checked once the seat count is final.
// The engine checks them again when it creates the game.
function tournamentRules(value) {
  if (value.ante !== undefined && value.ante !== "off" && value.ante !== "bb") throw setupError("ante");
  // An ante game's small blind is at most half its big blind (the engine says why).
  if (value.ante === "bb") {
    const [sb, bb] = value.blinds.split("/").map(Number);
    if (sb * 2 > bb) throw setupError("blinds");
  }
  if (value.anteBbPercent !== undefined) {
    if (value.ante !== "bb" || !Number.isInteger(value.anteBbPercent)
      || value.anteBbPercent < 10 || value.anteBbPercent > 100) throw setupError("anteBbPercent");
  }
  if (value.payouts !== undefined && typeof value.payouts !== "string" && !Array.isArray(value.payouts)) {
    throw setupError("payouts");
  }
  if (value.mode === "cash-training") {
    if (value.ante === "bb") throw setupError("ante");
    if (value.payouts !== undefined) throw setupError("payouts");
    return;
  }
  if (value.payouts !== undefined) {
    const seats = value.aiCount + 1 + (Array.isArray(value.participants) ? value.participants.length : 0);
    try { normalizePayouts(value.payouts, { seats }); } catch { throw setupError("payouts"); }
  }
}
export function setupToArgs(setup, storeDir) {
  const normalized = normalizeSetup(setup);
  const { aiCount, participants, ...rest } = normalized;
  const args = { ...rest, ai: aiCount, storeDir };
  if (Array.isArray(participants) && participants.length >= 1) {
    args.participants = participants;
  }
  return args;
}
