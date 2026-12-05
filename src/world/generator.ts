// Generated ground: fractal noise laid out in metres, so it can be worked out for any window of
// any level, anywhere, with no stored data.
//
// Each octave fades out as its wavelength gets close to the spacing of the level's samples.
// A coarse level is then the fine one with its small features averaged away, not a jagged
// subsample of it.

import { gnoise, smoothstep } from '../core/noise';
import type { Win } from './grid';

export interface GenP {
  kind: 'fbm' | 'ridged' | 'billow';
  seed: number;
  /** Size of the largest features, metres. */
  scale: number;
  octaves: number;
  /** How much each finer octave adds (0.3 smooth … 0.65 rough). */
  gain: number;
  /** Height of the result, 0..1 of the world's height range. */
  height: number;
  /** Added to the result, 0..1. */
  offset: number;
  /** Bends the features, 0..1. */
  warp: number;
}

export const GEN_PRESETS: { id: string; label: string; p: GenP }[] = [
  { id: 'mountains', label: 'Mountains', p: { kind: 'ridged', seed: 1, scale: 9000, octaves: 13, gain: 0.5, height: 0.75, offset: 0.02, warp: 0.35 } },
  { id: 'hills', label: 'Rolling hills', p: { kind: 'fbm', seed: 1, scale: 4000, octaves: 12, gain: 0.45, height: 0.3, offset: 0.05, warp: 0.2 } },
  { id: 'dunes', label: 'Dune sea', p: { kind: 'billow', seed: 1, scale: 1200, octaves: 10, gain: 0.4, height: 0.08, offset: 0.05, warp: 0.5 } },
  { id: 'plains', label: 'Plains', p: { kind: 'fbm', seed: 1, scale: 12000, octaves: 13, gain: 0.4, height: 0.08, offset: 0.1, warp: 0.1 } },
];

const LAC = 2;
// what an octave is replaced by once it is too fine for the level: its average
const MEAN = { fbm: 0.5, ridged: 0.4, billow: 0.32 };

export function genWindow(p: GenP, win: Win, cell: number): Float32Array {
  const out = new Float32Array(win.w * win.h), oct = Math.max(1, Math.min(20, p.octaves | 0)), mean = MEAN[p.kind];
  const fade = new Float32Array(oct);
  let norm = 0, live = 0;
  for (let i = 0, amp = 0.5, wl = p.scale; i < oct; i++, amp *= p.gain, wl /= LAC) {
    fade[i] = smoothstep(2 * cell, 4 * cell, wl);
    if (fade[i] > 0) live = i + 1;
    norm += amp;
  }
  const inv = 1 / p.scale, ridged = p.kind === 'ridged', billow = p.kind === 'billow', warp = p.warp * 0.6;
  for (let y = 0; y < win.h; y++) {
    const Y = (win.y0 + y) * cell * inv;
    for (let x = 0; x < win.w; x++) {
      let u = (win.x0 + x) * cell * inv, v = Y;
      if (warp > 0) {
        const wx = gnoise(u * 0.5 + 31.4, v * 0.5 + 47.2, p.seed + 101), wy = gnoise(u * 0.5 - 12.9, v * 0.5 + 5.7, p.seed + 202);
        u += wx * warp; v += wy * warp;
      }
      let sum = 0, amp = 0.5, weight = 1;
      for (let i = 0; i < oct; i++) {
        let n = mean;
        if (i < live) {
          n = gnoise(u, v, p.seed + i * 31);
          if (ridged) { n = 1 - Math.abs(n); n *= n; } else if (billow) n = Math.abs(n); else n = n * 0.5 + 0.5;
          const f = fade[i];
          if (f < 1) n = mean + (n - mean) * f;
        }
        if (ridged) { n *= weight; weight = Math.min(1, Math.max(0, n * 2)); }
        sum += n * amp;
        u = u * LAC + 13.7; v = v * LAC + 7.3;
        amp *= p.gain;
      }
      out[y * win.w + x] = p.offset + p.height * (sum / norm);
    }
  }
  return out;
}
