// Undo / redo.
//
// Pixel edits are stored as tiles: before a stroke first touches a 64×64 tile
// of a layer, that tile is copied. Undo and redo both just swap the stored
// tiles with the live ones, so a stroke on a 4k map costs only the area it
// touched.

import type { Layer, Rect } from './terrain';

export interface Entry {
  label: string;
  bytes: number;
  undo(): void;
  redo(): void;
}

const T = 64;

export class TileRecorder {
  private tiles = new Map<number, Float32Array>();
  private tw: number;
  bounds: Rect | null = null;

  constructor(public layer: Layer, private w: number, private h: number) {
    this.tw = Math.ceil(w / T);
  }

  /** Call before writing into the rectangle (inclusive). */
  touch(x0: number, y0: number, x1: number, y1: number) {
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(this.w - 1, x1); y1 = Math.min(this.h - 1, y1);
    if (x1 < x0 || y1 < y0) return;
    const b = this.bounds;
    this.bounds = b ? { x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) } : { x0, y0, x1, y1 };
    for (let ty = (y0 / T) | 0; ty <= ((y1 / T) | 0); ty++) {
      for (let tx = (x0 / T) | 0; tx <= ((x1 / T) | 0); tx++) {
        const k = ty * this.tw + tx;
        if (!this.tiles.has(k)) this.tiles.set(k, this.copy(tx, ty));
      }
    }
  }

  private copy(tx: number, ty: number): Float32Array {
    const { w, h } = this, d = this.layer.data;
    const x0 = tx * T, y0 = ty * T, cw = Math.min(T, w - x0), ch = Math.min(T, h - y0);
    const out = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) out.set(d.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + cw), y * cw);
    return out;
  }

  get empty() { return this.tiles.size === 0; }

  /** Builds the undo entry. `apply` refreshes composite / GPU after a swap. */
  finish(label: string, apply: (layer: Layer, r: Rect) => void): Entry {
    const { w, h, tw, layer } = this;
    const tiles = this.tiles, bounds = this.bounds!;
    const swap = () => {
      const d = layer.data;
      for (const [k, saved] of tiles) {
        const tx = k % tw, ty = (k / tw) | 0, x0 = tx * T, y0 = ty * T, cw = Math.min(T, w - x0), ch = Math.min(T, h - y0);
        for (let y = 0; y < ch; y++) {
          const o = (y0 + y) * w + x0;
          for (let x = 0; x < cw; x++) { const t = d[o + x]; d[o + x] = saved[y * cw + x]; saved[y * cw + x] = t; }
        }
      }
      layer.version++;
      apply(layer, bounds);
    };
    let bytes = 0;
    for (const t of tiles.values()) bytes += t.byteLength;
    return { label, bytes, undo: swap, redo: swap };
  }
}

export class History {
  private past: Entry[] = [];
  private future: Entry[] = [];
  onChange = () => {};
  constructor(private maxBytes = 768 * 1024 * 1024) {}

  push(e: Entry) {
    this.past.push(e);
    this.future = [];
    let total = this.past.reduce((a, x) => a + x.bytes, 0);
    while (total > this.maxBytes && this.past.length > 1) total -= this.past.shift()!.bytes;
    this.onChange();
  }
  undo(): string | null {
    const e = this.past.pop();
    if (!e) return null;
    e.undo();
    this.future.push(e);
    this.onChange();
    return e.label;
  }
  redo(): string | null {
    const e = this.future.pop();
    if (!e) return null;
    e.redo();
    this.past.push(e);
    this.onChange();
    return e.label;
  }
  clear() { this.past = []; this.future = []; this.onChange(); }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  get nextUndo() { return this.past[this.past.length - 1]?.label; }
  get nextRedo() { return this.future[this.future.length - 1]?.label; }
}

/** Whole-layer snapshot entry, for filters and generators. */
export function layerSnapshot(layer: Layer, before: Float32Array, label: string, apply: (l: Layer) => void): Entry {
  let other = before;
  const swap = () => { const cur = layer.data; layer.data = other; other = cur; layer.version++; apply(layer); };
  return { label, bytes: before.byteLength, undo: swap, redo: swap };
}
