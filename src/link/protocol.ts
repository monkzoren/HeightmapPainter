// Live link with the Unreal Editor plugin (unreal/HeightmapPainterLink): the wire format and
// the conversions, kept free of app and DOM code so they can be tested.
//
// The plugin serves on 127.0.0.1:<port>:
//   GET  /hp/status                         JSON: engine, project, landscapes, World Composition tiles
//   GET  /hp/heights?landscape=ID&x0=&y0=&x1=&y1=   a rectangle of the landscape, uint16 little-endian
//   GET  /hp/layer?landscape=ID&layer=NAME&x0=&y0=&x1=&y1=   one paint layer's weights, uint8 (protocol 2)
//   POST /hp/tiles                          JSON body { load: [package], unload: [package] } (protocol 5)
//   POST /hp/heights/set?landscape=ID      JSON body: the final heights, from an uploaded uint16 blob; the plugin
//                                         keeps them in an edit layer of its own (protocol 3)
//   GET  /hp/volumes?landscape=ID           JSON: actors tagged "Biome" or "Biome:<name>", as footprints on the
//                                         landscape in texels (protocol 4)
//   POST /hp/blob?id=&offset=&total=        one chunk of a large upload (kept until used)
//   POST /hp/weights?landscape=ID           JSON body: paint-layer weights from uploaded blobs
//   POST /hp/texture                        JSON body: texture asset from an uploaded RGBA blob
//
// Rectangles are in landscape coordinates (vertices), ends exclusive (protocol 5; older plugins
// take rows of the whole landscape and ignore x). Writes carry { x, y, width, height }.

export const DEFAULT_PORT = 30090;
export const PROTOCOL = 5;
/** The edit layer in Unreal that holds the app's heights. The app writes it and never reads it back. */
export const APP_EDIT_LAYER = 'Heightmap Painter';
/** Largest single request or response body. */
export const CHUNK = 4 * 1024 * 1024;

export interface UeLayer { name: string; hasInfo: boolean }
/** A rectangle of vertices: `w` × `h` of them from `x`, `y`. */
export interface UeRect { x: number; y: number; w: number; h: number }
/** What one loaded proxy of a landscape covers, in landscape coordinates, and the level (tile) it is in. */
export interface UePart extends UeRect { tile: string }
export interface UeLandscape {
  /** The landscape guid (protocol 5), or the actor path. */
  id: string;
  /** Path of the ALandscape actor, the id before protocol 5. Empty if only streaming proxies are loaded. */
  actor?: string;
  label: string;
  /** Landscape coordinates of the first loaded vertex (protocol 5). */
  min?: { x: number; y: number };
  /** Where landscape coordinate (0, 0) is in the world, in vertices (centimetres / scale). */
  origin?: { x: number; y: number };
  yaw?: number;
  parts?: UePart[];
  width: number;
  height: number;
  /** Landscape scale in centimetres (actor scale). */
  scale: { x: number; y: number; z: number };
  locationZ: number;
  layers: UeLayer[];
  editLayers: string[];
  /** Bumped whenever the landscape is edited in the editor (not by what the app sends). */
  revision: number;
  /** True if the landscape has edit layers, so the app can keep its heights in one (protocol 3). */
  canPushHeights?: boolean;
}
/** A biome volume in Unreal: an actor tagged "Biome", as its footprint on the landscape. Texels; yaw in degrees. */
export interface UeVolume { id: string; label: string; biome: string; shape: 'rect' | 'ellipse'; x: number; y: number; hx: number; hy: number; yaw: number }

/** A World Composition tile. `bounds` is its box in the world, in centimetres. */
export interface UeTile { package: string; name: string; layer: string; loaded: boolean; dirty: boolean; bounds?: UeRect }
export interface UeWorld { composition: boolean; canLoadTiles: boolean; tiles: UeTile[] }

export interface UeStatus { plugin: string; protocol: number; engine: string; project: string; landscapes: UeLandscape[]; world?: UeWorld }

/** Unreal maps 16-bit heights to ±256 × (Z scale / 100) metres around the actor. */
export function ueToMetres(h: number, zScale: number): number {
  return ((h - 32768) / 128) * (zScale / 100);
}

