// The Unreal Engine live-link dialog: a connection line, three tabs (what to pull, what to read
// from Unreal, what to send), and a footer with Send and Live that stays in view.

import type { App } from '../app';
import { modal } from './dialogs';
import { icon } from './icons';
import { esc } from './dom';
import { TEXTURES, type TextureKind, type TileRow } from '../link/unreal';
import { APP_EDIT_LAYER, INDEX_SLOTS, gridRectFor, mapOverlaps, readUses, sources, type ReadUse } from '../link/protocol';

/** Shown before a source's name, so "Weight · Debris" and "Colour layer · Debris" read apart when the list is closed. */
const KIND = { Weights: 'Weight', Masks: 'Mask', 'Colour layers': 'Colour layer', 'Index map': 'One layer', Biomes: 'Biome', 'Final colour': 'Final colour', 'Lit colour': 'Lit colour' } as const;

type Tab = 'land' | 'read' | 'send';
// kept while the app runs, so the dialog reopens where it was
const ui: { tab: Tab; show: 'all' | 'loaded' | 'ticked'; filter: string; port: boolean } = { tab: 'land', show: 'all', filter: '', port: false };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** The tiles drawn on the map: the ones about as large as a typical tile (a level of props can span the world). */
function mapTiles(rows: TileRow[]): { rows: TileRow[]; x: number; y: number; w: number; h: number } | null {
  const withBox = rows.filter(r => r.bounds && r.bounds.w > 0 && r.bounds.h > 0);
  if (withBox.length < 2) return null;
  const sizes = withBox.map(r => Math.max(r.bounds!.w, r.bounds!.h)).sort((a, b) => a - b), mid = sizes[sizes.length >> 1];
  const shown = withBox.filter(r => Math.max(r.bounds!.w, r.bounds!.h) <= mid * 2.5);
  const x = Math.min(...shown.map(r => r.bounds!.x)), y = Math.min(...shown.map(r => r.bounds!.y));
  return { rows: shown, x, y, w: Math.max(...shown.map(r => r.bounds!.x + r.bounds!.w)) - x, h: Math.max(...shown.map(r => r.bounds!.y + r.bounds!.h)) - y };
}

