// Procedural terrain generators. Run in a worker; also cheap enough at 256 px
// for live previews in the New Terrain dialog.

import { fractal, gnoise, smoothstep, clamp, type NoiseKind } from './noise';
import { duneField, sampleWrap, smoothWrap, SLAB } from './dunes';

export type Preset = 'flat' | 'hills' | 'mountains' | 'alps' | 'dunes' | 'mesas' | 'jebels' | 'islands' | 'canyons';

export interface GenParams {
  preset: Preset;
  seed: number;
  /** Feature count across the map (frequency of the largest shapes). */
  scale: number;
  /** Octaves. */
  detail: number;
  /** Gain per octave. */
  roughness: number;
  kind: NoiseKind;
  /** Domain warp strength (0..2). */
  warp: number;
  /** 0 = none; otherwise how far in from the edge the map falls to the floor (0..0.5). */
  falloff: number;
  /** Terrace steps (0 = off). */
  terraces: number;
  /** Final height window. */
  base: number;
  height: number;
  /** Jebels: share of the map that is rock (0..1). */
  cover?: number;
  /** Dunes: direction the wind blows from, degrees (0 = north). */
  windDir?: number;
  /** World size and height range of the target terrain (dunes are simulated at true scale). */
  world?: number;
  range?: number;
}

export const PRESETS: { id: Preset; label: string; p: Partial<GenParams> }[] = [
  { id: 'hills', label: 'Rolling hills', p: { scale: 3, detail: 6, roughness: 0.45, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.1, height: 0.35 } },
  { id: 'mountains', label: 'Mountains', p: { scale: 1.8, detail: 8, roughness: 0.48, kind: 'ridged', warp: 0.5, falloff: 0, terraces: 0, base: 0.05, height: 0.7 } },
  { id: 'alps', label: 'Alpine peaks', p: { scale: 2.2, detail: 9, roughness: 0.5, kind: 'ridged', warp: 0.8, falloff: 0, terraces: 0, base: 0.02, height: 0.85 } },
  // dunes: scale = dune size, detail = maturity, roughness = sand supply, warp = wind spread (see duneTerrain)
  { id: 'dunes', label: 'Dunes', p: { scale: 1, detail: 6, roughness: 0.55, kind: 'fbm', warp: 0.15, falloff: 0, terraces: 0, base: 0.05, height: 0.25, windDir: 300 } },
  { id: 'jebels', label: 'Jebels (Wadi Rum)', p: { scale: 1.9, detail: 4, roughness: 0.75, kind: 'fbm', warp: 0.6, falloff: 0, terraces: 0, base: 0.05, height: 0.45, cover: 0.36, windDir: 350 } },
  { id: 'mesas', label: 'Desert mesas', p: { scale: 3.2, detail: 7, roughness: 0.5, kind: 'fbm', warp: 0.3, falloff: 0, terraces: 0, base: 0.05, height: 0.4 } },
  { id: 'canyons', label: 'Canyons', p: { scale: 2.5, detail: 7, roughness: 0.5, kind: 'billow', warp: 0.9, falloff: 0, terraces: 7, base: 0.1, height: 0.6 } },
  { id: 'islands', label: 'Island', p: { scale: 2.2, detail: 8, roughness: 0.5, kind: 'fbm', warp: 0.7, falloff: 0.32, terraces: 0, base: 0, height: 0.7 } },
  { id: 'flat', label: 'Flat', p: { base: 0.25, height: 0 } },
];

export function defaultGen(preset: Preset = 'hills', seed = 1): GenParams {
  const base: GenParams = { preset, seed, scale: 3, detail: 6, roughness: 0.5, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.1, height: 0.5 };
  return { ...base, ...PRESETS.find(p => p.id === preset)!.p, preset, seed };
}

