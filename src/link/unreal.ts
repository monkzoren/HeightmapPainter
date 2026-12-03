// Live link controller: talks to the Unreal plugin, pulls landscape heights into the app and
// sends paint-layer weights and textures back. In Live mode it re-pulls when the landscape is
// edited in Unreal and re-sends when the surface changes here.

import type { App } from '../app';
import { load, store } from '../app';
import { Terrain } from '../core/terrain';
import { isTauri } from '../platform';
import { toast } from '../ui/dom';
import {
  CHUNK, DEFAULT_PORT, heightsFromUnreal, normaliseWeights, query, rowsPerRequest, texturePath,
  defaultMap, fitMap, indexMask, mapProblem, sources, composeRead, DEFAULT_RULE,
  type MapRow, type ReadRule, type UeLandscape, type UeStatus,
} from './protocol';

export type TextureKind = 'albedo' | 'satellite' | 'weightsRGB';
export const TEXTURES: { id: TextureKind; label: string; sel: number; srgb: boolean; tip: string }[] = [
  { id: 'weightsRGB', label: 'Weights RGB', sel: 2, srgb: false, tip: 'R/G/B = the three weights in one linear texture, for a material that blends with a splat map' },
  { id: 'albedo', label: 'Albedo', sel: 1, srgb: true, tip: 'Baked colour (sRGB), for a virtual texture or a far-distance material' },
  { id: 'satellite', label: 'Satellite', sel: 20, srgb: true, tip: 'Lit with the app\'s sun and shadows (sRGB), for a map or minimap' },
];

interface Saved {
  port: number; landscape: string; clearOthers: boolean; textures: TextureKind[]; links: Record<string, string>;
  /** What goes to which paint layer, and the landscape the layer names were last guessed for. */
  map: MapRow[]; guessedFor: string;
  /** How paint layers read from Unreal are used, by layer name. */
  read: Record<string, ReadRule>;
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

export class UnrealLink {
  cfg: Saved = load<Saved>('unreal', { port: DEFAULT_PORT, landscape: '', map: defaultMap(), guessedFor: '', read: {}, clearOthers: true, textures: ['weightsRGB'], links: {} });
  status: UeStatus | null = null;
  error = '';
  busy = '';
  live = false;
  /** Revision of the landscape as last pulled, and the app edit version last sent. */
  private pulledRev = -1;
  private sentVersion = -1;
  private seenRev = -1;
  private timer = 0;
  private send: Transport | null = null;
  onChange: () => void = () => {};

  constructor(private app: App) {
    const c = this.cfg;
    if (!Array.isArray(c.map)) {
      // settings saved before the mapping had sources: one paint layer per weight
      c.map = defaultMap().map((r, k) => ({ ...r, layer: c.mapping?.[k] ?? '' }));
      c.guessedFor = c.mapping?.some(Boolean) ? c.landscape : '';
    }
    delete c.mapping;
    c.guessedFor ??= '';
    c.read ??= {};
  }

