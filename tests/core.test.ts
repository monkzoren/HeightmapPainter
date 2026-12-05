import { describe, it, expect } from 'vitest';
import { Terrain, resample } from '../src/core/terrain';
import { TileRecorder, History, layerSnapshot } from '../src/core/history';
import { Stroke, DEFAULT_BRUSH, applyRamp } from '../src/core/brush';
import { generate, defaultGen, PRESETS, algoOf } from '../src/core/generate';
import * as F from '../src/core/filters';
import { importSettings, presetSize } from '../src/export';
import { DEFAULT_SURFACE, previewSim, PREVIEW_RES } from '../src/core/surface';

const mk = (w = 64, h = 64) => {
  const t = new Terrain(w, h);
  t.worldSize = w - 1;
  t.heightRange = 100;
  return t;
};

describe('layer compositing', () => {
  it('blends add / normal / max / min with opacity', () => {
    const t = mk(4, 1);
    t.addLayer({ name: 'base', blend: 'normal', data: Float32Array.from([0.2, 0.4, 0.6, 0.8]) });
    t.addLayer({ name: 'add', blend: 'add', opacity: 0.5, data: Float32Array.from([0.2, 0.2, 0.2, 0.2]) });
    t.composite();
    expect([...t.comp].map(v => +v.toFixed(4))).toEqual([0.3, 0.5, 0.7, 0.9]);
    t.addLayer({ name: 'max', blend: 'max', data: Float32Array.from([1, 0, 1, 0]) });
    t.composite();
    expect([...t.comp].map(v => +v.toFixed(4))).toEqual([1, 0.5, 1, 0.9]);
    t.addLayer({ name: 'min', blend: 'min', opacity: 0.5, data: Float32Array.from([0, 0, 0, 0]) });
    t.composite();
    expect([...t.comp].map(v => +v.toFixed(4))).toEqual([0.5, 0.25, 0.5, 0.45]);
    expect([...t.compositeBelow(t.layers[2])].map(v => +v.toFixed(4))).toEqual([0.3, 0.5, 0.7, 0.9]);
  });

  it('ignores hidden layers and recomposites a rectangle', () => {
    const t = mk(8, 8);
    const base = t.addLayer({ name: 'b', blend: 'normal', data: new Float32Array(64).fill(0.5) });
    const s = t.addLayer({ name: 's', blend: 'add', data: new Float32Array(64).fill(0.1) });
    t.composite();
    expect(t.comp[10]).toBeCloseTo(0.6);
    s.visible = false;
    t.composite({ x0: 0, y0: 0, x1: 3, y1: 3 });
    expect(t.comp[0]).toBeCloseTo(0.5);
    expect(t.comp[63]).toBeCloseTo(0.6); // outside the rect: untouched
    expect(base.data[0]).toBe(0.5);
  });

  it('samples bilinearly and measures slope in degrees', () => {
    const t = mk(3, 1);
    t.worldSize = 2; t.heightRange = 1; // 1 m texels
    t.comp.set([0, 1, 2]);
    expect(t.sample(0.5, 0)).toBeCloseTo(0.5);
    expect(t.slopeAt(1, 0)).toBeCloseTo(45, 0);
  });
});

describe('resample', () => {
  it('keeps the corners when changing between engine sizes', () => {
    const src = new Float32Array(9 * 9);
    for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) src[y * 9 + x] = x / 8;
    const out = resample(src, 9, 9, 17, 17);
    expect(out[0]).toBeCloseTo(0);
    expect(out[16]).toBeCloseTo(1);
    expect(out[8]).toBeCloseTo(0.5);
  });
  it('area-averages when shrinking', () => {
    const src = new Float32Array(16).map((_, i) => (i % 2 ? 1 : 0));
    const out = resample(src, 4, 4, 2, 2);
    expect([...out]).toEqual([0.5, 0.5, 0.5, 0.5]);
  });
});

