import { describe, it, expect } from 'vitest';
import { Terrain } from '../src/core/terrain';
import { Evaluator } from '../src/core/graph';
import { OPS, stackGraph } from '../src/core/ops';
import { MIN_BIOME_BLEND, NO_SCALES, SPAN_STEPS, insidePath, pathCentre, biomeGeo, biomeShares, fadeAt, moveShape, newShape, pathNearest, pathScales, pointScales, setPointScale, withPointScales, shapeBounds, shapeField, shapePath, simplifyStroke, geoOf, PROFILES, PROFILE_FN, SHAPE_PRESETS, type Shape } from '../src/core/shapes';

const W = 200, H = 160;
const terrain = () => { const t = new Terrain(W, H); t.worldSize = 199 * 5; t.heightRange = 100; return t; }; // 5 m per texel
const shape = (p: Partial<Shape>): Shape => ({ ...newShape('hill', 995, 795), rough: 0, ...p });
const at = (t: Terrain, mx: number, my: number) => t.comp[Math.round(my / t.cell) * t.w + Math.round(mx / t.cell)];

describe('shapes', () => {
  it('fades from the footprint to the end of the falloff', () => {
    const e = geoOf(shape({ kind: 'ellipse', x: 500, y: 400, rx: 100, ry: 50, rot: 0, falloff: 40 }));
    expect(fadeAt(e, 500, 400)).toBeLessThan(0);
    expect(fadeAt(e, 600, 400)).toBeCloseTo(0);       // on the footprint, along x
    expect(fadeAt(e, 500, 450)).toBeCloseTo(0);       // and along y
    expect(fadeAt(e, 640, 400)).toBeCloseTo(1);       // end of the falloff
    expect(fadeAt(e, 500, 490)).toBeCloseTo(1);
    expect(fadeAt(e, 620, 400)).toBeGreaterThan(0.3);
    expect(fadeAt(e, 620, 400)).toBeLessThan(0.7);
    // turned a quarter: the long axis now runs along y
    expect(fadeAt({ ...e, rot: 90 }, 500, 500)).toBeCloseTo(0);
    const r = geoOf(shape({ kind: 'rect', x: 500, y: 400, rx: 100, ry: 50, rot: 0, falloff: 40 }));
    expect(fadeAt(r, 599, 449)).toBeLessThan(0);
    expect(fadeAt(r, 620, 400)).toBeCloseTo(0.5);
    expect(fadeAt(r, 600 + 40, 450 + 40)).toBeGreaterThan(1); // corners are rounded
    const l = geoOf(shape({ kind: 'line', x: 300, y: 400, x2: 700, y2: 400, rx: 20, falloff: 60 }));
    expect(fadeAt(l, 500, 410)).toBeLessThan(0);
    expect(fadeAt(l, 500, 450)).toBeCloseTo(0.5);
    expect(fadeAt(l, 760, 400)).toBeCloseTo(2 / 3);    // round caps at the ends
  });

  it('raises the terrain by its height, on top of what is below', () => {
    const t = terrain();
    t.addLayer({ name: 'base', blend: 'normal' }).data.fill(0.2);
    t.addLayer({ name: 'hill', kind: 'shape', shape: shape({ x: 500, y: 400, rx: 60, ry: 60, falloff: 100, amount: 30 }) });
    t.composite();
    expect(at(t, 500, 400)).toBeCloseTo(0.2 + 30 / 100);
    expect(at(t, 500 + 60 + 50, 400)).toBeCloseTo(0.2 + 0.15, 2); // half way down a smooth profile
    expect(at(t, 900, 100)).toBeCloseTo(0.2);
    expect(t.layers[1].data.length).toBe(0); // a shape stores no heights
    // lowering, and the layer's opacity
    t.layers[1].shape!.amount = -30; t.layers[1].opacity = 0.5;
    t.composite();
    expect(at(t, 500, 400)).toBeCloseTo(0.2 - 0.15);
  });

  it('levels the terrain to a height', () => {
    const t = terrain(), base = t.addLayer({ name: 'base', blend: 'normal' });
    for (let i = 0; i < base.data.length; i++) base.data[i] = (i % W) / W; // a slope
    t.addLayer({ name: 'pad', kind: 'shape', shape: shape({ kind: 'rect', x: 500, y: 400, rx: 80, ry: 60, falloff: 50, mode: 'set', amount: 40 }) });
    t.composite();
    expect(at(t, 500, 400)).toBeCloseTo(0.4);
    expect(at(t, 440, 360)).toBeCloseTo(0.4);
    expect(at(t, 50, 400)).toBeCloseTo(10 / W); // untouched outside
  });

  it('redraws only the shape after it moves, and matches a full recompute', () => {
    const t = terrain();
    t.addLayer({ name: 'base', blend: 'normal' }).data.fill(0.1);
    const l = t.addLayer({ name: 'ridge', kind: 'shape', shape: shape({ kind: 'line', x: 200, y: 200, x2: 600, y2: 500, rx: 15, falloff: 70, amount: 25, rough: 0.3 }) });
    t.composite();
    const before = shapeBounds(l.shape!, t.cell, W, H)!;
    l.shape = { ...l.shape!, x: 260, y: 150, x2: 700, y2: 420 };
    const after = shapeBounds(l.shape, t.cell, W, H)!;
    t.composite({ x0: Math.min(before.x0, after.x0), y0: Math.min(before.y0, after.y0), x1: Math.max(before.x1, after.x1), y1: Math.max(before.y1, after.y1) });
    const partial = t.comp.slice();
    const fresh = terrain();
    fresh.addLayer({ name: 'base', blend: 'normal' }).data.fill(0.1);
    fresh.addLayer({ name: 'ridge', kind: 'shape', shape: l.shape });
    fresh.composite();
    let m = 0; for (let i = 0; i < partial.length; i++) m = Math.max(m, Math.abs(partial[i] - fresh.comp[i]));
    expect(m).toBe(0);
  });

  it('draws the same in tiles as in one piece, and keeps the drawing when only the height changes', () => {
    const s = shape({ kind: 'ellipse', x: 480, y: 390, rx: 120, ry: 70, rot: 30, falloff: 90, rough: 0.5, roughScale: 60 });
    const whole = shapeField(geoOf(s), { w: W, h: H, cell: 5, range: 100 });
    const ev = new Evaluator({ w: W, h: H, cell: 1, range: 1 }, OPS, new Map(), { tile: 32 });
    const layer = { id: 'a', blend: 'add' as const, opacity: 1, visible: true, shape: s };
    const g = stackGraph([layer], 5, 100);
    const tiled = ev.field(g, 's:a');
    let m = 0; for (let i = 0; i < whole.length; i++) m = Math.max(m, Math.abs(whole[i] - tiled[i]));
    expect(m).toBe(0);
    expect(Math.max(...whole)).toBe(1);
    ev.resetStats();
    ev.field(stackGraph([{ ...layer, shape: { ...s, amount: 55 } }], 5, 100));
    expect(ev.stats.runs['s:a']).toBeUndefined(); // the strength field came from the cache
    ev.field(stackGraph([{ ...layer, shape: { ...s, falloff: 30 } }], 5, 100));
    expect(ev.stats.runs['s:a']).toBeGreaterThan(0);
  });

  it('turns into stored heights that give the same terrain', () => {
    const t = terrain(), base = t.addLayer({ name: 'base', blend: 'normal' });
    for (let i = 0; i < base.data.length; i++) base.data[i] = 0.3 + 0.2 * Math.sin(i / 37);
    const l = t.addLayer({ name: 'pad', kind: 'shape', opacity: 0.8, shape: shape({ kind: 'rect', x: 500, y: 400, rx: 90, ry: 50, rot: 20, falloff: 60, mode: 'set', amount: 35 }) });
    t.addLayer({ name: 'top' }).data.fill(0.01);
    t.composite();
    const want = t.comp.slice();
    const data = t.contribution(l);
    Object.assign(l, { data, shape: undefined, kind: 'sculpt', blend: 'add', opacity: 1 });
    l.version++;
    t.composite();
    let m = 0; for (let i = 0; i < want.length; i++) m = Math.max(m, Math.abs(want[i] - t.comp[i]));
    expect(m).toBeLessThan(1e-6);
  });

  it('knows which texels it can change', () => {
    const s = geoOf(shape({ kind: 'ellipse', x: 500, y: 400, rx: 50, ry: 50, falloff: 50, rough: 0 }));
    const b = shapeBounds(s, 5, W, H)!;
    expect(b.x0).toBeLessThanOrEqual(Math.floor((500 - 100) / 5));
    expect(b.x1).toBeGreaterThanOrEqual(Math.ceil((500 + 100) / 5));
    expect(shapeBounds({ ...s, x: -5000 }, 5, W, H)).toBeNull();
    const f = shapeField(s, { w: W, h: H, cell: 5, range: 100 });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (f[y * W + x] > 0) expect(x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1).toBe(true);
  });

  it('blends with Replace, Max and Min inside the shape only, from the ground at its rim', () => {
    for (const blend of ['normal', 'max', 'min'] as const) for (const amount of [30, -20]) {
      const t = terrain(), base = t.addLayer({ name: 'base', blend: 'normal' });
      for (let i = 0; i < base.data.length; i++) base.data[i] = 0.4 + 0.1 * Math.sin((i % W) / 9) * Math.cos(Math.floor(i / W) / 7);
      const s = shape({ kind: 'ellipse', x: 500, y: 400, rx: 60, ry: 60, falloff: 80, mode: 'add', amount });
      t.addLayer({ name: 'hill', kind: 'shape', blend, shape: s });
      t.composite();
      // the ground at the rim: the median of the base on the circle where the falloff ends
      const ring = Array.from({ length: 720 }, (_v, k) => at({ comp: base.data, cell: t.cell, w: W } as Terrain, 500 + 140 * Math.cos(k / 720 * 2 * Math.PI), 400 + 140 * Math.sin(k / 720 * 2 * Math.PI))).sort((a, b) => a - b);
      const ground = (ring[359] + ring[360]) / 2;
      const f = shapeField(geoOf(s), { w: W, h: H, cell: t.cell, range: 100 });
      let step = 0, top = 0;
      for (let i = 0; i < f.length; i++) {
        const b = base.data[i];
        if (f[i] === 0) expect(t.comp[i]).toBe(b);              // outside the outer circle: untouched
        else if (f[i] === 1) {                                  // on the flat top: the blend, with the height counted from the rim
          const d = t.comp[i] - (blend === 'normal' ? 0 : b);
          if (blend === 'normal') top = d; else if (d !== 0) top = t.comp[i];
          if (blend === 'max') expect(t.comp[i]).toBeGreaterThanOrEqual(b); else if (blend === 'min') expect(t.comp[i]).toBeLessThanOrEqual(b);
        }
        if (i % W) step = Math.max(step, Math.abs((t.comp[i] - t.comp[i - 1]) - (b - base.data[i - 1])));
      }
      expect(step).toBeLessThan(0.1); // no cliff at the edge
      if (blend === 'normal' || (blend === 'max') === (amount > 0)) expect(Math.abs(top - (ground + amount / 100))).toBeLessThan(0.01);
    }
  });

  it('gives two overlapping pits on Min the depth of one, and follows the ground below', () => {
    const t = terrain(), base = t.addLayer({ name: 'base', blend: 'normal' });
    base.data.fill(0.5);
    const pit = (x: number) => t.addLayer({ name: 'pit', kind: 'shape', blend: 'min', shape: shape({ kind: 'ellipse', x, y: 400, rx: 60, ry: 60, falloff: 40, mode: 'add', amount: -20 }) });
    pit(450); pit(550);
    t.composite();
    expect(at(t, 500, 400)).toBeGreaterThan(0.29);  // where both are at full depth: 20 m, not 40
    expect(at(t, 500, 400)).toBeLessThan(0.31);
    expect(at(t, 100, 100)).toBe(0.5);
    // sculpt the ground up under everything: a partial recomposite moves the whole of both pits
    for (let i = 0; i < base.data.length; i++) base.data[i] = 0.7;
    const r = t.composite({ x0: 0, y0: 0, x1: W - 1, y1: 3 });
    expect(r.y1).toBeGreaterThan(80);
    base.version++;
    t.composite();
    expect(at(t, 500, 400)).toBeGreaterThan(0.49);
    expect(at(t, 500, 400)).toBeLessThan(0.51);
  });

  it('applies a process inside the shape only', () => {
    const t = terrain(), base = t.addLayer({ name: 'base', blend: 'normal' });
    for (let i = 0; i < base.data.length; i++) base.data[i] = (i % W) / W; // a slope
    const fx = { op: 'terrace', params: { steps: 5, sharpness: 1, offset: 0 } };
    const l = t.addLayer({ name: 'steps', kind: 'shape', shape: shape({ kind: 'rect', x: 500, y: 400, rx: 150, ry: 100, falloff: 40, mode: 'fx', fx }) });
    t.composite();
    const row = Math.round(400 / t.cell) * W;
    // inside: hard steps, so neighbouring texels are mostly equal; outside: the slope as it was
    let flat = 0; for (let x = 75; x < 125; x++) if (t.comp[row + x] === t.comp[row + x + 1]) flat++;
    expect(flat).toBeGreaterThan(40);
    expect(t.comp[row + 10]).toBeCloseTo(10 / W);
    expect(t.comp[row + 190]).toBeCloseTo(190 / W);
    // the ground below changes: the effect follows it
    base.data.fill(0.25); base.version++;
    t.composite();
    expect(at(t, 500, 400)).toBeCloseTo(0.2); // 0.25 falls on the 0.2 step
    expect(at(t, 50, 50)).toBeCloseTo(0.25);
    // half opacity is half the effect
    l.opacity = 0.5;
    t.composite();
    expect(at(t, 500, 400)).toBeCloseTo(0.225);
  });

  it('lets neighbouring biomes fade into each other instead of meeting in a line', () => {
    const c = { w: W, h: H, cell: 5, range: 100 }, row = Math.round(400 / 5) * W;
    const at = (w: Float32Array, m: number) => w[row + Math.round(m / 5)];
    const steepest = (ws: Float32Array[], from = 0, to = W - 1) => { let j = 0; for (const w of ws) for (let x = from; x < to; x++) j = Math.max(j, Math.abs(w[row + x + 1] - w[row + x])); return j; };
    // two boxes that touch along x = 500 m, each with a 60 m blend
    const a = shape({ kind: 'rect', x: 350, y: 400, rx: 150, ry: 120, rot: 0, falloff: 60 });
    const b = shape({ kind: 'rect', x: 650, y: 400, rx: 150, ry: 120, rot: 0, falloff: 60 });
    const [wa, wb] = biomeShares([a, b], c);
    expect(at(wa, 300)).toBe(1);                       // deep inside A: all A
    expect(at(wb, 300)).toBe(0);
    expect(at(wa, 500)).toBeCloseTo(0.5);              // on the shared edge: half each
    expect(at(wb, 500)).toBeCloseTo(0.5);
    expect(at(wa, 530)).toBeGreaterThan(0.1);          // A reaches into B's side
    expect(at(wa, 530)).toBeLessThan(0.5);
    expect(at(wa, 570)).toBe(0);                       // and is gone past the blend
    expect(steepest([wa, wb])).toBeLessThan(0.15);     // a 12-texel band: no step from one texel to the next
    for (let i = 0; i < wa.length; i++) expect(wa[i] + wb[i]).toBeLessThanOrEqual(1 + 1e-6);
    // one biome drawn with no falloff, next to one with a wide blend: both fade over the wide one where they meet
    const hard = shape({ kind: 'rect', x: 350, y: 400, rx: 150, ry: 120, rot: 0, falloff: 0 });
    const [ha, hb] = biomeShares([hard, b], c);
    expect(at(ha, 500)).toBeCloseTo(0.5);
    expect(at(ha, 530)).toBeGreaterThan(0.1);          // it does not stop at its own edge inside the neighbour
    expect(steepest([ha, hb], 86, 120)).toBeLessThan(0.15); // smooth across the shared edge (430 m to 600 m)
    // on its free side it keeps its own, narrow edge (the minimum band)
    expect(at(ha, 200 - MIN_BIOME_BLEND * 5 - 10)).toBe(0);
    expect(at(ha, 200)).toBe(1);
    expect(biomeGeo(hard, 5).falloff).toBe(MIN_BIOME_BLEND * 5);
    expect(geoOf(shape({ falloff: 0 })).falloff).toBe(0); // an ordinary shape may be hard-edged
    // a biome on its own is its own field
    const [alone] = biomeShares([a], c), f = shapeField(biomeGeo(a, 5), c);
    expect(Array.from(alone)).toEqual(Array.from(f));
  });
});

