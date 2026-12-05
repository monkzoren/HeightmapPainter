// The world's grid: a quadtree of tiles over a lattice of height samples.
//
// Level 0 is the finest lattice (one sample every `cell` metres). Each level above has half the
// samples: sample i of level L+1 sits on sample 2i of level L, so the lattices nest. A tile is
// T × T samples of one level; tile (L, tx, ty) owns samples tx·T … tx·T + T − 1.
//
// Two operators move a field between neighbouring levels, and everything multi-resolution in
// the world (sculpt storage, erosion, level-of-detail morphing) is built from them:
//   upsample  linear interpolation, coarse → fine
//   restrict  full weighting (¼ ½ ¼ each way), fine → coarse

/** Samples along one side of a tile. */
export const T = 128;

/** A rectangle of lattice samples of one level. */
export interface Win { x0: number; y0: number; w: number; h: number }
/** A rectangle in metres. */
export interface Box { x0: number; y0: number; x1: number; y1: number }

export const tileKey = (L: number, tx: number, ty: number) => `${L}/${tx}/${ty}`;
export const parseKey = (k: string) => k.split('/').map(Number) as [number, number, number];
export const tileWin = (tx: number, ty: number): Win => ({ x0: tx * T, y0: ty * T, w: T, h: T });
/** The samples a tile is drawn from: its own, one more row and column to reach its neighbours, and one around for normals. */
export const drawWin = (tx: number, ty: number): Win => ({ x0: tx * T - 1, y0: ty * T - 1, w: T + 3, h: T + 3 });
export const DRAW = T + 3;

export const cellOf = (cell0: number, L: number) => cell0 * 2 ** L;
/** The level whose single tile covers w × h samples of level 0. */
export const rootLevel = (w: number, h: number) => Math.max(0, Math.ceil(Math.log2(Math.max(w, h) / T)));

export const winBox = (win: Win, cell: number): Box => ({ x0: win.x0 * cell, y0: win.y0 * cell, x1: (win.x0 + win.w - 1) * cell, y1: (win.y0 + win.h - 1) * cell });
/** The samples of a level inside a box in metres (grown by `pad` samples). */
export function boxWin(b: Box, cell: number, pad = 0): Win {
  const x0 = Math.floor(b.x0 / cell) - pad, y0 = Math.floor(b.y0 / cell) - pad;
  return { x0, y0, w: Math.ceil(b.x1 / cell) + pad - x0 + 1, h: Math.ceil(b.y1 / cell) + pad - y0 + 1 };
}
export const intersects = (a: Win, b: Win) => a.x0 < b.x0 + b.w && b.x0 < a.x0 + a.w && a.y0 < b.y0 + b.h && b.y0 < a.y0 + a.h;
export const grow = (w: Win, n: number): Win => ({ x0: w.x0 - n, y0: w.y0 - n, w: w.w + 2 * n, h: w.h + 2 * n });
export const unionBox = (a: Box | null, b: Box): Box => a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : { ...b };

/** The coarse samples needed to interpolate the fine window. */
export function coarseFor(f: Win): Win {
  const x0 = f.x0 >> 1, y0 = f.y0 >> 1;
  return { x0, y0, w: ((f.x0 + f.w) >> 1) - x0 + 1, h: ((f.y0 + f.h) >> 1) - y0 + 1 };
}

/** Linear interpolation of a coarse window onto a fine one. `cw` must cover coarseFor(fw). */
export function upsample(c: Float32Array, cw: Win, fw: Win, out = new Float32Array(fw.w * fw.h)): Float32Array {
  const W = cw.w;
  for (let y = 0; y < fw.h; y++) {
    const fy = fw.y0 + y, r0 = ((fy >> 1) - cw.y0) * W, r1 = fy & 1 ? r0 + W : r0, o = y * fw.w;
    for (let x = 0; x < fw.w; x++) {
      const fx = fw.x0 + x, a = (fx >> 1) - cw.x0, b = fx & 1 ? a + 1 : a;
      out[o + x] = (c[r0 + a] + c[r0 + b] + c[r1 + a] + c[r1 + b]) * 0.25;
    }
  }
  return out;
}

/** The coarse samples a fine window (zero outside) has any weight on. */
export function restrictWin(f: Win): Win {
  const x0 = f.x0 >> 1, y0 = f.y0 >> 1;
  return { x0, y0, w: ((f.x0 + f.w) >> 1) - x0 + 1, h: ((f.y0 + f.h) >> 1) - y0 + 1 };
}

/** Full-weighting restriction of a fine window, taken as zero outside it. */
export function restrict(f: Float32Array, fw: Win): { data: Float32Array; win: Win } {
  const cw = restrictWin(fw), W = fw.w, H = fw.h;
  // along x
  const mid = new Float32Array(cw.w * H);
  for (let y = 0; y < H; y++) {
    const o = y * W, m = y * cw.w;
    for (let i = 0; i < cw.w; i++) {
      const x = (cw.x0 + i) * 2 - fw.x0;
      let v = 0;
      if (x >= 0 && x < W) v += f[o + x] * 0.5;
      if (x - 1 >= 0 && x - 1 < W) v += f[o + x - 1] * 0.25;
      if (x + 1 >= 0 && x + 1 < W) v += f[o + x + 1] * 0.25;
      mid[m + i] = v;
    }
  }
  // along y
  const out = new Float32Array(cw.w * cw.h);
  for (let j = 0; j < cw.h; j++) {
    const y = (cw.y0 + j) * 2 - fw.y0, o = j * cw.w;
    for (let k = -1; k <= 1; k++) {
      const yy = y + k;
      if (yy < 0 || yy >= H) continue;
      const wgt = k ? 0.25 : 0.5, m = yy * cw.w;
      for (let i = 0; i < cw.w; i++) out[o + i] += mid[m + i] * wgt;
    }
  }
  return { data: out, win: cw };
}

/** Copies the part of `src` (window sw) that falls inside `dw` into `dst`; adds instead when `add`. */
export function blit(src: Float32Array, sw: Win, dst: Float32Array, dw: Win, add = false) {
  const x0 = Math.max(sw.x0, dw.x0), x1 = Math.min(sw.x0 + sw.w, dw.x0 + dw.w);
  const y0 = Math.max(sw.y0, dw.y0), y1 = Math.min(sw.y0 + sw.h, dw.y0 + dw.h);
  if (x1 <= x0) return;
  for (let y = y0; y < y1; y++) {
    const s = (y - sw.y0) * sw.w + x0 - sw.x0, d = (y - dw.y0) * dw.w + x0 - dw.x0, n = x1 - x0;
    if (add) for (let i = 0; i < n; i++) dst[d + i] += src[s + i];
    else dst.set(src.subarray(s, s + n), d);
  }
}

/** A window cut out of a larger one. */
export function crop(src: Float32Array, sw: Win, dw: Win): Float32Array {
  const out = new Float32Array(dw.w * dw.h);
  blit(src, sw, out, dw);
  return out;
}
