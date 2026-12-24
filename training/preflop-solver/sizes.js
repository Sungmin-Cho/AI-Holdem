// The bet sizes table v1 (coordinator ruling J4): one size per spot, by the tree's deepest stack in big blinds.
// Opens and isolations are totals in chips (1 BB = 100); three-bets are multiples of the open (in or out of position
// against the opener, after the flop), four-bets multiples of the three-bet; every caller before adds one more bet.
// Versioned pure data: changing a value means a new table id. The table's hash goes into the tree and spec hashes.
//
// Sources (what was taken from each is in the design's source table; no number comes from a commercial solver):
//   - PokerStrategy.com glossary, "3-bet", https://www.pokerstrategy.com/glossary/3-bet_62/ (read 2026-12-22)
//   - PokerNews, "Small Opening Raises in Tourneys: When They Are and Aren't a Good Idea",
//     https://www.pokernews.com/strategy/small-opening-raises-in-tourneys-when-they-are-and-aren-t-a-19301.htm
//     (read 2026-12-22)
//   - this repository's policy sizing rule, training/policies/sizing.js (issue 143)
import { canonicalJson, sha256Hex } from './identity.js';

const TABLE_V1 = Object.freeze({
  id: 'v1',
  bands: Object.freeze([
    Object.freeze({ upToBb: 25, open: 200, sbOpen: 250, iso: 300, threeBetIp: 2.5, threeBetOop: 3.0, fourBet: 2.2 }),
    Object.freeze({ upToBb: 50, open: 210, sbOpen: 300, iso: 350, threeBetIp: 3.0, threeBetOop: 3.5, fourBet: 2.2 }),
    Object.freeze({ upToBb: null, open: 230, sbOpen: 300, iso: 400, threeBetIp: 3.0, threeBetOop: 4.0, fourBet: 2.3 }),
  ]),
  allInShare: 0.4, // a raise of at least this share of the effective stack is dropped for the all-in
});

export const SIZE_TABLES = Object.freeze({ v1: TABLE_V1 });

/** A sizes table's content hash. */
export function sizesTableHash(table) { return sha256Hex(canonicalJson(table)); }

/** The band of `table` for a tree whose deepest stack is `deepestChips` (whole chips, 1 BB = 100). */
export function sizesFor(table, deepestChips) {
  return table.bands.find((band) => band.upToBb === null || deepestChips <= band.upToBb * 100);
}
