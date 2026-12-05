// Surface types. A surface type is a node graph that says how the analysis of a terrain (slope,
// water, wind, …) becomes a surface: its colour, its three weights, its masks and its index map.
// The graph is compiled to GLSL and runs in the surface shader (render/shaders.ts), and it is
// also what the inspector is built from: every Slider and Colour node in it is a setting the
// artist gets. So a new kind of ground is a new graph, not new code.
//
// The two models the app started with (Sediment, Desert) are each one ready-made node, so their
// looks are what they were; other types are wired from the small nodes below.

import { SURFACE_SECTIONS, LAYER_NAMES, DESERT_NAMES, TINT_NAMES, DEFAULT_COLORS, type SliderDef, type SurfaceSettings } from './surface';

/** What flows along a connection: a number, a colour, or a whole surface (colour, weights, masks, index). */
export type VT = 'f' | 'c' | 's';

export interface SNode {
  id: string;
  op: string;
  params: Record<string, any>;
  /** The node feeding each input, or null. */
  in: (string | null)[];
  /** Position in an editor. */
  x?: number; y?: number;
}
export interface SGraph { nodes: SNode[]; /** The Output node. */ out: string | null }

export interface SurfaceType {
  id: string;
  name: string;
  tip: string;
  graph: SGraph;
  /** What the three weights are (they add up to 1). */
  weights: [string, string, string];
  /** Single masks worth sending on their own: channel of the masks output (0..2), name, what it is. */
  masks: [number, string, string][];
  /** The five slots of the index map, 0..4. */
  slots: string[];
  /** Names the four paint channels (silt, debris, flow, rock) go by, where they differ from the Sediment model's. */
  paint?: 'desert';
  /** Where a built-in type is listed: Earth, Moon, … */
  group?: string;
}

// ---------------------------------------------------------------- what a graph can read
/** One thing the analysis knows about every texel. `tex`: the analysis texture it is in; `glsl`: how to read it. */
export interface Channel { id: string; label: string; tip: string; tex: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'P' | ''; glsl: string }
export const CHANNELS: Channel[] = [
  { id: 'height', label: 'Height', tip: '0 at the bottom of the height range, 1 at the top', tex: 'A', glsl: 'A.r' },
  { id: 'slope', label: 'Slope', tip: 'In degrees: 0 flat, 90 vertical', tex: 'A', glsl: '(A.g * 90.)' },
  { id: 'windward', label: 'Facing the wind', tip: '+1 on slopes that face the wind, −1 in their lee', tex: 'A', glsl: 'dot(A.ba, uWindV)' },
  { id: 'silt', label: 'Deposited sediment', tip: 'Where the water laid sediment down', tex: 'B', glsl: 'B.r' },
  { id: 'erosion', label: 'Erosion', tip: 'Where the water cut into the ground: debris, scree', tex: 'B', glsl: 'B.g' },
  { id: 'flow', label: 'Water flow', tip: 'How much water runs through, 0..1 (log scale): channels are above about 0.6', tex: 'B', glsl: 'B.b' },
  { id: 'pond', label: 'Standing water', tip: 'Basins the water cannot leave', tex: 'B', glsl: 'B.a' },
  { id: 'windsand', label: 'Wind-laid sand', tip: 'Where the wind drops what it carries', tex: 'C', glsl: 'C.r' },
  { id: 'scour', label: 'Wind scour', tip: 'Where the wind strips the ground', tex: 'C', glsl: 'C.g' },
  { id: 'bed', label: 'Channel bed', tip: 'The beds of the larger channels: wider and closer to 1 for a bigger catchment', tex: 'C', glsl: 'C.a' },
  { id: 'ridge', label: 'Ridges and hollows', tip: 'Fine relief: above 0 on ridges, below in hollows', tex: 'D', glsl: 'D.r' },
  { id: 'ridgeBroad', label: 'Ridges and hollows, broad', tip: 'The same over a wider area', tex: 'D', glsl: 'D.g' },
  { id: 'corridor', label: 'Channel corridor', tip: 'A soft band around the channels', tex: 'D', glsl: 'clamp(D.b, 0., 1.)' },
  { id: 'sheet', label: 'Sediment sheets', tip: 'Sediment spread out softly', tex: 'D', glsl: 'clamp(D.a, 0., 1.)' },
  { id: 'landform', label: 'Upland or lowland', tip: 'Above 0 on uplands, below in lowlands (local)', tex: 'E', glsl: 'E.r' },
  { id: 'landformBroad', label: 'Upland or lowland, regional', tip: 'The same at the scale of the region', tex: 'E', glsl: 'E.g' },
  { id: 'rugged', label: 'Ruggedness', tip: 'How rough the ground is all around, 0..1', tex: 'E', glsl: 'clamp(E.b, 0., 1.)' },
  { id: 'wet', label: 'Near water', tip: 'Nearness to drainage, 0..1', tex: 'E', glsl: 'clamp(E.a, 0., 1.)' },
  { id: 'rock', label: 'Rock outcrop', tip: 'Raised or steep ground, 0..1', tex: 'F', glsl: 'F.r' },
  { id: 'rockDist', label: 'Distance into rock', tip: 'Metres from the rock outline: above 0 inside the rock, below outside', tex: 'F', glsl: '(F.a * 100.)' },
  { id: 'paint1', label: 'Paint 1', tip: 'What was painted in the first paint channel (silt / sand)', tex: 'P', glsl: 'P.r' },
  { id: 'paint2', label: 'Paint 2', tip: 'The second paint channel (debris)', tex: 'P', glsl: 'P.g' },
  { id: 'paint3', label: 'Paint 3', tip: 'The third paint channel (flow)', tex: 'P', glsl: 'P.b' },
  { id: 'paint4', label: 'Paint 4', tip: 'The fourth paint channel (bare rock)', tex: 'P', glsl: 'P.a' },
];

// ---------------------------------------------------------------- nodes
/** An input of a node. `type` 'x': a number or a colour, whichever the node works in. `def`: GLSL for it when nothing is connected. */
export interface SInput { name: string; type: VT | 'x'; def: string }
export interface SOp {
  id: string;
  label: string;
  group: 'Model' | 'Input' | 'Setting' | 'Maths' | 'Output';
  tip: string;
  inputs: SInput[];
  /** What it gives. 'x': a colour if any of its 'x' inputs is fed one, else a number. */
  out: VT | 'x';
  defaults: Record<string, any>;
  /** GLSL for its value. `i`: its inputs, already of the right type. `t`: the type it works in. */
  emit(i: string[], p: Record<string, any>, t: VT, c: Emit): string;
}
/** What compiling collects besides the code. */
interface Emit { tex: Set<string>; model: Set<'sediment' | 'desert'>; uniforms: Uniform[]; uses: Set<string>; node: SNode; connected: boolean[] }
export interface Uniform { name: string; kind: 'f' | 'c'; key: string }

