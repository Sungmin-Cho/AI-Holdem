// What the page tests of a spot of three players rest on (issue 521): the lab service itself behind HTTP, on stand-in workers, for a
// page to talk to (`served`, `proxied`), and a scripted service that says what that one said of the same spots (`recorded`,
// `scripted`), for the tests that need to choose when an answer comes and which state the solve is in.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService } from '../../tools/lab-service.js';
import { startDrillServer } from '../../tools/drill-server.js';
import { labChart } from '../../tools/drill-cli.js';
import { THREEWAY_TREES } from '../../training/solver/threeway-tree.js';
import { createOwnedTempDir } from './owned-fixtures.mjs';
import { flopWorkers } from './lab-flop-worker.mjs';
import { PRESETS, TOKEN, deferred, service } from './lab-page-harness.mjs';

export const GIB = 1024 ** 3;
export const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
export const RIVER = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'river', flopLine: 'xx', turnLine: 'xx', board: BOARD, tree: 'small', depth: 20 };
export const TURN = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'turn', flopLine: 'xx', board: BOARD.slice(0, 4), tree: 'small', depth: 5 };
export const FLOP = { players: 3, seated: 6, opener: 'CO', caller: 'BTN', street: 'flop', board: BOARD.slice(0, 3), tree: 'small', depth: 5 };
export const HEADSUP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: BOARD, tree: 'light' };
// (Of the three the big blind acts first, then the cutoff and the button. The cutoff has the least of them.)
export const ICM = { ...RIVER, ante: 'bb', icm: { stacks: [30, 25, 20, 22, 8, 20.5], payouts: [5000, 3000, 2000] } };
/** A few hands for each of the three. */
export const FEW = [{ AA: 1, QJs: 0.3 }, { JTs: 0.2, KQs: 1 }, { 88: 1, A9s: 0.6 }];
/** On BOARD (Ks and 9d) the other two hold Kh9h and Kc9c between them: of the big blind's KJs only KdJd can be dealt with both. */
export const MET = [{ AA: 1, KJs: 1 }, { K9s: 1 }, { K9s: 1 }];
export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Waits until a request that is held (`svc.hold`) has come. One that never does is a failure, not a wait without end. */
export async function came(held) {
  let timer;
  const never = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('the request never came')), 20_000); });
  try { await Promise.race([held.reached, never]); } finally { clearTimeout(timer); }
}
// The most a test has a page ask of a service, looks at a running solve aside: one that asks without end is told no more, and fails.
const MOST_ASKED = 1500;
const bounded = () => {
  let asked = 0;
  return (pathname, init) => {
    if (init.method === 'GET' && pathname.startsWith('/api/lab/solve?')) return;
    asked += 1;
    if (asked > MOST_ASKED) throw new Error('the page asks without end');
  };
};
export { labChart, THREEWAY_TREES };

const stores = createOwnedTempDir('lab-threeway-page');

