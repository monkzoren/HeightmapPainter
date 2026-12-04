// The world's engine: owns the document and the sculpted tiles, bakes tiles on request, applies
// brush strokes, saves and exports. It has no DOM and no GPU: in the app it runs in a worker
// (workers/world.worker.ts), in tests it runs in place.

import { boxBlur } from '../core/filters';
import { smoothstep } from '../core/noise';
import { gzip, gunzip } from '../io/formats';
import { T, cellOf, drawWin, winBox, grow, unionBox, crop, type Win, type Box } from './grid';
import { Pyramid, Missing, type Before } from './pyramid';
import { genWindow } from './generator';
import { Erosion } from './erosion';
import { worldLevels, type WorldDoc, type WLayer } from './doc';

export type BrushTool = 'raise' | 'lower' | 'smooth' | 'flatten';
export interface Stamp {
  layer: string; tool: BrushTool;
  /** Centre and radius, metres. */
  x: number; y: number; r: number;
  strength: number; hardness: number;
  /** The level to write at: far-away strokes use a coarse one. */
  level: number;
  /** Flatten: the height to level to, 0..1. */
  target?: number;
}

export interface ExportJob {
  /** Level to export at (0 = full resolution). */
  level: number;
  /** First sample, in samples of that level. */
  x0: number; y0: number;
  /** Samples along a tile's side; neighbours share their border row. */
  size: number;
  nx: number; ny: number;
}

export type ToHost =
  | { t: 'open'; doc: WorldDoc; index: Record<string, string[]> }
  | { t: 'doc'; doc: WorldDoc }
  | { t: 'want'; tiles: number[] }
  | { t: 'stamp'; stamp: Stamp }
  | { t: 'strokeEnd' }
  | { t: 'undo' } | { t: 'redo' }
  | { t: 'import'; layer: string; level: number; win: Win; data: Float32Array }
  | { t: 'flush' }
  | { t: 'export'; job: ExportJob }
  | { t: 'cancelExport' };

export type FromHost =
  | { t: 'tile'; L: number; tx: number; ty: number; epoch: number; data: Float32Array; min: number; max: number }
  /** Heights changed inside `box` (metres; null = everywhere). `reach`: samples of each level the change spreads by. */
  | { t: 'invalid'; box: Box | null; epoch: number; reach: number }
  | { t: 'status'; text: string | null }
  | { t: 'strokes'; undo: number; redo: number }
  | { t: 'saved' }
  | { t: 'exportTile'; ix: number; iy: number; size: number; data: Float32Array; done: number; total: number }
  | { t: 'exportDone'; cancelled: boolean }
  | { t: 'error'; message: string };

export interface HostIO {
  read(name: string): Promise<ArrayBuffer | null>;
  write(name: string, bytes: Uint8Array): Promise<void>;
  post(m: FromHost, transfer?: Transferable[]): void;
  /** Lets waiting messages in. */
  tick(): Promise<void>;
}

export const INDEX_FILE = 'w-index.json';
export const tileFile = (layer: string, key: string) => `w-${layer}-${key.replace(/\//g, '_')}.f32.gz`;
/** Most bytes of sculpted tiles to keep in memory per layer. */
const TILE_BUDGET = 384 * 1024 * 1024;

interface StrokeRec { layer: string; before: Before; box: Box }

export class WorldHost {
  doc!: WorldDoc;
  private pyr = new Map<string, Pyramid>();
  private ero = new Map<string, { sig: string; e: Erosion }>();
  private queue: number[] = [];
  private pumping = false;
  epoch = 1;
  private stroke: StrokeRec | null = null;
  private undoStack: StrokeRec[] = [];
  private redoStack: StrokeRec[] = [];
  private cancelExport = false;
  /** Settles when the running export ends. */
  exporting: Promise<void> = Promise.resolve();
  private eroTimer: ReturnType<typeof setTimeout> | null = null;
  /** Milliseconds to wait after a change under an erosion layer before eroding the world again. */
  erosionDelay = 700;
  private chain: Promise<void> = Promise.resolve();

  constructor(private io: HostIO) {}

  get top() { return worldLevels(this.doc) + 1; }

  // ------------------------------------------------------------------ messages
  /** Messages are handled one at a time, in order. */
  handle(m: ToHost): Promise<void> {
    const run = this.chain.then(() => this.dispatch(m));
    this.chain = run.catch(e => this.io.post({ t: 'error', message: String(e?.message ?? e) }));
    return this.chain;
  }

