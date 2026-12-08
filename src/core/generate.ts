// Procedural terrain generators. Run in a worker; also cheap enough at 256 px
// for live previews in the New Terrain dialog.

import { fractal, gnoise, smoothstep, clamp, type NoiseKind } from './noise';
import { hydraulic, thermal, DEFAULT_HYDRAULIC } from './filters';
import { duneField, sampleWrap, smoothWrap, SLAB } from './dunes';

export type Preset = 'flat' | 'hills' | 'mountains' | 'alps' | 'dunes' | 'mesas' | 'jebels' | 'islands' | 'canyons'
  | 'glacial' | 'fjords' | 'rounded' | 'karst' | 'plateau' | 'badlands' | 'volcano' | 'craters' | 'barchans' | 'seif' | 'erg';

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
  /** Rain and scree after the shape is made (0 = none, 1 = heavily worn): gullies, fans, softened crests. */
  erode?: number;
  /** Jebels: share of the map that is rock (0..1). */
  cover?: number;
  /** Dunes: direction the wind blows from, degrees (0 = north). */
  windDir?: number;
  /** Dunes: how much megadune lies under the small dunes. Set, the dunes are a dunescape in two sizes. */
  mega?: number;
  /** World size and height range of the target terrain (dunes are simulated at true scale). */
  world?: number;
  range?: number;
}

/** `as`: the generator a preset is a setting of (the three dune presets are one simulation). `group`: where it is listed. */
/** How large the real thing is: the terrain (width, height range, metres) that holds a preset at true size. */
export const REAL_SIZE: Partial<Record<Preset, [number, number]>> = {
  hills: [4000, 300], mountains: [12000, 2000], alps: [12000, 2500], mesas: [6000, 400], canyons: [8000, 1000], islands: [8000, 800], jebels: [8000, 800],
  glacial: [12000, 2400], rounded: [12000, 1200], karst: [4000, 400], volcano: [12000, 2400], fjords: [16000, 1800], plateau: [16000, 1600], badlands: [3000, 200], craters: [8000, 800],
};

