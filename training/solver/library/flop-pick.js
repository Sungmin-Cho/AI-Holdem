// How the library's flops were picked (#577, pure): a few flops with weights that stand for all 1,755. The rule looks at the
// cards alone, never at a situation, a range or a solve, so every configuration uses the same flops. Its result is committed
// (flop-sets.js, made by `node tools/solver-library.js flop-sets`); nothing picks flops while the library is used.
//
// Each flop is a point (`features`), and two flops are alike by a kernel of their distance and of the groups they share
// (`marks`). Flops are added one by one, each time the one that brings the weighted few closest to all the flops together
// (the distance of the two kernel means), and the weights are fitted anew after every one. So the first 25 of 49 are the 25.
//
// The numbers below were chosen on one small game and checked on others: they are not tuned further. A change to any of them is
// another set, with another name.
const RANKS = '23456789TJQKA';
const SCALE = 0.6;
const SHARED = 0.1;
const FIT_ROUNDS = 3000;
export const PPM = 1_000_000;

/** What a flop looks like: ranks from high to low, its suits, its pair, and the straights it allows. */
export function shapeOf({ cards }) {
  const [a, b, c] = cards.map((card) => ({ rank: RANKS.indexOf(card[0]), suit: card[1] })).sort((x, y) => y.rank - x.rank);
  const suits = new Set([a.suit, b.suit, c.suit]).size;
  const suit = suits === 1 ? 'mono' : suits === 2 ? 'two' : 'rainbow';
  const pair = a.rank === c.rank ? 'trips' : a.rank === b.rank || b.rank === c.rank ? 'pair' : 'none';
  // Which two cards share a suit: high and middle, high and low, middle and low.
  const suited = suit !== 'two' ? null : a.suit === b.suit ? 'hm' : a.suit === c.suit ? 'hl' : 'ml';
  const held = new Set([a.rank, b.rank, c.rank]);
  // Of the ten straights, those that need two cards more (made) and three (draws).
  let made = 0;
  let draws = 0;
  for (let low = -1; low <= 8; low += 1) {
    let hit = 0;
    for (let i = 0; i < 5; i += 1) if (held.has(low + i === -1 ? 12 : low + i)) hit += 1;
    if (hit === 3) made += 1; else if (hit === 2) draws += 1;
  }
  return { ranks: [a.rank, b.rank, c.rank], suit, pair, suited, made, draws };
}

function features({ ranks, suit, pair, suited, made, draws }) {
  const [high, middle, low] = ranks;
  return [
    1.2 * (high / 12), 1.0 * (middle / 12), 0.8 * (low / 12),
    high === 12 ? 0.5 : 0, high === 11 ? 0.4 : 0, high === 10 ? 0.3 : 0,
    suit === 'mono' ? 0.9 : 0, suit === 'two' ? 0.6 : 0, suit === 'rainbow' ? 0.6 : 0,
    suited === 'hm' ? 0.2 : 0, suited === 'hl' ? 0.2 : 0, suited === 'ml' ? 0.2 : 0,
    pair !== 'none' ? 0.9 : 0, pair === 'trips' ? 0.6 : 0, pair === 'pair' && high === middle ? 0.3 : 0,
    0.35 * Math.min(made, 3) / 1.5, 0.1 * Math.min(draws, 6) / 2,
  ];
}
const highGroup = (rank) => (rank === 12 ? 0 : rank === 11 ? 1 : rank === 10 ? 2 : rank >= 8 ? 3 : 4);
function marks({ ranks, suit, pair, made }) {
  const paired = pair === 'none' ? 0 : 1;
  return [suit, paired, highGroup(ranks[0]), `${suit} ${paired}`, Math.floor(ranks[1] / 3), Math.min(made, 3)];
}

