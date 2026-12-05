// The operators the evaluation core knows: the layer blend, every whole-map process, and the
// terrain generator. Each wraps the existing implementation and adds what the evaluator needs
// to know about it: how far around a texel it reads.

import type { OpDef, Graph, GNode } from './graph';
import { RASTER } from './graph';
import * as F from './filters';
import { generate, defaultGen, type GenParams } from './generate';
import type { Blend } from './terrain';
import { areaOf, biomeGeo, geoOf, newShape, shapeField, type Shape, type ShapeGeo } from './shapes';
import { BELOW, liveNodes, type NodeGraph } from './nodegraph';

export interface BlendP { mode: Blend; opacity: number; /** Multiplies the layer before blending (a shape's height). Default 1. */ gain?: number; /** Added to the layer after the gain (the ground a shape's height is measured from). Default 0. */ base?: number }

/** A layer over what is below it. Inputs: below, layer. */
const blend: OpDef<BlendP> = {
  id: 'blend', label: 'Blend', inputs: ['below', 'layer'], defaults: { mode: 'add', opacity: 1 },
  reach: () => 0,
  cache: false,
  run: ([below, d], _c, p) => blendOver(below, d, p),
};

function blendOver(below: Float32Array, d: Float32Array, p: BlendP, mask?: Float32Array): Float32Array {
  const out = new Float32Array(below.length), a = p.opacity, g = p.gain ?? 1, b = p.base ?? 0;
  if (g !== 1 || b !== 0) { const s = new Float32Array(d.length); for (let i = 0; i < s.length; i++) s[i] = d[i] * g + b; d = s; }
  switch (p.mode) {
    case 'add': for (let i = 0; i < out.length; i++) out[i] = below[i] + d[i] * a; break;
    case 'normal': for (let i = 0; i < out.length; i++) out[i] = below[i] + (d[i] - below[i]) * a; break;
    case 'max': for (let i = 0; i < out.length; i++) { const c = below[i]; out[i] = d[i] > c ? c + (d[i] - c) * a : c; } break;
    case 'min': for (let i = 0; i < out.length; i++) { const c = below[i]; out[i] = d[i] < c ? c + (d[i] - c) * a : c; } break;
  }
  // the mask eases in over the outer part of the fade (1 - (1 - m)^4), so most of the slope keeps its own form
  if (mask) for (let i = 0; i < out.length; i++) {
    const m = mask[i];
    if (m >= 1) continue;
    if (!(m > 0)) { out[i] = below[i]; continue; }
    const q = (1 - m) * (1 - m);
    out[i] = below[i] + (out[i] - below[i]) * (1 - q * q);
  }
  return out;
}

/**
 * A layer over what is below it, inside the mask (0..1): where the mask is 0 the ground stays
 * as it is, and from there the layer eases in. This is how a shape is blended with Replace, Max or Min, where "no
 * shape" is not the same as "height 0"; fading with the mask keeps the edge free of a step.
 * Inputs: below, layer, mask.
 */
const blendIn: OpDef<BlendP> = {
  id: 'blendin', label: 'Blend inside', inputs: ['below', 'layer', 'mask'], defaults: { mode: 'normal', opacity: 1 },
  reach: () => 0,
  cache: false,
  run: ([below, d, m], _c, p) => blendOver(below, d, p, m),
};

/** Pulls what is below towards a fixed height, as strongly as the mask says. Inputs: below, mask (0..1). */
const level: OpDef<{ level: number; opacity: number }> = {
  id: 'level', label: 'Level', inputs: ['below', 'mask'], defaults: { level: 0, opacity: 1 },
  reach: () => 0,
  cache: false,
  run([below, m], _c, p) {
    const out = new Float32Array(below.length);
    for (let i = 0; i < out.length; i++) out[i] = below[i] + (p.level - below[i]) * m[i] * p.opacity;
    return out;
  },
};

/** Like Level, with a level that differs from place to place. Inputs: below, mask (0..1), offset (added to the level). */
const levelBy: OpDef<{ level: number; opacity: number }> = {
  id: 'levelby', label: 'Level along a line', inputs: ['below', 'mask', 'offset'], defaults: { level: 0, opacity: 1 },
  reach: () => 0,
  cache: false,
  run([below, m, off], _c, p) {
    const out = new Float32Array(below.length);
    for (let i = 0; i < out.length; i++) out[i] = below[i] + (p.level + off[i] - below[i]) * m[i] * p.opacity;
    return out;
  },
};