describe('undo', () => {
  it('tile recorder swaps back and forth', () => {
    const t = mk(130, 70);
    const l = t.addLayer({ name: 's' });
    const rec = new TileRecorder(l, t.w, t.h);
    rec.touch(60, 10, 70, 20);
    for (let y = 10; y <= 20; y++) for (let x = 60; x <= 70; x++) l.data[y * t.w + x] = 1;
    let applied = 0;
    const e = rec.finish('test', () => applied++);
    e.undo();
    expect(l.data.reduce((a, b) => a + b, 0)).toBe(0);
    e.redo();
    expect(l.data.reduce((a, b) => a + b, 0)).toBe(121);
    expect(applied).toBe(2);
  });

  it('history drops the oldest entries over the memory budget', () => {
    const h = new History(100);
    const log: string[] = [];
    for (let i = 0; i < 5; i++) h.push({ label: `e${i}`, bytes: 40, undo: () => log.push(`u${i}`), redo: () => {} });
    while (h.undo()) { /* undo everything that is kept */ }
    expect(log).toEqual(['u4', 'u3']);
  });

  it('layer snapshots restore whole layers', () => {
    const t = mk(4, 4);
    const l = t.addLayer({ name: 'x', data: new Float32Array(16).fill(1) });
    const before = l.data.slice();
    l.data = new Float32Array(16).fill(2);
    const e = layerSnapshot(l, before, 'x', () => {});
    e.undo();
    expect(l.data[0]).toBe(1);
    e.redo();
    expect(l.data[0]).toBe(2);
  });
});

describe('brushes', () => {
  const setup = () => {
    const t = mk(64, 64);
    t.addLayer({ name: 'b', blend: 'normal', data: new Float32Array(64 * 64).fill(0.5) });
    const s = t.addLayer({ name: 's' });
    t.activeId = s.id;
    t.composite();
    return { t, s };
  };
  it('raise lifts the centre more than the edge, Alt lowers', () => {
    const { t, s } = setup();
    const b = { ...DEFAULT_BRUSH, size: 10, strength: 1, pressure: false };
    const st = new Stroke(t, s, 'raise', b, false, [32, 32]);
    for (let i = 0; i < 10; i++) st.to(32, 32);
    t.composite();
    expect(t.comp[32 * 64 + 32]).toBeGreaterThan(0.5);
    expect(t.comp[32 * 64 + 32]).toBeGreaterThan(t.comp[32 * 64 + 40]);
    expect(t.comp[0]).toBe(0.5);
    const low = new Stroke(t, s, 'raise', b, true, [10, 10]);
    low.to(10, 10);
    t.composite();
    expect(t.comp[10 * 64 + 10]).toBeLessThan(0.5);
    const e = low.rec.finish('x', () => t.composite());
    e.undo();
    expect(t.comp[10 * 64 + 10]).toBeCloseTo(0.5);
  });
  it('flatten pulls towards the target height', () => {
    const { t, s } = setup();
    const b = { ...DEFAULT_BRUSH, size: 8, strength: 1, hardness: 0.9, target: 0.2, pressure: false };
    const st = new Stroke(t, s, 'flatten', b, false, [32, 32]);
    for (let i = 0; i < 40; i++) st.to(32 + (i % 2) * 3, 32);
    t.composite();
    expect(t.comp[32 * 64 + 32]).toBeCloseTo(0.2, 1);
  });
  it('ramp joins the two end heights', () => {
    const t = mk(64, 64);
    const d = new Float32Array(64 * 64);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) d[y * 64 + x] = x < 32 ? 0.2 : 0.8;
    t.addLayer({ name: 'b', blend: 'normal', data: d });
    const s = t.addLayer({ name: 's' });
    t.composite();
    const rec = new TileRecorder(s, 64, 64);
    applyRamp(t, s, [8, 32], [56, 32], { ...DEFAULT_BRUSH, size: 4, hardness: 1, strength: 1 }, rec);
    t.composite();
    expect(t.comp[32 * 64 + 32]).toBeCloseTo(0.5, 1);
  });
});