  private async dispatch(m: ToHost) {
    switch (m.t) {
      case 'open':
        this.pyr.clear(); this.ero.clear(); this.undoStack = []; this.redoStack = []; this.queue = [];
        this.doc = m.doc;
        for (const [id, keys] of Object.entries(m.index)) this.pyr.set(id, new Pyramid(this.top, keys));
        this.changed(null);
        break;
      case 'doc': this.doc = m.doc; this.changed(null); break;
      case 'want': this.queue = m.tiles; void this.pump(); break;
      case 'stamp': await this.withTiles(() => this.applyStamp(m.stamp)); break;
      case 'strokeEnd': this.endStroke(); break;
      case 'undo': await this.undoRedo(this.undoStack, this.redoStack); break;
      case 'redo': await this.undoRedo(this.redoStack, this.undoStack); break;
      case 'import': await this.withTiles(() => this.importHeights(m.layer, m.level, m.win, m.data)); break;
      case 'flush': await this.flush(); break;
      case 'export': await this.runExport(m.job); break;
      case 'cancelExport': this.cancelExport = true; break;
    }
  }

  // ------------------------------------------------------------------ evaluation
  private pyramid(id: string): Pyramid {
    let p = this.pyr.get(id);
    if (!p) this.pyr.set(id, p = new Pyramid(this.top));
    return p;
  }

  private erosion(i: number): Erosion {
    const l = this.doc.layers[i] as Extract<WLayer, { kind: 'erosion' }>;
    // everything the result depends on, apart from sculpted heights (those are reported by touch)
    const sig = JSON.stringify([this.doc.cell, this.doc.w, this.doc.h, this.doc.range, l.ero, this.doc.layers.slice(0, i).map(b => ({ ...b, name: '' }))]);
    let s = this.ero.get(l.id);
    if (!s || s.sig !== sig) {
      const d = this.doc;
      s = { sig, e: new Erosion((L, win) => this.evalWindow(L, win, i), l.ero, { w: d.w, h: d.h, cell: d.cell, range: d.range, top: this.top }) };
      this.ero.set(l.id, s);
    }
    return s.e;
  }

  /** The height of the first `upTo` layers over a window of a level, 0..1. */
  evalWindow(L: number, win: Win, upTo = this.doc.layers.length): Float32Array {
    const d = this.doc, n = win.w * win.h, acc = new Float32Array(n), cell = cellOf(d.cell, L);
    for (let i = 0; i < upTo; i++) {
      const l = d.layers[i];
      if (!l.visible || l.opacity <= 0) continue;
      const o = l.opacity;
      if (l.kind === 'erosion') {
        const e = this.erosion(i);
        if (!e.ready) { this.io.post({ t: 'status', text: 'Eroding the whole world…' }); e.runCoarse(); this.io.post({ t: 'status', text: null }); }
        const v = e.delta(L, win);
        for (let k = 0; k < n; k++) acc[k] += v[k] * o;
        continue;
      }
      const v = l.kind === 'generator' ? genWindow(l.gen, win, cell) : this.pyramid(l.id).read(L, win);
      if (l.blend === 'add') for (let k = 0; k < n; k++) acc[k] += v[k] * o;
      else if (l.blend === 'normal') for (let k = 0; k < n; k++) acc[k] += (v[k] - acc[k]) * o;
      else if (l.blend === 'max') for (let k = 0; k < n; k++) { if (v[k] > acc[k]) acc[k] += (v[k] - acc[k]) * o; }
      else for (let k = 0; k < n; k++) { if (v[k] < acc[k]) acc[k] += (v[k] - acc[k]) * o; }
    }
    return acc;
  }

  /** Runs `fn`, loading sculpted tiles from disk whenever it turns out to need them. */
  async withTiles<R>(fn: () => R): Promise<R> {
    for (let tries = 0; ; tries++) {
      try { return fn(); } catch (e) {
        if (!(e instanceof Missing) || tries > 200) throw e;
        const id = [...this.pyr].find(([, p]) => p === e.pyramid)?.[0] ?? '';
        await Promise.all(e.keys.map(async key => {
          const buf = await this.io.read(tileFile(id, key)).catch(() => null);
          let data: Float32Array | null = null;
          if (buf && buf.byteLength) { try { data = new Float32Array(await gunzip(buf)); } catch { data = null; } }
          e.pyramid.provide(key, data);
        }));
      }
    }
  }

