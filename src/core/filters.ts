// Whole-map processes. Each takes the composite height (0..1) and returns a
// new height; the app stores the difference as a layer, so every process is
// non-destructive and its opacity works as an "amount" slider.

import { mulberry, fractal, smoothstep, type NoiseKind } from './noise';

type Prog = (label: string, f: number) => void;

export interface Ctx {
  w: number; h: number; /** metres per texel */ cell: number; /** metres for height 1 */ range: number;
  /**
   * Set when the array is a window of a larger field (tiled evaluation): the window's origin in
   * the field and the field's size. Processes that depend on position use them.
   */
  ox?: number; oy?: number; fw?: number; fh?: number;
}

export function boxBlur(src: Float32Array, W: number, H: number, r: number, passes = 2): Float32Array {
  r = Math.max(1, Math.round(r));
  let a = src;
  const b = new Float32Array(src.length);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let sum = 0, n = 0;
      for (let x = 0; x <= Math.min(r, W - 1); x++) { sum += a[o + x]; n++; }
      for (let x = 0; x < W; x++) {
        b[o + x] = sum / n;
        const add = x + r + 1, sub = x - r;
        if (add < W) { sum += a[o + add]; n++; }
        if (sub >= 0) { sum -= a[o + sub]; n--; }
      }
    }
    const c = new Float32Array(src.length);
    for (let x = 0; x < W; x++) {
      let sum = 0, n = 0;
      for (let y = 0; y <= Math.min(r, H - 1); y++) { sum += b[y * W + x]; n++; }
      for (let y = 0; y < H; y++) {
        c[y * W + x] = sum / n;
        const add = y + r + 1, sub = y - r;
        if (add < H) { sum += b[add * W + x]; n++; }
        if (sub >= 0) { sum -= b[sub * W + x]; n--; }
      }
    }
    a = c;
  }
  return a === src ? src.slice() : a;
}

// ---------------------------------------------------------------- simple processes
export interface SmoothP { radius: number; keepDetail: number }
export function smooth(h: Float32Array, c: Ctx, p: SmoothP): Float32Array {
  const b = boxBlur(h, c.w, c.h, p.radius, 3);
  if (p.keepDetail > 0) {
    // keep the fine detail, remove only the mid frequencies (good for stair-stepped 8-bit sources)
    const fine = boxBlur(h, c.w, c.h, 1, 1);
    for (let i = 0; i < b.length; i++) b[i] += (h[i] - fine[i]) * p.keepDetail;
  }
  return b;
}

export interface TerraceP { steps: number; sharpness: number; offset: number }
export function terrace(h: Float32Array, _c: Ctx, p: TerraceP): Float32Array {
  // sharpness 0 = leaves the slope as it is, 1 = hard steps
  const soft = 1 - p.sharpness, out = new Float32Array(h.length), lo = 0.5 - soft * 0.49, hi = 0.5 + soft * 0.49 + 0.0001;
  for (let i = 0; i < h.length; i++) {
    const s = h[i] * p.steps + p.offset, f = s - Math.floor(s);
    const step = smoothstep(lo, hi, f);
    out[i] = (Math.floor(s) + f + (step - f) * p.sharpness - p.offset) / p.steps;
  }
  return out;
}

export interface LevelsP { inLo: number; inHi: number; gamma: number; outLo: number; outHi: number }
export function levels(h: Float32Array, _c: Ctx, p: LevelsP): Float32Array {
  const out = new Float32Array(h.length), r = Math.max(1e-6, p.inHi - p.inLo), g = 1 / Math.max(0.05, p.gamma);
  for (let i = 0; i < h.length; i++) {
    let t = (h[i] - p.inLo) / r;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    out[i] = p.outLo + Math.pow(t, g) * (p.outHi - p.outLo);
  }
  return out;
}

export function normalize(h: Float32Array): Float32Array {
  let mn = Infinity, mx = -Infinity;
  for (const v of h) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const r = mx - mn || 1, out = new Float32Array(h.length);
  for (let i = 0; i < h.length; i++) out[i] = (h[i] - mn) / r;
  return out;
}

export function invert(h: Float32Array): Float32Array {
  let mn = Infinity, mx = -Infinity;
  for (const v of h) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const out = new Float32Array(h.length);
  for (let i = 0; i < h.length; i++) out[i] = mx + mn - h[i];
  return out;
}

