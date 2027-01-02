// Items of the precomputed library (#577) for its tests: contents that no solver made but that are as one says them, and the
// configurations small enough to solve in a test.
import crypto from 'node:crypto';
import { labChart } from '../../tools/drill-cli.js';
import { presetSpot } from '../../training/solver/presets.js';
import { flopLines, itemHash, itemSpec, makeItem } from '../../training/solver/library/item.js';

/** The item of a preset spot of six, as grid.js makes one: { hash, spec }. */
export function presetItem({ board = ['Kc', '9d', '4h'], potType = 'srp', opener = 'BTN', defender = 'BB', tree = 'minimal', depth = 5, icm = undefined } = {}) {
  const made = presetSpot({ seated: 6, potType, opener, defender, street: 'flop', board, tree, depth, ...(icm ? { icm } : {}) }, labChart);
  const spec = itemSpec({ spec: made.spec, source: { kind: 'chart', ...labChart(made.spotKeys[0]).source, spotKeys: made.spotKeys } });
  return { hash: itemHash(spec), spec };
}

/**
 * What a solve could say of every decision of an item: mixes and values made of `seed`, each decision reached as often as the one
 * above it times the action between them. In the form of the solver child's answers.
 */
export function madeUpAnswers({ spec }, { seed = 1, mix = null } = {}) {
  let state = seed;
  const next = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
  const lines = flopLines(spec.spot);
  const freqs = (count) => {
    const raw = Array.from({ length: count }, () => 0.05 + next());
    const sum = raw.reduce((a, b) => a + b, 0);
    return raw.map((x) => x / sum);
  };
  const reach = [];
  const mixes = [];
  return lines.map((line, at) => {
    reach[at] = line.from < 0 ? 1 : reach[line.from] * mixes[line.from][line.by];
    mixes[at] = mix?.(line, at) ?? freqs(line.actions.length);
    const shown = reach[at] >= 0.001;
    const classes = shown ? ['AA', 'AKs', '72o'].map((cls) => ({ cls, combos: 3, share: 1 / 3, freq: freqs(line.actions.length).map((x) => Math.round(x * 1e4) / 1e4),
      ev: line.actions.map(() => Math.round((next() - 0.5) * 2e4) / 1e3) })) : [];
    return {
      node: { board: [...spec.spot.board], kind: 'decision', street: 'flop', player: line.player, pot: line.pot, toCall: line.toCall, commit: [...line.commit], base: line.base,
        actions: line.actions.map(({ kind, to }) => ({ kind, to, supported: true })), reached: shown, lineShare: Math.round(reach[at] * 1e6) / 1e6,
        overall: shown ? mixes[at].map((x) => Math.round(x * 1e4) / 1e4) : null, classes },
      extra: { classes: classes.map(({ cls }) => ({ cls, value: Math.round((next() - 0.5) * 2e4) / 1e3 })) },
    };
  });
}
export const madeUpItem = (item, options = {}) => makeItem(item.spec, { iterations: options.iterations ?? 120, gapShare: options.gapShare ?? 0.0028 }, madeUpAnswers(item, options));
/** A file of many items as its bytes say it is, right or wrong: `entries` are [hash, encoded content, the length it gives for it]. */
export function packFile(entries, { magic = 'P8LX', version = 1, count = entries.length, more = Buffer.alloc(0) } = {}) {
  const head = Buffer.alloc(12);
  head.write(magic, 0, 'latin1');
  head.writeUInt32LE(version, 4);
  head.writeUInt32LE(count, 8);
  const body = Buffer.concat([head, ...entries.flatMap(([hash, content, length = content.length]) => { const entry = Buffer.alloc(36); entry.write(hash, 0, 'hex'); entry.writeUInt32LE(length, 32); return [entry, content]; }), more]);
  return Buffer.concat([body, crypto.createHash('sha256').update(body).digest()]);
}
