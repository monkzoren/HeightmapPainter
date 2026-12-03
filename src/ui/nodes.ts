// The node editor: wire up how a node graph layer makes its result from the terrain below.
// Drag from a node's output (right) to an input (left) to connect; click a connected input to
// disconnect it; the node marked Result is what the layer becomes.

import type { App } from '../app';
import { load, store } from '../app';
import type { Layer, Terrain } from '../core/terrain';
import { PROFILES, geoOf, newShape, type ShapeGeo } from '../core/shapes';
import { BLENDS } from '../core/terrain';
import { PRESETS, defaultGen } from '../core/generate';
import { BELOW, connect, liveNodes, nodeId, removeNode, type NodeGraph, type UNode } from '../core/nodegraph';
import { PROCESSES } from './dialogs';
import { icon } from './icons';
import { $, esc, makeMovable } from './dom';

interface Slider { k: string; label: string; min: number; max: number; step: number; fmt?: (v: number) => string }
interface NodeDef {
  label: string; group: string; tip: string; inputs: string[]; sliders: Slider[]; selects?: { k: string; label: string; options: [string, string][] }[]; defaults: Record<string, any>;
  /** Sliders whose range follows the terrain (sizes in metres). */
  sized?: (t: Terrain) => Slider[];
  /** A line under the settings. */
  note?: string;
}
const slidersOf = (d: NodeDef, t: Terrain | null): Slider[] => (d.sized && t ? [...d.sized(t), ...d.sliders] : d.sliders);
const metres = (v: number) => `${Math.abs(v) >= 100 ? Math.round(v) : v.toFixed(1)} m`;

const f2 = (v: number) => v.toFixed(2), deg = (v: number) => `${v}°`;
const proc = (id: string, group: string, tip: string, extra: Partial<NodeDef> = {}): NodeDef =>
  ({ label: PROCESSES[id].title, group, tip, inputs: ['Height'], sliders: PROCESSES[id].params, defaults: { ...PROCESSES[id].defaults }, ...extra });

/** Every kind of node the editor offers. Erosion is worked out in a worker: the terrain shows the node's last result until it is done. */
export const NODE_DEFS: Record<string, NodeDef> = {
  [BELOW]: { label: 'Terrain below', group: 'Sources', tip: 'Everything under this layer', inputs: [], sliders: [], defaults: {} },
  generate: {
    label: 'Generator', group: 'Sources', tip: 'A generated terrain', inputs: [], defaults: { ...defaultGen('hills', 1) },
    selects: [{ k: 'preset', label: 'Kind', options: PRESETS.filter(p => p.id !== 'dunes' && p.id !== 'jebels').map(p => [p.id, p.label]) }],
    sliders: [
      { k: 'seed', label: 'Seed', min: 1, max: 99, step: 1 }, { k: 'scale', label: 'Scale', min: 0.5, max: 12, step: 0.1, fmt: v => v.toFixed(1) },
      { k: 'detail', label: 'Detail', min: 1, max: 9, step: 1 }, { k: 'roughness', label: 'Roughness', min: 0.2, max: 0.8, step: 0.01, fmt: f2 },
      { k: 'height', label: 'Height', min: 0, max: 1, step: 0.01, fmt: f2 },
    ],
  },
  noise: proc('noise', 'Change', 'Adds fractal detail', { selects: [{ k: 'kind', label: 'Type', options: [['fbm', 'Smooth'], ['ridged', 'Ridged'], ['billow', 'Billow']] }] }),
  terrace: proc('terrace', 'Change', 'Cuts terraces into slopes'),
  smooth: proc('smooth', 'Change', 'Softens bumps and steps'),
  levels: proc('levels', 'Change', 'Remaps heights'),
  falloff: proc('falloff', 'Change', 'Lowers the edges of the terrain'),
  thermal: proc('thermal', 'Erosion', 'Scree slides to the angle of repose. Worked out in the background.'),
  hydraulic: proc('hydraulic', 'Erosion', 'Rain carves channels and fans. Worked out in the background; takes a few seconds.'),
  normalize: { label: 'Normalise', group: 'Change', tip: 'Stretches to the full height range', inputs: ['Height'], sliders: [], defaults: {} },
  invert: { label: 'Invert', group: 'Change', tip: 'Turns hills into hollows', inputs: ['Height'], sliders: [], defaults: {} },
  shape: {
    label: 'Shape', group: 'Masks', tip: '1 inside a shape you place on the terrain, fading to 0 across its falloff', inputs: [], defaults: {},
    note: 'Select this node to move and size it on the terrain.',
    selects: [{ k: 'kind', label: 'Shape', options: [['ellipse', 'Ellipse'], ['rect', 'Rectangle'], ['line', 'Line']] }, { k: 'profile', label: 'Fade', options: PROFILES.map(p => [p.id, p.label]) }],
    sized: t => [{ k: 'falloff', label: 'Falloff', min: 0, max: t.worldSize / 2, step: t.cell / 2, fmt: metres }, { k: 'roughScale', label: 'Grain', min: t.cell * 2, max: t.worldSize / 4, step: t.cell, fmt: metres }],
    sliders: [{ k: 'rough', label: 'Rough', min: 0, max: 1, step: 0.01, fmt: f2 }, { k: 'seed', label: 'Seed', min: 1, max: 99, step: 1 }],
  },
  slopemask: { label: 'Slope mask', group: 'Masks', tip: '1 where the ground is steep, 0 where it is flat', inputs: ['Height'], defaults: { lo: 10, hi: 30 },
    sliders: [{ k: 'lo', label: 'From', min: 0, max: 80, step: 1, fmt: deg }, { k: 'hi', label: 'To', min: 1, max: 89, step: 1, fmt: deg }] },
  heightmask: { label: 'Height mask', group: 'Masks', tip: '1 where the ground is high, 0 where it is low', inputs: ['Height'], defaults: { lo: 0.3, hi: 0.6 },
    sliders: [{ k: 'lo', label: 'From', min: 0, max: 1, step: 0.01, fmt: f2 }, { k: 'hi', label: 'To', min: 0, max: 1, step: 0.01, fmt: f2 }] },
  mix: { label: 'Mix by mask', group: 'Combine', tip: 'A where the mask is 0, B where it is 1', inputs: ['A', 'B', 'Mask'], defaults: { opacity: 1 },
    sliders: [{ k: 'opacity', label: 'Amount', min: 0, max: 1, step: 0.01, fmt: f2 }] },
  blend: { label: 'Blend', group: 'Combine', tip: 'One height over another, like two layers', inputs: ['Below', 'Layer'], defaults: { mode: 'add', opacity: 1 },
    selects: [{ k: 'mode', label: 'Mode', options: BLENDS.map(b => [b.id, b.label]) }], sliders: [{ k: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, fmt: f2 }] },
};

