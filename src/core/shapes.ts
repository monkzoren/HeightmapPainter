// Shapes: hills, plateaus, pits and ridges described by a few numbers instead of painted
// heights. A shape layer stays editable for ever: move it, resize it, change its height.
//
// A shape is a footprint (ellipse, rectangle, line or a drawn outline) with a falloff around it. Inside the
// footprint its strength is 1, beyond the falloff 0, and in between it follows a profile.
// That strength either raises or lowers the terrain, or pulls it to a fixed height.

import type { Ctx } from './filters';
import { fractal } from './noise';
import type { Rect } from './terrain';

export type Footprint = 'ellipse' | 'rect' | 'line' | 'poly';
export type Profile = 'smooth' | 'linear' | 'round' | 'sharp' | 'cliff' | 'trough' | 'terraced';

/** Where a shape is and how it fades. Distances in metres from the terrain's top-left corner. */
export interface ShapeGeo {
  kind: Footprint;
  /** Centre (ellipse, rectangle) or start (line). */
  x: number; y: number;
  /** End of a line. */
  x2: number; y2: number;
  /**
   * Points as x, y, x, y, … For a line: the points it bends through between its start and end
   * (absent or empty = straight). For a drawn outline ('poly'): the points its closed outline
   * passes through, three or more; its x, y are then only where it was before it was drawn.
   */
  pts?: number[];
  /**
   * A line only: how wide and how high it is at each of its points (start, bend points, end), as a
   * factor of its width and falloff (`pw`) and of its height (`ph`). Absent = 1 everywhere. In
   * between the points the factors run smoothly from one to the next.
   */
  pw?: number[];
  ph?: number[];
  /**
   * A line that levels the ground only: how many metres above (or below) the line's level the
   * ground is pulled to at each of its points. Absent = 0 everywhere: one level. In between the
   * points the level runs smoothly from one to the next without overshooting, so a road can slope.
   */
  pl?: number[];
  /** Half size along its own axes. A line uses rx as its half width. */
  rx: number; ry: number;
  /** Rotation in degrees (ellipse, rectangle). */
  rot: number;
  /** Width of the fade around the footprint. */
  falloff: number;
  profile: Profile;
  /** Irregular outline: 0 = clean, 1 = strongly broken up. */
  rough: number;
  /** Size of the irregularities in metres. */
  roughScale: number;
  seed: number;
}

export interface Shape extends ShapeGeo {
  /**
   * 'add': raise or lower by `amount` metres. 'set': pull the terrain to a height of `amount`
   * metres. 'fx': apply `fx` (a process such as noise or terraces) to the ground inside the shape.
   */
  mode: 'add' | 'set' | 'fx';
  amount: number;
  /** For mode 'fx': an operator id from core/ops.ts and its settings. */
  fx?: { op: string; params: Record<string, any> };
}

/**
 * A biome: a shape layer that also stands for a kind of ground. Its area can colour the surface
 * and be sent to Unreal as a paint layer, and it can follow a tagged volume in Unreal.
 */
export interface Biome {
  /** The Unreal actor this biome follows (its path), if any. Its position and size then come from Unreal. */
  volume?: string;
  /** How its area colours the surface: as one of the surface's own materials, or its own colour ramp. '' = not at all. */
  use: '' | 'silt' | 'debris' | 'flow' | 'rock' | 'ramp';
  from: string; to: string; opacity: number;
}

/** A biome always fades over at least this many texels, so two biomes never meet in a hard line. */
export const MIN_BIOME_BLEND = 6;

/** The geometry of a biome's area: its shape, with the falloff never narrower than the minimum blend. */
export function biomeGeo(s: Shape, cell: number): ShapeGeo {
  const g = geoOf(s);
  return g.falloff >= MIN_BIOME_BLEND * cell ? g : { ...g, falloff: MIN_BIOME_BLEND * cell };
}

/**
 * How much of each texel belongs to each biome (0..1 per biome, never more than 1 together).
 *
 * Alone, a biome fades over its own blend width. Where biomes meet, both fade over the wider of
 * their blend widths, so a biome with a narrow blend does not end in a line inside a neighbour
 * with a wide one; then they share each texel in proportion to their strengths.
 */
