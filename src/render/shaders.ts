// GLSL for the 2D view, the 3D view, and the surface (albedo / splat / index)
// look. The surface code is the original Sediment & Albedo Painter shader,
// wrapped in a function so the 2D view, the 3D bake and the exports share it.

import { SURFACE_TYPES, compileType, type Compiled } from '../core/surftype';

export const VS_FULL = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0., 1.); }`;

const COMMON = `
precision highp float;
precision highp int;
uniform highp sampler2D uH;     // R32F composite height, texel space
uniform vec2 uTex;              // heightmap size in texels
uniform float uK;               // height range / cell: converts height differences per texel into tan(slope)
uniform vec3 uSun;              // direction to the sun, image frame (x right, y down, z up)
uniform float uContour;         // contour interval in normalised height (0 = off)
uniform float uClip, uWater, uWaterLevel;
uniform vec4 uBrush;            // x, y (sample coords), radius, visible
uniform vec4 uRampA;            // ramp preview: a.xy, b.xy (sample coords) – used when uRampOn > 0
uniform vec2 uRampB;
uniform float uRampOn;
uniform sampler2D uLight;       // RG8: sun visibility, ambient occlusion
uniform float uHasLight;
vec2 lightAt(vec2 s){ return uHasLight > .5 ? texture(uLight, (s + .5) / uTex).rg : vec2(1.); }

float H(ivec2 p){ p = clamp(p, ivec2(0), ivec2(uTex) - 1); return texelFetch(uH, p, 0).r; }
float Hs(vec2 s){ // bilinear, s in sample coords (integer = texel centre)
  vec2 f = floor(s); vec2 t = s - f; ivec2 i = ivec2(f);
  float a = H(i), b = H(i + ivec2(1,0)), c = H(i + ivec2(0,1)), d = H(i + ivec2(1,1));
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}
vec2 grad(vec2 s){ return vec2(Hs(s + vec2(1,0)) - Hs(s - vec2(1,0)), Hs(s + vec2(0,1)) - Hs(s - vec2(0,1))) * .5 * uK; }
vec3 toSRGB(vec3 c){ return mix(c*12.92, 1.055*pow(max(c, vec3(0.)), vec3(1./2.4)) - .055, step(.0031308, c)); }
vec3 ramp(float t, vec3 c0, vec3 c1, vec3 c2, vec3 c3, vec3 c4){
  t = clamp(t, 0., 1.) * 4.;
  return t < 1. ? mix(c0, c1, t) : t < 2. ? mix(c1, c2, t - 1.) : t < 3. ? mix(c2, c3, t - 2.) : mix(c3, c4, t - 3.);
}
vec3 hypso(float h){ return ramp(h, vec3(.20,.36,.22), vec3(.47,.58,.32), vec3(.80,.73,.50), vec3(.58,.45,.36), vec3(.96,.96,.97)); }
vec3 slopeCol(float deg){ return ramp(deg / 60., vec3(.24,.55,.33), vec3(.75,.80,.30), vec3(.95,.62,.22), vec3(.86,.25,.22), vec3(.45,.20,.55)); }

// colour for the non-surface display modes: 0 height, 1 shaded, 2 slope, 3 elevation
vec3 terrainColor(int mode, vec2 s, float h, out float shade){
  vec2 g = grad(s);
  vec3 n = normalize(vec3(-g, 1.));
  shade = clamp(dot(n, uSun), 0., 1.);
  float deg = degrees(atan(length(g)));
  vec3 c;
  if (mode == 0) c = vec3(clamp(h, 0., 1.));
  else if (mode == 2) c = slopeCol(deg) * mix(.55, 1., shade);
  else if (mode == 3) c = hypso(h) * mix(.45, 1.1, shade);
  else c = vec3(mix(.22, .92, clamp(h, 0., 1.))) * mix(.38, 1.12, shade);
  return c;
}

