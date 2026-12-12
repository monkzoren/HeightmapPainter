// WebGL2 view of the terrain: a 2D map view and an orbiting 3D view, sharing
// one height texture. Redraws only on demand.

import { Terrain, type Rect } from '../core/terrain';
import { hexLin, limitUniform, type SurfaceData, type SurfaceSettings } from '../core/surface';
import { fs2D, fsBake, FS_3D, FS_SKY, FS_WATER, SKY_HORIZON_SRGB, VS_3D, VS_FULL, VS_WATER } from './shaders';
import { compileType, slotColours, typeOf, type Compiled, type SurfaceType } from '../core/surftype';
import { invert, lookAt, mul, perspective, transform } from './math';

export type Display = 'height' | 'shaded' | 'slope' | 'elevation' | 'satellite' | 'albedo' | 'splat' | 'wind' | 'index' | 'compare';
export const DISPLAYS: { id: Display; label: string; surface?: boolean }[] = [
  { id: 'shaded', label: 'Shaded' },
  { id: 'height', label: 'Height' },
  { id: 'elevation', label: 'Elevation' },
  { id: 'slope', label: 'Slope' },
  { id: 'satellite', label: 'Satellite', surface: true },
  { id: 'albedo', label: 'Albedo', surface: true },
  { id: 'splat', label: 'Splat', surface: true },
  { id: 'index', label: 'Index', surface: true },
  { id: 'wind', label: 'Wind', surface: true },
  { id: 'compare', label: 'Compare', surface: true },
];
const MODE: Record<Display, number> = { height: 0, shaded: 1, slope: 2, elevation: 3, albedo: 4, splat: 5, wind: 6, index: 7, compare: 8, satellite: 9 };
const BAKE_SEL: Partial<Record<Display, number>> = { satellite: 1, albedo: 1, splat: 2, wind: 10, index: 11, compare: 1 };

interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation> }

/**
 * A surface over the base, as it is drawn: its whole look, and where it shows. Its mask is given
 * with setMask under the same id. Height limits are 0..1 of the height range, slope in degrees.
 */
export interface SurfacePass {
  id: string; look: SurfaceSettings; opacity: number; all: boolean;
  height: [number, number] | null; slope: [number, number] | null; soft: number; rough: number;
  /** Tint where it shows (while its mask is being painted). Not in exports. */
  show: boolean;
}
/** Surface renders that are the same for every surface: the raw simulation layers and the wind view. */
const SHARED_SEL = new Set([7, 8, 10]);

export interface Overlays { contours: number; clip: boolean; water: boolean; waterLevel: number }

export class Renderer {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  t: Terrain | null = null;
  view = { zoom: 1, panX: 0, panY: 0 };
  cam = { yaw: -0.6, pitch: 0.55, dist: 1, tx: 0, ty: 0, tz: 0 };
  /** Eye level: the camera stands on the ground where the orbit view was looking, 1.8 m up. */
  walk = false;
  /** How far up or down the eye-level camera looks, radians. */
  look = 0;
  static readonly FOV = (45 * Math.PI) / 180;
  static readonly EYE = 1.8;
  is3D = false;
  display: Display = 'shaded';
  overlays: Overlays = { contours: 0, clip: true, water: false, waterLevel: 0.2 };
  exaggeration = 1;
  meshQuality = 1024;
  sun = { azimuth: 315, elevation: 40 };
  brush = { x: 0, y: 0, r: 0, on: false };
  ramp: [number, number, number, number] | null = null;
  surface: SurfaceSettings | null = null;
  /** The surfaces over the base, bottom to top. Call surfaceChanged after changing them. */
  passes: SurfacePass[] = [];
  private masks = new Map<string, WebGLTexture>();
  hasSurface = false;
  hasRef = false;
  onDraw: () => void = () => {};

