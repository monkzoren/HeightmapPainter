import { describe, it, expect } from 'vitest';
import { DEFAULT_SURFACE, LOOK_KEYS, limitUniform, lookOf, maskAreas, maskAt, maskSize, newSurface, resizeMask, stampMask } from '../src/core/surface';
import { geoOf, newShape, type Shape } from '../src/core/shapes';

const shape = (p: Partial<Shape>): Shape => ({ ...newShape('hill', 1000, 1000), rough: 0, ...p });
const brush = (d: number) => (d < 1 ? 1 : 0);

describe('surfaces', () => {
  it('a look is the colours and the colouring settings, never the simulation', () => {
    for (const k of ['colors', 'tints', 'model', 'windStr', 'siltAmt', 'macro'] as const) expect(LOOK_KEYS).toContain(k);
    for (const k of ['res', 'droplets', 'seed', 'windDir', 'windLife', 'wipe', 'slopeAware'] as const) expect(LOOK_KEYS).not.toContain(k);
    const s = newSurface('Plateau', DEFAULT_SURFACE);
    expect(Object.keys(s.look).sort()).toEqual([...LOOK_KEYS].sort());
    // its colours are its own: changing them leaves the settings it was copied from alone
    s.look.colors![0] = '#000000';
    expect(DEFAULT_SURFACE.colors[0]).not.toBe('#000000');
    // a patch gives only what it has
    expect(lookOf({ macro: 1, windDir: 20 })).toEqual({ macro: 1 });
  });

  it('masks are never larger than they need to be and keep the terrain\'s proportions', () => {
    expect(maskSize(505, 505)).toEqual({ W: 505, H: 505 });
    expect(maskSize(4033, 2017)).toEqual({ W: 1024, H: 512 });
  });

  it('the area of a shape lands where the shape is, at any mask size', () => {
    // a terrain 2001 texels of 1 m; the mask is 1024: about 1.95 m per mask texel
    const tw = 2001, { W, H } = maskSize(tw, tw), M = new Uint8Array(W * H * 4);
    const s = geoOf(shape({ kind: 'rect', x: 500, y: 1500, rx: 200, ry: 100, rot: 0, falloff: 40 }));
    maskAreas(M, W, H, [s], tw, tw, 1);
    const at = (mx: number, my: number) => maskAt(M, Math.round(((my + 0.5) / tw) * H - 0.5) * W + Math.round(((mx + 0.5) / tw) * W - 0.5));
    expect(at(500, 1500)).toBe(1);
    expect(at(690, 1590)).toBe(1);              // just inside the footprint
    expect(at(720, 1500)).toBeGreaterThan(0.2); // half way through the falloff
    expect(at(720, 1500)).toBeLessThan(0.8);
    expect(at(760, 1500)).toBe(0);
    expect(at(500, 500)).toBe(0);
    // worked out again without the shape: the area is gone, what was painted stays
    M[1] = 200;
    maskAreas(M, W, H, [], tw, tw, 1);
    expect(at(500, 1500)).toBe(0);
    expect(M[1]).toBe(200);
  });

  it('painting adds to the areas and painting out cuts into them', () => {
    const W = 64, H = 64, M = new Uint8Array(W * H * 4), i = 32 * W + 32;
    for (let k = 0; k < W * H; k++) M[k * 4] = k % W < 16 ? 255 : 0; // an area on the left
    expect(maskAt(M, i)).toBe(0);
    let r = null;
    for (let k = 0; k < 30; k++) r = stampMask(M, W, H, 32.5, 32.5, 6, 0.6, false, brush);
    expect(r).toEqual({ x0: 26, y0: 26, x1: 39, y1: 39 });
    expect(maskAt(M, i)).toBeGreaterThan(0.99);
    expect(maskAt(M, 0)).toBe(1);               // the area itself is untouched
    expect(maskAt(M, 60 * W + 60)).toBe(0);
    // painted out again, and out of the area too
    for (let k = 0; k < 30; k++) { stampMask(M, W, H, 32.5, 32.5, 6, 0.6, true, brush); stampMask(M, W, H, 4.5, 4.5, 3, 0.6, true, brush); }
    expect(maskAt(M, i)).toBeLessThan(0.01);
    expect(maskAt(M, 4 * W + 4)).toBeLessThan(0.01);
    expect(maskAt(M, 40 * W + 4)).toBe(1);
    // painting it back in restores the area
    for (let k = 0; k < 30; k++) stampMask(M, W, H, 4.5, 4.5, 3, 0.6, false, brush);
    expect(maskAt(M, 4 * W + 4)).toBeGreaterThan(0.99);
    expect(stampMask(M, W, H, -50, -50, 6, 0.6, false, brush)).toBeNull();
    // a surface that covers everything can still have parts painted out
    const N = new Uint8Array(W * H * 4);
    expect(maskAt(N, i, true)).toBe(1);
    for (let k = 0; k < 30; k++) stampMask(N, W, H, 32.5, 32.5, 6, 0.6, true, brush);
    expect(maskAt(N, i, true)).toBeLessThan(0.01);
  });

  it('a mask follows the terrain when it is resized', () => {
    const M = new Uint8Array(8 * 8 * 4);
    for (let y = 0; y < 8; y++) for (let x = 4; x < 8; x++) M[(y * 8 + x) * 4 + 1] = 255; // right half painted
    expect(resizeMask(M, 8, 8, 8, 8)).toBe(M);
    const B = resizeMask(M, 8, 8, 16, 16);
    expect(B.length).toBe(16 * 16 * 4);
    expect(B[(5 * 16 + 2) * 4 + 1]).toBe(0);
    expect(B[(5 * 16 + 13) * 4 + 1]).toBe(255);
    const C = resizeMask(M, 8, 8, 4, 4);
    expect(C[(1 * 4 + 0) * 4 + 1]).toBe(0);
    expect(C[(1 * 4 + 3) * 4 + 1]).toBe(255);
  });

  it('a limit at the end of its scale is open on that side', () => {
    expect(limitUniform(null, 512, 0.1)[3]).toBe(0);
    expect(limitUniform([0, 512], 512, 0.1)[3]).toBe(0);
    expect(limitUniform([128, 512], 512, 0.1)).toEqual([0.25, 2, 0.1, 1]);
    expect(limitUniform([0, 256], 512, 0.1)).toEqual([-1, 0.5, 0.1, 1]);
  });
});
