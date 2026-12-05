// Surface (sediment & albedo) settings: every slider of the original painter,
// with metadata so the inspector can build its controls from this table.

import { moveShape, shapeField, type ShapeGeo } from './shapes';

export const DEFAULT_COLORS = ['#d0a286', '#b38b75', '#be8e7a', '#caaa8c', '#d3a98d']; // layer 0..4
export const DEFAULT_TINTS = ['#bd7b6b', '#725a61']; // warm, cool

export interface SurfaceSettings {
  res: number; smooth: number; droplets: number; capacity: number; lifetime: number; seed: number; convergence: number;
  windDir: number; windStr: number; windLife: number; windSteer: number;
  siltAmt: number; pondAmt: number; debrisAmt: number; flowAmt: number; flowThr: number; contrast: number; slopeCut: number; jitScale: number; jitAmp: number;
  colors: string[]; tints: string[];
  macro: number; macroBroad: number; relief: number; strata: number; strataScale: number; bleach: number; sheet: number; chanDark: number; corridor: number; trunk: number; speck: number;
  wipe: number; slopeAware: boolean;
  /** 'sediment': the original painter's model; 'desert': rock / sand model for arid landscapes. Kept in step with `type` for the two types that are these models. */
  model: 'sediment' | 'desert';
  /** The surface type (core/surftype.ts): the node graph that makes the colour and the layers. Absent (older projects): the type named by `model`. */
  type?: string;
  /** Values of the settings a surface type's graph declares (its Slider and Colour nodes), by key. A missing one has the node's default. */
  params?: Record<string, number | string>;
}

export const DEFAULT_SURFACE: SurfaceSettings = {
  res: 1024, smooth: 2, droplets: 350000, capacity: 0.55, lifetime: 60, seed: 40, convergence: 3.5,
  windDir: 360, windStr: 1, windLife: 425, windSteer: 0.95,
  siltAmt: 1, pondAmt: 0.65, debrisAmt: 0.71, flowAmt: 1, flowThr: 0.61, contrast: 1, slopeCut: 2, jitScale: 116, jitAmp: 0.37,
  colors: DEFAULT_COLORS.slice(), tints: DEFAULT_TINTS.slice(),
  macro: 1.04, macroBroad: 0.5, relief: 0.17, strata: 0.95, strataScale: 4, bleach: 0.37, sheet: 1.5, chanDark: 0.49, corridor: 1.35, trunk: 1, speck: 0,
  wipe: 0.5, slopeAware: true, model: 'sediment',
};

export type Kind = 'sim' | 'wind' | 'live';

/** Longest side of the quick preview analysis, in texels. */
export const PREVIEW_RES = 256;

/**
 * Simulation settings for a preview at PREVIEW_RES: the same look, much less work. Settings
 * counted in working texels (smoothing, droplet lifetime) and the droplet count shrink with it.
 * `w`, `h` is the terrain size.
 */
export function previewSim(S: SurfaceSettings, w: number, h: number) {
  const L = Math.max(w, h), full = Math.min(L, S.res), res = Math.min(PREVIEW_RES, full), k = res / full;
  return {
    res, smooth: S.smooth * k, droplets: Math.max(20000, Math.round(S.droplets * k * k)), capacity: S.capacity,
    lifetime: Math.max(12, Math.round(S.lifetime * k)), seed: S.seed, convergence: S.convergence,
  };
}
export interface SliderDef { key: keyof SurfaceSettings; label: string; min: number; max: number; step: number; fmt?: (v: number) => string; kind: Kind; tip?: string }

const f2 = (v: number) => v.toFixed(2);
const kfmt = (v: number) => (v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : Math.round(v / 1000) + 'k');

