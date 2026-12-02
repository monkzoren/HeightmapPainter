// Heightmap and image file formats, written without dependencies.
//
// Read:  PNG (8/16-bit, any colour type), R16 / RAW (16-bit, little or big
//        endian), R32 (32-bit float), TIFF (uncompressed 8/16-bit or float),
//        and anything else the browser can decode (JPEG, WebP… as 8-bit).
// Write: 16-bit PNG, 8-bit PNG (grey / RGB), R16, RAW, R32, OBJ, ZIP.

export interface HeightImage { w: number; h: number; data: Float32Array; bits: number; note?: string }

// ---------------------------------------------------------------- PNG decode
export async function decodePNG(buf: ArrayBuffer): Promise<HeightImage | null> {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (u8[i] !== sig[i]) throw new Error('Not a PNG file');
  let p = 8, w = 0, h = 0, bd = 0, ct = 0, il = 0;
  const idat: Uint8Array[] = [];
  while (p < u8.length) {
    const len = dv.getUint32(p), type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
    if (type === 'IHDR') { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); bd = u8[p + 16]; ct = u8[p + 17]; il = u8[p + 20]; }
    else if (type === 'IDAT') idat.push(u8.subarray(p + 8, p + 8 + len));
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const chMap: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  if (il !== 0 || !(ct in chMap) || (bd !== 8 && bd !== 16)) return null; // palette / interlaced: browser decode
  const stream = new Blob(idat as BlobPart[]).stream().pipeThrough(new DecompressionStream('deflate'));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const bps = bd / 8, bpp = chMap[ct] * bps, stride = w * bpp;
  if (raw.length < h * (stride + 1)) throw new Error('PNG data is truncated');
  const out = new Float32Array(w * h);
  const s = bps === 2 ? 1 / 65535 : 1 / 255;
  for (let y = 0; y < h; y++) {
    const rp = y * (stride + 1), f = raw[rp], cur = rp + 1, prev = cur - (stride + 1);
    if (f === 1) { for (let i = bpp; i < stride; i++) raw[cur + i] += raw[cur + i - bpp]; }
    else if (f === 2) { if (y > 0) for (let i = 0; i < stride; i++) raw[cur + i] += raw[prev + i]; }
    else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? raw[cur + i - bpp] : 0, b = y > 0 ? raw[prev + i] : 0;
        raw[cur + i] += (a + b) >> 1;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? raw[cur + i - bpp] : 0, b = y > 0 ? raw[prev + i] : 0, c = i >= bpp && y > 0 ? raw[prev + i - bpp] : 0;
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        raw[cur + i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    }
    const o = y * w;
    if (bps === 2) for (let x = 0; x < w; x++) { const q = cur + x * bpp; out[o + x] = ((raw[q] << 8) | raw[q + 1]) * s; }
    else for (let x = 0; x < w; x++) out[o + x] = raw[cur + x * bpp] * s;
  }
  return { w, h, data: out, bits: bd, note: ct !== 0 && ct !== 4 ? 'Colour PNG: using the red channel as height.' : undefined };
}

// ---------------------------------------------------------------- RAW
/** Guesses the size of a headerless 16-bit or 32-bit file. Square first, then common aspect ratios. */
export function guessRawSize(bytes: number, bpp: 2 | 4): { w: number; h: number } | null {
  const n = Math.floor(bytes / bpp);
  if (n * bpp !== bytes) return null;
  const side = Math.round(Math.sqrt(n));
  if (side * side === n) return { w: side, h: side };
  for (const r of [2, 0.5, 4, 0.25]) {
    const w = Math.round(Math.sqrt(n * r)), h = Math.round(n / w);
    if (w * h === n) return { w, h };
  }
  return null;
}

export function decodeRaw16(buf: ArrayBuffer, w: number, h: number, littleEndian = true): HeightImage {
  if (buf.byteLength < w * h * 2) throw new Error(`File is too small for ${w} × ${h} 16-bit samples`);
  const dv = new DataView(buf), out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = dv.getUint16(i * 2, littleEndian) / 65535;
  return { w, h, data: out, bits: 16 };
}

