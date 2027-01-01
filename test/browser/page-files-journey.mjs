// Issue 624: every page, with one name gone from a module it is joined with and with one module file gone, says what to do; whole, it says
// nothing. The real listeners serve the pages (the app's, the participants', the remote host's and the study service's, each with its own
// headers and list of files) and a proxy before each changes one file on its way, as a file replaced under a running server would be.
import { finishJourney, selfTestJourney, cleanupJourney } from './journey-exit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setHostPassword, startAppService } from '../../tools/app-service.js';
import { ensureStudyService, inspectStudyService, stopStudyService } from '../../tools/study-service.js';
import { createBrowserWorkspace, hashTree } from '../helpers/learning-browser-fixture.mjs';
import { makeBrowser } from './multiplayer-journey.mjs';

// The page, its listener, a name [module, name] missing from a module, and a module file that is gone. `behind`: the name is one that a
// module asks of another, which the page's own script does not see.
const PAGES = [
  { page: 'table', at: 'app', path: '/table', name: ['/hand-result.js', 'finalResultHolding'], file: '/motion.js' },
  { page: 'join', at: 'participant', path: '/join', name: ['/card-render.js', 'renderCard'], behind: true, file: '/help-panel.js' },
  { page: 'login', at: 'remote', path: '/login', name: ['/remote-host.js', 'loginErrorText'], file: '/remote-host.js' },
  { page: 'drill', at: 'study', path: '/drill.html', name: ['/public/chip-format.js', 'readPreference'], behind: true, file: '/spot-chart.js' },
  { page: 'replay', at: 'study', path: '/replay.html', name: ['/public/replay-format.js', 'formatReplay'], behind: true, file: '/public/replayer.js' },
  { page: 'lab', at: 'study', path: '/lab.html', name: ['/spot-chart.js', 'chartClassAt'], behind: true, file: '/replay-library-state.js' },
];
export const requiredJourneyChecks = [...PAGES.flatMap(({ page }) => [`${page}-whole`, `${page}-name`, `${page}-file`]),
  'other-file-silent', 'later-failure-silent', 'lobby-says-it-once', 'table-in-the-lobby-frame', 'real-user-store-unchanged', 'owned-cleanup'];
// The browser speaks plain HTTP to the fronts, so the login page, whole, tells of an unsafe address and keeps its form shut; its modules are joined
// before that.
const FIXTURES = fileURLToPath(new URL('../fixtures/remote-host-tls/', import.meta.url));
const CERT = path.join(FIXTURES, 'a.crt'), KEY = path.join(FIXTURES, 'a.key');

/** A plain HTTP front of a listener. `fault`: null, { gone: path } or { path, name } (that export is taken out of the file). */
async function startFront(origin) {
  const upstream = new URL(origin), sockets = new Set();
  const front = { fault: null, applied: 0 };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://front').pathname, fault = front.fault;
    if (fault?.gone === pathname) { front.applied += 1; res.writeHead(404).end(); return; }
    const headers = { ...req.headers, host: upstream.host, ...(req.headers.origin ? { origin: upstream.origin } : {}) };
    const target = (upstream.protocol === 'https:' ? https : http).request({ host: '127.0.0.1', port: upstream.port, path: req.url, method: req.method, headers, agent: false,
      ...(upstream.protocol === 'https:' ? { servername: upstream.hostname, ca: fs.readFileSync(CERT) } : {}) }, (answer) => {
      answer.once('close', () => { if (!answer.complete) res.destroy(); }); // cut short: the page is told, and does not wait
      if (fault?.path !== pathname) { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); return; }
      const chunks = [];
      answer.on('data', (chunk) => chunks.push(chunk));
      answer.on('end', () => {
        const whole = Buffer.concat(chunks).toString('utf8');
        const less = whole.replace(new RegExp(`^export ((?:async )?(?:function|const|let|class)\\*? ${fault.name}\\b)`, 'm'), '$1');
        if (less !== whole) front.applied += 1;
        const { 'content-length': _length, ...rest } = answer.headers;
        res.writeHead(answer.statusCode, rest).end(less);
      });
    });
    target.on('error', () => res.destroy());
    res.once('close', () => { if (!res.writableEnded) target.destroy(); });
    req.pipe(target);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return Object.assign(front, { origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) });
}

