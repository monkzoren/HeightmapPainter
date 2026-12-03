// @ts-nocheck
// Surface simulation: droplet erosion, basin fill, flow accumulation and wind
// transport, measured on the current terrain. The resulting fields drive the
// albedo / splat / index shader. Ported as-is from the original single-file
// Desert Sediment & Albedo Painter, so it keeps that file's plain-JS style.
'use strict';
let SRC = null;   // { w, h, data: Float32Array 0..1 }
let CACHE = null; // { W, H, h0, dep, pond, bed } kept so wind can re-run without the water sim
let JOB = 0;
const post = (m, t) => self.postMessage(m, t || []);
const prog = (label, f) => post({ jobId: JOB, type: 'progress', label, f });

function mulberry(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/* ---------- helpers ---------- */
function H2(x, y) { let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; }
function VN(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y); let fx = x - xi, fy = y - yi;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = H2(xi, yi), b = H2(xi + 1, yi), c = H2(xi, yi + 1), e = H2(xi + 1, yi + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + e) * fx * fy;
}
function pnorm(a, pct) {
  let mx = 0; const n = a.length;
  for (let i = 0; i < n; i++) if (a[i] > mx) mx = a[i];
  if (!(mx > 0)) return;
  for (let pass = 0; pass < 4; pass++) {
    const bins = new Uint32Array(2048); let nz = 0;
    for (let i = 0; i < n; i++) { const v = a[i]; if (v > 0) { bins[Math.min(2047, (v / mx * 2047) | 0)]++; nz++; } }
    let c = 0, b = 0; const target = nz * pct;
    for (; b < 2048; b++) { c += bins[b]; if (c >= target) break; }
    const nm = (b + 1) / 2048 * mx;
    if (b >= 16 || pass === 3) { mx = nm; break; }
    mx = nm;
  }
  const s = 1 / mx;
  for (let i = 0; i < n; i++) a[i] *= s;
}

function blur3(a, w, h) {
  const t = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = x > 0 ? a[i - 1] : a[i], r = x < w - 1 ? a[i + 1] : a[i];
    t[i] = (l + 2 * a[i] + r) * .25;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, u = y > 0 ? t[i - w] : t[i], d = y < h - 1 ? t[i + w] : t[i];
    a[i] = (u + 2 * t[i] + d) * .25;
  }
}

/* box blur (running sum, two passes ~ tent) used for broad-scale terrain fields */
function boxBlur(src, W, H, r) {
  r = Math.max(1, Math.round(r));
  let a = src, b = new Float32Array(src.length);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < H; y++) {                                     // horizontal
      const o = y * W; let sum = 0, n = 0;
      for (let x = 0; x <= Math.min(r, W - 1); x++) { sum += a[o + x]; n++; }
      for (let x = 0; x < W; x++) {
        b[o + x] = sum / n;
        const add = x + r + 1, sub = x - r;
        if (add < W) { sum += a[o + add]; n++; }
        if (sub >= 0) { sum -= a[o + sub]; n--; }
      }
    }
    const c = new Float32Array(src.length);
    for (let x = 0; x < W; x++) {                                     // vertical
      let sum = 0, n = 0;
      for (let y = 0; y <= Math.min(r, H - 1); y++) { sum += b[y * W + x]; n++; }
      for (let y = 0; y < H; y++) {
        c[y * W + x] = sum / n;
        const add = y + r + 1, sub = y - r;
        if (add < H) { sum += b[add * W + x]; n++; }
        if (sub >= 0) { sum -= b[sub * W + x]; n--; }
      }
    }
    a = c;
  }
  return a;
}
/* divide by the local RMS so every region gets its own full -1..1 range (lowlands are not drowned out by the big landforms) */
function localNorm(d, W, H, R) {
  const N = d.length, sq = new Float32Array(N); let g = 0;
  for (let i = 0; i < N; i++) { sq[i] = d[i] * d[i]; g += sq[i]; }
  g = Math.sqrt(g / N) || 1e-9;
  const m = boxBlur(sq, W, H, R);
  for (let i = 0; i < N; i++) { const v = d[i] / (Math.sqrt(m[i]) + .2 * g) * .8; d[i] = v > 1.5 ? 1.5 : v < -1.5 ? -1.5 : v; }
}
function signedScale(a, pct) {                                         // scale so the pct-th percentile of |a| is 1
  const t = new Float32Array(a.length); for (let i = 0; i < a.length; i++) t[i] = Math.abs(a[i]);
  let mx = 0; for (let i = 0; i < t.length; i++) if (t[i] > mx) mx = t[i];
  if (!(mx > 0)) return;
  const bins = new Uint32Array(4096); for (let i = 0; i < t.length; i++) bins[Math.min(4095, (t[i] / mx * 4095) | 0)]++;
  let c = 0, b = 0; const target = t.length * pct; for (; b < 4096; b++) { c += bins[b]; if (c >= target) break; }
  const sc = 1 / Math.max(1e-9, (b + 1) / 4096 * mx);
  for (let i = 0; i < a.length; i++) a[i] = Math.max(-1.5, Math.min(1.5, a[i] * sc));
}

