import { App, MOD, load, store } from '../app';
import { Terrain, SIZE_PRESETS, isProcedural, resample, type Blend, type Layer } from '../core/terrain';
import { PRESETS as GEN_PRESETS, REAL_SIZE, algoOf, defaultGen, landformSize, type GenParams, type Preset } from '../core/generate';
import { fmtLength, likeness } from '../core/scale';
import { DEFAULT_HYDRAULIC } from '../core/filters';
import { decodeBrowser, decodePNG, decodeRaw16, decodeRaw32, decodeTIFF, guessRawSize, type HeightImage } from '../io/formats';
import { thumbnail } from '../project';
import { OUTPUTS, PRESETS as EXPORT_PRESETS, presetSize, runExport, importSettings, type ExportConfig, type OutputId } from '../export';
import type { FilterId } from '../workers/terrain.worker';
import type { PickedFile } from '../platform';
import { icon } from './icons';
import { $, $$, esc, makeMovable, toast } from './dom';

// ---------------------------------------------------------------- modal plumbing
export function modal(html: string, cls = ''): { el: HTMLElement; close: () => void; onClose: (f: () => void) => void } {
  const host = $('#modal');
  host.innerHTML = `<div class="modal ${cls}" role="dialog">${html}</div>`;
  host.classList.add('open');
  const el = host.firstElementChild as HTMLElement;
  const hooks: (() => void)[] = [];
  const close = () => {
    host.classList.remove('open');
    host.innerHTML = '';
    window.removeEventListener('keydown', key, true);
    hooks.forEach(f => f());
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && !(e.target as HTMLElement).matches('textarea, button')) {
      const p = el.querySelector<HTMLButtonElement>('[data-default]');
      if (p && !p.disabled) { e.preventDefault(); p.click(); }
    }
    e.stopPropagation();
  };
  window.addEventListener('keydown', key, true);
  host.onpointerdown = e => { if (e.target === host) close(); };
  el.querySelectorAll('[data-act=close]').forEach(b => b.addEventListener('click', close));
  return { el, close, onClose: f => hooks.push(f) };
}

const num = (el: HTMLElement, sel: string) => Number(el.querySelector<HTMLInputElement>(sel)!.value);
const pct = (v: number) => `${Math.round(v * 100)}%`;

function previewCanvas(data: Float32Array, w: number, h: number, worldSize: number, range: number, max = 256): HTMLCanvasElement {
  const t = new Terrain(w, h);
  t.comp = data;
  t.worldSize = worldSize * ((Math.max(w, h) - 1) / Math.max(1, Math.max(w, h) - 1));
  t.heightRange = range;
  return thumbnail(t, max);
}

