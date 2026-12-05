// The node editor: wire up how a node graph layer makes its result from the terrain below.
// A canvas that pans and zooms, with a library of nodes on the left and the selected node's
// settings on the right. Drag from a dot to connect, right-click anything for what can be done
// with it; the node marked Result is what the layer becomes.

import type { App } from '../app';
import { load, store } from '../app';
import type { Layer, Terrain } from '../core/terrain';
import { PROFILES, geoOf, newShape, type ShapeGeo } from '../core/shapes';
import { BLENDS } from '../core/terrain';
import { PRESETS, algoOf, defaultGen } from '../core/generate';
import { BELOW, cloneNodes, connect, consumers, dissolveNode, insertOnWire, isolate, liveNodes, nodeId, removeNodes, tidy, type NodeGraph, type UNode } from '../core/nodegraph';
import { PROCESSES } from './dialogs';
import { icon } from './icons';
import { $, esc, h, makeMovable, toast } from './dom';

interface Slider { k: string; label: string; min: number; max: number; step: number; fmt?: (v: number) => string }
/** A setting typed in or picked: a name, a free number, a colour. */
interface Field { k: string; label: string; kind: 'text' | 'number' | 'color'; tip?: string }
export interface NodeDef {
  label: string; group: string; tip: string; inputs: string[]; sliders: Slider[]; selects?: { k: string; label: string; options: [string, string][] }[]; defaults: Record<string, any>;
  fields?: Field[];
  /** Not offered to add: the graph has exactly one. */
  hidden?: boolean;
  /** What each input takes and what the node gives, where a graph has more than one kind of value: shown as the colour of the dots. */
  inTypes?: string[]; outType?: string;
  /** Sliders whose range follows the terrain (sizes in metres). */
  sized?: (t: Terrain) => Slider[];
  /** A line under the settings. */
  note?: string;
}
/**
 * What the editor is editing. A layer's height graph is one; a surface type's graph is another
 * (ui/surfnodes.ts). The editor only knows nodes, wires and settings: what they mean is the doc's.
 */
export interface GraphDoc {
  /** Remembers the view by this. */
  id: string;
  defs: Record<string, NodeDef>;
  /** The layer, for a height graph: previews and shape handles come from it. */
  layer?: Layer;
  title(): string;
  name(): string;
  /** False once what is being edited is gone: the editor closes. */
  alive(app: App): boolean;
  graph(): NodeGraph;
  /** A change while it is being made; `commit` ends it as one undo step back to `before`. */
  edit(next: NodeGraph): void;
  commit(before: NodeGraph, label: string): void;
  /** Nodes moved: nothing is worked out again. */
  move(next: NodeGraph, before: NodeGraph, undoLabel?: string): void;
  /** The result is one fixed node that cannot be deleted or copied (a surface type's Output). */
  fixedOut?: boolean;
  /** What is wrong with the graph, in words. */
  problems?(): string[];
  /** Refuses a connection: why, or '' if it is fine. */
  refuse?(g: NodeGraph, from: string, to: string, port: number): string;
  /** More settings, shown when no node is selected; fields with data-meta are handed to `meta`. */
  panel?(): string;
  meta?(key: string, value: string): void;
  hint?: string;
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
    selects: [{ k: 'preset', label: 'Kind', options: PRESETS.filter(p => algoOf(p.id) !== 'dunes' && p.id !== 'jebels').map(p => [p.id, p.label]) }],
    sliders: [
      { k: 'seed', label: 'Seed', min: 1, max: 99, step: 1 }, { k: 'scale', label: 'Scale', min: 0.5, max: 12, step: 0.1, fmt: v => v.toFixed(1) },
      { k: 'detail', label: 'Detail', min: 1, max: 9, step: 1 }, { k: 'roughness', label: 'Roughness', min: 0.2, max: 0.8, step: 0.01, fmt: f2 },
      { k: 'height', label: 'Height', min: 0, max: 1, step: 0.01, fmt: f2 }, { k: 'erode', label: 'Weathering', min: 0, max: 1, step: 0.01, fmt: f2 },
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
const NW = 204, HEAD = 28, ROW = 22, GRID = 10, ZMIN = 0.2, ZMAX = 2;
type Pt = [number, number];
/** Where nodes are while they are being dragged. */
type Pos = Map<string, Pt>;
const at = (n: UNode, pos?: Pos): Pt => pos?.get(n.id) ?? [n.x, n.y];
const inPort = (n: UNode, k: number, pos?: Pos): Pt => { const [x, y] = at(n, pos); return [x, y + HEAD + ROW * k + ROW / 2]; };
const outPort = (n: UNode, pos?: Pos): Pt => { const [x, y] = at(n, pos); return [x + NW, y + HEAD / 2]; };
const wire = (a: Pt, b: Pt) => { const d = Math.max(40, Math.abs(b[0] - a[0]) / 2); return `M${a[0]} ${a[1]}C${a[0] + d} ${a[1]} ${b[0] - d} ${b[1]} ${b[0]} ${b[1]}`; };
const snap = (v: number) => Math.round(v / GRID) * GRID;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sel = (id: string) => `[data-n="${CSS.escape(id)}"]`;
const labelOf = (n: UNode) => defs()[n.op]?.label ?? n.op;

/** The canvas is the world moved by (x, y) and scaled by k. */
interface View { x: number; y: number; k: number }
interface WireRef { to: string; port: number }
interface Open { doc: GraphDoc; shown: NodeGraph | null; sel: Set<string>; wire: WireRef | null; view: View; fitted: boolean }

let open: Open | null = null;
let A: App; // set when the editor opens
/** Each graph keeps its view while the page is open. */
const views = new Map<string, View>();
/** Copied nodes: they can be pasted into any graph. */
let clip: UNode[] = [];
/** The kind of graph they were copied from: nodes of one kind mean nothing in another. */
let clipDefs: Record<string, NodeDef> | null = null;
let ui = { lib: true, insp: true, map: true, thumbs: true };
/** The pointer over the canvas: where pasted and searched-for nodes go. */
let last: { world: Pt; x: number; y: number } | null = null;
let space = false;

const root = () => $('#node-editor');
const q = <T extends Element = HTMLElement>(s: string) => root().querySelector<T>(s)!;
const graph = () => open!.doc.graph();
const defs = () => open!.doc.defs;
/** The nodes that can be added. */
const listed = () => Object.entries(defs()).filter(([, d]) => !d.hidden);
const pasteable = () => (clipDefs === open?.doc.defs ? clip : []);
const nodeOf = (id: string) => graph().nodes.find(n => n.id === id);

export function nodeEditorOpen() { return !!open; }

/** The shape node selected in the editor, if any: its handles are shown on the terrain. */
export function selectedShapeNode(): { layer: Layer; node: UNode } | null {
  const layer = open?.doc.layer;
  if (!open || !layer || open.sel.size !== 1) return null;
  const [id] = open.sel, n = layer.graph?.nodes.find(x => x.id === id);
  return n?.op === 'shape' ? { layer, node: n } : null;
}

/** Moves or resizes a shape node from its handles on the terrain. Finish with app.commitGraph. */
export function editShapeNode(app: App, layer: Layer, id: string, geo: ShapeGeo) {
  if (!layer.graph) return;
  const next = { ...layer.graph, nodes: layer.graph.nodes.map(n => (n.id === id ? { ...n, params: { ...geo } } : n)) };
  if (open?.doc.layer === layer) open.shown = next; // nothing in the editor shows the position: no redraw
  app.editGraph(layer, next);
}
export function closeNodeEditor() {
  closeMenus();
  open = null; thumbQueue = []; thumbs.clear();
  const el = document.getElementById('node-editor');
  if (el) { el.classList.remove('show'); el.innerHTML = ''; }
}

/** Opens the editor for a node graph layer. */
export function openNodeEditor(app: App, layer: Layer) {
  if (!layer.graph) return;
  openGraphEditor(app, {
    id: layer.id, defs: NODE_DEFS, layer,
    title: () => `Nodes · ${layer.name}`, name: () => layer.name,
    alive: a => !!a.t && a.t.layers.includes(layer) && !!layer.graph,
    graph: () => layer.graph!,
    edit: next => app.editGraph(layer, next),
    commit: (before, label) => app.commitGraph(layer, before, label),
    move: (next, before, undoLabel) => {
      layer.graph = next;
      if (undoLabel) app.pushOp(undoLabel, () => { layer.graph = before; }, () => { layer.graph = next; });
      app.scheduleSave();
    },
  });
}

/** Opens the editor on any graph. */
export function openGraphEditor(app: App, doc: GraphDoc) {
  if (open) closeNodeEditor();
  A = app;
  ui = load('nodeEditorUi', ui);
  const view = views.get(doc.id);
  open = { doc, shown: null, sel: new Set(), wire: null, view: view ?? { x: 40, y: 40, k: 1 }, fitted: !!view };
  const el = root();
  el.innerHTML = shell();
  el.classList.add('show');
  makeMovable(el, '.ne-bar');
  keepSize(el);
  bind(el);
  renderLibrary();
  syncNodeEditor(app);
  el.focus({ preventScroll: true });
}

/** Keeps the editor in step with the document: redraws after undo, closes when its layer is gone. */
export function syncNodeEditor(app: App) {
  if (!open) return;
  if (!open.doc.alive(app)) { closeNodeEditor(); return; }
  if (open.shown !== graph()) render();
  else q('.ne-title').textContent = open.doc.title(); // it may have been renamed
  if (!open.sel.size && !open.wire && (open.doc.problems || open.doc.panel) && !root().querySelector('.ne-insp')?.contains(document.activeElement)) renderInspector(); // names and problems follow
  scheduleThumbs(); // the terrain below, a setting or a finished erosion may have changed what the nodes make
}

// ------------------------------------------------------------------ drawing
const tb = (act: string, ico: string, tip: string, cls = '') => `<button class="mini ${cls}" data-act="${act}" title="${tip}">${icon(ico, 15)}</button>`;

function shell(): string {
  return `
    <header class="ne-bar"><h3>${icon('merge', 15)} <span class="ne-title"></span></h3>
      <button class="pill-btn" data-act="add" title="Search for a node to add (Tab, or double-click the canvas)">${icon('plus', 13)} Add node</button>
      <i class="ne-div"></i>
      ${tb('undo', 'undo', 'Undo (Ctrl+Z)')}${tb('redo', 'redo', 'Redo (Ctrl+Shift+Z)')}
      <i class="ne-div"></i>
      ${tb('dup', 'duplicate', 'Duplicate the selected nodes (Ctrl+D)')}${tb('del', 'trash', 'Delete the selection (Delete)', 'danger')}
      ${tb('tidy', 'tidy', 'Tidy up: lay the nodes out in columns')}
      <span class="spacer"></span>
      ${tb('zoomout', 'minus', 'Zoom out')}<button class="ne-zoom" data-act="zoom100" title="Zoom to 100%">100%</button>${tb('zoomin', 'plus', 'Zoom in')}
      ${tb('fit', 'frame', 'Frame the selection, or everything (F)')}
      <i class="ne-div"></i>
      ${tb('thumbs', 'image', 'Show or hide a preview of its result in every node')}${tb('lib', 'panelLeft', 'Show or hide the node library')}${tb('map', 'map', 'Show or hide the overview map')}${tb('insp', 'panelRight', 'Show or hide the settings panel')}
      <i class="ne-div"></i>
      ${tb('max', 'max', 'Fill the window (double-click the title bar)')}${tb('close', 'close', 'Close')}</header>
    <div class="ne-main">
      <aside class="ne-lib"><div class="ne-search">${icon('search', 14)}<input type="text" class="ne-lib-q" placeholder="Search nodes" spellcheck="false"></div><div class="ne-lib-list"></div></aside>
      <div class="ne-view"><div class="ne-world"><svg class="ne-wires" width="1" height="1"></svg><div class="ne-nodes"></div></div>
        <div class="ne-marquee"></div><svg class="ne-map"></svg></div>
      <aside class="ne-insp"></aside>
    </div>
    <footer class="ne-status"><span class="ne-hint">Right-click for what you can do · drag from a dot to connect · middle-drag or Space-drag to pan · wheel to zoom</span><span class="spacer"></span><span class="ne-count"></span></footer>`;
}

function renderLibrary() {
  const s = q<HTMLInputElement>('.ne-lib-q').value.trim().toLowerCase();
  const hit = listed().filter(([, d]) => !s || `${d.label} ${d.group} ${d.tip}`.toLowerCase().includes(s));
  const groups = [...new Set(hit.map(([, d]) => d.group))];
  q('.ne-lib-list').innerHTML = hit.length
    ? groups.map(gr => `<div class="menu-label">${gr}</div>${hit.filter(([, d]) => d.group === gr).map(([id, d]) => `<button class="ne-lib-item" data-lib="${id}" title="${esc(d.tip)}\nClick to add, or drag onto the canvas.">${esc(d.label)}</button>`).join('')}`).join('')
    : '<p class="muted small">No node matches.</p>';
}

function sizeOf(n: UNode): { w: number; h: number } {
  const b = root().querySelector<HTMLElement>(`.ne-nodes ${sel(n.id)}`);
  if (b?.offsetHeight) return { w: b.offsetWidth, h: b.offsetHeight };
  const d = defs()[n.op];
  return { w: NW, h: HEAD + 6 + ROW * (d ? d.inputs.length + (d.selects?.length ?? 0) + (d.fields?.length ?? 0) + slidersOf(d, A.t).length : 2) };
}
function bounds(nodes: UNode[]): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!nodes.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) { const s = sizeOf(n); x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + s.w); y1 = Math.max(y1, n.y + s.h); }
  return { x0, y0, x1, y1 };
}

