// The large-world workspace: a full-window view over the app for worlds that are baked in tiles
// (see host.ts and render.ts). It has its own camera, brushes, layer stack, saving and export;
// the classic terrain editor stays as it is underneath.

import type { App } from '../app';
import { MOD, store } from '../app';
import { $, $$, h, esc, toast, popup } from '../ui/dom';
import { icon } from '../ui/icons';
import { modal } from '../ui/dialogs';
import { canvasBlob } from '../project';
import { decodePNG, decodeTIFF, decodeBrowser, decodeRaw16, guessRawSize, encodePNG16, encodeRaw16, type HeightImage } from '../io/formats';
import type { ProjectMeta } from '../platform';
import { T, cellOf, type Win } from './grid';
import { WorldRenderer, type Camera } from './render';
import { WorldClient } from './client';
import { GEN_PRESETS } from './generator';
import { DEFAULT_ERO, WORLD_FORMAT, newWorld, wid, worldLevels, worldTiles, type WorldDoc, type WLayer } from './doc';
import type { BrushTool, FromHost, ExportJob } from './host';

type Tool = 'navigate' | BrushTool;
const TOOLS: { id: Tool; label: string; ic: string; key: string; tip: string }[] = [
  { id: 'navigate', label: 'Move', ic: 'hand', key: 'h', tip: 'Drag to move over the world' },
  { id: 'raise', label: 'Raise', ic: 'raise', key: 'b', tip: 'Raise the ground (Alt lowers)' },
  { id: 'lower', label: 'Lower', ic: 'minus', key: 'l', tip: 'Lower the ground' },
  { id: 'smooth', label: 'Smooth', ic: 'smooth', key: 's', tip: 'Smooth the ground' },
  { id: 'flatten', label: 'Flatten', ic: 'flatten', key: 'f', tip: 'Level the ground to the height where the stroke starts' },
];

type Entry = { k: 'doc'; before: string; after: string; tag: string; at: number } | { k: 'stroke' };

const fmtM = (m: number) => m >= 10000 ? `${(m / 1000).toFixed(m >= 100000 ? 0 : 1)} km` : m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
const fmtN = (n: number) => n.toLocaleString('en-US').replace(/,/g, ' ');

export class WorldView {
  el: HTMLElement;
  r!: WorldRenderer;
  client: WorldClient;
  tool: Tool = 'navigate';
  brush = { size: 150, strength: 0.5, hardness: 0.3 };
  private past: Entry[] = [];
  private future: Entry[] = [];
  private saveTimer = 0;
  private dirty = false;
  private saving: Promise<void> | null = null;
  private stroke: { last: [number, number]; target: number; timer: number; tool: BrushTool; any: boolean } | null = null;
  private cursor: { x: number; y: number; h: number } | null = null;
  private keys = new Set<string>();
  private moveRaf = 0;
  private exportState: { name: string; format: 'png' | 'r16'; written: number; bar: HTMLElement | null; writing: Promise<void>; done: (ok: boolean) => void } | null = null;
  private status: string | null = null;
  private onKey = (e: KeyboardEvent) => this.key(e);
  private onKeyUp = (e: KeyboardEvent) => { this.keys.delete(e.key.toLowerCase()); };

  constructor(public app: App, public doc: WorldDoc, view?: Camera) {
    this.el = h(`<div class="world">${this.shell()}</div>`);
    document.body.appendChild(this.el);
    this.client = new WorldClient(app.p, doc.id);
    this.client.onMessage = m => this.fromHost(m);
    this.client.onGpu = () => this.refreshProps();
    try {
      this.r = new WorldRenderer($('.world-stage', this.el));
    } catch (e: any) {
      $('.world-stage', this.el).innerHTML = `<div class="empty-state" style="display:grid"><div class="empty-card"><h1>Can't start the 3D renderer</h1><p>${esc(String(e.message || e))}</p></div></div>`;
      return;
    }
    const m = { w: doc.w * doc.cell, h: doc.h * doc.cell };
    this.r.setWorld(doc);
    this.r.cam = view ?? { x: m.w / 2, y: m.h / 2, dist: Math.min(Math.max(m.w, m.h) * 0.9, 60000), yaw: 0.6, pitch: 0.55 };
    this.r.onWant = tiles => this.client.send({ t: 'want', tiles });
    this.r.onDraw = () => this.hud();
    this.bind();
    this.refresh();
  }

  /** Reads the list of sculpted tiles, then starts the engine. */
  async start() {
    let index: Record<string, string[]> = {};
    try {
      const buf = await this.app.p.readProjectFile(this.doc.id, 'w-index.json');
      if (buf) index = JSON.parse(new TextDecoder().decode(buf));
    } catch { /* a new world */ }
    this.client.send({ t: 'open', doc: this.doc, index });
    this.r?.requestDraw();
  }

  get top() { return worldLevels(this.doc) + 1; }
  get active(): WLayer | undefined { return this.doc.layers.find(l => l.id === this.doc.activeId); }

