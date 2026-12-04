// Handles on the canvas for the selected shape layer: drag the centre to move it, the handles on
// its outline to size and turn it, the one on the dashed outline to widen its falloff. Works in
// the 2D and the 3D view, because every point goes through the renderer's project() and pick().
//
// A line (ridge) can follow a curve: drag the line itself to bend it through a new point,
// double-click a point to take it out again, or draw the whole path freehand (armDraw).
// Any other shape can be given a drawn outline the same way: a closed curve through its points.
// Clicking a point of a line selects it: the layer panel then shows that point's own width and
// height, and a handle on the dashed outline beside the point drags its width.

import type { App } from '../app';
import { NO_SCALES, SPAN_STEPS, shapeField, insidePath, linePoints, moveShape, pathCentre, pathMid, pathNearest, pathScales, pointScales, scaledFade, setPointScale, shapePath, simplifyStroke, withPointScales, type ShapeGeo } from '../core/shapes';
import { toast } from './dom';
import { editShapeNode, selectedShapeNode } from './nodes';

/** 'p3' is the fourth bend point of a line; 'line' the line itself; 'w2' the width of the line's third point. */
type Handle = 'move' | 'rx' | 'ry' | 'falloff' | 'a' | 'b' | 'line' | `p${number}` | `w${number}`;
const TIP: Record<string, string> = {
  move: 'Drag to move', rx: 'Drag to resize and turn', ry: 'Drag to resize', falloff: 'Drag to widen or narrow the falloff',
  a: 'Drag this end; click to set its own width and height or level', b: 'Drag this end; click to set its own width and height or level', line: 'Drag to bend the line here',
  p: 'Drag to bend the line; click to set its own width and height or level; double-click to remove this point', w: 'Drag to make the line wider or narrower at this point',
  outline: 'Drag to add a point to the outline here', op: 'Drag to reshape the outline; double-click to remove this point',
};

/** Unit vectors of the shape's own axes, in metres space. */
function axes(s: ShapeGeo): [[number, number], [number, number]] {
  if (s.kind === 'line') {
    const vx = s.x2 - s.x, vy = s.y2 - s.y, L = Math.hypot(vx, vy) || 1;
    return [[vx / L, vy / L], [-vy / L, vx / L]];
  }
  const a = (s.rot * Math.PI) / 180;
  return [[Math.cos(a), Math.sin(a)], [-Math.sin(a), Math.cos(a)]];
}
const centre = (s: ShapeGeo): [number, number] => (s.kind === 'poly' ? pathCentre(shapePath(s)) : s.kind === 'line' ? [(s.x + s.x2) / 2, (s.y + s.y2) / 2] : [s.x, s.y]);

/** A point on a drawn outline between two of its points, and the direction pointing out of the shape there. */
function outlineSide(path: number[]): { x: number; y: number; nx: number; ny: number } {
  const i = Math.min(path.length / 2 - 2, SPAN_STEPS / 2), x = path[2 * i], y = path[2 * i + 1];
  const vx = path[2 * i + 2] - path[2 * i - 2], vy = path[2 * i + 3] - path[2 * i - 1], L = Math.hypot(vx, vy) || 1;
  let nx = vy / L, ny = -vx / L;
  const e = Math.max(1e-3, L * 0.01);
  if (insidePath(path, x + nx * e, y + ny * e)) { nx = -nx; ny = -ny; }
  return { x, y, nx, ny };
}

