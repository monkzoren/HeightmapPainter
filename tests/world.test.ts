import { describe, it, expect } from 'vitest';
import { T, DRAW, upsample, coarseFor, restrict, crop, drawWin, type Win } from '../src/world/grid';
import { Pyramid, Missing } from '../src/world/pyramid';
import { genWindow, GEN_PRESETS } from '../src/world/generator';
import { WorldHost, type FromHost, type HostIO, type Stamp } from '../src/world/host';
import { newWorld, DEFAULT_ERO, type WorldDoc } from '../src/world/doc';

const maxDiff = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const bump = (win: Win, amp = 0.1) => {
  const d = new Float32Array(win.w * win.h), cx = (win.w - 1) / 2, cy = (win.h - 1) / 2;
  for (let y = 0; y < win.h; y++) for (let x = 0; x < win.w; x++) d[y * win.w + x] = amp * Math.max(0, 1 - Math.hypot(x - cx, y - cy) / (win.w / 2)) ** 2;
  return d;
};

function mkHost(doc: WorldDoc, files = new Map<string, Uint8Array>()) {
  const out: FromHost[] = [];
  const io: HostIO = {
    read: async n => { const f = files.get(n); return f ? f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer : null; },
    write: async (n, b) => { files.set(n, b.slice()); },
    post: m => { out.push(m); },
    tick: async () => {},
  };
  const host = new WorldHost(io);
  host.erosionDelay = -1;
  return { host, out, files, io };
}
const open = async (doc: WorldDoc, files?: Map<string, Uint8Array>) => {
  const h = mkHost(doc, files), idx = files?.get('w-index.json');
  await h.host.handle({ t: 'open', doc, index: idx ? JSON.parse(new TextDecoder().decode(idx)) : {} });
  return h;
};
const small = (erosion = false) => {
  const d = newWorld({ sizeKm: 2.048, cell: 1, range: 400, preset: 'hills', erosion });
  for (const l of d.layers) if (l.kind === 'erosion') l.ero = { ...DEFAULT_ERO, coarse: 256 };
  return d;
};
const sculptId = (d: WorldDoc) => d.layers.find(l => l.kind === 'sculpt')!.id;

describe('world grid', () => {
  it('interpolating then restricting a linear field gives it back', () => {
    const cw: Win = { x0: -3, y0: 2, w: 9, h: 7 }, c = new Float32Array(cw.w * cw.h);
    for (let y = 0; y < cw.h; y++) for (let x = 0; x < cw.w; x++) c[y * cw.w + x] = 0.5 * (cw.x0 + x) - 0.25 * (cw.y0 + y);
    const fw: Win = { x0: cw.x0 * 2, y0: cw.y0 * 2, w: cw.w * 2 - 1, h: cw.h * 2 - 1 };
    expect(coarseFor(fw)).toEqual(cw);
    const f = upsample(c, cw, fw), r = restrict(f, fw), inner: Win = { x0: cw.x0 + 1, y0: cw.y0 + 1, w: cw.w - 2, h: cw.h - 2 };
    expect(maxDiff(crop(r.data, r.win, inner), crop(c, cw, inner))).toBeLessThan(1e-6);
  });
});