export const SURFACE_SECTIONS: { title: string; note?: string; sliders: SliderDef[] }[] = [
  {
    title: 'Simulation', note: 'Dragging shows a quick, coarse preview. Press Re-run for the full analysis.',
    sliders: [
      { key: 'smooth', label: 'Pre-smoothing', min: 0, max: 12, step: 0.5, fmt: v => (v ? v + ' px' : 'off'), kind: 'sim', tip: 'Removes sculpt ridging before anything is measured (analysis only)' },
      { key: 'droplets', label: 'Droplets', min: 50000, max: 2000000, step: 50000, fmt: kfmt, kind: 'sim' },
      { key: 'capacity', label: 'Sediment capacity', min: 0.1, max: 2, step: 0.05, fmt: f2, kind: 'sim' },
      { key: 'lifetime', label: 'Droplet lifetime', min: 20, max: 150, step: 5, kind: 'sim' },
      { key: 'convergence', label: 'Flow convergence', min: 1, max: 6, step: 0.1, fmt: v => v.toFixed(1), kind: 'sim' },
      { key: 'seed', label: 'Seed', min: 1, max: 50, step: 1, kind: 'sim' },
    ],
  },
  {
    title: 'Wind', note: 'Direction, carry and steering show a quick preview as you drag and the full wind when you let go.',
    sliders: [
      { key: 'windDir', label: 'Wind from', min: 0, max: 360, step: 1, fmt: v => v + '°', kind: 'wind' },
      { key: 'windLife', label: 'Carry distance', min: 30, max: 500, step: 5, kind: 'wind' },
      { key: 'windSteer', label: 'Terrain steering', min: 0, max: 2, step: 0.05, fmt: f2, kind: 'wind' },
      { key: 'windStr', label: 'Strength', min: 0, max: 2, step: 0.01, fmt: f2, kind: 'live' },
    ],
  },
  {
    title: 'Masks',
    sliders: [
      { key: 'siltAmt', label: 'Silt deposit', min: 0, max: 2, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'pondAmt', label: 'Basin pooling', min: 0, max: 1, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'debrisAmt', label: 'Debris', min: 0, max: 1, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'flowAmt', label: 'Flow strength', min: 0, max: 2, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'flowThr', label: 'Flow threshold', min: 0.1, max: 0.95, step: 0.005, fmt: f2, kind: 'live' },
      { key: 'contrast', label: 'Mask contrast', min: 1, max: 16, step: 0.1, fmt: v => v.toFixed(1), kind: 'live' },
      { key: 'slopeCut', label: 'Slope cutoff', min: 0, max: 70, step: 0.5, fmt: v => v.toFixed(1) + '°', kind: 'live' },
      { key: 'jitScale', label: 'Noise scale', min: 8, max: 600, step: 1, kind: 'live' },
      { key: 'jitAmp', label: 'Noise amount', min: 0, max: 1, step: 0.01, fmt: f2, kind: 'live' },
    ],
  },
  {
    title: 'Richness',
    note: 'Mineral variation follows the terrain: warm tint on uplands and rugged ground, cool tint in lowlands and near drainage. The index map still comes only from the five layers.',
    sliders: [
      { key: 'macro', label: 'Mineral variation', min: 0, max: 1.5, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'macroBroad', label: 'Landform scale', min: 0, max: 1, step: 0.01, fmt: v => (v < 0.5 ? 'local ' : 'regional ') + v.toFixed(2), kind: 'live' },
      { key: 'strata', label: 'Strata bands', min: 0, max: 1.5, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'strataScale', label: 'Band count', min: 2, max: 80, step: 1, kind: 'live' },
      { key: 'relief', label: 'Relief tone', min: 0, max: 2, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'bleach', label: 'Windward bleach', min: 0, max: 1, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'sheet', label: 'Sediment veils', min: 0, max: 3, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'chanDark', label: 'Channel tone', min: 0, max: 1, step: 0.01, fmt: v => (v < 0.5 ? 'pale ' : 'dark ') + v.toFixed(2), kind: 'live' },
      { key: 'corridor', label: 'Channel corridor', min: 0, max: 3, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'trunk', label: 'Trunk channel width', min: 0, max: 3, step: 0.01, fmt: f2, kind: 'live' },
      { key: 'speck', label: 'Fine grain', min: 0, max: 1.5, step: 0.01, fmt: f2, kind: 'live' },
    ],
  },
];

export const LAYER_NAMES = ['Bedrock', 'Flat rock', 'Debris', 'Silt', 'Sand'];
export const DESERT_NAMES = ['Rock walls', 'Rock tops', 'Debris', 'Orange sand', 'Red sand'];
export const TINT_NAMES = { sediment: ['Warm tint', 'Cool tint'], desert: ['Pale ramps, wadis', 'Brown rock'] };

