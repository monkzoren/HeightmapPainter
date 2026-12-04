import { describe, it, expect } from 'vitest';
import { Evaluator, Raster, checkGraph, RASTER, type Graph, type GNode, type Domain, type HeavyJob } from '../src/core/graph';
import { OPS, stackGraph, runWhole } from '../src/core/ops';
import { Terrain, type Blend } from '../src/core/terrain';
import * as F from '../src/core/filters';
import { mulberry } from '../src/core/noise';
import { geoOf, newShape, shapeField } from '../src/core/shapes';
import { cloneNodes, connect, consumers, dissolveNode, insertOnWire, isolate, liveNodes, nodeId, removeNode, removeNodes, starterGraph, tidy, wouldLoop, type UNode } from '../src/core/nodegraph';

const W = 150, H = 110; // not a multiple of the tile size, so edge tiles are partial
const D: Domain = { w: W, h: H, cell: 2, range: 100 };
const ctx: F.Ctx = { w: W, h: H, cell: 2, range: 100 };

function noiseField(seed: number): Float32Array {
  const r = mulberry(seed), a = new Float32Array(W * H);
  for (let i = 0; i < a.length; i++) a[i] = r();
  return F.boxBlur(a, W, H, 3, 2); // smooth enough to have slopes worth measuring
}
const node = (id: string, op: string, params: any, ...inputs: (string | null)[]): GNode => ({ id, op, params, in: inputs });
const graph = (out: string, ...nodes: GNode[]): Graph => ({ out, nodes: Object.fromEntries(nodes.map(n => [n.id, n])) });
const maxDiff = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const setup = (tile = 32) => {
  const base = new Raster(noiseField(1), W, H, tile);
  const rasters = new Map([['base', base]]);
  return { base, rasters, ev: new Evaluator(D, OPS, rasters, { tile }) };
};
const src = node('src', RASTER, { key: 'base' });