/** A drawn outline grown by `r` metres. */
function grownOutline(path: number[], r: number): [number, number][] {
  const n = path.length / 2 - 1, pts: [number, number][] = [];
  if (n < 3) return pts;
  // which way round it was drawn decides which side is out
  let area = 0;
  for (let i = 0; i < n; i++) area += path[2 * i] * path[2 * i + 3] - path[2 * i + 2] * path[2 * i + 1];
  const sign = area > 0 ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const a = (i + n - 1) % n, b = (i + 1) % n, vx = path[2 * b] - path[2 * a], vy = path[2 * b + 1] - path[2 * a + 1], L = Math.hypot(vx, vy) || 1;
    const x = path[2 * i] + (vy / L) * r * sign, y = path[2 * i + 1] - (vx / L) * r * sign;
    // in a hollow of the outline the grown one folds back over itself: keep only what lies on the real edge
    if (r <= 0 || pathNearest(path, x, y).d >= r * 0.985) pts.push([x, y]);
  }
  return pts;
}
/** Which point of a line a handle moves (0 = its start), or -1. */
const pointOf = (h: string, s: ShapeGeo) => (h === 'a' ? 0 : h === 'b' ? linePoints(s) - 1 : /^p\d+$/.test(h) ? Number(h.slice(1)) + 1 : -1);
/** Where point `i` of a line is, in metres. */
export const pointAt = (s: ShapeGeo, i: number): [number, number] => (i <= 0 ? [s.x, s.y] : i >= linePoints(s) - 1 ? [s.x2, s.y2] : [s.pts![2 * i - 2], s.pts![2 * i - 1]]);
/** The width factor of a line where its path comes nearest to (x, y). */
function widthNear(s: ShapeGeo, path: number[], x: number, y: number): number {
  const sc = pathScales(s, path);
  return sc ? sc.w[pathNearest(path, x, y).seg] : 1;
}

const bent = (s: ShapeGeo) => s.kind === 'line' && !!s.pts?.length;

/** Outline of a line that is as wide all along, grown to `r` metres from its path: both sides and round ends. */
function curveOutline(path: number[], r: number): [number, number][] {
  const n = path.length / 2, pts: [number, number][] = [], N = 10;
  // direction of the path at point i, across its two neighbours
  const dir = (i: number): [number, number] => {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1), vx = path[2 * b] - path[2 * a], vy = path[2 * b + 1] - path[2 * a + 1], L = Math.hypot(vx, vy) || 1;
    return [vx / L, vy / L];
  };
  // on the inside of a bend the offset folds back over itself: keep only what lies on the real outline
  const add = (x: number, y: number) => { if (pathNearest(path, x, y).d >= r * 0.985) pts.push([x, y]); };
  const cap = (i: number, sign: number) => {
    const [tx, ty] = dir(i), a0 = Math.atan2(ty, tx) + (sign > 0 ? -Math.PI / 2 : Math.PI / 2);
    for (let k = 0; k <= N; k++) { const a = a0 + (Math.PI * k) / N; pts.push([path[2 * i] + Math.cos(a) * r, path[2 * i + 1] + Math.sin(a) * r]); }
  };
  for (let i = 1; i < n - 1; i++) { const [tx, ty] = dir(i); add(path[2 * i] + ty * r, path[2 * i + 1] - tx * r); }
  cap(n - 1, 1);
  for (let i = n - 2; i > 0; i--) { const [tx, ty] = dir(i); add(path[2 * i] - ty * r, path[2 * i + 1] + tx * r); }
  cap(0, -1);
  return pts;
}

/**
 * Outline of a line whose width changes along it, grown to `r0` metres (times its width factors)
 * from its path: one closed ring, or several where parts of it do not touch.
 *
 * The outline is read off the line's own strength field (core/shapes.ts), drawn coarsely, as the
 * contour where that field crosses one height. So it is what the terrain gets, however much wider
 * one point is than the next: where a wide part swallows a narrow one there is one outline around both.
 */
