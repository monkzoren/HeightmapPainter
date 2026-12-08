import { openWorld, openNewWorld, isWorld, type WorldView } from './world/view';
import { Terrain, type Layer, type Rect, isProcedural } from './core/terrain';
import { History, layerSnapshot, type Entry } from './core/history';
import { Stroke, applyRamp, DEFAULT_BRUSH, falloff, type BrushSettings, type SculptTool } from './core/brush';
import { TileRecorder } from './core/history';
import { JobRunner, isCancel } from './core/jobs';
import { MIN_BIOME_BLEND, SHAPE_PRESETS, biomeGeo, biomeShares, geoOf, moveShape, newBiome, newShape, shapeBounds, type Biome, type Shape } from './core/shapes';
import { bindGizmo, updateGizmo } from './ui/gizmo';
import { openNodeEditor, syncNodeEditor } from './ui/nodes';
import { starterGraph, type NodeGraph } from './core/nodegraph';
import { OPS } from './core/ops';
import type { HeavyJob } from './core/graph';

/** True for a shape that changes no heights: it only marks an area. */
const flat = (s: Shape) => s.mode === 'add' && s.amount === 0;

/** A heavy job on its way to the worker, with the terrain it is for. */
interface HeavyWork { t: Terrain; job: HeavyJob & { token: number } }
import { DEFAULT_SURFACE, maskAreas, maskSize, newSurface, normaliseLook, previewSim, resizeMask, stampMask, type SurfaceData, type SurfaceLayer, type SurfaceSettings } from './core/surface';
import { copyType, isBuiltIn, sanitiseType, setType, starterType, typeOf, type SurfaceType } from './core/surftype';
import { layoutType, openSurfaceEditor } from './ui/surfnodes';
import { smoothstep } from './core/noise';
import { zoneStats, initialSlots, correctSlots, zoneError, MAIN_ZONES, type ZoneStats } from './core/calibrate';
import { Renderer, DISPLAYS, type Display } from './render/renderer';
import { computeLightmap } from './render/lightmap';
import type { TerrainJob } from './workers/terrain.worker';
import type { Platform, ProjectMeta } from './platform';
import { saveProject, loadProject, metaOf, thumbnail, canvasBlob, type SavedView } from './project';
import { icon } from './ui/icons';
import { fmtLength, likeness, niceLength, orbitMetresPerPx } from './core/scale';
import { $, $$, esc, toast, popup } from './ui/dom';
import { renderLayers, bindLayers, renderInspector, bindInspector, renderCtxbar, bindCtxbar, surfaceStatus } from './ui/panels';
import { Library } from './ui/library';
import { UnrealLink } from './link/unreal';
import { openUnreal } from './ui/unreal';
import { openNewTerrain, openImport, openExport, openProcess, openSettings, openResize, openShortcuts, quickExport, processOpen, cancelProcess } from './ui/dialogs';

export type Workspace = 'sculpt' | 'surface';
export type SurfaceTool = 'hand' | 'silt' | 'debris' | 'flow' | 'bare' | 'erase' | 'mask';
export type Tool = 'hand' | SculptTool | SurfaceTool;

interface ToolDef { id: Tool; key: string; label: string; icon: string; tip: string }

export const SCULPT_TOOLS: ToolDef[] = [
  { id: 'hand', key: 'H', label: 'Navigate', icon: 'hand', tip: 'Drag to pan (orbit in 3D)' },
  { id: 'raise', key: 'B', label: 'Raise / lower', icon: 'raise', tip: 'Paint to raise, hold Alt to lower' },
  { id: 'smooth', key: 'S', label: 'Smooth', icon: 'smooth', tip: 'Softens bumps and steps' },
  { id: 'flatten', key: 'F', label: 'Flatten', icon: 'flatten', tip: 'Levels to the height under the first click · Alt+click picks a height' },
  { id: 'terrace', key: 'T', label: 'Terrace', icon: 'terrace', tip: 'Cuts terraces into slopes' },
  { id: 'noise', key: 'N', label: 'Noise', icon: 'noise', tip: 'Adds fractal detail · Alt subtracts' },
  { id: 'erode', key: 'E', label: 'Erode', icon: 'erode', tip: 'Water erosion under the brush' },
  { id: 'ramp', key: 'R', label: 'Ramp / road', icon: 'ramp', tip: 'Drag a straight ramp between two heights' },
  { id: 'pick', key: 'I', label: 'Pick height', icon: 'pick', tip: 'Click to set the Flatten height' },
];
export const SURFACE_TOOLS: ToolDef[] = [
  { id: 'hand', key: 'H', label: 'Navigate', icon: 'hand', tip: 'Drag to pan (orbit in 3D)' },
  { id: 'silt', key: 'S', label: 'Silt', icon: 'silt', tip: 'Paint water-laid silt' },
  { id: 'debris', key: 'D', label: 'Debris', icon: 'debris', tip: 'Paint debris / gravel' },
  { id: 'flow', key: 'W', label: 'Flow', icon: 'flow', tip: 'Paint runoff channels' },
  { id: 'bare', key: 'K', label: 'Bare rock', icon: 'bare', tip: 'Suppress the procedural layers' },
  { id: 'erase', key: 'E', label: 'Erase paint', icon: 'eraser', tip: 'Remove painted surface' },
  { id: 'mask', key: 'M', label: 'Surface mask', icon: 'mask', tip: 'Paint where the selected surface shows · Alt paints it out' },
];
const TOOL_GROUPS: Record<Workspace, Tool[][]> = {
  sculpt: [['hand'], ['raise', 'smooth', 'flatten', 'terrace'], ['noise', 'erode', 'ramp'], ['pick']],
  surface: [['hand'], ['silt', 'debris', 'flow', 'bare'], ['erase'], ['mask']],
};

export const isMac = /Mac/.test(navigator.platform);
export const MOD = isMac ? '⌘' : 'Ctrl';

export function load<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(`hmp.${k}`);
    if (!v) return d;
    const parsed = JSON.parse(v);
    if (d && typeof d === 'object' && !Array.isArray(d) && parsed && typeof parsed === 'object') return { ...d, ...parsed };
    return parsed;
  } catch { return d; }
}
export function store(k: string, v: unknown) { try { localStorage.setItem(`hmp.${k}`, JSON.stringify(v)); } catch { /* storage unavailable */ } }

export interface PaintBrush { size: number; hardness: number; flow: number }
/** The mask of a surface (RGBA8, see core/surface.ts) and its size. */
export interface SurfaceMask { M: Uint8Array; W: number; H: number }

export class App {
  t: Terrain | null = null;
  r!: Renderer;
  hist = new History();
  ws: Workspace = load('ws', 'sculpt' as Workspace);
  sculptTool: Tool = 'raise';
  surfTool: Tool = 'silt';
  brush: BrushSettings = { ...load('brush', DEFAULT_BRUSH), target: -1 };
  paintBrush: PaintBrush = load('paintBrush', { size: 24, hardness: 0.3, flow: 0.6 });
  S: SurfaceSettings = normaliseLook(load('surface', DEFAULT_SURFACE));
  surf = {
    data: null as SurfaceData | null, stale: false, running: false, ms: 0,
    P: null as Uint8ClampedArray | null, W: 0, H: 0, paintDirty: false,
    windWanted: false, windRunning: false,
    /** True while the surface shown comes from the quick preview analysis, not the full one. */
    preview: false, refPixels: null as Uint8ClampedArray | null,
    refBitmap: null as ImageBitmap | null, calibrating: false, calibReport: null as { target: ZoneStats; rendered: ZoneStats } | null,
  };
  terrainJobs = new JobRunner<TerrainJob>(() => new Worker(new URL('./workers/terrain.worker.ts', import.meta.url), { type: 'module' }));
  surfaceJobs = new JobRunner<any>(() => new Worker(new URL('./workers/surface.worker.ts', import.meta.url), { type: 'module' }));
  /** A worker of its own for the terrain's heavy operators (erosion nodes), so cancelling one never touches a process preview. */
  heavyJobs = new JobRunner<TerrainJob>(() => new Worker(new URL('./workers/terrain.worker.ts', import.meta.url), { type: 'module' }));
  /** A second surface worker for quick previews, so they never wait behind a full analysis. */
  previewJobs = new JobRunner<any>(() => new Worker(new URL('./workers/surface.worker.ts', import.meta.url), { type: 'module' }));
  projects: ProjectMeta[] = [];
  library!: Library;
  lastExport: any = load('lastExport', null);
  pins = load<Record<string, boolean>>('pins', { side: true, history: false });
  /** Which cards and sections of the side panel are open, where that differs from how they start. */
  folds = load<Record<string, boolean>>('folds', {});
  isOpen(key: string, def = true) { return this.folds[key] ?? def; }
  /**
   * The card just worked in gets the room: in the Surface workspace, where the two cards compete
   * for height, selecting a layer folds the Surface card and selecting a surface folds the layers; a click on a card's title does the same.
   * Only on a click in the card itself, so nothing moves before the click. Can be turned off in the settings.
   */
  focusCard(card: 'layers' | 'inspector') {
    if (this.ws !== 'surface' || !load('autoFold', true)) return;
    this.setOpen(`surface:${card}`, true);
    this.setOpen(`surface:${card === 'layers' ? 'inspector' : 'layers'}`, false);
  }
  setOpen(key: string, open: boolean) { if (this.folds[key] === open) return; this.folds[key] = open; store('folds', this.folds); }
  busy = false;
  /** Bumped on every document or surface change; the Unreal live link re-sends when it moves. */
  editVersion = 0;
  link = new UnrealLink(this);

  private saveTimer = 0;
  private lightTimer = 0;
  private dirty = false;
  private saving: Promise<void> | null = null;
  private stroke: Stroke | null = null;
  /** A stroke of surface paint, or with `mask` on the mask of a surface. `k`: target texels per terrain texel; `r`: brush radius in target texels. */
  private paintStroke: { last: [number, number]; before: Uint8ClampedArray | Uint8Array; dirty: Rect | null; k: number; r: number; mask?: { s: SurfaceLayer; M: Uint8Array; W: number; H: number; erase: boolean } } | null = null;
  private rampStart: [number, number] | null = null;
  private drag: { kind: 'pan' | 'orbit'; x: number; y: number } | null = null;
  private spaceDown = false;
  private lastPointer: { x: number; y: number } | null = null;

  /** The large-world workspace, while one is open. */
  world: WorldView | null = null;

  constructor(public p: Platform) {}

  get tool(): Tool { return this.ws === 'sculpt' ? this.sculptTool : this.surfTool; }
  get tools(): ToolDef[] { return this.ws === 'sculpt' ? SCULPT_TOOLS : SURFACE_TOOLS; }

  // ================================================================== startup
  async start() {
    const p = this.p;
    document.body.classList.add(p.native ? 'native' : 'web');
    if (isMac) document.body.classList.add('mac');
    document.body.innerHTML = shell(this);
    try {
      this.r = new Renderer($('#canvas-host'));
    } catch (e: any) {
      $('#stage').innerHTML = `<div class="empty-state" style="display:grid"><div class="empty-card"><h1>Can't start the 3D renderer</h1><p>${esc(String(e.message || e))}</p></div></div>`;
      return;
    }
    const v = load<Partial<SavedView>>('view', {});
    this.applyView(v);
    this.r.surface = this.S;
    this.r.onDraw = () => { this.updateZoomLabel(); this.updateScale(); };
    this.r.onTypeError = (type, why) => toast(`The surface type "${type.name}" could not be compiled and is shown as Sediment: ${why.slice(0, 160)}`, 'err');
    this.hist.onChange = () => this.refreshChrome();

    this.library = new Library(this);
    bindLayers($('#layers'), this);
    bindInspector($('#inspector'), this);
    bindCtxbar($('#ctxbar'), this);
    this.bindChrome();
    this.bindCanvas();
    bindGizmo(this);
    this.bindKeys();
    this.bindPanels();
    this.bindDrop();
    this.setWorkspace(this.ws, true);

    this.projects = await p.listProjects().catch(() => []);
    this.library.refresh();
    const lastId = load<string | null>('lastProject', null);
    if (lastId && this.projects.some(x => x.id === lastId)) await this.openProject(lastId);
    this.refreshAll();
    p.win.show();
  }

  // ================================================================== document
  /** Replaces the current document. */
  setTerrain(t: Terrain, opts: { surface?: SurfaceSettings; paint?: { P: Uint8ClampedArray; W: number; H: number } | null; view?: SavedView; surfaces?: { list: SurfaceLayer[]; masks: Map<string, SurfaceMask> }; types?: SurfaceType[] } = {}) {
    this.t = t;
    // erosion nodes go to a worker; a terrain that was composited before (on load) starts over so they do
    t.onHeavy = job => this.queueHeavy(t, job);
    t.composite();
    this.pruneHeavy();
    this.hist.clear();
    if (opts.surface) { this.S = opts.surface; this.r.surface = this.S; }
    this.resetSurfaces(opts.surfaces);
    if (opts.types) { this.types = opts.types; this.r.types = this.types; this.adoptTypes(); }
    this.surf.data = null; this.surf.stale = false; this.surf.preview = false;
    this.heightVersion++;
    this.link.dropRead();
    this.surf.P = opts.paint?.P ?? null; this.surf.W = opts.paint?.W ?? 0; this.surf.H = opts.paint?.H ?? 0; this.surf.paintDirty = false;
    this.r.setSurfaceData(null);
    if (this.surf.P) this.r.setPaint(this.surf.P, this.surf.W, this.surf.H);
    if (opts.view) this.applyView(opts.view);
    [this.r.minH, this.r.maxH] = t.range();
    this.r.setLight(null);
    try { this.r.setTerrain(t); } catch (e: any) { toast(e.message, 'err'); }
    this.scheduleLight(0);
    this.r.fit();
    store('lastProject', t.id);
    this.biomeColours = false;
    this.refreshBiomeColours();
    this.syncSurfaces();
    this.refreshAll();
    if (this.ws === 'surface' || DISPLAYS.find(d => d.id === this.r.display)?.surface) void this.analyzeSurface();
  }

