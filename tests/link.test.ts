import { describe, it, expect } from 'vitest';
import { heightsToUnreal, heightsFromUnreal, normaliseWeights, fitMap, defaultMap, sources, indexMask, mapProblem, mapOverlaps, composeRead, DEFAULT_RULE, texturePath, rowsPerRequest, ueToMetres, query, CHUNK, srgbToLinear8 } from '../src/link/protocol';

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

  it('sends heights back exactly as they were pulled', () => {
    const ls = { width: 4, height: 2, scale: { x: 100, y: 100, z: 37 } };
    const raw = new Uint16Array([100, 32768, 40000, 65535, 20000, 20001, 20002, 31999]);
    const r = heightsFromUnreal(raw, ls);
    expect(Array.from(heightsToUnreal(r.data, r.heightRange, r.baseMetres, ls.scale.z))).toEqual(Array.from(raw));
    // raising the terrain by a metre here raises it by a metre there (128 / 0.37 units)
    const up = r.data.map(v => v + 1 / r.heightRange);
    expect(heightsToUnreal(up, r.heightRange, r.baseMetres, ls.scale.z)[1] - raw[1]).toBe(Math.round(128 / 0.37));
    expect(heightsToUnreal(up, r.heightRange, r.baseMetres, ls.scale.z)[3]).toBe(65535); // clamped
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

  const layers = [
    { name: 'Grass', hasInfo: true }, { name: 'Cliff_Rock', hasInfo: true },
    { name: 'Gravel', hasInfo: true }, { name: 'DesertSand', hasInfo: true }, { name: 'Snow', hasInfo: false },
  ];

  it('guesses which paint layer each weight goes to', () => {
    expect(fitMap(defaultMap(), layers, true).map(r => r.layer)).toEqual(['DesertSand', 'Gravel', 'Cliff_Rock']);
    // a chosen layer is kept, one without layer info is not, and other sources are never guessed
    const prev = [{ src: 'w0', layer: 'Grass' }, { src: 'w1', layer: '' }, { src: 'w2', layer: 'Snow' }, { src: 'i4', layer: '' }];
    expect(fitMap(prev, layers, true).map(r => r.layer)).toEqual(['Grass', 'Gravel', 'Cliff_Rock', '']);
    // without guessing, "Don't send" stays
    expect(fitMap(prev, layers, false).map(r => r.layer)).toEqual(['Grass', '', '', '']);
    expect(fitMap(defaultMap(), [{ name: 'Layer1', hasInfo: true }], true).map(r => r.layer)).toEqual(['', '', '']);
  });

  it('lists what the app can send, per colour model', () => {
    for (const model of ['sediment', 'desert'] as const) {
      const s = sources(model);
      expect(new Set(s.map(x => x.id)).size).toBe(s.length);
      expect(s.filter(x => x.group === 'Weights').map(x => x.sel)).toEqual([3, 4, 5]);
      expect(s.filter(x => x.group === 'Colour layers').map(x => x.index)).toEqual([0, 1, 2, 3, 4]);
    }
    expect(sources('sediment').find(x => x.id === 'm2')!.label).toBe('Flow');
    // the final colour, one channel per layer
    expect(sources('sediment').filter(x => x.group === 'Final colour').map(x => [x.id, x.label, x.sel, x.ch])).toEqual([['c0', 'Red', 1, 0], ['c1', 'Green', 1, 1], ['c2', 'Blue', 1, 2]]);
    expect(sources('desert').filter(x => x.group === 'Lit colour').map(x => x.sel)).toEqual([20, 20, 20]);
    expect(mapOverlaps([{ src: 'c0', layer: 'a' }, { src: 'c1', layer: 'b' }, { src: 'c2', layer: 'c' }], 'sediment')).toBe(true); // a colour does not add up to 1
    expect(Array.from(srgbToLinear8(new Uint8Array([0, 128, 188, 255])))).toEqual([0, 55, 128, 255]);
    // layers named like colour channels start out mapped to the final colour
    const rgbLayers = ['RGBMask_R', 'RGBMask_G', 'RGBMask_B', 'Other'].map(name => ({ name, hasInfo: true }));
    expect(fitMap(defaultMap(), rgbLayers, true)).toEqual([{ src: 'c0', layer: 'RGBMask_R' }, { src: 'c1', layer: 'RGBMask_G' }, { src: 'c2', layer: 'RGBMask_B' }]);
    expect(fitMap(defaultMap(), rgbLayers, false).map(r => r.src)).toEqual(['w0', 'w1', 'w2']); // only when guessing
    // biomes of the terrain are offered too, and checked like any other source
    const biomes = [{ id: 'L1', name: 'Dunes' }];
    expect(sources('desert', biomes).filter(x => x.group === 'Biomes').map(x => [x.id, x.label])).toEqual([['b:L1', 'Dunes']]);
    expect(mapProblem([{ src: 'b:L1', layer: 'Grass' }], layers, 'desert', biomes)).toBe('');
    expect(mapProblem([{ src: 'b:L1', layer: 'Grass' }], layers, 'desert')).toMatch(/Choose/); // the biome was deleted
    expect(mapOverlaps([{ src: 'b:L1', layer: 'Grass' }, { src: 'w0', layer: 'Gravel' }], 'desert', biomes)).toBe(true);
  });

  it('turns the index map into one mask per colour layer', () => {
    const idx = new Uint8Array([0, 64, 128, 191, 255, 64]); // index / 4 as rendered
    const masks = [0, 1, 2, 3, 4].map(k => indexMask(idx, k));
    expect(Array.from(masks[1])).toEqual([0, 255, 0, 0, 0, 255]);
    for (let i = 0; i < idx.length; i++) expect(masks.reduce((a, m) => a + m[i], 0)).toBe(255);
  });

  it('checks a mapping before sending', () => {
    const ok = [{ src: 'i4', layer: 'DesertSand' }, { src: 'w2', layer: 'Cliff_Rock' }, { src: 'm2', layer: '' }];
    expect(mapProblem(ok, layers, 'sediment')).toBe('');
    expect(mapProblem([...ok, { src: 'w0', layer: 'DesertSand' }], layers, 'sediment')).toMatch(/twice/);
    expect(mapProblem([{ src: 'w0', layer: 'Snow' }], layers, 'sediment')).toMatch(/layer info/);
    expect(mapProblem([{ src: '', layer: 'Grass' }], layers, 'sediment')).toMatch(/Choose/);
    expect(mapProblem([{ src: 'm0', layer: 'Grass' }], layers, 'sediment')).toMatch(/Choose/); // a desert-only mask
    expect(mapOverlaps(ok, 'sediment')).toBe(true); // weights and colour layers mixed
    expect(mapOverlaps(defaultMap().map(r => ({ ...r, layer: 'x' })), 'sediment')).toBe(false);
    expect(mapOverlaps([{ src: 'i0', layer: 'a' }, { src: 'i3', layer: 'b' }], 'desert')).toBe(false);
    expect(mapOverlaps([{ src: 'w0', layer: 'a' }, { src: 'w0', layer: 'b' }], 'desert')).toBe(true);
  });

  it('turns layers read from Unreal into surface paint and colour ramps', () => {
    const w = new Uint8Array([0, 64, 128, 255]), other = new Uint8Array([255, 0, 0, 0]);
    const rule = (p: object) => ({ ...DEFAULT_RULE, ...p });
    // not read: nothing
    expect(composeRead([{ data: w, rule: DEFAULT_RULE }], 4).paint.some(v => v > 0)).toBe(false);
    // flow goes to the blue channel, through the curve (25 %..50 % → 0..1)
    const { paint, colour } = composeRead([{ data: w, rule: rule({ use: 'flow', lo: 0.25, hi: 0.5 }) }, { data: other, rule: rule({ use: 'rock' }) }], 4);
    expect([2, 6, 10, 14].map(i => paint[i])).toEqual([0, 1, 255, 255]);
    expect([3, 7, 11, 15].map(i => paint[i])).toEqual([255, 0, 0, 0]);
    expect(colour.some(v => v > 0)).toBe(false);
    // a ramp: transparent at 0, the second colour and opaque at full; premultiplied
    const r = composeRead([{ data: w, rule: rule({ use: 'ramp', from: '#000000', to: '#ff8000', opacity: 0.5 }) }], 4).colour;
    expect(Array.from(r.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(r.subarray(12, 16))).toEqual([128, 64, 0, 128]);
    // biomes share each texel, so their colours are summed by weight whatever their order
    const half = new Uint8Array([128]);
    const red = rule({ use: 'ramp', from: '#ff0000', to: '#ff0000', shared: true }), blue = rule({ use: 'ramp', from: '#0000ff', to: '#0000ff', shared: true });
    const ab = composeRead([{ data: half, rule: red }, { data: half, rule: blue }], 1).colour, ba = composeRead([{ data: half, rule: blue }, { data: half, rule: red }], 1).colour;
    expect(Array.from(ab)).toEqual(Array.from(ba));
    expect(Array.from(ab)).toEqual([128, 0, 128, 255]);
    // the strongest layer wins in a paint channel
    const two = composeRead([{ data: w, rule: rule({ use: 'silt' }) }, { data: other, rule: rule({ use: 'silt' }) }], 4).paint;
    expect([0, 4, 8, 12].map(i => two[i])).toEqual([255, 64, 128, 255]);
  });

  it('builds safe asset paths and requests', () => {
    expect(texturePath('Landscape 2 (Wadi)', 'Weights RGB')).toBe('/Game/HeightmapPainter/T_Landscape_2_Wadi_Weights_RGB');
    expect(query({ landscape: '/Game/Map.Map:PersistentLevel.Landscape_0', y0: 0 })).toBe('landscape=%2FGame%2FMap.Map%3APersistentLevel.Landscape_0&y0=0');
    expect(rowsPerRequest(8129) * 8129 * 2).toBeLessThanOrEqual(CHUNK);
    expect(rowsPerRequest(100000000)).toBe(1);
  });
});
