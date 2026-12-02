// Sun visibility (cast shadows) and ambient occlusion for the lit views.
//
// Shadows: one sweep across the map away from the sun carries a "shadow
// height" that drops by tan(sun elevation) per texel; anything below it is in
// shade. O(pixels), so it can be redone after every stroke.
// Occlusion: how far a texel sits below its surroundings at two scales.

import type { Terrain } from '../core/terrain';
import { resample } from '../core/terrain';
import { boxBlur } from '../core/filters';

export interface Lightmap { w: number; h: number; data: Uint8Array } // RG: R sun visibility, G ambient occlusion

export function computeLightmap(t: Terrain, sun: { azimuth: number; elevation: number }, maxSide = 2048): Lightmap {
  const s = Math.min(1, maxSide / Math.max(t.w, t.h));
  const W = Math.max(2, Math.round(t.w * s)), H = Math.max(2, Math.round(t.h * s));
  const src = s < 1 ? resample(t.comp, t.w, t.h, W, H) : t.comp;
  const cell = t.cell / s, k = t.heightRange / cell;
  const N = W * H, hc = new Float32Array(N);
  for (let i = 0; i < N; i++) hc[i] = src[i] * k; // height in texels, so slopes are true

  // --- shadows
  const az = (sun.azimuth * Math.PI) / 180, el = (Math.max(1, sun.elevation) * Math.PI) / 180;
  const dx = -Math.sin(az), dy = Math.cos(az); // direction light travels across the image
  const m = Math.max(Math.abs(dx), Math.abs(dy)), sx = dx / m, sy = dy / m, drop = Math.tan(el) / m;
  const sh = new Float32Array(N);
  if (Math.abs(dx) >= Math.abs(dy)) {
    const dir = sx > 0 ? 1 : -1;
    for (let kx = 0; kx < W; kx++) {
      const x = dir > 0 ? kx : W - 1 - kx, xu = x - dir;
      for (let y = 0; y < H; y++) {
        const i = y * W + x;
        let v = hc[i];
        if (xu >= 0 && xu < W) {
          const yf = y - sy, y0 = Math.floor(yf), f = yf - y0;
          const a = sh[Math.min(H - 1, Math.max(0, y0)) * W + xu], b = sh[Math.min(H - 1, Math.max(0, y0 + 1)) * W + xu];
          const up = a + (b - a) * f - drop;
          if (up > v) v = up;
        }
        sh[i] = v;
      }
    }
  } else {
    const dir = sy > 0 ? 1 : -1;
    for (let ky = 0; ky < H; ky++) {
      const y = dir > 0 ? ky : H - 1 - ky, yu = y - dir;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let v = hc[i];
        if (yu >= 0 && yu < H) {
          const xf = x - sx, x0 = Math.floor(xf), f = xf - x0;
          const a = sh[yu * W + Math.min(W - 1, Math.max(0, x0))], b = sh[yu * W + Math.min(W - 1, Math.max(0, x0 + 1))];
          const up = a + (b - a) * f - drop;
          if (up > v) v = up;
        }
        sh[i] = v;
      }
    }
  }

  // --- ambient occlusion
  const r1 = Math.max(2, Math.round(3 * Math.max(1, W / 1024))), r2 = r1 * 5;
  const b1 = boxBlur(hc, W, H, r1, 2), b2 = boxBlur(hc, W, H, r2, 2);

  const out = new Uint8Array(N * 2);
  for (let i = 0; i < N; i++) {
    const depth = sh[i] - hc[i];
    const vis = depth <= 0 ? 1 : Math.max(0, 1 - depth / 0.6); // soft edge over ~0.6 texel of depth
    const occ = Math.max(0, b1[i] - hc[i]) / r1 * 0.55 + Math.max(0, b2[i] - hc[i]) / r2 * 0.6;
    const ao = Math.max(0.25, 1 - occ);
    out[i * 2] = Math.round(vis * 255);
    out[i * 2 + 1] = Math.round(ao * 255);
  }
  return { w: W, h: H, data: out };
}