  private p3d!: Prog; private pWater!: Prog; private pSky!: Prog;
  /** Surface types that are not built in (a project's own). */
  types: SurfaceType[] = [];
  /** Told when a surface type's shader does not compile; the surface is then drawn with the Sediment type. */
  onTypeError: (type: SurfaceType, why: string) => void = () => {};
  // The 2D and bake programs exist once per surface type: the type's node graph is part of the shader.
  private variants = new Map<string, { p2d: Prog; bake: Prog; c: Compiled } | null>();
  /** The programs for a look's surface type, made when first needed. */
  private variant(S: SurfaceSettings | null | undefined): { p2d: Prog; bake: Prog; c: Compiled } {
    const type = typeOf(S, this.types), c = compileType(type);
    let v = this.variants.get(c.key);
    if (v === undefined) {
      // a graph being edited leaves a program behind at every change: drop the ones nothing uses any more
      if (this.variants.size > 24) {
        const used = new Set([this.surface, ...this.passes.map(p => p.look)].map(x => compileType(typeOf(x, this.types)).key));
        for (const [k, old] of this.variants) if (!used.has(k)) { if (old) { this.gl.deleteProgram(old.p2d.p); this.gl.deleteProgram(old.bake.p); } this.variants.delete(k); }
      }
      try { v = { p2d: this.program(`2D ${type.id}`, VS_FULL, fs2D(c)), bake: this.program(`bake ${type.id}`, VS_FULL, fsBake(c)), c }; }
      catch (e: any) {
        if (type.id === 'sediment') throw e;
        v = null;
        console.error(e);
        this.onTypeError(type, String(e?.message ?? e));
      }
      this.variants.set(c.key, v);
    }
    return v ?? this.variant({ type: 'sediment', model: 'sediment' } as SurfaceSettings);
  }
  /** True if the shader a type's graph makes did not compile here. */
  typeBroken(type: SurfaceType): boolean { return this.variants.get(compileType(type).key) === null; }
  private texH!: WebGLTexture;
  private tex: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'P' | 'Q' | 'O' | 'Ref' | 'Alb' | 'Light' | 'Zero', WebGLTexture> = {} as any;
  hasLight = false;
  private vao2d!: WebGLVertexArrayObject;
  private vao3d!: WebGLVertexArrayObject;
  private ibo: WebGLBuffer | null = null;
  private grid = { w: 0, h: 0, count: 0 };
  private work = { W: 1, H: 1 };
  private albedoDirty = true;
  private albedoSize = { w: 1, h: 1 };
  private albedoFbo: WebGLFramebuffer | null = null;
  private needDraw = false;
  private vp: Float32Array | null = null;
  private eye = [0, 0, 0];
  maxTex: number;

  constructor(host: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-canvas';
    this.canvas.tabIndex = 0;
    host.appendChild(this.canvas);
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: true, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is not available. Update your graphics driver or use a current Chrome / Edge.');
    this.gl = gl;
    gl.getExtension('EXT_color_buffer_float');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.init();
    new ResizeObserver(() => this.draw()).observe(host);
  }