/* ---------- aeolian (wind) transport ----------
   1. Wind-shadow sweep: a cell is sheltered when upwind terrain rises above a ~12 degree line.
   2. Saltation particles travel downwind, are steered sideways around relief, pick up loose
      sediment where the hydraulic pass left it (basins, fans), carry more on windward slopes,
      and drop their load when carrying capacity falls: behind crests, in shadow, in hollows. */
function windPass(P) {
  const { W, H, h0, dep, pond, bed } = CACHE, N = W * H;
  const a = P.dir * Math.PI / 180, dxw = -Math.sin(a), dyw = Math.cos(a);     // downwind unit vector (image space, y down)
  // shadow height propagated along the wind
  const sh = new Float32Array(N), TAN = Math.tan(12 * Math.PI / 180);
  const xMajor = Math.abs(dxw) >= Math.abs(dyw), m = Math.max(Math.abs(dxw), Math.abs(dyw));
  const sx = dxw / m, sy = dyw / m, drop = TAN / m;
  if (xMajor) {
    const dir = sx > 0 ? 1 : -1;
    for (let k = 0; k < W; k++) {
      const x = dir > 0 ? k : W - 1 - k, xu = x - dir;
      for (let y = 0; y < H; y++) {
        const i = y * W + x; let v = h0[i];
        if (xu >= 0 && xu < W) {
          const yf = y - sy, y0 = Math.floor(yf), t = yf - y0;
          if (y0 >= 0 && y0 + 1 < H) { const up = sh[y0 * W + xu] * (1 - t) + sh[(y0 + 1) * W + xu] * t - drop; if (up > v) v = up; }
          else if (y0 >= 0 && y0 < H && t < 1e-6) { const up = sh[y0 * W + xu] - drop; if (up > v) v = up; }
        }
        sh[i] = v;
      }
    }
  } else {
    const dir = sy > 0 ? 1 : -1;
    for (let k = 0; k < H; k++) {
      const y = dir > 0 ? k : H - 1 - k, yu = y - dir;
      for (let x = 0; x < W; x++) {
        const i = y * W + x; let v = h0[i];
        if (yu >= 0 && yu < H) {
          const xf = x - sx, x0 = Math.floor(xf), t = xf - x0;
          if (x0 >= 0 && x0 + 1 < W) { const up = sh[yu * W + x0] * (1 - t) + sh[yu * W + x0 + 1] * t - drop; if (up > v) v = up; }
          else if (x0 >= 0 && x0 < W && t < 1e-6) { const up = sh[yu * W + x0] - drop; if (up > v) v = up; }
        }
        sh[i] = v;
      }
    }
  }
  for (let i = 0; i < N; i++) sh[i] -= h0[i];          // shadow depth in cells, 0 = exposed

  const wd = new Float32Array(N), wsc = new Float32Array(N);
  const rand = mulberry(977);
  const NP = Math.min(1500000, Math.round(N * 0.16)), life = Math.max(10, Math.round(P.life * W / 1024));
  const steer = P.steer, step = Math.max(1, (NP / 10) | 0);
  for (let p = 0; p < NP; p++) {
    let x = rand() * (W - 1.001), y = rand() * (H - 1.001), vx = dxw, vy = dyw, load = 0;
    for (let l = 0; l < life; l++) {
      const ix = x | 0, iy = y | 0, u = x - ix, v = y - iy, i = iy * W + ix;
      const A = h0[i], B = h0[i + 1], C = h0[i + W], D = h0[i + W + 1];
      const gx = (B - A) * (1 - v) + (D - C) * v, gy = (C - A) * (1 - u) + (D - B) * u;
      const gd = gx * dxw + gy * dyw, lx = gx - gd * dxw, ly = gy - gd * dyw;     // cross-wind part of the slope
      const tj = (rand() - .5) * .5;                                              // turbulence spreads threads into sheets
      vx = vx * .8 + dxw * .2 - steer * lx * .25 - dyw * tj; vy = vy * .8 + dyw * .2 - steer * ly * .25 + dxw * tj;
      const vl = Math.sqrt(vx * vx + vy * vy) || 1; vx /= vl; vy /= vl;
      const along = gx * vx + gy * vy, sm2 = gx * gx + gy * gy;
      const sd = sh[i] * (1 - u) * (1 - v) + sh[i + 1] * u * (1 - v) + sh[i + W] * (1 - u) * v + sh[i + W + 1] * u * v;
      let cap = sd > .08 ? 0 : .3 + .9 * along / (1 + Math.abs(along)); if (cap < 0) cap = 0;   // more carry on windward slopes, less past crests
      if (load > cap) {
        const d = (load - cap) * (sd > .08 ? .12 : .05) / (1 + sm2 * 2);           // sand does not stay on cliffs
        load -= d;
        wd[i] += d * (1 - u) * (1 - v); wd[i + 1] += d * u * (1 - v); wd[i + W] += d * (1 - u) * v; wd[i + W + 1] += d * u * v;
      } else {
        let er = .25 + 1.3 * dep[i] + 1.3 * pond[i]; if (er > 1) er = 1;            // loose sediment supply
        const e = (cap - load) * .1 * er / (1 + sm2);
        load += e;
        wsc[i] += e * (1 - u) * (1 - v); wsc[i + 1] += e * u * (1 - v); wsc[i + W] += e * (1 - u) * v; wsc[i + W + 1] += e * u * v;
      }
      x += vx; y += vy;
      if (x < 0 || y < 0 || x >= W - 1 || y >= H - 1) break;
    }
    if (p % step === 0) prog('Wind transport', p / NP);
  }
  blur3(wd, W, H); blur3(wd, W, H); blur3(wsc, W, H); blur3(wsc, W, H); pnorm(wd, .99); pnorm(wsc, .99);
  for (let i = 0; i < N; i++) { wd[i] = Math.sqrt(wd[i]); wsc[i] = Math.sqrt(wsc[i]); }   // compress the heavy tail so streaks read
  const Cb = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) { const o = i * 4; Cb[o] = wd[i]; Cb[o + 1] = wsc[i]; Cb[o + 2] = Math.min(1, sh[i] / 6); Cb[o + 3] = bed[i]; }
  return Cb;
}