function scaledOutline(s: ShapeGeo, r0: number): [number, number][][] {
  const path = shapePath(s), sc = pathScales(s, path);
  if (!sc || r0 <= 0 || path.length < 4) return [];
  // a cone of strength over the line that is 1 on its path and LEVEL where the outline runs
  const LEVEL = 0.2, F = r0 / (1 - LEVEL), reach = F * Math.max(1, sc.maxW);
  let xa = Infinity, xb = -Infinity, ya = Infinity, yb = -Infinity;
  for (let i = 0; i < path.length; i += 2) { xa = Math.min(xa, path[i]); xb = Math.max(xb, path[i]); ya = Math.min(ya, path[i + 1]); yb = Math.max(yb, path[i + 1]); }
  // fine enough for the narrowest part of the line to show, coarse enough to redraw while dragging
  const N = 320, cell = Math.max(xb - xa + 2 * reach, yb - ya + 2 * reach) / N, pad = reach + 2 * cell;
  const ox = xa - pad, oy = ya - pad, nx = Math.ceil((xb - xa + 2 * pad) / cell) + 1, ny = Math.ceil((yb - ya + 2 * pad) / cell) + 1;
  const { ph: _h, pl: _l, ...plain } = s;
  const f = shapeField({ ...moveShape(plain, -ox, -oy), rx: 0, falloff: F, profile: 'linear', rough: 0 }, { w: nx, h: ny, cell, range: 1 });
  // marching squares: where the field crosses LEVEL on the edges of each square, joined across the square
  const at = new Map<number, [number, number]>(), next = new Map<number, number[]>();
  const cross = (i: number, j: number, down: boolean): number => {
    const id = 2 * (j * nx + i) + (down ? 1 : 0);
    if (!at.has(id)) {
      const a = f[j * nx + i], b = down ? f[(j + 1) * nx + i] : f[j * nx + i + 1], u = (LEVEL - a) / (b - a);
      at.set(id, [ox + (i + (down ? 0 : u)) * cell, oy + (j + (down ? u : 0)) * cell]);
    }
    return id;
  };
  const link = (a: number, b: number) => { (next.get(a) ?? next.set(a, []).get(a)!).push(b); (next.get(b) ?? next.set(b, []).get(b)!).push(a); };
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const a = f[j * nx + i] > LEVEL, b = f[j * nx + i + 1] > LEVEL, c = f[(j + 1) * nx + i + 1] > LEVEL, d = f[(j + 1) * nx + i] > LEVEL;
    if (a === b && b === c && c === d) continue;
    const top = a !== b ? cross(i, j, false) : -1, right = b !== c ? cross(i + 1, j, true) : -1, bottom = c !== d ? cross(i, j + 1, false) : -1, left = d !== a ? cross(i, j, true) : -1;
    const e = [top, right, bottom, left].filter(x => x >= 0);
    if (e.length === 2) link(e[0], e[1]);
    else if (a) { link(top, right); link(bottom, left); } else { link(top, left); link(right, bottom); }
  }
  const rings: [number, number][][] = [], seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const ring: [number, number][] = [];
    let prev = -1, cur = start, last: [number, number] | null = null;
    while (!seen.has(cur)) {
      seen.add(cur);
      // a point every cell and a half is plenty for a smooth line
      const p = at.get(cur)!;
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > cell * 1.5) { ring.push(p); last = p; }
      const n = next.get(cur)!, to = n[0] !== prev ? n[0] : n[1];
      if (to === undefined) break;
      prev = cur; cur = to;
    }
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}

/** The outlines of the selected shape at `grow` metres from its footprint: kept while the shape does not change, as the view redraws often. */
const kept = new Map<number, { key: string; rings: [number, number][][] }>();
function outlines(s: ShapeGeo, grow: number, slot: number): [number, number][][] {
  if (!(s.kind === 'line' && s.pw)) return [outline(s, grow)];
  const key = JSON.stringify([s.x, s.y, s.x2, s.y2, s.pts, s.pw, s.rx, grow]), have = kept.get(slot);
  if (have?.key === key) return have.rings;
  const rings = scaledOutline(s, Math.abs(s.rx) + grow);
  kept.set(slot, { key, rings });
  return rings;
}