vec3 overlays(vec3 c, vec2 s, float h){
  if (uContour > 0.) {
    float q = h / uContour, w = fwidth(q);
    float line = 1. - smoothstep(0., w * 1.2, abs(fract(q + .5) - .5));
    float major = mod(floor(q + .5), 5.) < .5 ? 1. : 0.;
    c = mix(c, c * .35, line * (.55 + .35 * major));
  }
  if (uWater > 0. && h < uWaterLevel) {
    float d = clamp((uWaterLevel - h) * 12., 0., 1.);
    c = mix(c, vec3(.10, .28, .42), .45 + .45 * d);
  }
  if (uClip > 0. && (h > 1.0001 || h < -.0001)) c = mix(c, h > 1. ? vec3(1., .2, .3) : vec3(.2, .4, 1.), .65);
  if (uBrush.w > 0.) {
    float d = length(s - uBrush.xy), w = max(fwidth(d), .5);
    float ring = 1. - smoothstep(w * .5, w * 1.6, abs(d - uBrush.z));
    float inner = 1. - smoothstep(w * .5, w * 1.6, abs(d - uBrush.z * .5));
    c = mix(c, vec3(1.), ring * .85);
    c = mix(c, vec3(1.), inner * .25);
    float dot0 = 1. - smoothstep(w, w * 2.5, d);
    c = mix(c, vec3(1.), dot0 * .8);
  }
  if (uRampOn > 0.) {
    vec2 a = uRampA.xy, b = uRampA.zw, v = b - a;
    float u = clamp(dot(s - a, v) / max(dot(v, v), 1e-6), 0., 1.);
    float d = length(s - (a + v * u)), w = max(fwidth(d), .5);
    c = mix(c, vec3(1., .85, .4), (1. - smoothstep(w * .5, w * 1.6, abs(d - uBrush.z))) * .9);
    c = mix(c, vec3(1., .85, .4), (1. - smoothstep(w, w * 2., d)) * .6);
  }
  return c;
}
`;

// ---------------------------------------------------------------- surface
// The surface code comes in pieces, put together for one surface type at a time (surfaceSource):
// what every type shares, the two ready-made models (only where the type uses them), the code
// compiled from the type's node graph (core/surftype.ts), and the part that picks an output.
const SURF_HEAD = `
uniform sampler2D uA, uB, uP, uRef, uC, uD, uE;
uniform sampler2D uQ, uO;      // read from Unreal: paint (same channels as uP), colour ramps (sRGB, premultiplied)
// surface paint: what was painted here, or read from Unreal paint layers
vec4 paintAt(vec2 uv){ return max(texture(uP, uv), texture(uQ, uv)); }
// albedo with the colour ramps of the Unreal paint layers on top
vec4 ramped(vec3 lin, vec2 uv){ vec4 O = texture(uO, uv); return vec4(toSRGB(max(lin, vec3(0.))) * (1. - O.a) + O.rgb, 1.); }
uniform float uHasRef, uAspect, uHasSurface;
uniform vec2 uWork;
uniform float uWindStr;
uniform float uSiltAmt, uPondAmt, uDebrisAmt, uFlowAmt, uFlowThr, uContrast, uSlopeCut, uJitScale, uJitAmp;
uniform vec3 uC0, uC1, uC2, uC3, uC4;
uniform vec3 uT0, uT1;
uniform vec2 uWindV, uSrc;
uniform float uTrunk; uniform float uMacro, uMacroBroad, uRelief, uStrata, uStrataScale, uBleach, uChanDark, uCorridor, uSpeck, uSheet;

float hash(vec2 p){ vec3 q = fract(vec3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x), mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y); }
// uNoUnroll is never set (always 0). A loop bound the compiler can't know keeps Direct3D's HLSL
// compiler (Windows, via ANGLE) from unrolling every fbm call: unrolled, the 2D shader took minutes
// to compile and the app failed with "link error".
uniform int uNoUnroll;
float fbm(vec2 p){ float a = .5, s = 0.; for(int i=0;i<5+uNoUnroll;i++){ s += a*vnoise(p); p = p*2.03 + vec2(17.1, 9.2); a *= .5; } return s/.96875; }
float shapeM(float x){ return smoothstep(0., 1., (x - .5) * uContrast + .5); }

