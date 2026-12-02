import { describe, it, expect } from 'vitest';
import { encodePNG16, encodePNG8, decodePNG, encodeRaw16, decodeRaw16, decodeRaw32, encodeRaw32, guessRawSize, decodeTIFF, encodeOBJ, zipStore, gzip, gunzip, normalMap } from '../src/io/formats';

const ramp = (w: number, h: number) => { const a = new Float32Array(w * h); for (let i = 0; i < a.length; i++) a[i] = i / (a.length - 1); return a; };

describe('PNG', () => {
  it('16-bit round trip is exact to 1/65535', async () => {
    const d = ramp(37, 23);
    const png = await encodePNG16(37, 23, d);
    const back = (await decodePNG(await png.arrayBuffer()))!;
    expect(back.w).toBe(37);
    expect(back.h).toBe(23);
    expect(back.bits).toBe(16);
    for (let i = 0; i < d.length; i++) expect(Math.abs(back.data[i] - d[i])).toBeLessThanOrEqual(0.5 / 65535 + 1e-7);
  });
  it('8-bit grey round trip', async () => {
    const px = new Uint8Array(16 * 4).map((_, i) => i * 3);
    const back = (await decodePNG(await (await encodePNG8(16, 4, px, 1)).arrayBuffer()))!;
    expect(back.bits).toBe(8);
    expect(Math.round(back.data[5] * 255)).toBe(15);
  });
  it('clamps out-of-range heights', async () => {
    const back = (await decodePNG(await (await encodePNG16(2, 1, Float32Array.from([-0.5, 1.5]))).arrayBuffer()))!;
    expect([...back.data]).toEqual([0, 1]);
  });
});

describe('RAW', () => {
  it('16-bit little and big endian', () => {
    const d = ramp(8, 8);
    for (const le of [true, false]) {
      const buf = new Uint8Array(encodeRaw16(d, le).size);
      return encodeRaw16(d, le).arrayBuffer().then(ab => {
        buf.set(new Uint8Array(ab));
        const back = decodeRaw16(ab, 8, 8, le);
        for (let i = 0; i < d.length; i++) expect(back.data[i]).toBeCloseTo(d[i], 4);
      });
    }
  });
  it('32-bit float is in metres and normalises on import', async () => {
    const ab = await encodeRaw32(Float32Array.from([0, 0.5, 1, 0.25]), 200).arrayBuffer();
    expect(new Float32Array(ab)[2]).toBe(200);
    const back = decodeRaw32(ab, 2, 2);
    expect([...back.data]).toEqual([0, 0.5, 1, 0.25]);
  });
  it('guesses square and 2:1 sizes', () => {
    expect(guessRawSize(1009 * 1009 * 2, 2)).toEqual({ w: 1009, h: 1009 });
    expect(guessRawSize(64 * 32 * 2, 2)).toEqual({ w: 64, h: 32 });
    expect(guessRawSize(7, 2)).toBeNull();
  });
});

describe('TIFF', () => {
  it('reads uncompressed 16-bit greyscale', () => {
    const w = 3, h = 2, n = 8;
    const buf = new ArrayBuffer(8 + 2 + n * 12 + 4 + w * h * 2);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x4949); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
    dv.setUint16(8, n, true);
    const dataOff = 8 + 2 + n * 12 + 4;
    const tags: [number, number, number][] = [[256, 3, w], [257, 3, h], [258, 3, 16], [259, 3, 1], [262, 3, 1], [273, 4, dataOff], [277, 3, 1], [278, 3, h]];
    tags.forEach(([tag, type, v], i) => {
      const e = 10 + i * 12;
      dv.setUint16(e, tag, true); dv.setUint16(e + 2, type, true); dv.setUint32(e + 4, 1, true);
      if (type === 3) dv.setUint16(e + 8, v, true); else dv.setUint32(e + 8, v, true);
    });
    for (let i = 0; i < w * h; i++) dv.setUint16(dataOff + i * 2, i * 10000, true);
    const t = decodeTIFF(buf);
    expect(t.w).toBe(3);
    expect(t.h).toBe(2);
    expect(t.data[5]).toBeCloseTo(50000 / 65535, 5);
  });
});

describe('other outputs', () => {
  it('OBJ has the expected vertex and face counts', async () => {
    const txt = await encodeOBJ(new Float32Array(5 * 5).fill(0.5), 5, 5, 1, 10, 2, 'x').text();
    expect(txt.match(/^v /gm)!.length).toBe(9);
    expect(txt.match(/^f /gm)!.length).toBe(8);
    expect(txt).toContain('v -2.000 5.000 -2.000');
  });
  it('normal map of a flat terrain points up', () => {
    const n = normalMap(new Float32Array(9).fill(0.3), 3, 3, 1, 100, false);
    expect([n[12], n[13], n[14]]).toEqual([128, 128, 255]);
  });
  it('zip and gzip', async () => {
    const z = new Uint8Array(await (await zipStore([{ name: 'a.txt', blob: new Blob(['hello']) }])).arrayBuffer());
    expect(z[0]).toBe(0x50);
    expect(new TextDecoder().decode(z.subarray(30 + 5, 30 + 10))).toBe('hello');
    const f = Float32Array.from([1, 2, 3]);
    expect([...new Float32Array(await gunzip(await gzip(f)))]).toEqual([1, 2, 3]);
  });
});
