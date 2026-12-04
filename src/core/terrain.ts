// The terrain document: a stack of height layers composited bottom → top.
//
// Heights are normalised floats: 0 = lowest, 1 = top of the project's height
// range (metres). Layers keep their own data, so sculpting, erosion and
// generators stay non-destructive: hide a layer or lower its opacity to dial
// an effect back.

import { Evaluator, Raster, type HeavyJob } from './graph';
import { OPS, stackGraph, type StackLayer } from './ops';
import { rimPoints, shapeBounds, type ShapeGeo } from './shapes';
import type { Graph } from './graph';
import type { Biome, Shape } from './shapes';
import { BELOW, type NodeGraph } from './nodegraph';

/** True for a layer whose heights are made from settings (a shape, a node graph) rather than stored. */
export const isProcedural = (l: { shape?: unknown; graph?: unknown }) => !!(l.shape || l.graph);

/** Tile size for compositing: small, so a brush stamp re-blends little more than it touched. */
const STACK_TILE = 64;
/** Most bytes of intermediate composites to keep. */
const STACK_BUDGET = 512 * 1024 * 1024;

export type Blend = 'normal' | 'add' | 'max' | 'min';
export type LayerKind = 'base' | 'sculpt' | 'generator' | 'erosion' | 'filter' | 'import' | 'shape' | 'graph';

export interface Layer {
  id: string;
  name: string;
  kind: LayerKind;
  blend: Blend;
  opacity: number;
  visible: boolean;
  locked: boolean;
  /** Stored heights. Empty for a shape layer, whose heights come from `shape`. */
  data: Float32Array;
  /** Set on a shape layer: what it draws (core/shapes.ts). */
  shape?: Shape;
  /** Set on a shape layer that is a biome. */
  biome?: Biome;
  /** Set on a node graph layer: the graph that makes its result from the terrain below (core/nodegraph.ts). */
  graph?: NodeGraph;
  /** Bumped on every change; the autosave compares it with savedVersion. */
  version: number;
  savedVersion: number;
}

export interface Rect { x0: number; y0: number; x1: number; y1: number } // inclusive

export const BLENDS: { id: Blend; label: string; tip: string }[] = [
  { id: 'add', label: 'Add', tip: 'Adds this layer to everything below (sculpting, erosion)' },
  { id: 'normal', label: 'Replace', tip: 'Covers what is below, faded by opacity. A shape covers only its own area, with its height measured from the ground at its rim' },
  { id: 'max', label: 'Max', tip: 'Keeps the higher of this layer and what is below. A shape does so only in its own area, with its height measured from the ground at its rim' },
  { id: 'min', label: 'Min', tip: 'Keeps the lower of this layer and what is below. A shape does so only in its own area, with its height measured from the ground at its rim (overlapping pits do not add up)' },
];