/** Outline of the shape grown by `grow` metres, as points in metres. */
function outline(s: ShapeGeo, grow: number): [number, number][] {
  const [ax, ay] = axes(s), pts: [number, number][] = [];
  const at = (cx: number, cy: number, u: number, v: number) => pts.push([cx + ax[0] * u + ay[0] * v, cy + ax[1] * u + ay[1] * v]);
  if (s.kind === 'poly') return grownOutline(shapePath(s), grow);
  if (bent(s)) return curveOutline(shapePath(s), Math.abs(s.rx) + grow);
  if (s.kind === 'line') {
    const r = Math.abs(s.rx) + grow, N = 14;
    for (let k = 0; k <= N; k++) { const a = -Math.PI / 2 + (Math.PI * k) / N; at(s.x2, s.y2, Math.cos(a) * r, Math.sin(a) * r); }
    for (let k = 0; k <= N; k++) { const a = Math.PI / 2 + (Math.PI * k) / N; at(s.x, s.y, Math.cos(a) * r, Math.sin(a) * r); }
    return pts;
  }
  const rx = Math.abs(s.rx), ry = Math.abs(s.ry);
  if (s.kind === 'ellipse') {
    for (let k = 0; k < 56; k++) { const a = (2 * Math.PI * k) / 56; at(s.x, s.y, Math.cos(a) * (rx + grow), Math.sin(a) * (ry + grow)); }
    return pts;
  }
  // a rectangle with corners rounded by the growth, each side in steps so it follows the ground in 3D
  const corner = (cx: number, cy: number, from: number) => { for (let k = 0; k <= 6; k++) { const a = from + (Math.PI / 2) * (k / 6); at(s.x, s.y, cx + Math.cos(a) * grow, cy + Math.sin(a) * grow); } };
  const side = (x0: number, y0: number, x1: number, y1: number) => { for (let k = 1; k < 8; k++) at(s.x, s.y, x0 + ((x1 - x0) * k) / 8, y0 + ((y1 - y0) * k) / 8); };
  corner(rx, -ry, -Math.PI / 2); side(rx + grow, -ry, rx + grow, ry);
  corner(rx, ry, 0); side(rx, ry + grow, -rx, ry + grow);
  corner(-rx, ry, Math.PI / 2); side(-rx - grow, ry, -rx - grow, -ry);
  corner(-rx, -ry, Math.PI); side(-rx, -ry - grow, rx, -ry - grow);
  return pts;
}

/** Where each handle sits, in metres. */
function handles(s: ShapeGeo, sel = -1): [Handle, number, number][] {
  if (s.kind === 'poly') {
    const path = shapePath(s), pts = s.pts ?? [], out: [Handle, number, number][] = [];
    if (!path.length) return out;
    for (let i = 0; i < pts.length; i += 2) out.push([`p${i / 2}`, pts[i], pts[i + 1]]);
    const o = outlineSide(path), [mx, my] = pathCentre(path);
    out.push(['falloff', o.x + o.nx * s.falloff, o.y + o.ny * s.falloff], ['move', mx, my]);
    return out;
  }
  const [ax, ay] = axes(s), [cx, cy] = centre(s), rx = Math.abs(s.rx), ry = Math.abs(s.ry);
  if (s.kind === 'line') {
    // the middle of the path, and across it there
    const sp = shapePath(s), m = pathMid(sp), nx = -m.ty, ny = m.tx, out: [Handle, number, number][] = [];
    const pts = s.pts ?? [], wm = widthNear(s, sp, m.x, m.y);
    for (let i = 0; i < pts.length; i += 2) out.push([`p${i / 2}`, pts[i], pts[i + 1]]);
    out.push(['a', s.x, s.y], ['b', s.x2, s.y2], ['rx', m.x + nx * rx * wm, m.y + ny * rx * wm], ['falloff', m.x - nx * (rx + s.falloff) * wm, m.y - ny * (rx + s.falloff) * wm], ['move', m.x, m.y]);
    // the selected point: its own width, on the dashed outline beside it
    if (sel >= 0 && sel < linePoints(s) && rx + s.falloff > 0) {
      const j = Math.min(sp.length / 2 - 1, sel * (pts.length ? SPAN_STEPS : 1)), a = Math.max(0, j - 1), b = Math.min(sp.length / 2 - 1, j + 1);
      const vx = sp[2 * b] - sp[2 * a], vy = sp[2 * b + 1] - sp[2 * a + 1], L = Math.hypot(vx, vy) || 1, r = (rx + s.falloff) * pointScales(s).w[sel], [x, y] = pointAt(s, sel);
      // on the side where the outline really runs (in a bend the other side lies inside the line), and not on top of the falloff handle
      const sc = pathScales(s, sp), free = (k: number) => !sc || scaledFade(sp, sc, 0, rx + s.falloff, x - (vy / L) * r * k, y + (vx / L) * r * k).t >= 0.985;
      const taken = Math.hypot(x - (vy / L) * r - (m.x - nx * (rx + s.falloff) * wm), y + (vx / L) * r - (m.y - ny * (rx + s.falloff) * wm)) < r * 0.2;
      const side = (free(1) && !taken) || !free(-1) ? 1 : -1;
      out.push([`w${sel}`, x - (vy / L) * r * side, y + (vx / L) * r * side]);
    }
    return out;
  }
  return [
    ['move', cx, cy], ['rx', cx + ax[0] * rx, cy + ax[1] * rx], ['ry', cx + ay[0] * ry, cy + ay[1] * ry],
    ['falloff', cx - ax[0] * (rx + s.falloff), cy - ax[1] * (rx + s.falloff)],
  ];
}