// layout, shared by the HTML and the wires
const NW = 190, HEAD = 28, ROW = 22;
const inPort = (n: UNode, k: number): [number, number] => [n.x, n.y + HEAD + ROW * k + ROW / 2];
const outPort = (n: UNode): [number, number] => [n.x + NW, n.y + HEAD / 2];
const wire = (a: [number, number], b: [number, number]) => { const d = Math.max(40, Math.abs(b[0] - a[0]) / 2); return `M${a[0]} ${a[1]}C${a[0] + d} ${a[1]} ${b[0] - d} ${b[1]} ${b[0]} ${b[1]}`; };

let open: { layer: Layer; shown: NodeGraph | null; sel: string | null } | null = null;

export function nodeEditorOpen() { return !!open; }

/** The shape node selected in the editor, if any: its handles are shown on the terrain. */
export function selectedShapeNode(): { layer: Layer; node: UNode } | null {
  const n = open?.sel ? open.layer.graph?.nodes.find(x => x.id === open!.sel) : undefined;
  return open && n?.op === 'shape' ? { layer: open.layer, node: n } : null;
}

/** Moves or resizes a shape node from its handles on the terrain. Finish with app.commitGraph. */
export function editShapeNode(app: App, layer: Layer, id: string, geo: ShapeGeo) {
  if (!layer.graph) return;
  const next = { ...layer.graph, nodes: layer.graph.nodes.map(n => (n.id === id ? { ...n, params: { ...geo } } : n)) };
  if (open?.layer === layer) open.shown = next; // nothing in the editor shows the position: no redraw
  app.editGraph(layer, next);
}
export function closeNodeEditor() { open = null; const el = document.getElementById('node-editor'); if (el) { el.classList.remove('show'); el.innerHTML = ''; } }

/** Opens the editor for a node graph layer. */
export function openNodeEditor(app: App, layer: Layer) {
  if (!layer.graph) return;
  open = { layer, shown: null, sel: null };
  const el = $('#node-editor');
  el.classList.add('show');
  makeMovable(el, 'header');
  keepSize(el);
  bind(app, el);
  syncNodeEditor(app);
}