export function hexLin(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255].map(c => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
}

/** Reference image → five layer colours + two tints (brightness bands, so darks and lights survive). */
export function matchColours(px: Uint8ClampedArray): { colors: string[]; tints: string[] } {
  const n = px.length / 4, list: number[][] = [];
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    list.push([r, g, b, 0.2126 * r + 0.7152 * g + 0.0722 * b, (Math.max(r, g, b) - Math.min(r, g, b)) / (Math.max(r, g, b) + 1)]);
  }
  const mean = (l: number[][]) => { const m = [0, 0, 0]; for (const p of l) { m[0] += p[0]; m[1] += p[1]; m[2] += p[2]; } return m.map(v => v / Math.max(1, l.length)); };
  const hex = (c: number[]) => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const byLum = list.slice().sort((a, b) => a[3] - b[3]);
  const band = (lo: number, hi: number) => mean(byLum.slice(Math.floor(lo * n), Math.max(Math.floor(lo * n) + 1, Math.floor(hi * n))));
  const bySat = list.slice().sort((a, b) => a[4] - b[4]);
  return {
    colors: [hex(band(0.12, 0.32)), hex(band(0.42, 0.62)), hex(band(0, 0.025)), hex(band(0.8, 0.93)), hex(band(0.965, 1))],
    tints: [hex(mean(bySat.slice(Math.floor(n * 0.95)))), hex(mean(bySat.slice(0, Math.ceil(n * 0.05))))],
  };
}

export interface SurfaceData { W: number; H: number; A: Float32Array; B: Float32Array; C: Float32Array; D: Float32Array; E: Float32Array; F?: Float32Array; cell: number; ms: number }

/**
 * One-click looks. Only "live" settings, so applying one never re-runs the
 * simulation. Colour slots: 0 bedrock (steep), 1 flat ground, 2 debris /
 * gravel, 3 silt / pans, 4 wind-laid sand. On dune fields slot 1 is the
 * dominant sand colour, so the slope cut-off is raised above the slip-face angle.
 */
const DUNE_BASE: Partial<SurfaceSettings> = {
  slopeCut: 40, windStr: 0.12, siltAmt: 0.25, pondAmt: 0.2, debrisAmt: 0.2, flowAmt: 0.1, flowThr: 0.85, contrast: 1.4,
  jitScale: 220, jitAmp: 0.1, macro: 0.55, macroBroad: 0.6, relief: 0.25, strata: 0, strataScale: 6, bleach: 0.15,
  sheet: 0.3, chanDark: 0.15, corridor: 0.1, trunk: 0.15, speck: 0.08,
};
export const LOOKS: { id: string; label: string; patch: Partial<SurfaceSettings> }[] = [
  { id: 'sahara', label: 'Sahara', patch: { ...DUNE_BASE, model: 'desert', type: 'desert', colors: ['#9a6a45', '#c98f57', '#a4825f', '#d2b38a', '#cf9558'], tints: ['#c8773d', '#a98d72'] } },
  { id: 'namib', label: 'Namib', patch: { ...DUNE_BASE, model: 'desert', type: 'desert', colors: ['#7d4b31', '#b8653a', '#7c6150', '#cdb89c', '#bf6d3f'], tints: ['#b0512a', '#94796b'] } },
  // Wadi Rum: albedo measured on Sentinel-2 L2A reflectance (July 2026) over the Copernicus
  // DEM, by distance from the rock outline (see docs/colour-from-data.md)
  {
    id: 'wadirum', label: 'Wadi Rum', patch: {
      model: 'desert', type: 'desert', windDir: 25, windStr: 0.35, macro: 1, macroBroad: 0.6, debrisAmt: 1, flowAmt: 0.2, flowThr: 0.8,
      sheet: 0.5, bleach: 0, strata: 0.7, strataScale: 10, speck: 0.25,
      colors: ['#614227', '#b39373', '#7c5938', '#8d5e3a', '#894612'], tints: ['#996942', '#7c5d3f'],
    },
  },
  { id: 'arabia', label: "Rub' al Khali", patch: { ...DUNE_BASE, model: 'desert', type: 'desert', colors: ['#94704f', '#c99a6d', '#a08a6c', '#d8c7a8', '#cfa071'], tints: ['#c3834d', '#ab987f'] } },
  {
    id: 'painter', label: 'Painter default', patch: {
      model: 'sediment', type: 'sediment', colors: DEFAULT_COLORS.slice(), tints: DEFAULT_TINTS.slice(), slopeCut: 2, windStr: 1, siltAmt: 1, pondAmt: 0.65, debrisAmt: 0.71, flowAmt: 1,
      flowThr: 0.61, contrast: 1, jitScale: 116, jitAmp: 0.37, macro: 1.04, macroBroad: 0.5, relief: 0.17, strata: 0.95, strataScale: 4,
      bleach: 0.37, sheet: 1.5, chanDark: 0.49, corridor: 1.35, trunk: 1, speck: 0,
    },
  },
  // a type made of small nodes: its colours and sliders are the graph's own (see core/surftype.ts)
  { id: 'alpine', label: 'Alpine', patch: { type: 'alpine', params: {} } },
];

