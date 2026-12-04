// A stand-in for the Unreal plugin (unreal/HeightmapPainterLink), speaking the same protocol, for
// developing and testing the app's live link without the editor.
//
//   node tools/unreal-mock/server.mjs [port] [outDir] [mode]
//
// mode:
//   single  (default) one landscape in an ordinary level
//   tiles   a World Composition world of 5 × 4 tiles, each with a landscape of its own
//   shared  the same world, but all tiles are proxies of one landscape (one guid)
//
// POST /mock/bump raises a hill and bumps the revision, like sculpting in the editor.
// POST /mock/move moves the first biome volume. POST /mock/save saves the tiles (clears "unsaved").
// GET  /mock/seams compares the heights and weights of neighbouring tiles along their shared
// borders: { heights, weights } are the largest differences, 0 when the world is seamless.
// Weights and textures it receives are written to outDir as PGM / PAM files. Unlike the plugin
// it accepts browser requests, so the browser build can use it.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const port = Number(process.argv[2] ?? 30090);
const outDir = process.argv[3] ?? 'unreal-mock-out';
const mode = process.argv[4] ?? 'single';
fs.mkdirSync(outDir, { recursive: true });

const composition = mode !== 'single', shared = mode === 'shared';
// tiles of T × T vertices; neighbours share their border row, so a tile is T - 1 vertices apart
const GX = composition ? 5 : 1, GY = composition ? 4 : 1, T = composition ? 253 : 1009, Q = T - 1;
const SCALE = { x: 400, y: 400, z: 100 };
// where landscape coordinate (0, 0) of the shared landscape is in the world, in vertices
const ORIGIN = shared ? { x: 1000, y: -500 } : { x: 0, y: 0 };
const WW = GX * Q + 1, WH = GY * Q + 1;
const LAYERS = [{ name: 'Grass', hasInfo: true }, { name: 'DesertSand', hasInfo: true }, { name: 'Gravel', hasInfo: true }, { name: 'Cliff', hasInfo: true }, { name: 'Snow', hasInfo: false }];

/** Ground height at a world vertex, as 16-bit landscape height (Z scale 100 → 1/128 m per unit). */
function ground(x, y) {
  const u = x / WW, v = y / WH;
  // a sand plain with two rock massifs and some dunes; metres
  const m1 = Math.max(0, 1 - Math.hypot(u - 0.35, v - 0.4) / 0.22), m2 = Math.max(0, 1 - Math.hypot(u - 0.7, v - 0.65) / 0.16);
  const rock = 180 * Math.min(1, 2.2 * m1 * m1) + 140 * Math.min(1, 2.5 * m2 * m2);
  const dunes = 6 * Math.sin(u * 60 + Math.sin(v * 9) * 2) * Math.sin(v * 25);
  return Math.round(32768 + (rock + dunes) * 128);
}

// every tile keeps its own vertices, border rows included, the way landscape components do
const tiles = [];
for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
  const base = new Uint16Array(T * T);
  for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) base[y * T + x] = ground(i * Q + x, j * Q + y);
  tiles.push({
    i, j, name: composition ? `Tile_x${i}_y${j}` : 'Desert', package: composition ? `/Game/Maps/Desert/Tile_x${i}_y${j}` : '/Game/Maps/Desert',
    base, final: null, weights: new Map(), dirty: false, revision: 1,
    loaded: !composition || (i === 1 && j === 1) || (i === 2 && j === 1),
  });
}
const tileAt = (i, j) => tiles.find(t => t.i === i && t.j === j);