uniform sampler2D uF;
uniform float uWorld;
// 0 below a, 1 above b, smooth in between; with a above b it falls instead
float rangeM(float x, float a, float b){ float e = max(abs(b - a), 1e-5), t = clamp((x - min(a, b)) / e, 0., 1.); t = t * t * (3. - 2. * t); return a <= b ? t : 1. - t; }
// What a surface type gives for one place: linear colour, masks (three of its own and the third weight),
// the three weights, the index slot, and the place its colour was read at.
struct Surf { vec3 lin; vec4 masks; vec3 w; float idx; vec2 uv; };
Surf surf0(){ return Surf(vec3(.5), vec4(0., 0., 0., 1.), vec3(0., 0., 1.), 0., vec2(0.)); }
#define SURF0 surf0()
`;

const SURF_DESERT = `
// ---------------------------------------------------------------- Desert model
// Desert model, measured on Sentinel-2 L2A reflectance over the Copernicus DEM of Wadi Rum:
// colour is driven by the signed distance to the rock outline (F.a, metres / 100).
// Open sand is saturated red-orange right up to the rock, varying redder / more orange in
// broad patches with pale wind sheets; a faint debris halo and pale fallen blocks sit at the
// foot; rock is pale with dark varnished walls, a slightly darker rim and dark joint cracks.
// Slots: C0 rock varnish, C1 rock pale, C2 debris, C3 orange sand, C4 red sand, T0 pale sheets and wadis, T1 brown rock.
float jointLines(vec2 m, float ang, float sp, float wdt, float seed, float px){
  vec2 d = vec2(cos(ang), sin(ang));
  float u = dot(m, d) / sp + (fbm(m / 350. + seed) - .5) * 1.6;
  float k = floor(u + .5), off = abs(u - k) * sp;
  // antialiased: a line thinner than a pixel is drawn one pixel wide and proportionally fainter
  float we = max(wdt, px * 1.5);
  float line = (1. - smoothstep(we * .4, we, off)) * wdt / we;
  float gate = smoothstep(.42, .58, fbm(vec2(k * 7.31 + seed, dot(m, vec2(-d.y, d.x)) / 260.)));
  return line * gate;
}
vec3 desert(vec2 uv, out vec4 w, out float idx){
  vec2 m = uv * vec2(uAspect, 1.) * uWorld;             // metres
  vec4 A = texture(uA, uv), B = texture(uB, uv), D = texture(uD, uv), F = texture(uF, uv), P = paintAt(uv);
  float slope = A.g * 90.;
  float sd = F.a * 100.;                                  // metres to the rock outline, + inside
  float edgeN = fbm(m / 40. + 5.) - .5;
  float rock = max(smoothstep(-6., 8., sd + edgeN * 20.) * (1. - P.r), P.a);
  vec2 ax = normalize(uWindV + 1e-6), ay = vec2(-ax.y, ax.x);
  vec2 q = vec2(dot(m, ax), dot(m, ay));
  // sand: mostly red, broad redder / more orange patches, streaked along the wind
  float patchN = fbm(m / (3000. / max(.15, uMacro)) + 3.) - .5;
  float streak = fbm(vec2(q.x / 1600., q.y / 170.) + 7.) - .5;
  float fineS = fbm(vec2(q.x / 120., q.y / 9.) + 1.) - .5;
  float far = smoothstep(-100., -500., sd);
  float red = clamp(.55 + patchN * 1.8 * uMacroBroad + streak * .7 * uWindStr + far * .15, 0., 1.);
  vec3 sand = mix(uC3, uC4, red) * (1. + fineS * .02 * uWindStr);
  // pale sand sheets, long and wind-aligned
  float sheet = smoothstep(.12, .3, fbm(vec2(q.x / 1400., q.y / 260.) + 13.) - .5 + streak * .3) * uSheet;
  sand = mix(sand, uT0, sheet * .7);
  // sand ramps against the rock: paler, pinker sand over the last ~200 m (measured: less red
  // near the rock once shadows are excluded), with a little dark debris right at the foot
  float haloN = fbm(m / 120. + 21.) - .5;
  float halo = smoothstep(-220., -15., sd + haloN * 120.) * uDebrisAmt;
  sand = mix(sand, mix(uT0, uC1, .25), halo * .5);
  float foot = smoothstep(-20., 0., sd + haloN * 24.) * uDebrisAmt;
  float scree = max(foot * .6, P.g);
  sand = mix(sand, uC2, scree * .5);
  // wadis: drainage across the sand
  float wadi = max(smoothstep(uFlowThr - .04, uFlowThr + .04, B.b) * (1. - rock) * uFlowAmt, P.b);
  sand = mix(sand, uT0, wadi * .6);
  // rock: pale; varnished rim over the first tens of metres, dark steep walls, joint cracks
  float steep = smoothstep(30., 60., slope);
  float relief = clamp(.5 + D.r * .6 + D.g * .15, 0., 1.);
  float inner = smoothstep(0., 60., sd + edgeN * 30.);
  float pale = clamp((.82 + .18 * inner) * (1. - .35 * steep) * (.88 + .12 * relief) + uBleach * .25, 0., 1.);
  vec3 rockC = mix(uC0, uC1, pale);
  rockC = mix(rockC, uT1, smoothstep(.1, .3, fbm(m / 2600. + 41.) - .5) * .7 * uMacroBroad);   // browner formations
  float sp = max(2., uStrataScale) * 9., px = length(fwidth(m));
  float cracks = max(jointLines(m, 1.75, sp, 11., 1., px), jointLines(m, .3, sp * 1.6, 12., 9., px) * .8);
  cracks = max(cracks, jointLines(m, 1.75, sp * .37, 5., 4., px) * .6);
  rockC = mix(rockC, uC0 * .35, clamp(cracks * uStrata * 1.3, 0., 1.));
  rockC *= 1. + (fbm(m / 18. + 9.) - .5) * .25;
  float r = clamp(rock, 0., 1.);
  vec3 lin = mix(sand, rockC, r);
  lin *= 1. + (hash(floor(m / 4.)) - .5) * .05 * (1. + uSpeck * 3.);
  float sandW = 1. - r;
  w = vec4(sandW * (1. - scree) * (1. - wadi), sandW * scree, sandW * wadi * (1. - scree), r);
  idx = r > .5 ? (pale < .5 ? 0. : 1.) : scree > .5 ? 2. : red > .5 ? 4. : 3.;
  return lin;
}