  newProject(t: Terrain) {
    void this.flush();
    this.setTerrain(t, { surface: this.S, types: [] });
    this.dirty = true;
    void this.flush();
  }

  async openProject(id: string) {
    if (this.world?.doc.id === id) return;
    // a large world has a workspace of its own (world/view.ts)
    const raw = await this.p.loadProject(id).catch(() => null);
    if (isWorld(raw)) { await this.flush(); await openWorld(this, raw); return; }
    if (this.world) await this.world.close();
    if (this.t?.id === id) return;
    await this.flush();
    this.setBusy(true, 'Opening…');
    try {
      const r = await loadProject(this.p, id, f => this.progress('Opening', f));
      if (!r) { toast('Project not found', 'err'); return; }
      this.setTerrain(r.t, { surface: r.surface, paint: r.paint, view: r.view, surfaces: r.surfaces, types: r.types });
    } catch (e: any) {
      toast(`Could not open: ${e.message ?? e}`, 'err');
    } finally { this.setBusy(false); }
  }

  async deleteProject(id: string) {
    const m = this.projects.find(x => x.id === id);
    if (!m || !confirm(`Delete "${m.title}"? This removes it from the library folder.`)) return;
    await this.p.deleteProject(id);
    this.projects = this.projects.filter(x => x.id !== id);
    if (this.t?.id === id) { this.t = null; this.dirty = false; this.hist.clear(); this.r.t = null; this.r.draw(); }
    this.library.refresh();
    this.refreshAll();
    toast('Deleted');
  }

  // ================================================================== change propagation
  /** Full recomposite (layer list or properties changed). */
  layersChanged(save = true, heights = true) {
    const t = this.t;
    if (!t) return;
    t.composite();
    this.pruneHeavy();
    [this.r.minH, this.r.maxH] = t.range();
    this.r.updateAll();
    if (heights) { this.heightChanged(); this.scheduleLight(); }
    this.refreshBiomeColours();
    this.syncSurfaces();
    this.refreshPanels();
    if (save) this.scheduleSave();
  }

  regionChanged(r: Rect) {
    const t = this.t;
    if (!t) return;
    r = t.composite(r); // may be more than asked for: a shape above that follows the ground
    this.pruneHeavy();
    this.r.updateRect(r);
    this.heightChanged();
    if (!this.stroke) this.scheduleLight();
  }

  /** Recomputes cast shadows + occlusion shortly after the height or the sun changes. */
  scheduleLight(delay = 200) {
    clearTimeout(this.lightTimer);
    this.lightTimer = window.setTimeout(() => {
      if (!this.t || this.stroke) return;
      try { this.r.setLight(computeLightmap(this.t, this.r.sun)); } catch (e) { console.error(e); }
    }, delay);
  }

  private heightChanged() {
    this.heightVersion++;
    if (this.surf.data && !this.surf.stale) { this.surf.stale = true; this.refreshSurfacePill(); }
  }

  pushLayerEdit(label: string, layer: Layer, before: Float32Array) {
    this.hist.push(layerSnapshot(layer, before, label, () => this.layersChanged()));
  }

  /** Structural change with undo (add / delete / reorder / properties). */
  pushOp(label: string, undo: () => void, redo: () => void, bytes = 0) {
    const e: Entry = {
      label, bytes,
      undo: () => { undo(); this.layersChanged(); },
      redo: () => { redo(); this.layersChanged(); },
    };
    this.hist.push(e);
  }

  /** Property change of a layer, with undo. */
  setLayerProps(l: Layer, patch: Partial<Layer>, label = 'Layer change') {
    const before: Partial<Layer> = {};
    for (const k of Object.keys(patch) as (keyof Layer)[]) (before as any)[k] = l[k];
    Object.assign(l, patch);
    this.pushOp(label, () => Object.assign(l, before), () => Object.assign(l, patch));
    this.layersChanged();
  }

  /** `heights` false: the layer changes no heights (an area for a surface), so the surface analysis stays valid. */
  addLayer(o: Partial<Layer> & { name: string }, index?: number, label = 'New layer', heights = true): Layer | null {
    const t = this.t;
    if (!t) return null;
    const idx = index ?? Math.min(t.layers.length, t.layers.findIndex(l => l.id === t.activeId) + 1 || t.layers.length);
    const prevActive = t.activeId;
    const l = t.addLayer(o, idx);
    t.activeId = l.id;
    this.pushOp(label,
      () => { t.layers.splice(t.layers.indexOf(l), 1); t.activeId = prevActive; },
      () => { t.layers.splice(idx, 0, l); t.activeId = l.id; },
      l.data.byteLength);
    this.layersChanged(true, heights);
    return l;
  }

  deleteLayer(l: Layer) {
    const t = this.t;
    if (!t) return;
    if (t.layers.length <= 1) { toast('A terrain needs at least one layer', 'err'); return; }
    const idx = t.layers.indexOf(l);
    t.layers.splice(idx, 1);
    const prevActive = t.activeId;
    if (t.activeId === l.id) t.activeId = t.layers[Math.max(0, idx - 1)].id;
    const nextActive = t.activeId;
    this.pushOp('Delete layer',
      () => { t.layers.splice(idx, 0, l); t.activeId = prevActive; l.version++; },
      () => { t.layers.splice(t.layers.indexOf(l), 1); t.activeId = nextActive; },
      l.data.byteLength);
    this.layersChanged();
  }

  moveLayer(l: Layer, to: number) {
    const t = this.t;
    if (!t) return;
    const from = t.layers.indexOf(l);
    if (from === to || from < 0) return;
    const doMove = (a: number, b: number) => { t.layers.splice(a, 1); t.layers.splice(b, 0, l); };
    doMove(from, to);
    this.pushOp('Reorder layers', () => doMove(to, from), () => doMove(from, to));
    this.layersChanged();
  }

  duplicateLayer(l: Layer) {
    const t = this.t!;
    // a copied shape sits a little to the side, so it can be seen and grabbed
    const d = t.worldSize * 0.03;
    const shape = l.shape ? moveShape(l.shape, d, d) : undefined;
    this.addLayer({ name: `${l.name} copy`, kind: l.kind, blend: l.blend, opacity: l.opacity, data: l.data.slice(), shape, graph: l.graph, biome: l.biome && { ...l.biome, volume: undefined } }, t.layers.indexOf(l) + 1, 'Duplicate layer');
  }

  // ------------------------------------------------------------------ biomes
  /** The biome layers, bottom to top. */
  get biomes(): Layer[] { return this.t?.layers.filter(l => l.shape && l.biome) ?? []; }
  get biomeNames(): { id: string; name: string }[] { return this.biomes.map(l => ({ id: l.id, name: l.name })); }

  /**
   * Every visible biome's share of the terrain as an 8-bit mask at the terrain's resolution, by
   * layer id. Where biomes overlap they cross-fade, and the masks never add up to more than 255.
   */
  biomeMasks(): Map<string, Uint8Array> {
    const t = this.t!, ls = this.biomes.filter(l => l.visible);
    const c = { w: t.w, h: t.h, cell: t.cell, range: t.heightRange };
    const w = biomeShares(ls.map(l => l.shape!), c);
    // rounding down keeps the sum at or under 255
    return new Map(ls.map((l, k) => [l.id, Uint8Array.from(w[k], v => Math.floor(v * 255))]));
  }

  /** Makes a shape layer a biome, or an ordinary shape again. */
  setBiome(l: Layer, biome: Biome | undefined, label = 'Biome') {
    const before = l.biome, shapeBefore = l.shape, min = MIN_BIOME_BLEND * (this.t?.cell ?? 1);
    // a biome always has a band to blend in: widen a falloff that is narrower than the minimum
    const shape = biome && l.shape && l.shape.falloff < min ? { ...l.shape, falloff: min } : l.shape;
    const set = (b: Biome | undefined, s: Shape | undefined) => { l.biome = b; l.shape = s; l.version++; };
    set(biome, shape);
    this.pushOp(label, () => set(before, shapeBefore), () => set(biome, shape));
    this.layersChanged();
  }

  /** True once a biome coloured the surface, so the colour is redone when biomes change or go away. */
  private biomeColours = false;
  private refreshBiomeColours() {
    const now = this.biomes.some(l => l.biome!.use && l.visible);
    if (now || this.biomeColours) this.link.applyRead();
    this.biomeColours = now;
  }

  // ------------------------------------------------------------------ heavy operators in a worker
  // Erosion nodes take seconds, so the terrain hands them to a worker (Terrain.onHeavy). Until the
  // result is back the composite shows the node's last result; then it is recomposited. One job
  // runs at a time, and a job nobody waits for any more (the settings moved on) is dropped.
  private heavy = { queue: [] as HeavyWork[], running: null as HeavyWork | null, waiters: [] as (() => void)[] };

  /** True while the terrain shown is provisional: an erosion node is still being worked out. */
  get computing(): boolean { return !!this.heavy.running || this.heavy.queue.length > 0; }

  /** Resolves once the terrain is final (at once if nothing is being worked out). */
  settled(): Promise<void> {
    return this.computing ? new Promise(res => this.heavy.waiters.push(res)) : Promise.resolve();
  }

  private queueHeavy(t: Terrain, job: HeavyWork['job']) {
    // the inputs may be the evaluator's own arrays: copy now, they go to the worker later
    this.heavy.queue.push({ t, job: { ...job, inputs: job.inputs.map(a => a.slice()) } });
    queueMicrotask(() => this.pumpHeavy());
  }

  /** After every composite: drop the jobs the terrain no longer waits for, start the next. */
  private pruneHeavy() {
    const h = this.heavy, t = this.t, keep = (w: HeavyWork) => w.t === t && t.pending.has(w.job.key);
    for (const w of h.queue) if (!keep(w)) w.t.forget(w.job);
    h.queue = h.queue.filter(keep);
    if (h.running && !keep(h.running)) {
      h.running.t.forget(h.running.job);
      h.running = null;
      this.heavyJobs.cancel();
    }
    this.pumpHeavy();
  }

  private pumpHeavy() {
    const h = this.heavy;
    this.refreshComputing();
    if (h.running) return;
    const w = h.queue.shift();
    if (!w) {
      for (const res of h.waiters.splice(0)) res(); // nothing left to wait for
      return;
    }
    h.running = w;
    this.refreshComputing();
    const { job } = w;
    this.heavyJobs.run<Float32Array>({ cmd: 'op', id: job.op, inputs: job.inputs, ctx: job.ctx, params: job.params }, job.inputs.map(a => a.buffer),
      (label, f) => { if (h.running === w) this.refreshComputing(`${label} ${Math.round(f * 100)}%`); })
      .then(out => {
        if (h.running !== w) return; // dropped meanwhile
        h.running = null;
        if (this.t === w.t && w.t.provide(job, out)) this.layersChanged(false); // recomposite with the result; prunes and pumps
        else this.pumpHeavy();
      })
      .catch(e => {
        if (h.running !== w) return;
        h.running = null;
        w.t.forget(job);
        if (!isCancel(e)) { toast(`${OPS[job.op]?.label ?? 'A node'} failed: ${(e as Error).message}`, 'err'); h.queue = []; }
        this.pumpHeavy();
      });
  }

  private refreshComputing(detail = '') {
    const el = document.getElementById('computing');
    if (!el) return;
    const w = this.heavy.running ?? this.heavy.queue[0];
    el.classList.toggle('show', !!w);
    if (w) el.querySelector('span')!.textContent = detail || `Computing ${(OPS[w.job.op]?.label ?? 'node').toLowerCase()}…`;
  }

  // ------------------------------------------------------------------ node graph layers
  /** Adds a layer whose result comes from a node graph, and opens its editor. */
  addGraphLayer() {
    const l = this.addLayer({ name: 'Node graph', kind: 'graph', blend: 'normal', graph: starterGraph() }, undefined, 'Add node graph');
    if (l) openNodeEditor(this, l);
  }

  /** Changes a layer's node graph while it is being edited. Finish with commitGraph. */
  editGraph(l: Layer, next: NodeGraph) {
    if (!l.graph) return;
    l.graph = next;
    l.version++;
    this.layersChanged(false);
  }

  /** Ends an edit started with editGraph: one undo step back to `before`. */
  commitGraph(l: Layer, before: NodeGraph, label = 'Edit nodes') {
    const after = l.graph;
    if (!after || after === before) return;
    this.pushOp(label, () => { l.graph = before; l.version++; }, () => { l.graph = after; l.version++; });
    this.layersChanged();
  }

  toastLoop() { toast('That connection would make a loop', 'err'); }

  // ------------------------------------------------------------------ shapes
  /** Adds a shape layer (a preset from core/shapes.ts) in the middle of the terrain. */
  addShape(preset: string) {
    const t = this.t;
    if (!t) return;
    const def = SHAPE_PRESETS.find(p => p.id === preset) ?? SHAPE_PRESETS[0];
    const shape = newShape(def.id, (t.w - 1) * t.cell, (t.h - 1) * t.cell);
    // a levelled area starts at the height of the ground under it
    if (shape.mode === 'set') shape.amount = Math.round(t.sample(shape.x / t.cell, shape.y / t.cell) * t.heightRange);
    this.addLayer({ name: def.label, kind: 'shape', blend: 'add', shape }, undefined, `Add ${def.label.toLowerCase()}`);
    if (this.ws !== 'sculpt') this.setWorkspace('sculpt');
  }

  /**
   * Changes a shape while it is being dragged or a slider moves: only the area the shape left
   * and the area it now covers are recomputed. Finish with commitShape.
   */
  editShape(l: Layer, next: Shape) {
    const t = this.t;
    if (!t || !l.shape) return;
    const a = shapeBounds(l.shape, t.cell, t.w, t.h), b = shapeBounds(next, t.cell, t.w, t.h), was = l.shape;
    l.shape = next;
    l.version++;
    const r = a && b ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : a ?? b;
    // a shape that changes no heights (the area of a surface) leaves the terrain and its analysis as they are
    if (flat(was) && flat(next)) this.r.draw();
    else if (r && l.visible) this.regionChanged(r);
    if (this.surfaces.some(x => x.areas.includes(l.id))) this.syncSurfaces(); // surfaces follow the shape as it moves
  }

