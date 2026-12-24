// #417: `npm run study -- <store>` and `npm run study:stop -- <store>` hand their argument to `sh -c` without quoting it,
// so a store path with a glob character (`store[12]`) is read by that shell as a pattern and opens or stops another
// store (`store1`). The documented way to open and stop a store is now the direct command of tools/study-service.js,
// which no shell sits behind, with the path in quotes in the user's own shell:
//   node tools/study-service.js open '<absolute store>'      node tools/study-service.js stop '<absolute store>'
// This test makes the trap real — two stores, one named by the pattern of the other — and runs the commands the way
// the documents print them: only the intended store opens and stops, the other keeps its own service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { stopOwnedStudy } from './helpers/learning-integration-fixtures.mjs';
import { inspectStudyService } from '../tools/study-service.js';
import { studyBudget } from './helpers/platform.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN32 = process.platform === 'win32';
const BUDGET = studyBudget({ coldStarts: 2, warmCalls: 6, extraMs: 60_000 });
const CALL_MS = studyBudget({ coldStarts: 1, warmCalls: 3 });

// Runs `node tools/study-service.js <verb> '<store>'` as the documents print it: through `sh -c` with the path in single
// quotes where there is a POSIX shell, and with the path as one argument on Windows (no pattern expansion there).
function documented(args, store, options = {}) {
  const stores = store === undefined ? [] : [].concat(store);
  const [file, argv] = WIN32 || stores.length === 0
    ? [process.execPath, [path.join(ROOT, 'tools/study-service.js'), ...args, ...stores]]
    : ['sh', ['-c', `${JSON.stringify(process.execPath)} tools/study-service.js ${args.join(' ')} ${stores.map((s) => `'${s}'`).join(' ')}`]];
  return new Promise((resolve) => {
    const child = execFile(file, argv, { encoding: 'utf8', cwd: ROOT, timeout: CALL_MS, ...options },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    registerOwnedProcess(child, 'study store argument command');
  });
}

// Two stores under one private parent: `store[12]` is the one to open; `store1` is what a shell makes of that name.
function twoStores() {
  const parent = createOwnedTempDir('holdem-study-glob');
  const wanted = path.join(parent, 'store[12]');
  const decoy = path.join(parent, 'store1');
  fs.mkdirSync(wanted, { mode: 0o700 });
  fs.mkdirSync(decoy, { mode: 0o700 });
  return { parent, wanted, decoy };
}

test('#417 premise: an unquoted store[12] is another store to a POSIX shell', { skip: WIN32 && 'no POSIX shell expansion on Windows' }, async () => {
  const { parent, decoy } = twoStores();
  const out = await new Promise((resolve, reject) => execFile('sh', ['-c', `echo ${parent}/store[12]`], { encoding: 'utf8' },
    (error, stdout) => (error ? reject(error) : resolve(stdout.trim()))));
  assert.equal(out, decoy, 'the pattern names the other store, so a test without it proves nothing');
});

test('#417: the documented open and stop touch only the store they name, even when its name is a glob pattern',
  { timeout: 3 * BUDGET }, async (t) => {
    const { wanted, decoy } = twoStores();
    t.after(async () => { await stopOwnedStudy(wanted); await stopOwnedStudy(decoy); });

    const openedDecoy = await documented(['open'], decoy, { timeout: CALL_MS });
    assert.equal(openedDecoy.code, 0, `${openedDecoy.stdout}${openedDecoy.stderr}`);
    const decoyService = await inspectStudyService(decoy);
    assert.equal(decoyService.status, 'running');
    assert.equal(openedDecoy.stdout.trim(), decoyService.studyUrl, 'the command prints the study URL of the store it opened');

    const openedWanted = await documented(['open'], wanted, { timeout: CALL_MS });
    assert.equal(openedWanted.code, 0, `${openedWanted.stdout}${openedWanted.stderr}`);
    const wantedService = await inspectStudyService(wanted);
    assert.equal(wantedService.status, 'running', 'the store named by the pattern opened');
    assert.notEqual(wantedService.instanceId, decoyService.instanceId, 'two stores, two services');
    assert.equal(openedWanted.stdout.trim(), wantedService.studyUrl);
    assert.equal((await inspectStudyService(decoy)).instanceId, decoyService.instanceId, 'opening the pattern did not touch the other store');

    const stopped = await documented(['stop'], wanted, { timeout: CALL_MS });
    assert.equal(stopped.code, 0, `${stopped.stdout}${stopped.stderr}`);
    assert.match(stopped.stdout, /학습 서비스를 정지했습니다/);
    assert.equal((await inspectStudyService(wanted)).status, 'stopped', 'the named store stopped');
    const decoyAfter = await inspectStudyService(decoy);
    assert.equal(decoyAfter.status, 'running', 'the store the pattern would have matched is still running');
    assert.equal(decoyAfter.instanceId, decoyService.instanceId);

    const stoppedDecoy = await documented(['stop'], decoy, { timeout: CALL_MS });
    assert.equal(stoppedDecoy.code, 0, `${stoppedDecoy.stdout}${stoppedDecoy.stderr}`);
    assert.equal((await inspectStudyService(decoy)).status, 'stopped');
  });

test('#417: stop of a store that has no service ends cleanly and makes nothing', { timeout: BUDGET }, async (t) => {
  const { wanted } = twoStores();
  t.after(() => stopOwnedStudy(wanted));
  const stopped = await documented(['stop'], wanted);
  assert.equal(stopped.code, 0, `${stopped.stdout}${stopped.stderr}`);
  assert.equal(fs.existsSync(path.join(wanted, '.training', 'study-service.json')), false, 'a stop made no descriptor');
});

test('#417: the commands refuse a missing or extra store argument, an unknown verb and a relative store, and create nothing',
  { timeout: BUDGET }, async () => {
    const { wanted } = twoStores();
    assert.equal(path.isAbsolute(path.join('relative-store-417', 'store')), false);
    const cases = [
      { name: 'open without a store', args: ['open'], store: undefined },
      { name: 'stop without a store', args: ['stop'], store: undefined },
      { name: 'a second store after the first (what an unquoted pattern becomes)', args: ['open'], store: [wanted, path.join(path.dirname(wanted), 'store1')] },
      { name: 'an unknown verb', args: ['restart'], store: wanted },
      // A fixed relative name: `path.relative` answers with an absolute path when the store is on another drive (Windows CI).
      { name: 'a relative store', args: ['open'], store: path.join('relative-store-417', 'store') },
    ];
    for (const row of cases) {
      const result = await documented(row.args, row.store);
      assert.notEqual(result.code, 0, `${row.name}: ${result.stdout}${result.stderr}`);
      assert.equal(result.stdout, '', `${row.name}: nothing on stdout`);
      assert.match(result.stderr, /\S/, `${row.name}: a message on stderr`);
      assert.equal(fs.existsSync(path.join(wanted, '.training')), false, `${row.name}: no training directory was made`);
      assert.equal(fs.existsSync(path.join(ROOT, 'relative-store-417')), false, `${row.name}: nothing was made under the working directory`);
    }
  });

// The documents and the messages a person reads must not hand them the npm form with the store after `--`: that is the
// form whose argument a shell expands. The npm scripts stay (the existing tests run them), only the guidance moves.
test('#417: no document or user message tells a person to pass the store to `npm run study` or `study:stop`', () => {
  const files = ['AGENTS.md', 'README.md', 'README.ko.md', 'docs/operations.ko.md', '.agents/skills/start-game/SKILL.md',
    'server/public/lobby.js', 'server/drill-public/lab-format.js', 'server/drill-public/lab.html', 'tools/game-loop.js',
    'package.json' /* the usage message an npm script prints when the store is missing */];
  for (const file of files) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(text, /npm run study(:stop)? --/, `${file} still guides with the npm form`);
  }
  for (const file of ['AGENTS.md', 'README.md', 'README.ko.md', 'docs/operations.ko.md']) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(text, /node tools\/study-service\.js open '\/absolute\/store'|node tools\/study-service\.js open '\/abs\/store'/, `${file} names the direct command`);
  }
  // Codex reads AGENTS.md only up to 32 KiB and drops the rest without a warning: the guidance was rewritten in place.
  assert.ok(fs.statSync(path.join(ROOT, 'AGENTS.md')).size <= 32_768, 'AGENTS.md stays inside what Codex reads');
});
