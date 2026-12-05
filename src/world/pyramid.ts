// Stored heights at every level of detail: what a sculpt layer is made of.
//
// Each level holds only what it adds to the level above it (a residual), in tiles that exist
// only where something was sculpted. The height at a level is the sum of the residuals of
// that level and every coarser one, interpolated down. So:
//
//  - a stroke made from far away is written into a coarse level and costs a few samples, and no
//    fine tile needs to exist under it;
//  - a stroke made close up is split into its detail (kept at its level) and its broad shape
//    (handed to the levels above), so the coarse levels always show the fine work averaged;
//  - reading any window at any level touches a handful of tiles per level.
//
// Tiles are paged: one that is on disk but not in memory makes read() throw Missing, the caller
// loads it and tries again.

import { T, tileKey, upsample, coarseFor, restrict, restrictWin, blit, type Win } from './grid';

/** Thrown when tiles that exist on disk are needed but not loaded. */
export class Missing extends Error {
  constructor(public pyramid: Pyramid, public keys: string[]) { super('tiles not loaded'); }
}

/** Collects what a stroke changed, so it can be undone. */
export type Before = Map<string, Float32Array | null>;

const EPS = 1e-7;

export class Pyramid {
  /** Every tile that exists; null while it is only on disk. */
  private tiles = new Map<string, Float32Array | null>();
  /** Tiles changed since they were last written. */
  dirty = new Set<string>();
  /** Tiles per level, to stop looking where there is nothing. */
  private count: number[] = [];
  private used = new Map<string, number>();
  private clock = 0;
  /** Bumped on every change. */
  rev = 0;

  /** `top`: the coarsest level that stores anything. */
  constructor(public top: number, keys: string[] = []) {
    for (const k of keys) { this.tiles.set(k, null); this.bump(k, 1); }
  }

  private bump(key: string, d: number) { const L = +key.slice(0, key.indexOf('/')); this.count[L] = (this.count[L] ?? 0) + d; }
  private anyFrom(L: number) { for (let k = L; k < this.count.length; k++) if (this.count[k]) return true; return false; }
  private anyBelow(L: number) { for (let k = 0; k < L && k < this.count.length; k++) if (this.count[k]) return true; return false; }

  keys(): string[] { return [...this.tiles.keys()]; }
  get size() { return this.tiles.size; }
  get loadedBytes() { let n = 0; for (const t of this.tiles.values()) if (t) n += t.byteLength; return n; }
  has(key: string) { return this.tiles.has(key); }
  /** The stored residual of one tile, if it is in memory. */
  peek(key: string) { return this.tiles.get(key) ?? null; }
  /** Puts a tile read from disk in place. */
  provide(key: string, data: Float32Array | null) {
    if (!this.tiles.has(key) || this.tiles.get(key)) return;
    if (data && data.length === T * T) this.tiles.set(key, data);
    else { this.tiles.delete(key); this.bump(key, -1); } // the file is gone or damaged: nothing was sculpted there
  }

  /** Drops the least recently used tiles that are saved, down to `budget` bytes in memory. */
  evict(budget: number) {
    let bytes = this.loadedBytes;
    if (bytes <= budget) return;
    const order = [...this.tiles.keys()].filter(k => this.tiles.get(k) && !this.dirty.has(k)).sort((a, b) => (this.used.get(a) ?? 0) - (this.used.get(b) ?? 0));
    for (const k of order) {
      if (bytes <= budget) break;
      this.tiles.set(k, null);
      this.used.delete(k);
      bytes -= T * T * 4;
    }
  }

