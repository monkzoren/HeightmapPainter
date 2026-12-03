import { describe, it, expect } from 'vitest';
import { heightsFromUnreal, normaliseWeights, guessMapping, texturePath, rowsPerRequest, ueToMetres, query, CHUNK } from '../src/link/protocol';

describe('unreal link', () => {
  it('maps 16-bit landscape heights to metres like Unreal does', () => {
    // Z scale 100: the 16-bit range covers -256..+256 m
    expect(ueToMetres(32768, 100)).toBe(0);
    expect(ueToMetres(65535, 100)).toBeCloseTo(255.99, 1);
    expect(ueToMetres(0, 100)).toBe(-256);
    expect(ueToMetres(32768 + 128, 50)).toBeCloseTo(0.5);
  });

  it('normalises a landscape to 0..1 with its real height range and size', () => {
    const W = 3, H = 2, raw = new Uint16Array([32768, 32768 + 1280, 32768 + 2560, 32768, 32768, 32768]);
    const r = heightsFromUnreal(raw, { width: W, height: H, scale: { x: 200, y: 200, z: 100 } });
    expect(r.heightRange).toBeCloseTo(20); // 2560 / 128 m
    expect(r.worldSize).toBeCloseTo(4); // 2 gaps × 2 m
    expect(Array.from(r.data).map(v => +v.toFixed(4))).toEqual([0, 0.5, 1, 0, 0, 0]);
  });

  it('keeps a flat landscape usable', () => {
    const r = heightsFromUnreal(new Uint16Array(4).fill(40000), { width: 2, height: 2, scale: { x: 100, y: 100, z: 100 } });
    expect(r.heightRange).toBe(1);
    expect(Array.from(r.data)).toEqual([0, 0, 0, 0]);
  });

  it('makes weights add up to exactly 255', () => {
    const a = new Uint8Array([85, 128, 0, 0, 200, 10]);
    const b = new Uint8Array([85, 128, 0, 255, 60, 0]);
    const c = new Uint8Array([86, 0, 0, 0, 0, 0]);
    const out = normaliseWeights([a, b, c]);
    for (let i = 0; i < a.length; i++) expect(out[0][i] + out[1][i] + out[2][i]).toBe(255);
    expect(out[2][2]).toBe(255); // empty texel goes to the last layer
    expect(out[0][3]).toBe(0);
    expect(out[0][5]).toBe(255); // a lone weight is scaled up to full
    expect(Math.abs(out[0][4] - 196)).toBeLessThanOrEqual(1);
  });

  it('guesses which paint layer each output goes to', () => {
    const layers = [
      { name: 'Grass', hasInfo: true }, { name: 'Cliff_Rock', hasInfo: true },
      { name: 'Gravel', hasInfo: true }, { name: 'DesertSand', hasInfo: true }, { name: 'Snow', hasInfo: false },
    ];
    expect(guessMapping(layers)).toEqual(['DesertSand', 'Gravel', 'Cliff_Rock']);
    expect(guessMapping(layers, ['Grass', '', 'Snow'])).toEqual(['Grass', 'Gravel', 'Cliff_Rock']); // no info: not kept
    expect(guessMapping([{ name: 'Layer1', hasInfo: true }])).toEqual(['', '', '']);
  });

  it('builds safe asset paths and requests', () => {
    expect(texturePath('Landscape 2 (Wadi)', 'Weights RGB')).toBe('/Game/HeightmapPainter/T_Landscape_2_Wadi_Weights_RGB');
    expect(query({ landscape: '/Game/Map.Map:PersistentLevel.Landscape_0', y0: 0 })).toBe('landscape=%2FGame%2FMap.Map%3APersistentLevel.Landscape_0&y0=0');
    expect(rowsPerRequest(8129) * 8129 * 2).toBeLessThanOrEqual(CHUNK);
    expect(rowsPerRequest(100000000)).toBe(1);
  });
});