export function biomeShares(shapes: Shape[], c: Ctx): Float32Array[] {
  const n = c.w * c.h, geos = shapes.map(s => biomeGeo(s, c.cell));
  const bounds = geos.map(g => shapeBounds(g, c.cell, c.fw ?? c.w, c.fh ?? c.h));
  const own = geos.map(g => shapeField(g, c));
  // each biome again, with the widest blend among the biomes it can touch
  const wide = geos.map((g, i) => {
    let f = g.falloff;
    geos.forEach((o, j) => {
      const a = bounds[i], b = bounds[j];
      // grow the test by the other's blend: widening may be what makes them touch
      const pad = Math.ceil(Math.max(g.falloff, o.falloff) / c.cell);
      if (j !== i && a && b && a.x0 - pad <= b.x1 && b.x0 - pad <= a.x1 && a.y0 - pad <= b.y1 && b.y0 - pad <= a.y1) f = Math.max(f, o.falloff);
    });
    return f > g.falloff ? shapeField({ ...g, falloff: f }, c) : own[i];
  });
  const out = shapes.map(() => new Float32Array(n)), v = new Float64Array(shapes.length);
  for (let i = 0; i < n; i++) {
    let all = 0;
    for (let b = 0; b < shapes.length; b++) all += wide[b][i];
    if (all <= 0) continue;
    let sum = 0;
    for (let b = 0; b < shapes.length; b++) {
      // the wide fade counts as far as other biomes are present here; elsewhere the biome keeps its own edge
      const others = Math.min(1, all - wide[b][i]);
      v[b] = own[b][i] + (wide[b][i] - own[b][i]) * others;
      sum += v[b];
    }
    const k = sum > 1 ? 1 / sum : 1;
    for (let b = 0; b < shapes.length; b++) out[b][i] = v[b] * k;
  }
  return out;
}

/** Colours given to new biomes in turn, so they can be told apart. */
export const BIOME_COLOURS = ['#4f8f4a', '#c9a24b', '#5b86b5', '#a8603c', '#8a6fb0', '#4fa39a'];

/** A biome that tints its area with the n-th palette colour. */
export function newBiome(n: number, volume?: string): Biome {
  const c = BIOME_COLOURS[n % BIOME_COLOURS.length];
  return { volume, use: 'ramp', from: c, to: c, opacity: 0.6 };
}

/** Processes a shape can apply inside itself: the ones that only read near each texel. */
export const SHAPE_FX = ['noise', 'terrace', 'smooth', 'levels'] as const;

export const PROFILES: { id: Profile; label: string; tip: string }[] = [
  { id: 'smooth', label: 'Smooth', tip: 'Eases in and out: hills, soft pits' },
  { id: 'round', label: 'Round', tip: 'Dome: steep at the foot, flat on top' },
  { id: 'linear', label: 'Straight', tip: 'Even slope: cones, ramps, embankments' },
  { id: 'sharp', label: 'Sharp', tip: 'Gentle foot, steep near the top: peaks' },
  { id: 'cliff', label: 'Cliff', tip: 'A wall at the edge and flat inside: mesas, gorges, slot canyons' },
  { id: 'trough', label: 'Trough', tip: 'Steep sides curving into a broad floor: the U of a glacial valley or a fjord' },
  { id: 'terraced', label: 'Terraced', tip: 'Cliffs and benches in steps: the walls of a great canyon' },
];

export const SHAPE_PRESETS: { id: string; label: string; icon: string; tip: string; make: (size: number) => Partial<Shape> }[] = [
  { id: 'hill', label: 'Hill', icon: 'ellipse', tip: 'A rounded hill', make: s => ({ kind: 'ellipse', rx: s * 0.02, ry: s * 0.02, falloff: s * 0.12, profile: 'smooth', mode: 'add', amount: s * 0.04, rough: 0.15 }) },
  { id: 'plateau', label: 'Plateau', icon: 'rect', tip: 'A flat-topped block with sloping sides', make: s => ({ kind: 'rect', rx: s * 0.1, ry: s * 0.07, falloff: s * 0.04, profile: 'round', mode: 'add', amount: s * 0.03, rough: 0.25 }) },
  { id: 'pit', label: 'Pit', icon: 'ellipse', tip: 'A hollow or crater floor', make: s => ({ kind: 'ellipse', rx: s * 0.05, ry: s * 0.05, falloff: s * 0.06, profile: 'round', mode: 'add', amount: -s * 0.025, rough: 0.1 }) },
  { id: 'ridge', label: 'Ridge', icon: 'line', tip: 'A ridge along a line you can bend or draw; a negative height makes a valley', make: s => ({ kind: 'line', rx: s * 0.01, falloff: s * 0.08, profile: 'sharp', mode: 'add', amount: s * 0.04, rough: 0.2 }) },
  { id: 'level', label: 'Levelled area', icon: 'rect', tip: 'Flattens the ground to one height: building sites, lake beds, roads', make: s => ({ kind: 'rect', rx: s * 0.08, ry: s * 0.06, falloff: s * 0.04, profile: 'smooth', mode: 'set', amount: 0, rough: 0 }) },
  // landforms: lines you draw as a path, with the cross-section of the real thing
  { id: 'canyon', label: 'Canyon', icon: 'line', tip: 'A great canyon along a path you draw: cliffs and benches stepping down to the river', make: s => ({ kind: 'line', rx: s * 0.004, falloff: s * 0.06, profile: 'terraced', mode: 'add', amount: -s * 0.05, rough: 0.35, roughScale: s * 0.02 }) },
  { id: 'gorge', label: 'Gorge', icon: 'line', tip: 'A narrow slot with sheer walls', make: s => ({ kind: 'line', rx: s * 0.002, falloff: s * 0.012, profile: 'cliff', mode: 'add', amount: -s * 0.03, rough: 0.3, roughScale: s * 0.008 }) },
  { id: 'fjord', label: 'Fjord', icon: 'line', tip: 'A deep glacial trough along a path you draw: steep sides, a broad floor. Run it in from the edge of the terrain', make: s => ({ kind: 'line', rx: s * 0.012, falloff: s * 0.035, profile: 'trough', mode: 'add', amount: -s * 0.07, rough: 0.2, roughScale: s * 0.03 }) },
  { id: 'valley', label: 'River valley', icon: 'line', tip: 'A broad V-shaped valley', make: s => ({ kind: 'line', rx: s * 0.002, falloff: s * 0.09, profile: 'linear', mode: 'add', amount: -s * 0.025, rough: 0.25, roughScale: s * 0.04 }) },
  { id: 'range', label: 'Mountain range', icon: 'line', tip: 'A high, ragged crest along a path you draw', make: s => ({ kind: 'line', rx: s * 0.004, falloff: s * 0.13, profile: 'sharp', mode: 'add', amount: s * 0.09, rough: 0.5, roughScale: s * 0.05 }) },
  { id: 'mesa', label: 'Mesa', icon: 'ellipse', tip: 'A table mountain: flat on top, cliffs all round', make: s => ({ kind: 'ellipse', rx: s * 0.05, ry: s * 0.035, falloff: s * 0.02, profile: 'cliff', mode: 'add', amount: s * 0.03, rough: 0.4, roughScale: s * 0.02 }) },
  { id: 'cone', label: 'Volcanic cone', icon: 'ellipse', tip: 'A steep cone; put a small Pit on its top for the crater', make: s => ({ kind: 'ellipse', rx: s * 0.004, ry: s * 0.004, falloff: s * 0.14, profile: 'sharp', mode: 'add', amount: s * 0.1, rough: 0.12 }) },
];