  bakeTile(L: number, tx: number, ty: number) {
    const data = this.evalWindow(L, drawWin(tx, ty));
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < data.length; i++) { const v = data[i]; if (v < min) min = v; if (v > max) max = v; }
    return { data, min, max };
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const [L, tx, ty] = this.queue.splice(0, 3), epoch = this.epoch;
        try {
          const b = await this.withTiles(() => this.bakeTile(L, tx, ty));
          this.io.post({ t: 'tile', L, tx, ty, epoch, ...b }, [b.data.buffer]);
        } catch (e: any) { this.io.post({ t: 'error', message: String(e?.message ?? e) }); }
        await this.io.tick();
      }
    } finally { this.pumping = false; }
  }

  /** Heights changed: tells the view, and the erosion layers above the change. */
  private changed(box: Box | null, fromLayer = -1) {
    this.epoch++;
    if (box) this.doc.layers.forEach((l, i) => {
      if (l.kind !== 'erosion' || i <= fromLayer || !l.visible) return;
      this.erosion(i).touch();
      this.scheduleErosion();
    });
    this.io.post({ t: 'invalid', box, epoch: this.epoch, reach: 3 });
  }

  private scheduleErosion() {
    if (this.eroTimer) clearTimeout(this.eroTimer);
    if (this.erosionDelay < 0) return;
    this.eroTimer = setTimeout(() => { this.eroTimer = null; void this.handleInternal(() => this.refreshErosion()); }, this.erosionDelay);
  }
  private handleInternal(fn: () => void | Promise<void>) { this.chain = this.chain.then(fn).catch(e => this.io.post({ t: 'error', message: String(e?.message ?? e) })); return this.chain; }

  /** Erodes the world again where the ground under an erosion layer changed. */
  async refreshErosion() {
    if (this.stroke) { this.scheduleErosion(); return; }
    let any = false;
    for (let i = 0; i < this.doc.layers.length; i++) {
      const l = this.doc.layers[i];
      if (l.kind !== 'erosion' || !l.visible) continue;
      const e = this.erosion(i);
      if (!e.stale) continue;
      this.io.post({ t: 'status', text: 'Eroding the whole world…' });
      await this.io.tick();
      await this.withTiles(() => e.runCoarse());
      any = true;
    }
    if (any) { this.io.post({ t: 'status', text: null }); this.epoch++; this.io.post({ t: 'invalid', box: null, epoch: this.epoch, reach: 0 }); }
  }

  // ------------------------------------------------------------------ strokes
  private applyStamp(s: Stamp) {
    const d = this.doc, li = d.layers.findIndex(l => l.id === s.layer), layer = d.layers[li];
    if (!layer || layer.kind !== 'sculpt') return;
    const L = Math.max(0, Math.min(this.top, s.level | 0)), cell = cellOf(d.cell, L), rc = s.r / cell;
    const cx = s.x / cell, cy = s.y / cell, x0 = Math.floor(cx - rc), y0 = Math.floor(cy - rc);
    const win: Win = { x0, y0, w: Math.ceil(cx + rc) - x0 + 1, h: Math.ceil(cy + rc) - y0 + 1 }, n = win.w * win.h;
    const fall = new Float32Array(n), hard = Math.min(0.98, Math.max(0, s.hardness));
    for (let y = 0; y < win.h; y++) for (let x = 0; x < win.w; x++) {
      const dist = Math.hypot(win.x0 + x - cx, win.y0 + y - cy) / rc;
      fall[y * win.w + x] = dist >= 1 ? 0 : 1 - smoothstep(hard, 1, dist);
    }
    const delta = new Float32Array(n), op = Math.max(0.05, layer.opacity), pyr = this.pyramid(layer.id);
    if (!this.stroke) this.stroke = { layer: layer.id, before: new Map(), box: winBox(win, cell) };
    const rec = this.stroke;
    if (s.tool === 'raise' || s.tool === 'lower') {
      // the height a stamp adds grows with the brush, so a brush a kilometre wide moves a mountain
      const k = (s.tool === 'raise' ? 1 : -1) * s.strength * 0.06 * (s.r / d.range) / op;
      for (let i = 0; i < n; i++) delta[i] = fall[i] * k;
    } else {
      const pad = s.tool === 'smooth' ? Math.max(2, Math.round(rc / 3)) : 0, pw = grow(win, pad);
      const cur = this.evalWindow(L, pw, li + 1);
      const goal = s.tool === 'smooth' ? crop(boxBlur(cur, pw.w, pw.h, Math.max(1, rc / 4), 2), pw, win) : null, here = pad ? crop(cur, pw, win) : cur;
      const keep = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const f = fall[i] * Math.min(1, s.strength);
        delta[i] = ((goal ? goal[i] : s.target ?? 0) - here[i]) * f / op;
        keep[i] = 1 - f;
      }
      // the detail sculpted below this level would otherwise survive the levelling
      if (L > 0) pyr.fadeFiner(L, win, keep, rec.before);
    }
    pyr.add(L, win, delta, rec.before);
    const box = winBox(grow(win, 2), cell);
    rec.box = unionBox(rec.box, box);
    this.changed(box, li);
  }

  private endStroke() {
    const s = this.stroke;
    this.stroke = null;
    if (!s || !s.before.size) return;
    this.undoStack.push(s);
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this.io.post({ t: 'strokes', undo: this.undoStack.length, redo: this.redoStack.length });
  }

  private async undoRedo(from: StrokeRec[], to: StrokeRec[]) {
    const s = from.pop();
    if (!s) return;
    await this.withTiles(() => this.pyramid(s.layer).swap(s.before));
    to.push(s);
    this.io.post({ t: 'strokes', undo: this.undoStack.length, redo: this.redoStack.length });
    // a stroke reaches further at the coarse levels than its own outline
    this.changed(s.box, this.doc.layers.findIndex(l => l.id === s.layer));
  }

  /** Adds heights (0..1, a window of a level) to a sculpt layer: an imported heightmap. */
  private importHeights(layer: string, L: number, win: Win, data: Float32Array) {
    const li = this.doc.layers.findIndex(l => l.id === layer);
    if (li < 0 || this.doc.layers[li].kind !== 'sculpt') return;
    const rec: StrokeRec = { layer, before: new Map(), box: winBox(win, cellOf(this.doc.cell, L)) };
    this.pyramid(layer).add(L, win, data, rec.before);
    this.undoStack.push(rec);
    this.redoStack = [];
    this.io.post({ t: 'strokes', undo: this.undoStack.length, redo: this.redoStack.length });
    this.changed(rec.box, li);
  }

  // ------------------------------------------------------------------ saving
  /** Writes the sculpted tiles that changed, then the list of tiles. */
  async flush() {
    const index: Record<string, string[]> = {};
    for (const l of this.doc.layers) {
      if (l.kind !== 'sculpt') continue;
      const p = this.pyramid(l.id);
      for (const key of [...p.dirty]) {
        const d = p.peek(key);
        p.dirty.delete(key);
        if (d) await this.io.write(tileFile(l.id, key), await gzip(d));
      }
      index[l.id] = p.keys();
      p.evict(TILE_BUDGET);
    }
    await this.io.write(INDEX_FILE, new TextEncoder().encode(JSON.stringify(index)));
    this.io.post({ t: 'saved' });
  }

  // ------------------------------------------------------------------ export
  /** Bakes a window of a level piece by piece, letting other messages in between pieces. */
  async bakeWindow(L: number, win: Win, cancelled: () => boolean = () => false): Promise<Float32Array | null> {
    const out = new Float32Array(win.w * win.h), S = 4 * T;
    for (let y = win.y0; y < win.y0 + win.h; y += S) for (let x = win.x0; x < win.x0 + win.w; x += S) {
      if (cancelled()) return null;
      const part: Win = { x0: x, y0: y, w: Math.min(S, win.x0 + win.w - x), h: Math.min(S, win.y0 + win.h - y) };
      const v = await this.withTiles(() => this.evalWindow(L, part));
      for (let r = 0; r < part.h; r++) out.set(v.subarray(r * part.w, (r + 1) * part.w), (part.y0 - win.y0 + r) * win.w + part.x0 - win.x0);
      await this.io.tick();
    }
    return out;
  }

  private async runExport(job: ExportJob) {
    this.cancelExport = false;
    const total = job.nx * job.ny;
    // the export runs outside the message queue, so a cancel (or a stroke) can get in
    this.exporting = (async () => {
      let done = 0;
      try {
        for (let iy = 0; iy < job.ny; iy++) for (let ix = 0; ix < job.nx; ix++) {
          const win: Win = { x0: job.x0 + ix * (job.size - 1), y0: job.y0 + iy * (job.size - 1), w: job.size, h: job.size };
          const data = await this.bakeWindow(job.level, win, () => this.cancelExport);
          if (!data) { this.io.post({ t: 'exportDone', cancelled: true }); return; }
          this.io.post({ t: 'exportTile', ix, iy, size: job.size, data, done: ++done, total }, [data.buffer]);
        }
        this.io.post({ t: 'exportDone', cancelled: false });
      } catch (e: any) {
        this.io.post({ t: 'error', message: String(e?.message ?? e) });
        this.io.post({ t: 'exportDone', cancelled: true });
      }
    })();
  }

  /** For tests: the sculpted tiles of a layer. */
  pyramidOf(id: string) { return this.pyramid(id); }
  erosionOf(i: number) { return this.erosion(i); }
}