function kernelOf(flops) {
  const shapes = flops.map(shapeOf);
  const points = shapes.map(features);
  const groups = shapes.map(marks);
  const n = flops.length;
  const kernel = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i += 1) for (let j = i; j < n; j += 1) {
    let square = 0;
    for (let t = 0; t < points[i].length; t += 1) square += (points[i][t] - points[j][t]) ** 2;
    let value = Math.exp(-Math.sqrt(square) / SCALE);
    for (let g = 0; g < groups[i].length; g += 1) if (groups[i][g] === groups[j][g]) value += SHARED;
    kernel[i][j] = value;
    kernel[j][i] = value;
  }
  return kernel;
}

/** Weights that add up to 1 as whole millionths that add up to PPM: what rounding leaves over goes to the largest. */
function inMillionths(weights) {
  const out = weights.map((weight) => Math.round(weight * PPM));
  let largest = 0;
  for (let i = 1; i < out.length; i += 1) if (weights[i] > weights[largest]) largest = i;
  out[largest] += PPM - out.reduce((sum, x) => sum + x, 0);
  return out;
}

/**
 * The flops picked of `flops` (flops.js allFlops), for each number of them in `sizes`: { [size]: [[id, millionths], ...] } in
 * the order they were picked.
 */
export function pickFlops(flops, sizes) {
  const n = flops.length;
  const kernel = kernelOf(flops);
  const all = flops.reduce((sum, flop) => sum + flop.count, 0);
  const mean = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    for (let j = 0; j < n; j += 1) sum += kernel[i][j] * flops[j].count;
    mean[i] = sum / all;
  }
  const picks = [];
  let weights = [];
  const field = new Float64Array(n); // what the weighted few give at every flop
  // Weight is moved from the pick that has too much of it to the one that has too little until neither is.
  const fit = () => {
    const m = picks.length;
    const slope = picks.map((p) => { let sum = -mean[p]; for (let b = 0; b < m; b += 1) sum += kernel[p][picks[b]] * weights[b]; return sum; });
    for (let round = 0; round < FIT_ROUNDS; round += 1) {
      let low = 0;
      let high = -1;
      for (let a = 0; a < m; a += 1) {
        if (slope[a] < slope[low]) low = a;
        if (weights[a] > 0 && (high < 0 || slope[a] > slope[high])) high = a;
      }
      if (high < 0 || slope[high] - slope[low] < 1e-10) break;
      const [to, from] = [picks[low], picks[high]];
      const step = Math.min(weights[high], (slope[high] - slope[low]) / (kernel[to][to] + kernel[from][from] - 2 * kernel[to][from]));
      weights[low] += step;
      weights[high] -= step;
      for (let a = 0; a < m; a += 1) slope[a] += step * (kernel[picks[a]][to] - kernel[picks[a]][from]);
    }
  };
  const out = {};
  while (picks.length < Math.max(...sizes)) {
    let best = -1;
    let bestGain = -Infinity;
    let bestStep = 0;
    let self = 0;
    let cross = 0;
    for (let b = 0; b < picks.length; b += 1) { self += weights[b] * field[picks[b]]; cross += weights[b] * mean[picks[b]]; }
    for (let i = 0; i < n; i += 1) {
      if (picks.includes(i)) continue;
      // How much closer the few come with a share `step` of the weight given to this one, at the best share.
      let step = 1;
      let gain = 2 * mean[i] - kernel[i][i];
      if (picks.length > 0) {
        const curve = self + kernel[i][i] - 2 * field[i];
        const slope = self - cross - field[i] + mean[i];
        step = Math.max(0, Math.min(1, slope / curve));
        gain = 2 * step * slope - step * step * curve;
      }
      if (gain > bestGain + (picks.length > 0 ? 1e-15 : 0)) { bestGain = gain; best = i; bestStep = step; }
    }
    weights = weights.map((weight) => weight * (1 - bestStep));
    weights.push(bestStep);
    picks.push(best);
    fit();
    field.fill(0);
    for (let i = 0; i < n; i += 1) for (let b = 0; b < picks.length; b += 1) field[i] += weights[b] * kernel[i][picks[b]];
    if (sizes.includes(picks.length)) {
      const whole = inMillionths(weights);
      out[picks.length] = picks.map((p, a) => [flops[p].id, whole[a]]);
    }
  }
  return out;
}