/** A new shape in the middle of a terrain `w` × `h` metres. */
export function newShape(preset: string, w: number, h: number): Shape {
  const s = Math.max(w, h);
  const base: Shape = {
    kind: 'ellipse', x: w / 2, y: h / 2, x2: w / 2 + s * 0.15, y2: h / 2, rx: s * 0.05, ry: s * 0.05, rot: 0, falloff: s * 0.08,
    profile: 'smooth', rough: 0, roughScale: s * 0.03, seed: 1, mode: 'add', amount: s * 0.03,
  };
  const out = { ...base, ...(SHAPE_PRESETS.find(p => p.id === preset) ?? SHAPE_PRESETS[0]).make(s) };
  if (out.kind === 'line') { out.x = w / 2 - s * 0.15; out.x2 = w / 2 + s * 0.15; }
  return out;
}

/** The geometry alone (what the strength field depends on). */
export function geoOf(s: Shape): ShapeGeo {
  const { mode: _m, amount: _a, fx: _f, ...geo } = s;
  return geo;
}

/** The geometry of a shape's area: without the heights along a line, which do not change where it is. */
export function areaOf<T extends ShapeGeo>(s: T): T {
  if (!s.ph && !s.pl) return s;
  const { ph: _h, pl: _l, ...rest } = s;
  return rest as T;
}

/** Limits of the factors a point of a line can have. */
export const PT_WIDTH: [number, number] = [0.1, 4], PT_HEIGHT: [number, number] = [0, 4];

/** How many points a line has: its two ends and its bend points. */
export const linePoints = (s: ShapeGeo) => (s.pts?.length ?? 0) / 2 + 2;

/** What every point of a line has of its own: width and height factors (1 where none is set) and a level offset in metres (0). */
export interface PointScales { w: number[]; h: number[]; l: number[] }
export function pointScales(s: ShapeGeo): PointScales {
  const n = linePoints(s), get = (a: number[] | undefined, lo: number, hi: number, def: number) =>
    Array.from({ length: n }, (_v, i) => { const v = a?.[i]; return typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; });
  return { w: get(s.pw, PT_WIDTH[0], PT_WIDTH[1], 1), h: get(s.ph, PT_HEIGHT[0], PT_HEIGHT[1], 1), l: get(s.pl, -Infinity, Infinity, 0) };
}

/** The line with these values at its points; a list that changes nothing is not stored. Empty lists clear them. */
export function withPointScales<T extends ShapeGeo>(s: T, sc: PointScales): T {
  const { pw: _w, ph: _h, pl: _l, ...rest } = s, out = rest as T;
  if (s.kind !== 'line') return out;
  if (sc.w.some(v => v !== 1)) out.pw = sc.w;
  if (sc.h.some(v => v !== 1)) out.ph = sc.h;
  if (sc.l.some(v => v !== 0)) out.pl = sc.l;
  return out;
}
/** A line with nothing of their own at its points. */
export const NO_SCALES: PointScales = { w: [], h: [], l: [] };