export interface NoiseP { scale: number; amount: number; detail: number; kind: NoiseKind; seed: number; slopeMask: number }
export function addNoise(h: Float32Array, c: Ctx, p: NoiseP): Float32Array {
  const out = new Float32Array(h.length), L = Math.max(c.fw ?? c.w, c.fh ?? c.h), ox = c.ox ?? 0, oy = c.oy ?? 0;
  const o = { octaves: Math.round(p.detail), lacunarity: 2.03, gain: 0.5, seed: p.seed, kind: p.kind };
  const k = c.range / c.cell;
  for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
    const i = y * c.w + x;
    let m = 1;
    if (p.slopeMask > 0) {
      const xl = x > 0 ? i - 1 : i, xr = x < c.w - 1 ? i + 1 : i, yu = y > 0 ? i - c.w : i, yd = y < c.h - 1 ? i + c.w : i;
      const s = Math.hypot(h[xr] - h[xl], h[yd] - h[yu]) * 0.5 * k;
      m = 1 - p.slopeMask + p.slopeMask * smoothstep(0.2, 0.9, s);
    }
    out[i] = h[i] + (fractal(((x + ox) / L) * p.scale, ((y + oy) / L) * p.scale, o) - 0.5) * p.amount * m;
  }
  return out;
}

export interface FalloffP { width: number; floor: number; roundness: number }
export function edgeFalloff(h: Float32Array, c: Ctx, p: FalloffP): Float32Array {
  const out = new Float32Array(h.length), fw = c.fw ?? c.w, fh = c.fh ?? c.h, ox = c.ox ?? 0, oy = c.oy ?? 0;
  for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
    const dx = 1 - Math.abs((2 * (x + ox)) / (fw - 1) - 1), dy = 1 - Math.abs((2 * (y + oy)) / (fh - 1) - 1);
    // roundness blends a square border into a circular one
    const sq = Math.min(dx, dy), rd = 1 - Math.min(1, Math.hypot(1 - dx, 1 - dy));
    const d = sq + (rd - sq) * p.roundness;
    const m = smoothstep(0, Math.max(0.01, p.width), d);
    const i = y * c.w + x;
    out[i] = p.floor + (h[i] - p.floor) * m;
  }
  return out;
}

// ---------------------------------------------------------------- thermal erosion
export interface ThermalP { talus: number; iterations: number; strength: number }
/** Material slides downhill wherever the slope exceeds the talus angle (degrees). */
export function thermal(h0: Float32Array, c: Ctx, p: ThermalP, prog?: Prog): Float32Array {
  const { w, h } = c, n = w * h;
  const k = c.range / c.cell; // normalised height → "cell units" (tan of slope)
  const hh = new Float32Array(n);
  for (let i = 0; i < n; i++) hh[i] = h0[i] * k;
  const T = Math.tan((p.talus * Math.PI) / 180), D = Math.SQRT2;
  const delta = new Float32Array(n);
  const NX = [1, -1, 0, 0, 1, 1, -1, -1], NY = [0, 0, 1, -1, 1, -1, 1, -1], ND = [1, 1, 1, 1, D, D, D, D];
  const ex = new Float64Array(8);
  for (let it = 0; it < p.iterations; it++) {
    delta.fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, hi = hh[i];
        let dmax = 0, dsum = 0;
        for (let q = 0; q < 8; q++) {
          const nx = x + NX[q], ny = y + NY[q];
          ex[q] = 0;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const d = hi - hh[ny * w + nx] - T * ND[q];
          if (d > 0) { ex[q] = d; dsum += d; if (d > dmax) dmax = d; }
        }
        if (dsum <= 0) continue;
        const move = dmax * 0.5 * p.strength;
        delta[i] -= move;
        for (let q = 0; q < 8; q++) if (ex[q] > 0) delta[(y + NY[q]) * w + x + NX[q]] += (move * ex[q]) / dsum;
      }
    }
    for (let i = 0; i < n; i++) hh[i] += delta[i];
    prog?.('Thermal erosion', (it + 1) / p.iterations);
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = hh[i] / k;
  return out;
}

// ---------------------------------------------------------------- hydraulic (droplet) erosion
export interface HydraulicP {
  /** Droplets per texel (0.05 .. 2). */
  density: number;
  capacity: number;
  erosion: number;
  deposition: number;
  evaporation: number;
  inertia: number;
  lifetime: number;
  radius: number;
  seed: number;
}

/**
 * Particle-based hydraulic erosion on real slopes (heights in cell units, so
 * the result does not depend on the map resolution or height range).
 * `region` limits droplet spawns (used by the erosion brush).
 */
