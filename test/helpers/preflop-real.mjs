// The real all-in tables for the opt-in acceptance runs of the preflop solver (#498 PR-A, DESIGN §4.10 B9, B10, B12;
// §8). The pair table is committed; the 19.7 MB three-way table is not (build it with tools/build-allin-tables.js and
// point PF_ALLIN3_FILE at it, as for test/pushfold-indep-real.test.js). Both are checked against the committed pins.
import fs from 'node:fs';
import { openAllin2, openAllin3 } from '../../training/pushfold/allin-tables.js';
import { pairSource, tripleSource } from '../../training/pushfold/pf-source.js';
import { buildIndependentModel, modelSnapshot } from '../../training/pushfold/pf-model.js';
import { independentModel, jointModel } from '../../training/preflop-solver/model.js';

export const TRIPLE_FILE = process.env.PF_ALLIN3_FILE ?? null;
const data = (name) => new URL(`../../training/data/${name}`, import.meta.url);
const pinOf = (name) => fs.readFileSync(data(name), 'utf8').split(/\s+/)[0];
export const PAIR_PIN = pinOf('allin2-v1.sha256');
export const TRIPLE_PIN = pinOf('allin3-v1.sha256');

/** The model kind of a table of `seats`, and what the admission reads before any table: estimatePreflopBytes's descriptor. */
export function realDescriptor(seats) {
  const kind = seats === 2 ? 'joint2' : seats === 3 ? 'joint3' : 'independent';
  return {
    kind,
    classes: 169,
    source: 'tables',
    triple: true,
    tableBytes: { pair: fs.statSync(data('allin2-v1.bin')).size, triple: seats >= 3 ? fs.statSync(TRIPLE_FILE).size : 0 },
  };
}

/** The opened tables (the triple one only when asked). */
export function realTables({ triple = true } = {}) {
  const pairTable = openAllin2(fs.readFileSync(data('allin2-v1.bin')), PAIR_PIN);
  const tripleTable = triple ? openAllin3(fs.readFileSync(TRIPLE_FILE), TRIPLE_PIN) : null;
  return { pairTable, tripleTable };
}

/** The model of a table of `seats` from the real tables (`shared`: its large arrays on shared memory, for workers). */
export function realModel(seats, { shared = false } = {}) {
  const { pairTable, tripleTable } = realTables({ triple: seats >= 3 });
  if (seats === 2) return jointModel(2, { pair: pairSource(pairTable) }, { pair: PAIR_PIN });
  if (seats === 3) return jointModel(3, { pair: pairSource(pairTable), triple: tripleSource(tripleTable) }, { pair: PAIR_PIN, triple: TRIPLE_PIN }, { shared });
  return realIndependent({ pairTable, tripleTable })(shared);
}

/**
 * A maker of independent-seats models (shared or not) from one snapshot of P2's model of the real tables; `icm`: models
 * made for ICM (#498 PR-B2b), which keep the snapshot's ordering rows.
 */
export function realIndependent({ pairTable, tripleTable } = realTables(), { icm = false } = {}) {
  const snapshot = modelSnapshot(buildIndependentModel({ pairTable, tripleTable }), true);
  return (shared) => independentModel(snapshot, { pair: PAIR_PIN, triple: TRIPLE_PIN }, { shared, icm });
}