/**
 * Landscape heights → normalised terrain heights, height range and world size (metres).
 * The lowest point becomes 0 and the highest 1.
 */
export function heightsFromUnreal(raw: Uint16Array, ls: Pick<UeLandscape, 'width' | 'height' | 'scale'>) {
  const n = ls.width * ls.height;
  let lo = 65535, hi = 0;
  for (let i = 0; i < n; i++) { const v = raw[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  if (hi < lo) { lo = hi = 32768; }
  const range = Math.max(1, ueToMetres(hi, ls.scale.z) - ueToMetres(lo, ls.scale.z));
  const k = ueToMetres(32768 + 128, ls.scale.z) / range; // metres per 1/128 step, normalised
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = ((raw[i] - lo) / 128) * k;
  return {
    data,
    heightRange: range,
    worldSize: (Math.max(ls.width, ls.height) - 1) * (ls.scale.x / 100),
    /** world height of normalised 0, metres above the actor's 16-bit midpoint */
    baseMetres: ueToMetres(lo, ls.scale.z),
  };
}

/**
 * Normalised terrain heights → 16-bit landscape heights, the inverse of heightsFromUnreal.
 * `baseMetres` is the world height of normalised 0 (as returned by heightsFromUnreal).
 */
export function heightsToUnreal(data: Float32Array, heightRange: number, baseMetres: number, zScale: number): Uint16Array {
  const out = new Uint16Array(data.length), k = (heightRange * 128) / (zScale / 100), b = 32768 + (baseMetres * 128) / (zScale / 100);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(65535, Math.max(0, Math.round(b + data[i] * k)));
  return out;
}

/**
 * Three 8-bit weight maps (as rendered, each rounded on its own) → weights that sum to exactly
 * 255 per texel, the way Unreal stores them. The rounding error goes to the largest weight.
 */
export function normaliseWeights(maps: Uint8Array[]): Uint8Array[] {
  const n = maps[0].length, out = maps.map(m => new Uint8Array(m));
  for (let i = 0; i < n; i++) {
    let sum = 0, big = 0;
    for (let k = 0; k < out.length; k++) { sum += out[k][i]; if (out[k][i] > out[big][i]) big = k; }
    if (sum === 0) { out[out.length - 1][i] = 255; continue; } // nothing: last layer (rock)
    if (sum !== 255) {
      // scale, then put the rounding remainder on the biggest
      let s2 = 0;
      for (let k = 0; k < out.length; k++) { out[k][i] = Math.round((out[k][i] * 255) / sum); s2 += out[k][i]; }
      out[big][i] = Math.max(0, Math.min(255, out[big][i] + 255 - s2));
    }
  }
  return out;
}

/** Our three weight outputs, per colour model. */
export function weightNames(model: Model): [string, string, string] {
  return names(model).weights;
}

/**
 * What a surface type calls its outputs (core/surftype.ts): its three weights, the single masks
 * worth sending (channel, name, what it is) and its five index slots. `paint`: 'desert' where the
 * paint channels go by the Desert model's names.
 */
export interface SurfaceNames { weights: [string, string, string]; masks: [number, string, string][]; slots: string[]; paint?: 'desert' }
/** A surface type, or the name of one of the two types that are the old colour models. */
type Model = 'desert' | 'sediment' | SurfaceNames;
const OLD: Record<'desert' | 'sediment', SurfaceNames> = {
  desert: { weights: ['Sand', 'Debris', 'Rock'], masks: [[0, 'Dune sand', 'Sand outside the wadis'], [2, 'Wadi floors', 'Sand on the wadi floors']], slots: ['Rock walls', 'Rock tops', 'Debris', 'Orange sand', 'Red sand'], paint: 'desert' },
  sediment: { weights: ['Silt', 'Debris', 'Bedrock'], masks: [[2, 'Flow', 'Runoff channels'], [1, 'Debris (whole)', 'Debris, also where silt covers it']], slots: ['Bedrock', 'Flat rock', 'Debris', 'Silt', 'Sand'] },
};
const names = (m: Model): SurfaceNames => (typeof m === 'string' ? OLD[m] : m);

/**
 * Something the app can send as a paint layer. `sel` is the surface render it is read from and
 * `ch` the channel; an index source is the texels where the index map equals `index`.
 */
export interface Source { id: string; label: string; group: 'Weights' | 'Masks' | 'Colour layers' | 'Index map' | 'Biomes' | 'Final colour' | 'Lit colour'; sel: number; ch: number; index?: number; tip: string }

/** One row of the paint-layer mapping: an app source and the Unreal paint layer it fills ('' = not sent). */
export interface MapRow { src: string; layer: string }

/**
 * Everything the app can send as a paint layer, for a colour model.
 *  - Weights: the three blended weights; together they add up to 1.
 *  - Masks: single masks that overlap the weights (for layers without weight blending).
 *  - Colour layers: the five colour slots of the index map, one-hot; together they add up to 1.
 *  - Index map: the five in one layer, as slot ÷ 4.
 */
export function sources(model: Model, biomes: { id: string; name: string }[] = []): Source[] {
  const { weights: w, masks, slots } = names(model);
  return [
    ...w.map((label, k): Source => ({ id: `w${k}`, label, group: 'Weights', sel: 3 + k, ch: 0, tip: 'Blended weight; the three weights add up to 1' })),
    ...masks.map(([ch, label, tip]): Source => ({ id: `m${ch}`, label, group: 'Masks', sel: 6, ch, tip })),
    ...slots.map((label, k): Source => ({ id: `i${k}`, label, group: 'Colour layers', sel: 9, ch: 0, index: k, tip: 'Where this colour layer is on top (hard edge); the five add up to 1' })),
    // all five in one layer: which slot is on top, as slot ÷ 4, the same values as the index texture
    { id: 'ix', label: 'Index map', group: 'Index map', sel: 9, ch: 0, tip: 'Which colour layer is on top at each place, in one paint layer: its number ÷ 4 (0, 25 %, 50 %, 75 %, 100 %). Use a layer without weight blending; in a material round(value × 4) is the layer' },
    // the colour itself, one channel per paint layer, for a material that rebuilds it from three layers
    ...COLOUR_CHANNELS.map((c, k): Source => ({ id: `c${k}`, label: c, group: 'Final colour', sel: 1, ch: k, tip: `${c} of the final colour (the Albedo view), as linear values a material can use as Base Color` })),
    ...COLOUR_CHANNELS.map((c, k): Source => ({ id: `s${k}`, label: c, group: 'Lit colour', sel: 20, ch: k, tip: `${c} of the Satellite view: the final colour with the app's sun and shadows baked in` })),
    // a biome's own mask: where it is, faded across its falloff. Not rendered from the surface (sel -1).
    ...biomes.map((b): Source => ({ id: `b:${b.id}`, label: b.name, group: 'Biomes', sel: -1, ch: 0, tip: 'The area of this biome, fading across its falloff' })),
  ];
}

const COLOUR_CHANNELS = ['Red', 'Green', 'Blue'];
/** The groups whose sources are colour channels (rendered as sRGB, sent as linear). */
export const isColourGroup = (g: Source['group']) => g === 'Final colour' || g === 'Lit colour';

/** 8-bit sRGB → 8-bit linear, the way Unreal reads a paint layer's weight as a value. */
export function srgbToLinear8(src: Uint8Array): Uint8Array {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) { const c = v / 255; lut[v] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255); }
  const out = new Uint8Array(src.length);
  for (let i = 0; i < out.length; i++) out[i] = lut[src[i]];
  return out;
}