/** The line with one value of one point changed. */
export function setPointScale<T extends ShapeGeo>(s: T, which: 'w' | 'h' | 'l', i: number, v: number): T {
  const sc = pointScales(s);
  if (i < 0 || i >= sc.w.length) return s;
  const lim = which === 'w' ? PT_WIDTH : which === 'h' ? PT_HEIGHT : [-Infinity, Infinity];
  sc[which][i] = Math.min(lim[1], Math.max(lim[0], v));
  return withPointScales(s, sc);
}

/**
 * Values `ys` at positions `xs` (rising), read at `x`: a smooth curve through them that never
 * goes above or below the values around it (a monotone cubic), so a road that only climbs from
 * point to point only climbs in between too.
 */
function smoothThrough(xs: number[], ys: number[]): (x: number) => number {
  const n = xs.length, d: number[] = [], m: number[] = new Array(n).fill(0);
  for (let k = 0; k < n - 1; k++) d.push((ys[k + 1] - ys[k]) / Math.max(1e-9, xs[k + 1] - xs[k]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let k = 1; k < n - 1; k++) m[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2;
  for (let k = 0; k < n - 1; k++) {
    if (d[k] === 0) { m[k] = m[k + 1] = 0; continue; }
    const a = m[k] / d[k], b = m[k + 1] / d[k], q = a * a + b * b;
    if (q > 9) { const tau = 3 / Math.sqrt(q); m[k] = tau * a * d[k]; m[k + 1] = tau * b * d[k]; }
  }
  return x => {
    let k = 0;
    while (k < n - 2 && x > xs[k + 1]) k++;
    const hx = Math.max(1e-9, xs[k + 1] - xs[k]), t = Math.min(1, Math.max(0, (x - xs[k]) / hx)), t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * hx * m[k] + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * hx * m[k + 1];
  };
}

/**
 * The factors along the path of a line: one width and one height for every point of shapePath(s),
 * and one level offset, or null if the line is the same all along. Each runs through the line's
 * points as one smooth curve that never overshoots them: a ridge that only narrows or drops from
 * point to point only narrows or drops in between, without a step at each point. A straight line
 * with only its two ends changes evenly.
 */
export function pathScales(s: ShapeGeo, path: ArrayLike<number>): { w: Float32Array; h: Float32Array; l: Float32Array; maxW: number } | null {
  if (s.kind !== 'line' || (!s.pw && !s.ph && !s.pl)) return null;
  const sc = pointScales(s), n = sc.w.length, m = path.length / 2;
  const w = new Float32Array(m).fill(1), h = new Float32Array(m).fill(1), l = new Float32Array(m), per = n > 2 ? SPAN_STEPS : 1;
  // they follow the distance along the path, so a taper or a slope is even where the points are unevenly spaced
  const run = new Float64Array(m);
  for (let j = 1; j < m; j++) run[j] = run[j - 1] + Math.hypot(path[2 * j] - path[2 * j - 2], path[2 * j + 1] - path[2 * j - 1]);
  const xs = sc.l.map((_v, i) => run[Math.min(m - 1, i * per)]);
  for (const [on, ys, out] of [[s.pw, sc.w, w], [s.ph, sc.h, h], [s.pl, sc.l, l]] as const) {
    if (!on) continue;
    const at = smoothThrough(xs, ys);
    for (let j = 0; j < m; j++) out[j] = at(run[j]);
  }
  return { w, h, l, maxW: Math.max(...sc.w) };
}

/**
 * Where (px, py) lies across a line whose width changes along it: how far through the fade (0 or
 * less on the flat top, 1 at the end of the falloff), and on which piece of the path, how far
 * along it (`seg`, `u`: for reading the height or level there with `along`). Every piece of the
 * path is as wide as the factors at its two ends say; the piece that reaches furthest counts.
 */
export function scaledFade(path: ArrayLike<number>, sc: { w: ArrayLike<number> }, r: number, F: number, px: number, py: number, only?: ArrayLike<number>, count = only ? only.length : path.length / 2 - 1): { t: number; seg: number; u: number } {
  let best = Infinity, bs = 0, bu = 0;
  for (let k = 0; k < count; k++) {
    const i = only ? only[k] : k, ax = path[2 * i], ay = path[2 * i + 1], vx = path[2 * i + 2] - ax, vy = path[2 * i + 3] - ay, L2 = vx * vx + vy * vy;
    const u = L2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * vx + (py - ay) * vy) / L2)) : 0;
    const w = sc.w[i] + (sc.w[i + 1] - sc.w[i]) * u, t = (Math.hypot(px - ax - vx * u, py - ay - vy * u) - r * w) / (F * w);
    if (t < best) { best = t; bs = i; bu = u; }
  }
  return { t: best, seg: bs, u: bu };
}
/** A value given per point of a path, read `u` of the way along piece `seg`. */
export const along = (v: ArrayLike<number>, seg: number, u: number) => v[seg] + (v[seg + 1] - v[seg]) * u;

