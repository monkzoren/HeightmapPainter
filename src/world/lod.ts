// Which tiles to draw: the level-of-detail rule, apart from any drawing so it can be tested.
//
// Distance is measured the same way for choosing tiles and for blending vertices: along the
// ground from the camera, combined with the camera's height above the ground under it. A tile
// nearer than K times its size is replaced by its children. A tile blends from its own shape
// to its parent's between (K + 1.5) and 2K times its size. Those two numbers are what make the
// surface free of cracks:
//
//  - where a tile borders one a level coarser, it is at least 2K sizes away, so it shows the
//    parent's shape, which is what the coarser tile shows;
//  - where a tile borders one a level finer, it is nearer than (K + 1.5) sizes, so it shows its
//    own shape, which is what the finer tile has blended to;
//  - K ≥ 2 keeps neighbours from ever being two levels apart.

import { T, cellOf } from './grid';

export interface LodGeo { cell: number; w: number; h: number; root: number }
export interface LodNode { L: number; tx: number; ty: number; min: number; max: number }

/** Where a tile of this size starts and ends blending into its parent, metres. */
export const morphRange = (K: number, size: number): [number, number] => [(K + 1.5) * size, 2 * K * size];
export const tileSize = (geo: LodGeo, L: number) => T * cellOf(geo.cell, L);

/**
 * Walks the tree from the root. `get` returns a tile if it is baked. `eye` is the camera in
 * metres (x, height, y); `visible` tests a box of metres against the view.
 */
export function selectLod<N extends LodNode>(geo: LodGeo, get: (L: number, tx: number, ty: number) => N | undefined, eye: number[], hcam: number, K: number,
  visible: (x0: number, x1: number, y0: number, y1: number, t: N) => boolean = () => true) {
  const draw: { t: N; d: number }[] = [], missing: [number, number, number, number][] = [], walked: N[] = [];
  const mw = geo.w * geo.cell, mh = geo.h * geo.cell;
  const visit = (t: N) => {
    walked.push(t);
    const size = tileSize(geo, t.L), x0 = t.tx * size, y0 = t.ty * size, x1 = Math.min(mw, x0 + size), y1 = Math.min(mh, y0 + size);
    if (!visible(x0, x1, y0, y1, t)) return;
    // to the whole tile, not the part of it inside the world, so that the rule above holds at the border too
    const dx = Math.max(x0 - eye[0], 0, eye[0] - x0 - size), dy = Math.max(y0 - eye[2], 0, eye[2] - y0 - size), d = Math.sqrt(dx * dx + dy * dy + hcam * hcam);
    if (t.L > 0 && d < K * size) {
      const kids: N[] = [], half = size / 2;
      let all = true;
      for (let i = 0; i < 4; i++) {
        const cx = t.tx * 2 + (i & 1), cy = t.ty * 2 + (i >> 1);
        if (cx * half >= mw || cy * half >= mh) continue;
        const c = get(t.L - 1, cx, cy);
        if (c) kids.push(c); else { all = false; missing.push([d, t.L - 1, cx, cy]); }
      }
      if (all) { for (const c of kids) visit(c); return; }
    }
    draw.push({ t, d });
  };
  const root = get(geo.root, 0, 0);
  if (root) visit(root); else missing.push([0, geo.root, 0, 0]);
  return { draw, missing, walked };
}