  save() { store('unreal', this.cfg); }
  get landscape(): UeLandscape | null { return this.status?.landscapes.find(l => l.id === this.cfg.landscape) ?? null; }
  /** Landscape the current terrain was pulled from, if any. */
  get linkedId(): string | null { return this.app.t ? this.cfg.links[this.app.t.id] ?? null : null; }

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
      const s = await this.json<UeStatus>('GET', '/hp/status', undefined, 5);
      if (s.plugin !== 'HeightmapPainterLink') throw new Error('Something else is answering on that port');
      this.status = s;
      this.error = '';
      if (!this.landscape) this.cfg.landscape = this.linkedId && s.landscapes.some(l => l.id === this.linkedId) ? this.linkedId : s.landscapes[0]?.id ?? '';
      const ls = this.landscape;
      if (ls) {
        // guess layer names once per landscape, so a row set to "Don't send" stays that way
        this.cfg.map = fitMap(this.cfg.map, ls.layers, this.cfg.guessedFor !== ls.id);
        this.cfg.guessedFor = ls.id;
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

  /** Reads the landscape's heights into the app: a new project, or the linked one updated in place. */
  async pull(): Promise<boolean> {
    const ls = this.landscape, app = this.app;
    if (!ls) return false;
    this.set('Reading landscape');
    let pulled = false;
    try {
      const W = ls.width, H = ls.height, raw = new Uint16Array(W * H), step = rowsPerRequest(W);
      for (let y0 = 0; y0 < H; y0 += step) {
        const y1 = Math.min(H, y0 + step);
        app.progress(`Reading ${ls.label}`, y0 / H);
        const b = await this.call('GET', `/hp/heights?${query({ landscape: ls.id, y0, y1 })}`, undefined, 60);
        if (b.byteLength !== (y1 - y0) * W * 2) throw new Error('Unexpected height data size');
        raw.set(new Uint16Array(b), y0 * W);
      }
      const h = heightsFromUnreal(raw, ls);
      const t = app.t;
      const base = t && this.linkedId === ls.id && t.w === W && t.h === H ? t.layers.find(l => l.kind === 'import' && l.name === 'Unreal landscape') : undefined;
      if (t && base) {
        const before = base.data.slice();
        base.data.set(h.data);
        base.version++;
        t.heightRange = h.heightRange;
        t.worldSize = h.worldSize;
        app.r.setTerrain(t);
        app.pushLayerEdit('Update from Unreal', base, before);
        app.layersChanged();
      } else {
        const nt = new Terrain(W, H);
        nt.title = ls.label;
        nt.worldSize = h.worldSize;
        nt.heightRange = h.heightRange;
        nt.addLayer({ name: 'Unreal landscape', kind: 'import', blend: 'normal', data: h.data });
        nt.activeId = nt.addLayer({ name: 'Sculpt', kind: 'sculpt' }).id;
        nt.composite();
        this.cfg.links[nt.id] = ls.id;
        this.save();
        app.newProject(nt);
      }
      this.pulledRev = ls.revision;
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
  /** Weights read from the landscape's paint layers, at the landscape's resolution. */
  private readData: { id: string; W: number; H: number; layers: Map<string, Uint8Array> } | null = null;

  rule(layer: string): ReadRule { return this.cfg.read[layer] ?? DEFAULT_RULE; }
  setRule(layer: string, patch: Partial<ReadRule>) { this.cfg.read[layer] = { ...this.rule(layer), ...patch }; this.save(); }
  /** Layers of the chosen landscape that are read, in the landscape's order. */
  get readLayers(): string[] { return (this.landscape?.layers ?? []).map(l => l.name).filter(n => this.rule(n).use); }
  /** True if every layer that should be read has been. */
  get readComplete(): boolean {
    const ls = this.landscape, d = this.readData;
    return !!ls && this.readLayers.every(n => d?.id === ls.id && d.layers.has(n));
  }

  /** Forgets what was read (the document changed). */
  dropRead() {
    if (!this.readData) return;
    this.readData = null;
    this.app.r.setImported(null);
  }

  /** Puts what was read on the surface, with the current rules. */
  applyRead() {
    const d = this.readData, app = this.app;
    const used = d ? this.readLayers.filter(n => d.layers.has(n)).map(n => ({ data: d.layers.get(n)!, rule: this.rule(n) })) : [];
    app.r.setImported(d && used.length ? { ...composeRead(used, d.W * d.H), W: d.W, H: d.H } : null);
    app.editVersion++;
    app.r.draw();
    this.onChange();
  }

  /** Reads the weights of the layers that have a use; `all` re-reads the ones already read. */
  async readPaintLayers(all = true): Promise<boolean> {
    const ls = this.landscape, t = this.app.t;
    if (!ls || !this.status) return false;
    if (this.status.protocol < 2) { toast('Reading paint layers needs a newer Heightmap Painter Link plugin: update it in your Unreal project', 'err'); return false; }
    if (!t || t.w !== ls.width || t.h !== ls.height) { toast('Pull the heightmap from this landscape first', 'err'); return false; }
    if (!this.readData || this.readData.id !== ls.id || this.readData.W !== ls.width || this.readData.H !== ls.height) this.readData = { id: ls.id, W: ls.width, H: ls.height, layers: new Map() };
    const d = this.readData, names = this.readLayers.filter(n => all || !d.layers.has(n));
    for (const n of [...d.layers.keys()]) if (!this.rule(n).use) d.layers.delete(n);
    if (!names.length) { this.applyRead(); return true; }
    this.set('Reading paint layers');
    try {
      const W = ls.width, H = ls.height, step = Math.max(1, Math.floor(CHUNK / W));
      for (let k = 0; k < names.length; k++) {
        const out = new Uint8Array(W * H);
        for (let y0 = 0; y0 < H; y0 += step) {
          const y1 = Math.min(H, y0 + step);
          this.app.progress(`Reading ${names[k]}`, (k + y0 / H) / names.length);
          const b = await this.call('GET', `/hp/layer?${query({ landscape: ls.id, layer: names[k], y0, y1 })}`, undefined, 60);
          if (b.byteLength !== (y1 - y0) * W) throw new Error('Unexpected weight data size');
          out.set(new Uint8Array(b), y0 * W);
        }
        d.layers.set(names[k], out);
      }
      return true;
    } catch (e: any) {
      toast(`Could not read the paint layers: ${e?.message ?? e}`, 'err');
      return false;
    } finally { this.set(''); this.applyRead(); }
  }

  /** Why sending is not possible right now, or '' if it is. */
  sendBlocker(): string {
    const ls = this.landscape, t = this.app.t, sd = this.app.surf;
    if (!ls) return 'Choose a landscape';
    if (!t) return 'Open or pull a terrain first';
    if (t.w !== ls.width || t.h !== ls.height) return `The terrain is ${t.w} × ${t.h}; the landscape is ${ls.width} × ${ls.height}. Pull it from Unreal first.`;
    if (!sd.data) return 'Run the surface analysis first';
    if (sd.stale) return 'The surface analysis is out of date: re-run it first';
    if (!this.cfg.map.some(r => r.layer) && !this.cfg.textures.length) return 'Map at least one paint layer or tick a texture';
    const both = this.cfg.map.find(r => r.layer && this.rule(r.layer).use);
    if (both) return `${both.layer} is both read from Unreal and sent back: choose one, or each send would feed the next`;
    return mapProblem(this.cfg.map, ls.layers, this.app.S.model);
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

  /** Sends the mapped paint-layer weights and the ticked textures. */
  async push(quiet = false): Promise<boolean> {
    const block = this.sendBlocker();
    if (block) { if (!quiet) toast(block, 'err'); return false; }
    const ls = this.landscape!, app = this.app, t = app.t!;
    const version = app.editVersion;
    this.set('Sending to Unreal');
    try {
      const sent: string[] = [];
      let maps: Uint8Array[] | null = null;
      // the three weights are always rounded together, so they add up to exactly 255
      const weights = async () => (maps ??= normaliseWeights([(await this.render(3, [0]))[0], (await this.render(4, [0]))[0], (await this.render(5, [0]))[0]]));
      const rows = this.cfg.map.filter(r => r.layer);
      if (rows.length) {
        app.progress('Rendering layers', 0.1);
        const all = sources(app.S.model), want = rows.map(r => all.find(s => s.id === r.src)!);
        // one render per kind of source, however many rows use it
        const data = new Map<string, Uint8Array>();
        if (want.some(s => s.group === 'Weights')) (await weights()).forEach((m, k) => data.set(`w${k}`, m));
        const masks = [...new Set(want.filter(s => s.group === 'Masks').map(s => s.ch))];
        if (masks.length) (await this.render(6, masks)).forEach((m, k) => data.set(`m${masks[k]}`, m));
        if (want.some(s => s.index !== undefined)) {
          const [idx] = await this.render(9, [0]);
          for (const s of want) if (s.index !== undefined && !data.has(s.id)) data.set(s.id, indexMask(idx, s.index));
        }
        const layers: { name: string; blob: string }[] = [];
        for (let k = 0; k < rows.length; k++) {
          app.progress(`Sending ${want[k].label} to ${rows[k].layer}`, 0.25 + (k / rows.length) * 0.45);
          layers.push({ name: rows[k].layer, blob: await this.upload(data.get(want[k].id)!) });
        }
        app.progress('Unreal is updating the paint layers', 0.7);
        await this.json('POST', `/hp/weights?${query({ landscape: ls.id })}`, { width: t.w, height: t.h, clearOthers: this.cfg.clearOthers, layers }, 300);
        sent.push(`${layers.length} paint layer${layers.length > 1 ? 's' : ''}`);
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
        await this.json('POST', '/hp/texture', { path: texturePath(ls.label, tx.label), width: t.w, height: t.h, blob, srgb: tx.srgb }, 300);
        sent.push(tx.label);
      }
      this.sentVersion = version;
      if (!quiet) toast(`Sent to ${ls.label}: ${sent.join(', ')}`);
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
      this.seenRev = this.landscape?.revision ?? -1;
      this.timer = window.setInterval(() => void this.tick(), 1000);
      void this.tick();
    }
    this.onChange();
  }

  private ticking = false;
  private async tick() {
    if (this.ticking || this.busy || this.app.busy || this.app.surf.running) return;
    this.ticking = true;
    try {
      if (!(await this.connect(true))) { this.setLive(false); toast('Live link stopped: Unreal is not answering', 'err'); return; }
      const ls = this.landscape;
      if (!ls) return;
      // Unreal changed: wait until it settles (same revision twice), then pull and re-analyse
      if (ls.revision !== this.pulledRev) {
        if (ls.revision !== this.seenRev) { this.seenRev = ls.revision; return; }
        if (await this.pull()) { await this.app.analyzeSurface(); await this.push(true); }
        return;
      }
      // the surface changed here: send it
      if (this.app.editVersion !== this.sentVersion && !this.sendBlocker()) await this.push(true);
    } finally { this.ticking = false; }
  }
}