/** The shape moved by (dx, dy) metres. */
export function moveShape<T extends ShapeGeo>(s: T, dx: number, dy: number): T {
  return { ...s, x: s.x + dx, y: s.y + dy, x2: s.x2 + dx, y2: s.y2 + dy, ...(s.pts ? { pts: s.pts.map((v, i) => v + (i % 2 ? dy : dx)) } : {}) };
}

/** Straight pieces a line's curve is cut into between two of its points. */
export const SPAN_STEPS = 16;

/**
 * The path of a line as a row of points (x, y, x, y, …): its two ends if it is straight, else a
 * smooth curve through its start, its bend points and its end, SPAN_STEPS pieces between each two.
 * For a drawn outline: the closed curve through its points, ending where it starts (nothing if it
 * has fewer than three points).
 * The curve is a centripetal Catmull-Rom spline: it passes through every point and does not loop
 * or overshoot where points lie close together.
 */
export function shapePath(s: ShapeGeo): number[] {
  const closed = s.kind === 'poly';
  const P = closed ? s.pts ?? [] : [s.x, s.y, ...(s.pts ?? []), s.x2, s.y2], n = P.length / 2;
  if (n < 3) return closed ? [] : P;
  const w = (i: number) => ((i % n) + n) % n;
  const X = (i: number) => (closed ? P[2 * w(i)] : i < 0 ? 2 * P[0] - P[2] : i >= n ? 2 * P[2 * n - 2] - P[2 * n - 4] : P[2 * i]);
  const Y = (i: number) => (closed ? P[2 * w(i) + 1] : i < 0 ? 2 * P[1] - P[3] : i >= n ? 2 * P[2 * n - 1] - P[2 * n - 3] : P[2 * i + 1]);
  const knot = (i: number, j: number) => Math.max(1e-6, Math.sqrt(Math.hypot(X(j) - X(i), Y(j) - Y(i))));
  const out = [P[0], P[1]];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const t1 = knot(i - 1, i), t2 = t1 + knot(i, i + 1), t3 = t2 + knot(i + 1, i + 2);
    const x0 = X(i - 1), y0 = Y(i - 1), x1 = X(i), y1 = Y(i), x2 = X(i + 1), y2 = Y(i + 1), x3 = X(i + 2), y3 = Y(i + 2);
    for (let k = 1; k <= SPAN_STEPS; k++) {
      if (k === SPAN_STEPS) { out.push(x2, y2); break; }
      const t = t1 + ((t2 - t1) * k) / SPAN_STEPS;
      const a1 = (t1 - t) / t1, a2 = (t2 - t) / (t2 - t1), a3 = (t3 - t) / (t3 - t2), b1 = (t2 - t) / t2, b2 = (t3 - t) / (t3 - t1);
      const ax = a1 * x0 + (1 - a1) * x1, ay = a1 * y0 + (1 - a1) * y1;
      const bx = a2 * x1 + (1 - a2) * x2, by = a2 * y1 + (1 - a2) * y2;
      const cx = a3 * x2 + (1 - a3) * x3, cy = a3 * y2 + (1 - a3) * y3;
      const dx = b1 * ax + (1 - b1) * bx, dy = b1 * ay + (1 - b1) * by, ex = b2 * bx + (1 - b2) * cx, ey = b2 * by + (1 - b2) * cy;
      out.push(a2 * dx + (1 - a2) * ex, a2 * dy + (1 - a2) * ey);
    }
  }
  return out;
}

/**
 * The point of a path nearest to (px, py): its distance, and the piece it lies on. `only` limits
 * the search to the first `count` pieces listed in it.
 */
export function pathNearest(path: ArrayLike<number>, px: number, py: number, only?: ArrayLike<number>, count = only ? only.length : path.length / 2 - 1): { d: number; seg: number } {
  let best = Infinity, seg = 0;
  for (let k = 0; k < count; k++) {
    const i = only ? only[k] : k, ax = path[2 * i], ay = path[2 * i + 1], vx = path[2 * i + 2] - ax, vy = path[2 * i + 3] - ay, L2 = vx * vx + vy * vy;
    const u = L2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * vx + (py - ay) * vy) / L2)) : 0;
    const dx = px - ax - vx * u, dy = py - ay - vy * u, d2 = dx * dx + dy * dy;
    if (d2 < best) { best = d2; seg = i; }
  }
  return { d: Math.sqrt(best), seg };
}

/** Whether (px, py) lies inside a closed path (one that ends where it starts). */
export function insidePath(path: ArrayLike<number>, px: number, py: number): boolean {
  let in_ = false;
  for (let i = 0; i + 3 < path.length; i += 2) {
    const ay = path[i + 1], by = path[i + 3];
    if ((ay <= py) !== (by <= py) && path[i] + ((py - ay) / (by - ay)) * (path[i + 2] - path[i]) < px) in_ = !in_;
  }
  return in_;
}