export const PRESETS: { id: Preset; label: string; p: Partial<GenParams>; as?: Preset; group?: string; tip?: string }[] = [
  { id: 'hills', label: 'Rolling hills', p: { scale: 3, detail: 6, roughness: 0.45, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.1, height: 0.35 } },
  { id: 'mountains', label: 'Mountains', p: { scale: 1.8, detail: 8, roughness: 0.48, kind: 'ridged', warp: 0.5, falloff: 0, terraces: 0, base: 0.05, height: 0.7 } },
  { id: 'alps', label: 'Alpine peaks', p: { scale: 2.2, detail: 9, roughness: 0.5, kind: 'ridged', warp: 0.8, falloff: 0, terraces: 0, base: 0.02, height: 0.85 } },
  // dunes: scale = dune size, detail = maturity, roughness = sand supply, warp = wind spread (see duneTerrain)
  { id: 'dunes', label: 'Dunes', p: { scale: 1, detail: 6, roughness: 0.55, kind: 'fbm', warp: 0.15, falloff: 0, terraces: 0, base: 0.05, height: 0.25, windDir: 300, mega: 0.5 } },
  { id: 'jebels', label: 'Jebels (Wadi Rum)', p: { scale: 1.9, detail: 4, roughness: 0.75, kind: 'fbm', warp: 0.6, falloff: 0, terraces: 0, base: 0.05, height: 0.45, cover: 0.36, windDir: 350 } },
  { id: 'mesas', label: 'Desert mesas', p: { scale: 3.2, detail: 7, roughness: 0.5, kind: 'fbm', warp: 0.3, falloff: 0, terraces: 0, base: 0.05, height: 0.4 } },
  { id: 'canyons', label: 'Canyons', p: { scale: 2.5, detail: 7, roughness: 0.5, kind: 'billow', warp: 0.9, falloff: 0, terraces: 7, base: 0.1, height: 0.6 } },
  { id: 'islands', label: 'Island', p: { scale: 2.2, detail: 8, roughness: 0.5, kind: 'fbm', warp: 0.7, falloff: 0.32, terraces: 0, base: 0, height: 0.7 } },
  // ---- landforms: each is shaped after a kind of place, then worn by rain and scree
  { id: 'glacial', label: 'Glaciated alps', group: 'Mountains', tip: 'Sharp ridges and horns over U-shaped glacial valleys, worn by rain',
    p: { scale: 1.5, detail: 10, roughness: 0.54, kind: 'ridged', warp: 0.8, falloff: 0, terraces: 0, base: 0.03, height: 0.9, erode: 0.6 } },
  { id: 'rounded', label: 'Rounded ranges', group: 'Mountains', tip: 'Old, soft mountains: domed summits and branching valleys, as in Korea, southern China or the Appalachians',
    p: { scale: 2.4, detail: 7, roughness: 0.42, kind: 'fbm', warp: 0.6, falloff: 0, terraces: 0, base: 0.05, height: 0.5, erode: 0.8 } },
  { id: 'karst', label: 'Karst towers', group: 'Mountains', tip: 'Steep limestone towers standing on a plain, as around Guilin or Ha Long',
    p: { scale: 3, detail: 5, roughness: 0.5, kind: 'fbm', warp: 0.5, falloff: 0, terraces: 0, base: 0.06, height: 0.45, erode: 0.15 } },
  { id: 'volcano', label: 'Volcano', group: 'Mountains', tip: 'A cone with a summit crater and gullied flanks',
    p: { scale: 1, detail: 7, roughness: 0.5, kind: 'fbm', warp: 0.35, falloff: 0, terraces: 0, base: 0.04, height: 0.85, erode: 0.35 } },
  { id: 'fjords', label: 'Fjords', group: 'Coasts', tip: 'Mountains cut by deep, steep-walled glacial troughs that open to a flat sea in the west',
    p: { scale: 1.3, detail: 9, roughness: 0.53, kind: 'ridged', warp: 0.7, falloff: 0, terraces: 0, base: 0.04, height: 0.8, erode: 0.5 } },
  { id: 'plateau', label: 'Canyon country', group: 'Drylands', tip: 'A high plateau cut by a branching canyon with stepped walls, as on the Colorado Plateau',
    p: { scale: 1.3, detail: 8, roughness: 0.5, kind: 'fbm', warp: 0.8, falloff: 0, terraces: 6, base: 0.05, height: 0.6, erode: 0.5 } },
  { id: 'badlands', label: 'Badlands', group: 'Drylands', tip: 'Soft banded rock cut into a maze of gullies and knife ridges',
    p: { scale: 3.5, detail: 9, roughness: 0.55, kind: 'fbm', warp: 0.5, falloff: 0, terraces: 0, base: 0.06, height: 0.35, erode: 1 } },
  { id: 'barchans', label: 'Barchan dunes', as: 'dunes', group: 'Drylands', tip: 'Separate crescent dunes marching over a bare floor: little sand, steady wind',
    p: { scale: 1, detail: 8, roughness: 0.27, kind: 'fbm', warp: 0.1, falloff: 0, terraces: 0, base: 0.05, height: 0.25, windDir: 300, mega: 0 } },
  { id: 'seif', label: 'Linear dunes', as: 'dunes', group: 'Drylands', tip: 'Long ridges along the wind, as in the Namib or the Simpson Desert: winds from two quarters',
    p: { scale: 1.2, detail: 8, roughness: 0.5, kind: 'fbm', warp: 1.2, falloff: 0, terraces: 0, base: 0.05, height: 0.3, windDir: 300, mega: 0.4 } },
  { id: 'erg', label: 'Sand sea', as: 'dunes', group: 'Drylands', tip: 'A full erg: large dunes shoulder to shoulder with no bare floor between them',
    p: { scale: 1, detail: 9, roughness: 0.78, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.05, height: 0.25, windDir: 300, mega: 1 } },
  { id: 'craters', label: 'Cratered plain', group: 'Other worlds', tip: 'Impact craters of every size, bowls with raised rims: the Moon, Mercury, old Martian highlands',
    p: { scale: 3, detail: 5, roughness: 0.45, kind: 'fbm', warp: 0.2, falloff: 0, terraces: 0, base: 0.2, height: 0.45, erode: 0 } },
  { id: 'flat', label: 'Flat', p: { base: 0.25, height: 0 } },
];