  // ------------------------------------------------------------------ shell
  private shell(): string {
    const tb = (id: string, ic: string, label: string, tip: string, cls = '') => `<button class="tb ${cls}" id="${id}" title="${tip}">${icon(ic, 20)}<span>${label}</span></button>`;
    return `
    <header class="topbar">
      <button class="tb" id="w-back" title="Back to the terrain editor">${icon('chevronLeft', 20)}<span>Back</span></button>
      <div class="brand"><span class="logo">${icon('map', 18)}</span><b>World</b></div>
      <div class="group compact">
        <button class="tb icon-only" id="w-undo" title="Undo (${MOD}+Z)">${icon('undo', 18)}</button>
        <button class="tb icon-only" id="w-redo" title="Redo (${MOD}+Shift+Z)">${icon('redo', 18)}</button>
      </div>
      <div class="group" id="w-tools">${TOOLS.map(t => tb(`w-tool-${t.id}`, t.ic, t.label, `${t.tip} (${t.key.toUpperCase()})`)).join('')}</div>
      <div class="group w-brush" id="w-brush">
        <label class="slider" title="Brush size in metres ([ and ])"><span>Size</span><input type="range" id="w-size" min="0" max="1" step="0.001"><output id="w-size-out"></output></label>
        <label class="slider" title="Brush strength"><span>Strength</span><input type="range" id="w-strength" min="0.05" max="1" step="0.01"><output id="w-strength-out"></output></label>
      </div>
      <div class="title-wrap"><input id="w-title" spellcheck="false" aria-label="World name"></div>
      <div class="group"><span class="w-sync" id="w-sync"></span></div>
      <button class="primary" id="w-export" title="Export tiles for Unreal World Composition, or one image of the whole world">${icon('export', 16)}<span>Export</span></button>
    </header>
    <div class="world-body">
      <main class="world-stage">
        <div class="world-status" id="w-status"><i></i><span></span></div>
        <div class="statusline"><span class="hint" id="w-hint"></span><span class="readout" id="w-readout"></span></div>
      </main>
      <aside class="world-side">
        <section class="card">
          <header><h3>Layers</h3>
            <div class="hdr-actions">
              <button class="mini" data-lact="add" title="Add a layer">${icon('plus', 15)}</button>
              <button class="mini" data-lact="up" title="Move up">${icon('chevronDown', 15)}</button>
              <button class="mini" data-lact="down" title="Move down">${icon('chevronDown', 15)}</button>
              <button class="mini danger" data-lact="del" title="Delete layer">${icon('trash', 15)}</button>
            </div>
          </header>
          <ul class="layer-list" id="w-layers"></ul>
        </section>
        <section class="card" id="w-props"></section>
        <section class="card" id="w-world"></section>
      </aside>
    </div>
    <div class="menu" id="w-add-menu"></div>`;
  }

  // ------------------------------------------------------------------ engine messages
  private fromHost(m: FromHost) {
    switch (m.t) {
      case 'tile': this.r.setTile(m); break;
      case 'invalid': this.r.invalidate(m.box, m.epoch, m.reach); break;
      case 'status': this.status = m.text; this.hud(); break;
      case 'strokes': this.chrome(); break;
      case 'error': if (m.message !== 'cancelled') toast(m.message, 'err'); break;
      // files are written one after another, and the export is over when the last one is
      case 'exportTile': { const st = this.exportState; if (st) st.writing = st.writing.then(() => this.writeExportTile(m)); break; }
      case 'exportDone': { const st = this.exportState; if (st) void st.writing.then(() => st.done(!m.cancelled)); break; }
      case 'saved': break;
    }
  }

  // ------------------------------------------------------------------ document changes
  /** Changes the document as one undo step. Steps with the same `tag` made in quick succession are one step. */
  edit(tag: string, fn: (d: WorldDoc) => void) {
    const before = JSON.stringify(this.doc);
    fn(this.doc);
    const after = JSON.stringify(this.doc);
    if (after === before) return;
    const last = this.past[this.past.length - 1], now = Date.now();
    if (last && last.k === 'doc' && tag && last.tag === tag && now - last.at < 1500) { last.after = after; last.at = now; }
    else this.past.push({ k: 'doc', before, after, tag, at: now });
    this.future = [];
    this.client.send({ t: 'doc', doc: this.doc });
    this.touch();
  }

