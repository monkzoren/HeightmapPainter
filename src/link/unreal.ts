// Live link controller: talks to the Unreal plugin, pulls landscape heights into the app and
// sends paint-layer weights and textures back. In Live mode it re-pulls when the landscape is
// edited in Unreal and re-sends when the surface changes here.

import type { App } from '../app';
import { load, store } from '../app';
import { Terrain } from '../core/terrain';
import { MIN_BIOME_BLEND, newBiome, newShape } from '../core/shapes';
import { isTauri } from '../platform';
import { toast } from '../ui/dom';
import {
  CHUNK, DEFAULT_PORT, heightsFromUnreal, normaliseWeights, query, rowsPerRequest, texturePath,
  heightsToUnreal, APP_EDIT_LAYER, defaultMap, fitMap, indexMask, isColourGroup, mapProblem, sources, srgbToLinear8, composeRead, DEFAULT_RULE,
  gridKey, gridOffset, extentOf, partsOf, pieces, gridRectFor, neighbours, coverage, paste, cut, union, seamDistance, fitSeams, SEAM_MARGIN, MAX_SIDE,
  type MapRow, type ReadRule, type UeLandscape, type UeLayer, type UeStatus, type UeVolume, type UeRect, type GridRect, type Piece, type UeWorld,
} from './protocol';

export type TextureKind = 'albedo' | 'satellite' | 'weightsRGB' | 'index';
/** `exact`: the values are indices, so Unreal must keep them as they are (no compression, no filtering). */
export const TEXTURES: { id: TextureKind; label: string; sel: number; srgb: boolean; exact?: boolean; tip: string }[] = [
  { id: 'weightsRGB', label: 'Weights RGB', sel: 2, srgb: false, tip: 'R/G/B = the three weights in one linear texture, for a material that blends with a splat map' },
  { id: 'index', label: 'Index map', sel: 9, srgb: false, exact: true, tip: 'The topmost colour layer per texel as layer index / 4 (0, 0.25, 0.5, 0.75, 1), linear, uncompressed and unfiltered. In a material: round(sample × 4) is the layer' },
  { id: 'albedo', label: 'Albedo', sel: 1, srgb: true, tip: 'Baked colour (sRGB), for a virtual texture or a far-distance material' },
  { id: 'satellite', label: 'Satellite', sel: 20, srgb: true, tip: 'Lit with the app\'s sun and shadows (sRGB), for a map or minimap' },
];

/**
 * What a project was pulled from: a rectangle of the world's vertex grid. `z` is the height
 * (centimetres) its 16-bit heights are measured from, `tiles` the World Composition tiles it
 * covers (empty outside World Composition).
 */
export interface Link extends GridRect { z: number; tiles: string[]; label: string }

/** A row of the tile list: a World Composition tile, or a level that holds a landscape and is always loaded. */
export interface TileRow {
  package: string; name: string; layer: string; loaded: boolean; dirty: boolean;
  /** Its box in the world, centimetres. */
  bounds?: UeRect;
  /** Vertices of the landscape in it, if it is loaded and has one. */
  size?: { w: number; h: number };
  /** Not a tile of the composition: cannot be unloaded. */
  fixed: boolean;
}

interface Saved {
  port: number; landscape: string; clearOthers: boolean; textures: TextureKind[];
  /** Per project: what it was pulled from. Before 0.5 this was the landscape's actor path. */
  links: Record<string, Link | string>;
  /** The tiles ticked in the dialog (World Composition). */
  tiles: string[];
  /** What goes to which paint layer, and the paint layers the names were last guessed for. */
  map: MapRow[]; guessedFor: string;
  /** How paint layers read from Unreal are used, by layer name. */
  read: Record<string, ReadRule>;
  /** Send the heightmap too, into the app's own edit layer. */
  sendHeights: boolean;
  /** Ease height changes out towards tiles that are not part of the project, so the borders still fit. */
  seams: boolean;
  /** Per linked project: world height (metres) of normalised 0, as pulled. */
  base: Record<string, number>;
  /** Before 0.4: the paint layers for the three weights. */
  mapping?: string[];
}

type Transport = (method: 'GET' | 'POST', path: string, body?: Uint8Array, timeout?: number) => Promise<ArrayBuffer>;