/** Keeps the editor in step with the document: redraws after undo, closes when its layer is gone. */
export function syncNodeEditor(app: App) {
  if (!open) return;
  const l = open.layer;
  if (!app.t || !app.t.layers.includes(l) || !l.graph) { closeNodeEditor(); return; }
  if (open.shown !== l.graph) render(app);
}

function render(app: App) {
  const st = open!, g = st.layer.graph!, el = $('#node-editor'), live = liveNodes(g);
  st.shown = g;
  const byId = new Map(g.nodes.map(n => [n.id, n]));
  const groups = [...new Set(Object.values(NODE_DEFS).map(d => d.group))];
  const body = el.querySelector<HTMLElement>('.ne-scroll'), sx = body?.scrollLeft ?? 0, sy = body?.scrollTop ?? 0;
  const W = Math.max(1400, ...g.nodes.map(n => n.x + NW + 200)), H = Math.max(700, ...g.nodes.map(n => n.y + 400));
  el.innerHTML = `
    <header><h3>${icon('merge', 15)} Nodes · ${esc(st.layer.name)}</h3>
      <select class="ne-add" title="Add a node"><option value="">+ Add node…</option>${groups.map(gr => `<optgroup label="${gr}">${Object.entries(NODE_DEFS).filter(([, d]) => d.group === gr).map(([id, d]) => `<option value="${id}" title="${esc(d.tip)}">${esc(d.label)}</option>`).join('')}</optgroup>`).join('')}</select>
      <button class="pill-btn" data-act="del" ${st.sel ? '' : 'disabled'} title="Delete the selected node (Delete)">${icon('trash', 13)} Delete</button>
      <span class="spacer"></span>
      <span class="muted small">Drag from a node's right dot to a left dot. Click a connected left dot to disconnect.</span>
      <button class="mini" data-act="close" title="Close">${icon('close', 14)}</button></header>
    <div class="ne-scroll"><div class="ne-canvas" style="width:${W}px;height:${H}px">
      <svg class="ne-wires" width="${W}" height="${H}">${g.nodes.flatMap(n => n.in.map((src, k) => { const s = src ? byId.get(src) : null; return s ? `<path class="${live.has(n.id) ? '' : 'idle'}" d="${wire(outPort(s), inPort(n, k))}"/>` : ''; })).join('')}<path class="temp" d=""/></svg>
      ${g.nodes.map(n => nodeHtml(n, g, live.has(n.id), st.sel === n.id, app.t)).join('')}
    </div></div>`;
  const nb = el.querySelector<HTMLElement>('.ne-scroll')!;
  nb.scrollLeft = sx; nb.scrollTop = sy;
  void app;
}