describe('evaluation core', () => {
  it('gives the layer stack the same result as Terrain.composite', () => {
    const t = new Terrain(W, H);
    const modes: Blend[] = ['normal', 'add', 'max', 'min', 'add'];
    modes.forEach((blend, k) => t.addLayer({ name: `L${k}`, blend, opacity: [1, 0.6, 0.8, 0.5, 1][k], data: noiseField(10 + k), visible: k !== 4 }));
    t.composite();
    const rasters = new Map(t.layers.map(l => [l.id, new Raster(l.data, W, H, 32)]));
    const out = new Evaluator(D, OPS, rasters, { tile: 32 }).field(stackGraph(t.layers));
    expect(maxDiff(out, t.comp)).toBe(0);
    // an empty stack is flat zero
    expect(new Evaluator(D, OPS, new Map(), { tile: 32 }).field(stackGraph([])).every(v => v === 0)).toBe(true);
  });

  it('evaluates every operator in tiles to what it gives on the whole field', () => {
    const cases: [string, any][] = [
      ['smooth', { radius: 3, keepDetail: 0.5 }], ['terrace', OPS.terrace.defaults], ['levels', { inLo: 0.2, inHi: 0.8, gamma: 1.7, outLo: 0.1, outHi: 0.9 }],
      ['noise', { ...OPS.noise.defaults, slopeMask: 0.7 }], ['falloff', OPS.falloff.defaults], ['normalize', {}], ['invert', {}],
      ['thermal', { talus: 20, iterations: 5, strength: 0.5 }],
    ];
    for (const [op, params] of cases) {
      const { base, ev } = setup();
      const tiled = ev.field(graph('n', src, node('n', op, params, 'src')));
      const whole = runWhole(op, [base.data], ctx, params);
      // running sums start in a different place in a tile, so allow rounding noise
      expect(maxDiff(tiled, whole), op).toBeLessThan(1e-5);
    }
  });

  it('returns any window, across tile borders', () => {
    const { ev } = setup();
    const g = graph('n', src, node('n', 'smooth', { radius: 2, keepDetail: 0 }, 'src'));
    const whole = ev.field(g), win = { x0: 27, y0: 30, w: 70, h: 41 }, part = ev.field(g, 'n', win);
    for (let y = 0; y < win.h; y++) for (let x = 0; x < win.w; x++) expect(part[y * win.w + x]).toBe(whole[(y + win.y0) * W + x + win.x0]);
  });

  it('re-runs only what a changed setting affects', () => {
    const { ev } = setup();
    const g = graph('lv', src, node('sm', 'smooth', { radius: 2, keepDetail: 0 }, 'src'), node('lv', 'levels', { ...OPS.levels.defaults }, 'sm'));
    ev.field(g);
    const tiles = ev.tilesX * ev.tilesY;
    expect(ev.stats.runs).toEqual({ sm: tiles, lv: tiles });
    ev.resetStats();
    ev.field(g); // nothing changed: all from the cache
    expect(ev.stats.runs).toEqual({});
    g.nodes.lv = { ...g.nodes.lv, params: { ...g.nodes.lv.params, gamma: 2 } };
    ev.field(g); // downstream setting: the smooth is reused
    expect(ev.stats.runs).toEqual({ lv: tiles });
    ev.resetStats();
    g.nodes.sm = { ...g.nodes.sm, params: { radius: 3, keepDetail: 0 } };
    ev.field(g); // upstream setting: both re-run
    expect(ev.stats.runs).toEqual({ sm: tiles, lv: tiles });
  });

  it('re-runs only the tiles near a brush stroke', () => {
    const { base, ev } = setup(32);
    const g = graph('lv', src, node('sm', 'smooth', { radius: 2, keepDetail: 0 }, 'src'), node('lv', 'levels', { ...OPS.levels.defaults }, 'sm'));
    const before = ev.field(g);
    ev.resetStats();
    // paint inside raster tile (1,1): the tiles that read from it are that one and its 8 neighbours
    for (let y = 44; y < 52; y++) for (let x = 44; x < 52; x++) base.data[y * W + x] += 0.5;
    base.touch(44, 44, 51, 51);
    const after = ev.field(g);
    expect(ev.tilesX * ev.tilesY).toBe(20);
    expect(ev.stats.runs).toEqual({ sm: 9, lv: 9 });
    expect(after[48 * W + 48]).not.toBe(before[48 * W + 48]);
    expect(after[5 * W + 140]).toBe(before[5 * W + 140]);
    expect(maxDiff(after, runWhole('smooth', [base.data], ctx, { radius: 2, keepDetail: 0 }))).toBeLessThan(1e-5);
    // a point operator directly on the raster re-runs only the edited tile
    const g2 = graph('lv', src, node('lv', 'levels', { ...OPS.levels.defaults }, 'src'));
    ev.field(g2);
    ev.resetStats();
    base.data[40 * W + 40] += 0.5;
    base.touch(40, 40, 40, 40);
    ev.field(g2);
    expect(ev.stats.runs).toEqual({ lv: 1 });
  });

  it('runs a whole-field operator once and shares it between tiles', () => {
    const { base, ev } = setup();
    const g = graph('lv', src, node('nm', 'normalize', {}, 'src'), node('lv', 'levels', { ...OPS.levels.defaults }, 'nm'));
    ev.field(g);
    expect(ev.stats.runs.nm).toBe(1);
    ev.resetStats();
    base.data[0] = 5; // a new highest point changes every texel
    base.touch(0, 0, 0, 0);
    const out = ev.field(g);
    expect(ev.stats.runs).toEqual({ nm: 1, lv: ev.tilesX * ev.tilesY });
    expect(Math.max(...out)).toBe(1);
  });

  it('evaluates a node that feeds two others once', () => {
    const { ev } = setup();
    const g = graph('mix', src, node('sm', 'smooth', { radius: 4, keepDetail: 0 }, 'src'), node('tr', 'terrace', OPS.terrace.defaults, 'sm'),
      node('mix', 'blend', { mode: 'max', opacity: 1 }, 'sm', 'tr'));
    ev.field(g);
    expect(ev.stats.runs.sm).toBe(ev.tilesX * ev.tilesY);
  });

  it('generates a terrain as a source node', () => {
    const ev = new Evaluator(D, OPS, new Map(), { tile: 64 });
    const g = graph('f', node('gen', 'generate', { ...OPS.generate.defaults, seed: 7 }), node('f', 'falloff', OPS.falloff.defaults, 'gen'));
    const out = ev.field(g);
    expect(ev.stats.runs.gen).toBe(1);
    expect(out[0]).toBeCloseTo(0, 5); // the falloff floors the corner
    expect(Math.max(...out)).toBeGreaterThan(0.1);
  });

  it('stays inside its memory budget and still gives the right answer', () => {
    const base = new Raster(noiseField(1), W, H, 32);
    const ev = new Evaluator(D, OPS, new Map([['base', base]]), { tile: 32, budget: 20000 });
    const g = graph('n', src, node('n', 'smooth', { radius: 2, keepDetail: 0 }, 'src'));
    const out = ev.field(g);
    expect(ev.cachedBytes).toBeLessThanOrEqual(20000);
    expect(maxDiff(out, runWhole('smooth', [base.data], ctx, { radius: 2, keepDetail: 0 }))).toBeLessThan(1e-5);
  });

  it('refuses a graph it cannot evaluate', () => {
    const { ev } = setup();
    expect(() => ev.field(graph('a', node('a', 'levels', {}, 'b'), node('b', 'levels', {}, 'a')))).toThrow(/loop/);
    expect(() => checkGraph(graph('a', node('a', 'nope', {})), OPS)).toThrow(/Unknown operator/);
    expect(() => checkGraph(graph('a', node('a', 'levels', {}, 'gone')), OPS)).toThrow(/does not exist/);
    const small = new Evaluator(D, OPS, new Map([['base', new Raster(new Float32Array(16), 4, 4)]]));
    expect(() => small.field(graph('src', src))).toThrow(/4 × 4/);
  });
});