/** Where in `pts` a point goes that is added where the curve was grabbed at (gx, gy). */
function insertAt(s0: ShapeGeo, gx: number, gy: number): number {
  const seg = pathNearest(shapePath(s0), gx, gy).seg;
  return s0.kind === 'poly' ? Math.floor(seg / SPAN_STEPS) + 1 : Math.floor(seg / (s0.pts?.length ? SPAN_STEPS : 1));
}

/** The shape after dragging a handle to (mx, my) metres. `s0` and (gx, gy) are the shape and pointer at the start. */
function dragged(h: Handle, s0: ShapeGeo, gx: number, gy: number, mx: number, my: number, minSize: number): ShapeGeo {
  if (h === 'move') return moveShape(s0, mx - gx, my - gy);
  const s = { ...s0 }, [ax, ay] = s0.kind === 'poly' ? [[1, 0], [0, 1]] : axes(s0), [cx, cy] = s0.kind === 'poly' ? [s0.x, s0.y] : centre(s0), dx = mx - cx, dy = my - cy;
  if (s.kind === 'line' || s.kind === 'poly') {
    // a curve is sized by how far the pointer is from its path, wherever along it
    const poly = s.kind === 'poly', d = () => pathNearest(shapePath(s0), mx, my).d;
    // where the line is wider or narrower than its setting, the handles follow: the setting is what is left
    const wn = poly ? 1 : widthNear(s0, shapePath(s0), mx, my);
    if (h === 'rx') { s.rx = Math.max(minSize, d() / wn); return s; }
    if (h === 'falloff') { s.falloff = poly ? (insidePath(shapePath(s0), mx, my) ? 0 : d()) : Math.max(0, d() / wn - Math.abs(s.rx)); return s; }
    if (h[0] === 'w') {
      const i = Number(h.slice(1)), [x, y] = pointAt(s0, i), full = Math.abs(s0.rx) + s0.falloff;
      return full > 0 ? setPointScale(s0, 'w', i, Math.round((Math.hypot(mx - x, my - y) / full) * 100) / 100) : s0;
    }
    if (h === 'line') {
      // a new point where the curve was grabbed, between the two points it lay between
      const at = insertAt(s0, gx, gy);
      s.pts = [...(s0.pts ?? [])];
      s.pts.splice(at * 2, 0, mx, my);
      if (!poly && (s0.pw || s0.ph || s0.pl)) {
        // the new point starts as wide and as high as the line was there
        const sp = shapePath(s0), ps = pathScales(s0, sp)!, j = pathNearest(sp, gx, gy).seg, sc = pointScales(s0);
        const vx = sp[2 * j + 2] - sp[2 * j], vy = sp[2 * j + 3] - sp[2 * j + 1], L2 = vx * vx + vy * vy;
        const u = L2 > 0 ? Math.min(1, Math.max(0, ((gx - sp[2 * j]) * vx + (gy - sp[2 * j + 1]) * vy) / L2)) : 0;
        sc.w.splice(at + 1, 0, Math.round((ps.w[j] + (ps.w[j + 1] - ps.w[j]) * u) * 100) / 100);
        sc.h.splice(at + 1, 0, Math.round((ps.h[j] + (ps.h[j + 1] - ps.h[j]) * u) * 100) / 100);
        sc.l.splice(at + 1, 0, Math.round((ps.l[j] + (ps.l[j + 1] - ps.l[j]) * u) * 10) / 10);
        return withPointScales(s, sc);
      }
      return s;
    }
    if (h[0] === 'p') { const i = Number(h.slice(1)); s.pts = [...(s0.pts ?? [])]; s.pts[2 * i] = mx; s.pts[2 * i + 1] = my; return s; }
  }
  switch (h) {
    case 'a': s.x = mx; s.y = my; break;
    case 'b': s.x2 = mx; s.y2 = my; break;
    case 'rx':
      s.rx = Math.max(minSize, Math.hypot(dx, dy)); s.rot = Math.round((Math.atan2(dy, dx) * 180) / Math.PI * 10) / 10;
      break;
    case 'ry': s.ry = Math.max(minSize, Math.abs(dx * ay[0] + dy * ay[1])); break;
    case 'falloff': s.falloff = Math.max(0, Math.abs(dx * ax[0] + dy * ax[1]) - Math.abs(s.rx)); break;
  }
  return s;
}