/* ---------- main simulation ---------- */
function simulate(P) {
  const t0 = performance.now();
  const sw = SRC.w, sh = SRC.h, sd = SRC.data;
  const s = Math.max(1, Math.max(sw, sh) / P.res);
  const W = Math.max(4, Math.round(sw / s)), H = Math.max(4, Math.round(sh / s)), N = W * H;

  // 1. area-average downsample to working resolution
  const hv = new Float32Array(N); let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * sh / H), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / H));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * sw / W), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / W));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) { const o = yy * sw; for (let xx = x0; xx < x1; xx++) sum += sd[o + xx]; }
      const v = sum / ((y1 - y0) * (x1 - x0));
      hv[y * W + x] = v; if (v < mn) mn = v; if (v > mx) mx = v;
    }
    if ((y & 127) === 0) prog('Resampling', y / H);
  }
  // optional pre-smoothing: removes sculpt ridging / stair-stepping before anything is measured (analysis only, exports keep full size)
  let hs = hv;
  if (P.smooth > 0) { hs = boxBlur(hv, W, H, P.smooth); mn = Infinity; mx = -Infinity; for (let i = 0; i < N; i++) { if (hs[i] < mn) mn = hs[i]; if (hs[i] > mx) mx = hs[i]; } }
  // height in "cell units" so gradients are true tan(slope).
  const cell = P.cell * (sw / W);                            // metres per working texel
  const k = P.range / cell;
  const h0 = new Float32Array(N), h01 = new Float32Array(N), rng = (mx - mn) || 1;
  for (let i = 0; i < N; i++) { h0[i] = (hs[i] - mn) * k; h01[i] = (hs[i] - mn) / rng; }

  // 2. droplet hydraulic erosion (works on a copy; only the height *delta* is kept)
  const h = h0.slice();
  const rand = mulberry(P.seed | 0);
  const R = 2, bo = [], bx = [], by = [], bw = []; let bsum = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    const d = Math.hypot(dx, dy); if (d > R) continue;
    const wgt = 1 - d / (R + 1); bo.push(dy * W + dx); bx.push(dx); by.push(dy); bw.push(wgt); bsum += wgt;
  }
  for (let i = 0; i < bw.length; i++) bw[i] /= bsum;
  const BN = bw.length;
  const inertia = .08, capF = P.capacity * 4, minSlope = .01, erodeRate = .3, depRate = .3, evap = .015, gravity = 4;
  const ND = P.droplets | 0, life = P.lifetime | 0, step = Math.max(1, (ND / 40) | 0);
  for (let d = 0; d < ND; d++) {
    let px = rand() * (W - 1.001), py = rand() * (H - 1.001), dx = 0, dy = 0, speed = 1, water = 1, sed = 0;
    for (let l = 0; l < life; l++) {
      const ix = px | 0, iy = py | 0, u = px - ix, v = py - iy, i = iy * W + ix;
      const a = h[i], b = h[i + 1], c = h[i + W], e = h[i + W + 1];
      const gx = (b - a) * (1 - v) + (e - c) * v, gy = (c - a) * (1 - u) + (e - b) * u;
      const hOld = a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + e * u * v;
      dx = dx * inertia - gx * (1 - inertia); dy = dy * inertia - gy * (1 - inertia);
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len < 1e-9) { // flat spot: drop the load and stop
        h[i] += sed * (1 - u) * (1 - v); h[i + 1] += sed * u * (1 - v); h[i + W] += sed * (1 - u) * v; h[i + W + 1] += sed * u * v;
        break;
      }
      dx /= len; dy /= len; px += dx; py += dy;
      if (px < 0 || py < 0 || px >= W - 1 || py >= H - 1) break;
      const jx = px | 0, jy = py | 0, u2 = px - jx, v2 = py - jy, j = jy * W + jx;
      const hNew = h[j] * (1 - u2) * (1 - v2) + h[j + 1] * u2 * (1 - v2) + h[j + W] * (1 - u2) * v2 + h[j + W + 1] * u2 * v2;
      const dh = hNew - hOld;
      const cap = Math.max(-dh, minSlope) * speed * water * capF;
      if (sed > cap || dh > 0) {
        const dep = dh > 0 ? Math.min(dh, sed) : (sed - cap) * depRate;
        sed -= dep;
        h[i] += dep * (1 - u) * (1 - v); h[i + 1] += dep * u * (1 - v); h[i + W] += dep * (1 - u) * v; h[i + W + 1] += dep * u * v;
      } else {
        const amt = Math.min((cap - sed) * erodeRate, -dh);
        for (let q = 0; q < BN; q++) {
          const nx = ix + bx[q], ny = iy + by[q];
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const del = amt * bw[q]; h[i + bo[q]] -= del; sed += del;
        }
      }
      speed = Math.sqrt(Math.max(0, speed * speed - dh * gravity));
      water *= (1 - evap);
    }
    if (d % step === 0) prog('Hydraulic erosion', d / ND);
  }
  const dep = new Float32Array(N), ero = new Float32Array(N);
  for (let i = 0; i < N; i++) { const dl = h[i] - h0[i]; if (dl > 0) dep[i] = dl; else ero[i] = -dl; }
  blur3(dep, W, H); blur3(ero, W, H);
  pnorm(dep, .995); pnorm(ero, .995);

  // 3. priority-flood depression fill (+epsilon) -> every cell drains to the map edge
  prog('Filling basins', 0);
  // Routing uses a copy of the height with a few centimetres of noise. Without it, perfectly flat sculpted
  // areas are crossed in diamond-shaped fronts, which shows up as dead-straight 45 degree lines.
  const hr = new Float32Array(N), level = new Float32Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    hr[y * W + x] = h[y * W + x] + .05 * VN(x / 9, y / 9) + .03 * VN(x / 37 + 50, y / 37 + 20) + .004 * H2(x, y);
  const filled = new Float64Array(N), seen = new Uint8Array(N), order = new Uint32Array(N), heap = new Uint32Array(N);
  let hn = 0;
  const push = (c) => {
    let i = hn++; const kc = filled[c];
    while (i > 0) { const p = (i - 1) >> 1, pc = heap[p]; if (filled[pc] <= kc) break; heap[i] = pc; i = p; }
    heap[i] = c;
  };
  const pop = () => {
    const top = heap[0], last = heap[--hn]; const kl = filled[last]; let i = 0;
    for (;;) {
      let ch = 2 * i + 1; if (ch >= hn) break;
      if (ch + 1 < hn && filled[heap[ch + 1]] < filled[heap[ch]]) ch++;
      if (filled[heap[ch]] >= kl) break;
      heap[i] = heap[ch]; i = ch;
    }
    heap[i] = last; return top;
  };
  for (let x = 0; x < W; x++) { for (const c of [x, (H - 1) * W + x]) if (!seen[c]) { seen[c] = 1; filled[c] = hr[c]; level[c] = h[c]; push(c); } }
  for (let y = 0; y < H; y++) { for (const c of [y * W, y * W + W - 1]) if (!seen[c]) { seen[c] = 1; filled[c] = hr[c]; level[c] = h[c]; push(c); } }
  const EPS = 1e-5; let oc = 0; const pstep = Math.max(1, (N / 20) | 0);
  while (hn > 0) {
    const c = pop(); order[oc++] = c;
    const cx = c % W, cy = (c / W) | 0, f0 = filled[c], lc = level[c];
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy; if (ny < 0 || ny >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx; if (nx < 0 || nx >= W) continue;
        const n = ny * W + nx; if (seen[n]) continue;
        const fc = f0 + ((dx && dy) ? EPS * 1.41421356 : EPS);
        seen[n] = 1; filled[n] = hr[n] > fc ? hr[n] : fc; level[n] = h[n] > lc ? h[n] : lc; push(n);
      }
    }
    if (oc % pstep === 0) prog('Filling basins', oc / N);
  }

  // 4. multiple-flow-direction accumulation, high -> low
  const acc = new Float32Array(N).fill(1), ws = new Float64Array(8), ni = new Int32Array(8);
  const CONV = P.convergence;
  for (let q = N - 1; q >= 0; q--) {
    const c = order[q], cx = c % W, cy = (c / W) | 0, fc = filled[c];
    let sum = 0, m = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy; if (ny < 0 || ny >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = cx + dx; if (nx < 0 || nx >= W) continue;
        const n = ny * W + nx, drop = fc - filled[n];
        if (drop > 0) { const wgt = Math.pow((dx && dy) ? drop * .70710678 : drop, CONV); ws[m] = wgt; ni[m++] = n; sum += wgt; }
      }
    }
    if (sum > 0) {
      const depth = level[c] - h[c];                                   // standing-water depth: flow soaks away inside real basins
      const a = acc[c] * (depth > .05 ? 1 / (1 + (depth - .05) * 1.5) : 1) / sum;
      for (let t = 0; t < m; t++) acc[ni[t]] += a * ws[t];
    }
    if (q % pstep === 0) prog('Flow accumulation', 1 - q / N);
  }
  let amax = 1; for (let i = 0; i < N; i++) if (acc[i] > amax) amax = acc[i];
  const lmax = Math.log(amax);
  const pond = new Float32Array(N);
  for (let i = 0; i < N; i++) { const pd = level[i] - h[i]; pond[i] = pd > .05 ? pd - .05 : 0; }
  pnorm(pond, .98);

  // 5. derivatives from the ORIGINAL height + packing for the GPU
  const A = new Float32Array(N * 4), B = new Float32Array(N * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, xl = x > 0 ? x - 1 : x, xr = x < W - 1 ? x + 1 : x, yu = y > 0 ? y - 1 : y, yd = y < H - 1 ? y + 1 : y;
    const gx = (h0[y * W + xr] - h0[y * W + xl]) / (xr - xl), gy = (h0[yd * W + x] - h0[yu * W + x]) / (yd - yu);
    const il = 1 / Math.sqrt(gx * gx + gy * gy + 1), o = i * 4;
    A[o] = h01[i]; A[o + 1] = Math.atan(Math.hypot(gx, gy)) / (Math.PI / 2); A[o + 2] = -gx * il; A[o + 3] = -gy * il;
    B[o] = dep[i]; B[o + 1] = ero[i]; B[o + 2] = Math.log(acc[i]) / lmax; B[o + 3] = pond[i];
  }
  // 6. broad-scale fields that give the colour its richness:
  //    relief position at two scales (ridge vs hollow), a soft corridor around channels, and soft sediment sheets
  prog('Terrain tone fields', 0);
  const rs = W / 1024, D = new Float32Array(N * 4);
  const bS = boxBlur(h0, W, H, 5 * rs), bL = boxBlur(h0, W, H, 28 * rs);
  const tS = new Float32Array(N), tL = new Float32Array(N), ch = new Float32Array(N);
  for (let i = 0; i < N; i++) { tS[i] = h0[i] - bS[i]; tL[i] = h0[i] - bL[i]; const f = B[i * 4 + 2] - .38; ch[i] = f > 0 ? f : 0; }
  signedScale(tS, .98); signedScale(tL, .98);
  const corridor = boxBlur(ch, W, H, 7 * rs), sheet = boxBlur(dep, W, H, 6 * rs);
  pnorm(corridor, .985); pnorm(sheet, .985);
  for (let i = 0; i < N; i++) { const o = i * 4; D[o] = tS[i]; D[o + 1] = tL[i]; D[o + 2] = Math.min(1.5, corridor[i]); D[o + 3] = Math.min(1.5, sheet[i]); }
  // 7. landform fields that drive the mineral variation, so colour provinces follow the topology:
  //    upland vs lowland position at two broad scales, regional ruggedness, and nearness to drainage
  const E = new Float32Array(N * 4);
  const lfM = boxBlur(h0, W, H, 10 * rs), bM2 = boxBlur(h0, W, H, 48 * rs), bX = boxBlur(h0, W, H, 110 * rs);
  const lfL = new Float32Array(N), sl = new Float32Array(N), fw = new Float32Array(N);
  for (let i = 0; i < N; i++) { lfM[i] -= bM2[i]; lfL[i] = bL[i] - bX[i]; sl[i] = A[i * 4 + 1]; const f = B[i * 4 + 2] - .3; fw[i] = f > 0 ? f : 0; }
  localNorm(lfM, W, H, 90 * rs); localNorm(lfL, W, H, 200 * rs);
  const rug = boxBlur(sl, W, H, 22 * rs), wetF = boxBlur(fw, W, H, 26 * rs);
  pnorm(rug, .98); pnorm(wetF, .98);
  for (let i = 0; i < N; i++) rug[i] = Math.sqrt(Math.min(1.5, rug[i]));
  // channel beds: the bigger the catchment, the wider the bed. Four size classes, each widened by its own radius;
  // the stored value carries both width (soft edge) and size (0.25 small tributary .. 1 trunk channel).
  const bed = new Float32Array(N), THR = [.60, .68, .76, .84], RAD = [1.2, 2.6, 5, 9];
  for (let kk = 0; kk < 4; kk++) {
    const mk = new Float32Array(N); let any = 0;
    for (let i = 0; i < N; i++) if (B[i * 4 + 2] > THR[kk]) { mk[i] = 1; any = 1; }
    if (!any) break;
    const wv = boxBlur(mk, W, H, RAD[kk] * rs), lo = .25 / (2 * RAD[kk] * rs + 1), size = (kk + 1) / 4;
    for (let i = 0; i < N; i++) { let t = (wv[i] - lo) / (3 * lo); t = t < 0 ? 0 : t > 1 ? 1 : t; const v = t * t * (3 - 2 * t) * size; if (v > bed[i]) bed[i] = v; }
  }
  for (let i = 0; i < N; i++) { const o = i * 4; E[o] = lfM[i]; E[o + 1] = lfL[i]; E[o + 2] = Math.min(1.5, rug[i]); E[o + 3] = Math.min(1.5, wetF[i]); }
  CACHE = { W, H, h0, dep, pond, bed };
  const Cb = windPass(P.wind);
  // 8. rock / sand separation for the Desert colour model:
  //    R rock (height above the local valley floor, or steep), G nearness to rock (scree, sand ramps),
  //    B height above floor on sand (sand ramps / dune bodies), A large-scale sand patchiness seed
  prog('Rock and sand', 0);
  const F = new Float32Array(N * 4);
  {
    const R = Math.max(2, Math.round(180 / cell));
    const fl = boxBlur(minFilter(minFilter(h0, W, H, R, true), W, H, R, false), W, H, R * 0.6);
    // the valley floor at massif scale: broad flat summits are rock, even where they are level
    const RL = Math.max(2, Math.round(600 / cell));
    const flL = boxBlur(minFilter(minFilter(h0, W, H, RL, true), W, H, RL, false), W, H, RL * 0.6);
    const rock = new Float32Array(N), above = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const m = (h0[i] - fl[i]) * cell;                 // metres above the local floor
      const st = A[i * 4 + 1] * 90;                     // slope in degrees
      const ss = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
      // rock = raised and sloping, or steep. Thresholds calibrated against the rock outline
      // in Sentinel-2 imagery over the Copernicus DEM of Wadi Rum.
      rock[i] = Math.max(Math.min(1, ss(m, 20, 80) * ss(st, 8, 20) + 0.6 * ss(st, 20, 35)), ss((h0[i] - flL[i]) * cell, 80, 200));
      above[i] = m;
    }
    const prox = boxBlur(rock, W, H, Math.max(1, Math.round(70 / cell)));
    // signed distance to the rock outline (metres, + inside): real colour changes with it
    // over hundreds of metres (red open sand → duller debris halo → pale rock)
    const sd = signedDistance(boxBlur(rock, W, H, Math.max(1, Math.round(25 / cell))), W, H, cell); // smoothed: no pinholes inside massifs
    for (let i = 0; i < N; i++) {
      const o = i * 4;
      F[o] = rock[i]; F[o + 1] = Math.min(1, prox[i] * 1.4); F[o + 2] = Math.min(1, Math.max(0, above[i] / 40)); F[o + 3] = sd[i] / 100;
    }
  }
  return { W, H, A, B, C: Cb, D, E, F, cell, ms: performance.now() - t0 };
}

