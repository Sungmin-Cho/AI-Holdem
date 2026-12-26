// Rows of an analysis for the tests of what is made of them (training/solver/analysis-record.js): each is a row the module
// itself accepts (rowOk), made from a few fields.
import { rowOf } from '../../training/solver/analysis-record.js';

const SHA = (n) => n.toString(16).padStart(64, '0');
let next = 0;
/** How well a solve that came to its end was solved, of either kind. */
export const POSTFLOP = Object.freeze({ tree: 'standard', exploitability: 0.0029, iterations: 120, stopped: 'goal' });
export const PUSHFOLD = Object.freeze({ model: { kind: 'exact-pair', maxIn: 2, tables: { pair: SHA(7) } }, maxGainBb: 0.004, iterations: 25,
  stacks: { played: [1000, 2000], bb: 100, solved: [1000, 2000], rounded: false, tied: false } });

/** A planned row; `shown` takes what is left. (`at` is a place of its own when none is given.) */
export function plannedRow({ hand = 1, at = (next += 1), street = 'turn', status = 'pending', reason = null, cause = null, kind = 'postflop', input = SHA(next), ...shown } = {}) {
  const none = status === 'excluded';
  return rowOf(hand, at, `d-${at}`, { street, status, reason, cause, kind: none ? null : kind, input: none ? null : input,
    shown: { position: 'BTN', seats: 6, potBb: 9.1, toCallBb: 0, depthBb: 20, hole: ['As', 'Kd'], board: [], action: 'check', toBb: null, potType: 'srp', projected: [], ...shown } });
}
/** A solved row of a postflop decision. */
export function solvedRow({ loss = 0, prize = loss, chosen = 'check', best = chosen, compared = 2, outside = false, spotKeys = ['k'], ...rest } = {}) {
  const row = plannedRow(rest);
  return { ...row, status: 'solved', measured: POSTFLOP, value: { lossBb: { chip: loss, prize }, prizeBasis: 'winner-take-all', chosen: { kind: chosen, to: null }, best: { kind: best, to: null }, compared, actions: 3,
    frequency: 0.25, evBb: { chosen: 1, best: 1 + loss }, outside, spotKeys } };
}
/** A solved row of a push/fold decision. */
export function pushedRow({ loss = 0, chosen = 'fold', best = chosen, compared = 2, ...rest } = {}) {
  const row = plannedRow({ street: 'preflop', kind: 'pushfold', potType: null, ...rest });
  return { ...row, status: 'solved', measured: PUSHFOLD, value: { lossBb: { chip: loss, prize: loss }, prizeBasis: 'winner-take-all', chosen: { kind: chosen, to: null }, best: { kind: best, to: null }, compared, actions: 2,
    frequency: 0.5, marginBb: loss, outside: false } };
}
