// The Unreal Engine live-link dialog.

import type { App } from '../app';
import { modal } from './dialogs';
import { icon } from './icons';
import { esc } from './dom';
import { TEXTURES, type TextureKind } from '../link/unreal';
import { APP_EDIT_LAYER, mapOverlaps, readUses, sources, type ReadUse } from '../link/protocol';

/** Shown before a source's name, so "Weight · Debris" and "Colour layer · Debris" read apart when the list is closed. */
const KIND = { Weights: 'Weight', Masks: 'Mask', 'Colour layers': 'Colour layer', Biomes: 'Biome', 'Final colour': 'Final colour', 'Lit colour': 'Lit colour' } as const;

export function openUnreal(app: App) {
  const L = app.link;
  const m = modal('<div id="ue-body"></div>', 'ue');
  const body = m.el.querySelector<HTMLElement>('#ue-body')!;

  const render = () => {
    const s = L.status, ls = L.landscape, busy = !!L.busy;
    const srcs = sources(app.S.model, app.biomeNames), groups = [...new Set(srcs.map(x => x.group))];
    const block = s ? L.sendBlocker() : '', hBlock = s && L.cfg.sendHeights ? L.heightsBlocker() : '', sBlock = s && L.wantsSurface ? L.surfaceBlocker() : '';
    const srcOpts = (sel: string) => (srcs.some(x => x.id === sel) ? '' : '<option value="" selected>Choose…</option>') + groups.map(g =>
      `<optgroup label="${g}">${srcs.filter(x => x.group === g).map(x => `<option value="${x.id}" title="${esc(x.tip)}" ${x.id === sel ? 'selected' : ''}>${KIND[x.group]} · ${esc(x.label)}</option>`).join('')}</optgroup>`).join('');
    const layerOpts = (sel: string) => `<option value="">Don't send</option>` + (ls?.layers ?? []).map(l =>
      `<option value="${esc(l.name)}" ${l.name === sel ? 'selected' : ''} ${l.hasInfo ? '' : 'disabled'}>${esc(l.name)}${l.hasInfo ? '' : ' (no layer info)'}</option>`).join('');
    const uses = readUses(app.S.model), pct = (v: number) => Math.round(v * 100);
    const readRow = (name: string) => {
      const r = L.rule(name), n = esc(name);
      return `<span class="ue-name" title="${n}">${n}</span><span class="muted">→</span>
        <select data-read="${n}" title="How this layer colours the surface"><option value="">Don't read</option>${uses.map(u => `<option value="${u.id}" title="${esc(u.tip)}" ${u.id === r.use ? 'selected' : ''}>${esc(u.label)}</option>`).join('')}</select>
        ${r.use ? `<div class="ue-curve">
          <label title="Weights at or below this count as nothing">Curve from <input type="number" min="0" max="99" data-rk="lo" data-layer="${n}" value="${pct(r.lo)}">%</label>
          <label title="Weights at or above this count as full">to <input type="number" min="1" max="100" data-rk="hi" data-layer="${n}" value="${pct(r.hi)}">%</label>
          ${r.use === 'ramp' ? `<label title="Colour where the layer starts"><input type="color" data-rk="from" data-layer="${n}" value="${esc(r.from)}"></label>
          <label title="Colour where the layer is full">→ <input type="color" data-rk="to" data-layer="${n}" value="${esc(r.to)}"></label>
          <label title="How much of the albedo the ramp covers">Opacity <input type="number" min="0" max="100" data-rk="opacity" data-layer="${n}" value="${pct(r.opacity)}">%</label>` : ''}
        </div>` : ''}`;
    };
    const canRead = !!ls && !!app.t && app.t.w === ls.width && app.t.h === ls.height;
    const missingInfo = ls?.layers.filter(l => !l.hasInfo).length ?? 0;
    body.innerHTML = `
      <header><h2>${icon('cube', 18)} Unreal Engine</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
      <div class="ue-row">
        <label class="kv"><span>Port</span><input type="number" id="ue-port" min="1024" max="65535" value="${L.cfg.port}"></label>
        <button class="pill-btn${s ? '' : ' primary'}" data-act="connect" ${busy ? 'disabled' : ''}>${s ? 'Refresh' : 'Connect'}</button>
        <span class="ue-state ${s ? 'ok' : L.error ? 'err' : ''}">${s ? `Connected · ${esc(s.project)} · UE ${esc(s.engine)}` : L.error ? esc(L.error) : 'Not connected'}</span>
      </div>
      ${!s ? `<p class="note">Enable the <b>Heightmap Painter Link</b> plugin in the Unreal Editor (it starts with the editor on port ${L.cfg.port}), open the level with your landscape, then press Connect.</p>` : !s.landscapes.length ? `<p class="warn">${icon('info', 14)} No landscape in the open level.</p>` : `
      <section class="ue-sec">
        <h4>1 · Heightmap</h4>
        <label class="kv"><span>Landscape</span><select id="ue-ls">${s.landscapes.map(l => `<option value="${esc(l.id)}" ${l.id === ls?.id ? 'selected' : ''}>${esc(l.label)}</option>`).join('')}</select></label>
        ${ls ? `<p class="status">${ls.width} × ${ls.height} · ${(ls.scale.x / 100).toFixed(2)} m per vertex · ${(((Math.max(ls.width, ls.height) - 1) * ls.scale.x) / 100000).toFixed(2)} km${ls.scale.x !== ls.scale.y ? ' · <b class="warn-t">X and Y scale differ; the app uses X</b>' : ''}</p>` : ''}
        <button class="pill-btn" data-act="pull" ${busy || !ls ? 'disabled' : ''}>${icon('import', 14)} ${L.linkedId === ls?.id ? 'Update from Unreal' : 'Pull heightmap'}</button>
        <span class="muted small">${L.linkedId === ls?.id ? 'This project is linked to this landscape.' : 'Opens it as a new project.'}</span>
      </section>
      <section class="ue-sec">
        <h4>2 · Read paint layers <span class="muted small">Unreal → colour here</span></h4>
        ${s.protocol < 2 ? `<p class="note">Reading paint layers needs a newer Heightmap Painter Link plugin. Update it in your Unreal project.</p>` : !ls?.layers.length ? `<p class="muted small">This landscape has no paint layers.</p>` : `
        <div class="ue-read">
          <span class="muted small">Unreal paint layer</span><span></span><span class="muted small">Colours the surface as</span>
          ${ls.layers.map(l => readRow(l.name)).join('')}
        </div>
        <button class="pill-btn" data-act="read" ${busy || !canRead || !L.readLayers.length ? 'disabled' : ''}>${icon('import', 14)} ${L.readComplete && L.readLayers.length ? 'Read again' : 'Read layers'}</button>
        <span class="muted small">${!canRead ? 'Pull the heightmap first.' : !L.readLayers.length ? 'Choose a use for at least one layer.' : L.readComplete ? 'Read. Changes to the curves and colours show at once.' : 'Not read yet.'}</span>`}
      </section>
      <section class="ue-sec">
        <h4>Biome volumes <span class="muted small">Unreal → biomes here</span></h4>
        ${s.protocol < 4 ? `<p class="note">Biome volumes need a newer Heightmap Painter Link plugin. Update it in your Unreal project.</p>` : `
        <p class="muted small">In Unreal, give any actor (a box, a trigger volume) the tag <b>Biome:Name</b>. Its box on the landscape becomes a biome layer here; move or scale it in Unreal and the biome follows. Add the tag <b>BiomeShape:Ellipse</b> for a round one.</p>
        <button class="pill-btn" data-act="volumes" ${busy || L.linkedId !== ls?.id ? 'disabled' : ''}>${icon('import', 14)} Read biome volumes</button>
        <span class="muted small">${L.linkedId !== ls?.id ? 'Pull the heightmap first.' : app.biomes.length ? `${app.biomes.length} biome${app.biomes.length > 1 ? 's' : ''} in this terrain, ${app.biomes.filter(l => l.biome!.volume).length} following a volume. Live keeps them in step.` : 'No biomes yet.'}</span>`}
      </section>
      <section class="ue-sec">
        <h4>3 · Send paint layers <span class="muted small">here → Unreal</span></h4>
        <div class="ue-map">
          <span class="muted small">From the app</span><span></span><span class="muted small">To the Unreal paint layer</span><span></span>
          ${L.cfg.map.map((r, k) => `<select data-src="${k}" title="What the app sends">${srcOpts(r.src)}</select><span class="muted">→</span><select data-map="${k}" title="The paint layer it fills">${layerOpts(r.layer)}</select><button class="icon-btn" data-act="unmap" data-k="${k}" title="Remove this row">${icon('close', 14)}</button>`).join('')}
        </div>
        <button class="pill-btn" data-act="addmap">+ Add a layer</button>
        ${mapOverlaps(L.cfg.map, app.S.model, app.biomeNames) ? `<p class="note">These sources overlap, so the layers add up to more than 1. That suits layers without weight blending; for weight-blended layers send only Weights, or only Colour layers. Final colour channels are meant for three layers without weight blending that a material puts back together as RGB.</p>` : ''}
        ${missingInfo ? `<p class="note">Layers marked "no layer info" need a layer info asset first: in Landscape mode → Paint, press + next to the layer.</p>` : ''}
        <label class="check"><input type="checkbox" id="ue-clear" ${L.cfg.clearOthers ? 'checked' : ''}> Set the other paint layers to 0 (so the weights add up)</label>
        <h4>Textures <span class="muted small">→ /Game/HeightmapPainter/</span></h4>
        <div class="ue-tex">${TEXTURES.map(tx => `<label class="check" title="${esc(tx.tip)}"><input type="checkbox" data-tex="${tx.id}" ${L.cfg.textures.includes(tx.id) ? 'checked' : ''}> ${tx.label}</label>`).join('')}</div>
      </section>
      <section class="ue-sec">
        <h4>4 · Send</h4>
        <label class="check" title="The terrain as it is here becomes the landscape's heights. The app keeps them in an edit layer of its own, on top of your other edit layers, and never changes those."><input type="checkbox" id="ue-heights" ${L.cfg.sendHeights ? 'checked' : ''}> Heightmap <span class="muted small">→ edit layer "${APP_EDIT_LAYER}"</span></label>
        ${hBlock ? `<p class="note">Heightmap: ${esc(hBlock)}</p>` : ''}
        ${sBlock && sBlock !== hBlock ? `<p class="note">Paint layers and textures: ${esc(sBlock)}</p>` : ''}
        ${block && block !== hBlock && block !== sBlock ? `<p class="note">${esc(block)}</p>` : ''}
        <div class="row">
          <button class="primary" data-act="push" ${busy || block ? 'disabled' : ''}>${icon('export', 15)} Send to Unreal</button>
          <label class="check ue-live" title="Re-read the landscape whenever it is edited in Unreal (then re-analyse), and re-send whenever you change the heights or the surface here"><input type="checkbox" id="ue-live" ${L.live ? 'checked' : ''} ${ls ? '' : 'disabled'}> Live</label>
        </div>
        <p class="muted small">Each send is one undo step in Unreal. Save the level and the new textures there to keep them.</p>
      </section>`}
      ${L.busy ? `<p class="status">${esc(L.busy)}…</p>` : ''}`;
    body.querySelectorAll('[data-act=close]').forEach(b => b.addEventListener('click', m.close));
  };

  body.addEventListener('click', e => {
    const a = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    switch (a?.dataset.act) {
      case 'connect': void L.connect(); break;
      case 'pull': void L.pull(); break;
      case 'push': void L.push(); break;
      case 'read': void L.readPaintLayers(); break;
      case 'volumes': void L.readVolumes(); break;
      case 'addmap': {
        // next source that is not in the list yet
        const free = sources(app.S.model, app.biomeNames).find(x => !L.cfg.map.some(r => r.src === x.id));
        L.cfg.map.push({ src: free?.id ?? 'w0', layer: '' });
        L.save(); render(); break;
      }
      case 'unmap': L.cfg.map.splice(Number(a.dataset.k), 1); L.save(); render(); break;
    }
  });
  body.addEventListener('change', e => {
    const el = e.target as HTMLInputElement;
    if (el.id === 'ue-port') { const p = Math.round(Number(el.value)); if (p >= 1024 && p <= 65535) { L.cfg.port = p; L.status = null; } }
    else if (el.id === 'ue-ls') { L.cfg.landscape = el.value; void L.connect(); }
    else if (el.dataset.read !== undefined) {
      L.setRule(el.dataset.read, { use: el.value as ReadUse });
      // read the newly chosen layer if we can; otherwise just show what there is
      if (L.status && L.status.protocol >= 2 && app.t && L.landscape && app.t.w === L.landscape.width && app.t.h === L.landscape.height) void L.readPaintLayers(false);
      else L.applyRead();
      return;
    } else if (el.dataset.rk) {
      const name = el.dataset.layer!, k = el.dataset.rk as 'lo' | 'hi' | 'opacity' | 'from' | 'to', r = L.rule(name);
      if (k === 'from' || k === 'to') L.setRule(name, { [k]: el.value });
      else {
        const v = Math.min(1, Math.max(0, Number(el.value) / 100));
        if (k === 'lo') L.setRule(name, { lo: Math.min(v, 0.99), hi: Math.max(r.hi, Math.min(v, 0.99) + 0.01) });
        else if (k === 'hi') L.setRule(name, { hi: Math.max(v, 0.01), lo: Math.min(r.lo, Math.max(v, 0.01) - 0.01) });
        else L.setRule(name, { opacity: v });
      }
      L.applyRead();
      return;
    }
    else if (el.dataset.src !== undefined) L.cfg.map[Number(el.dataset.src)].src = el.value;
    else if (el.dataset.map !== undefined) L.cfg.map[Number(el.dataset.map)].layer = el.value;
    else if (el.id === 'ue-clear') L.cfg.clearOthers = el.checked;
    else if (el.id === 'ue-heights') L.cfg.sendHeights = el.checked;
    else if (el.dataset.tex) {
      const id = el.dataset.tex as TextureKind;
      L.cfg.textures = el.checked ? [...new Set([...L.cfg.textures, id])] : L.cfg.textures.filter(x => x !== id);
    } else if (el.id === 'ue-live') { L.setLive(el.checked); return; }
    L.save();
    render();
  });
  const prev = L.onChange;
  L.onChange = () => { prev(); render(); };
  m.onClose(() => { L.onChange = prev; });
  render();
  if (!L.status) void L.connect(true);
}
