// Handles on the canvas for the selected shape layer: drag the centre to move it, the handles on
// its outline to size and turn it, the one on the dashed outline to widen its falloff. Works in
// the 2D and the 3D view, because every point goes through the renderer's project() and pick().
//
// A line (ridge) can follow a curve: drag the line itself to bend it through a new point,
// double-click a point to take it out again, or draw the whole path freehand (armDraw).
// Any other shape can be given a drawn outline the same way: a closed curve through its points.

import type { App } from '../app';
import { SPAN_STEPS, insidePath, moveShape, pathCentre, pathMid, pathNearest, shapePath, simplifyStroke, type ShapeGeo } from '../core/shapes';
import { toast } from './dom';
import { editShapeNode, selectedShapeNode } from './nodes';

/** 'p3' is the fourth bend point of a line; 'line' the line itself. */
type Handle = 'move' | 'rx' | 'ry' | 'falloff' | 'a' | 'b' | 'line' | `p${number}`;
const TIP: Record<string, string> = {
  move: 'Drag to move', rx: 'Drag to resize and turn', ry: 'Drag to resize', falloff: 'Drag to widen or narrow the falloff',
  a: 'Drag this end', b: 'Drag this end', line: 'Drag to bend the line here', p: 'Drag to bend the line; double-click to remove this point',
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
const bent = (s: ShapeGeo) => s.kind === 'line' && !!s.pts?.length;

/** Outline of a bent line grown to `r` metres from its path: both sides and round ends. */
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
function handles(s: ShapeGeo): [Handle, number, number][] {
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
    const m = pathMid(shapePath(s)), nx = -m.ty, ny = m.tx, out: [Handle, number, number][] = [];
    const pts = s.pts ?? [];
    for (let i = 0; i < pts.length; i += 2) out.push([`p${i / 2}`, pts[i], pts[i + 1]]);
    out.push(['a', s.x, s.y], ['b', s.x2, s.y2], ['rx', m.x + nx * rx, m.y + ny * rx], ['falloff', m.x - nx * (rx + s.falloff), m.y - ny * (rx + s.falloff)], ['move', m.x, m.y]);
    return out;
  }
  return [
    ['move', cx, cy], ['rx', cx + ax[0] * rx, cy + ax[1] * rx], ['ry', cx + ay[0] * ry, cy + ay[1] * ry],
    ['falloff', cx - ax[0] * (rx + s.falloff), cy - ax[1] * (rx + s.falloff)],
  ];
}

/** The shape after dragging a handle to (mx, my) metres. `s0` and (gx, gy) are the shape and pointer at the start. */
function dragged(h: Handle, s0: ShapeGeo, gx: number, gy: number, mx: number, my: number, minSize: number): ShapeGeo {
  if (h === 'move') return moveShape(s0, mx - gx, my - gy);
  const s = { ...s0 }, [ax, ay] = s0.kind === 'poly' ? [[1, 0], [0, 1]] : axes(s0), [cx, cy] = s0.kind === 'poly' ? [s0.x, s0.y] : centre(s0), dx = mx - cx, dy = my - cy;
  if (s.kind === 'line' || s.kind === 'poly') {
    // a curve is sized by how far the pointer is from its path, wherever along it
    const poly = s.kind === 'poly', d = () => pathNearest(shapePath(s0), mx, my).d;
    if (h === 'rx') { s.rx = Math.max(minSize, d()); return s; }
    if (h === 'falloff') { s.falloff = poly ? (insidePath(shapePath(s0), mx, my) ? 0 : d()) : Math.max(0, d() - Math.abs(s.rx)); return s; }
    if (h === 'line') {
      // a new point where the curve was grabbed, between the two points it lay between
      const at = poly ? Math.floor(pathNearest(shapePath(s0), gx, gy).seg / SPAN_STEPS) + 1 : Math.floor(pathNearest(shapePath(s0), gx, gy).seg / (s0.pts?.length ? SPAN_STEPS : 1));
      s.pts = [...(s0.pts ?? [])];
      s.pts.splice(at * 2, 0, mx, my);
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
interface Target { geo: ShapeGeo; locked: boolean; edit(next: ShapeGeo): void; commit(label: string): void }
function target(app: App): Target | null {
  const t = app.t;
  // in the Surface workspace only the areas of the selected surface can be moved
  if (!t || (app.ws !== 'sculpt' && !(t.active && app.surfLayer?.areas.includes(t.active.id)))) return null;
  const sn = selectedShapeNode();
  if (sn && t.layers.includes(sn.layer) && sn.layer.graph) {
    const { layer, node } = sn, before = layer.graph!;
    return { geo: node.params as ShapeGeo, locked: layer.locked, edit: next => editShapeNode(app, layer, node.id, next), commit: label => app.commitGraph(layer, before, label) };
  }
  const l = t.active;
  if (!l?.shape || !l.visible) return null;
  const before = l.shape;
  return { geo: before, locked: l.locked, edit: next => app.editShape(l, { ...l.shape!, ...next }), commit: label => app.commitShape(l, before, label) };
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
  let html = `<path class="gz-fall" d="${path(outline(s, s.falloff))}"/><path class="gz-core" d="${path(outline(s, 0))}"/>`;
  if (s.kind === 'line' || s.kind === 'poly') {
    // the curve itself, and a wider unseen one over it to grab
    const sp = shapePath(s), mid: [number, number][] = [];
    for (let i = 0; i < sp.length; i += 2) mid.push([sp[i], sp[i + 1]]);
    const d = path(mid, false);
    html += `${s.kind === 'line' ? `<path class="gz-core" d="${d}"/>` : ''}<path class="gz-grab" data-h="line" d="${d}"><title>${s.kind === 'line' ? TIP.line : TIP.outline}</title></path>`;
  }
  for (const [h, mx, my] of handles(s)) {
    const p = scr(mx, my), cls = h[0] === 'p' ? 'pt' : h;
    if (p) html += `<circle class="gz-h gz-${cls}" data-h="${h}" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${h === 'move' ? 7 : 5.5}"><title>${TIP[cls === 'pt' ? (s.kind === 'poly' ? 'op' : 'p') : h]}</title></circle>`;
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
    if (before.kind === 'line') tg.edit({ ...before, x: p[0], y: p[1], x2: p[n - 2], y2: p[n - 1], pts: p.slice(2, n - 2) });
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
    svg.classList.add('dragging');
    let moved = false;
    const move = (ev: PointerEvent) => {
      const p = app.r.pick(ev.clientX, ev.clientY);
      if (!p) return; // off the terrain (3D view)
      // a line bends only once it is really dragged: a click on it changes nothing
      if (!moved && h === 'line' && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
      moved = true;
      tg.edit(dragged(h, before, gx, gy, p[0] * t.cell, p[1] * t.cell, t.cell));
      updateGizmo(app);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      svg.classList.remove('dragging');
      if (moved) tg.commit(h === 'move' ? 'Move shape' : h === 'line' || h[0] === 'p' ? (before.kind === 'poly' ? 'Reshape outline' : 'Bend line') : 'Resize shape');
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
    const pts = [...tg.geo.pts];
    pts.splice(Number(h.slice(1)) * 2, 2);
    tg.edit({ ...tg.geo, pts });
    tg.commit('Remove bend point');
    updateGizmo(app);
  });
  window.addEventListener('keydown', e => { if (e.key === 'Escape' && drawing) armDraw(app, false); });
}
