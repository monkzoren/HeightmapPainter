// Procedural terrain generators. Run in a worker; also cheap enough at 256 px
// for live previews in the New Terrain dialog.

import { fractal, gnoise, smoothstep, clamp, type NoiseKind } from './noise';

export type Preset = 'flat' | 'hills' | 'mountains' | 'alps' | 'dunes' | 'mesas' | 'islands' | 'canyons';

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
}

export const PRESETS: { id: Preset; label: string; p: Partial<GenParams> }[] = [
  { id: 'hills', label: 'Rolling hills', p: { scale: 3, detail: 6, roughness: 0.45, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.1, height: 0.35 } },
  { id: 'mountains', label: 'Mountains', p: { scale: 1.8, detail: 8, roughness: 0.48, kind: 'ridged', warp: 0.5, falloff: 0, terraces: 0, base: 0.05, height: 0.7 } },
  { id: 'alps', label: 'Alpine peaks', p: { scale: 2.2, detail: 9, roughness: 0.5, kind: 'ridged', warp: 0.8, falloff: 0, terraces: 0, base: 0.02, height: 0.85 } },
  { id: 'dunes', label: 'Dunes', p: { scale: 5, detail: 5, roughness: 0.4, kind: 'fbm', warp: 0.8, falloff: 0, terraces: 0, base: 0.1, height: 0.25 } },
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
        case 'dunes': {
          // asymmetric transverse ridges: gentle windward, steep slip face
          const n = fractal(u * 0.5, v * 0.5, { ...o, octaves: 4 });
          const ph = u * 2.2 + n * 3 + gnoise(u * 0.8, v * 0.3, p.seed + 7) * 0.6;
          const t = ph - Math.floor(ph);
          const wave = t < 0.78 ? t / 0.78 : 1 - (t - 0.78) / 0.22;
          const amp = 0.55 + 0.45 * fractal(u * 0.35 + 3, v * 0.35, { ...o, octaves: 3 });
          e = 0.35 * n + 0.65 * wave * wave * (3 - 2 * wave) * amp;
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
