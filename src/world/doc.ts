// The world document: a size, a resolution and a stack of layers. Everything in it is settings;
// the heights sculpted by hand live in tiles beside it (pyramid.ts).

import type { GenP } from './generator';
import { GEN_PRESETS } from './generator';
import { T, rootLevel } from './grid';

export type WBlend = 'add' | 'normal' | 'max' | 'min';

export interface EroP {
  /** Droplets per sample. */
  density: number;
  capacity: number;
  erosion: number;
  deposition: number;
  /** How far the whole-world pass lets water run, in its samples. */
  lifetime: number;
  /** How strongly each finer level carves its own detail, 0..1. */
  detail: number;
  /** Samples along the longer side of the whole-world pass. */
  coarse: number;
  seed: number;
  /** Erode on the graphics card where there is one (on unless false). The two give the same kind of ground, not the same numbers. */
  gpu?: boolean;
}
export const DEFAULT_ERO: EroP = { density: 0.35, capacity: 0.6, erosion: 0.3, deposition: 0.3, lifetime: 60, detail: 0.6, coarse: 1024, seed: 1 };

interface Base { id: string; name: string; visible: boolean; opacity: number; blend: WBlend }
export type WLayer =
  | (Base & { kind: 'generator'; gen: GenP })
  | (Base & { kind: 'sculpt' })
  /** Erodes everything below it. */
  | (Base & { kind: 'erosion'; ero: EroP });

export const WORLD_FORMAT = 'heightmap-painter-world';

export interface WorldDoc {
  format: typeof WORLD_FORMAT;
  version: 1;
  id: string;
  title: string;
  created: number;
  /** Metres between samples at the finest level. */
  cell: number;
  /** Size in samples of the finest level. */
  w: number; h: number;
  /** Metres between height 0 and height 1. */
  range: number;
  layers: WLayer[];
  activeId: string;
}

let seq = 0;
export const wid = (p = 'w') => `${p}${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function newWorld(o: { title?: string; sizeKm: number; cell: number; range: number; preset?: string; seed?: number; erosion?: boolean }): WorldDoc {
  const n = Math.round((o.sizeKm * 1000) / o.cell), gen = GEN_PRESETS.find(g => g.id === o.preset) ?? GEN_PRESETS[0];
  const sculpt: WLayer = { id: wid('l'), name: 'Sculpt', kind: 'sculpt', visible: true, opacity: 1, blend: 'add' };
  const layers: WLayer[] = [{ id: wid('l'), name: gen.label, kind: 'generator', visible: true, opacity: 1, blend: 'add', gen: { ...gen.p, seed: o.seed ?? 1 } }];
  if (o.erosion) layers.push({ id: wid('l'), name: 'Erosion', kind: 'erosion', visible: true, opacity: 1, blend: 'normal', ero: { ...DEFAULT_ERO } });
  layers.push(sculpt);
  return { format: WORLD_FORMAT, version: 1, id: wid('w'), title: o.title ?? `World ${o.sizeKm} km`, created: Date.now(), cell: o.cell, w: n, h: n, range: o.range, layers, activeId: sculpt.id };
}

export const worldLevels = (d: { w: number; h: number }) => rootLevel(d.w, d.h);
export const worldMetres = (d: WorldDoc) => ({ w: d.w * d.cell, h: d.h * d.cell });
/** Tiles of the finest level the world is made of. */
export const worldTiles = (d: WorldDoc) => Math.ceil(d.w / T) * Math.ceil(d.h / T);