describe('generators and processes', () => {
  it('every preset is deterministic and inside 0..1', () => {
    for (const p of PRESETS) {
      const a = generate(48, 32, defaultGen(p.id, 7)), b = generate(48, 32, defaultGen(p.id, 7));
      expect(a).toEqual(b);
      for (const v of a) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    }
  });
  const hills = generate(96, 96, defaultGen('mountains', 3));
  const ctx = { w: 96, h: 96, cell: 4, range: 300 };
  const variance = (a: Float32Array) => { const m = a.reduce((s, v) => s + v, 0) / a.length; return a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length; };
  it('smooth lowers the variance of fine detail', () => {
    const lap = (a: Float32Array) => { let s = 0; for (let i = 97; i < a.length - 97; i++) s += Math.abs(4 * a[i] - a[i - 1] - a[i + 1] - a[i - 96] - a[i + 96]); return s; };
    expect(lap(F.smooth(hills, ctx, { radius: 3, keepDetail: 0 }))).toBeLessThan(lap(hills) * 0.5);
  });
  it('terraces quantise', () => {
    const out = F.terrace(Float32Array.from([0.03, 0.13, 0.97]), ctx, { steps: 10, sharpness: 1, offset: 0 });
    expect(out[0]).toBeCloseTo(0, 2);
    expect(out[1]).toBeCloseTo(0.1, 2);
    expect(out[2]).toBeCloseTo(1, 2);
    const soft = F.terrace(Float32Array.from([0.03]), ctx, { steps: 10, sharpness: 0, offset: 0 });
    expect(soft[0]).toBeCloseTo(0.03, 2);
  });
  it('levels and invert keep the range', () => {
    const lv = F.levels(Float32Array.from([0, 0.5, 1]), ctx, { inLo: 0, inHi: 1, gamma: 1, outLo: 0.2, outHi: 0.6 });
    expect([...lv].map(v => +v.toFixed(3))).toEqual([0.2, 0.4, 0.6]);
    expect([...F.invert(Float32Array.from([0.1, 0.3]))].map(v => +v.toFixed(3))).toEqual([0.3, 0.1]);
    const n = F.normalize(Float32Array.from([2, 4, 6]));
    expect([...n]).toEqual([0, 0.5, 1]);
  });
  it('thermal erosion reduces the steepest slopes', () => {
    const maxStep = (a: Float32Array) => { let m = 0; for (let i = 0; i < a.length - 1; i++) if ((i + 1) % 96) m = Math.max(m, Math.abs(a[i + 1] - a[i])); return m; };
    const out = F.thermal(hills, ctx, { talus: 30, iterations: 30, strength: 0.5 });
    expect(maxStep(out)).toBeLessThan(maxStep(hills));
    // material moves, it is not created
    const sum = (a: Float32Array) => a.reduce((s, v) => s + v, 0);
    expect(Math.abs(sum(out) - sum(hills)) / sum(hills)).toBeLessThan(0.01);
  });
  it('hydraulic erosion changes the terrain and stays finite', () => {
    const out = F.hydraulic(hills, ctx, { ...F.DEFAULT_HYDRAULIC, density: 0.3 });
    let diff = 0;
    for (let i = 0; i < out.length; i++) { expect(Number.isFinite(out[i])).toBe(true); diff += Math.abs(out[i] - hills[i]); }
    expect(diff).toBeGreaterThan(0);
  });
  it('hydraulic erosion does not dig trenches along the border', () => {
    const N = 129, c = { w: N, h: N, cell: 8, range: 800 }, z = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) z[y * N + x] = 0.1 + 0.2 * Math.abs(Math.sin(x / 9) * Math.cos(y / 11));
    const lo = z.reduce((m, v) => Math.min(m, v), 1);
    const out = F.hydraulic(z, c, { ...F.DEFAULT_HYDRAULIC, density: 1.5 });
    expect(out.reduce((m, v) => Math.min(m, v), 1)).toBeGreaterThanOrEqual(lo - 1e-6);
  });
});

