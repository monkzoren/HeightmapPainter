import { describe, it, expect } from 'vitest';
import { heightsToUnreal, heightsFromUnreal, normaliseWeights, fitMap, defaultMap, sources, indexMask, mapProblem, mapOverlaps, composeRead, DEFAULT_RULE, texturePath, rowsPerRequest, ueToMetres, query, CHUNK, srgbToLinear8,
  gridKey, extentOf, partsOf, pieces, gridRectFor, neighbours, coverage, paste, cut, seamDistance, fitSeams, tileRect, type UeLandscape, type UeTile } from '../src/link/protocol';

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
    // the index map in one layer: a source of its own, and not something that adds up to 1
    expect(sources('sediment').filter(x => x.group === 'Index map').map(x => x.id)).toEqual(['ix']);
    expect(mapProblem([{ src: 'ix', layer: 'Grass' }], ['Grass'].map(name => ({ name, hasInfo: true })), 'sediment')).toBe('');
    expect(mapOverlaps([{ src: 'ix', layer: 'Grass' }], 'sediment')).toBe(true);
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
    // a colour kept in three layers comes back as the colour of the surface: linear in, sRGB out, opaque
    const lin = new Uint8Array([0, 55, 128, 255]), zero = new Uint8Array(4);
    const c3 = composeRead([{ data: lin, rule: rule({ use: 'red' }) }, { data: zero, rule: rule({ use: 'green' }) }, { data: lin, rule: rule({ use: 'blue' }) }], 4).colour;
    expect(Array.from(c3.subarray(4, 8))).toEqual([128, 0, 128, 255]);
    expect(Array.from(c3.subarray(12, 16))).toEqual([255, 0, 255, 255]);
    // red alone still gives a colour (the others count as 0)
    expect(Array.from(composeRead([{ data: lin, rule: rule({ use: 'red' }) }], 4).colour.subarray(12, 16))).toEqual([255, 0, 0, 255]);
    // an index layer: slot ÷ 4 in, the colour of that slot out
    const ix = new Uint8Array([0, 64, 191, 255]), sl = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ffffff'];
    const ci = composeRead([{ data: ix, rule: rule({ use: 'index', slots: sl }) }], 4).colour;
    expect([0, 4, 8, 12].map(i => Array.from(ci.subarray(i, i + 3)))).toEqual([[255, 0, 0], [0, 255, 0], [255, 255, 0], [255, 255, 255]]);
    expect(composeRead([{ data: ix, rule: rule({ use: 'index', slots: sl }) }], 4).paint.some(v => v > 0)).toBe(false);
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

