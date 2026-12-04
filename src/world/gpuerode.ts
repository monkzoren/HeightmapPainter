// Droplet erosion on the graphics card (WebGL2).
//
// The same model as core/filters.ts `hydraulic`: droplets run downhill, pick ground up where
// they speed up and drop it where they slow down. There the droplets run one after another;
// here they run in batches, every droplet of a batch taking its step at the same moment:
//
//   1. a pass over the droplets reads the ground under each one and works out its next
//      position, speed and load, and what it takes from or leaves on the ground;
//   2. the droplets are then drawn as points onto the ground, adding that change to it.
//
// A batch is a few droplets per hundred samples, so droplets of one batch rarely meet; the
// batches follow each other and see what the earlier ones carved. The result is not the same
// numbers as the processor's (the order differs), but the same kind of ground from the same
// settings. It needs float render targets with blending; `create` returns null without them.

import type { HydraulicP } from '../core/filters';
import { mulberry } from '../core/noise';

const VS_QUAD = `#version 300 es
void main(){ gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`;

const FS_STEP = `#version 300 es
precision highp float; precision highp sampler2D;
uniform sampler2D uH, uA, uB;
uniform ivec2 uSize;
uniform float uInertia, uCapF, uErode, uDep, uEvap, uBsum;
uniform int uR;
layout(location=0) out vec4 oA;
layout(location=1) out vec4 oB;
layout(location=2) out vec4 oC;
float hh(ivec2 p){ return texelFetch(uH, p, 0).r; }
void main(){
  ivec2 t = ivec2(gl_FragCoord.xy);
  vec4 A = texelFetch(uA, t, 0), B = texelFetch(uB, t, 0);
  oA = A; oB = B; oC = vec4(0.);
  if (B.w < .5) return;
  vec2 p = A.xy; ivec2 ip = ivec2(p); float u = p.x - float(ip.x), v = p.y - float(ip.y);
  float a = hh(ip), b = hh(ip + ivec2(1, 0)), c = hh(ip + ivec2(0, 1)), e = hh(ip + ivec2(1, 1));
  vec2 g = vec2((b - a) * (1. - v) + (e - c) * v, (c - a) * (1. - u) + (e - b) * u);
  float hOld = a * (1. - u) * (1. - v) + b * u * (1. - v) + c * (1. - u) * v + e * u * v;
  vec2 d = A.zw * uInertia - g * (1. - uInertia);
  float len = length(d), sed = B.z;
  if (len < 1e-9) { oC = vec4(p, sed, 0.); oB = vec4(B.xy, 0., 0.); return; }
  d /= len; vec2 q = p + d;
  if (q.x < 0. || q.y < 0. || q.x >= float(uSize.x - 1) || q.y >= float(uSize.y - 1)) { oB.w = 0.; return; }
  ivec2 jq = ivec2(q); float u2 = q.x - float(jq.x), v2 = q.y - float(jq.y);
  float hNew = hh(jq) * (1. - u2) * (1. - v2) + hh(jq + ivec2(1, 0)) * u2 * (1. - v2) + hh(jq + ivec2(0, 1)) * (1. - u2) * v2 + hh(jq + ivec2(1, 1)) * u2 * v2;
  float dh = hNew - hOld;
  float cap = max(-dh, .01) * B.x * B.y * uCapF;
  if (sed > cap || dh > 0.) {
    float dep = dh > 0. ? min(dh, sed) : (sed - cap) * uDep;
    sed -= dep;
    oC = vec4(p, dep, 0.);
  } else {
    int edge = min(min(ip.x, ip.y), min(uSize.x - 1 - ip.x, uSize.y - 1 - ip.y));
    float amt = min((cap - sed) * uErode, -dh) * (edge >= 8 ? 1. : float(edge) / 8.);
    // the part of the brush that lies on the map
    float inb = 0.;
    for (int y = -4; y <= 4; y++) for (int x = -4; x <= 4; x++) {
      float r = length(vec2(x, y));
      ivec2 n = ip + ivec2(x, y);
      if (r <= float(uR) && n.x >= 0 && n.y >= 0 && n.x < uSize.x && n.y < uSize.y) inb += 1. - r / float(uR + 1);
    }
    sed += amt * inb / uBsum;
    oC = vec4(p, 0., amt);
  }
  oA = vec4(q, d);
  oB = vec4(sqrt(max(0., B.x * B.x - dh * 4.)), B.y * (1. - uEvap), sed, 1.);
}`;

