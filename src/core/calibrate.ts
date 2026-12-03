// Calibrate the Desert colour model from a reference photo of the same area.
//
// The photo must cover the same ground as the heightmap, north up. Colours are measured per
// zone, by signed distance to the rock outline (the same quantity the Desert shader paints
// with), using brightness bands that skip shadows. The app then renders its own satellite
// view, measures the same zones, and corrects each colour slot until they match. That loop
// takes care of everything the shader adds on top of the slot colours (lighting, occlusion,
// cracks, mixing).

export type ZoneId = 'openRed' | 'openOrange' | 'ramp' | 'foot' | 'rockHi' | 'rockMid' | 'rockLo';
/** Linear RGB per zone; null where the zone has too few pixels to measure. */
export type ZoneStats = Record<ZoneId, [number, number, number] | null>;

/** Which colour slot each zone drives (colors 0-4, then tints 0-1 as 5-6). */
export const ZONE_SLOT: Record<ZoneId, number> = {
  rockLo: 0, rockHi: 1, foot: 2, openOrange: 3, openRed: 4, ramp: 5, rockMid: 6,
};

const MIN_PX = 150;

export function srgbToLin(v: number): number {
  v /= 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
export function linToHex(c: readonly number[]): string {
  return '#' + c.map(v => {
    const x = Math.max(0, Math.min(1, v));
    const s = x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
    return Math.round(s * 255).toString(16).padStart(2, '0');
  }).join('');
}
export function hexToLin(h: string): [number, number, number] {
  const n = parseInt(h.slice(1), 16);
  return [srgbToLin((n >> 16) & 255), srgbToLin((n >> 8) & 255), srgbToLin(n & 255)];
}

/**
 * Measure the zones of an sRGB RGBA image that is aligned with the surface grid.
 * sd: signed distance to the rock outline in metres (+ inside), one per pixel.
 */
export function zoneStats(px: ArrayLike<number>, sd: ArrayLike<number>, n: number): ZoneStats {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) lut[i] = srgbToLin(i);
  const open: number[] = [], ramp: number[] = [], foot: number[] = [], rock: number[] = [];
  let openLimit = -150;
  // small maps may have no ground 150 m from rock: fall back to the farthest sand there is
  let far = 0;
  for (let i = 0; i < n; i++) if (sd[i] < -150) far++;
  if (far < MIN_PX * 4) openLimit = -40;
  for (let i = 0; i < n; i++) {
    if (px[i * 4 + 3] < 128) continue; // transparent: outside the photo
    const d = sd[i];
    if (d < openLimit) open.push(i);
    else if (d < -15) ramp.push(i);
    if (d >= -20 && d < 0) foot.push(i);
    if (d > 30) rock.push(i);
  }
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), Br = new Float32Array(n), Rd = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    R[i] = lut[px[i * 4]]; G[i] = lut[px[i * 4 + 1]]; B[i] = lut[px[i * 4 + 2]];
    Br[i] = R[i] + G[i] + B[i]; Rd[i] = R[i] / (Br[i] + 1e-6);
  }
  /** pixels whose brightness lies between two percentiles */
  const band = (ids: number[], lo: number, hi: number) => {
    const s = ids.slice().sort((a, b) => Br[a] - Br[b]);
    return s.slice(Math.floor(lo * s.length), Math.max(Math.floor(lo * s.length) + 1, Math.floor(hi * s.length)));
  };
  const median = (ids: number[]): [number, number, number] | null => {
    if (ids.length < MIN_PX / 3) return null;
    const m = (ch: Float32Array) => { const v = Float32Array.from(ids, i => ch[i]).sort(); return v[v.length >> 1]; };
    return [m(R), m(G), m(B)];
  };
  const enough = (ids: number[]) => ids.length >= MIN_PX;
  let openRed = null, openOrange = null;
  if (enough(open)) {
    const lit = band(open, 0.2, 0.95).sort((a, b) => Rd[a] - Rd[b]);
    openOrange = median(lit.slice(0, Math.floor(lit.length * 0.4)));
    openRed = median(lit.slice(Math.floor(lit.length * 0.6)));
  }
  return {
    openRed, openOrange,
    ramp: enough(ramp) ? median(band(ramp, 0.6, 0.97)) : null,
    foot: enough(foot) ? median(band(foot, 0.1, 0.7)) : null,
    rockHi: enough(rock) ? median(band(rock, 0.55, 0.9)) : null,
    rockMid: enough(rock) ? median(band(rock, 0.35, 0.55)) : null,
    rockLo: enough(rock) ? median(band(rock, 0.1, 0.35)) : null,
  };
}