Surf desertS(vec2 uv, bool col){
  vec4 dw; float di;
  vec3 dl = desert(uv, dw, di);
  return Surf(dl, dw, vec3(dw.r + dw.b, dw.g, dw.a), di, uv);
}
`;

const SURF_SEDIMENT = `
// The Sediment model: the original painter. col false: only the masks, weights and index are wanted.
Surf sedimentS(vec2 uv, bool col){
  vec2 np = uv * vec2(uAspect, 1.) * uJitScale;
  vec2 warp = (vec2(fbm(np), fbm(np + vec2(31.7, -12.3))) - .5) * uJitAmp * 14. / uWork;
  float grain = fbm(np * 3.1 + 5.);
  vec2 wuv = clamp(uv + warp, 0., 1.);
  vec4 A = texture(uA, wuv), B = texture(uB, wuv), P = paintAt(wuv);
  vec4 Cw = texture(uC, wuv);

  float slope = A.g;
  float flatM = 1. - smoothstep(uSlopeCut - .04, uSlopeCut + .04, slope);
  float breakup = 1. + (grain - .5) * uJitAmp * 1.6;

  float windSilt = uWindStr * Cw.r * 2.4 * mix(.4, 1., flatM);
  float scour = min(1., uWindStr * clamp(Cw.g * 1.5, 0., 1.) * .8);
  float waterTerm = (B.r * uSiltAmt + B.a * uPondAmt) * 2. * mix(.2, 1., flatM) * (1. - scour);
  float silt = shapeM((waterTerm + windSilt) * breakup);
  float waterSilt = shapeM(waterTerm * breakup), windSand = shapeM(windSilt * breakup);
  float debris = shapeM(B.g * uDebrisAmt * 2. * mix(1., .25, flatM) * breakup);
  float fw = .22 / uContrast + .01;
  float flow = smoothstep(uFlowThr - fw, uFlowThr + fw, B.b + (grain - .5) * uJitAmp * .06) * uFlowAmt;

  float swell = .85 + .5 * vnoise(uv * uSrc * .018 + 4.);
  float trunkSize = clamp(Cw.a * uTrunk, 0., 1.);
  float trunk = smoothstep(.14, .5, Cw.a * uTrunk * breakup * swell) * smoothstep(.3, .6, trunkSize) * min(1., uFlowAmt);
  flow = max(flow, trunk);

  silt = max(silt * (1. - P.a), P.r); debris = max(debris * (1. - P.a), P.g); flow = max(flow * (1. - P.a), P.b);
  waterSilt = max(waterSilt * (1. - P.a), P.r); windSand *= 1. - P.a;
  silt = clamp(silt, 0., 1.); debris = clamp(debris, 0., 1.); flow = clamp(flow, 0., 1.);

  float wS = silt, wD = debris * (1. - silt), wR = 1. - wS - wD;
  float steep = smoothstep(uSlopeCut - .14, uSlopeCut + .14, slope);
  float wet = max(waterSilt, flow);
  float idx = steep > .5 ? 0. : 1.;
  if (debris > .5) idx = 2.;
  if (wet > .5) idx = 3.;
  if (windSand > .5) idx = 4.;
  Surf s = Surf(vec3(0.), vec4(silt, debris, flow, wR), vec3(wS, wD, wR), idx, wuv);
  if (!col) return s;

  vec4 D = texture(uD, wuv);
  vec4 E = texture(uE, wuv);
  float lf = clamp(mix(E.r, E.g, uMacroBroad), -1.5, 1.5), rug = clamp(E.b, 0., 1.), wetR = clamp(E.a, 0., 1.);

  vec3 lin = mix(uC1, uC0, steep);
  lin = mix(lin, uT0, uMacro * smoothstep(.2, .9, .5 + .42 * lf + .3 * (rug - .4)) * .75);
  lin = mix(lin, uT1, uMacro * smoothstep(.25, .95, .5 - .42 * lf + .4 * wetR) * .6);
  float band = vnoise(vec2((A.r + lf * .035) * uStrataScale, 3.7));
  band = mix(band, vnoise(vec2(A.r * uStrataScale * 3.1, 9.2)), .35);
  lin *= 1. + uStrata * (band - .5) * mix(.35, .9, steep);
  lin = mix(lin, mix(lin, uT0, .5), uStrata * smoothstep(.6, .9, band) * .5);
  lin *= 1. + uRelief * (D.g * .22 + D.r * .12);
  lin *= 1. + uBleach * dot(A.ba, uWindV) * .45;
  lin = mix(lin, uC3, min(1., uSheet * clamp(D.a, 0., 1.) * .45) * (1. - steep));

  lin = mix(lin, uC2, debris);
  float cor = min(1., clamp(D.b, 0., 1.) * uCorridor);
  lin = mix(lin, mix(lin * vec3(.80, .70, .68), uC2, .22 * uChanDark), cor * (.35 + .65 * uChanDark));
  lin = mix(lin, uC3, waterSilt);
  vec2 sq = uv * uSrc;
  float gravel = vnoise(sq * .35) * .55 + hash(floor(sq * .7)) * .45, bars = smoothstep(.62, .85, vnoise(sq * vec2(.05, .11) + 3.));
  vec3 bedDark = mix(lin * vec3(.60, .50, .48), uC2 * .7, .25) * (.7 + .6 * gravel);
  bedDark = mix(bedDark, uT1 * 1.15, step(.72, gravel) * .55);
  bedDark = mix(bedDark, uC3, bars * .4);
  float big = trunk * (1. - P.a) * smoothstep(.3, .8, trunkSize);
  lin = mix(lin, mix(uC3, bedDark, uChanDark * .35), flow * (1. - big));
  lin = mix(lin, mix(uC3, bedDark, smoothstep(0., .7, uChanDark)), big);
  lin = mix(lin, uC4 * (1. + lf * .05 * uMacro), windSand);

  lin *= 1. + (E.g * .09 + (A.r - .5) * .12) * uMacro;
  lin *= 1. + (grain - .5) * uJitAmp * .16;
  float fine = vnoise(sq * .5) * .6 + hash(floor(sq)) * .4;
  lin *= 1. + (fine - .5) * uSpeck * .22;
  lin *= 1. - uSpeck * .55 * step(.992, hash(floor(sq * .5) + 11.3)) * (.3 + .7 * steep + .7 * cor);
  s.lin = lin;
  return s;
}
`;

const SURF_TAIL = `
// ---------------------------------------------------------------- surfaces over the base
// Each surface over the base is drawn in a pass of its own with its own look, and laid over the
// result so far through its mask.
uniform sampler2D uMk;     // the surface's mask: R area of its shapes, G painted in, B painted out
uniform float uLayer;      // 1 while such a surface is drawn
uniform vec4 uMkSet;       // whole terrain, opacity, break-up of the limits, show the mask
uniform vec4 uMkH, uMkS;   // height (0..1) and slope (0..1 = 90 degrees) limits: from, to, half the fade, on
float layerMask(vec2 uv){
  vec4 M = texture(uMk, uv);
  float m = max(max(M.r, M.g), uMkSet.x) * (1. - M.b);
  if (uMkH.w + uMkS.w > .5) {
    float n = (fbm(uv * vec2(uAspect, 1.) * uWorld / 120. + 61.) - .5) * 2. * uMkSet.z;
    if (uMkH.w > .5) {
      float h = Hs(uv * uTex - .5) + n * .04, e = uMkH.z + 1e-4;
      m *= smoothstep(uMkH.x - e, uMkH.x + e, h) * (1. - smoothstep(uMkH.y - e, uMkH.y + e, h));
    }
    if (uMkS.w > .5) {
      float sl = texture(uA, uv).g + n * .08, e = uMkS.z + 1e-4;
      m *= smoothstep(uMkS.x - e, uMkS.x + e, sl) * (1. - smoothstep(uMkS.y - e, uMkS.y + e, sl));
    }
  }
  return m * uMkSet.y;
}
const vec3 MASK_TINT = vec3(.16, .55, 1.);