  /** Ends an edit started with editShape: one undo step back to `before`. */
  commitShape(l: Layer, before: Shape, label = 'Edit shape') {
    const after = l.shape;
    if (!after || JSON.stringify(after) === JSON.stringify(before)) return;
    this.pushOp(label, () => { l.shape = before; l.version++; }, () => { l.shape = after; l.version++; });
    this.layersChanged(true, !(flat(before) && flat(after)));
  }

  /** Turns a shape or node graph layer into stored heights, so it can be sculpted and merged. The terrain looks the same. */
  rasteriseLayer(l: Layer) {
    const t = this.t;
    if (!t || !isProcedural(l)) return;
    const before = { data: l.data, shape: l.shape, graph: l.graph, biome: l.biome, kind: l.kind, blend: l.blend, opacity: l.opacity };
    const after: typeof before = { data: t.contribution(l), shape: undefined, graph: undefined, biome: undefined, kind: 'sculpt', blend: 'add', opacity: 1 };
    const set = (s: typeof before) => { Object.assign(l, s); l.version++; };
    set(after);
    this.pushOp('Rasterise layer', () => set(before), () => set(after), after.data.byteLength);
    this.layersChanged();
    toast(`"${l.name}" is now a sculpt layer`);
  }

  /** Merges a layer into the one below it; the result looks identical. */
  mergeDown(l: Layer) {
    const t = this.t!;
    const idx = t.layers.indexOf(l);
    if (idx <= 0) { toast('Nothing below to merge into', 'err'); return; }
    const lower = t.layers[idx - 1];
    if (isProcedural(l) || isProcedural(lower)) { toast(`Rasterise "${(isProcedural(l) ? l : lower).name}" first: it has no heights of its own to merge`, 'err'); return; }
    const beforeLower = { data: lower.data, blend: lower.blend, opacity: lower.opacity, visible: lower.visible };
    const B = t.compositeBelow(lower);
    const apply = (base: Float32Array, layer: Layer, out: Float32Array) => {
      const d = layer.data, a = layer.visible ? layer.opacity : 0;
      for (let i = 0; i < out.length; i++) {
        const c = base[i];
        switch (layer.blend) {
          case 'add': out[i] = c + d[i] * a; break;
          case 'normal': out[i] = c + (d[i] - c) * a; break;
          case 'max': out[i] = d[i] > c ? c + (d[i] - c) * a : c; break;
          case 'min': out[i] = d[i] < c ? c + (d[i] - c) * a : c; break;
        }
      }
    };
    const mid = new Float32Array(t.n), fin = new Float32Array(t.n);
    apply(B, lower, mid);
    apply(mid, l, fin);
    let data: Float32Array, blend = lower.blend, opacity = lower.opacity;
    if (lower.blend === 'add' && lower.visible && lower.opacity > 0) {
      data = new Float32Array(t.n);
      for (let i = 0; i < t.n; i++) data[i] = (fin[i] - B[i]) / lower.opacity;
    } else { data = fin; blend = 'normal'; opacity = 1; }
    const afterLower = { data, blend, opacity, visible: true };
    const prevActive = t.activeId;
    const run = () => { Object.assign(lower, afterLower); lower.version++; t.layers.splice(t.layers.indexOf(l), 1); t.activeId = lower.id; };
    run();
    this.pushOp('Merge down',
      () => { Object.assign(lower, beforeLower); lower.version++; t.layers.splice(idx, 0, l); t.activeId = prevActive; },
      run, data.byteLength + l.data.byteLength);
    this.layersChanged();
  }

  flattenAll() {
    const t = this.t!;
    if (t.layers.length === 1) return;
    const before = t.layers.slice(), prevActive = t.activeId;
    const base = t.addLayer({ name: 'Flattened', kind: 'base', blend: 'normal', data: t.comp.slice() }, 0);
    t.layers = [base, t.addLayer({ name: 'Sculpt', kind: 'sculpt' }, 1)];
    t.activeId = t.layers[1].id;
    const after = t.layers.slice(), nextActive = t.activeId;
    this.pushOp('Flatten layers', () => { t.layers = before.slice(); t.activeId = prevActive; }, () => { t.layers = after.slice(); t.activeId = nextActive; },
      before.reduce((a, l) => a + l.data.byteLength, 0));
    this.layersChanged();
  }

  undo() { if (this.stroke) return; if (processOpen()) { cancelProcess(); return; } const l = this.hist.undo(); if (l) toast(`Undo: ${l}`); }
  redo() { if (this.stroke) return; if (processOpen()) cancelProcess(); const l = this.hist.redo(); if (l) toast(`Redo: ${l}`); }

  // ================================================================== jobs
  setBusy(on: boolean, label = '') {
    this.busy = on;
    const pill = $('#job');
    pill.classList.toggle('show', on);
    if (on) { $('#job-label').textContent = label; $('#job-bar').style.width = '2%'; }
  }
  progress(label: string, f: number) {
    $('#job-label').textContent = `${label}…`;
    $('#job-bar').style.width = `${Math.max(2, Math.min(100, f * 100))}%`;
  }

  async runTerrainJob(job: TerrainJob, label: string, transfer: Transferable[] = []): Promise<Float32Array | null> {
    this.setBusy(true, label);
    $('#job-cancel').onclick = () => this.terrainJobs.cancel();
    try {
      return await this.terrainJobs.run<Float32Array>(job, transfer, (l, f) => this.progress(l, f));
    } catch (e) {
      if (!isCancel(e)) toast(`${label} failed: ${(e as Error).message}`, 'err');
      else toast('Cancelled');
      return null;
    } finally { this.setBusy(false); }
  }

  // ================================================================== surface
  /**
   * Fit the Desert colour slots to the reference photo (see core/calibrate.ts): measure the
   * photo per zone, then render the satellite view, compare and correct a few times.
   */
  async calibrateFromReference(passes = 6) {
    const d = this.surf.data, bmp = this.surf.refBitmap, t = this.t;
    if (!t || !bmp || this.surf.calibrating) return;
    if (!d?.F || this.surf.stale) { toast('Analyse the surface first, then calibrate', 'err'); return; }
    this.surf.calibrating = true; this.refreshPanels();
    try {
      const W = d.W, H = d.H, n = W * H, sd = new Float32Array(n);
      for (let i = 0; i < n; i++) sd[i] = d.F[i * 4 + 3] * 100;
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      const cx = cv.getContext('2d', { willReadFrequently: true })!;
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(bmp, 0, 0, W, H);
      const target = zoneStats(cx.getImageData(0, 0, W, H).data, sd, n);
      const found = Object.values(target).filter(Boolean).length;
      if (found < 3) { toast('Not enough rock and sand in the reference to calibrate from', 'err'); return; }
      this.S.model = 'desert'; this.S.type = 'desert';
      let slots = initialSlots(target, [...this.S.colors, ...this.S.tints], this.r.sun.elevation);
      let prev: { slots: string[]; rendered: ZoneStats } | undefined;
      const apply = (sl: string[]) => { this.S.colors = sl.slice(0, 5); this.S.tints = sl.slice(5, 7); this.r.surfaceChanged(); };
      const measure = async () => zoneStats(await this.renderSatelliteAt(W, H), sd, n);
      for (let it = 0; it < passes; it++) {
        apply(slots);
        const got = await measure();
        const next = correctSlots(slots, target, got, prev).slots;
        prev = { slots, rendered: got };
        slots = next;
      }
      apply(slots);
      const final = await measure(), pc = (e: number) => Math.round((Math.exp(e) - 1) * 100);
      const main = pc(zoneError(target, final, MAIN_ZONES)), dark = pc(zoneError(target, final, ['foot', 'rockMid', 'rockLo']));
      this.surf.calibReport = { target, rendered: final };
      this.surfaceSettingChanged('live');
      toast(`Calibrated: sand and rock within ${main}% of the photo` + (dark > 2 * main + 5 ? `; shadowed rock ${dark}% off (needs more terrain detail)` : ''));
    } catch (e: any) {
      toast(`Calibration failed: ${e.message}`, 'err');
    } finally {
      this.surf.calibrating = false; this.refreshPanels();
    }
  }

  /** The satellite view rendered at terrain resolution, box-filtered to W × H, as sRGB RGBA. */
  async renderSatelliteAt(W: number, H: number): Promise<Uint8ClampedArray> {
    const t = this.t!, acc = new Float32Array(W * H * 4), cnt = new Float32Array(W * H);
    const sx = W / t.w, sy = H / t.h;
    await this.r.renderSurface(20, async (px, y0, rows) => {
      for (let r = 0; r < rows; r++) {
        const ty = Math.min(H - 1, Math.floor((y0 + r) * sy));
        for (let x = 0; x < t.w; x++) {
          const o = (r * t.w + x) * 4, j = ty * W + Math.min(W - 1, Math.floor(x * sx));
          acc[j * 4] += px[o]; acc[j * 4 + 1] += px[o + 1]; acc[j * 4 + 2] += px[o + 2]; cnt[j]++;
        }
      }
    });
    const out = new Uint8ClampedArray(W * H * 4);
    for (let j = 0; j < W * H; j++) {
      const c = Math.max(1, cnt[j]);
      out[j * 4] = acc[j * 4] / c; out[j * 4 + 1] = acc[j * 4 + 1] / c; out[j * 4 + 2] = acc[j * 4 + 2] / c;
      out[j * 4 + 3] = cnt[j] ? 255 : 0; // no sample (surface finer than the terrain): skipped when measuring
    }
    return out;
  }

  async analyzeSurface() {
    await this.settled(); // analyse the final terrain, not one still waiting for an erosion node
    const t = this.t;
    if (!t || this.surf.running) return;
    this.surf.running = true;
    this.refreshSurfacePill();
    const S = this.S;
    const params = {
      smooth: S.smooth, res: S.res, droplets: S.droplets, capacity: S.capacity, lifetime: S.lifetime, seed: S.seed,
      convergence: S.convergence, cell: t.cell, range: t.heightRange, wind: this.windParams(),
    };
    const data = t.comp.slice();
    const jobT = t;
    this.setBusy(true, 'Analysing surface');
    $('#job-cancel').onclick = () => this.surfaceJobs.cancel();
    try {
      const d = await this.surfaceJobs.run<SurfaceData>({ cmd: 'analyze', w: t.w, h: t.h, data, params }, [data.buffer], (l, f) => this.progress(l, f));
      if (this.t !== jobT) return;
      this.surf.data = d;
      this.surf.stale = false;
      this.surf.preview = false;
      this.surf.ms = d.ms;
      if (!this.surf.P || this.surf.W !== d.W || this.surf.H !== d.H) {
        if (this.surf.P) toast('Surface resolution changed – painted surface was reset');
        this.surf.P = new Uint8ClampedArray(d.W * d.H * 4);
        this.surf.W = d.W; this.surf.H = d.H;
      }
      this.r.setSurfaceData(d);
      this.r.setPaint(this.surf.P, d.W, d.H);
      this.editVersion++;
      this.refreshPanels();
    } catch (e) {
      if (!isCancel(e)) toast(`Surface analysis failed: ${(e as Error).message}`, 'err');
    } finally {
      this.surf.running = false;
      this.setBusy(false);
      this.refreshSurfacePill();
      this.refreshPanels();
      this.pumpWind();
    }
  }

  windParams() { return { dir: this.S.windDir, life: this.S.windLife, steer: this.S.windSteer }; }
  requestWind() { this.surf.windWanted = true; this.pumpWind(); }
  private async pumpWind() {
    if (!this.surf.data || this.surf.running || this.surf.windRunning || !this.surf.windWanted) return;
    this.surf.windWanted = false;
    this.surf.windRunning = true;
    try {
      const r = await this.surfaceJobs.run<{ C: Float32Array }>({ cmd: 'wind', params: this.windParams() });
      // keep it with the analysis, so it survives switching back from a preview
      if (this.surf.data) { this.surf.data.C = r.C; if (!this.surf.preview) this.r.setWind(r.C); else this.r.setWind(r.C, this.surf.data.W, this.surf.data.H); }
    } catch { /* cancelled or no cache: ignore */ }
    this.surf.windRunning = false;
    this.pumpWind();
  }

  // ------------------------------------------------------------------ surfaces
  // Over the base surface (this.S, the whole terrain) lie any number of surfaces, each with a look
  // of its own and a mask: see core/surface.ts. The renderer draws them in order.
  /** The surfaces over the base, bottom to top. */
  surfaces: SurfaceLayer[] = [];
  /** The surface whose look and mask are being edited; '' = the base. */
  surfId = '';
  private masks = new Map<string, SurfaceMask>();
  maskDirty = new Set<string>();
  /** What each mask's shape areas were last worked out from. */
  private areaSig = new Map<string, string>();

  get surfLayer(): SurfaceLayer | undefined { return this.surfaces.find(s => s.id === this.surfId); }
  /** The look being edited: the selected surface's, or the base's. */
  get look(): SurfaceSettings { return (this.surfLayer?.look ?? this.S) as SurfaceSettings; }
  /** The base surface's type: what the exports and the Unreal link call the weights, masks and index slots. */
  get surfType(): SurfaceType { return typeOf(this.S, this.types); }

  // ------------------------------------------------------------------ surface types of one's own
  /** The project's own surface types: made in the node editor, saved with the project. */
  types: SurfaceType[] = [];
  /** The surface type a look uses. */
  typeFor(look: Pick<SurfaceSettings, 'type' | 'model'> | null | undefined): SurfaceType { return typeOf(look, this.types); }
  /** True for a type that can be edited: one of the project's own. */
  ownType(type: SurfaceType): boolean { return this.types.includes(type); }

  /** The types kept on this computer for every project. */
  get typeLibrary(): SurfaceType[] {
    const raw = load<unknown[]>('surfaceLibrary', []);
    return (Array.isArray(raw) ? raw : []).map(sanitiseType).filter((t): t is SurfaceType => !!t && !isBuiltIn(t.id));
  }
  /** Keeps a type for every project (again: replaces what was kept). */
  keepType(type: SurfaceType) {
    store('surfaceLibrary', [...this.typeLibrary.filter(t => t.id !== type.id), structuredClone(type)]);
    this.refreshPanels();
    toast(`${type.name} is in your library: every project offers it`);
  }
  forgetType(id: string) { store('surfaceLibrary', this.typeLibrary.filter(t => t.id !== id)); this.refreshPanels(); }