/** A lab on a store of its own behind the study server. `close` ends both; `options` are createLabService's, `workers` flopWorkers'. */
export async function serve({ workers = {}, gains = null, ...options } = {}) {
  const store = fs.mkdtempSync(path.join(stores, 'store-'));
  const wrap = (made) => { if (gains) made.kernel.gains = async () => ({ gains: gains(made.kernel.iteration), values: [0, 0, 0] }); return made; };
  const solver = flopWorkers({ wrap, ...workers });
  const lab = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, playing: () => false, maxThreads: 8, memory: () => 4 * GIB, ...options });
  const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: lab });
  const origin = `http://127.0.0.1:${handle.port}`;
  // (Each request on a connection of its own: one kept open may be ended by the server as the next request is written to it.)
  const json = async (method, route, body) => {
    const response = await fetch(`${origin}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...await response.json() };
  };
  const over = async (solveId) => {
    for (let k = 0; k < 6000; k += 1) {
      const { solve } = await json('GET', `solve?id=${solveId}`);
      if (!['starting', 'running'].includes(solve.state)) return solve;
      await sleep(5);
    }
    throw new Error('the solve does not end');
  };
  const close = async () => { await handle.close(); await lab.dispose().catch(() => {}); };
  const training = (name) => path.join(store, '.training', name);
  const read = (name) => (fs.existsSync(training(name)) ? JSON.parse(fs.readFileSync(training(name), 'utf8')) : null);
  const write = (name, value) => { fs.mkdirSync(path.dirname(training(name)), { recursive: true }); fs.writeFileSync(training(name), JSON.stringify(value)); };
  return { store, origin, lab, made: solver.made, json, over, close, read, write };
}
export async function served(t, options) {
  const real = await serve(options);
  t.after(real.close);
  return real;
}

/**
 * What the page's harness (lab-page-harness.mjs `open`) takes for a service, with the real one behind it: every request it was sent,
 * holds and refusals as the scripted one has them, each request with the answer it got (`answer`). `presets`: what becomes of
 * the presets it gives (an older service's). `iterations`: how far a solve goes that does not say.
 */
export function proxied(real, { presets = (given) => given, iterations = null } = {}) {
  const svc = { requests: [], refusals: {}, holds: [] };
  const count = bounded();
  svc.fetcher = async (pathname, init) => {
    count(pathname, init);
    const mark = pathname.indexOf('?');
    const [route, search] = mark < 0 ? [pathname, ''] : [pathname.slice(0, mark), pathname.slice(mark + 1)];
    const body = init.body ? JSON.parse(init.body) : undefined;
    const request = { route, body, method: init.method, search };
    svc.requests.push(request);
    const at = svc.holds.findIndex((hold) => hold.match(route, body));
    const hold = at < 0 ? null : svc.holds.splice(at, 1)[0];
    hold?.reached.resolve();
    if (hold && !hold.answered) await hold.go.promise;
    const refusal = svc.refusals[route];
    if (refusal) delete svc.refusals[route];
    let [status, answer] = [409, refusal];
    if (!refusal) {
      const sent = iterations !== null && route === '/api/lab/solve' && body && body.iterations === undefined ? JSON.stringify({ ...body, iterations }) : init.body;
      const response = await fetch(`${real.origin}${pathname}`, { method: init.method, headers: { ...init.headers, connection: 'close' }, body: sent });
      [status, answer] = [response.status, await response.json()];
      if (route === '/api/lab/presets') answer = presets(answer);
    }
    if (hold?.answered) await hold.go.promise;
    request.answer = answer;
    return { ok: status === 200, status, json: async () => structuredClone(answer) };
  };
  svc.hold = (match, { answered = true } = {}) => { const entry = { match: typeof match === 'string' ? (route) => route === match : match, answered, go: deferred(), reached: deferred() }; svc.holds.push(entry); return { go: entry.go.resolve, reached: entry.reached.promise }; };
  svc.sent = (route, method = null) => svc.requests.filter((request) => request.route === route && (method === null || request.method === method));
  return svc;
}
/** Goes on looking at the solve of a page on the real service until it stands, and what the tab shows of it is there. */
export async function solvedOn(page) {
  for (let k = 0; k < 6000; k += 1) {
    await page.settled();
    if (!['starting', 'running'].includes(page.controller.state.solve?.state)) return;
    await sleep(5);
    if (page.live().length > 0) await page.poll();
  }
  assert.fail('the solve does not end');
}

// What a request for a spot is, as a key: the scripted service gives what was recorded for the same street and prizes.
const nameOf = (body) => (body.icm ? 'icm' : body.street);
const RECORDED = { river: { input: RIVER }, icm: { input: ICM }, turn: { input: TURN, ranges: MET }, flop: { input: FLOP, ranges: FEW, iterations: 1 } };
let recording = null;
/**
 * What the real service said: { presets, spots }, of each of a river, a tournament river, a turn and a flop
 * { made (the spot as it was made), solved (the one that was solved: with a few hands only, where there are more streets), edited,
 *   ranges, start, done, nodes (by path, `path|class` with that class's combos: every node under the first card of each deal) }.
 */
export const recorded = () => (recording ??= record());
async function record() {
  const real = await serve();
  try {
    const presets = await real.json('GET', 'presets');
    const spots = {};
    let last = null;
    for (const [name, { input, ranges = null, iterations = 20 }] of Object.entries(RECORDED)) {
      const made = await real.json('POST', 'spot', input);
      assert.equal(made.ok, true, JSON.stringify(made));
      const held = await real.json('POST', 'spot-ranges', { spotId: made.spotId });
      const edited = await real.json('POST', 'spot-edit', { spotId: made.spotId, ranges: ranges ?? [FEW[0], ...made.spec.ranges.slice(1)] });
      const solved = ranges ? edited : made;
      // (One after another in the one place for a solve: each start names the one it takes the place of.)
      const started = await real.json('POST', 'solve', { spotId: solved.spotId, iterations, ...(last ? { replace: last } : {}) });
      assert.equal(started.ok, true, JSON.stringify(started));
      const { solve: start } = started;
      last = start.solveId;
      const done = await real.over(start.solveId);
      assert.deepEqual([done.state, done.spotId, done.iteration], ['done', solved.spotId, iterations], JSON.stringify(done));
      const nodes = new Map();
      const walk = async (at) => {
        const { status: _s, ...answer } = await real.json('POST', 'node', { solveId: done.solveId, revision: done.revision, path: at });
        assert.equal(answer.ok, true, JSON.stringify(answer));
        nodes.set(JSON.stringify(at), answer);
        if (answer.node.kind === 'chance') { await walk([...at, answer.node.cards[0]]); return; }
        if (answer.node.kind !== 'decision') return;
        // (The combos of its first class, and of the first with a king.)
        const held = answer.node.classes.map((row) => row.cls);
        for (const cls of new Set([held[0], held.find((name) => name.includes('K'))].filter(Boolean))) {
          nodes.set(`${JSON.stringify(at)}|${cls}`, (({ status: _t, ...detailed }) => detailed)(await real.json('POST', 'node', { solveId: done.solveId, revision: done.revision, path: at, detail: cls })));
        }
        if (name === 'flop' && at.length >= 3) return;
        for (let a = 0; a < answer.node.actions.length; a += 1) await walk([...at, a]);
      };
      await walk([]);
      const { status: _s, ...spot } = made;
      spots[name] = { made: spot, edited: (({ status: _t, ...rest }) => rest)(edited), ranges: (({ status: _t, ...rest }) => rest)(held), start, done, nodes };
    }
    return { presets: (({ status: _s, ...rest }) => rest)(presets), spots };
  } finally { await real.close(); }
}

/**
 * The scripted service of lab-page-harness.mjs, that knows spots of three as well: what it says of one is what was recorded.
 * `presets`: what becomes of the presets. `svc.stand(iteration, state, more)` sets how far the solve is: `more` takes the place
 * of what was measured. With `svc.stamp` each node says a pot of its own (1000 times the revision, and which answer it is).
 */
export async function scripted({ presets = (given) => given, answers: own = {} } = {}) {
  const { presets: said, spots } = await recorded();
  const no = (code, more = {}) => ({ ok: false, code, ...more });
  let made = 0;
  let solves = 0;
  const kept = new Map(); // spotId → the recorded spot
  const id = (n) => `threeway-${n.toString(16).padStart(24, '0')}`;
  const isThree = (spotId) => kept.has(spotId);
  const ofSolve = (svc) => svc.solve && isThree(svc.solve.spotId);
  const known = (svc) => {
    if (!svc.failed) return svc.solve;
    const { gains: _g, gainShares: _h, maxGainShare: _m, measuredAt: _a, converged: _c, limitMs: _l, ...rest } = svc.solve;
    return { ...rest, state: 'failed', running: false, stopped: 'failed' };
  };
  const place = (svc, spot, answer) => {
    made += 1;
    const spotId = id(made);
    kept.set(spotId, spot);
    svc.spot = { spotId, street: answer.spec.street };
    svc.streets[spotId] = answer.spec.street;
    return { ...answer, spotId, estimate: svc.threeEstimate ?? answer.estimate };
  };
  // (That service had no play record behind it; this one's played hands are the harness's.)
  const svc = service({ presets: presets({ ...PRESETS, ...said, replay: true }), answers: {
    '/api/lab/spot': (body, query, s, base) => {
      if (body.players !== 3) return base(body, query);
      if (s.locked) return no(s.locked);
      const spot = spots[nameOf(body)];
      return place(s, spot, spot.made);
    },
    '/api/lab/spot-ranges': (body, query, s, base) => (!isThree(body.spotId) ? base(body, query) : s.locked ? no(s.locked) : { ...kept.get(body.spotId).ranges, spotId: body.spotId }),
    '/api/lab/spot-edit': (body, query, s, base) => (!isThree(body.spotId) ? base(body, query) : s.locked ? no(s.locked) : place(s, kept.get(body.spotId), kept.get(body.spotId).edited)),
    '/api/lab/estimate': (body, query, s, base) => (!isThree(body.spotId) ? base(body, query) : s.locked ? no(s.locked) : { ok: true, estimate: s.threeEstimate ?? kept.get(body.spotId).made.estimate }),
    '/api/lab/solve': (body, query, s, base) => {
      if (body === undefined) {
        if (!ofSolve(s) || s.solve.solveId !== query.get('id')) return base(body, query);
        return s.locked ? no(s.locked) : { ok: true, solve: known(s) };
      }
      if (!isThree(body.spotId)) return base(body, query);
      if (s.locked) return no(s.locked);
      if (body.solveId !== undefined && !(s.solve?.solveId === body.solveId && s.solve.spotId === body.spotId && !s.failed)) return no('LAB_NOT_FOUND');
      if (body.solveId !== undefined) { s.stand(s.solve.iteration ?? 0, 'running', { target: body.iterations ?? 300 }); return { ok: true, solve: s.solve }; }
      solves += 1;
      s.failed = false;
      s.solve = { solveId: id(0xabc000 + solves), spotId: body.spotId, players: 3, street: s.streets[body.spotId], state: 'starting', target: body.iterations ?? 300 };
      return { ok: true, solve: s.solve };
    },
    '/api/lab/stop': (body, query, s, base) => {
      if (!ofSolve(s)) return base(body, query);
      if (s.solve.state === 'running') s.stand(s.solve.iteration, 'done', { stopped: 'stopped' });
      return s.locked ? no(s.locked) : s.failed ? no('LAB_FAILED') : { ok: true, solve: s.solve };
    },
    '/api/lab/node': (body, query, s, base) => {
      if (!ofSolve(s)) {
        // (The service has the lab's views: what they ask of a node of two is there, with nothing in it.)
        const said = base(body, query);
        const more = (values) => ({ classes: [], ...values, ...(body.detail ? { detail: [] } : {}) });
        return { ...said, ...(said.ok && body.extra ? { extra: more({ categories: { made: [], draws: [] } }) } : {}), ...(said.ok && body.equity ? { equity: more({}) } : {}) };
      }
      if (s.locked) return no(s.locked);
      if (s.failed) return no('LAB_FAILED');
      if (body.solveId !== s.solve.solveId) return no('LAB_NOT_FOUND');
      if (body.revision !== s.solve.revision) return no('LAB_STALE');
      s.nodes += 1;
      const { nodes } = kept.get(s.solve.spotId);
      const answer = structuredClone(nodes.get(`${JSON.stringify(body.path)}${body.detail === undefined ? '' : `|${body.detail}`}`) ?? nodes.get(JSON.stringify(body.path)));
      assert.ok(answer, `a node was recorded at ${JSON.stringify(body.path)}`);
      if (s.stamp && answer.node.kind === 'decision') answer.node.pot = 1000 * s.solve.revision + s.nodes;
      return { ...answer, ...(answer.solve ? { solve: s.solve } : {}) };
    },
    ...own } });
  const count = bounded();
  const { fetcher } = svc;
  svc.fetcher = async (pathname, init) => { count(pathname, init); return fetcher(pathname, init); };
  const headsUp = svc.at;
  // How far the solve is, in the fields a status of three has (tools/lab-service.js threewayStatus); of two, as the harness says it.
  // (Told to go on, it is given the whole of its time once more: what it may take counts what it had taken as it stood.)
  // As the solver has it (tools/lab-solver-job.js advance, run, measure): the gains are measured every twentieth iteration, at the target
  // and as it ends, once at an iteration; until then the measurement before stands, also after it was told to go on. A look on the way
  // (not the one as it ends) that finds the goal reached ends it there. What was recorded is within the goal for some spots: unless a
  // solve is said to have reached it, it stands at gains past it (`far`). `more` that no solve can say is refused.
  const GOAL = 0.003;
  const SAID = new Set(['target', 'elapsedMs', 'gains', 'gainShares', 'maxGainShare', 'measuredAt', 'converged']);
  const NONE = { gains: null, gainShares: null, maxGainShare: null };
  const gainsOf = ({ gains, gainShares, maxGainShare }) => ({ gains, gainShares, maxGainShare });
  const far = ({ gains, gainShares, maxGainShare }) => {
    const times = maxGainShare > GOAL ? 1 : 2 * GOAL / maxGainShare;
    const shares = gainShares.map((share) => share * times);
    return { gains: gains.map((gain) => gain * times), gainShares: shares, maxGainShare: Math.max(...shares) };
  };
  let from = null; // where this run began
  svc.stand = (iteration, state, more = {}) => {
    const { done } = kept.get(svc.solve.spotId);
    const running = state === 'running';
    const { stopped = running ? null : 'stopped', ...rest } = more;
    const before = { iteration: svc.solve.iteration ?? 0, elapsedMs: svc.solve.elapsedMs ?? 0, measuredAt: svc.solve.measuredAt ?? null };
    if (svc.solve.state !== 'running') from = before;
    const limitMs = from.elapsedMs + (svc.streets[svc.solve.spotId] === 'flop' ? 1_800_000 : 300_000);
    const target = rest.target === undefined ? svc.solve.target ?? 300 : rest.target;
    const look = iteration === target ? iteration : iteration - (iteration % 20);
    const onTheWay = look > from.iteration ? look : null;
    const measuredAt = (running ? onTheWay ?? from.measuredAt : iteration) || null;
    const gains = measuredAt === null ? NONE : measuredAt === before.measuredAt ? gainsOf(svc.solve) : rest.gains ? gainsOf(rest) : stopped === 'goal' ? gainsOf(done) : far(done);
    const measured = { ...gains, measuredAt, converged: measuredAt !== null && measuredAt === iteration ? gains.maxGainShare <= 0.005 : null };
    const solve = { ...done, solveId: svc.solve.solveId, spotId: svc.solve.spotId, state, iteration, revision: iteration, target, running, stopped, elapsedMs: iteration * 1000,
      ...(running ? { limitMs } : {}), ...rest, ...measured };
    const reached = measuredAt !== null && gains.maxGainShare <= GOAL;
    const can = ['running', 'done'].includes(state) && running === (stopped === null) && Object.entries(rest).every(([name, value]) => SAID.has(name) && value !== undefined) && iteration >= before.iteration && iteration <= target && (stopped !== 'target' || iteration === target) && (stopped !== 'stopped' || iteration < target) && (stopped !== 'deadline' || solve.elapsedMs >= limitMs)
      && (stopped === 'goal' ? reached && onTheWay === iteration : !(reached && onTheWay !== null && onTheWay === measuredAt))
      && (measuredAt === null || gains.maxGainShare === Math.max(...gains.gainShares)) && Object.keys(measured).every((name) => rest[name] === undefined || isDeepStrictEqual(rest[name], measured[name]));
    assert.ok(can, `no solve stands like this: ${JSON.stringify({ iteration, state, stopped, target, said: rest, measured, elapsedMs: solve.elapsedMs, from, before })}`);
    svc.solve = solve;
  };
  svc.at = (...args) => (ofSolve(svc) ? svc.stand(...args) : headsUp(...args));
  return svc;
}
/** Every text on the page that is not hidden, and every accessible name with it. (The harness knows no parents of its elements but the body.) */
export function visibleText(node) {
  if (node.isText) return node.text;
  if (node.hidden) return '';
  const names = ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name)).filter(Boolean);
  return [...names, ...node.children.map(visibleText)].join('\n');
}
