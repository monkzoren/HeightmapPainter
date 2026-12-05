// Export: heightmaps for engines, meshes, derived maps and the surface layers.

import type { App } from './app';
import { compileType } from './core/surftype';
import { resample, type Terrain } from './core/terrain';
import { encodeOBJ, encodePNG16, encodePNG8, encodeRaw16, encodeRaw32, normalMap, zipStore } from './io/formats';

export type OutputId = 'png16' | 'r16' | 'raw' | 'r32' | 'obj' | 'normal' | 'slope' | 'albedo' | 'satellite' | 'splat' | 'weights' | 'index' | 'houdini' | 'info';

export interface OutputDef { id: OutputId; label: string; file: (b: string) => string; group: 'Height' | 'Mesh & maps' | 'Surface'; tip: string; surface?: boolean }

export const OUTPUTS: OutputDef[] = [
  { id: 'png16', label: '16-bit PNG', file: b => `${b}_height.png`, group: 'Height', tip: 'Greyscale 16-bit. Unreal, Unity (via import), Gaea, World Machine, Blender' },
  { id: 'r16', label: 'R16', file: b => `${b}.r16`, group: 'Height', tip: '16-bit little-endian, no header. Unreal landscape import' },
  { id: 'raw', label: 'RAW', file: b => `${b}.raw`, group: 'Height', tip: '16-bit, no header. Unity terrain import (byte order below)' },
  { id: 'r32', label: 'R32 float (metres)', file: b => `${b}_height.r32`, group: 'Height', tip: '32-bit float heights in metres, little-endian. Houdini, Gaea, custom tools' },
  { id: 'obj', label: 'OBJ mesh', file: b => `${b}.obj`, group: 'Mesh & maps', tip: 'Triangle mesh in metres, Y up, with UVs' },
  { id: 'normal', label: 'Normal map', file: b => `${b}_normal.png`, group: 'Mesh & maps', tip: 'Tangent-space normals, 8-bit RGB' },
  { id: 'slope', label: 'Slope mask', file: b => `${b}_slope.png`, group: 'Mesh & maps', tip: '8-bit grey, 0 = flat, 255 = 90°' },
  { id: 'info', label: 'Import settings (.txt)', file: b => `${b}_import_settings.txt`, group: 'Mesh & maps', tip: 'Scale values to type into Unreal / Unity' },
  { id: 'albedo', label: 'Albedo', file: b => `${b}_Albedo.png`, group: 'Surface', tip: '8-bit sRGB colour', surface: true },
  { id: 'satellite', label: 'Satellite image', file: b => `${b}_Satellite.png`, group: 'Surface', tip: 'Lit with the current sun, shadows and sky light, like an orbital photo (8-bit sRGB)', surface: true },
  { id: 'splat', label: 'Splat RGB', file: b => `${b}_Splat.png`, group: 'Surface', tip: 'R silt, G debris, B flow – import with sRGB off', surface: true },
  { id: 'weights', label: 'Weightmaps ×3', file: b => `${b}_Weight_*.png`, group: 'Surface', tip: 'Silt, debris, bedrock; greyscale, sum to 1', surface: true },
  { id: 'index', label: 'Index map', file: b => `${b}_Index.png`, group: 'Surface', tip: 'Layer index / 4, nearest filtering, sRGB off', surface: true },
  { id: 'houdini', label: 'Houdini package (.zip)', file: b => `${b}_houdini.zip`, group: 'Surface', tip: '16-bit masks and simulation layers + loader script', surface: true },
];

export interface ExportConfig {
  preset: string;
  outputs: OutputId[];
  /** 0 = project size */
  size: number;
  base: string;
  rawBigEndian: boolean;
  normalDirectX: boolean;
  objStep: number;
  summary?: string;
}