describe('terrain compositing on the graph', () => {
  // the compositor as it was before the graph: every visible layer, bottom to top
  const reference = (t: Terrain, upTo = t.layers.length) => {
    const out = new Float32Array(t.n);
    for (const l of t.layers.slice(0, upTo)) {
      if (!l.visible || l.opacity <= 0) continue;
      const d = l.data, a = l.opacity;
      for (let i = 0; i < out.length; i++) {
        const c = out[i];
        switch (l.blend) {
          case 'add': out[i] = c + d[i] * a; break;
          case 'normal': out[i] = c + (d[i] - c) * a; break;
          case 'max': if (d[i] > c) out[i] = c + (d[i] - c) * a; break;
          case 'min': if (d[i] < c) out[i] = c + (d[i] - c) * a; break;
        }
      }
    }
    return out;
  };
  const make = () => {
    const t = new Terrain(W, H);
    (['normal', 'add', 'max', 'min'] as Blend[]).forEach((blend, k) => t.addLayer({ name: `L${k}`, blend, opacity: [1, 0.7, 0.9, 0.4][k], data: noiseField(20 + k) }));
    t.composite();
    return t;
  };

  it('follows every kind of change to the stack', () => {
    const t = make();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // a brush stamp: heights change inside a rectangle, and only that rectangle is asked for
    const l = t.layers[1], r = { x0: 60, y0: 20, x1: 75, y1: 70 };
    for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) l.data[y * W + x] += 0.3;
    t.composite(r);
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // layer settings
    t.layers[2].opacity = 0.2; t.layers[0].visible = false; t.layers[3].blend = 'add';
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // heights replaced by another array, as undo and merge do, then put back
    const top = t.layers[3], kept = top.data;
    top.data = noiseField(99); top.version++;
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    top.data = kept; top.version++;
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // heights rewritten in place, with the version bumped
    t.layers[1].data.fill(0.25); t.layers[1].version++;
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // layers removed, added and reordered
    const gone = t.layers.splice(2, 1)[0];
    t.addLayer({ name: 'new', blend: 'add', data: noiseField(5) });
    t.layers.unshift(gone);
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
    // no layers at all
    t.layers = [];
    t.composite();
    expect(t.comp.every(v => v === 0)).toBe(true);
  });

  it('gives what is below a layer', () => {
    const t = make();
    expect(maxDiff(t.compositeBelow(t.layers[2]), reference(t, 2))).toBe(0);
    expect(t.compositeBelow(t.layers[0]).every(v => v === 0)).toBe(true);
    const below = t.compositeBelow(t.layers[3]);
    below.fill(7); // the caller's own array: the layers are untouched
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
  });

  it('survives a resize', () => {
    const t = make();
    t.w = 40; t.h = 30; t.comp = new Float32Array(1200);
    for (const l of t.layers) { l.data = new Float32Array(1200).fill(0.1); l.version++; }
    t.composite();
    expect(maxDiff(t.comp, reference(t))).toBe(0);
  });
});

