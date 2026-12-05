import type { App } from '../app';
import { BLENDS, type Layer, type LayerKind, type Terrain } from '../core/terrain';
import { armDraw, drawArmed, pointAt, selectPoint, selectedPoint } from './gizmo';
import { MIN_BIOME_BLEND, NO_SCALES, PROFILES, PT_HEIGHT, PT_WIDTH, SHAPE_FX, SHAPE_PRESETS, linePoints, newBiome, pointScales, setPointScale, withPointScales, type Biome, type Shape } from '../core/shapes';
import { DEFAULT_SURFACE, LOOKS, LOOK_KEYS, SURFACE_SECTIONS, lookOf, matchColours, normaliseLook, DEFAULT_COLORS, DEFAULT_TINTS, type SurfaceLayer, type SurfaceSettings } from '../core/surface';
import { SURFACE_TYPES, colourValue, compileType, controlsOf, setColour, setSlider, copyType, freeName, isBuiltIn, newTypeId, readTypeFile, setType, sliderValue, typeFile } from '../core/surftype';
import { icon } from './icons';
import { openResize, PROCESSES } from './dialogs';
import { $, esc, popup, toast } from './dom';
import { openNodeEditor } from './nodes';

const KIND_ICON: Record<LayerKind, string> = {
  base: 'mountain', sculpt: 'raise', generator: 'dice', erosion: 'erode', filter: 'wand', import: 'image', shape: 'ellipse', graph: 'merge',
};

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** A section that folds away under its title and remembers whether it was open. `key` names it in the stored settings. */
const fold = (app: App, key: string, open: boolean, title: string, body: string, cls = 'sec') =>
  `<details class="${cls}" data-fold="${key}" ${app.isOpen(key, open) ? 'open' : ''}><summary>${title}</summary>${body}</details>`;

// ---------------------------------------------------------------- Layers
export function renderLayers(list: HTMLElement, app: App) {
  const t = app.t;
  const props = $('#layer-props');
  if (!t) { list.innerHTML = '<li class="empty">No terrain open</li>'; props.innerHTML = ''; return; }
  list.innerHTML = [...t.layers].reverse().map(l => `
    <li class="layer${l.id === t.activeId ? ' sel' : ''}${l.visible ? '' : ' hidden'}" data-id="${l.id}">
      <span class="licon">${icon(KIND_ICON[l.kind] ?? 'layers', 16)}</span>
      <span class="lname" title="Double-click to rename">${esc(l.name)}</span>
      <span class="lmeta">${l.blend === 'add' ? '' : BLENDS.find(b => b.id === l.blend)!.label + ' '}${l.opacity < 1 ? pct(l.opacity) : ''}</span>
      <button class="mini${l.locked ? ' on' : ' off'}" data-act="lock" title="${l.locked ? 'Unlock' : 'Lock'}">${icon(l.locked ? 'lock' : 'unlock', 15)}</button>
      <button class="mini${l.visible ? '' : ' off'}" data-act="vis" title="${l.visible ? 'Hide' : 'Show'}">${icon(l.visible ? 'eye' : 'eyeOff', 15)}</button>
    </li>`).join('');
  const a = t.active;
  $('#layers-sub').textContent = a ? `· ${a.name}` : '';
  const focused = props.contains(document.activeElement);
  if (!a) { props.innerHTML = ''; return; }
  // don't rebuild under the user's pointer, unless the layer became another kind of shape or another of its points is selected (the settings differ)
  const key = a.id + (a.shape ? `:${a.shape.kind}:${selectedPoint(app)}` : '');
  if (focused && props.dataset.id === key) return;
  const top = props.dataset.id === key ? props.scrollTop : 0;
  props.dataset.id = key;
  const s = a.shape;
  queueMicrotask(() => { props.scrollTop = top; });
  props.innerHTML = `
    ${s?.mode === 'set' ? '' : `<div class="seg blend-seg" title="How this layer combines with the layers below">
      ${BLENDS.map(b => `<button data-blend="${b.id}" class="${a.blend === b.id ? 'on' : ''}" title="${b.tip}">${b.label}</button>`).join('')}
    </div>`}
    <label class="slider"><span>Opacity</span><input type="range" min="0" max="1" step="0.01" value="${a.opacity}" data-k="opacity"><output>${pct(a.opacity)}</output></label>
    ${s ? shapeProps(s, t, a, app) : ''}
    ${a.graph ? `<div class="shape-props"><div class="row"><button class="pill-btn primary" data-act="nodes">${icon('merge', 13)} Edit nodes…</button>
      <button class="pill-btn" data-act="rasterise" title="Turns the result into stored heights you can sculpt on and merge. The nodes are gone after that.">Rasterise</button></div>
      <p class="muted small">This layer is made from the terrain below it by a node graph: ${a.graph.nodes.length} node${a.graph.nodes.length === 1 ? '' : 's'}.</p></div>` : ''}`;
}

const metres = (v: number) => `${Math.abs(v) >= 100 ? Math.round(v) : v.toFixed(1)} m`;
/** Settings of a shape layer. Sizes are in metres; the ranges follow the terrain. */
const SHAPE_SLIDERS: { k: keyof Shape; label: string; tip: string; only?: (s: Shape) => boolean; /** Shown instead of the plain slider for the same setting when the layer is a biome. */ biome?: boolean; range: (s: Shape, t: Terrain) => [number, number, number]; fmt?: (v: number) => string }[] = [
  { k: 'amount', label: 'Height', tip: 'Raise by this much; negative lowers', only: s => s.mode === 'add', range: (_s, t) => [-t.heightRange, t.heightRange, 0.5] },
  { k: 'amount', label: 'Level', tip: 'The height the ground is pulled to', only: s => s.mode === 'set', range: (_s, t) => [0, t.heightRange, 0.5] },
  { k: 'rx', label: 'Length', tip: 'Size along the shape', only: s => s.kind === 'ellipse' || s.kind === 'rect', range: (_s, t) => [t.cell, t.worldSize / 2, t.cell / 2], fmt: v => metres(v * 2) },
  { k: 'ry', label: 'Width', tip: 'Size across the shape', only: s => s.kind === 'ellipse' || s.kind === 'rect', range: (_s, t) => [t.cell, t.worldSize / 2, t.cell / 2], fmt: v => metres(v * 2) },
  { k: 'rx', label: 'Width', tip: 'Width of the flat top of the ridge', only: s => s.kind === 'line', range: (_s, t) => [0, t.worldSize / 4, t.cell / 2], fmt: v => metres(v * 2) },
  { k: 'rot', label: 'Turn', tip: 'Rotation', only: s => s.kind === 'ellipse' || s.kind === 'rect', range: () => [-180, 180, 1], fmt: v => `${Math.round(v)}°` },
  { k: 'falloff', label: 'Falloff', tip: 'How far the shape fades into the ground around it', range: (_s, t) => [0, t.worldSize / 2, t.cell / 2] },
  // a biome's falloff is where it blends into its neighbours: it has a minimum, so biomes never meet in a hard line
  { k: 'falloff', label: 'Blend', tip: 'Width of the band where this biome fades into the ground and into neighbouring biomes', biome: true, range: (_s, t) => [MIN_BIOME_BLEND * t.cell, t.worldSize / 2, t.cell / 2] },
  { k: 'rough', label: 'Rough', tip: 'Breaks up the outline so it does not look drawn', range: () => [0, 1, 0.01], fmt: v => v.toFixed(2) },
  { k: 'roughScale', label: 'Grain', tip: 'Size of the irregularities', only: s => s.rough > 0, range: (_s, t) => [t.cell * 2, t.worldSize / 4, t.cell] },
  { k: 'seed', label: 'Seed', tip: 'A different irregular outline', only: s => s.rough > 0, range: () => [1, 99, 1], fmt: v => String(v) },
];

