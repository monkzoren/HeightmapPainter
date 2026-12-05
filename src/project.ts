// Project files in the library:
//
//   <library>/projects/<id>/project.json          layers (metadata), scale, surface look, view
//   <library>/projects/<id>/layer-<layerId>.f32.gz one gzip'd Float32 grid per layer
//   <library>/projects/<id>/paint.u8.gz           surface paint (RGBA8, analysis resolution)
//   <library>/projects/<id>/surface-<id>.u8.gz    mask of a surface over the base (RGBA8, see core/surface.ts)
//   <library>/projects/<id>/thumb.jpg             gallery thumbnail
//
// Only layers whose version changed since the last save are rewritten.

import { Terrain, isProcedural, type Layer } from './core/terrain';
import { isBuiltIn, sanitiseType, type SurfaceType } from './core/surftype';
import { DEFAULT_SURFACE, newSurface, normaliseLook, type SurfaceLayer, type SurfaceSettings } from './core/surface';
import { gunzip, gzip } from './io/formats';
import type { Platform, ProjectMeta } from './platform';

export interface SavedView {
  display: string;
  overlays: { contours: number; clip: boolean; water: boolean; waterLevel: number };
  sun: { azimuth: number; elevation: number };
  exaggeration: number;
}

export interface ProjectFile {
  format: 'heightmap-painter';
  version: 1;
  id: string;
  title: string;
  created: number;
  updated: number;
  w: number;
  h: number;
  worldSize: number;
  heightRange: number;
  activeId: string;
  layers: Omit<Layer, 'data' | 'version' | 'savedVersion'>[];
  surface: SurfaceSettings;
  view?: SavedView;
  paint?: { W: number; H: number };
  /** The surfaces over the base, bottom to top, and the size of their masks. */
  surfaces?: SurfaceLayer[];
  surfaceMask?: { W: number; H: number };
  /** The project's own surface types (core/surftype.ts): node graphs made in the editor. */
  surfaceTypes?: SurfaceType[];
}

type Mask = { M: Uint8Array; W: number; H: number };

export const layerFile = (l: Layer) => `layer-${l.id}.f32.gz`;

export function metaOf(t: Terrain): ProjectMeta {
  return { id: t.id, title: t.title, created: t.created, updated: Date.now(), width: t.w, height: t.h, layers: t.layers.length };
}

export async function saveProject(p: Platform, t: Terrain, surface: SurfaceSettings, view: SavedView,
  paint: { P: Uint8ClampedArray; W: number; H: number; dirty: boolean } | null, thumb: Blob | null,
  surfaces: { list: SurfaceLayer[]; masks: Map<string, Mask>; dirty: Set<string> } = { list: [], masks: new Map(), dirty: new Set() }, types: SurfaceType[] = []): Promise<void> {
  for (const l of t.layers) {
    if (l.version === l.savedVersion) continue;
    const v = l.version;
    if (!isProcedural(l)) await p.writeProjectFile(t.id, layerFile(l), await gzip(l.data)); // a shape or node graph is its settings, kept in project.json
    l.savedVersion = v;
  }
  if (paint && paint.dirty) {
    await p.writeProjectFile(t.id, 'paint.u8.gz', await gzip(paint.P));
    paint.dirty = false;
  }
  let size: { W: number; H: number } | undefined;
  for (const s of surfaces.list) {
    const m = surfaces.masks.get(s.id);
    if (!m) continue;
    size = { W: m.W, H: m.H };
    if (!surfaces.dirty.has(s.id)) continue;
    surfaces.dirty.delete(s.id);
    await p.writeProjectFile(t.id, `surface-${s.id}.u8.gz`, await gzip(m.M));
  }
  if (thumb) await p.writeProjectFile(t.id, 'thumb.jpg', new Uint8Array(await thumb.arrayBuffer()));
  const f: ProjectFile = {
    format: 'heightmap-painter', version: 1, id: t.id, title: t.title, created: t.created, updated: Date.now(),
    w: t.w, h: t.h, worldSize: t.worldSize, heightRange: t.heightRange, activeId: t.activeId,
    layers: t.layers.map(({ data: _d, version: _v, savedVersion: _s, ...rest }) => rest),
    surface, view, paint: paint ? { W: paint.W, H: paint.H } : undefined,
    surfaces: surfaces.list.length ? surfaces.list : undefined, surfaceMask: size,
    surfaceTypes: types.length ? types : undefined,
  };
  await p.saveProject(t.id, JSON.stringify(f), metaOf(t));
}

