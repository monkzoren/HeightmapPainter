// Sculpt brushes. A stroke is a series of stamps along the pointer path; each
// stamp writes into the active layer (never the composite) and records the
// tiles it touched for undo.

import { Terrain, type Layer, type Rect } from './terrain';
import { TileRecorder } from './history';
import { fractal, smoothstep } from './noise';
import { hydraulic, DEFAULT_HYDRAULIC } from './filters';

export type SculptTool = 'raise' | 'smooth' | 'flatten' | 'terrace' | 'noise' | 'erode' | 'ramp' | 'pick';

export interface BrushSettings {
  /** Radius in heightmap texels. */
  size: number;
  /** 0..1 */
  strength: number;
  /** 0 = soft, 1 = hard edge. */
  hardness: number;
  /** Pen pressure scales strength. */
  pressure: boolean;
  /** Flatten target (0..1, normalised height); -1 = height where the stroke starts. */
  target: number;
  /** Flatten: 0 both, 1 only raise, -1 only lower. */
  flattenMode: number;
  terraceSteps: number;
  noiseScale: number;
  seed: number;
}

export const DEFAULT_BRUSH: BrushSettings = {
  size: 48, strength: 0.5, hardness: 0.2, pressure: true, target: -1, flattenMode: 0, terraceSteps: 12, noiseScale: 6, seed: 7,
};

export function falloff(d: number, hardness: number): number {
  if (d >= 1) return 0;
  const h = Math.min(0.98, hardness);
  if (d <= h) return 1;
  const t = 1 - (d - h) / (1 - h);
  return t * t * (3 - 2 * t);
}

export class Stroke {
  rec: TileRecorder;
  dirty: Rect | null = null;
  private target: number;
  private last: [number, number] | null = null;
  private carry = 0;

  constructor(public t: Terrain, public layer: Layer, public tool: SculptTool, public b: BrushSettings, public invert: boolean, start: [number, number]) {
    this.rec = new TileRecorder(layer, t.w, t.h);
    // Flatten without a picked height levels to where the stroke starts.
    this.target = tool === 'flatten' && b.target < 0 ? t.sample(start[0], start[1]) : b.target;
  }

  /** Adds stamps from the previous point to (x, y). Returns the rectangle that changed (or null). */
  to(x: number, y: number, pressure = 1): Rect | null {
    this.dirty = null;
    const sp = Math.max(0.75, this.b.size * (this.tool === 'smooth' ? 0.12 : 0.18));
    if (!this.last) { this.stamp(x, y, pressure); this.last = [x, y]; return this.dirty; }
    const [lx, ly] = this.last, dx = x - lx, dy = y - ly, dist = Math.hypot(dx, dy);
    let d = sp - this.carry;
    while (d <= dist) {
      this.stamp(lx + (dx * d) / dist, ly + (dy * d) / dist, pressure);
      d += sp;
    }
    this.carry = dist - (d - sp);
    this.last = [x, y];
    return this.dirty;
  }

  private grow(r: Rect) {
    const d = this.dirty;
    this.dirty = d ? { x0: Math.min(d.x0, r.x0), y0: Math.min(d.y0, r.y0), x1: Math.max(d.x1, r.x1), y1: Math.max(d.y1, r.y1) } : r;
  }