/* signed distance (metres) to the 0.5 contour of a soft mask, + inside; two-pass chamfer each side */
function signedDistance(mask, W, H, cell) {
  const N = W * H, D = Math.SQRT2, INF = 1e9;
  const pass = (inside) => {
    const d = new Float32Array(N);
    for (let i = 0; i < N; i++) d[i] = (mask[i] > 0.5) === inside ? INF : 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; if (!d[i]) continue; let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 1);
      if (y > 0) { v = Math.min(v, d[i - W] + 1); if (x > 0) v = Math.min(v, d[i - W - 1] + D); if (x < W - 1) v = Math.min(v, d[i - W + 1] + D); }
      d[i] = v;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; if (!d[i]) continue; let v = d[i];
      if (x < W - 1) v = Math.min(v, d[i + 1] + 1);
      if (y < H - 1) { v = Math.min(v, d[i + W] + 1); if (x < W - 1) v = Math.min(v, d[i + W + 1] + D); if (x > 0) v = Math.min(v, d[i + W - 1] + D); }
      d[i] = v;
    }
    return d;
  };
  const din = pass(true), dout = pass(false), out = new Float32Array(N);
  for (let i = 0; i < N; i++) out[i] = Math.max(-5000, Math.min(5000, (din[i] > 0 ? din[i] - 0.5 : 0.5 - dout[i]) * cell));
  return out;
}