describe('curved lines', () => {
  const line = (p: Partial<Shape> = {}) => geoOf(shape({ kind: 'line', x: 200, y: 400, x2: 800, y2: 400, rx: 20, falloff: 60, ...p }));

  it('passes through its bend points and stays a straight line without any', () => {
    expect(shapePath(line())).toEqual([200, 400, 800, 400]);
    const l = line({ pts: [400, 250, 600, 520] }), p = shapePath(l);
    expect(p.length).toBe((3 * SPAN_STEPS + 1) * 2);
    for (const [x, y] of [[200, 400], [400, 250], [600, 520], [800, 400]]) expect(pathNearest(p, x, y).d).toBeLessThan(1e-6);
    // the ridge follows the bend: full strength at the bend point, nothing on the straight run it left
    expect(fadeAt(l, 400, 250)).toBeLessThan(0);
    expect(fadeAt(l, 400, 400)).toBeGreaterThan(1);
    // points on top of each other do not break it
    expect(shapePath(line({ pts: [400, 250, 400, 250] })).every(Number.isFinite)).toBe(true);
  });

  it('gives the same field in tiles as point by point, and in a window', () => {
    const l = line({ pts: [350, 180, 520, 600, 700, 300], rough: 0.3 }), c = { w: W, h: H, cell: 5, range: 100 };
    const f = shapeField(l, c), smooth = shapeField({ ...l, rough: 0 }, c);
    let m = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = fadeAt(l, x * 5, y * 5), want = t >= 1 ? 0 : t <= 0 ? 1 : (1 - t) * (1 - t) * (3 - 2 * (1 - t));
      m = Math.max(m, Math.abs(smooth[y * W + x] - want));
    }
    expect(m).toBeLessThan(1e-6);
    const part = shapeField(l, { ...c, w: 70, h: 50, ox: 60, oy: 40, fw: W, fh: H });
    for (let y = 0; y < 50; y++) for (let x = 0; x < 70; x++) expect(part[y * 70 + x]).toBe(f[(y + 40) * W + x + 60]);
    // nothing outside the texels it says it can change
    const b = shapeBounds(l, 5, W, H)!;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) expect(f[y * W + x]).toBe(0);
    expect(b.y1 * 5).toBeGreaterThan(600); // the bounds follow the bend, not just the two ends
  });

  it('can be wider and higher at one of its points than at the others', () => {
    const base = shape({ kind: 'line', x: 100, y: 400, x2: 900, y2: 400, pts: [500, 400], rx: 20, falloff: 40, profile: 'linear', amount: 10 });
    expect(pointScales(base)).toEqual({ w: [1, 1, 1], h: [1, 1, 1], l: [0, 0, 0] });
    expect(pathScales(base, shapePath(base).length)).toBeNull();
    // twice as wide in the middle: the flat top and the falloff both double there, the ends stay as they were
    const wide = setPointScale(base, 'w', 1, 2);
    expect(wide.pw).toEqual([1, 2, 1]);
    expect(wide.ph).toBeUndefined();
    expect(fadeAt(wide, 500, 440)).toBeCloseTo(0);
    expect(fadeAt(wide, 500, 480)).toBeCloseTo(0.5);
    expect(fadeAt(wide, 100, 420)).toBeCloseTo(0, 1);
    expect(fadeAt(base, 500, 480)).toBeCloseTo(1.5);
    const b = shapeBounds(wide, 5, W, H)!;
    expect(b.y1).toBe(Math.ceil((400 + 120) / 5));
    // back to 1 everywhere: nothing is stored
    expect(setPointScale(wide, 'w', 1, 1).pw).toBeUndefined();
    expect(withPointScales(wide, NO_SCALES).pw).toBeUndefined();
    // half as high at the start: only where the heights are asked for, the area stays whole
    const low = setPointScale(base, 'h', 0, 0.5), c = { w: W, h: H, cell: 5, range: 100 };
    const area = shapeField(low, c), tall = shapeField(low, c, true), i = (x: number, y: number) => (y / 5) * W + x / 5;
    expect(area[i(100, 400)]).toBe(1);
    expect(tall[i(100, 400)]).toBeCloseTo(0.5);
    expect(tall[i(500, 400)]).toBeCloseTo(1);
    expect(tall[i(300, 400)]).toBeGreaterThan(0.5);
    expect(tall[i(300, 400)]).toBeLessThan(1);
    // a ridge that drops from point to point drops all the way, without a step at the point in between
    const down = withPointScales(base, { w: [1, 1, 1], h: [1, 0.6, 0.2], l: [0, 0, 0] }), dn = shapeField(down, c, true);
    for (let x = 105; x <= 900; x += 5) expect(dn[i(x, 400)]).toBeLessThan(dn[i(x - 5, 400)]);
    expect(dn[i(500, 400)]).toBeCloseTo(0.6);
    expect(dn[i(495, 400)] - dn[i(505, 400)]).toBeGreaterThan(0.005);
    // the width does the same: a line that narrows from point to point narrows all the way, and never beyond its points
    const taper = withPointScales(base, { w: [2, 1.2, 0.4], h: [1, 1, 1], l: [0, 0, 0] }), tp = shapePath(taper), ts = pathScales(taper, tp)!;
    for (let j = 1; j < ts.w.length; j++) expect(ts.w[j]).toBeLessThan(ts.w[j - 1]);
    expect([ts.w[0], ts.w[SPAN_STEPS], ts.w[2 * SPAN_STEPS]].map(v => +v.toFixed(4))).toEqual([2, 1.2, 0.4]);
    expect(ts.w[SPAN_STEPS - 1] - ts.w[SPAN_STEPS + 1]).toBeGreaterThan(0.02); // no flat step at the middle point
    expect(fadeAt(taper, 500, 400 + 20 * 1.2)).toBeCloseTo(0, 1);
    const tb = shapeBounds(taper, 5, W, H)!, tf = shapeField(taper, c);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < tb.x0 || x > tb.x1 || y < tb.y0 || y > tb.y1) expect(tf[y * W + x]).toBe(0);
    // a point higher than both its neighbours is a crest: nothing in between is higher
    const crest = shapeField(setPointScale(base, 'h', 1, 2), c, true);
    for (let x = 100; x <= 900; x += 5) expect(crest[i(x, 400)]).toBeLessThanOrEqual(2 + 1e-6);
    expect(crest[i(500, 400)]).toBeCloseTo(2);
    // tiles and point by point agree
    const f = shapeField(wide, c);
    for (const [x, y] of [[500, 470], [300, 430], [700, 455], [95, 400], [905, 410]]) {
      const t = fadeAt(wide, x, y);
      expect(f[i(x, y)]).toBeCloseTo(t <= 0 ? 1 : t >= 1 ? 0 : 1 - t, 5);
    }
    // on the terrain: the ridge is lower where its point is
    const t = terrain();
    t.addLayer({ name: 'Ridge', kind: 'shape', blend: 'add', shape: low });
    t.composite();
    expect(at(t, 100, 400)).toBeCloseTo(0.05);
    expect(at(t, 900, 400)).toBeCloseTo(0.1);
    // a levelled line keeps its plain area
    t.layers[t.layers.length - 1].shape = { ...low, mode: 'set', amount: 50 };
    t.layers[t.layers.length - 1].version++;
    t.composite();
    expect(at(t, 100, 400)).toBeCloseTo(0.5);
  });

  it('levels the ground to a height that slopes from point to point', () => {
    // a road from 20 m at its start, over 30 m and 60 m, to 60 m at its end
    const road = shape({ kind: 'line', x: 100, y: 400, x2: 900, y2: 400, pts: [300, 400, 700, 400], rx: 20, falloff: 20, mode: 'set', amount: 20, pl: [0, 10, 40, 40] });
    const t = terrain();
    t.addLayer({ name: 'base', blend: 'normal' }).data.fill(0.9);
    const l = t.addLayer({ name: 'road', kind: 'shape', shape: road });
    t.composite();
    for (const [x, h] of [[100, 20], [300, 30], [700, 60], [900, 60]]) expect(at(t, x, 400) * 100).toBeCloseTo(h, 3);
    // it only climbs, also in between, and is level across the road
    let last = 0;
    for (let x = 100; x <= 900; x += 5) { const h = at(t, x, 400); expect(h).toBeGreaterThanOrEqual(last - 1e-6); last = h; expect(at(t, x, 415)).toBeCloseTo(h, 5); }
    expect(at(t, 500, 400) * 100).toBeGreaterThan(40);
    expect(at(t, 500, 400) * 100).toBeLessThan(50);
    expect(at(t, 500, 100)).toBeCloseTo(0.9);            // the ground beside it stays
    // the line's own level moves all of it; without levels of their own the points share one
    l.shape = { ...road, amount: 30 }; l.version++;
    t.composite();
    expect(at(t, 300, 400) * 100).toBeCloseTo(40, 3);
    l.shape = withPointScales(road, NO_SCALES); l.version++;
    t.composite();
    expect(at(t, 700, 400) * 100).toBeCloseTo(20, 3);
    // the same in tiles as in one piece
    l.shape = road; l.version++;
    t.composite();
    const whole = t.comp.slice();
    t.composite({ x0: 40, y0: 70, x1: 90, y1: 90 });
    expect(Array.from(t.comp)).toEqual(Array.from(whole));
    // a raising line does not use the levels
    expect(shapeField({ ...road, pl: undefined }, { w: W, h: H, cell: 5, range: 100 }, 'level').some(v => v !== 0)).toBe(false);
  });

  it('moves with all its points', () => {
    const m = moveShape(line({ pts: [400, 250] }), 10, -20);
    expect([m.x, m.y, m.x2, m.y2, m.pts]).toEqual([210, 380, 810, 380, [410, 230]]);
    expect(moveShape(line(), 1, 1).pts).toBeUndefined();
  });

  it('reduces a drawn stroke to a few points that follow it', () => {
    const raw: number[] = [];
    for (let i = 0; i <= 300; i++) raw.push(100 + i * 2, 400 + Math.sin(i / 40) * 120 + (i % 2));
    const p = simplifyStroke(raw, 6);
    expect(p.length / 2).toBeLessThanOrEqual(24);
    expect(p.length / 2).toBeGreaterThan(3);
    expect(p.slice(0, 2)).toEqual(raw.slice(0, 2));
    expect(p.slice(-2)).toEqual(raw.slice(-2));
    const path = shapePath(line({ x: p[0], y: p[1], x2: p[p.length - 2], y2: p[p.length - 1], pts: p.slice(2, -2) }));
    let far = 0;
    for (let i = 0; i < raw.length; i += 2) far = Math.max(far, pathNearest(path, raw[i], raw[i + 1]).d);
    expect(far).toBeLessThan(15);
    expect(simplifyStroke(raw, 0.01, 8).length / 2).toBeLessThanOrEqual(8);
  });
});