function nodeHtml(n: UNode, g: NodeGraph, live: boolean, sel: boolean, t: Terrain | null): string {
  const d = NODE_DEFS[n.op];
  if (!d) return `<div class="ne-node unknown" data-n="${n.id}" style="left:${n.x}px;top:${n.y}px;width:${NW}px"><div class="ne-head"><b>${esc(n.op)}</b></div><p class="muted small">This version does not know this node.</p></div>`;
  const result = g.out === n.id;
  return `<div class="ne-node${sel ? ' sel' : ''}${live ? '' : ' idle'}${result ? ' result' : ''}" data-n="${n.id}" style="left:${n.x}px;top:${n.y}px;width:${NW}px" title="${esc(d.tip)}">
    <div class="ne-head"><b>${esc(d.label)}</b>
      <button class="ne-res${result ? ' on' : ''}" data-result="${n.id}" title="${result ? 'This node is the layer\'s result' : 'Make this node the layer\'s result'}">${result ? 'Result' : 'Set result'}</button>
      <i class="ne-port out" data-out="${n.id}" title="Drag to an input to connect"></i></div>
    ${d.inputs.map((name, k) => `<div class="ne-in"><i class="ne-port in${n.in[k] ? ' on' : ''}" data-in="${n.id}" data-port="${k}" title="${n.in[k] ? 'Click to disconnect' : 'Drop a connection here'}"></i>${name}</div>`).join('')}
    ${(d.selects ?? []).map(s => `<label class="ne-row"><span>${s.label}</span><select data-nk="${s.k}">${s.options.map(([v, l]) => `<option value="${v}" ${String(n.params[s.k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`).join('')}
    ${slidersOf(d, t).map(s => { const v = Number(n.params[s.k] ?? d.defaults[s.k]); return `<label class="ne-row"><span>${s.label}</span><input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${v}" data-nk="${s.k}"><output>${(s.fmt ?? String)(v)}</output></label>`; }).join('')}
    ${d.note ? `<p class="muted small">${d.note}</p>` : ''}
  </div>`;
}

/** The panel is resized by its bottom-right corner; the size is kept for next time. It never reaches outside the window. */
function keepSize(el: HTMLElement) {
  if (!el.dataset.sized) {
    el.dataset.sized = '1';
    const saved = load<{ w: number; h: number } | null>('nodeEditorSize', null);
    if (saved) { el.style.width = `${saved.w}px`; el.style.height = `${saved.h}px`; }
    let timer = 0;
    new ResizeObserver(() => {
      if (!el.classList.contains('show')) return;
      // while it is being resized: stop at the window's edge, from where the panel is
      const r = el.getBoundingClientRect(), maxW = window.innerWidth - 8 - r.left, maxH = window.innerHeight - 8 - r.top;
      if (r.width > maxW + 0.5) el.style.width = `${Math.max(200, maxW)}px`;
      if (r.height > maxH + 0.5) el.style.height = `${Math.max(120, maxH)}px`;
      if (!el.style.width) return; // only a size the user set is remembered
      clearTimeout(timer);
      timer = window.setTimeout(() => store('nodeEditorSize', { w: el.offsetWidth, h: el.offsetHeight }), 300);
    }).observe(el);
  }
  // on opening: a remembered size may not fit where the panel starts, so move it up and left until it does
  const r = el.getBoundingClientRect(), w = Math.min(r.width, window.innerWidth - 16), h = Math.min(r.height, window.innerHeight - 16);
  if (w < r.width) el.style.width = `${w}px`;
  if (h < r.height) el.style.height = `${h}px`;
  if (r.left + w > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - 8 - w)}px`;
  if (r.top + h > window.innerHeight - 8) el.style.top = `${Math.max(8, window.innerHeight - 8 - h)}px`;
}