const BIOME_USES: [Biome['use'], string][] = [['', 'No colour'], ['ramp', 'Its own colour'], ['silt', 'Silt / sand'], ['debris', 'Debris'], ['flow', 'Water / flow'], ['rock', 'Bare rock']];
/** The biome part of a shape layer: whether it is one, and how its area colours the surface. */
function biomeProps(l: Layer): string {
  const b = l.biome;
  return `<label class="check" title="A biome's area can colour the surface, be sent to Unreal as a paint layer, and follow a tagged volume in Unreal"><input type="checkbox" data-biome ${b ? 'checked' : ''}> Biome${b?.volume ? ' <span class="muted small">· follows a volume in Unreal</span>' : ''}</label>
    ${b ? `<label class="slider" title="How this biome's area colours the surface (Surface workspace, Albedo view)"><span>Colour</span><select data-buse>${BIOME_USES.map(([id, label]) => `<option value="${id}" ${b.use === id ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      ${b.use === 'ramp' ? `<div class="row"><label title="Colour at the edge of the biome"><input type="color" data-bk="from" value="${esc(b.from)}"></label><span class="muted">→</span><label title="Colour in the middle of the biome"><input type="color" data-bk="to" value="${esc(b.to)}"></label>
        <label class="slider grow" title="How much of the ground colour it covers"><span>Cover</span><input type="range" min="0" max="1" step="0.01" value="${b.opacity}" data-bk="opacity"><output>${pct(b.opacity)}</output></label></div>` : ''}` : ''}`;
}

/** The settings of the selected point of a line: its own width and height, as a share of the line's; for a line that levels, its own level. */
function pointProps(s: Shape, i: number, t: Terrain, app: App): string {
  const sc = pointScales(s), n = linePoints(s), set = s.mode === 'set', own = sc.w[i] !== 1 || (s.mode === 'add' && sc.h[i] !== 1) || (set && sc.l[i] !== 0);
  const lv = Math.min(t.heightRange, Math.max(0, s.amount + sc.l[i]));
  const row = (k: 'w' | 'h', label: string, lim: [number, number], tip: string) =>
    `<label class="slider" title="${tip}"><span>${label}</span><input type="range" min="${lim[0]}" max="${lim[1]}" step="0.01" value="${sc[k][i]}" data-pk="${k}"><output>${pct(sc[k][i])}</output></label>`;
  return fold(app, 'point', true, `${i === 0 ? 'Start point' : i === n - 1 ? 'End point' : `Point ${i + 1} of ${n}`} <span class="muted small">· its own size</span>`, `<div class="fold-body">
      ${s.mode === 'add' ? row('h', 'Height', PT_HEIGHT, 'How high the line is at this point, as a share of its Height. 0% brings it down to the ground here.') : ''}
      ${set ? `<label class="slider" title="The height the ground is pulled to at this point. Between the points the level runs smoothly from one to the next: a road that slopes. The line's own Level moves all of them."><span>Level</span><input type="range" min="0" max="${t.heightRange}" step="0.5" value="${lv}" data-pk="l"><output>${metres(lv)}</output></label>
      <div class="row"><button class="pill-btn" data-act="ptground" title="This point takes the height of the ground under it">To ground</button>
        <button class="pill-btn" data-act="ptgroundall" title="Every point takes the height of the ground under it: the line follows the terrain from point to point">All to ground</button></div>` : ''}
      ${row('w', 'Width', PT_WIDTH, 'How wide the line is at this point, as a share of its Width and its falloff. Also the handle on the dashed outline beside the point.')}
      <div class="row"><button class="pill-btn" data-act="ptreset" ${own ? '' : 'disabled'} title="This point follows the line's own settings again">Reset point</button>
        <button class="pill-btn" data-act="ptall" ${s.pw || s.ph || s.pl ? '' : 'disabled'} title="Every point follows the line's own settings again">Reset all</button>
        <button class="pill-btn" data-act="ptdone" title="Stop showing this point (Esc)">Done</button></div>
    </div>`);
}

function shapeProps(s: Shape, t: Terrain, a: Layer, app: App): string {
  const own = app.surfaceOfShape(a), pt = s.kind === 'line' ? selectedPoint(app) : -1;
  return `<div class="shape-props">
    ${pt >= 0 ? pointProps(s, pt, t, app) : ''}
    ${fold(app, 'shape', true, `Shape <span class="muted small">· ${s.mode === 'add' ? 'raise' : s.mode === 'set' ? 'level' : 'effect'}</span>`, `<div class="fold-body">
    <div class="seg" title="What the shape does to the ground">
      <button data-smode="add" class="${s.mode === 'add' ? 'on' : ''}" title="Adds its height to the ground (negative lowers it)">Raise</button>
      <button data-smode="set" class="${s.mode === 'set' ? 'on' : ''}" title="Pulls the ground to one height: building sites, lake beds, roads">Level</button>
      <button data-smode="fx" class="${s.mode === 'fx' ? 'on' : ''}" title="Applies a process (noise, terraces, smoothing) to the ground inside the shape only">Effect</button>
    </div>
    ${s.mode === 'fx' && s.fx ? `<label class="slider" title="What happens to the ground inside the shape"><span>Effect</span><select data-fxop>${SHAPE_FX.map(id => `<option value="${id}" ${s.fx!.op === id ? 'selected' : ''}>${PROCESSES[id].title}</option>`).join('')}</select></label>
      ${PROCESSES[s.fx.op].params.map(d => { const v = Number(s.fx!.params[d.k]); return `<label class="slider"><span>${d.label}</span><input type="range" min="${d.min}" max="${d.max}" step="${d.step}" value="${v}" data-fxk="${d.k}"><output>${(d.fmt ?? String)(v)}</output></label>`; }).join('')}` : ''}
    ${SHAPE_SLIDERS.filter(d => (!d.only || d.only(s)) && (d.k !== 'falloff' || !!d.biome === !!a.biome)).map(d => {
      const [min, max, step] = d.range(s, t), v = Math.max(min, s[d.k] as number);
      return `<label class="slider" title="${d.tip}"><span>${d.label}</span><input type="range" min="${min}" max="${max}" step="${step}" value="${v}" data-sk="${d.k}"><output>${(d.fmt ?? metres)(v)}</output></label>`;
    }).join('')}
    <div class="seg wrap" title="How the shape fades across its falloff">
      ${PROFILES.map(p => `<button data-sprofile="${p.id}" class="${s.profile === p.id ? 'on' : ''}" title="${p.tip}">${p.label}</button>`).join('')}
    </div></div>`)}
    ${fold(app, 'biome', true, `Biome and surface${a.biome || own ? ` <span class="muted small">· ${[a.biome ? 'biome' : '', own ? esc(own.name) : ''].filter(Boolean).join(', ')}</span>` : ''}`, `<div class="fold-body">
    ${biomeProps(a)}
    <label class="slider" title="Give this shape's area a surface of its own: other colours and materials than the ground around it. Edit it in the Surface workspace."><span>Surface</span><select data-ssurf>
      <option value="">Same as around it</option>${app.surfaces.map(x => `<option value="${x.id}" ${own === x ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="@new">New surface…</option></select></label></div>`)}
    <div class="row"><button class="pill-btn${drawArmed() ? ' on' : ''}" data-act="drawpath" title="${s.kind === 'line' ? 'Draw the path of the line freehand: drag across the terrain and the line follows your stroke as a smooth curve' : 'Draw the outline freehand: drag a loop on the terrain and the shape takes that outline, as a smooth curve you can still adjust'}">${icon('line', 13)} ${s.kind === 'line' ? 'Draw path' : 'Draw outline'}</button>
      <button class="pill-btn" data-act="rasterise" title="Turns the shape into stored heights you can sculpt on and merge. It can no longer be moved.">Rasterise</button></div>
    <p class="muted small">${s.kind === 'line' ? 'Drag the line on the terrain to bend it, its points to move them; double-click a point to remove it. ' + (s.mode === 'set' ? 'Click a point to give it a width and a level of its own: a road that slopes.' : 'Click a point to give it a width and height of its own.') : s.kind === 'poly' ? 'Drag the points on the terrain to reshape the outline, the outline itself to add a point; double-click a point to remove it.' : 'Drag the handles on the terrain to move and size it, or draw its outline.'}</p>
  </div>`;
}

export function bindLayers(list: HTMLElement, app: App) {
  const layer = (id: string) => app.t?.layers.find(l => l.id === id);
  list.addEventListener('click', e => {
    const tg = e.target as HTMLElement, li = tg.closest('.layer') as HTMLElement | null;
    if (!li || !app.t) return;
    const l = layer(li.dataset.id!);
    if (!l) return;
    const act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'vis') { app.setLayerProps(l, { visible: !l.visible }, l.visible ? 'Hide layer' : 'Show layer'); return; }
    if (act === 'lock') { l.locked = !l.locked; app.refreshPanels(); app.scheduleSave(); return; }
    app.t.activeId = l.id;
    app.focusCard('layers');
    app.refreshPanels();
    app.scheduleSave();
  });
  list.addEventListener('dblclick', e => {
    const name = (e.target as HTMLElement).closest('.lname') as HTMLElement | null;
    const li = name?.closest('.layer') as HTMLElement | null;
    const l = li && layer(li.dataset.id!);
    if (!name || !l) return;
    const input = document.createElement('input');
    input.className = 'rename';
    input.value = l.name;
    name.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (save && v && v !== l.name) app.setLayerProps(l, { name: v }, 'Rename layer');
      else app.refreshPanels();
    };
    input.addEventListener('keydown', ev => { ev.stopPropagation(); if (ev.key === 'Enter') finish(true); if (ev.key === 'Escape') finish(false); });
    input.addEventListener('blur', () => finish(true));
  });
  enableReorder(list, (dragId, targetId, above) => {
    const t = app.t!, l = layer(dragId), target = layer(targetId);
    if (!l || !target) return;
    // the list is shown top-first, so "above" in the list means a higher index
    const without = t.layers.filter(x => x !== l);
    let to = without.indexOf(target) + (above ? 1 : 0);
    to = Math.max(0, Math.min(without.length, to));
    app.moveLayer(l, to);
  });

  // header actions
  $('.layers-card header').addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('[data-lact]') as HTMLElement | null;
    const t = app.t;
    if (!b || !t) return;
    const a = t.active;
    switch (b.dataset.lact) {
      case 'add': app.addLayer({ name: 'Sculpt', kind: 'sculpt' }); break;
      case 'shape': {
        const m = $('#shape-menu');
        m.innerHTML = `<div class="menu-label">Add a shape</div>` + SHAPE_PRESETS.map(p =>
          `<button class="menu-item" data-shape="${p.id}">${icon(p.icon, 16)}<span>${p.label}<small>${p.tip}</small></span></button>`).join('') +
          `<div class="menu-sep"></div><button class="menu-item" data-shape="@graph">${icon('merge', 16)}<span>Node graph<small>Wire up processes, masks and mixes on the terrain below</small></span></button>`;
        m.onclick = ev => {
          const it = (ev.target as HTMLElement).closest('[data-shape]') as HTMLElement | null;
          if (!it) return;
          m.classList.remove('open');
          if (it.dataset.shape === '@graph') app.addGraphLayer(); else app.addShape(it.dataset.shape!);
        };
        popup(m, b);
        break;
      }
      case 'dup': if (a) app.duplicateLayer(a); break;
      case 'merge': if (a) app.mergeDown(a); break;
      case 'del': if (a) app.deleteLayer(a); break;
    }
  });

  // properties of the active layer
  const props = $('#layer-props');
  let startOpacity: number | null = null;
  props.addEventListener('click', e => {
    const tg = e.target as HTMLElement, b = tg.closest('[data-blend]') as HTMLElement | null;
    const a = app.t?.active;
    if (b && a && a.blend !== b.dataset.blend) app.setLayerProps(a, { blend: b.dataset.blend as Layer['blend'] }, 'Blend mode');
    if (!a?.shape) return;
    if (tg.closest('[data-act=drawpath]')) { armDraw(app); return; }
    // the selected point of a line
    const pact = (tg.closest('[data-act^=pt]') as HTMLElement | null)?.dataset.act, pi = selectedPoint(app);
    if (pact === 'ptdone') { selectPoint(app, -1); return; }
    if (pact === 'ptground' || pact === 'ptgroundall') {
      // the ground as it is without this layer, at each point
      const t = app.t!, before = a.shape, sc = pointScales(before), g = t.compositeBelow(a);
      const ground = (i: number) => { const [x, y] = pointAt(before, i), tx = Math.min(t.w - 1, Math.max(0, Math.round(x / t.cell))), ty = Math.min(t.h - 1, Math.max(0, Math.round(y / t.cell))); return g[ty * t.w + tx] * t.heightRange; };
      for (let i = 0; i < sc.l.length; i++) if (pact === 'ptgroundall' || i === pi) sc.l[i] = Math.round((ground(i) - before.amount) * 10) / 10;
      app.editShape(a, withPointScales(before, sc));
      app.commitShape(a, before, 'Level to ground');
      props.dataset.id = '';
      app.refreshPanels();
      return;
    }
    if (pact === 'ptreset' || pact === 'ptall') {
      const before = a.shape, sc = pointScales(before);
      if (pact === 'ptreset' && pi >= 0) { sc.w[pi] = 1; sc.h[pi] = 1; sc.l[pi] = 0; }
      app.editShape(a, withPointScales(before, pact === 'ptall' ? NO_SCALES : sc));
      app.commitShape(a, before, pact === 'ptall' ? 'Reset points' : 'Reset point');
      props.dataset.id = '';
      app.refreshPanels();
      return;
    }
    // shape settings that are buttons: one undo step each
    const mode = (tg.closest('[data-smode]') as HTMLElement | null)?.dataset.smode as Shape['mode'] | undefined;
    const profile = (tg.closest('[data-sprofile]') as HTMLElement | null)?.dataset.sprofile as Shape['profile'] | undefined;
    if (mode && mode !== a.shape.mode) {
      const t = app.t!, before = a.shape;
      // switching keeps the shape meaningful: a level starts at the ground under it, a raise at a tenth of the range
      const amount = mode === 'set' ? Math.round(t.sample(before.x / t.cell, before.y / t.cell) * t.heightRange) : mode === 'add' ? Math.round(t.heightRange * 0.1) : before.amount;
      const fx = mode === 'fx' ? before.fx ?? { op: 'noise', params: { ...PROCESSES.noise.defaults } } : before.fx;
      app.editShape(a, { ...before, mode, amount, fx });
      app.commitShape(a, before, 'Shape mode');
      props.dataset.id = '';
      app.refreshPanels();
    } else if (profile && profile !== a.shape.profile) {
      const before = a.shape;
      app.editShape(a, { ...before, profile });
      app.commitShape(a, before, 'Shape profile');
      props.dataset.id = '';
      app.refreshPanels();
    } else if (tg.closest('[data-act=rasterise]')) app.rasteriseLayer(a);
  });
  props.addEventListener('click', e => {
    const a = app.t?.active, tg = e.target as HTMLElement;
    if (!a?.graph) return;
    if (tg.closest('[data-act=nodes]')) openNodeEditor(app, a);
    else if (tg.closest('[data-act=rasterise]')) app.rasteriseLayer(a);
  });
  let startShape: Shape | null = null;
  // the width and height of the selected point of a line
  props.addEventListener('input', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active, k = el.dataset.pk as 'w' | 'h' | 'l' | undefined, i = selectedPoint(app);
    if (!a?.shape || !k || i < 0) return;
    startShape ??= a.shape;
    // a point's level is shown as a height, and kept as how far it is from the line's own level
    app.editShape(a, setPointScale(a.shape, k, i, k === 'l' ? Math.round((Number(el.value) - a.shape.amount) * 10) / 10 : Number(el.value)));
    el.parentElement!.querySelector('output')!.textContent = k === 'l' ? metres(Number(el.value)) : pct(Number(el.value));
  });
  props.addEventListener('change', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active;
    if (!a?.shape || !el.dataset.pk || !startShape) return;
    const before = startShape;
    startShape = null;
    app.commitShape(a, before, el.dataset.pk === 'w' ? 'Point width' : el.dataset.pk === 'l' ? 'Point level' : 'Point height');
    // the reset buttons follow
    el.blur(); props.dataset.id = ''; app.refreshPanels();
  });
  props.addEventListener('input', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active, k = el.dataset.sk as keyof Shape | undefined;
    if (!a?.shape || !k) return;
    startShape ??= a.shape;
    app.editShape(a, { ...a.shape, [k]: Number(el.value) });
    const d = SHAPE_SLIDERS.find(x => x.k === k && (!x.only || x.only(a.shape!)));
    el.parentElement!.querySelector('output')!.textContent = (d?.fmt ?? metres)(Number(el.value));
  });
  // biome settings: a tick box, a choice and colours, one undo step each
  props.addEventListener('change', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active;
    if (!a?.shape) return;
    const redo = () => { props.dataset.id = ''; app.refreshPanels(); };
    if (el.dataset.ssurf !== undefined) { app.setShapeSurface(a, el.value); redo(); }
    else if (el.dataset.biome !== undefined) { app.setBiome(a, el.checked ? newBiome(app.biomes.length) : undefined, el.checked ? 'Make biome' : 'Remove biome'); redo(); }
    else if (a.biome && el.dataset.buse !== undefined) { app.setBiome(a, { ...a.biome, use: el.value as Biome['use'] }, 'Biome colour'); redo(); }
    else if (a.biome && el.dataset.bk) app.setBiome(a, { ...a.biome, [el.dataset.bk]: el.dataset.bk === 'opacity' ? Number(el.value) : el.value }, 'Biome colour');
  });
  // settings of the effect inside a shape
  props.addEventListener('input', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active, k = el.dataset.fxk;
    if (!a?.shape?.fx || !k) return;
    startShape ??= a.shape;
    app.editShape(a, { ...a.shape, fx: { op: a.shape.fx.op, params: { ...a.shape.fx.params, [k]: Number(el.value) } } });
    const d = PROCESSES[a.shape.fx.op].params.find(x => x.k === k);
    el.parentElement!.querySelector('output')!.textContent = (d?.fmt ?? String)(Number(el.value));
  });
  props.addEventListener('change', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active;
    if (a?.shape && el.dataset.fxop !== undefined) {
      const before = a.shape, op = (el as unknown as HTMLSelectElement).value;
      app.editShape(a, { ...before, fx: { op, params: { ...PROCESSES[op].defaults } } });
      app.commitShape(a, before, 'Shape effect');
      props.dataset.id = '';
      app.refreshPanels();
      return;
    }
    if (a?.shape && el.dataset.fxk && startShape) { const before = startShape; startShape = null; app.commitShape(a, before, 'Shape effect'); return; }
    if (!a?.shape || !el.dataset.sk || !startShape) return;
    const before = startShape;
    startShape = null;
    app.commitShape(a, before);
    // some sliders only show for certain settings (roughness size once the edge is rough)
    if (el.dataset.sk === 'rough' && (before.rough > 0) !== (a.shape.rough > 0)) { props.dataset.id = ''; app.refreshPanels(); }
  });
  props.addEventListener('input', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active;
    if (!a || el.dataset.k !== 'opacity') return;
    if (startOpacity === null) startOpacity = a.opacity;
    a.opacity = Number(el.value);
    el.parentElement!.querySelector('output')!.textContent = pct(a.opacity);
    app.layersChanged(false);
  });
  props.addEventListener('change', e => {
    const el = e.target as HTMLInputElement, a = app.t?.active;
    if (!a || el.dataset.k !== 'opacity' || startOpacity === null) return;
    const before = startOpacity, after = a.opacity;
    startOpacity = null;
    app.pushOp('Layer opacity', () => { a.opacity = before; }, () => { a.opacity = after; });
    app.layersChanged();
  });
}

