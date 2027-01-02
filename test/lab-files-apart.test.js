// #590: the lab page whose lab.js and lab-format.js come from two versions. The study service reads its static files from disk for every
// request, so a browser may be given the two of different versions; the modules are really linked here, from a copy of the files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as labFormat from '../server/drill-public/lab-format.js';
import { buildPage } from './helpers/lab-page-harness.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SAID = '연구실 파일의 짝이 맞지 않습니다. 파일이 바뀌는 중일 수 있으니 새로 고쳐 주세요. 새로 고쳐도 같으면 학습 서비스를 다시 시작하세요.';
// What the page may lack and be whole (#498 PR-C3).
const OPTIONAL = ['LAB_SOLVED_LIST_KO', 'rangeSourceTexts', 'preflopEndView', 'preflopSetupLabel', 'solvedSourceLines', 'preflopLossView'];
let copies = 0;
/** lab.js of the page beside a lab-format.js without the names `lacks` picks: the module, as the loader links it. */
async function pageWithout(lacks, page = (source) => source) {
  const dir = path.join(createOwnedTempDir('lab-files-apart'), `v${(copies += 1)}`);
  for (const part of ['server/drill-public', 'server/public', 'shared']) fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const files = path.join(dir, 'server/drill-public');
  fs.renameSync(path.join(files, 'lab-format.js'), path.join(files, 'whole.js'));
  fs.writeFileSync(path.join(files, 'lab-format.js'), `export { ${Object.keys(labFormat).filter((name) => !lacks(name)).join(', ')} } from './whole.js';\n`);
  fs.writeFileSync(path.join(files, 'lab.js'), page(fs.readFileSync(path.join(files, 'lab.js'), 'utf8')));
  return import(pathToFileURL(path.join(files, 'lab.js')).href);
}
/** The page opened with that module: what it holds, what it asked for, and what it did to the address. */
function mounted({ mountLab }, { without = [] } = {}) {
  const doc = buildPage();
  for (const id of without) doc.getElementById(id).remove();
  // (As the page is built: the title and the status deep in it, the panels beside them, the help in a box of its own.)
  const [header, main, setup, panels, foot] = ['header', 'main', 'section', 'div', 'footer'].map((tag) => doc.createElement(tag));
  for (const node of [...doc.body.children]) (['lab-title', 'lab-status', 'spot-form'].includes(node.id) ? setup : node.id === 'back-study' ? header : node.id === 'lab-honesty' ? foot : panels).append(node);
  main.append(setup, panels);
  doc.body.append(header, main, foot);
  const asked = [];
  const did = [];
  const controller = mountLab({ doc, location: { href: 'http://127.0.0.1:1/lab.html#token=apart', reload() {} }, history: { replaceState: () => did.push('address') },
    fetcher: async (url) => { asked.push(url); return { ok: false, status: 503, json: async () => ({ ok: false, code: 'NOT_FOUND' }) }; },
    every: () => { did.push('timer'); return 1; }, stopEvery() {}, heartbeat: () => { did.push('heartbeat'); return () => {}; } });
  return { doc, asked, did, controller, boxes: { header, main, setup, panels, foot }, $: (id) => doc.getElementById(id) };
}

test('a page whose words lack a name it needs says so in one sentence, asks the service for nothing, and keeps its address (#590)', async () => {
  for (const [what, lacks] of [['one name', (name) => name === 'evText'], ['a feature\'s names', (name) => /^(analysis|ANALYSIS_|three|LAB_THREE_)/.test(name)], ['every name but one', (name) => name !== 'bb']]) {
    const page = mounted(await pageWithout(lacks));
    assert.equal(page.controller, null, what);
    assert.equal(page.$('lab-status').textContent, SAID, what);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.deepEqual([page.asked, page.did], [[], []], what);
    // Nothing is left to press, and the title and the sentence are all there is to read.
    assert.deepEqual([...page.boxes.setup.children].filter((node) => !node.hidden).map((node) => node.id).sort(), ['lab-status', 'lab-title'], what);
    assert.deepEqual(Object.entries(page.boxes).filter(([, box]) => !box.hidden).map(([name]) => name), ['main', 'setup'], what);
    assert.ok(page.boxes.header.children.some((node) => node.id === 'back-study'), 'the link to the study page is in the header, as on the page');
  }
});

test('a page that is older than its program says the same: what came to it last is not there', async () => {
  // (The page of before three players were played for side pots had none of the last three.)
  for (const without of [['lib-from'], ['f-three-stacks-note'], ['help-three-capped'], ['help-three-side']]) {
    const page = mounted(await pageWithout(() => false), { without });
    assert.deepEqual([page.controller, page.$('lab-status').textContent, page.asked, page.did], [null, SAID, [], []], without[0]);
  }
});

test('the names the page can do without keep it whole: it starts, and says nothing of its files (#590)', async (t) => {
  for (const name of OPTIONAL) assert.ok(Object.hasOwn(labFormat, name), name);
  for (const lacks of [() => false, (name) => OPTIONAL.includes(name)]) {
    const page = mounted(await pageWithout(lacks));
    t.after(() => page.doc.defaultView.fire('pagehide', { persisted: false }));
    assert.ok(page.controller);
    assert.notEqual(page.$('lab-status').textContent, SAID);
    await page.controller.settled();
    assert.ok(page.asked.some((url) => url.startsWith('/api/lab/presets')));
  }
});

test('a name imported from the words by itself would keep the whole page from loading: the page has none (#590)', async () => {
  const named = (source) => source.replace("import * as labFormat from './lab-format.js';", (line) => `${line}\nimport { evText as probe } from './lab-format.js';`);
  await assert.rejects(pageWithout((name) => name === 'evText', named), /does not provide an export named 'evText'/, 'as it was before');
  // (All of the words taken away: every import of theirs would fail here.)
  assert.equal(typeof (await pageWithout((name) => name !== 'bb')).mountLab, 'function');
});

test('the names the page says it needs are the ones it uses, and what it can do without it reads off the namespace (#590)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server/drill-public/lab.js'), 'utf8');
  const [, listed] = /^const \{([^}]*)\} = new Proxy\(/m.exec(source);
  const names = listed.split(',').map((name) => name.trim());
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names.filter((name) => !Object.hasOwn(labFormat, name)), []);
  // (The page without that list and without its comments: a word standing by itself, or spread, is a use; a property is not, nor is a string.)
  const page = source.replace(listed, '').replace(/^\s*(\/\/|\/?\*).*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  const used = Object.keys(labFormat).filter((name) => new RegExp(`(?<![\\w$']|(?<!\\.\\.)\\.)${name}(?![\\w$'])`).test(page));
  assert.deepEqual([...names].sort(), used.sort(), 'the list, and the words used by their bare names');
  assert.deepEqual([...new Set([...page.matchAll(/labFormat\.(\w+)/g)].map(([, name]) => name))].sort(), [...OPTIONAL].sort());
});