/** The middle of the area inside a closed path. */
export function pathCentre(path: ArrayLike<number>): [number, number] {
  let a = 0, cx = 0, cy = 0, sx = 0, sy = 0;
  const n = path.length / 2 - 1;
  for (let i = 0; i < n; i++) {
    const k = path[2 * i] * path[2 * i + 3] - path[2 * i + 2] * path[2 * i + 1];
    a += k; cx += (path[2 * i] + path[2 * i + 2]) * k; cy += (path[2 * i + 1] + path[2 * i + 3]) * k;
    sx += path[2 * i]; sy += path[2 * i + 1];
  }
  return Math.abs(a) > 1e-9 ? [cx / (3 * a), cy / (3 * a)] : n > 0 ? [sx / n, sy / n] : [0, 0];
}

/** The point half way along a path, and the direction the path runs there (a unit vector). */
export function pathMid(path: ArrayLike<number>): { x: number; y: number; tx: number; ty: number } {
  const n = path.length / 2 - 1;
  let total = 0;
  for (let i = 0; i < n; i++) total += Math.hypot(path[2 * i + 2] - path[2 * i], path[2 * i + 3] - path[2 * i + 1]);
  let run = 0;
  for (let i = 0; i < n; i++) {
    const vx = path[2 * i + 2] - path[2 * i], vy = path[2 * i + 3] - path[2 * i + 1], L = Math.hypot(vx, vy);
    if (L > 0 && (run + L >= total / 2 || i === n - 1)) {
      const u = Math.min(1, (total / 2 - run) / L);
      return { x: path[2 * i] + vx * u, y: path[2 * i + 1] + vy * u, tx: vx / L, ty: vy / L };
    }
    run += L;
  }
  return { x: path[0], y: path[1], tx: 1, ty: 0 };
}

/** Texels the shape can change, on a field `w` × `h` texels of `cell` metres (inclusive), or null if it lies outside. */
export function shapeBounds(s: ShapeGeo, cell: number, w: number, h: number): Rect | null {
  const fade = s.falloff * (1 + Math.max(0, s.rough));
  // a line reaches as far as its widest point
  const wide = s.kind === 'line' && s.pw ? Math.max(1, ...pointScales(s).w) : 1;
  const e = ((s.kind === 'poly' ? 0 : s.kind === 'line' ? Math.abs(s.rx) : Math.hypot(s.rx, s.ry)) + fade) * wide;
  let xa = s.x, xb = s.x, ya = s.y, yb = s.y;
  if (s.kind === 'line' || s.kind === 'poly') {
    const p = shapePath(s);
    if (!p.length) return null;
    xa = xb = p[0]; ya = yb = p[1];
    for (let i = 0; i < p.length; i += 2) { xa = Math.min(xa, p[i]); xb = Math.max(xb, p[i]); ya = Math.min(ya, p[i + 1]); yb = Math.max(yb, p[i + 1]); }
  }
  const x0 = Math.max(0, Math.floor((xa - e) / cell)), x1 = Math.min(w - 1, Math.ceil((xb + e) / cell));
  const y0 = Math.max(0, Math.floor((ya - e) / cell)), y1 = Math.min(h - 1, Math.ceil((yb + e) / cell));
  return x1 < x0 || y1 < y0 ? null : { x0, y0, x1, y1 };
}

export const PROFILE_FN: Record<Profile, (s: number) => number> = {
  smooth: s => s * s * (3 - 2 * s),
  linear: s => s,
  round: s => Math.sqrt(1 - (1 - s) * (1 - s)),
  sharp: s => s * s,
  cliff: s => { const t = Math.min(1, s / 0.3); return t * t * (3 - 2 * t); },
  trough: s => 1 - (1 - s) * (1 - s) * (1 - s),
  terraced: s => { const n = s * 4, f = n - Math.floor(n), t = Math.min(1, Math.max(0, (f - 0.5) / 0.4)); return Math.min(1, (Math.floor(n) + t * t * (3 - 2 * t)) / 4); },
};

/**
 * How far a point is through the fade: 0 or less inside the footprint, 1 or more beyond the
 * falloff. `px`, `py` in metres.
 */
