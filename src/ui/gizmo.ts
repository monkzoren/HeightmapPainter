// Handles on the canvas for the selected shape layer: drag the centre to move it, the handles on
// its outline to size and turn it, the one on the dashed outline to widen its falloff. Works in
// the 2D and the 3D view, because every point goes through the renderer's project() and pick().

import type { App } from '../app';
import type { ShapeGeo } from '../core/shapes';
import { editShapeNode, selectedShapeNode } from './nodes';

type Handle = 'move' | 'rx' | 'ry' | 'falloff' | 'a' | 'b';
const TIP: Record<Handle, string> = {
  move: 'Drag to move', rx: 'Drag to resize and turn', ry: 'Drag to resize', falloff: 'Drag to widen or narrow the falloff',
  a: 'Drag this end', b: 'Drag this end',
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
const centre = (s: ShapeGeo): [number, number] => (s.kind === 'line' ? [(s.x + s.x2) / 2, (s.y + s.y2) / 2] : [s.x, s.y]);

/** Outline of the shape grown by `grow` metres, as points in metres. */
function outline(s: ShapeGeo, grow: number): [number, number][] {
  const [ax, ay] = axes(s), pts: [number, number][] = [];
  const at = (cx: number, cy: number, u: number, v: number) => pts.push([cx + ax[0] * u + ay[0] * v, cy + ax[1] * u + ay[1] * v]);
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
  const [ax, ay] = axes(s), [cx, cy] = centre(s), rx = Math.abs(s.rx), ry = Math.abs(s.ry);
  if (s.kind === 'line') return [
    ['move', cx, cy], ['a', s.x, s.y], ['b', s.x2, s.y2],
    ['rx', cx + ay[0] * rx, cy + ay[1] * rx], ['falloff', cx - ay[0] * (rx + s.falloff), cy - ay[1] * (rx + s.falloff)],
  ];
  return [
    ['move', cx, cy], ['rx', cx + ax[0] * rx, cy + ax[1] * rx], ['ry', cx + ay[0] * ry, cy + ay[1] * ry],
    ['falloff', cx - ax[0] * (rx + s.falloff), cy - ax[1] * (rx + s.falloff)],
  ];
}

/** The shape after dragging a handle to (mx, my) metres. `s0` and (gx, gy) are the shape and pointer at the start. */
function dragged(h: Handle, s0: ShapeGeo, gx: number, gy: number, mx: number, my: number, minSize: number): ShapeGeo {
  const s = { ...s0 }, [ax, ay] = axes(s0), [cx, cy] = centre(s0), dx = mx - cx, dy = my - cy;
  switch (h) {
    case 'move': s.x += mx - gx; s.y += my - gy; s.x2 += mx - gx; s.y2 += my - gy; break;
    case 'a': s.x = mx; s.y = my; break;
    case 'b': s.x2 = mx; s.y2 = my; break;
    case 'rx':
      if (s.kind === 'line') s.rx = Math.max(minSize, Math.abs(dx * ay[0] + dy * ay[1]));
      else { s.rx = Math.max(minSize, Math.hypot(dx, dy)); s.rot = Math.round((Math.atan2(dy, dx) * 180) / Math.PI * 10) / 10; }
      break;
    case 'ry': s.ry = Math.max(minSize, Math.abs(dx * ay[0] + dy * ay[1])); break;
    case 'falloff': {
      const along = s.kind === 'line' ? ay : ax;
      s.falloff = Math.max(0, Math.abs(dx * along[0] + dy * along[1]) - Math.abs(s.rx));
      break;
    }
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
  if (!t || !s) { if (svg.childElementCount) svg.replaceChildren(); drawn = ''; return; }
  const box = svg.getBoundingClientRect();
  const scr = (mx: number, my: number): [number, number] | null => {
    const p = app.r.project(mx / t.cell, my / t.cell);
    return p ? [p[0] - box.left, p[1] - box.top] : null;
  };
  const path = (pts: [number, number][]) => {
    const p = pts.map(q => scr(q[0], q[1]));
    if (p.some(q => !q)) return '';
    return 'M' + p.map(q => `${q![0].toFixed(1)} ${q![1].toFixed(1)}`).join('L') + 'Z';
  };
  let html = `<path class="gz-fall" d="${path(outline(s, s.falloff))}"/><path class="gz-core" d="${path(outline(s, 0))}"/>`;
  if (s.kind === 'line') { const a = scr(s.x, s.y), b = scr(s.x2, s.y2); if (a && b) html += `<path class="gz-core" d="M${a[0]} ${a[1]}L${b[0]} ${b[1]}"/>`; }
  for (const [h, mx, my] of handles(s)) {
    const p = scr(mx, my);
    if (p) html += `<circle class="gz-h gz-${h}" data-h="${h}" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${h === 'move' ? 7 : 5.5}"><title>${TIP[h]}</title></circle>`;
  }
  // only when something moved: replacing the handles under the pointer would drop hover and clicks
  if (html !== drawn) { svg.innerHTML = html; drawn = html; }
}
let drawn = '';

export function bindGizmo(app: App) {
  const svg = document.getElementById('gizmo')!;
  // after the frame is drawn, so the 3D view's projection is the one just used
  const prev = app.r.onDraw;
  app.r.onDraw = () => { prev(); queueMicrotask(() => updateGizmo(app)); };
  window.addEventListener('resize', () => updateGizmo(app));
  svg.addEventListener('pointerdown', e => {
    const h = (e.target as SVGElement).dataset?.h as Handle | undefined, t = app.t, tg = target(app);
    if (!h || !t || !tg || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (tg.locked) return;
    const before = tg.geo, g = app.r.pick(e.clientX, e.clientY);
    if (!g) return;
    const gx = g[0] * t.cell, gy = g[1] * t.cell;
    svg.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      const p = app.r.pick(ev.clientX, ev.clientY);
      if (!p) return; // off the terrain (3D view)
      tg.edit(dragged(h, before, gx, gy, p[0] * t.cell, p[1] * t.cell, t.cell));
      updateGizmo(app);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      svg.classList.remove('dragging');
      tg.commit(h === 'move' ? 'Move shape' : 'Resize shape');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}
