// The multiway caps tables (coordinator ruling J4; icm-v1 #498 PR-B2b): how many seats may stay in the pot at each level
// (0 blinds, 1 open or isolation, 2 three-bet, 3 four-bet; an all-in after a four-bet uses the four-bet's cap).
// Versioned pure data: changing a value means a new table id. The table's id and hash go into the spec hash.
import { canonicalJson, sha256Hex } from './identity.js';

const TABLE_V1 = Object.freeze({
  id: 'v1',
  rows: Object.freeze([
    Object.freeze({ seats: [2, 6], caps: Object.freeze([3, 3, 3, 3]) }),
    Object.freeze({ seats: [7, 9], caps: Object.freeze([3, 3, 2, 2]) }),
  ]),
});

/** A caps table's content hash. */
export function capsTableHash(table) { return sha256Hex(canonicalJson(table)); }

// The caps table of a spec in prize money (#498 PR-B2b, the coordinator's ruling on the B10 time targets, DESIGN §8, §9): six seats
// keep two in the pot from the four-bet, where v1 keeps three. An end of three seats is what ICM pays most for (its order family),
// and six seats under v1 have the most of them (6 x 100BB: 2874 of 7604 ends; 286 of 4400 with this row), so v1 missed the ICM
// time targets there. A seat count without a row here takes v1's, so its spec, tree and hash are those of v1.
const TABLE_ICM_V1 = Object.freeze({
  id: 'icm-v1',
  rows: Object.freeze([
    Object.freeze({ seats: [6, 6], caps: Object.freeze([3, 3, 3, 2]) }),
  ]),
});

export const CAPS_TABLES = Object.freeze({ v1: TABLE_V1, 'icm-v1': TABLE_ICM_V1 });

/** Whether `table` has a row for `seats`. */
export const capsRowFor = (table, seats) => table.rows.some((r) => seats >= r.seats[0] && seats <= r.seats[1]);

/** The id of the caps table a spec takes when it names none: icm-v1 for a utility in prize money where it has a row, else v1. */
export const defaultCapsTable = (utilityKind, seats) => (utilityKind === 'icm' && capsRowFor(TABLE_ICM_V1, seats) ? 'icm-v1' : 'v1');

/** The four caps a table gives `seats`, cut to the number of seats (so the same tree has the same caps). */
export function capsFor(table, seats) {
  const row = table.rows.find((r) => seats >= r.seats[0] && seats <= r.seats[1]);
  if (!row) throw new RangeError(`caps table ${table.id} has no row for ${seats} seats`);
  return row.caps.map((cap) => Math.min(cap, seats));
}

/** The cap at `level`: a level above the four-bet (an all-in over it) uses the four-bet's cap. */
export const capAt = (caps, level) => caps[Math.min(level, 3)];