export function openUnreal(app: App) {
  const L = app.link;
  const m = modal('<div id="ue-body"></div>', 'ue');
  const body = m.el.querySelector<HTMLElement>('#ue-body')!;

  const tileState = (r: TileRow) => !r.loaded ? '<span class="ue-st">Not loaded</span>'
    : `<span class="ue-st ${r.dirty ? 'dirty' : 'on'}" title="${r.dirty ? 'Has unsaved changes in Unreal' : 'Loaded in Unreal'}">${r.size ? `${r.size.w} × ${r.size.h}` : 'No landscape'}${r.dirty ? ' · unsaved' : ''}</span>`;

  // ---------------------------------------------------------------- Landscape tab
  const landscapeTab = () => {
    const s = L.status!, busy = !!L.busy, t = app.t, link = L.link;
    const project = !t ? '' : `<div class="ue-card">
        <div><b>${esc(t.title || 'This project')}</b><span class="muted small">${link ? `Pulled from ${link.tiles.length > 1 ? plural(link.tiles.length, 'tile') : esc(link.label)} · ${link.w} × ${link.h}` : 'Not pulled from Unreal'}</span></div>
        ${link ? `<button class="pill-btn" data-act="update" ${busy ? 'disabled' : ''} title="Read its heights from Unreal again. Your layers, paint and colours stay.">${icon('import', 14)} Update from Unreal</button>` : ''}
      </div>
      ${link && L.missingTiles.length ? `<p class="note">${plural(L.missingTiles.length, 'tile')} of this project ${L.missingTiles.length > 1 ? 'are' : 'is'} not loaded in Unreal. ${L.canLoadTiles ? 'Updating or sending loads them first.' : 'Load them in Unreal, then press Refresh.'}</p>` : ''}`;

    if (!L.composition) {
      const ls = L.landscape;
      if (!s.landscapes.length) return `${project}<p class="warn">${icon('info', 14)} No landscape in the level open in Unreal.</p>`;
      return `${project}
        <h4>Landscapes in the open level</h4>
        <div class="ue-list">${s.landscapes.map(l => `<label class="ue-item${l.id === ls?.id ? ' sel' : ''}">
          <input type="radio" name="ue-ls" value="${esc(l.id)}" ${l.id === ls?.id ? 'checked' : ''}>
          <span class="ue-name" title="${esc(l.label)}">${esc(l.label)}</span>
          <span class="ue-st on">${l.width} × ${l.height} · ${(l.scale.x / 100).toFixed(2)} m per vertex · ${(((Math.max(l.width, l.height) - 1) * l.scale.x) / 100000).toFixed(2)} km</span>
        </label>`).join('')}</div>
        ${ls && ls.scale.x !== ls.scale.y ? '<p class="note"><b class="warn-t">X and Y scale differ; the app uses X.</b></p>' : ''}
        <div class="ue-actions">
          <button class="pill-btn primary" data-act="pull" ${busy || !ls ? 'disabled' : ''}>${icon('import', 14)} Pull heightmap</button>
          <span class="muted small">Opens it as a new project, linked to this landscape.</span>
        </div>`;
    }

    // World Composition: every tile of the world, loaded or not
    const rows = L.tiles.slice().sort((a, b) => byName.compare(a.name, b.name)), ticked = new Set(L.cfg.tiles);
    const loaded = rows.filter(r => r.loaded).length, toLoad = rows.filter(r => ticked.has(r.package) && !r.loaded).length;
    const map = mapTiles(rows), inProject = new Set(link?.tiles ?? []);
    const rect = ticked.size && !toLoad ? gridRectFor(s.landscapes, [...ticked]) : null;
    const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
    return `${project}
      <div class="ue-bar">
        <h4>World Composition <span class="muted small">${plural(rows.length, 'tile')} · ${loaded} loaded</span></h4>
        <label class="search small">${icon('search', 14)}<input id="ue-filter" placeholder="Find a tile" value="${esc(ui.filter)}"></label>
      </div>
      ${map ? `<div class="ue-map-wrap"><div class="ue-tilemap" style="aspect-ratio:${map.w} / ${map.h}" title="Click or drag across tiles to tick them">${map.rows.map(r => {
        const b = r.bounds!;
        return `<i data-tile="${esc(r.package)}" class="${r.loaded ? 'on' : ''}${ticked.has(r.package) ? ' sel' : ''}${inProject.has(r.package) ? ' mine' : ''}" title="${esc(r.name)}${r.loaded ? ' · loaded' : ''}" style="left:${pct((b.x - map.x) / map.w)};top:${pct((b.y - map.y) / map.h)};width:${pct(b.w / map.w)};height:${pct(b.h / map.h)}"></i>`;
      }).join('')}</div></div>
      <div class="ue-legend"><span><i class="on"></i>Loaded</span><span><i class="sel"></i>Ticked</span>${inProject.size ? '<span><i class="mine"></i>This project</span>' : ''}<span class="muted">Click or drag on the map to tick tiles</span></div>` : ''}
      <div class="ue-bar">
        <div class="seg">${(['all', 'loaded', 'ticked'] as const).map(k => `<button data-show="${k}" class="${ui.show === k ? 'on' : ''}">${k === 'all' ? 'All' : k === 'loaded' ? `Loaded ${loaded}` : `Ticked ${ticked.size}`}</button>`).join('')}</div>
        <span class="spacer"></span>
        <button class="pill-btn" data-act="tick-loaded" title="Tick the tiles that are loaded in Unreal">Tick loaded</button>
        <button class="pill-btn" data-act="tick-none" ${ticked.size ? '' : 'disabled'}>Clear</button>
      </div>
      <div class="ue-list ue-tiles">${rows.map(r => `<label class="ue-item${ticked.has(r.package) ? ' sel' : ''}" data-row="${esc(r.package)}" data-name="${esc(r.name.toLowerCase())}" data-loaded="${r.loaded ? 1 : 0}">
          <input type="checkbox" data-tile="${esc(r.package)}" ${ticked.has(r.package) ? 'checked' : ''}>
          <span class="ue-name" title="${esc(r.package)}">${esc(r.name)}</span>
          ${r.layer && r.layer !== 'Uncategorized' ? `<span class="ue-tag">${esc(r.layer)}</span>` : ''}${inProject.has(r.package) ? '<span class="ue-tag mine">This project</span>' : ''}
          ${tileState(r)}
        </label>`).join('')}<p class="muted small ue-none" hidden>No tile matches.</p></div>
      <div class="ue-actions">
        <button class="pill-btn primary" data-act="pull" ${busy || !ticked.size || (toLoad > 0 && !L.canLoadTiles) ? 'disabled' : ''}>${icon('import', 14)} Pull ${ticked.size ? plural(ticked.size, 'tile') : 'tiles'}</button>
        <button class="pill-btn" data-act="load" ${busy || !toLoad || !L.canLoadTiles ? 'disabled' : ''} title="Load the ticked tiles in Unreal">Load</button>
        <button class="pill-btn" data-act="unload" ${busy || !rows.some(r => ticked.has(r.package) && r.loaded && !r.fixed) || !L.canLoadTiles ? 'disabled' : ''} title="Unload the ticked tiles in Unreal. Tiles with unsaved changes stay loaded.">Unload</button>
        <span class="muted small">${!ticked.size ? 'Tick the tiles to work on.' : toLoad ? (L.canLoadTiles ? `Pulling loads ${plural(toLoad, 'tile')} in Unreal first.` : 'Load the ticked tiles in Unreal first.') : rect ? `One terrain of ${rect.w} × ${rect.h}.` : 'The ticked tiles have no landscape.'}</span>
      </div>
      ${L.canLoadTiles ? '' : '<p class="note">The Unreal plugin in this project is 0.5.0, which often cannot load tiles. Replace it with the plugin from the latest release, or load the tiles in Unreal\'s World Composition window and press Refresh.</p>'}`;
  };

  // ---------------------------------------------------------------- Read tab
  const readTab = () => {
    const s = L.status!, busy = !!L.busy, layers = L.layers;
    const uses = readUses(app.surfType), pct = (v: number) => Math.round(v * 100);
    const row = (name: string) => {
      const r = L.rule(name), n = esc(name);
      return `<span class="ue-name" title="${n}">${n}</span><span class="muted">→</span>
        <select data-read="${n}" title="How this layer colours the surface"><option value="">Don't read</option>${uses.map(u => `<option value="${u.id}" title="${esc(u.tip)}" ${u.id === r.use ? 'selected' : ''}>${esc(u.label)}</option>`).join('')}</select>
        ${r.use === 'index' ? `<div class="ue-curve">
          ${(r.slots ?? INDEX_SLOTS).map((c, i) => `<label title="Colour of slot ${i}${app.surfType.slots[i] ? `: ${esc(app.surfType.slots[i])}` : ''} (the layer holds ${i} ÷ 4 there)">${i} <input type="color" data-rk="slot${i}" data-layer="${n}" value="${esc(c)}"></label>`).join('')}
          <label title="How much of the albedo the index colours cover">Opacity <input type="number" min="0" max="100" data-rk="opacity" data-layer="${n}" value="${pct(r.opacity)}">%</label>
        </div>` : r.use ? `<div class="ue-curve">
          <label title="Weights at or below this count as nothing">Curve from <input type="number" min="0" max="99" data-rk="lo" data-layer="${n}" value="${pct(r.lo)}">%</label>
          <label title="Weights at or above this count as full">to <input type="number" min="1" max="100" data-rk="hi" data-layer="${n}" value="${pct(r.hi)}">%</label>
          ${r.use === 'ramp' ? `<label title="Colour where the layer starts"><input type="color" data-rk="from" data-layer="${n}" value="${esc(r.from)}"></label>
          <label title="Colour where the layer is full">→ <input type="color" data-rk="to" data-layer="${n}" value="${esc(r.to)}"></label>
          <label title="How much of the albedo the ramp covers">Opacity <input type="number" min="0" max="100" data-rk="opacity" data-layer="${n}" value="${pct(r.opacity)}">%</label>` : ''}
        </div>` : ''}`;
    };
    const following = app.biomes.filter(l => l.biome!.volume).length;
    return `
      <h4>Paint layers <span class="muted small">colour the surface here</span></h4>
      ${s.protocol < 2 ? '<p class="note">Reading paint layers needs a newer Heightmap Painter Link plugin. Update it in your Unreal project.</p>' : !layers.length ? '<p class="muted small">No paint layers on this landscape.</p>' : `
      <div class="ue-read">
        <span class="muted small">Unreal paint layer</span><span></span><span class="muted small">Colours the surface as</span>
        ${layers.map(l => row(l.name)).join('')}
      </div>
      <div class="ue-actions">
        <button class="pill-btn" data-act="read" ${busy || !L.canRead || !L.readLayers.length ? 'disabled' : ''}>${icon('import', 14)} ${L.readComplete && L.readLayers.length ? 'Read again' : 'Read layers'}</button>
        <span class="muted small">${!L.canRead ? 'Pull the heightmap first.' : !L.readLayers.length ? 'Choose a use for at least one layer.' : L.readComplete ? 'Read. Changes to the curves and colours show at once.' : 'Not read yet.'}</span>
      </div>`}
      <h4>Biome volumes <span class="muted small">become biome layers here</span></h4>
      ${s.protocol < 4 ? '<p class="note">Biome volumes need a newer Heightmap Painter Link plugin. Update it in your Unreal project.</p>' : `
      <div class="ue-actions">
        <button class="pill-btn" data-act="volumes" ${busy || !L.linked || !L.pieces.length ? 'disabled' : ''}>${icon('import', 14)} Read biome volumes</button>
        <span class="muted small">${!L.linked ? 'Pull the heightmap first.' : app.biomes.length ? `${plural(app.biomes.length, 'biome')}, ${following} following a volume.` : 'No biomes yet.'}</span>
      </div>
      <details class="ue-help"><summary>How to make one</summary>
        <p class="muted small">In Unreal, give any actor (a box, a trigger volume) the tag <b>Biome:Name</b>. Its box on the landscape becomes a biome layer here; move or scale it in Unreal and the biome follows (Live keeps them in step). Add the tag <b>BiomeShape:Ellipse</b> for a round one.</p>
      </details>`}`;
  };

  // ---------------------------------------------------------------- Send tab
  const sendTab = () => {
    const layers = L.layers, srcs = sources(app.surfType, app.biomeNames), groups = [...new Set(srcs.map(x => x.group))];
    const srcOpts = (sel: string) => (srcs.some(x => x.id === sel) ? '' : '<option value="" selected>Choose…</option>') + groups.map(g =>
      `<optgroup label="${g}">${srcs.filter(x => x.group === g).map(x => `<option value="${x.id}" title="${esc(x.tip)}" ${x.id === sel ? 'selected' : ''}>${KIND[x.group]} · ${esc(x.label)}</option>`).join('')}</optgroup>`).join('');
    const layerOpts = (sel: string) => `<option value="">Don't send</option>` + layers.map(l =>
      `<option value="${esc(l.name)}" ${l.name === sel ? 'selected' : ''} ${l.hasInfo ? '' : 'disabled'}>${esc(l.name)}${l.hasInfo ? '' : ' (no layer info)'}</option>`).join('');
    const hBlock = L.cfg.sendHeights ? L.heightsBlocker() : '', sBlock = L.wantsSurface ? L.surfaceBlocker() : '';
    return `
      <h4>Heightmap</h4>
      <label class="check" title="The terrain as it is here becomes the landscape's heights. The app keeps them in an edit layer of its own, on top of your other edit layers, and never changes those."><input type="checkbox" id="ue-heights" ${L.cfg.sendHeights ? 'checked' : ''}> Send the heights <span class="muted small">→ edit layer "${APP_EDIT_LAYER}"</span></label>
      ${L.hasNeighbours ? `<label class="check sub" title="Near a tile that is not part of this project, height changes ease out, and on the shared border the heights stay exactly as they are in Unreal. Without this, the border to that tile can tear open."><input type="checkbox" id="ue-seams" ${L.cfg.seams ? 'checked' : ''} ${L.cfg.sendHeights ? '' : 'disabled'}> Keep the borders to neighbouring tiles closed</label>` : ''}
      ${hBlock ? `<p class="note">${esc(hBlock)}</p>` : ''}
      <h4>Paint layers</h4>
      <div class="ue-map">
        <span class="muted small">From the app</span><span></span><span class="muted small">To the Unreal paint layer</span><span></span>
        ${L.cfg.map.map((r, k) => `<select data-src="${k}" title="What the app sends">${srcOpts(r.src)}</select><span class="muted">→</span><select data-map="${k}" title="The paint layer it fills">${layerOpts(r.layer)}</select><button class="icon-btn" data-act="unmap" data-k="${k}" title="Remove this row">${icon('close', 14)}</button>`).join('')}
      </div>
      <div class="ue-actions">
        <button class="pill-btn" data-act="addmap">${icon('plus', 14)} Add a layer</button>
        <label class="check" title="So that all the layers add up to 1"><input type="checkbox" id="ue-clear" ${L.cfg.clearOthers ? 'checked' : ''}> Set the other paint layers to 0</label>
      </div>
      ${mapOverlaps(L.cfg.map, app.surfType, app.biomeNames) ? '<p class="note">These sources overlap, so the layers add up to more than 1. That suits layers without weight blending; for weight-blended layers send only Weights, or only Colour layers. Final colour channels are meant for three layers without weight blending that a material puts back together as RGB.</p>' : ''}
      ${layers.some(l => !l.hasInfo) ? `<p class="note">Layers marked "no layer info" need a layer info asset first: in Landscape mode → Paint, press + next to the layer${L.pieces.length > 1 ? ', on every landscape of this project' : ''}.</p>` : ''}
      <h4>Textures <span class="muted small">→ /Game/HeightmapPainter/</span></h4>
      <div class="ue-tex">${TEXTURES.map(tx => `<label class="check" title="${esc(tx.tip)}"><input type="checkbox" data-tex="${tx.id}" ${L.cfg.textures.includes(tx.id) ? 'checked' : ''}> ${tx.label}</label>`).join('')}</div>
      ${sBlock && sBlock !== hBlock ? `<p class="note">Paint layers and textures: ${esc(sBlock)}</p>` : ''}
      <p class="muted small">Each send is one undo step per landscape in Unreal. Save the levels and the new textures there to keep them.</p>`;
  };

  const render = () => {
    const s = L.status, busy = !!L.busy, target = L.target, block = s ? L.sendBlocker() : '';
    // keep the place in the lists across a redraw
    const scroll = ['.ue-pane', '.ue-tiles'].map(q => body.querySelector(q)?.scrollTop ?? 0);
    const tabs: [Tab, string][] = [['land', L.composition ? 'Tiles' : 'Landscape'], ['read', 'Read from Unreal'], ['send', 'Send to Unreal']];
    body.innerHTML = `
      <header>
        <h2>${icon('cube', 18)} Unreal Engine</h2>
        <span class="ue-state ${s ? 'ok' : L.error ? 'err' : ''}"><i></i>${s ? `${esc(s.project)} · UE ${esc(s.engine)}` : 'Not connected'}</span>
        ${s ? `<button class="icon-btn" data-act="connect" title="Refresh: read the level open in Unreal again" ${busy ? 'disabled' : ''}>${icon('refresh', 16)}</button>
        <button class="icon-btn${ui.port ? ' on' : ''}" data-act="port" title="Connection settings">${icon('settings', 16)}</button>` : ''}
        <button class="icon-btn" data-act="close" title="Close">${icon('close')}</button>
      </header>
      ${!s || ui.port ? `<div class="ue-row">
        <label class="kv"><span>Port</span><input type="number" id="ue-port" min="1024" max="65535" value="${L.cfg.port}"></label>
        <button class="pill-btn${s ? '' : ' primary'}" data-act="connect" ${busy ? 'disabled' : ''}>${s ? 'Reconnect' : 'Connect'}</button>
        ${!s && L.error ? `<span class="ue-err">${esc(L.error)}</span>` : ''}
      </div>` : ''}
      ${!s ? `<p class="note">Enable the <b>Heightmap Painter Link</b> plugin in the Unreal Editor (it starts with the editor on port ${L.cfg.port}), open the level with your landscape, then press Connect.</p>` : `
      <nav class="ue-tabs">${tabs.map(([id, label]) => `<button data-tab="${id}" class="${ui.tab === id ? 'on' : ''}">${label}</button>`).join('')}</nav>
      <div class="ue-pane">${ui.tab === 'land' ? landscapeTab() : ui.tab === 'read' ? readTab() : sendTab()}</div>
      <footer class="ue-foot">
        <span class="ue-target" title="${esc(block)}">${L.busy ? `${esc(L.busy)}…` : block ? esc(block) : target ? `To ${esc(target.label)} · ${target.w} × ${target.h}` : ''}</span>
        <label class="check ue-live" title="Re-read the landscape whenever it is edited in Unreal (then re-analyse), and re-send whenever you change the heights or the surface here"><input type="checkbox" id="ue-live" ${L.live ? 'checked' : ''} ${target ? '' : 'disabled'}> Live</label>
        <button class="primary" data-act="push" ${busy || block ? 'disabled' : ''}>${icon('export', 15)} Send to Unreal</button>
      </footer>`}`;
    ['.ue-pane', '.ue-tiles'].forEach((q, k) => { const el = body.querySelector(q); if (el) el.scrollTop = scroll[k]; });
    body.querySelectorAll('[data-act=close]').forEach(b => b.addEventListener('click', m.close));
    applyFilter();
  };

  /** Shows the tile rows that match the filter box and the All / Loaded / Ticked switch. */
  const applyFilter = () => {
    const q = ui.filter.trim().toLowerCase(), ticked = new Set(L.cfg.tiles);
    let shown = 0;
    body.querySelectorAll<HTMLElement>('.ue-tiles .ue-item').forEach(el => {
      const ok = (!q || el.dataset.name!.includes(q)) && (ui.show === 'all' || (ui.show === 'loaded' ? el.dataset.loaded === '1' : ticked.has(el.dataset.row!)));
      el.hidden = !ok;
      if (ok) shown++;
    });
    const none = body.querySelector<HTMLElement>('.ue-none');
    if (none) none.hidden = shown > 0;
  };

  const tick = (pkg: string, on: boolean) => {
    const c = L.cfg;
    c.tiles = on ? [...new Set([...c.tiles, pkg])] : c.tiles.filter(p => p !== pkg);
  };

  // painting ticks across the map: the first tile decides whether the drag ticks or unticks
  let paint: boolean | null = null;
  const paintAt = (e: PointerEvent) => {
    const el = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('.ue-tilemap i');
    if (!el || !body.contains(el)) return;
    const pkg = el.dataset.tile!;
    paint ??= !L.cfg.tiles.includes(pkg);
    tick(pkg, paint);
    el.classList.toggle('sel', paint);
  };
  body.addEventListener('pointerdown', e => {
    if (!(e.target as HTMLElement).closest('.ue-tilemap') || e.button !== 0) return;
    e.preventDefault();
    paint = null;
    paintAt(e);
    const move = (ev: PointerEvent) => paintAt(ev);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      paint = null;
      L.save();
      render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  body.addEventListener('click', e => {
    const el = e.target as HTMLElement, tab = el.closest<HTMLElement>('[data-tab]'), show = el.closest<HTMLElement>('[data-show]');
    if (tab) { ui.tab = tab.dataset.tab as Tab; render(); body.querySelector('.ue-pane')!.scrollTop = 0; return; }
    if (show) { ui.show = show.dataset.show as typeof ui.show; render(); return; }
    const a = el.closest<HTMLElement>('[data-act]'), ticked = new Set(L.cfg.tiles);
    switch (a?.dataset.act) {
      case 'connect': void L.connect(); break;
      case 'port': ui.port = !ui.port; render(); break;
      case 'pull': void L.pullSelection(); break;
      case 'update': void L.pull(); break;
      case 'push': void L.push(); break;
      case 'read': void L.readPaintLayers(); break;
      case 'volumes': void L.readVolumes(); break;
      case 'load': void L.setTiles(L.tiles.filter(r => ticked.has(r.package) && !r.loaded).map(r => r.package)); break;
      case 'unload': void L.setTiles([], L.tiles.filter(r => ticked.has(r.package) && r.loaded && !r.fixed).map(r => r.package)); break;
      case 'tick-loaded': L.cfg.tiles = L.tiles.filter(r => r.loaded && r.size).map(r => r.package); L.save(); render(); break;
      case 'tick-none': L.cfg.tiles = []; L.save(); render(); break;
      case 'addmap': {
        // next source that is not in the list yet
        const free = sources(app.surfType, app.biomeNames).find(x => !L.cfg.map.some(r => r.src === x.id));
        L.cfg.map.push({ src: free?.id ?? 'w0', layer: '' });
        L.save(); render(); break;
      }
      case 'unmap': L.cfg.map.splice(Number(a.dataset.k), 1); L.save(); render(); break;
    }
  });
  body.addEventListener('input', e => {
    const el = e.target as HTMLInputElement;
    if (el.id === 'ue-filter') { ui.filter = el.value; applyFilter(); }
  });
  body.addEventListener('change', e => {
    const el = e.target as HTMLInputElement;
    if (el.id === 'ue-filter') return;
    if (el.id === 'ue-port') { const p = Math.round(Number(el.value)); if (p >= 1024 && p <= 65535) { L.cfg.port = p; L.status = null; } }
    else if (el.name === 'ue-ls') { L.cfg.landscape = el.value; void L.connect(); }
    else if (el.dataset.tile !== undefined) tick(el.dataset.tile, el.checked);
    else if (el.dataset.read !== undefined) {
      const use = el.value as ReadUse, look = app.look.colors;
      // an index layer starts in the colours the surface has for its slots
      L.setRule(el.dataset.read, use === 'index' && !L.rule(el.dataset.read).slots ? { use, slots: look?.length === 5 ? look.slice() : INDEX_SLOTS.slice() } : { use });
      // read the newly chosen layer if we can; otherwise just show what there is
      if (L.status && L.status.protocol >= 2 && L.canRead) void L.readPaintLayers(false);
      else L.applyRead();
      return;
    } else if (el.dataset.rk) {
      const name = el.dataset.layer!, k = el.dataset.rk as string, r = L.rule(name);
      if (k.startsWith('slot')) { const sl = (r.slots ?? INDEX_SLOTS).slice(); sl[Number(k.slice(4))] = el.value; L.setRule(name, { slots: sl }); }
      else if (k === 'from' || k === 'to') L.setRule(name, { [k]: el.value });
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
    else if (el.id === 'ue-seams') L.cfg.seams = el.checked;
    else if (el.dataset.tex) {
      const id = el.dataset.tex as TextureKind;
      L.cfg.textures = el.checked ? [...new Set([...L.cfg.textures, id])] : L.cfg.textures.filter(x => x !== id);
    } else if (el.id === 'ue-live') { L.setLive(el.checked); return; }
    L.save();
    render();
  });
  const prev = L.onChange;
  // a redraw would take the box being typed in away: wait until it is left
  L.onChange = () => { prev(); if (!body.contains(document.activeElement) || !(document.activeElement as HTMLElement).matches('#ue-filter')) render(); };
  m.onClose(() => { L.onChange = prev; });
  render();
  if (!L.status) void L.connect(true);
}
