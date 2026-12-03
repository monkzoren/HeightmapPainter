// A stand-in for the Unreal plugin (unreal/HeightmapPainterLink), speaking the same protocol, for
// developing and testing the app's live link without the editor.
//
//   node tools/unreal-mock/server.mjs [port] [outDir]
//
// It serves one generated landscape. POST /mock/bump raises a hill and bumps the revision, like
// sculpting in the editor. Weights and textures it receives are written to outDir as PGM / PAM
// files. Unlike the plugin it accepts browser requests, so the browser build can use it.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const port = Number(process.argv[2] ?? 30090);
const outDir = process.argv[3] ?? 'unreal-mock-out';
fs.mkdirSync(outDir, { recursive: true });

const W = 1009, H = 1009;
const heights = new Uint16Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const u = x / W, v = y / H;
  // a sand plain with two rock massifs and some dunes; metres, Z scale 100 → 1/128 m per unit
  const m1 = Math.max(0, 1 - Math.hypot(u - 0.35, v - 0.4) / 0.22), m2 = Math.max(0, 1 - Math.hypot(u - 0.7, v - 0.65) / 0.16);
  const rock = 180 * Math.min(1, 2.2 * m1 * m1) + 140 * Math.min(1, 2.5 * m2 * m2);
  const dunes = 6 * Math.sin(u * 60 + Math.sin(v * 9) * 2) * Math.sin(v * 25);
  heights[y * W + x] = Math.round(32768 + (rock + dunes) * 128);
}
const landscape = {
  id: '/Game/Maps/Desert.Desert:PersistentLevel.Landscape_0', label: 'Landscape_Desert',
  width: W, height: H, scale: { x: 400, y: 400, z: 100 }, locationZ: 0,
  layers: [{ name: 'Grass', hasInfo: true }, { name: 'DesertSand', hasInfo: true }, { name: 'Gravel', hasInfo: true }, { name: 'Cliff', hasInfo: true }, { name: 'Snow', hasInfo: false }],
  editLayers: ['Layer'], revision: 1, canPushHeights: true,
};
// actors tagged "Biome:<name>", as the plugin reports them: footprints on the landscape in texels
const volumes = [
  { id: '/Game/Maps/Desert.Desert:PersistentLevel.BiomeVolume_0', label: 'BiomeVolume_Dunes', biome: 'Dunes', shape: 'rect', x: 250, y: 720, hx: 160, hy: 110, yaw: 20 },
  { id: '/Game/Maps/Desert.Desert:PersistentLevel.BiomeVolume_1', label: 'BiomeVolume_Oasis', biome: 'Oasis', shape: 'ellipse', x: 760, y: 240, hx: 90, hy: 90, yaw: 0 },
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
        return send(res, 200, JSON.stringify({ plugin: 'HeightmapPainterLink', protocol: 4, engine: '5.2.1 (mock)', project: 'MockProject', landscapes: [landscape] }));
      }
      if (u.pathname === '/hp/heights') {
        if (q.landscape !== landscape.id) return fail(res, 404, 'No such landscape');
        const y0 = +q.y0, y1 = +q.y1;
        if (!(y0 >= 0 && y1 <= H && y1 > y0)) return fail(res, 400, 'Bad rows');
        const part = Buffer.from(heights.buffer, y0 * W * 2, (y1 - y0) * W * 2);
        return send(res, 200, part, 'application/octet-stream');
      }
      if (u.pathname === '/hp/heights/set' && req.method === 'POST') {
        const j = JSON.parse(body.toString());
        if (j.width !== W || j.height !== H) return fail(res, 400, `Size ${j.width} × ${j.height} does not match the landscape (${W} × ${H})`);
        const b = blobs.get(j.blob);
        if (!b || b.length !== W * H * 2) return fail(res, 400, 'Missing or wrong-sized blob');
        // like the plugin: kept apart from `heights`, so GET /hp/heights and the revision do not see it
        const final = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
        let diff = 0, max = 0;
        for (let i = 0; i < W * H; i++) { const d = Math.abs(final[i] - heights[i]); if (d) diff++; if (d > max) max = d; }
        fs.writeFileSync(path.join(outDir, 'heights_final.r16'), b);
        blobs.delete(j.blob);
        log('heights', `${diff} texels differ from the base, by up to ${max}`);
        return send(res, 200, JSON.stringify({ ok: true, editLayer: 'Heightmap Painter', created: false }));
      }
      if (u.pathname === '/hp/volumes') {
        if (q.landscape !== landscape.id) return fail(res, 404, 'No such landscape');
        return send(res, 200, JSON.stringify({ volumes }));
      }
      if (u.pathname === '/mock/move' && req.method === 'POST') {
        // like dragging the first biome volume in the editor
        volumes[0].x += 60; volumes[0].y += 25; volumes[0].yaw += 15;
        log('moved', volumes[0].label);
        return send(res, 200, JSON.stringify(volumes[0]));
      }
      if (u.pathname === '/hp/layer') {
        if (q.landscape !== landscape.id) return fail(res, 404, 'No such landscape');
        const k = landscape.layers.findIndex(l => l.name === q.layer), y0 = +q.y0, y1 = +q.y1;
        if (k < 0) return fail(res, 404, 'No such paint layer');
        if (!(y0 >= 0 && y1 <= H && y1 > y0)) return fail(res, 400, 'Bad rows');
        // a soft blob per layer, in a different place for each
        const part = Buffer.alloc((y1 - y0) * W), cx = W * (0.2 + 0.15 * k), cy = H * (0.75 - 0.12 * k), r = W * 0.18;
        if (landscape.layers[k].hasInfo) for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) {
          part[(y - y0) * W + x] = Math.round(255 * Math.max(0, 1 - Math.hypot(x - cx, y - cy) / r));
        }
        return send(res, 200, part, 'application/octet-stream');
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
        const j = JSON.parse(body.toString());
        if (j.width !== W || j.height !== H) return fail(res, 400, `Size ${j.width} × ${j.height} does not match the landscape (${W} × ${H})`);
        for (const l of j.layers) {
          const info = landscape.layers.find(x => x.name === l.name);
          if (!info?.hasInfo) return fail(res, 400, `Paint layer "${l.name}" has no layer info`);
          const b = blobs.get(l.blob);
          if (!b || b.length !== W * H) return fail(res, 400, 'Missing or wrong-sized blob');
          fs.writeFileSync(path.join(outDir, `weight_${l.name}.pgm`), Buffer.concat([Buffer.from(`P5 ${W} ${H} 255\n`), b]));
          blobs.delete(l.blob);
        }
        log('weights', j.layers.map(l => l.name).join(', '), j.clearOthers ? '(others cleared)' : '');
        return send(res, 200, JSON.stringify({ ok: true, layers: j.layers.length }));
      }
      if (u.pathname === '/hp/texture' && req.method === 'POST') {
        const j = JSON.parse(body.toString());
        const b = blobs.get(j.blob);
        if (!b || b.length !== j.width * j.height * 4) return fail(res, 400, 'Missing or wrong-sized blob');
        const name = j.path.split('/').pop();
        fs.writeFileSync(path.join(outDir, `${name}.pam`), Buffer.concat([Buffer.from(`P7\nWIDTH ${j.width}\nHEIGHT ${j.height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`), b]));
        blobs.delete(j.blob);
        log('texture', j.path, j.srgb ? 'sRGB' : 'linear');
        return send(res, 200, JSON.stringify({ ok: true, path: j.path }));
      }
      if (u.pathname === '/mock/bump' && req.method === 'POST') {
        const cx = Math.random() * W, cy = Math.random() * H, r = 60;
        for (let y = Math.max(0, cy - r | 0); y < Math.min(H, cy + r); y++) for (let x = Math.max(0, cx - r | 0); x < Math.min(W, cx + r); x++) {
          const d = Math.hypot(x - cx, y - cy) / r;
          if (d < 1) heights[y * W + x] = Math.min(65535, heights[y * W + x] + Math.round(120 * 128 * (1 - d * d)));
        }
        landscape.revision++;
        log('bump → revision', landscape.revision);
        return send(res, 200, JSON.stringify({ revision: landscape.revision }));
      }
      fail(res, 404, 'Not found');
    } catch (e) {
      fail(res, 500, String(e?.message ?? e));
    }
  });
}).listen(port, '127.0.0.1', () => log(`mock Unreal link on 127.0.0.1:${port}, writing to ${outDir}`));