export function decodeRaw32(buf: ArrayBuffer, w: number, h: number, littleEndian = true): HeightImage {
  if (buf.byteLength < w * h * 4) throw new Error(`File is too small for ${w} × ${h} float samples`);
  const dv = new DataView(buf), out = new Float32Array(w * h);
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < w * h; i++) { const v = dv.getFloat32(i * 4, littleEndian); out[i] = v; if (v < mn) mn = v; if (v > mx) mx = v; }
  // float files are usually in metres: normalise, and report the range so the user can set the height scale
  const r = mx - mn || 1;
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - mn) / r;
  return { w, h, data: out, bits: 32, note: `Float data ${mn.toFixed(2)} … ${mx.toFixed(2)} normalised to 0–1.` };
}

// ---------------------------------------------------------------- TIFF (uncompressed)
export function decodeTIFF(buf: ArrayBuffer): HeightImage {
  const dv = new DataView(buf);
  const le = dv.getUint16(0) === 0x4949;
  if (dv.getUint16(2, le) !== 42) throw new Error('Not a TIFF file (BigTIFF is not supported)');
  const ifd = dv.getUint32(4, le), count = dv.getUint16(ifd, le);
  const tags = new Map<number, number[]>();
  const sizes: Record<number, number> = { 1: 1, 3: 2, 4: 4, 16: 8 };
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12, tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le), n = dv.getUint32(e + 4, le);
    const sz = sizes[type] ?? 1, off = n * sz <= 4 ? e + 8 : dv.getUint32(e + 8, le), vals: number[] = [];
    for (let k = 0; k < Math.min(n, 65536); k++) {
      vals.push(type === 3 ? dv.getUint16(off + k * 2, le) : type === 4 ? dv.getUint32(off + k * 4, le) : dv.getUint8(off + k));
    }
    tags.set(tag, vals);
  }
  const w = tags.get(256)![0], h = tags.get(257)![0];
  const bits = tags.get(258)?.[0] ?? 8, comp = tags.get(259)?.[0] ?? 1, spp = tags.get(277)?.[0] ?? 1, fmt = tags.get(339)?.[0] ?? 1;
  if (comp !== 1) throw new Error('Compressed TIFFs are not supported yet – save it uncompressed, or as a 16-bit PNG.');
  if (tags.has(322)) throw new Error('Tiled TIFFs are not supported yet – save it with strips, or as a 16-bit PNG.');
  const offs = tags.get(273)!, rowsPer = tags.get(278)?.[0] ?? h;
  const bpp = (bits / 8) * spp, out = new Float32Array(w * h);
  let mn = Infinity, mx = -Infinity;
  for (let s = 0; s < offs.length; s++) {
    for (let r = 0; r < rowsPer; r++) {
      const y = s * rowsPer + r;
      if (y >= h) break;
      for (let x = 0; x < w; x++) {
        const o = offs[s] + (r * w + x) * bpp;
        let v: number;
        if (fmt === 3) v = bits === 64 ? dv.getFloat64(o, le) : dv.getFloat32(o, le);
        else if (bits === 16) v = dv.getUint16(o, le) / 65535;
        else if (bits === 32) v = dv.getUint32(o, le) / 4294967295;
        else v = dv.getUint8(o) / 255;
        out[y * w + x] = v;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    }
  }
  if (fmt === 3) {
    const r = mx - mn || 1;
    for (let i = 0; i < out.length; i++) out[i] = (out[i] - mn) / r;
    return { w, h, data: out, bits: 32, note: `Float data ${mn.toFixed(2)} … ${mx.toFixed(2)} normalised to 0–1.` };
  }
  return { w, h, data: out, bits };
}

/** Browser decode (JPEG, WebP, palette PNG…): 8-bit only. */
export async function decodeBrowser(blob: Blob): Promise<HeightImage> {
  const bmp = await createImageBitmap(blob);
  const cv = document.createElement('canvas');
  cv.width = bmp.width; cv.height = bmp.height;
  const cx = cv.getContext('2d', { willReadFrequently: true })!;
  cx.drawImage(bmp, 0, 0);
  const px = cx.getImageData(0, 0, bmp.width, bmp.height).data, out = new Float32Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = (px[i * 4] * 0.2126 + px[i * 4 + 1] * 0.7152 + px[i * 4 + 2] * 0.0722) / 255;
  return { w: bmp.width, h: bmp.height, data: out, bits: 8 };
}

