// Drawing a world of any size: a quadtree of tiles chosen by distance, each drawn at the level
// of detail its distance calls for.
//
// Every frame the tree is walked from the root. A tile nearer than a few times its own size is
// replaced by its four children, as long as they are baked; so detail follows the camera and a
// 100 km world costs about as many triangles as a 1 km one. Each tile carries two heights per
// vertex: its own, and what its parent shows at the same place. Towards the far end of its
// range a tile blends into the parent's shape, so where a fine tile meets a coarse one the two
// have the same edge and there is neither a crack nor a pop.
//
// Positions are worked out relative to the camera in double precision before they reach the
// GPU, so metres stay exact 100 km from the origin.

import { perspective, lookAt, mul, invert, transform, type M4 } from '../render/math';
import { selectLod, morphRange } from './lod';
import { T, DRAW, tileKey, drawWin, upsample, cellOf, rootLevel, type Box } from './grid';

export interface ViewTile {
  L: number; tx: number; ty: number; key: string;
  /** DRAW × DRAW heights, 0..1. */
  data: Float32Array;
  min: number; max: number;
  epoch: number;
  /** Its heights changed since it was baked: still drawn, and asked for again. */
  stale: boolean;
  slot: number;
  used: number;
  /** Needs sending to the GPU (new heights, or its parent's changed). */
  upload: boolean;
}

export interface Camera {
  /** The point looked at, metres. */
  x: number; y: number;
  dist: number; yaw: number; pitch: number;
}