// sel: 1 albedo, 2 splat, 3/4/5 weights, 6 masks RGBA, 7 sim B raw, 8 sim C raw, 9 index/4, 10 wind view, 11 index colours
// uC0..uC4 hold the colours of the five index slots for whatever type is drawn.
vec4 surface(vec2 uv, int sel){
  if (sel == 7) return texture(uB, uv);
  if (sel == 8) return texture(uC, uv);
  if (sel == 10) {
    vec2 np = uv * vec2(uAspect, 1.) * uJitScale;
    vec2 wuv = clamp(uv + (vec2(fbm(np), fbm(np + vec2(31.7, -12.3))) - .5) * uJitAmp * 14. / uWork, 0., 1.);
    vec4 Cw = texture(uC, wuv);
    return vec4(vec3(Cw.g * 1.4, texture(uA, wuv).g * .9, Cw.r * 1.6) * mix(1., .45, step(.02, Cw.b)), 1.);
  }
  Surf s = typeS(uv, sel == 1 || sel > 11);
  if (sel == 6) return s.masks;
  if (sel == 2) return vec4(s.masks.rgb, 1.);
  if (sel == 3) return vec4(vec3(s.w.r), 1.);
  if (sel == 4) return vec4(vec3(s.w.g), 1.);
  if (sel == 5) return vec4(vec3(s.w.b), 1.);
  if (sel == 9) return vec4(vec3(s.idx / 4.), 1.);
  if (sel == 11) return vec4(toSRGB(s.idx < .5 ? uC0 : s.idx < 1.5 ? uC1 : s.idx < 2.5 ? uC2 : s.idx < 3.5 ? uC3 : uC4), 1.);
  return ramped(s.lin, s.uv);
}
`;

/** The surface part of a fragment shader, for one compiled surface type. */
export function surfaceSource(c: Compiled): string {
  return SURF_HEAD + (c.models.includes('desert') ? SURF_DESERT : '') + (c.models.includes('sediment') ? SURF_SEDIMENT : '') + '\n' + c.glsl + '\n' + SURF_TAIL;
}

// ---------------------------------------------------------------- 2D view + exports
/** The 2D view and the exports, for one surface type. */
export const fs2D = (c: Compiled) => `#version 300 es
${COMMON}
${surfaceSource(c)}
uniform vec2 uOrigin;      // screen px of texel (0,0) corner
uniform float uZoom;       // screen px per texel
uniform float uViewH, uRowOff, uWipe;
uniform int uMode;         // display: 0 height 1 shaded 2 slope 3 elevation 4 albedo 5 splat 6 wind 7 index 8 compare 9 satellite
uniform int uExport;       // >0: render a surface layer at source resolution (sel code)
uniform vec3 uBg;
out vec4 o;