let bound = false;
function bind(app: App, el: HTMLElement) {
  if (bound) return;
  bound = true;
  const graph = () => open!.layer.graph!;
  const commit = (before: NodeGraph, label: string) => { if (open) app.commitGraph(open.layer, before, label); };
  const node = (id: string) => graph().nodes.find(n => n.id === id);
  const local = (e: PointerEvent): [number, number] => { const c = el.querySelector('.ne-canvas')!.getBoundingClientRect(); return [e.clientX - c.left, e.clientY - c.top]; };

  el.addEventListener('click', e => {
    if (!open) return;
    const tg = e.target as HTMLElement, act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'close') { closeNodeEditor(); return; }
    if (act === 'del' && open.sel) { const before = graph(); app.editGraph(open.layer, removeNode(before, open.sel)); open.sel = null; commit(before, 'Delete node'); return; }
    const res = (tg.closest('[data-result]') as HTMLElement | null)?.dataset.result;
    if (res && graph().out !== res) { const before = graph(); app.editGraph(open.layer, { ...before, out: res }); commit(before, 'Set result node'); }
  });
  el.addEventListener('change', e => {
    if (!open) return;
    const tg = e.target as HTMLSelectElement;
    if (tg.classList.contains('ne-add') && tg.value) {
      const before = graph(), def = NODE_DEFS[tg.value], k = before.nodes.length;
      const sc = el.querySelector('.ne-scroll')!;
      // a shape starts in the middle of the terrain, at a size that suits it
      const t = app.t!, params = tg.value === 'shape' ? { ...geoOf(newShape('plateau', (t.w - 1) * t.cell, (t.h - 1) * t.cell)) } : { ...def.defaults };
      const n: UNode = { id: nodeId(), op: tg.value, params, in: def.inputs.map(() => null), x: sc.scrollLeft + 40 + (k % 5) * 24, y: sc.scrollTop + 30 + (k % 5) * 24 };
      open.sel = n.id;
      app.editGraph(open.layer, { ...before, nodes: [...before.nodes, n], out: before.out });
      commit(before, `Add node: ${def.label}`);
      return;
    }
    const id = (tg.closest('[data-n]') as HTMLElement | null)?.dataset.n, k = tg.dataset.nk;
    if (!id || !k) return;
    if (tg.tagName === 'SELECT') {
      const before = graph();
      // a generator's kind brings its own settings along
      const params = (n: UNode) => (n.op === 'generate' && k === 'preset' ? { ...defaultGen(tg.value as any, Number(n.params.seed) || 1) } : { ...n.params, [k]: tg.value });
      app.editGraph(open.layer, { ...before, nodes: before.nodes.map(n => (n.id === id ? { ...n, params: params(n) } : n)) });
      commit(before, 'Node setting');
    } else if (sliderStart) { const before = sliderStart; sliderStart = null; open.shown = graph(); commit(before, 'Node setting'); }
  });
  let sliderStart: NodeGraph | null = null;
  el.addEventListener('input', e => {
    if (!open) return;
    const tg = e.target as HTMLInputElement, id = (tg.closest('[data-n]') as HTMLElement | null)?.dataset.n, k = tg.dataset.nk;
    if (!id || !k || tg.type !== 'range') return;
    const before = graph(), n = node(id)!, def = NODE_DEFS[n.op], d = def ? slidersOf(def, app.t).find(s => s.k === k) : undefined;
    sliderStart ??= before;
    const next = { ...before, nodes: before.nodes.map(x => (x.id === id ? { ...x, params: { ...x.params, [k]: Number(tg.value) } } : x)) };
    open.shown = next; // the slider under the pointer stays: no redraw
    app.editGraph(open.layer, next);
    tg.parentElement!.querySelector('output')!.textContent = (d?.fmt ?? String)(Number(tg.value));
  });
  el.addEventListener('keydown', e => {
    if (!open?.sel || (e.target as HTMLElement).matches('input, select')) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); const before = graph(); app.editGraph(open.layer, removeNode(before, open.sel)); open.sel = null; commit(before, 'Delete node'); }
  });

  el.addEventListener('pointerdown', e => {
    if (!open || e.button !== 0) return;
    const tg = e.target as HTMLElement;
    const out = tg.closest('[data-out]') as HTMLElement | null, inp = tg.closest('[data-in]') as HTMLElement | null;
    if (inp && node(inp.dataset.in!)?.in[Number(inp.dataset.port)]) {
      // a connected input: one click takes the wire off
      const before = graph(), next = connect(before, null, inp.dataset.in!, Number(inp.dataset.port));
      if (next) { app.editGraph(open.layer, next); commit(before, 'Disconnect'); }
      return;
    }
    if (out) {
      e.preventDefault();
      const from = node(out.dataset.out!)!, a = outPort(from), temp = el.querySelector<SVGPathElement>('.ne-wires .temp')!;
      const move = (ev: PointerEvent) => temp.setAttribute('d', wire(a, local(ev)));
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
        temp.setAttribute('d', '');
        const to = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('[data-in]') as HTMLElement | null;
        if (!to || !open) return;
        const before = graph(), next = connect(before, from.id, to.dataset.in!, Number(to.dataset.port));
        if (!next) { app.toastLoop(); return; }
        app.editGraph(open.layer, next);
        commit(before, 'Connect nodes');
      };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      return;
    }
    const box = tg.closest('.ne-node') as HTMLElement | null;
    if (!box) { if (tg.closest('.ne-canvas') && open.sel) { open.sel = null; open.shown = null; syncNodeEditor(app); app.r.draw(); } return; }
    if (open.sel !== box.dataset.n) {
      open.sel = box.dataset.n!;
      el.querySelectorAll('.ne-node').forEach(x => x.classList.toggle('sel', x === box));
      el.querySelector<HTMLButtonElement>('[data-act=del]')!.disabled = false;
      app.r.draw(); // a selected shape node shows its handles on the terrain
    }
    if (!tg.closest('.ne-head') || tg.closest('button')) return;
    // drag a node by its header; the wires follow when it is dropped
    e.preventDefault();
    const n = node(box.dataset.n!)!, before = graph(), [gx, gy] = local(e), ox = n.x, oy = n.y;
    let nx = ox, ny = oy;
    const move = (ev: PointerEvent) => { const [x, y] = local(ev); nx = Math.max(0, ox + x - gx); ny = Math.max(0, oy + y - gy); box.style.left = `${nx}px`; box.style.top = `${ny}px`; };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (!open || (nx === ox && ny === oy)) return;
      // a new place changes nothing in the terrain: no undo step, no recompute
      open.layer.graph = { ...before, nodes: before.nodes.map(x => (x.id === n.id ? { ...x, x: nx, y: ny } : x)) };
      app.scheduleSave();
      syncNodeEditor(app);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  });
}