  /** The residual tiles of one level that touch a window, in memory. Throws Missing for the others. */
  private level(L: number, win: Win, create: boolean, before?: Before): { tx: number; ty: number; data: Float32Array }[] {
    const out: { tx: number; ty: number; data: Float32Array }[] = [], miss: string[] = [];
    const tx0 = Math.floor(win.x0 / T), tx1 = Math.floor((win.x0 + win.w - 1) / T), ty0 = Math.floor(win.y0 / T), ty1 = Math.floor((win.y0 + win.h - 1) / T);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const key = tileKey(L, tx, ty);
      let d = this.tiles.get(key);
      if (d === null) { miss.push(key); continue; }
      if (!d) {
        if (!create) continue;
        before?.set(key, before.get(key) ?? null);
        d = new Float32Array(T * T);
        this.tiles.set(key, d);
        this.bump(key, 1);
      } else if (create && before && !before.has(key)) before.set(key, d.slice());
      if (create) this.dirty.add(key);
      this.used.set(key, ++this.clock);
      out.push({ tx, ty, data: d });
    }
    if (miss.length) throw new Missing(this, miss);
    return out;
  }

  /** The stored height over a window of a level. */
  read(L: number, win: Win): Float32Array {
    const out = new Float32Array(win.w * win.h);
    if (!this.anyFrom(L)) return out;
    if (this.anyFrom(L + 1)) {
      const cw = coarseFor(win);
      upsample(this.read(L + 1, cw), cw, win, out);
    }
    if (this.count[L]) for (const t of this.level(L, win, false)) blit(t.data, { x0: t.tx * T, y0: t.ty * T, w: T, h: T }, out, win, true);
    return out;
  }

  /** Tiles that exist on disk only and would be needed to change the window. */
  private need(L: number, win: Win) { this.level(L, win, false); }

  /**
   * Adds `delta` (a window of level L) to the stored height. Its broad part goes to the coarser
   * levels, so they stay the average of this one.
   */
  add(L: number, win: Win, delta: Float32Array, before?: Before) {
    // make sure every tile this will write is in memory before changing any
    for (let k = L, w = win; ; k++) {
      if (k >= this.top) { this.need(k, w); break; }
      const cw = restrictWin(w);
      this.need(k, { x0: cw.x0 * 2, y0: cw.y0 * 2, w: cw.w * 2 - 1, h: cw.h * 2 - 1 });
      w = cw;
    }
    let d = delta, w = win;
    for (let k = L; ; k++) {
      let max = 0;
      for (let i = 0; i < d.length; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > max) max = a; }
      if (max < EPS && k > L) break;
      if (k >= this.top || max < EPS * 100) { this.write(k, w, d, before); break; }
      const c = restrict(d, w), fw: Win = { x0: c.win.x0 * 2, y0: c.win.y0 * 2, w: c.win.w * 2 - 1, h: c.win.h * 2 - 1 };
      const detail = upsample(c.data, c.win, fw);
      for (let i = 0; i < detail.length; i++) detail[i] = -detail[i];
      blit(d, w, detail, fw, true);
      this.write(k, fw, detail, before);
      d = c.data; w = c.win;
    }
    this.rev++;
  }

  private write(L: number, win: Win, d: Float32Array, before?: Before) {
    for (const t of this.level(L, win, true, before)) blit(d, win, t.data, { x0: t.tx * T, y0: t.ty * T, w: T, h: T }, true);
  }

  /**
   * Fades the detail stored below level L by `keep` (a window of level L, 1 = keep, 0 = remove):
   * what a flatten or smooth made from far away does to the fine work under it.
   */
  fadeFiner(L: number, win: Win, keep: Float32Array, before?: Before) {
    if (!this.anyBelow(L)) return;
    for (let k = L - 1, s = 2; k >= 0; k--, s *= 2) {
      if (!this.count[k]) continue;
      const fw: Win = { x0: win.x0 * s, y0: win.y0 * s, w: (win.w - 1) * s + 1, h: (win.h - 1) * s + 1 };
      const tx0 = Math.floor(fw.x0 / T), tx1 = Math.floor((fw.x0 + fw.w - 1) / T), ty0 = Math.floor(fw.y0 / T), ty1 = Math.floor((fw.y0 + fw.h - 1) / T);
      const miss: string[] = [], hit: [number, number, string][] = [];
      for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
        const key = tileKey(k, tx, ty);
        if (!this.tiles.has(key)) continue;
        if (this.tiles.get(key) === null) miss.push(key); else hit.push([tx, ty, key]);
      }
      if (miss.length) throw new Missing(this, miss);
      for (const [tx, ty, key] of hit) {
        const d = this.tiles.get(key)!;
        let saved = false;
        const x0 = Math.max(fw.x0, tx * T), x1 = Math.min(fw.x0 + fw.w, tx * T + T), y0 = Math.max(fw.y0, ty * T), y1 = Math.min(fw.y0 + fw.h, ty * T + T);
        for (let y = y0; y < y1; y++) {
          const cy = Math.min(win.h - 1, Math.round(y / s) - win.y0);
          for (let x = x0; x < x1; x++) {
            const f = keep[cy * win.w + Math.min(win.w - 1, Math.round(x / s) - win.x0)];
            if (f >= 1) continue;
            const i = (y - ty * T) * T + x - tx * T;
            if (d[i] === 0) continue;
            if (!saved) { if (before && !before.has(key)) before.set(key, d.slice()); saved = true; this.dirty.add(key); }
            d[i] *= f;
          }
        }
      }
    }
    this.rev++;
  }

  /** Swaps the recorded tiles with the live ones: undo, and redo. */
  swap(before: Before) {
    const miss = [...before.keys()].filter(k => this.tiles.get(k) === null);
    if (miss.length) throw new Missing(this, miss);
    for (const [key, saved] of before) {
      const cur = this.tiles.get(key) ?? null;
      if (saved) { if (!this.tiles.has(key)) this.bump(key, 1); this.tiles.set(key, saved); this.dirty.add(key); }
      else if (this.tiles.has(key)) { this.tiles.delete(key); this.bump(key, -1); this.dirty.delete(key); }
      before.set(key, cur);
    }
    this.rev++;
  }
}