let seq = 0;
export const newId = (p = 'l') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export class Terrain {
  id = newId('t');
  title = 'Untitled terrain';
  created = Date.now();
  /** Longest side in metres. */
  worldSize = 2016;
  /** Metres between height 0 and height 1. */
  heightRange = 512;
  layers: Layer[] = [];
  activeId = '';
  comp: Float32Array;

  constructor(public w: number, public h: number) {
    this.comp = new Float32Array(w * h);
  }

  get n() { return this.w * this.h; }
  get active(): Layer | undefined { return this.layers.find(l => l.id === this.activeId); }
  /** Metres per heightmap texel. */
  get cell() { return this.worldSize / (Math.max(this.w, this.h) - 1); }

  addLayer(o: Partial<Layer> & { name: string }, index = this.layers.length): Layer {
    const l: Layer = {
      id: newId(), kind: 'sculpt', blend: 'add', opacity: 1, visible: true, locked: false,
      data: o.shape || o.graph ? new Float32Array(0) : new Float32Array(this.n), version: 1, savedVersion: 0, ...o,
    };
    this.layers.splice(index, 0, l);
    return l;
  }

  full(): Rect { return { x0: 0, y0: 0, x1: this.w - 1, y1: this.h - 1 }; }

  // ------------------------------------------------------------------ compositing
  // The stack is evaluated as a graph (core/graph.ts): each layer blended over the result below
  // it, in tiles, with every intermediate result kept. So changing a layer re-blends only that
  // layer and the ones above it, and a brush stroke only the tiles it touched.
  private ev: Evaluator | null = null;
  private rasters = new Map<string, Raster>();
  private seen = new Map<string, number>();

  /** Brings the evaluator's view of the layers' heights up to date. `r`: only this rectangle changed. */
  private sync(r?: Rect) {
    const { w, h } = this;
    const d = this.ev?.domain, cell = this.cell, range = this.heightRange;
    if (!this.ev || !d || d.w !== w || d.h !== h) {
      this.rasters = new Map();
      this.seen = new Map();
    }
    // operators see the true scale (slopes, sizes in metres), so a change of it starts a new evaluator
    if (!this.ev || !d || d.w !== w || d.h !== h || d.cell !== cell || d.range !== range) {
      this.ev = new Evaluator({ w, h, cell, range }, OPS, this.rasters, { tile: STACK_TILE, budget: STACK_BUDGET });
      this.evToken++;
    }
    const token = this.evToken;
    this.ev.defer = this.onHeavy ? job => this.onHeavy!({ ...job, token }) : null;
    const live = new Set<string>();
    for (const l of this.layers) {
      if (l.shape || l.graph) continue; // no stored heights: made from its settings
      live.add(l.id);
      let ra = this.rasters.get(l.id);
      if (!ra || ra.data !== l.data) {
        // new layer, or its heights were swapped for another array (undo, merge, resize)
        const old = ra;
        ra = new Raster(l.data, w, h, STACK_TILE);
        if (old) ra.after(old);
        this.rasters.set(l.id, ra);
      } else if (r) ra.touch(r.x0, r.y0, r.x1, r.y1);
      else if (this.seen.get(l.id) !== l.version) ra.touch();
      this.seen.set(l.id, l.version);
    }
    for (const id of [...this.rasters.keys()]) if (!live.has(id)) { this.rasters.delete(id); this.seen.delete(id); }
    return this.ev;
  }

  /**
   * Recomputes the composite. Without a rectangle: after layers were added, removed, reordered,
   * changed in blend, opacity or visibility, or had their heights replaced (bump `version` when
   * heights change). With one: after heights changed inside it. Returns the rectangle it
   * recomputed, which is larger than the one given when a shape above had to follow.
   */
  composite(r?: Rect): Rect {
    const ev = this.sync(r), grounds = new Map<string, { v: number; geo: ShapeGeo }>(), g = this.stack(this.layers, grounds), { w, comp } = this;
    if (r) {
      // a shape that stands on the ground at its rim moves as a whole when that ground changes
      for (const [id, now] of grounds) {
        const was = this.grounds.get(id), b = shapeBounds(now.geo, this.cell, this.w, this.h);
        if (b && (!was || Math.abs(was.v - now.v) > 1e-7)) r = { x0: Math.min(r.x0, b.x0), y0: Math.min(r.y0, b.y0), x1: Math.max(r.x1, b.x1), y1: Math.max(r.y1, b.y1) };
      }
    }
    this.grounds = grounds;
    if (!r) comp.set(ev.field(g));
    else {
      const win = { x0: r.x0, y0: r.y0, w: r.x1 - r.x0 + 1, h: r.y1 - r.y0 + 1 }, part = ev.field(g, g.out, win);
      for (let y = 0; y < win.h; y++) comp.set(part.subarray(y * win.w, (y + 1) * win.w), (y + r.y0) * w + r.x0);
    }
    this.pending = new Set(ev.wanted);
    return r ?? this.full();
  }

  /** The ground each rim-standing shape stood on at the last composite. */
  private grounds = new Map<string, { v: number; geo: ShapeGeo }>();

  /**
   * The graph of a stack of layers (call sync() first). A shape blended with Replace, Max or Min
   * measures its height from the ground at its rim: the median of what is below it along its
   * outer outline, read here. `grounds` collects those heights.
   */
  private stack(layers: StackLayer[], grounds?: Map<string, { v: number; geo: ShapeGeo }>): Graph {
    const ev = this.ev!, { w, h, cell } = this;
    return stackGraph(layers, cell, this.heightRange, (l, geo, below) => {
      let v = 0;
      if (below) {
        const pts = rimPoints(geo), seen = new Set<number>(), vals: number[] = [];
        for (let i = 0; i < pts.length; i += 2) {
          // a rim that runs off the terrain counts with the ground at the terrain's edge
          const x = Math.min(w - 1, Math.max(0, Math.round(pts[i] / cell))), y = Math.min(h - 1, Math.max(0, Math.round(pts[i + 1] / cell)));
          if (seen.has(y * w + x)) continue;
          seen.add(y * w + x);
          vals.push(ev.field(below, below.out, { x0: x, y0: y, w: 1, h: 1 })[0]);
        }
        // the median: a neighbouring pit or hill that cuts into part of the rim does not pull the ground with it
        vals.sort((a, b) => a - b);
        v = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
      }
      grounds?.set(l.id, { v, geo });
      return v;
    });
  }

  // ------------------------------------------------------------------ heavy operators, worked out elsewhere
  /**
   * Set to have heavy operators (erosion nodes) worked out elsewhere, normally in a worker. The
   * composite then shows each such node's last result until provide() gives the new one. Without
   * it they run in place.
   */
  onHeavy: ((job: HeavyJob & { token: number }) => void) | null = null;
  /** Results the last composite is still waiting for: while not empty, the composite is provisional. */
  pending = new Set<string>();
  private evToken = 0;

  /** Gives back the result of a heavy job. False if it no longer fits (the terrain was resized or rescaled since). Recomposite after it. */
  provide(job: { key: string; node: string; token: number }, data: Float32Array): boolean {
    if (!this.ev || job.token !== this.evToken) return false;
    this.ev.provide(job.key, job.node, data);
    return true;
  }
  /** A heavy job was dropped without a result. */
  forget(job: { key: string; token: number }) { if (this.ev && job.token === this.evToken) this.ev.forget(job.key); }

  /** Composite of every visible layer *below* the given one (what a filter on that layer would see). */
  compositeBelow(layer: Layer): Float32Array {
    const i = this.layers.indexOf(layer);
    const ev = this.sync();
    return ev.field(this.stack(this.layers.slice(0, i < 0 ? this.layers.length : i)));
  }

  /**
   * What one layer adds to everything below it, as stored heights: blended with Add at full
   * opacity they give the same terrain. This is how a shape becomes a layer you can sculpt on.
   */
  contribution(layer: Layer): Float32Array {
    const i = this.layers.indexOf(layer), below = this.compositeBelow(layer);
    const ev = this.sync(), withIt = ev.field(this.stack([...this.layers.slice(0, i), { ...layer, visible: true }]));
    for (let k = 0; k < withIt.length; k++) withIt[k] -= below[k];
    return withIt;
  }

  /**
   * A small picture of what one node of a graph layer makes (see Evaluator.samples), whether or
   * not the layer's result uses it. Null for a node that cannot be worked out. It never starts
   * heavy work: an erosion node whose result is not there yet shows what the terrain shows for it.
   */
  nodeSamples(layer: Layer, nodeId: string, cols: number, rows: number): Float32Array | null {
    const i = this.layers.indexOf(layer), n = layer.graph?.nodes.find(x => x.id === nodeId);
    if (i < 0 || !n || (n.op !== BELOW && !OPS[n.op])) return null;
    const ev = this.sync(), below = this.layers.slice(0, i);
    // the same graph the composite is made from, with this node as the layer's result: what is stored for one serves the other
    const g = this.stack(n.op === BELOW ? below : [...below, { ...layer, visible: true, opacity: 1, graph: { ...layer.graph!, out: nodeId } }]);
    const defer = ev.defer;
    ev.defer = job => ev.forget(job.key);
    try { return ev.samples(g, n.op === BELOW ? g.out : `g:${layer.id}:${nodeId}`, cols, rows); } finally { ev.defer = defer; }
  }

  /** Bilinear sample of the composite in texel coordinates. */
  sample(x: number, y: number): number {
    const { w, h, comp } = this;
    x = Math.min(w - 1.0001, Math.max(0, x));
    y = Math.min(h - 1.0001, Math.max(0, y));
    const ix = x | 0, iy = y | 0, u = x - ix, v = y - iy, i = iy * w + ix;
    const a = comp[i], b = comp[i + (ix < w - 1 ? 1 : 0)];
    const c = comp[i + (iy < h - 1 ? w : 0)], d = comp[i + (ix < w - 1 ? 1 : 0) + (iy < h - 1 ? w : 0)];
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }

  /** Slope in degrees at a texel. */
  slopeAt(x: number, y: number): number {
    const k = this.heightRange / this.cell;
    const gx = (this.sample(x + 1, y) - this.sample(x - 1, y)) * 0.5 * k;
    const gy = (this.sample(x, y + 1) - this.sample(x, y - 1)) * 0.5 * k;
    return (Math.atan(Math.hypot(gx, gy)) * 180) / Math.PI;
  }

  range(): [number, number] {
    let mn = Infinity, mx = -Infinity;
    const c = this.comp;
    for (let i = 0; i < c.length; i++) { const v = c[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
    return [mn, mx];
  }

  touch(l: Layer) { l.version++; }
}

/** Unreal Landscape sizes (quads per component × components + 1) and Unity's 2^n + 1. */
export const SIZE_PRESETS: { label: string; size: number; note: string }[] = [
  { label: '505', size: 505, note: 'Unreal' },
  { label: '1009', size: 1009, note: 'Unreal' },
  { label: '2017', size: 2017, note: 'Unreal' },
  { label: '4033', size: 4033, note: 'Unreal' },
  { label: '513', size: 513, note: 'Unity' },
  { label: '1025', size: 1025, note: 'Unity' },
  { label: '2049', size: 2049, note: 'Unity' },
  { label: '4097', size: 4097, note: 'Unity' },
  { label: '1024', size: 1024, note: 'Generic' },
  { label: '2048', size: 2048, note: 'Generic' },
];

/** Bilinear / area resample of a float grid. */
export function resample(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  if (sw === dw && sh === dh) return src.slice();
  const out = new Float32Array(dw * dh);
  if (dw < sw / 1.5 || dh < sh / 1.5) {
    // downsizing a lot: area average
    for (let y = 0; y < dh; y++) {
      const y0 = Math.floor((y * sh) / dh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const x0 = Math.floor((x * sw) / dw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
        let s = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += src[yy * sw + xx];
        out[y * dw + x] = s / ((y1 - y0) * (x1 - x0));
      }
    }
    return out;
  }
  // corner-aligned bilinear, so 2017 → 2049 keeps the edges exactly on the edges
  const kx = (sw - 1) / Math.max(1, dw - 1), ky = (sh - 1) / Math.max(1, dh - 1);
  for (let y = 0; y < dh; y++) {
    const fy = y * ky, iy = Math.min(sh - 2, Math.floor(fy)), v = fy - iy;
    for (let x = 0; x < dw; x++) {
      const fx = x * kx, ix = Math.min(sw - 2, Math.floor(fx)), u = fx - ix, i = iy * sw + ix;
      const a = src[i], b = src[i + 1], c = src[i + sw], d = src[i + sw + 1];
      out[y * dw + x] = a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    }
  }
  return out;
}