describe('node graph layers', () => {
  const D2: Domain = { w: W, h: H, cell: 2, range: 100 };
  it('makes the layer from the terrain below, through the wired nodes', () => {
    const t = new Terrain(W, H);
    t.worldSize = (W - 1) * 2; t.heightRange = 100;
    const base = t.addLayer({ name: 'base', blend: 'normal', data: noiseField(3) });
    const g = starterGraph();
    const l = t.addLayer({ name: 'nodes', kind: 'graph', blend: 'normal', graph: g });
    expect(l.data.length).toBe(0);
    t.composite();
    // by hand: terraces where the slope mask says so
    const c = { ...ctx, cell: t.cell, range: 100 };
    const ter = runWhole('terrace', [base.data], c, g.nodes[1].params), mask = runWhole('slopemask', [base.data], c, g.nodes[2].params);
    const want = runWhole('mix', [base.data, ter, mask], c, { opacity: 1 });
    expect(maxDiff(t.comp, want)).toBeLessThan(1e-6);
    expect(Math.max(...mask)).toBeGreaterThan(0.5);
    // nothing wired to the result: the layer changes nothing
    l.graph = { ...g, out: null }; l.version++;
    t.composite();
    expect(maxDiff(t.comp, base.data)).toBe(0);
    // half opacity is half way
    l.graph = g; l.opacity = 0.5; l.version++;
    t.composite();
    expect(t.comp[777]).toBeCloseTo((base.data[777] + want[777]) / 2, 6);
  });

  it('uses a shape node as a mask, placed in metres', () => {
    const t = new Terrain(W, H);
    t.worldSize = (W - 1) * 4; t.heightRange = 100; // 4 m per texel
    const base = t.addLayer({ name: 'base', blend: 'normal', data: noiseField(3) });
    const geo = geoOf({ ...newShape('plateau', (W - 1) * 4, (H - 1) * 4), x: 300, y: 220, rx: 90, ry: 60, rot: 25, falloff: 50, rough: 0 });
    const b = nodeId(), ter = nodeId(), sh = nodeId(), mix = nodeId();
    t.addLayer({ name: 'nodes', kind: 'graph', blend: 'normal', graph: { out: mix, nodes: [
      { id: b, op: 'below', params: {}, in: [], x: 0, y: 0 }, { id: ter, op: 'terrace', params: { steps: 6, sharpness: 1, offset: 0 }, in: [b], x: 0, y: 0 },
      { id: sh, op: 'shape', params: geo, in: [], x: 0, y: 0 }, { id: mix, op: 'mix', params: { opacity: 1 }, in: [b, ter, sh], x: 0, y: 0 }] } });
    t.composite();
    const c = { ...ctx, cell: 4, range: 100 }, mask = shapeField(geo, c);
    const want = runWhole('mix', [base.data, runWhole('terrace', [base.data], c, { steps: 6, sharpness: 1, offset: 0 }), mask], c, { opacity: 1 });
    expect(maxDiff(t.comp, want)).toBeLessThan(1e-6);
    const at = (mx: number, my: number) => Math.round(my / 4) * W + Math.round(mx / 4);
    expect(mask[at(300, 220)]).toBe(1);                              // the mask sits where the metres say
    expect(t.comp[at(40, 40)]).toBe(base.data[at(40, 40)]);          // outside the shape: untouched
    // the same graph on a terrain twice as large in metres: the shape keeps its place in metres, so covers fewer texels
    t.worldSize *= 2;
    t.composite();
    expect(maxDiff(t.comp, want)).toBeGreaterThan(1e-4);
  });

  it('edits without ever making a loop', () => {
    const g = starterGraph(), [below, terrace, slope, mix] = g.nodes.map(n => n.id);
    expect(wouldLoop(g, mix, terrace)).toBe(true);
    expect(connect(g, mix, terrace, 0)).toBeNull();
    expect(connect(g, terrace, terrace, 0)).toBeNull();
    const re = connect(g, slope, mix, 1)!;
    expect(re.nodes.find(n => n.id === mix)!.in).toEqual([below, slope, slope]);
    expect(connect(g, null, mix, 2)!.nodes.find(n => n.id === mix)!.in[2]).toBeNull();
    const cut = removeNode(g, terrace);
    expect(cut.nodes.length).toBe(3);
    expect(cut.nodes.find(n => n.id === mix)!.in).toEqual([below, null, slope]);
    expect(removeNode(g, mix).out).toBeNull();
    expect([...liveNodes(cut)].sort()).toEqual([below, slope, mix].sort());
    // a graph with an unknown operator still evaluates: that node feeds zeros
    const odd = { ...g, nodes: g.nodes.map(n => (n.id === terrace ? { ...n, op: 'from-the-future' } : n)) };
    const ev = new Evaluator(D2, OPS, new Map([['b', new Raster(noiseField(3), W, H, 32)]]), { tile: 32 });
    const out = ev.field(stackGraph([{ id: 'b', blend: 'normal', opacity: 1, visible: true }, { id: 'n', blend: 'normal', opacity: 1, visible: true, graph: odd }], 2, 100));
    expect(out.length).toBe(W * H);
  });
});

