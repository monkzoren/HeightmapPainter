// Compiles and links every renderer program in a real browser and reports what the driver says.
// Used in CI on Windows (Edge, ANGLE -> Direct3D 11), where the desktop app's WebView2 runs.
//   node tools/shader-check/check.mjs [--channel msedge] [--angle d3d11|d3d11-warp|gl|swiftshader] [--headed]
import { build } from 'esbuild';
import { chromium } from 'playwright';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const channel = arg('--channel', undefined);
const angle = arg('--angle', undefined);
const headed = process.argv.includes('--headed');

const out = await build({
  entryPoints: [new URL('../../src/render/shaders.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
  bundle: true, write: false, format: 'iife', globalName: 'S', platform: 'browser',
});
const code = out.outputFiles[0].text;

const args = ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'];
if (angle) args.push(`--use-angle=${angle}`);
const browser = await chromium.launch({ channel, headless: !headed, args });
const page = await browser.newPage();
await page.setContent('<canvas id=c></canvas>');
await page.addScriptTag({ content: code });
const res = await page.evaluate(() => {
  const gl = document.getElementById('c').getContext('webgl2');
  if (!gl) return { error: 'no webgl2' };
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const ds = gl.getExtension('WEBGL_debug_shaders');
  const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const S = window.S;
  // the 2D and bake programs exist once per surface type: every built-in type is compiled
  const pairs = {
    ...S.SURFACE_VARIANTS, '3d': [S.VS_3D, S.FS_3D],
    water: [S.VS_WATER, S.FS_WATER], sky: [S.VS_FULL, S.FS_SKY],
  };
  const r = {};
  for (const [name, [vs, fs]] of Object.entries(pairs)) {
    const t0 = performance.now();
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src.trim()); gl.compileShader(s);
      return { s, ok: gl.getShaderParameter(s, gl.COMPILE_STATUS), log: gl.getShaderInfoLog(s), hlsl: ds ? ds.getTranslatedShaderSource(s).length : -1 };
    };
    const v = sh(gl.VERTEX_SHADER, vs), f = sh(gl.FRAGMENT_SHADER, fs);
    const p = gl.createProgram();
    gl.attachShader(p, v.s); gl.attachShader(p, f.s); gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p);
    r[name] = {
      vs: v.ok, fs: f.ok, link: gl.getProgramParameter(p, gl.LINK_STATUS), lost: gl.isContextLost(),
      vsLog: v.log, fsLog: f.log, linkLog: gl.getProgramInfoLog(p), translatedChars: f.hlsl, ms: Math.round(performance.now() - t0),
    };
  }
  return { renderer, programs: r };
});
console.log(JSON.stringify({ channel, angle, headed, ...res }, null, 2));
await browser.close();
// Chromium's GPU process gives up on very slow compiles; the 2D shader once took 150 s on Direct3D.
const MAX_MS = Number(arg('--max-ms', 20000));
const bad = Object.values(res.programs || {}).filter((p) => !p.link || p.ms > MAX_MS);
if (bad.length) console.error(`failed: a program did not link or took longer than ${MAX_MS} ms`);
process.exit(res.error || bad.length ? 1 : 0);
