// #385: the short mutex resolves a relative lock path at each call, against the working directory of that moment, and
// takes it that no thread of the process changes the working directory while a lock is held or its release is left for
// later (engine/state.js, before withMutation). That premise is why its paths are not anchored (#369). This is a
// tripwire, not a proof: a call of `chdir(` appearing in the product's source fails here, so that the premise and the
// decision resting on it are looked at again before it ships. It reads one line at a time: a call spelled otherwise
// (`process['chdir']`) or split across lines (`chdir` and its `(` on the next) is not seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCT = ['engine', 'tools', 'training', 'server', 'shared', 'scripts', 'export'];
const SOURCE = /\.(?:m|c)?js$/;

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
  for (const top of PRODUCT) {
    const dir = path.join(ROOT, top);
    if (!fs.existsSync(dir)) continue;
    for (const file of sources(dir)) {
      scanned += 1;
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/\bchdir\s*\(/.test(line)) calls.push(`${path.relative(ROOT, file)}:${i + 1}`);
      });
    }
  }
  assert.ok(scanned > 50, `only ${scanned} source files were scanned`);
  assert.deepEqual(calls, [], 'a product source calls chdir: see engine/state.js (before withMutation) and #369 D3 before keeping it');
});