export function fadeAt(s: ShapeGeo, px: number, py: number): number {
  const F = Math.max(1e-6, s.falloff);
  if (s.kind === 'line') {
    const p = shapePath(s), sc = pathScales(s, p);
    return sc ? scaledFade(p, sc, Math.abs(s.rx), F, px, py).t : (pathNearest(p, px, py).d - Math.abs(s.rx)) / F;
  }
  if (s.kind === 'poly') {
    const p = shapePath(s), d = pathNearest(p, px, py).d;
    return (insidePath(p, px, py) ? -d : d) / F;
  }
  const a = (s.rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
  const dx = px - s.x, dy = py - s.y, u = dx * c + dy * sn, v = -dx * sn + dy * c;
  const rx = Math.max(1e-6, Math.abs(s.rx)), ry = Math.max(1e-6, Math.abs(s.ry));
  if (s.kind === 'rect') {
    // distance to a box, with corners that round off as the fade widens
    const qx = Math.abs(u) - rx, qy = Math.abs(v) - ry;
    return (Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0)) / F;
  }
  const inner = Math.hypot(u / rx, v / ry);
  if (inner <= 1) return inner - 1;
  // outside: the point lies on the ellipse grown by t × falloff. Find t (it only shrinks as t grows).
  let lo = 0, hi = 3;
  if (Math.hypot(u / (rx + hi * F), v / (ry + hi * F)) >= 1) return hi;
  for (let k = 0; k < 16; k++) {
    const t = (lo + hi) / 2;
    if (Math.hypot(u / (rx + t * F), v / (ry + t * F)) > 1) lo = t; else hi = t;
  }
  return (lo + hi) / 2;
}

const RIMS = new Map<string, number[]>();
/**
 * Points (x, y in metres, one after the other) along the end of a shape's falloff: its outer
 * outline, without the roughness. Read off the fade on a coarse grid, so it works for every kind
 * of shape; kept for the last shapes asked for.
 */
export function rimPoints(s: ShapeGeo): number[] {
  const { ph: _h, pl: _l, rough: _r, roughScale: _rs, seed: _s, profile: _p, ...g } = s, key = JSON.stringify(g);
  const had = RIMS.get(key);
  if (had) return had;
  const geo = { ...s, rough: 0 }, pts: number[] = [];
  const wide = s.kind === 'line' && s.pw ? Math.max(1, ...pointScales(s).w) : 1;
  const e = ((s.kind === 'poly' ? 0 : s.kind === 'line' ? Math.abs(s.rx) : Math.hypot(s.rx, s.ry)) + s.falloff) * wide;
  let xa = s.x, xb = s.x, ya = s.y, yb = s.y;
  if (s.kind === 'line' || s.kind === 'poly') {
    const p = shapePath(s);
    for (let i = 0; i < p.length; i += 2) { xa = Math.min(xa, p[i]); xb = Math.max(xb, p[i]); ya = Math.min(ya, p[i + 1]); yb = Math.max(yb, p[i + 1]); }
  }
  xa -= e; xb += e; ya -= e; yb += e;
  const N = 64, step = Math.max(1e-6, Math.max(xb - xa, yb - ya) / N), nx = Math.ceil((xb - xa) / step) + 3, ny = Math.ceil((yb - ya) / step) + 3;
  const inside = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (fadeAt(geo, xa + (i - 1) * step, ya + (j - 1) * step) < 1) inside[j * nx + i] = 1;
  // the outermost grid points still inside
  for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const k = j * nx + i;
    if (inside[k] && !(inside[k - 1] && inside[k + 1] && inside[k - nx] && inside[k + nx])) pts.push(xa + (i - 1) * step, ya + (j - 1) * step);
  }
  if (!pts.length) pts.push(s.x, s.y);
  if (RIMS.size >= 64) RIMS.delete(RIMS.keys().next().value!);
  RIMS.set(key, pts);
  return pts;
}

/**
 * Strength of the shape (0..1) over a window of the field. With `heights`, a line's strength is
 * also multiplied by its height factor along it (`ph`), so it can be more than 1. With 'level',
 * the field is instead how far above the line's level each texel it reaches is pulled to (`pl`),
 * as a fraction of the height range.
 */