// ---------------------------------------------------------------- PNG encode
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array[] {
  const t = new TextEncoder().encode(type), len = new Uint8Array(4), crc = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, data.length);
  new DataView(crc.buffer).setUint32(0, crc32([t, data]));
  return [len, t, data, crc];
}
async function deflate(rows: (w: WritableStreamDefaultWriter<BufferSource>) => Promise<void>): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate'), writer = cs.writable.getWriter();
  const done = new Response(cs.readable).arrayBuffer();
  await rows(writer);
  await writer.close();
  return new Uint8Array(await done);
}
export function pngFile(W: number, H: number, bits: number, colorType: number, comp: Uint8Array): Blob {
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W); dv.setUint32(4, H); ihdr[8] = bits; ihdr[9] = colorType;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), ...chunk('IHDR', ihdr), ...chunk('IDAT', comp), ...chunk('IEND', new Uint8Array(0))];
  return new Blob(parts as BlobPart[], { type: 'image/png' });
}

/** Greyscale 16-bit PNG from 0..1 floats (clamped). */
export async function encodePNG16(W: number, H: number, data: Float32Array): Promise<Blob> {
  const comp = await deflate(async wr => {
    const rowsPer = 64;
    for (let y0 = 0; y0 < H; y0 += rowsPer) {
      const rows = Math.min(rowsPer, H - y0), out = new Uint8Array(rows * (1 + W * 2));
      let o = 0;
      for (let y = y0; y < y0 + rows; y++) {
        out[o++] = 0;
        for (let x = 0, i = y * W; x < W; x++, i++) {
          const v = Math.round(Math.min(1, Math.max(0, data[i])) * 65535);
          out[o++] = v >> 8; out[o++] = v & 255;
        }
      }
      await wr.write(out);
    }
  });
  return pngFile(W, H, 16, 0, comp);
}

/** 8-bit PNG from interleaved bytes (1 = grey, 3 = RGB, 4 = RGBA). */
export async function encodePNG8(W: number, H: number, px: Uint8Array | Uint8ClampedArray, channels: 1 | 3 | 4, srcStride = channels): Promise<Blob> {
  const comp = await deflate(async wr => {
    const rowsPer = 128;
    for (let y0 = 0; y0 < H; y0 += rowsPer) {
      const rows = Math.min(rowsPer, H - y0), out = new Uint8Array(rows * (1 + W * channels));
      let o = 0;
      for (let y = y0; y < y0 + rows; y++) {
        out[o++] = 0;
        let i = y * W * srcStride;
        for (let x = 0; x < W; x++, i += srcStride) for (let c = 0; c < channels; c++) out[o++] = px[i + c];
      }
      await wr.write(out);
    }
  });
  return pngFile(W, H, 8, channels === 1 ? 0 : channels === 3 ? 2 : 6, comp);
}

// ---------------------------------------------------------------- RAW encode
export function encodeRaw16(data: Float32Array, littleEndian = true): Blob {
  const buf = new ArrayBuffer(data.length * 2), dv = new DataView(buf);
  for (let i = 0; i < data.length; i++) dv.setUint16(i * 2, Math.round(Math.min(1, Math.max(0, data[i])) * 65535), littleEndian);
  return new Blob([buf]);
}
export function encodeRaw32(data: Float32Array, scale = 1): Blob {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] * scale;
  return new Blob([out.buffer]);
}