// satellite: albedo lit by the sun, with cast shadows, sky light and occlusion.
// s = texel coordinate, alb = linear albedo. Also rendered as an export (code 20) for calibration.
vec3 satellite(vec2 s, vec3 alb){
  vec2 g = grad(s);
  vec3 n = normalize(vec3(-g, 1.));
  vec2 L = lightAt(s);
  float diff = clamp(dot(n, uSun), 0., 1.) * L.x;
  float sky = (.55 + .45 * n.z) * L.y;
  // fill light: blue sky from above plus warm light bounced off the surrounding ground
  vec3 fill = vec3(.22, .26, .34) * sky + alb * .55 * (1. - .5 * n.z) * L.y;
  vec3 lin = alb * (diff * vec3(1.0, .97, .92) * 1.85 + fill);
  lin = lin / (1. + lin * .18);                      // gentle shoulder, like a sensor
  vec3 c = toSRGB(lin * 1.02);
  c = mix(vec3(dot(c, vec3(.2126, .7152, .0722))), c, .95); // haze mutes saturation a little
  return mix(c, vec3(.62, .66, .72), .02);                    // a breath of atmosphere
}

// surface() is called from one place only: each call site is inlined in full, and Direct3D's
// compiler time grows with the shader's size.
// The pixel's colour. Also gives its place on the terrain, the surface render it shows and
// whether it is on the terrain at all.
vec4 pixel(out vec2 uv, out int sel, out bool inside){
  vec2 s;
  int mode;
  inside = true; sel = 0;
  if (uExport > 0) {
    vec2 px = vec2(gl_FragCoord.x, gl_FragCoord.y + uRowOff);
    s = px - .5; uv = px / uTex;
    mode = uExport == 20 ? 9 : -1;
  } else {
    vec2 px = vec2(gl_FragCoord.x, uViewH - gl_FragCoord.y);
    vec2 t = (px - uOrigin) / uZoom;
    s = t - .5; uv = t / uTex;
    if (t.x < 0. || t.y < 0. || t.x > uTex.x || t.y > uTex.y) {
      vec2 cb = floor(px / 12.);
      inside = false;
      return vec4(uBg * (mod(cb.x + cb.y, 2.) < 1. ? 1. : .94), 1.);
    }
    mode = uMode;
  }
  bool surf = mode < 0 || (mode >= 4 && uHasSurface > .5);
  sel = mode < 0 ? uExport : mode == 5 ? 2 : mode == 6 ? 10 : mode == 7 ? 11 : 1;
  vec4 sc = vec4(0.);
  if (surf) sc = surface(uv, sel);
  if (mode < 0) return sc;
  vec3 c;
  float h = Hs(s), shade;
  if (mode == 9) {
    c = satellite(s, surf ? pow(sc.rgb, vec3(2.2)) : vec3(.42, .33, .24));
    if (uExport > 0) return vec4(c, 1.);
  } else if (surf && mode == 8) {
    float d = gl_FragCoord.x - uWipe;
    c = d < 0. ? sc.rgb : uHasRef > .5 ? texture(uRef, uv).rgb : terrainColor(1, s, h, shade);
    if (abs(d) < 1.) c = vec3(1.);
  } else if (surf) {
    c = sc.rgb;
  } else {
    c = terrainColor(mode >= 4 ? 1 : mode, s, h, shade);
  }
  return vec4(overlays(c, s, h), 1.);
}
uniform sampler2D uPrev;   // exports: the surfaces below the one being drawn
void main(){
  vec2 uv; int sel; bool inside;
  o = pixel(uv, sel, inside);
  if (uLayer > .5) {
    float m = inside ? layerMask(uv) : 0.;
    if (sel == 9 || sel == 11) m = step(.5, m);   // an index has no in-between
    // an export keeps all four channels as data, so it is mixed here; the screen is blended by alpha
    if (uExport > 0) o = mix(texelFetch(uPrev, ivec2(gl_FragCoord.xy), 0), o, m);
    else { o.rgb = mix(o.rgb, MASK_TINT, uMkSet.w * .4); o.a = m; }
  }
}`;

// Bakes the active surface look into a texture for the 3D view.
export const fsBake = (c: Compiled) => `#version 300 es
${COMMON}
${surfaceSource(c)}
uniform vec2 uOut;
uniform int uSel;
out vec4 o;
void main(){
  vec2 uv = gl_FragCoord.xy / uOut;
  o = surface(uv, uSel);
  if (uLayer > .5) {
    float m = layerMask(uv);
    if (uSel == 11) m = step(.5, m);
    o.rgb = mix(o.rgb, MASK_TINT, uMkSet.w * .4);
    o.a = m;
  }
}`;

/** Every built-in surface type's two programs, by name: what tools/shader-check compiles. */
export const SURFACE_VARIANTS: Record<string, [string, string]> = Object.fromEntries(SURFACE_TYPES.flatMap(t => {
  const c = compileType(t);
  return [[`2d:${t.id}`, [VS_FULL, fs2D(c)]], [`bake:${t.id}`, [VS_FULL, fsBake(c)]]] as [string, [string, string]][];
}));

// ---------------------------------------------------------------- 3D
export const VS_3D = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uH;
uniform vec2 uTex;
uniform int uGridW, uGridH;
uniform mat4 uVP;
uniform vec2 uSize;        // world size x, z (metres)
uniform float uHeight;     // metres for height 1, incl. exaggeration
out vec2 vS;
out vec3 vW;
float H(ivec2 p){ p = clamp(p, ivec2(0), ivec2(uTex) - 1); return texelFetch(uH, p, 0).r; }
float Hs(vec2 s){ vec2 f = floor(s); vec2 t = s - f; ivec2 i = ivec2(f);
  return mix(mix(H(i), H(i + ivec2(1,0)), t.x), mix(H(i + ivec2(0,1)), H(i + ivec2(1,1)), t.x), t.y); }
void main(){
  int ix = gl_VertexID % uGridW, iy = gl_VertexID / uGridW;
  vec2 uv = vec2(ix, iy) / vec2(uGridW - 1, uGridH - 1);
  vec2 s = uv * (uTex - 1.);
  float h = Hs(s);
  vec3 w = vec3((uv.x - .5) * uSize.x, h * uHeight, (uv.y - .5) * uSize.y);
  vS = s; vW = w;
  gl_Position = uVP * vec4(w, 1.);
}`;