function enableReorder(list: HTMLElement, onMove: (dragId: string, targetId: string, above: boolean) => void) {
  let st: { id: string; el: HTMLElement; y0: number; started: boolean; pid: number } | null = null;
  let target: { id: string; above: boolean } | null = null;
  const clear = () => list.querySelectorAll('.drop-above,.drop-below').forEach(x => x.classList.remove('drop-above', 'drop-below'));
  const end = () => {
    if (st) { st.el.classList.remove('dragging'); st.el.style.transform = ''; }
    list.classList.remove('reordering');
    clear();
    st = null;
    target = null;
  };
  list.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const tg = e.target as HTMLElement;
    if (tg.closest('button,input')) return;
    const el = tg.closest('.layer') as HTMLElement | null;
    if (!el?.dataset.id) return;
    st = { id: el.dataset.id, el, y0: e.clientY, started: false, pid: e.pointerId };
  });
  window.addEventListener('pointermove', e => {
    if (!st || e.pointerId !== st.pid) return;
    if (!st.started) {
      if (Math.abs(e.clientY - st.y0) < 4) return;
      st.started = true;
      st.el.classList.add('dragging');
      list.classList.add('reordering');
    }
    e.preventDefault();
    st.el.style.transform = `translateY(${e.clientY - st.y0}px)`;
    clear();
    target = null;
    for (const li of list.querySelectorAll<HTMLElement>('.layer')) {
      if (li === st.el || !li.dataset.id) continue;
      const r = li.getBoundingClientRect();
      if (e.clientY >= r.top && e.clientY < r.bottom) {
        const above = e.clientY < r.top + r.height / 2;
        li.classList.add(above ? 'drop-above' : 'drop-below');
        target = { id: li.dataset.id, above };
        break;
      }
    }
  });
  window.addEventListener('pointerup', e => {
    if (!st || e.pointerId !== st.pid) return;
    const s = st, tgt = target;
    end();
    if (s.started && tgt && tgt.id !== s.id) onMove(s.id, tgt.id, tgt.above);
  });
  window.addEventListener('pointercancel', end);
}