describe('heavy operators handed over', () => {
  const thermal = { talus: 12, iterations: 6, strength: 0.6 };
  const build = () => {
    const base = new Raster(noiseField(4), W, H, 32);
    const ev = new Evaluator(D, OPS, new Map([['base', base]]), { tile: 32 });
    const jobs: HeavyJob[] = [];
    ev.defer = j => jobs.push({ ...j, inputs: j.inputs.map(a => a.slice()) });
    const g = graph('lv', src, node('er', 'thermal', thermal, 'src'), node('lv', 'levels', { ...OPS.levels.defaults, gamma: 2 }, 'er'));
    return { base, ev, jobs, g };
  };
  const done = (ev: Evaluator, j: HeavyJob) => ev.provide(j.key, j.node, runWhole(j.op, j.inputs, j.ctx, j.params));

  it('shows the input until the result is given back, then the real thing', () => {
    const { base, ev, jobs, g } = build();
    const first = ev.field(g);
    expect(jobs.length).toBe(1);
    expect(ev.stats.runs.er).toBeUndefined();                   // not run in place
    expect(ev.wanted.size).toBe(1);
    expect(maxDiff(first, runWhole('levels', [base.data], ctx, g.nodes.lv.params))).toBeLessThan(1e-6); // erosion skipped for now
    ev.field(g);
    expect(jobs.length).toBe(1);                                // asked for once
    done(ev, jobs[0]);
    const real = ev.field(g);
    expect(ev.wanted.size).toBe(0);
    const want = runWhole('levels', [runWhole('thermal', [base.data], ctx, thermal)], ctx, g.nodes.lv.params);
    expect(maxDiff(real, want)).toBeLessThan(1e-6);
    expect(maxDiff(real, first)).toBeGreaterThan(1e-4);
    // nothing made from the placeholder was kept
    ev.resetStats();
    expect(maxDiff(ev.field(g), want)).toBeLessThan(1e-6);
    expect(ev.stats.runs).toEqual({});
  });

  it('shows the last result while a new one is worked out', () => {
    const { base, ev, jobs, g } = build();
    ev.field(g); done(ev, jobs[0]);
    const settled = ev.field(g);
    base.data[50 * W + 60] += 0.4; base.touch(60, 50, 60, 50);   // the ground under the erosion changes
    const meanwhile = ev.field(g);
    expect(jobs.length).toBe(2);
    expect(maxDiff(meanwhile, settled)).toBe(0);                // still the old erosion, not a jump back to no erosion
    done(ev, jobs[1]);
    expect(maxDiff(ev.field(g), settled)).toBeGreaterThan(0);
    // a dropped job may be asked for again
    base.data[0] += 0.1; base.touch(0, 0, 0, 0);
    ev.field(g); ev.forget(jobs[2].key); ev.field(g);
    expect(jobs.length).toBe(4);
    expect(jobs[3].key).toBe(jobs[2].key);
  });

  it('waits for an upstream heavy node before asking for the next', () => {
    const { ev, jobs } = build();
    const g = graph('b', src, node('a', 'thermal', thermal, 'src'), node('b', 'thermal', { ...thermal, iterations: 3 }, 'a'));
    ev.field(g);
    expect(jobs.map(j => j.node)).toEqual(['a']);                // b's input is not final yet
    expect(ev.wanted.size).toBe(2);
    done(ev, jobs[0]);
    ev.field(g);
    expect(jobs.map(j => j.node)).toEqual(['a', 'b']);
    done(ev, jobs[1]);
    ev.field(g);
    expect(ev.wanted.size).toBe(0);
  });

  it('runs in place without a hand-over, and through a terrain', () => {
    const base = new Raster(noiseField(4), W, H, 32), ev = new Evaluator(D, OPS, new Map([['base', base]]), { tile: 32 });
    expect(maxDiff(ev.field(graph('er', src, node('er', 'thermal', thermal, 'src'))), runWhole('thermal', [base.data], ctx, thermal))).toBeLessThan(1e-6);
    // a terrain with an erosion node in a graph layer: provisional until the job is answered
    const t = new Terrain(W, H);
    t.worldSize = (W - 1) * 2; t.heightRange = 100;
    t.addLayer({ name: 'base', blend: 'normal', data: noiseField(4) });
    const b = nodeId(), e = nodeId();
    t.addLayer({ name: 'nodes', kind: 'graph', blend: 'normal', graph: { out: e, nodes: [{ id: b, op: 'below', params: {}, in: [], x: 0, y: 0 }, { id: e, op: 'thermal', params: thermal, in: [b], x: 0, y: 0 }] } });
    const jobs: any[] = [];
    t.onHeavy = j => jobs.push({ ...j, inputs: j.inputs.map((a: Float32Array) => a.slice()) });
    t.composite();
    expect(t.pending.size).toBe(1);
    expect(maxDiff(t.comp, t.layers[0].data)).toBe(0);
    expect(t.provide(jobs[0], runWhole(jobs[0].op, jobs[0].inputs, jobs[0].ctx, jobs[0].params))).toBe(true);
    t.composite();
    expect(t.pending.size).toBe(0);
    expect(maxDiff(t.comp, t.layers[0].data)).toBeGreaterThan(1e-4);
    // a result for a terrain that was rescaled since no longer fits
    t.heightRange = 200;
    t.composite();
    expect(t.provide(jobs[0], new Float32Array(W * H))).toBe(false);
  });
});


