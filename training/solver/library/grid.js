// What the library solves (#577, pure): the configurations (a preflop situation, a depth, a tree and a utility, each over
// the same flops), and the bundles of them a user has solved. All of it is committed: an item of a bundle is told by its
// place here and by nothing on a disk.
import { presetSpot } from '../presets.js';
import { FLOP_SETS } from './flop-sets.js';
import { itemHash, itemSpec } from './item.js';

const frozen = (value) => {
  if (value !== null && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
};
const PRIZES = Object.freeze([5000, 3000, 2000]);
const SITUATIONS = Object.freeze({
  'btn-bb-srp': { name: 'BTN 대 BB 싱글레이즈', potType: 'srp', opener: 'BTN', defender: 'BB' },
  'sb-bb-srp': { name: 'SB 대 BB 싱글레이즈', potType: 'srp', opener: 'SB', defender: 'BB' },
  'btn-bb-3bp': { name: 'BTN 대 BB 3벳', potType: '3bp', opener: 'BTN', defender: 'BB' },
  'co-btn-3bp': { name: 'CO 대 BTN 3벳', potType: '3bp', opener: 'CO', defender: 'BTN' },
});
// [situation, depth, tree, prizes, seconds, GiB]: the last two are what one flop (K94 of three suits) took on this
// project's reference machine (an Apple M-series with five performance cores), to say how long a bundle may take and
// what it needs. They decide nothing: what fits is asked of the machine itself, flop by flop.
const ROWS = [
  ['btn-bb-srp', 10, 'light', false, 6.7, 0.9], ['btn-bb-srp', 20, 'light', false, 36.3, 2.0],
  ['btn-bb-srp', 40, 'light', false, 62.7, 3.6], ['btn-bb-srp', 100, 'light', false, 68, 4.7],
  ['sb-bb-srp', 20, 'light', false, 37.1, 1.9], ['sb-bb-srp', 40, 'light', false, 53.8, 3.4], ['sb-bb-srp', 100, 'light', false, 72.2, 4.5],
  ['btn-bb-3bp', 20, 'light', false, 1.1, 0.4], ['btn-bb-3bp', 40, 'light', false, 5.9, 0.7],
  ['btn-bb-3bp', 60, 'light', false, 22.3, 1.5], ['btn-bb-3bp', 100, 'light', false, 49.1, 2.5],
  ['co-btn-3bp', 20, 'light', false, 0.7, 0.3], ['co-btn-3bp', 40, 'light', false, 3.5, 0.5],
  ['co-btn-3bp', 60, 'light', false, 14.3, 0.8], ['co-btn-3bp', 100, 'light', false, 23.3, 1.0],
  ['btn-bb-srp', 20, 'light', true, 124.1, 2.0], ['btn-bb-srp', 40, 'light', true, 283, 3.6],
  ['btn-bb-srp', 20, 'standard', false, 130.1, 5.6], ['sb-bb-srp', 20, 'standard', false, 126.5, 5.8],
];
/** Every configuration: { id, name (what a user reads), situation, seated, potType, opener, defender, depth, tree, icm (or null), reference: { seconds, gib } }. */
export const CONFIGS = frozen(ROWS.map(([situation, depth, tree, prizes, seconds, gib]) => ({
  id: `${situation}-${depth}-${tree}${prizes ? '-icm' : ''}`, situation, seated: 6, ...SITUATIONS[situation], depth, tree,
  name: `${SITUATIONS[situation].name} ${depth}BB ${tree}${prizes ? ' 토너먼트(ICM)' : ''}`,
  // A tournament of six with the same stacks that pays three.
  icm: prizes ? { stacks: Array(6).fill(depth), payouts: [...PRIZES] } : null,
  reference: { seconds, gib },
})));
const ids = (keep) => CONFIGS.filter(keep).map((config) => config.id);
const BASE = ids((config) => config.icm === null && config.tree === 'light');
/**
 * The bundles in the order they are offered: the base, then what may be added to it. `sets` are the flop sets of a bundle from
 * small to large, each one the beginning of the next. `after`: what a bundle goes on from (its time is said without that).
 */
export const BUNDLES = frozen([
  { id: 'base', name: '기본', configs: BASE, sets: ['fs1-25', 'fs1-49'], after: null },
  { id: 'icm-20', name: '토너먼트(ICM) 20BB', configs: ids((config) => config.icm !== null && config.depth === 20), sets: ['fs1-25', 'fs1-49'], after: null },
  { id: 'icm-40', name: '토너먼트(ICM) 40BB', configs: ids((config) => config.icm !== null && config.depth === 40), sets: ['fs1-25', 'fs1-49'], after: null },
  { id: 'standard-20', name: '큰 트리(standard) 20BB', configs: ids((config) => config.tree === 'standard'), sets: ['fs1-25', 'fs1-49'], after: null },
  { id: 'base-95', name: '기본을 플랍 95개로 늘리기', configs: BASE, sets: ['fs1-25', 'fs1-49', 'fs1-95'], after: 'base' },
]);
// What the boards of a set take together over that many times K94, measured on three configurations: from this to that.
const SPREAD = Object.freeze([0.9, 1.15]);

export const configOf = (id) => CONFIGS.find((config) => config.id === id) ?? null;
export const bundleOf = (id) => BUNDLES.find((bundle) => bundle.id === id) ?? null;

/**
 * The spot of a configuration on a flop (three cards in its normal form, as the sets name them), as the lab's own preset makes
 * it (presets.js presetSpot, with the same `chartOf`): { spec, context, spotKeys, source }. `source` is the chart its ranges
 * come from.
 */
export function configSpot(config, flop, chartOf) {
  const { seated, potType, opener, defender, depth, tree, icm } = config;
  const made = presetSpot({ seated, potType, opener, defender, street: 'flop', board: flop.match(/../g), tree, depth,
    ...(icm === null ? {} : { icm: { stacks: [...icm.stacks], payouts: [...icm.payouts] } }) }, chartOf);
  return { ...made, source: { kind: 'chart', ...chartOf(made.spotKeys[0]).source, spotKeys: [...made.spotKeys] } };
}

/**
 * The items of a bundle in the order they are solved: { hash, spec, config, flop, set, work }. Every configuration has its
 * smallest set solved before any has its next, so that a run that was cut short still leaves whole sets. `set` is the smallest
 * set the flop is in, `work` about how long it takes, in the reference machine's seconds.
 */
export function bundleItems(bundle, chartOf) {
  const out = [];
  let from = 0;
  for (const set of bundle.sets) {
    const flops = FLOP_SETS[set].slice(from).map(([flop]) => flop);
    from = FLOP_SETS[set].length;
    for (const id of bundle.configs) {
      const config = configOf(id);
      for (const flop of flops) {
        const { spec, source } = configSpot(config, flop, chartOf);
        const item = itemSpec({ spec, source });
        out.push(Object.freeze({ hash: itemHash(item), spec: item, config: id, flop, set, work: config.reference.seconds }));
      }
    }
  }
  return out;
}

/**
 * What a bundle comes to on the reference machine: { items, hours: [least, most], gib } — of what it adds to the bundle it goes
 * on from — and the most memory one of its items took.
 */
export function bundleReference(bundle) {
  const size = (one) => FLOP_SETS[one.sets[one.sets.length - 1]].length;
  const configs = bundle.configs.map(configOf);
  const flops = size(bundle) - (bundle.after === null ? 0 : size(bundleOf(bundle.after)));
  const seconds = configs.reduce((sum, config) => sum + config.reference.seconds, 0) * flops;
  return { items: configs.length * flops, hours: SPREAD.map((share) => share * seconds / 3600), gib: Math.max(...configs.map((config) => config.reference.gib)) };
}