export function generate(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const out = new Float32Array(w * h);
  if (p.preset === 'flat' || p.height <= 0) { out.fill(p.base); return out; }
  if (p.preset === 'dunes') return duneTerrain(w, h, p, prog);
  if (p.preset === 'jebels') return jebelTerrain(w, h, p, prog);
  const L = Math.max(w, h);
  const o = { octaves: Math.max(1, Math.round(p.detail)), lacunarity: 2.03, gain: p.roughness, seed: p.seed, kind: p.kind };
  const ow = { octaves: 4, lacunarity: 2, gain: 0.5, seed: p.seed + 101, kind: 'fbm' as NoiseKind };
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let u = (x / L) * p.scale, v = (y / L) * p.scale;
      if (p.warp > 0) {
        const wx = fractal(u * 0.7, v * 0.7, ow) - 0.5, wy = fractal(u * 0.7 + 19.1, v * 0.7 - 7.7, ow) - 0.5;
        u += wx * p.warp * 0.9; v += wy * p.warp * 0.9;
      }
      let e: number;
      switch (p.preset) {
        case 'mesas': {
          const f = fractal(u, v, o), r = 1 - Math.abs(2 * fractal(u * 1.7 + 40, v * 1.7 + 11, { ...o, octaves: 6 }) - 1);
          e = 0.6 * f + 0.4 * r * r * f * 1.6;
          e += 0.16 * smoothstep(0.5, 0.54, e) + 0.1 * smoothstep(0.66, 0.69, e);
          break;
        }
        case 'alps': {
          const r = fractal(u, v, o);
          e = Math.pow(r, 1.6) * 1.2 + 0.15 * fractal(u * 0.4, v * 0.4, { ...o, kind: 'fbm', octaves: 3 });
          break;
        }
        default:
          e = fractal(u, v, o);
          if (p.kind === 'ridged') e = Math.pow(e, 1.25);
      }
      out[y * w + x] = e;
      if (e < mn) mn = e;
      if (e > mx) mx = e;
    }
    if (prog && (y & 63) === 0) prog(y / h);
  }
  // normalise into the requested window, then shape
  const rng = mx - mn || 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let e = (out[i] - mn) / rng;
      if (p.terraces > 0) {
        const s = e * p.terraces, f = s - Math.floor(s);
        e = (Math.floor(s) + smoothstep(0.35, 0.65, f) * 0.85 + f * 0.15) / p.terraces;
      }
      if (p.falloff > 0) {
        const dx = Math.min(x, w - 1 - x) / (w - 1), dy = Math.min(y, h - 1 - y) / (h - 1);
        const edge = smoothstep(0, p.falloff, Math.min(dx, dy) + 0.1 * (gnoise(x / L * 4, y / L * 4, p.seed + 3)));
        e *= edge;
      }
      out[i] = clamp(p.base + e * p.height, 0, 1);
    }
  }
  return out;
}

/** Dune-control mapping for the generic sliders, shared with the dialog labels. */
export const duneSettings = (p: GenParams) => ({
  sand: 1 + ((p.roughness - 0.2) / 0.6) * 9,
  sweeps: 60 + Math.round(p.detail) * 40,
  spread: Math.min(1, p.warp / 2),
});

/**
 * Simulated dune field at true scale: the slab model runs on a periodic grid
 * whose cells are ~4 px × dune size, then is rotated to the wind direction
 * and sampled with a smooth cubic filter.
 */
function duneTerrain(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const L = Math.max(w, h), world = p.world ?? 2016, range = p.range ?? 512;
  // dune size is set in metres (8 m simulation cells at size 1), so a preview and
  // the full-size terrain grow the same field; previews run at half resolution
  // up to 1024 cells, but never finer than ~2 px per cell of the output
  const cap = Math.min(1024, Math.max(64, 1 << Math.floor(Math.log2(L / 2))));
  let n = Math.min(cap, Math.max(32, 1 << Math.round(Math.log2(world / (8 * Math.max(0.25, p.scale))))));
  const preview = L <= 300;
  if (preview) n = Math.max(32, n >> 1);
  const ds = duneSettings(p);
  const g = smoothWrap(duneField({ n, sand: ds.sand, sweeps: preview ? ds.sweeps * 0.6 : ds.sweeps, spread: ds.spread, seed: p.seed }, f => prog?.(f * 0.9)), n, 1);
  // one slab is a third of a simulation cell; × height/0.25 as a vertical dial
  const cellM = world / n;
  const k = ((SLAB * cellM) / range) * (p.height / 0.25);
  const from = ((p.windDir ?? 300) * Math.PI) / 180;
  const bx = -Math.sin(from), by = Math.cos(from); // direction the sand moves, image space
  const s = n / L, out = new Float32Array(w * h);
  const ow = { octaves: 4, lacunarity: 2, gain: 0.5, seed: p.seed + 17, kind: 'fbm' as NoiseKind };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x - w / 2, py = y - h / 2;
      const u = (px * bx + py * by) * s + n / 2, v = (-px * by + py * bx) * s + n / 2;
      // gentle undulation of the interdune floor, so bare ground isn't perfectly flat
      const floor = (fractal((x / L) * 3, (y / L) * 3, ow) - 0.5) * (4 / range);
      out[y * w + x] = clamp(p.base + floor + Math.max(0, sampleWrap(g, n, u, v)) * k, 0, 1);
    }
    if (prog && (y & 63) === 0) prog(0.9 + (0.1 * y) / h);
  }
  return out;
}