export const PRESETS: { id: string; label: string; outputs: OutputId[]; size: 'unreal' | 'unity' | 'same'; note: string }[] = [
  { id: 'unreal', label: 'Unreal Engine', outputs: ['png16', 'info'], size: 'unreal', note: 'Landscape → Import from file. Use the X / Y / Z scale below so the landscape has the size and height you designed.' },
  { id: 'unity', label: 'Unity', outputs: ['raw', 'info'], size: 'unity', note: 'Terrain → Import Raw, Depth 16-bit, Byte order Windows. Unity needs a 2ⁿ + 1 resolution.' },
  { id: 'houdini', label: 'Houdini', outputs: ['png16', 'r32', 'houdini'], size: 'same', note: 'HeightField File SOP for the 16-bit PNG; the zip has the masks and a loader script.' },
  { id: 'generic', label: 'Blender / generic', outputs: ['png16', 'obj', 'normal'], size: 'same', note: '16-bit PNG for displacement, OBJ for direct use, normal map for shading.' },
];

const UNREAL = [127, 253, 505, 1009, 2017, 4033, 8129];
const UNITY = [129, 257, 513, 1025, 2049, 4097];
export function nearest(list: number[], v: number) { return list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a)); }
export function presetSize(p: string, t: Terrain): number {
  const s = Math.max(t.w, t.h);
  if (p === 'unreal') return nearest(UNREAL, s);
  if (p === 'unity') return nearest(UNITY, s);
  return 0;
}

export function importSettings(t: Terrain, W: number, H: number): string {
  const cellW = t.worldSize / (Math.max(W, H) - 1);
  return [
    `Heightmap Painter – import settings for "${t.title}"`,
    '',
    `Heightmap: ${W} × ${H} texels, 16-bit`,
    `World size: ${((W - 1) * cellW).toFixed(2)} × ${((H - 1) * cellW).toFixed(2)} m  (${cellW.toFixed(4)} m per texel)`,
    `Height range: ${t.heightRange} m (black = 0 m, white = ${t.heightRange} m)`,
    '',
    'Unreal Engine (Landscape mode → Import from file):',
    `  Scale X = ${(cellW * 100).toFixed(4)}   Y = ${(cellW * 100).toFixed(4)}   Z = ${((t.heightRange / 512) * 100).toFixed(4)}`,
    `  Location Z: ${(t.heightRange * 50).toFixed(1)} puts the lowest point at world Z = 0.`,
    '  (Unreal maps the 16-bit range to ±256 × Z-scale/100 metres.)',
    '',
    'Unity (Terrain → Terrain Settings → Import Raw):',
    `  Depth 16-bit, Resolution ${W}, Byte order Windows (or Mac if you exported big-endian)`,
    `  Terrain Width ${((W - 1) * cellW).toFixed(2)}, Length ${((H - 1) * cellW).toFixed(2)}, Height ${t.heightRange}`,
    '',
    'Houdini (HeightField File SOP):',
    `  Size ${((Math.max(W, H) - 1) * cellW).toFixed(2)}, Height scale ${t.heightRange} (for the 16-bit PNG; the .r32 is already in metres)`,
    '',
  ].join('\r\n');
}

