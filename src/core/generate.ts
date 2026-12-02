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
  { id: 'jebels', label: 'Jebels (Wadi Rum)', p: { scale: 4, detail: 7, roughness: 0.55, kind: 'fbm', warp: 0.6, falloff: 0, terraces: 0, base: 0.06, height: 0.55, cover: 0.35 } },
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
 * Sandstone massifs (jebels / inselbergs) like Wadi Rum: a warped noise field
 * is thresholded into islands of rock with near-vertical walls, domed and
 * fissured tops (ridged noise along the joints), standing on a flat valley floor.
 * The threshold follows the requested rock cover, so "cover" is a true share.
 */
function jebelTerrain(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const L = Math.max(w, h), n = w * h, cover = Math.min(0.9, Math.max(0.05, p.cover ?? 0.35));
  const o = { octaves: Math.max(2, Math.round(p.detail)), lacunarity: 2.03, gain: 0.5, seed: p.seed, kind: 'fbm' as NoiseKind };
  const ow = { octaves: 4, lacunarity: 2, gain: 0.5, seed: p.seed + 101, kind: 'fbm' as NoiseKind };
  const joints = { octaves: 5, lacunarity: 2.1, gain: p.roughness, seed: p.seed + 7, kind: 'ridged' as NoiseKind };
  const mask = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let u = (x / L) * p.scale, v = (y / L) * p.scale;
      const wx = fractal(u * 0.8, v * 0.8, ow) - 0.5, wy = fractal(u * 0.8 + 19.1, v * 0.8 - 7.7, ow) - 0.5;
      u += wx * p.warp; v += wy * p.warp;
      // blocky joint pattern cuts the outlines into towers and slots
      mask[y * w + x] = fractal(u, v, o) - 0.06 * fractal(u * 6, v * 6, joints);
    }
    if (prog && (y & 63) === 0) prog(0.5 * y / h);
  }
  const sorted = Float32Array.from(mask).sort();
  const t = sorted[Math.floor((1 - cover) * (n - 1))], top = sorted[n - 1];
  const out = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, m = mask[i];
      const floor = p.base + (fractal((x / L) * 2.5, (y / L) * 2.5, ow) - 0.5) * 0.02;
      const wall = smoothstep(t, t + 0.012, m);                        // the cliff
      const dome = Math.pow(Math.max(0, (m - t) / (top - t)), 0.6);   // rounded summits
      const fis = fractal((x / L) * p.scale * 10, (y / L) * p.scale * 10, joints); // fissures on top
      out[i] = clamp(floor + wall * p.height * (0.45 + 0.55 * dome - 0.08 * fis), 0, 1);
    }
    if (prog && (y & 63) === 0) prog(0.5 + 0.5 * y / h);
  }
  return out;
}