  /** Looks that name a type this project does not have take it from the library, if it is there. */
  private adoptTypes() {
    const lib = this.typeLibrary;
    if (!lib.length) return;
    for (const id of new Set([this.S.type, ...this.surfaces.map(s => s.look.type)])) {
      const t = id && !isBuiltIn(id) && !this.types.some(x => x.id === id) ? lib.find(x => x.id === id) : undefined;
      if (t) this.types.push(t);
    }
  }

  /** A surface type's graph or names changed: every surface that uses it is drawn again, and its settings are laid out again. */
  typeChanged() {
    this.syncSurfaces();
    this.refreshPanels();
    this.scheduleSave();
  }
  pushTypeOp(label: string, undo: () => void, redo: () => void) {
    this.hist.push({ label, bytes: 0, undo: () => { undo(); this.typeChanged(); }, redo: () => { redo(); this.typeChanged(); } });
  }

  /** Adds a type to the project and gives it to the look being edited. One undo step. */
  addType(type: SurfaceType, label = 'New surface type'): SurfaceType {
    const look = this.look, before = { type: look.type, model: look.model };
    const add = () => { if (!this.types.includes(type)) this.types.push(type); setType(look, type.id); };
    add();
    this.pushTypeOp(label, () => { const i = this.types.indexOf(type); if (i >= 0) this.types.splice(i, 1); look.type = before.type; look.model = before.model; }, add);
    this.typeChanged();
    return type;
  }
  /** Takes a type out of the project. Surfaces that used it show the Sediment type until they are given another. */
  removeType(type: SurfaceType) {
    const i = this.types.indexOf(type);
    if (i < 0) return;
    // the looks that used it go to Sediment, so nothing names a type that is gone (and the library does not hand it back)
    const users = [this.S, ...this.surfaces.map(s => s.look)].filter(l => l.type === type.id).map(l => ({ l, model: l.model }));
    const drop = () => { const k = this.types.indexOf(type); if (k >= 0) this.types.splice(k, 1); for (const u of users) setType(u.l, 'sediment'); };
    drop();
    this.pushTypeOp('Delete surface type', () => { this.types.splice(Math.min(i, this.types.length), 0, type); for (const u of users) { u.l.type = type.id; u.l.model = u.model; } }, drop);
    this.typeChanged();
  }
  /** Opens the node editor on the type of the look being edited. A built-in type is copied first: the copy is the project's to change. */
  editType() {
    const cur = this.typeFor(this.look);
    let type = cur;
    if (!this.ownType(cur)) { type = copyType(cur, this.types, `${cur.name} (mine)`); layoutType(type); this.addType(type, 'Copy surface type'); }
    if (type !== cur) toast(`${cur.name} is built in, so this is a copy of it: ${type.name}`);
    openSurfaceEditor(this, type);
  }
  newType() { const type = starterType(this.types); layoutType(type); openSurfaceEditor(this, this.addType(type)); }
  /** The shape layers, bottom to top: what a surface can take its area from. */
  get shapeLayers(): Layer[] { return this.t?.layers.filter(l => l.shape) ?? []; }

  private resetSurfaces(from?: { list: SurfaceLayer[]; masks: Map<string, SurfaceMask> }) {
    for (const id of this.masks.keys()) this.r.setMask(id, null);
    this.surfaces = from?.list ?? [];
    this.masks = new Map(from?.masks ?? []);
    this.maskDirty = new Set(from ? this.surfaces.map(s => s.id) : []); // kept ones may have been resized: write them again
    this.areaSig.clear();
    if (!this.surfLayer) this.surfId = '';
  }

  /** The surfaces and their masks, to carry over to a changed terrain (setTerrain). */
  surfaceState() { return { list: this.surfaces, masks: new Map(this.masks) }; }

  /** The mask of a surface at the size this terrain's masks have. */
  maskOf(s: SurfaceLayer): SurfaceMask {
    const { W, H } = maskSize(this.t!.w, this.t!.h);
    let m = this.masks.get(s.id);
    if (!m || m.W !== W || m.H !== H) {
      m = { M: m ? resizeMask(m.M, m.W, m.H, W, H) : new Uint8Array(W * H * 4), W, H };
      this.masks.set(s.id, m);
      this.areaSig.delete(s.id);
    }
    return m;
  }

  /** Brings the renderer up to date with the surfaces: their looks, where they show and the areas of their shapes. */
  syncSurfaces() {
    const t = this.t;
    if (!t) { this.r.passes = []; return; }
    for (const s of this.surfaces) {
      const geos = s.cover === 'areas' ? t.layers.filter(l => l.shape && l.visible && s.areas.includes(l.id)).map(l => (l.biome ? biomeGeo(l.shape!, t.cell) : geoOf(l.shape!))) : [];
      const m = this.maskOf(s), sig = JSON.stringify([t.w, t.h, t.cell, geos]);
      if (this.areaSig.get(s.id) === sig) continue;
      this.areaSig.set(s.id, sig);
      maskAreas(m.M, m.W, m.H, geos, t.w, t.h, t.cell);
      this.r.setMask(s.id, m.M, m.W, m.H);
    }
    const painting = this.ws === 'surface' && this.surfTool === 'mask';
    this.r.passes = this.surfaces.filter(s => s.visible && s.opacity > 0).map(s => ({
      id: s.id, look: { ...this.S, ...s.look }, opacity: s.opacity, all: s.cover === 'all',
      height: s.height && [s.height[0] / t.heightRange, s.height[1] / t.heightRange], slope: s.slope, soft: s.soft, rough: s.rough,
      show: painting && s.id === this.surfId,
    }));
    this.r.surfaceChanged();
  }

  /** A surface was changed (not its look: that is surfaceSettingChanged). */
  surfacesChanged() {
    this.syncSurfaces();
    this.refreshPanels();
    this.scheduleSave();
  }

  private pushSurfaceOp(label: string, undo: () => void, redo: () => void) {
    this.hist.push({ label, bytes: 0, undo: () => { undo(); this.surfacesChanged(); }, redo: () => { redo(); this.surfacesChanged(); } });
  }

  /** Adds a surface over the others, with a copy of the look being edited, and selects it. */
  addSurface(o: Partial<SurfaceLayer> = {}): SurfaceLayer | null {
    if (!this.t) return null;
    const names = new Set(this.surfaces.map(s => s.name));
    let n = this.surfaces.length + 1, name = o.name ?? `Surface ${n}`;
    while (!o.name && names.has(name)) name = `Surface ${++n}`;
    const s = newSurface(name, { ...this.S, ...this.look }, { ...o, name }), before = this.surfId;
    const add = () => { this.surfaces.push(s); this.surfId = s.id; this.maskDirty.add(s.id); };
    add();
    this.pushSurfaceOp('Add surface', () => { this.surfaces.splice(this.surfaces.indexOf(s), 1); this.surfId = before; this.areaSig.delete(s.id); this.r.setMask(s.id, null); }, add);
    this.surfacesChanged();
    return s;
  }

  deleteSurface(s: SurfaceLayer) {
    const i = this.surfaces.indexOf(s);
    if (i < 0) return;
    const del = () => { this.surfaces.splice(this.surfaces.indexOf(s), 1); if (this.surfId === s.id) this.surfId = ''; this.areaSig.delete(s.id); this.r.setMask(s.id, null); };
    del();
    this.pushSurfaceOp('Delete surface', () => { this.surfaces.splice(i, 0, s); this.surfId = s.id; this.maskDirty.add(s.id); }, del);
    this.surfacesChanged();
  }

  moveSurface(s: SurfaceLayer, to: number) {
    const from = this.surfaces.indexOf(s);
    if (from < 0 || from === to) return;
    const move = (a: number, b: number) => { this.surfaces.splice(a, 1); this.surfaces.splice(b, 0, s); };
    move(from, to);
    this.pushSurfaceOp('Reorder surfaces', () => move(to, from), () => move(from, to));
    this.surfacesChanged();
  }

  /** Changes settings of a surface. With a label it is one undo step; without (a slider being dragged) it is not. */
  setSurfaceProps(s: SurfaceLayer, patch: Partial<SurfaceLayer>, label?: string) {
    const before: Partial<SurfaceLayer> = {};
    for (const k of Object.keys(patch) as (keyof SurfaceLayer)[]) (before as any)[k] = s[k];
    Object.assign(s, patch);
    if (label) { this.pushSurfaceOp(label, () => Object.assign(s, before), () => Object.assign(s, patch)); this.surfacesChanged(); }
    else { this.syncSurfaces(); this.scheduleSave(); }
  }

  selectSurface(id: string) {
    this.surfId = this.surfaces.some(s => s.id === id) ? id : '';
    this.syncSurfaces();
    this.refreshPanels();
  }

  /** The surface that shows in a shape layer's area, if any. */
  surfaceOfShape(l: Layer): SurfaceLayer | undefined { return this.surfaces.find(s => s.areas.includes(l.id)); }

  /**
   * Gives a shape layer's area to a surface: an existing one (its id), a new one ('@new', named
   * after the layer and opened in the Surface workspace) or none ('').
   */
  setShapeSurface(l: Layer, id: string) {
    const was = this.surfaces.filter(s => s.areas.includes(l.id)), before = was.map(s => s.areas);
    if (id === '@new') {
      // one undo step: the new surface. Taking the area from another surface comes back with it only in part, so do that first
      for (const s of was) s.areas = s.areas.filter(x => x !== l.id);
      this.addSurface({ name: l.name, areas: [l.id] });
      this.setWorkspace('surface');
      toast(`"${l.name}" has a surface of its own: pick a look or change its colours`);
      return;
    }
    const to = this.surfaces.find(s => s.id === id), toBefore = to?.areas;
    const set = () => { for (const s of was) s.areas = s.areas.filter(x => x !== l.id); if (to) to.areas = [...to.areas.filter(x => x !== l.id), l.id]; if (to && to.cover !== 'areas') to.cover = 'areas'; };
    const coverBefore = to?.cover;
    set();
    this.pushSurfaceOp('Surface of a shape', () => { was.forEach((s, k) => (s.areas = before[k])); if (to) { to.areas = toBefore!; to.cover = coverBefore!; } }, set);
    this.surfacesChanged();
  }

  /** Adds a shape that changes no heights, as an area for the selected surface, ready to be moved and sized. */
  addSurfaceArea() {
    const t = this.t, s = this.surfLayer;
    if (!t || !s) return;
    const shape: Shape = { ...newShape('hill', (t.w - 1) * t.cell, (t.h - 1) * t.cell), kind: 'ellipse', mode: 'add', amount: 0, rx: t.worldSize * 0.1, ry: t.worldSize * 0.1, falloff: t.worldSize * 0.04, rough: 0.3 };
    const l = this.addLayer({ name: `${s.name} area`, kind: 'shape', blend: 'add', shape, biome: { ...newBiome(this.biomes.length), use: '' } }, undefined, 'Add surface area', false);
    if (!l) return;
    this.setSurfaceProps(s, { areas: [...s.areas, l.id] }, 'Surface area');
    toast('Drag the handles on the terrain to move and size the area');
  }

  clearMask(s: SurfaceLayer) {
    const m = this.maskOf(s), before = m.M.slice();
    for (let i = 0; i < m.W * m.H; i++) { m.M[i * 4 + 1] = 0; m.M[i * 4 + 2] = 0; }
    this.pushMaskUndo(s, before, 'Clear surface mask', s.painted);
    s.painted = false;
    this.r.setMask(s.id, m.M, m.W, m.H);
    this.refreshPanels();
  }

  private pushMaskUndo(s: SurfaceLayer, before: Uint8Array, label: string, wasPainted: boolean) {
    let other = before, flag = wasPainted;
    const swap = () => {
      const m = this.maskOf(s), cur = m.M.slice(), now = s.painted;
      if (other.length === cur.length) m.M.set(other);
      other = cur; s.painted = flag; flag = now;
      this.areaSig.delete(s.id); // the shapes may have moved since: work their area out again
      this.maskDirty.add(s.id);
      this.surfacesChanged();
    };
    this.hist.push({ label, bytes: before.byteLength, undo: swap, redo: swap });
    this.maskDirty.add(s.id);
    this.scheduleSave();
  }

  // ------------------------------------------------------------------ quick preview
  // While a Simulation or Wind slider is dragged, a second worker analyses the terrain at
  // PREVIEW_RES. A simulation preview replaces the whole surface until the next full analysis;
  // a wind preview only replaces the wind layers, until the full wind arrives.
  /** Bumped whenever the composited heights change; the Unreal live link re-sends the heightmap when it moves. */
  heightVersion = 0;
  private prev = { wanted: '' as '' | 'sim' | 'wind', running: false, heights: -1, sim: '' };

  private requestPreview(kind: 'sim' | 'wind') {
    if (!this.t || !this.surf.data) return;
    if (kind === 'sim' || !this.prev.wanted) this.prev.wanted = kind;
    void this.pumpPreview();
  }
  private async pumpPreview() {
    const p = this.prev, t = this.t;
    if (p.running || !p.wanted || !t || !this.surf.data) return;
    const kind = p.wanted, heights = this.heightVersion;
    p.wanted = '';
    p.running = true;
    try {
      const sim = previewSim(this.S, t.w, t.h), key = JSON.stringify(sim);
      // the preview worker keeps the heights and the last simulation: only redo what changed
      if (kind === 'sim' || p.heights !== heights || p.sim !== key) {
        const fresh = p.heights !== heights, data = fresh ? t.comp.slice() : null;
        const d = await this.previewJobs.run<SurfaceData>(
          { cmd: 'analyze', w: t.w, h: t.h, data, params: { ...sim, cell: t.cell, range: t.heightRange, wind: this.windParams() } }, data ? [data.buffer] : []);
        p.heights = heights; p.sim = key;
        if (this.t !== t || this.heightVersion !== heights) return;
        if (kind === 'sim' || this.surf.preview) {
          this.surf.preview = true;
          this.r.setSurfaceData(d);
          this.refreshSurfacePill();
          this.refreshSurfaceStatus();
        } else this.r.setWind(this.keepChannels(d.C, d.W, d.H), d.W, d.H);
      } else {
        const r = await this.previewJobs.run<{ C: Float32Array }>({ cmd: 'wind', params: this.windParams() });
        if (this.t !== t || this.heightVersion !== heights) return;
        const L = Math.max(t.w, t.h), s = Math.max(1, L / sim.res), W = Math.max(4, Math.round(t.w / s)), H = Math.max(4, Math.round(t.h / s));
        this.r.setWind(this.surf.preview ? r.C : this.keepChannels(r.C, W, H), W, H);
      }
    } catch (e) {
      p.heights = -1; // the worker may have lost its state
      if (!isCancel(e)) console.error(e);
    } finally {
      p.running = false;
      void this.pumpPreview();
    }
  }