export function shapeField(s: ShapeGeo, c: Ctx, heights: boolean | 'level' = false): Float32Array {
  const out = new Float32Array(c.w * c.h), ox = c.ox ?? 0, oy = c.oy ?? 0, cell = c.cell;
  const b = shapeBounds(s, cell, c.fw ?? c.w, c.fh ?? c.h);
  if (!b) return out;
  const x0 = Math.max(0, b.x0 - ox), x1 = Math.min(c.w - 1, b.x1 - ox), y0 = Math.max(0, b.y0 - oy), y1 = Math.min(c.h - 1, b.y1 - oy);
  if (x1 < x0 || y1 < y0) return out;
  const prof = PROFILE_FN[s.profile] ?? PROFILE_FN.smooth, rough = Math.max(0, s.rough), rs = Math.max(cell, s.roughScale);
  const o = { octaves: 4, lacunarity: 2.03, gain: 0.5, seed: s.seed, kind: 'fbm' as const };
  const put = (x: number, y: number, px: number, py: number, t: number, gain = 1) => {
    if (t >= 1 + rough) return;
    if (rough > 0) t += (fractal(px / rs, py / rs, o) - 0.5) * 2 * rough;
    if (t < 1) out[y * c.w + x] = (t <= 0 ? 1 : prof(1 - t)) * gain;
  };
  if (heights === 'level' && !(s.kind === 'line' && s.pl)) return out;
  if (s.kind === 'line' || s.kind === 'poly') {
    // a curve is many straight pieces: work in tiles, each looking only at the pieces that can reach it
    const closed = s.kind === 'poly', path = shapePath(s), segs = path.length / 2 - 1;
    if (segs < 1) return out;
    const near = new Int32Array(segs);
    const sc = pathScales(s, path), level = heights === 'level', range = Math.max(1e-9, c.range);
    const F = Math.max(1e-6, s.falloff), r = closed ? 0 : Math.abs(s.rx), T = 16, reach = (r + F * (1 + rough)) * (sc ? Math.max(1, sc.maxW) : 1) + Math.SQRT1_2 * T * cell;
    // an outline: where it crosses each row of texels, so a texel knows whether it is inside by counting crossings to its left
    const rows: number[][] = [];
    if (closed) for (let y = y0; y <= y1; y++) {
      const py = (y + oy) * cell, xs: number[] = [];
      for (let i = 0; i < segs; i++) {
        const ay = path[2 * i + 1], by = path[2 * i + 3];
        if ((ay <= py) !== (by <= py)) xs.push(path[2 * i] + ((py - ay) / (by - ay)) * (path[2 * i + 2] - path[2 * i]));
      }
      rows.push(xs);
    }
    const inside = (y: number, px: number) => { const xs = rows[y - y0]; let k = 0; for (let i = 0; i < xs.length; i++) if (xs[i] < px) k++; return (k & 1) === 1; };
    for (let ty = y0; ty <= y1; ty += T) for (let tx = x0; tx <= x1; tx += T) {
      const mx = (tx + ox + T / 2) * cell, my = (ty + oy + T / 2) * cell;
      let n = 0;
      for (let i = 0; i < segs; i++) {
        const ax = path[2 * i], ay = path[2 * i + 1], vx = path[2 * i + 2] - ax, vy = path[2 * i + 3] - ay, L2 = vx * vx + vy * vy;
        const u = L2 > 0 ? Math.min(1, Math.max(0, ((mx - ax) * vx + (my - ay) * vy) / L2)) : 0;
        if (Math.hypot(mx - ax - vx * u, my - ay - vy * u) <= reach) near[n++] = i;
      }
      const ye = Math.min(y1, ty + T - 1), xe = Math.min(x1, tx + T - 1);
      if (!n) {
        // far from the outline: deep inside it, or outside
        if (closed) for (let y = ty; y <= ye; y++) for (let x = tx; x <= xe; x++) if (inside(y, (x + ox) * cell)) out[y * c.w + x] = 1;
        continue;
      }
      for (let y = ty; y <= ye; y++) for (let x = tx; x <= xe; x++) {
        const px = (x + ox) * cell, py = (y + oy) * cell;
        if (sc) {
          const f = scaledFade(path, sc, r, F, px, py, near, n);
          // the level is wanted wherever the area can reach, however its rough edge falls
          if (level) { if (f.t < 1 + rough) out[y * c.w + x] = along(sc.l, f.seg, f.u) / range; } else put(x, y, px, py, f.t, heights ? along(sc.h, f.seg, f.u) : 1);
          continue;
        }
        const d = pathNearest(path, px, py, near, n).d;
        put(x, y, px, py, (closed ? (inside(y, px) ? -d : d) : d - r) / F);
      }
    }
    return out;
  }
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const px = (x + ox) * cell, py = (y + oy) * cell;
    put(x, y, px, py, fadeAt(s, px, py));
  }
  return out;
}

/**
 * A drawn stroke (x, y, x, y, …) reduced to the few points a line needs to follow it: no point of
 * the stroke ends up further than `tol` metres from the straight run between the points kept, and
 * at most `max` points are kept.
 */
export function simplifyStroke(raw: ArrayLike<number>, tol: number, max = 24): number[] {
  const n = raw.length / 2;
  if (n < 3) return Array.from(raw);
  for (;; tol *= 1.5) {
    const keep = new Uint8Array(n), todo: [number, number][] = [[0, n - 1]];
    keep[0] = keep[n - 1] = 1;
    let kept = 2;
    while (todo.length) {
      const [a, b] = todo.pop()!, ends = [raw[2 * a], raw[2 * a + 1], raw[2 * b], raw[2 * b + 1]];
      let far = -1, fd = tol;
      for (let i = a + 1; i < b; i++) { const d = pathNearest(ends, raw[2 * i], raw[2 * i + 1]).d; if (d > fd) { fd = d; far = i; } }
      if (far >= 0) { keep[far] = 1; kept++; todo.push([a, far], [far, b]); }
    }
    if (kept > max) continue;
    const out: number[] = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(raw[2 * i], raw[2 * i + 1]);
    return out;
  }
}
