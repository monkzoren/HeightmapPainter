// Surface (sediment & albedo) settings: every slider of the original painter,
// with metadata so the inspector can build its controls from this table.

export const DEFAULT_COLORS = ['#d0a286', '#b38b75', '#be8e7a', '#caaa8c', '#d3a98d']; // layer 0..4
export const DEFAULT_TINTS = ['#bd7b6b', '#725a61']; // warm, cool

export interface SurfaceSettings {
  res: number; smooth: number; droplets: number; capacity: number; lifetime: number; seed: number; convergence: number;
  windDir: number; windStr: number; windLife: number; windSteer: number;
  siltAmt: number; pondAmt: number; debrisAmt: number; flowAmt: number; flowThr: number; contrast: number; slopeCut: number; jitScale: number; jitAmp: number;
  colors: string[]; tints: string[];
  macro: number; macroBroad: number; relief: number; strata: number; strataScale: number; bleach: number; sheet: number; chanDark: number; corridor: number; trunk: number; speck: number;
  wipe: number; slopeAware: boolean;
  /** 'sediment': the original painter's model; 'desert': rock / sand model for arid landscapes. */
  model: 'sediment' | 'desert';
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
  { id: 'sahara', label: 'Sahara', patch: { ...DUNE_BASE, model: 'desert', colors: ['#9a6a45', '#c98f57', '#a4825f', '#d2b38a', '#cf9558'], tints: ['#c8773d', '#a98d72'] } },
  { id: 'namib', label: 'Namib', patch: { ...DUNE_BASE, model: 'desert', colors: ['#7d4b31', '#b8653a', '#7c6150', '#cdb89c', '#bf6d3f'], tints: ['#b0512a', '#94796b'] } },
  // Wadi Rum: albedo measured on Sentinel-2 L2A reflectance (July 2026) over the Copernicus
  // DEM, by distance from the rock outline (see docs/colour-from-data.md)
  {
    id: 'wadirum', label: 'Wadi Rum', patch: {
      model: 'desert', windDir: 25, windStr: 0.35, macro: 1, macroBroad: 0.6, debrisAmt: 1, flowAmt: 0.2, flowThr: 0.8,
      sheet: 0.5, bleach: 0, strata: 0.7, strataScale: 10, speck: 0.25,
      colors: ['#614227', '#b39373', '#7c5938', '#8d5e3a', '#894612'], tints: ['#996942', '#7c5d3f'],
    },
  },
  { id: 'arabia', label: "Rub' al Khali", patch: { ...DUNE_BASE, model: 'desert', colors: ['#94704f', '#c99a6d', '#a08a6c', '#d8c7a8', '#cfa071'], tints: ['#c3834d', '#ab987f'] } },
  {
    id: 'painter', label: 'Painter default', patch: {
      model: 'sediment', colors: DEFAULT_COLORS.slice(), tints: DEFAULT_TINTS.slice(), slopeCut: 2, windStr: 1, siltAmt: 1, pondAmt: 0.65, debrisAmt: 0.71, flowAmt: 1,
      flowThr: 0.61, contrast: 1, jitScale: 116, jitAmp: 0.37, macro: 1.04, macroBroad: 0.5, relief: 0.17, strata: 0.95, strataScale: 4,
      bleach: 0.37, sheet: 1.5, chanDark: 0.49, corridor: 1.35, trunk: 1, speck: 0,
    },
  },
];