const num = (v: any, d = 0): string => { const n = Number.isFinite(Number(v)) ? Number(v) : d; return Number.isInteger(n) ? `${n}.` : String(n); };
/** A setting's key as it can stand in a GLSL name. */
export const keyName = (k: any) => String(k ?? '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'x'; // never two underscores in a row: GLSL keeps those names for itself
const two = (name: string, glsl: (a: string, b: string) => string, tip: string, defB: string): SOp => ({
  id: name.toLowerCase(), label: name, group: 'Maths', tip, inputs: [{ name: 'A', type: 'x', def: '0.' }, { name: 'B', type: 'x', def: defB }], out: 'x', defaults: {},
  emit: ([a, b]) => glsl(a, b),
});

export const SOPS: Record<string, SOp> = Object.fromEntries(([
  {
    id: 'sediment', label: 'Sediment model', group: 'Model', tip: 'The original sediment & albedo painter, whole: bedrock, flat rock, debris, silt and wind sand, with its own settings',
    inputs: [], out: 's', defaults: {},
    emit: (_i, _p, _t, c) => { c.model.add('sediment'); return 'sedimentS(uv, col)'; },
  },
  {
    id: 'desert', label: 'Desert model', group: 'Model', tip: 'Rock and sand, whole: varnished walls, two-tone sand, scree, wadis, with its own settings',
    inputs: [], out: 's', defaults: {},
    emit: (_i, _p, _t, c) => { c.model.add('desert'); return 'desertS(uv, col)'; },
  },
  {
    id: 'colourof', label: 'Colour of', group: 'Model', tip: 'The colour a model made, to change it and feed it to the Output',
    inputs: [{ name: 'Surface', type: 's', def: 'SURF0' }], out: 'c', defaults: {},
    emit: ([s]) => `${s}.lin`,
  },
  {
    id: 'maskof', label: 'Mask of', group: 'Model', tip: 'One of the masks or weights a model made',
    inputs: [{ name: 'Surface', type: 's', def: 'SURF0' }], out: 'f', defaults: { ch: 0 },
    emit: ([s], p) => { const k = Math.max(0, Math.min(7, Math.round(Number(p.ch) || 0))); return k < 4 ? `${s}.masks.${'rgba'[k]}` : k < 7 ? `${s}.w.${'rgb'[k - 4]}` : `${s}.idx`; },
  },
  {
    id: 'data', label: 'Terrain data', group: 'Input', tip: 'Something the analysis knows about every place: slope, water, wind, …',
    inputs: [], out: 'f', defaults: { ch: 'slope' },
    emit: (_i, p, _t, c) => { const ch = CHANNELS.find(x => x.id === p.ch) ?? CHANNELS[0]; if (ch.tex) c.tex.add(ch.tex); return ch.glsl; },
  },
  {
    id: 'noise', label: 'Noise', group: 'Input', tip: 'Cloudy noise, 0..1, with features about as large as its scale (metres)',
    inputs: [], out: 'f', defaults: { scale: 200, seed: 1 },
    emit: (_i, p) => `fbm(m / ${num(Math.max(0.01, Number(p.scale) || 200))} + ${num((Number(p.seed) || 0) * 17.31)})`,
  },
  {
    id: 'value', label: 'Number', group: 'Input', tip: 'A fixed number', inputs: [], out: 'f', defaults: { value: 1 },
    emit: (_i, p) => num(p.value),
  },
  {
    id: 'slider', label: 'Slider', group: 'Setting', tip: 'A number the artist sets: it becomes a slider in the surface settings',
    inputs: [], out: 'f', defaults: { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, value: 0.5, section: 'Settings', tip: '' },
    emit: (_i, p, _t, c) => { const name = `uS_${keyName(p.key)}`; if (!c.uniforms.some(u => u.name === name)) c.uniforms.push({ name, kind: 'f', key: String(p.key) }); return name; },
  },
  {
    id: 'colour', label: 'Colour', group: 'Setting', tip: 'A colour the artist sets: it becomes a swatch in the surface settings',
    inputs: [], out: 'c', defaults: { key: 'colour', label: 'Colour', value: '#808080' },
    emit: (_i, p, _t, c) => { const name = `uK_${keyName(p.key)}`; if (!c.uniforms.some(u => u.name === name)) c.uniforms.push({ name, kind: 'c', key: String(p.key) }); return name; },
  },
  two('Add', (a, b) => `(${a} + ${b})`, 'A + B', '0.'),
  two('Subtract', (a, b) => `(${a} - ${b})`, 'A − B', '0.'),
  two('Multiply', (a, b) => `(${a} * ${b})`, 'A × B', '1.'),
  two('Min', (a, b) => `min(${a}, ${b})`, 'The lower of the two', '1.'),
  two('Max', (a, b) => `max(${a}, ${b})`, 'The higher of the two', '0.'),
  {
    id: 'mix', label: 'Mix', group: 'Maths', tip: 'A where the mask is 0, B where it is 1, a blend in between',
    inputs: [{ name: 'A', type: 'x', def: '0.' }, { name: 'B', type: 'x', def: '1.' }, { name: 'Mask', type: 'f', def: '.5' }], out: 'x', defaults: {},
    emit: ([a, b, t]) => `mix(${a}, ${b}, clamp(${t}, 0., 1.))`,
  },
  {
    id: 'scale', label: 'Scale and shift', group: 'Maths', tip: 'Value × Times + Plus',
    inputs: [{ name: 'Value', type: 'x', def: '0.' }], out: 'x', defaults: { mul: 1, add: 0 },
    emit: ([a], p) => `(${a} * ${num(p.mul, 1)} + ${num(p.add)})`,
  },
  {
    id: 'invert', label: 'Invert', group: 'Maths', tip: '1 − value: turns a mask around',
    inputs: [{ name: 'Value', type: 'x', def: '0.' }], out: 'x', defaults: {},
    emit: ([a]) => `(1. - ${a})`,
  },
  {
    id: 'range', label: 'Range', group: 'Maths', tip: 'Makes a mask of a value: 0 at From and below, 1 at To and above, smooth in between. Wire From and To to sliders, or type them in',
    inputs: [{ name: 'Value', type: 'f', def: '0.' }, { name: 'From', type: 'f', def: '' }, { name: 'To', type: 'f', def: '' }], out: 'f', defaults: { from: 0, to: 1 },
    // From above To gives a falling mask, as smoothstep with its edges swapped is not defined
    emit: ([x, a, b], p, _t, c) => `rangeM(${x}, ${c.connected[1] ? a : num(p.from)}, ${c.connected[2] ? b : num(p.to, 1)})`,
  },
  {
    id: 'slots', label: 'Index slots', group: 'Maths', tip: 'The index map from four masks: slot 0 where none is present, else the highest slot whose mask is more than half',
    inputs: [1, 2, 3, 4].map(k => ({ name: `Slot ${k}`, type: 'f' as const, def: '0.' })), out: 'f', defaults: {},
    emit: ([a, b, c2, d]) => `(${d} > .5 ? 4. : ${c2} > .5 ? 3. : ${b} > .5 ? 2. : ${a} > .5 ? 1. : 0.)`,
  },
  {
    id: 'output', label: 'Surface output', group: 'Output', tip: 'What the surface type gives: colour, two weights (the third is the rest), an extra mask and the index. Anything left open comes from the Surface input',
    inputs: [
      { name: 'Surface', type: 's', def: '' }, { name: 'Colour', type: 'c', def: '' }, { name: 'Weight 1', type: 'f', def: '0.' },
      { name: 'Weight 2', type: 'f', def: '0.' }, { name: 'Extra mask', type: 'f', def: '0.' }, { name: 'Index', type: 'f', def: '' },
    ],
    out: 's', defaults: {},
    emit: () => '',
  },
] as SOp[]).map(o => [o.id, o]));

// ---------------------------------------------------------------- built-in types
const model = (op: 'sediment' | 'desert'): SGraph => ({
  nodes: [{ id: 'model', op, params: {}, in: [], x: 60, y: 80 }, { id: 'out', op: 'output', params: {}, in: ['model', null, null, null, null, null], x: 340, y: 80 }],
  out: 'out',
});

/** Builds a graph in code: `n(op, params, ...inputs)` adds a node and gives its id. */
function build(make: (n: (op: string, params?: Record<string, any>, ...ins: (string | null)[]) => string) => string): SGraph {
  const nodes: SNode[] = [];
  const n = (op: string, params: Record<string, any> = {}, ...ins: (string | null)[]) => {
    const id = `n${nodes.length + 1}`, def = SOPS[op];
    nodes.push({ id, op, params: { ...def.defaults, ...params }, in: def.inputs.map((_x, k) => ins[k] ?? null), x: 0, y: 0 });
    return id;
  };
  const out = make(n);
  // columns by depth, for an editor
  const byId = new Map(nodes.map(x => [x.id, x])), depth = new Map<string, number>();
  const d = (id: string): number => depth.get(id) ?? (depth.set(id, 0), depth.set(id, 1 + Math.max(-1, ...byId.get(id)!.in.filter(Boolean).map(i => d(i!)))), depth.get(id)!);
  const rows = new Map<number, number>();
  for (const x of nodes) { const c = d(x.id), r = rows.get(c) ?? 0; rows.set(c, r + 1); x.x = 40 + c * 230; x.y = 40 + r * 120; }
  return { nodes, out };
}

/**
 * Mountains, built from small nodes: bare rock where it is steep, scree where the water cut in,
 * grass on gentler ground, lusher near water, and snow above a line that noise breaks up.
 */
const ALPINE = build(n => {
  const col = (key: string, label: string, value: string) => n('colour', { key, label, value });
  const sl = (key: string, label: string, min: number, max: number, value: number, section: string, tip = '', step = (max - min) / 200) => n('slider', { key, label, min, max, step, value, section, tip });
  const data = (ch: string) => n('data', { ch });
  const rockC = col('rock', 'Rock', '#77716b'), grassC = col('grass', 'Grass', '#5d6b3c'), meadowC = col('meadow', 'Meadow', '#6c8443'), screeC = col('scree', 'Scree', '#938a80'), snowC = col('snow', 'Snow', '#eef2f6');
  const grassSlope = sl('grassSlope', 'Grass up to', 5, 60, 34, 'Vegetation', 'The slope (degrees) above which the ground is bare rock', 0.5);
  const patch = sl('patch', 'Patchiness', 0, 1, 0.5, 'Vegetation', 'How much the edge of the grass is broken up');
  const meadowAmt = sl('meadow', 'Meadows near water', 0, 2, 1, 'Vegetation');
  const screeAmt = sl('scree', 'Scree', 0, 2, 1, 'Rock', 'How much of the eroded ground is loose scree');
  const relief = sl('relief', 'Relief tone', 0, 1, 0.45, 'Rock', 'Ridges lighter, hollows darker');
  const snowLine = sl('snowLine', 'Snow line', 0, 1, 0.62, 'Snow', 'The height (share of the height range) above which snow lies');
  const snowSoft = sl('snowSoft', 'Snow edge', 0.005, 0.3, 0.07, 'Snow', 'How gradually the snow starts');
  const snowSteep = sl('snowSteep', 'Snow holds up to', 20, 80, 50, 'Snow', 'The slope (degrees) above which snow slides off', 0.5);
  const broad = n('noise', { scale: 420, seed: 1 }), fine = n('noise', { scale: 55, seed: 2 });
  const slope = data('slope');
  // snow: above the line (broken up by broad noise), not on the steepest ground
  const h = n('add', {}, data('height'), n('scale', { mul: 0.12, add: -0.06 }, broad));
  const snowH = n('range', {}, h, n('subtract', {}, snowLine, snowSoft), n('add', {}, snowLine, snowSoft));
  const snow = n('multiply', {}, snowH, n('invert', {}, n('range', {}, slope, n('scale', { mul: 1, add: -8 }, snowSteep), n('scale', { mul: 1, add: 8 }, snowSteep))));
  // rock: steeper than the grass limit, the limit jittered by fine noise
  const slopeJ = n('add', {}, slope, n('multiply', {}, n('scale', { mul: 30, add: -15 }, fine), patch));
  const rock = n('range', {}, slopeJ, n('scale', { mul: 1, add: -6 }, grassSlope), n('scale', { mul: 1, add: 6 }, grassSlope));
  const scree = n('multiply', {}, n('range', { from: 0.22, to: 0.6 }, n('multiply', {}, data('erosion'), screeAmt)), n('invert', {}, snow));
  const grass = n('multiply', {}, n('multiply', {}, n('invert', {}, rock), n('invert', {}, snow)), n('invert', {}, scree));
  const meadow = n('multiply', {}, n('range', { from: 0.15, to: 0.6 }, n('multiply', {}, data('wet'), meadowAmt)), grass);
  // colour, bottom to top
  let c = n('mix', {}, grassC, rockC, rock);
  c = n('mix', {}, c, meadowC, meadow);
  c = n('mix', {}, c, screeC, scree);
  c = n('multiply', {}, c, n('scale', { mul: 0.35, add: 1 }, n('multiply', {}, data('ridge'), relief)));
  c = n('multiply', {}, c, n('scale', { mul: 0.22, add: 0.89 }, broad));
  c = n('mix', {}, c, snowC, snow);
  return n('output', {}, null, c, grass, snow, scree, n('slots', {}, grass, meadow, scree, snow));
});

// ---------------------------------------------------------------- biomes
// The grounds of the Earth and of a few other worlds, each a stack of layers over a base colour:
// forest over grass, rock over forest, snow over rock. A layer is a colour and a mask made from
// the analysis; the masks' limits are sliders. All of them are built by `biome` below, so they
// share their shape: copy one in the editor to see how it is wired.

/** What a layer's mask can be made of. Every limit it takes becomes a slider in the layer's section. */
interface Mk {
  /** Steeper than a limit (degrees), the limit broken up by fine noise. */
  steep(deg: number, label?: string): string;
  /** Higher than a limit (share of the height range), broken up by broad noise. */
  high(frac: number, label?: string, soft?: number): string;
  /** Where the analysis has much of something (a channel of CHANNELS), times an amount slider. */
  much(ch: string, label: string, from?: number, to?: number, amount?: number): string;
  /** A channel as it is, made a mask between two values. */
  where(ch: string, from: number, to: number): string;
  /** Patches of noise about `scale` metres across, covering about `cover` of the ground. */
  patches(scale: number, cover: number, label?: string): string;
  and(...m: string[]): string; or(a: string, b: string): string; not(a: string): string;
}
interface BiomeLayer { key: string; label: string; colour: string; /** A second colour it is mottled with, and the size of the mottling in metres. */ alt?: [string, number]; mask: (m: Mk) => string }
interface Biome {
  id: string; name: string; tip: string; group: string;
  base: { label: string; colour: string; alt?: [string, number] };
  /** Bottom to top: a later layer covers an earlier one. */
  layers: BiomeLayer[];
  /** The layers that are the first two weights, and what the rest is called. */
  weights: [string, string, string];
  /** The layer that is the extra mask. */
  extra?: string;
  /** The layers that are index slots 1 to 4, bottom to top (the base is slot 0). */
  slots: string[];
  /** How strongly ridges are lightened and hollows darkened, and how much the whole is mottled. */
  relief?: number; mottle?: number;
}

function biome(b: Biome): SurfaceType {
  const graph = build(n => {
    const mul = (x: string, y: string) => n('multiply', {}, x, y), add = (x: string, y: string) => n('add', {}, x, y), inv = (x: string) => n('invert', {}, x);
    const sc = (x: string, m: number, a: number) => n('scale', { mul: m, add: a }, x);
    // the colours first, in the order of the index slots, so the index view shows each slot in its own colour
    const order = [...b.slots.map(k => b.layers.find(l => l.key === k)!), ...b.layers.filter(l => !b.slots.includes(l.key))];
    const cols = new Map<string, string>([['base', n('colour', { key: 'base', label: b.base.label, value: b.base.colour })]]);
    for (const l of order) cols.set(l.key, n('colour', { key: l.key, label: l.label, value: l.colour }));
    const datas = new Map<string, string>(), noises = new Map<string, string>();
    const data = (ch: string) => datas.get(ch) ?? (datas.set(ch, n('data', { ch })), datas.get(ch)!);
    const noise = (scale: number, seed: number) => { const k = `${scale}/${seed}`; return noises.get(k) ?? (noises.set(k, n('noise', { scale, seed })), noises.get(k)!); };
    const broad = () => noise(480, 1), fine = () => noise(60, 2);
    const around = (v: string, limit: string, soft: number) => n('range', {}, v, sc(limit, 1, -soft), sc(limit, 1, soft));
    let section = '', used = new Set<string>();
    const slider = (id: string, label: string, min: number, max: number, value: number, tip: string, step = (max - min) / 200) => {
      let key = `${section}_${id}`, k = 2;
      while (used.has(key)) key = `${section}_${id}${k++}`;
      used.add(key);
      return n('slider', { key, label, min, max, step, value, section: b.layers.find(l => l.key === section)?.label ?? 'Tone', tip });
    };
    const mk: Mk = {
      steep: (deg, label = 'Steeper than') => around(add(data('slope'), sc(fine(), 20, -10)), slider('slope', label, 1, 80, deg, 'A slope, in degrees', 0.5), 5),
      high: (frac, label = 'Above', soft = 0.05) => around(add(data('height'), sc(broad(), 0.14, -0.07)), slider('height', label, 0, 1, frac, 'A height, as a share of the height range: 0 the lowest ground, 1 the highest'), soft),
      much: (ch, label, from = 0.2, to = 0.6, amount = 1) => n('range', { from, to }, mul(data(ch), slider(ch, label, 0, 3, amount, `How readily it shows: it follows ${CHANNELS.find(c => c.id === ch)?.label.toLowerCase() ?? ch}`))),
      where: (ch, from, to) => n('range', { from, to }, data(ch)),
      patches: (scale, cover, label = 'Cover') => n('range', { from: 0.46, to: 0.58 }, add(noise(scale, 3 + noises.size), sc(slider('cover', label, 0, 1, cover, 'How much of the ground its patches take'), 0.7, -0.35))),
      and: (...m) => m.reduce(mul), or: (x, y) => n('max', {}, x, y), not: inv,
    };
    // the masks, then the colour from the bottom up
    const mottled = (key: string, alt?: [string, number]) => (alt ? n('mix', {}, cols.get(key)!, n('colour', { key: `${key}2`, label: `${key === 'base' ? b.base.label : b.layers.find(l => l.key === key)!.label}, varied`, value: alt[0] }), noise(alt[1], 7)) : cols.get(key)!);
    let c = mottled('base', b.base.alt);
    const masks = new Map<string, string>();
    for (const l of b.layers) { section = l.key; const m = l.mask(mk); masks.set(l.key, m); c = n('mix', {}, c, mottled(l.key, l.alt), m); }
    section = 'tone';
    c = mul(c, sc(mul(data('ridge'), slider('relief', 'Relief', 0, 1, b.relief ?? 0.4, 'Ridges lighter, hollows darker')), 0.4, 1));
    c = mul(c, n('mix', {}, n('value', { value: 1 }), sc(broad(), 1, 0.5), slider('mottle', 'Mottling', 0, 1, b.mottle ?? 0.25, 'Broad lighter and darker patches')));
    // what shows of a layer: its mask, less every layer above it
    const shown = (key: string) => { const i = b.layers.findIndex(l => l.key === key); return b.layers.slice(i + 1).reduce((m, l) => mul(m, inv(masks.get(l.key)!)), masks.get(key)!); };
    return n('output', {}, null, c, shown(b.weights[0]), shown(b.weights[1]), b.extra ? shown(b.extra) : null, n('slots', {}, ...[0, 1, 2, 3].map(i => (b.slots[i] ? masks.get(b.slots[i])! : null))));
  });
  const name = (k: string) => b.layers.find(l => l.key === k)!.label;
  return {
    id: b.id, name: b.name, tip: b.tip, group: b.group, graph,
    weights: [name(b.weights[0]), name(b.weights[1]), b.weights[2]], masks: b.extra ? [[2, name(b.extra), `${name(b.extra)}, where nothing covers it`]] : [],
    slots: [b.base.label, ...[0, 1, 2, 3].map(i => (b.slots[i] ? name(b.slots[i]) : `Slot ${i + 1}`))],
  };
}

const ROCK = (colour: string, deg: number, alt?: [string, number]): BiomeLayer => ({ key: 'rock', label: 'Rock', colour, alt, mask: m => m.steep(deg) });
const SNOW = (frac: number, hold = 52, colour = '#eef2f6'): BiomeLayer => ({ key: 'snow', label: 'Snow', colour, mask: m => m.and(m.high(frac, 'Snow line'), m.not(m.steep(hold, 'Holds up to'))) });

const BIOMES: SurfaceType[] = [
  // ---- Earth
  biome({
    id: 'mountain', name: 'Mountain forest', group: 'Earth', tip: 'Temperate mountains: meadows, conifer forest up to a tree line, rock, scree and snow',
    base: { label: 'Meadow', colour: '#6f7d45', alt: ['#86884c', 140] },
    layers: [
      { key: 'forest', label: 'Forest', colour: '#2f4a2c', alt: ['#3d5a30', 90], mask: m => m.and(m.not(m.high(0.5, 'Tree line')), m.not(m.steep(38, 'Grows up to')), m.patches(260, 0.75)) },
      { key: 'scree', label: 'Scree', colour: '#8d857b', mask: m => m.much('erosion', 'Amount', 0.22, 0.6) },
      ROCK('#6e6a66', 40, ['#5d5a58', 200]), SNOW(0.72),
    ],
    weights: ['forest', 'snow', 'Open ground'], extra: 'rock', slots: ['forest', 'scree', 'rock', 'snow'],
  }),
  biome({
    id: 'rainforest', name: 'Rainforest', group: 'Earth', tip: 'Tropical rainforest: closed canopy, red earth where slopes slipped, muddy rivers',
    base: { label: 'Canopy', colour: '#1f4d24', alt: ['#2f6a2c', 110] },
    layers: [
      { key: 'cloud', label: 'Cloud forest', colour: '#3c5f3a', alt: ['#55704a', 70], mask: m => m.high(0.7, 'Above', 0.08) },
      { key: 'earth', label: 'Red earth', colour: '#8a4a2c', mask: m => m.and(m.much('erosion', 'Landslips', 0.35, 0.75), m.steep(24, 'On slopes over')) },
      { key: 'river', label: 'River', colour: '#7a6642', mask: m => m.much('bed', 'Width', 0.25, 0.5) },
      ROCK('#4e4a44', 62),
    ],
    weights: ['earth', 'river', 'Forest'], extra: 'rock', slots: ['cloud', 'earth', 'river', 'rock'], relief: 0.55, mottle: 0.35,
  }),
  biome({
    id: 'monsoon', name: 'Monsoon forest', group: 'Earth', tip: 'Indian hill forest: deciduous trees, grass on the flats, laterite, sandy river beds',
    base: { label: 'Forest', colour: '#4a6a2e', alt: ['#73793a', 150] },
    layers: [
      { key: 'grass', label: 'Grassland', colour: '#93a04e', alt: ['#b0a45a', 220], mask: m => m.and(m.not(m.steep(7, 'Flatter than')), m.where('landform', 0.1, -0.15), m.patches(380, 0.7)) },
      { key: 'laterite', label: 'Laterite', colour: '#a04e2a', mask: m => m.or(m.much('erosion', 'Bare slopes', 0.3, 0.7), m.and(m.steep(30, 'And over'), m.patches(120, 0.35))) },
      { key: 'river', label: 'River sand', colour: '#c8b68a', mask: m => m.much('bed', 'Width', 0.25, 0.5) },
      ROCK('#5a524a', 50),
    ],
    weights: ['grass', 'laterite', 'Forest'], extra: 'river', slots: ['grass', 'laterite', 'river', 'rock'],
  }),
  biome({
    id: 'savanna', name: 'Savanna', group: 'Earth', tip: 'African savanna: dry grass, scattered trees, green along the rivers, red earth, kopjes',
    base: { label: 'Dry grass', colour: '#b59a52', alt: ['#9c8a48', 260] },
    layers: [
      { key: 'trees', label: 'Trees', colour: '#5f6b36', mask: m => m.and(m.patches(45, 0.3), m.not(m.steep(18, 'Grow up to'))) },
      { key: 'earth', label: 'Red earth', colour: '#a05a34', mask: m => m.much('erosion', 'Amount', 0.3, 0.7) },
      { key: 'river', label: 'Riverine green', colour: '#4f6a30', mask: m => m.much('corridor', 'Width', 0.3, 0.6) },
      ROCK('#7a6a5c', 42),
    ],
    weights: ['trees', 'earth', 'Grass'], extra: 'river', slots: ['trees', 'earth', 'river', 'rock'], mottle: 0.35,
  }),
  biome({
    id: 'outback', name: 'Outback', group: 'Earth', tip: 'Australian interior: red earth, spinifex, pale dry creek beds, salt pans, dark red rock',
    base: { label: 'Red earth', colour: '#a8482a', alt: ['#bd6234', 300] },
    layers: [
      { key: 'spinifex', label: 'Spinifex', colour: '#a89a5a', mask: m => m.and(m.patches(35, 0.45), m.not(m.steep(20, 'Grows up to'))) },
      { key: 'creek', label: 'Dry creek', colour: '#cfa878', mask: m => m.much('bed', 'Width', 0.25, 0.5) },
      { key: 'salt', label: 'Salt pan', colour: '#e6dccb', mask: m => m.much('pond', 'Size', 0.2, 0.5) },
      ROCK('#6a3a2a', 38, ['#55302a', 160]),
    ],
    weights: ['spinifex', 'creek', 'Earth and rock'], extra: 'salt', slots: ['spinifex', 'creek', 'salt', 'rock'], mottle: 0.3,
  }),
  biome({
    id: 'aridmountain', name: 'Arid mountains', group: 'Earth', tip: 'Middle Eastern desert ranges: bare varnished rock, gravel plains, pale wadis, blown sand, sparse scrub',
    base: { label: 'Gravel plain', colour: '#a89274', alt: ['#97826a', 240] },
    layers: [
      { key: 'sand', label: 'Blown sand', colour: '#d2b07c', mask: m => m.much('windsand', 'Amount', 0.25, 0.65) },
      { key: 'wadi', label: 'Wadi', colour: '#c6b698', mask: m => m.much('bed', 'Width', 0.2, 0.5) },
      { key: 'scrub', label: 'Scrub', colour: '#7a7a4a', mask: m => m.and(m.much('wet', 'Near water', 0.45, 0.8), m.patches(30, 0.3)) },
      ROCK('#7a6652', 33, ['#5a4a3e', 180]),
    ],
    weights: ['sand', 'wadi', 'Gravel and rock'], extra: 'rock', slots: ['sand', 'wadi', 'scrub', 'rock'], relief: 0.55,
  }),
  biome({
    id: 'steppe', name: 'Steppe', group: 'Earth', tip: 'Dry grassland: pale grass, bare soil on worn slopes, green along the water',
    base: { label: 'Grass', colour: '#9a9a58', alt: ['#b3a462', 320] },
    layers: [
      { key: 'soil', label: 'Bare soil', colour: '#9a7a54', mask: m => m.much('erosion', 'Amount', 0.3, 0.7) },
      { key: 'green', label: 'Green valleys', colour: '#5f7a3a', mask: m => m.much('corridor', 'Width', 0.3, 0.65) },
      ROCK('#7d766c', 44),
    ],
    weights: ['soil', 'green', 'Grass'], extra: 'rock', slots: ['soil', 'green', 'rock'], mottle: 0.4,
  }),
  biome({
    id: 'taiga', name: 'Taiga', group: 'Earth', tip: 'Boreal forest: dark conifers, pale muskeg on the wet flats, rock, snow on the heights',
    base: { label: 'Conifers', colour: '#2c4630', alt: ['#3c5636', 120] },
    layers: [
      { key: 'muskeg', label: 'Muskeg', colour: '#77733f', alt: ['#5c5a38', 60], mask: m => m.and(m.much('wet', 'Extent', 0.45, 0.8), m.not(m.steep(8, 'Flatter than'))) },
      ROCK('#66625e', 42), SNOW(0.7),
    ],
    weights: ['muskeg', 'snow', 'Forest and rock'], extra: 'rock', slots: ['muskeg', 'rock', 'snow'],
  }),
  biome({
    id: 'fjord', name: 'Fjords', group: 'Earth', tip: 'Norwegian coast: dark glacial rock walls, birch and heath below, bare fells and snow above',
    base: { label: 'Heath', colour: '#5f6a3c', alt: ['#75703f', 130] },
    layers: [
      { key: 'birch', label: 'Birch forest', colour: '#3f5a30', alt: ['#4f6a34', 80], mask: m => m.and(m.not(m.high(0.35, 'Tree line')), m.not(m.steep(36, 'Grows up to')), m.patches(200, 0.7)) },
      { key: 'fell', label: 'Bare fell', colour: '#77756c', mask: m => m.high(0.55, 'Above', 0.08) },
      ROCK('#4c4d52', 38, ['#3e4046', 220]), SNOW(0.74, 46),
    ],
    weights: ['birch', 'snow', 'Heath and rock'], extra: 'rock', slots: ['birch', 'fell', 'rock', 'snow'], relief: 0.5,
  }),
  biome({
    id: 'atlantic', name: 'Atlantic moor', group: 'Earth', tip: 'Atlantic islands and coasts: green grass, heather on the uplands, dark peat bog, grey cliffs',
    base: { label: 'Grass', colour: '#6a8a44', alt: ['#80904c', 160] },
    layers: [
      { key: 'heather', label: 'Heather', colour: '#6a5060', alt: ['#7a6248', 70], mask: m => m.and(m.where('landform', -0.05, 0.2), m.patches(150, 0.6)) },
      { key: 'bog', label: 'Peat bog', colour: '#3e3428', mask: m => m.and(m.or(m.much('pond', 'Pools', 0.15, 0.45), m.much('wet', 'Wet ground', 0.6, 0.9)), m.not(m.steep(9, 'Flatter than'))) },
      ROCK('#6e6e70', 46, ['#5a5a5e', 150]),
    ],
    weights: ['heather', 'bog', 'Grass and rock'], extra: 'rock', slots: ['heather', 'bog', 'rock'],
  }),
  biome({
    id: 'tundra', name: 'Arctic tundra', group: 'Earth', tip: 'Arctic lowland: brown-green tundra, wet sedge, frost-shattered rock, snow lying in the hollows',
    base: { label: 'Tundra', colour: '#7a7450', alt: ['#686a48', 110] },
    layers: [
      { key: 'sedge', label: 'Wet sedge', colour: '#4f5a3a', mask: m => m.and(m.much('wet', 'Extent', 0.45, 0.8), m.not(m.steep(10, 'Flatter than'))) },
      { key: 'pool', label: 'Meltwater', colour: '#2e3a40', mask: m => m.much('pond', 'Size', 0.2, 0.5) },
      ROCK('#7a7672', 38),
      { key: 'snow', label: 'Snow', colour: '#eef2f6', mask: m => m.or(m.high(0.78, 'Snow line'), m.and(m.where('ridge', -0.02, -0.25), m.patches(90, 0.3, 'In hollows'))) },
    ],
    weights: ['sedge', 'snow', 'Tundra and rock'], extra: 'rock', slots: ['sedge', 'pool', 'rock', 'snow'],
  }),
  biome({
    id: 'icesheet', name: 'Polar ice', group: 'Earth', tip: 'Ice sheet and glaciers: wind-packed snow, blue ice where the wind scours, dark nunataks',
    base: { label: 'Snow', colour: '#f2f5f8', alt: ['#e1e9f1', 90] },
    layers: [
      { key: 'drift', label: 'Drift', colour: '#fbfcfd', mask: m => m.much('windsand', 'Amount', 0.25, 0.65) },
      { key: 'blue', label: 'Blue ice', colour: '#a8c8dc', alt: ['#8fb6d0', 60], mask: m => m.or(m.much('scour', 'Scoured', 0.3, 0.7), m.and(m.steep(22, 'Or steeper than'), m.patches(140, 0.5))) },
      ROCK('#4a4644', 52),
    ],
    weights: ['drift', 'blue', 'Snow and rock'], extra: 'rock', slots: ['drift', 'blue', 'rock'], relief: 0.25, mottle: 0.12,
  }),
  biome({
    id: 'volcanic', name: 'Volcanic', group: 'Earth', tip: 'Young volcanic ground: black basalt, moss on the old flows, red cinder, black sand, ice on the summits',
    base: { label: 'Basalt', colour: '#2e2c2e', alt: ['#3f3a37', 130] },
    layers: [
      { key: 'moss', label: 'Moss', colour: '#6f8a3a', alt: ['#8a9a48', 40], mask: m => m.and(m.not(m.steep(16, 'Grows up to')), m.not(m.high(0.55, 'And below')), m.patches(180, 0.5)) },
      { key: 'sand', label: 'Black sand', colour: '#1c1b1d', mask: m => m.or(m.much('bed', 'Outwash', 0.2, 0.5), m.much('windsand', 'Blown', 0.4, 0.8)) },
      { key: 'cinder', label: 'Cinder', colour: '#5a2e26', mask: m => m.and(m.high(0.55, 'Above', 0.1), m.patches(220, 0.3)) },
      { key: 'snow', label: 'Ice', colour: '#e9eef2', mask: m => m.and(m.high(0.8, 'Ice line'), m.not(m.steep(50, 'Holds up to'))) },
    ],
    weights: ['moss', 'snow', 'Lava and cinder'], extra: 'cinder', slots: ['moss', 'sand', 'cinder', 'snow'], relief: 0.5,
  }),
  // ---- other worlds: no water ever ran here, so these read the shape of the ground and the wind only
  biome({
    id: 'moon', name: 'Moon', group: 'Moon', tip: 'Lunar regolith: pale highlands, dark maria in the lowlands, bright fresh rock on crater walls and rims',
    base: { label: 'Highland', colour: '#8c8a86', alt: ['#7b7975', 700] },
    layers: [
      { key: 'mare', label: 'Mare', colour: '#4e4c4a', alt: ['#5a5856', 500], mask: m => m.not(m.high(0.32, 'Fills up to', 0.04)) },
      { key: 'fresh', label: 'Fresh rock', colour: '#b9b7b1', mask: m => m.steep(34, 'Walls over') },
      { key: 'rim', label: 'Bright rims', colour: '#c9c7c2', mask: m => m.much('ridge', 'Amount', 0.5, 0.95, 1.5) },
    ],
    weights: ['mare', 'fresh', 'Highland'], extra: 'rim', slots: ['mare', 'fresh', 'rim'], relief: 0.2, mottle: 0.2,
  }),
  biome({
    id: 'mars', name: 'Mars', group: 'Mars', tip: 'Martian ground: rust dust, bright dust drifts, dark basalt sand where the wind strips it, outcrops, polar frost',
    base: { label: 'Dust', colour: '#b5673c', alt: ['#a35732', 420] },
    layers: [
      { key: 'drift', label: 'Bright dust', colour: '#d49a6a', mask: m => m.much('windsand', 'Amount', 0.25, 0.65) },
      { key: 'basalt', label: 'Dark sand', colour: '#5a3a30', alt: ['#4a3230', 200], mask: m => m.or(m.much('scour', 'Stripped', 0.3, 0.7), m.and(m.not(m.high(0.25, 'And lows under')), m.patches(520, 0.45))) },
      ROCK('#7a4a36', 36, ['#643c30', 150]),
      { key: 'frost', label: 'Frost', colour: '#ece4dc', mask: m => m.and(m.high(0.92, 'Frost line'), m.not(m.steep(40, 'Holds up to'))) },
    ],
    weights: ['drift', 'basalt', 'Dust and rock'], extra: 'rock', slots: ['drift', 'basalt', 'rock', 'frost'], relief: 0.45, mottle: 0.3,
  }),
  biome({
    id: 'triton', name: 'Triton', group: 'Neptune', tip: 'Neptune has no ground: this is its moon Triton. Pink nitrogen ice, dimpled cantaloupe terrain, dark streaks laid down by the wind, blue-white frost',
    base: { label: 'Nitrogen ice', colour: '#d8c4c0', alt: ['#c9b8bd', 380] },
    layers: [
      { key: 'cantaloupe', label: 'Cantaloupe terrain', colour: '#a89aa0', alt: ['#b8a6a2', 90], mask: m => m.much('rugged', 'Extent', 0.2, 0.55, 2) },
      { key: 'streak', label: 'Dark streaks', colour: '#5a5058', mask: m => m.much('windsand', 'Amount', 0.3, 0.7) },
      { key: 'frost', label: 'Fresh frost', colour: '#dfe8f2', mask: m => m.high(0.8, 'Above', 0.08) },
    ],
    weights: ['cantaloupe', 'streak', 'Ice'], extra: 'frost', slots: ['cantaloupe', 'streak', 'frost'], relief: 0.3, mottle: 0.2,
  }),
];

export const SURFACE_TYPES: SurfaceType[] = [
  {
    id: 'desert', name: 'Desert', tip: 'Rock and sand: varnished walls, two-tone sand, scree, wadis', graph: model('desert'), group: 'Earth',
    weights: ['Sand', 'Debris', 'Rock'], masks: [[0, 'Dune sand', 'Sand outside the wadis'], [2, 'Wadi floors', 'Sand on the wadi floors']], slots: DESERT_NAMES, paint: 'desert',
  },
  {
    id: 'sediment', name: 'Sediment', tip: 'The original sediment & albedo painter', graph: model('sediment'), group: 'Earth',
    weights: ['Silt', 'Debris', 'Bedrock'], masks: [[2, 'Flow', 'Runoff channels'], [1, 'Debris (whole)', 'Debris, also where silt covers it']], slots: LAYER_NAMES,
  },
  {
    id: 'alpine', name: 'Alpine', tip: 'Mountains: rock, scree, grass and meadows, snow above a line. Made of small nodes', graph: ALPINE, group: 'Earth',
    weights: ['Grass', 'Snow', 'Rock'], masks: [[2, 'Scree', 'Loose rock below the cliffs']], slots: ['Rock', 'Grass', 'Meadow', 'Scree', 'Snow'],
  },
  ...BIOMES,
];

/** The surface type some settings use. `more`: types that are not built in (a project's own). */
export function typeOf(S: Pick<SurfaceSettings, 'type' | 'model'> | null | undefined, more: SurfaceType[] = []): SurfaceType {
  const id = S?.type ?? S?.model ?? 'sediment';
  return more.find(t => t.id === id) ?? SURFACE_TYPES.find(t => t.id === id) ?? SURFACE_TYPES.find(t => t.id === (S?.model ?? 'sediment')) ?? SURFACE_TYPES[1];
}

// ---------------------------------------------------------------- types of one's own
export const isBuiltIn = (id: string) => SURFACE_TYPES.some(t => t.id === id);
let seq = 0;
export const newTypeId = () => `u${Date.now().toString(36)}${(seq++).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
/** A name no type in `taken` has: "Alpine", "Alpine 2", … */
export function freeName(name: string, taken: SurfaceType[]): string {
  const base = name.replace(/ \d+$/, '') || 'Surface type', names = new Set([...SURFACE_TYPES, ...taken].map(t => t.name));
  if (!names.has(name) && name) return name;
  let k = 2;
  while (names.has(`${base} ${k}`)) k++;
  return `${base} ${k}`;
}

/** A copy of a type to change: an id of its own, and a name none of `taken` has. */
export function copyType(type: SurfaceType, taken: SurfaceType[], name = type.name): SurfaceType {
  return { ...structuredClone(type), id: newTypeId(), name: freeName(name, taken) };
}

/** What a new type starts as: two colours mixed by slope, with a slider for where one gives way to the other. */
export function starterType(taken: SurfaceType[]): SurfaceType {
  const graph = build(n => {
    const ground = n('colour', { key: 'ground', label: 'Ground', value: '#7d7256' }), rock = n('colour', { key: 'rock', label: 'Rock', value: '#6f6a66' });
    const limit = n('slider', { key: 'rockSlope', label: 'Rock from', min: 5, max: 70, step: 0.5, value: 32, section: 'Ground', tip: 'The slope (degrees) above which the ground is rock' });
    const isRock = n('range', {}, n('data', { ch: 'slope' }), n('scale', { mul: 1, add: -6 }, limit), n('scale', { mul: 1, add: 6 }, limit));
    return n('output', {}, null, n('mix', {}, ground, rock, isRock), n('invert', {}, isRock), null, null, n('slots', {}, n('invert', {}, isRock)));
  });
  return { id: newTypeId(), name: freeName('Surface type', taken), tip: '', graph, weights: ['Ground', 'Weight 2', 'Rock'], masks: [], slots: ['Rock', 'Ground', 'Slot 2', 'Slot 3', 'Slot 4'] };
}

/**
 * A surface type from a file or a project, checked: null if it is not one. Nodes this version
 * does not know are kept (they feed nothing); everything a name or a number should be, is.
 */
export function sanitiseType(raw: any): SurfaceType | null {
  const str = (v: any, d: string, max = 80) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : d);
  const g = raw?.graph;
  if (!raw || typeof raw !== 'object' || !g || !Array.isArray(g.nodes) || g.nodes.length > 2000) return null;
  const nodes: SNode[] = [], ids = new Set<string>();
  for (const n of g.nodes) {
    if (!n || typeof n.id !== 'string' || typeof n.op !== 'string' || ids.has(n.id) || n.id.length > 64 || n.op.length > 64) return null;
    ids.add(n.id);
    const params: Record<string, any> = {};
    if (n.params && typeof n.params === 'object' && !Array.isArray(n.params)) for (const [k, v] of Object.entries(n.params).slice(0, 64)) {
      if (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.length <= 400) params[k.slice(0, 64)] = v;
    }
    const want = SOPS[n.op]?.inputs.length ?? (Array.isArray(n.in) ? Math.min(n.in.length, 16) : 0);
    nodes.push({ id: n.id, op: n.op, params, in: Array.from({ length: want }, (_x, i) => (typeof n.in?.[i] === 'string' ? n.in[i] : null)), x: Number.isFinite(n.x) ? Math.round(n.x) : 0, y: Number.isFinite(n.y) ? Math.round(n.y) : 0 });
  }
  for (const n of nodes) n.in = n.in.map(i => (i && ids.has(i) && i !== n.id ? i : null));
  const list = (v: any, len: number, d: (i: number) => string) => Array.from({ length: len }, (_x, i) => str(Array.isArray(v) ? v[i] : null, d(i), 40));
  const masks: SurfaceType['masks'] = [];
  if (Array.isArray(raw.masks)) for (const m of raw.masks.slice(0, 3)) if (Array.isArray(m) && [0, 1, 2].includes(m[0])) masks.push([m[0], str(m[1], `Mask ${m[0] + 1}`, 40), str(m[2], '', 200)]);
  return {
    id: str(raw.id, newTypeId(), 64), name: str(raw.name, 'Surface type'), tip: typeof raw.tip === 'string' ? raw.tip.slice(0, 300) : '',
    graph: { nodes, out: typeof g.out === 'string' && ids.has(g.out) ? g.out : nodes.find(n => n.op === 'output')?.id ?? null },
    weights: list(raw.weights, 3, i => `Weight ${i + 1}`) as [string, string, string], masks, slots: list(raw.slots, 5, i => `Slot ${i}`),
    ...(raw.paint === 'desert' ? { paint: 'desert' as const } : {}),
  };
}

/** A type as the text of a file to share, and back. */
export const typeFile = (t: SurfaceType) => JSON.stringify({ app: 'heightmap-painter', kind: 'surface-type', version: 1, type: t }, null, 2);
export function readTypeFile(text: string): SurfaceType | null {
  const j = JSON.parse(text);
  return j?.kind === 'surface-type' ? sanitiseType(j.type) : null;
}

/** Switches a look to a surface type; the colour model is kept in step for the two types that are one. */
export function setType(look: Partial<SurfaceSettings>, id: string) {
  look.type = id;
  if (id === 'desert' || id === 'sediment') look.model = id;
  look.params ??= {};
}

// ---------------------------------------------------------------- the nodes that count
/** The nodes the output depends on, inputs before the nodes they feed. Loops and unknown nodes are left out. */
export function liveOrder(g: SGraph): SNode[] {
  const byId = new Map(g.nodes.map(n => [n.id, n])), done = new Set<string>(), open = new Set<string>(), out: SNode[] = [];
  const visit = (id: string | null) => {
    const n = id ? byId.get(id) : undefined;
    if (!n || !SOPS[n.op] || done.has(n.id) || open.has(n.id)) return;
    open.add(n.id);
    for (const i of n.in) visit(i);
    open.delete(n.id);
    done.add(n.id);
    out.push(n);
  };
  visit(g.out);
  return out;
}

// ---------------------------------------------------------------- settings: what the artist gets
export interface SliderCtl { store: 'look' | 'params'; key: string; label: string; min: number; max: number; step: number; fmt: (v: number) => string; tip: string; def: number }
export interface ColourCtl { store: 'colors' | 'tints' | 'params'; key: string; label: string; def: string }
export interface Controls { colours: ColourCtl[]; sections: { title: string; note?: string; sliders: SliderCtl[] }[] }

const places = (step: number) => Math.max(0, Math.min(4, Math.ceil(-Math.log10(Math.max(1e-6, step)) - 1e-9)));

/** The settings a surface type has, read off its graph: its colours and its sliders by section, in the order of the graph. */
export function controlsOf(type: SurfaceType): Controls {
  const colours: ColourCtl[] = [], sections: Controls['sections'] = [], seen = new Set<string>();
  const section = (title: string, note?: string) => {
    let s = sections.find(x => x.title === title);
    if (!s) sections.push(s = { title, note, sliders: [] });
    return s;
  };
  // in the order the nodes were made (how the author laid them out), not the order they are worked out in
  const live = new Set(liveOrder(type.graph).map(n => n.id));
  for (const n of type.graph.nodes) {
    if (!live.has(n.id)) continue;
    const p = n.params;
    if (n.op === 'sediment' || n.op === 'desert') {
      if (seen.has('model')) continue;
      seen.add('model');
      const names = n.op === 'desert' ? DESERT_NAMES : LAYER_NAMES;
      names.forEach((label, i) => colours.push({ store: 'colors', key: String(i), label: `${i} ${label}`, def: DEFAULT_COLORS[i] }));
      TINT_NAMES[n.op].forEach((label, i) => colours.push({ store: 'tints', key: String(i), label, def: '#808080' }));
      for (const sec of SURFACE_SECTIONS) {
        const live2 = sec.sliders.filter(s => s.kind === 'live' && sec.title !== 'Wind');
        if (!live2.length) continue;
        section(sec.title, sec.note).sliders.push(...live2.map((s: SliderDef) => ({
          store: 'look' as const, key: s.key as string, label: s.label, min: s.min, max: s.max, step: s.step, fmt: s.fmt ?? String, tip: s.tip ?? s.label, def: 0,
        })));
      }
    } else if (n.op === 'slider') {
      const key = String(p.key);
      if (seen.has('s:' + key)) continue;
      seen.add('s:' + key);
      const step = Number(p.step) > 0 ? Number(p.step) : 0.01, d = places(step);
      section(String(p.section || 'Settings')).sliders.push({
        store: 'params', key, label: String(p.label || key), min: Number(p.min) || 0, max: Number.isFinite(Number(p.max)) ? Number(p.max) : 1, step,
        fmt: v => v.toFixed(d), tip: String(p.tip || p.label || key), def: Number(p.value) || 0,
      });
    } else if (n.op === 'colour') {
      const key = String(p.key);
      if (seen.has('c:' + key)) continue;
      seen.add('c:' + key);
      colours.push({ store: 'params', key, label: String(p.label || key), def: /^#[0-9a-f]{6}$/i.test(p.value) ? p.value : '#808080' });
    }
  }
  return { colours, sections };
}

/** The value a look has for a setting of its type. */
export function sliderValue(look: Partial<SurfaceSettings>, c: SliderCtl): number {
  const v = c.store === 'params' ? look.params?.[c.key] : (look as any)[c.key];
  return typeof v === 'number' && Number.isFinite(v) ? v : c.def;
}
export function colourValue(look: Partial<SurfaceSettings>, c: ColourCtl): string {
  const v = c.store === 'params' ? look.params?.[c.key] : look[c.store]?.[Number(c.key)];
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : c.def;
}
export function setSlider(look: Partial<SurfaceSettings>, c: SliderCtl, v: number) {
  if (c.store === 'params') (look.params ??= {})[c.key] = v; else (look as any)[c.key] = v;
}
export function setColour(look: Partial<SurfaceSettings>, c: ColourCtl, v: string) {
  if (c.store === 'params') (look.params ??= {})[c.key] = v; else (look[c.store] ??= [])[Number(c.key)] = v;
}

/** The colours shown for the five index slots: the type's first five colours. */
export function slotColours(type: SurfaceType, look: Partial<SurfaceSettings>): string[] {
  const cs = controlsOf(type).colours.map(c => colourValue(look, c));
  return [0, 1, 2, 3, 4].map(i => cs[i] ?? cs[cs.length - 1] ?? '#808080');
}

// ---------------------------------------------------------------- GLSL
export interface Compiled {
  /** Names the shader variant: types that compile to the same code share one program. */
  key: string;
  /** Uniform declarations and `Surf typeS(vec2 uv, bool col)`. */
  glsl: string;
  /** Which ready-made models the code calls. */
  models: ('sediment' | 'desert')[];
  /** The settings it reads, to be set from the look. */
  uniforms: (Uniform & { def: number | string })[];
  /** What is wrong with the graph, in words. Empty: all is well. */
  problems: string[];
}

const cache = new Map<string, Compiled>();

/** A surface type's graph as shader code. A graph that cannot be compiled gives a flat grey surface and says why. */
export function compileType(type: SurfaceType): Compiled {
  const sig = JSON.stringify(type.graph.nodes.map(n => [n.id, n.op, n.params, n.in])) + '|' + type.graph.out;
  const had = cache.get(sig);
  if (had) return had;
  const g = type.graph, order = liveOrder(g), byId = new Map(g.nodes.map(n => [n.id, n])), problems: string[] = [];
  const outNode = g.out ? byId.get(g.out) : undefined;
  if (!outNode || outNode.op !== 'output') problems.push('The graph has no Surface output');
  const c: Emit = { tex: new Set(), model: new Set(), uniforms: [], uses: new Set(), node: outNode!, connected: [] };
  const types = new Map<string, VT>(), names = new Map<string, string>(), lines: string[] = [];
  const GL: Record<VT, string> = { f: 'float', c: 'vec3', s: 'Surf' };
  // what a connection gives, as the type the input wants
  const as = (id: string, want: VT): string | null => {
    const t = types.get(id), v = names.get(id);
    if (!t || !v) return null;
    if (t === want) return v;
    if (want === 'c') return t === 'f' ? `vec3(${v})` : `${v}.lin`;
    if (want === 'f') return t === 'c' ? `dot(${v}, vec3(.2126, .7152, .0722))` : `dot(${v}.lin, vec3(.2126, .7152, .0722))`;
    return null; // a number or a colour is not a surface
  };
  let body = '';
  order.forEach((n, k) => {
    const op = SOPS[n.op], ins = op.inputs.map((_x, i) => (n.in[i] && types.has(n.in[i]!) ? n.in[i]! : null));
    // a node works in colours as soon as one of its either-way inputs is fed a colour (or a surface, read as its colour)
    const t: VT = op.out !== 'x' ? op.out : op.inputs.some((x, i) => x.type === 'x' && ins[i] && types.get(ins[i]!) !== 'f') ? 'c' : 'f';
    c.node = n;
    c.connected = ins.map((id, i) => !!id && as(id, op.inputs[i].type === 'x' ? t : (op.inputs[i].type as VT)) !== null);
    n.in.forEach((id, i) => { if (id && op.inputs[i] && !c.connected[i]) problems.push(`${op.label}: ${op.inputs[i].name} cannot use what is wired to it${op.inputs[i].type === 's' ? ' (it takes a whole surface, from a model node)' : ''}`); });
    if (n.op === 'output') {
      if (n !== outNode) return;
      const [s, col, w1, w2, m3, idx] = op.inputs.map((x, i) => (c.connected[i] ? as(ins[i]!, x.type as VT)! : null));
      body = `  Surf o = ${s ?? 'SURF0'};\n  o.uv = ${s ? 'o.uv' : 'uv'};\n`;
      if (col) body += `  o.lin = max(${col}, vec3(0.));\n`;
      if (w1 || w2 || m3) {
        body += `  float w1 = clamp(${w1 ?? '0.'}, 0., 1.), w2 = clamp(${w2 ?? '0.'}, 0., 1.);\n`
          + `  o.w = vec3(w1, w2 * (1. - w1), 1. - w1 - w2 * (1. - w1));\n  o.masks = vec4(w1, w2, clamp(${m3 ?? '0.'}, 0., 1.), o.w.b);\n`;
      }
      if (idx) body += `  o.idx = clamp(floor(${idx} + .5), 0., 4.);\n`;
      return;
    }
    const args = op.inputs.map((x, i) => {
      const want = x.type === 'x' ? t : (x.type as VT);
      const v = c.connected[i] ? as(ins[i]!, want)! : x.def;
      return want === 'c' && !c.connected[i] && v ? `vec3(${v})` : v;
    });
    const name = `n${k}`;
    types.set(n.id, t);
    names.set(n.id, name);
    lines.push(`  ${GL[t]} ${name} = ${op.emit(args, n.params, t, c)};`);
  });
  if (!body) body = '  Surf o = SURF0;\n  o.uv = uv;\n';
  if (outNode?.op === 'output' && !outNode.in.some(Boolean)) problems.push('Nothing is wired to the Surface output yet');
  const samples = ['A', 'B', 'C', 'D', 'E', 'F'].filter(x => c.tex.has(x)).map(x => `  vec4 ${x} = texture(u${x}, uv);`);
  if (c.tex.has('P')) samples.push('  vec4 P = paintAt(uv);');
  const src = lines.join('\n');
  const glsl = `${c.uniforms.map(u => `uniform ${u.kind === 'f' ? 'float' : 'vec3'} ${u.name};`).join('\n')}
Surf typeS(vec2 uv, bool col){
${/\bm\b/.test(src) ? '  vec2 m = uv * vec2(uAspect, 1.) * uWorld;   // metres\n' : ''}${samples.join('\n')}
${src}
${body}  return o;
}`;
  // the defaults of the settings, for looks that have no value for them
  const defs = new Map<string, number | string>();
  for (const n of order) if (n.op === 'slider') defs.set('f' + n.params.key, Number(n.params.value) || 0); else if (n.op === 'colour') defs.set('c' + n.params.key, String(n.params.value));
  const models = [...c.model].sort();
  const out: Compiled = {
    key: hash(glsl), glsl, models, problems,
    uniforms: c.uniforms.map(u => ({ ...u, def: defs.get(u.kind + u.key) ?? (u.kind === 'f' ? 0 : '#808080') })),
  };
  cache.set(sig, out);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return out;
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