/** Runs an export. Returns the list of files written. */
export async function runExport(app: App, cfg: ExportConfig): Promise<string[]> {
  const t = app.t!, p = app.p, r = app.r;
  const out: string[] = [];
  // the export size applies to the longest side
  const L = Math.max(t.w, t.h), k = cfg.size ? cfg.size / L : 1;
  const W = cfg.size ? (t.w === L ? cfg.size : Math.round(t.w * k)) : t.w;
  const H = cfg.size ? (t.h === L ? cfg.size : Math.round(t.h * k)) : t.h;
  const height = W === t.w && H === t.h ? t.comp : resample(t.comp, t.w, t.h, W, H);
  const cellOut = t.worldSize / (Math.max(W, H) - 1);
  const write = async (name: string, blob: Blob) => { out.push(await p.writeExport(name, blob)); };
  const surfaceOk = !!app.surf.data;
  const steps = cfg.outputs.length;
  let done = 0;
  const step = (label: string) => app.progress(label, done++ / steps);

  for (const id of cfg.outputs) {
    const def = OUTPUTS.find(o => o.id === id)!;
    if (def.surface && !surfaceOk) continue;
    step(`Writing ${def.label}`);
    switch (id) {
      case 'png16': await write(def.file(cfg.base), await encodePNG16(W, H, height)); break;
      case 'r16': await write(def.file(cfg.base), encodeRaw16(height, true)); break;
      case 'raw': await write(def.file(cfg.base), encodeRaw16(height, !cfg.rawBigEndian)); break;
      case 'r32': await write(def.file(cfg.base), encodeRaw32(height, t.heightRange)); break;
      case 'obj': await write(def.file(cfg.base), encodeOBJ(height, W, H, cellOut, t.heightRange, cfg.objStep, cfg.base)); break;
      case 'normal': await write(def.file(cfg.base), await encodePNG8(W, H, normalMap(height, W, H, cellOut, t.heightRange, cfg.normalDirectX), 3)); break;
      case 'slope': {
        const px = new Uint8Array(W * H), kk = t.heightRange / cellOut;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = y * W + x, xl = x > 0 ? i - 1 : i, xr = x < W - 1 ? i + 1 : i, yu = y > 0 ? i - W : i, yd = y < H - 1 ? i + W : i;
          const gx = ((height[xr] - height[xl]) * kk) / Math.max(1, xr - xl), gy = ((height[yd] - height[yu]) * kk) / Math.max(1, (yd - yu) / W);
          px[i] = Math.round((Math.atan(Math.hypot(gx, gy)) / (Math.PI / 2)) * 255);
        }
        await write(def.file(cfg.base), await encodePNG8(W, H, px, 1));
        break;
      }
      case 'info': await write(def.file(cfg.base), new Blob([importSettings(t, W, H)], { type: 'text/plain' })); break;
      case 'albedo': await write(`${cfg.base}_Albedo.png`, await surfacePNG(app, 1, 3)); break;
      case 'satellite': await write(`${cfg.base}_Satellite.png`, await surfacePNG(app, 20, 3)); break;
      case 'splat': await write(`${cfg.base}_Splat.png`, await surfacePNG(app, 2, 3)); break;
      case 'index': await write(`${cfg.base}_Index.png`, await surfacePNG(app, 9, 1)); break;
      case 'weights': {
        // the two old models keep the file names they always had; other surface types name their own weights
        const st = app.surfType, wn = compileType(st).models.length ? ['Silt', 'Debris', 'Bedrock'] : st.weights.map(n => n.replace(/[^A-Za-z0-9]+/g, '_'));
        await write(`${cfg.base}_Weight_${wn[0]}.png`, await surfacePNG(app, 3, 1));
        await write(`${cfg.base}_Weight_${wn[1]}.png`, await surfacePNG(app, 4, 1));
        await write(`${cfg.base}_Weight_${wn[2]}.png`, await surfacePNG(app, 5, 1));
        break;
      }
      case 'houdini': await write(def.file(cfg.base), await houdiniZip(app, cfg.base)); break;
    }
  }
  r.draw();
  return out;
}

async function surfacePNG(app: App, sel: number, channels: 1 | 3): Promise<Blob> {
  const t = app.t!, W = t.w, H = t.h, buf = new Uint8Array(W * H * 4);
  await app.r.renderSurface(sel, async (px, y0, rows) => { buf.set((px as Uint8Array).subarray(0, rows * W * 4), y0 * W * 4); });
  return encodePNG8(W, H, buf, channels, 4);
}

/** One render → up to four 16-bit greyscale PNGs (one per channel). */
async function surface16(app: App, sel: number, count: number): Promise<Blob[]> {
  const t = app.t!, W = t.w, H = t.h;
  const chans = Array.from({ length: count }, () => new Float32Array(W * H));
  await app.r.renderSurface(sel, async (px, y0, rows) => {
    const isF = px instanceof Float32Array;
    for (let i = 0; i < rows * W; i++) for (let c = 0; c < count; c++) chans[c][y0 * W + i] = isF ? px[i * 4 + c] : px[i * 4 + c] / 255;
  }, true);
  const out: Blob[] = [];
  for (const c of chans) out.push(await encodePNG16(W, H, c));
  return out;
}

const HOU_LAYERS: [number, string[]][] = [
  [6, ['mask_silt', 'mask_debris', 'mask_flow', 'mask_bedrock']],
  [7, ['sim_sediment', 'sim_erosion', 'sim_flow', 'sim_basin']],
  [8, ['sim_wind_deposit', 'sim_wind_scour', 'sim_wind_shadow']],
];