export function hydraulic(h0: Float32Array, c: Ctx, p: HydraulicP, prog?: Prog,
  region?: { cx: number; cy: number; r: number; weight?: (x: number, y: number) => number }): Float32Array {
  const { w: W, h: H } = c, N = W * H;
  const k = c.range / c.cell;
  const h = new Float32Array(N);
  let hMin = Infinity;
  for (let i = 0; i < N; i++) { h[i] = h0[i] * k; if (h[i] < hMin) hMin = h[i]; }
  const rand = mulberry(p.seed | 0);
  // Droplets that leave the map carry their sediment with them, so the border is a sink that
  // would deepen without limit. Fade erosion out near the border, and never dig below the
  // lowest point of the input.
  const EDGE = 8;
  const R = Math.max(1, Math.round(p.radius));
  const bo: number[] = [], bx: number[] = [], by: number[] = [], bw: number[] = [];
  let bsum = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    const d = Math.hypot(dx, dy);
    if (d > R) continue;
    const wgt = 1 - d / (R + 1);
    bo.push(dy * W + dx); bx.push(dx); by.push(dy); bw.push(wgt); bsum += wgt;
  }
  for (let i = 0; i < bw.length; i++) bw[i] /= bsum;
  const BN = bw.length;
  const inertia = p.inertia, capF = p.capacity * 4, minSlope = 0.01, erodeRate = p.erosion, depRate = p.deposition, evap = p.evaporation, gravity = 4;
  const area = region ? Math.PI * region.r * region.r : N;
  const ND = Math.max(1, Math.round(area * p.density)), life = p.lifetime | 0, step = Math.max(1, (ND / 50) | 0);
  for (let d = 0; d < ND; d++) {
    let px: number, py: number;
    if (region) {
      const a = rand() * Math.PI * 2, rr = Math.sqrt(rand()) * region.r;
      px = region.cx + Math.cos(a) * rr; py = region.cy + Math.sin(a) * rr;
      if (px < 0 || py < 0 || px >= W - 1 || py >= H - 1) continue;
    } else {
      px = rand() * (W - 1.001); py = rand() * (H - 1.001);
    }
    let dx = 0, dy = 0, speed = 1, water = 1, sed = 0;
    for (let l = 0; l < life; l++) {
      const ix = px | 0, iy = py | 0, u = px - ix, v = py - iy, i = iy * W + ix;
      const a = h[i], b = h[i + 1], cc = h[i + W], e = h[i + W + 1];
      const gx = (b - a) * (1 - v) + (e - cc) * v, gy = (cc - a) * (1 - u) + (e - b) * u;
      const hOld = a * (1 - u) * (1 - v) + b * u * (1 - v) + cc * (1 - u) * v + e * u * v;
      dx = dx * inertia - gx * (1 - inertia);
      dy = dy * inertia - gy * (1 - inertia);
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len < 1e-9) {
        h[i] += sed * (1 - u) * (1 - v); h[i + 1] += sed * u * (1 - v); h[i + W] += sed * (1 - u) * v; h[i + W + 1] += sed * u * v;
        break;
      }
      dx /= len; dy /= len; px += dx; py += dy;
      if (px < 0 || py < 0 || px >= W - 1 || py >= H - 1) break;
      const jx = px | 0, jy = py | 0, u2 = px - jx, v2 = py - jy, j = jy * W + jx;
      const hNew = h[j] * (1 - u2) * (1 - v2) + h[j + 1] * u2 * (1 - v2) + h[j + W] * (1 - u2) * v2 + h[j + W + 1] * u2 * v2;
      const dh = hNew - hOld;
      const cap = Math.max(-dh, minSlope) * speed * water * capF;
      if (sed > cap || dh > 0) {
        const dep = dh > 0 ? Math.min(dh, sed) : (sed - cap) * depRate;
        sed -= dep;
        h[i] += dep * (1 - u) * (1 - v); h[i + 1] += dep * u * (1 - v); h[i + W] += dep * (1 - u) * v; h[i + W + 1] += dep * u * v;
      } else {
        const edge = Math.min(ix, iy, W - 1 - ix, H - 1 - iy);
        const amt = Math.min((cap - sed) * erodeRate, -dh) * (edge >= EDGE ? 1 : edge / EDGE);
        for (let q = 0; q < BN; q++) {
          const nx = ix + bx[q], ny = iy + by[q];
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const del = Math.min(amt * bw[q], Math.max(0, h[i + bo[q]] - hMin));
          h[i + bo[q]] -= del;
          sed += del;
        }
      }
      speed = Math.sqrt(Math.max(0, speed * speed - dh * gravity));
      water *= 1 - evap;
    }
    if (prog && d % step === 0) prog('Hydraulic erosion', d / ND);
  }
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) out[i] = h[i] / k;
  return out;
}

export const DEFAULT_HYDRAULIC: HydraulicP = {
  density: 0.35, capacity: 0.6, erosion: 0.3, deposition: 0.3, evaporation: 0.015, inertia: 0.08, lifetime: 60, radius: 2, seed: 1,
};