function render() {
  const st = open!, g = graph(), el = root(), live = liveNodes(g);
  st.shown = g;
  // what was selected may be gone after an undo
  const ids = new Set(g.nodes.map(n => n.id));
  for (const id of st.sel) if (!ids.has(id)) st.sel.delete(id);
  if (st.wire && !nodeOf(st.wire.to)?.in[st.wire.port]) st.wire = null;
  // the field being typed in keeps the keyboard
  const focus = document.activeElement as HTMLElement | null, had = !!focus && el.contains(focus);
  const key = had && focus!.dataset.nk ? `${focus!.closest('.ne-insp') ? '.ne-insp' : `.ne-nodes ${sel((focus!.closest('[data-n]') as HTMLElement | null)?.dataset.n ?? '')}`} [data-nk="${focus!.dataset.nk}"]${focus!.matches('[type=number]') ? '[type=number]' : focus!.matches('[type=range]') ? '[type=range]' : ''}` : '';
  q('.ne-title').textContent = st.doc.title();
  q('.ne-nodes').innerHTML = g.nodes.map(n => nodeHtml(n, g, live.has(n.id), st.sel.has(n.id), A.t)).join('');
  drawWires();
  renderInspector();
  chrome();
  blitThumbs();
  if (!st.fitted && q('.ne-view').clientWidth > 50) { st.fitted = true; fit(); } else applyView();
  if (had && !el.contains(document.activeElement)) ((key && el.querySelector<HTMLElement>(key)) || el).focus({ preventScroll: true });
}

function drawWires(pos?: Pos, hide?: WireRef) {
  const st = open!, g = graph(), live = liveNodes(g), byId = new Map(g.nodes.map(n => [n.id, n]));
  q('.ne-wires').innerHTML = g.nodes.flatMap(n => n.in.map((src, k) => {
    const s = src ? byId.get(src) : null;
    if (!s || (hide && hide.to === n.id && hide.port === k)) return '';
    const d = wire(outPort(s, pos), inPort(n, k, pos)), on = st.wire?.to === n.id && st.wire.port === k;
    return `<g class="ne-wire${live.has(n.id) ? '' : ' idle'}${on ? ' sel' : ''}" data-wto="${esc(n.id)}" data-wport="${k}"><path class="hit" d="${d}"/><path class="w" d="${d}"/></g>`;
  })).join('') + '<path class="temp" d=""/>';
}

