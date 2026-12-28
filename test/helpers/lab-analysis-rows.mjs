// Rows of an analysis for the tests of what is made of them (training/solver/analysis-record.js): each is a row the module
// itself accepts (rowOk), made from a few fields.
import { rowOf } from '../../training/solver/analysis-record.js';

const SHA = (n) => n.toString(16).padStart(64, '0');
let next = 0;
/** What a hand was played for (analysis-prizes.js prizesOf): the first place alone, and three places before and after the bubble. */
export const WTA = Object.freeze({ basis: 'winner-take-all', contested: 10000, rest: [10000] });
export const ICM = Object.freeze({ basis: 'icm', contested: 10000, rest: [5000, 3000, 2000] });
export const PAID = Object.freeze({ basis: 'icm', contested: 4000, rest: [3000, 1000] });
export const LINEAR = Object.freeze({ basis: 'linear', contested: 2000, rest: [2000] });
export const FLAT = Object.freeze({ basis: 'flat', contested: 0, rest: [] });
/** How well a solve that came to its end was solved, of either kind (in chips alone), and of the prizes' own beside it. */
export const POSTFLOP = Object.freeze({ tree: 'standard', exploitability: 0.0029, iterations: 120, stopped: 'goal', prize: null });
export const PRIZED = Object.freeze({ postflop: { tree: 'standard', exploitability: 0.0021, iterations: 180, stopped: 'goal' }, pushfold: { maxGainBb: 0.006, iterations: 40 } });
export const PUSHFOLD = Object.freeze({ model: { kind: 'exact-pair', maxIn: 2, tables: { pair: SHA(7) } }, maxGainBb: 0.004, iterations: 25, prize: null,
  stacks: { played: [1000, 2000], bb: 100, solved: [1000, 2000], rounded: false, tied: false } });

/** A planned row; `shown` takes what is left. (`at` is a place of its own when none is given.) */
export function plannedRow({ hand = 1, at = (next += 1), street = 'turn', status = 'pending', reason = null, cause = null, kind = 'postflop', input = SHA(next), prizes = WTA, ...shown } = {}) {
  const none = status === 'excluded';
  const named = none ? null : input;
  return rowOf(hand, at, `d-${at}`, { street, status, reason, cause, kind: none ? null : kind, input: named, prizes: named === null ? null : prizes,
    shown: { position: 'BTN', seats: 6, potBb: 9.1, toCallBb: 0, depthBb: 20, hole: ['As', 'Kd'], board: [], action: 'check', toBb: null, potType: 'srp', projected: [], paid: 1, anteBb: null, ...shown } });
}
// (On a table of 100 BB in all, unless `pool` says what part of the prizes was lost.)
const valueOf = (prizes, { loss, prize, pool = Math.round(prize * 1e8), chosen, best, compared, second }) => ({ lossBb: { chip: loss, prize }, lossPool: pool, chosen: { kind: chosen, to: null }, best: { kind: best, to: null }, compared,
  prize: prizes.basis === 'icm' ? { best: { kind: second.best ?? best, to: null }, compared: second.compared ?? 2, frequency: 0.4 } : null });
const measuredOf = (kind, prizes) => ({ ...{ postflop: POSTFLOP, pushfold: PUSHFOLD }[kind], prize: prizes.basis === 'icm' ? PRIZED[kind] : null });
/** A solved row of a postflop decision; `second` says of the prizes' solve what is not the chips' ({ best, compared }). */
export function solvedRow({ loss = 0, prize = loss, pool, chosen = 'check', best = chosen, compared = 2, second = {}, outside = false, spotKeys = ['k'], ...rest } = {}) {
  const row = plannedRow(rest);
  return { ...row, status: 'solved', measured: measuredOf('postflop', row.prizes), value: { ...valueOf(row.prizes, { loss, prize, pool, chosen, best, compared, second }), actions: 3,
    frequency: 0.25, evBb: { chosen: 1, best: 1 + loss }, outside, spotKeys } };
}
/** A solved row of a push/fold decision. */
export function pushedRow({ loss = 0, prize = loss, pool, chosen = 'fold', best = chosen, compared = 2, second = {}, ...rest } = {}) {
  const row = plannedRow({ street: 'preflop', kind: 'pushfold', potType: null, ...rest });
  return { ...row, status: 'solved', measured: measuredOf('pushfold', row.prizes), value: { ...valueOf(row.prizes, { loss, prize, pool, chosen, best, compared, second }), actions: 2,
    frequency: 0.5, marginBb: loss, outside: false } };
}
/** A planned row whose solve in chips gave no value; `measured`: how well it was solved, of one that was solved too roughly. */
export const notSolved = (row, cause, measured = null) => ({ ...row, status: 'not-solved', cause, side: cause === 'too-large' ? null : 'chip', measured });
/** A decision left without a value by one of its solves: the chips' ('chip') or, of an `icm` row, the prizes' ('prize'). */
export function unsolvedRow(cause, { side = 'chip', ...rest } = {}) {
  const row = plannedRow({ ...(side === 'prize' ? { prizes: PAID } : {}), ...rest });
  const measured = measuredOf(row.kind, row.prizes);
  const over = cause === 'accuracy' || cause.includes('-not-');
  const fields = cause.includes('-not-') ? { status: 'excluded', reason: 'rarely-played', detail: cause } : { status: 'not-solved', cause };
  return { ...row, ...fields, side, measured: side === 'prize' ? { ...measured, prize: over ? measured.prize : null } : over ? { ...measured, prize: null } : null };
}
