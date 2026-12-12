import { describe, it, expect } from 'vitest';
import { fmtLength, likeness, niceLength, orbitMetresPerPx } from '../src/core/scale';
import { REAL_SIZE, defaultGen, landformSize } from '../src/core/generate';

describe('true size', () => {
  it('scale bars are round lengths, never longer than asked', () => {
    expect([0.9, 1, 3.7, 49, 50, 140, 999, 2600].map(niceLength)).toEqual([0.5, 1, 2, 20, 50, 100, 500, 2000]);
    expect(niceLength(0)).toBe(0);
  });
  it('lengths read in metres, then kilometres', () => {
    expect([1.8, 50, 999, 1000, 2500, 16000].map(fmtLength)).toEqual(['1.8 m', '50 m', '999 m', '1 km', '2.5 km', '16 km']);
  });
  it('a height is likened to something of that height', () => {
    expect(likeness(1.8)).toBe('a person');
    expect(likeness(300)).toBe('the Eiffel Tower');
    expect(likeness(5000)).toBe('a great mountain wall');
  });
  it('the orbit view covers twice the distance × tan(half the angle) top to bottom', () => {
    expect(orbitMetresPerPx(1000, Math.PI / 2, 1000)).toBeCloseTo(2, 6);
  });
  it('a landform sized in metres is as wide on any terrain; an older preset grows with the world', () => {
    const canyon = defaultGen('plateau'), hills = defaultGen('hills');
    expect(landformSize(canyon, 2016, 512).across).toBe(landformSize(canyon, 16000, 512).across);
    expect(landformSize(hills, 16000, 512).across).toBeCloseTo(landformSize(hills, 2000, 512).across! * 8, 6);
    expect(landformSize(canyon, 2016, 512).relief).toBeCloseTo(canyon.height * 512, 6);
    expect(landformSize(defaultGen('erg'), 2016, 512).across).toBeNull();
  });
  it('the default terrain is far smaller than the real canyon country', () => {
    expect(REAL_SIZE.plateau![0]).toBeGreaterThan(2016 * 4);
  });
});