  /**
   * A wind preview over the full analysis: its fourth channel is the river beds, which belong to
   * the water simulation. Takes them from the full analysis (the strongest in each coarse texel),
   * so the channels do not move while the wind is dragged.
   */
  private keepChannels(C: Float32Array, W: number, H: number): Float32Array {
    const d = this.surf.data;
    if (!d) return C;
    for (let y = 0; y < H; y++) {
      const y0 = Math.floor((y * d.H) / H), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * d.H) / H));
      for (let x = 0; x < W; x++) {
        const x0 = Math.floor((x * d.W) / W), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * d.W) / W));
        let m = 0;
        for (let yy = y0; yy < y1 && yy < d.H; yy++) for (let xx = x0; xx < x1 && xx < d.W; xx++) { const v = d.C[(yy * d.W + xx) * 4 + 3]; if (v > m) m = v; }
        C[(y * W + x) * 4 + 3] = m;
      }
    }
    return C;
  }

  /** A surface slider moved. `dragging`: more changes are coming (show a preview, do the full work on release). */
  surfaceSettingChanged(kind: 'sim' | 'wind' | 'live', dragging = false) {
    store('surface', this.S);
    if (kind === 'wind') { if (dragging) this.requestPreview('wind'); else this.requestWind(); }
    if (kind === 'sim') { this.surf.stale = true; this.refreshSurfacePill(); if (dragging) this.requestPreview('sim'); }
    this.syncSurfaces();
    this.scheduleSave();
  }

  /** The one-line status under the Surface heading, without rebuilding the sliders being dragged. */
  refreshSurfaceStatus() {
    const el = document.getElementById('surface-status');
    if (el) el.innerHTML = surfaceStatus(this);
  }

  refreshSurfacePill() {
    this.link.onChange();
    const pill = $('#surface-pill');
    const wantSurface = this.ws === 'surface' || !!DISPLAYS.find(d => d.id === this.r.display)?.surface;
    const show = !!this.t && wantSurface && !this.surf.running && (!this.surf.data || this.surf.stale);
    pill.classList.toggle('show', show);
    $('#surface-pill-label').textContent = this.surf.preview ? 'Quick preview of the new settings' : this.surf.data ? 'Terrain or settings changed since the surface analysis' : 'Surface not analysed yet';
    $('#surface-pill-btn').textContent = this.surf.preview ? 'Run full analysis' : this.surf.data ? 'Update' : 'Analyse';
  }

  private paintStamp(cx: number, cy: number) {
    const ps = this.paintStroke!, mk = ps.mask;
    if (mk) {
      const b = this.paintBrush, d = stampMask(mk.M, mk.W, mk.H, cx, cy, ps.r, b.flow * 0.6, mk.erase, x => falloff(x, b.hardness)), o = ps.dirty;
      if (d) ps.dirty = o ? { x0: Math.min(o.x0, d.x0), y0: Math.min(o.y0, d.y0), x1: Math.max(o.x1, d.x1), y1: Math.max(o.y1, d.y1) } : d;
      return;
    }
    const { W, H, P, data } = this.surf;
    if (!P || !data) return;
    const A = data.A, b = this.paintBrush, tool = this.surfTool;
    const r = b.size;
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
    if (x1 < x0 || y1 < y0) return;
    const op = b.flow * 0.4, cut = this.S.slopeCut / 90, aware = this.S.slopeAware && (tool === 'silt' || tool === 'debris');
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const f = falloff(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r, b.hardness);
      if (f <= 0) continue;
      let a = f * op;
      const i = (y * W + x) * 4;
      if (aware) { const fm = 1 - smoothstep(cut - 0.04, cut + 0.04, A[i + 1]); a *= tool === 'silt' ? fm : 1 - fm; }
      if (a <= 0) continue;
      if (tool === 'erase') { for (let c = 0; c < 4; c++) P[i + c] = P[i + c] * (1 - a); }
      else { const c = tool === 'silt' ? 0 : tool === 'debris' ? 1 : tool === 'flow' ? 2 : 3; P[i + c] = P[i + c] + Math.max(1, (255 - P[i + c]) * a); }
    }
    const s = this.paintStroke!;
    const d = s.dirty;
    s.dirty = d ? { x0: Math.min(d.x0, x0), y0: Math.min(d.y0, y0), x1: Math.max(d.x1, x1), y1: Math.max(d.y1, y1) } : { x0, y0, x1, y1 };
  }

  clearPaint() {
    const s = this.surf;
    if (!s.P) return;
    const before = s.P.slice();
    s.P.fill(0);
    this.pushPaintUndo(before, 'Clear surface paint');
    this.r.setPaint(s.P, s.W, s.H);
  }

  private pushPaintUndo(before: Uint8ClampedArray, label: string) {
    const s = this.surf;
    let other = before;
    const swap = () => { const cur = s.P!.slice(); s.P!.set(other); other = cur; s.paintDirty = true; this.r.setPaint(s.P!, s.W, s.H); this.scheduleSave(); };
    this.hist.push({ label, bytes: before.byteLength, undo: swap, redo: swap });
    s.paintDirty = true;
    this.scheduleSave();
  }

  // ================================================================== persistence
  scheduleSave() {
    this.editVersion++;
    if (!this.t) return;
    this.dirty = true;
    this.setSync('pending');
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), 1500);
  }

  async flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (this.saving) await this.saving;
    if (!this.dirty || !this.t || this.stroke) return;
    this.dirty = false;
    const t = this.t;
    this.setSync('saving');
    this.saving = (async () => {
      try {
        const thumb = await canvasBlob(thumbnail(t));
        const paint = this.surf.P ? { P: this.surf.P, W: this.surf.W, H: this.surf.H, dirty: this.surf.paintDirty } : null;
        const masks = new Map(this.surfaces.map(s => [s.id, this.maskOf(s)]));
        await saveProject(this.p, t, this.S, this.viewState(), paint, thumb, { list: this.surfaces, masks, dirty: this.maskDirty }, this.types);
        if (paint) this.surf.paintDirty = paint.dirty;
        const meta = metaOf(t), i = this.projects.findIndex(x => x.id === t.id);
        if (i >= 0) this.projects[i] = meta; else this.projects.unshift(meta);
        this.projects.sort((a, b) => b.updated - a.updated);
        this.library.thumbChanged(t.id);
        this.library.refresh();
        this.setSync('saved');
      } catch (e: any) {
        console.error(e);
        this.dirty = true;
        this.setSync('error');
        toast(`Could not save: ${String(e?.message ?? e)}`, 'err');
      }
    })();
    await this.saving;
    this.saving = null;
  }

  setSync(s: 'pending' | 'saving' | 'saved' | 'error') {
    const el = $('#sync-state');
    if (!el) return;
    el.textContent = s === 'error' ? 'Save failed' : s === 'saved' ? 'Saved' : s === 'saving' ? 'Saving…' : 'Edited';
    $('#btn-library').classList.toggle('err', s === 'error');
  }

  viewState(): SavedView {
    return { display: this.r.display, overlays: { ...this.r.overlays }, sun: { ...this.r.sun }, exaggeration: this.r.exaggeration };
  }
  applyView(v: Partial<SavedView>) {
    if (v.display && DISPLAYS.some(d => d.id === v.display)) this.r.display = v.display as Display;
    if (v.overlays) Object.assign(this.r.overlays, v.overlays);
    if (v.sun) Object.assign(this.r.sun, v.sun);
    if (v.exaggeration) this.r.exaggeration = v.exaggeration;
    this.r.meshQuality = load('meshQuality', 1024);
  }
  viewChanged() { store('view', this.viewState()); this.scheduleLight(60); this.r.draw(); this.refreshViewbar(); this.refreshSurfacePill(); this.scheduleSaveQuiet(); }
  private scheduleSaveQuiet() { if (this.t) { this.dirty = true; clearTimeout(this.saveTimer); this.saveTimer = window.setTimeout(() => void this.flush(), 2500); } }

  // ================================================================== UI refresh
  refreshAll() { this.refreshPanels(); this.refreshChrome(); this.refreshTools(); this.refreshViewbar(); this.refreshSurfacePill(); }

  refreshPanels() {
    renderLayers($('#layers'), this);
    renderInspector($('#inspector'), this);
    // each workspace remembers which cards it has folded away
    $('.layers-card').classList.toggle('folded', !this.isOpen(`${this.ws}:layers`));
    $('#inspector').classList.toggle('folded', !this.isOpen(`${this.ws}:inspector`));
    updateGizmo(this);
    syncNodeEditor(this);
  }

  refreshChrome() {
    $<HTMLButtonElement>('#btn-undo').disabled = !this.hist.canUndo;
    $<HTMLButtonElement>('#btn-redo').disabled = !this.hist.canRedo;
    $('#btn-undo').title = this.hist.canUndo ? `Undo ${this.hist.nextUndo} (${MOD}+Z)` : `Undo (${MOD}+Z)`;
    $('#btn-redo').title = this.hist.canRedo ? `Redo ${this.hist.nextRedo} (${MOD}+Shift+Z)` : `Redo (${MOD}+Shift+Z)`;
    const empty = !this.t;
    document.body.classList.toggle('is-empty', empty);
    const ti = $<HTMLInputElement>('#doc-title');
    if (document.activeElement !== ti) ti.value = this.t?.title ?? '';
    ti.size = Math.max(6, ti.value.length + 1); // only as wide as the name, so the bar beside it moves the window
    $$<HTMLButtonElement>('[data-needs-doc]').forEach(b => (b.disabled = empty));
  }

  refreshTools() {
    const rail = $('#rail-tools');
    rail.innerHTML = TOOL_GROUPS[this.ws].map(g => `<div class="rail-group">${g.map(id => {
      const td = this.tools.find(x => x.id === id)!;
      return `<button data-tool="${td.id}" class="${this.tool === td.id ? 'on' : ''}" title="${td.label} (${td.key}) – ${td.tip}" aria-label="${td.label}">${icon(td.icon, 20)}<kbd>${td.key}</kbd></button>`;
    }).join('')}</div>`).join('');
    $$('.ws-seg button').forEach(b => b.classList.toggle('on', b.dataset.ws === this.ws));
    renderCtxbar($('#ctxbar'), this);
    $('#hint').innerHTML = this.hintFor();
    this.r.canvas.style.cursor = this.tool === 'hand' ? 'grab' : 'crosshair';
    this.updateBrushRing();
  }

  refreshViewbar() {
    $$('.dim-seg button').forEach(b => b.classList.toggle('on', (b.dataset.dim === '3d') === this.r.is3D));
    $('#btn-eye').classList.toggle('on', this.r.is3D && this.r.walk);
    $('#display-label').textContent = DISPLAYS.find(d => d.id === this.r.display)!.label;
  }

  updateZoomLabel() {
    const z = $('#zoom-val');
    if (z) z.textContent = this.r.is3D ? '3D' : `${Math.round(this.r.view.zoom / (devicePixelRatio || 1) * 100)}%`;
  }

  /**
   * True size: a scale bar for the middle of the view, the size of the whole map, and in 3D a
   * pole of a round height standing where the view is centred, with something of that height.
   */
  updateScale() {
    const el = document.getElementById('scale'), t = this.t, r = this.r;
    if (!el) return;
    el.hidden = !t;
    if (!t) return;
    const walk = r.is3D && r.walk, h = r.canvas.clientHeight;
    const mpp = r.is3D ? orbitMetresPerPx(r.cam.dist, Renderer.FOV, h) : t.cell / Math.max(1e-6, r.pxPerTexel());
    const len = niceLength(mpp * 140), bar = el.querySelector<HTMLElement>('.scale-bar')!;
    bar.hidden = walk || !len;
    if (len) { $('#scale-len').style.width = `${len / mpp}px`; $('#scale-label').textContent = fmtLength(len); }
    const relief = Math.max(0, r.maxH - r.minH) * t.heightRange;
    $('#scale-map').textContent = walk
      ? `Eye level, ${Renderer.EYE} m above the ground · map ${fmtLength((t.w - 1) * t.cell)} wide`
      : `Map ${fmtLength((t.w - 1) * t.cell)} × ${fmtLength((t.h - 1) * t.cell)} · ${fmtLength(relief)} from lowest to highest${r.is3D && Math.abs(r.exaggeration - 1) > 0.01 ? ` · heights drawn × ${r.exaggeration.toFixed(2)}` : ''}`;
    const pole = el.querySelector<SVGSVGElement>('#scale-pole')!;
    const box = r.canvas.getBoundingClientRect();
    let shown = false;
    if (r.is3D && !walk) {
      const tall = niceLength(mpp * 110), y0 = r.groundAt(r.cam.tx, r.cam.tz);
      const a = r.projectWorld(r.cam.tx, y0, r.cam.tz), b = r.projectWorld(r.cam.tx, y0 + tall * r.exaggeration, r.cam.tz);
      if (a && b && tall) {
        const ln = pole.querySelector('line')!, tx = pole.querySelector('text')!;
        ln.setAttribute('x1', String(a[0] - box.left)); ln.setAttribute('y1', String(a[1] - box.top));
        ln.setAttribute('x2', String(b[0] - box.left)); ln.setAttribute('y2', String(b[1] - box.top));
        tx.setAttribute('x', String(b[0] - box.left + 7)); tx.setAttribute('y', String(b[1] - box.top + 4));
        tx.textContent = `${fmtLength(tall)} · ${likeness(tall)}`;
        shown = true;
      }
    }
    pole.style.display = shown ? '' : 'none';
  }

  /** Eye level on or off: the camera stands where the orbit view was centred. */
  setWalk(on: boolean) {
    if (!this.t) return;
    if (on && !this.r.is3D) this.set3D(true);
    this.r.walk = on;
    if (on) this.r.look = 0;
    this.refreshViewbar();
    $('#hint').innerHTML = this.hintFor();
    this.r.draw();
  }

  hintFor(): string {
    if (!this.t) return '';
    const k = (s: string) => `<kbd>${s}</kbd>`;
    const nav = this.r.is3D && this.r.walk ? `${k('Space')}/middle-drag look round · right-drag or wheel walk · ${k('E')} leaves eye level` : this.r.is3D ? `${k('Space')}/middle-drag orbit · right-drag pan · wheel zoom` : `${k('Space')}-drag pan · wheel zoom`;
    switch (this.tool) {
      case 'hand': return this.r.is3D && this.r.walk ? `Drag to look round · right-drag or wheel walks · ${k('E')} leaves eye level` : this.r.is3D ? 'Drag to orbit · right-drag pan · wheel zoom' : 'Drag to pan · wheel zoom';
      case 'raise': return `Paint to raise · ${k('Alt')} lowers · ${k('[')} ${k(']')} size · ${k('1')}–${k('0')} strength · ${nav}`;
      case 'flatten': return `Levels to the height where you start · ${k('Alt')}+click picks a height · ${nav}`;
      case 'noise': return `Paint fractal detail · ${k('Alt')} subtracts · ${nav}`;
      case 'ramp': return `Drag from one end to the other – the ramp joins both heights · ${nav}`;
      case 'pick': return `Click to pick the Flatten height · ${nav}`;
      case 'erode': return `Paint to erode with water · ${nav}`;
      case 'silt': case 'debris': case 'flow': case 'bare': case 'erase':
        return `Paint the surface · ${k('[')} ${k(']')} size · ${nav}`;
      case 'mask':
        return this.surfLayer ? `Paint where "${esc(this.surfLayer.name)}" shows · ${k('Alt')} paints it out · ${k('[')} ${k(']')} size · ${nav}` : `Select or add a surface (Surfaces, on the right) to paint where it shows · ${nav}`;
      default: return `${k('[')} ${k(']')} size · ${k('1')}–${k('0')} strength · ${nav}`;
    }
  }

  setTool(id: Tool) {
    if (this.ws === 'sculpt') this.sculptTool = id; else this.surfTool = id;
    this.syncSurfaces(); // the mask tool tints the selected surface
    this.refreshTools();
    if (this.ws === 'surface') this.refreshPanels();
  }

  setWorkspace(ws: Workspace, initial = false) {
    this.ws = ws;
    store('ws', ws);
    document.body.dataset.ws = ws;
    if (!initial && this.t) {
      if (ws === 'surface' && !DISPLAYS.find(d => d.id === this.r.display)?.surface) this.setDisplay('albedo');
      if (ws === 'sculpt' && DISPLAYS.find(d => d.id === this.r.display)?.surface) this.setDisplay('shaded');
    }
    if (this.r) this.syncSurfaces();
    this.refreshTools();
    this.refreshPanels();
    this.refreshSurfacePill();
    if (ws === 'surface' && this.t && !this.surf.data && !this.surf.running && !initial) void this.analyzeSurface();
  }

  setDisplay(d: Display) {
    this.r.display = d;
    this.viewChanged();
    if (DISPLAYS.find(x => x.id === d)?.surface && this.t && !this.surf.data && !this.surf.running) void this.analyzeSurface();
  }

  set3D(on: boolean) {
    if (this.r.is3D === on) return;
    this.r.is3D = on;
    if (!on) this.r.walk = false;
    if (on && this.t && this.r.cam.dist <= 1) this.r.fit();
    this.refreshViewbar();
    this.refreshTools();
    this.r.draw();
  }

  // ================================================================== brush ring / readout
  private updateBrushRing(e?: { clientX: number; clientY: number }, picked?: [number, number] | null) {
    const r = this.r, t = this.t;
    if (e) this.lastPointer = { x: e.clientX, y: e.clientY };
    const lp = this.lastPointer;
    if (!t || !lp || this.tool === 'hand' || this.drag) { r.brush.on = false; r.draw(); return; }
    const s = picked !== undefined ? picked : r.pick(lp.x, lp.y);
    if (!s) { r.brush.on = false; r.draw(); this.readout(null); return; }
    let rad = this.ws === 'sculpt' ? this.brush.size : this.paintBrush.size * (t.w / Math.max(1, this.surf.W || t.w));
    if (this.tool === 'pick') rad = 0;
    r.brush = { x: s[0], y: s[1], r: rad, on: true };
    r.draw();
    this.readout(s);
  }

  private readout(s: [number, number] | null) {
    const el = $('#readout'), t = this.t;
    if (!t || !s || s[0] < -0.5 || s[1] < -0.5 || s[0] > t.w - 0.5 || s[1] > t.h - 0.5) { el.textContent = ''; return; }
    const h = t.sample(s[0], s[1]) * t.heightRange, sl = t.slopeAt(s[0], s[1]);
    el.textContent = `${Math.round(s[0])}, ${Math.round(s[1])}  ·  ${h.toFixed(1)} m  ·  ${sl.toFixed(1)}°`;
  }

  // ================================================================== canvas interaction
  private bindCanvas() {
    const c = this.r.canvas, r = this.r;
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('pointerdown', e => {
      if (!this.t) return;
      c.focus();
      c.setPointerCapture(e.pointerId);
      const hand = this.tool === 'hand';
      if (e.button === 2 || (e.button === 1 && !r.is3D) || (e.button === 0 && (this.spaceDown || hand) && !r.is3D) || (e.button === 0 && this.spaceDown && e.shiftKey)) {
        this.drag = { kind: 'pan', x: e.clientX, y: e.clientY };
      } else if (r.is3D && (e.button === 1 || (e.button === 0 && (this.spaceDown || hand)))) {
        this.drag = { kind: 'orbit', x: e.clientX, y: e.clientY };
      } else if (e.button === 0 && !this.busy) {
        this.beginStroke(e);
      }
      if (this.drag) { c.style.cursor = 'grabbing'; r.brush.on = false; r.draw(); }
    });
    c.addEventListener('pointermove', e => {
      if (!this.t) return;
      if (this.drag) {
        const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
        this.drag.x = e.clientX; this.drag.y = e.clientY;
        if (this.drag.kind === 'pan') r.pan(dx, dy); else r.orbit(dx, dy);
        return;
      }
      // 2D: use every coalesced event for smooth strokes; 3D: one ray per move is plenty
      const evs = (this.stroke || this.paintStroke || this.rampStart) && !r.is3D && e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      if (evs.length > 1) for (const ev of evs) this.moveStroke(ev, r.pick(ev.clientX, ev.clientY));
      const s = r.pick(e.clientX, e.clientY);
      if (evs.length <= 1) this.moveStroke(e, s);
      this.updateBrushRing(e, s);
    });
    const end = (e: PointerEvent) => {
      if (this.drag) { this.drag = null; c.style.cursor = this.tool === 'hand' ? 'grab' : 'crosshair'; this.updateBrushRing(e); return; }
      this.endStroke(e);
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { if (!this.stroke && !this.paintStroke) { r.brush.on = false; r.draw(); this.readout(null); } });
    c.addEventListener('wheel', e => {
      if (!this.t) return;
      e.preventDefault();
      if (e.altKey && this.tool !== 'hand') {
        // Alt+wheel resizes the brush
        const f = Math.exp(-e.deltaY * 0.002);
        if (this.ws === 'sculpt') this.brush.size = Math.min(1000, Math.max(1, this.brush.size * f));
        else this.paintBrush.size = Math.min(400, Math.max(1, this.paintBrush.size * f));
        this.brushChanged();
        return;
      }
      r.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
      this.updateBrushRing(e);
    }, { passive: false });
  }

  private beginStroke(e: PointerEvent) {
    const t = this.t!, s = this.r.pick(e.clientX, e.clientY);
    if (!s) return;
    if (this.ws === 'surface') {
      if (!this.surf.data || !this.surf.P) { toast('Analyse the surface first'); return; }
      if (this.surfTool === 'mask') {
        const sl = this.surfLayer;
        if (!sl) { toast(this.surfaces.length ? 'Select a surface in the Surfaces list to paint where it shows' : 'The base surface covers the whole terrain. Add a surface (+ in the Surfaces list) to paint where it shows.'); return; }
        if (!sl.visible) { toast(`"${sl.name}" is hidden – show it to paint its mask`, 'err'); return; }
        const m = this.maskOf(sl), km = m.W / t.w;
        this.paintStroke = { last: [(s[0] + 0.5) * km, (s[1] + 0.5) * km], before: m.M.slice(), dirty: null, k: km, r: this.paintBrush.size * (m.W / this.surf.W), mask: { s: sl, ...m, erase: e.altKey } };
        this.paintStamp(this.paintStroke.last[0], this.paintStroke.last[1]);
        this.flushPaint();
        return;
      }
      const k = this.surf.W / t.w;
      this.paintStroke = { last: [(s[0] + 0.5) * k, (s[1] + 0.5) * k], before: this.surf.P.slice(), dirty: null, k, r: this.paintBrush.size };
      this.paintStamp(this.paintStroke.last[0], this.paintStroke.last[1]);
      this.flushPaint();
      return;
    }
    const tool = this.tool as SculptTool;
    if (tool === 'pick' || (tool === 'flatten' && e.altKey)) {
      this.brush.target = t.sample(s[0], s[1]);
      toast(`Flatten height: ${(this.brush.target * t.heightRange).toFixed(1)} m`);
      if (tool === 'pick') this.setTool('flatten'); else renderCtxbar($('#ctxbar'), this);
      return;
    }
    const layer = t.active;
    if (!layer) return;
    if (layer.locked) { toast(`"${layer.name}" is locked`, 'err'); return; }
    if (layer.shape) { toast(`"${layer.name}" is a shape: move it with its handles, or draw it with ${layer.shape.kind === 'line' ? 'Draw path' : 'Draw outline'}, or pick a sculpt layer to paint on`, 'err'); return; }
    if (layer.graph) { toast(`"${layer.name}" is a node graph: edit its nodes, or pick a sculpt layer to paint on`, 'err'); return; }
    if (!layer.visible) { toast(`"${layer.name}" is hidden – show it to sculpt`, 'err'); return; }
    if (tool === 'ramp') { this.rampStart = s; this.r.ramp = [s[0], s[1], s[0], s[1]]; this.r.draw(); return; }
    this.stroke = new Stroke(t, layer, tool, this.brush, e.altKey, s);
    const d = this.stroke.to(s[0], s[1], e.pointerType === 'pen' ? e.pressure : 1);
    if (d) this.regionChanged(d);
  }

  private moveStroke(e: PointerEvent, s: [number, number] | null) {
    if (!this.t) return;
    if (this.paintStroke) {
      if (!s) return;
      const ps = this.paintStroke, p: [number, number] = [(s[0] + 0.5) * ps.k, (s[1] + 0.5) * ps.k];
      const dx = p[0] - ps.last[0], dy = p[1] - ps.last[1], dist = Math.hypot(dx, dy), sp = Math.max(1, ps.r * 0.25);
      if (dist >= sp) {
        const n = Math.floor(dist / sp);
        for (let i = 1; i <= n; i++) this.paintStamp(ps.last[0] + (dx * i * sp) / dist, ps.last[1] + (dy * i * sp) / dist);
        ps.last = [ps.last[0] + (dx * n * sp) / dist, ps.last[1] + (dy * n * sp) / dist];
        this.flushPaint();
      }
      return;
    }
    if (this.rampStart) {
      if (s) { this.r.ramp = [this.rampStart[0], this.rampStart[1], s[0], s[1]]; this.r.draw(); }
      return;
    }
    if (!this.stroke || !s) return;
    const d = this.stroke.to(s[0], s[1], e.pointerType === 'pen' ? e.pressure : 1);
    if (d) this.regionChanged(d);
  }

  private flushPaint() {
    const ps = this.paintStroke;
    if (!ps?.dirty || !this.surf.P) return;
    if (ps.mask) this.r.setMask(ps.mask.s.id, ps.mask.M, ps.mask.W, ps.mask.H, ps.dirty);
    else this.r.setPaint(this.surf.P, this.surf.W, this.surf.H, ps.dirty);
    ps.dirty = null;
  }

  private endStroke(e: PointerEvent) {
    const t = this.t;
    if (!t) return;
    if (this.paintStroke) {
      const ps = this.paintStroke;
      this.paintStroke = null;
      if (ps.mask) {
        const was = ps.mask.s.painted;
        ps.mask.s.painted = true;
        this.pushMaskUndo(ps.mask.s, ps.before as Uint8Array, 'Surface mask', was);
        if (!was) this.refreshPanels();
      } else this.pushPaintUndo(ps.before as Uint8ClampedArray, 'Surface paint');
      return;
    }
    if (this.rampStart) {
      const a = this.rampStart, b = this.r.pick(e.clientX, e.clientY) ?? [this.r.ramp![2], this.r.ramp![3]] as [number, number];
      this.rampStart = null;
      this.r.ramp = null;
      const layer = t.active!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1) { this.r.draw(); return; }
      const rec = new TileRecorder(layer, t.w, t.h);
      const d = applyRamp(t, layer, a, b, this.brush, rec);
      if (d) {
        layer.version++;
        this.regionChanged(d);
        this.hist.push(rec.finish('Ramp', (_l, r) => { this.regionChanged(r); this.scheduleSave(); }));
        this.scheduleSave();
      }
      return;
    }
    const st = this.stroke;
    if (!st) return;
    this.stroke = null;
    if (st.rec.empty) return;
    st.layer.version++;
    [this.r.minH, this.r.maxH] = t.range();
    const label = this.tools.find(x => x.id === st.tool)?.label ?? 'Sculpt';
    this.hist.push(st.rec.finish(label, (_l, r) => { this.regionChanged(r); this.scheduleSave(); }));
    this.scheduleSave();
    this.scheduleLight();
  }

  brushChanged() {
    store('brush', this.brush);
    store('paintBrush', this.paintBrush);
    renderCtxbar($('#ctxbar'), this);
    this.updateBrushRing();
  }

  // ================================================================== chrome
  private bindChrome() {
    const p = this.p;
    $('#rail-tools').addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest('[data-tool]') as HTMLElement | null;
      if (b) this.setTool(b.dataset.tool as Tool);
    });
    $$('.ws-seg button').forEach(b => b.addEventListener('click', () => this.setWorkspace(b.dataset.ws as Workspace)));
    $$('.dim-seg button').forEach(b => b.addEventListener('click', () => this.set3D(b.dataset.dim === '3d')));
    $('#btn-eye').addEventListener('click', () => this.setWalk(!(this.r.is3D && this.r.walk)));
    $('#btn-undo').addEventListener('click', () => this.undo());
    $('#btn-redo').addEventListener('click', () => this.redo());
    $('#btn-new').addEventListener('click', () => openNewTerrain(this));
    $('#empty-new').addEventListener('click', () => openNewTerrain(this));
    $('#empty-import').addEventListener('click', () => void openImport(this));
    $('#btn-new-menu').addEventListener('click', e => {
      const m = $('#new-menu');
      m.innerHTML = `
        <button class="menu-item" data-act="new">${icon('mountain', 16)}<span>New terrain…</span><kbd>${MOD}+N</kbd></button>
        <button class="menu-item" data-act="import">${icon('import', 16)}<span>Open heightmap…</span><kbd>${MOD}+O</kbd></button>
        <button class="menu-item" data-act="world">${icon('map', 16)}<span>New large world…</span></button>
        <div class="menu-sep"></div>
        <button class="menu-item" data-act="genlayer" ${this.t ? '' : 'disabled'}>${icon('plus', 16)}<span>Add generated layer…</span></button>
        <button class="menu-item" data-act="importlayer" ${this.t ? '' : 'disabled'}>${icon('image', 16)}<span>Import heightmap as layer…</span></button>`;
      popup(m, e.currentTarget as HTMLElement);
      m.onclick = ev => {
        const a = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
        if (!a) return;
        m.classList.remove('open');
        if (a.dataset.act === 'new') openNewTerrain(this);
        if (a.dataset.act === 'import') void openImport(this);
        if (a.dataset.act === 'world') openNewWorld(this);
        if (a.dataset.act === 'genlayer') openNewTerrain(this, true);
        if (a.dataset.act === 'importlayer') void openImport(this, true);
      };
    });
    $('#btn-process').addEventListener('click', e => {
      if (!this.t) return;
      const m = $('#process-menu');
      const it = (id: string, ic: string, label: string, sub = '') => `<button class="menu-item" data-act="${id}">${icon(ic, 16)}<span>${label}${sub ? `<small>${sub}</small>` : ''}</span></button>`;
      m.innerHTML = `<div class="menu-label">Erosion</div>
        ${it('hydraulic', 'erode', 'Hydraulic erosion…', 'Rain carves channels and fans')}
        ${it('thermal', 'mountain', 'Thermal erosion…', 'Scree slides to the angle of repose')}
        <div class="menu-label">Shape</div>
        ${it('smooth', 'smooth', 'Smooth…')}
        ${it('terrace', 'terrace', 'Terraces…')}
        ${it('noise', 'noise', 'Add noise…')}
        ${it('falloff', 'map', 'Edge falloff / island…')}
        ${it('levels', 'sun', 'Levels…')}
        ${it('normalize', 'fit', 'Normalise (stretch to full range)')}
        ${it('invert', 'swap', 'Invert')}
        <div class="menu-sep"></div>
        ${it('resize', 'fullscreen', 'Resize terrain…')}`;
      popup(m, e.currentTarget as HTMLElement);
      m.onclick = ev => {
        const a = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
        if (!a) return;
        m.classList.remove('open');
        if (a.dataset.act === 'resize') openResize(this);
        else openProcess(this, a.dataset.act as any);
      };
    });
    $('#btn-export').addEventListener('click', () => this.t && openExport(this));
    $('#btn-export-menu').addEventListener('click', e => {
      if (!this.t) return;
      const m = $('#export-menu');
      m.innerHTML = `
        <button class="menu-item" data-act="quick" ${this.lastExport ? '' : 'disabled'}>${icon('export', 16)}<span>Repeat last export${this.lastExport ? `<small>${esc(this.lastExport.summary || '')}</small>` : ''}</span><kbd>${MOD}+⇧+E</kbd></button>
        <button class="menu-item" data-act="dialog">${icon('settings', 16)}<span>Export…</span><kbd>${MOD}+E</kbd></button>
        <div class="menu-sep"></div>
        <button class="menu-item" data-act="folder">${icon('folder', 16)}<span>Export folder…<small>${p.hasExportFolder() ? 'Chosen' : 'Ask on export'}</small></span></button>`;
      popup(m, e.currentTarget as HTMLElement);
      m.onclick = async ev => {
        const a = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
        if (!a) return;
        m.classList.remove('open');
        if (a.dataset.act === 'quick') void quickExport(this);
        if (a.dataset.act === 'dialog') openExport(this);
        if (a.dataset.act === 'folder') { const f = await p.pickExportFolder(); if (f) toast(`Exports go to ${f}`); }
      };
    });
    $('#btn-library').addEventListener('click', () => this.library.showGallery(true));
    $('#btn-unreal').addEventListener('click', () => openUnreal(this));
    this.link.onChange = () => $('#btn-unreal').classList.toggle('live', this.link.live);
    $('#btn-settings').addEventListener('click', () => openSettings(this));
    $('#btn-help').addEventListener('click', () => openShortcuts());
    $('#btn-layers').addEventListener('click', () => this.togglePin('side'));
    $('#surface-pill-btn').addEventListener('click', () => void this.analyzeSurface());

    const ti = $<HTMLInputElement>('#doc-title');
    ti.addEventListener('input', () => { ti.size = Math.max(6, ti.value.length + 1); });
    ti.addEventListener('change', () => {
      if (!this.t) return;
      this.t.title = ti.value.trim() || 'Untitled terrain';
      this.scheduleSave();
    });
    ti.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === 'Escape') ti.blur(); e.stopPropagation(); });

    // view bar
    $('#zoom-in').addEventListener('click', () => { const c = this.r.canvas.getBoundingClientRect(); this.r.zoomAt(c.left + c.width / 2, c.top + c.height / 2, 1.25); });
    $('#zoom-out').addEventListener('click', () => { const c = this.r.canvas.getBoundingClientRect(); this.r.zoomAt(c.left + c.width / 2, c.top + c.height / 2, 0.8); });
    $('#zoom-fit').addEventListener('click', () => this.r.fit());
    $('#zoom-val').addEventListener('click', () => this.r.fit());
    $('#btn-display').addEventListener('click', e => {
      const m = $('#display-menu');
      m.innerHTML = `<div class="menu-label">Terrain</div>` + DISPLAYS.filter(d => !d.surface).map((d, i) =>
        `<button class="menu-item${this.r.display === d.id ? ' on' : ''}" data-d="${d.id}">${icon(d.id === this.r.display ? 'check' : 'blank', 16)}<span>${d.label}</span><kbd>⇧${i + 1}</kbd></button>`).join('')
        + `<div class="menu-label">Surface</div>` + DISPLAYS.filter(d => d.surface).map((d, i) =>
        `<button class="menu-item${this.r.display === d.id ? ' on' : ''}" data-d="${d.id}">${icon(d.id === this.r.display ? 'check' : 'blank', 16)}<span>${d.label}</span><kbd>⇧${i + 5}</kbd></button>`).join('');
      popup(m, e.currentTarget as HTMLElement);
      m.onclick = ev => {
        const a = (ev.target as HTMLElement).closest('[data-d]') as HTMLElement | null;
        if (!a) return;
        m.classList.remove('open');
        this.setDisplay(a.dataset.d as Display);
      };
    });
    $('#btn-overlays').addEventListener('click', e => this.openOverlays(e.currentTarget as HTMLElement));

    // window controls
    $('#win-min').addEventListener('click', () => p.win.minimize());
    $('#win-max').addEventListener('click', () => p.win.toggleMaximize());
    $('#win-close').addEventListener('click', async () => { await this.flush(); p.win.close(); });
    // the whole top bar moves the window, except its controls (the window has no system title bar)
    $('.topbar').addEventListener('mousedown', e => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button, input, select, a')) return;
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
      if (e.detail === 2) p.win.toggleMaximize(); else p.win.startDragging();
    });
    window.addEventListener('blur', () => void this.flush());
    document.addEventListener('visibilitychange', () => { if (document.hidden) void this.flush(); });
    window.addEventListener('beforeunload', () => void this.flush());
  }

  private openOverlays(anchor: HTMLElement) {
    const m = $('#overlay-menu'), r = this.r, o = r.overlays, t = this.t;
    const hr = t?.heightRange ?? 512;
    m.innerHTML = `
      <div class="menu-label">Overlays</div>
      <label class="menu-check"><input type="checkbox" data-k="contours" ${o.contours > 0 ? 'checked' : ''}>${icon('contour', 16)}<span>Contour lines</span>
        <select data-k="contourStep">${[1, 2, 5, 10, 20, 25, 50, 100].map(v => `<option value="${v}" ${(o.contours || 10) === v ? 'selected' : ''}>${v} m</option>`).join('')}</select></label>
      <label class="menu-check"><input type="checkbox" data-k="water" ${o.water ? 'checked' : ''}>${icon('water', 16)}<span>Water plane</span></label>
      <div class="menu-slider"><span>Water level</span><input type="range" min="0" max="1" step="0.001" value="${o.waterLevel}" data-k="waterLevel"><output>${(o.waterLevel * hr).toFixed(0)} m</output></div>
      <label class="menu-check"><input type="checkbox" data-k="clip" ${o.clip ? 'checked' : ''}>${icon('info', 16)}<span>Highlight clipped heights</span></label>
      <div class="menu-sep"></div>
      <div class="menu-label">Light & 3D</div>
      <div class="menu-slider"><span>Sun direction</span><input type="range" min="0" max="360" step="1" value="${r.sun.azimuth}" data-k="az"><output>${r.sun.azimuth}°</output></div>
      <div class="menu-slider"><span>Sun height</span><input type="range" min="5" max="90" step="1" value="${r.sun.elevation}" data-k="el"><output>${r.sun.elevation}°</output></div>
      <div class="menu-slider"><span>3D height ×</span><input type="range" min="0.25" max="5" step="0.05" value="${r.exaggeration}" data-k="ex"><output>${r.exaggeration.toFixed(2)}</output></div>`;
    popup(m, anchor);
    m.oninput = m.onchange = ev => {
      const el = ev.target as HTMLInputElement, k = el.dataset.k, out = el.parentElement?.querySelector('output');
      if (k === 'contours') o.contours = el.checked ? Number((m.querySelector('[data-k=contourStep]') as HTMLSelectElement).value) : 0;
      if (k === 'contourStep') { o.contours = Number(el.value); (m.querySelector('[data-k=contours]') as HTMLInputElement).checked = true; }
      if (k === 'water') o.water = el.checked;
      if (k === 'waterLevel') { o.waterLevel = Number(el.value); if (out) out.textContent = `${(o.waterLevel * hr).toFixed(0)} m`; if (!o.water) { o.water = true; (m.querySelector('[data-k=water]') as HTMLInputElement).checked = true; } }
      if (k === 'clip') o.clip = el.checked;
      if (k === 'az') { r.sun.azimuth = Number(el.value); if (out) out.textContent = `${el.value}°`; }
      if (k === 'el') { r.sun.elevation = Number(el.value); if (out) out.textContent = `${el.value}°`; }
      if (k === 'ex') { r.exaggeration = Number(el.value); if (out) out.textContent = r.exaggeration.toFixed(2); }
      this.viewChanged();
    };
  }

  // ================================================================== keyboard
  private bindKeys() {
    window.addEventListener('keydown', e => {
      const tgt = e.target as HTMLElement;
      const typing = tgt.matches('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea, select');
      if (e.key === 'Escape') {
        if (document.querySelector('.overlay-modal.open')) return; // modal handles it
        if (document.body.classList.contains('show-gallery')) { this.library.showGallery(false); return; }
      }
      if (typing) return;
      const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      if (e.code === 'Space') { this.spaceDown = true; if (tgt === document.body || tgt === this.r.canvas) e.preventDefault(); return; }
      if (e.key === 'Alt') e.preventDefault(); // keep Alt from focusing the menu bar while sculpting
      if (document.querySelector('.overlay-modal.open')) return;
      if (mod) {
        if (k === 'z' && !e.shiftKey) { e.preventDefault(); this.undo(); }
        else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); this.redo(); }
        else if (k === 'n' && e.shiftKey) { e.preventDefault(); if (this.t) this.addLayer({ name: 'Sculpt', kind: 'sculpt' }); }
        else if (k === 'n') { e.preventDefault(); openNewTerrain(this); }
        else if (k === 'o') { e.preventDefault(); void openImport(this); }
        else if (k === 'e' && e.shiftKey) { e.preventDefault(); void quickExport(this); }
        else if (k === 'e') { e.preventDefault(); if (this.t) openExport(this); }
        else if (k === 's') { e.preventDefault(); void this.flush().then(() => toast('Saved to the library')); }
        else if (k === 'j') { e.preventDefault(); if (this.t?.active) this.duplicateLayer(this.t.active); }
        else if (k === 'h') { e.preventDefault(); this.library.showGallery(!document.body.classList.contains('show-gallery')); }
        else if (k === '0') { e.preventDefault(); this.r.fit(); }
        else if (k === '1') { e.preventDefault(); this.zoom100(); }
        else if (k === '=' || k === '+') { e.preventDefault(); $('#zoom-in').click(); }
        else if (k === '-') { e.preventDefault(); $('#zoom-out').click(); }
        return;
      }
      if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        const d = DISPLAYS[Number(e.code.slice(5)) - 1];
        if (d) this.setDisplay(d.id);
        return;
      }
      if (e.key === 'Tab') { e.preventDefault(); this.toggleFocusMode(); return; }
      if (e.key === '`' || e.code === 'Backquote') { this.set3D(!this.r.is3D); return; }
      if (e.code === 'KeyE' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { this.setWalk(!(this.r.is3D && this.r.walk)); return; }
      if (e.key === '[' || e.key === ']' || e.code === 'BracketLeft' || e.code === 'BracketRight') {
        const up = e.key === ']' || e.code === 'BracketRight';
        if (e.shiftKey) {
          if (this.ws === 'sculpt') this.brush.hardness = Math.min(1, Math.max(0, this.brush.hardness + (up ? 0.1 : -0.1)));
          else this.paintBrush.hardness = Math.min(0.95, Math.max(0, this.paintBrush.hardness + (up ? 0.1 : -0.1)));
        } else {
          const f = up ? 1.2 : 1 / 1.2;
          if (this.ws === 'sculpt') this.brush.size = Math.min(1000, Math.max(1, Math.round(this.brush.size * f) || 1));
          else this.paintBrush.size = Math.min(400, Math.max(1, Math.round(this.paintBrush.size * f) || 1));
        }
        this.brushChanged();
        return;
      }
      if (/^Digit[0-9]$/.test(e.code)) {
        const n = Number(e.code.slice(5)), v = n === 0 ? 1 : n / 10;
        if (this.ws === 'sculpt') this.brush.strength = v; else this.paintBrush.flow = v;
        this.brushChanged();
        toast(`${this.ws === 'sculpt' ? 'Strength' : 'Flow'} ${Math.round(v * 100)}%`);
        return;
      }
      const td = this.tools.find(x => x.key.toLowerCase() === k);
      if (td) { this.setTool(td.id); return; }
      if (k === 'f' && this.ws === 'surface') { this.r.fit(); return; }
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') this.spaceDown = false; });
    window.addEventListener('blur', () => { this.spaceDown = false; });
  }

  private zoom100() {
    const r = this.r, c = r.canvas.getBoundingClientRect();
    r.zoomAt(c.left + c.width / 2, c.top + c.height / 2, (devicePixelRatio || 1) / r.view.zoom);
  }

  // ================================================================== panels
  private bindPanels() {
    const side = $('#side'), hist = $('#history'), stage = $('#stage');
    this.applyPins();
    $$('.pin').forEach(b => b.addEventListener('click', () => this.togglePin(b.dataset.pin!)));
    // a card folds to its title bar with a click on the title; a section remembers whether it was open
    side.addEventListener('click', e => {
      const h = (e.target as HTMLElement).closest('.fold-h') as HTMLElement | null;
      if (!h) return;
      const card = h.dataset.card as 'layers' | 'inspector', key = `${this.ws}:${card}`, open = !this.isOpen(key);
      this.setOpen(key, open);
      // where the cards take turns (focusCard), unfolding one folds the other, and folding one unfolds the other
      this.focusCard(open ? card : card === 'layers' ? 'inspector' : 'layers');
      this.refreshPanels();
    });
    side.addEventListener('toggle', e => {
      const d = e.target as HTMLDetailsElement;
      if (d.dataset?.fold) this.setOpen(d.dataset.fold, d.open);
    }, true);
    for (const [panel, edge] of [[side, 'right'], [hist, 'bottom']] as const) {
      let tm = 0;
      const show = () => {
        clearTimeout(tm);
        // the projects strip slides over the canvas only, not over a pinned side panel
        if (edge === 'bottom') panel.style.right = `${Math.max(8, window.innerWidth - stage.getBoundingClientRect().right)}px`;
        panel.classList.add('reveal');
      };
      const hide = () => {
        clearTimeout(tm);
        tm = window.setTimeout(() => {
          if (panel.contains(document.activeElement) || panel.matches(':hover') || document.querySelector('.menu.open')) return;
          panel.classList.remove('reveal');
        }, 380);
      };
      document.addEventListener('mousemove', e => {
        if (panel.classList.contains('pinned') || document.body.classList.contains('show-gallery') || this.stroke || this.paintStroke || this.drag) return;
        const r = stage.getBoundingClientRect();
        const near = edge === 'right' ? e.clientX >= r.right - 18 && e.clientY > r.top && e.clientY < r.bottom : e.clientY >= window.innerHeight - 18;
        if (near) show();
      });
      panel.addEventListener('mouseenter', show);
      panel.addEventListener('mouseleave', hide);
      panel.addEventListener('focusout', hide);
    }
  }

  applyPins() {
    const zen = document.body.classList.contains('zen');
    $('#side').classList.toggle('pinned', !!this.pins.side && !zen);
    $('#history').classList.toggle('pinned', !!this.pins.history && !zen);
    $('#btn-layers').classList.toggle('on', !!this.pins.side);
    $$('.pin').forEach(b => b.classList.toggle('on', !!this.pins[b.dataset.pin!]));
  }

  togglePin(key: string) {
    this.pins[key] = !this.pins[key];
    store('pins', this.pins);
    $(key === 'side' ? '#side' : '#history').classList.remove('reveal');
    this.applyPins();
  }

  toggleFocusMode() {
    const on = document.body.classList.toggle('zen');
    this.applyPins();
    toast(on ? 'Focus mode – move to an edge to show panels · Tab to exit' : 'Focus mode off');
  }

  // ================================================================== drag & drop
  private bindDrop() {
    const stage = $('#stage');
    stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('drop'); });
    stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
    stage.addEventListener('drop', async e => {
      e.preventDefault();
      stage.classList.remove('drop');
      const f = e.dataTransfer?.files[0];
      if (f) void openImport(this, false, { name: f.name, bytes: await f.arrayBuffer() });
    });
  }
}

