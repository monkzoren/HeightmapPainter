// One piece of baking, described so that it can be done anywhere: in place, or on a bake worker.
//
// A job blends a list of layers over a window (generated ground is worked out from its
// settings; anything stored or already baked comes along as numbers) and, for erosion, runs
// droplets over the result and returns what they changed. It depends on nothing but its own
// contents, so the same job gives the same numbers on any thread.

import { hydraulic, type HydraulicP } from '../core/filters';
import { genWindow, type GenP } from './generator';
import type { Win } from './grid';

export type StepBlend = 'add' | 'normal' | 'max' | 'min';
export type Step = { gen: GenP; blend: StepBlend; o: number } | { data: Float32Array; blend: StepBlend; o: number };

export interface Job {
  steps: Step[];
  win: Win;
  /** Metres between the window's samples. */
  cell: number;
  /** Erode the blend and return the difference. `up`: added to the blend first (the erosion of the level above). */
  erode?: { up: Float32Array | null; range: number; params: HydraulicP; /** Use the graphics card where there is one. */ gpu?: boolean };
}

/** Erosion done somewhere other than the processor: returns null where it cannot. */
export type Eroder = (h: Float32Array, c: { w: number; h: number; cell: number; range: number }, p: HydraulicP) => Float32Array | null;

export function runJob(j: Job, gpu?: Eroder): Float32Array {
  const n = j.win.w * j.win.h, acc = new Float32Array(n);
  for (const s of j.steps) {
    const v = 'gen' in s ? genWindow(s.gen, j.win, j.cell) : s.data, o = s.o;
    if (s.blend === 'add') for (let k = 0; k < n; k++) acc[k] += v[k] * o;
    else if (s.blend === 'normal') for (let k = 0; k < n; k++) acc[k] += (v[k] - acc[k]) * o;
    else if (s.blend === 'max') for (let k = 0; k < n; k++) { if (v[k] > acc[k]) acc[k] += (v[k] - acc[k]) * o; }
    else for (let k = 0; k < n; k++) { if (v[k] < acc[k]) acc[k] += (v[k] - acc[k]) * o; }
  }
  const e = j.erode;
  if (!e) return acc;
  if (e.up) for (let k = 0; k < n; k++) acc[k] += e.up[k];
  const ctx = { w: j.win.w, h: j.win.h, cell: j.cell, range: e.range };
  const out = (e.gpu && gpu ? gpu(acc, ctx, e.params) : null) ?? hydraulic(acc, ctx, e.params);
  for (let k = 0; k < n; k++) out[k] -= acc[k];
  return out;
}

/** True if the job is worth sending to another thread. */
export const isHeavy = (j: Job) => !!j.erode || j.steps.some(s => 'gen' in s);