describe('drawn outlines', () => {
  // an L: a hollow corner at (500, 400)
  const L = [300, 200, 500, 200, 500, 400, 700, 400, 700, 600, 300, 600];
  const poly = (p: Partial<Shape> = {}) => geoOf(shape({ kind: 'poly', pts: L, falloff: 40, ...p }));

  it('is a closed curve through its points, full inside and fading outside', () => {
    const s = poly(), p = shapePath(s);
    expect(p.length).toBe((6 * SPAN_STEPS + 1) * 2);
    expect(p.slice(-2)).toEqual(p.slice(0, 2));
    for (let i = 0; i < L.length; i += 2) expect(pathNearest(p, L[i], L[i + 1]).d).toBeLessThan(1e-6);
    expect(insidePath(p, 400, 400)).toBe(true);
    expect(insidePath(p, 620, 280)).toBe(false); // in the hollow of the L
    expect(fadeAt(s, 400, 400)).toBeLessThan(0);
    expect(fadeAt(s, 100, 100)).toBeGreaterThan(1);
    // half way through the falloff, 20 m out from the left side (which bulges between its points)
    let left = Infinity;
    for (let i = 0; i < p.length; i += 2) left = Math.min(left, p[i]);
    expect(fadeAt(s, left - 20, 400)).toBeCloseTo(0.5, 1);
    expect(fadeAt(s, left - 40, 400)).toBeCloseTo(1, 1);
    const [cx, cy] = pathCentre(p);
    expect(insidePath(p, cx, cy)).toBe(true);
    // too few points: nothing, and no error
    expect(shapePath(poly({ pts: [1, 2, 3, 4] }))).toEqual([]);
    expect(shapeBounds(poly({ pts: [] }), 5, W, H)).toBeNull();
    expect(shapeField(poly({ pts: undefined }), { w: W, h: H, cell: 5, range: 100 }).some(v => v > 0)).toBe(false);
  });

  it('gives the same field in tiles as point by point, in a window, and inside its bounds', () => {
    const s = poly({ falloff: 25 }), c = { w: W, h: H, cell: 5, range: 100 }, f = shapeField(s, c);
    let m = 0, full = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = fadeAt(s, x * 5, y * 5), want = t >= 1 ? 0 : t <= 0 ? 1 : (1 - t) * (1 - t) * (3 - 2 * (1 - t));
      m = Math.max(m, Math.abs(f[y * W + x] - want));
      if (f[y * W + x] === 1) full++;
    }
    expect(m).toBeLessThan(1e-6);
    expect(full).toBeGreaterThan(3000); // the inside is filled, also far from the outline
    const rough = shapeField({ ...s, rough: 0.4 }, c);
    const part = shapeField({ ...s, rough: 0.4 }, { ...c, w: 90, h: 70, ox: 50, oy: 30, fw: W, fh: H });
    for (let y = 0; y < 70; y++) for (let x = 0; x < 90; x++) expect(part[y * 90 + x]).toBe(rough[(y + 30) * W + x + 50]);
    const b = shapeBounds({ ...s, rough: 0.4 }, 5, W, H)!;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) expect(rough[y * W + x]).toBe(0);
  });

  it('raises the terrain as a plateau with that outline', () => {
    const t = terrain();
    t.addLayer({ name: 'base', blend: 'normal' }).data.fill(0.1);
    t.addLayer({ name: 'mesa', kind: 'shape', shape: shape({ kind: 'poly', pts: L, falloff: 30, amount: 40 }) });
    t.composite();
    expect(at(t, 400, 400)).toBeCloseTo(0.5);
    expect(at(t, 620, 280)).toBeLessThan(0.3);
    expect(at(t, 900, 100)).toBeCloseTo(0.1);
  });
});

