// #385: the short mutex resolves a relative lock path at each call, against the working directory of that moment, and
// takes it that no thread of the process changes the working directory while a lock is held or its release is left for
// later (engine/state.js, before withMutation). That premise is why its paths are not anchored (#369). This is a
// tripwire, not a proof: a call of `chdir(` appearing in the product's source (its top folders and the modules at the
// root, such as publish-contract.js, which coach control calls while it holds the publish lock) fails here, so that the premise and the
// decision resting on it are looked at again before it ships. It reads one line at a time: a call spelled otherwise
// (`process['chdir']`) or split across lines (`chdir` and its `(` on the next) is not seen.
//
// One exception, pinned so that any change to it fails here (#402): tools/study-recovery-plan.js, the study store
// recovery command, removes each name by its bare name from inside the name's directory (Node has no unlinkat), so it
// changes the working directory, and gives it back when the removal ends. It runs as its own command-line process and
// takes no engine lock: its imports are pinned to four node built-ins, `isPrivatePath` and `isReclaimAsideName`, and
// no lock function of engine/state.js is named in it. Its chdir lines are counted exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCT = ['engine', 'tools', 'training', 'server', 'shared', 'scripts', 'export'];
const SOURCE = /\.(?:m|c)?js$/;
const EXCEPTION = 'tools/study-recovery-plan.js';
const EXCEPTION_CHDIR_LINES = 2;
const EXCEPTION_IMPORTS = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { createHash } from 'node:crypto';",
  "import { fileURLToPath } from 'node:url';",
  "import { isPrivatePath } from '../shared/platform-files.js';",
  "import { isReclaimAsideName } from '../engine/state.js';",
];

function sources(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') found.push(...sources(file)); }
    else if (entry.isFile() && SOURCE.test(entry.name)) found.push(file);
  }
  return found;
}

test('#385: no product source changes the working directory (the premise of the short mutex\'s relative lock paths)', () => {
  const calls = [];
  let scanned = 0;
  const atRoot = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE.test(entry.name)).map((entry) => path.join(ROOT, entry.name));
  assert.ok(atRoot.some((file) => path.basename(file) === 'publish-contract.js'), 'the root modules are scanned');
  const files = [...atRoot];
  for (const top of PRODUCT) {
    const dir = path.join(ROOT, top);
    if (fs.existsSync(dir)) files.push(...sources(dir));
  }
  const excepted = [];
  for (const file of files) {
    scanned += 1;
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/\bchdir\s*\(/.test(line)) (relative === EXCEPTION ? excepted : calls).push(`${relative}:${i + 1}`);
    });
  }
  assert.ok(scanned > 50, `only ${scanned} source files were scanned`);
  assert.deepEqual(calls, [], 'a product source calls chdir: see engine/state.js (before withMutation) and #369 D3 before keeping it');
  assert.equal(excepted.length, EXCEPTION_CHDIR_LINES, `${EXCEPTION} changes the working directory on other lines: ${excepted.join(', ')}`);
});

test('#402: the one source that changes the working directory takes no engine lock', () => {
  const source = fs.readFileSync(path.join(ROOT, EXCEPTION), 'utf8');
  // Its imports, exactly; and no other way in (a dynamic import, require).
  const imports = source.split('\n').filter((line) => /^\s*import\b/.test(line));
  assert.deepEqual(imports, EXCEPTION_IMPORTS, `${EXCEPTION} imports something new: look at the premise again`);
  assert.ok(!/\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/.test(source), `${EXCEPTION} loads a module another way`);
  // The lock functions engine/state.js exports, none named in it.
  const state = fs.readFileSync(path.join(ROOT, 'engine', 'state.js'), 'utf8');
  const exported = [...state.matchAll(/^export (?:async )?(?:function\*?|const|let|class) (\w+)/gm)].map((match) => match[1]);
  const locks = exported.filter((name) => /mutation|mutex|acquire|release|ensure|lock/i.test(name));
  for (const name of ['withMutation', 'withNamedLock', 'acquireOwnedLock', 'releaseOwnedLock']) assert.ok(locks.includes(name), name);
  assert.deepEqual(locks.filter((name) => new RegExp(`\\b${name}\\b`).test(source)), [], `${EXCEPTION} names an engine lock function`);
});