describe('sculpt pyramid', () => {
  it('reads back what was added, at its level, above and below', () => {
    const p = new Pyramid(6), win: Win = { x0: 100, y0: -20, w: 41, h: 41 }, d = bump(win);
    p.add(1, win, d);
    expect(maxDiff(p.read(1, win), d)).toBeLessThan(2e-6);
    // the level above shows it averaged, the level below interpolated
    const r = restrict(d, win);
    expect(maxDiff(p.read(2, r.win), r.data)).toBeLessThan(2e-6);
    const fw: Win = { x0: win.x0 * 2, y0: win.y0 * 2, w: win.w * 2 - 1, h: win.h * 2 - 1 };
    expect(maxDiff(p.read(0, fw), upsample(d, win, fw))).toBeLessThan(2e-6);
    // and nothing was stored below the level of the stroke
    expect(p.keys().some(k => k.startsWith('0/'))).toBe(false);
  });

  it('a far-away stroke costs a few tiles whatever its size in metres', () => {
    const p = new Pyramid(11), win: Win = { x0: 10, y0: 10, w: 49, h: 49 };
    p.add(8, win, bump(win)); // 256 m samples: a stroke 12 km across
    expect(p.size).toBeLessThan(16);
  });

  it('undo swaps the tiles back, and creates none', () => {
    const p = new Pyramid(6), win: Win = { x0: 0, y0: 0, w: 33, h: 33 }, before = new Map();
    p.add(0, win, bump(win), before);
    expect(p.size).toBeGreaterThan(0);
    p.swap(before);
    expect(p.size).toBe(0);
    expect(maxDiff(p.read(0, win), new Float32Array(33 * 33))).toBe(0);
    p.swap(before);
    expect(maxDiff(p.read(0, win), bump(win))).toBeLessThan(2e-6);
  });

  it('fading the finer levels removes detail sculpted under a coarse stroke', () => {
    const p = new Pyramid(6), win: Win = { x0: 16, y0: 16, w: 17, h: 17 };
    p.add(0, win, bump(win, 0.2));
    const cw: Win = { x0: 0, y0: 0, w: 9, h: 9 }; // level 3 covers 0..64 of level 0
    p.fadeFiner(3, cw, new Float32Array(81));
    p.add(3, cw, p.read(3, cw).map(v => -v));
    expect(Math.max(...p.read(0, win).map(Math.abs))).toBeLessThan(1e-3);
  });

  it('asks for tiles that are only on disk', () => {
    const p = new Pyramid(6, ['0/0/0']);
    expect(() => p.read(0, { x0: 0, y0: 0, w: 4, h: 4 })).toThrow(Missing);
    p.provide('0/0/0', new Float32Array(T * T).fill(0.5));
    expect(p.read(0, { x0: 0, y0: 0, w: 1, h: 1 })[0]).toBe(0.5);
  });
});

describe('generated ground', () => {
  it('is the same wherever the window is cut', () => {
    const p = GEN_PRESETS[0].p, a = genWindow(p, { x0: 1000, y0: 2000, w: 64, h: 64 }, 4), b = genWindow(p, { x0: 1032, y0: 2016, w: 32, h: 32 }, 4);
    expect(maxDiff(crop(a, { x0: 1000, y0: 2000, w: 64, h: 64 }, { x0: 1032, y0: 2016, w: 32, h: 32 }), b)).toBe(0);
  });
  it('a coarse level is close to the average of the fine one', () => {
    const p = GEN_PRESETS[1].p, fw: Win = { x0: 0, y0: 0, w: 257, h: 257 }, f = genWindow(p, fw, 8);
    const r = restrict(f, fw), inner: Win = { x0: 2, y0: 2, w: 120, h: 120 }, c = genWindow(p, inner, 16);
    expect(maxDiff(crop(r.data, r.win, inner), c)).toBeLessThan(0.02 * p.height + 0.004);
  });
});

for (const erosion of [false, true]) {
  describe(`baked tiles${erosion ? ' under erosion' : ''}`, () => {
    it('meet their neighbours exactly, at every level, in any order', async () => {
      const doc = small(erosion), { host } = await open(doc);
      const win: Win = { x0: 300, y0: 500, w: 60, h: 60 };
      await host.handle({ t: 'import', layer: sculptId(doc), level: 0, win, data: bump(win, 0.05) });
      for (const L of [0, 1, 3]) {
        const tx = L === 3 ? 0 : 3, ty = L === 3 ? 0 : 4;
        // bake the right-hand tile first, then the left: the shared columns must be identical
        const b = await host.withTiles(() => host.bakeTile(L, tx + 1, ty)), a = await host.withTiles(() => host.bakeTile(L, tx, ty));
        const c = await host.withTiles(() => host.bakeTile(L, tx, ty + 1));
        let worst = 0;
        for (let y = 0; y < DRAW; y++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(a.data[y * DRAW + T + k] - b.data[y * DRAW + k]));
        for (let x = 0; x < DRAW; x++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(a.data[(T + k) * DRAW + x] - c.data[k * DRAW + x]));
        expect(worst).toBe(0);
      }
    }, 120000);

    it('a large window equals the tiles it is made of', async () => {
      const doc = small(erosion), { host } = await open(doc);
      const big = await host.bakeWindow(0, { x0: 200, y0: 200, w: 700, h: 300 });
      const { host: h2 } = await open(doc);
      const t = await h2.withTiles(() => h2.bakeTile(0, 3, 2)), dw = drawWin(3, 2);
      expect(maxDiff(crop(big!, { x0: 200, y0: 200, w: 700, h: 300 }, dw), t.data)).toBe(0);
    }, 120000);
  });
}

