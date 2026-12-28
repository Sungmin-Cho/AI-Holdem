// #555: the two messages that tell a person to stop the study service name the store in a command they paste into a
// shell. The command is read back the way a shell reads it, and its arguments must be the store path, byte for byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { studyRefusal } from '../tools/game-loop.js';
import { studyRestartNotice } from '../tools/study-service.js';

const STORES = [
  "/tmp/plain/game",
  "/tmp/it's here/game",
  "/tmp/'/''/game'",
  '/tmp/$HOME `id` $(id) "x"/game',
  "/tmp/back\\slash\\'and\\/game",
  "/tmp/glob[12] * ?;&|<>(){}~#!/game",
  "/tmp/한글 store's/game",
  '/tmp/trailing space/game ',
];

// POSIX words of single-quoted text, backslash escapes outside quotes and bare characters: the only forms these
// commands use. Anything a shell would expand or split on, bare, is refused.
function parseWords(text) {
  const words = [];
  let word = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === ' ') { if (word !== null) words.push(word); word = null; continue; }
    word ??= '';
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      assert.notEqual(end, -1, `unterminated quote in ${text}`);
      word += text.slice(i + 1, end);
      i = end;
    } else if (c === '\\') {
      assert.ok(i + 1 < text.length, `trailing backslash in ${text}`);
      word += text[i += 1];
    } else {
      assert.match(c, /[A-Za-z0-9_./-]/, `unquoted ${c} in ${text}`);
      word += c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

function shellWords(command) {
  if (process.platform === 'win32') return parseWords(command);
  const run = spawnSync('/bin/sh', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, `${command}\n${run.stderr}`);
  return run.stdout.split('\0').slice(0, -1);
}

function assertStopCommand(command, store) {
  assert.deepEqual(shellWords(command), ['node', 'tools/study-service.js', 'stop', store]);
}

// A four-line loop lock record is what makes a parent refusal read as an older study service.
function refusal(store, options) {
  const dir = createOwnedTempDir('holdem-stop-quoting');
  fs.writeFileSync(path.join(dir, 'pid'), [
    '4242', 'utc-v1', 'Wed Sep 30 12:45:56 2026',
    'linux-v1:boot=0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0;pidns=4026531836;timens=4026531834;start=1234567',
  ].join('\n'));
  return studyRefusal(Object.assign(new Error('refused'), { code: 'PARENT_IDENTITY_MISMATCH' }), { dir }, store, options);
}

const notice = (store) => studyRestartNotice({ serviceCodeVersion: 'abcdef0123456789' }, store);

for (const store of STORES) {
  test(`#555: the study refusal's stop command names the store ${JSON.stringify(store)}`, () => {
    for (const committed of [false, true]) {
      const error = refusal(store, { committed });
      assert.equal(error.code, 'STUDY_SERVICE_INCOMPATIBLE');
      const command = /`(node [\s\S]*)`로 멈춘 뒤 /.exec(error.message)?.[1];
      assert.ok(command, error.message);
      assertStopCommand(command, store);
    }
  });

  test(`#555: the restart notice's stop command names the store ${JSON.stringify(store)}`, () => {
    const command = /stop it with: (node [\s\S]*) and open it again$/.exec(notice(store))?.[1];
    assert.ok(command, notice(store));
    assertStopCommand(command, store);
  });
}

test('#555: a path without a single quote leaves both messages as they were', () => {
  const store = '/tmp/a b $c \\d/game ';
  const head = '실행 중인 학습 서비스가 이 게임 루프의 락을 확인하지 못했습니다. 업그레이드 전에 시작한 서비스라면 '
    + `\`node tools/study-service.js stop '${store}'\`로 멈춘 뒤 `;
  assert.equal(refusal(store).message, `${head}다시 시작하세요.`);
  assert.equal(refusal(store, { committed: true }).message, `${head}이 게임을 재개하세요.`);
  assert.equal(notice(store), 'study-service restart-needed: the running study service loaded code that differs from '
    + `the code on disk now; stop it with: node tools/study-service.js stop '${store}' and open it again`);
});