export const FS_3D = `#version 300 es
${COMMON}
uniform sampler2D uAlbedo;
uniform float uUseAlbedo;
uniform int uMode;
uniform vec3 uEye, uBg;
uniform float uFogDist;
in vec2 vS;
in vec3 vW;
out vec4 o;
void main(){
  float h = Hs(vS), shade;
  vec2 g = grad(vS);
  vec3 n = normalize(vec3(-g.x, 1., -g.y));
  vec3 sun = normalize(vec3(uSun.x, uSun.z, uSun.y));
  float diff = clamp(dot(n, sun), 0., 1.);
  vec3 base;
  if (uUseAlbedo > .5) {
    vec3 a = texture(uAlbedo, (vS + .5) / uTex).rgb;
    base = pow(a, vec3(2.2));
  } else if (uMode == 1) {
    float deg = degrees(atan(length(g)));
    vec3 clay = vec3(.62, .58, .54);
    base = mix(clay, vec3(.45, .43, .42), smoothstep(25., 50., deg));
  } else {
    base = pow(terrainColor(uMode, vS, h, shade), vec3(2.2));
  }
  float hemi = .5 + .5 * n.y;
  vec2 L = lightAt(vS);
  vec3 lin = base * (diff * L.x * vec3(1., .96, .9) * 1.5 + (mix(vec3(.10, .09, .08), vec3(.22, .26, .34), hemi) + base * .45 * (1. - .5 * n.y)) * L.y);
  lin = lin / (1. + lin * .18);
  vec3 c = toSRGB(lin);
  c = overlays(c, vS, h);
  float fog = clamp((length(vW - uEye) - uFogDist) / (uFogDist * 3.), 0., .85);
  o = vec4(mix(c, uBg, fog), 1.);
}`;