const VS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
layout(location = 0) in vec2 aGrid;
uniform sampler2DArray uAtlas;
uniform mat4 uVP;
uniform vec3 uOrigin;
uniform float uCell, uSlot, uRange, uHcam2, uSkirt;
uniform vec2 uMorph;
out vec3 vPos;
out vec3 vN;
out float vH;
out float vMorph;
const float TS = ${T}.0;
float hAt(ivec2 p, float m) { vec2 t = texelFetch(uAtlas, ivec3(p, int(uSlot)), 0).rg; return mix(t.r, t.g, m); }
void main() {
  vec2 g = clamp(aGrid - 1.0, 0.0, TS);
  bool skirt = any(notEqual(g, aGrid - 1.0));
  vec2 xz = uOrigin.xz + g * uCell;
  float m = clamp((sqrt(dot(xz, xz) + uHcam2) - uMorph.x) * uMorph.y, 0.0, 1.0);
  ivec2 p = ivec2(g) + 1;
  float h = hAt(p, m);
  float hx = hAt(p + ivec2(1, 0), m) - hAt(p - ivec2(1, 0), m);
  float hz = hAt(p + ivec2(0, 1), m) - hAt(p - ivec2(0, 1), m);
  vN = vec3(-hx * uRange, 2.0 * uCell, -hz * uRange);
  vH = h;
  vMorph = m;
  vPos = vec3(xz.x, h * uRange + uOrigin.y - (skirt ? uSkirt : 0.0), xz.y);
  gl_Position = uVP * vec4(vPos, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vPos;
in vec3 vN;
in float vH;
in float vMorph;
uniform vec3 uSun;
uniform vec4 uBrush;
uniform vec4 uWorld;
uniform float uFog;
uniform vec3 uLod;
uniform float uTint;
out vec4 o;
void main() {
  if (vPos.x < uWorld.x || vPos.z < uWorld.y || vPos.x > uWorld.z || vPos.z > uWorld.w) discard;
  vec3 n = normalize(vN);
  float slope = 1.0 - n.y, h = clamp(vH, 0.0, 1.0);
  vec3 c = mix(vec3(0.74, 0.65, 0.47), vec3(0.67, 0.50, 0.36), smoothstep(0.04, 0.4, h));
  c = mix(c, vec3(0.84, 0.80, 0.74), smoothstep(0.5, 0.95, h));
  c = mix(c, vec3(0.40, 0.35, 0.32), smoothstep(0.16, 0.5, slope));
  if (uTint > 0.0) c = mix(c, mix(uLod, vec3(1.0), vMorph * 0.6), 0.55);
  float diff = max(dot(n, uSun), 0.0);
  vec3 lit = c * (vec3(0.30, 0.34, 0.42) * (0.6 + 0.4 * n.y) + vec3(1.0, 0.95, 0.86) * diff * 0.95);
  float d = length(vPos);
  float fog = 1.0 - exp(-pow(d * uFog, 1.6));
  lit = mix(lit, vec3(0.66, 0.74, 0.84), fog);
  if (uBrush.w > 0.0) {
    float bd = abs(length(vPos.xz - uBrush.xy) - uBrush.z), px = fwidth(length(vPos.xz - uBrush.xy)) * 1.5;
    lit = mix(lit, vec3(1.0, 0.45, 0.15), (1.0 - smoothstep(px * 0.6, px * 1.4, bd)) * 0.9);
    lit += vec3(0.10, 0.05, 0.0) * step(length(vPos.xz - uBrush.xy), uBrush.z);
  }
  o = vec4(pow(lit, vec3(1.0 / 1.1)), 1.0);
}`;

const LOD_COLORS = [[0.9, 0.2, 0.2], [0.95, 0.6, 0.1], [0.9, 0.9, 0.2], [0.3, 0.8, 0.3], [0.2, 0.8, 0.8], [0.25, 0.45, 0.95], [0.6, 0.3, 0.9], [0.9, 0.3, 0.7]];

export class WorldRenderer {
  canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private vao: WebGLVertexArrayObject;
  private count = 0;
  private atlas: WebGLTexture;
  private slots: (ViewTile | null)[] = [];
  private buf = new Float32Array(DRAW * DRAW * 2);
  tiles = new Map<string, ViewTile>();
  geo = { cell: 1, w: 0, h: 0, range: 1, root: 0 };
  cam: Camera = { x: 0, y: 0, dist: 2000, yaw: 0.6, pitch: 0.6 };
  /** How many tile-sizes away a tile is split into its children: higher is sharper and slower. */
  detail = 3;
  exaggeration = 1;
  lodTint = false;
  sun = { azimuth: 2.2, height: 0.55 };
  brush: { x: number; y: number; r: number } | null = null;
  /** Tiles to bake, most wanted first, as L, tx, ty triples. Called when the list changes. */
  onWant: (tiles: number[]) => void = () => {};
  onDraw: () => void = () => {};
  stats = { drawn: 0, cached: 0, wanted: 0, finest: 0, triangles: 0 };
  private frame = 0;
  private lastWant = '';
  private raf = 0;
  private vp: M4 | null = null;
  private eye = [0, 0, 0];
  private maxTiles = 1600;

  constructor(host: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'world-canvas';
    host.appendChild(this.canvas);
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: true });
    if (!gl) throw new Error('WebGL 2 is not available');
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
      return s;
    };
    const p = this.prog = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link');
    for (const n of ['uAtlas', 'uVP', 'uOrigin', 'uCell', 'uSlot', 'uRange', 'uHcam2', 'uSkirt', 'uMorph', 'uSun', 'uBrush', 'uWorld', 'uFog', 'uLod', 'uTint']) this.u[n] = gl.getUniformLocation(p, n);

    // one grid for every tile: T × T quads and a ring of skirt quads around them
    const N = T + 3, verts = new Float32Array(N * N * 2), idx = new Uint16Array((N - 1) * (N - 1) * 6);
    for (let y = 0, k = 0; y < N; y++) for (let x = 0; x < N; x++) { verts[k++] = x; verts[k++] = y; }
    for (let y = 0, k = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) {
      const a = y * N + x, b = a + 1, c = a + N, d = c + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
    this.count = idx.length;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    const n = Math.min(448, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number);
    this.atlas = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RG32F, DRAW, DRAW, n);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.slots = new Array(n).fill(null);
    new ResizeObserver(() => this.requestDraw()).observe(host);
  }

  setWorld(g: { cell: number; w: number; h: number; range: number }) {
    this.geo = { ...g, root: rootLevel(g.w, g.h) };
    this.tiles.clear();
    this.slots.fill(null);
    this.lastWant = '';
    this.requestDraw();
  }

  get metres() { return { w: this.geo.w * this.geo.cell, h: this.geo.h * this.geo.cell }; }
  private get vscale() { return this.geo.range * this.exaggeration; }

  // ------------------------------------------------------------------ tiles
  setTile(m: { L: number; tx: number; ty: number; epoch: number; data: Float32Array; min: number; max: number }) {
    const key = tileKey(m.L, m.tx, m.ty), old = this.tiles.get(key);
    if (old && old.epoch > m.epoch) return;
    const t: ViewTile = { L: m.L, tx: m.tx, ty: m.ty, key, data: m.data, min: m.min, max: m.max, epoch: m.epoch, stale: false, slot: old?.slot ?? -1, used: old?.used ?? this.frame, upload: true };
    if (t.slot >= 0) this.slots[t.slot] = t;
    this.tiles.set(key, t);
    // its children blend towards it
    if (m.L > 0) for (let i = 0; i < 4; i++) { const c = this.tiles.get(tileKey(m.L - 1, m.tx * 2 + (i & 1), m.ty * 2 + (i >> 1))); if (c) c.upload = true; }
    this.requestDraw();
  }

  /** Heights changed inside `box` (metres; null: everywhere) at `epoch`. */
  invalidate(box: Box | null, epoch: number, reach: number) {
    for (const t of this.tiles.values()) {
      if (t.epoch >= epoch) continue;
      if (box) {
        const c = cellOf(this.geo.cell, t.L), x0 = (t.tx * T - 1 - reach) * c, y0 = (t.ty * T - 1 - reach) * c, s = (T + 2 + 2 * reach) * c;
        if (box.x1 < x0 || box.y1 < y0 || box.x0 > x0 + s || box.y0 > y0 + s) continue;
      }
      // one that is not on screen is simply forgotten, so nothing reads old heights from it later
      if (t.used < this.frame) { if (t.slot >= 0) this.slots[t.slot] = null; this.tiles.delete(t.key); } else t.stale = true;
    }
    this.lastWant = '';
    this.requestDraw();
  }

  /** The finest baked tile over a point. */
  private tileAt(x: number, y: number): ViewTile | null {
    let L = this.geo.root, t = this.tiles.get(tileKey(L, 0, 0)) ?? null;
    while (t && L > 0) {
      const s = T * cellOf(this.geo.cell, L - 1), c = this.tiles.get(tileKey(L - 1, Math.floor(x / s), Math.floor(y / s)));
      if (!c) break;
      t = c; L--;
    }
    return t;
  }

  /** Height (0..1) at a point in metres, from what is baked so far; null if nothing is. */
  heightAt(x: number, y: number): number | null {
    const t = this.tileAt(x, y);
    if (!t) return null;
    const c = cellOf(this.geo.cell, t.L), u = Math.min(T + 1.999, Math.max(0, x / c - t.tx * T + 1)), v = Math.min(T + 1.999, Math.max(0, y / c - t.ty * T + 1));
    const ix = u | 0, iy = v | 0, fx = u - ix, fy = v - iy, i = iy * DRAW + ix, d = t.data;
    return d[i] * (1 - fx) * (1 - fy) + d[i + 1] * fx * (1 - fy) + d[i + DRAW] * (1 - fx) * fy + d[i + DRAW + 1] * fx * fy;
  }
  /** The level of the finest baked tile over a point. */
  levelAt(x: number, y: number) { return this.tileAt(x, y)?.L ?? this.geo.root; }

  // ------------------------------------------------------------------ camera
  private camera(aspect: number) {
    const c = this.cam, vs = this.vscale, ground = (this.heightAt(c.x, c.y) ?? 0) * vs;
    const cp = Math.cos(c.pitch), eye = [c.x + c.dist * cp * Math.sin(c.yaw), ground + c.dist * Math.sin(c.pitch), c.y + c.dist * cp * Math.cos(c.yaw)];
    const under = (this.heightAt(eye[0], eye[2]) ?? 0) * vs;
    if (eye[1] < under + 2) eye[1] = under + 2;
    const hcam = Math.max(0, eye[1] - under);
    const diag = Math.hypot(this.metres.w, this.metres.h), far = Math.min(diag * 2 + c.dist, Math.max(c.dist * 300, 40000)), near = Math.max(0.5, Math.min(c.dist, hcam + c.dist * 0.2) * 0.04);
    const view = lookAt([0, 0, 0], [c.x - eye[0], ground - eye[1], c.y - eye[2]], [0, 1, 0]);
    return { eye, hcam, far, vp: mul(perspective(0.8, aspect, near, far), view) };
  }

  /** The ground under a point of the canvas (CSS pixels from its corner), in metres. */
  pick(px: number, py: number): { x: number; y: number; h: number } | null {
    const vp = this.vp, inv = vp && invert(vp);
    if (!inv) return null;
    const r = this.canvas.getBoundingClientRect(), nx = (px / r.width) * 2 - 1, ny = 1 - (py / r.height) * 2;
    const a = transform(inv, [nx, ny, -1, 1]), b = transform(inv, [nx, ny, 1, 1]);
    const o = [a[0] / a[3], a[1] / a[3], a[2] / a[3]], e = [b[0] / b[3], b[1] / b[3], b[2] / b[3]];
    let dx = e[0] - o[0], dy = e[1] - o[1], dz = e[2] - o[2];
    const len = Math.hypot(dx, dy, dz);
    dx /= len; dy /= len; dz /= len;
    const vs = this.vscale, eye = this.eye, at = (t: number) => {
      const x = eye[0] + o[0] + dx * t, z = eye[2] + o[2] + dz * t;
      return eye[1] + o[1] + dy * t - (this.heightAt(x, z) ?? 0) * vs;
    };
    let t = 0, prev = 0;
    for (let i = 0; i < 3000 && t < len; i++) {
      const gap = at(t);
      if (gap <= 0) {
        let lo = prev, hi = t;
        for (let k = 0; k < 24; k++) { const mid = (lo + hi) / 2; if (at(mid) > 0) lo = mid; else hi = mid; }
        const x = eye[0] + o[0] + dx * hi, z = eye[2] + o[2] + dz * hi, m = this.metres;
        if (x < 0 || z < 0 || x > m.w || z > m.h) return null;
        return { x, y: z, h: this.heightAt(x, z) ?? 0 };
      }
      prev = t;
      t += Math.max(this.geo.cell * 0.5, t * 0.004, gap * 0.4);
    }
    return null;
  }

  // ------------------------------------------------------------------ drawing
  requestDraw() { if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); }); }

  draw() {
    const gl = this.gl, cv = this.canvas, dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.max(1, Math.round(cv.clientWidth * dpr)), H = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    gl.viewport(0, 0, W, H);
    gl.clearColor(0.66, 0.74, 0.84, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.geo.w) return;
    this.frame++;
    const { eye, hcam, far, vp } = this.camera(W / H);
    this.vp = vp; this.eye = eye;
    const g = this.geo, vs = this.vscale, K = Math.max(2, this.detail), m = this.metres;

    // frustum planes, camera-relative
    const planes: number[][] = [];
    for (const [r, s] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) planes.push([vp[3] + s * vp[r], vp[7] + s * vp[4 + r], vp[11] + s * vp[8 + r], vp[15] + s * vp[12 + r]]);
    const visible = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
      for (const p of planes) if (p[0] * (p[0] > 0 ? x1 : x0) + p[1] * (p[1] > 0 ? y1 : y0) + p[2] * (p[2] > 0 ? z1 : z0) + p[3] < 0) return false;
      return true;
    };

    const sel = selectLod(g, (L, tx, ty) => this.tiles.get(tileKey(L, tx, ty)), eye, hcam, K, (x0, x1, y0, y1, t) => {
      const pad = (x1 - x0) * 0.05 + 4;
      return visible(x0 - eye[0], x1 - eye[0], t.min * vs - eye[1] - pad, t.max * vs - eye[1] + pad, y0 - eye[2], y1 - eye[2]);
    });
    for (const t of sel.walked) t.used = this.frame;
    const draw = sel.draw.map(x => x.t), missing = sel.missing, walked = sel.walked;
    const stale = sel.draw.filter(x => x.t.stale).map(x => [x.d, x.t] as [number, ViewTile]);

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas);
    const u = this.u, sa = this.sun.azimuth, sh = this.sun.height;
    gl.uniform1i(u.uAtlas, 0);
    gl.uniformMatrix4fv(u.uVP, false, vp);
    gl.uniform1f(u.uRange, vs);
    gl.uniform1f(u.uHcam2, hcam * hcam);
    gl.uniform3f(u.uSun, Math.cos(sh) * Math.sin(sa), Math.sin(sh), Math.cos(sh) * Math.cos(sa));
    gl.uniform4f(u.uWorld, -eye[0], -eye[2], m.w - eye[0], m.h - eye[2]);
    gl.uniform1f(u.uFog, 1.6 / far);
    gl.uniform1f(u.uTint, this.lodTint ? 1 : 0);
    const b = this.brush;
    gl.uniform4f(u.uBrush, b ? b.x - eye[0] : 0, b ? b.y - eye[2] : 0, b ? b.r : 0, b ? 1 : 0);
    let finest = g.root, drawn = 0;
    for (const t of draw) {
      if (!this.ready(t)) continue;
      const c = cellOf(g.cell, t.L), size = T * c;
      gl.uniform3f(u.uOrigin, t.tx * size - eye[0], -eye[1], t.ty * size - eye[2]);
      gl.uniform1f(u.uCell, c);
      gl.uniform1f(u.uSlot, t.slot);
      gl.uniform1f(u.uSkirt, c * 6);
      // fully its own shape up to where a neighbour of the next level could begin, the parent's from where one must
      const [m0, m1] = morphRange(K, size);
      if (t.L >= g.root) gl.uniform2f(u.uMorph, 1e30, 0); else gl.uniform2f(u.uMorph, m0, 1 / (m1 - m0));
      const lc = LOD_COLORS[t.L % LOD_COLORS.length];
      gl.uniform3f(u.uLod, lc[0], lc[1], lc[2]);
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
      drawn++;
      if (t.L < finest) finest = t.L;
    }
    gl.bindVertexArray(null);

    // what to bake next: what is on screen and out of date, then what is missing (near first),
    // then the out-of-date tiles that are only blended towards
    stale.sort((a, c) => a[0] - c[0]);
    missing.sort((a, c) => a[0] - c[0]);
    const want: number[] = [];
    for (const [, t] of stale) want.push(t.L, t.tx, t.ty);
    for (const [, L, tx, ty] of missing) want.push(L, tx, ty);
    const shown = new Set(draw);
    for (const t of walked) if (t.stale && !shown.has(t)) want.push(t.L, t.tx, t.ty);
    const sig = want.join(',');
    if (sig !== this.lastWant) { this.lastWant = sig; this.onWant(want); }

    if (this.tiles.size > this.maxTiles) {
      const old = [...this.tiles.values()].filter(t => t.used < this.frame - 90).sort((a, c) => a.used - c.used);
      for (const t of old.slice(0, this.tiles.size - this.maxTiles + 200)) { if (t.slot >= 0) this.slots[t.slot] = null; this.tiles.delete(t.key); }
    }
    this.stats = { drawn, cached: this.tiles.size, wanted: want.length / 3, finest, triangles: drawn * T * T * 2 };
    this.onDraw();
  }

  /** Makes sure a tile's heights are on the GPU. False if there is no room for it. */
  private ready(t: ViewTile): boolean {
    const gl = this.gl;
    if (t.slot < 0) {
      let s = this.slots.indexOf(null);
      if (s < 0) {
        let oldest = -1;
        for (let i = 0; i < this.slots.length; i++) { const o = this.slots[i]!; if (o.used < this.frame && (oldest < 0 || o.used < this.slots[oldest]!.used)) oldest = i; }
        if (oldest < 0) return false;
        this.slots[oldest]!.slot = -1;
        s = oldest;
      }
      this.slots[s] = t;
      t.slot = s;
      t.upload = true;
    }
    if (t.upload) {
      const buf = this.buf, d = t.data, n = DRAW * DRAW;
      const parent = t.L < this.geo.root ? this.tiles.get(tileKey(t.L + 1, t.tx >> 1, t.ty >> 1)) : undefined;
      const up = parent ? upsample(parent.data, drawWin(parent.tx, parent.ty), drawWin(t.tx, t.ty)) : d;
      for (let i = 0; i < n; i++) { buf[i * 2] = d[i]; buf[i * 2 + 1] = up[i]; }
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, t.slot, DRAW, DRAW, 1, gl.RG, gl.FLOAT, buf);
      t.upload = false;
    }
    return true;
  }

  /** The view as it is, scaled down: the project's thumbnail. */
  snapshot(max = 320): HTMLCanvasElement {
    this.draw();
    const c = document.createElement('canvas'), s = Math.min(1, max / Math.max(this.canvas.width, this.canvas.height));
    c.width = Math.max(1, Math.round(this.canvas.width * s));
    c.height = Math.max(1, Math.round(this.canvas.height * s));
    c.getContext('2d')!.drawImage(this.canvas, 0, 0, c.width, c.height);
    return c;
  }
}