describe('engine scale', () => {
  it('reports Unreal and Unity import values', () => {
    const t = mk(1009, 1009);
    t.worldSize = 1008; t.heightRange = 512;
    const s = importSettings(t, 1009, 1009);
    expect(s).toContain('Scale X = 100.0000');
    expect(s).toContain('Z = 100.0000');
    expect(presetSize('unity', t)).toBe(1025);
    expect(presetSize('unreal', t)).toBe(1009);
  });
});

describe('surface preview', () => {
  it('shrinks the simulation with the resolution', () => {
    const p = previewSim({ ...DEFAULT_SURFACE, res: 1024, droplets: 320000, lifetime: 60, smooth: 4 }, 2017, 2017);
    expect(p.res).toBe(PREVIEW_RES);
    expect(p.droplets).toBe(20000);   // 1/16 of the area
    expect(p.lifetime).toBe(15);      // the same distance on the ground
    expect(p.smooth).toBe(1);
    expect(p.seed).toBe(DEFAULT_SURFACE.seed);
  });
  it('never works at a higher resolution than the full analysis', () => {
    const p = previewSim({ ...DEFAULT_SURFACE, res: 1024 }, 129, 65);
    expect(p.res).toBe(129);
    expect(p.droplets).toBe(DEFAULT_SURFACE.droplets);
  });
});

describe('landform generators', () => {
  it('the dune presets are settings of the one dune simulation', () => {
    for (const id of ['barchans', 'seif', 'erg'] as const) expect(algoOf(id)).toBe('dunes');
    expect(algoOf('fjords')).toBe('fjords');
    expect(new Set(PRESETS.map(p => p.id)).size).toBe(PRESETS.length);
  });
  it('fjords open onto a flat sea in the west', () => {
    const p = { ...defaultGen('fjords', 5), world: 8064, range: 1200 }, d = generate(128, 128, p);
    let sea = 0, west = 0, east = 0;
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) { const v = d[y * 128 + x]; if (v <= p.base + 1e-6) sea++; if (x < 16) west += v; if (x >= 112) east += v; }
    expect(sea / d.length).toBeGreaterThan(0.08);
    expect(sea / d.length).toBeLessThan(0.7);
    expect(east).toBeGreaterThan(west * 2);
  });
  it('weathering changes a landform and leaves the old presets as they were', () => {
    const base = defaultGen('rounded', 2);
    expect(generate(64, 64, base)).not.toEqual(generate(64, 64, { ...base, erode: 0 }));
    expect(defaultGen('alps', 1).erode).toBe(0);
  });
  it('craters have floors below their rims', () => {
    const d = generate(128, 128, defaultGen('craters', 4));
    let mn = 1, mx = 0;
    for (const v of d) { mn = Math.min(mn, v); mx = Math.max(mx, v); }
    expect(mx - mn).toBeGreaterThan(0.2);
  });
});

describe('landforms at world scale', () => {
  // how many times a row crosses its own mean: a count of features across the map
  const crossings = (d: Float32Array, n: number) => {
    let c = 0;
    for (let y = 0; y < n; y += 8) { let m = 0; for (let x = 0; x < n; x++) m += d[y * n + x] / n; for (let x = 1; x < n; x++) if ((d[y * n + x] > m) !== (d[y * n + x - 1] > m)) c++; }
    return c;
  };
  it('a wider world shows more features, not the same ones stretched', () => {
    for (const id of ['karst', 'craters', 'rounded'] as const) {
      const p = { ...defaultGen(id, 3), erode: 0, range: 1000 };
      expect(crossings(generate(128, 128, { ...p, world: 16000 }), 128), id).toBeGreaterThan(crossings(generate(128, 128, { ...p, world: 4000 }), 128) * 1.6);
    }
  });
  it('the presets from before do not depend on the world size', () => {
    const p = defaultGen('alps', 3);
    expect(generate(64, 64, { ...p, world: 16000 })).toEqual(generate(64, 64, { ...p, world: 2000 }));
  });
});