const VS_SPLAT = `#version 300 es
precision highp float; precision highp sampler2D;
uniform sampler2D uC;
uniform ivec2 uSize;
uniform int uDW, uR;
flat out vec4 vC;
flat out ivec2 vCell;
void main(){
  vec4 C = texelFetch(uC, ivec2(gl_VertexID % uDW, gl_VertexID / uDW), 0);
  vC = C; vCell = ivec2(C.xy);
  gl_PointSize = float(2 * uR + 1);
  gl_Position = C.z == 0. && C.w == 0. ? vec4(2., 2., 2., 1.) : vec4((vec2(vCell) + .5) / vec2(uSize) * 2. - 1., 0., 1.);
}`;

const FS_SPLAT = `#version 300 es
precision highp float; precision highp int;
uniform int uR;
uniform float uBsum;
flat in vec4 vC;
flat in ivec2 vCell;
out vec4 o;
void main(){
  ivec2 k = ivec2(gl_FragCoord.xy) - vCell;
  float val = 0.;
  if (vC.w > 0.) {
    float r = length(vec2(k));
    if (r <= float(uR)) val = -vC.w * (1. - r / float(uR + 1)) / uBsum;
  } else if (k.x >= 0 && k.x <= 1 && k.y >= 0 && k.y <= 1) {
    vec2 f = vC.xy - vec2(vCell);
    val = vC.z * (k.x == 0 ? 1. - f.x : f.x) * (k.y == 0 ? 1. - f.y : f.y);
  }
  if (val == 0.) discard;
  o = vec4(val, 0., 0., 0.);
}`;

const FS_FLOOR = `#version 300 es
precision highp float;
uniform float uMin;
out vec4 o;
void main(){ o = vec4(uMin, 0., 0., 0.); }`;

/** Droplets in a row of the droplet textures. */
const DW = 256;
/** A batch holds this many droplets per sample of the map. */
const BATCH = 0.04;

type GL = WebGL2RenderingContext;
interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }

export class GpuEroder {
  private step: Prog; private splat: Prog; private floor: Prog;
  private hTex: WebGLTexture; private hFbo: WebGLFramebuffer; private hSize = '';
  private state: { a: WebGLTexture; b: WebGLTexture; fbo: WebGLFramebuffer }[] = [];
  private cTex: WebGLTexture; private rows = 0;
  private vao: WebGLVertexArrayObject;
  private red: boolean;
  /** Maps eroded so far. */
  runs = 0;