/** What the handles belong to: a shape layer, or the shape node selected in the node editor. */
interface Target { key: string; geo: ShapeGeo; locked: boolean; edit(next: ShapeGeo): void; commit(label: string): void }
function target(app: App): Target | null {
  const t = app.t;
  // in the Surface workspace only the areas of the selected surface can be moved
  if (!t || (app.ws !== 'sculpt' && !(t.active && app.surfLayer?.areas.includes(t.active.id)))) return null;
  const sn = selectedShapeNode();
  if (sn && t.layers.includes(sn.layer) && sn.layer.graph) {
    const { layer, node } = sn, before = layer.graph!;
    return { key: `${layer.id}:${node.id}`, geo: node.params as ShapeGeo, locked: layer.locked, edit: next => editShapeNode(app, layer, node.id, next), commit: label => app.commitGraph(layer, before, label) };
  }
  const l = t.active;
  if (!l?.shape || !l.visible) return null;
  const before = l.shape;
  return { key: l.id, geo: before, locked: l.locked, edit: next => app.editShape(l, { ...next, mode: l.shape!.mode, amount: l.shape!.amount, fx: l.shape!.fx }), commit: label => app.commitShape(l, before, label) };
}

/** The point of a line that is selected, to give it a width and height of its own. */
let picked: { key: string; i: number } | null = null;
/** Which point (0 = start) of the selected line is selected, or -1. */
export function selectedPoint(app: App): number {
  const tg = picked && target(app);
  return tg && tg.key === picked!.key && tg.geo.kind === 'line' && picked!.i < linePoints(tg.geo) ? picked!.i : -1;
}
/** Selects a point of the selected line (-1 = none) and shows its settings in the layer panel. */
export function selectPoint(app: App, i: number) {
  const tg = target(app), was = selectedPoint(app);
  picked = tg && i >= 0 ? { key: tg.key, i } : null;
  if (selectedPoint(app) !== was) app.refreshPanels();
}