// ---------------------------------------------------------------- New terrain
export function openNewTerrain(app: App, asLayer = false) {
  if (asLayer && !app.t) asLayer = false;
  const t = app.t;
  let g: GenParams = { ...defaultGen(load<Preset>('genPreset', 'hills'), load('genSeed', 1)) };
  let size = asLayer ? t!.w : load('genSize', 1009);
  let worldSize = asLayer ? t!.worldSize : load('genWorld', 2016);
  let range = asLayer ? t!.heightRange : load('genRange', 512);
  let blend: Blend = 'normal';
  const fmts: Record<string, (v: number) => string> = {};
  const slider = (k: keyof GenParams, label: string, min: number, max: number, step: number, fmt: (v: number) => string = v => String(v)) => (fmts[k] = fmt,
    `<label class="srow"><span>${label}</span><input type="range" min="${min}" max="${max}" step="${step}" value="${g[k]}" data-g="${k}"><output>${fmt(g[k] as number)}</output></label>`);
  const m = modal(`
    <header><h2>${asLayer ? 'Add generated layer' : 'New terrain'}</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <div class="gen">
      <div class="gen-presets">${GEN_PRESETS.map(p => `<button class="preset${p.id === g.preset ? ' on' : ''}" data-preset="${p.id}" title="${esc(p.tip ?? p.label)}"><canvas width="96" height="96"></canvas><span>${p.label}</span></button>`).join('')}</div>
      <div class="gen-main">
        <div class="gen-preview"><canvas id="gen-big" width="256" height="256"></canvas><button class="mini dice" data-act="dice" title="New seed">${icon('dice', 16)}</button></div>
        <div class="gen-params">
          ${asLayer ? `<div class="srow"><span>Blend</span><div class="seg">${(['normal', 'add', 'max', 'min'] as Blend[]).map(b => `<button data-blend="${b}" class="${b === blend ? 'on' : ''}">${b === 'normal' ? 'Replace' : b[0].toUpperCase() + b.slice(1)}</button>`).join('')}</div></div>` : `
          <label class="srow"><span>Resolution</span><select data-k="size">${SIZE_PRESETS.map(s => `<option value="${s.size}" ${s.size === size ? 'selected' : ''}>${s.label} px · ${s.note}</option>`).join('')}</select></label>
          <label class="srow"><span>World size</span><input type="number" min="1" data-k="world" value="${worldSize}"><i>m</i></label>
          <label class="srow"><span>Height range</span><input type="number" min="1" data-k="range" value="${range}"><i>m</i></label>`}
          <div class="srow"><span>Noise</span><div class="seg" id="gen-kind">${(['fbm', 'ridged', 'billow'] as const).map(k => `<button data-kind="${k}" class="${g.kind === k ? 'on' : ''}">${k === 'fbm' ? 'Smooth' : k === 'ridged' ? 'Ridged' : 'Billow'}</button>`).join('')}</div></div>
          <div id="gen-sliders"></div>
          <p class="gen-size" id="gen-size"></p>
          <label class="srow"><span>Seed</span><input type="number" data-g="seed" value="${g.seed}"></label>
        </div>
      </div>
    </div>
    <footer class="modal-foot">
      ${asLayer ? '' : `<input class="name" id="gen-name" placeholder="Name" value="${esc(GEN_PRESETS.find(p => p.id === g.preset)!.label)}">`}
      <span class="spacer"></span>
      <button class="pill-btn" data-act="close">Cancel</button>
      <button class="primary" data-act="create" data-default>${icon(asLayer ? 'plus' : 'mountain', 16)} ${asLayer ? 'Add layer' : 'Create'}</button>
    </footer>`, 'wide');
  const el = m.el;
  const renderSliders = () => {
    el.querySelector('#gen-sliders')!.innerHTML = algoOf(g.preset) === 'jebels'
      ? slider('cover', 'Rock cover', 0.05, 0.9, 0.01, pct) +
        slider('scale', 'Massif size', 1, 12, 0.1, v => `${(1.5 * v / 4).toFixed(1)} km`) +
        slider('windDir', 'Grain direction', 0, 179, 1, v => `${v}°`) +
        slider('detail', 'Joint slots', 0, 12, 1) +
        slider('roughness', 'Dissection', 0, 1, 0.01, v => v.toFixed(2)) +
        slider('warp', 'Ragged edges', 0, 2, 0.01, v => v.toFixed(2)) +
        slider('base', 'Valley floor', 0, 1, 0.01, pct) +
        slider('height', 'Wall height', 0.05, 1, 0.01, v => `${Math.round(v * range)} m`)
      : algoOf(g.preset) === 'dunes'
      ? slider('windDir', 'Wind from', 0, 359, 1, v => `${v}°`) +
        slider('scale', 'Dune size', 0.5, 3, 0.05, v => v.toFixed(2)) +
        slider('roughness', 'Sand supply', 0.2, 0.8, 0.01, v => (v < 0.35 ? 'barchans ' : v < 0.5 ? 'patchy ' : 'sand sea ') + v.toFixed(2)) +
        slider('warp', 'Wind spread', 0, 2, 0.01, v => (v > 0.9 ? 'linear ' : v > 0.3 ? 'mixed ' : 'steady ') + v.toFixed(2)) +
        slider('detail', 'Maturity', 1, 12, 1) +
        slider('base', 'Floor height', 0, 1, 0.01, pct) +
        slider('height', 'Dune height', 0.05, 1, 0.01, pct)
      : slider('scale', 'Feature scale', 0.5, 12, 0.1, v => v.toFixed(1)) +
        slider('detail', 'Detail', 1, 12, 1) +
        slider('roughness', 'Roughness', 0.2, 0.8, 0.01, v => v.toFixed(2)) +
        slider('warp', 'Warp', 0, 2, 0.01, v => v.toFixed(2)) +
        slider('falloff', 'Island falloff', 0, 0.5, 0.01, v => (v ? v.toFixed(2) : 'off')) +
        slider('terraces', 'Terraces', 0, 24, 1, v => (v ? String(v) : 'off')) +
        slider('erode', 'Weathering', 0, 1, 0.01, v => (v ? v.toFixed(2) : 'off')) +
        slider('base', 'Base height', 0, 1, 0.01, pct) +
        slider('height', 'Height', 0, 1, 0.01, pct);
    el.querySelector<HTMLElement>('#gen-kind')!.closest('.srow')!.toggleAttribute('hidden', algoOf(g.preset) === 'dunes' || algoOf(g.preset) === 'jebels');
  };
  // true size: how large this comes out on this terrain, and how large the real thing is
  const sizeNote = () => {
    const out = el.querySelector<HTMLElement>('#gen-size')!, s = landformSize(g, worldSize, range), real = REAL_SIZE[g.preset];
    const px = worldSize / Math.max(1, size - 1);
    let html = s.relief > 0 ? `On this terrain: ${s.across ? `largest shapes about <b>${fmtLength(s.across)}</b> across, ` : ''}up to <b>${fmtLength(s.relief)}</b> high (${likeness(s.relief)}), ${fmtLength(px)} per pixel.` : '';
    const small = !!real && s.relief > 0 && (worldSize < real[0] * 0.6 || s.relief < real[1] * g.height * 0.6);
    if (real && small) {
      html += ` The real thing is about <b>${fmtLength(real[0])}</b> wide with <b>${fmtLength(real[1])}</b> of height: here it is a small one.`;
      html += asLayer ? '' : ` <button class="mini" data-act="realsize" title="Set the world size and height range to hold this landform at its true size">Use real size</button>`;
    }
    out.innerHTML = html;
    out.classList.toggle('warn', !!small);
  };
  renderSliders();
  sizeNote();

  // live previews
  let seq = 0, timer = 0;
  const big = el.querySelector<HTMLCanvasElement>('#gen-big')!;
  const refresh = () => {
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const my = ++seq;
      try {
        const d = await app.terrainJobs.run<Float32Array>({ cmd: 'generate', w: 256, h: 256, params: { ...g, world: worldSize, range } });
        if (my !== seq || !el.isConnected) return;
        const c = previewCanvas(d, 256, 256, worldSize, range);
        big.getContext('2d')!.drawImage(c, 0, 0, 256, 256);
      } catch { /* cancelled */ }
    }, 60);
  };
  (async () => {
    for (const b of el.querySelectorAll<HTMLElement>('[data-preset]')) {
      const p = defaultGen(b.dataset.preset as Preset, g.seed);
      const d = await app.terrainJobs.run<Float32Array>({ cmd: 'generate', w: 96, h: 96, params: p }).catch(() => null);
      if (!d || !el.isConnected) return;
      b.querySelector('canvas')!.getContext('2d')!.drawImage(previewCanvas(d, 96, 96, 2016, 512, 96), 0, 0);
    }
  })();
  refresh();

  el.addEventListener('click', async e => {
    const tg = e.target as HTMLElement;
    const pr = tg.closest('[data-preset]') as HTMLElement | null;
    if (pr) {
      const id = pr.dataset.preset as Preset;
      g = defaultGen(id, g.seed);
      el.querySelectorAll('[data-preset]').forEach(x => x.classList.toggle('on', x === pr));
      el.querySelectorAll<HTMLElement>('#gen-kind [data-kind]').forEach(x => x.classList.toggle('on', x.dataset.kind === g.kind));
      const nm = el.querySelector<HTMLInputElement>('#gen-name');
      if (nm && GEN_PRESETS.some(p => p.label === nm.value || !nm.value)) nm.value = GEN_PRESETS.find(p => p.id === id)!.label;
      renderSliders();
      sizeNote();
      refresh();
      return;
    }
    const kd = tg.closest('[data-kind]') as HTMLElement | null;
    if (kd) { g.kind = kd.dataset.kind as any; el.querySelectorAll('#gen-kind [data-kind]').forEach(x => x.classList.toggle('on', x === kd)); refresh(); return; }
    const bl = tg.closest('[data-blend]') as HTMLElement | null;
    if (bl) { blend = bl.dataset.blend as Blend; el.querySelectorAll('[data-blend]').forEach(x => x.classList.toggle('on', x === bl)); return; }
    const act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'realsize') {
      const real = REAL_SIZE[g.preset];
      if (real) {
        [worldSize, range] = real;
        el.querySelector<HTMLInputElement>('[data-k=world]')!.value = String(worldSize);
        el.querySelector<HTMLInputElement>('[data-k=range]')!.value = String(range);
        renderSliders(); sizeNote(); refresh();
      }
      return;
    }
    if (act === 'dice') {
      g.seed = Math.floor(Math.random() * 99999) + 1;
      el.querySelector<HTMLInputElement>('[data-g=seed]')!.value = String(g.seed);
      refresh();
    }
    if (act === 'create') {
      store('genPreset', g.preset); store('genSeed', g.seed);
      if (!asLayer) { store('genSize', size); store('genWorld', worldSize); store('genRange', range); }
      m.close();
      const W = asLayer ? t!.w : size, H = asLayer ? t!.h : size;
      const data = await app.runTerrainJob({ cmd: 'generate', w: W, h: H, params: { ...g, world: worldSize, range } }, algoOf(g.preset) === 'dunes' ? 'Simulating wind-blown sand' : 'Generating terrain');
      if (!data) return;
      const label = GEN_PRESETS.find(p => p.id === g.preset)!.label;
      if (asLayer) {
        app.addLayer({ name: label, kind: 'generator', blend, data }, undefined, 'Add generated layer');
      } else {
        const nt = new Terrain(W, H);
        nt.title = (el.querySelector<HTMLInputElement>('#gen-name')?.value.trim()) || label;
        nt.worldSize = worldSize;
        nt.heightRange = range;
        nt.addLayer({ name: label, kind: 'generator', blend: 'normal', data });
        nt.activeId = nt.addLayer({ name: 'Sculpt', kind: 'sculpt' }).id;
        nt.composite();
        app.newProject(nt);
        toast(`${W} × ${H} terrain created – paint on the Sculpt layer`);
      }
    }
  });
  el.addEventListener('input', e => {
    const inp = e.target as HTMLInputElement;
    const k = inp.dataset.g as keyof GenParams | undefined;
    if (k) {
      (g as any)[k] = Number(inp.value);
      const out = inp.parentElement!.querySelector('output');
      if (out) {
        const v = Number(inp.value);
        out.textContent = (fmts[k] ?? String)(v);
      }
      refresh();
    }
    if (inp.dataset.k === 'world') { worldSize = Number(inp.value) || worldSize; refresh(); }
    if (inp.dataset.k === 'range') { range = Number(inp.value) || range; refresh(); }
    sizeNote();
  });
  el.addEventListener('change', e => {
    const inp = e.target as HTMLSelectElement;
    if (inp.dataset.k === 'size') { size = Number(inp.value); sizeNote(); }
  });
}