  /** An eroder on a context of its own, or null where the graphics card cannot do it (or is not a real one, unless `allowSoftware`). */
  static create(allowSoftware = false): GpuEroder | null {
    try {
      if (typeof OffscreenCanvas === 'undefined') return null;
      const gl = new OffscreenCanvas(1, 1).getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: false, powerPreference: 'high-performance' }) as GL | null;
      if (!gl || !gl.getExtension('EXT_color_buffer_float') || !gl.getExtension('EXT_float_blend')) return null;
      // a graphics card emulated on the processor is slower at this than the processor itself
      const info = gl.getExtension('WEBGL_debug_renderer_info'), name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      if (!allowSoftware && /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name)) { GpuEroder.why = 'software renderer'; return null; }
      if ((gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array)[1] < 9 || gl.getParameter(gl.MAX_DRAW_BUFFERS) < 3) return null;
      return new GpuEroder(gl);
    } catch (e: any) { GpuEroder.why = String(e?.message ?? e); return null; }
  }
  /** Why the last `create` gave nothing, where it failed half way. */
  static why = '';

  private constructor(private gl: GL) {
    this.step = this.program(VS_QUAD, FS_STEP, ['uH', 'uA', 'uB', 'uSize', 'uInertia', 'uCapF', 'uErode', 'uDep', 'uEvap', 'uBsum', 'uR']);
    this.splat = this.program(VS_SPLAT, FS_SPLAT, ['uC', 'uSize', 'uDW', 'uR', 'uBsum']);
    this.floor = this.program(VS_QUAD, FS_FLOOR, ['uMin']);
    this.vao = gl.createVertexArray()!;
    this.hTex = this.texture(); this.cTex = this.texture();
    this.hFbo = gl.createFramebuffer()!;
    for (let i = 0; i < 2; i++) this.state.push({ a: this.texture(), b: this.texture(), fbo: gl.createFramebuffer()! });
    this.sizeMap(4, 4);
    this.red = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RED && gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.FLOAT;
  }

  get lost() { return this.gl.isContextLost(); }

  private program(vs: string, fs: string, names: string[]): Prog {
    const gl = this.gl, p = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'program');
    const u: Prog['u'] = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  private texture() {
    const gl = this.gl, t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    return t;
  }

  private sizeMap(w: number, h: number) {
    if (this.hSize === `${w}x${h}`) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.hTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.hFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.hTex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('float target');
    this.hSize = `${w}x${h}`;
  }

  private sizeDroplets(rows: number) {
    if (this.rows === rows) return;
    const gl = this.gl;
    for (const s of this.state) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
      [s.a, s.b, this.cTex].forEach((t, i) => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, DW, rows, 0, gl.RGBA, gl.FLOAT, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      });
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('droplet target');
    }
    this.rows = rows;
  }

  /** Erodes a map. Same inputs and units as `hydraulic` (heights 0..1; `cell` and `range` in metres). */
  erode(h0: Float32Array, c: { w: number; h: number; cell: number; range: number }, p: HydraulicP): Float32Array {
    const gl = this.gl, W = c.w, H = c.h, N = W * H, k = c.range / c.cell;
    const R = Math.max(1, Math.round(p.radius));
    if (R > 4) throw new Error('brush too wide');
    const h = new Float32Array(N);
    let hMin = Infinity;
    for (let i = 0; i < N; i++) { h[i] = h0[i] * k; if (h[i] < hMin) hMin = h[i]; }
    let bsum = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) { const d = Math.hypot(dx, dy); if (d <= R) bsum += 1 - d / (R + 1); }

    const ND = Math.max(1, Math.round(N * p.density)), life = p.lifetime | 0;
    const batches = Math.max(1, Math.ceil(ND / Math.max(DW, N * BATCH))), per = Math.ceil(ND / batches), rows = Math.ceil(per / DW);
    this.sizeMap(W, H);
    this.sizeDroplets(rows);
    gl.bindTexture(gl.TEXTURE_2D, this.hTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RED, gl.FLOAT, h);

    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.step.p);
    gl.uniform1i(this.step.u.uH, 0); gl.uniform1i(this.step.u.uA, 1); gl.uniform1i(this.step.u.uB, 2);
    gl.uniform2i(this.step.u.uSize, W, H);
    gl.uniform1f(this.step.u.uInertia, p.inertia); gl.uniform1f(this.step.u.uCapF, p.capacity * 4);
    gl.uniform1f(this.step.u.uErode, p.erosion); gl.uniform1f(this.step.u.uDep, p.deposition); gl.uniform1f(this.step.u.uEvap, p.evaporation);
    gl.uniform1f(this.step.u.uBsum, bsum); gl.uniform1i(this.step.u.uR, R);
    gl.useProgram(this.splat.p);
    gl.uniform1i(this.splat.u.uC, 0); gl.uniform2i(this.splat.u.uSize, W, H); gl.uniform1i(this.splat.u.uDW, DW);
    gl.uniform1i(this.splat.u.uR, R); gl.uniform1f(this.splat.u.uBsum, bsum);
    gl.useProgram(this.floor.p);
    gl.uniform1f(this.floor.u.uMin, hMin);

    const rand = mulberry(p.seed | 0), A = new Float32Array(DW * rows * 4), B = new Float32Array(DW * rows * 4);
    let left = ND;
    for (let b = 0; b < batches; b++) {
      const n = Math.min(per, left); left -= n;
      A.fill(0); B.fill(0);
      for (let i = 0; i < n; i++) { A[i * 4] = rand() * (W - 1.001); A[i * 4 + 1] = rand() * (H - 1.001); B[i * 4] = 1; B[i * 4 + 1] = 1; B[i * 4 + 3] = 1; }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.state[0].a); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, DW, rows, gl.RGBA, gl.FLOAT, A);
      gl.bindTexture(gl.TEXTURE_2D, this.state[0].b); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, DW, rows, gl.RGBA, gl.FLOAT, B);
      for (let l = 0; l < life; l++) {
        const from = this.state[l & 1], to = this.state[(l + 1) & 1];
        // 1. every droplet takes a step
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
        gl.viewport(0, 0, DW, rows);
        gl.disable(gl.BLEND);
        gl.useProgram(this.step.p);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.hTex);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, from.a);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, from.b);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // 2. what the droplets took and left is added to the ground
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.hFbo);
        gl.viewport(0, 0, W, H);
        gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(this.splat.p);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.cTex);
        gl.drawArrays(gl.POINTS, 0, n);
        // 3. never below the lowest point of the input
        gl.blendEquation(gl.MAX);
        gl.useProgram(this.floor.p);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    }
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.hFbo);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    let out: Float32Array;
    if (this.red) { out = new Float32Array(N); gl.readPixels(0, 0, W, H, gl.RED, gl.FLOAT, out); for (let i = 0; i < N; i++) out[i] /= k; }
    else {
      const px = new Float32Array(N * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, px);
      out = new Float32Array(N);
      for (let i = 0; i < N; i++) out[i] = px[i * 4] / k;
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('graphics error');
    this.runs++;
    return out;
  }
}
