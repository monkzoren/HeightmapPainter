// Erosion over a world too large to erode in one piece.
//
// Water runs downhill for kilometres, so a tile cannot be eroded by itself: its valleys would
// not meet its neighbour's. The work is split by scale instead of by place:
//
//  1. One pass over the whole world at a coarse level (about a thousand samples a side). It
//     settles where the big valleys and fans are, consistently, everywhere.
//  2. Each finer level starts from the level above and carves only the detail of its own scale:
//     short-lived droplets, in fixed blocks that overlap and cross-fade into each other.
//
// What a level adds is a field defined over the whole world (every block is worked out from
// world positions alone, and the blocks' weights add up to one everywhere), so any tile cut out
// of it meets its neighbours exactly, whatever order the tiles are baked in.

import type { HydraulicP } from '../core/filters';
import { hash2, smoothstep } from '../core/noise';
import { T, tileKey, cellOf, upsample, coarseFor, restrict, blit, type Win } from './grid';
import type { EroP } from './doc';
import type { Job, Step } from './job';
import { gather } from './pool';

/** What an erosion layer needs from the engine. */
export interface EroEnv {
  /** The layers under this one over a window of a level, ready to blend. */
  steps(L: number, win: Win): Step[];
  /** Runs a job, by a key that names its contents: returns its result, or throws Pending while it is worked out elsewhere. */
  exec(key: string, job: () => Job): Float32Array;
}

/** Samples a block reaches past its own tile on each side. */
export const HALO = 32;
const BLOCK = T + 2 * HALO;
/** Samples the whole-world pass extends past the world on each side (its erosion fades out at its border). */
const MARGIN = 12;

/** Cross-fade weight of a block along one axis (t = sample − block origin, from −HALO). */
const WEIGHT = new Float32Array(BLOCK);
for (let i = 0; i < BLOCK; i++) {
  const t = i - HALO;
  WEIGHT[i] = t < HALO ? smoothstep(0, 1, (t + HALO + 0.5) / (2 * HALO)) : t >= T - HALO ? 1 - smoothstep(0, 1, (t - (T - HALO) + 0.5) / (2 * HALO)) : 1;
}

class Lru<V> {
  private m = new Map<string, V>();
  constructor(private max: number) {}
  get(k: string) { const v = this.m.get(k); if (v !== undefined) { this.m.delete(k); this.m.set(k, v); } return v; }
  set(k: string, v: V) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!); }
  clear() { this.m.clear(); }
  get size() { return this.m.size; }
}

export class Erosion {
  /** The level of the whole-world pass. Levels at or above it take its result; levels below refine it. */
  readonly C: number;
  /** What the whole-world pass changed, at level C and every level above it. */
  private coarse: { data: Float32Array; win: Win }[] | null = null;
  /** True when the ground below changed since the whole-world pass. */
  stale = false;
  private blocks = new Lru<Float32Array>(1000);
  private tiles = new Lru<Float32Array>(2000);
  /** Blocks worked out so far (for tests and the status line). */
  blocksRun = 0;

  private static seq = 0;
  private id = `e${Erosion.seq++}`;
  /** Whole-world passes finished: names the generation of everything cached. */
  private runs = 0;
  private touches = 0;
  private passFrom = new Map<number, number>();

  /** `env`: where the ground under this layer comes from and how jobs are run. `size`: the world in samples of level 0. */
  constructor(private env: EroEnv, private p: EroP, private size: { w: number; h: number; cell: number; range: number; top: number }) {
    this.C = Math.max(0, Math.ceil(Math.log2(Math.max(size.w, size.h) / Math.max(64, p.coarse))));
  }

  get ready() { return !!this.coarse; }

  private params(local: boolean, seed: number): HydraulicP {
    const p = this.p;
    return {
      density: p.density * (local ? 0.7 : 1), capacity: p.capacity, erosion: p.erosion * (local ? p.detail : 1), deposition: p.deposition, evaporation: local ? 0.04 : 0.015,
      inertia: 0.08, lifetime: local ? Math.min(HALO - 4, p.lifetime) : p.lifetime, radius: 2, seed,
    };
  }