/** How strongly each landform is broken into spurs and side ridges. Being listed here also makes it one that is sized in metres. */
const SPURS: Partial<Record<Preset, number>> = { glacial: 1, fjords: 0.9, rounded: 0.55, karst: 0, plateau: 0.3, badlands: 0.8, volcano: 0.25, craters: 0.12 };

/** The generator a preset runs. */
export const algoOf = (id: Preset): Preset => PRESETS.find(p => p.id === id)?.as ?? id;

/** A number in 0..1 that is always the same for the same three whole numbers and seed. */
function hash3(i: number, j: number, k: number, seed: number): number {
  let h = (Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k, 1274126177) ^ Math.imul(seed, 69069)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Impact craters at (u, v): what they add to the ground. Several sizes, the large ones few. */
function craters(u: number, v: number, seed: number, layers: number): number {
  let e = 0;
  for (let k = 0; k < layers; k++) {
    const f = 0.7 * Math.pow(2.1, k), cu = u * f, cv = v * f, iu = Math.floor(cu), iv = Math.floor(cv), depth = 0.5 / Math.pow(1.75, k);
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const i = iu + di, j = iv + dj;
      if (hash3(i, j, k, seed) > 0.62) continue; // not every cell was hit
      const r = 0.16 + 0.3 * hash3(i, j, k + 50, seed), x = i + 0.5 + (hash3(i, j, k + 100, seed) - 0.5) * 0.6, y = j + 0.5 + (hash3(i, j, k + 150, seed) - 0.5) * 0.6;
      const d = Math.hypot(cu - x, cv - y) / r;
      if (d > 2.2) continue;
      // a bowl, a raised rim, and a blanket of ejecta thinning outwards
      e += depth * r * 2.2 * (d < 1 ? (d * d - 1) * 0.8 + 0.28 * Math.exp(-((d - 1) * (d - 1)) / 0.02) : 0.28 * Math.exp(-(d - 1) / 0.28));
    }
  }
  return e;
}

export function defaultGen(preset: Preset = 'hills', seed = 1): GenParams {
  const base: GenParams = { preset, seed, scale: 3, detail: 6, roughness: 0.5, kind: 'fbm', warp: 0.4, falloff: 0, terraces: 0, base: 0.1, height: 0.5, erode: 0 };
  return { ...base, ...PRESETS.find(p => p.id === preset)!.p, preset, seed };
}

/** How large a preset's shapes come out on a terrain: its largest shapes across, and its relief, in metres. */
export function landformSize(p: GenParams, world: number, range: number): { across: number | null; relief: number } {
  const algo = algoOf(p.preset), relief = Math.max(0, p.height) * range;
  if (p.preset === 'flat') return { across: null, relief: 0 };
  if (algo === 'dunes') return { across: null, relief };
  if (algo === 'jebels') return { across: 1500 * Math.max(0.2, p.scale / 4), relief };
  return { across: (algo in SPURS ? 4032 : world) / Math.max(0.05, p.scale), relief };
}

