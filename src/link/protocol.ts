// Live link with the Unreal Editor plugin (unreal/HeightmapPainterLink): the wire format and
// the conversions, kept free of app and DOM code so they can be tested.
//
// The plugin serves on 127.0.0.1:<port>:
//   GET  /hp/status                         JSON: engine, project, landscapes
//   GET  /hp/heights?landscape=ID&y0=&y1=   rows y0..y1-1 of the landscape, uint16 little-endian
//   GET  /hp/layer?landscape=ID&layer=NAME&y0=&y1=   rows of one paint layer's weights, uint8 (protocol 2)
//   POST /hp/heights/set?landscape=ID      JSON body: the final heights, from an uploaded uint16 blob; the plugin
//                                         keeps them in an edit layer of its own (protocol 3)
//   GET  /hp/volumes?landscape=ID           JSON: actors tagged "Biome" or "Biome:<name>", as footprints on the
//                                         landscape in texels (protocol 4)
//   POST /hp/blob?id=&offset=&total=        one chunk of a large upload (kept until used)
//   POST /hp/weights?landscape=ID           JSON body: paint-layer weights from uploaded blobs
//   POST /hp/texture                        JSON body: texture asset from an uploaded RGBA blob

export const DEFAULT_PORT = 30090;
export const PROTOCOL = 4;
/** The edit layer in Unreal that holds the app's heights. The app writes it and never reads it back. */
export const APP_EDIT_LAYER = 'Heightmap Painter';
/** Largest single request or response body. */
export const CHUNK = 4 * 1024 * 1024;

export interface UeLayer { name: string; hasInfo: boolean }
export interface UeLandscape {
  id: string;
  label: string;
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

export interface UeStatus { plugin: string; protocol: number; engine: string; project: string; landscapes: UeLandscape[] }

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
  return model === 'desert' ? ['Sand', 'Debris', 'Rock'] : ['Silt', 'Debris', 'Bedrock'];
}

type Model = 'desert' | 'sediment';

/**
 * Something the app can send as a paint layer. `sel` is the surface render it is read from and
 * `ch` the channel; an index source is the texels where the index map equals `index`.
 */
export interface Source { id: string; label: string; group: 'Weights' | 'Masks' | 'Colour layers' | 'Biomes' | 'Final colour' | 'Lit colour'; sel: number; ch: number; index?: number; tip: string }

/** One row of the paint-layer mapping: an app source and the Unreal paint layer it fills ('' = not sent). */
export interface MapRow { src: string; layer: string }

/**
 * Everything the app can send as a paint layer, for a colour model.
 *  - Weights: the three blended weights; together they add up to 1.
 *  - Masks: single masks that overlap the weights (for layers without weight blending).
 *  - Colour layers: the five colour slots of the index map, one-hot; together they add up to 1.
 */
export function sources(model: Model, biomes: { id: string; name: string }[] = []): Source[] {
  const w = weightNames(model);
  const masks: [number, string, string][] = model === 'desert'
    ? [[0, 'Dune sand', 'Sand outside the wadis'], [2, 'Wadi floors', 'Sand on the wadi floors']]
    : [[2, 'Flow', 'Runoff channels'], [1, 'Debris (whole)', 'Debris, also where silt covers it']];
  const slots = model === 'desert' ? ['Rock walls', 'Rock tops', 'Debris', 'Orange sand', 'Red sand'] : ['Bedrock', 'Flat rock', 'Debris', 'Silt', 'Sand'];
  return [
    ...w.map((label, k): Source => ({ id: `w${k}`, label, group: 'Weights', sel: 3 + k, ch: 0, tip: 'Blended weight; the three weights add up to 1' })),
    ...masks.map(([ch, label, tip]): Source => ({ id: `m${ch}`, label, group: 'Masks', sel: 6, ch, tip })),
    ...slots.map((label, k): Source => ({ id: `i${k}`, label, group: 'Colour layers', sel: 9, ch: 0, index: k, tip: 'Where this colour layer is on top (hard edge); the five add up to 1' })),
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
  return new Set(sent.map(s => s.group)).size > 1 || sent.some(s => s.group === 'Masks' || isColourGroup(s.group)) || new Set(sent.map(s => s.id)).size < sent.length;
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
export type ReadUse = '' | 'silt' | 'debris' | 'flow' | 'rock' | 'ramp';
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
}
export const DEFAULT_RULE: ReadRule = { use: '', lo: 0, hi: 1, from: '#6b4a2e', to: '#e8d9b0', opacity: 1 };

/** The ways a read layer can drive the colour, named for the colour model. */
export function readUses(model: Model): { id: ReadUse; label: string; tip: string }[] {
  const d = model === 'desert';
  return [
    { id: 'silt', label: d ? 'Sand' : 'Silt (sediment)', tip: d ? 'Coloured as sand, also over rock' : 'Coloured as water-laid silt' },
    { id: 'debris', label: 'Debris', tip: 'Coloured as debris / scree' },
    { id: 'flow', label: d ? 'Wadi (water)' : 'Flow (water)', tip: d ? 'Coloured as a wadi floor' : 'Coloured as a runoff channel' },
    { id: 'rock', label: d ? 'Rock' : 'Bare rock', tip: d ? 'Coloured as rock' : 'Bare rock: no silt, debris or flow from the simulation' },
    { id: 'ramp', label: 'Colour ramp', tip: 'Its own gradient over the albedo: the first colour where the layer starts, the second where it is full' },
  ];
}

const CHANNEL: Record<string, number> = { silt: 0, debris: 1, flow: 2, rock: 3 };

/**
 * Layers read from Unreal → what the surface shader takes: `paint` in the channels of the
 * surface paint (silt, debris, flow, bare rock; the strongest layer wins per channel), and
 * `colour`, the ramps blended in order (sRGB, premultiplied alpha).
 */
export function composeRead(layers: { data: Uint8Array; rule: ReadRule }[], n: number): { paint: Uint8Array; colour: Uint8Array } {
  const paint = new Uint8Array(n * 4), colour = new Uint8Array(n * 4), acc = new Float32Array(n * 4);
  let ramps = false;
  for (const { data, rule } of layers) {
    if (!rule.use) continue;
    // the curve, as a table over the 256 weights
    const lut = new Float32Array(256), span = Math.max(1 / 255, rule.hi - rule.lo);
    for (let v = 0; v < 256; v++) lut[v] = Math.min(1, Math.max(0, (v / 255 - rule.lo) / span));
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

/** Rows per height request so each response stays under CHUNK. */
export function rowsPerRequest(width: number): number {
  return Math.max(1, Math.floor(CHUNK / (width * 2)));
}