/** The mapping a new landscape starts with: the three weights, not yet assigned. */
export function defaultMap(): MapRow[] {
  return [0, 1, 2].map(k => ({ src: `w${k}`, layer: '' }));
}

/** Index map (index / 4 as 8-bit) → 255 where the texel has that index, else 0. */
export function indexMask(indexMap: Uint8Array, index: number): Uint8Array {
  const out = new Uint8Array(indexMap.length);
  for (let i = 0; i < out.length; i++) if (Math.round(indexMap[i] / 63.75) === index) out[i] = 255;
  return out;
}

/**
 * What is wrong with a mapping, or '' if it can be sent. `layers` are the landscape's paint layers.
 * Rows that are not sent are ignored.
 */
export function mapProblem(map: MapRow[], layers: UeLayer[], model: Model, biomes: { id: string; name: string }[] = []): string {
  const ids = new Set(sources(model, biomes).map(s => s.id)), seen = new Set<string>();
  for (const r of map) {
    if (!r.layer) continue;
    if (!ids.has(r.src)) return `Choose what to send to ${r.layer}`;
    if (!layers.some(l => l.name === r.layer && l.hasInfo)) return `The landscape has no paint layer "${r.layer}" with a layer info`;
    if (seen.has(r.layer)) return `${r.layer} is filled twice: each Unreal layer can take one source`;
    seen.add(r.layer);
  }
  return '';
}