// ---------------------------------------------------------------- Inspector
export function renderInspector(el: HTMLElement, app: App) {
  const a = document.activeElement as HTMLInputElement | null;
  if (a && el.contains(a) && el.dataset.ws === app.ws && (a.type === 'range' || a.type === 'color' || a.type === 'number' || a.type === 'text')) return;
  el.dataset.ws = app.ws;
  const t = app.t;
  if (!t) { el.innerHTML = ''; el.hidden = true; return; }
  // a redraw keeps the place the list was scrolled to
  const top = el.querySelector('.insp-scroll')?.scrollTop ?? 0;
  queueMicrotask(() => { const sc = el.querySelector('.insp-scroll'); if (sc) sc.scrollTop = top; });
  el.hidden = false;
  if (app.ws === 'sculpt') {
    const [mn, mx] = t.range();
    const xy = t.cell * 100, z = (t.heightRange / 512) * 100;
    el.innerHTML = `
      <header><h3 class="fold-h" data-card="inspector" title="Click to fold or unfold">${icon('map', 15)} Terrain</h3></header>
      <div class="kv"><span>Size</span><b>${t.w} × ${t.h} px</b><button class="mini" data-act="resize" title="Resize terrain…">${icon('fullscreen', 14)}</button></div>
      <label class="kv"><span>World size</span><input type="number" min="1" step="1" data-k="worldSize" value="${+t.worldSize.toFixed(2)}"><i>m</i></label>
      <label class="kv"><span>Height range</span><input type="number" min="1" step="1" data-k="heightRange" value="${+t.heightRange.toFixed(2)}"><i>m</i></label>
      <div class="kv"><span>Texel</span><b>${t.cell.toFixed(2)} m</b></div>
      <div class="kv"><span>Lowest / highest</span><b>${(mn * t.heightRange).toFixed(1)} / ${(mx * t.heightRange).toFixed(1)} m</b></div>
      ${mn < -0.0005 || mx > 1.0005 ? `<p class="warn">${icon('info', 14)} Parts of the terrain are outside the height range and will be clipped on export. Use Process → Normalise, or raise the height range.</p>` : ''}
      <details class="ue"><summary>Engine scale</summary>
        <div class="kv"><span>Unreal X / Y scale</span><b class="sel">${xy.toFixed(2)}</b></div>
        <div class="kv"><span>Unreal Z scale</span><b class="sel">${z.toFixed(2)}</b></div>
        <div class="kv"><span>Unity terrain size</span><b class="sel">${((t.w - 1) * t.cell).toFixed(0)} × ${t.heightRange.toFixed(0)} × ${((t.h - 1) * t.cell).toFixed(0)}</b></div>
      </details>`;
    return;
  }
  // surface
  // L: the look being edited (the selected surface's, or the base's). The simulation and the wind direction are S, shared by all
  const S = app.S, sd = app.surf, L = app.look, sl = app.surfLayer;
  const status = surfaceStatus(app);
  // The analysis (simulation, wind) is the same for every surface type. Everything else is the
  // type's own: its colours and slider sections are read off its node graph.
  const type = app.typeFor(L), ctl = controlsOf(type), mine = app.ownType(type), lib = app.typeLibrary, kept = lib.filter(x => !app.types.some(y => y.id === x.id));
  const opt = (x: { id: string; name: string; tip: string }, v = x.id) => `<option value="${esc(v)}" title="${esc(x.tip)}" ${x.id === type.id ? 'selected' : ''}>${esc(x.name)}</option>`;
  const usesModel = compileType(type).models.length > 0;
  const analysis = SURFACE_SECTIONS.filter(sec => sec.title === 'Simulation' || sec.title === 'Wind').map(sec => fold(app, `s:${sec.title}`, true, sec.title, `
      ${sec.title === 'Simulation' ? `<label class="srow"><span>Resolution</span><select data-k="res">${[512, 1024, 2048, 4096].map(r => `<option value="${r}" ${S.res === r ? 'selected' : ''}>${r} px${r === 4096 ? ' (slow)' : ''}</option>`).join('')}</select></label>` : ''}
      ${sec.sliders.filter(s => s.kind !== 'live' || usesModel).map(s => `<label class="srow" title="${esc(s.tip ?? s.label)}"><span>${s.label}</span><input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${(s.kind === 'live' ? L : S)[s.key]}" data-k="${s.key}" data-kind="${s.kind}"><output>${(s.fmt ?? String)((s.kind === 'live' ? L : S)[s.key] as number)}</output></label>`).join('')}
      ${sec.note ? `<p class="note">${sec.note}</p>` : ''}
      ${sl ? `<p class="note">${sec.title === 'Wind' ? (usesModel ? 'Strength is this surface\'s own; the rest of the wind' : 'The wind') : 'The simulation'} is shared by all surfaces.</p>` : ''}`)).join('');
  const own = ctl.sections.map(sec => fold(app, `s:${sec.title}`, sec.title !== 'Masks' && sec.title !== 'Richness', sec.title, `
      ${sec.sliders.map(c => { const v = sliderValue(L, c); return `<label class="srow" title="${esc(c.tip)}"><span>${esc(c.label)}</span><input type="range" min="${c.min}" max="${c.max}" step="${c.step}" value="${v}" ${c.store === 'params' ? `data-param="${esc(c.key)}"` : `data-k="${c.key}" data-kind="live"`}><output>${esc(c.fmt(v))}</output></label>`; }).join('')}
      ${sec.note ? `<p class="note">${sec.note}</p>` : ''}`)).join('');
  const sections = analysis + own;
  const swatch = (c: (typeof ctl.colours)[number]) => `<label><input type="color" value="${colourValue(L, c)}" ${c.store === 'params' ? `data-pcolor="${esc(c.key)}"` : c.store === 'colors' ? `data-color="${c.key}"` : `data-tint="${c.key}"`}><span>${esc(c.label)}</span></label>`;
  el.innerHTML = `
    <header><h3 class="fold-h" data-card="inspector" title="Click to fold or unfold">${icon('silt', 15)} Surface${sl ? ` <span class="fold-sub">· ${esc(sl.name)}</span>` : ''}</h3><button class="pill-btn primary" data-act="analyse" ${sd.running ? 'disabled' : ''}>${icon('play', 13)} ${sd.data ? 'Re-run' : 'Analyse'}</button></header>
    <p class="status" id="surface-status">${status}</p>
    <div class="insp-scroll">
      ${surfaceList(app)}
      ${sl ? surfaceProps(app, sl) : ''}
      ${fold(app, 's:colours', true, `Layer colours${app.surfaces.length ? ` <span class="muted small">· ${sl ? esc(sl.name) : 'Base'}</span>` : ''}`, `
        <div class="looks">${LOOKS.map(l => `<button class="chip" data-look="${l.id}" title="Apply the ${esc(l.label)} look">${esc(l.label)}</button>`).join('')}</div>
        <label class="srow" title="${esc(type.tip)}"><span>Surface type</span><select data-stype>
          ${[...new Set(SURFACE_TYPES.map(x => x.group ?? 'Earth'))].map(gr => `<optgroup label="${gr}">${SURFACE_TYPES.filter(x => (x.group ?? 'Earth') === gr).map(x => opt(x)).join('')}</optgroup>`).join('')}
          ${app.types.length ? `<optgroup label="This project">${app.types.map(x => opt(x)).join('')}</optgroup>` : ''}
          ${kept.length ? `<optgroup label="My library">${kept.map(x => opt(x, `lib:${x.id}`)).join('')}</optgroup>` : ''}</select></label>
        <div class="row">
          <button class="pill-btn" data-act="typeEdit" title="${mine ? 'Open this surface type in the node editor: what it reads from the terrain, how it colours it, and which settings it has' : 'Built-in types are not changed: this makes a copy of it in the project and opens the copy in the node editor'}">${icon('merge', 14)} ${mine ? 'Edit nodes…' : 'Edit a copy…'}</button>
          <button class="pill-btn" data-act="typeNew" title="A new surface type, started from a small graph: two colours mixed by slope">${icon('plus', 13)} New type</button>
          <select data-tact class="type-more" title="More to do with surface types" aria-label="More to do with surface types"><option value="">More…</option>
            <option value="dup">Duplicate ${esc(type.name)}</option>
            <option value="export">Save ${esc(type.name)} as a file…</option>
            <option value="import">Add a type from a file…</option>
            ${mine ? `<option value="keep">${lib.some(x => x.id === type.id) ? 'Update it in my library' : 'Keep it in my library'}</option>` : ''}
            ${lib.some(x => x.id === type.id) ? '<option value="forget">Take it out of my library</option>' : ''}
            ${mine ? '<option value="delete">Delete it from this project</option>' : ''}</select>
        </div>
        ${compileType(type).problems.map(p => `<p class="note warn">${esc(p)}</p>`).join('')}
        <div class="swatch-grid">${ctl.colours.filter(c => c.store !== 'tints').map(swatch).join('')}</div>
        ${ctl.colours.some(c => c.store === 'tints') ? `<div class="swatch-grid two">${ctl.colours.filter(c => c.store === 'tints').map(swatch).join('')}</div>` : ''}
        <div class="row">
          <button class="pill-btn" data-act="ref">${icon('image', 14)} ${app.r.hasRef ? 'Change reference' : 'Reference image…'}</button>
          <button class="pill-btn" data-act="calibrate" ${sd.refBitmap && sd.data?.F && !sd.calibrating && usesModel ? '' : 'disabled'} title="Desert model: measure rock, sand ramps and open sand in a reference photo of this same area (north up, same extent) and fit the colours so the Satellite view matches it. Set the sun to the photo's sun first.">${sd.calibrating ? 'Calibrating…' : 'Calibrate'}</button>
          <button class="pill-btn" data-act="match" ${sd.refPixels && usesModel ? '' : 'disabled'} title="Quick match: take colours from the reference image's brightness bands (any image, no alignment needed)">Match</button>
          <button class="pill-btn" data-act="resetColours">Reset</button>
        </div>
        ${app.r.display === 'compare' ? `<label class="srow"><span>Wipe</span><input type="range" min="0" max="1" step="0.001" value="${S.wipe}" data-k="wipe" data-kind="live"><output>${pct(S.wipe)}</output></label>` : ''}`)}
      ${sections}
      ${fold(app, 's:paint', false, 'Paint & look', `
        <label class="check"><input type="checkbox" data-k="slopeAware" ${S.slopeAware ? 'checked' : ''}> Slope-aware paint (silt on flats, debris on steeps)</label>
        <div class="row">
          <button class="pill-btn" data-act="clearPaint" ${sd.P ? '' : 'disabled'}>${icon('trash', 14)} Clear paint</button>
          <button class="pill-btn" data-act="saveLook">${icon('save', 14)} Save look…</button>
          <button class="pill-btn" data-act="loadLook">${icon('folder', 14)} Load look…</button>
          <button class="pill-btn" data-act="resetLook">Reset all</button>
        </div>
        <p class="note">Index map = topmost layer present: ${type.slots.map((n, i) => `${i} ${esc(n.toLowerCase())}`).join(', ')}. Weights: ${type.weights.map(esc).join(', ')}.</p>`)}
    </div>`;
}

/** Where a surface shows, in a few words. */
function whereText(app: App, s: SurfaceLayer): string {
  if (s.cover === 'all') return s.height || s.slope ? 'by height / slope' : 'everywhere';
  const names = app.shapeLayers.filter(l => s.areas.includes(l.id)).map(l => l.name);
  if (s.painted) names.push('painted');
  return names.length ? names.join(', ') : 'nowhere yet';
}

/** The surfaces as a list, top first like the layers, with the base at the bottom. */
function surfaceList(app: App): string {
  const row = (s: SurfaceLayer) => `
    <li class="layer${s.id === app.surfId ? ' sel' : ''}${s.visible ? '' : ' hidden'}" data-id="${s.id}" data-surf="${s.id}" title="Select to edit its look and where it shows · drag to reorder">
      <span class="licon">${icon('layers', 16)}</span>
      <span class="lname">${esc(s.name)}</span>
      <span class="lmeta">${esc(whereText(app, s))}${s.opacity < 1 ? ' ' + pct(s.opacity) : ''}</span>
      <button class="mini danger off" data-act="del" title="Delete surface">${icon('trash', 15)}</button>
      <button class="mini${s.visible ? '' : ' off'}" data-act="vis" title="${s.visible ? 'Hide' : 'Show'}">${icon(s.visible ? 'eye' : 'eyeOff', 15)}</button>
    </li>`;
  return fold(app, 's:surfaces', true, `Surfaces <span class="muted small">· ${app.surfLayer ? esc(app.surfLayer.name) : 'Base'}</span><button class="mini" data-act="surfAdd" title="Add a surface: a look of its own (colours, materials) that shows where you choose – in a shape's or biome's area, where you paint it, or by height and slope">${icon('plus', 15)}</button>`, `
    <ul class="layer-list surf-list">${[...app.surfaces].reverse().map(row).join('')}
      <li class="layer${app.surfId === '' ? ' sel' : ''}" data-surf="" title="The surface of the whole terrain, under the others"><span class="licon">${icon('mountain', 16)}</span><span class="lname">Base</span><span class="lmeta">whole terrain</span></li>
    </ul>`);
}

/** Where the selected surface shows: its areas, its painted mask, its limits. */
function surfaceProps(app: App, s: SurfaceLayer): string {
  const t = app.t!, hmax = t.heightRange, h = s.height ?? [0, hmax], sp = s.slope ?? [0, 90];
  const shapes = app.shapeLayers, masking = app.surfTool === 'mask';
  const nowhere = s.cover === 'areas' && !s.painted && !shapes.some(l => s.areas.includes(l.id));
  const lim = (id: string, label: string, max: number, step: number, v: number, unit: string, tip: string) =>
    `<label class="srow" title="${tip}"><span>${label}</span><input type="range" min="0" max="${max}" step="${step}" value="${v}" data-lim="${id}"><output>${limText(v, unit)}</output></label>`;
  return fold(app, 's:where', true, `Where it shows <span class="muted small">· ${esc(s.name)}</span>`, `
      <label class="srow"><span>Name</span><input type="text" data-sp="name" value="${esc(s.name)}" maxlength="40"></label>
      <div class="srow"><span>Shows</span><div class="seg">
        <button data-cover="areas" class="${s.cover === 'areas' ? 'on' : ''}" title="Only in the areas you choose and where you paint it">Areas</button>
        <button data-cover="all" class="${s.cover === 'all' ? 'on' : ''}" title="Over the whole terrain. Limit it by height or slope below, or paint parts of it out.">Everywhere</button></div></div>
      ${s.cover === 'areas' ? `<div class="looks">${shapes.map(l => `<button class="chip${s.areas.includes(l.id) ? ' on' : ''}" data-area="${l.id}" title="Show this surface in the area of the shape layer &quot;${esc(l.name)}&quot;. It follows the shape when it moves.">${esc(l.name)}</button>`).join('')}
        <button class="chip" data-act="surfNewArea" title="Adds a shape that changes no heights, to move and size on the terrain">+ New area</button></div>` : ''}
      <div class="row">
        <button class="pill-btn${masking ? ' on' : ''}" data-act="maskTool" title="Paint on the terrain where this surface shows (M). Hold Alt to paint it out.">${icon('mask', 14)} Paint mask</button>
        <button class="pill-btn" data-act="maskClear" ${s.painted ? '' : 'disabled'}>Clear painted</button>
      </div>
      ${nowhere ? `<p class="note"><b class="warn-t">Shows nowhere yet.</b> Choose a shape's area above, or press Paint mask and paint it on the terrain.</p>` : ''}
      <label class="srow"><span>Opacity</span><input type="range" min="0" max="1" step="0.01" value="${s.opacity}" data-sp="opacity"><output>${pct(s.opacity)}</output></label>`) +
    fold(app, 's:limits', !!(s.height || s.slope), `Limit by height and slope${s.height || s.slope ? ' <span class="muted small">· on</span>' : ''}`, `
      ${lim('h0', 'Height from', hmax, 0.5, h[0], 'm', 'Shows only above this height')}
      ${lim('h1', 'Height to', hmax, 0.5, h[1], 'm', 'Shows only below this height')}
      ${lim('s0', 'Slope from', 90, 0.5, sp[0], '°', 'Shows only on ground steeper than this')}
      ${lim('s1', 'Slope to', 90, 0.5, sp[1], '°', 'Shows only on ground flatter than this')}
      <label class="srow" title="How gradually the surface fades in at the limits"><span>Soft edge</span><input type="range" min="0" max="1" step="0.01" value="${s.soft}" data-sp="soft"><output>${pct(s.soft)}</output></label>
      <label class="srow" title="Breaks the limits up, so the edge does not follow a contour line"><span>Break up</span><input type="range" min="0" max="1" step="0.01" value="${s.rough}" data-sp="rough"><output>${pct(s.rough)}</output></label>
      <p class="note">Keeps the surface to a range of heights or slopes: plateau tops, basin floors, cliffs. Works on top of the areas and the painted mask.</p>`);
}
const limText = (v: number, unit: string) => (unit === 'm' ? metres(v) : `${v.toFixed(1)}°`);

/** What the More… menu next to the surface type does. */
async function typeAction(app: App, what: string) {
  const type = app.typeFor(app.look);
  if (what === 'dup') app.addType(copyType(type, app.types), 'Duplicate surface type');
  else if (what === 'keep') app.keepType(type);
  else if (what === 'forget') { app.forgetType(type.id); toast(`${type.name} is no longer in your library`); }
  else if (what === 'delete') { if (app.ownType(type)) { app.removeType(type); toast(`${type.name} deleted. Undo brings it back`); } }
  else if (what === 'export') {
    const where = await app.p.saveFile(`${type.name.replace(/[^A-Za-z0-9 _-]+/g, '_')}.surface.json`, [{ name: 'Surface type', extensions: ['json'] }], new Blob([typeFile(type)], { type: 'application/json' }));
    if (where) toast(`Saved ${where}`);
  } else if (what === 'import') {
    const f = await app.p.openFile([{ name: 'Surface type', extensions: ['json'] }]);
    if (!f) return;
    try {
      const t = readTypeFile(new TextDecoder().decode(f.bytes));
      if (!t) { toast('That file is not a surface type', 'err'); return; }
      // the same type again replaces nothing: it comes in beside what is there
      if (isBuiltIn(t.id) || app.types.some(x => x.id === t.id)) t.id = newTypeId();
      t.name = freeName(t.name, app.types);
      app.addType(t, 'Add surface type');
      toast(`Added ${t.name}`);
    } catch (err: any) { toast(`Could not read the file: ${err.message}`, 'err'); }
  }
}

export function bindInspector(el: HTMLElement, app: App) {
  el.addEventListener('change', e => {
    const inp = e.target as HTMLInputElement, t = app.t;
    if (!t) return;
    const k = inp.dataset.k;
    if (k === 'worldSize' || k === 'heightRange') {
      const v = Number(inp.value);
      if (!(v > 0)) { app.refreshPanels(); return; }
      const before = t[k];
      t[k] = v;
      app.pushOp(k === 'worldSize' ? 'World size' : 'Height range', () => { t[k] = before; app.r.setTerrain(t); }, () => { t[k] = v; app.r.setTerrain(t); });
      app.r.setTerrain(t);
      app.r.fit();
      app.layersChanged();
      if (app.surf.data) { app.surf.stale = true; app.refreshSurfacePill(); }
      return;
    }
    if (k === 'res') { app.S.res = Number(inp.value); app.surfaceSettingChanged('sim'); app.refreshPanels(); return; }
    if (inp.dataset.tact !== undefined) { const what = inp.value; inp.value = ''; void typeAction(app, what); return; }
    if (inp.dataset.stype !== undefined) {
      // one from the library comes into the project, so the project carries what it uses
      if (inp.value.startsWith('lib:')) {
        const t = app.typeLibrary.find(x => x.id === inp.value.slice(4));
        if (t) app.addType(t, 'Use a surface type from the library');
        return;
      }
      // another type: its settings start at the graph's own defaults
      setType(app.look, inp.value);
      app.surfaceSettingChanged('live');
      app.refreshPanels();
      return;
    }
    if (k === 'slopeAware') { app.S.slopeAware = inp.checked; app.surfaceSettingChanged('live'); return; }
  });
  // the selected surface: where it shows
  el.addEventListener('input', e => {
    const inp = e.target as HTMLInputElement, s = app.surfLayer, t = app.t;
    if (!s || !t || inp.type !== 'range') return;
    const out = inp.parentElement!.querySelector('output')!, v = Number(inp.value);
    if (inp.dataset.sp) { app.setSurfaceProps(s, { [inp.dataset.sp]: v }); out.textContent = pct(v); }
    const lim = inp.dataset.lim;
    if (lim) {
      const isH = lim[0] === 'h', max = isH ? t.heightRange : 90, cur = ((isH ? s.height : s.slope) ?? [0, max]).slice() as [number, number];
      cur[lim[1] === '0' ? 0 : 1] = v;
      // the two ends never cross: the one being dragged pushes the other
      if (cur[0] > cur[1]) cur[lim[1] === '0' ? 1 : 0] = v;
      app.setSurfaceProps(s, { [isH ? 'height' : 'slope']: cur[0] <= 0 && cur[1] >= max ? null : cur });
      out.textContent = limText(v, isH ? 'm' : '°');
    }
  });
  el.addEventListener('change', e => {
    const inp = e.target as HTMLInputElement, s = app.surfLayer;
    if (s && inp.dataset.sp === 'name') { const v = inp.value.trim(); if (v && v !== s.name) app.setSurfaceProps(s, { name: v }, 'Rename surface'); else app.refreshPanels(); }
    if (s && inp.dataset.lim) app.refreshPanels(); // the other end may have been pushed along
  });
  enableReorder(el, (dragId, targetId, above) => {
    const s = app.surfaces.find(x => x.id === dragId), target = app.surfaces.find(x => x.id === targetId);
    if (!s || !target) return;
    const without = app.surfaces.filter(x => x !== s);
    app.moveSurface(s, Math.max(0, Math.min(without.length, without.indexOf(target) + (above ? 1 : 0))));
  });
  el.addEventListener('input', e => {
    const inp = e.target as HTMLInputElement;
    // a setting of the surface type's own graph (a Slider or Colour node)
    if (inp.dataset.pcolor !== undefined || inp.dataset.param !== undefined) {
      const ctl = controlsOf(app.typeFor(app.look));
      if (inp.dataset.pcolor !== undefined) {
        const c = ctl.colours.find(x => x.store === 'params' && x.key === inp.dataset.pcolor);
        if (c) setColour(app.look, c, inp.value);
      } else {
        const c = ctl.sections.flatMap(x => x.sliders).find(x => x.store === 'params' && x.key === inp.dataset.param);
        if (c) { setSlider(app.look, c, Number(inp.value)); const out = inp.parentElement!.querySelector('output'); if (out) out.textContent = c.fmt(Number(inp.value)); }
      }
      app.surfaceSettingChanged('live', inp.type === 'range');
      return;
    }
    if (inp.dataset.color) { app.look.colors[Number(inp.dataset.color)] = inp.value; app.surfaceSettingChanged('live'); return; }
    if (inp.dataset.tint) { app.look.tints[Number(inp.dataset.tint)] = inp.value; app.surfaceSettingChanged('live'); return; }
    const k = inp.dataset.k as keyof SurfaceSettings | undefined, kind = inp.dataset.kind as 'sim' | 'wind' | 'live' | undefined;
    if (!k || !kind || inp.type !== 'range') return;
    // a surface has its own look; the simulation, the wind direction and the compare wipe are shared
    ((LOOK_KEYS.includes(k) ? app.look : app.S) as any)[k] = Number(inp.value);
    const def = SURFACE_SECTIONS.flatMap(s => s.sliders).find(s => s.key === k);
    const out = inp.parentElement!.querySelector('output');
    if (out) out.textContent = k === 'wipe' ? pct(app.S.wipe) : (def?.fmt ?? String)(Number(inp.value));
    app.surfaceSettingChanged(kind, true);
  });
  // slider released: wind runs in full; a simulation preview stays until Re-run
  el.addEventListener('change', e => {
    const inp = e.target as HTMLInputElement, kind = inp.dataset.kind;
    if (inp.type === 'range' && kind === 'wind') app.surfaceSettingChanged('wind');
  });
  el.addEventListener('click', async e => {
    const tg = e.target as HTMLElement, sl = app.surfLayer;
    const srow = tg.closest('[data-surf]') as HTMLElement | null;
    if (srow) {
      const s = app.surfaces.find(x => x.id === srow.dataset.surf), act = (tg.closest('[data-act]') as HTMLElement | null)?.dataset.act;
      if (s && act === 'vis') app.setSurfaceProps(s, { visible: !s.visible }, s.visible ? 'Hide surface' : 'Show surface');
      else if (s && act === 'del') app.deleteSurface(s);
      else { app.focusCard('inspector'); app.selectSurface(srow.dataset.surf!); }
      return;
    }
    const cover = (tg.closest('[data-cover]') as HTMLElement | null)?.dataset.cover as SurfaceLayer['cover'] | undefined;
    if (cover && sl) { if (sl.cover !== cover) app.setSurfaceProps(sl, { cover }, 'Where the surface shows'); return; }
    const area = (tg.closest('[data-area]') as HTMLElement | null)?.dataset.area;
    if (area && sl) { app.setSurfaceProps(sl, { areas: sl.areas.includes(area) ? sl.areas.filter(x => x !== area) : [...sl.areas, area] }, 'Surface area'); return; }
    const look = (e.target as HTMLElement).closest('[data-look]') as HTMLElement | null;
    if (look) {
      const l = LOOKS.find(x => x.id === look.dataset.look)!;
      // a surface over the base takes the look only; the wind direction stays the terrain's
      if (sl) Object.assign(sl.look, lookOf(l.patch)); else Object.assign(app.S, JSON.parse(JSON.stringify(l.patch)));
      app.surfaceSettingChanged('live');
      app.refreshPanels();
      toast(`${l.label} look`);
      return;
    }
    const b = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    if (!b) return;
    switch (b.dataset.act) {
      case 'resize': openResize(app); break;
      case 'surfAdd': {
        e.preventDefault(); // the button sits in the section's title: adding does not fold it
        const s = app.addSurface();
        if (s) { app.setTool('mask'); toast(`${s.name} added: choose an area for it, or paint it on the terrain`); }
        break;
      }
      case 'surfNewArea': app.addSurfaceArea(); break;
      case 'maskTool': app.setTool(app.surfTool === 'mask' ? 'hand' : 'mask'); break;
      case 'maskClear': if (sl) app.clearMask(sl); break;
      case 'analyse': void app.analyzeSurface(); break;
      case 'clearPaint': app.clearPaint(); break;
      case 'ref': {
        const f = await app.p.openFile([{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]);
        if (!f) return;
        try {
          const bmp = await createImageBitmap(new Blob([f.bytes]));
          app.r.setReference(bmp);
          app.surf.refBitmap = bmp;
          const cv = document.createElement('canvas');
          cv.width = cv.height = 96;
          const cx = cv.getContext('2d', { willReadFrequently: true })!;
          cx.drawImage(bmp, 0, 0, 96, 96);
          app.surf.refPixels = cx.getImageData(0, 0, 96, 96).data;
          app.setDisplay('compare');
          app.refreshPanels();
          toast('Reference loaded – Compare view wipes between it and the albedo');
        } catch (err: any) { toast(`Could not load the image: ${err.message}`, 'err'); }
        break;
      }
      case 'calibrate': void app.calibrateFromReference(); break;
      case 'match': {
        if (!app.surf.refPixels) return;
        const m = matchColours(app.surf.refPixels);
        app.look.colors = m.colors; app.look.tints = m.tints;
        app.surfaceSettingChanged('live');
        app.refreshPanels();
        toast('Colours matched to the reference image');
        break;
      }
      case 'resetColours':
        app.look.colors = DEFAULT_COLORS.slice(); app.look.tints = DEFAULT_TINTS.slice();
        // the type's own colours go back to the ones its graph has
        for (const c of controlsOf(app.typeFor(app.look)).colours) if (c.store === 'params') setColour(app.look, c, c.def);
        app.surfaceSettingChanged('live'); app.refreshPanels();
        break;
      case 'resetLook': {
        if (sl) { Object.assign(sl.look, lookOf(DEFAULT_SURFACE)); setType(sl.look, 'sediment'); sl.look.params = {}; app.surfaceSettingChanged('live'); app.refreshPanels(); break; }
        const keepRes = app.S.res;
        Object.assign(app.S, JSON.parse(JSON.stringify(DEFAULT_SURFACE)), { res: keepRes, type: 'sediment', params: {} });
        app.surfaceSettingChanged('sim'); app.requestWind(); app.refreshPanels();
        break;
      }
      case 'typeEdit': app.editType(); break;
      case 'typeNew': app.newType(); break;
      case 'saveLook': {
        const json = JSON.stringify({ app: 'heightmap-painter', kind: 'surface-look', version: 1, settings: { ...app.S, ...app.look } }, null, 2);
        const where = await app.p.saveFile(`${sl?.name ?? app.t?.title ?? 'surface'}_look.json`, [{ name: 'Surface look', extensions: ['json'] }], new Blob([json], { type: 'application/json' }));
        if (where) toast(`Saved ${where}`);
        break;
      }
      case 'loadLook': {
        const f = await app.p.openFile([{ name: 'Surface look', extensions: ['json'] }]);
        if (!f) return;
        try {
          const j = JSON.parse(new TextDecoder().decode(f.bytes));
          const src = j.settings || j.params || j; // also reads Sediment Painter settings files
          const before = JSON.stringify([app.S.res, app.S.smooth, app.S.droplets, app.S.capacity, app.S.lifetime, app.S.seed, app.S.convergence]);
          // into a surface over the base: its look only
          const into = sl ? sl.look : app.S;
          for (const k of (sl ? LOOK_KEYS : Object.keys(DEFAULT_SURFACE)) as (keyof SurfaceSettings)[]) {
            const v = src[k], d = DEFAULT_SURFACE[k];
            if (Array.isArray(d)) { if (Array.isArray(v) && v.length === d.length && v.every((c: string) => /^#[0-9a-f]{6}$/i.test(c))) (into as any)[k] = v.slice(); }
            else if (typeof v === typeof d && (typeof v !== 'number' || isFinite(v))) (into as any)[k] = v;
          }
          // the surface type and its own settings; a file from before there were types names a colour model
          if (typeof src.type === 'string') into.type = src.type; else if (src.model === 'desert' || src.model === 'sediment') into.type = src.model;
          if (src.params && typeof src.params === 'object' && !Array.isArray(src.params)) {
            into.params = {};
            for (const [pk, pv] of Object.entries(src.params)) if ((typeof pv === 'number' && isFinite(pv)) || (typeof pv === 'string' && /^#[0-9a-f]{6}$/i.test(pv))) into.params[pk] = pv;
          }
          normaliseLook(into);
          const after = JSON.stringify([app.S.res, app.S.smooth, app.S.droplets, app.S.capacity, app.S.lifetime, app.S.seed, app.S.convergence]);
          app.surfaceSettingChanged(before !== after ? 'sim' : 'live');
          app.requestWind();
          app.refreshPanels();
          toast(`Loaded ${f.name}`);
        } catch (err: any) { toast(`Could not read the file: ${err.message}`, 'err'); }
        break;
      }
    }
  });
}

// ---------------------------------------------------------------- Tool options bar
export function renderCtxbar(el: HTMLElement, app: App) {
  const a = document.activeElement as HTMLInputElement | null;
  if (a && el.contains(a) && a.type === 'range') return;
  const tool = app.tool, t = app.t;
  if (!t || tool === 'hand') { el.classList.remove('show'); return; }
  const td = app.tools.find(x => x.id === tool)!;
  const sl = (k: string, label: string, min: number, max: number, step: number, v: number, out: string) =>
    `<label class="slider"><span>${label}</span><input type="range" min="${min}" max="${max}" step="${step}" value="${v}" data-k="${k}"><output>${out}</output></label>`;
  let html = `<span class="ctx-title">${icon(td.icon, 15)} ${td.label}</span><span class="vsep"></span>`;
  if (app.ws === 'sculpt') {
    const b = app.brush, maxSize = Math.max(64, Math.round(Math.max(t.w, t.h) / 3));
    if (tool === 'pick') {
      html += `<span class="ctx-note">Click the terrain to set the Flatten height${b.target >= 0 ? ` (now ${(b.target * t.heightRange).toFixed(1)} m)` : ''}</span>`;
    } else {
      html += sl('size', 'Size', 1, maxSize, 1, Math.min(b.size, maxSize), `${Math.round(b.size)}`);
      html += sl('strength', tool === 'ramp' ? 'Blend' : 'Strength', 0.01, 1, 0.01, b.strength, pct(b.strength));
      html += sl('hardness', 'Hardness', 0, 1, 0.01, b.hardness, pct(b.hardness));
      if (tool === 'flatten') {
        html += `<span class="vsep"></span><button class="pill-btn${b.target < 0 ? ' on' : ''}" data-act="auto" title="Use the height where each stroke starts">${b.target < 0 ? 'Height: stroke start' : `Height: ${(b.target * t.heightRange).toFixed(1)} m`}</button>`;
        html += `<div class="seg">${[[0, 'Both'], [1, 'Raise'], [-1, 'Lower']].map(([v, l]) => `<button data-fm="${v}" class="${b.flattenMode === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
      }
      if (tool === 'terrace') html += sl('terraceSteps', 'Steps', 2, 60, 1, b.terraceSteps, String(b.terraceSteps));
      if (tool === 'noise') html += sl('noiseScale', 'Scale', 0.5, 40, 0.5, b.noiseScale, b.noiseScale.toFixed(1));
      if (tool !== 'ramp') html += `<button class="pill-btn${b.pressure ? ' on' : ''}" data-act="pressure" title="Pen pressure controls strength">Pressure</button>`;
    }
  } else {
    const b = app.paintBrush;
    html += sl('psize', 'Size', 1, 300, 1, b.size, `${Math.round(b.size)}`);
    html += sl('phard', 'Hardness', 0, 0.95, 0.01, b.hardness, pct(b.hardness));
    html += sl('pflow', 'Flow', 0.05, 1, 0.01, b.flow, pct(b.flow));
  }
  el.innerHTML = html;
  el.classList.add('show');
}

export function bindCtxbar(el: HTMLElement, app: App) {
  el.addEventListener('input', e => {
    const inp = e.target as HTMLInputElement, v = Number(inp.value), b = app.brush, pb = app.paintBrush;
    const out = inp.parentElement!.querySelector('output')!;
    switch (inp.dataset.k) {
      case 'size': b.size = v; out.textContent = String(v); break;
      case 'strength': b.strength = v; out.textContent = pct(v); break;
      case 'hardness': b.hardness = v; out.textContent = pct(v); break;
      case 'terraceSteps': b.terraceSteps = v; out.textContent = String(v); break;
      case 'noiseScale': b.noiseScale = v; out.textContent = v.toFixed(1); break;
      case 'psize': pb.size = v; out.textContent = String(v); break;
      case 'phard': pb.hardness = v; out.textContent = pct(v); break;
      case 'pflow': pb.flow = v; out.textContent = pct(v); break;
    }
    app.brushChanged();
  });
  el.addEventListener('click', e => {
    const tg = e.target as HTMLElement;
    const b = tg.closest('[data-act]') as HTMLElement | null, fm = tg.closest('[data-fm]') as HTMLElement | null;
    if (fm) { app.brush.flattenMode = Number(fm.dataset.fm); app.brushChanged(); return; }
    if (!b) return;
    if (b.dataset.act === 'auto') { app.brush.target = -1; app.brushChanged(); }
    if (b.dataset.act === 'pressure') { app.brush.pressure = !app.brush.pressure; app.brushChanged(); }
  });
}

/** One line: when the surface was analysed, and whether what is shown is current. */
export function surfaceStatus(app: App): string {
  const sd = app.surf;
  if (sd.running) return 'Analysing…';
  if (!sd.data) return 'Not analysed yet';
  return `Analysed in ${(sd.ms / 1000).toFixed(1)} s · ${sd.W} px${sd.preview ? ' · <b class="warn-t">showing a quick preview</b>' : sd.stale ? ' · <b class="warn-t">out of date</b>' : ''}`;
}