describe('landform shapes', () => {
  it('every profile rises from the edge to the footprint without stepping back', () => {
    for (const p of PROFILES) {
      const f = PROFILE_FN[p.id];
      expect(f(0), p.id).toBeCloseTo(0, 6);
      expect(f(1), p.id).toBeCloseTo(1, 6);
      for (let i = 1; i <= 200; i++) expect(f(i / 200), p.id).toBeGreaterThanOrEqual(f((i - 1) / 200) - 1e-9);
    }
    // a cliff is nearly full height a third of the way in; terraces have flats between their steps
    expect(PROFILE_FN.cliff(0.35)).toBe(1);
    expect(PROFILE_FN.terraced(0.3)).toBeCloseTo(PROFILE_FN.terraced(0.35), 6);
  });

  it('every preset makes a shape of its kind, the carved ones below the ground', () => {
    for (const p of SHAPE_PRESETS) {
      const s = newShape(p.id, 4000, 4000);
      expect(PROFILES.some(x => x.id === s.profile), p.id).toBe(true);
      expect(Number.isFinite(s.amount) && s.falloff > 0, p.id).toBe(true);
    }
    for (const id of ['canyon', 'gorge', 'fjord', 'valley']) { const s = newShape(id, 4000, 4000); expect(s.kind).toBe('line'); expect(s.amount).toBeLessThan(0); }
    // a canyon cut into flat ground: deepest along the line, untouched far from it, with benches on the way down
    const s = newShape('canyon', 4000, 4000), c = { w: 201, h: 201, cell: 20, range: 1000 };
    const f = shapeField({ ...geoOf(s), rough: 0 }, c);
    expect(f[100 * 201 + 100]).toBe(1);
    expect(f[5 * 201 + 100]).toBe(0);
    const col = Array.from({ length: 14 }, (_v, k) => f[(100 - k) * 201 + 100]);
    expect(new Set(col.map(v => v.toFixed(2))).size).toBeLessThan(col.length); // some neighbours are level: a bench
  });
});