export async function loadProject(p: Platform, id: string, prog?: (f: number) => void):
  Promise<{ t: Terrain; surface: SurfaceSettings; view?: SavedView; paint: { P: Uint8ClampedArray; W: number; H: number } | null; surfaces: { list: SurfaceLayer[]; masks: Map<string, Mask> }; types: SurfaceType[] } | null> {
  const f = (await p.loadProject(id)) as ProjectFile | null;
  if (!f || f.format !== 'heightmap-painter') return null;
  const t = new Terrain(f.w, f.h);
  t.id = f.id; t.title = f.title; t.created = f.created; t.worldSize = f.worldSize; t.heightRange = f.heightRange;
  let i = 0;
  for (const meta of f.layers) {
    const buf = isProcedural(meta) ? null : await p.readProjectFile(id, `layer-${meta.id}.f32.gz`);
    let data: Float32Array;
    if (isProcedural(meta)) data = new Float32Array(0);
    else if (buf) {
      data = new Float32Array(await gunzip(buf));
      if (data.length !== t.n) data = new Float32Array(t.n);
    } else data = new Float32Array(t.n);
    t.layers.push({ ...meta, data, version: 1, savedVersion: 1 });
    prog?.(++i / f.layers.length);
  }
  t.activeId = t.layers.some(l => l.id === f.activeId) ? f.activeId : t.layers[t.layers.length - 1]?.id ?? '';
  // not composited here: the app does it once it can hand erosion nodes to a worker (App.setTerrain)
  let paint = null;
  if (f.paint) {
    const buf = await p.readProjectFile(id, 'paint.u8.gz');
    if (buf) {
      const P = new Uint8ClampedArray(await gunzip(buf));
      if (P.length === f.paint.W * f.paint.H * 4) paint = { P, W: f.paint.W, H: f.paint.H };
    }
  }
  // surfaces: settings a newer version added get their defaults; a missing or odd mask starts empty
  const list = (f.surfaces ?? []).map(s => { const x = { ...newSurface(s.name, {}), ...s }; normaliseLook(x.look); return x; }), masks = new Map<string, Mask>();
  if (f.surfaceMask) for (const s of list) {
    const buf = await p.readProjectFile(id, `surface-${s.id}.u8.gz`);
    const M = buf ? new Uint8Array(await gunzip(buf)) : null;
    if (M && M.length === f.surfaceMask.W * f.surfaceMask.H * 4) masks.set(s.id, { M, ...f.surfaceMask });
  }
  const types: SurfaceType[] = [];
  for (const raw of Array.isArray(f.surfaceTypes) ? f.surfaceTypes : []) { const x = sanitiseType(raw); if (x && !isBuiltIn(x.id) && !types.some(y => y.id === x.id)) types.push(x); }
  return { t, surface: normaliseLook({ ...DEFAULT_SURFACE, ...f.surface }), view: f.view, paint, surfaces: { list, masks }, types };
}

/** Small hillshaded thumbnail straight from the composite. */
export function thumbnail(t: Terrain, max = 320): HTMLCanvasElement {
  const s = Math.min(1, max / Math.max(t.w, t.h)), w = Math.max(1, Math.round(t.w * s)), h = Math.max(1, Math.round(t.h * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!, img = ctx.createImageData(w, h);
  const k = (t.heightRange / t.cell) / s * 0.5;
  const L = [-0.5, -0.5, 0.7071];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x / s, sy = y / s, hgt = t.sample(sx, sy);
      const gx = (t.sample(sx + 1 / s, sy) - t.sample(sx - 1 / s, sy)) * k * s;
      const gy = (t.sample(sx, sy + 1 / s) - t.sample(sx, sy - 1 / s)) * k * s;
      const n = 1 / Math.sqrt(gx * gx + gy * gy + 1);
      const sh = Math.max(0, (-gx * L[0] - gy * L[1] + L[2]) * n);
      const v = (0.18 + 0.74 * Math.min(1, Math.max(0, hgt))) * (0.25 + 0.87 * sh);
      const o = (y * w + x) * 4;
      img.data[o] = Math.min(255, v * 255 * 1.02); img.data[o + 1] = Math.min(255, v * 255); img.data[o + 2] = Math.min(255, v * 255 * 0.96); img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function canvasBlob(c: HTMLCanvasElement, type = 'image/jpeg', q = 0.85): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode failed'))), type, q));
}