describe('node previews', () => {
  it('samples a node at evenly spaced texels, from the same tiles as the field', () => {
    const { ev } = setup();
    const g = graph('n', src, node('n', 'smooth', { radius: 2, keepDetail: 0 }, 'src'));
    const whole = ev.field(g), s = ev.samples(g, 'n', 12, 9);
    expect(s.length).toBe(108);
    for (let j = 0; j < 9; j++) for (let i = 0; i < 12; i++)
      expect(s[j * 12 + i]).toBe(whole[Math.floor(((j + 0.5) * H) / 9) * W + Math.floor(((i + 0.5) * W) / 12)]);
    const runs = { ...ev.stats.runs };
    ev.samples(g, 'n', 12, 9);
    expect(ev.stats.runs).toEqual(runs); // everything was stored: nothing ran again
  });

  it('shows any node of a graph layer, used or not, without starting heavy work', () => {
    const t = new Terrain(W, H);
    t.addLayer({ name: 'base', data: noiseField(3) });
    const g = starterGraph(), [below, terrace, slope] = g.nodes.map(n => n.id);
    const spare = nodeId(), ero = nodeId();
    g.nodes.push({ id: spare, op: 'invert', params: {}, in: [terrace], x: 0, y: 0 }, { id: ero, op: 'thermal', params: OPS.thermal.defaults, in: [below], x: 0, y: 0 });
    const l = t.addLayer({ name: 'nodes', kind: 'graph', blend: 'normal', graph: g });
    const jobs: any[] = [];
    t.onHeavy = j => jobs.push(j);
    t.composite();
    const pick = (a: Float32Array) => { const o = new Float32Array(30); for (let j = 0; j < 5; j++) for (let i = 0; i < 6; i++) o[j * 6 + i] = a[Math.floor(((j + 0.5) * H) / 5) * W + Math.floor(((i + 0.5) * W) / 6)]; return o; };
    const base = t.layers[0].data, ctx2: F.Ctx = { w: W, h: H, cell: t.cell, range: t.heightRange };
    expect(maxDiff(t.nodeSamples(l, below, 6, 5)!, pick(base))).toBe(0);
    expect(maxDiff(t.nodeSamples(l, terrace, 6, 5)!, pick(runWhole('terrace', [base], ctx2, g.nodes[1].params)))).toBeLessThan(1e-5);
    const sl = t.nodeSamples(l, slope, 6, 5)!;
    expect(sl.every(v => v >= 0 && v <= 1)).toBe(true);
    // a node the result does not use
    expect(maxDiff(t.nodeSamples(l, spare, 6, 5)!, pick(runWhole('invert', [runWhole('terrace', [base], ctx2, g.nodes[1].params)], ctx2, {})))).toBeLessThan(1e-5);
    // an erosion node nobody uses: its input for now, and no job
    expect(maxDiff(t.nodeSamples(l, ero, 6, 5)!, pick(base))).toBe(0);
    expect(jobs.length).toBe(0);
    expect(t.nodeSamples(l, 'nope', 6, 5)).toBeNull();
    // once it is the result, the composite still hands the work over
    l.graph = { ...g, out: ero }; l.version++;
    t.composite();
    expect(jobs.length).toBe(1);
    t.nodeSamples(l, ero, 6, 5);
    t.composite();
    expect(jobs.length).toBe(1);
  });
});