  /** The whole-world pass. Takes seconds. */
  runCoarse() {
    const { w, h, cell, range, top } = this.size, C = this.C, s = 2 ** C;
    const win: Win = { x0: -MARGIN, y0: -MARGIN, w: Math.ceil(w / s) + 1 + 2 * MARGIN, h: Math.ceil(h / s) + 1 + 2 * MARGIN };
    // the ground it starts from is the ground as it was when the pass was first asked for
    if (!this.passFrom.has(this.runs)) this.passFrom.set(this.runs, this.touches);
    const out = this.env.exec(`${this.id}:${this.runs}:world`, () => ({ steps: this.env.steps(C, win), win, cell: cellOf(cell, C), erode: { up: null, range, params: this.params(false, this.p.seed), gpu: this.p.gpu !== false } }));
    const levels = [{ data: out, win }];
    for (let L = C; L < top + 2; L++) { const r = restrict(levels[levels.length - 1].data, levels[levels.length - 1].win); levels.push(r); }
    this.coarse = levels;
    this.stale = this.passFrom.get(this.runs) !== this.touches;
    this.passFrom.delete(this.runs);
    this.runs++;
    this.blocks.clear();
    this.tiles.clear();
  }

  /** What erosion changes over a window of a level. */
  delta(L: number, win: Win): Float32Array {
    if (!this.coarse) this.runCoarse();
    const out = new Float32Array(win.w * win.h);
    if (L >= this.C) {
      const c = this.coarse![L - this.C];
      if (c) blit(c.data, c.win, out, win);
      return out;
    }
    const tx0 = Math.floor(win.x0 / T), tx1 = Math.floor((win.x0 + win.w - 1) / T), ty0 = Math.floor(win.y0 / T), ty1 = Math.floor((win.y0 + win.h - 1) / T);
    const at: [number, number][] = [];
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) at.push([tx, ty]);
    gather(at.map(([tx, ty]) => () => this.tile(L, tx, ty))).forEach((t, i) => blit(t, { x0: at[i][0] * T, y0: at[i][1] * T, w: T, h: T }, out, win));
    return out;
  }

  /** One tile of the change at a level below the whole-world pass. */
  private tile(L: number, tx: number, ty: number): Float32Array {
    const key = tileKey(L, tx, ty), hit = this.tiles.get(key);
    if (hit) return hit;
    const win: Win = { x0: tx * T, y0: ty * T, w: T, h: T }, cw = coarseFor(win);
    // all nine blocks are asked for before any is waited on (they need the level above themselves, so it is asked for too)
    const blocks = gather(Array.from({ length: 9 }, (_v, i) => () => this.block(L, tx - 1 + (i % 3), ty - 1 + ((i / 3) | 0))));
    const out = upsample(this.delta(L + 1, cw), cw, win);
    for (let by = ty - 1, n = 0; by <= ty + 1; by++) for (let bx = tx - 1; bx <= tx + 1; bx++) {
      const b = blocks[n++], ox = bx * T - HALO, oy = by * T - HALO;
      const x0 = Math.max(win.x0, ox), x1 = Math.min(win.x0 + T, ox + BLOCK), y0 = Math.max(win.y0, oy), y1 = Math.min(win.y0 + T, oy + BLOCK);
      for (let y = y0; y < y1; y++) {
        const wy = WEIGHT[y - oy], o = (y - win.y0) * T - win.x0, s = (y - oy) * BLOCK - ox;
        for (let x = x0; x < x1; x++) out[o + x] += b[s + x] * wy * WEIGHT[x - ox];
      }
    }
    this.tiles.set(key, out);
    return out;
  }

  /** What one block's own droplets change, over the block and its halo. */
  private block(L: number, bx: number, by: number): Float32Array {
    const key = tileKey(L, bx, by), hit = this.blocks.get(key);
    if (hit) return hit;
    const win: Win = { x0: bx * T - HALO, y0: by * T - HALO, w: BLOCK, h: BLOCK }, cw = coarseFor(win);
    const seed = (hash2(bx, by, this.p.seed * 131 + L) * 0x7fffffff) | 0;
    // the job is only put together when it starts: a block that is being worked out costs nothing to ask for again
    const out = this.env.exec(`${this.id}:${this.runs}:${key}`, () => {
      const up = upsample(this.delta(L + 1, cw), cw, win);
      return { steps: this.env.steps(L, win), win, cell: cellOf(this.size.cell, L), erode: { up, range: this.size.range, params: this.params(true, seed), gpu: this.p.gpu !== false } };
    });
    this.blocks.set(key, out);
    this.blocksRun++;
    return out;
  }

  /**
   * The ground below changed. Nothing is thrown away yet: what erosion adds stays as it was (the
   * change itself shows through at once, since erosion is kept as a difference), and every
   * cached piece still fits its neighbours. runCoarse() then starts all of it afresh.
   */
  touch() { this.stale = true; this.touches++; }
}