export async function startApp(p: Platform) {
  const app = new App(p);
  (window as any).__app = app; // for debugging and automated tests
  await app.start();
}

// ==================================================================== shell
function shell(app: App): string {
  const p = app.p;
  const tb = (id: string, ic: string, label: string, tip: string, cls = '', attrs = '') =>
    `<button class="tb ${cls}" id="${id}" title="${tip}" ${attrs}>${icon(ic, 20)}<span>${label}</span></button>`;
  return `
  <div class="app">
    <header class="topbar">
      <div class="brand"><span class="logo">${icon('mountain', 18)}</span><b>Heightmap Painter</b></div>
      <div class="group">
        <div class="split">
          ${tb('btn-new', 'plus', 'New', `New terrain (${MOD}+N)`, 'accent')}
          <button class="tb caret" id="btn-new-menu" title="New, open and import">${icon('chevronDown', 14)}</button>
        </div>
        ${tb('btn-process', 'wand', 'Process', 'Erosion, smoothing, terraces and more', '', 'data-needs-doc')}
      </div>
      <div class="group compact">
        <button class="tb icon-only" id="btn-undo" title="Undo (${MOD}+Z)">${icon('undo', 18)}</button>
        <button class="tb icon-only" id="btn-redo" title="Redo (${MOD}+Shift+Z)">${icon('redo', 18)}</button>
      </div>
      <div class="title-wrap">
        <input id="doc-title" spellcheck="false" aria-label="Terrain name">
      </div>
      <div class="seg ws-seg" role="tablist" aria-label="Workspace">
        <button data-ws="sculpt" title="Sculpt the height">${icon('mountain', 15)} Sculpt</button>
        <button data-ws="surface" title="Sediment, albedo and splat maps">${icon('silt', 15)} Surface</button>
      </div>
      <div class="group">
        <button class="tb sync" id="btn-library" title="Projects (${MOD}+H)">${icon('gallery', 20)}<span class="stack"><b>Projects</b><small id="sync-state"></small></span></button>
        <button class="tb icon-only" id="btn-layers" title="Pin the layers panel">${icon('layers', 18)}</button>
      </div>
      <button class="tb" id="btn-unreal" title="Unreal Engine live link: pull a landscape, send paint layers and textures back">${icon('cube', 20)}<span>Unreal</span><i class="live-dot"></i></button>
      <div class="split quick">
        <button class="primary" id="btn-export" title="Export for Unreal, Unity, Houdini… (${MOD}+E)" data-needs-doc>${icon('export', 16)}<span>Export</span></button>
        <button class="primary caret" id="btn-export-menu" title="More export options" data-needs-doc>${icon('chevronDown', 14)}</button>
      </div>
      ${p.native ? `<div class="winctl">
        <button id="win-min" title="Minimize">${icon('min', 16)}</button>
        <button id="win-max" title="Maximize">${icon('max', 14)}</button>
        <button id="win-close" class="close" title="Close">${icon('close', 16)}</button>
      </div>` : '<div class="winctl"><button id="win-min" hidden></button><button id="win-max" hidden></button><button id="win-close" hidden></button></div>'}
    </header>

    <div class="body">
      <nav class="rail" aria-label="Tools">
        <div id="rail-tools"></div>
        <div class="rail-spacer"></div>
        <button id="btn-help" title="Keyboard shortcuts">${icon('keyboard', 20)}</button>
        <button id="btn-settings" title="Settings">${icon('settings', 20)}</button>
      </nav>

      <main class="stage" id="stage">
        <div id="canvas-host"></div>
        <svg class="gizmo" id="gizmo" aria-label="Shape handles"></svg>
        <div class="computing" id="computing" title="An erosion node is being worked out in the background. The terrain shows its previous result until it is done."><i></i><span></span></div>
        <div class="ctxbar" id="ctxbar"></div>
        <div class="empty-state">
          <div class="empty-card">
            <div class="empty-icon">${icon('mountain', 30)}</div>
            <h1>Start a terrain</h1>
            <p>Generate one from a preset, or open a heightmap from Unreal, Unity, Gaea, World Machine or any 16-bit PNG.</p>
            <div class="row center">
              <button class="primary big" id="empty-new">${icon('plus', 18)} New terrain <kbd>${MOD}+N</kbd></button>
              <button class="pill-btn big" id="empty-import">${icon('import', 16)} Open heightmap…</button>
            </div>
            <p class="muted small">Or drop a .png, .r16, .raw, .r32 or .tif file here. Everything stays on this computer.</p>
          </div>
        </div>
        <div class="job" id="job"><span id="job-label"></span><div class="job-track"><div id="job-bar"></div></div><button id="job-cancel" class="mini" title="Cancel">${icon('close', 14)}</button></div>
        <div class="surface-pill" id="surface-pill">${icon('info', 15)}<span id="surface-pill-label"></span><button class="pill-btn primary" id="surface-pill-btn">Analyse</button></div>
        <div class="scale" id="scale"><svg id="scale-pole"><line/><text></text></svg><div class="scale-bar"><i id="scale-len"></i><span id="scale-label"></span></div><span id="scale-map"></span></div>
        <div class="statusline"><span class="hint" id="hint"></span><span class="readout" id="readout"></span></div>
        <div class="zoom viewbar">
          <button id="btn-display" class="vb-text" title="Display mode (Shift+1…9)">${icon('image', 15)}<span id="display-label">Shaded</span>${icon('chevronDown', 12)}</button>
          <button id="btn-overlays" title="Overlays, sun and 3D height">${icon('sun', 15)}</button>
          <div class="seg dim-seg" title="2D / 3D (\`)"><button data-dim="2d">2D</button><button data-dim="3d">3D</button></div>
          <button id="btn-eye" title="Eye level: stand on the ground where the view is centred, 1.8 m up, and see the terrain at the size a player will (E)">${icon('eye', 15)}</button>
          <span class="vsep"></span>
          <button id="zoom-out" title="Zoom out (${MOD}+−)">${icon('minus', 16)}</button>
          <button id="zoom-val" title="Fit (${MOD}+0)">100%</button>
          <button id="zoom-in" title="Zoom in (${MOD}++)">${icon('plus', 16)}</button>
          <button id="zoom-fit" title="Fit to window (${MOD}+0)">${icon('fit', 15)}</button>
        </div>
      </main>

      <aside class="side autohide" id="side">
        <section class="card layers-card">
          <header><h3 class="fold-h" data-card="layers" title="Click to fold or unfold the layers">Layers <span class="fold-sub" id="layers-sub"></span></h3>
            <div class="hdr-actions">
              <button class="mini" data-lact="add" title="New sculpt layer (${MOD}+Shift+N)">${icon('plus', 15)}</button>
              <button class="mini" data-lact="shape" title="Add a shape: hill, plateau, pit, ridge, levelled area, canyon, gorge, fjord, valley, mountain range, mesa, volcanic cone">${icon('ellipse', 15)}</button>
              <button class="mini" data-lact="dup" title="Duplicate layer (${MOD}+J)">${icon('duplicate', 15)}</button>
              <button class="mini" data-lact="merge" title="Merge down">${icon('merge', 15)}</button>
              <button class="mini danger" data-lact="del" title="Delete layer">${icon('trash', 15)}</button>
              <button class="mini pin" data-pin="side" title="Pin panel">${icon('pin', 14)}</button>
            </div>
          </header>
          <ul class="layer-list" id="layers"></ul>
          <div class="layer-props" id="layer-props"></div>
        </section>
        <section class="card inspector-card" id="inspector"></section>
      </aside>
    </div>

    <footer class="history autohide" id="history">
      <header>
        <h3>${icon('gallery', 15)} Projects <span class="muted" id="history-count"></span></h3>
        <div class="search small">${icon('search', 14)}<input id="strip-search" type="search" placeholder="Search projects…" aria-label="Search projects"></div>
        <button class="mini pin" data-pin="history" title="Pin projects">${icon('pin', 14)}</button>
      </header>
      <div class="strip" id="strip"></div>
    </footer>

    <div id="gallery-host"></div>
  </div>

  <div class="menu" id="new-menu"></div>
  <div class="menu" id="process-menu"></div>
  <div class="menu" id="shape-menu"></div>
  <div class="node-editor" id="node-editor" tabindex="-1"></div>
  <div class="menu" id="export-menu"></div>
  <div class="menu" id="display-menu"></div>
  <div class="menu wide" id="overlay-menu"></div>
  <div class="overlay-modal" id="modal"></div>
  <div class="process-card" id="process"></div>`;
}
