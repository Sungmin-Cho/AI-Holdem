import fs from 'node:fs';

// A child appends one JSON line per write, and a parent that polls the file can read it between the
// first bytes and the closing newline of a line (#551: `Unterminated string in JSON`). Only the lines
// that end in a newline are finished; the tail after the last newline is a write in flight and is
// left for the next read. A finished line that does not parse still throws: only an unfinished tail
// is forgiven, so a corrupt record is never hidden.
export function finishedJsonlLines(text) {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  return text.slice(0, end).split('\n').filter(Boolean);
}

export function readFinishedJsonl(file) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return finishedJsonlLines(text).map((line) => JSON.parse(line));
}