  private touch() {
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.save(), 1500);
    this.setSync('Edited');
    this.chrome();
  }

  undo() { this.step(this.past, this.future, true); }
  redo() { this.step(this.future, this.past, false); }
  private step(from: Entry[], to: Entry[], undo: boolean) {
    const e = from.pop();
    if (!e) return;
    if (e.k === 'stroke') this.client.send({ t: undo ? 'undo' : 'redo' });
    else { this.doc = JSON.parse(undo ? e.before : e.after); this.client.send({ t: 'doc', doc: this.doc }); }
    to.push(e);
    this.refresh();
    this.touch();
  }

  // ------------------------------------------------------------------ saving
  meta(): ProjectMeta {
    const d = this.doc;
    return { id: d.id, title: d.title, created: d.created, updated: Date.now(), width: d.w, height: d.h, layers: d.layers.length };
  }

  async save(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (this.saving) await this.saving;
    if (!this.dirty || this.stroke) return;
    this.dirty = false;
    this.setSync('Saving…');
    this.saving = (async () => {
      try {
        await this.client.flush();
        const meta = this.meta(), app = this.app;
        await app.p.saveProject(this.doc.id, JSON.stringify({ ...this.doc, view: this.r.cam }), meta);
        const thumb = await canvasBlob(this.r.snapshot());
        await app.p.writeProjectFile(this.doc.id, 'thumb.jpg', new Uint8Array(await thumb.arrayBuffer()));
        const i = app.projects.findIndex(x => x.id === meta.id);
        if (i >= 0) app.projects[i] = meta; else app.projects.unshift(meta);
        app.projects.sort((a, b) => b.updated - a.updated);
        app.library.thumbChanged(meta.id);
        app.library.refresh();
        this.setSync('Saved');
      } catch (e: any) {
        this.dirty = true;
        this.setSync('Not saved');
        toast(`Could not save: ${e?.message ?? e}`, 'err');
      }
    })();
    await this.saving;
    this.saving = null;
  }

  /** Saves even if nothing changed: a new world's first save. */
  saveNow() { this.dirty = true; void this.save(); }

  private setSync(s: string) { const el = $('#w-sync', this.el); if (el) el.textContent = s; }

  async close() {
    this.dirty = true;
    await this.save();
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    cancelAnimationFrame(this.moveRaf);
    this.client.close();
    this.el.remove();
    this.app.world = null;
    store('lastProject', this.app.t?.id ?? null);
  }

  // ------------------------------------------------------------------ interface
  private sizeToSlider(m: number) { const lo = Math.log(this.doc.cell * 4), hi = Math.log(Math.max(this.doc.w, this.doc.h) * this.doc.cell / 4); return (Math.log(m) - lo) / (hi - lo); }
  private sliderToSize(v: number) { const lo = Math.log(this.doc.cell * 4), hi = Math.log(Math.max(this.doc.w, this.doc.h) * this.doc.cell / 4); return Math.exp(lo + (hi - lo) * v); }
  /** The level a brush of this size writes at: coarse for large brushes, so their cost stays the same. */
  brushLevel(r = this.brush.size) { return Math.max(0, Math.min(this.top - 1, Math.floor(Math.log2(r / (20 * this.doc.cell))))); }

  private bind() {
    const el = this.el;
    $('#w-back', el).onclick = () => void this.close();
    $('#w-undo', el).onclick = () => this.undo();
    $('#w-redo', el).onclick = () => this.redo();
    $('#w-export', el).onclick = () => this.openExport();
    for (const t of TOOLS) $(`#w-tool-${t.id}`, el).onclick = () => this.setTool(t.id);
    const title = $<HTMLInputElement>('#w-title', el);
    title.onchange = () => this.edit('', d => { d.title = title.value.trim() || 'Untitled world'; });
    const size = $<HTMLInputElement>('#w-size', el), strength = $<HTMLInputElement>('#w-strength', el);
    size.oninput = () => { this.brush.size = this.sliderToSize(+size.value); this.chrome(); };
    strength.oninput = () => { this.brush.strength = +strength.value; this.chrome(); };
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    this.bindCanvas();
    this.bindLayers();
  }

  setTool(t: Tool) {
    this.tool = t;
    if (t !== 'navigate' && this.active?.kind !== 'sculpt') {
      const s = [...this.doc.layers].reverse().find(l => l.kind === 'sculpt');
      if (s) this.doc.activeId = s.id;
      else this.edit('', d => { const l: WLayer = { id: wid('l'), name: 'Sculpt', kind: 'sculpt', visible: true, opacity: 1, blend: 'add' }; d.layers.push(l); d.activeId = l.id; });
      this.refresh();
    }
    this.chrome();
  }

  private key(e: KeyboardEvent) {
    // the terrain editor underneath has shortcuts of its own
    if ($('#modal')?.classList.contains('open')) return;
    e.stopPropagation();
    const typing = (e.target as HTMLElement).matches?.('input:not([type=range]), textarea, select');
    if (typing) { if (e.key === 'Escape' || e.key === 'Enter') (e.target as HTMLElement).blur(); return; }
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod && k === 'e') { e.preventDefault(); this.openExport(); return; }
    if (mod && k === 's') { e.preventDefault(); this.dirty = true; void this.save(); return; }
    if (mod) return;
    // W A S D fly. S is also Smooth: it flies in Move, or while another fly key is held
    if (k.length === 1 && 'wasd'.includes(k) && (k !== 's' || this.tool === 'navigate' || this.keys.size)) { this.keys.add(k); this.fly(); e.preventDefault(); return; }
    const tool = TOOLS.find(t => t.key === k);
    if (tool) { this.setTool(tool.id); return; }
    if (k === '[' || k === ']') { this.brush.size = Math.min(this.sliderToSize(1), Math.max(this.sliderToSize(0), this.brush.size * (k === ']' ? 1.25 : 0.8))); this.chrome(); this.r.requestDraw(); return; }
    if (k === 'g') { this.r.lodTint = !this.r.lodTint; this.r.requestDraw(); this.refreshWorldCard(); }
  }

  private fly() {
    if (this.moveRaf) return;
    let last = performance.now();
    const tick = () => {
      this.moveRaf = 0;
      if (!this.keys.size) return;
      const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000), c = this.r.cam, v = c.dist * 0.9 * dt;
      last = now;
      const fx = -Math.sin(c.yaw), fy = -Math.cos(c.yaw);
      let dx = 0, dy = 0;
      if (this.keys.has('w')) { dx += fx; dy += fy; }
      if (this.keys.has('s')) { dx -= fx; dy -= fy; }
      if (this.keys.has('a')) { dx += fy; dy -= fx; }
      if (this.keys.has('d')) { dx -= fy; dy += fx; }
      this.moveTo(c.x + dx * v, c.y + dy * v);
      this.moveRaf = requestAnimationFrame(tick);
    };
    this.moveRaf = requestAnimationFrame(tick);
  }

  private moveTo(x: number, y: number) {
    const m = this.r.metres, c = this.r.cam;
    c.x = Math.min(m.w, Math.max(0, x)); c.y = Math.min(m.h, Math.max(0, y));
    this.r.requestDraw();
    this.viewChanged();
  }
  private viewTimer = 0;
  private viewChanged() { clearTimeout(this.viewTimer); this.viewTimer = window.setTimeout(() => { this.dirty = true; clearTimeout(this.saveTimer); this.saveTimer = window.setTimeout(() => void this.save(), 4000); }, 500); }

  private bindCanvas() {
    const cv = this.r.canvas, r = this.r;
    cv.addEventListener('contextmenu', e => e.preventDefault());
    const local = (e: PointerEvent | WheelEvent) => { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as [number, number]; };
    let drag: { mode: 'pan' | 'orbit'; x: number; y: number } | null = null;
    cv.addEventListener('pointerdown', e => {
      cv.setPointerCapture(e.pointerId);
      (document.activeElement as HTMLElement | null)?.blur?.();
      const orbit = e.button === 2 || (e.button === 0 && e.altKey && this.tool === 'navigate');
      if (orbit) { drag = { mode: 'orbit', x: e.clientX, y: e.clientY }; return; }
      if (e.button === 1 || this.tool === 'navigate' || e.shiftKey) { drag = { mode: 'pan', x: e.clientX, y: e.clientY }; return; }
      if (e.button !== 0) return;
      const p = r.pick(...local(e)), layer = this.active;
      if (!p || !layer || layer.kind !== 'sculpt') { if (p) toast('Select a sculpt layer to paint on', 'err'); return; }
      if (!layer.visible) { toast('This layer is hidden', 'err'); return; }
      const tool: BrushTool = this.tool === 'raise' && e.altKey ? 'lower' : this.tool as BrushTool;
      this.stroke = { last: [p.x, p.y], target: p.h, tool, any: false, timer: window.setInterval(() => { if (this.stroke && this.cursor) this.stamp(this.cursor.x, this.cursor.y); }, 70) };
      this.stamp(p.x, p.y);
    });
    cv.addEventListener('pointermove', e => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y, c = r.cam;
        drag.x = e.clientX; drag.y = e.clientY;
        if (drag.mode === 'orbit') {
          c.yaw -= dx * 0.006;
          c.pitch = Math.min(1.55, Math.max(0.06, c.pitch + dy * 0.005));
          r.requestDraw();
          this.viewChanged();
        } else {
          const k = (2 * c.dist * Math.tan(0.4)) / cv.clientHeight, sy = dy / Math.max(0.25, Math.sin(c.pitch));
          this.moveTo(c.x - (Math.cos(c.yaw) * dx + Math.sin(c.yaw) * sy) * k, c.y - (-Math.sin(c.yaw) * dx + Math.cos(c.yaw) * sy) * k);
        }
        return;
      }
      const p = r.pick(...local(e));
      this.cursor = p;
      r.brush = p && this.tool !== 'navigate' ? { x: p.x, y: p.y, r: this.brush.size } : null;
      if (this.stroke && p) {
        const s = this.stroke, gap = this.brush.size * 0.3;
        let d = Math.hypot(p.x - s.last[0], p.y - s.last[1]);
        while (d >= gap) {
          const f = gap / d;
          s.last = [s.last[0] + (p.x - s.last[0]) * f, s.last[1] + (p.y - s.last[1]) * f];
          this.stamp(s.last[0], s.last[1]);
          d -= gap;
        }
      }
      r.requestDraw();
    });
    const up = () => {
      drag = null;
      if (!this.stroke) return;
      clearInterval(this.stroke.timer);
      const any = this.stroke.any;
      this.stroke = null;
      this.client.send({ t: 'strokeEnd' });
      if (any) { this.past.push({ k: 'stroke' }); this.future = []; this.touch(); }
    };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { if (!this.stroke) { this.cursor = null; r.brush = null; r.requestDraw(); } });
    cv.addEventListener('wheel', e => {
      e.preventDefault();
      const c = r.cam, f = Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.0015)));
      const m = r.metres, max = Math.hypot(m.w, m.h) * 1.2, nd = Math.min(max, Math.max(this.doc.cell * 6, c.dist * f)), k = nd / c.dist;
      const p = r.pick(...local(e));
      if (p) { c.x = p.x + (c.x - p.x) * k; c.y = p.y + (c.y - p.y) * k; }
      c.dist = nd;
      this.moveTo(c.x, c.y);
    }, { passive: false });
  }

  private stamp(x: number, y: number) {
    const s = this.stroke!, layer = this.active!;
    s.any = true;
    this.client.send({ t: 'stamp', stamp: { layer: layer.id, tool: s.tool, x, y, r: this.brush.size, strength: this.brush.strength, hardness: this.brush.hardness, level: this.brushLevel(), target: s.target } });
  }

  // ------------------------------------------------------------------ panels
  refresh() {
    $<HTMLInputElement>('#w-title', this.el).value = this.doc.title;
    this.refreshLayers();
    this.refreshProps();
    this.refreshWorldCard();
    this.chrome();
  }

  private chrome() {
    const el = this.el;
    $<HTMLButtonElement>('#w-undo', el).disabled = !this.past.length;
    $<HTMLButtonElement>('#w-redo', el).disabled = !this.future.length;
    for (const t of TOOLS) $(`#w-tool-${t.id}`, el).classList.toggle('on', this.tool === t.id);
    $('#w-brush', el).classList.toggle('off', this.tool === 'navigate');
    $<HTMLInputElement>('#w-size', el).value = String(this.sizeToSlider(this.brush.size));
    $('#w-size-out', el).textContent = fmtM(this.brush.size);
    $<HTMLInputElement>('#w-strength', el).value = String(this.brush.strength);
    $('#w-strength-out', el).textContent = `${Math.round(this.brush.strength * 100)}%`;
    const lv = this.brushLevel();
    $('#w-hint', el).textContent = this.tool === 'navigate'
      ? 'Drag to move · right-drag to turn · wheel to zoom · W A S D to fly'
      : `Brush ${fmtM(this.brush.size)} writes at ${fmtM(cellOf(this.doc.cell, lv))} per sample (level ${lv}) · Shift-drag to move · right-drag to turn`;
  }

  private hud() {
    const r = this.r, s = r.stats, c = this.cursor, d = this.doc;
    const bits = [];
    if (c) bits.push(`${(c.x / 1000).toFixed(2)}, ${(c.y / 1000).toFixed(2)} km`, `${(c.h * d.range).toFixed(1)} m`, `detail ${fmtM(cellOf(d.cell, r.levelAt(c.x, c.y)))}`);
    bits.push(`${s.drawn} tiles`);
    $('#w-readout', this.el).textContent = bits.join('  ·  ');
    const st = $('#w-status', this.el), text = this.status ?? (s.wanted ? `Baking ${s.wanted} tile${s.wanted > 1 ? 's' : ''}` : null);
    st.classList.toggle('on', !!text);
    if (text) $('span', st).textContent = text;
  }

  private refreshLayers() {
    const d = this.doc, ic = { generator: 'mountain', sculpt: 'brush', erosion: 'water' } as const;
    $('#w-layers', this.el).innerHTML = [...d.layers].reverse().map(l => `
      <li class="layer ${l.id === d.activeId ? 'sel' : ''} ${l.visible ? '' : 'hidden'}" data-id="${l.id}">
        <span class="licon">${icon(ic[l.kind], 16)}</span>
        <span class="lname">${esc(l.name)}</span>
        <button class="mini ${l.visible ? '' : 'off'}" data-act="vis" title="Show / hide">${icon(l.visible ? 'eye' : 'eyeOff', 15)}</button>
      </li>`).join('');
  }

  private bindLayers() {
    const el = this.el;
    $('#w-layers', el).addEventListener('click', e => {
      const li = (e.target as HTMLElement).closest('.layer') as HTMLElement | null;
      if (!li) return;
      const id = li.dataset.id!;
      if ((e.target as HTMLElement).closest('[data-act=vis]')) this.edit('', d => { const l = d.layers.find(x => x.id === id)!; l.visible = !l.visible; });
      else this.doc.activeId = id;
      this.refresh();
    });
    $('#w-layers', el).addEventListener('dblclick', e => {
      const li = (e.target as HTMLElement).closest('.layer') as HTMLElement | null, l = li && this.doc.layers.find(x => x.id === li.dataset.id);
      if (!l) return;
      const name = prompt('Layer name', l.name);
      if (name) { this.edit('', d => { d.layers.find(x => x.id === l.id)!.name = name.slice(0, 60); }); this.refresh(); }
    });
    for (const b of $$('[data-lact]', el)) b.addEventListener('click', e => {
      const act = b.dataset.lact!, d = this.doc, i = d.layers.findIndex(l => l.id === d.activeId);
      if (act === 'add') { this.addMenu(e.currentTarget as HTMLElement); return; }
      if (i < 0) return;
      if (act === 'del') {
        if (d.layers.length <= 1) { toast('A world needs at least one layer', 'err'); return; }
        this.edit('', x => { x.layers.splice(i, 1); x.activeId = x.layers[Math.min(i, x.layers.length - 1)].id; });
      } else {
        const j = act === 'up' ? i + 1 : i - 1;
        if (j < 0 || j >= d.layers.length) return;
        this.edit('', x => { const [l] = x.layers.splice(i, 1); x.layers.splice(j, 0, l); });
      }
      this.refresh();
    });
    $('[data-lact=up]', el).style.transform = 'rotate(180deg)';
  }

  private addMenu(anchor: HTMLElement) {
    const m = $('#w-add-menu', this.el);
    m.innerHTML = `
      <button class="menu-item" data-add="sculpt">${icon('brush', 16)}<span>Sculpt layer</span></button>
      <button class="menu-item" data-add="generator">${icon('mountain', 16)}<span>Generated ground</span></button>
      <button class="menu-item" data-add="erosion">${icon('water', 16)}<span>Erosion (of everything below)</span></button>
      <div class="menu-sep"></div>
      <button class="menu-item" data-add="import">${icon('import', 16)}<span>Import a heightmap here…</span></button>`;
    popup(m, anchor);
    m.onclick = ev => {
      const a = (ev.target as HTMLElement).closest('[data-add]') as HTMLElement | null;
      if (!a) return;
      m.classList.remove('open');
      const kind = a.dataset.add!;
      if (kind === 'import') { void this.importHeightmap(); return; }
      this.edit('', d => {
        const base = { id: wid('l'), visible: true, opacity: 1 };
        const l: WLayer = kind === 'sculpt' ? { ...base, name: 'Sculpt', kind: 'sculpt', blend: 'add' }
          : kind === 'generator' ? { ...base, name: 'Hills', kind: 'generator', blend: 'add', gen: { ...GEN_PRESETS[1].p, seed: 1 + ((Math.random() * 999) | 0), height: 0.1, offset: 0 } }
            : { ...base, name: 'Erosion', kind: 'erosion', blend: 'normal', ero: { ...DEFAULT_ERO } };
        const i = d.layers.findIndex(x => x.id === d.activeId);
        d.layers.splice(i < 0 ? d.layers.length : i + 1, 0, l);
        d.activeId = l.id;
      });
      this.refresh();
    };
  }

  private refreshProps() {
    const host = $('#w-props', this.el), l = this.active;
    if (!l) { host.innerHTML = ''; return; }
    const sl = (key: string, label: string, min: number, max: number, step: number, v: number, out: string, tip = '') =>
      `<label class="slider wide" title="${tip}"><span>${label}</span><input type="range" data-k="${key}" min="${min}" max="${max}" step="${step}" value="${v}"><output>${out}</output></label>`;
    let html = `<header><h3>${esc(l.name)}</h3></header>`;
    html += sl('opacity', l.kind === 'erosion' ? 'Amount' : 'Opacity', 0, 1, 0.01, l.opacity, `${Math.round(l.opacity * 100)}%`);
    if (l.kind !== 'erosion') html += `<label class="slider wide"><span>Blend</span><select data-k="blend">${[['add', 'Add'], ['normal', 'Replace'], ['max', 'Max'], ['min', 'Min']].map(([v, n]) => `<option value="${v}" ${l.blend === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`;
    if (l.kind === 'generator') {
      const g = l.gen;
      html += `<label class="slider wide"><span>Shape</span><select data-k="gen.kind">${[['ridged', 'Ridges'], ['fbm', 'Hills'], ['billow', 'Dunes']].map(([v, n]) => `<option value="${v}" ${g.kind === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`;
      html += sl('gen.scale', 'Feature size', 5, 11.6, 0.01, Math.log(g.scale), fmtM(g.scale), 'Size of the largest features');
      html += sl('gen.height', 'Height', 0, 1, 0.005, g.height, `${Math.round(g.height * this.doc.range)} m`);
      html += sl('gen.offset', 'Base level', 0, 1, 0.005, g.offset, `${Math.round(g.offset * this.doc.range)} m`);
      html += sl('gen.gain', 'Roughness', 0.25, 0.65, 0.005, g.gain, g.gain.toFixed(2));
      html += sl('gen.warp', 'Warp', 0, 1, 0.01, g.warp, `${Math.round(g.warp * 100)}%`);
      html += `<label class="slider wide"><span>Seed</span><input type="number" data-k="gen.seed" value="${g.seed}" min="0" max="99999"><button class="mini" data-k="reroll" title="New seed">${icon('dice', 15)}</button></label>`;
    } else if (l.kind === 'erosion') {
      const p = l.ero;
      html += `<p class="muted small">Erodes everything below this layer: once over the whole world, then finer detail tile by tile as you look closer.</p>`;
      html += sl('ero.erosion', 'Carving', 0.05, 0.8, 0.01, p.erosion, p.erosion.toFixed(2));
      html += sl('ero.deposition', 'Deposit', 0.05, 0.8, 0.01, p.deposition, p.deposition.toFixed(2));
      html += sl('ero.density', 'Rain', 0.05, 1, 0.01, p.density, p.density.toFixed(2));
      html += sl('ero.detail', 'Fine detail', 0, 1, 0.01, p.detail, `${Math.round(p.detail * 100)}%`, 'How strongly each closer level carves gullies of its own');
      html += `<label class="slider wide" title="Samples across the whole-world pass. More shows smaller valleys from far away and takes longer."><span>World pass</span><select data-k="ero.coarse">${[512, 1024, 2048].map(v => `<option value="${v}" ${p.coarse === v ? 'selected' : ''}>${v} samples</option>`).join('')}</select></label>`;
      const has = this.client.gpu > 0;
      html += `<label class="slider wide" title="The graphics card is much faster. The two give the same kind of ground from the same settings, not exactly the same ground."><span>Worked out on</span><select data-k="ero.gpu"><option value="1" ${p.gpu !== false ? 'selected' : ''}>Graphics card${has ? '' : ' (not available here)'}</option><option value="0" ${p.gpu === false ? 'selected' : ''}>Processor</option></select></label>`;
    } else {
      html += `<p class="muted small">Painted with the brushes. A large brush writes at a coarse level, so a stroke costs the same whether it is 20 m or 20 km wide.</p>`;
    }
    host.innerHTML = html;
    const apply = (t: HTMLInputElement | HTMLSelectElement) => {
      const key = t.dataset.k!, raw = t.value;
      this.edit(`${l.id}:${key}`, d => {
        const x = d.layers.find(y => y.id === l.id)! as any;
        if (key === 'opacity') x.opacity = +raw;
        else if (key === 'blend') x.blend = raw;
        else if (key === 'gen.kind') x.gen.kind = raw;
        else if (key === 'gen.scale') x.gen.scale = Math.round(Math.exp(+raw));
        else if (key === 'ero.coarse') x.ero.coarse = +raw;
        else if (key === 'ero.gpu') x.ero.gpu = raw === '1';
        else { const [a, b] = key.split('.'); x[a][b] = +raw; }
      });
    };
    host.oninput = e => {
      const t = e.target as HTMLInputElement;
      // erosion is slow to work out: it follows when the slider is let go
      if (!t.dataset.k || t.type !== 'range' || t.dataset.k.startsWith('ero.')) return;
      apply(t);
      const cur = this.active as any, key = t.dataset.k, out = t.parentElement!.querySelector('output');
      if (out && cur) out.textContent = key === 'opacity' ? `${Math.round(cur.opacity * 100)}%` : key === 'gen.scale' ? fmtM(cur.gen.scale) : key === 'gen.height' || key === 'gen.offset' ? `${Math.round(+t.value * this.doc.range)} m` : key === 'gen.warp' ? `${Math.round(+t.value * 100)}%` : (+t.value).toFixed(2);
    };
    host.onchange = e => {
      const t = e.target as HTMLInputElement;
      if (!t.dataset.k) return;
      if (t.type !== 'range' || t.dataset.k.startsWith('ero.')) { apply(t); this.refreshProps(); }
    };
    host.onclick = e => {
      if (!(e.target as HTMLElement).closest('[data-k=reroll]')) return;
      this.edit('', d => { (d.layers.find(y => y.id === l.id) as any).gen.seed = 1 + ((Math.random() * 99998) | 0); });
      this.refreshProps();
    };
  }

  private refreshWorldCard() {
    const d = this.doc, r = this.r, host = $('#w-world', this.el);
    host.innerHTML = `<header><h3>World</h3></header>
      <p class="muted small">${fmtM(d.w * d.cell)} × ${fmtM(d.h * d.cell)} at ${d.cell} m per sample · ${fmtN(d.w)} × ${fmtN(d.h)} samples in ${fmtN(worldTiles(d))} tiles · heights 0 – ${d.range} m</p>
      <label class="slider wide" title="How far detail reaches. Higher is sharper in the distance and bakes more tiles."><span>Detail</span><input type="range" id="w-detail" min="2" max="6" step="0.25" value="${r.detail}"><output>${r.detail}</output></label>
      <label class="slider wide"><span>Height ×</span><input type="range" id="w-exag" min="0.5" max="4" step="0.1" value="${r.exaggeration}"><output>${r.exaggeration.toFixed(1)}</output></label>
      <label class="slider wide"><span>Sun</span><input type="range" id="w-sun" min="0" max="6.28" step="0.02" value="${r.sun.azimuth}"><output></output></label>
      <label class="check"><input type="checkbox" id="w-lod" ${r.lodTint ? 'checked' : ''}> Colour by level of detail (G)</label>`;
    const on = (id: string, f: (v: number, t: HTMLInputElement) => void) => { const t = $<HTMLInputElement>(id, host); t.oninput = () => { f(+t.value, t); const o = t.parentElement!.querySelector('output'); if (o && id !== '#w-sun') o.textContent = (+t.value).toFixed(id === '#w-exag' ? 1 : 2).replace(/\.?0+$/, ''); r.requestDraw(); }; };
    on('#w-detail', v => { r.detail = v; });
    on('#w-exag', v => { r.exaggeration = v; });
    on('#w-sun', v => { r.sun.azimuth = v; });
    on('#w-lod', (_v, t) => { r.lodTint = t.checked; });
  }

  // ------------------------------------------------------------------ import
  private async importHeightmap() {
    const f = await this.app.p.openFile([{ name: 'Heightmaps', extensions: ['png', 'r16', 'raw', 'tif', 'tiff', 'jpg', 'jpeg', 'webp'] }]);
    if (!f) return;
    let img: HeightImage | null = null;
    try {
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      if (ext === 'png') img = await decodePNG(f.bytes);
      else if (ext === 'tif' || ext === 'tiff') img = decodeTIFF(f.bytes);
      else if (ext === 'r16' || ext === 'raw') { const s = guessRawSize(f.bytes.byteLength, 2); if (!s) throw new Error('Cannot tell the size of this RAW file: it is not square'); img = decodeRaw16(f.bytes, s.w, s.h); }
      if (!img) img = await decodeBrowser(new Blob([f.bytes]));
    } catch (e: any) { toast(`Could not read ${f.name}: ${e?.message ?? e}`, 'err'); return; }
    const d = this.doc, im = img;
    const m = modal(`<header><h2>Import a heightmap</h2><button class="mini" data-act="close">${icon('close', 16)}</button></header>
      <p>${esc(f.name)} · ${im.w} × ${im.h}. It is added as a sculpt layer, centred on the point you are looking at.</p>
      <label class="field"><span>Metres per pixel</span><input type="number" id="wi-mpp" value="${d.cell}" min="${d.cell}" step="any"><small class="muted">Rounded to ${d.cell} m × a power of two.</small></label>
      <label class="field"><span>Height of white</span><input type="number" id="wi-h" value="${d.range}" min="1" step="any"><small class="muted">Metres between black and white. The world's range is ${d.range} m.</small></label>
      <div class="modal-foot"><span style="flex:1"></span><button class="pill-btn" data-act="close">Cancel</button><button class="primary" data-default id="wi-go">Import</button></div>`);
    $('#wi-go', m.el).onclick = () => {
      const mpp = Math.max(d.cell, +$<HTMLInputElement>('#wi-mpp', m.el).value || d.cell), hw = +$<HTMLInputElement>('#wi-h', m.el).value || d.range;
      const L = Math.max(0, Math.min(this.top - 1, Math.round(Math.log2(mpp / d.cell)))), cell = cellOf(d.cell, L), k = hw / d.range;
      const data = new Float32Array(im.data.length);
      for (let i = 0; i < data.length; i++) data[i] = im.data[i] * k;
      const win: Win = { x0: Math.round(this.r.cam.x / cell - im.w / 2), y0: Math.round(this.r.cam.y / cell - im.h / 2), w: im.w, h: im.h };
      m.close();
      this.edit('', x => { const l: WLayer = { id: wid('l'), name: f.name.replace(/\.[^.]+$/, '').slice(0, 40), kind: 'sculpt', visible: true, opacity: 1, blend: 'add' }; x.layers.push(l); x.activeId = l.id; });
      this.client.send({ t: 'import', layer: this.doc.activeId, level: L, win, data }, [data.buffer]);
      this.past.push({ k: 'stroke' });
      this.refresh();
      this.touch();
    };
  }

  // ------------------------------------------------------------------ export
  openExport() {
    const d = this.doc, m0 = { w: d.w * d.cell, h: d.h * d.cell };
    let mode: 'tiles' | 'overview' = 'tiles', size = 2017, area: 'view' | 'all' = 'view', n = 2, format: 'png' | 'r16' = 'png', ovSize = 2017;
    const m = modal(`<header><h2>Export the world</h2><button class="mini" data-act="close">${icon('close', 16)}</button></header><div id="we-body"></div>
      <div class="job on" id="we-job" style="display:none;position:static;margin-top:12px"><span id="we-label"></span><div class="job-track"><div id="we-bar"></div></div></div>
      <div class="modal-foot"><span class="muted small" id="we-note" style="flex:1"></span><button class="pill-btn" data-act="close" id="we-cancel">Close</button><button class="primary" data-default id="we-go">Export</button></div>`);
    const plan = (): { job: ExportJob; cell: number } => {
      if (mode === 'overview') {
        const L = Math.max(0, Math.ceil(Math.log2(Math.max(d.w, d.h) / (ovSize - 1)))), s = Math.ceil(Math.max(d.w, d.h) / 2 ** L) + 1;
        return { job: { level: L, x0: 0, y0: 0, size: s, nx: 1, ny: 1 }, cell: cellOf(d.cell, L) };
      }
      const step = size - 1, all = { nx: Math.max(1, Math.ceil(d.w / step)), ny: Math.max(1, Math.ceil(d.h / step)) };
      if (area === 'all') return { job: { level: 0, x0: 0, y0: 0, size, ...all }, cell: d.cell };
      const nx = Math.min(n, all.nx), ny = Math.min(n, all.ny), c = this.r.cam;
      const ix = Math.min(all.nx - nx, Math.max(0, Math.round(c.x / d.cell / step - nx / 2))), iy = Math.min(all.ny - ny, Math.max(0, Math.round(c.y / d.cell / step - ny / 2)));
      return { job: { level: 0, x0: ix * step, y0: iy * step, size, nx, ny }, cell: d.cell };
    };
    const seg = (id: string, opts: [string | number, string][], cur: string | number) => `<div class="chips" data-seg="${id}">${opts.map(([v, t]) => `<button class="chip ${v === cur ? 'on' : ''}" data-v="${v}">${t}</button>`).join('')}</div>`;
    const paint = () => {
      const p = plan(), j = p.job, count = j.nx * j.ny, z = (d.range * 100) / 512;
      $('#we-body', m.el).innerHTML = `
        <label class="field"><span>What</span>${seg('mode', [['tiles', 'Tiles at full resolution'], ['overview', 'One image of the whole world']], mode)}</label>
        ${mode === 'tiles' ? `
        <label class="field"><span>Tile size</span>${seg('size', [[1009, '1009'], [2017, '2017'], [4033, '4033'], [8129, '8129']], size)}<small class="muted">Unreal landscape sizes. Neighbouring tiles share their border row, as World Composition expects.</small></label>
        <label class="field"><span>Area</span>${seg('area', [['view', 'Around the view'], ['all', 'The whole world']], area)}</label>
        ${area === 'view' ? `<label class="field"><span>Tiles</span>${seg('n', [[1, '1 × 1'], [2, '2 × 2'], [3, '3 × 3'], [4, '4 × 4'], [6, '6 × 6'], [8, '8 × 8']], n)}</label>` : ''}` : `
        <label class="field"><span>Size</span>${seg('ov', [[1009, '≈ 1000'], [2017, '≈ 2000'], [4033, '≈ 4000'], [8129, '≈ 8000']], ovSize)}</label>`}
        <label class="field"><span>Format</span>${seg('format', [['png', '16-bit PNG'], ['r16', 'R16']], format)}</label>
        <p class="path"><span>${count} file${count > 1 ? 's' : ''} of ${j.size} × ${j.size} · ${fmtM(p.cell * (j.size - 1) * j.nx)} × ${fmtM(p.cell * (j.size - 1) * j.ny)} · ${p.cell} m per pixel<br>
        Unreal scale: X ${(p.cell * 100).toFixed(2)} · Y ${(p.cell * 100).toFixed(2)} · Z ${z.toFixed(4)}${mode === 'tiles' ? ` · files are named <code>${esc(this.fileBase())}_x0_y0.${format}</code>` : ''}</span></p>`;
      $('#we-note', m.el).textContent = count * j.size * j.size > 3e8 ? 'This is a long bake: it can be cancelled, and tiles already written stay.' : '';
    };
    paint();
    $('#we-body', m.el).addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest('[data-v]') as HTMLElement | null, s = b?.closest('[data-seg]') as HTMLElement | null;
      if (!b || !s || this.exportState) return;
      e.preventDefault();
      const v = b.dataset.v!, k = s.dataset.seg;
      if (k === 'mode') mode = v as any; else if (k === 'size') size = +v; else if (k === 'area') area = v as any; else if (k === 'n') n = +v; else if (k === 'ov') ovSize = +v; else format = v as any;
      paint();
    });
    m.onClose(() => { if (this.exportState) this.client.send({ t: 'cancelExport' }); });
    $('#we-go', m.el).onclick = async () => {
      if (this.exportState) return;
      const p = this.app.p;
      if (!p.hasExportFolder()) { await p.pickExportFolder(); if (p.native && !p.hasExportFolder()) return; }
      const { job, cell } = plan(), go = $<HTMLButtonElement>('#we-go', m.el), name = this.fileBase() + (mode === 'overview' ? '_overview' : '');
      go.disabled = true;
      $('#we-cancel', m.el).textContent = 'Cancel';
      $('#we-job', m.el).style.display = '';
      $('#we-label', m.el).textContent = `Baking ${job.nx * job.ny} tile${job.nx * job.ny > 1 ? 's' : ''}…`;
      const ok = await new Promise<boolean>(res => {
        this.exportState = { name, format, written: 0, bar: $('#we-bar', m.el), writing: Promise.resolve(), done: res };
        this.exportSingle = mode === 'overview';
        this.client.send({ t: 'export', job });
      });
      const st = this.exportState!;
      this.exportState = null;
      if (ok) {
        const z = (d.range * 100) / 512, txt = `Heightmap Painter world export\n${d.title}\n\n${job.nx} × ${job.ny} tiles of ${job.size} × ${job.size}, ${cell} m per pixel\nWorld: ${fmtM(m0.w)} × ${fmtM(m0.h)}, heights 0 – ${d.range} m\n\nUnreal Engine (World Composition → Import Tiled Landscape, or Landscape → Import):\n  Scale X ${(cell * 100).toFixed(4)}\n  Scale Y ${(cell * 100).toFixed(4)}\n  Scale Z ${z.toFixed(6)}\n  First tile offset: ${job.x0} , ${job.y0} samples\n`;
        try { await p.writeExport(`${name}_import.txt`, new Blob([txt], { type: 'text/plain' })); } catch { /* the tiles are what matters */ }
        toast(`Exported ${st.written} file${st.written > 1 ? 's' : ''}`);
        m.close();
      } else if ($('#modal').classList.contains('open')) {
        go.disabled = false;
        $('#we-job', m.el).style.display = 'none';
        $('#we-cancel', m.el).textContent = 'Close';
      }
    };
  }
  private exportSingle = false;
  private fileBase() { return (this.doc.title.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'world').slice(0, 40); }

  private async writeExportTile(t: Extract<FromHost, { t: 'exportTile' }>) {
    const st = this.exportState;
    if (!st) return;
    try {
      const blob = st.format === 'png' ? await encodePNG16(t.size, t.size, t.data) : encodeRaw16(t.data);
      await this.app.p.writeExport(this.exportSingle ? `${st.name}.${st.format}` : `${st.name}_x${t.ix}_y${t.iy}.${st.format}`, blob);
      st.written++;
      if (st.bar) st.bar.style.width = `${(t.done / t.total) * 100}%`;
    } catch (e: any) {
      if (e?.message !== 'cancelled') toast(`Could not write a tile: ${e?.message ?? e}`, 'err');
      this.client.send({ t: 'cancelExport' });
    }
  }
}

