// Preloaded (`--import`) into a child that must prove it reached the engine's synchronous mutex wait: the first
// Atomics.wait writes MARKER, so a test releases what the child waits for only once the child is provably waiting.
import fs from 'node:fs';

const wait = Atomics.wait;
let written = false;
Atomics.wait = function (...args) {
  if (!written) { written = true; fs.writeFileSync(process.env.ATOMICS_MARKER, String(process.pid)); }
  return wait.apply(this, args);
};