/** True if the rows being sent can add up to more than 1 (they mix groups, or repeat a source). */
export function mapOverlaps(map: MapRow[], model: Model, biomes: { id: string; name: string }[] = []): boolean {
  const all = sources(model, biomes), sent = map.filter(r => r.layer).map(r => all.find(s => s.id === r.src)).filter(Boolean) as Source[];
  return new Set(sent.map(s => s.group)).size > 1 || sent.some(s => s.group === 'Masks' || s.group === 'Index map' || isColourGroup(s.group)) || new Set(sent.map(s => s.id)).size < sent.length;
}

/** Name hints per weight, best first. */
const HINTS: RegExp[][] = [
  [/sand|dune/i, /silt|mud|dust/i, /soil|dirt|ground/i, /grass/i],
  [/debris|scree|rubble|talus/i, /gravel|pebble/i, /stones?\b/i],
  [/bedrock|rock/i, /cliff|wall/i, /stone|slope|mountain/i],
];

/**
 * Fills in the mapping for a landscape: layers the landscape does not have are unset, and with
 * `guess` the unassigned weight rows get the paint layer whose name fits best.
 */
export function fitMap(map: MapRow[], layers: UeLayer[], guess: boolean): MapRow[] {
  const names = layers.filter(l => l.hasInfo).map(l => l.name);
  const out = map.map(r => ({ src: r.src, layer: names.includes(r.layer) ? r.layer : '' }));
  if (!guess) return out;
  // layers named like the channels of a colour (Mask_R, Mask_G, Mask_B) are meant for the final colour
  const rgb = names.map(n => (/R$/.test(n) ? [n, n.replace(/R$/, 'G'), n.replace(/R$/, 'B')] : null)).find(t => t && names.includes(t[1]) && names.includes(t[2]));
  if (rgb && out.length === 3 && out.every((r, k) => r.src === `w${k}` && !r.layer)) return rgb.map((layer, k) => ({ src: `c${k}`, layer }));
  const used = new Set(out.map(r => r.layer).filter(Boolean));
  for (const r of out) {
    const k = /^w[012]$/.test(r.src) ? Number(r.src[1]) : -1;
    if (r.layer || k < 0) continue;
    for (const re of HINTS[k]) {
      const hit = names.find(x => !used.has(x) && re.test(x));
      if (hit) { used.add(hit); r.layer = hit; break; }
    }
  }
  return out;
}

/** What a paint layer read from Unreal does in the app ('' = not read). */
export type ReadUse = '' | 'silt' | 'debris' | 'flow' | 'rock' | 'ramp' | 'red' | 'green' | 'blue' | 'index';
/**
 * How one Unreal paint layer is used. `lo`..`hi` (0..1) is the curve: weights at or below `lo`
 * count as nothing, at or above `hi` as full. A ramp also has its two colours and an opacity.
 */
export interface ReadRule {
  use: ReadUse; lo: number; hi: number; from: string; to: string; opacity: number;
  /**
   * For ramps whose masks already share each texel between them (biomes): colours are summed by
   * weight instead of laid one over the other, so the blend does not depend on their order.
   */
  shared?: boolean;
  /** For an index layer: the colour of each slot, in order. The layer holds slot ÷ (slots − 1). */
  slots?: string[];
}
/** The colours an index layer starts with, when the surface has none to give. */
export const INDEX_SLOTS = ['#6f6a64', '#9a8f7e', '#8a7a66', '#c9b48e', '#d9a56a'];
/** Which slot a weight of an index layer is: the app writes slot ÷ (slots − 1). */
export const slotOf = (weight: number, slots: number) => Math.min(slots - 1, Math.max(0, Math.round((weight / 255) * (slots - 1))));
const linToSrgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
export const DEFAULT_RULE: ReadRule = { use: '', lo: 0, hi: 1, from: '#6b4a2e', to: '#e8d9b0', opacity: 1 };