// ---------------------------------------------------------------- Import
const HEIGHT_FILTERS = [{ name: 'Heightmaps', extensions: ['png', 'r16', 'raw', 'r32', 'tif', 'tiff', 'jpg', 'jpeg', 'webp', 'bmp'] }];

async function decodeAny(f: PickedFile, raw?: { w: number; h: number; le: boolean; bits: 16 | 32 }): Promise<HeightImage & { rawSize?: boolean }> {
  const u8 = new Uint8Array(f.bytes, 0, Math.min(8, f.bytes.byteLength));
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (u8[0] === 0x89 && u8[1] === 0x50) {
    const r = await decodePNG(f.bytes);
    return r ?? decodeBrowser(new Blob([f.bytes]));
  }
  if ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 42) || (u8[0] === 0x4d && u8[1] === 0x4d && u8[3] === 42)) return decodeTIFF(f.bytes);
  if (['r16', 'raw', 'r32', 'bin', 'f32'].includes(ext) || raw) {
    const bits = raw?.bits ?? (ext === 'r32' || ext === 'f32' ? 32 : 16);
    const sz = raw ?? guessRawSize(f.bytes.byteLength, bits === 32 ? 4 : 2);
    if (!sz) throw new Error('Could not work out the size of this RAW file – enter it below.');
    const le = raw?.le ?? true;
    const r = bits === 32 ? decodeRaw32(f.bytes, sz.w, sz.h, le) : decodeRaw16(f.bytes, sz.w, sz.h, le);
    return { ...r, rawSize: true };
  }
  return decodeBrowser(new Blob([f.bytes]));
}

