// The result of a stopped preflop solve (DESIGN §4.7) and its bytes, pure.
import { canonicalJson } from './identity.js';
import { internal } from './errors.js';
import { ENCODING_VERSION, RESULT_SCHEMA } from './versions.js';

const MAGIC = 'PF5R';
export const BLOCKS = Object.freeze(['strategy', 'ownReach', 'cfMass', 'classValue']);

/**
 * The result arrays in the tree's order (edges x C, nodes x C) from the root part and the units' pages.
 * `root`: { S (its edges' strategy sums, part order), edgeList, nodeList, nodeOutputs }; `pages[u]`: the unit's page.
 */
export function gatherArrays(tree, C, root, pages) {
  const strategy = new Float64Array(tree.edges * C);
  const ownReach = new Float64Array(tree.nodes.length * C);
  const cfMass = new Float64Array(tree.nodes.length * C);
  const classValue = new Float64Array(tree.nodes.length * C);
  const place = (nodeIndexes, sums, outputs) => {
    let e = 0;
    nodeIndexes.forEach((k, j) => {
      const node = tree.nodes[k];
      const A = node.actions.length;
      for (let c = 0; c < C; c += 1) {
        let total = 0;
        for (let i = 0; i < A; i += 1) total += sums[(e + i) * C + c];
        for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = total > 0 ? sums[(e + i) * C + c] / total : 1 / A;
      }
      ownReach.set(outputs.ownReach.subarray(j * C, j * C + C), k * C);
      cfMass.set(outputs.cfMass.subarray(j * C, j * C + C), k * C);
      classValue.set(outputs.classValue.subarray(j * C, j * C + C), k * C);
      e += A;
    });
    if (e * C !== sums.length) throw internal('a part has another number of edges than its strategy sums');
  };
  place(root.nodeList, root.S, root.nodeOutputs);
  tree.units.forEach((unit, u) => place(unit.nodes, pages[u].strategySum, pages[u]));
  return {
    strategy, ownReach, cfMass, classValue,
  };
}

/** The result's bytes: magic, encoding version, the header's length and canonical JSON, then the Float64 LE blocks. */
export function encodeResult(result) {
  const header = {};
  for (const [key, value] of Object.entries(result)) if (!BLOCKS.includes(key)) header[key] = value;
  header.blocks = BLOCKS.map((name) => [name, result[name].length]);
  const text = new TextEncoder().encode(canonicalJson(header));
  const floats = BLOCKS.reduce((total, name) => total + result[name].length, 0);
  const out = new Uint8Array(4 + 4 + 4 + text.length + floats * 8);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i += 1) out[i] = MAGIC.charCodeAt(i);
  view.setUint32(4, ENCODING_VERSION, true);
  view.setUint32(8, text.length, true);
  out.set(text, 12);
  let at = 12 + text.length;
  for (const name of BLOCKS) {
    const block = result[name];
    for (let i = 0; i < block.length; i += 1) {
      view.setFloat64(at, block[i], true);
      at += 8;
    }
  }
  return out;
}

/** The inverse of encodeResult (for tests and the cache of PR-B). */
export function decodeResult(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== MAGIC || view.getUint32(4, true) !== ENCODING_VERSION) throw internal('not a preflop result');
  const length = view.getUint32(8, true);
  if (12 + length > bytes.length) throw internal('a preflop result shorter than its header');
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  let at = 12 + length;
  // The blocks the header names fill the rest exactly: checked before anything is allocated (a header may say anything).
  const blocks = header?.blocks;
  if (!Array.isArray(blocks) || !blocks.every((entry) => Array.isArray(entry) && entry.length === 2 && BLOCKS.includes(entry[0]) && Number.isSafeInteger(entry[1]) && entry[1] >= 0)
    || blocks.reduce((sum, [, count]) => sum + count * 8, 0) !== bytes.length - at) throw internal('a preflop result whose blocks are not its bytes');
  const result = { ...header };
  delete result.blocks;
  for (const [name, count] of blocks) {
    const block = new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
      block[i] = view.getFloat64(at, true);
      at += 8;
    }
    result[name] = block;
  }
  if (at !== bytes.length) throw internal('a preflop result has trailing bytes');
  if (result.schema !== RESULT_SCHEMA) throw internal('a preflop result of another schema');
  return result;
}