  private stamp(cx: number, cy: number, pressure: number) {
    const { t, b, layer } = this, W = t.w, H = t.h, r = Math.max(1, b.size);
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
    if (x1 < x0 || y1 < y0) return;
    const p = b.pressure ? Math.max(0.05, pressure) : 1;
    const s = b.strength * b.strength * p; // squared: finer control at the low end
    const sign = this.invert ? -1 : 1;
    const d = layer.data, c = t.comp;
    // Layer writes are scaled so the *visible* change matches the brush, whatever the layer opacity.
    const inv = 1 / Math.max(0.05, layer.opacity);

    if (this.tool === 'erode') { this.erodeStamp(cx, cy, r, s, inv); return; }

    this.rec.touch(x0, y0, x1, y1);
    let avg: Float32Array | null = null;
    if (this.tool === 'smooth') avg = localAverage(c, W, H, x0, y0, x1, y1, Math.max(1, Math.round(r * 0.2)));
    const noiseO = { octaves: 4, lacunarity: 2.03, gain: 0.5, seed: b.seed, kind: 'fbm' as const };
    const L = Math.max(W, H), bw = x1 - x0 + 1;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const f = falloff(Math.hypot(x - cx, y - cy) / r, b.hardness);
        if (f <= 0) continue;
        const i = y * W + x, a = f * s, h = c[i];
        let dv = 0;
        switch (this.tool) {
          case 'raise': dv = sign * a * 0.006; break;
          case 'smooth': dv = (avg![(y - y0) * bw + (x - x0)] - h) * Math.min(1, a * 1.2); break;
          case 'flatten': {
            let diff = this.target - h;
            if (b.flattenMode > 0 && diff < 0) diff = 0;
            if (b.flattenMode < 0 && diff > 0) diff = 0;
            dv = diff * Math.min(1, a * 0.6);
            break;
          }
          case 'terrace': {
            const st = b.terraceSteps, q = h * st, fr = q - Math.floor(q);
            const tgt = (Math.floor(q) + smoothstep(0.3, 0.7, fr)) / st;
            dv = (tgt - h) * Math.min(1, a * 0.5);
            break;
          }
          case 'noise': dv = sign * (fractal((x / L) * b.noiseScale * 8, (y / L) * b.noiseScale * 8, noiseO) - 0.5) * a * 0.012; break;
        }
        if (dv) { d[i] += dv * inv; c[i] = h + dv; }
      }
    }
    this.grow({ x0, y0, x1, y1 });
  }

  /** Erosion brush: droplets spawned under the brush, simulated on a window around it. */
  private erodeStamp(cx: number, cy: number, r: number, s: number, inv: number) {
    const { t, layer } = this, W = t.w, H = t.h, m = Math.ceil(r * 2.5);
    const x0 = Math.max(0, Math.floor(cx - m)), x1 = Math.min(W - 1, Math.ceil(cx + m));
    const y0 = Math.max(0, Math.floor(cy - m)), y1 = Math.min(H - 1, Math.ceil(cy + m));
    const ww = x1 - x0 + 1, wh = y1 - y0 + 1;
    if (ww < 4 || wh < 4) return;
    const win = new Float32Array(ww * wh);
    for (let y = 0; y < wh; y++) win.set(t.comp.subarray((y0 + y) * W + x0, (y0 + y) * W + x1 + 1), y * ww);
    const out = hydraulic(win, { w: ww, h: wh, cell: t.cell, range: t.heightRange },
      { ...DEFAULT_HYDRAULIC, density: 0.6 * s + 0.05, lifetime: 30, seed: (Math.random() * 1e9) | 0 }, undefined,
      { cx: cx - x0, cy: cy - y0, r });
    this.rec.touch(x0, y0, x1, y1);
    const d = layer.data, c = t.comp;
    for (let y = 0; y < wh; y++) {
      for (let x = 0; x < ww; x++) {
        // fade the window edge so droplets running out of it leave no seam
        const e = Math.min(x, y, ww - 1 - x, wh - 1 - y) / Math.max(1, m * 0.25);
        const k = Math.min(1, e), j = y * ww + x, dv = (out[j] - win[j]) * k;
        if (!dv) continue;
        const i = (y0 + y) * W + x0 + x;
        d[i] += dv * inv; c[i] += dv;
      }
    }
    this.grow({ x0, y0, x1, y1 });
  }
}

/** Box average of `src` over the rect, radius k, via a summed-area table. */
function localAverage(src: Float32Array, W: number, H: number, x0: number, y0: number, x1: number, y1: number, k: number): Float32Array {
  const ax0 = Math.max(0, x0 - k), ay0 = Math.max(0, y0 - k), ax1 = Math.min(W - 1, x1 + k), ay1 = Math.min(H - 1, y1 + k);
  const aw = ax1 - ax0 + 2, ah = ay1 - ay0 + 2;
  const sat = new Float64Array(aw * ah);
  for (let y = 1; y < ah; y++) {
    let row = 0;
    for (let x = 1; x < aw; x++) {
      row += src[(ay0 + y - 1) * W + ax0 + x - 1];
      sat[y * aw + x] = sat[(y - 1) * aw + x] + row;
    }
  }
  const bw = x1 - x0 + 1, out = new Float32Array(bw * (y1 - y0 + 1));
  for (let y = y0; y <= y1; y++) {
    const ya = Math.max(ay0, y - k) - ay0, yb = Math.min(ay1, y + k) - ay0 + 1;
    for (let x = x0; x <= x1; x++) {
      const xa = Math.max(ax0, x - k) - ax0, xb = Math.min(ax1, x + k) - ax0 + 1;
      const s = sat[yb * aw + xb] - sat[ya * aw + xb] - sat[yb * aw + xa] + sat[ya * aw + xa];
      out[(y - y0) * bw + (x - x0)] = s / ((yb - ya) * (xb - xa));
    }
  }
  return out;
}

/**
 * Ramp / road: a straight path from A to B whose height runs linearly between
 * the heights at both ends, blended in over the brush radius.
 */
export function applyRamp(t: Terrain, layer: Layer, a: [number, number], b: [number, number], br: BrushSettings, rec: TileRecorder): Rect | null {
  const r = br.size, W = t.w, H = t.h;
  const ha = t.sample(a[0], a[1]), hb = t.sample(b[0], b[1]);
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - r)), x1 = Math.min(W - 1, Math.ceil(Math.max(a[0], b[0]) + r));
  const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - r)), y1 = Math.min(H - 1, Math.ceil(Math.max(a[1], b[1]) + r));
  if (x1 < x0 || y1 < y0) return null;
  rec.touch(x0, y0, x1, y1);
  const vx = b[0] - a[0], vy = b[1] - a[1], L2 = vx * vx + vy * vy || 1;
  const inv = 1 / Math.max(0.05, layer.opacity), s = Math.min(1, br.strength * 1.5);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let u = ((x - a[0]) * vx + (y - a[1]) * vy) / L2;
      u = Math.max(0, Math.min(1, u));
      const px = a[0] + vx * u, py = a[1] + vy * u;
      const f = falloff(Math.hypot(x - px, y - py) / r, br.hardness);
      if (f <= 0) continue;
      const i = y * W + x, tgt = ha + (hb - ha) * u, dv = (tgt - t.comp[i]) * f * s;
      layer.data[i] += dv * inv;
      t.comp[i] += dv;
    }
  }
  return { x0, y0, x1, y1 };
}