/**
 * Sandstone massifs (jebels) modelled on Wadi Rum. Measured against Landsat
 * imagery: massifs are long blocks aligned with the regional joint grain
 * (≈ N–S there), cut across by parallel joint slots, dissected on top by
 * joint-guided gullies, fringed by detached towers, standing with steep walls
 * on smooth sand floors, with a small scree apron at their feet.
 * Everything is in metres, so it keeps its look at any resolution.
 *
 * scale = massif size, cover = rock share, warp = ragged edges / towers,
 * roughness = dissection of the tops, detail = joint slots, windDir = grain direction.
 */
function jebelTerrain(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const L = Math.max(w, h), n = w * h, cover = Math.min(0.9, Math.max(0.05, p.cover ?? 0.35));
  const world = p.world ?? 8064, range = p.range ?? 800, cell = world / (L - 1);
  const H = p.height * range;                       // wall height, metres
  const size = 1500 * Math.max(0.2, p.scale / 4);    // massif width, metres (scale 4 ≈ 1.5 km)
  const ang = (((p.windDir ?? 350) * Math.PI) / 180), ca = Math.cos(ang), sa = Math.sin(ang);
  const f4 = (oct: number, seed: number, gain = 0.5, kind: NoiseKind = 'fbm') => ({ octaves: oct, lacunarity: 2.03, gain, seed, kind });
  const oM = f4(4, p.seed), oW = f4(3, p.seed + 11), oE = f4(5, p.seed + 23, 0.6), oD = f4(3, p.seed + 31, 0.5, 'ridged'), oJ = f4(2, p.seed + 41), oB = f4(3, p.seed + 53, 0.5, 'billow'), oF = f4(3, p.seed + 61, 0.55, 'ridged');

  // 1. massif field (anisotropic: long along the grain) with ragged, tower-shedding edges
  const M = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const X = x * cell, Y = y * cell;
      const u = X * ca + Y * sa, v = -X * sa + Y * ca;   // v runs along the grain
      const wx = fractal(u / (size * 2), v / (size * 4), oW) - 0.5, wy = fractal(u / (size * 2) + 7, v / (size * 4) - 3, oW) - 0.5;
      const uu = u + wx * size * 0.8, vv = v + wy * size * 1.6;
      const base = fractal(uu / size, vv / (size * 3.2), oM);
      const edge = fractal(uu / (size * 0.16), vv / (size * 0.28), oE) - 0.5;
      // wide joint corridors split massifs into separate blocks (cut into the outline, so they get real walls)
      const cs = size * 1.1;
      // oblique to the grain (≈ ±30°), alternating, so blocks taper into lozenges
      const sgn = fractal(uu / (size * 3), vv / (size * 3), oJ) > 0.5 ? 1 : -1;
      const ph = (vv * 0.87 + uu * 0.5 * sgn) / cs + (fractal(uu / 600, vv / 900, oJ) - 0.5) * 0.6;
      const k = Math.round(ph), dC = Math.abs(ph - k) * cs;
      const cw = size * (0.05 + 0.14 * fractal(k * 3.1, uu / 300, oJ));
      const reach = smoothstep(0.38, 0.5, fractal(k * 2.3 + 5, uu / 700, oJ));
      const corridor = (1 - smoothstep(cw * 0.5, cw, dC)) * reach * Math.min(1, p.detail / 6);
      M[y * w + x] = base + edge * 0.22 * (0.3 + p.warp) - corridor * 0.5;
    }
    if (prog && (y & 63) === 0) prog((0.4 * y) / h);
  }
  const sorted = Float32Array.from(M).sort();
  const t = sorted[Math.floor((1 - cover) * (n - 1))];
  const inside = new Float32Array(n);
  for (let i = 0; i < n; i++) inside[i] = M[i] > t ? 1 : 0;

  // 2. distance to the rock edge (inside: dome profile; outside: scree apron)
  const dIn = chamfer(inside, w, h, true), dOut = chamfer(inside, w, h, false);
  // 3. compose
  const out = new Float32Array(n);
  const slotW = 9, slotSpacing = Math.max(60, 420 - p.detail * 25); // metres
  const apronW = Math.max(20, H * 0.35);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, X = x * cell, Y = y * cell;
      const u = X * ca + Y * sa, v = -X * sa + Y * ca;
      const floor = p.base * range + (fractal(X / 6000, Y / 6000, oW) - 0.5) * 14 + (fractal(X / 900, Y / 900, oJ) - 0.5) * 2;
      let z = floor;
      if (inside[i]) {
        const din = dIn[i] * cell;
        // steep wall over the first ~2 texels, then a broad dome
        const wall = Math.min(1, din / (cell * 2));
        // whaleback profile: rises all the way to the crest line instead of a flat plateau
        const dome = Math.min(1, din / (size * 0.55));
        let top = H * (0.62 + 0.38 * (1 - Math.pow(1 - dome, 2.2)));
        // beehive domes (~150 m) and joint-guided ravines at two scales
        const bee = fractal(u / 170, v / 190, oB);
        const rav = fractal(u / 160, v / 420, oD) * 0.8 + fractal(u / 60, v / 140, oD) * 0.2;
        top -= H * p.roughness * (0.4 * rav + 0.2 * (1 - bee)) * (0.35 + 0.65 * dome);
        // fissure maze between knobs (~40–80 m): narrow, deep, both joint directions
        const fis = Math.max(fractal(u / 55, v / 130, oF), fractal(u / 120, v / 50, oF) * 0.8);
        top -= H * 0.22 * p.roughness * smoothstep(0.55, 0.85, fis) * dome;
        // cross-grain joint slots: irregular spacing, varying width, many die out part-way
        // (narrow slots, and wide corridors that split massifs into separate blocks)
        for (const [sp, wob, wid, amp] of [[slotSpacing * 1.3, 1.1, 1.3, 1]] as const) {
          const ph = v / sp + (fractal(u / 600, v / 900, oJ) - 0.5) * wob + (fractal(u / 150, v / 150, oJ) - 0.5) * 0.15;
          const k = Math.round(ph), dSlot = Math.abs(ph - k) * sp;
          const wS = slotW * wid * (0.6 + 0.9 * fractal(k * 3.1, u / 300, oJ));
          const reach = smoothstep(0.4, 0.55, fractal(k * 2.3 + 5, u / 450, oJ)); // slot only exists along part of the block
          const slot = (1 - smoothstep(wS * 0.35, wS, dSlot)) * reach * amp;
          top -= (top - floor) * slot * Math.min(1, p.detail / 6);
        }
        z = floor + Math.max(0, top - floor) * (0.25 + 0.75 * wall);
            } else {
        const d = dOut[i] * cell;
        const a = Math.max(0, 1 - d / apronW);
        z = floor + H * 0.12 * a * a;                     // scree and sand ramp at the foot
      }
      out[i] = clamp(z / range, 0, 1);
    }
    if (prog && (y & 63) === 0) prog(0.5 + (0.5 * y) / h);
  }
  return out;
}

/** Two-pass chamfer distance (texels) to the nearest cell of the other class. */
function chamfer(mask: Float32Array, w: number, h: number, fromInside: boolean): Float32Array {
  const INF = 1e9, d = new Float32Array(w * h), D = Math.SQRT2;
  for (let i = 0; i < d.length; i++) d[i] = (mask[i] > 0.5) === fromInside ? INF : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) { v = Math.min(v, d[i - w] + 1); if (x > 0) v = Math.min(v, d[i - w - 1] + D); if (x < w - 1) v = Math.min(v, d[i - w + 1] + D); }
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x < w - 1) v = Math.min(v, d[i + 1] + 1);
    if (y < h - 1) { v = Math.min(v, d[i + w] + 1); if (x < w - 1) v = Math.min(v, d[i + w + 1] + D); if (x > 0) v = Math.min(v, d[i + w - 1] + D); }
    d[i] = v;
  }
  return d;
}