/** Redraws the handles for the selected shape, or hides them. */
export function updateGizmo(app: App) {
  const svg = document.getElementById('gizmo');
  if (!svg) return;
  const t = app.t, s = target(app)?.geo;
  if (!t || !s) { if (svg.childElementCount) svg.replaceChildren(); drawn = ''; if (drawing) armDraw(app, false); return; }
  const box = svg.getBoundingClientRect();
  const scr = (mx: number, my: number): [number, number] | null => {
    const p = app.r.project(mx / t.cell, my / t.cell);
    return p ? [p[0] - box.left, p[1] - box.top] : null;
  };
  const path = (pts: [number, number][], close = true) => {
    const p = pts.map(q => scr(q[0], q[1]));
    if (!p.length || p.some(q => !q)) return '';
    return 'M' + p.map(q => `${q![0].toFixed(1)} ${q![1].toFixed(1)}`).join('L') + (close ? 'Z' : '');
  };
  const ring = (grow: number, slot: number) => outlines(s, grow, slot).map(r => path(r)).join('');
  let html = `<path class="gz-fall" d="${ring(s.falloff, 0)}"/><path class="gz-core" d="${ring(0, 1)}"/>`;
  if (s.kind === 'line' || s.kind === 'poly') {
    // the curve itself, and a wider unseen one over it to grab
    const sp = shapePath(s), mid: [number, number][] = [];
    for (let i = 0; i < sp.length; i += 2) mid.push([sp[i], sp[i + 1]]);
    const d = path(mid, false);
    html += `${s.kind === 'line' ? `<path class="gz-core" d="${d}"/>` : ''}<path class="gz-grab" data-h="line" d="${d}"><title>${s.kind === 'line' ? TIP.line : TIP.outline}</title></path>`;
  }
  const sel = s.kind === 'line' ? selectedPoint(app) : -1;
  for (const [h, mx, my] of handles(s, sel)) {
    const p = scr(mx, my), cls = h[0] === 'p' ? 'pt' : h[0] === 'w' ? 'pw' : h, on = sel >= 0 && pointOf(h, s) === sel;
    if (p) html += `<circle class="gz-h gz-${cls}${on ? ' gz-sel' : ''}" data-h="${h}" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${h === 'move' || on ? 7 : 5.5}"><title>${TIP[cls === 'pt' ? (s.kind === 'poly' ? 'op' : 'p') : cls === 'pw' ? 'w' : h]}</title></circle>`;
  }
  // only when something moved: replacing the handles under the pointer would drop hover and clicks
  if (html !== drawn) { svg.innerHTML = html; drawn = html; }
}
let drawn = '';

/** Whether the next drag on the terrain draws the selected shape: the path of a line, the outline of any other. */
let drawing = false;
export const drawArmed = () => drawing;
/** Arms (or disarms) drawing the selected shape freehand: one drag on the terrain, then it is off again. */
export function armDraw(app: App, on = !drawing) {
  const kind = target(app)?.geo.kind;
  if (on && !kind) return;
  drawing = on;
  document.getElementById('gizmo')?.classList.toggle('drawing', on);
  document.querySelector('[data-act=drawpath]')?.classList.toggle('on', on);
  if (on) toast(kind === 'line' ? 'Drag across the terrain to draw the path. Esc cancels.' : 'Drag a loop on the terrain to draw the outline. Esc cancels.');
}