// The notices of a document, and whether the first one can be seen: on the screen, and nothing painted over its middle.
const NOTICES = (doc) => `(() => { const doc = ${doc}; if (!doc || doc.readyState !== 'complete') return null;
  const all = [...doc.querySelectorAll('[role=alert]')].filter((n) => n.textContent.includes('짝이 맞지 않아')), first = all[0], view = doc.defaultView;
  if (!first) return { count: 0 };
  const box = first.getBoundingClientRect();
  return { count: all.length, text: first.textContent, position: view.getComputedStyle(first).position, fits: box.top >= 0 && box.left >= 0 && box.right <= view.innerWidth && box.bottom <= view.innerHeight && box.height > 0,
    onTop: doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === first }; })()`;
function assertSaid(seen, label) {
  assert.deepEqual({ ...seen, text: undefined }, { count: 1, text: undefined, position: 'fixed', fits: true, onTop: true }, label);
  assert.match(seen.text, /새로 고쳐 주세요.*서비스를 다시 시작해야 합니다/, label);
}

export async function runPageFilesJourney(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const workspace = createBrowserWorkspace(), root = workspace.root;
  const before = hashTree(path.resolve('game'));
  const browser = makeBrowser(`page-files-${randomUUID()}`);
  const checks = [], fronts = {};
  let app, failure;
  const evaluate = async (expr) => { const data = await browser(['eval', expr]); return data && Object.hasOwn(data, 'result') ? data.result : data; };
  const wait = async (read, label, timeoutMs = 30_000) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > until) throw new Error(`page files journey timeout: ${label} (state ${app?.manager.snapshot().state})`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  // Opens a page with the fault in place, and returns what it says once it has loaded. An address that differs from the open one in its
  // fragment only, or not even there, would not be loaded again: each opening has a query of its own.
  let openings = 0;
  const address = (front, target) => { const url = new URL(target, front.origin); url.searchParams.set('opening', String(openings += 1)); return url.href; };
  const open = async (front, target, fault, label) => {
    Object.assign(front, { fault, applied: 0 });
    await browser(['open', address(front, target)]);
    return wait(() => evaluate(NOTICES('document')), `${label} loads`);
  };
  const assertApplied = (front, label) => assert.ok(front.applied > 0, `${label}: the page asked for the changed file`);
  try {
    await setHostPassword(root, '화면 파일 저니 비밀번호');
    app = await startAppService(root, { resolver: async () => ({ player: null, upper: null, notices: [] }), publicPort: 0,
      remoteHost: { port: 0, listen: '127.0.0.1', names: ['localhost'], tlsCert: CERT, tlsKey: KEY } });
    app.manager.setPrefill({ pace: 'instant' });
    const study = await ensureStudyService(root);
    const lobby = new URL(app.url);
    for (const [at, origin] of [['app', lobby.origin], ['participant', `http://127.0.0.1:${app.publicPort}`], ['remote', app.remoteHostOrigins[0]], ['study', new URL(study.studyUrl).origin]]) fronts[at] = await startFront(origin);
    await browser(['set', 'viewport', '390', '844']);

    for (const { page, at, path: target, name: [module, name], file } of PAGES) {
      assert.deepEqual(await open(fronts[at], target, null, `${page} whole`), { count: 0 }, `${page}: nothing is said of files that fit`);
      checks.push(`${page}-whole`);
      assertSaid(await open(fronts[at], target, { path: module, name }, `${page} without ${name}`), `${page} without ${name}`);
      assertApplied(fronts[at], `${page} without ${name}`);
      await browser(['screenshot', path.join(outDir, `${page}-name.png`)]);
      checks.push(`${page}-name`);
      assertSaid(await open(fronts[at], target, { gone: file }, `${page} without ${file}`), `${page} without ${file}`);
      assertApplied(fronts[at], `${page} without ${file}`);
      checks.push(`${page}-file`);
    }
    assert.deepEqual(await open(fronts.app, '/table', { gone: '/table.css' }, 'table without a stylesheet'), { count: 0 });
    assertApplied(fronts.app, 'table without a stylesheet');
    checks.push('other-file-silent');
    assert.deepEqual(await open(fronts.app, '/table', null, 'table once more'), { count: 0 });
    await evaluate("(() => { const late = document.createElement('script'); late.type = 'module'; late.src = '/no-such-module.js'; late.onerror = () => { window.__lateFailed = true; }; document.head.append(late); return true; })()");
    await wait(() => evaluate('window.__lateFailed === true'), 'a module asked for later fails');
    assert.deepEqual(await evaluate(NOTICES('document')), { count: 0 }, 'a failure after the page is up is not told');
    checks.push('later-failure-silent');

    // The lobby catches the failure itself (lobby-bootstrap.js) and says it in its own words: there is no second notice.
    // It asks for its modules with import(), which a loaded page may still be waiting for: what it says comes first here.
    for (const fault of [{ path: '/invite.js', name: 'copyText' }, { gone: '/uuid.js' }]) {
      await open(fronts.app, `/${lobby.hash}`, fault, 'lobby');
      await wait(() => evaluate("document.querySelector('#error').textContent.includes('화면을 불러오지 못했습니다')"), 'the lobby tells');
      assertApplied(fronts.app, `lobby without ${fault.name ?? fault.gone}`);
      assert.deepEqual(await evaluate(NOTICES('document')), { count: 0 });
    }
    checks.push('lobby-says-it-once');

    // A game started from a lobby that is whole, its table's files are not: seen inside the frame, at a phone's and at a desktop's size.
    Object.assign(fronts.app, { fault: null });
    await browser(['open', address(fronts.app, `/${lobby.hash}`)]);
    await wait(() => evaluate("document.querySelector('#start')?.disabled === false"), 'the lobby is ready');
    Object.assign(fronts.app, { fault: { path: '/motion.js', name: 'diffViews' }, applied: 0 });
    await browser(['click', '#start']);
    // The frame may have loaded while the lobby still hides the place it has for a game: what is looked at is the frame on the screen.
    const framed = () => evaluate(`(() => { const frame = document.querySelector('#table'); if (!frame?.src) return null; const box = frame.getBoundingClientRect();
      if (!(box.height > 0 && box.top >= 0 && box.top < innerHeight / 2 && document.elementFromPoint(box.left + box.width / 2, box.top + 20) === frame)) return null;
      const seen = ${NOTICES('frame.contentDocument')}; return seen?.count ? seen : null; })()`);
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      await browser(['set', 'viewport', String(width), String(height)]);
      assertSaid(await wait(framed, `the table's notice, in a frame on the screen, at ${width}`, 60_000), `the table in the lobby's frame at ${width}`);
      await browser(['screenshot', path.join(outDir, `table-in-lobby-${width}.png`)]);
    }
    assertApplied(fronts.app, 'the table in the frame');
    checks.push('table-in-the-lobby-frame');
  } catch (error) { failure = error; }
  finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      () => browser(['close']),
      ...Object.values(fronts).map((front) => () => front.close()),
      () => app?.close(),
      async () => { const study = await inspectStudyService(root); if (study.status === 'running') await stopStudyService(root, { expectedInstanceId: study.instanceId }); },
      () => { assert.equal(hashTree(path.resolve('game')), before); checks.push('real-user-store-unchanged'); },
      () => workspace.close(),
    ] });
    failure = cleanup.failure;
    if (!cleanup.errors.length) checks.push('owned-cleanup');
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ pass: !failure, checks, cleanupErrors: cleanup.errors.map((error) => error.message), error: failure?.message }, null, 2));
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!selfTestJourney(requiredJourneyChecks)) {
    const at = process.argv.lastIndexOf('--out-dir');
    if (at < 0) throw new Error('--out-dir required');
    await runPageFilesJourney(path.resolve(process.argv[at + 1]));
    console.log('Page files browser journey PASS');
  }
}
