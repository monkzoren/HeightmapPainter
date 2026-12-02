// Deterministic noise used by generators, brushes and the surface simulation.
// Shared between the main thread and the workers, so it has no DOM dependencies.

export function mulberry(seed: number) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash2(x: number, y: number, seed = 0): number {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/** Value noise, 0..1, smooth. */
export function vnoise(x: number, y: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  let fx = x - xi, fy = y - yi;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed), c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

// Gradient (Perlin-style) noise, roughly -1..1. Less grid-aligned than value noise.
const GX = new Float32Array(256), GY = new Float32Array(256);
for (let i = 0; i < 256; i++) { const a = (i / 256) * Math.PI * 2; GX[i] = Math.cos(a); GY[i] = Math.sin(a); }
function grad(ix: number, iy: number, seed: number, dx: number, dy: number) {
  const h = (hash2(ix, iy, seed) * 256) | 0;
  return GX[h] * dx + GY[h] * dy;
}
export function gnoise(x: number, y: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10), v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = grad(xi, yi, seed, fx, fy), b = grad(xi + 1, yi, seed, fx - 1, fy);
  const c = grad(xi, yi + 1, seed, fx, fy - 1), d = grad(xi + 1, yi + 1, seed, fx - 1, fy - 1);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 1.41;
}

export type NoiseKind = 'fbm' | 'ridged' | 'billow';

/** Fractal noise in 0..1. */
export function fractal(x: number, y: number, o: { octaves: number; lacunarity: number; gain: number; seed: number; kind: NoiseKind }): number {
  let sum = 0, amp = 0.5, norm = 0, weight = 1;
  for (let i = 0; i < o.octaves; i++) {
    let n = gnoise(x, y, o.seed + i * 31);
    if (o.kind === 'ridged') {
      n = 1 - Math.abs(n);
      n *= n;
      n *= weight;
      weight = Math.min(1, Math.max(0, n * 2));
    } else if (o.kind === 'billow') {
      n = Math.abs(n);
    } else {
      n = n * 0.5 + 0.5;
    }
    sum += n * amp;
    norm += amp;
    x = x * o.lacunarity + 13.7;
    y = y * o.lacunarity + 7.3;
    amp *= o.gain;
  }
  return sum / norm;
}

export const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