export function generate(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const out = new Float32Array(w * h);
  if (p.preset === 'flat' || p.height <= 0) { out.fill(p.base); return out; }
  const algo = algoOf(p.preset), wear = Math.max(0, Math.min(1, p.erode ?? 0)), shapeEnd = wear > 0 ? 0.35 : 1;
  if (algo === 'dunes') return duneTerrain(w, h, p, prog);
  if (algo === 'jebels') return jebelTerrain(w, h, p, prog);
  const L = Math.max(w, h);
  const o = { octaves: Math.max(1, Math.round(p.detail)), lacunarity: 2.03, gain: p.roughness, seed: p.seed, kind: p.kind };
  const ow = { octaves: 4, lacunarity: 2, gain: 0.5, seed: p.seed + 101, kind: 'fbm' as NoiseKind };
  // The landforms are sized in metres: `scale` is how many of their largest shapes fit in 4 km,
  // so a wider terrain shows more of them (a 16 km map of karst has sixteen times the towers of a
  // 4 km one), not the same few stretched. The presets from before keep their shapes per map.
  const spur = SPURS[algo] ?? 0, km = algo in SPURS ? (p.world ?? 4032) / 4032 : 1;
  const od = { octaves: 5, lacunarity: 2.07, gain: 0.55, seed: p.seed + 211, kind: (algo === 'rounded' ? 'billow' : 'ridged') as NoiseKind };
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let u = (x / L) * p.scale * km, v = (y / L) * p.scale * km;
      if (p.warp > 0) {
        const wx = fractal(u * 0.7, v * 0.7, ow) - 0.5, wy = fractal(u * 0.7 + 19.1, v * 0.7 - 7.7, ow) - 0.5;
        u += wx * p.warp * 0.9; v += wy * p.warp * 0.9;
      }
      let e: number;
      const nx = x / Math.max(1, w - 1), ny = y / Math.max(1, h - 1);
      // glacial troughs: the lines where a slow noise crosses its middle wander and branch like valleys
      const trough = (freq: number, width: number, off: number) => 1 - smoothstep(width * 0.3, width, Math.abs(fractal(u * freq + off, v * freq - off * 0.7, ow) - 0.5) * 2);
      switch (algo) {
        case 'glacial':
        case 'fjords': {
          const r = fractal(u, v, o);
          e = Math.pow(r, 1.5) * 1.1 + 0.25 * fractal(u * 0.35, v * 0.35, { ...o, kind: 'fbm', octaves: 3 });
          if (algo === 'fjords') {
            // the land rises from the sea in the west; the troughs widen towards it
            const coast = nx + 0.18 * (fractal(u * 0.8 + 5, v * 0.8, ow) - 0.5);
            e = (e + 0.25) * (0.45 + 0.55 * smoothstep(0, 0.8, coast));
            const t = Math.max(trough(0.5, 0.13 * (1.4 - 0.8 * nx), 3), 0.8 * trough(1.1, 0.06, 31) * smoothstep(0.2, 0.5, coast));
            e = e + (Math.min(e, -0.02) - e) * t;                       // flat floors, below the sea
            e = Math.max(e * smoothstep(-0.02, 0.22, coast), 0);        // open water, skerries off the coast
          } else {
            const floor = 0.1 + 0.12 * fractal(u * 0.4 + 9, v * 0.4, ow);
            const t = Math.max(trough(0.55, 0.11, 3), 0.7 * trough(1.2, 0.06, 31));
            e = e + (Math.min(e, floor + 0.4 * e) - e) * t;            // U-shaped: steep sides, a broad floor
          }
          break;
        }
        case 'rounded': {
          const f = fractal(u, v, o), b = fractal(u * 1.4 + 13, v * 1.4 - 4, { ...o, kind: 'billow', octaves: 4 });
          e = 0.62 * smoothstep(0.1, 0.9, f) + 0.38 * Math.sqrt(Math.max(0, b)) * (0.4 + 0.6 * f);
          break;
        }
        case 'karst': {
          // towers stand where a slow noise says the limestone is: one to a cell, each a steep-sided dome of its own height
          const plain = fractal(u * 0.5, v * 0.5, ow), group = smoothstep(0.36, 0.62, fractal(u * 0.55 + 21, v * 0.55 + 8, ow));
          const cu = u * 4.2, cv = v * 4.2, iu = Math.floor(cu), iv = Math.floor(cv);
          let tower = 0;
          for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const i = iu + di, j = iv + dj;
            if (hash3(i, j, 7, p.seed) > 0.25 + 0.7 * group) continue;
            const r = 0.3 + 0.32 * hash3(i, j, 8, p.seed), d = Math.hypot(cu - (i + 0.5 + (hash3(i, j, 9, p.seed) - 0.5) * 0.7), cv - (j + 0.5 + (hash3(i, j, 10, p.seed) - 0.5) * 0.7)) / r;
            if (d < 1) tower = Math.max(tower, smoothstep(0, 0.32, 1 - d) * (0.55 + 0.45 * Math.sqrt(1 - d)) * (0.35 + 0.65 * hash3(i, j, 11, p.seed)));
          }
          e = 0.09 * plain + tower * (1 + 0.12 * (fractal(u * 7, v * 7, o) - 0.5));
          break;
        }
        case 'plateau': {
          const top = 0.86 + 0.14 * fractal(u * 0.8, v * 0.8, o);
          const main = Math.abs(fractal(u * 0.45 + 2, v * 0.45 + 7, ow) - 0.5) * 2, side = Math.abs(fractal(u * 1.15 - 8, v * 1.15 + 3, ow) - 0.5) * 2;
          // how far into the canyon: 1 at the river; side canyons are shallower and hang above it
          const c = Math.max(1 - smoothstep(0, 0.22, main), 0.62 * (1 - smoothstep(0, 0.14, side)) * (1 - smoothstep(0.5, 0.9, main)));
          const steps = Math.max(1, p.terraces || 6), sN = c * steps, fl = Math.floor(sN), fr = sN - fl;
          const stepped = (fl + smoothstep(0.55, 0.92, fr)) / steps;   // benches and cliffs
          e = top - 0.8 * (0.8 * stepped + 0.2 * c) - 0.06 * smoothstep(0.93, 1, c);
          break;
        }
        case 'badlands': {
          const f = fractal(u, v, o), r = fractal(u * 3.1 + 17, v * 3.1 - 5, { ...o, kind: 'ridged', octaves: 5 });
          e = 0.7 * smoothstep(0.25, 0.75, f) + 0.3 * Math.pow(r, 1.3) * (0.3 + 0.7 * f);
          break;
        }
        case 'volcano': {
          const size = 0.46 / (Math.max(0.4, p.scale) * km), wob = fractal(nx * 3 * km + 4, ny * 3 * km - 2, ow) - 0.5, wob2 = fractal(nx * 3 * km - 9, ny * 3 * km + 6, ow) - 0.5;
          const dx = nx - 0.5 + wob * 0.12 * p.warp, dy = ny - 0.5 + wob2 * 0.12 * p.warp, d = Math.hypot(dx, dy) / size, a = Math.atan2(dy, dx);
          const cone = Math.pow(Math.max(0, 1 - d), 1.7) + 0.12 * Math.exp(-d * d * 1.5);
          const rim = 0.11, lip = Math.pow(1 - rim, 1.7) + 0.12 * Math.exp(-rim * rim * 1.5);
          const body = d < rim ? lip - 0.16 * (1 - (d / rim) * (d / rim)) : cone;
          // gullies run straight down the flanks; a few low spatter cones stand at its foot
          const gully = fractal(a * 5.5, d * 1.2, { ...o, kind: 'ridged', octaves: 4 });
          e = body * (1 - 0.14 * gully * smoothstep(rim, rim + 0.2, d)) + 0.05 * fractal(u * 2, v * 2, o) * (0.3 + 0.7 * smoothstep(0.5, 1.1, d))
            + 0.07 * smoothstep(0.72, 0.8, fractal(nx * 7 * km + 3, ny * 7 * km, ow)) * smoothstep(0.5, 0.8, d) * (1 - smoothstep(1, 1.3, d));
          break;
        }
        case 'craters':
          e = 0.5 * fractal(u * 0.6, v * 0.6, o) + craters(u, v, p.seed, Math.max(2, Math.min(6, Math.round(p.detail)))) + 0.03 * fractal(u * 5, v * 5, o);
          break;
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
      if (spur > 0) {
        // spurs and side ridges at two finer sizes, on the high ground: what a slope is made of when seen from far off
        const rel = smoothstep(0.02, 0.5, e);
        e += spur * rel * (0.17 * (fractal(u * 3.7 + 31, v * 3.7 - 17, od) - 0.5) + 0.07 * (fractal(u * 11.3 - 5, v * 11.3 + 9, od) - 0.5));
        if (algo === 'fjords') e = Math.max(e, 0);
      }
      out[y * w + x] = e;
      if (e < mn) mn = e;
      if (e > mx) mx = e;
    }
    if (prog && (y & 63) === 0) prog((y / h) * shapeEnd);
  }
  // normalise into the requested window, then shape
  const rng = mx - mn || 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let e = (out[i] - mn) / rng;
      if (p.terraces > 0 && algo !== 'plateau') {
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
  if (wear <= 0 || L < 48) return out;
  // weathering at true scale: rain cuts gullies and spreads fans, then loose rock settles.
  // (Rain on coarser copies first, for trunk valleys, was tried: it buried the valleys in flat fill.)
  const c = { w, h, cell: (p.world ?? 4032) / (L - 1), range: p.range ?? 600 };
  let worn = hydraulic(out, c, { ...DEFAULT_HYDRAULIC, density: 0.25 + 0.75 * wear, lifetime: 70, capacity: 0.7, erosion: 0.15 + 0.3 * wear, radius: 1, seed: p.seed },
    (_l, f) => prog?.(shapeEnd + (0.92 - shapeEnd) * f));
  worn = thermal(worn, c, { talus: algo === 'rounded' ? 30 : 42, iterations: algo === 'rounded' ? 14 : 6, strength: 0.45 }, (_l, f) => prog?.(0.92 + 0.08 * f));
  // the sea stays flat: nothing is cut below it or dumped into it
  const sea = algo === 'fjords' ? p.base + 1e-6 : 0;
  for (let i = 0; i < worn.length; i++) worn[i] = algo === 'fjords' && out[i] <= sea ? out[i] : clamp(Math.max(worn[i], sea), 0, 1);
  return worn;
}