// ---------------------------------------------------------------------- opening
/** Opens a saved world (the parsed project.json). */
export async function openWorld(app: App, json: WorldDoc & { view?: Camera }): Promise<WorldView> {
  if (app.world) await app.world.close();
  const { view, ...doc } = json;
  const w = new WorldView(app, doc as WorldDoc, view);
  app.world = w;
  store('lastProject', doc.id);
  await w.start();
  return w;
}

export const isWorld = (json: any): json is WorldDoc => json?.format === WORLD_FORMAT;

export function openNewWorld(app: App) {
  let sizeKm = 10, cell = 1, preset = 'mountains', erosion = true;
  const seg = (id: string, opts: [string | number, string][], cur: string | number) => `<div class="chips" data-seg="${id}">${opts.map(([v, t]) => `<button class="chip ${v === cur ? 'on' : ''}" data-v="${v}">${t}</button>`).join('')}</div>`;
  const m = modal(`<header><h2>New large world</h2><button class="mini" data-act="close">${icon('close', 16)}</button></header>
    <p class="muted">A world is baked in tiles, only where you look and only as finely as you look. It is sculpted, eroded and exported tile by tile, so its size is not limited by memory.</p>
    <div id="nw-body"></div>
    <div class="modal-foot"><input class="name" id="nw-name" placeholder="Name" value="World"><span style="flex:1"></span><button class="pill-btn" data-act="close">Cancel</button><button class="primary" data-default id="nw-go">Create</button></div>`);
  const paint = () => {
    const n = Math.round((sizeKm * 1000) / cell);
    $('#nw-body', m.el).innerHTML = `
      <label class="field"><span>Size</span>${seg('size', [[5, '5 km'], [10, '10 km'], [25, '25 km'], [50, '50 km'], [100, '100 km'], [200, '200 km']], sizeKm)}</label>
      <label class="field"><span>Finest detail</span>${seg('cell', [[0.5, '0.5 m'], [1, '1 m'], [2, '2 m'], [4, '4 m']], cell)}<small class="muted">${fmtN(n)} × ${fmtN(n)} samples · ${fmtN(Math.ceil(n / T) ** 2)} tiles at full detail</small></label>
      <label class="field"><span>Ground</span>${seg('preset', GEN_PRESETS.map(g => [g.id, g.label]), preset)}</label>
      <label class="field"><span>Height range</span><input type="number" id="nw-range" value="${($<HTMLInputElement>('#nw-range', m.el)?.value) || 3000}" min="50" max="20000" step="50"><small class="muted">Metres between the lowest and highest point the world can hold.</small></label>
      <label class="field"><span>Erosion</span>${seg('erosion', [[1, 'On'], [0, 'Off']], erosion ? 1 : 0)}<small class="muted">A layer you can switch off or tune later. Tiles take longer to bake with it.</small></label>`;
  };
  paint();
  $('#nw-body', m.el).addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('[data-v]') as HTMLElement | null, s = b?.closest('[data-seg]') as HTMLElement | null;
    if (!b || !s) return;
    e.preventDefault();
    const v = b.dataset.v!, k = s.dataset.seg;
    if (k === 'size') sizeKm = +v; else if (k === 'cell') cell = +v; else if (k === 'preset') preset = v; else erosion = v === '1';
    paint();
  });
  $('#nw-go', m.el).onclick = async () => {
    const range = Math.max(50, +$<HTMLInputElement>('#nw-range', m.el).value || 3000), title = $<HTMLInputElement>('#nw-name', m.el).value.trim() || 'World';
    const doc = newWorld({ title, sizeKm, cell, range, preset, erosion, seed: 1 + ((Math.random() * 9999) | 0) });
    m.close();
    const w = await openWorld(app, doc);
    w.saveNow();
  };
}

