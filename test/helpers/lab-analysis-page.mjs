// The lab page with a scripted service that analyses finished tournaments (#545 PR-B), on the harness of the lab's page tests.
// `svc.an` is what that service holds: its games, its records, the run it has. Its answers are of the shapes tools/lab-service.js gives.
import assert from 'node:assert/strict';
import { leaksOf, totalsOf } from '../../training/solver/analysis-record.js';
import { PRESETS, open, service } from './lab-page-harness.mjs';

export const GAMES = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
export const SNG_50_30_20 = Object.freeze([5000, 3000, 2000]);
export const gameRow = (gameId, extra = {}) => ({ gameId, savedAt: '2026-12-20T10:00:00.000Z', mode: 'tournament', status: 'completed', seatCount: 6, completedHandCount: 40, unavailableCode: null, ...extra });
/** What the service says of a game with these rows on record (its rows without what only the service uses). */
export function recordOf(gameId, rows, { unreadableHands = 0, terms = null } = {}) {
  const decisions = rows.map(({ input: _input, value, ...row }) => { if (value === null) return { ...row, value }; const { spotKeys: _keys, ...shown } = value; return { ...row, value: shown }; });
  return { analysis: { gameId, outdated: false, meta: { savedAt: '2026-12-21T10:00:00.000Z' }, game: { seats: 6, hands: 40, unreadableHands }, decisions }, summary: { totals: totalsOf(rows), leaks: leaksOf(rows) }, terms, rules: '2' };
}
/** A record's answer, or that of all of them, as a service of before the prizes gives it (#545 PR-A, PR-B): of winner-take-all rows. */
export function beforePrizes({ terms: _terms, rules: _rules, ...answer }) {
  const { totals: { lossPool: _pool, by: _by, anteRanges: _ante, ...totals }, leaks: { pressure: _pressure, ...leaks }, ...summary } = answer.summary;
  const old = ({ prizes: _prizes, side: _side, shown: { paid: _paid, anteBb: _anteBb, ...shown }, measured, value, ...row }) => {
    if (measured !== null) { const { prize: _prize, ...rest } = measured; measured = rest; }
    if (value !== null) { const { prize: _prize, lossPool: _lossPool, ...rest } = value; value = { ...rest, prizeBasis: 'winner-take-all' }; }
    return { ...row, shown, measured, value };
  };
  return { ...answer, ...(answer.analysis ? { analysis: { ...answer.analysis, decisions: answer.analysis.decisions.map(old) } } : {}), summary: { ...summary, totals, leaks } };
}
/** What it says of all of them: a sum, and what is there of each game. */
export function allOf(rows, games, { unread = 0, unreadableHands = 0 } = {}) {
  const leaks = Object.fromEntries(Object.entries(leaksOf(rows)).map(([axis, cells]) => [axis, cells.map(({ largest: _largest, ...cell }) => cell)]));
  return { games: games.map((game) => ({ savedAt: '2026-12-21T10:00:00.000Z', state: 'ok', ...game })), summary: { totals: totalsOf(rows), leaks, unreadableHands }, unread, rules: '2' };
}

export function analysisService({ presets = PRESETS, capabilities = { labAnalysis: 2 }, answers = {} } = {}) {
  const no = (code, extra = {}) => ({ ok: false, code, ...extra });
  const gated = (answer) => (body, query, svc, base) => (svc.locked ? no(svc.locked) : answer(body, query, svc, base));
  let runs = 0;
  const svc = service({ presets, answers: {
    '/api/health': () => ({ ok: true, capabilities }),
    '/api/replays/games': (_body, query, { an }) => {
      const [offset, limit] = [Number(query.get('offset')), Number(query.get('limit'))];
      return { ok: true, schemaVersion: 1, games: an.games.slice(offset, offset + limit), nextOffset: offset + limit < an.games.length ? offset + limit : null };
    },
    '/api/lab/analysis-start': gated((body, _query, { an }) => {
      if (an.holder && an.holder.solveId !== body.replace) return no('LAB_OCCUPIED', { solve: an.holder });
      an.holder = null;
      an.begin(body.gameId);
      return { ok: true, run: an.run };
    }),
    // (A stop works while a measurement run is open; what came of it is not said then.)
    '/api/lab/analysis-stop': (body, _query, s) => {
      const { an } = s;
      if (an.run?.id === body.solveId && an.run.state === 'running') an.end('stopped', 'USER');
      return s.locked ? no(s.locked) : an.run?.id === body.solveId ? { ok: true, run: an.run } : no('LAB_NOT_FOUND');
    },
    '/api/lab/analysis-run': gated((_body, query, { an }) => (an.run?.id === query.get('id') ? { ok: true, run: an.run } : no('LAB_NOT_FOUND'))),
    '/api/lab/analysis': gated((_body, query, { an }) => ({ ok: true, ...(an.records[query.get('game')] ?? { analysis: null, summary: null, terms: null, rules: '2' }), run: an.run?.gameId === query.get('game') ? an.run : null })),
    '/api/lab/analyses': gated((_body, _query, { an }) => ({ ok: true, ...an.all })),
    ...answers,
  } });
  svc.an = { games: GAMES.map((gameId) => gameRow(gameId)), records: {}, all: { games: [], summary: null, unread: 0 }, run: null, holder: null,
    begin: (gameId) => { runs += 1; svc.an.run = { id: `flop-run-${runs}`, gameId, state: 'running', code: null, done: 0, total: 10, current: null }; svc.an.holder = { solveId: svc.an.run.id, kind: 'analysis' }; return svc.an.run; },
    at: (done, extra = {}) => { svc.an.run = { ...svc.an.run, done, ...extra }; },
    end: (state, code = null, extra = {}) => { svc.an.run = { ...svc.an.run, state, code, current: null, ...extra }; svc.an.holder = null; } };
  // Every request of the analysis itself, as "route" or "route?query".
  svc.asked = () => svc.requests.filter(({ route }) => route.startsWith('/api/lab/analys')).map(({ route, search }) => route.slice('/api/lab/'.length) + (search ? `?${search}` : ''));
  svc.values = () => svc.asked().filter((route) => /^(analysis\?|analyses)/.test(route)).length;
  return svc;
}
/** The page on its tab: the games are listed, and nothing else was asked for. */
export async function analysisTab(t, options = {}) {
  const page = await open(t, { svc: options.svc ?? analysisService(options), search: options.search ?? '' });
  const an = () => page.controller.state.an;
  Object.assign(page, { an, runLine: () => page.$('an-line').textContent, start: async () => { page.$('an-start').click(); await page.settled(); }, read: async () => { page.$('an-read').click(); await page.settled(); } });
  if (options.tab !== false) { page.$('tab-analysis').click(); await page.settled(); }
  return page;
}
/** A run of the first game that goes on, at 3 of 10. */
export async function running(t, options = {}) {
  const page = await analysisTab(t, options);
  await page.start();
  page.svc.an.at(3);
  await page.poll();
  assert.match(page.runLine(), /분석 중 · 결정 3\/10개/);
  return page;
}