describe('node graph editing', () => {
  const mk = (id: string, op: string, ...inputs: (string | null)[]): UNode => ({ id, op, params: {}, in: inputs, x: 0, y: 0 });
  // below -> terrace -> smooth -> mix(below, smooth, slope(below))
  const g = () => ({ out: 'mix', nodes: [mk('below', 'below'), mk('terrace', 'terrace', 'below'), mk('smooth', 'smooth', 'terrace'), mk('slope', 'slopemask', 'below'), mk('mix', 'mix', 'below', 'smooth', 'slope')] });

  it('removes several nodes at once and unhooks what they fed', () => {
    const r = removeNodes(g(), ['smooth', 'slope']);
    expect(r.nodes.map(n => n.id)).toEqual(['below', 'terrace', 'mix']);
    expect(r.nodes.find(n => n.id === 'mix')!.in).toEqual(['below', null, null]);
    expect(r.out).toBe('mix');
    expect(removeNodes(g(), ['mix']).out).toBeNull();
  });

  it('lists what a node feeds, and isolates a selection', () => {
    expect(consumers(g(), 'below')).toEqual([{ id: 'terrace', port: 0 }, { id: 'slope', port: 0 }, { id: 'mix', port: 0 }]);
    const r = isolate(g(), ['terrace', 'smooth']);
    expect(r.nodes.find(n => n.id === 'terrace')!.in).toEqual([null]); // from outside: gone
    expect(r.nodes.find(n => n.id === 'smooth')!.in).toEqual(['terrace']); // inside: kept
    expect(r.nodes.find(n => n.id === 'mix')!.in).toEqual(['below', null, 'slope']);
  });

  it('copies nodes with the wires between them', () => {
    const src = g().nodes.filter(n => n.id === 'terrace' || n.id === 'smooth');
    src[0].params = { steps: 4, nested: { a: 1 } };
    const [t2, s2] = cloneNodes(src, 30, 40);
    expect(t2.id).not.toBe('terrace');
    expect(s2.in).toEqual([t2.id]); // rewired to the copy
    expect(t2.in).toEqual(['below']); // still fed from outside
    expect([t2.x, t2.y]).toEqual([30, 40]);
    t2.params.nested.a = 2;
    expect(src[0].params.nested.a).toBe(1); // settings are not shared
    // pasted into another graph: wires to nodes that are not there are dropped
    expect(cloneNodes(src, 0, 0, () => false)[0].in).toEqual([null]);
  });

  it('puts a node on a wire, and takes one out again', () => {
    const a = insertOnWire(g(), mk('inv', 'invert', null), 'mix', 1);
    expect(a.nodes.find(n => n.id === 'inv')!.in).toEqual(['smooth']);
    expect(a.nodes.find(n => n.id === 'mix')!.in).toEqual(['below', 'inv', 'slope']);
    const b = dissolveNode(a, 'inv');
    expect(b.nodes.find(n => n.id === 'mix')!.in).toEqual(['below', 'smooth', 'slope']);
    expect(b.nodes.some(n => n.id === 'inv')).toBe(false);
    // dissolving the result hands the result to what fed it
    expect(dissolveNode({ ...g(), out: 'smooth' }, 'smooth').out).toBe('terrace');
  });

  it('tidies into columns in evaluation order without overlaps', () => {
    const before = g();
    before.nodes.forEach((n, k) => { n.x = 500 - k * 37; n.y = 80 + (k % 2) * 300; });
    const r = tidy(before, () => ({ w: 190, h: 100 }));
    const at = (id: string) => r.nodes.find(n => n.id === id)!;
    for (const n of r.nodes) for (const v of n.in) if (v) expect(at(v).x + 190).toBeLessThanOrEqual(n.x); // inputs are to the left
    expect(at('terrace').x).toBe(at('slope').x);
    expect(Math.abs(at('terrace').y - at('slope').y)).toBeGreaterThanOrEqual(100);
    expect(Math.min(...r.nodes.map(n => n.x))).toBe(Math.min(...before.nodes.map(n => n.x)));
    expect(r.out).toBe('mix');
    expect(r.nodes.map(n => n.in)).toEqual(before.nodes.map(n => n.in)); // only positions change
  });
});