/** A changed version of the ground, shown as strongly as the mask says. Inputs: below, changed, mask (0..1). */
const mix: OpDef<{ opacity: number }> = {
  id: 'mix', label: 'Mix', inputs: ['below', 'changed', 'mask'], defaults: { opacity: 1 },
  reach: () => 0,
  cache: false,
  run([below, ch, m], _c, p) {
    const out = new Float32Array(below.length);
    for (let i = 0; i < out.length; i++) out[i] = below[i] + (ch[i] - below[i]) * m[i] * p.opacity;
    return out;
  },
};

/** Where the ground is steep: 0 below `lo` degrees, 1 above `hi`. A mask for mixes. */
const slopemask: OpDef<{ lo: number; hi: number }> = {
  id: 'slopemask', label: 'Slope mask', inputs: ['height'], defaults: { lo: 10, hi: 30 },
  reach: () => 1,
  run([h], c, p) {
    const out = new Float32Array(h.length), k = c.range / c.cell, span = Math.max(1e-6, p.hi - p.lo);
    for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) {
      const i = y * c.w + x, xl = x > 0 ? i - 1 : i, xr = x < c.w - 1 ? i + 1 : i, yu = y > 0 ? i - c.w : i, yd = y < c.h - 1 ? i + c.w : i;
      const deg = (Math.atan(Math.hypot((h[xr] - h[xl]) / Math.max(1, xr - xl), (h[yd] - h[yu]) / Math.max(1, (yd - yu) / c.w)) * k) * 180) / Math.PI;
      const t = Math.min(1, Math.max(0, (deg - p.lo) / span));
      out[i] = t * t * (3 - 2 * t);
    }
    return out;
  },
};

/** Where the ground is high: 0 below `lo`, 1 above `hi` (fractions of the height range). A mask for mixes. */
const heightmask: OpDef<{ lo: number; hi: number }> = {
  id: 'heightmask', label: 'Height mask', inputs: ['height'], defaults: { lo: 0.3, hi: 0.6 },
  reach: () => 0,
  run([h], _c, p) {
    const out = new Float32Array(h.length), span = Math.max(1e-6, p.hi - p.lo);
    for (let i = 0; i < out.length; i++) { const t = Math.min(1, Math.max(0, (h[i] - p.lo) / span)); out[i] = t * t * (3 - 2 * t); }
    return out;
  },
};

/** The strength field of a shape (core/shapes.ts). `cell` is the metres per texel it was placed on. */
const shape: OpDef<ShapeGeo & { cell: number; heights?: boolean | 'level' }> = {
  id: 'shape', label: 'Shape', inputs: [], defaults: { ...geoOf(newShape('hill', 1000, 1000)), cell: 1 },
  reach: () => 0,
  run: (_in, c, p) => shapeField(p, { ...c, cell: p.cell }, p.heights ?? false),
};

const one = <P>(id: string, label: string, defaults: P, reach: OpDef<P>['reach'], fn: (h: Float32Array, c: F.Ctx, p: P, prog?: (l: string, f: number) => void) => Float32Array): OpDef<P> =>
  ({ id, label, inputs: ['height'], defaults, reach, run: ([h], c, p, prog) => fn(h, c, p, prog) });

