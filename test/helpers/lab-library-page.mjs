// The lab page with a scripted service that has the precomputed library (#577 PR-B), on the harness of the lab's page tests. What it
// says there is, its reports and its flops are those of the lab's own part of it (tools/library-lab.js), over made-up items that are
// kept in memory; its batch is what the test says (`svc.lib.at`), and the gate and the place are the scripted service's.
import assert from 'node:assert/strict';
import { labChart } from '../../tools/drill-cli.js';
import { createLibraryLab } from '../../tools/library-lab.js';
import { FLOP_SETS } from '../../training/solver/library/flop-sets.js';
import { configOf, configSpot } from '../../training/solver/library/grid.js';
import { itemHash, itemSpec } from '../../training/solver/library/item.js';
import { packId, packItems } from '../../tools/library-pack.js';
import { madeUpItem } from './library-item.mjs';
import { PRESETS, open, service } from './lab-page-harness.mjs';

export const CONFIG = 'btn-bb-srp-20-light';
const FLOPS = FLOP_SETS['fs1-95'].map(([flop]) => flop);
const items = new Map();
/** The first `count` made-up items of a configuration, as [hash, content]. */
function itemsOf(id, count) {
  return FLOPS.slice(0, count).map((flop, at) => {
    const key = `${id} ${flop}`;
    if (!items.has(key)) {
      const { spec, source } = configSpot(configOf(id), flop, labChart);
      const item = { spec: itemSpec({ spec, source }) };
      items.set(key, [itemHash(item.spec), madeUpItem(item, { seed: at + 1 })]);
    }
    return items.get(key);
  });
}
const STATUS = { state: 'running', code: null, waiting: null, done: 0, total: 735, skipped: [], failed: 0, leftMs: 3_600_000, basis: 'reference', solving: true };

