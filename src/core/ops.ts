// The operators the evaluation core knows: the layer blend, every whole-map process, and the
// terrain generator. Each wraps the existing implementation and adds what the evaluator needs
// to know about it: how far around a texel it reads.

import type { OpDef, Graph, GNode } from './graph';
import { RASTER } from './graph';
import * as F from './filters';
import { generate, defaultGen, type GenParams } from './generate';
import type { Blend } from './terrain';

export interface BlendP { mode: Blend; opacity: number }

/** A layer over what is below it. Inputs: below, layer. */
const blend: OpDef<BlendP> = {
  id: 'blend', label: 'Blend', inputs: ['below', 'layer'], defaults: { mode: 'add', opacity: 1 },
  reach: () => 0,
  cache: false,
  run([below, d], _c, p) {
    const out = new Float32Array(below.length), a = p.opacity;
    switch (p.mode) {
      case 'add': for (let i = 0; i < out.length; i++) out[i] = below[i] + d[i] * a; break;
      case 'normal': for (let i = 0; i < out.length; i++) out[i] = below[i] + (d[i] - below[i]) * a; break;
      case 'max': for (let i = 0; i < out.length; i++) { const c = below[i]; out[i] = d[i] > c ? c + (d[i] - c) * a : c; } break;
      case 'min': for (let i = 0; i < out.length; i++) { const c = below[i]; out[i] = d[i] < c ? c + (d[i] - c) * a : c; } break;
    }
    return out;
  },
};

const one = <P>(id: string, label: string, defaults: P, reach: OpDef<P>['reach'], fn: (h: Float32Array, c: F.Ctx, p: P, prog?: (l: string, f: number) => void) => Float32Array): OpDef<P> =>
  ({ id, label, inputs: ['height'], defaults, reach, run: ([h], c, p, prog) => fn(h, c, p, prog) });

export const OPS: Record<string, OpDef> = Object.fromEntries(([
  blend,
  // three box-blur passes of the rounded radius, each reading that far to both sides
  one<F.SmoothP>('smooth', 'Smooth', { radius: 4, keepDetail: 0 }, p => Math.max(1, Math.round(p.radius)) * 3, F.smooth),
  one<F.TerraceP>('terrace', 'Terraces', { steps: 10, sharpness: 0.6, offset: 0 }, () => 0, F.terrace),
  one<F.LevelsP>('levels', 'Levels', { inLo: 0, inHi: 1, gamma: 1, outLo: 0, outHi: 1 }, () => 0, F.levels),
  // the slope mask looks at the four neighbours
  one<F.NoiseP>('noise', 'Noise', { scale: 24, amount: 0.03, detail: 5, kind: 'fbm', seed: 3, slopeMask: 0 }, p => (p.slopeMask > 0 ? 1 : 0), F.addNoise),
  one<F.FalloffP>('falloff', 'Edge falloff', { width: 0.25, floor: 0, roundness: 0.6 }, () => 0, F.edgeFalloff),
  // these depend on the lowest and highest point of the whole field
  one<{}>('normalize', 'Normalise', {}, () => 'all', h => F.normalize(h)),
  one<{}>('invert', 'Invert', {}, () => 'all', h => F.invert(h)),
  // material and water travel across the whole field
  one<F.ThermalP>('thermal', 'Thermal erosion', { talus: 33, iterations: 40, strength: 0.5 }, () => 'all', F.thermal),
  one<F.HydraulicP>('hydraulic', 'Hydraulic erosion', F.DEFAULT_HYDRAULIC, () => 'all', F.hydraulic),
  {
    id: 'generate', label: 'Generator', inputs: [], defaults: defaultGen(), reach: () => 'all',
    run: (_in, c, p, prog) => generate(c.w, c.h, p, f => prog?.('Generating terrain', f)),
  } satisfies OpDef<GenParams>,
] as OpDef[]).map(o => [o.id, o]));

/**
 * Runs one operator on a whole field, outside a graph (what the Process menu does).
 * Throws for an unknown operator.
 */
export function runWhole(id: string, inputs: Float32Array[], c: F.Ctx, params: any, prog?: (l: string, f: number) => void): Float32Array {
  const op = OPS[id];
  if (!op) throw new Error('Unknown process');
  return op.run(inputs, c, params, prog);
}

/**
 * The layer stack as a graph: each visible layer is a raster (keyed by the layer's id) blended
 * over everything below it. Evaluating it gives what Terrain.composite gives.
 */
export function stackGraph(layers: { id: string; blend: Blend; opacity: number; visible: boolean }[]): Graph {
  const nodes: Record<string, GNode> = {};
  let below: string | null = null;
  for (const l of layers) {
    if (!l.visible || l.opacity <= 0) continue;
    nodes[`r:${l.id}`] = { id: `r:${l.id}`, op: RASTER, params: { key: l.id }, in: [] };
    nodes[`b:${l.id}`] = { id: `b:${l.id}`, op: 'blend', params: { mode: l.blend, opacity: l.opacity }, in: [below, `r:${l.id}`] };
    below = `b:${l.id}`;
  }
  if (!below) { nodes.empty = { id: 'empty', op: 'levels', params: { inLo: 0, inHi: 1, gamma: 1, outLo: 0, outHi: 0 }, in: [null] }; below = 'empty'; }
  return { nodes, out: below };
}