export async function openImport(app: App, asLayer = false, file?: PickedFile) {
  const f = file ?? await app.p.openFile(HEIGHT_FILTERS);
  if (!f) return;
  let img: (HeightImage & { rawSize?: boolean }) | null = null;
  let err = '';
  try { img = await decodeAny(f); } catch (e: any) { err = e.message; }
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const isRaw = ['r16', 'raw', 'r32', 'bin', 'f32'].includes(ext);
  const base = f.name.replace(/\.[^.]+$/, '');
  let worldSize = img ? Math.max(img.w, img.h) - 1 : 1008, range = 512;
  const m = modal(`
    <header><h2>Open heightmap</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <div class="imp">
      <div class="imp-preview"><canvas width="240" height="240"></canvas><p class="muted small" id="imp-info"></p></div>
      <div class="imp-form">
        <p class="file">${icon('image', 15)} <b>${esc(f.name)}</b> <span class="muted">${(f.bytes.byteLength / 1048576).toFixed(1)} MB</span></p>
        ${isRaw ? `<div class="srow"><span>RAW size</span><span class="dims"><input type="number" id="raw-w" min="2" value="${img?.w ?? ''}"> × <input type="number" id="raw-h" min="2" value="${img?.h ?? ''}"></span></div>
        <div class="srow"><span>Format</span><div class="seg" id="raw-fmt"><button data-bits="16" class="${ext !== 'r32' ? 'on' : ''}">16-bit</button><button data-bits="32" class="${ext === 'r32' ? 'on' : ''}">32-bit float</button></div></div>
        <div class="srow"><span>Byte order</span><div class="seg" id="raw-le"><button data-le="1" class="on">Little (Windows)</button><button data-le="0">Big (Mac)</button></div></div>` : ''}
        <label class="srow"><span>World size</span><input type="number" min="1" id="imp-world" value="${worldSize}"><i>m</i></label>
        <label class="srow"><span>Height range</span><input type="number" min="1" id="imp-range" value="${range}"><i>m</i></label>
        <label class="srow"><span>From Unreal Z scale</span><input type="number" min="0" step="any" id="imp-z" placeholder="e.g. 100"><i></i></label>
        <p class="note">White in the file = the top of the height range. Unreal: height range = 512 m × Z scale / 100.</p>
        ${app.t ? `<label class="check"><input type="checkbox" id="imp-layer" ${asLayer ? 'checked' : ''}> Add as a layer to "${esc(app.t.title)}" instead of a new project</label>` : ''}
        <p class="warn" id="imp-warn" ${err ? '' : 'hidden'}>${icon('info', 14)} <span>${esc(err)}</span></p>
      </div>
    </div>
    <footer class="modal-foot"><span class="spacer"></span><button class="pill-btn" data-act="close">Cancel</button><button class="primary" data-act="ok" data-default ${img ? '' : 'disabled'}>${icon('import', 16)} Open</button></footer>`, 'wide');
  const el = m.el;
  const show = () => {
    const info = el.querySelector('#imp-info')!, warn = el.querySelector<HTMLElement>('#imp-warn')!;
    const ok = el.querySelector<HTMLButtonElement>('[data-act=ok]')!;
    ok.disabled = !img;
    if (!img) { warn.hidden = !err; warn.querySelector('span')!.textContent = err; return; }
    info.textContent = `${img.w} × ${img.h} · ${img.bits}-bit`;
    const notes = [img.note, img.bits <= 8 ? 'This file is only 8-bit, so slopes will be terraced. Process → Smooth helps; a 16-bit export from the source is better.' : ''].filter(Boolean);
    warn.hidden = !notes.length && !err;
    warn.querySelector('span')!.textContent = err || notes.join(' ');
    const c = el.querySelector<HTMLCanvasElement>('.imp-preview canvas')!, s = Math.min(1, 240 / Math.max(img.w, img.h));
    const pw = Math.max(2, Math.round(img.w * s)), ph = Math.max(2, Math.round(img.h * s));
    const small = resample(img.data, img.w, img.h, pw, ph);
    const pc = previewCanvas(small, pw, ph, worldSize, range, 240);
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 240, 240);
    ctx.drawImage(pc, (240 - pc.width) / 2, (240 - pc.height) / 2);
  };
  show();
  const redecode = async () => {
    const w = num(el, '#raw-w'), h = num(el, '#raw-h');
    const bits = Number(el.querySelector<HTMLElement>('#raw-fmt .on')!.dataset.bits) as 16 | 32;
    const le = el.querySelector<HTMLElement>('#raw-le .on')!.dataset.le === '1';
    try { img = await decodeAny(f, { w, h, le, bits }); err = ''; } catch (e: any) { img = null; err = e.message; }
    show();
  };
  el.addEventListener('click', async e => {
    const tg = e.target as HTMLElement;
    const seg = tg.closest('#raw-fmt button, #raw-le button') as HTMLElement | null;
    if (seg) {
      seg.parentElement!.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === seg));
      if (seg.dataset.bits) {
        const sz = guessRawSize(f.bytes.byteLength, seg.dataset.bits === '32' ? 4 : 2);
        if (sz) { el.querySelector<HTMLInputElement>('#raw-w')!.value = String(sz.w); el.querySelector<HTMLInputElement>('#raw-h')!.value = String(sz.h); }
      }
      void redecode();
      return;
    }
    if ((tg.closest('[data-act]') as HTMLElement | null)?.dataset.act !== 'ok' || !img) return;
    const intoLayer = !!el.querySelector<HTMLInputElement>('#imp-layer')?.checked;
    m.close();
    if (intoLayer && app.t) {
      const t = app.t;
      const data = img.w === t.w && img.h === t.h ? img.data : resample(img.data, img.w, img.h, t.w, t.h);
      app.addLayer({ name: base, kind: 'import', blend: 'normal', data }, undefined, 'Import layer');
      if (img.w !== t.w || img.h !== t.h) toast(`Resampled ${img.w} × ${img.h} to ${t.w} × ${t.h}`);
      return;
    }
    const nt = new Terrain(img.w, img.h);
    nt.title = base;
    nt.worldSize = worldSize;
    nt.heightRange = range;
    nt.addLayer({ name: base, kind: 'import', blend: 'normal', data: img.data });
    nt.activeId = nt.addLayer({ name: 'Sculpt', kind: 'sculpt' }).id;
    nt.composite();
    app.newProject(nt);
  });
  el.addEventListener('input', e => {
    const id = (e.target as HTMLElement).id;
    if (id === 'imp-world') worldSize = num(el, '#imp-world') || worldSize;
    if (id === 'imp-range') range = num(el, '#imp-range') || range;
    if (id === 'imp-z') { const z = num(el, '#imp-z'); if (z > 0) { range = +(512 * z / 100).toFixed(3); el.querySelector<HTMLInputElement>('#imp-range')!.value = String(range); } }
    if (id === 'raw-w' || id === 'raw-h') { void redecode(); return; }
    show();
  });
}

// ---------------------------------------------------------------- Process (non-modal card with live preview)
interface PDef { title: string; kind: Layer['kind']; live: boolean; note?: string; params: { k: string; label: string; min: number; max: number; step: number; fmt?: (v: number) => string }[]; defaults: Record<string, number | string> }