/** The ways a read layer can drive the colour, named for the colour model. */
export function readUses(model: Model): { id: ReadUse; label: string; tip: string }[] {
  const d = names(model).paint === 'desert';
  return [
    { id: 'silt', label: d ? 'Sand' : 'Silt (sediment)', tip: d ? 'Coloured as sand, also over rock' : 'Coloured as water-laid silt' },
    { id: 'debris', label: 'Debris', tip: 'Coloured as debris / scree' },
    { id: 'flow', label: d ? 'Wadi (water)' : 'Flow (water)', tip: d ? 'Coloured as a wadi floor' : 'Coloured as a runoff channel' },
    { id: 'rock', label: d ? 'Rock' : 'Bare rock', tip: d ? 'Coloured as rock' : 'Bare rock: no silt, debris or flow from the simulation' },
    { id: 'ramp', label: 'Colour ramp', tip: 'Its own gradient over the albedo: the first colour where the layer starts, the second where it is full' },
    { id: 'red', label: 'Colour: red', tip: 'The red of a colour kept in three paint layers (as Final colour is sent). Read red, green and blue together: they become the colour of the surface' },
    { id: 'green', label: 'Colour: green', tip: 'The green of a colour kept in three paint layers' },
    { id: 'blue', label: 'Colour: blue', tip: 'The blue of a colour kept in three paint layers' },
    { id: 'index', label: 'Index map', tip: 'A layer that holds which colour slot each place is, as slot ÷ 4 (as the index map is sent): every slot gets its own colour' },
  ];
}

const CHANNEL: Record<string, number> = { silt: 0, debris: 1, flow: 2, rock: 3 };

/**
 * Layers read from Unreal → what the surface shader takes: `paint` in the channels of the
 * surface paint (silt, debris, flow, bare rock; the strongest layer wins per channel), and
 * `colour`, what is laid over the albedo (sRGB, premultiplied alpha): first a colour read from
 * three layers (red, green, blue; linear values, as Final colour is sent), then index layers in
 * the colours of their slots, then the ramps in order.
 */
export function composeRead(layers: { data: Uint8Array; rule: ReadRule }[], n: number): { paint: Uint8Array; colour: Uint8Array } {
  const paint = new Uint8Array(n * 4), colour = new Uint8Array(n * 4), acc = new Float32Array(n * 4);
  let ramps = false;
  const curve = (rule: ReadRule) => {
    // the curve, as a table over the 256 weights
    const lut = new Float32Array(256), span = Math.max(1 / 255, rule.hi - rule.lo);
    for (let v = 0; v < 256; v++) lut[v] = Math.min(1, Math.max(0, (v / 255 - rule.lo) / span));
    return lut;
  };
  // a colour in three layers: whichever of the three are read, the others count as 0
  const rgb = (['red', 'green', 'blue'] as const).map(u => layers.find(l => l.rule.use === u));
  if (rgb.some(Boolean)) {
    ramps = true;
    const al = Math.max(...rgb.map(l => l?.rule.opacity ?? 0));
    rgb.forEach((l, c) => {
      if (!l) return;
      const lut = curve(l.rule).map(linToSrgb);
      for (let i = 0; i < n; i++) acc[i * 4 + c] = lut[l.data[i]] * al;
    });
    for (let i = 0; i < n; i++) acc[i * 4 + 3] = al;
  }
  for (const { data, rule } of layers) {
    if (rule.use !== 'index') continue;
    ramps = true;
    const cols = (rule.slots?.length ? rule.slots : INDEX_SLOTS).map(hexRGB), al = rule.opacity;
    for (let i = 0; i < n; i++) {
      const col = cols[slotOf(data[i], cols.length)], j = i * 4;
      for (let c = 0; c < 3; c++) acc[j + c] = acc[j + c] * (1 - al) + col[c] * al;
      acc[j + 3] = acc[j + 3] * (1 - al) + al;
    }
  }
  for (const { data, rule } of layers) {
    if (!rule.use || rule.use === 'red' || rule.use === 'green' || rule.use === 'blue' || rule.use === 'index') continue;
    const lut = curve(rule);
    if (rule.use !== 'ramp') {
      const c = CHANNEL[rule.use];
      for (let i = 0; i < n; i++) { const v = Math.round(lut[data[i]] * 255); if (v > paint[i * 4 + c]) paint[i * 4 + c] = v; }
      continue;
    }
    ramps = true;
    const a = hexRGB(rule.from), b = hexRGB(rule.to);
    for (let i = 0; i < n; i++) {
      const t = lut[data[i]], al = t * rule.opacity;
      if (al <= 0) continue;
      const j = i * 4, k = rule.shared ? 1 : 1 - al;
      for (let c = 0; c < 3; c++) acc[j + c] = acc[j + c] * k + (a[c] + (b[c] - a[c]) * t) * al;
      acc[j + 3] = acc[j + 3] * k + al;
    }
  }
  if (ramps) for (let i = 0; i < n * 4; i++) colour[i] = Math.round(Math.min(1, acc[i]) * 255);
  return { paint, colour };
}