/** Dune-control mapping for the generic sliders, shared with the dialog labels. */
export const duneSettings = (p: GenParams) => ({
  sand: 1 + ((p.roughness - 0.2) / 0.6) * 9,
  sweeps: 60 + Math.round(p.detail) * 40,
  spread: Math.min(1, p.warp / 2),
});

/**
 * A dunescape in two sizes, both from the slab model and both sized in metres: small dunes
 * (4 m cells: crests some 60–150 m apart, a few metres high) riding on megadunes (14 m cells:
 * ridges some 400–700 m apart, tens of metres high), as in a real sand sea. The small dunes die out
 * on the slip faces of the large ones, and both swell and fade across the map. Each size is a
 * periodic tile laid over the world, bent by a slow warp so the repeat does not show.
 *
 * scale = dune size, detail = maturity, roughness = sand supply, warp = wind spread, mega = how
 * much megadune there is under the small dunes.
 */
function dunescape(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const L = Math.max(w, h), world = p.world ?? 2016, range = p.range ?? 512, px = world / L;
  const sc = Math.max(0.25, p.scale), ds = duneSettings(p), mega = Math.max(0, p.mega ?? 0);
  const quick = L <= 300, cap = L <= 128 ? 64 : quick ? 128 : 512;
  const tile = (cell: number, most: number) => Math.min(most, Math.max(32, 1 << Math.ceil(Math.log2(world / cell))));
  // the small dunes cannot be finer than the picture can show
  const cA = Math.max(4 * sc, quick ? 0 : 1.5 * px), cB = Math.max(14 * sc, 3 * cA);
  const nA = tile(cA, cap), nB = tile(cB, cap >> 1);
  const sweeps = quick ? ds.sweeps * 0.6 : ds.sweeps;
  const A = smoothWrap(duneField({ n: nA, sand: Math.min(ds.sand, mega > 0 ? 2.2 + ds.sand * 0.25 : ds.sand), sweeps: sweeps * 0.5, spread: ds.spread, seed: p.seed }, f => prog?.(f * 0.75)), nA, quick ? 2 : 0);
  const B = mega > 0 ? smoothWrap(duneField({ n: nB, sand: ds.sand, sweeps: sweeps * 0.8, spread: ds.spread, seed: p.seed + 101 }, f => prog?.(0.75 + f * 0.15)), nB, 1) : null;
  const dial = p.height / 0.25, kA = ((SLAB * cA) / range) * dial, kB = ((SLAB * cB) / range) * dial * mega * 0.78; // megadune faces lie a little under the angle of repose
  const from = ((p.windDir ?? 300) * Math.PI) / 180, bx = -Math.sin(from), by = Math.cos(from);
  // both sizes are kept under their own height, so no face is steeper than sand can stand
  const oW = { octaves: 3, lacunarity: 2, gain: 0.5, seed: p.seed + 17, kind: 'fbm' as NoiseKind };
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const X = (x - w / 2) * px, Y = (y - h / 2) * px;          // metres from the middle
      const u = X * bx + Y * by, v = -X * by + Y * bx;           // u runs downwind
      // a slow bend of the crest lines, and where the sand is thick or thin
      const wu = fractal(X / 1900 + 3, Y / 1900, oW) - 0.5, wv = fractal(X / 1900 - 7, Y / 1900 + 5, oW) - 0.5;
      const thick = fractal(X / 2600 + 11, Y / 2600 - 2, oW);
      let e = (fractal(X / 900, Y / 900, oW) - 0.5) * (5 / range), small = 0.35 + 0.6 * thick;
      if (B) {
        const ub = (u + wu * 420 * sc) / cB, vb = (v + wv * 420 * sc) / cB;
        const b = Math.max(0, sampleWrap(B, nB, ub, vb));
        const fall = sampleWrap(B, nB, ub - 0.5, vb) - sampleWrap(B, nB, ub + 0.5, vb); // slabs per cell, downwind
        e += b * kB * (0.45 + 0.5 * thick);
        small *= 1 - 0.85 * smoothstep(0.7, 1.5, fall) * Math.min(1, mega);
      }
      const ua = (u + wu * 110 * sc) / cA, va = (v + wv * 110 * sc) / cA;
      e += Math.max(0, sampleWrap(A, nA, ua, va)) * kA * small;
      out[y * w + x] = clamp(p.base + e, 0, 1);
    }
    if (prog && (y & 63) === 0) prog(0.9 + (0.1 * y) / h);
  }
  return out;
}

