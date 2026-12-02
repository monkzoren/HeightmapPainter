// Wind-blown dune field: a Werner (1995) sand-slab cellular model.
//
// Sand is stored as integer slabs on a periodic grid (so the result tiles).
// Each event picks a cell, lifts a slab (unless the cell is in the lee of a
// crest), and hops it downwind until it sticks: always in a wind shadow,
// otherwise with a higher chance on sand than on bare ground. Slopes steeper
// than the angle of repose avalanche. Nothing in this is shaped by hand: slip
// faces, sharp crests, Y-junctions, and barchans where sand is scarce all
// emerge from those rules.

import { mulberry } from './noise';

export interface DuneOptions {
  /** Grid size (periodic, square; rounded to a power of two). */
  n: number;
  /** Mean sand depth in slabs (≈ 2 barchans … 8+ transverse ridges). */
  sand: number;
  /** Simulation length in sweeps (events per cell). */
  sweeps: number;
  /** 0 = steady wind; up to 1 = winds from a wider arc (bends crests, makes linear dunes). */
  spread: number;
  seed: number;
}

/** One slab = 1/3 of a cell, so a 2-slab step is ~34° (angle of repose) and the 15° shadow drops 0.8 slab per cell. */
export const SLAB = 1 / 3;
const SHADOW = Math.tan((15 * Math.PI) / 180) / SLAB;
const HOP = 5, P_SAND = 0.6, P_BARE = 0.4;

export function duneField(o: DuneOptions, prog?: (f: number) => void): Float32Array {
  // power-of-two grid: wrapping is a bit mask
  const S = Math.max(4, Math.round(Math.log2(o.n))), N = 1 << S, M = N - 1, NN = N * N, rand = mulberry(o.seed);
  const h = new Int32Array(NN);
  // patchy start: with a low supply there really is bare ground between dunes
  for (let i = 0; i < NN; i++) h[i] = Math.max(0, Math.round(o.sand * 2 * rand() - 0.3));
  const shadow = new Uint8Array(NN);

  const computeShadow = () => {
    for (let y = 0; y < N; y++) {
      const row = y * N;
      let m = -1e9;
      // two passes round the row so the periodic wrap is respected
      for (let k = 0; k < 2 * N; k++) {
        const x = k & M;
        m = Math.max(m, h[row + ((x - 1) & M)]) - SHADOW;
        if (k >= N) shadow[row + x] = h[row + x] < m - 1e-6 ? 1 : 0;
      }
    }
  };

  // avalanche neighbours: orthogonal (2 slabs) and diagonal (3 slabs ≈ the same angle)
  const NX = [1, -1, 0, 0, 1, 1, -1, -1], NY = [0, 0, 1, -1, 1, -1, 1, -1], TH = [2, 2, 2, 2, 3, 3, 3, 3];
  const nb = (i: number, q: number) => (((i >> S) + NY[q]) & M) * N + (((i & M) + NX[q]) & M);
  const slideDown = (i: number) => {
    for (let guard = 0; guard < 400; guard++) {
      let best = -1, bestD = 0;
      for (let q = 0; q < 8; q++) {
        const j = nb(i, q), d = h[i] - h[j] - TH[q];
        if (d > bestD) { bestD = d; best = j; }
      }
      if (best < 0) return;
      h[i]--; h[best]++; i = best;
    }
  };
  const slideIn = (i: number) => {
    // a slab was lifted at i: upslope neighbours may now be too steep and slide into it
    for (let guard = 0; guard < 400; guard++) {
      let best = -1, bestD = 0;
      for (let q = 0; q < 8; q++) {
        const j = nb(i, q), d = h[j] - h[i] - TH[q];
        if (d > bestD) { bestD = d; best = j; }
      }
      if (best < 0) return;
      h[best]--; h[i]++; i = best;
    }
  };

  // spread > 0: the wind alternates between two directions either side of the mean,
  // which turns transverse ridges into long linear (seif) dunes as it grows
  const half = o.spread * 1.4; // up to ~80° either side: > 45° gives linear dunes
  const hops = [[HOP, 0], [Math.max(1, Math.round(HOP * Math.cos(half))), Math.round(HOP * Math.sin(half))], [Math.max(1, Math.round(HOP * Math.cos(half))), -Math.round(HOP * Math.sin(half))]];
  const total = Math.round(o.sweeps * NN), chunk = Math.max(1, NN >> 2);
  // average the surface over the last stretch: dunes barely move in that time,
  // but the slab-by-slab noise averages out (smooth slopes, crests stay sharp)
  const avgFrom = total - Math.min(total >> 1, Math.round(24 * NN));
  const acc = new Float32Array(NN);
  let samples = 0;
  computeShadow();
  for (let e = 0; e < total; e++) {
    if (e % chunk === 0) {
      computeShadow();
      if (prog && e % (chunk * 8) === 0) prog(e / total);
      if (e >= avgFrom) { for (let i = 0; i < NN; i++) acc[i] += h[i]; samples++; }
    }
    const i = (rand() * NN) | 0;
    if (h[i] <= 0 || shadow[i]) continue;
    h[i]--;
    slideIn(i);
    const hv = o.spread > 0 ? hops[rand() < 0.5 ? 1 : 2] : hops[0], dx = hv[0], dy = hv[1];
    let x = i & M, y = i >> S;
    for (let hop = 0; hop < 200; hop++) {
      x = (x + dx) & M; y = (y + dy) & M;
      const j = y * N + x;
      if (shadow[j] || rand() < (h[j] > 0 ? P_SAND : P_BARE)) { h[j]++; slideDown(j); break; }
    }
  }
  const out = new Float32Array(NN);
  for (let i = 0; i < NN; i++) out[i] = samples ? acc[i] / samples : h[i];
  return out;
}

/** Periodic Catmull-Rom sample of a square grid. */
export function sampleWrap(g: Float32Array, N: number, x: number, y: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
  const w = (t: number) => [
    ((-t + 2) * t - 1) * t * 0.5,
    (((3 * t - 5) * t) * t + 2) * 0.5,
    ((-3 * t + 4) * t + 1) * t * 0.5,
    ((t - 1) * t * t) * 0.5,
  ];
  const wx = w(fx), wy = w(fy);
  let s = 0;
  for (let j = 0; j < 4; j++) {
    const row = (((yi - 1 + j) % N) + N) % N * N;
    let r = 0;
    for (let i = 0; i < 4; i++) r += g[row + ((((xi - 1 + i) % N) + N) % N)] * wx[i];
    s += r * wy[j];
  }
  return s;
}

/** Light smoothing on the periodic grid to round off slab steps (crests stay sharp). */
export function smoothWrap(g: Float32Array, N: number, passes = 1): Float32Array {
  let a = g;
  for (let p = 0; p < passes; p++) {
    const b = new Float32Array(a.length);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = y * N + x, l = y * N + ((x + N - 1) % N), r = y * N + ((x + 1) % N), u = ((y + N - 1) % N) * N + x, d = ((y + 1) % N) * N + x;
      b[i] = a[i] * 0.5 + (a[l] + a[r] + a[u] + a[d]) * 0.125;
    }
    a = b;
  }
  return a;
}
