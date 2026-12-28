// EQR (equity realization) tables for flop end states (DESIGN §4.5). A flop end state's pot is shared by
// realized equity instead of raw showdown equity: R[class] scales a seat's equity by its position among the seats in
// the pot and a playability term of its class, more so the more chips are behind (the SPR band).
//
// Table v1 is uncalibrated (coordinator ruling Q2: position coefficient 0.10). It is versioned pure data; its hash
// covers the definition and every R value it builds, so two tables that differ only in a number have different hashes.
// Only + - * / are used to build R (no pow, exp or log, whose results may differ between engines).
//
// Table v2 (#498 PR-C2, DESIGN §14.3) is calibrated: a grid of whole thousandths fitted to heads-up flop solves of the lab
// (eqr-v2.js), with what was not measured filled in here and marked. v1 stays as it was: a spec that names no table is v1's.
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { canonicalJson, float64Le, sha256Hex } from './identity.js';
import { invalid } from './errors.js';
import { EQR_V2 } from './eqr-v2.js';

const RANKS = '23456789TJQKA';
export const SPR_BOUNDS = Object.freeze([0.5, 1, 2, 4, 7, 12]); // seven bands; a boundary value is in the upper band
export const SPR_MID = Object.freeze([0.3, 0.75, 1.5, 3, 5.5, 9.5, 17]);
export const POT_TYPES = Object.freeze(['limped', 'raised', '3bet', '4bet']); // the tree level at the flop end state
export const RELS = Object.freeze([0, 0.5, 1]); // rank in the postflop order among the seats in the pot / (seats - 1)
const PLAYERS = Object.freeze([2, 3]);

const DEFINITION_V1 = Object.freeze({
  id: 'v1',
  status: 'uncalibrated',
  axes: Object.freeze(['players', 'potType', 'sprBand', 'rel', 'class']),
  spr: 'min-behind-over-pot',
  sprBands: SPR_BOUNDS,
  sprMid: SPR_MID,
  rule: 'eqr1',
  position: 0.10,
  play: Object.freeze({ suited: 0.05, offsuit: -0.05, gap1: 0.03, gap2: 0.02, gap3: 0.01, wideNoAce: -0.03 }),
  normalize: Object.freeze({ two: 'proportional', three: 'additive' }),
  classes: 'holdem-169',
});

/** The playability term of a 169 class name under the rule's coefficients. */
export function playOf(name, play) {
  const hi = RANKS.indexOf(name[0]);
  const lo = RANKS.indexOf(name[1]);
  if (hi === lo) return 0;
  const gap = hi - lo;
  let x = name[2] === 's' ? play.suited : play.offsuit;
  if (gap === 1) x += play.gap1;
  else if (gap === 2) x += play.gap2;
  else if (gap === 3) x += play.gap3;
  else if (gap > 4 && hi !== 12) x += play.wideNoAce;
  return x;
}

const gridIndex = (players, potType, band, rel, cls, classes) => ((((players - 2) * POT_TYPES.length + potType) * SPR_MID.length + band) * RELS.length + rel) * classes + cls;

// The bounds of a grid's rows in thousandths: of two seats, and of three (whose bound above keeps the clipping lists of ICM
// within CLIP_CELLS_MAX for any table inside it: DESIGN §14.3.5).
const GRID_BOUNDS = Object.freeze({ two: Object.freeze([250, 4000]), three: Object.freeze([500, 1070]) });
const half = (x) => Math.floor(x + 0.5);

/**
 * A table of measured cells: definition.grid is [{ potType, band, two: [row, row], three: [row, row] }], each row a whole number of
 * thousandths per class, out of position first. A band of a pot type that was not measured takes the rows of the nearest one that was:
 * a deeper one as they are, a shallower one drawn towards 1 as v1's rule does (nothing behind is a showdown). The middle seat of three has the
 * mean of the two. `filled[potType * bands + band]` is 1 for a band that was not measured.
 */