export const VS_WATER = `#version 300 es
precision highp float;
uniform mat4 uVP;
uniform vec2 uSize;
uniform float uY;
out vec3 vW;
void main(){
  vec2 c = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  if (gl_VertexID >= 4) c = vec2(0.); // unused
  vec3 w = vec3((c.x - .5) * uSize.x, uY, (c.y - .5) * uSize.y);
  vW = w;
  gl_Position = uVP * vec4(w, 1.);
}`;
export const FS_WATER = `#version 300 es
precision highp float;
uniform vec3 uEye;
in vec3 vW;
out vec4 o;
void main(){
  vec3 v = normalize(uEye - vW);
  float fres = pow(1. - clamp(v.y, 0., 1.), 3.);
  o = vec4(mix(vec3(.08, .24, .36), vec3(.55, .68, .78), fres), .55 + .35 * fres);
}`;

// Sky behind the 3D view: haze at the horizon, blue overhead, a glow around the sun.
export const FS_SKY = `#version 300 es
precision highp float;
uniform mat4 uInvVP;
uniform vec3 uEye, uSunW;
uniform vec2 uView;
out vec4 o;
vec3 toSRGB(vec3 c){ return mix(c*12.92, 1.055*pow(max(c, vec3(0.)), vec3(1./2.4)) - .055, step(.0031308, c)); }
void main(){
  vec2 ndc = gl_FragCoord.xy / uView * 2. - 1.;
  vec4 p = uInvVP * vec4(ndc, 1., 1.);
  vec3 d = normalize(p.xyz / p.w - uEye);
  float up = clamp(d.y, -.2, 1.);
  vec3 zenith = vec3(.16, .32, .62), horizon = vec3(.72, .74, .76);
  vec3 c = mix(horizon, zenith, pow(smoothstep(-.02, .6, up), .55));
  float s = max(dot(d, normalize(uSunW)), 0.);
  c += vec3(1., .85, .6) * (pow(s, 900.) * 6. + pow(s, 12.) * .22);
  o = vec4(toSRGB(c * .9), 1.);
}`;
export const SKY_HORIZON_SRGB = [0.84, 0.85, 0.86];