function hexRGB(hex: string): [number, number, number] {
  const v = parseInt(/^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : '808080', 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

/** Content-browser path for a texture we send: /Game/HeightmapPainter/T_<Landscape>_<Kind>. */
export function texturePath(landscapeLabel: string, kind: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'Landscape';
  return `/Game/HeightmapPainter/T_${clean(landscapeLabel)}_${clean(kind)}`;
}

export function query(params: Record<string, string | number>): string {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
}

/** Rows per request so each response stays under CHUNK. */
export function rowsPerRequest(width: number): number {
  return Math.max(1, Math.floor(CHUNK / (width * 2)));
}

// ------------------------------------------------------------------ the world grid
// Landscapes of one world (the tiles of World Composition) lie on a common grid of vertices, and
// neighbours share their border row. The app works on a rectangle of that grid, so one vertex here
// is one vertex there, whichever landscapes own it.

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Landscapes with the same key lie on the same grid and can be stitched together. */
export function gridKey(ls: UeLandscape): string {
  const o = ls.origin;
  if (!o || Math.abs(ls.yaw ?? 0) > 0.01) return `own:${ls.id}`;
  const frac = (v: number) => { const f = v - Math.round(v); return Math.abs(f) < 0.02 ? 0 : Math.round(f * 100) / 100; };
  return [round3(ls.scale.x), round3(ls.scale.y), round3(ls.scale.z), frac(o.x), frac(o.y)].join('|');
}

/** Landscape coordinates + this = grid coordinates. */
export function gridOffset(ls: UeLandscape): { x: number; y: number } {
  return { x: Math.round(ls.origin?.x ?? 0), y: Math.round(ls.origin?.y ?? 0) };
}

/** What is loaded of a landscape, on the grid. */
export function extentOf(ls: UeLandscape): UeRect {
  const o = gridOffset(ls);
  return { x: (ls.min?.x ?? 0) + o.x, y: (ls.min?.y ?? 0) + o.y, w: ls.width, h: ls.height };
}

/** The loaded pieces of a landscape on the grid, one per proxy. */
export function partsOf(ls: UeLandscape): UePart[] {
  const o = gridOffset(ls);
  return ls.parts?.length ? ls.parts.map(p => ({ tile: p.tile, x: p.x + o.x, y: p.y + o.y, w: p.w, h: p.h })) : [{ tile: '', ...extentOf(ls) }];
}

export function intersect(a: UeRect, b: UeRect): UeRect | null {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function union(rects: UeRect[]): UeRect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
  return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y };
}

/** A rectangle of a grid: what a project is linked to. */
export interface GridRect extends UeRect { grid: string }

/** One landscape's share of a grid rectangle: `rect` is read and written, `covered` is where it has data. */
export interface Piece { ls: UeLandscape; rect: UeRect; covered: UeRect[] }

/**
 * The landscapes that have data inside a grid rectangle. A landscape that only touches it with
 * its border row is a neighbour, not a piece.
 */
export function pieces(link: GridRect, landscapes: UeLandscape[]): Piece[] {
  const out: Piece[] = [];
  for (const ls of landscapes) {
    if (gridKey(ls) !== link.grid) continue;
    const covered = partsOf(ls).map(p => intersect(p, link)).filter((r): r is UeRect => !!r && r.w > 1 && r.h > 1);
    if (covered.length) out.push({ ls, rect: union(covered)!, covered });
  }
  return out;
}

/** The grid rectangle of one landscape, or of the chosen tiles (the largest group on one grid). */
export function gridRectFor(landscapes: UeLandscape[], tiles: string[] | null): GridRect | null {
  const want = tiles && new Set(tiles), groups = new Map<string, UeRect[]>();
  for (const ls of landscapes) {
    const rects = partsOf(ls).filter(p => !want || want.has(p.tile));
    if (rects.length) groups.set(gridKey(ls), [...(groups.get(gridKey(ls)) ?? []), ...rects]);
  }
  let best: [string, UeRect[]] | null = null;
  for (const g of groups) if (!best || g[1].length > best[1].length) best = g;
  return best ? { grid: best[0], ...union(best[1])! } : null;
}

/** A tile's bounds (centimetres) as a rectangle of grid vertices. Approximate: other actors widen the bounds. */
export function tileRect(bounds: UeRect, scale: { x: number; y: number }): UeRect {
  const x = Math.round(bounds.x / scale.x), y = Math.round(bounds.y / scale.y);
  return { x, y, w: Math.round((bounds.x + bounds.w) / scale.x) - x + 1, h: Math.round((bounds.y + bounds.h) / scale.y) - y + 1 };
}

/**
 * The rectangles next to a linked rectangle that the app does not write: loaded landscapes that
 * are not pieces of it, and tiles that are not loaded. In grid coordinates.
 */
export function neighbours(link: GridRect, landscapes: UeLandscape[], tiles: UeTile[]): UeRect[] {
  const out: UeRect[] = [];
  let scale: { x: number; y: number } | null = null;
  for (const ls of landscapes) {
    if (gridKey(ls) !== link.grid) continue;
    scale ??= ls.scale;
    for (const p of partsOf(ls)) { const i = intersect(p, link); if (!i || i.w <= 1 || i.h <= 1) out.push(p); }
  }
  if (!scale) return out;
  const x1 = link.x + link.w - 1, y1 = link.y + link.h - 1;
  for (const t of tiles) {
    if (t.loaded || !t.bounds) continue;
    const r = tileRect(t.bounds, scale), cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    // a tile whose middle is inside is a hole (handled as such) or not a landscape tile at all
    if (cx > link.x && cx < x1 && cy > link.y && cy < y1) continue;
    // its bounds are only roughly its landscape: keep it on its own side of the border
    let a = r.x, b = r.x + r.w - 1, c = r.y, d = r.y + r.h - 1;
    if (cx <= link.x) b = Math.min(b, link.x); else if (cx >= x1) a = Math.max(a, x1);
    if (cy <= link.y) d = Math.min(d, link.y); else if (cy >= y1) c = Math.max(c, y1);
    if (b >= a && d >= c) out.push({ x: a, y: c, w: b - a + 1, h: d - c + 1 });
  }
  return out;
}

/** Copies `src` (the rectangle `r`) into `dst` (the rectangle `into`), where they overlap. */
export function paste<T extends Uint8Array | Uint16Array>(dst: T, into: UeRect, src: T, r: UeRect, add = 0): void {
  const i = intersect(into, r);
  if (!i) return;
  for (let y = 0; y < i.h; y++) {
    const s = (i.y - r.y + y) * r.w + (i.x - r.x), d = (i.y - into.y + y) * into.w + (i.x - into.x);
    if (!add) dst.set(src.subarray(s, s + i.w), d);
    else for (let x = 0; x < i.w; x++) dst[d + x] = Math.min(65535, Math.max(0, src[s + x] + add));
  }
}

/** The rectangle `r` cut out of `src` (the rectangle `from`); `r` must lie inside. */
export function cut<T extends Uint8Array | Uint16Array>(src: T, from: UeRect, r: UeRect, add = 0): T {
  const out = new (src.constructor as { new(n: number): T })(r.w * r.h);
  paste(out, r, src, from, add);
  return out;
}

/** 1 where the linked rectangle has data from a piece, else 0. Null if it has everywhere. */
export function coverage(link: UeRect, list: Piece[]): Uint8Array | null {
  const m = new Uint8Array(link.w * link.h);
  let n = 0;
  for (const p of list) for (const c of p.covered) for (let y = c.y - link.y; y < c.y - link.y + c.h; y++) m.fill(1, y * link.w + c.x - link.x, y * link.w + c.x - link.x + c.w);
  for (let i = 0; i < m.length; i++) n += m[i];
  return n === m.length ? null : m;
}

/**
 * How far each vertex of a `w` × `h` rectangle is from a vertex the app must leave as it is: one
 * shared with a neighbour (`fixed`, rectangles in the same coordinates) or without data (`holes`).
 * Distances are in vertices, capped at `margin`. Null if nothing is fixed.
 */
export function seamDistance(w: number, h: number, fixed: UeRect[], holes: Uint8Array | null, margin: number): Uint8Array | null {
  const far = Math.min(84, Math.max(1, Math.round(margin))) * 3, d = new Uint8Array(w * h).fill(far), all = { x: 0, y: 0, w, h };
  let any = false;
  for (const f of fixed) {
    const i = intersect(f, all);
    if (!i) continue;
    any = true;
    for (let y = i.y; y < i.y + i.h; y++) d.fill(0, y * w + i.x, y * w + i.x + i.w);
  }
  if (holes) for (let i = 0; i < d.length; i++) if (!holes[i]) { d[i] = 0; any = true; }
  if (!any) return null;
  // chamfer distance (3 straight, 4 diagonal), forwards then backwards
  for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) {
    let v = d[i];
    if (!v) continue;
    if (x > 0 && d[i - 1] + 3 < v) v = d[i - 1] + 3;
    if (y > 0) {
      if (d[i - w] + 3 < v) v = d[i - w] + 3;
      if (x > 0 && d[i - w - 1] + 4 < v) v = d[i - w - 1] + 4;
      if (x < w - 1 && d[i - w + 1] + 4 < v) v = d[i - w + 1] + 4;
    }
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1, i = y * w + x; x >= 0; x--, i--) {
    let v = d[i];
    if (!v) continue;
    if (x < w - 1 && d[i + 1] + 3 < v) v = d[i + 1] + 3;
    if (y < h - 1) {
      if (d[i + w] + 3 < v) v = d[i + w] + 3;
      if (x < w - 1 && d[i + w + 1] + 4 < v) v = d[i + w + 1] + 4;
      if (x > 0 && d[i + w - 1] + 4 < v) v = d[i + w - 1] + 4;
    }
    d[i] = v;
  }
  return d;
}

/**
 * Heights that fit the neighbouring tiles: `data` as it is away from the fixed vertices, easing
 * into `base` (the heights as pulled) towards them and equal to it on them. `dist` is from
 * seamDistance with the same margin.
 */
export function fitSeams(data: Float32Array, base: Float32Array, dist: Uint8Array, margin: number): Float32Array {
  const far = Math.min(84, Math.max(1, Math.round(margin))) * 3, lut = new Float32Array(far + 1), out = new Float32Array(data.length);
  for (let v = 0; v <= far; v++) { const t = v / far; lut[v] = t * t * (3 - 2 * t); }
  for (let i = 0; i < out.length; i++) { const k = lut[dist[i]]; out[i] = k >= 1 ? data[i] : base[i] + (data[i] - base[i]) * k; }
  return out;
}

/** Vertices over which height changes ease out towards a neighbouring tile. */
export const SEAM_MARGIN = 48;
/** The largest side the app pulls. */
export const MAX_SIDE = 8193;