describe('erosion across scales', () => {
  it('erodes, and the fine level stays close to the coarse one', async () => {
    const doc = small(true), { host } = await open(doc), ei = doc.layers.findIndex(l => l.kind === 'erosion');
    const win: Win = { x0: 256, y0: 256, w: 257, h: 257 };
    const fine = host.evalWindow(0, win), below = host.evalWindow(0, win, ei);
    expect(maxDiff(fine, below)).toBeGreaterThan(1e-4);
    const e = host.erosionOf(ei);
    expect(e.C).toBe(3);
    expect(e.blocksRun).toBeGreaterThan(0);
    const cw: Win = { x0: 34, y0: 34, w: 28, h: 28 }, r = restrict(fine, win); // level 1
    const r3 = restrict(restrict(r.data, r.win).data, restrict(r.data, r.win).win);
    expect(maxDiff(crop(r3.data, r3.win, cw), host.evalWindow(3, cw))).toBeLessThan(0.03);
  }, 120000);

  it('sculpting under erosion shows at once, then the world is eroded again', async () => {
    const doc = small(true), { host, out } = await open(doc), ei = doc.layers.findIndex(l => l.kind === 'erosion');
    doc.layers.splice(ei, 0, doc.layers.pop()!); // sculpt layer under the erosion
    await host.handle({ t: 'doc', doc });
    const at: Win = { x0: 500, y0: 500, w: 1, h: 1 }, before = host.evalWindow(0, at)[0];
    await host.handle({ t: 'stamp', stamp: { layer: sculptId(doc), tool: 'raise', x: 500, y: 500, r: 40, strength: 1, hardness: 0.5, level: 0 } });
    await host.handle({ t: 'strokeEnd' });
    expect(host.evalWindow(0, at)[0]).toBeGreaterThan(before);
    expect(host.erosionOf(ei + 1).stale).toBe(true);
    out.length = 0;
    await host.refreshErosion();
    expect(host.erosionOf(ei + 1).stale).toBe(false);
    expect(out.some(m => m.t === 'invalid' && m.box === null)).toBe(true);
  }, 120000);
});