/* separable running minimum (van Herk / Gil-Werman), radius r, along x or y */
function minFilter(src, W, H, r, alongX) {
  const out = new Float32Array(src.length), L = alongX ? W : H, M = alongX ? H : W, k = 2 * r + 1;
  const g = new Float32Array(L + k), hh = new Float32Array(L + k), line = new Float32Array(L + 2 * r);
  for (let m = 0; m < M; m++) {
    for (let j = 0; j < L + 2 * r; j++) {
      const t = Math.min(L - 1, Math.max(0, j - r));
      line[j] = alongX ? src[m * W + t] : src[t * W + m];
    }
    const n = L + 2 * r;
    for (let j = 0; j < n; j++) g[j] = j % k === 0 ? line[j] : Math.min(g[j - 1], line[j]);
    for (let j = n - 1; j >= 0; j--) hh[j] = (j % k === k - 1 || j === n - 1) ? line[j] : Math.min(hh[j + 1], line[j]);
    for (let j = 0; j < L; j++) {
      const v = Math.min(hh[j], g[j + k - 1]);
      if (alongX) out[m * W + j] = v; else out[j * W + m] = v;
    }
  }
  return out;
}


self.onmessage = (e) => {
  const { jobId, job } = e.data;
  JOB = jobId;
  try {
    if (job.cmd === 'analyze') {
      if (job.data) SRC = { w: job.w, h: job.h, data: job.data };   // no data: the same heights as last time (previews)
      if (!SRC) throw new Error('No heights to analyse');
      const r = simulate(job.params);
      post({ jobId, type: 'done', data: r }, [r.A.buffer, r.B.buffer, r.C.buffer, r.D.buffer, r.E.buffer, r.F.buffer]);
    } else if (job.cmd === 'wind') {
      if (!CACHE) throw new Error('Run the surface analysis first');
      const C = windPass(job.params);
      post({ jobId, type: 'done', data: { C } }, [C.buffer]);
    }
  } catch (err) { post({ jobId, type: 'error', message: String(err && err.message || err) }); }
};