export function libraryService({ presets = PRESETS, capabilities = { labLibrary: 1 }, answers = {} } = {}) {
  const no = (code, extra = {}) => ({ ok: false, code, ...extra });
  const kept = new Map();
  const packs = new Map(); // id -> { bytes, at }: the files that came from elsewhere
  const at = { status: { ...STATUS }, holder: null, same: true, begun: [] };
  let lab = createLibraryLab({ store: { read: (hash) => kept.get(hash) ?? null, stamp: (hash) => (kept.has(hash) ? 'there' : null),
    imports: () => [...packs].map(([id, { bytes, at: came }]) => ({ id, size: bytes.length, at: came, stamp: id })), readImport: (id) => packs.get(id)?.bytes ?? null }, codeSame: () => at.same, chartOf: labChart,
    start: ({ items: given }) => { at.begun.push(given.length); at.status = { ...STATUS, total: given.length }; return { status: () => at.status, wanted() {}, stop: async () => { if (['running', 'waiting'].includes(at.status.state)) at.status = { ...at.status, state: 'stopped', code: 'USER', leftMs: 0 }; } }; } });
  // What it does, and what of that is said: a refusal by its code and what goes with it, and nothing while the gate is closed.
  const said = (act) => async (body, query, svc) => {
    if (svc.locked) return no(svc.locked);
    try { return { ok: true, ...await act(body, query) }; } catch (error) { if (!error.code) throw error; const { code, solve, missing } = error; return no(code, { ...(solve ? { solve } : {}), ...(missing === undefined ? {} : { missing }) }); }
  };
  const svc = service({ presets, answers: {
    '/api/health': () => ({ ok: true, capabilities }),
    '/api/lab/library': said(() => lab.overview()),
    '/api/lab/library-start': said(({ bundle, replace }) => {
      const run = lab.ready(bundle);
      if (run !== null) return { run };
      if (at.holder && at.holder.solveId !== replace) throw Object.assign(new Error('taken'), { code: 'LAB_OCCUPIED', solve: at.holder });
      at.holder = null;
      return { run: lab.begin(bundle) };
    }),
    // (A stop is done while a measurement run is open; what came of it is not said then.)
    '/api/lab/library-stop': async (body, query, s) => { await lab.stop(); return said(() => ({ run: lab.run() }))(body, query, s); },
    '/api/lab/library-report': said((_body, query) => lab.report(query.get('config'), { ...(query.has('most') ? { most: Number(query.get('most')) } : {}), ...(query.has('from') ? { from: query.get('from') } : {}) })),
    '/api/lab/library-flop': said((_body, query) => lab.flop(query.get('config'), query.get('board'), query.has('from') ? { from: query.get('from') } : {})),
    ...answers,
  } });
  // (The harness clones what a route answers, and these answer later.)
  const { fetcher } = svc;
  svc.fetcher = async (pathname, init) => {
    const route = pathname.split('?')[0];
    const own = svc.answers[route];
    if (!route.startsWith('/api/lab/library') || !own) return fetcher(pathname, init);
    const told = await own(init.body ? JSON.parse(init.body) : undefined, new URLSearchParams(pathname.split('?')[1] ?? ''));
    svc.answers[route] = () => told;
    const reply = fetcher(pathname, init);
    svc.answers[route] = own;
    return reply;
  };
  svc.lib = Object.assign(at, { lab,
    // Let go of once a test is over: the runner keeps what a test hung its ends on, and the items a lab lists are some thirty megabytes.
    done() { lab?.close(); lab = null; at.lab = null; },
    // Until every file was read.
    async known() { while (lab.overview().checking) await new Promise((resolve) => { setImmediate(resolve); }); },
    // A file with the first `count` flops of each of those configurations; its id. `drop` takes it away.
    came: (counts, at = 0) => { const bytes = packItems(Object.entries(counts).flatMap(([id, count]) => itemsOf(id, count))); packs.set(packId(bytes), { bytes, at }); return packId(bytes); }, drop: (id) => packs.delete(id),
    // A flop of a configuration whose file is gone.
    lose: (id, at) => { kept.delete(itemsOf(id, at + 1)[at][0]); },
    fill: (id, count) => { for (const [hash, content] of itemsOf(id, count)) kept.set(hash, content); }, to: (more) => { at.status = { ...at.status, ...more }; } });
  // Every request of the library, as "route" or "route?query".
  svc.asked = () => svc.requests.filter(({ route }) => route.startsWith('/api/lab/library')).map(({ route, search }) => route.slice('/api/lab/'.length) + (search ? `?${search}` : ''));
  svc.values = () => svc.asked().filter((route) => /^library-(report|flop)/.test(route));
  return svc;
}
/** The page on the library's tab. */
export async function libraryTab(t, options = {}) {
  const page = await open(t, { svc: options.svc ?? libraryService(options) });
  t.after(() => page.svc.lib.done());
  const lib = () => page.controller.state.lib;
  const buttons = () => [...page.$('lab-view').querySelectorAll('button')];
  Object.assign(page, { lib, buttons, runLine: () => page.$('lib-line').textContent, notes: () => page.$('lib-notes').textContent,
    bundle: (id) => { const at = lib().there.bundles.findIndex((one) => one.id === id); const b = page.$('lib-bundles').children[at].querySelectorAll('button')[0]; assert.ok(b, `no button for ${id}`); return b; },
    begin: async (id) => { page.bundle(id).click(); await page.settled(); },
    read: async (config = null) => { if (config !== null) page.pick('lib-config', config); page.$('lib-read').click(); await page.settled(); },
    cell: (key) => { const b = buttons().find((node) => node.dataset.labCell === key); assert.ok(b, `no ${key}`); return b; } });
  if (options.tab !== false) { page.$('tab-library').click(); await page.settled(); }
  return page;
}
/** A report of the first 25 flops on screen. */
export async function reported(t, options = {}) {
  const svc = options.svc ?? libraryService(options);
  svc.lib.fill(CONFIG, 25);
  const page = await libraryTab(t, { ...options, svc });
  await svc.lib.known();
  await page.poll();
  await page.read(CONFIG);
  assert.match(page.view(), /플랍 25개가 1,755개를 대신/);
  return page;
}
