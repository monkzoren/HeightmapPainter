// The evaluation core: a terrain is a graph of operators, evaluated on demand in tiles and
// cached by content.
//
// A node is an operator with settings and inputs. Asking for part of a node's result works out
// which tiles of which inputs it needs, evaluates only those, and keeps every tile it made. A
// tile is stored under a signature of everything it depends on (the operator, its settings and
// the signatures of the input tiles it read), so nothing is ever invalidated by hand: change a
// setting or paint on a raster and the tiles that depend on it get a new signature. Dependence
// is tracked per tile: an edit anywhere in a raster tile re-runs every tile that reads from it.
//
// No UI and no DOM here. The layer stack, shapes and biomes are meant to be built as graphs.

import type { Ctx } from './filters';

/** The field being evaluated: size in texels, metres per texel, metres for height 1. */
export interface Domain { w: number; h: number; cell: number; range: number }
/** A rectangle of texels in the domain. */
export interface Win { x0: number; y0: number; w: number; h: number }

export type Prog = (label: string, f: number) => void;

/** One kind of operator. */
export interface OpDef<P = any> {
  id: string;
  label: string;
  /** Names of the inputs, in order. */
  inputs: readonly string[];
  defaults: P;
  /**
   * How much of its inputs one output texel depends on: that many texels around it, or 'all'
   * when it depends on the whole field (erosion, normalise, generators).
   */
  reach(p: P, d: Domain): number | 'all';
  /**
   * `inputs` hold the same window of each input (the whole field for 'all'); `c` describes that
   * window (size, and its place in the field). Returns the result for the same window. An
   * unconnected input is zeros.
   */
  run(inputs: Float32Array[], c: Ctx, p: P, prog?: Prog): Float32Array;
  /**
   * False for operators as cheap as copying their result (the layer blend): they are computed
   * each time instead of stored, which costs less time and no memory. Default true.
   */
  cache?: boolean;
  /**
   * True for operators that take seconds on a whole field (erosion). With an evaluator that has
   * `defer` set, they are not run in place: the work is handed over (to a worker), and until
   * its result is given back with provide() the node shows its last result, or its first input
   * unchanged. Only for operators whose reach is 'all'.
   */
  heavy?: boolean;
}

/** Work an evaluator hands over instead of doing itself (see OpDef.heavy). */
export interface HeavyJob {
  /** Names the result: give it back with provide(key, node, data). */
  key: string;
  /** The graph node it is for. */
  node: string;
  op: string;
  params: any;
  /** The whole-field inputs. They may be the evaluator's own arrays: copy them before sending them anywhere. */
  inputs: Float32Array[];
  ctx: Ctx;
}

export interface GNode {
  id: string;
  /** An operator id, or 'raster' for stored heights (params.key names them). */
  op: string;
  params: any;
  /** The node feeding each input, or null if it is not connected. */
  in: (string | null)[];
}
export interface Graph { nodes: Record<string, GNode>; out: string }

export const RASTER = 'raster';

/** Stored heights (a sculpt layer, an imported heightmap) that know which tiles were edited. */
export class Raster {
  private ver: Uint32Array;
  private tw: number;
  constructor(public data: Float32Array, public w: number, public h: number, private tile = 256) {
    if (data.length !== w * h) throw new Error('Raster size does not match its data');
    this.tw = Math.ceil(w / tile);
    this.ver = new Uint32Array(this.tw * Math.ceil(h / tile)).fill(1);
  }
  /** Call after writing into the rectangle (inclusive), or with no rectangle after replacing everything. */
  touch(x0 = 0, y0 = 0, x1 = this.w - 1, y1 = this.h - 1) {
    const T = this.tile;
    for (let ty = Math.floor(Math.max(0, y0) / T); ty <= Math.floor(Math.min(this.h - 1, y1) / T); ty++)
      for (let tx = Math.floor(Math.max(0, x0) / T); tx <= Math.floor(Math.min(this.w - 1, x1) / T); tx++) this.ver[ty * this.tw + tx]++;
  }
  version(tx: number, ty: number) { return this.ver[ty * this.tw + tx]; }
  /**
   * Makes this raster count as a newer state of `old` (the same heights stored in a new array):
   * every tile gets a version `old` never had, so nothing cached for `old` is taken for this one.
   */
  after(old: Raster) {
    let m = 0;
    for (const v of old.ver) if (v > m) m = v;
    this.ver.fill(m + 1);
  }
}