describe('world grid (World Composition)', () => {
  // tiles of 5 × 5 vertices, 4 quads apart; scale 100 cm
  const tile = (i: number, j: number, extra: Partial<UeLandscape> = {}): UeLandscape => ({
    id: `t${i}${j}`, label: `T${i}${j}`, width: 5, height: 5, scale: { x: 100, y: 100, z: 100 }, locationZ: 0, layers: [], editLayers: [], revision: 1,
    min: { x: 0, y: 0 }, origin: { x: i * 4, y: j * 4 }, yaw: 0, parts: [{ tile: `/T${i}${j}`, x: 0, y: 0, w: 5, h: 5 }], ...extra,
  });

  it('puts landscapes of one world on the same grid', () => {
    expect(gridKey(tile(0, 0))).toBe(gridKey(tile(3, 1)));
    expect(gridKey(tile(0, 0))).not.toBe(gridKey(tile(0, 0, { scale: { x: 200, y: 200, z: 100 } })));
    expect(gridKey(tile(0, 0))).not.toBe(gridKey(tile(0, 0, { origin: { x: 0.5, y: 0 } }))); // half a vertex off
    expect(gridKey(tile(0, 0))).not.toBe(gridKey(tile(0, 0, { yaw: 30 }))); // turned: on its own
    // a plugin before protocol 5 says nothing about the place: each landscape on its own, from 0
    const old = tile(1, 1, { origin: undefined, min: undefined, parts: undefined });
    expect(gridKey(old)).toBe('own:t11');
    expect(extentOf(old)).toEqual({ x: 0, y: 0, w: 5, h: 5 });
    expect(extentOf(tile(2, 1))).toEqual({ x: 8, y: 4, w: 5, h: 5 });
  });

  it('finds the rectangle of the ticked tiles and the landscapes inside it', () => {
    const world = [tile(0, 0), tile(1, 0), tile(2, 0), tile(0, 1)];
    const rect = gridRectFor(world, ['/T00', '/T10'])!;
    expect(rect).toMatchObject({ x: 0, y: 0, w: 9, h: 5 });
    // T20 and T01 only touch it with their border row: neighbours, not pieces
    expect(pieces(rect, world).map(p => p.ls.id)).toEqual(['t00', 't10']);
    expect(neighbours(rect, world, []).length).toBe(2);
    expect(gridRectFor(world, ['/nothing'])).toBeNull();
    expect(gridRectFor([tile(1, 1)], null)).toMatchObject({ x: 4, y: 4, w: 5, h: 5 });
  });

  it('handles one landscape spread over several tiles', () => {
    // one guid, landscape coordinates start at (100, 50) of the grid; two tiles loaded, one between them is not
    const ls = tile(0, 0, { id: 'L', width: 13, height: 5, min: { x: 0, y: 0 }, origin: { x: 100, y: 50 }, parts: [{ tile: '/A', x: 0, y: 0, w: 5, h: 5 }, { tile: '/C', x: 8, y: 0, w: 5, h: 5 }] });
    expect(partsOf(ls).map(p => p.x)).toEqual([100, 108]);
    const rect = gridRectFor([ls], ['/A', '/C'])!;
    expect(rect).toMatchObject({ x: 100, y: 50, w: 13, h: 5 });
    const ps = pieces(rect, [ls]);
    expect(ps.length).toBe(1);
    expect(ps[0].rect).toEqual({ x: 100, y: 50, w: 13, h: 5 });
    const has = coverage(rect, ps)!;
    expect(Array.from(has.subarray(0, 13))).toEqual([1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect(coverage(gridRectFor([ls], ['/A'])!, pieces(gridRectFor([ls], ['/A'])!, [ls]))).toBeNull(); // all there
  });

  it('stitches tiles into one raster and cuts them out again', () => {
    const link = { x: 0, y: 0, w: 9, h: 5 }, raw = new Uint16Array(45);
    const a = new Uint16Array(25).fill(100), b = new Uint16Array(25).fill(200);
    paste(raw, link, a, { x: 0, y: 0, w: 5, h: 5 });
    paste(raw, link, b, { x: 4, y: 0, w: 5, h: 5 }, 7); // lifted by 7 units (a tile at another height)
    expect(Array.from(raw.subarray(0, 9))).toEqual([100, 100, 100, 100, 207, 207, 207, 207, 207]);
    // both tiles get the shared column with the same value
    const left = cut(raw, link, { x: 0, y: 0, w: 5, h: 5 }), right = cut(raw, link, { x: 4, y: 0, w: 5, h: 5 }, -7);
    expect(left[4]).toBe(207);
    expect(right[0]).toBe(200);
    expect(Array.from(right.subarray(0, 5))).toEqual([200, 200, 200, 200, 200]);
    // a rectangle that sticks out is clipped
    paste(raw, link, new Uint16Array(25).fill(9), { x: 7, y: 3, w: 5, h: 5 });
    expect(raw[3 * 9 + 8]).toBe(9);
    expect(raw[2 * 9 + 8]).toBe(207);
  });

  it('keeps tiles that are not loaded on their side of the border', () => {
    const world = [tile(1, 1)], rect = gridRectFor(world, null)!; // vertices 4..8 both ways
    const t = (name: string, x: number, y: number, w = 400, h = 400): UeTile => ({ package: name, name, layer: '', loaded: false, dirty: false, bounds: { x, y, w, h } });
    // west neighbour whose bounds reach into ours (a rock sticking over): clipped to the shared column
    expect(neighbours(rect, world, [t('W', 0, 400, 520, 400)])).toEqual([{ x: 0, y: 4, w: 5, h: 5 }]);
    // the diagonal one shares the corner vertex only
    const [d] = neighbours(rect, world, [t('NE', 800, 0)]);
    expect([d.x, d.y + d.h - 1]).toEqual([8, 4]);
    // loaded tiles, tiles without bounds and a level in the middle of ours do not count
    expect(neighbours(rect, world, [{ ...t('E', 800, 400), loaded: true }, { ...t('X', 0, 0), bounds: undefined }, t('props', 500, 500, 200, 200)])).toEqual([]);
    expect(tileRect({ x: 400, y: 800, w: 400, h: 400 }, { x: 100, y: 100 })).toEqual({ x: 4, y: 8, w: 5, h: 5 });
  });

  it('eases height changes out towards a neighbour and leaves the shared border alone', () => {
    const w = 40, h = 3, margin = 10;
    // the neighbour holds column 0; the far side is free
    const dist = seamDistance(w, h, [{ x: -5, y: 0, w: 6, h: 3 }], null, margin)!;
    const base = new Float32Array(w * h).fill(0.25), data = new Float32Array(w * h).fill(0.75);
    const out = fitSeams(data, base, dist, margin);
    expect(out[0]).toBe(0.25); // exactly as pulled
    expect(out[5]).toBeCloseTo(0.5, 1); // half way in
    expect(out[10]).toBe(0.75);
    expect(out[39]).toBe(0.75);
    for (let x = 1; x < w; x++) expect(out[x]).toBeGreaterThanOrEqual(out[x - 1]);
    // nothing fixed: nothing to do
    expect(seamDistance(w, h, [{ x: 50, y: 0, w: 5, h: 5 }], null, margin)).toBeNull();
    // a hole is fixed too
    const holes = new Uint8Array(w * h).fill(1);
    holes[20] = 0;
    const dh = seamDistance(w, h, [], holes, margin)!;
    expect([dh[20], dh[21], dh[w + 20], dh[w + 21], dh[0]]).toEqual([0, 3, 3, 4, 30]);
  });
});