async function houdiniZip(app: App, base: string): Promise<Blob> {
  const t = app.t!, files: { name: string; blob: Blob }[] = [], names: string[] = [];
  for (const [sel, layerNames] of HOU_LAYERS) {
    app.progress(`Rendering ${layerNames.join(', ')}`, 0.5);
    const blobs = await surface16(app, sel, layerNames.length);
    layerNames.forEach((n, i) => { files.push({ name: `${n}.png`, blob: blobs[i] }); names.push(n); });
  }
  files.push({ name: 'height.png', blob: await encodePNG16(t.w, t.h, t.comp) });
  files.push({ name: 'albedo.png', blob: await surfacePNG(app, 1, 3) });
  files.push({ name: 'index.png', blob: await surfacePNG(app, 9, 1) });
  const sizeM = t.worldSize;
  const meta = { source: t.title, width: t.w, height: t.h, size_metres: sizeM, grid_spacing_metres: t.cell, height_range_metres: t.heightRange, params: app.S, layers: names };
  files.push({ name: 'params.json', blob: new Blob([JSON.stringify(meta, null, 2)]) });
  files.push({ name: 'README.txt', blob: new Blob([houReadme(meta)]) });
  files.push({ name: 'houdini_load_layers.py', blob: new Blob([houScript(meta)]) });
  void base;
  return zipStore(files);
}

function houReadme(m: any) {
  return [
    'Heightmap Painter -> Houdini',
    '',
    `All PNGs are 16-bit greyscale, linear, 0..1, ${m.width} x ${m.height} px, pixel-aligned with height.png.`,
    `Landscape size: ${m.size_metres} m on the longest side (grid spacing ${m.grid_spacing_metres.toFixed(4)} m), height range ${m.height_range_metres} m.`,
    '',
    'height.png = the terrain (multiply by the height range).',
    'mask_*  = shaped masks exactly as painted/tuned in the tool: mask_silt, mask_debris, mask_flow, mask_bedrock',
    'sim_*   = raw simulation buffers, for rebuilding the look inside Houdini:',
    '          sim_sediment      water-laid deposit (droplet erosion)',
    '          sim_erosion       material removed by water',
    '          sim_flow          log flow accumulation (drainage network)',
    '          sim_basin         depth of closed basins (playas)',
    '          sim_wind_deposit  wind-laid sand',
    '          sim_wind_scour    wind pickup / deflation',
    '          sim_wind_shadow   lee shelter depth',
    'albedo.png = baked 8-bit sRGB colour. index.png = layer index / 4 (decode with round(sample * 4)).',
    'params.json = every setting used.',
    '',
    'houdini_load_layers.py creates one HeightField File loader per layer (Windows > Python Source Editor).',
    'It was written without a Houdini session to test in, so it reports any parameter it could not set instead of failing.',
  ].join('\r\n');
}

function houScript(m: any) {
  return [
    '# Creates one HeightField File loader per exported layer. Run from Windows > Python Source Editor.',
    '# Best-effort: parameters that could not be set are reported at the end.',
    'import hou, os',
    'LAYERS = ' + JSON.stringify(m.layers),
    'SIZE = ' + m.size_metres,
    'folder = hou.ui.selectFile(title="Folder with the extracted PNG layers", file_type=hou.fileType.Directory)',
    'folder = hou.expandString(folder)',
    'geo = hou.node("/obj").createNode("geo", "heightmap_painter_layers")',
    'missed = []',
    'def setp(node, names, values):',
    '    for nm in names:',
    '        p = node.parm(nm)',
    '        if p is None: continue',
    '        for v in values:',
    '            try:',
    '                p.set(v); return',
    '            except Exception:',
    '                pass',
    '    missed.append("%s: %s" % (node.name(), names[0]))',
    'for name in LAYERS:',
    '    n = geo.createNode("heightfield_file", name)',
    '    setp(n, ["filename", "file"], [os.path.join(folder, name + ".png")])',
    '    setp(n, ["type", "loadtype"], ["mask", 1])',
    '    setp(n, ["size"], [SIZE])',
    'geo.layoutChildren()',
    'msg = "Created %d loader nodes in %s. Each loads into the mask layer; rename it per node." % (len(LAYERS), geo.path())',
    'if missed: msg += "\\n\\nSet these by hand:\\n" + "\\n".join(missed)',
    'hou.ui.displayMessage(msg)',
    '',
  ].join('\n');
}