/** One drag that draws the shape: the stroke becomes a few points the line, or the closed outline, curves through. */
function drawStroke(app: App, tg: Target, e: PointerEvent) {
  const t = app.t!, svg = document.getElementById('gizmo')!, raw: number[] = [];
  const add = (ev: PointerEvent) => {
    const p = app.r.pick(ev.clientX, ev.clientY);
    if (!p) return false;
    const x = p[0] * t.cell, y = p[1] * t.cell, n = raw.length;
    if (n && Math.hypot(x - raw[n - 2], y - raw[n - 1]) < t.cell) return false;
    raw.push(x, y);
    return true;
  };
  add(e);
  const before = tg.geo;
  let drew = false;
  const move = (ev: PointerEvent) => {
    if (!add(ev) || raw.length < 4) return;
    // how closely the curve follows the hand: finer for a small stroke, never finer than the terrain
    let xa = Infinity, xb = -Infinity, ya = Infinity, yb = -Infinity;
    for (let i = 0; i < raw.length; i += 2) { xa = Math.min(xa, raw[i]); xb = Math.max(xb, raw[i]); ya = Math.min(ya, raw[i + 1]); yb = Math.max(yb, raw[i + 1]); }
    const tol = Math.max(2 * t.cell, Math.hypot(xb - xa, yb - ya) * 0.015);
    const p = simplifyStroke(raw, tol), n = p.length;
    // a new path has new points: the widths and heights of the old ones do not carry over
    if (before.kind === 'line') tg.edit({ ...withPointScales(before, NO_SCALES), x: p[0], y: p[1], x2: p[n - 2], y2: p[n - 1], pts: p.slice(2, n - 2) });
    else {
      // a loop: where the stroke comes back to its start, the two ends are one point
      const pts = n > 6 && Math.hypot(p[n - 2] - p[0], p[n - 1] - p[1]) < tol * 4 ? p.slice(0, n - 2) : p;
      if (pts.length < 6) return;
      const next: ShapeGeo = { ...before, kind: 'poly', pts };
      [next.x, next.y] = pathCentre(shapePath(next));
      tg.edit(next);
    }
    drew = true;
    updateGizmo(app);
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    svg.classList.remove('dragging');
    armDraw(app, false);
    if (drew) tg.commit(before.kind === 'line' ? 'Draw path' : 'Draw outline');
  };
  svg.classList.add('dragging');
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

export function bindGizmo(app: App) {
  const svg = document.getElementById('gizmo')!;
  // after the frame is drawn, so the 3D view's projection is the one just used
  const prev = app.r.onDraw;
  app.r.onDraw = () => { prev(); queueMicrotask(() => updateGizmo(app)); };
  window.addEventListener('resize', () => updateGizmo(app));
  svg.addEventListener('pointerdown', e => {
    const h = (e.target as SVGElement).dataset?.h as Handle | undefined, t = app.t, tg = target(app);
    if (drawing && t && tg && e.button === 0) {
      e.preventDefault();
      e.stopPropagation();
      if (tg.locked) { armDraw(app, false); toast('This layer is locked', 'err'); } else drawStroke(app, tg, e);
      return;
    }
    if (!h || !t || !tg || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (tg.locked) return;
    const before = tg.geo, g = app.r.pick(e.clientX, e.clientY);
    if (!g) return;
    const gx = g[0] * t.cell, gy = g[1] * t.cell;
    // a point of a line that is clicked or dragged is the one the panel shows
    if (before.kind === 'line' && pointOf(h, before) >= 0) selectPoint(app, pointOf(h, before));
    svg.classList.add('dragging');
    let moved = false;
    const move = (ev: PointerEvent) => {
      const p = app.r.pick(ev.clientX, ev.clientY);
      if (!p) return; // off the terrain (3D view)
      // a line bends only once it is really dragged: a click on it changes nothing
      if (!moved && h === 'line' && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
      if (!moved && h === 'line' && before.kind === 'line') picked = { key: tg.key, i: insertAt(before, gx, gy) + 1 };
      moved = true;
      tg.edit(dragged(h, before, gx, gy, p[0] * t.cell, p[1] * t.cell, t.cell));
      updateGizmo(app);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      svg.classList.remove('dragging');
      if (moved) tg.commit(h === 'move' ? 'Move shape' : h[0] === 'w' ? 'Point width' : h === 'line' || h[0] === 'p' ? (before.kind === 'poly' ? 'Reshape outline' : 'Bend line') : 'Resize shape');
      if (moved && h === 'line') app.refreshPanels(); // the new point is the selected one
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  // double-click a bend point: the line no longer goes through it
  svg.addEventListener('dblclick', e => {
    const h = (e.target as SVGElement).dataset?.h, tg = target(app);
    if (!h || !/^p\d+$/.test(h) || !tg || tg.locked || !tg.geo.pts) return;
    if (tg.geo.kind === 'poly' && tg.geo.pts.length <= 6) { toast('An outline needs at least three points'); return; }
    e.preventDefault();
    const pts = [...tg.geo.pts], i = Number(h.slice(1));
    pts.splice(i * 2, 2);
    let next: ShapeGeo = { ...tg.geo, pts };
    if (next.kind === 'line') {
      // its width and height go with it
      const sc = pointScales(tg.geo);
      sc.w.splice(i + 1, 1); sc.h.splice(i + 1, 1); sc.l.splice(i + 1, 1);
      next = withPointScales(next, sc);
      picked = null;
    }
    tg.edit(next);
    tg.commit('Remove bend point');
    app.refreshPanels();
  });
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (drawing) armDraw(app, false);
    else if (selectedPoint(app) >= 0 && !document.querySelector('.menu.open, .overlay-modal.open')) selectPoint(app, -1);
  });
}
