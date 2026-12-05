import { describe, it, expect } from 'vitest';
import { duneField, sampleWrap } from '../src/core/dunes';
import { generate, defaultGen } from '../src/core/generate';
import { computeLightmap } from '../src/render/lightmap';
import { Terrain } from '../src/core/terrain';

describe('dune simulation', () => {
  const o = { n: 64, sand: 6, sweeps: 120, spread: 0, seed: 5 };
  const g = duneField(o);
  it('is deterministic and conserves sand', () => {
    expect(duneField(o)).toEqual(g);
    // the start is random, so compare against the same seeded start: mean depth stays near the supply
    const mean = g.reduce((a, b) => a + b, 0) / g.length;
    expect(mean).toBeGreaterThan(o.sand * 0.8);
    expect(mean).toBeLessThan(o.sand * 1.2);
  });
  it('builds asymmetric dunes: lee faces (downwind) steeper than stoss faces', () => {
    let up = 0, nUp = 0, down = 0, nDown = 0;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const d = g[y * 64 + ((x + 1) & 63)] - g[y * 64 + x];
      if (d > 0.3) { up += d; nUp++; } else if (d < -0.3) { down -= d; nDown++; }
    }
    expect(down / nDown).toBeGreaterThan(up / nUp);
  });
  it('grows relief out of an almost flat start', () => {
    expect(Math.max(...g)).toBeGreaterThan(o.sand * 2);
  });
  it('samples periodically', () => {
    expect(sampleWrap(g, 64, 3, 5)).toBeCloseTo(sampleWrap(g, 64, 67, 69), 5);
  });
  it('the dunes preset makes a true-scale terrain inside 0..1', () => {
    const p = { ...defaultGen('dunes', 3), world: 512, range: 128 };
    const d = generate(96, 96, p);
    let mx = 0;
    for (const v of d) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); mx = Math.max(mx, v); }
    expect(mx).toBeGreaterThan(p.base + 0.02);
  });
});

describe('lightmap', () => {
  it('flat ground is fully lit; a wall shades the side away from the sun', () => {
    const t = new Terrain(64, 64);
    t.worldSize = 63; t.heightRange = 20;
    for (let y = 0; y < 64; y++) for (let x = 30; x < 34; x++) t.comp[y * 64 + x] = 1;
    const L = computeLightmap(t, { azimuth: 270, elevation: 45 }); // sun in the west, light travels east
    const vis = (x: number) => L.data[(32 * 64 + x) * 2];
    expect(vis(5)).toBe(255);
    expect(vis(40)).toBe(0);   // 20 m wall, 45° sun: shadow 20 m long (to x ≈ 53)
    expect(vis(62)).toBeGreaterThan(200);
    expect(L.data[(32 * 64 + 5) * 2 + 1]).toBeGreaterThan(240); // no occlusion far from the wall
  });
});

describe('dunescape', () => {
  // crests along a line downwind: places where the ground stops rising and starts to fall
  const crests = (d: Float32Array, n: number) => {
    let c = 0;
    for (let y = 4; y < n; y += 8) for (let x = 2; x < n - 2; x++) if (d[y * n + x] > d[y * n + x - 2] + 1e-4 && d[y * n + x] > d[y * n + x + 2] + 1e-4) c++;
    return c;
  };
  it('a wider desert holds more dunes, of the same size', () => {
    const p = { ...defaultGen('barchans', 3), range: 512 };
    expect(crests(generate(160, 160, { ...p, world: 1600 }), 160)).toBeGreaterThan(crests(generate(160, 160, { ...p, world: 400 }), 160) * 2);
  });
  it('megadunes add relief under the small dunes', () => {
    const p = { ...defaultGen('erg', 3), world: 1024, range: 512 };
    const span = (d: Float32Array) => Math.max(...d) - Math.min(...d);
    expect(span(generate(128, 128, p))).toBeGreaterThan(span(generate(128, 128, { ...p, mega: 0 })) * 1.5);
  });
  it('a dune layer saved before the dunescape is generated as it was', () => {
    const { mega: _m, ...old } = defaultGen('dunes', 3);
    const d = generate(64, 64, { ...old, world: 512, range: 128 });
    expect(d).toEqual(generate(64, 64, { ...old, world: 512, range: 128 }));
    expect(d).not.toEqual(generate(64, 64, { ...defaultGen('dunes', 3), world: 512, range: 128 }));
  });
});