function nodeHtml(n: UNode, g: NodeGraph, live: boolean, on: boolean, t: Terrain | null): string {
  const d = defs()[n.op], id = esc(n.id), fixed = !!open!.doc.fixedOut, box = `data-n="${id}" style="left:${n.x}px;top:${n.y}px;width:${NW}px"`;
  if (!d) return `<div class="ne-node unknown${on ? ' sel' : ''}" ${box}><div class="ne-head"><b>${esc(n.op)}</b></div><p class="muted small">This version does not know this node.</p></div>`;
  const result = g.out === n.id;
  return `<div class="ne-node${on ? ' sel' : ''}${live ? '' : ' idle'}${result ? ' result' : ''}" ${box}>
    <div class="ne-head" title="${esc(d.tip)}"><b>${esc(d.label)}</b>
      ${fixed ? '' : `<button class="ne-res${result ? ' on' : ''}" data-result="${id}" title="${result ? 'This node is the layer\'s result' : 'Make this node the layer\'s result'}">${result ? 'Result' : 'Set result'}</button>`}
      ${fixed && result ? '' : `<i class="ne-port out" data-out="${id}" ${d.outType ? `data-t="${d.outType}"` : ''} title="Drag to an input to connect"></i>`}</div>
    ${d.inputs.map((name, k) => `<div class="ne-in"><i class="ne-port in${n.in[k] ? ' on' : ''}" data-in="${id}" data-port="${k}" ${d.inTypes?.[k] ? `data-t="${d.inTypes[k]}"` : ''} title="${n.in[k] ? 'Drag away to disconnect, or onto another input to move the wire' : 'Drag to a node to connect'}"></i>${name}</div>`).join('')}
    ${(d.selects ?? []).map(s => `<label class="ne-row"><span>${s.label}</span><select data-nk="${s.k}">${s.options.map(([v, l]) => `<option value="${v}" ${String(n.params[s.k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`).join('')}
    ${slidersOf(d, t).map(s => { const v = Number(n.params[s.k] ?? d.defaults[s.k]); return `<label class="ne-row" title="${s.label}"><span>${s.label}</span><input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${v}" data-nk="${s.k}"><output data-ok="${s.k}">${(s.fmt ?? String)(v)}</output></label>`; }).join('')}
    ${(d.fields ?? []).map(f => `<label class="ne-row" title="${esc(f.tip ?? f.label)}"><span>${f.label}</span>${fieldHtml(f, n, d)}</label>`).join('')}
    ${d.note ? `<p class="muted small">${d.note}</p>` : ''}
    ${ui.thumbs && t && open!.doc.layer ? thumbHtml(n.id, t, 'ne-thumb') : ''}
  </div>`;
}

const fieldHtml = (f: Field, n: UNode, d: NodeDef) => {
  const v = n.params[f.k] ?? d.defaults[f.k] ?? '';
  return f.kind === 'color' ? `<input type="color" value="${/^#[0-9a-f]{6}$/i.test(v) ? v : '#808080'}" data-nk="${f.k}" aria-label="${f.label}">`
    : f.kind === 'number' ? `<input type="number" step="any" value="${Number.isFinite(Number(v)) ? +Number(v).toFixed(6) : 0}" data-nk="${f.k}" aria-label="${f.label}">`
      : `<input type="text" value="${esc(String(v))}" data-nk="${f.k}" spellcheck="false" aria-label="${f.label}">`;
};

// ------------------------------------------------------------------ previews
/** Longest side of a preview, in samples. */
const TH = 128;
const thumbSize = (t: Terrain): [number, number] => (t.w >= t.h ? [TH, Math.max(8, Math.round((TH * t.h) / t.w))] : [Math.max(8, Math.round((TH * t.w) / t.h)), TH]);
const thumbHtml = (id: string, t: Terrain, cls: string) => { const [c, r] = thumbSize(t); return `<canvas class="${cls}" data-th="${esc(id)}" width="${c}" height="${r}" style="aspect-ratio:${c}/${r}"></canvas>`; };
/** The last picture of each node: shown at once when the editor is redrawn. */
const thumbs = new Map<string, HTMLCanvasElement>();
let thumbTimer = 0, thumbAt = 0, thumbQueue: string[] = [];

/** A node's result as a picture: masks as plain grey from 0 to 1, heights lit from the top left over their own range. */
function paintThumb(id: string, s: Float32Array, cols: number, rows: number, mask: boolean) {
  let cv = thumbs.get(id);
  if (!cv || cv.width !== cols || cv.height !== rows) { cv = document.createElement('canvas'); cv.width = cols; cv.height = rows; thumbs.set(id, cv); }
  const ctx = cv.getContext('2d')!, img = ctx.createImageData(cols, rows), px = img.data;
  let mn = Infinity, mx = -Infinity;
  for (const v of s) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const span = mx - mn, flat = !(span > 1e-6), k = flat ? 0 : (cols / 20) / span;
  for (let j = 0, o = 0; j < rows; j++) for (let i = 0; i < cols; i++, o += 4) {
    const v = s[j * cols + i];
    let g: number;
    if (mask || flat) g = clamp(v, 0, 1);
    else {
      const dx = (s[j * cols + Math.min(cols - 1, i + 1)] - s[j * cols + Math.max(0, i - 1)]) * k, dy = (s[Math.min(rows - 1, j + 1) * cols + i] - s[Math.max(0, j - 1) * cols + i]) * k;
      const lit = clamp((0.5 * dx + 0.6 * dy + 0.62) / Math.sqrt(dx * dx + dy * dy + 1), 0, 1);
      g = (0.2 + 0.8 * lit) * (0.5 + 0.5 * (v - mn) / span);
    }
    px[o] = px[o + 1] = px[o + 2] = Math.round(g * 255); px[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
/** Copies the stored pictures into the canvases on screen (all of them, or one node's). */
function blitThumbs(only?: string) {
  root().querySelectorAll<HTMLCanvasElement>(only ? `canvas[data-th="${CSS.escape(only)}"]` : 'canvas[data-th]').forEach(c => {
    const src = thumbs.get(c.dataset.th!);
    if (src && src.width === c.width && src.height === c.height) c.getContext('2d')!.drawImage(src, 0, 0);
  });
}
/** Redraws every preview soon: a few times a second while a slider moves, and never for long at a time. */
function scheduleThumbs() {
  if (!open || !open.doc.layer || (!ui.thumbs && !ui.insp)) return;
  thumbQueue = []; // what is being drawn is out of date: start over
  if (thumbTimer) return;
  thumbTimer = window.setTimeout(() => {
    thumbTimer = 0; thumbAt = performance.now();
    if (!open) return;
    // the selected node first, then the ones the result is made from
    const g = graph(), live = liveNodes(g), rank = (n: UNode) => (open!.sel.has(n.id) ? 0 : live.has(n.id) ? 1 : 2);
    thumbQueue = (ui.thumbs ? g.nodes : g.nodes.filter(n => open!.sel.has(n.id))).slice().sort((a, b) => rank(a) - rank(b)).map(n => n.id);
    for (const id of thumbs.keys()) if (!g.nodes.some(n => n.id === id)) thumbs.delete(id);
    drawThumbs();
  }, Math.max(0, 120 - (performance.now() - thumbAt)));
}
function drawThumbs() {
  const t = A.t, start = performance.now();
  const layer = open?.doc.layer;
  if (!open || !t || !layer || !t.layers.includes(layer)) { thumbQueue = []; return; }
  const [cols, rows] = thumbSize(t);
  while (thumbQueue.length) {
    const id = thumbQueue.shift()!, n = nodeOf(id);
    try {
      const s = n ? t.nodeSamples(layer, id, cols, rows) : null;
      if (s) { paintThumb(id, s, cols, rows, defs()[n!.op]?.group === 'Masks'); blitThumbs(id); }
    } catch (e) { console.error(e); }
    // a node nothing has worked out yet can take a while: let the page breathe before the next
    if (thumbQueue.length && performance.now() - start > 12) { window.setTimeout(() => { if (thumbQueue.length) drawThumbs(); }, 0); return; }
  }
}

/** The right panel: the selected node's settings, or what the graph is doing. */
function renderInspector() {
  const st = open!, g = graph(), el = q('.ne-insp'), live = liveNodes(g), byId = new Map(g.nodes.map(n => [n.id, n]));
  const btn = (act: string, ico: string, label: string, off = false, tip = '') => `<button class="pill-btn" data-act="${act}" ${off ? 'disabled' : ''} title="${tip}">${icon(ico, 13)} ${label}</button>`;
  delete el.dataset.n;
  if (st.wire) {
    const to = byId.get(st.wire.to)!, from = byId.get(to.in[st.wire.port] ?? '');
    el.innerHTML = `<div class="ne-ihead"><b>Connection</b></div>
      <p class="muted small">${esc(from ? labelOf(from) : '?')} feeds <b>${esc(defs()[to.op]?.inputs[st.wire.port] ?? 'an input')}</b> of ${esc(labelOf(to))}.</p>
      <div class="ne-ibtns">${btn('del', 'trash', 'Delete connection')}</div>`;
    return;
  }
  if (st.sel.size > 1) {
    el.innerHTML = `<div class="ne-ihead"><b>${st.sel.size} nodes selected</b></div>
      <p class="muted small">Drag any of them to move them together.</p>
      <div class="ne-ibtns">${btn('dup', 'duplicate', 'Duplicate')}${btn('fit', 'frame', 'Frame')}${btn('unlink', 'unlink', 'Disconnect')}${btn('del', 'trash', 'Delete')}</div>`;
    return;
  }
  const n = st.sel.size ? byId.get([...st.sel][0]) : undefined;
  if (!n) {
    const res = byId.get(g.out ?? ''), unused = g.nodes.length - live.size;
    const probs = st.doc.problems?.() ?? [];
    el.innerHTML = `<div class="ne-ihead"><b>${esc(st.doc.name())}</b><span class="ne-chip">Graph</span></div>
      <p class="muted small">${g.nodes.length} node${g.nodes.length === 1 ? '' : 's'}${unused ? `, ${unused} not used by the result (shown faded)` : ''}.</p>
      ${probs.map(p => `<p class="ne-warn small">${esc(p)}</p>`).join('')}
      ${st.doc.fixedOut ? '' : res ? `<div class="ne-irow"><span>Result</span><button class="ne-link" data-goto="${esc(res.id)}">${esc(labelOf(res))}</button></div>`
        : '<p class="ne-warn small">No node is the result, so this layer changes nothing. Right-click a node and choose Set as result.</p>'}
      ${st.doc.panel?.() ?? ''}
      <h4>Shortcuts</h4>
      <dl class="ne-keys"><dt><kbd>Tab</kbd></dt><dd>Search and add a node</dd><dt><kbd>Right-click</kbd></dt><dd>What can be done here</dd>
        <dt><kbd>Shift</kbd> click</dt><dd>Add to the selection</dd><dt><kbd>Ctrl</kbd> <kbd>C</kbd><kbd>X</kbd><kbd>V</kbd><kbd>D</kbd></dt><dd>Copy, cut, paste, duplicate</dd>
        <dt><kbd>Del</kbd></dt><dd>Delete nodes or a connection</dd><dt><kbd>F</kbd></dt><dd>Frame the selection</dd>
        <dt><kbd>Alt</kbd> drag</dt><dd>Move without snapping</dd></dl>`;
    return;
  }
  el.dataset.n = n.id;
  const d = defs()[n.op], result = g.out === n.id, t = A.t, fixed = !!st.doc.fixedOut;
  if (!d) { el.innerHTML = `<div class="ne-ihead"><b>${esc(n.op)}</b></div><p class="muted small">This version does not know this node. It feeds nothing until it is opened in a version that does.</p><div class="ne-ibtns">${btn('del', 'trash', 'Delete')}</div>`; return; }
  el.innerHTML = `<div class="ne-ihead"><b>${esc(d.label)}</b><span class="ne-chip">${d.group}</span></div>
    <p class="muted small">${esc(d.tip)}</p>
    ${t && st.doc.layer ? thumbHtml(n.id, t, 'ne-preview') : ''}
    <p class="small ${result || live.has(n.id) ? 'muted' : 'ne-warn'}">${result ? (fixed ? 'This is what the graph gives.' : 'This node is the layer\'s result.') : live.has(n.id) ? 'Feeds the result.' : 'Not used: nothing leads from it to the result.'}</p>
    ${d.inputs.length ? `<h4>Inputs</h4>${d.inputs.map((name, k) => { const s = byId.get(n.in[k] ?? ''); return `<div class="ne-irow"><span>${name}</span>${s ? `<button class="ne-link" data-goto="${esc(s.id)}" title="Select this node">${esc(labelOf(s))}</button><button class="mini" data-unplug="${k}" title="Disconnect">${icon('close', 12)}</button>` : '<i class="muted">not connected</i>'}</div>`; }).join('')}` : ''}
    ${(d.selects?.length ?? 0) + (d.fields?.length ?? 0) + slidersOf(d, A.t).length ? '<h4>Settings</h4>' : ''}
    ${(d.selects ?? []).map(s => `<label class="ne-irow"><span>${s.label}</span><select data-nk="${s.k}">${s.options.map(([v, l]) => `<option value="${v}" ${String(n.params[s.k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`).join('')}
    ${slidersOf(d, A.t).map(s => { const v = Number(n.params[s.k] ?? d.defaults[s.k]); return `<div class="ne-prow"><span>${s.label}</span><input type="number" min="${s.min}" max="${s.max}" step="${s.step}" value="${+v.toFixed(4)}" data-nk="${s.k}" aria-label="${s.label}"><input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${v}" data-nk="${s.k}" aria-label="${s.label}"></div>`; }).join('')}
    ${(d.fields ?? []).map(f => `<label class="ne-irow" title="${esc(f.tip ?? f.label)}"><span>${f.label}</span>${fieldHtml(f, n, d)}</label>`).join('')}
    ${d.note ? `<p class="muted small">${d.note}</p>` : ''}
    <div class="ne-ibtns">${fixed ? '' : btn('result', 'target', 'Set as result', result)}${n.op === 'shape' || !Object.keys(d.defaults).length ? '' : btn('reset', 'refresh', 'Reset', false, 'Put every setting back to where it started')}${fixed && result ? '' : btn('dup', 'duplicate', 'Duplicate') + btn('del', 'trash', 'Delete')}</div>`;
}

/** Buttons and counts that follow the selection and the panels. */
function chrome() {
  const st = open!, g = graph(), el = root(), unused = g.nodes.length - liveNodes(g).size;
  const set = (act: string, on: boolean | null, off = false) => { const b = el.querySelector<HTMLButtonElement>(`.ne-bar [data-act=${act}]`)!; b.disabled = off; if (on !== null) b.classList.toggle('on', on); };
  set('del', null, !st.sel.size && !st.wire); set('dup', null, !st.sel.size); set('tidy', null, g.nodes.length < 2);
  set('lib', ui.lib); set('insp', ui.insp); set('map', ui.map); set('thumbs', ui.thumbs); set('max', el.classList.contains('max'));
  el.classList.toggle('no-lib', !ui.lib); el.classList.toggle('no-insp', !ui.insp); el.classList.toggle('no-map', !ui.map);
  q('.ne-count').textContent = `${st.sel.size ? `${st.sel.size} selected · ` : ''}${g.nodes.length} node${g.nodes.length === 1 ? '' : 's'}${unused ? ` · ${unused} unused` : ''}`;
}

/** After the selection changed and nothing else. */
function selChanged() {
  const st = open!;
  root().querySelectorAll<HTMLElement>('.ne-nodes .ne-node').forEach(x => x.classList.toggle('sel', st.sel.has(x.dataset.n!)));
  drawWires(); renderInspector(); chrome(); drawMap(); blitThumbs();
  if ([...st.sel].some(id => !thumbs.has(id))) scheduleThumbs();
  A.r.draw(); // a selected shape node shows its handles on the terrain
}
function select(ids: Iterable<string>, w: WireRef | null = null) { open!.sel = new Set(ids); open!.wire = w; selChanged(); }

// ------------------------------------------------------------------ view
function applyView() {
  const st = open!, v = st.view, vp = q('.ne-view'), dots = 20 * v.k * (v.k < 0.5 ? 5 : 1);
  q('.ne-world').style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
  vp.style.backgroundSize = `${dots}px ${dots}px`;
  vp.style.backgroundPosition = `${v.x}px ${v.y}px`;
  q('.ne-zoom').textContent = `${Math.round(v.k * 100)}%`;
  views.set(st.doc.id, v);
  drawMap();
}
/** Zooms to k, keeping the point (cx, cy) of the canvas where it is. */
function zoomAt(cx: number, cy: number, k: number) {
  const v = open!.view, f = (k = clamp(k, ZMIN, ZMAX)) / v.k;
  open!.view = { x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f, k };
  applyView();
}
function zoomBy(f: number, to?: number) { const vp = q('.ne-view'); zoomAt(vp.clientWidth / 2, vp.clientHeight / 2, to ?? open!.view.k * f); }
/** Shows the given nodes (all of them if none are given), no closer than 100%. */
function fit(ids?: Set<string>) {
  const vp = q('.ne-view'), b = bounds(graph().nodes.filter(n => !ids?.size || ids.has(n.id))), W = vp.clientWidth, H = vp.clientHeight;
  if (!b || W < 50) return;
  const pad = 36, k = clamp(Math.min((W - pad * 2) / (b.x1 - b.x0), (H - pad * 2) / (b.y1 - b.y0), 1), ZMIN, 1);
  open!.view = { k, x: (W - (b.x1 - b.x0) * k) / 2 - b.x0 * k, y: (H - (b.y1 - b.y0) * k) / 2 - b.y0 * k };
  applyView();
}
const toWorld = (e: { clientX: number; clientY: number }): Pt => { const r = q('.ne-view').getBoundingClientRect(), v = open!.view; return [(e.clientX - r.left - v.x) / v.k, (e.clientY - r.top - v.y) / v.k]; };
const centre = (): Pt => { const vp = q('.ne-view'), v = open!.view; return [(vp.clientWidth / 2 - v.x) / v.k, (vp.clientHeight / 2 - v.y) / v.k]; };
/** Brings a node into view if it is outside it. */
function reveal(id: string) {
  const n = nodeOf(id), vp = q('.ne-view'), v = open!.view;
  if (!n) return;
  const s = sizeOf(n), x = n.x * v.k + v.x, y = n.y * v.k + v.y;
  if (x >= 0 && y >= 0 && x + s.w * v.k <= vp.clientWidth && y + s.h * v.k <= vp.clientHeight) return;
  open!.view = { k: v.k, x: vp.clientWidth / 2 - (n.x + s.w / 2) * v.k, y: vp.clientHeight / 2 - (n.y + s.h / 2) * v.k };
  applyView();
}

/** The overview in the corner: every node, and the part of the graph in view. */
function drawMap() {
  const st = open!, m = q<SVGSVGElement>('.ne-map'), vp = q('.ne-view'), g = graph(), v = st.view;
  if (!ui.map || !vp.clientWidth) return;
  const vw = { x0: -v.x / v.k, y0: -v.y / v.k, x1: (vp.clientWidth - v.x) / v.k, y1: (vp.clientHeight - v.y) / v.k }, b = bounds(g.nodes) ?? vw;
  const x0 = Math.min(b.x0, vw.x0) - 20, y0 = Math.min(b.y0, vw.y0) - 20, x1 = Math.max(b.x1, vw.x1) + 20, y1 = Math.max(b.y1, vw.y1) + 20;
  m.setAttribute('viewBox', `${x0} ${y0} ${x1 - x0} ${y1 - y0}`);
  m.innerHTML = g.nodes.map(n => { const s = sizeOf(n); return `<rect class="${st.sel.has(n.id) ? 'sel' : g.out === n.id ? 'res' : ''}" x="${n.x}" y="${n.y}" width="${s.w}" height="${s.h}" rx="8"/>`; }).join('')
    + `<rect class="vp" x="${vw.x0}" y="${vw.y0}" width="${vw.x1 - vw.x0}" height="${vw.y1 - vw.y0}"/>`;
}

// ------------------------------------------------------------------ menus
type MItem = { label: string; kbd?: string; ico?: string; off?: boolean; danger?: boolean; hint?: string; run?: () => void; sub?: MItem[] } | { head: string } | null;
/** The open menu and its submenus, outermost first. */
const menus: HTMLElement[] = [];
let disarm: (() => void) | null = null;

function closeMenus(from = 0) {
  menus.splice(from).forEach(m => m.remove());
  if (!menus.length && disarm) { disarm(); disarm = null; }
}
/** Puts a menu at (x, y), moved to stay in the window; `flipX` is where its right edge goes when it has to open leftwards. */
function placeMenu(m: HTMLElement, depth: number, x: number, y: number, flipX?: number) {
  document.body.appendChild(m);
  const w = m.offsetWidth, hgt = m.offsetHeight;
  if (x + w > window.innerWidth - 8) x = flipX !== undefined ? flipX - w : window.innerWidth - 8 - w;
  m.style.left = `${Math.max(8, x)}px`;
  m.style.top = `${Math.max(8, Math.min(y, window.innerHeight - 8 - hgt))}px`;
  menus[depth] = m;
  if (disarm) return;
  const down = (e: Event) => { if (!menus.some(x => x.contains(e.target as Node))) closeMenus(); };
  const key = (e: KeyboardEvent) => { if (e.key !== 'Escape') return; e.preventDefault(); e.stopPropagation(); closeMenus(); if (open) root().focus({ preventScroll: true }); };
  const gone = () => closeMenus();
  window.addEventListener('pointerdown', down, true); window.addEventListener('keydown', key, true); window.addEventListener('blur', gone); window.addEventListener('resize', gone);
  disarm = () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('keydown', key, true); window.removeEventListener('blur', gone); window.removeEventListener('resize', gone); };
}
function showMenu(x: number, y: number, items: MItem[], depth = 0, flipX?: number) {
  closeMenus(depth);
  const m = h('<div class="menu open ne-menu" role="menu"></div>');
  for (const it of items) {
    if (!it) { m.appendChild(h('<div class="menu-sep"></div>')); continue; }
    if ('head' in it) { m.appendChild(h(`<div class="menu-label">${esc(it.head)}</div>`)); continue; }
    const b = h(`<button class="menu-item${it.danger ? ' danger' : ''}" role="menuitem" ${it.off ? 'disabled' : ''} title="${esc(it.hint ?? '')}">${it.ico ? icon(it.ico, 14) : '<i class="ne-noicon"></i>'}<span>${esc(it.label)}</span>${it.kbd ? `<kbd>${it.kbd}</kbd>` : ''}${it.sub ? icon('chevronRight', 13) : ''}</button>`);
    if (it.sub) {
      const sub = it.sub, openSub = () => {
        if (menus[depth + 1]?.dataset.of === it.label) return;
        const r = b.getBoundingClientRect();
        showMenu(r.right + 2, r.top - 7, sub, depth + 1, r.left - 2);
        menus[depth + 1].dataset.of = it.label;
      };
      b.addEventListener('pointerenter', openSub);
      b.addEventListener('click', openSub);
    } else {
      b.addEventListener('pointerenter', () => closeMenus(depth + 1));
      b.addEventListener('click', () => { closeMenus(); if (open) { root().focus({ preventScroll: true }); it.run?.(); } });
    }
    m.appendChild(b);
  }
  placeMenu(m, depth, x, y, flipX);
}

type Filter = (d: NodeDef) => boolean;
const any: Filter = () => true, takesInput: Filter = d => d.inputs.length > 0;

/** A search box over every node that passes `filter`: type, then Enter. */
function palette(x: number, y: number, filter: Filter, pick: (op: string) => void) {
  closeMenus();
  const m = h(`<div class="menu open ne-menu ne-palette"><div class="ne-search">${icon('search', 14)}<input type="text" placeholder="Search nodes…" spellcheck="false" aria-label="Search nodes"></div><div class="ne-pal-list"></div></div>`);
  const input = m.querySelector('input')!, list = m.querySelector<HTMLElement>('.ne-pal-list')!;
  const all = listed().filter(([, d]) => filter(d));
  let hits = all, cur = 0;
  const choose = (op?: string) => { if (!op) return; closeMenus(); if (open) { root().focus({ preventScroll: true }); pick(op); } };
  const draw = () => {
    const s = input.value.trim().toLowerCase();
    // a match in the name comes before one in the description
    const rank = ([, d]: [string, NodeDef]) => (d.label.toLowerCase().startsWith(s) ? 0 : d.label.toLowerCase().includes(s) ? 1 : `${d.group} ${d.tip}`.toLowerCase().includes(s) ? 2 : 3);
    hits = s ? all.filter(e => rank(e) < 3).sort((a, b) => rank(a) - rank(b)) : all;
    cur = clamp(cur, 0, Math.max(0, hits.length - 1));
    list.innerHTML = hits.length ? hits.map(([id, d], i) => `<button class="menu-item${i === cur ? ' cur' : ''}" data-op="${id}" title="${esc(d.tip)}"><span>${esc(d.label)}</span><small>${d.group}</small></button>`).join('') : '<p class="muted small">No node matches.</p>';
    list.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => { cur = 0; draw(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); cur = (cur + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % Math.max(1, hits.length); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(hits[cur]?.[0]); }
    else if (e.key === 'Tab') e.preventDefault();
  });
  list.addEventListener('click', e => choose(((e.target as HTMLElement).closest('[data-op]') as HTMLElement | null)?.dataset.op));
  draw();
  placeMenu(m, 0, x, y);
  input.focus();
}

/** Menu entries that add a node: a search, then every kind by group. */
function addItems(x: number, y: number, filter: Filter, pick: (op: string) => void): MItem[] {
  const ds = listed().filter(([, d]) => filter(d));
  return [{ label: 'Search…', ico: 'search', kbd: 'Tab', run: () => palette(x, y, filter, pick) },
    ...[...new Set(ds.map(([, d]) => d.group))].map(gr => ({ label: gr, sub: ds.filter(([, d]) => d.group === gr).map(([id, d]) => ({ label: d.label, hint: d.tip, run: () => pick(id) })) }))];
}

// ------------------------------------------------------------------ edits
/** One change to the graph, as one undo step. */
function apply(next: NodeGraph | null, label: string) {
  if (!open || !next) return;
  const before = graph();
  if (next === before) return;
  open.doc.edit(next);
  open.doc.commit(before, label);
}
/** Connects two nodes if the graph allows it; null (and `refusal` says why, unless it is a loop) if not. */
let refusal = '';
function link(g: NodeGraph, from: string, to: string, port: number): NodeGraph | null {
  refusal = open!.doc.refuse?.(g, from, to, port) ?? '';
  return refusal ? null : connect(g, from, to, port);
}
/** The selection without the node that has to stay. */
const free = (ids: Iterable<string>) => { const g = graph(); return [...ids].filter(id => !(open!.doc.fixedOut && id === g.out)); };
/** Moves nodes: nothing in the terrain changes, so nothing is worked out again. */
function relayout(next: NodeGraph, undoLabel?: string) {
  open!.doc.move(next, graph(), undoLabel);
  syncNodeEditor(A);
}

interface Link { from?: string; to?: WireRef; onWire?: WireRef }
/** Adds a node at a place on the canvas, wired up as `link` says, and selects it. */
function addNode(op: string, p: Pt, link: Link = {}) {
  const def = defs()[op], before = graph(), t = A.t!;
  if (!def || (def.hidden && before.nodes.some(n => n.op === op))) return;
  // a shape starts in the middle of the terrain, at a size that suits it
  const params = op === 'shape' ? { ...geoOf(newShape('plateau', (t.w - 1) * t.cell, (t.h - 1) * t.cell)) } : { ...def.defaults };
  let x = snap(p[0]), y = snap(p[1]);
  while (before.nodes.some(n => n.x === x && n.y === y)) { x += GRID * 2; y += GRID * 2; }
  const n: UNode = { id: nodeId(), op, params, in: def.inputs.map((_v, k) => (k === 0 && link.from ? link.from : null)), x, y };
  let next: NodeGraph | null = link.onWire ? insertOnWire(before, n, link.onWire.to, link.onWire.port) : { ...before, nodes: [...before.nodes, n] };
  if (link.to) next = connect(next, n.id, link.to.to, link.to.port);
  open!.sel = new Set([n.id]); open!.wire = null;
  apply(next, `Add node: ${def.label}`);
}

function deleteSelection() {
  const st = open!, g = graph();
  if (st.wire) { const w = st.wire; st.wire = null; apply(connect(g, null, w.to, w.port), 'Disconnect'); return; }
  if (!st.sel.size) return;
  const ids = free(st.sel);
  if (!ids.length) { toast('The output is part of every graph: it stays'); return; }
  st.sel = new Set();
  apply(removeNodes(g, ids), ids.length > 1 ? `Delete ${ids.length} nodes` : 'Delete node');
}
function copySelection(): boolean {
  const st = open!;
  if (!st.sel.size) return false;
  const ids = new Set(free(st.sel));
  if (!ids.size) return false;
  clip = graph().nodes.filter(n => ids.has(n.id)).map(n => structuredClone(n));
  clipDefs = st.doc.defs;
  toast(clip.length > 1 ? `${clip.length} nodes copied` : 'Node copied');
  return true;
}
function addCopies(ns: UNode[], label: string) {
  const g = graph();
  open!.sel = new Set(ns.map(n => n.id)); open!.wire = null;
  apply({ ...g, nodes: [...g.nodes, ...ns] }, label);
}
function paste(p?: Pt) {
  const clip = pasteable();
  if (!clip.length) return;
  const have = new Set(graph().nodes.map(n => n.id)), [x, y] = p ?? last?.world ?? centre();
  const bx = Math.min(...clip.map(n => n.x)), by = Math.min(...clip.map(n => n.y));
  addCopies(cloneNodes(clip, snap(x - bx), snap(y - by), id => have.has(id)), clip.length > 1 ? 'Paste nodes' : 'Paste node');
}
function duplicateSelection() {
  const ids = new Set(free(open!.sel)), ns = graph().nodes.filter(n => ids.has(n.id));
  if (ns.length) addCopies(cloneNodes(ns, GRID * 3, GRID * 3), ns.length > 1 ? 'Duplicate nodes' : 'Duplicate node');
}
function setResult(id: string) { const g = graph(); if (!open!.doc.fixedOut && g.out !== id) apply({ ...g, out: id }, 'Set result node'); }
function resetNode(id: string) {
  const g = graph(), n = nodeOf(id), d = n && defs()[n.op];
  if (n && d && n.op !== 'shape') apply({ ...g, nodes: g.nodes.map(x => (x.id === id ? { ...x, params: { ...d.defaults } } : x)) }, 'Reset node');
}
function tidyUp() { const g = graph(); relayout(tidy(g, sizeOf), 'Tidy up nodes'); fit(); }
function toggle(k: keyof typeof ui) {
  ui = { ...ui, [k]: !ui[k] }; store('nodeEditorUi', ui);
  if (k === 'thumbs') { open!.shown = null; syncNodeEditor(A); } // the nodes change height
  else { chrome(); applyView(); scheduleThumbs(); }
}
function toggleMax() { root().classList.toggle('max'); chrome(); applyView(); }

/** What a right-click offers, by what is under the pointer. */
function contextMenu(e: MouseEvent) {
  const st = open!, tg = e.target as HTMLElement, x = e.clientX, y = e.clientY, p = toWorld(e), g = graph();
  const inp = tg.closest('[data-in]') as HTMLElement | null, out = tg.closest('[data-out]') as HTMLElement | null;
  const wireEl = tg.closest('.ne-wire') as HTMLElement | null, box = tg.closest('.ne-node') as HTMLElement | null;
  if (inp) {
    const to: WireRef = { to: inp.dataset.in!, port: Number(inp.dataset.port) }, n = nodeOf(to.to)!, name = defs()[n.op]?.inputs[to.port] ?? 'input';
    showMenu(x, y, [
      { label: 'Disconnect', ico: 'unlink', off: !n.in[to.port], run: () => apply(connect(graph(), null, to.to, to.port), 'Disconnect') }, null,
      { head: `Add a node into ${name}` }, ...addItems(x, y, any, op => addNode(op, [n.x - NW - 60, inPort(n, to.port)[1] - HEAD / 2], { to })),
    ]);
    return;
  }
  if (out) {
    const id = out.dataset.out!, n = nodeOf(id)!, fed = consumers(g, id);
    showMenu(x, y, [
      { head: 'Add a node after this one' }, ...addItems(x, y, takesInput, op => addNode(op, [n.x + NW + 60, n.y], { from: id })), null,
      ...(st.doc.fixedOut ? [] : [{ label: 'Set as result', ico: 'target', off: g.out === id, run: () => setResult(id) }] as MItem[]),
      { label: fed.length > 1 ? `Disconnect ${fed.length} outputs` : 'Disconnect output', ico: 'unlink', off: !fed.length, run: () => { const cur = graph(); apply({ ...cur, nodes: cur.nodes.map(m => (m.in.includes(id) ? { ...m, in: m.in.map(v => (v === id ? null : v)) } : m)) }, 'Disconnect'); } },
    ]);
    return;
  }
  if (wireEl) {
    const w: WireRef = { to: wireEl.dataset.wto!, port: Number(wireEl.dataset.wport) };
    select([], w);
    showMenu(x, y, [
      { head: 'Insert a node here' }, ...addItems(x, y, takesInput, op => addNode(op, [p[0] - NW / 2, p[1] - HEAD], { onWire: w })), null,
      { label: 'Delete connection', ico: 'trash', kbd: 'Del', danger: true, run: deleteSelection },
    ]);
    return;
  }
  if (box) {
    const id = box.dataset.n!;
    if (!st.sel.has(id) || st.wire) select([id]);
    const many = st.sel.size > 1, n = nodeOf(id)!, d = defs()[n.op], ids = [...st.sel], stays = !!st.doc.fixedOut && !many && g.out === id;
    const wired = g.nodes.some(m => m.in.some(v => v && st.sel.has(v) !== st.sel.has(m.id)));
    showMenu(x, y, [
      ...(many || st.doc.fixedOut ? [] : [{ label: 'Set as result', ico: 'target', off: g.out === id, run: () => setResult(id) }, null] as MItem[]),
      { label: 'Duplicate', ico: 'duplicate', kbd: 'Ctrl+D', off: stays, run: duplicateSelection },
      { label: 'Copy', ico: 'copy', kbd: 'Ctrl+C', off: stays, run: () => { copySelection(); } },
      { label: 'Cut', ico: 'scissors', kbd: 'Ctrl+X', off: stays, run: () => { if (copySelection()) deleteSelection(); } }, null,
      { label: many ? 'Disconnect from the rest' : 'Disconnect', ico: 'unlink', off: !wired, hint: 'Takes off every wire into and out of the selection', run: () => apply(isolate(graph(), ids), 'Disconnect') },
      ...(many || !d ? [] : [
        { label: 'Remove, keep the wiring', ico: 'merge', off: !d.inputs.length || stays, hint: 'Whatever this node fed is fed by its first input instead', run: () => { open!.sel = new Set(); apply(dissolveNode(graph(), id), 'Remove node'); } },
        { label: 'Reset settings', ico: 'refresh', off: n.op === 'shape' || !Object.keys(d.defaults).length, run: () => resetNode(id) },
      ] as MItem[]),
      { label: many ? 'Frame selection' : 'Frame', ico: 'frame', kbd: 'F', run: () => fit(open!.sel) }, null,
      { label: many ? `Delete ${st.sel.size} nodes` : 'Delete', ico: 'trash', kbd: 'Del', danger: true, off: stays, run: deleteSelection },
    ]);
    return;
  }
  showMenu(x, y, [
    { head: 'Add a node' }, ...addItems(x, y, any, op => addNode(op, p)), null,
    { label: pasteable().length > 1 ? `Paste ${pasteable().length} nodes` : 'Paste', ico: 'copy', kbd: 'Ctrl+V', off: !pasteable().length, run: () => paste(p) },
    { label: 'Select all', kbd: 'Ctrl+A', off: !g.nodes.length, run: () => select(graph().nodes.map(n => n.id)) }, null,
    { label: 'Frame everything', ico: 'frame', kbd: 'Home', off: !g.nodes.length, run: () => fit() },
    { label: 'Tidy up', ico: 'tidy', off: g.nodes.length < 2, hint: 'Lays the nodes out in columns, in the order they are worked out', run: tidyUp },
  ]);
}

/** The panel is resized by its bottom-right corner; the size is kept for next time. It never reaches outside the window. */
function keepSize(el: HTMLElement) {
  if (!el.dataset.sized) {
    el.dataset.sized = '1';
    const saved = load<{ w: number; h: number } | null>('nodeEditorSize2', null);
    if (saved) { el.style.width = `${saved.w}px`; el.style.height = `${saved.h}px`; }
    let timer = 0;
    new ResizeObserver(() => {
      if (!el.classList.contains('show') || !open) return;
      drawMap();
      if (!open.fitted) { open.shown = null; syncNodeEditor(A); }
      if (el.classList.contains('max')) return;
      // while it is being resized: stop at the window's edge, from where the panel is
      const r = el.getBoundingClientRect(), maxW = window.innerWidth - 8 - r.left, maxH = window.innerHeight - 8 - r.top;
      if (r.width > maxW + 0.5) el.style.width = `${Math.max(200, maxW)}px`;
      if (r.height > maxH + 0.5) el.style.height = `${Math.max(120, maxH)}px`;
      if (!el.style.width) return; // only a size the user set is remembered
      clearTimeout(timer);
      timer = window.setTimeout(() => store('nodeEditorSize2', { w: el.offsetWidth, h: el.offsetHeight }), 300);
    }).observe(el);
  }
  // on opening: a remembered size may not fit where the panel starts, so move it up and left until it does
  const r = el.getBoundingClientRect(), w = Math.min(r.width, window.innerWidth - 16), hgt = Math.min(r.height, window.innerHeight - 16);
  if (w < r.width) el.style.width = `${w}px`;
  if (hgt < r.height) el.style.height = `${hgt}px`;
  if (r.left + w > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - 8 - w)}px`;
  if (r.top + hgt > window.innerHeight - 8) el.style.top = `${Math.max(8, window.innerHeight - 8 - hgt)}px`;
}

// ------------------------------------------------------------------ input
/** Follows the pointer until the button is let go. `moved` is false for a plain click. */
function track(e: PointerEvent, move: (ev: PointerEvent) => void, up: (ev: PointerEvent, moved: boolean) => void) {
  let moved = false;
  const mv = (ev: PointerEvent) => { if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return; moved = true; if (open) move(ev); };
  const done = (ev: PointerEvent) => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', done); window.removeEventListener('pointercancel', done); if (open) up(ev, moved); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', done); window.addEventListener('pointercancel', done);
}

let bound = false;
function bind(el: HTMLElement) {
  if (bound) return;
  bound = true;
  const under = (ev: PointerEvent, s: string) => (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest(s) as HTMLElement | null;

  const acts: Record<string, () => void> = {
    close: closeNodeEditor,
    add: () => { const r = q('.ne-bar [data-act=add]').getBoundingClientRect(); palette(r.left, r.bottom + 6, any, op => addNode(op, centre())); },
    undo: () => A.undo(), redo: () => A.redo(),
    dup: duplicateSelection, del: deleteSelection, tidy: tidyUp,
    zoomin: () => zoomBy(1.25), zoomout: () => zoomBy(0.8), zoom100: () => zoomBy(1, 1), fit: () => fit(open!.sel),
    thumbs: () => toggle('thumbs'), lib: () => toggle('lib'), insp: () => toggle('insp'), map: () => toggle('map'), max: toggleMax,
    result: () => { if (open!.sel.size === 1) setResult([...open!.sel][0]); },
    reset: () => { if (open!.sel.size === 1) resetNode([...open!.sel][0]); },
    unlink: () => apply(isolate(graph(), open!.sel), 'Disconnect'),
  };

  el.addEventListener('click', e => {
    if (!open) return;
    const tg = e.target as HTMLElement, data = (k: string) => (tg.closest(`[data-${k}]`) as HTMLElement | null)?.dataset[k];
    const act = data('act'), res = data('result'), goto = data('goto'), unplug = data('unplug');
    if (act) acts[act]?.();
    else if (res) setResult(res);
    else if (goto) { select([goto]); reveal(goto); }
    else if (unplug && open.sel.size === 1) apply(connect(graph(), null, [...open.sel][0], Number(unplug)), 'Disconnect');
  });
  el.addEventListener('dblclick', e => {
    if (!open) return;
    const tg = e.target as HTMLElement;
    if (tg.closest('.ne-bar') && !tg.closest('button')) { toggleMax(); return; }
    if (!tg.closest('.ne-view') || tg.closest('.ne-node, .ne-wire, .ne-map')) return;
    const p = toWorld(e);
    palette(e.clientX, e.clientY, any, op => addNode(op, p));
  });
  el.addEventListener('contextmenu', e => {
    if (!open) return;
    const tg = e.target as HTMLElement;
    if (tg.matches('input[type=text], input[type=number]')) return; // the browser's own: paste, spelling
    e.preventDefault();
    if (tg.closest('.ne-view') && !tg.closest('.ne-map')) contextMenu(e);
  });
  el.addEventListener('wheel', e => {
    if (!open || !(e.target as HTMLElement).closest('.ne-view')) return;
    e.preventDefault();
    closeMenus();
    const r = q('.ne-view').getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, open.view.k * Math.exp(-clamp(e.deltaY, -120, 120) * 0.0022));
  }, { passive: false });
  el.addEventListener('pointermove', e => {
    if (!open) return;
    last = (e.target as HTMLElement).closest('.ne-view') ? { world: toWorld(e), x: e.clientX, y: e.clientY } : null;
  });
  el.addEventListener('pointerleave', () => { last = null; });

  // ---- settings: the sliders on a node and the fields in the panel are the same setting
  const setParam = (g: NodeGraph, id: string, k: string, v: any): NodeGraph => ({ ...g, nodes: g.nodes.map(n => (n.id === id ? { ...n, params: { ...n.params, [k]: v } } : n)) });
  let sliderStart: NodeGraph | null = null;
  el.addEventListener('input', e => {
    if (!open) return;
    const tg = e.target as HTMLInputElement;
    if (tg.classList.contains('ne-lib-q')) { renderLibrary(); return; }
    const id = (tg.closest('[data-n]') as HTMLElement | null)?.dataset.n, k = tg.dataset.nk;
    if (!id || !k || tg.type !== 'range') return;
    const before = graph(), n = nodeOf(id)!, def = defs()[n.op], d = def ? slidersOf(def, A.t).find(s => s.k === k) : undefined;
    sliderStart ??= before;
    const next = setParam(before, id, k, Number(tg.value));
    open.shown = next; // the slider under the pointer stays: no redraw
    open.doc.edit(next);
    el.querySelectorAll<HTMLInputElement>(`${sel(id)} [data-nk="${k}"]`).forEach(x => { if (x !== tg) x.value = tg.value; });
    el.querySelectorAll(`${sel(id)} output[data-ok="${k}"]`).forEach(o => { o.textContent = (d?.fmt ?? String)(Number(tg.value)); });
  });
  el.addEventListener('change', e => {
    if (!open) return;
    const tg = e.target as HTMLInputElement;
    if (tg.dataset.meta) { open.doc.meta?.(tg.dataset.meta, tg.value); return; }
    const id = (tg.closest('[data-n]') as HTMLElement | null)?.dataset.n, k = tg.dataset.nk;
    if (!id || !k) return;
    if (tg.type === 'text' || tg.type === 'color') apply(setParam(graph(), id, k, tg.value.trim()), 'Node setting');
    else if (tg.tagName === 'SELECT') {
      const before = graph();
      // a generator's kind brings its own settings along
      const params = (n: UNode) => (n.op === 'generate' && k === 'preset' ? { ...defaultGen(tg.value as any, Number(n.params.seed) || 1) } : { ...n.params, [k]: tg.value });
      apply({ ...before, nodes: before.nodes.map(n => (n.id === id ? { ...n, params: params(n) } : n)) }, 'Node setting');
    } else if (tg.type === 'number') {
      const v = Number(tg.value);
      if (tg.value === '' || !Number.isFinite(v)) { open.shown = null; syncNodeEditor(A); return; }
      apply(setParam(graph(), id, k, tg.min === '' ? v : clamp(v, Number(tg.min), Number(tg.max))), 'Node setting');
    } else if (sliderStart) { const before = sliderStart; sliderStart = null; open.shown = graph(); open.doc.commit(before, 'Node setting'); }
  });

  // ---- keyboard: while the editor has it, keys are the editor's
  el.addEventListener('keydown', e => {
    if (!open) return;
    const tg = e.target as HTMLElement, mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (tg.matches('input:not([type=range]), select, textarea')) { if (e.key === 'Escape') { e.stopPropagation(); el.focus({ preventScroll: true }); } return; }
    const done = () => { e.preventDefault(); e.stopPropagation(); };
    if (mod) {
      if (k === 'a') { done(); select(graph().nodes.map(n => n.id)); }
      else if (k === 'c') { done(); copySelection(); }
      else if (k === 'x') { done(); if (copySelection()) deleteSelection(); }
      else if (k === 'v') { done(); paste(); }
      else if (k === 'd') { done(); duplicateSelection(); }
      else if (k === '0') { done(); fit(); }
      else if (k === '1') { done(); zoomBy(1, 1); }
      else if (k === '=' || k === '+') { done(); zoomBy(1.25); }
      else if (k === '-') { done(); zoomBy(0.8); }
      return; // undo, redo and save are the app's
    }
    e.stopPropagation(); // no tool shortcuts from here
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelection(); }
    else if (e.key === 'Tab' || (e.shiftKey && k === 'a')) {
      e.preventDefault();
      const r = q('.ne-view').getBoundingClientRect(), p = last?.world ?? centre();
      palette(last?.x ?? r.left + r.width / 2 - 120, last?.y ?? r.top + 40, any, op => addNode(op, p));
    }
    else if (k === 'f') { e.preventDefault(); fit(open.sel); }
    else if (e.key === 'Home') { e.preventDefault(); fit(); }
    else if (e.key === 'Escape') { if (open.sel.size || open.wire) select([]); }
    else if (e.code === 'Space') { e.preventDefault(); space = true; q('.ne-view').classList.add('can-pan'); }
    else if (e.key.startsWith('Arrow') && open.sel.size && !tg.matches('input')) {
      e.preventDefault();
      const d = e.shiftKey ? 1 : GRID, dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0, g = graph();
      relayout({ ...g, nodes: g.nodes.map(n => (open!.sel.has(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)) });
    }
  });
  window.addEventListener('keyup', e => { if (e.code === 'Space' && space) { space = false; document.querySelector('.ne-view')?.classList.remove('can-pan'); } });

  // ---- pointer
  const pan = (e: PointerEvent) => {
    const v0 = open!.view, vp = q('.ne-view');
    vp.classList.add('panning');
    track(e, ev => { open!.view = { k: v0.k, x: v0.x + ev.clientX - e.clientX, y: v0.y + ev.clientY - e.clientY }; applyView(); }, () => vp.classList.remove('panning'));
  };

  /** Rubber-band selection on the empty canvas; a plain click clears the selection. */
  const marquee = (e: PointerEvent) => {
    const box = q('.ne-marquee'), vp = q('.ne-view'), a = toWorld(e), keep = e.shiftKey || e.ctrlKey || e.metaKey ? new Set(open!.sel) : new Set<string>();
    track(e, ev => {
      const r = vp.getBoundingClientRect(), x0 = Math.min(e.clientX, ev.clientX) - r.left, y0 = Math.min(e.clientY, ev.clientY) - r.top;
      Object.assign(box.style, { display: 'block', left: `${x0}px`, top: `${y0}px`, width: `${Math.abs(ev.clientX - e.clientX)}px`, height: `${Math.abs(ev.clientY - e.clientY)}px` });
      const b = toWorld(ev), lx = Math.min(a[0], b[0]), hx = Math.max(a[0], b[0]), ly = Math.min(a[1], b[1]), hy = Math.max(a[1], b[1]);
      const hit = graph().nodes.filter(n => { const s = sizeOf(n); return n.x < hx && n.x + s.w > lx && n.y < hy && n.y + s.h > ly; }).map(n => n.id);
      open!.sel = new Set([...keep, ...hit]); open!.wire = null;
      vp.querySelectorAll<HTMLElement>('.ne-node').forEach(x => x.classList.toggle('sel', open!.sel.has(x.dataset.n!)));
    }, (_ev, moved) => {
      box.style.display = 'none';
      if (moved || open!.sel.size !== keep.size || open!.wire) { if (!moved) open!.sel = keep; open!.wire = null; selChanged(); }
    });
  };

  /** Moves every selected node with the one under the pointer; the wires follow. */
  const dragNodes = (e: PointerEvent, id: string, wasSelected: boolean) => {
    const g = graph(), a = toWorld(e), moving = g.nodes.filter(n => open!.sel.has(n.id)), lead = nodeOf(id)!, pos: Pos = new Map();
    track(e, ev => {
      const b = toWorld(ev);
      // the grabbed node lands on the grid and the rest keep their places around it
      const dx = ev.altKey ? b[0] - a[0] : snap(lead.x + b[0] - a[0]) - lead.x, dy = ev.altKey ? b[1] - a[1] : snap(lead.y + b[1] - a[1]) - lead.y;
      for (const n of moving) {
        const p: Pt = [Math.round(n.x + dx), Math.round(n.y + dy)];
        pos.set(n.id, p);
        const box = el.querySelector<HTMLElement>(`.ne-nodes ${sel(n.id)}`);
        if (box) { box.style.left = `${p[0]}px`; box.style.top = `${p[1]}px`; }
      }
      drawWires(pos);
    }, (_ev, moved) => {
      // a click on one of several selected nodes leaves just that one selected
      if (!moved) { if (wasSelected && open!.sel.size > 1 && !e.shiftKey && !e.ctrlKey && !e.metaKey) select([id]); return; }
      if (graph() !== g || !pos.size) { open!.shown = null; syncNodeEditor(A); return; }
      // a new place changes nothing in the terrain: no undo step, no recompute
      relayout({ ...g, nodes: g.nodes.map(n => { const p = pos.get(n.id); return p ? { ...n, x: p[0], y: p[1] } : n; }) });
    });
  };

  /**
   * Pulls a wire. From an output (`from`): to an input, a node, or the empty canvas, where it asks
   * which node to add. `lift` is the input an existing wire was picked up from: it lets go of that
   * input wherever it lands. From an empty input (`into`): the same, the other way round.
   */
  const dragWire = (e: PointerEvent, end: { from: string; lift?: WireRef } | { into: WireRef }) => {
    const vp = q('.ne-view'), g = graph();
    const fixed: Pt = 'from' in end ? outPort(nodeOf(end.from)!) : inPort(nodeOf(end.into.to)!, end.into.port);
    const lift = 'from' in end ? end.lift : undefined;
    const temp = () => q<SVGPathElement>('.ne-wires .temp');
    const draw = (ev: PointerEvent) => { const p = toWorld(ev); temp().setAttribute('d', 'from' in end ? wire(fixed, p) : wire(p, fixed)); };
    vp.classList.add('linking');
    if (lift) { drawWires(undefined, lift); draw(e); }
    track(e, draw, (ev, moved) => {
      vp.classList.remove('linking');
      temp().setAttribute('d', '');
      if (graph() !== g) { open!.shown = null; syncNodeEditor(A); return; }
      if (!moved) { if (lift) drawWires(); return; }
      const p = toWorld(ev), inside = !!under(ev, '.ne-view') && !under(ev, '.ne-map');
      const base = lift ? connect(g, null, lift.to, lift.port)! : g; // the picked-up wire has left its input
      const label = lift ? 'Move connection' : 'Connect nodes';
      const finish = (next: NodeGraph | null) => { if (next) apply(next, label); else { if (refusal) toast(refusal, 'err'); else A.toastLoop(); drawWires(); } };
      if ('from' in end) {
        const port = under(ev, '[data-in]'), box = under(ev, '.ne-node');
        if (port) { finish(link(base, end.from, port.dataset.in!, Number(port.dataset.port))); return; }
        if (box && box.dataset.n !== end.from) {
          // onto a node: its first free input, or its first
          const n = nodeOf(box.dataset.n!)!, spare = n.in.findIndex(v => !v);
          if (n.in.length) { finish(link(base, end.from, n.id, spare < 0 ? 0 : spare)); return; }
        }
        if (lift) { apply(base, 'Disconnect'); return; }
        if (inside && !box) palette(ev.clientX, ev.clientY, takesInput, op => addNode(op, [p[0], p[1] - HEAD - ROW / 2], { from: end.from }));
        return;
      }
      const src = under(ev, '.ne-node');
      if (src) { if (src.dataset.n !== end.into.to) finish(link(base, src.dataset.n!, end.into.to, end.into.port)); return; }
      if (inside) palette(ev.clientX, ev.clientY, any, op => addNode(op, [p[0] - NW, p[1] - HEAD / 2], { to: end.into }));
    });
  };

  /** A library entry: click to add in the middle of the view, or drag it to where it should go. */
  const dragLibrary = (e: PointerEvent, op: string) => {
    let ghost: HTMLElement | null = null;
    track(e, ev => {
      if (!ghost) { ghost = h(`<div class="ne-ghost">${esc(defs()[op].label)}</div>`); document.body.appendChild(ghost); }
      ghost.style.left = `${ev.clientX + 10}px`; ghost.style.top = `${ev.clientY + 8}px`;
    }, (ev, moved) => {
      ghost?.remove();
      if (!moved) addNode(op, (([x, y]) => [x - NW / 2, y - 60] as Pt)(centre()));
      else if (under(ev, '.ne-view')) addNode(op, (([x, y]) => [x - NW / 2, y - HEAD / 2] as Pt)(toWorld(ev)));
    });
  };

  el.addEventListener('pointerdown', e => {
    if (!open) return;
    const tg = e.target as HTMLElement;
    if (!tg.matches('input, select')) el.focus({ preventScroll: true });
    const lib = tg.closest('[data-lib]') as HTMLElement | null;
    if (lib && e.button === 0) { e.preventDefault(); dragLibrary(e, lib.dataset.lib!); return; }
    if (!tg.closest('.ne-view')) return;
    const map = tg.closest('.ne-map') as SVGSVGElement | null;
    if (map) {
      if (e.button !== 0) return;
      e.preventDefault();
      // the middle of the view goes to where the pointer is on the map
      const go = (ev: PointerEvent) => { const m = map.getScreenCTM(); if (!m) return; const p = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(m.inverse()), vp = q('.ne-view'), k = open!.view.k; open!.view = { k, x: vp.clientWidth / 2 - p.x * k, y: vp.clientHeight / 2 - p.y * k }; applyView(); };
      go(e); track(e, go, () => {});
      return;
    }
    if (e.button === 1 || (e.button === 0 && space)) { e.preventDefault(); pan(e); return; }
    if (e.button !== 0) return;
    const out = tg.closest('[data-out]') as HTMLElement | null, inp = tg.closest('[data-in]') as HTMLElement | null;
    if (out) { e.preventDefault(); dragWire(e, { from: out.dataset.out! }); return; }
    if (inp) {
      e.preventDefault();
      const into: WireRef = { to: inp.dataset.in!, port: Number(inp.dataset.port) }, src = nodeOf(into.to)?.in[into.port];
      dragWire(e, src && nodeOf(src) ? { from: src, lift: into } : { into });
      return;
    }
    const wireEl = tg.closest('.ne-wire') as HTMLElement | null;
    if (wireEl) { e.preventDefault(); select([], { to: wireEl.dataset.wto!, port: Number(wireEl.dataset.wport) }); return; }
    const box = tg.closest('.ne-node') as HTMLElement | null;
    if (!box) { e.preventDefault(); marquee(e); return; }
    const id = box.dataset.n!, was = open.sel.has(id), add = e.shiftKey || e.ctrlKey || e.metaKey;
    if (add) { const next = new Set(open.sel); if (was) next.delete(id); else next.add(id); select(next); }
    else if (!was || open.wire) select([id]);
    if (tg.closest('input, select, button') || (add && was)) return;
    e.preventDefault();
    dragNodes(e, id, was);
  });
}