/**
 * Brings a look from an older project up to date: its surface type is the one its colour model
 * names. Without this a surface over the base would take the base's type.
 */
export function normaliseLook<T extends Partial<SurfaceSettings>>(l: T): T {
  if (!l.type && l.model) l.type = l.model;
  if (l.type) l.params ??= {};
  return l;
}

// ---------------------------------------------------------------- surfaces
// A terrain has one base surface (the settings above, covering everything) and any number of
// surfaces over it. Each has a look of its own and a mask that says where it shows: the areas of
// shape layers, what was painted, the whole terrain, optionally limited to a height or slope
// range. They are laid over the base in order, like layers. The analysis (water, wind) is one
// and the same for all of them.

/** The settings a surface has of its own: colours, colour model and everything that only changes how the analysis is coloured. */
export const LOOK_KEYS: (keyof SurfaceSettings)[] = [
  ...SURFACE_SECTIONS.flatMap(s => s.sliders).filter(s => s.kind === 'live').map(s => s.key), 'colors', 'tints', 'model', 'type', 'params',
];
export type SurfaceLook = Partial<SurfaceSettings>;

/** A copy of the look in some settings (or of a patch: keys it does not have are left out). */
export function lookOf(S: Partial<SurfaceSettings>): SurfaceLook {
  const out: any = {};
  for (const k of LOOK_KEYS) if (S[k] !== undefined) out[k] = Array.isArray(S[k]) ? (S[k] as string[]).slice() : k === 'params' ? { ...S.params } : S[k];
  return out;
}

export interface SurfaceLayer {
  id: string; name: string; visible: boolean; opacity: number;
  /** 'areas': shows in the areas of the chosen shape layers and where it was painted. 'all': the whole terrain. */
  cover: 'areas' | 'all';
  /** Ids of the shape layers whose area it covers. */
  areas: string[];
  /** True once its mask was painted on. */
  painted: boolean;
  /** Only between these heights (metres) / slopes (degrees). null = no limit. */
  height: [number, number] | null;
  slope: [number, number] | null;
  /** Width of the fade at those limits, 0..1. */
  soft: number;
  /** How much the limits are broken up so they do not follow a contour line, 0..1. */
  rough: number;
  look: SurfaceLook;
}

