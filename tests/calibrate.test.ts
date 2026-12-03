import { describe, it, expect } from 'vitest';
import { zoneStats, correctSlots, initialSlots, zoneError, hexToLin, linToHex, srgbToLin, ZONE_SLOT, type ZoneId, type ZoneStats } from '../src/core/calibrate';

const srgb = (v: number) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));

/** A strip map: open sand on the left, a ramp, the rock foot, then rock on the right. */
function scene(W: number, H: number, colour: (sd: number, x: number, y: number) => number[]) {
  const n = W * H, sd = new Float32Array(n), px = new Uint8ClampedArray(n * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, d = (x - W * 0.7) * 4; // 4 m per pixel, rock edge at 70 %
    sd[i] = d;
    const c = colour(d, x, y);
    px[i * 4] = srgb(c[0]); px[i * 4 + 1] = srgb(c[1]); px[i * 4 + 2] = srgb(c[2]); px[i * 4 + 3] = 255;
  }
  return { sd, px, n };
}

describe('calibration', () => {
  it('round-trips colours between hex and linear', () => {
    for (const h of ['#000000', '#ffffff', '#8b4c1d', '#b39373']) expect(linToHex(hexToLin(h))).toBe(h);
    expect(srgbToLin(255)).toBeCloseTo(1);
  });

  it('measures each zone, skipping shadows', () => {
    const red = [0.25, 0.06, 0.01], orange = [0.27, 0.12, 0.04], ramp = [0.32, 0.15, 0.06], rock = [0.36, 0.21, 0.11];
    const { sd, px, n } = scene(400, 200, (d, x, y) => {
      if ((x * 7 + y * 13) % 10 === 0) return [0.02, 0.01, 0.005];   // 10 % shadow pixels everywhere
      if (d < -150) return y % 2 ? red : orange;
      if (d < -15) return ramp;
      if (d < 0) return [0.2, 0.1, 0.04];
      return rock;
    });
    const z = zoneStats(px, sd, n);
    const near = (a: number[] | null, b: number[]) => { expect(a).not.toBeNull(); a!.forEach((v, k) => expect(v).toBeCloseTo(b[k], 2)); };
    near(z.openRed, red);
    near(z.openOrange, orange);
    near(z.ramp, ramp);
    near(z.rockHi, rock);
  });

  it('reports missing zones as null instead of guessing', () => {
    const { sd, px, n } = scene(40, 40, () => [0.3, 0.2, 0.1]);
    for (let i = 0; i < n; i++) sd[i] = -2000; // all open sand, no rock
    const z = zoneStats(px, sd, n);
    expect(z.rockHi).toBeNull();
    expect(z.openRed).not.toBeNull();
  });

  it('converges on the target through a renderer it cannot see inside', () => {
    // fake renderer: every zone's rendered colour is its slot colour times an unknown per-zone,
    // per-channel factor (lighting, occlusion, mixing)
    const zones = Object.keys(ZONE_SLOT) as ZoneId[];
    const factor: Record<string, number[]> = {};
    zones.forEach((z, i) => { factor[z] = [1.4 + i * 0.1, 1.2 + i * 0.05, 0.9 + i * 0.07]; });
    const render = (slots: string[]): ZoneStats => Object.fromEntries(zones.map(z => [z, hexToLin(slots[ZONE_SLOT[z]]).map((v, k) => Math.min(1, v * factor[z][k]))])) as ZoneStats;
    const target = Object.fromEntries(zones.map((z, i) => [z, [0.3 + i * 0.03, 0.15 + i * 0.02, 0.06 + i * 0.01]])) as ZoneStats;
    let slots = initialSlots(target, Array(7).fill('#808080'), 60);
    let prev: { slots: string[]; rendered: ZoneStats } | undefined;
    for (let it = 0; it < 6; it++) { const r = render(slots); const next = correctSlots(slots, target, r, prev).slots; prev = { slots, rendered: r }; slots = next; }
    const final = render(slots);
    for (const z of zones) final[z]!.forEach((v, k) => expect(Math.abs(v / target[z]![k] - 1)).toBeLessThan(0.03));
    expect(zoneError(target, final)).toBeLessThan(0.03);
  });

  it('converges when a zone only partly depends on its own slot', () => {
    // the debris zone is 25 % its slot and 75 % the sand slots, like a mixed zone in the shader
    const zones = Object.keys(ZONE_SLOT) as ZoneId[];
    const render = (slots: string[]): ZoneStats => {
      const lin = slots.map(hexToLin);
      const out = Object.fromEntries(zones.map(z => [z, lin[ZONE_SLOT[z]].map(v => v * 1.6)])) as ZoneStats;
      out.foot = lin[2].map((v, k) => 1.6 * (0.25 * v + 0.75 * (lin[3][k] + lin[4][k]) / 2)) as [number, number, number];
      return out;
    };
    const target = Object.fromEntries(zones.map((z, i) => [z, [0.3 + i * 0.03, 0.15 + i * 0.02, 0.06 + i * 0.01]])) as ZoneStats;
    target.foot = [0.36, 0.2, 0.09];
    let slots = initialSlots(target, Array(7).fill('#808080'), 60);
    let prev: { slots: string[]; rendered: ZoneStats } | undefined;
    for (let it = 0; it < 8; it++) { const r = render(slots); const next = correctSlots(slots, target, r, prev).slots; prev = { slots, rendered: r }; slots = next; }
    expect(zoneError(target, render(slots))).toBeLessThan(0.03);
  });
});