const f2 = (v: number) => v.toFixed(2);
export const PROCESSES: Record<string, PDef> = {
  hydraulic: {
    title: 'Hydraulic erosion', kind: 'erosion', live: false,
    note: 'Simulates rain droplets that pick up and drop sediment. Result goes on its own layer – lower its opacity to soften it.',
    params: [
      { k: 'density', label: 'Rain amount', min: 0.05, max: 2, step: 0.05, fmt: f2 },
      { k: 'capacity', label: 'Sediment capacity', min: 0.1, max: 3, step: 0.05, fmt: f2 },
      { k: 'erosion', label: 'Erosion speed', min: 0.05, max: 0.9, step: 0.01, fmt: f2 },
      { k: 'deposition', label: 'Deposition speed', min: 0.05, max: 0.9, step: 0.01, fmt: f2 },
      { k: 'evaporation', label: 'Evaporation', min: 0.002, max: 0.1, step: 0.001, fmt: v => v.toFixed(3) },
      { k: 'inertia', label: 'Inertia', min: 0, max: 0.5, step: 0.01, fmt: f2 },
      { k: 'lifetime', label: 'Droplet lifetime', min: 10, max: 150, step: 5 },
      { k: 'radius', label: 'Erosion radius', min: 1, max: 6, step: 1 },
      { k: 'seed', label: 'Seed', min: 1, max: 99, step: 1 },
    ],
    defaults: { ...DEFAULT_HYDRAULIC },
  },
  thermal: {
    title: 'Thermal erosion', kind: 'erosion', live: false,
    note: 'Material slides down slopes steeper than the talus angle and piles up at their foot.',
    params: [
      { k: 'talus', label: 'Talus angle', min: 10, max: 60, step: 1, fmt: v => v + '°' },
      { k: 'iterations', label: 'Iterations', min: 1, max: 200, step: 1 },
      { k: 'strength', label: 'Strength', min: 0.05, max: 1, step: 0.01, fmt: f2 },
    ],
    defaults: { talus: 33, iterations: 40, strength: 0.5 },
  },
  smooth: {
    title: 'Smooth', kind: 'filter', live: true,
    params: [
      { k: 'radius', label: 'Radius', min: 1, max: 64, step: 1, fmt: v => v + ' px' },
      { k: 'keepDetail', label: 'Keep fine detail', min: 0, max: 1, step: 0.01, fmt: f2 },
    ],
    defaults: { radius: 4, keepDetail: 0 },
  },
  terrace: {
    title: 'Terraces', kind: 'filter', live: true,
    params: [
      { k: 'steps', label: 'Steps', min: 2, max: 64, step: 1 },
      { k: 'sharpness', label: 'Sharpness', min: 0, max: 1, step: 0.01, fmt: f2 },
      { k: 'offset', label: 'Offset', min: 0, max: 1, step: 0.01, fmt: f2 },
    ],
    defaults: { steps: 10, sharpness: 0.6, offset: 0 },
  },
  noise: {
    title: 'Add noise', kind: 'filter', live: true,
    params: [
      { k: 'scale', label: 'Scale', min: 1, max: 200, step: 1 },
      { k: 'amount', label: 'Amount', min: 0, max: 0.3, step: 0.002, fmt: v => (v * 100).toFixed(1) + '%' },
      { k: 'detail', label: 'Detail', min: 1, max: 8, step: 1 },
      { k: 'slopeMask', label: 'Only on slopes', min: 0, max: 1, step: 0.01, fmt: f2 },
      { k: 'seed', label: 'Seed', min: 1, max: 99, step: 1 },
    ],
    defaults: { scale: 24, amount: 0.03, detail: 5, slopeMask: 0, seed: 3, kind: 'fbm' },
  },
  falloff: {
    title: 'Edge falloff', kind: 'filter', live: true, note: 'Lowers the edges – turns any terrain into an island or a tileable-looking patch.',
    params: [
      { k: 'width', label: 'Width', min: 0.02, max: 1, step: 0.01, fmt: f2 },
      { k: 'roundness', label: 'Round', min: 0, max: 1, step: 0.01, fmt: f2 },
      { k: 'floor', label: 'Floor height', min: 0, max: 1, step: 0.01, fmt: v => Math.round(v * 100) + '%' },
    ],
    defaults: { width: 0.25, roundness: 0.6, floor: 0 },
  },
  levels: {
    title: 'Levels', kind: 'filter', live: true, note: 'Remap heights: input range → output range, with a curve.',
    params: [
      { k: 'inLo', label: 'Input low', min: 0, max: 1, step: 0.005, fmt: f2 },
      { k: 'inHi', label: 'Input high', min: 0, max: 1, step: 0.005, fmt: f2 },
      { k: 'gamma', label: 'Curve', min: 0.2, max: 4, step: 0.01, fmt: f2 },
      { k: 'outLo', label: 'Output low', min: 0, max: 1, step: 0.005, fmt: f2 },
      { k: 'outHi', label: 'Output high', min: 0, max: 1, step: 0.005, fmt: f2 },
    ],
    defaults: { inLo: 0, inHi: 1, gamma: 1, outLo: 0, outHi: 1 },
  },
  normalize: { title: 'Normalise', kind: 'filter', live: true, params: [], defaults: {} },
  invert: { title: 'Invert', kind: 'filter', live: true, params: [], defaults: {} },
};

let closeProcess: (() => void) | null = null;
export function processOpen() { return !!closeProcess; }
export function cancelProcess() { closeProcess?.(); }

