// Live link with the Unreal Editor plugin (unreal/HeightmapPainterLink): the wire format and
// the conversions, kept free of app and DOM code so they can be tested.
//
// The plugin serves on 127.0.0.1:<port>:
//   GET  /hp/status                         JSON: engine, project, landscapes
//   GET  /hp/heights?landscape=ID&y0=&y1=   rows y0..y1-1 of the landscape, uint16 little-endian
//   POST /hp/blob?id=&offset=&total=        one chunk of a large upload (kept until used)
//   POST /hp/weights?landscape=ID           JSON body: paint-layer weights from uploaded blobs
//   POST /hp/texture                        JSON body: texture asset from an uploaded RGBA blob

export const DEFAULT_PORT = 30090;
export const PROTOCOL = 1;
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
  /** Bumped whenever the landscape is edited in the editor. */
  revision: number;
}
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
export function weightNames(model: 'desert' | 'sediment'): [string, string, string] {
  return model === 'desert' ? ['Sand', 'Debris', 'Rock'] : ['Silt', 'Debris', 'Bedrock'];
}

/** Name hints per output, best first. */
const HINTS: RegExp[][] = [
  [/sand|dune/i, /silt|mud|dust/i, /soil|dirt|ground/i, /grass/i],
  [/debris|scree|rubble|talus/i, /gravel|pebble/i, /stones?\b/i],
  [/bedrock|rock/i, /cliff|wall/i, /stone|slope|mountain/i],
];

/** Best guess at which Unreal paint layer each of our outputs goes to ('' = not sent). */
export function guessMapping(layers: UeLayer[], prev: string[] = []): string[] {
  const names = layers.filter(l => l.hasInfo).map(l => l.name);
  const used = new Set<string>();
  const keep = [0, 1, 2].map(k => (prev[k] && names.includes(prev[k]) ? prev[k] : ''));
  keep.forEach(n => n && used.add(n));
  return keep.map((n, k) => {
    if (n) return n;
    for (const re of HINTS[k]) {
      const hit = names.find(x => !used.has(x) && re.test(x));
      if (hit) { used.add(hit); return hit; }
    }
    return '';
  });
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
