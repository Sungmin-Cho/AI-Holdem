import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFinishedJsonl } from './helpers/jsonl-log.js';

function logWith(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-jsonl-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'calls.jsonl');
  if (text !== null) fs.writeFileSync(file, text);
  return file;
}

test('a log with no file yet reads as no records (#551)', (t) => {
  assert.deepEqual(readFinishedJsonl(logWith(t, null)), []);
});

test('only the finished lines are read while a child is still writing the last one (#551)', (t) => {
  const file = logWith(t, '{"a":1}\n{"b":2}\n{"argv":["x"],"stdin":"한글 abc');
  assert.deepEqual(readFinishedJsonl(file), [{ a: 1 }, { b: 2 }]);
  fs.appendFileSync(file, '"}\n');
  assert.deepEqual(readFinishedJsonl(file), [{ a: 1 }, { b: 2 }, { argv: ['x'], stdin: '한글 abc' }]);
});

test('a tail with no newline at all is an unfinished write, not a record (#551)', (t) => {
  assert.deepEqual(readFinishedJsonl(logWith(t, '{"a":')), []);
});

test('a finished line that does not parse still throws (#551)', (t) => {
  assert.throws(() => readFinishedJsonl(logWith(t, '{"a":1}\n{"b":\n{"c":3}\n')), SyntaxError);
});