export function openProcess(app: App, id: FilterId) {
  const t = app.t;
  if (!t || app.busy) return;
  closeProcess?.();
  const def = PROCESSES[id];
  const params: Record<string, any> = { ...def.defaults, ...load(`proc.${id}`, {}) };
  const input = t.comp.slice();
  const ctx = { w: t.w, h: t.h, cell: t.cell, range: t.heightRange };
  // preview layer on top, not in the undo history until applied
  const layer = t.addLayer({ name: def.title, kind: def.kind, blend: 'add' });
  const prevActive = t.activeId;
  let hasResult = false, seq = 0, timer = 0;

  const run = async () => {
    const my = ++seq;
    const data = input.slice();
    let out: Float32Array | null;
    if (def.live) {
      try { out = await app.terrainJobs.run<Float32Array>({ cmd: 'filter', id, data, ctx, params }, [data.buffer]); } catch { out = null; }
    } else {
      out = await app.runTerrainJob({ cmd: 'filter', id, data, ctx, params }, def.title, [data.buffer]);
    }
    if (!out || my !== seq || !card.isConnected) return;
    for (let i = 0; i < out.length; i++) layer.data[i] = out[i] - input[i];
    layer.version++;
    hasResult = true;
    app.layersChanged(false);
    card.querySelector<HTMLButtonElement>('[data-act=apply]')!.disabled = false;
    card.querySelector('.proc-state')!.textContent = def.live ? '' : 'Preview – compare with the eye on the layer, or apply';
  };

  const card = $('#process');
  card.innerHTML = `
    <header><h3>${icon(id === 'hydraulic' || id === 'thermal' ? 'erode' : 'wand', 15)} ${def.title}</h3><button class="mini" data-act="cancel" title="Cancel (Esc)">${icon('close', 14)}</button></header>
    ${def.params.map(p => `<label class="srow"><span>${p.label}</span><input type="range" min="${p.min}" max="${p.max}" step="${p.step}" value="${params[p.k]}" data-p="${p.k}"><output>${(p.fmt ?? String)(Number(params[p.k]))}</output></label>`).join('')}
    ${id === 'noise' ? `<div class="srow"><span>Type</span><div class="seg" id="noise-kind">${['fbm', 'ridged', 'billow'].map(k => `<button data-nk="${k}" class="${params.kind === k ? 'on' : ''}">${k === 'fbm' ? 'Smooth' : k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div></div>` : ''}
    ${def.note ? `<p class="note">${def.note}</p>` : ''}
    <p class="proc-state muted small"></p>
    <footer>
      ${def.live ? '' : `<button class="pill-btn" data-act="run">${icon('play', 13)} ${t.w * t.h > 4e6 ? 'Run (may take a while)' : 'Run'}</button>`}
      <span class="spacer"></span>
      <button class="pill-btn" data-act="cancel">Cancel</button>
      <button class="pill-btn primary" data-act="apply" disabled>Apply</button>
    </footer>`;
  card.classList.add('show');
  makeMovable(card, 'header');
  app.layersChanged(false);

  const finish = (apply: boolean) => {
    if (!closeProcess) return;
    closeProcess = null;
    seq++;
    clearTimeout(timer);
    card.classList.remove('show');
    card.innerHTML = '';
    window.removeEventListener('keydown', key, true);
    if (apply && hasResult) {
      const idx = t.layers.indexOf(layer);
      t.activeId = layer.id;
      app.pushOp(def.title, () => { t.layers.splice(t.layers.indexOf(layer), 1); t.activeId = prevActive; }, () => { t.layers.splice(idx, 0, layer); t.activeId = layer.id; }, layer.data.byteLength);
      app.layersChanged();
      toast(`${def.title} added as a layer – its opacity is the amount`);
    } else {
      t.layers.splice(t.layers.indexOf(layer), 1);
      t.activeId = prevActive;
      app.layersChanged(false);
    }
  };
  closeProcess = () => finish(false);
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.overlay-modal.open')) { e.stopPropagation(); finish(false); } };
  window.addEventListener('keydown', key, true);

  card.oninput = e => {
    const inp = e.target as HTMLInputElement, k = inp.dataset.p;
    if (!k) return;
    params[k] = Number(inp.value);
    const p = def.params.find(x => x.k === k)!;
    inp.parentElement!.querySelector('output')!.textContent = (p.fmt ?? String)(params[k]);
    store(`proc.${id}`, params);
    if (def.live) { clearTimeout(timer); timer = window.setTimeout(run, 120); }
    else card.querySelector('.proc-state')!.textContent = hasResult ? 'Settings changed – Run again to update the preview' : '';
  };
  card.onclick = e => {
    const tg = e.target as HTMLElement;
    const nk = tg.closest('[data-nk]') as HTMLElement | null;
    if (nk) { params.kind = nk.dataset.nk; card.querySelectorAll('[data-nk]').forEach(x => x.classList.toggle('on', x === nk)); store(`proc.${id}`, params); void run(); return; }
    const act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'cancel') finish(false);
    if (act === 'apply') finish(true);
    if (act === 'run') void run();
  };
  if (def.live) void run();
  if (!def.params.length) { void run().then(() => finish(true)); }
}

// ---------------------------------------------------------------- Resize
export function openResize(app: App) {
  const t = app.t;
  if (!t) return;
  const m = modal(`
    <header><h2>Resize terrain</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <p class="muted">Resamples every layer. World size stays ${t.worldSize} m, so the texel size changes. Clears undo history and the surface analysis.</p>
    <label class="srow"><span>New size</span><select id="rs-size">${SIZE_PRESETS.map(s => `<option value="${s.size}" ${s.size === Math.max(t.w, t.h) ? 'selected' : ''}>${s.label} px · ${s.note}</option>`).join('')}<option value="custom">Custom…</option></select></label>
    <label class="srow" id="rs-custom" hidden><span>Longest side</span><input type="number" min="16" max="16384" value="${Math.max(t.w, t.h)}" id="rs-n"><i>px</i></label>
    <footer class="modal-foot"><span class="spacer"></span><button class="pill-btn" data-act="close">Cancel</button><button class="primary" data-act="ok" data-default>Resize</button></footer>`);
  const el = m.el;
  el.querySelector('#rs-size')!.addEventListener('change', e => { el.querySelector<HTMLElement>('#rs-custom')!.hidden = (e.target as HTMLSelectElement).value !== 'custom'; });
  el.querySelector('[data-act=ok]')!.addEventListener('click', () => {
    const sel = el.querySelector<HTMLSelectElement>('#rs-size')!.value;
    const L = sel === 'custom' ? Math.round(num(el, '#rs-n')) : Number(sel);
    if (!(L >= 16 && L <= 16384)) { toast('Pick a size between 16 and 16384', 'err'); return; }
    m.close();
    const k = L / Math.max(t.w, t.h), W = t.w >= t.h ? L : Math.round(t.w * k), H = t.h >= t.w ? L : Math.round(t.h * k);
    if (W === t.w && H === t.h) return;
    for (const l of t.layers) { if (!isProcedural(l)) l.data = resample(l.data, t.w, t.h, W, H); l.version++; } // shapes are in metres and node graphs have no heights: nothing to resample
    t.w = W; t.h = H; t.comp = new Float32Array(W * H);
    t.composite();
    app.setTerrain(t, { surface: app.S, surfaces: app.surfaceState() });
    app.scheduleSave();
    toast(`Resized to ${W} × ${H}`);
  });
}

// ---------------------------------------------------------------- Export
export function openExport(app: App) {
  const t = app.t;
  if (!t) return;
  const surfaceOk = !!app.surf.data;
  const saved = load<Partial<ExportConfig>>('exportCfg', {});
  let cfg: ExportConfig = {
    preset: saved.preset ?? 'unreal', outputs: saved.outputs ?? ['png16', 'info'], size: 0,
    base: t.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'terrain',
    rawBigEndian: saved.rawBigEndian ?? false, normalDirectX: saved.normalDirectX ?? false, objStep: saved.objStep ?? 4,
  };
  cfg.size = presetSize(cfg.preset, t);
  const groups = ['Height', 'Mesh & maps', 'Surface'] as const;
  const sizeOpts = () => {
    const opts = [[0, `Same as project (${t.w} × ${t.h})`], ...[505, 1009, 2017, 4033].map(s => [s, `${s} · Unreal`]), ...[513, 1025, 2049, 4097].map(s => [s, `${s} · Unity`]), ...[512, 1024, 2048, 4096].map(s => [s, `${s}`])] as [number, string][];
    return opts.map(([v, l]) => `<option value="${v}" ${cfg.size === v ? 'selected' : ''}>${l}</option>`).join('');
  };
  const m = modal(`
    <header><h2>Export</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <div class="chips" id="ex-presets">${EXPORT_PRESETS.map(p => `<button class="chip${cfg.preset === p.id ? ' on' : ''}" data-preset="${p.id}">${p.label}</button>`).join('')}</div>
    <p class="note" id="ex-note"></p>
    <div class="ex-grid">
      <div class="ex-outputs">${groups.map(g => `<div class="ex-group"><h4>${g}${g === 'Surface' && !surfaceOk ? ' <span class="muted">· run the surface analysis first</span>' : ''}</h4><div class="ex-items">${OUTPUTS.filter(o => o.group === g).map(o => `
        <label class="ex-item${o.surface && !surfaceOk ? ' off' : ''}" title="${esc(o.tip)}"><input type="checkbox" data-o="${o.id}" ${cfg.outputs.includes(o.id) ? 'checked' : ''} ${o.surface && !surfaceOk ? 'disabled' : ''}><span><b>${o.label}</b><small>${esc(o.tip)}</small></span></label>`).join('')}</div></div>`).join('')}</div>
      <div class="ex-side">
        <label class="srow"><span>File name</span><input id="ex-base" value="${esc(cfg.base)}"></label>
        <label class="srow"><span>Resolution</span><select id="ex-size">${sizeOpts()}</select></label>
        <div class="srow"><span>RAW byte order</span><div class="seg" id="ex-endian"><button data-be="0" class="${cfg.rawBigEndian ? '' : 'on'}">Windows</button><button data-be="1" class="${cfg.rawBigEndian ? 'on' : ''}">Mac</button></div></div>
        <div class="srow"><span>Normal map</span><div class="seg" id="ex-nm"><button data-dx="0" class="${cfg.normalDirectX ? '' : 'on'}">OpenGL</button><button data-dx="1" class="${cfg.normalDirectX ? 'on' : ''}">DirectX</button></div></div>
        <label class="srow"><span>Mesh detail</span><select id="ex-obj">${[[1, 'Full'], [2, '½'], [4, '¼'], [8, '⅛'], [16, '1/16']].map(([v, l]) => `<option value="${v}" ${cfg.objStep === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <div class="scale-box" id="ex-scale"></div>
        <div class="path">${icon('folder', 16)}<code id="ex-dest">${app.p.hasExportFolder() ? 'Chosen export folder' : app.p.native ? 'Asks where to save each file' : 'Downloads'}</code><button class="pill-btn" data-act="folder">Choose folder…</button></div>
      </div>
    </div>
    <footer class="modal-foot"><span class="muted small" id="ex-count"></span><span class="spacer"></span><button class="pill-btn" data-act="close">Cancel</button><button class="primary" data-act="go" data-default>${icon('export', 16)} Export</button></footer>`, 'wide');
  const el = m.el;
  const sync = () => {
    const p = EXPORT_PRESETS.find(x => x.id === cfg.preset);
    el.querySelector('#ex-note')!.textContent = p?.note ?? 'Custom selection.';
    const L = cfg.size || Math.max(t.w, t.h), W = t.w >= t.h ? L : Math.round((t.w * L) / t.h), H = t.h >= t.w ? L : Math.round((t.h * L) / t.w);
    const lines = importSettings(t, W, H).split('\r\n');
    const pick = (s: string) => lines.find(l => l.trim().startsWith(s))?.trim() ?? '';
    el.querySelector('#ex-scale')!.innerHTML = `<b>Engine scale at ${W} × ${H}</b><code>Unreal ${esc(pick('Scale X'))}</code><code>Unity ${esc(pick('Terrain Width'))}</code>`;
    const n = cfg.outputs.filter(o => surfaceOk || !OUTPUTS.find(x => x.id === o)!.surface).length;
    el.querySelector('#ex-count')!.textContent = n ? `${n} output${n === 1 ? '' : 's'}` : 'Nothing selected';
    el.querySelector<HTMLButtonElement>('[data-act=go]')!.disabled = !n;
  };
  sync();
  el.addEventListener('click', async e => {
    const tg = e.target as HTMLElement;
    const pr = tg.closest('[data-preset]') as HTMLElement | null;
    if (pr) {
      const p = EXPORT_PRESETS.find(x => x.id === pr.dataset.preset)!;
      cfg.preset = p.id;
      cfg.outputs = p.outputs.slice();
      if (p.id === 'houdini' && !surfaceOk) cfg.outputs = cfg.outputs.filter(o => o !== 'houdini');
      cfg.size = presetSize(p.id, t);
      el.querySelectorAll('[data-preset]').forEach(x => x.classList.toggle('on', x === pr));
      el.querySelectorAll<HTMLInputElement>('[data-o]').forEach(c => (c.checked = cfg.outputs.includes(c.dataset.o as OutputId)));
      el.querySelector<HTMLSelectElement>('#ex-size')!.innerHTML = sizeOpts();
      sync();
      return;
    }
    const seg = tg.closest('#ex-endian button, #ex-nm button') as HTMLElement | null;
    if (seg) {
      seg.parentElement!.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === seg));
      if (seg.dataset.be) cfg.rawBigEndian = seg.dataset.be === '1';
      if (seg.dataset.dx) cfg.normalDirectX = seg.dataset.dx === '1';
      return;
    }
    const act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'folder') {
      const f = await app.p.pickExportFolder();
      if (f) el.querySelector('#ex-dest')!.textContent = f;
    }
    if (act === 'go') {
      cfg.base = (el.querySelector<HTMLInputElement>('#ex-base')!.value.trim() || 'terrain').replace(/[\\/:*?"<>|]+/g, '_');
      if (!app.p.hasExportFolder() && cfg.outputs.length > 2) await app.p.pickExportFolder();
      m.close();
      const preset = EXPORT_PRESETS.find(x => x.id === cfg.preset);
      cfg.summary = `${preset?.label ?? 'Custom'} · ${cfg.outputs.length} file${cfg.outputs.length === 1 ? '' : 's'}`;
      store('exportCfg', cfg);
      app.lastExport = cfg;
      store('lastExport', cfg);
      await doExport(app, cfg);
    }
  });
  el.addEventListener('change', e => {
    const tg = e.target as HTMLInputElement;
    if (tg.dataset.o) {
      cfg.outputs = [...el.querySelectorAll<HTMLInputElement>('[data-o]:checked')].map(c => c.dataset.o as OutputId);
      cfg.preset = 'custom';
      el.querySelectorAll('[data-preset]').forEach(x => x.classList.remove('on'));
    }
    if (tg.id === 'ex-size') cfg.size = Number(tg.value);
    if (tg.id === 'ex-obj') cfg.objStep = Number(tg.value);
    sync();
  });
}

async function doExport(app: App, cfg: ExportConfig) {
  await app.settled(); // the final terrain, not one still waiting for an erosion node
  // surface files come from the full analysis, never from a quick preview
  if (app.surf.preview && cfg.outputs.some(id => OUTPUTS.find(o => o.id === id)?.surface)) {
    await app.analyzeSurface();
    if (app.surf.preview) return; // cancelled
  }
  app.setBusy(true, 'Exporting');
  try {
    const files = await runExport(app, cfg);
    if (files.length) toast(files.length === 1 ? `Wrote ${files[0]}` : `Wrote ${files.length} files`);
  } catch (e: any) {
    if (e?.message !== 'cancelled') toast(`Export failed: ${e?.message ?? e}`, 'err');
  } finally { app.setBusy(false); }
}

export async function quickExport(app: App) {
  if (!app.t) return;
  if (!app.lastExport) { openExport(app); return; }
  const cfg: ExportConfig = { ...app.lastExport, base: app.lastExport.base || 'terrain' };
  if (cfg.preset !== 'custom') cfg.size = presetSize(cfg.preset, app.t) || cfg.size;
  await doExport(app, cfg);
}

// ---------------------------------------------------------------- Settings
export async function openSettings(app: App) {
  const info = await app.p.libraryInfo();
  const theme = load<string>('theme', 'system');
  const q = load('meshQuality', 1024);
  const m = modal(`
    <header><h2>Settings</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <h3>Project library</h3>
    <p class="muted">Every terrain is saved automatically as files in one folder. Put it in Google Drive, Dropbox or OneDrive to sync between computers.</p>
    <div class="path">${icon('folder', 16)}<code>${esc(info.dir)}</code></div>
    ${app.p.native ? `<div class="row"><button class="pill-btn" data-act="pick">${icon('folder', 16)} Choose folder…</button>
      <label class="check"><input type="checkbox" id="migrate" checked> Move existing projects</label></div>` : '<p class="muted small">The browser version keeps projects in this browser. The desktop app saves to a folder.</p>'}
    <h3>Appearance</h3>
    <div class="field"><span>Theme</span><div class="seg" id="theme">${['system', 'light', 'dark'].map(v => `<button data-v="${v}" class="${theme === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div></div>
    <div class="field" title="In the Surface workspace: selecting a layer folds the Surface card, selecting a surface folds the layers, and so does a click on a card's title."><span>Side panel</span><div class="seg" id="autofold">${[[1, 'Fold the other card on select'], [0, 'Fold by hand only']].map(([v, l]) => `<button data-v="${v}" class="${load('autoFold', true) === !!v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <h3>3D view</h3>
    <div class="field"><span>Mesh detail</span><div class="seg" id="mesh">${[[512, 'Fast'], [1024, 'Balanced'], [2048, 'Detailed']].map(([v, l]) => `<button data-v="${v}" class="${q === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <h3>About</h3>
    <p class="muted small">Heightmap Painter · runs entirely on this computer, nothing is uploaded. Source: github.com/monkzoren/HeightmapPainter</p>`);
  const el = m.el;
  el.addEventListener('click', async e => {
    const tg = e.target as HTMLElement;
    const th = tg.closest('#theme [data-v]') as HTMLElement | null;
    if (th) {
      const v = th.dataset.v!;
      store('theme', v);
      if (v === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v;
      el.querySelectorAll('#theme button').forEach(b => b.classList.toggle('on', b === th));
      app.r.draw();
    }
    const af = tg.closest('#autofold [data-v]') as HTMLElement | null;
    if (af) {
      store('autoFold', af.dataset.v === '1');
      el.querySelectorAll('#autofold button').forEach(b => b.classList.toggle('on', b === af));
    }
    const ms = tg.closest('#mesh [data-v]') as HTMLElement | null;
    if (ms) {
      store('meshQuality', Number(ms.dataset.v));
      app.r.setMeshQuality(Number(ms.dataset.v));
      el.querySelectorAll('#mesh button').forEach(b => b.classList.toggle('on', b === ms));
    }
    if ((tg.closest('[data-act]') as HTMLElement | null)?.dataset.act === 'pick') {
      const dir = await app.p.pickFolder();
      if (!dir) return;
      try {
        await app.flush();
        app.projects = await app.p.setLibraryDir(dir, !!el.querySelector<HTMLInputElement>('#migrate')?.checked);
        app.library.refresh();
        m.close();
        toast('Library folder changed');
      } catch (err: any) { toast(String(err?.message ?? err), 'err'); }
    }
  });
}

// ---------------------------------------------------------------- Shortcuts
export function openShortcuts() {
  const rows: [string, string][] = [
    ['H', 'Navigate'], ['B', 'Raise / lower (Alt lowers)'], ['S', 'Smooth'], ['F', 'Flatten (Alt+click picks height)'], ['T', 'Terrace'],
    ['N', 'Noise'], ['E', 'Erode'], ['R', 'Ramp / road'], ['I', 'Pick height'],
    ['[ / ]', 'Brush size'], ['Shift+[ / ]', 'Brush hardness'], ['1 … 9, 0', 'Strength 10 % … 100 %'], ['Alt+wheel', 'Brush size'],
    ['Space+drag', 'Pan (orbit in 3D)'], ['Right-drag', 'Pan'], ['Wheel', 'Zoom'], ['`', '2D / 3D'], ['Shift+1 … 9', 'Display mode'],
    [`${MOD}+0 / ${MOD}+1`, 'Fit / 100 %'], ['Tab', 'Focus mode'],
    [`${MOD}+Z / ${MOD}+Shift+Z`, 'Undo / redo'], [`${MOD}+N`, 'New terrain'], [`${MOD}+O`, 'Open heightmap'],
    [`${MOD}+E`, 'Export'], [`${MOD}+Shift+E`, 'Repeat last export'], [`${MOD}+S`, 'Save now (autosaves anyway)'],
    [`${MOD}+Shift+N`, 'New layer'], [`${MOD}+J`, 'Duplicate layer'], [`${MOD}+H`, 'Projects'],
    ['Surface: S D W K E', 'Silt, debris, flow, bare rock, erase'],
    ['Surface: M', 'Paint where the selected surface shows (Alt paints it out)'],
  ];
  modal(`<header><h2>Keyboard shortcuts</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
    <div class="keys">${rows.map(([k, v]) => `<div><kbd>${esc(k)}</kbd><span>${esc(v)}</span></div>`).join('')}</div>`);
}

export { $$ };