describe('strokes', () => {
  const stamp = (doc: WorldDoc, o: Partial<Stamp>): Stamp => ({ layer: sculptId(doc), tool: 'raise', x: 1000, y: 1000, r: 30, strength: 1, hardness: 0.3, level: 0, ...o });
  const at = (h: WorldHost, x: number, y: number, L = 0) => h.evalWindow(L, { x0: Math.round(x / 2 ** L), y0: Math.round(y / 2 ** L), w: 1, h: 1 })[0];

  it('raise, undo, redo', async () => {
    const doc = small(), { host, out } = await open(doc), h0 = at(host, 1000, 1000);
    await host.handle({ t: 'stamp', stamp: stamp(doc, {}) });
    await host.handle({ t: 'strokeEnd' });
    const h1 = at(host, 1000, 1000);
    expect(h1).toBeGreaterThan(h0);
    expect(out.some(m => m.t === 'invalid' && m.box && m.box.x0 < 1000 && m.box.x1 > 1000)).toBe(true);
    await host.handle({ t: 'undo' });
    expect(at(host, 1000, 1000)).toBeCloseTo(h0, 6);
    await host.handle({ t: 'redo' });
    expect(at(host, 1000, 1000)).toBeCloseTo(h1, 6);
  });

  it('a far-away stroke is seen from close up, and a close one from far away', async () => {
    const doc = small(), { host } = await open(doc), near0 = at(host, 1000, 1000), far0 = at(host, 1000, 1000, 3);
    await host.handle({ t: 'stamp', stamp: stamp(doc, { r: 400, level: 4 }) });
    expect(at(host, 1000, 1000)).toBeGreaterThan(near0 + 0.01);
    expect(host.pyramidOf(sculptId(doc)).keys().every(k => +k.split('/')[0] >= 4)).toBe(true);
    const far1 = at(host, 1000, 1000, 3);
    await host.handle({ t: 'stamp', stamp: stamp(doc, { r: 60, level: 0 }) });
    expect(at(host, 1000, 1000, 3)).toBeGreaterThan(far1);
    expect(far1).toBeGreaterThan(far0);
  });

  it('flatten levels the ground to the target, from far away too', async () => {
    const doc = small(), { host } = await open(doc);
    for (const level of [0, 3]) {
      for (let i = 0; i < 6; i++) await host.handle({ t: 'stamp', stamp: stamp(doc, { tool: 'flatten', target: 0.5, r: 100, hardness: 0.9, level }) });
      expect(at(host, 1000, 1000, level)).toBeCloseTo(0.5, 3);
      expect(at(host, 1040, 1000, level)).toBeCloseTo(0.5, 3);
      await host.handle({ t: 'strokeEnd' });
      await host.handle({ t: 'undo' });
    }
  });

  it('smooth reduces roughness', async () => {
    const doc = small(), { host } = await open(doc), win: Win = { x0: 980, y0: 980, w: 41, h: 41 };
    const rough = (d: Float32Array) => { let s = 0; for (let y = 1; y < 40; y++) for (let x = 1; x < 40; x++) s += Math.abs(4 * d[y * 41 + x] - d[y * 41 + x - 1] - d[y * 41 + x + 1] - d[(y - 1) * 41 + x] - d[(y + 1) * 41 + x]); return s; };
    const r0 = rough(host.evalWindow(0, win));
    for (let i = 0; i < 5; i++) await host.handle({ t: 'stamp', stamp: stamp(doc, { tool: 'smooth', r: 40 }) });
    expect(rough(host.evalWindow(0, win))).toBeLessThan(r0 * 0.6);
  });
});

describe('saving', () => {
  it('writes only sculpted tiles, and a reopened world reads them from disk as needed', async () => {
    const doc = small(), { host, files } = await open(doc);
    await host.handle({ t: 'stamp', stamp: { layer: sculptId(doc), tool: 'raise', x: 700, y: 900, r: 50, strength: 1, hardness: 0.3, level: 0 } });
    await host.handle({ t: 'strokeEnd' });
    const win: Win = { x0: 600, y0: 800, w: 200, h: 200 }, want = host.evalWindow(0, win);
    await host.handle({ t: 'flush' });
    expect(files.size).toBeLessThan(40);
    const again = await open(JSON.parse(JSON.stringify(doc)), files);
    expect(() => again.host.evalWindow(0, win)).toThrow(Missing);
    expect(maxDiff(await again.host.withTiles(() => again.host.evalWindow(0, win)), want)).toBe(0);
  });
});

describe('export', () => {
  it('tiles share their border rows', async () => {
    const doc = small(true), { host, out } = await open(doc);
    await host.handle({ t: 'export', job: { level: 0, x0: 256, y0: 256, size: 253, nx: 2, ny: 2 } });
    await host.exporting;
    const tiles = out.filter(m => m.t === 'exportTile') as Extract<FromHost, { t: 'exportTile' }>[];
    expect(tiles.length).toBe(4);
    const g = (ix: number, iy: number) => tiles.find(t => t.ix === ix && t.iy === iy)!.data, S = 253;
    let worst = 0;
    for (let i = 0; i < S; i++) {
      worst = Math.max(worst, Math.abs(g(0, 0)[i * S + S - 1] - g(1, 0)[i * S]), Math.abs(g(0, 0)[(S - 1) * S + i] - g(0, 1)[i]));
      worst = Math.max(worst, Math.abs(g(1, 0)[(S - 1) * S + i] - g(1, 1)[i]), Math.abs(g(0, 1)[i * S + S - 1] - g(1, 1)[i * S]));
    }
    expect(worst).toBe(0);
    expect(out.some(m => m.t === 'exportDone' && !m.cancelled)).toBe(true);
  }, 120000);
});