/** The landscapes with something loaded. `ox, oy`: landscape coordinates + this = world vertices. */
function landscapes() {
  const loaded = tiles.filter(t => t.loaded);
  const make = (id, label, list, ox, oy) => {
    const x0 = Math.min(...list.map(t => t.i * Q)) - ox, y0 = Math.min(...list.map(t => t.j * Q)) - oy;
    const x1 = Math.max(...list.map(t => t.i * Q + Q)) - ox, y1 = Math.max(...list.map(t => t.j * Q + Q)) - oy;
    return { id, label, list, ox, oy, x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  };
  if (!loaded.length) return [];
  if (!composition) return [make('5E1A0000000000000000000000000001', 'Landscape_Desert', loaded, 0, 0)];
  if (shared) return [make('5E1A00000000000000000000000000FF', 'Landscape_World', loaded, ORIGIN.x, ORIGIN.y)];
  return loaded.map(t => make(`5E1A000000000000000000000000${String(t.i).padStart(2, '0')}${String(t.j).padStart(2, '0')}`, `Landscape_${t.name}`, [t], t.i * Q, t.j * Q));
}
const revisions = new Map();
const revision = id => revisions.get(id) ?? 1;
const find = id => landscapes().find(l => l.id === id || `/Game/Maps/Desert.Desert:PersistentLevel.${l.label}` === id);

function describe(l) {
  return {
    id: l.id, actor: `/Game/Maps/Desert.Desert:PersistentLevel.${l.label}`, label: l.label,
    width: l.w, height: l.h, scale: SCALE, locationZ: 0, yaw: 0,
    min: { x: l.x0, y: l.y0 }, origin: { x: l.ox, y: l.oy },
    parts: l.list.map(t => ({ tile: t.package, x: t.i * Q - l.ox, y: t.j * Q - l.oy, w: T, h: T })),
    layers: LAYERS, editLayers: ['Layer'], revision: revision(l.id), canPushHeights: true,
  };
}

/** The rectangle of a request in landscape coordinates, ends exclusive; null if it is not inside what is loaded. */
function rectOf(l, x0, y0, x1, y1) {
  return x0 >= l.x0 && y0 >= l.y0 && x1 <= l.x0 + l.w && y1 <= l.y0 + l.h && x1 > x0 && y1 > y0 ? { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 } : null;
}
function queryRect(l, q) {
  // without x: rows of the whole landscape, like apps before protocol 5
  return q.x0 === undefined ? rectOf(l, l.x0, l.y0 + +q.y0, l.x0 + l.w, l.y0 + +q.y1) : rectOf(l, +q.x0, +q.y0, +q.x1, +q.y1);
}
function bodyRect(l, j) {
  if (j.x === undefined) return j.width === l.w && j.height === l.h ? rectOf(l, l.x0, l.y0, l.x0 + l.w, l.y0 + l.h) : null;
  return rectOf(l, j.x, j.y, j.x + j.width, j.y + j.height);
}
/** Calls f(tile, index in the tile, index in the rectangle) for every loaded vertex of the rectangle, in each tile that has it. */
function eachVertex(l, r, f) {
  for (const t of l.list) {
    const tx = t.i * Q - l.ox, ty = t.j * Q - l.oy;
    for (let y = Math.max(r.y0, ty); y < Math.min(r.y1, ty + T); y++) for (let x = Math.max(r.x0, tx); x < Math.min(r.x1, tx + T); x++) {
      f(t, (y - ty) * T + (x - tx), (y - r.y0) * r.w + (x - r.x0));
    }
  }
}

// actors tagged "Biome:<name>": footprints in world vertices
const volumes = [
  { id: '/Game/Maps/Desert.Desert:PersistentLevel.BiomeVolume_0', label: 'BiomeVolume_Dunes', biome: 'Dunes', shape: 'rect', x: WW * 0.25, y: WH * 0.71, hx: WW * 0.16, hy: WH * 0.11, yaw: 20 },
  { id: '/Game/Maps/Desert.Desert:PersistentLevel.BiomeVolume_1', label: 'BiomeVolume_Oasis', biome: 'Oasis', shape: 'ellipse', x: WW * 0.75, y: WH * 0.24, hx: WW * 0.09, hy: WH * 0.09, yaw: 0 },
];
const blobs = new Map();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
const fail = (res, code, msg) => send(res, code, msg, 'text/plain');

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks), u = new URL(req.url, 'http://x'), q = Object.fromEntries(u.searchParams);
    try {
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (u.pathname === '/hp/status') {
        const world = {
          composition, canLoadTiles: composition,
          tiles: composition ? tiles.map(t => ({
            package: t.package, name: t.name, layer: 'Uncategorized', loaded: t.loaded, dirty: t.dirty,
            bounds: { x: (t.i * Q) * SCALE.x, y: (t.j * Q) * SCALE.y, w: Q * SCALE.x, h: Q * SCALE.y },
          })) : [],
        };
        return send(res, 200, JSON.stringify({ plugin: 'HeightmapPainterLink', protocol: 5, engine: '5.2.1 (mock)', project: 'MockProject', landscapes: landscapes().map(describe), world }));
      }
      if (u.pathname === '/hp/tiles' && req.method === 'POST') {
        if (!composition) return fail(res, 400, 'The open level does not use World Composition');
        const j = JSON.parse(body.toString()), skipped = [];
        let loaded = 0, unloaded = 0;
        for (const p of j.load ?? []) {
          const t = tiles.find(x => x.package === p);
          if (!t) skipped.push({ package: p, why: 'Not a tile of this world' });
          else if (!t.loaded) { t.loaded = true; loaded++; }
        }
        for (const p of j.unload ?? []) {
          const t = tiles.find(x => x.package === p);
          if (!t) skipped.push({ package: p, why: 'Not a tile of this world' });
          else if (t.loaded && t.dirty) skipped.push({ package: p, why: 'Has unsaved changes: save it in Unreal first' });
          else if (t.loaded) { t.loaded = false; unloaded++; }
        }
        if (shared && (loaded || unloaded)) revisions.set('5E1A00000000000000000000000000FF', revision('5E1A00000000000000000000000000FF') + 1); // what is loaded changed
        log('tiles', `loaded ${loaded}, unloaded ${unloaded}, skipped ${skipped.length}`);
        return send(res, 200, JSON.stringify({ ok: true, loaded, unloaded, skipped }));
      }
      if (u.pathname === '/hp/heights') {
        const l = find(q.landscape), r = l && queryRect(l, q);
        if (!l) return fail(res, 404, 'No such landscape');
        if (!r) return fail(res, 400, 'Bad rows');
        // like the plugin: the heights without what the app sent, so the revision does not see that
        const out = new Uint16Array(r.w * r.h);
        eachVertex(l, r, (t, k, o) => { out[o] = t.base[k]; });
        return send(res, 200, Buffer.from(out.buffer), 'application/octet-stream');
      }
      if (u.pathname === '/hp/heights/set' && req.method === 'POST') {
        const l = find(q.landscape), j = JSON.parse(body.toString()), r = l && bodyRect(l, j);
        if (!l) return fail(res, 404, 'No such landscape');
        if (!r) return fail(res, 400, `Size ${j.width} × ${j.height} does not fit the landscape (${l.w} × ${l.h})`);
        const b = blobs.get(j.blob);
        if (!b || b.length !== r.w * r.h * 2) return fail(res, 400, 'Missing or wrong-sized blob');
        const wanted = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
        let diff = 0, max = 0;
        eachVertex(l, r, (t, k, o) => {
          t.final ??= t.base.slice();
          t.final[k] = wanted[o];
          t.dirty = true;
          const d = Math.abs(wanted[o] - t.base[k]);
          if (d) diff++;
          if (d > max) max = d;
        });
        fs.writeFileSync(path.join(outDir, `heights_${l.label}.r16`), b);
        blobs.delete(j.blob);
        log('heights', l.label, `${r.w} × ${r.h}: ${diff} vertices differ from the base, by up to ${max}`);
        return send(res, 200, JSON.stringify({ ok: true, editLayer: 'Heightmap Painter', created: false }));
      }
      if (u.pathname === '/hp/volumes') {
        const l = find(q.landscape);
        if (!l) return fail(res, 404, 'No such landscape');
        // counted from the landscape's first loaded vertex
        return send(res, 200, JSON.stringify({ volumes: volumes.map(v => ({ ...v, x: v.x - (l.x0 + l.ox), y: v.y - (l.y0 + l.oy) })) }));
      }
      if (u.pathname === '/mock/move' && req.method === 'POST') {
        // like dragging the first biome volume in the editor
        volumes[0].x += 60; volumes[0].y += 25; volumes[0].yaw += 15;
        log('moved', volumes[0].label);
        return send(res, 200, JSON.stringify(volumes[0]));
      }
      if (u.pathname === '/mock/save' && req.method === 'POST') {
        for (const t of tiles) t.dirty = false;
        return send(res, 200, '{"ok":true}');
      }
      if (u.pathname === '/mock/seams') {
        // neighbours must agree on the vertices they share, loaded or not
        let heights = 0, weights = 0;
        const cmp = (a, b, ka, kb) => {
          heights = Math.max(heights, Math.abs((a.final ?? a.base)[ka] - (b.final ?? b.base)[kb]));
          for (const [name, wa] of a.weights) { const wb = b.weights.get(name); if (wb) weights = Math.max(weights, Math.abs(wa[ka] - wb[kb])); }
        };
        for (const a of tiles) {
          const r = tileAt(a.i + 1, a.j), d = tileAt(a.i, a.j + 1);
          for (let k = 0; k < T; k++) {
            if (r) cmp(a, r, k * T + Q, k * T);
            if (d) cmp(a, d, Q * T + k, k);
          }
        }
        return send(res, 200, JSON.stringify({ heights, weights }));
      }
      if (u.pathname === '/hp/layer') {
        const l = find(q.landscape), r = l && queryRect(l, q);
        if (!l) return fail(res, 404, 'No such landscape');
        const n = LAYERS.findIndex(x => x.name === q.layer);
        if (n < 0) return fail(res, 404, 'No such paint layer');
        if (!r) return fail(res, 400, 'Bad rows');
        // a soft blob per layer, in a different place of the world for each
        const out = Buffer.alloc(r.w * r.h), cx = WW * (0.2 + 0.15 * n), cy = WH * (0.75 - 0.12 * n), rad = WW * 0.18;
        if (LAYERS[n].hasInfo) eachVertex(l, r, (t, k, o) => {
          out[o] = Math.round(255 * Math.max(0, 1 - Math.hypot(t.i * Q + (k % T) - cx, t.j * Q + Math.floor(k / T) - cy) / rad));
        });
        return send(res, 200, out, 'application/octet-stream');
      }
      if (u.pathname === '/hp/blob' && req.method === 'POST') {
        const total = +q.total, off = +q.offset;
        if (!(total >= 0 && total <= 512 * 1024 * 1024)) return fail(res, 400, 'Bad size');
        if (off === 0) blobs.set(q.id, Buffer.alloc(total));
        const b = blobs.get(q.id);
        if (!b || off + body.length > b.length) return fail(res, 400, 'Bad chunk');
        body.copy(b, off);
        return send(res, 200, '{"ok":true}');
      }
      if (u.pathname === '/hp/weights' && req.method === 'POST') {
        const l = find(q.landscape), j = JSON.parse(body.toString()), r = l && bodyRect(l, j);
        if (!l) return fail(res, 404, 'No such landscape');
        if (!r) return fail(res, 400, `Size ${j.width} × ${j.height} does not fit the landscape (${l.w} × ${l.h})`);
        for (const w of j.layers) {
          if (!LAYERS.find(x => x.name === w.name)?.hasInfo) return fail(res, 400, `Paint layer "${w.name}" has no layer info`);
          const b = blobs.get(w.blob);
          if (!b || b.length !== r.w * r.h) return fail(res, 400, 'Missing or wrong-sized blob');
        }
        for (const w of j.layers) {
          const b = blobs.get(w.blob);
          eachVertex(l, r, (t, k, o) => {
            if (!t.weights.has(w.name)) t.weights.set(w.name, new Uint8Array(T * T));
            t.weights.get(w.name)[k] = b[o];
            t.dirty = true;
          });
          fs.writeFileSync(path.join(outDir, `weight_${l.label}_${w.name}.pgm`), Buffer.concat([Buffer.from(`P5 ${r.w} ${r.h} 255\n`), b]));
          blobs.delete(w.blob);
        }
        log('weights', l.label, `${r.w} × ${r.h}:`, j.layers.map(x => x.name).join(', '), j.clearOthers ? '(others cleared)' : '');
        return send(res, 200, JSON.stringify({ ok: true, layers: j.layers.length }));
      }
      if (u.pathname === '/hp/texture' && req.method === 'POST') {
        const j = JSON.parse(body.toString());
        const b = blobs.get(j.blob);
        if (!b || b.length !== j.width * j.height * 4) return fail(res, 400, 'Missing or wrong-sized blob');
        const name = j.path.split('/').pop();
        fs.writeFileSync(path.join(outDir, `${name}.pam`), Buffer.concat([Buffer.from(`P7\nWIDTH ${j.width}\nHEIGHT ${j.height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`), b]));
        blobs.delete(j.blob);
        log('texture', j.path, `${j.width} × ${j.height}`, j.srgb ? 'sRGB' : 'linear');
        return send(res, 200, JSON.stringify({ ok: true, path: j.path }));
      }
      if (u.pathname === '/mock/bump' && req.method === 'POST') {
        // a hill somewhere in what is loaded, the same in every tile that has those vertices
        const on = tiles.filter(t => t.loaded), at = on[Math.floor(Math.random() * on.length)];
        const cx = (at.i + Math.random()) * Q, cy = (at.j + Math.random()) * Q, rad = 60;
        for (const t of on) for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
          const d = Math.hypot(t.i * Q + x - cx, t.j * Q + y - cy) / rad;
          if (d < 1) t.base[y * T + x] = Math.min(65535, t.base[y * T + x] + Math.round(120 * 128 * (1 - d * d)));
        }
        for (const l of landscapes()) revisions.set(l.id, revision(l.id) + 1);
        log('bump');
        return send(res, 200, '{"ok":true}');
      }
      fail(res, 404, 'Not found');
    } catch (e) {
      fail(res, 500, String(e?.message ?? e));
    }
  });
}).listen(port, '127.0.0.1', () => log(`mock Unreal link (${mode}) on 127.0.0.1:${port}, writing to ${outDir}`));