export const OPS: Record<string, OpDef> = Object.fromEntries(([
  blend, blendIn, level, levelBy, mix, shape, slopemask, heightmask,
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
  { ...one<F.ThermalP>('thermal', 'Thermal erosion', { talus: 33, iterations: 40, strength: 0.5 }, () => 'all', F.thermal), heavy: true },
  { ...one<F.HydraulicP>('hydraulic', 'Hydraulic erosion', F.DEFAULT_HYDRAULIC, () => 'all', F.hydraulic), heavy: true },
  {
    id: 'generate', label: 'Generator', inputs: [], defaults: defaultGen(), reach: () => 'all',
    run: (_in, c, p, prog) => generate(c.w, c.h, { ...p, world: p.world ?? c.cell * (Math.max(c.w, c.h) - 1), range: p.range ?? c.range }, f => prog?.('Generating terrain', f)),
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
 * Tells stackGraph the height (as stored, 0..1 of the range) a shape's own height is measured
 * from when it is blended with Replace, Max or Min: the ground at its rim. `below` is the stack
 * under the layer (null: nothing), `geo` the shape's area. Without it that height is 0.
 */
export type GroundAt = (layer: StackLayer, geo: ShapeGeo, below: Graph | null) => number;

/** What stackGraph needs to know about a layer. */
export interface StackLayer { id: string; blend: Blend; opacity: number; visible: boolean; shape?: Shape; graph?: NodeGraph; biome?: unknown }

/**
 * The layer stack as a graph: each visible layer blended over everything below it. A layer is
 * stored heights (a raster keyed by the layer's id) or a shape. `cell` and `range` are the
 * terrain's metres per texel and metres for height 1; shapes need them. Evaluating the graph
 * gives what Terrain.composite gives.
 */
export function stackGraph(layers: StackLayer[], cell = 1, range = 1, ground?: GroundAt): Graph {
  const nodes: Record<string, GNode> = {};
  let below: string | null = null;
  for (const l of layers) {
    if (!l.visible || l.opacity <= 0) continue;
    const src = `${l.shape ? 's' : 'r'}:${l.id}`, out = `b:${l.id}`;
    if (l.graph) {
      // the layer's own node graph, spliced in: its 'below' nodes are the stack so far
      const live = liveNodes(l.graph), byId = new Map(l.graph.nodes.map(n => [n.id, n]));
      // a node whose operator is unknown here feeds zeros, like an unconnected input
      const ref = (id: string | null): string | null => {
        const n = byId.get(id ?? '');
        return !n || !live.has(n.id) ? null : n.op === BELOW ? below : OPS[n.op] ? `g:${l.id}:${n.id}` : null;
      };
      for (const n of l.graph.nodes) {
        if (!live.has(n.id) || !OPS[n.op]) continue;
        const id = `g:${l.id}:${n.id}`;
        // a shape node is placed in metres: it needs to know the size of a texel
        nodes[id] = { id, op: n.op, params: n.op === 'shape' ? { ...n.params, cell } : n.params, in: OPS[n.op].inputs.map((_p, k) => ref(n.in[k] ?? null)) };
      }
      if (l.graph.out === null) continue; // nothing wired to the result: the layer changes nothing
      nodes[out] = { id: out, op: 'blend', params: { mode: l.blend, opacity: l.opacity }, in: [below, ref(l.graph.out)] };
      below = out;
      continue;
    }
    if (!l.shape) {
      nodes[src] = { id: src, op: RASTER, params: { key: l.id }, in: [] };
      nodes[out] = { id: out, op: 'blend', params: { mode: l.blend, opacity: l.opacity }, in: [below, src] };
    } else {
      // the strength field depends only on the geometry, so changing the height does not redraw it
      // a line's height along it counts only where it raises or lowers; a levelled area or an effect keeps its plain area
      const tall = l.shape.mode === 'add' && !!l.shape.ph, geo = l.biome ? biomeGeo(l.shape, cell) : geoOf(l.shape);
      nodes[src] = { id: src, op: 'shape', params: tall ? { ...geo, cell, heights: true } : { ...areaOf(geo), cell }, in: [] };
      const fx = l.shape.mode === 'fx' && l.shape.fx && OPS[l.shape.fx.op] ? l.shape.fx : null;
      if (fx) {
        // a process applied to the ground below, kept only inside the shape
        nodes[`f:${l.id}`] = { id: `f:${l.id}`, op: fx.op, params: fx.params, in: [below] };
        nodes[out] = { id: out, op: 'mix', params: { opacity: l.opacity }, in: [below, `f:${l.id}`, src] };
      } else if (l.shape.mode === 'set' && l.shape.kind === 'line' && l.shape.pl) {
        // a line whose level changes along it (a sloping road): the level it has at every texel it reaches
        nodes[`v:${l.id}`] = { id: `v:${l.id}`, op: 'shape', params: { ...geo, cell, heights: 'level' }, in: [] };
        nodes[out] = { id: out, op: 'levelby', params: { level: l.shape.amount / range, opacity: l.opacity }, in: [below, src, `v:${l.id}`] };
      } else if (l.shape.mode === 'set') nodes[out] = { id: out, op: 'level', params: { level: l.shape.amount / range, opacity: l.opacity }, in: [below, src] };
      else {
        const params: BlendP = { mode: l.blend, opacity: l.opacity, gain: l.shape.mode === 'fx' ? 0 : l.shape.amount / range };
        if (l.blend === 'add') nodes[out] = { id: out, op: 'blend', params, in: [below, src] };
        else {
          // the shape's height counts from the ground at its rim, not from 0
          if (ground && l.shape.mode === 'add') params.base = ground(l, areaOf(geo), below ? { nodes, out: below } : null);
          // Replace, Max, Min: only inside the shape, fading out across its falloff, or the 0 around it would count as a height
          let area = src;
          if (tall) { area = `a:${l.id}`; nodes[area] = { id: area, op: 'shape', params: { ...areaOf(geo), cell }, in: [] }; } // a line's height can be 0 where the line still is
          nodes[out] = { id: out, op: 'blendin', params, in: [below, src, area] };
        }
      }
    }
    below = out;
  }
  if (!below) { nodes.empty = { id: 'empty', op: 'levels', params: { inLo: 0, inHi: 1, gamma: 1, outLo: 0, outHi: 0 }, in: [null] }; below = 'empty'; }
  return { nodes, out: below };
}