describe('a 100 km world', () => {
  it('bakes a tile at any level without touching the rest', async () => {
    const doc = newWorld({ sizeKm: 100, cell: 1, range: 3000, preset: 'mountains' }), { host } = await open(doc);
    expect(host.top).toBe(11);
    const t0 = performance.now();
    for (const [L, tx, ty] of [[0, 400, 400], [5, 12, 12], [10, 0, 0]]) {
      const b = host.bakeTile(L, tx, ty);
      expect(b.max).toBeGreaterThan(b.min);
      expect(Number.isFinite(b.min)).toBe(true);
    }
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

import { selectLod, morphRange, tileSize, type LodGeo, type LodNode } from '../src/world/lod';
import { rootLevel } from '../src/world/grid';

describe('level of detail', () => {
  const geo: LodGeo = { cell: 1, w: 100000, h: 100000, root: rootLevel(100000, 100000) };
  const get = (L: number, tx: number, ty: number): LodNode => ({ L, tx, ty, min: 0, max: 1 });
  const morph = (K: number, t: LodNode, x: number, y: number, eye: number[], hcam: number) => {
    if (t.L >= geo.root) return 0;
    const [a, b] = morphRange(K, tileSize(geo, t.L)), d = Math.hypot(x - eye[0], y - eye[2], hcam);
    return Math.min(1, Math.max(0, (d - a) / (b - a)));
  };

  it('covers the world once, with neighbours one level apart at most and matching edges', () => {
    for (const [K, ex, ey, hcam] of [[3, 50000, 50000, 30], [3, 12345, 87654, 900], [2, 99990, 20, 5], [4.5, 40000, 61000, 20000], [3, 70000.5, 33333.3, 0]]) {
      const eye = [ex, hcam, ey], { draw } = selectLod(geo, get, eye, hcam, K);
      const at = (x: number, y: number) => draw.filter(({ t }) => { const s = tileSize(geo, t.L); return x >= t.tx * s && x < (t.tx + 1) * s && y >= t.ty * s && y < (t.ty + 1) * s; });
      // every point of the world lies in exactly one drawn tile
      for (let i = 0; i < 400; i++) expect(at((i * 7919.37) % 100000, (i * 104729.11) % 100000).length).toBe(1);
      for (const { t } of draw) {
        const s = tileSize(geo, t.L), x0 = t.tx * s, y0 = t.ty * s, e = geo.cell * 0.25;
        for (let k = 0; k <= 8; k++) {
          const f = k / 8;
          for (const [x, y, ox, oy] of [[x0, y0 + f * s, -e, 0], [x0 + s, y0 + f * s, e, 0], [x0 + f * s, y0, 0, -e], [x0 + f * s, y0 + s, 0, e]]) {
            const o = at(x + ox, y + oy)[0]?.t;
            if (!o || o === t || o.L === t.L) continue;
            expect(Math.abs(o.L - t.L)).toBe(1);
            // the finer of the two shows its parent's shape there, the coarser its own
            const [fine, coarse] = o.L < t.L ? [o, t] : [t, o];
            expect(morph(K, fine, x, y, eye, hcam)).toBe(1);
            expect(morph(K, coarse, x, y, eye, hcam)).toBe(0);
          }
        }
      }
      expect(draw.length).toBeLessThan(1500); // before any tile outside the view is left out
    }
  }, 60000);

  it('asks for what is not baked yet, and draws the parent meanwhile', () => {
    const have = new Set(['10/0/0']), sel = selectLod(geo, (L, tx, ty) => have.has(`${L}/${tx}/${ty}`) ? get(L, tx, ty) : undefined, [50000, 100, 50000], 100, 3);
    expect(sel.draw.map(d => d.t.L)).toEqual([10]);
    expect(sel.missing.length).toBe(4);
  });
});

import { runJob } from '../src/world/job';
import { DEFAULT_HYDRAULIC } from '../src/core/filters';
import { Pending, type BakePool } from '../src/world/pool';

describe('baking on several workers', () => {
  // stands in for the bake workers: every job finishes later, as it would on another thread
  const fakePool = (size = 4): BakePool & { flying: number; most: number } => {
    const p = { size, flying: 0, most: 0, run: (job: any) => { p.flying++; p.most = Math.max(p.most, p.flying); return new Promise<Float32Array>(res => setTimeout(() => { p.flying--; res(runJob(structuredClone(job))); }, 1)); } };
    return p;
  };

  it('gives the same tiles as baking in place, with several jobs in the air', async () => {
    const doc = small(true), a = await open(doc), b = await open(doc), pool = fakePool();
    b.host.setPool(pool);
    const win: Win = { x0: 300, y0: 500, w: 60, h: 60 };
    for (const h of [a.host, b.host]) await h.handle({ t: 'import', layer: sculptId(doc), level: 0, win, data: bump(win, 0.05) });
    expect(() => b.host.bakeTile(0, 3, 4)).toThrow(Pending);
    for (const [L, tx, ty] of [[3, 0, 0], [1, 2, 2], [0, 3, 4], [0, 4, 4]]) {
      const want = await a.host.withTiles(() => a.host.bakeTile(L, tx, ty)), got = await b.host.withTiles(() => b.host.bakeTile(L, tx, ty));
      expect(maxDiff(want.data, got.data)).toBe(0);
    }
    expect(pool.most).toBeGreaterThan(3);
  }, 120000);

  it('bakes the tiles the view asks for, and exports, through the workers', async () => {
    const doc = small(true), a = await open(doc), b = await open(doc), pool = fakePool();
    b.host.setPool(pool);
    const tiles = [3, 0, 0, 2, 1, 1, 1, 2, 2, 1, 3, 2, 0, 5, 5, 0, 6, 5];
    await b.host.handle({ t: 'want', tiles: [...tiles] });
    for (let i = 0; i < 4000 && b.out.filter(m => m.t === 'tile').length < 6; i++) await new Promise(r => setTimeout(r, 5));
    const got = b.out.filter(m => m.t === 'tile') as Extract<FromHost, { t: 'tile' }>[];
    expect(got.length).toBe(6);
    for (const t of got) expect(maxDiff(t.data, a.host.bakeTile(t.L, t.tx, t.ty).data)).toBe(0);
    const big: Win = { x0: 200, y0: 200, w: 300, h: 200 };
    expect(maxDiff((await b.host.bakeWindow(0, big))!, (await a.host.bakeWindow(0, big))!)).toBe(0);
    expect(b.out.some(m => m.t === 'error')).toBe(false);
  }, 180000);

  it('strokes that read the ground wait for the workers', async () => {
    const doc = small(), a = await open(doc), b = await open(doc);
    b.host.setPool(fakePool());
    const s: Stamp = { layer: sculptId(doc), tool: 'flatten', x: 1000, y: 1000, r: 80, strength: 1, hardness: 0.8, level: 1, target: 0.4 };
    for (const h of [a.host, b.host]) { await h.handle({ t: 'stamp', stamp: s }); await h.handle({ t: 'strokeEnd' }); }
    const win: Win = { x0: 960, y0: 960, w: 80, h: 80 };
    expect(maxDiff(await b.host.withTiles(() => b.host.evalWindow(0, win)), a.host.evalWindow(0, win))).toBe(0);
  });

  it('erodes with what the worker has: the graphics card where there is one, the processor otherwise', () => {
    const win: Win = { x0: 0, y0: 0, w: 48, h: 48 };
    const job = (gpu: boolean) => ({ steps: [{ gen: GEN_PRESETS[0].p, blend: 'add' as const, o: 1 }], win, cell: 40, erode: { up: null, range: 3000, params: { ...DEFAULT_HYDRAULIC, lifetime: 20 }, gpu } });
    const cpu = runJob(job(true));
    let calls = 0;
    const card = (h: Float32Array) => { calls++; return h.map(v => v - 0.5); };
    expect(maxDiff(runJob(job(true), () => null), cpu)).toBe(0);          // a card that cannot: the processor does it
    expect(maxDiff(runJob(job(false), card), cpu)).toBe(0);               // the layer says processor
    expect(calls).toBe(0);
    const g = runJob(job(true), card);
    expect(calls).toBe(1);
    expect(Math.abs(g[100] + 0.5)).toBeLessThan(1e-6);                    // what comes back is the difference
  });
});
