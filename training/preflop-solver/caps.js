// The multiway caps tables (coordinator ruling J4): how many seats may stay in the pot at each level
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

// (A second table, icm-v1, kept six seats in prize money to two in the pot from the four-bet, [3, 3, 3, 2], while an end of three seats
// was too slow for the ICM time targets: #498 PR-B2b until #583. Results of it are found by their own spec hash alone, and a service since
// then asks for none. Its id stays its own: a new table takes another.)
export const CAPS_TABLES = Object.freeze({ v1: TABLE_V1 });

/** Whether `table` has a row for `seats`. */
export const capsRowFor = (table, seats) => table.rows.some((r) => seats >= r.seats[0] && seats <= r.seats[1]);

/** The four caps a table gives `seats`, cut to the number of seats (so the same tree has the same caps). */
export function capsFor(table, seats) {
  const row = table.rows.find((r) => seats >= r.seats[0] && seats <= r.seats[1]);
  if (!row) throw new RangeError(`caps table ${table.id} has no row for ${seats} seats`);
  return row.caps.map((cap) => Math.min(cap, seats));
}

/** The cap at `level`: a level above the four-bet (an all-in over it) uses the four-bet's cap. */
export const capAt = (caps, level) => caps[Math.min(level, 3)];