function buildGrid(definition) {
  const { grid, classes: named } = definition;
  const classes = named === 'holdem-169' ? HAND_CLASSES.length : named;
  if (!Number.isInteger(classes) || classes < 1 || classes > 169) throw invalid('a grid has 1 to 169 classes');
  const bands = SPR_MID.length;
  if (!Array.isArray(grid)) throw invalid('a grid is a list of measured cells');
  const at = new Map();
  for (const cell of grid) {
    if (!Number.isInteger(cell?.potType) || !Number.isInteger(cell.band) || !(cell.potType >= 0 && cell.potType < POT_TYPES.length && cell.band >= 0 && cell.band < bands)) throw invalid('a measured cell names its pot type and band');
    if (at.has(cell.potType * bands + cell.band)) throw invalid('a cell is measured once');
    for (const [name, [low, high]] of Object.entries(GRID_BOUNDS)) {
      const rows = cell[name];
      if (!Array.isArray(rows) || rows.length !== 2 || rows.some((row) => !Array.isArray(row) || row.length !== classes || !row.every((x) => Number.isInteger(x) && x >= low && x <= high))) throw invalid(`the ${name}-seat rows of a cell are whole thousandths from ${low} to ${high}`);
    }
    at.set(cell.potType * bands + cell.band, cell);
  }
  const R = new Float64Array(PLAYERS.length * POT_TYPES.length * bands * RELS.length * classes);
  const filled = new Uint8Array(POT_TYPES.length * bands);
  const share = (band) => SPR_MID[band] / (SPR_MID[band] + 1);
  let rMax = -Infinity;
  for (let potType = 0; potType < POT_TYPES.length; potType += 1) {
    const measured = [...at.values()].filter((cell) => cell.potType === potType).map(({ band }) => band).sort((a, b) => a - b);
    if (measured.length === 0) throw invalid('every pot type has a measured band');
    for (let band = 0; band < bands; band += 1) {
      let from = measured[0];
      for (const one of measured) if (Math.abs(one - band) < Math.abs(from - band)) from = one;
      const cell = at.get(potType * bands + from);
      if (from !== band) filled[potType * bands + band] = 1;
      const read = (x) => (from <= band ? x : half(1000 + ((x - 1000) * share(band)) / share(from)));
      for (const players of PLAYERS) {
        const rows = players === 2 ? cell.two : cell.three;
        for (let cls = 0; cls < classes; cls += 1) {
          const out = read(rows[0][cls]);
          const ip = read(rows[1][cls]);
          [out, half((out + ip) / 2), ip].forEach((x, rel) => {
            R[gridIndex(players, potType, band, rel, cls, classes)] = x / 1000;
            if (players === 3 && x / 1000 > rMax) rMax = x / 1000;
          });
        }
      }
    }
  }
  return { classes, R, rMax, filled };
}

/**
 * Build a resolved table from a definition: { id, status, ..., classes: 'holdem-169' } for the 169 classes, or
 * { ..., classes: C, playByClass: [C numbers] } for a synthetic model of C classes. Returns
 * { id, status, definition, classes, R (Float64Array over the axes), minThreeShare, hash }. A definition of `rule: 'grid'` is a
 * table of measured cells (buildGrid; `classes: C` for a synthetic one) and also gives `filled` and `carried` (its three-seat rows are heads-up's).
 */