/** Throws if the graph cannot be evaluated: a missing node, an unknown operator, a loop. */
export function checkGraph(g: Graph, ops: Record<string, OpDef>) {
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]) => {
    const n = g.nodes[id];
    if (!n) throw new Error(`The graph refers to a node that does not exist: ${id}`);
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`The graph has a loop: ${[...path, id].join(' → ')}`);
    if (n.op !== RASTER && !ops[n.op]) throw new Error(`Unknown operator "${n.op}" in node ${id}`);
    state.set(id, 1);
    for (const i of n.in) if (i) visit(i, [...path, id]);
    state.set(id, 2);
  };
  visit(g.out, []);
}

/** 53-bit string hash (cyrb53): enough that two different tiles never share a signature in practice. */
function hash(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** A cheap point operator is computed directly for windows up to this many texels, and in blocks this wide beyond. */
const DIRECT_SIDE = 512, DIRECT = DIRECT_SIDE * DIRECT_SIDE;

export interface EvalOptions {
  /** Tile size in texels. */
  tile?: number;
  /** Most bytes of results to keep; the least recently used go first. */
  budget?: number;
}

export class Evaluator {
  readonly tile: number;
  private budget: number;
  private cache = new Map<string, Float32Array>(); // insertion order = least recently used first
  private bytes = 0;
  /** Signatures worked out during the current request (rasters may change between requests). */
  private sigs = new Map<string, string>();
  private depth = 0;
  /** How often each node's operator ran, and cache hits and misses, since the last reset. */
  stats = { runs: {} as Record<string, number>, hits: 0, misses: 0 };

  constructor(readonly domain: Domain, private ops: Record<string, OpDef>, private rasters: Map<string, Raster>, o: EvalOptions = {}) {
    this.tile = o.tile ?? 256;
    this.budget = o.budget ?? 1024 * 1024 * 1024;
  }

  resetStats() { this.stats = { runs: {}, hits: 0, misses: 0 }; }
  get tilesX() { return Math.ceil(this.domain.w / this.tile); }
  get tilesY() { return Math.ceil(this.domain.h / this.tile); }
  get cachedBytes() { return this.bytes; }

  /** The texels a tile covers. */
  tileWin(tx: number, ty: number): Win {
    const T = this.tile, x0 = tx * T, y0 = ty * T;
    return { x0, y0, w: Math.min(T, this.domain.w - x0), h: Math.min(T, this.domain.h - y0) };
  }

  /** A window of a node's result (the graph's output and the whole field by default). The array is yours. */
  field(g: Graph, node = g.out, win: Win = { x0: 0, y0: 0, w: this.domain.w, h: this.domain.h }, prog?: Prog): Float32Array {
    if (!this.depth) checkGraph({ nodes: g.nodes, out: node }, this.ops);
    return this.request(() => {
      const out = this.read(g, node, win, prog);
      return this.shared ? out.slice() : out;
    });
  }

  /** Set by read(): true if what it returned is stored heights or a cached tile, not a fresh array. */
  private shared = false;

  /** Like field(), but may return an array that must not be written into. */
  private read(g: Graph, node: string, win: Win, prog?: Prog): Float32Array {
    const n = g.nodes[node], d = this.domain;
    if (n.op === RASTER) {
      const r = this.raster(n);
      this.shared = true;
      if (!r) return this.zeros(win.w * win.h);
      if (win.w === d.w) return r.data.subarray(win.y0 * d.w, (win.y0 + win.h) * d.w); // whole rows: no copy
      const out = new Float32Array(win.w * win.h);
      for (let y = 0; y < win.h; y++) { const o = (y + win.y0) * d.w + win.x0; out.set(r.data.subarray(o, o + win.w), y * win.w); }
      this.shared = false;
      return out;
    }
    if (this.ops[n.op].cache === false && this.reachOf(n) === 0 && win.w * win.h <= DIRECT) {
      // a cheap point operator: computed for exactly the window asked for, with no tiles in between
      const ins = n.in.map(i => (i ? this.read(g, i, win, prog) : this.zeros(win.w * win.h)));
      const out = this.run(n, ins, win, prog);
      this.shared = false;
      return out;
    }
    const T = this.ops[n.op].cache === false && this.reachOf(n) === 0 ? DIRECT_SIDE : this.tile;
    const tx0 = Math.floor(win.x0 / T), tx1 = Math.floor((win.x0 + win.w - 1) / T), ty0 = Math.floor(win.y0 / T), ty1 = Math.floor((win.y0 + win.h - 1) / T);
    const out = new Float32Array(win.w * win.h);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      // the part of this block that is inside the window
      const bx0 = Math.max(win.x0, tx * T), bx1 = Math.min(win.x0 + win.w, (tx + 1) * T, d.w);
      const by0 = Math.max(win.y0, ty * T), by1 = Math.min(win.y0 + win.h, (ty + 1) * T, d.h);
      let t: Float32Array, tw: Win;
      if (T === this.tile) { t = this.tileData(g, node, tx, ty, prog); tw = this.tileWin(tx, ty); }
      else { tw = { x0: bx0, y0: by0, w: bx1 - bx0, h: by1 - by0 }; t = this.read(g, node, tw, prog); } // a large window of a cheap operator, block by block
      for (let y = by0; y < by1; y++) out.set(t.subarray((y - tw.y0) * tw.w + bx0 - tw.x0, (y - tw.y0) * tw.w + bx1 - tw.x0), (y - win.y0) * win.w + bx0 - win.x0);
    }
    this.shared = false;
    return out;
  }

  private raster(n: GNode): Raster | undefined {
    const r = this.rasters.get(n.params.key), d = this.domain;
    if (r && (r.w !== d.w || r.h !== d.h)) throw new Error(`Raster "${n.params.key}" is ${r.w} × ${r.h}; the terrain is ${d.w} × ${d.h}`);
    return r;
  }

  /** One tile of a node's result. The array may belong to the cache or be the stored heights: do not write into it. */
  tileOf(g: Graph, node: string, tx: number, ty: number, prog?: Prog): Float32Array {
    if (!this.depth) checkGraph({ nodes: g.nodes, out: node }, this.ops);
    return this.request(() => this.tileData(g, node, tx, ty, prog));
  }

  /**
   * A small picture of a node's result: `cols` × `rows` values picked at evenly spaced texels.
   * Tiles that are already stored are only read, so this costs little for a node the terrain
   * is made from.
   */
  samples(g: Graph, node: string, cols: number, rows: number): Float32Array {
    if (!this.depth) checkGraph({ nodes: g.nodes, out: node }, this.ops);
    return this.request(() => {
      const d = this.domain, T = this.tile, out = new Float32Array(cols * rows), tiles = new Map<number, Float32Array>();
      for (let j = 0; j < rows; j++) {
        const y = Math.min(d.h - 1, Math.floor(((j + 0.5) * d.h) / rows)), ty = Math.floor(y / T);
        for (let i = 0; i < cols; i++) {
          const x = Math.min(d.w - 1, Math.floor(((i + 0.5) * d.w) / cols)), tx = Math.floor(x / T), k = ty * this.tilesX + tx;
          let t = tiles.get(k);
          if (!t) tiles.set(k, t = this.tileData(g, node, tx, ty));
          out[j * cols + i] = t[(y - ty * T) * Math.min(T, d.w - tx * T) + x - tx * T];
        }
      }
      return out;
    });
  }

  // ------------------------------------------------------------------ internals
  // ------------------------------------------------------------------ work handed over
  /** Set to hand heavy operators over instead of running them in place. Called once per result until it is provided or forgotten. */
  defer: ((job: HeavyJob) => void) | null = null;
  /** Results asked for during the last request that are not there yet. */
  wanted = new Set<string>();
  private sent = new Set<string>();
  /** The last result of each heavy node, shown while a newer one is being worked out. */
  private last = new Map<string, Float32Array>();
  /** Counts placeholders used; a result computed from one is not stored. */
  private taints = 0;

  /** Gives back the result of a job. */
  provide(key: string, node: string, data: Float32Array) {
    this.sent.delete(key);
    if (data.length !== this.domain.w * this.domain.h) return;
    this.last.set(node, data);
    if (!this.cache.has(key)) { this.put(key, data); this.stats.misses--; }
  }
  /** A job was dropped: its result may be asked for again. */
  forget(key: string) { this.sent.delete(key); }

  private request<T>(fn: () => T): T {
    if (!this.depth) { this.sigs.clear(); this.wanted.clear(); }
    this.depth++;
    try { return fn(); } finally { this.depth--; }
  }

  private reachOf(n: GNode): number | 'all' {
    if (n.op === RASTER) return 0;
    const r = this.ops[n.op].reach(n.params, this.domain);
    return r === 'all' ? r : Math.max(0, Math.ceil(r));
  }

  /** The input window an operator with this reach reads to produce a tile. */
  private grown(tx: number, ty: number, reach: number): Win {
    const w = this.tileWin(tx, ty), d = this.domain;
    const x0 = Math.max(0, w.x0 - reach), y0 = Math.max(0, w.y0 - reach);
    return { x0, y0, w: Math.min(d.w, w.x0 + w.w + reach) - x0, h: Math.min(d.h, w.y0 + w.h + reach) - y0 };
  }

  /** Signature of everything one tile of a node depends on. */
  private sig(g: Graph, id: string, tx: number, ty: number): string {
    const key = `${id}/${tx}/${ty}`;
    let s = this.sigs.get(key);
    if (s) return s;
    const n = g.nodes[id], d = this.domain;
    if (n.op === RASTER) {
      const r = this.rasters.get(n.params.key);
      // a raster's identity is its key, so a tile is "the same" until that raster is touched there
      s = hash(`R|${n.params.key}|${d.w}x${d.h}|${tx},${ty}|${r ? r.version(tx, ty) : 0}`);
    } else {
      const reach = this.reachOf(n);
      let dep = '';
      if (reach === 'all') dep = n.in.map(i => (i ? this.wholeSig(g, i) : '-')).join(',');
      else {
        const w = this.grown(tx, ty, reach), T = this.tile;
        for (const i of n.in) {
          if (!i) { dep += '-;'; continue; }
          for (let y = Math.floor(w.y0 / T); y <= Math.floor((w.y0 + w.h - 1) / T); y++)
            for (let x = Math.floor(w.x0 / T); x <= Math.floor((w.x0 + w.w - 1) / T); x++) dep += this.sig(g, i, x, y) + ',';
          dep += ';';
        }
      }
      // 'all' results are one field shared by every tile, so the tile is not part of the signature
      s = hash(`${n.op}|${JSON.stringify(n.params)}|${d.w}x${d.h}|${d.cell}|${d.range}|${reach === 'all' ? '*' : `${tx},${ty}`}|${dep}`);
    }
    this.sigs.set(key, s);
    return s;
  }

  /** Signature of a node's whole field. */
  private wholeSig(g: Graph, id: string): string {
    const key = `${id}/*`;
    let s = this.sigs.get(key);
    if (s) return s;
    const n = g.nodes[id];
    if (n.op !== RASTER && this.reachOf(n) === 'all') s = this.sig(g, id, 0, 0);
    else {
      let all = '';
      for (let ty = 0; ty < this.tilesY; ty++) for (let tx = 0; tx < this.tilesX; tx++) all += this.sig(g, id, tx, ty) + ',';
      s = hash(all);
    }
    this.sigs.set(key, s);
    return s;
  }

  private get(key: string): Float32Array | undefined {
    const v = this.cache.get(key);
    if (v) { this.cache.delete(key); this.cache.set(key, v); this.stats.hits++; }
    return v;
  }
  private put(key: string, v: Float32Array) {
    this.stats.misses++;
    this.cache.set(key, v);
    this.bytes += v.byteLength;
    for (const [k, old] of this.cache) {
      if (this.bytes <= this.budget || k === key) break;
      this.cache.delete(k);
      this.bytes -= old.byteLength;
    }
  }

  private tileData(g: Graph, id: string, tx: number, ty: number, prog?: Prog): Float32Array {
    const n = g.nodes[id], d = this.domain, tw = this.tileWin(tx, ty);
    const crop = (src: Float32Array, from: Win) => {
      if (from.x0 === tw.x0 && from.y0 === tw.y0 && from.w === tw.w && from.h === tw.h) return src;
      const out = new Float32Array(tw.w * tw.h);
      for (let y = 0; y < tw.h; y++) { const o = (y + tw.y0 - from.y0) * from.w + tw.x0 - from.x0; out.set(src.subarray(o, o + tw.w), y * tw.w); }
      return out;
    };
    const reach = this.reachOf(n);
    if (reach === 'all') {
      // one result for the whole field; tiles are cut from it and not stored a second time
      const whole: Win = { x0: 0, y0: 0, w: d.w, h: d.h };
      const key = 'F' + this.sig(g, id, 0, 0);
      const heavy = !!this.ops[n.op].heavy;
      let f = this.get(key);
      if (!f) {
        const before = this.taints;
        const ins = n.in.map(i => (i ? this.read(g, i, whole, prog) : this.zeros(d.w * d.h)));
        const settled = this.taints === before; // false if an input is itself still a placeholder
        if (heavy && this.defer) {
          this.taints++;
          this.wanted.add(key);
          if (settled && !this.sent.has(key)) {
            this.sent.add(key);
            this.defer({ key, node: id, op: n.op, params: n.params, inputs: ins, ctx: { w: d.w, h: d.h, cell: d.cell, range: d.range, ox: 0, oy: 0, fw: d.w, fh: d.h } });
          }
          // meanwhile: what this node last made, or its input as it is
          const old = this.last.get(id);
          return crop(old && old.length === d.w * d.h ? old : ins[0] ?? this.zeros(d.w * d.h), whole);
        }
        f = this.run(n, ins, whole, prog);
        if (settled) this.put(key, f);
      }
      if (heavy) this.last.set(id, f);
      return crop(f, whole);
    }
    if (n.op === RASTER) return this.read(g, id, tw, prog);
    const keep = this.ops[n.op].cache !== false;
    const key = keep ? 'T' + this.sig(g, id, tx, ty) : '';
    let t = keep ? this.get(key) : undefined;
    if (t) return t;
    const before = this.taints;
    if (reach === 0) {
      // reads nothing around the tile: the input tiles are used as they are, without copying
      const ins = n.in.map(i => (i ? this.tileData(g, i, tx, ty, prog) : this.zeros(tw.w * tw.h)));
      t = this.run(n, ins, tw, prog);
    } else {
      const win = this.grown(tx, ty, reach);
      const ins = n.in.map(i => (i ? this.read(g, i, win, prog) : this.zeros(win.w * win.h)));
      t = crop(this.run(n, ins, win, prog), win);
    }
    // made from a placeholder upstream: right for now, wrong once the real result arrives
    if (keep && this.taints === before) this.put(key, t);
    return t;
  }

  private zero = new Float32Array(0);
  /** A read-only run of zeros (an unconnected input). */
  private zeros(n: number): Float32Array {
    if (this.zero.length < n) this.zero = new Float32Array(n);
    return this.zero.length === n ? this.zero : this.zero.subarray(0, n);
  }

  private run(n: GNode, ins: Float32Array[], win: Win, prog?: Prog): Float32Array {
    const d = this.domain;
    this.stats.runs[n.id] = (this.stats.runs[n.id] ?? 0) + 1;
    const out = this.ops[n.op].run(ins, { w: win.w, h: win.h, cell: d.cell, range: d.range, ox: win.x0, oy: win.y0, fw: d.w, fh: d.h }, n.params, prog);
    if (out.length !== win.w * win.h) throw new Error(`Operator "${n.op}" returned ${out.length} values for a ${win.w} × ${win.h} window`);
    return out;
  }
}