/**
 * Simulated dune field at true scale: the slab model runs on a periodic grid
 * whose cells are ~4 px × dune size, then is rotated to the wind direction
 * and sampled with a smooth cubic filter.
 */
function duneTerrain(w: number, h: number, p: GenParams, prog?: (f: number) => void): Float32Array {
  const L = Math.max(w, h), world = p.world ?? 2016, range = p.range ?? 512;
  if (p.mega !== undefined) return dunescape(w, h, p, prog);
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
  const t = sorted[Math.floor((1 - cover) * (n - 1))], tTop = sorted[Math.floor(0.995 * (n - 1))];

  // 2. compose. The block builds up gradually from the sand to its summit (no cut-out wall):
  //    the big shape comes straight from the massif field, carved by joint-guided ridges and
  //    ravines and by cross-grain slots, then eroded so gullies run down the flanks and their
  //    debris spreads onto the floor.
  const z = new Float32Array(n);
  const slotW = 9, slotSpacing = Math.max(60, 420 - p.detail * 25); // metres
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, X = x * cell, Y = y * cell;
      const u = X * ca + Y * sa, v = -X * sa + Y * ca;
      const floor = p.base * range + (fractal(X / 6000, Y / 6000, oW) - 0.5) * 14 + (fractal(X / 900, Y / 900, oJ) - 0.5) * 2;
      const e = (M[i] - t) / Math.max(1e-6, tTop - t);   // 0 at the outline, 1 at the highest summits
      if (e < -0.1) { z[i] = floor / range; continue; }
      // profile: sand / scree ramp that climbs gradually, then the wall (its line wanders),
      // then a rounded whaleback dome
      const wallAt = 0.22 + 0.12 * (fractal(u / 260, v / 340, oW) - 0.5);
      const ramp = Math.pow(smoothstep(-0.1, wallAt + 0.04, e), 1.6);
      const wall = smoothstep(wallAt, wallAt + 0.05, e);
      const dome = smoothstep(wallAt, 1, e);
      let top = H * (0.22 * ramp + 0.5 * wall + 0.28 * (1 - (1 - dome) * (1 - dome)));
      // joint-guided ridges and ravines (along and across the grain), beehive domes
      const r = fractal(u / 140, v / 380, oD) * 0.65 + fractal(u / 380, v / 120, oD) * 0.35;
      const bee = fractal(u / 170, v / 190, oB);
      const cut = p.roughness * (0.45 * (1 - r) + 0.15 * (1 - bee)) * (0.3 + 0.7 * wall);
      top *= 1 - cut;
      // fissures between knobs
      const fis = Math.max(fractal(u / 55, v / 130, oF), fractal(u / 120, v / 50, oF) * 0.8);
      top *= 1 - 0.18 * p.roughness * smoothstep(0.6, 0.88, fis);
      // cross-grain joint slots: dark lines across the blocks, many die out part-way
      const ph = v / (slotSpacing * 1.3) + (fractal(u / 600, v / 900, oJ) - 0.5) * 1.1 + (fractal(u / 150, v / 150, oJ) - 0.5) * 0.15;
      const k = Math.round(ph), dSlot = Math.abs(ph - k) * slotSpacing * 1.3;
      const wS = slotW * 1.3 * (0.6 + 0.9 * fractal(k * 3.1, u / 300, oJ));
      const reach = smoothstep(0.4, 0.55, fractal(k * 2.3 + 5, u / 450, oJ));
      top *= 1 - 0.6 * (1 - smoothstep(wS * 0.35, wS, dSlot)) * reach * Math.min(1, p.detail / 6);
      z[i] = (floor + Math.max(0, top)) / range;
    }
    if (prog && (y & 63) === 0) prog(0.3 + (0.3 * y) / h);
  }
  // 3. weathering: rain carves gullies down the flanks and fans debris onto the floor,
  //    then loose material settles to its angle of repose.
  const c = { w, h, cell, range };
  let out = hydraulic(z, c, { ...DEFAULT_HYDRAULIC, density: 0.8, lifetime: 80, capacity: 0.8, erosion: 0.4, radius: 1, seed: p.seed },
    (_l, f) => prog?.(0.6 + 0.3 * f));
  out = thermal(out, c, { talus: 50, iterations: 8, strength: 0.5 }, (_l, f) => prog?.(0.9 + 0.1 * f));
  for (let i = 0; i < n; i++) out[i] = clamp(out[i], 0, 1);
  return out;
}