export function buildEqrTable(definition) {
  if (definition === null || typeof definition !== 'object') throw invalid('an EQR definition is an object');
  const { id, status, position } = definition;
  if (typeof id !== 'string' || id === '' || id === 'none') throw invalid('an EQR table has an id other than none');
  if (typeof status !== 'string' || status === '') throw invalid('an EQR table has a status');
  if (definition.rule === 'grid') {
    const { classes, R, rMax, filled } = buildGrid(definition);
    return Object.freeze({
      id, status, definition, classes, R, minThreeShare: (1 - rMax) / 3, hash: sha256Hex(canonicalJson(definition), float64Le(R)), filled, carried: true,
    });
  }
  if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position >= 0.5) throw invalid('the position coefficient is in [0, 0.5)');
  let plays;
  if (definition.classes === 'holdem-169') {
    plays = HAND_CLASSES.map((name) => playOf(name, definition.play));
  } else {
    if (!Number.isInteger(definition.classes) || definition.classes < 1 || definition.classes > 169) throw invalid('a synthetic EQR table has 1 to 169 classes');
    if (!Array.isArray(definition.playByClass) || definition.playByClass.length !== definition.classes) throw invalid('a synthetic EQR table has one play term per class');
    plays = [...definition.playByClass];
  }
  if (plays.some((x) => typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) >= 0.5)) throw invalid('a play term is a number in (-0.5, 0.5)');
  const classes = plays.length;
  const R = new Float64Array(PLAYERS.length * POT_TYPES.length * SPR_MID.length * RELS.length * classes);
  let rMax = -Infinity;
  for (const players of PLAYERS) {
    for (let potType = 0; potType < POT_TYPES.length; potType += 1) {
      for (let band = 0; band < SPR_MID.length; band += 1) {
        const spr = SPR_MID[band];
        const g = spr / (spr + 1);
        for (let rel = 0; rel < RELS.length; rel += 1) {
          const pos = (RELS[rel] - 0.5) * 2 * position;
          for (let cls = 0; cls < classes; cls += 1) {
            const r = 1 + g * (pos + plays[cls]);
            R[gridIndex(players, potType, band, rel, cls, classes)] = r;
            if (players === 3 && r > rMax) rMax = r;
          }
        }
      }
    }
  }
  const hash = sha256Hex(canonicalJson(definition), float64Le(R));
  return Object.freeze({
    id, status, definition, classes, R, minThreeShare: (1 - rMax) / 3, hash,
  });
}

/** A table's content hash computed again (a resolved table carries it; checkTables compares). */
export const eqrTableHash = (table) => sha256Hex(canonicalJson(table.definition), float64Le(table.R));

let held = null;
let heldV2 = null;
/** The product tables by id (built once). */
export const PRODUCT_EQR = Object.freeze({
  v1: () => {
    if (held === null) held = buildEqrTable(DEFINITION_V1);
    return held;
  },
  v2: () => {
    if (heldV2 === null) heldV2 = buildEqrTable(gridDefinition(EQR_V2));
    return heldV2;
  },
});

/** The definition of a calibrated table from its cells and where they come from (eqr-v2.js; the calibration's own tables too). */
export function gridDefinition({ id, status, cells, source }) {
  return {
    id, status, axes: DEFINITION_V1.axes, spr: DEFINITION_V1.spr, sprBands: SPR_BOUNDS, sprMid: SPR_MID, rule: 'grid', normalize: DEFINITION_V1.normalize, classes: 'holdem-169', grid: cells, source,
  };
}
export const EQR_DEFINITION_V1 = DEFINITION_V1;

/**
 * The SPR band of a flop end state: pot P (live chips of every seat plus the ante), behind B (the least live stack
 * left among the seats in the pot). Integer comparisons: spr < bound exactly when B * 2 < (bound * 2) * P.
 */
export function sprBand(behind, pot) {
  if (!Number.isInteger(behind) || !Number.isInteger(pot) || behind < 0 || pot <= 0) throw invalid('the SPR takes whole chips');
  let band = 0;
  for (const bound of SPR_BOUNDS) if (behind * 2 >= bound * 2 * pot) band += 1;
  return band;
}

/** R of a class: `rel` is the index into RELS, `potType` the index into POT_TYPES. */
export const realization = (table, players, potType, band, rel, cls) => table.R[gridIndex(players, potType, band, rel, cls, table.classes)];

/** The continuous rule at a given SPR (for the limit test, B7): 1 + spr/(spr+1) * (pos + play). */
export function continuousR(spr, relValue, position, play) {
  return 1 + (spr / (spr + 1)) * ((relValue - 0.5) * 2 * position + play);
}

/** Two seats: the share of the seat with equity e and realization ra against rb (proportional). */
export function twoShare(e, ra, rb) {
  if (e === 0) return 0;
  return (e * ra) / (e * ra + (1 - e) * rb);
}

/** Three seats: additive normalization, sum 1 (a share may fall slightly below 0). */
export function threeShare(ei, ri, sumER) {
  return ei * ri + (1 - sumER) / 3;
}