async function makeTransport(getPort: () => number): Promise<Transport> {
  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core');
    return async (method, path, body, timeout = 30) => {
      const r = await invoke<ArrayBuffer>('unreal_request', body ?? new Uint8Array(0), {
        headers: { 'x-port': String(getPort()), 'x-method': method, 'x-path': path, 'x-timeout': String(timeout) },
      });
      return r instanceof ArrayBuffer ? r : new Uint8Array(r as any).buffer;
    };
  }
  // Browser build: only works with a server that allows cross-origin requests (the test mock).
  // The real plugin refuses browser requests, so the browser build cannot reach the editor.
  return async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${getPort()}${path}`, { method, body: body as BodyInit | undefined });
    if (!res.ok) throw new Error((await res.text()) || `Unreal answered ${res.status}`);
    return res.arrayBuffer();
  };
}

const enc = new TextEncoder(), dec = new TextDecoder();
const same = (a: Float32Array, b: Float32Array) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };

export class UnrealLink {
  cfg: Saved = load<Saved>('unreal', { port: DEFAULT_PORT, landscape: '', tiles: [], map: defaultMap(), guessedFor: '', read: {}, sendHeights: false, seams: true, base: {}, clearOthers: true, textures: ['weightsRGB'], links: {} });
  status: UeStatus | null = null;
  error = '';
  busy = '';
  live = false;
  /** Revisions of the linked landscapes as last pulled, and the app edit versions last sent. */
  private pulledRev = '';
  private sentVersion = -1;
  private sentHeights = -1;
  /** False if the last pull found the landscape as the app already had it. */
  private pullChanged = true;
  private seenRev = '';
  private timer = 0;
  private send: Transport | null = null;
  onChange: () => void = () => {};

  constructor(private app: App) {
    const c = this.cfg;
    if (!Array.isArray(c.map)) {
      // settings saved before the mapping had sources: one paint layer per weight
      c.map = defaultMap().map((r, k) => ({ ...r, layer: c.mapping?.[k] ?? '' }));
    }
    delete c.mapping;
    c.guessedFor ??= '';
    c.read ??= {};
    c.sendHeights ??= false;
    c.base ??= {};
    if (!Array.isArray(c.tiles)) c.tiles = [];
    c.seams ??= true;
  }

  save() { store('unreal', this.cfg); }

  // ------------------------------------------------------------------ what is in Unreal
  get world(): UeWorld | null { return this.status?.world ?? null; }
  /** True if the open world is made of World Composition tiles. */
  get composition(): boolean { return !!this.world?.composition; }
  /** The landscape chosen in the dialog (outside World Composition). */
  get landscape(): UeLandscape | null { return this.status?.landscapes.find(l => l.id === this.cfg.landscape) ?? null; }

  /** The tiles of the world, and the levels outside the composition that hold a landscape. */
  get tiles(): TileRow[] {
    const s = this.status;
    if (!s) return [];
    const sizes = new Map<string, UeRect[]>(), cm = new Map<string, UeRect>();
    for (const ls of s.landscapes) for (const p of partsOf(ls)) {
      sizes.set(p.tile, [...(sizes.get(p.tile) ?? []), p]);
      const u = union(sizes.get(p.tile)!)!;
      cm.set(p.tile, { x: u.x * ls.scale.x, y: u.y * ls.scale.y, w: (u.w - 1) * ls.scale.x, h: (u.h - 1) * ls.scale.y });
    }
    const size = (pkg: string) => { const u = union(sizes.get(pkg) ?? []); return u ? { w: u.w, h: u.h } : undefined; };
    const rows: TileRow[] = (s.world?.tiles ?? []).map(t => ({ ...t, size: size(t.package), fixed: false }));
    const known = new Set(rows.map(r => r.package));
    for (const pkg of sizes.keys()) if (pkg && !known.has(pkg)) rows.push({ package: pkg, name: pkg.split('/').pop()!, layer: '', loaded: true, dirty: false, bounds: cm.get(pkg), size: size(pkg), fixed: true });
    return rows;
  }

  /** What the current terrain was pulled from, if anything. */
  get link(): Link | null {
    const l = this.app.t ? this.cfg.links[this.app.t.id] : null;
    return l && typeof l === 'object' ? l : null;
  }
  get linked(): boolean { return !!this.link; }
  /**
   * Where the terrain goes: what it was pulled from. A terrain that was not pulled can still take
   * its paint layers to the chosen landscape if it has the same size.
   */
  get target(): Link | null {
    const t = this.app.t, ls = this.landscape;
    return this.link ?? (t && ls && !this.composition && t.w === ls.width && t.h === ls.height ? this.linkTo(ls) : null);
  }
  /** The loaded landscapes the terrain goes to. */
  get pieces(): Piece[] { const l = this.target; return l && this.status ? pieces(l, this.status.landscapes) : []; }
  /** The linked tiles that are not loaded in Unreal right now. */
  get missingTiles(): string[] {
    const l = this.target, loaded = new Set(this.tiles.filter(t => t.loaded).map(t => t.package));
    return l && this.status ? l.tiles.filter(p => !loaded.has(p)) : [];
  }
  get canLoadTiles(): boolean { return !!this.world?.canLoadTiles; }
  /**
   * The paint layers of the landscapes the terrain goes to (or of the chosen landscape, before a
   * pull). With several landscapes a layer can be filled only if each has a layer info for it.
   */
  get layers(): UeLayer[] {
    const from = this.pieces.map(p => p.ls), list = from.length ? from : this.landscape ? [this.landscape] : this.status?.landscapes.slice(0, 1) ?? [];
    const names = [...new Set(list.flatMap(ls => ls.layers.map(l => l.name)))];
    return names.map(name => ({ name, hasInfo: list.every(ls => ls.layers.some(l => l.name === name && l.hasInfo)) }));
  }
  /** The revisions of the linked landscapes; moves when one is edited in Unreal. */
  private rev(): string { return this.pieces.map(p => `${p.ls.id}:${p.ls.revision}`).join(' '); }

  private linkTo(ls: UeLandscape): Link {
    return { grid: gridKey(ls), ...extentOf(ls), z: ls.locationZ, tiles: [], label: ls.label };
  }

  private set(busy: string) {
    this.busy = busy;
    this.app.setBusy(!!busy, busy);
    if (busy) document.getElementById('job-cancel')!.onclick = null;
    this.onChange();
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Uint8Array, timeout?: number) {
    this.send ??= await makeTransport(() => this.cfg.port);
    return this.send(method, path, body, timeout);
  }
  private async json<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeout?: number): Promise<T> {
    const r = await this.call(method, path, body === undefined ? undefined : enc.encode(JSON.stringify(body)), timeout);
    return JSON.parse(dec.decode(r)) as T;
  }

  async connect(quiet = false): Promise<boolean> {
    try {
      const s = await this.json<UeStatus>('GET', '/hp/status', undefined, 15);
      if (s.plugin !== 'HeightmapPainterLink') throw new Error('Something else is answering on that port');
      this.status = s;
      this.error = '';
      const c = this.cfg;
      // projects linked before 0.5 know their landscape by its actor path
      for (const [id, l] of Object.entries(c.links)) {
        const ls = typeof l === 'string' ? s.landscapes.find(x => x.id === l || x.actor === l) : null;
        if (ls) c.links[id] = this.linkTo(ls);
      }
      if (!this.landscape) c.landscape = s.landscapes[0]?.id ?? '';
      if (s.world?.composition) { const known = new Set(this.tiles.map(t => t.package)); c.tiles = c.tiles.filter(p => known.has(p)); }
      // guess layer names once per set of paint layers, so a row set to "Don't send" stays that way
      const layers = this.layers, sig = layers.map(l => l.name).join('|');
      if (layers.length) {
        c.map = fitMap(c.map, layers, c.guessedFor !== sig);
        c.guessedFor = sig;
      }
      this.save();
      return true;
    } catch (e: any) {
      this.status = null;
      this.error = String(e?.message ?? e);
      if (!quiet) toast(this.error, 'err');
      return false;
    } finally { this.onChange(); }
  }

  // ------------------------------------------------------------------ World Composition tiles
  /** Loads and unloads tiles in Unreal, like its World Composition window. */
  async setTiles(loadTiles: string[], unload: string[] = []): Promise<boolean> {
    if (!loadTiles.length && !unload.length) return true;
    if (!this.canLoadTiles) { toast('This plugin cannot load tiles: load them in Unreal\'s World Composition window, then press Refresh', 'err'); return false; }
    const n = loadTiles.length || unload.length;
    this.set(`${loadTiles.length ? 'Loading' : 'Unloading'} ${n} tile${n > 1 ? 's' : ''} in Unreal`);
    let ok = false;
    try {
      const r = await this.json<{ loaded: number; unloaded: number; skipped: { package: string; why: string }[] }>('POST', '/hp/tiles', { load: loadTiles, unload }, 600);
      ok = !r.skipped.length;
      if (!ok) toast(`${r.skipped[0].package.split('/').pop()}: ${r.skipped[0].why}${r.skipped.length > 1 ? ` (and ${r.skipped.length - 1} more)` : ''}`, 'err');
    } catch (e: any) {
      toast(`Could not ${loadTiles.length ? 'load' : 'unload'} the tiles: ${e?.message ?? e}`, 'err');
    } finally { this.set(''); }
    await this.connect(true);
    return ok;
  }

  /** Loads the linked tiles that are not loaded, if the plugin can. */
  private async ensureTiles(): Promise<void> {
    const missing = this.missingTiles;
    if (missing.length && this.canLoadTiles) await this.setTiles(missing);
  }

  /** Pulls what is chosen in the dialog: the ticked tiles (loading them first), or the chosen landscape. */
  async pullSelection(): Promise<boolean> {
    if (!this.status) return false;
    if (!this.composition) {
      const ls = this.landscape;
      return ls ? this.pullLink(this.linkTo(ls)) : false;
    }
    const want = this.cfg.tiles, rows = this.tiles;
    if (!want.length) { toast('Tick the tiles to pull', 'err'); return false; }
    const unloaded = rows.filter(r => want.includes(r.package) && !r.loaded).map(r => r.package);
    if (unloaded.length && !(await this.setTiles(unloaded))) return false;
    const rect = gridRectFor(this.status.landscapes, want);
    if (!rect) { toast('The ticked tiles have no landscape', 'err'); return false; }
    const withData = want.filter(p => this.tiles.find(r => r.package === p)?.size), first = rows.find(r => r.package === withData[0])?.name ?? 'Tiles';
    const z = pieces(rect, this.status.landscapes)[0]?.ls.locationZ ?? 0;
    return this.pullLink({ ...rect, z, tiles: withData, label: withData.length > 1 ? `${first} +${withData.length - 1}` : first });
  }

  /** Reads the linked landscapes again, updating the terrain in place. `quiet` (live mode): no messages, loads nothing. */
  async pull(quiet = false): Promise<boolean> {
    const l = this.link;
    if (!l || !this.status) return false;
    if (!quiet) await this.ensureTiles();
    if (this.missingTiles.length) { if (!quiet) toast('Tiles of this project are not loaded in Unreal', 'err'); return false; }
    return this.pullLink(l, quiet);
  }

  private get linkedBase() { return this.app.t?.layers.find(l => l.kind === 'import' && l.name === 'Unreal landscape'); }

  /** Reads a rectangle of the world into the app: a new project, or the linked one updated in place. */
  private async pullLink(link: Link, quiet = false): Promise<boolean> {
    const app = this.app, ps = pieces(link, this.status!.landscapes), W = link.w, H = link.h;
    if (!ps.length) { if (!quiet) toast('Nothing of this landscape is loaded in Unreal', 'err'); return false; }
    if (W > MAX_SIDE || H > MAX_SIDE) { toast(`${W} × ${H} is too large to pull at once (up to ${MAX_SIDE} a side): tick fewer tiles`, 'err'); return false; }
    this.set('Reading landscape');
    let pulled = false;
    try {
      const raw = new Uint16Array(W * H), total = ps.reduce((n, p) => n + p.rect.h, 0);
      let done = 0;
      for (const p of ps) {
        const o = gridOffset(p.ls), r = p.rect, step = rowsPerRequest(r.w), lift = Math.round(((p.ls.locationZ - link.z) * 128) / p.ls.scale.z);
        for (let y0 = 0; y0 < r.h; y0 += step) {
          const rows = Math.min(step, r.h - y0);
          app.progress(`Reading ${p.ls.label}`, done / total);
          const b = await this.call('GET', `/hp/heights?${query({ landscape: p.ls.id, x0: r.x - o.x, x1: r.x - o.x + r.w, y0: r.y - o.y + y0, y1: r.y - o.y + y0 + rows })}`, undefined, 120);
          if (b.byteLength !== rows * r.w * 2) throw new Error('Unexpected height data size');
          paste(raw, link, new Uint16Array(b), { x: r.x, y: r.y + y0, w: r.w, h: rows }, lift);
          done += rows;
        }
      }
      // where no tile is loaded there are no heights: level with the lowest ground
      const has = coverage(link, ps);
      if (has) {
        let lo = 65535;
        for (let i = 0; i < raw.length; i++) if (has[i] && raw[i] < lo) lo = raw[i];
        for (let i = 0; i < raw.length; i++) if (!has[i]) raw[i] = lo;
      }
      const h = heightsFromUnreal(raw, { width: W, height: H, scale: ps[0].ls.scale });
      const t = app.t, mine = this.link;
      const base = t && mine && mine.grid === link.grid && mine.x === link.x && mine.y === link.y && t.w === W && t.h === H ? this.linkedBase : undefined;
      this.pullChanged = true;
      if (t && base && t.heightRange === h.heightRange && t.worldSize === h.worldSize && same(base.data, h.data)) {
        this.pullChanged = false; // nothing new: no undo step, no re-analysis
        this.cfg.base[t.id] = h.baseMetres;
        this.save();
      } else if (t && base) {
        const before = base.data.slice();
        base.data.set(h.data);
        base.version++;
        t.heightRange = h.heightRange;
        t.worldSize = h.worldSize;
        app.r.setTerrain(t);
        app.pushLayerEdit('Update from Unreal', base, before);
        app.layersChanged();
        this.cfg.base[t.id] = h.baseMetres;
        this.save();
      } else {
        const nt = new Terrain(W, H);
        nt.title = link.label;
        nt.worldSize = h.worldSize;
        nt.heightRange = h.heightRange;
        nt.addLayer({ name: 'Unreal landscape', kind: 'import', blend: 'normal', data: h.data });
        nt.activeId = nt.addLayer({ name: 'Sculpt', kind: 'sculpt' }).id;
        nt.composite();
        this.cfg.links[nt.id] = link;
        this.cfg.base[nt.id] = h.baseMetres;
        this.save();
        app.newProject(nt);
      }
      this.pulledRev = this.rev();
      pulled = true;
      return true;
    } catch (e: any) {
      toast(`Could not read the landscape: ${e?.message ?? e}`, 'err');
      return false;
    } finally {
      this.set('');
      // the paint layers come along with the heights
      if (pulled && this.readLayers.length && this.status!.protocol >= 2) await this.readPaintLayers();
    }
  }

  // ------------------------------------------------------------------ paint layers from Unreal
  /** Weights read from the paint layers of the linked landscapes, at the terrain's resolution. */
  private readData: { key: string; W: number; H: number; layers: Map<string, Uint8Array> } | null = null;
  private key(l: Link | null) { return l ? `${l.grid} ${l.x} ${l.y} ${l.w} ${l.h}` : ''; }

  rule(layer: string): ReadRule { return this.cfg.read[layer] ?? DEFAULT_RULE; }
  setRule(layer: string, patch: Partial<ReadRule>) { this.cfg.read[layer] = { ...this.rule(layer), ...patch }; this.save(); }
  /** The paint layers that are read, in the landscape's order. */
  get readLayers(): string[] { return this.layers.map(l => l.name).filter(n => this.rule(n).use); }
  /** True if every layer that should be read has been. */
  get readComplete(): boolean {
    const d = this.readData, k = this.key(this.target);
    return !!k && this.readLayers.every(n => d?.key === k && d.layers.has(n));
  }
  /** True if the terrain is the size of what it goes to, and that is loaded: paint layers can be read. */
  get canRead(): boolean { const l = this.target, t = this.app.t; return !!l && !!t && t.w === l.w && t.h === l.h && this.pieces.length > 0; }

  /** Forgets what was read (the document changed). */
  dropRead() {
    this.readData = null;
    this.app.r.setImported(null);
  }

  // ------------------------------------------------------------------ biome volumes from Unreal
  /** Biome volumes last read from the level. */
  volumes: UeVolume[] = [];
  private volumesSig = '';

  /**
   * Reads the actors tagged "Biome" in Unreal and makes the terrain's biomes follow them: a new
   * volume becomes a new biome layer, a known one moves and resizes its layer. Biomes whose
   * volume is gone stay where they were. `quiet`: no messages, and nothing happens if nothing moved.
   */
  async readVolumes(quiet = false): Promise<boolean> {
    const link = this.link, p = this.pieces[0], app = this.app, t = app.t;
    if (!this.status) return false;
    if (this.status.protocol < 4) { if (!quiet) toast('Biome volumes need a newer Heightmap Painter Link plugin: update it in your Unreal project', 'err'); return false; }
    if (!t || !link || !p) { if (!quiet) toast('Pull the heightmap from Unreal first', 'err'); return false; }
    try {
      const r = await this.json<{ volumes: UeVolume[] }>('GET', `/hp/volumes?${query({ landscape: p.ls.id })}`, undefined, 10);
      // Unreal counts from the landscape's first loaded vertex; the terrain starts where its link does
      const e = extentOf(p.ls), dx = e.x - link.x, dy = e.y - link.y;
      const sig = JSON.stringify([r.volumes, dx, dy]);
      this.volumes = r.volumes;
      if (quiet && sig === this.volumesSig) return true;
      this.volumesSig = sig;
      let added = 0, moved = 0;
      for (const v of r.volumes) {
        // Unreal counts in landscape quads; the terrain may have been resized since the pull
        const kx = ((t.w - 1) / (link.w - 1)) * t.cell, ky = ((t.h - 1) / (link.h - 1)) * t.cell;
        const geo = { kind: v.shape, x: (v.x + dx) * kx, y: (v.y + dy) * ky, rx: Math.max(t.cell, v.hx * kx), ry: Math.max(t.cell, v.hy * ky), rot: Math.round(v.yaw * 10) / 10 } as const;
        const l = app.biomes.find(x => x.biome!.volume === v.id);
        if (l) {
          const s = l.shape!;
          if (s.kind === geo.kind && s.x === geo.x && s.y === geo.y && s.rx === geo.rx && s.ry === geo.ry && s.rot === geo.rot) continue;
          l.shape = { ...s, ...geo };
          l.version++;
          moved++;
        } else {
          const base = newShape('level', (t.w - 1) * t.cell, (t.h - 1) * t.cell);
          const shape = { ...base, ...geo, mode: 'add' as const, amount: 0, falloff: Math.max(MIN_BIOME_BLEND * t.cell, Math.min(geo.rx, geo.ry) * 0.25), rough: 0.2 };
          t.addLayer({ name: v.biome || v.label, kind: 'shape', blend: 'add', shape, biome: newBiome(app.biomes.length, v.id) });
          added++;
        }
      }
      if (added || moved) app.layersChanged();
      if (!quiet) toast(r.volumes.length ? `${r.volumes.length} biome volume${r.volumes.length > 1 ? 's' : ''}: ${added} new, ${moved} moved` : 'No actor tagged "Biome" in the level');
      this.onChange();
      return true;
    } catch (e: any) {
      if (!quiet) toast(`Could not read the biome volumes: ${e?.message ?? e}`, 'err');
      return false;
    }
  }

  /** Puts what was read on the surface, with the current rules. */
  applyRead() {
    const d = this.readData, app = this.app, t = app.t;
    const used = d ? this.readLayers.filter(n => d.layers.has(n)).map(n => ({ data: d.layers.get(n)!, rule: this.rule(n) })) : [];
    // biomes colour the surface the same way, from their own area
    if (t && (!d || (d.W === t.w && d.H === t.h)) && app.biomes.some(l => l.biome!.use && l.visible)) {
      const masks = app.biomeMasks(); // shared between the biomes, so neighbours cross-fade
      for (const l of app.biomes) {
        const b = l.biome!, m = masks.get(l.id);
        if (b.use && m) used.push({ data: m, rule: { use: b.use, lo: 0, hi: 1, from: b.from, to: b.to, opacity: b.opacity * l.opacity, shared: true } });
      }
    }
    const W = d?.W ?? t?.w ?? 0, H = d?.H ?? t?.h ?? 0;
    app.r.setImported(used.length ? { ...composeRead(used, W * H), W, H } : null);
    app.editVersion++;
    app.r.draw();
    this.onChange();
  }

  /** Reads the weights of the layers that have a use; `all` re-reads the ones already read. */
  async readPaintLayers(all = true): Promise<boolean> {
    const link = this.target, ps = this.pieces;
    if (!this.status) return false;
    if (this.status.protocol < 2) { toast('Reading paint layers needs a newer Heightmap Painter Link plugin: update it in your Unreal project', 'err'); return false; }
    if (!link || !this.canRead) { toast('Pull the heightmap from Unreal first', 'err'); return false; }
    const key = this.key(link), W = link.w, H = link.h;
    if (!this.readData || this.readData.key !== key) this.readData = { key, W, H, layers: new Map() };
    const d = this.readData, names = this.readLayers.filter(n => all || !d.layers.has(n));
    for (const n of [...d.layers.keys()]) if (!this.rule(n).use) d.layers.delete(n);
    if (!names.length) { this.applyRead(); return true; }
    this.set('Reading paint layers');
    try {
      for (let k = 0; k < names.length; k++) {
        const out = new Uint8Array(W * H), from = ps.filter(p => p.ls.layers.some(l => l.name === names[k]));
        for (let j = 0; j < from.length; j++) {
          const p = from[j], o = gridOffset(p.ls), r = p.rect, step = Math.max(1, Math.floor(CHUNK / r.w));
          for (let y0 = 0; y0 < r.h; y0 += step) {
            const rows = Math.min(step, r.h - y0);
            this.app.progress(`Reading ${names[k]}`, (k + (j + y0 / r.h) / from.length) / names.length);
            const b = await this.call('GET', `/hp/layer?${query({ landscape: p.ls.id, layer: names[k], x0: r.x - o.x, x1: r.x - o.x + r.w, y0: r.y - o.y + y0, y1: r.y - o.y + y0 + rows })}`, undefined, 120);
            if (b.byteLength !== rows * r.w) throw new Error('Unexpected weight data size');
            paste(out, link, new Uint8Array(b), { x: r.x, y: r.y + y0, w: r.w, h: rows });
          }
        }
        d.layers.set(names[k], out);
      }
      return true;
    } catch (e: any) {
      toast(`Could not read the paint layers: ${e?.message ?? e}`, 'err');
      return false;
    } finally { this.set(''); this.applyRead(); }
  }

  /** True if paint layers or textures are chosen to be sent. */
  get wantsSurface(): boolean { return this.cfg.map.some(r => r.layer) || this.cfg.textures.length > 0; }

  /**
   * Why the terrain cannot go to Unreal at all, or ''. Tiles that are not loaded do not count
   * while the plugin can load them (sending does that first), unless `strict`.
   */
  private targetBlocker(strict = false): string {
    const t = this.app.t, l = this.target, ls = this.landscape;
    if (!t) return 'Open or pull a terrain first';
    if (!l) return this.composition ? 'Pull tiles from Unreal first' : ls ? `The terrain is ${t.w} × ${t.h}; the landscape is ${ls.width} × ${ls.height}. Pull it from Unreal first.` : 'Choose a landscape';
    if (t.w !== l.w || t.h !== l.h) return `The terrain is ${t.w} × ${t.h}; it was pulled as ${l.w} × ${l.h}. Pull it from Unreal again.`;
    const missing = this.missingTiles.length;
    if (missing && this.canLoadTiles && !strict) return '';
    if (missing) return `${missing} tile${missing > 1 ? 's' : ''} of this project ${missing > 1 ? 'are' : 'is'} not loaded in Unreal`;
    if (!this.pieces.length) return 'The landscape of this project is not in the level open in Unreal';
    return '';
  }

  /** Why the heightmap cannot be sent right now, or '' if it can. */
  heightsBlocker(strict = false): string {
    const block = this.targetBlocker(strict);
    if (block) return block;
    const t = this.app.t!, ps = this.pieces;
    if ((this.status?.protocol ?? 0) < 3) return 'Sending the heightmap needs a newer Heightmap Painter Link plugin: update it in your Unreal project';
    if (!this.link || this.cfg.base[t.id] === undefined) return 'Pull the heightmap from Unreal first, so the heights line up';
    const flat = ps.find(p => !p.ls.canPushHeights);
    if (flat) return `${ps.length > 1 ? flat.ls.label : 'This landscape'} has no edit layers. Turn on "Enable Edit Layers" in its Details panel in Unreal.`;
    return '';
  }

  /** Why paint layers and textures cannot be sent right now, or '' if they can. */
  surfaceBlocker(strict = false): string {
    const block = this.targetBlocker(strict);
    if (block) return block;
    const sd = this.app.surf;
    if (!sd.data) return 'Run the surface analysis first';
    if (sd.stale) return 'The surface analysis is out of date: re-run it first';
    const both = this.cfg.map.find(r => r.layer && this.rule(r.layer).use);
    if (both) return `${both.layer} is both read from Unreal and sent back: choose one, or each send would feed the next`;
    return this.pieces.length ? mapProblem(this.cfg.map, this.layers, this.app.surfType, this.app.biomeNames) : '';
  }

  /** Why nothing can be sent right now, or '' if at least the heightmap or the surface can. */
  sendBlocker(strict = false): string {
    const wantH = this.cfg.sendHeights, wantS = this.wantsSurface;
    if (!wantH && !wantS) return 'Tick the heightmap, map a paint layer or tick a texture';
    const hb = wantH ? this.heightsBlocker(strict) : '', sb = wantS ? this.surfaceBlocker(strict) : '';
    return (wantH && !hb) || (wantS && !sb) ? '' : hb || sb;
  }

  // ------------------------------------------------------------------ seams
  private seamCache: { sig: string; dist: Uint8Array | null } | null = null;

  /** True if the terrain borders tiles or landscapes it does not cover, so its edges have to fit them. */
  get hasNeighbours(): boolean {
    const l = this.target, s = this.status;
    return !!l && !!s && (neighbours(l, s.landscapes, s.world?.tiles ?? []).length > 0 || !!coverage(l, this.pieces));
  }

  /** How far each vertex is from one the app must not move, or null if every vertex is free. */
  private seamDist(link: Link): Uint8Array | null {
    const s = this.status!, ps = this.pieces, near = neighbours(link, s.landscapes, s.world?.tiles ?? []).map(r => ({ ...r, x: r.x - link.x, y: r.y - link.y }));
    const sig = JSON.stringify([this.key(link), near, ps.map(p => p.covered)]);
    if (this.seamCache?.sig !== sig) this.seamCache = { sig, dist: seamDistance(link.w, link.h, near, coverage(link, ps), SEAM_MARGIN) };
    return this.seamCache.dist;
  }

  private async upload(bytes: Uint8Array): Promise<string> {
    const id = Math.random().toString(36).slice(2, 10);
    for (let off = 0; off < bytes.length || off === 0; off += CHUNK) {
      await this.call('POST', `/hp/blob?${query({ id, offset: off, total: bytes.length })}`, bytes.subarray(off, Math.min(bytes.length, off + CHUNK)), 60);
      if (bytes.length === 0) break;
    }
    return id;
  }

  /** One surface render: all of RGBA (`channels` null), or the given channels as separate maps. */
  private async render(sel: number, channels: null): Promise<Uint8Array>;
  private async render(sel: number, channels: number[]): Promise<Uint8Array[]>;
  private async render(sel: number, channels: number[] | null): Promise<Uint8Array | Uint8Array[]> {
    const t = this.app.t!, W = t.w, H = t.h;
    const rgba = channels ? null : new Uint8Array(W * H * 4), maps = (channels ?? []).map(() => new Uint8Array(W * H));
    await this.app.r.renderSurface(sel, async (px, y0, rows) => {
      const p = px as Uint8Array;
      if (rgba) rgba.set(p.subarray(0, rows * W * 4), y0 * W * 4);
      else channels!.forEach((c, k) => { const m = maps[k]; for (let i = 0; i < rows * W; i++) m[y0 * W + i] = p[i * 4 + c]; });
    });
    return rgba ?? maps;
  }

  /**
   * Sends what is chosen and possible: the heightmap, the mapped paint-layer weights and the
   * ticked textures. Each landscape under the terrain gets its own rectangle of it; a vertex two
   * landscapes share gets the same value in both. `quiet` (live mode): no messages, no tiles
   * loaded, and only what changed since it was last sent.
   */
  async push(quiet = false): Promise<boolean> {
    await this.app.settled(); // never send a terrain that is still waiting for an erosion node
    if (!quiet && this.status) await this.ensureTiles();
    const block = this.sendBlocker(true);
    if (block) { if (!quiet) toast(block, 'err'); return false; }
    const link = this.target!, ps = this.pieces, app = this.app, t = app.t!, many = ps.length > 1;
    const version = app.editVersion, heights = app.heightVersion;
    const doHeights = this.cfg.sendHeights && !this.heightsBlocker(true) && !(quiet && heights === this.sentHeights);
    const doSurface = this.wantsSurface && !this.surfaceBlocker(true) && !(quiet && version === this.sentVersion);
    if (!doHeights && !doSurface) return true;
    this.set('Sending to Unreal');
    const where = (p: Piece) => { const o = gridOffset(p.ls); return { x: p.rect.x - o.x, y: p.rect.y - o.y, width: p.rect.w, height: p.rect.h }; };
    try {
      const sent: string[] = [];
      if (doHeights) {
        app.progress('Sending the heightmap', 0.02);
        // towards tiles that are not part of the terrain the heights ease back to what was pulled
        const dist = this.cfg.seams ? this.seamDist(link) : null, base = this.linkedBase;
        const data = dist && base && base.data.length === t.comp.length ? fitSeams(t.comp, base.data, dist, SEAM_MARGIN) : t.comp;
        const u16 = heightsToUnreal(data, t.heightRange, this.cfg.base[t.id], ps[0].ls.scale.z);
        for (let k = 0; k < ps.length; k++) {
          const p = ps[k], lift = Math.round(((p.ls.locationZ - link.z) * 128) / p.ls.scale.z);
          app.progress(many ? `Sending the heightmap to ${p.ls.label}` : 'Sending the heightmap', 0.02 + (k / ps.length) * 0.2);
          const part = cut(u16, link, p.rect, -lift);
          const blob = await this.upload(new Uint8Array(part.buffer)); // little-endian, like every platform the app runs on
          await this.json('POST', `/hp/heights/set?${query({ landscape: p.ls.id })}`, { ...where(p), blob }, 300);
        }
        this.sentHeights = heights;
        sent.push(`heightmap (edit layer "${APP_EDIT_LAYER}")`);
      }
      if (!doSurface) {
        if (!quiet) toast(`Sent to ${link.label}: ${sent.join(', ')}${this.wantsSurface ? `. Paint layers not sent: ${this.surfaceBlocker(true)}` : ''}`);
        return true;
      }
      let maps: Uint8Array[] | null = null;
      // the three weights are always rounded together, so they add up to exactly 255
      const weights = async () => (maps ??= normaliseWeights([(await this.render(3, [0]))[0], (await this.render(4, [0]))[0], (await this.render(5, [0]))[0]]));
      const rows = this.cfg.map.filter(r => r.layer);
      if (rows.length) {
        app.progress('Rendering layers', 0.25);
        const all = sources(app.surfType, app.biomeNames), want = rows.map(r => all.find(s => s.id === r.src)!);
        // one render per kind of source, however many rows use it
        const data = new Map<string, Uint8Array>();
        if (want.some(s => s.group === 'Weights')) (await weights()).forEach((m, k) => data.set(`w${k}`, m));
        const masks = [...new Set(want.filter(s => s.group === 'Masks').map(s => s.ch))];
        if (masks.length) (await this.render(6, masks)).forEach((m, k) => data.set(`m${masks[k]}`, m));
        // colour channels: one render per view, converted from the display's sRGB to linear weights
        for (const sel of new Set(want.filter(s => isColourGroup(s.group)).map(s => s.sel))) {
          const chans = [...new Set(want.filter(s => s.sel === sel && isColourGroup(s.group)).map(s => s.ch))];
          const maps = await this.render(sel, chans);
          for (const s of want) if (s.sel === sel && isColourGroup(s.group)) data.set(s.id, srgbToLinear8(maps[chans.indexOf(s.ch)]));
        }
        if (want.some(s => s.index !== undefined || s.group === 'Index map')) {
          const [idx] = await this.render(9, [0]);
          if (want.some(s => s.id === 'ix')) data.set('ix', idx);
          for (const s of want) if (s.index !== undefined && !data.has(s.id)) data.set(s.id, indexMask(idx, s.index));
        }
        if (want.some(s => s.group === 'Biomes')) {
          const masks = app.biomeMasks();
          for (const s of want) if (s.group === 'Biomes' && !data.has(s.id)) data.set(s.id, masks.get(s.id.slice(2)) ?? new Uint8Array(t.w * t.h)); // a hidden biome sends nothing
        }
        for (let j = 0; j < ps.length; j++) {
          const p = ps[j], whole = p.rect.w === link.w && p.rect.h === link.h, layers: { name: string; blob: string }[] = [];
          for (let k = 0; k < rows.length; k++) {
            app.progress(`Sending ${want[k].label} to ${rows[k].layer}${many ? ` on ${p.ls.label}` : ''}`, 0.3 + ((j + k / rows.length) / ps.length) * 0.45);
            const map = data.get(want[k].id)!;
            layers.push({ name: rows[k].layer, blob: await this.upload(whole ? map : cut(map, link, p.rect)) });
          }
          app.progress('Unreal is updating the paint layers', 0.3 + ((j + 1) / ps.length) * 0.45);
          await this.json('POST', `/hp/weights?${query({ landscape: p.ls.id })}`, { ...where(p), clearOthers: this.cfg.clearOthers, layers }, 300);
        }
        sent.push(`${rows.length} paint layer${rows.length > 1 ? 's' : ''}${many ? ` on ${ps.length} landscapes` : ''}`);
      }
      for (const tx of TEXTURES.filter(x => this.cfg.textures.includes(x.id))) {
        app.progress(`Sending ${tx.label}`, 0.8);
        let rgba: Uint8Array;
        if (tx.id === 'weightsRGB') {
          const w = await weights();
          rgba = new Uint8Array(t.w * t.h * 4);
          for (let i = 0; i < t.w * t.h; i++) { rgba[i * 4] = w[0][i]; rgba[i * 4 + 1] = w[1][i]; rgba[i * 4 + 2] = w[2][i]; rgba[i * 4 + 3] = 255; }
        } else rgba = await this.render(tx.sel, null);
        const blob = await this.upload(rgba);
        await this.json('POST', '/hp/texture', { path: texturePath(link.label, tx.label), width: t.w, height: t.h, blob, srgb: tx.srgb, exact: !!tx.exact }, 300);
        sent.push(tx.label);
      }
      this.sentVersion = version;
      if (!quiet) toast(`Sent to ${link.label}: ${sent.join(', ')}`);
      return true;
    } catch (e: any) {
      toast(`Could not send to Unreal: ${e?.message ?? e}`, 'err');
      return false;
    } finally { this.set(''); }
  }

  // ------------------------------------------------------------------ live mode
  setLive(on: boolean) {
    this.live = on;
    clearInterval(this.timer);
    if (on) {
      this.seenRev = this.rev();
      this.timer = window.setInterval(() => void this.tick(), 1000);
      void this.tick();
    }
    this.onChange();
  }

  private ticking = false;
  private async tick() {
    if (this.ticking || this.busy || this.app.busy || this.app.surf.running || this.app.computing) return;
    this.ticking = true;
    try {
      if (!(await this.connect(true))) { this.setLive(false); toast('Live link stopped: Unreal is not answering', 'err'); return; }
      if (!this.pieces.length || this.missingTiles.length) return; // its tiles are not loaded: wait for them
      // Unreal changed: wait until it settles (same revisions twice), then pull and re-analyse
      const rev = this.rev();
      if (this.link && rev !== this.pulledRev) {
        if (rev !== this.seenRev) { this.seenRev = rev; return; }
        if ((await this.pull(true)) && this.pullChanged) { await this.app.analyzeSurface(); await this.push(true); }
        return;
      }
      // biome volumes moved in Unreal: follow them
      if (this.link && this.status!.protocol >= 4 && this.app.biomes.some(l => l.biome!.volume)) await this.readVolumes(true);
      // the heights or the surface changed here: send what changed
      if ((this.app.editVersion !== this.sentVersion || this.app.heightVersion !== this.sentHeights) && !this.sendBlocker(true)) await this.push(true);
    } finally { this.ticking = false; }
  }
}