let surfSeq = 0;
export function newSurface(name: string, from: Partial<SurfaceSettings>, o: Partial<SurfaceLayer> = {}): SurfaceLayer {
  return {
    id: `s${Date.now().toString(36)}${(surfSeq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, visible: true, opacity: 1,
    cover: 'areas', areas: [], painted: false, height: null, slope: null, soft: 0.3, rough: 0.4, look: normaliseLook(lookOf(from)), ...o,
  };
}

/** Longest side of a surface mask, in texels. Masks are soft, so they need no more. */
export const MASK_MAX = 1024;
export function maskSize(w: number, h: number): { W: number; H: number } {
  const k = Math.min(1, MASK_MAX / Math.max(w, h));
  return { W: Math.max(1, Math.round(w * k)), H: Math.max(1, Math.round(h * k)) };
}

// A mask is RGBA8: R the area of the surface's shapes (worked out, not stored by hand),
// G painted in, B painted out. Where it shows = max(R, G) × (1 − B).

/**
 * Writes the shapes' area into a mask's R channel. The mask covers a terrain `tw` × `th` texels
 * of `cell` metres; shapes are in metres. Every edge fades over at least two mask texels.
 */
export function maskAreas(M: Uint8Array, W: number, H: number, shapes: ShapeGeo[], tw: number, th: number, cell: number) {
  for (let i = 0; i < W * H; i++) M[i * 4] = 0;
  // mask texel j has its centre at terrain texel (j + 0.5) × tw / W − 0.5
  const kx = tw / W, ky = th / H, mc = cell * kx, offX = (0.5 * kx - 0.5) * cell, offY = (0.5 * ky - 0.5) * cell;
  for (const s of shapes) {
    const g = { ...moveShape(s, -offX, -offY), falloff: Math.max(s.falloff, 2 * mc) };
    const f = shapeField(g, { w: W, h: H, cell: mc, range: 1 });
    for (let i = 0; i < W * H; i++) { const v = Math.round(f[i] * 255); if (v > M[i * 4]) M[i * 4] = v; }
  }
}

/**
 * One brush stamp on a mask: paints the surface in, or out with `erase`. `fall(d)` is the brush
 * profile (1 in the middle, 0 at distance 1). Returns the texels it changed (inclusive), or null.
 */
export function stampMask(M: Uint8Array, W: number, H: number, cx: number, cy: number, r: number, amount: number, erase: boolean, fall: (d: number) => number) {
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
  if (x1 < x0 || y1 < y0) return null;
  const [up, down] = erase ? [2, 1] : [1, 2];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const a = fall(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r) * amount;
    if (a <= 0) continue;
    const i = (y * W + x) * 4;
    M[i + up] = Math.min(255, M[i + up] + Math.max(1, (255 - M[i + up]) * a));
    M[i + down] = M[i + down] * (1 - a);
  }
  return { x0, y0, x1, y1 };
}

/** How much of the surface shows at a mask texel (0..1), before limits and opacity. */
export function maskAt(M: Uint8Array, i: number, all = false): number {
  return (Math.max(M[i * 4], M[i * 4 + 1], all ? 255 : 0) / 255) * (1 - M[i * 4 + 2] / 255);
}

/** A mask at another size (the terrain was resized). */
export function resizeMask(M: Uint8Array, W: number, H: number, W2: number, H2: number): Uint8Array {
  if (W === W2 && H === H2) return M;
  const out = new Uint8Array(W2 * H2 * 4);
  for (let y = 0; y < H2; y++) {
    const fy = Math.min(H - 1, Math.max(0, ((y + 0.5) * H) / H2 - 0.5)), y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), v = fy - y0;
    for (let x = 0; x < W2; x++) {
      const fx = Math.min(W - 1, Math.max(0, ((x + 0.5) * W) / W2 - 0.5)), x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), u = fx - x0;
      for (let c = 0; c < 4; c++) {
        const a = M[(y0 * W + x0) * 4 + c], b = M[(y0 * W + x1) * 4 + c], d = M[(y1 * W + x0) * 4 + c], e = M[(y1 * W + x1) * 4 + c];
        out[(y * W2 + x) * 4 + c] = Math.round(a + (b - a) * u + (d - a) * v + (a - b - d + e) * u * v);
      }
    }
  }
  return out;
}

/**
 * A height or slope limit as the shader takes it: from, to, half the fade, on. `max` is the top
 * of the scale; a limit at either end of the scale is open on that side.
 */
export function limitUniform(lim: [number, number] | null, max: number, fade: number): [number, number, number, number] {
  if (!lim || (lim[0] <= 0 && lim[1] >= max)) return [-1, 2, 0, 0];
  return [lim[0] <= 0 ? -1 : lim[0] / max, lim[1] >= max ? 2 : lim[1] / max, fade, 1];
}