  // ------------------------------------------------------------------ setup
  private program(name: string, vs: string, fs: string): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src.trim());
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const kind = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
        throw new Error(`${name} ${kind} shader: ${gl.getShaderInfoLog(s) || 'compile failed'}`);
      }
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      const why = gl.getProgramInfoLog(p) || (gl.isContextLost() ? 'the GPU context was lost' : 'link failed, no log');
      throw new Error(`${name} program: ${why} (${gpu})`);
    }
    const u: Record<string, WebGLUniformLocation> = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i)!; u[info.name] = gl.getUniformLocation(p, info.name)!; }
    return { p, u };
  }

  private init() {
    const gl = this.gl;
    this.variant(null); // the Sediment type: a context that cannot compile it cannot run the app
    this.p3d = this.program('3D', VS_3D, FS_3D);
    this.pWater = this.program('water', VS_WATER, FS_WATER);
    this.pSky = this.program('sky', VS_FULL, FS_SKY);
    this.vao2d = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao2d);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vao3d = gl.createVertexArray()!;
    gl.bindVertexArray(null);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);

    this.texH = this.mkTex(gl.NEAREST);
    for (const k of ['A', 'B', 'C', 'D', 'E', 'F', 'P', 'Q', 'O', 'Ref', 'Alb', 'Light', 'Zero'] as const) this.tex[k] = this.mkTex(gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, this.tex.Zero);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }

  private mkTex(filter: number) {
    const gl = this.gl, t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    return t;
  }

  // ------------------------------------------------------------------ data
  setTerrain(t: Terrain) {
    const gl = this.gl;
    if (t.w > this.maxTex || t.h > this.maxTex) throw new Error(`This GPU can show at most ${this.maxTex} px per side (map is ${t.w} × ${t.h}).`);
    this.t = t;
    gl.bindTexture(gl.TEXTURE_2D, this.texH);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, t.w, t.h, 0, gl.RED, gl.FLOAT, t.comp);
    this.buildGrid();
    this.albedoDirty = true;
    this.draw();
  }

  updateRect(r: Rect) {
    const t = this.t, gl = this.gl;
    if (!t) return;
    gl.bindTexture(gl.TEXTURE_2D, this.texH);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, t.w);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.x0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.y0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x0, r.y0, r.x1 - r.x0 + 1, r.y1 - r.y0 + 1, gl.RED, gl.FLOAT, t.comp);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    this.draw();
  }

  updateAll() { if (this.t) this.updateRect(this.t.full()); }

  private buildGrid() {
    const t = this.t!, gl = this.gl;
    const gw = Math.max(2, Math.min(t.w, this.meshQuality)), gh = Math.max(2, Math.round((gw * t.h) / t.w));
    if (this.grid.w === gw && this.grid.h === gh) return;
    const idx = new Uint32Array((gw - 1) * (gh - 1) * 6);
    let k = 0;
    for (let y = 0; y < gh - 1; y++) for (let x = 0; x < gw - 1; x++) {
      const a = y * gw + x, b = a + 1, c = a + gw, d = c + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
    gl.bindVertexArray(this.vao3d);
    if (this.ibo) gl.deleteBuffer(this.ibo);
    this.ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.grid = { w: gw, h: gh, count: idx.length };
  }

  setMeshQuality(q: number) { this.meshQuality = q; this.grid.w = 0; if (this.t) this.buildGrid(); this.draw(); }

  setSurfaceData(d: SurfaceData | null) {
    const gl = this.gl;
    this.hasSurface = !!d;
    if (d) {
      this.work = { W: d.W, H: d.H };
      const up = (k: 'A' | 'B' | 'C' | 'D' | 'E' | 'F', data: Float32Array) => {
        gl.bindTexture(gl.TEXTURE_2D, this.tex[k]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, d.W, d.H, 0, gl.RGBA, gl.FLOAT, data);
      };
      up('A', d.A); up('B', d.B); up('C', d.C); up('D', d.D); up('E', d.E);
      up('F', d.F ?? new Float32Array(d.W * d.H * 4));
    }
    this.surfaceChanged();
  }

  /** The wind layers. They may be coarser than the rest of the analysis (a preview): pass their size. */
  setWind(C: Float32Array, W = this.work.W, H = this.work.H) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex.C);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, W, H, 0, gl.RGBA, gl.FLOAT, C);
    this.surfaceChanged();
  }

  setPaint(P: Uint8ClampedArray, W: number, H: number, r?: Rect) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex.P);
    if (!r) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, P);
    else {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, W);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.x0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.y0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x0, r.y0, r.x1 - r.x0 + 1, r.y1 - r.y0 + 1, gl.RGBA, gl.UNSIGNED_BYTE, P);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    this.surfaceChanged();
  }

  /**
   * The mask of a surface over the base (RGBA8, see core/surface.ts), or null to drop it. With a
   * rectangle only that part is sent.
   */
  setMask(id: string, M: Uint8Array | null, W = 1, H = 1, r?: Rect) {
    const gl = this.gl;
    let tx = this.masks.get(id);
    if (!M) { if (tx) { gl.deleteTexture(tx); this.masks.delete(id); } return; }
    const fresh = !tx;
    if (!tx) { tx = this.mkTex(gl.LINEAR); this.masks.set(id, tx); }
    gl.bindTexture(gl.TEXTURE_2D, tx);
    if (!r || fresh) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, M);
    else {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, W);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.x0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.y0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x0, r.y0, r.x1 - r.x0 + 1, r.y1 - r.y0 + 1, gl.RGBA, gl.UNSIGNED_BYTE, M);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    this.surfaceChanged();
  }

  /**
   * Layers read from Unreal, as the surface uses them: paint (RGBA8, the channels of the surface
   * paint) and colour ramps (RGBA8, sRGB, premultiplied). null clears them.
   */
  setImported(m: { paint: Uint8Array; colour: Uint8Array; W: number; H: number } | null) {
    const gl = this.gl, zero = new Uint8Array(4);
    for (const [k, data] of [['Q', m?.paint], ['O', m?.colour]] as const) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex[k]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, m?.W ?? 1, m?.H ?? 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data ?? zero);
    }
    this.surfaceChanged();
  }

  setReference(src: TexImageSource | null) {
    const gl = this.gl;
    this.hasRef = !!src;
    if (src) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex.Ref);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
    }
    this.draw();
  }

  surfaceChanged() { this.albedoDirty = true; this.draw(); }

  /** Sun visibility + occlusion (RG8), see lightmap.ts. */
  setLight(l: { w: number; h: number; data: Uint8Array } | null) {
    const gl = this.gl;
    this.hasLight = !!l;
    if (l) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex.Light);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, l.w, l.h, 0, gl.RG, gl.UNSIGNED_BYTE, l.data);
    }
    this.draw();
  }

  // ------------------------------------------------------------------ view
  fit() {
    const t = this.t;
    if (!t) return;
    const dpr = devicePixelRatio || 1, w = this.canvas.clientWidth * dpr, h = this.canvas.clientHeight * dpr;
    this.view.zoom = Math.min(w / t.w, h / t.h) * 0.94;
    this.view.panX = (w - t.w * this.view.zoom) / 2;
    this.view.panY = (h - t.h * this.view.zoom) / 2;
    const size = t.worldSize;
    this.cam.dist = size * 1.55;
    this.cam.tx = 0; this.cam.tz = 0; this.cam.ty = t.heightRange * this.exaggeration * 0.25;
    this.draw();
  }

  zoomAt(clientX: number, clientY: number, factor: number) {
    if (this.is3D && this.walk) { this.stride(0, (factor > 1 ? 1 : -1) * Math.max(4, (this.t?.worldSize ?? 1000) / 250)); return; }
    if (this.is3D) {
      this.cam.dist = Math.min(this.t ? this.t.worldSize * 8 : 1e6, Math.max(1, this.cam.dist / factor));
      this.draw();
      return;
    }
    const r = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    const x = (clientX - r.left) * dpr, y = (clientY - r.top) * dpr;
    const nz = Math.min(64, Math.max(0.01, this.view.zoom * factor)), k = nz / this.view.zoom;
    this.view.panX = x - (x - this.view.panX) * k;
    this.view.panY = y - (y - this.view.panY) * k;
    this.view.zoom = nz;
    this.draw();
  }

  /** Eye level: moves over the ground, `side` metres to the right and `ahead` metres forward. */
  stride(side: number, ahead: number) {
    const t = this.t;
    if (!t) return;
    const cy = Math.cos(this.cam.yaw), sy = Math.sin(this.cam.yaw), hx = this.worldW() / 2, hz = this.worldH() / 2;
    this.cam.tx = Math.min(hx, Math.max(-hx, this.cam.tx + side * cy - ahead * sy));
    this.cam.tz = Math.min(hz, Math.max(-hz, this.cam.tz - side * sy - ahead * cy));
    this.draw();
  }

  /** Height of the ground at a place in the 3D view, metres as drawn. */
  groundAt(x: number, z: number): number {
    const t = this.t!;
    return t.sample((x / this.worldW() + 0.5) * (t.w - 1), (z / this.worldH() + 0.5) * (t.h - 1)) * t.heightRange * this.exaggeration;
  }

  /** A place in the 3D view → pointer position, or null when it is behind the camera. */
  projectWorld(x: number, y: number, z: number): [number, number] | null {
    if (!this.vp) return null;
    const r = this.canvas.getBoundingClientRect(), p = transform(this.vp, [x, y, z, 1]);
    if (p[3] <= 1e-6) return null;
    return [r.left + (p[0] / p[3] * 0.5 + 0.5) * r.width, r.top + (0.5 - p[1] / p[3] * 0.5) * r.height];
  }

  pan(dx: number, dy: number) {
    const dpr = devicePixelRatio || 1;
    if (this.is3D && this.walk) { this.stride(-dx * 0.25, dy * 0.25); return; }
    if (this.is3D) {
      const s = this.cam.dist * 0.0016;
      const cy = Math.cos(this.cam.yaw), sy = Math.sin(this.cam.yaw);
      this.cam.tx -= (dx * cy + dy * sy) * s;
      this.cam.tz -= (-dx * sy + dy * cy) * s;
    } else {
      this.view.panX += dx * dpr;
      this.view.panY += dy * dpr;
    }
    this.draw();
  }

  orbit(dx: number, dy: number) {
    if (this.walk) {
      this.cam.yaw += dx * 0.004;
      this.look = Math.min(1.3, Math.max(-1.3, this.look + dy * 0.004));
      this.draw();
      return;
    }
    this.cam.yaw += dx * 0.006;
    this.cam.pitch = Math.min(1.5, Math.max(0.05, this.cam.pitch + dy * 0.006));
    this.draw();
  }

  /** Pointer position → heightmap sample coordinates (integer = texel centre), or null if off the map. */
  pick(clientX: number, clientY: number): [number, number] | null {
    const t = this.t;
    if (!t) return null;
    const r = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    if (!this.is3D) {
      const x = ((clientX - r.left) * dpr - this.view.panX) / this.view.zoom - 0.5;
      const y = ((clientY - r.top) * dpr - this.view.panY) / this.view.zoom - 0.5;
      return [x, y];
    }
    if (!this.vp) return null;
    const inv = invert(this.vp);
    if (!inv) return null;
    const nx = ((clientX - r.left) / r.width) * 2 - 1, ny = 1 - ((clientY - r.top) / r.height) * 2;
    const a = transform(inv, [nx, ny, -1, 1]), b = transform(inv, [nx, ny, 1, 1]);
    const o = [a[0] / a[3], a[1] / a[3], a[2] / a[3]], e = [b[0] / b[3], b[1] / b[3], b[2] / b[3]];
    let d = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
    const L = Math.hypot(d[0], d[1], d[2]);
    d = d.map(v => v / L);
    const sx = this.worldW(), sz = this.worldH(), hm = t.heightRange * this.exaggeration;
    const toS = (x: number, z: number): [number, number] => [(x / sx + 0.5) * (t.w - 1), (z / sz + 0.5) * (t.h - 1)];
    const above = (p: number[]) => { const [u, v] = toS(p[0], p[2]); return p[1] - t.sample(u, v) * hm; };
    // clip the ray to the terrain's bounding box, then march inside it
    const lo = [-sx / 2, Math.min(0, this.minH) * hm - 1, -sz / 2], hi = [sx / 2, Math.max(1, this.maxH) * hm + 1, sz / 2];
    let t0 = 0, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(d[k]) < 1e-12) { if (o[k] < lo[k] || o[k] > hi[k]) return null; continue; }
      let a = (lo[k] - o[k]) / d[k], b2 = (hi[k] - o[k]) / d[k];
      if (a > b2) [a, b2] = [b2, a];
      t0 = Math.max(t0, a); t1 = Math.min(t1, b2);
    }
    if (t0 > t1) return null;
    const step = Math.max(t.cell * 0.75, (t1 - t0) / 4000);
    let prev = t0, prevA = above([o[0] + d[0] * t0, o[1] + d[1] * t0, o[2] + d[2] * t0]);
    if (prevA <= 0) return null; // camera inside the terrain
    for (let dist = t0 + step; dist <= t1 + step; dist += step) {
      const p = [o[0] + d[0] * dist, o[1] + d[1] * dist, o[2] + d[2] * dist];
      const a2 = above(p);
      if (a2 <= 0) {
        let l = prev, h = dist;
        for (let i = 0; i < 18; i++) {
          const m = (l + h) / 2;
          if (above([o[0] + d[0] * m, o[1] + d[1] * m, o[2] + d[2] * m]) > 0) l = m; else h = m;
        }
        const s = toS(o[0] + d[0] * h, o[2] + d[2] * h);
        if (s[0] < -0.5 || s[1] < -0.5 || s[0] > t.w - 0.5 || s[1] > t.h - 0.5) return null;
        return s;
      }
      prev = dist; prevA = a2;
    }
    return null;
  }

  /** Heightmap sample coordinates → pointer position, the inverse of pick(). Null if it is behind the camera. */
  project(x: number, y: number): [number, number] | null {
    const t = this.t;
    if (!t) return null;
    const r = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    if (!this.is3D) return [r.left + ((x + 0.5) * this.view.zoom + this.view.panX) / dpr, r.top + ((y + 0.5) * this.view.zoom + this.view.panY) / dpr];
    if (!this.vp) return null;
    const hm = t.heightRange * this.exaggeration;
    const p = transform(this.vp, [(x / (t.w - 1) - 0.5) * this.worldW(), t.sample(x, y) * hm, (y / (t.h - 1) - 0.5) * this.worldH(), 1]);
    if (p[3] <= 1e-6) return null;
    return [r.left + (p[0] / p[3] * 0.5 + 0.5) * r.width, r.top + (0.5 - p[1] / p[3] * 0.5) * r.height];
  }

  /** Height bounds used to clip picking rays; refreshed by the app after edits. */
  minH = 0;
  maxH = 1;

  /** Screen px per texel (for the brush cursor). */
  pxPerTexel(): number { return this.view.zoom / (devicePixelRatio || 1); }

  private worldW() { const t = this.t!; return (t.w - 1) * t.cell; }
  private worldH() { const t = this.t!; return (t.h - 1) * t.cell; }

  // ------------------------------------------------------------------ draw
  draw() {
    if (this.needDraw) return;
    this.needDraw = true;
    requestAnimationFrame(() => this.render());
  }

  private sunVec(): [number, number, number] {
    const az = (this.sun.azimuth * Math.PI) / 180, el = (this.sun.elevation * Math.PI) / 180;
    // azimuth: 0 = north (up in the image), clockwise
    return [Math.sin(az) * Math.cos(el), -Math.cos(az) * Math.cos(el), Math.sin(el)];
  }

  private common(p: Prog) {
    const gl = this.gl, t = this.t!, u = p.u;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texH);
    gl.uniform1i(u.uH, 0);
    gl.activeTexture(gl.TEXTURE10);
    gl.bindTexture(gl.TEXTURE_2D, this.tex.Light);
    if (u.uLight) gl.uniform1i(u.uLight, 10);
    gl.uniform1f(u.uHasLight, this.hasLight ? 1 : 0);
    gl.uniform2f(u.uTex, t.w, t.h);
    gl.uniform1f(u.uK, t.heightRange / t.cell);
    gl.uniform3fv(u.uSun, this.sunVec());
    gl.uniform1f(u.uContour, this.overlays.contours > 0 ? this.overlays.contours / t.heightRange : 0);
    gl.uniform1f(u.uClip, this.overlays.clip ? 1 : 0);
    gl.uniform1f(u.uWater, this.overlays.water ? 1 : 0);
    gl.uniform1f(u.uWaterLevel, this.overlays.waterLevel);
    const b = this.brush;
    gl.uniform4f(u.uBrush, b.x, b.y, b.r, b.on ? 1 : 0);
    if (u.uRampOn) {
      gl.uniform1f(u.uRampOn, this.ramp ? 1 : 0);
      if (this.ramp) gl.uniform4f(u.uRampA, this.ramp[0], this.ramp[1], this.ramp[2], this.ramp[3]);
    }
  }

  /**
   * The surface settings of a program: the base's, or with `pass` those of a surface over it and
   * its mask. `prev` (exports): the texture holding the surfaces below.
   */
  private surfaceUniforms(p: Prog, pass?: SurfacePass, prev?: WebGLTexture | null, exporting = false) {
    const gl = this.gl, u = p.u, S = pass?.look ?? this.surface, t = this.t!;
    gl.activeTexture(gl.TEXTURE14);
    gl.bindTexture(gl.TEXTURE_2D, (pass && this.masks.get(pass.id)) || this.tex.Zero);
    if (u.uMk) gl.uniform1i(u.uMk, 14);
    if (u.uPrev) {
      // unit 9 never holds the texture being drawn into
      gl.activeTexture(gl.TEXTURE9);
      gl.bindTexture(gl.TEXTURE_2D, prev ?? this.tex.Zero);
      gl.uniform1i(u.uPrev, 9);
    }
    gl.uniform1f(u.uLayer, pass ? 1 : 0);
    if (pass) {
      gl.uniform4f(u.uMkSet, pass.all ? 1 : 0, pass.opacity, pass.rough, pass.show && !exporting ? 1 : 0);
      gl.uniform4fv(u.uMkH, limitUniform(pass.height, 1, pass.soft * 0.08));
      gl.uniform4fv(u.uMkS, limitUniform(pass.slope && [pass.slope[0] / 90, pass.slope[1] / 90], 1, pass.soft * 0.12));
    }
    const units: ['A' | 'B' | 'P' | 'Ref' | 'C' | 'D' | 'E' | 'F', string][] = [['A', 'uA'], ['B', 'uB'], ['P', 'uP'], ['Ref', 'uRef'], ['C', 'uC'], ['D', 'uD'], ['E', 'uE'], ['F', 'uF']];
    units.forEach(([k, name], i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[k]);
      if (u[name]) gl.uniform1i(u[name], 1 + i);
    });
    // units 9 to 11 are taken by the export target, the light map and the albedo cache
    ([['Q', 'uQ', 12], ['O', 'uO', 13]] as const).forEach(([k, name, unit]) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[k]);
      if (u[name]) gl.uniform1i(u[name], unit);
    });
    gl.uniform1f(u.uHasSurface, this.hasSurface ? 1 : 0);
    gl.uniform1f(u.uHasRef, this.hasRef ? 1 : 0);
    if (!S) return;
    gl.uniform1f(u.uWindStr, S.windStr);
    gl.uniform1f(u.uSiltAmt, S.siltAmt); gl.uniform1f(u.uPondAmt, S.pondAmt); gl.uniform1f(u.uDebrisAmt, S.debrisAmt);
    gl.uniform1f(u.uFlowAmt, S.flowAmt); gl.uniform1f(u.uFlowThr, S.flowThr); gl.uniform1f(u.uContrast, S.contrast);
    gl.uniform1f(u.uSlopeCut, S.slopeCut / 90); gl.uniform1f(u.uJitScale, S.jitScale); gl.uniform1f(u.uJitAmp, S.jitAmp);
    // uC0..uC4: a ready-made model's own five colours, which are also its index slots; else the type's slot colours
    const type = typeOf(S, this.types), c = compileType(type);
    const slots = c.models.length ? S.colors : slotColours(type, S);
    ['uC0', 'uC1', 'uC2', 'uC3', 'uC4'].forEach((n, i) => gl.uniform3fv(u[n], hexLin(slots[i])));
    // the settings the type's graph declares
    for (const un of c.uniforms) {
      const v = S.params?.[un.key] ?? un.def;
      if (!u[un.name]) continue;
      if (un.kind === 'f') gl.uniform1f(u[un.name], typeof v === 'number' && Number.isFinite(v) ? v : (un.def as number));
      else gl.uniform3fv(u[un.name], hexLin(typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : (un.def as string)));
    }
    ['uT0', 'uT1'].forEach((n, i) => gl.uniform3fv(u[n], hexLin(S.tints[i])));
    gl.uniform2f(u.uWork, this.work.W, this.work.H);
    gl.uniform1f(u.uAspect, t.w / t.h);
    const wa = (S.windDir * Math.PI) / 180;
    gl.uniform2f(u.uWindV, Math.sin(wa), -Math.cos(wa));
    gl.uniform2f(u.uSrc, t.w, t.h);
    gl.uniform1f(u.uMacro, S.macro); gl.uniform1f(u.uMacroBroad, S.macroBroad); gl.uniform1f(u.uRelief, S.relief);
    gl.uniform1f(u.uStrata, S.strata); gl.uniform1f(u.uStrataScale, S.strataScale); gl.uniform1f(u.uBleach, S.bleach);
    gl.uniform1f(u.uTrunk, S.trunk); gl.uniform1f(u.uChanDark, S.chanDark); gl.uniform1f(u.uCorridor, S.corridor);
    gl.uniform1f(u.uSpeck, S.speck); gl.uniform1f(u.uSheet, S.sheet);
    gl.uniform1f(u.uWorld, t.worldSize);
  }

  private bg(): [number, number, number] {
    const c = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim() || '#101115';
    const m = c.match(/^#([0-9a-f]{6})$/i);
    if (!m) return [0.07, 0.07, 0.08];
    const v = parseInt(m[1], 16);
    return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
  }

  private render() {
    this.needDraw = false;
    const gl = this.gl, dpr = devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr)), h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    const bg = this.bg();
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.t) return;
    if (this.is3D) this.render3D(w, h, bg);
    else this.render2D(w, h, bg);
    this.onDraw();
  }

  private render2D(w: number, h: number, bg: number[]) {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.vao2d);
    // everything but the surface's own settings, for whichever type's program draws
    const setup = (p: Prog) => {
      const u = p.u;
      gl.useProgram(p.p);
      this.common(p);
      gl.uniform1i(u.uExport, 0);
      gl.uniform1i(u.uMode, MODE[this.display]);
      gl.uniform1f(u.uViewH, h);
      gl.uniform1f(u.uRowOff, 0);
      gl.uniform1f(u.uWipe, (this.surface?.wipe ?? 0.5) * w);
      gl.uniform2f(u.uOrigin, this.view.panX, this.view.panY);
      gl.uniform1f(u.uZoom, this.view.zoom);
      gl.uniform3fv(u.uBg, bg);
    };
    const p = this.variant(this.surface).p2d;
    setup(p);
    this.surfaceUniforms(p);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (this.hasSurface) this.drawPasses('p2d', BAKE_SEL[this.display] ?? 0, setup);
    gl.bindVertexArray(null);
  }

  /**
   * Lays the surfaces over the base that was just drawn, each with the program of its own type,
   * blended by their masks. `sel`: the surface render being shown (0 = none, nothing to do).
   * `setup` makes a program current and sets all but the surface's settings.
   */
  private drawPasses(kind: 'p2d' | 'bake', sel: number, setup: (p: Prog) => void) {
    const gl = this.gl;
    if (!sel || SHARED_SEL.has(sel) || !this.passes.length) return;
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    for (const pass of this.passes) {
      const p = this.variant(pass.look)[kind];
      setup(p);
      this.surfaceUniforms(p, pass);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
  }

  private bakeAlbedo() {
    const gl = this.gl, t = this.t!, sel = BAKE_SEL[this.display];
    if (!sel || !this.hasSurface) return false;
    if (!this.albedoDirty) return true;
    const s = Math.min(1, 2048 / Math.max(t.w, t.h)), bw = Math.max(1, Math.round(t.w * s)), bh = Math.max(1, Math.round(t.h * s));
    if (bw !== this.albedoSize.w || bh !== this.albedoSize.h || !this.albedoFbo) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex.Alb);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      if (!this.albedoFbo) this.albedoFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.albedoFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex.Alb, 0);
      this.albedoSize = { w: bw, h: bh };
    }
    const p = this.variant(this.surface).bake;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.albedoFbo);
    gl.viewport(0, 0, bw, bh);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.vao2d);
    const setup = (q: Prog) => {
      gl.useProgram(q.p);
      this.common(q);
      gl.uniform2f(q.u.uOut, bw, bh);
      gl.uniform1i(q.u.uSel, sel);
    };
    setup(p);
    this.surfaceUniforms(p);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.drawPasses('bake', sel, setup);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.albedoDirty = false;
    return true;
  }

  private render3D(w: number, h: number, bg: number[]) {
    void bg;
    const gl = this.gl, t = this.t!;
    const useAlb = this.bakeAlbedo();
    gl.viewport(0, 0, w, h);
    const c = this.cam, sx = this.worldW(), sz = this.worldH(), hm = t.heightRange * this.exaggeration;
    const walk = this.walk;
    const eye = walk ? [c.tx, this.groundAt(c.tx, c.tz) + Renderer.EYE, c.tz] : [
      c.tx + c.dist * Math.cos(c.pitch) * Math.sin(c.yaw),
      c.ty + c.dist * Math.sin(c.pitch),
      c.tz + c.dist * Math.cos(c.pitch) * Math.cos(c.yaw),
    ];
    this.eye = eye;
    // at eye level the camera looks the way the orbit camera did, from the ground
    const at = walk ? [eye[0] - Math.cos(this.look) * Math.sin(c.yaw), eye[1] + Math.sin(this.look), eye[2] - Math.cos(this.look) * Math.cos(c.yaw)] : [c.tx, c.ty, c.tz];
    const proj = perspective(walk ? (60 * Math.PI) / 180 : Renderer.FOV, w / h, walk ? 0.3 : Math.max(0.5, c.dist * 0.01), c.dist * 4 + t.worldSize * 4);
    const vp = mul(proj, lookAt(eye, at, [0, 1, 0]));
    this.vp = vp;

    // sky first (no depth), then the terrain fogs into the horizon haze
    const inv = invert(vp);
    if (inv) {
      const sv = this.sunVec(), ps = this.pSky;
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(ps.p);
      gl.bindVertexArray(this.vao2d);
      gl.uniformMatrix4fv(ps.u.uInvVP, false, inv);
      gl.uniform3fv(ps.u.uEye, eye);
      gl.uniform3f(ps.u.uSunW, sv[0], sv[2], sv[1]);
      gl.uniform2f(ps.u.uView, w, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    bg = SKY_HORIZON_SRGB;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    const p = this.p3d, u = p.u;
    gl.useProgram(p.p);
    gl.bindVertexArray(this.vao3d);
    this.common(p);
    gl.activeTexture(gl.TEXTURE11);
    gl.bindTexture(gl.TEXTURE_2D, this.tex.Alb);
    gl.uniform1i(u.uAlbedo, 11);
    gl.uniform1f(u.uUseAlbedo, useAlb ? 1 : 0);
    gl.uniform1i(u.uMode, MODE[this.display] >= 4 ? 1 : MODE[this.display]);
    gl.uniformMatrix4fv(u.uVP, false, vp);
    gl.uniform2f(u.uSize, sx, sz);
    gl.uniform1f(u.uHeight, hm);
    gl.uniform1i(u.uGridW, this.grid.w);
    gl.uniform1i(u.uGridH, this.grid.h);
    gl.uniform3fv(u.uEye, eye);
    gl.uniform3fv(u.uBg, bg);
    gl.uniform1f(u.uFogDist, walk ? t.worldSize * 1.5 : c.dist * 1.2);
    gl.drawElements(gl.TRIANGLES, this.grid.count, gl.UNSIGNED_INT, 0);

    if (this.overlays.water) {
      const pw = this.pWater;
      gl.useProgram(pw.p);
      gl.bindVertexArray(this.vao3d); // no attributes enabled; gl_VertexID drives the quad
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.uniformMatrix4fv(pw.u.uVP, false, vp);
      gl.uniform2f(pw.u.uSize, sx, sz);
      gl.uniform1f(pw.u.uY, this.overlays.waterLevel * hm);
      gl.uniform3fv(pw.u.uEye, eye);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
  }

  // ------------------------------------------------------------------ exports (surface looks at source resolution)
  /** Renders one surface layer at the terrain resolution. 8-bit RGBA rows, top to bottom. */
  async renderSurface(sel: number, onRows: (px: Uint8Array | Float32Array, y0: number, rows: number) => Promise<void>, float = false) {
    const gl = this.gl, t = this.t!, W = t.w, H = t.h, strip = Math.min(float ? 128 : 256, H);
    const canFloat = float && !!gl.getExtension('EXT_color_buffer_float');
    // the surfaces over the base are mixed in the shader, each reading the result so far: two targets, used in turn
    const passes = SHARED_SEL.has(sel) ? [] : this.passes;
    const mk = () => {
      const fbo = gl.createFramebuffer()!, tex = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE9);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (canFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, strip, 0, gl.RGBA, gl.FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, strip, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindTexture(gl.TEXTURE_2D, null);
      return { fbo, tex, ok };
    };
    const tg = passes.length ? [mk(), mk()] : [mk()];
    const free = () => { for (const x of tg) { gl.deleteFramebuffer(x.fbo); gl.deleteTexture(x.tex); } };
    if (tg.some(x => !x.ok)) { gl.bindFramebuffer(gl.FRAMEBUFFER, null); free(); throw new Error(`Could not allocate an export buffer ${W} px wide`); }
    const px = canFloat ? new Float32Array(W * strip * 4) : new Uint8Array(W * strip * 4);
    try {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      for (let y0 = 0; y0 < H; y0 += strip) {
        const rows = Math.min(strip, H - y0);
        gl.bindVertexArray(this.vao2d);
        gl.viewport(0, 0, W, rows);
        let cur = 0;
        for (let k = 0; k <= passes.length; k++) {
          if (k) cur ^= 1;
          // each surface with the program of its own type
          const p = this.variant(k ? passes[k - 1].look : this.surface).p2d;
          gl.useProgram(p.p);
          this.common(p);
          gl.uniform1i(p.u.uExport, sel);
          gl.uniform1f(p.u.uRowOff, y0);
          this.surfaceUniforms(p, k ? passes[k - 1] : undefined, k ? tg[cur ^ 1].tex : null, true);
          gl.bindFramebuffer(gl.FRAMEBUFFER, tg[cur].fbo);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        gl.readPixels(0, 0, W, rows, gl.RGBA, canFloat ? gl.FLOAT : gl.UNSIGNED_BYTE, px);
        await onRows(px, y0, rows);
        await new Promise(r => setTimeout(r, 0));
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE9);
      gl.bindTexture(gl.TEXTURE_2D, null);
      free();
      gl.bindVertexArray(null);
      this.draw();
    }
    return canFloat;
  }

  /** Snapshot of the current view (for thumbnails / copy). */
  snapshot(maxSide = 480): HTMLCanvasElement {
    this.render();
    const c = document.createElement('canvas'), s = Math.min(1, maxSide / Math.max(this.canvas.width, this.canvas.height));
    c.width = Math.max(1, Math.round(this.canvas.width * s));
    c.height = Math.max(1, Math.round(this.canvas.height * s));
    c.getContext('2d')!.drawImage(this.canvas, 0, 0, c.width, c.height);
    return c;
  }

  get eyePos() { return this.eye; }
}