// ---------------------------------------------------------------- OBJ mesh
/** Grid mesh in metres, Y up, centred on the origin. `step` decimates (2 = every other texel). */
export function encodeOBJ(data: Float32Array, W: number, H: number, cell: number, range: number, step: number, name: string): Blob {
  const parts: string[] = [`# Heightmap Painter export\n# ${W}x${H} texels, ${cell.toFixed(4)} m per texel, height range ${range} m\no ${name.replace(/\s+/g, '_')}\n`];
  const xs: number[] = [], ys: number[] = [];
  for (let x = 0; x < W; x += step) xs.push(x);
  if (xs[xs.length - 1] !== W - 1) xs.push(W - 1);
  for (let y = 0; y < H; y += step) ys.push(y);
  if (ys[ys.length - 1] !== H - 1) ys.push(H - 1);
  const ox = ((W - 1) * cell) / 2, oz = ((H - 1) * cell) / 2;
  let buf: string[] = [];
  const flush = () => { parts.push(buf.join('')); buf = []; };
  for (const y of ys) {
    for (const x of xs) buf.push(`v ${(x * cell - ox).toFixed(3)} ${(data[y * W + x] * range).toFixed(3)} ${(y * cell - oz).toFixed(3)}\n`);
    if (buf.length > 20000) flush();
  }
  for (const y of ys) for (const x of xs) buf.push(`vt ${(x / (W - 1)).toFixed(5)} ${(1 - y / (H - 1)).toFixed(5)}\n`);
  flush();
  const nx = xs.length;
  for (let j = 0; j < ys.length - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i + 1, b = a + 1, c = a + nx, d = c + 1;
      buf.push(`f ${a}/${a} ${c}/${c} ${b}/${b}\nf ${b}/${b} ${c}/${c} ${d}/${d}\n`);
    }
    if (buf.length > 20000) flush();
  }
  flush();
  return new Blob(parts, { type: 'text/plain' });
}

// ---------------------------------------------------------------- normal map
/** Tangent-space normal map (8-bit RGB). `directX` flips green. */
export function normalMap(data: Float32Array, W: number, H: number, cell: number, range: number, directX: boolean): Uint8Array {
  const out = new Uint8Array(W * H * 3), k = range / cell;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, xl = x > 0 ? i - 1 : i, xr = x < W - 1 ? i + 1 : i, yu = y > 0 ? i - W : i, yd = y < H - 1 ? i + W : i;
      const gx = ((data[xr] - data[xl]) * k) / (xr - xl || 1), gy = ((data[yd] - data[yu]) * k) / ((yd - yu) / W || 1);
      const l = 1 / Math.sqrt(gx * gx + gy * gy + 1);
      const nx = -gx * l, ny = (directX ? -1 : 1) * gy * l, nz = l;
      out[i * 3] = Math.round((nx * 0.5 + 0.5) * 255);
      out[i * 3 + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[i * 3 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
    }
  }
  return out;
}

// ---------------------------------------------------------------- ZIP (store)
export async function zipStore(files: { name: string; blob: Blob }[]): Promise<Blob> {
  const enc = new TextEncoder(), parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let off = 0;
  const now = new Date();
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer()), crc = crc32([data]), name = enc.encode(f.name);
    const lh = new Uint8Array(30 + name.length), d = new DataView(lh.buffer);
    d.setUint32(0, 0x04034b50, true); d.setUint16(4, 20, true); d.setUint16(6, 0x0800, true); d.setUint16(12, date, true);
    d.setUint32(14, crc, true); d.setUint32(18, data.length, true); d.setUint32(22, data.length, true); d.setUint16(26, name.length, true);
    lh.set(name, 30);
    const cd = new Uint8Array(46 + name.length), e = new DataView(cd.buffer);
    e.setUint32(0, 0x02014b50, true); e.setUint16(4, 20, true); e.setUint16(6, 20, true); e.setUint16(8, 0x0800, true); e.setUint16(14, date, true);
    e.setUint32(16, crc, true); e.setUint32(20, data.length, true); e.setUint32(24, data.length, true); e.setUint16(28, name.length, true);
    e.setUint32(42, off, true);
    cd.set(name, 46);
    parts.push(lh, data);
    central.push(cd);
    off += lh.length + data.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0), eo = new Uint8Array(22), d = new DataView(eo.buffer);
  d.setUint32(0, 0x06054b50, true); d.setUint16(8, files.length, true); d.setUint16(10, files.length, true);
  d.setUint32(12, cdSize, true); d.setUint32(16, off, true);
  return new Blob([...parts, ...central, eo] as BlobPart[], { type: 'application/zip' });
}

// ---------------------------------------------------------------- compression for project files
export async function gzip(data: ArrayBufferView): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
export async function gunzip(data: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(s).arrayBuffer();
}