/** First guess: undo flat-ground lighting of the satellite view (sun elevation in degrees). */
export function initialSlots(target: ZoneStats, current: string[], elevation: number): string[] {
  const gain = 1.85 * Math.sin((Math.max(5, elevation) * Math.PI) / 180) + 0.3;
  const out = current.slice();
  for (const z of Object.keys(ZONE_SLOT) as ZoneId[]) {
    const t = target[z];
    if (!t) continue;
    out[ZONE_SLOT[z]] = linToHex(t.map(v => { const l = v / 1.02; return l / Math.max(0.05, 1 - 0.18 * l) / gain; }));
  }
  return out;
}

/** Mean relative colour error between two sets of zone measurements (log ratio, 0 = equal). */
/** Zones that are mostly lit surface colour; the others are dominated by shadow and terrain detail. */
export const MAIN_ZONES: ZoneId[] = ['openRed', 'openOrange', 'ramp', 'rockHi'];

export function zoneError(target: ZoneStats, rendered: ZoneStats, zones: ZoneId[] = Object.keys(ZONE_SLOT) as ZoneId[]): number {
  let err = 0, cnt = 0;
  for (const z of zones) {
    const t = target[z], r = rendered[z];
    if (!t || !r) continue;
    for (let k = 0; k < 3; k++) { err += Math.abs(Math.log((t[k] + 0.002) / (r[k] + 0.002))); cnt++; }
  }
  return cnt ? err / cnt : 0;
}

/**
 * One correction step per slot and channel, in log space. A zone's colour is not driven by
 * its slot alone (mixing, lighting), so the response of each zone to its slot is estimated
 * from the previous pass (secant) and the step is scaled by it; without a previous pass the
 * response is taken as 1.
 */
export function correctSlots(slots: string[], target: ZoneStats, rendered: ZoneStats,
  prev?: { slots: string[]; rendered: ZoneStats }): { slots: string[]; error: number } {
  const out = slots.slice();
  for (const z of Object.keys(ZONE_SLOT) as ZoneId[]) {
    const t = target[z], r = rendered[z];
    if (!t || !r) continue;
    const slot = ZONE_SLOT[z], cur = hexToLin(slots[slot]);
    const ps = prev ? hexToLin(prev.slots[slot]) : null, pr = prev?.rendered[z] ?? null;
    out[slot] = linToHex(cur.map((v, k) => {
      const L = (x: number) => Math.log(x + 0.002);
      // first pass: half a step on the assumption that the zone follows its slot one to one
      let gain = 2;
      if (ps && pr && Math.abs(L(v) - L(ps[k])) > 0.01) {
        gain = (L(r[k]) - L(pr[k])) / (L(v) - L(ps[k]));
        // the zone barely follows this slot (shadows, mixing): moving it further would only
        // drive it to an extreme, so leave it at its photo-based value
        if (!(gain > 0.25)) return v;
        gain = Math.min(1.5, gain);
      }
      const step = Math.max(-0.7, Math.min(0.7, (L(t[k]) - L(r[k])) / gain));
      return Math.max(0.002, Math.min(0.95, Math.exp(L(v) + step) - 0.002));
    }));
  }
  return { slots: out, error: zoneError(target, rendered) };
}
