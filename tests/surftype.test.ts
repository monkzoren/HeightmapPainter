import { describe, it, expect } from 'vitest';
import { DEFAULT_SURFACE, LOOKS, lookOf, normaliseLook, type SurfaceSettings } from '../src/core/surface';
import { SOPS, SURFACE_TYPES, colourValue, compileType, controlsOf, copyType, isBuiltIn, liveOrder, readTypeFile, sanitiseType, setColour, setSlider, setType, sliderValue, slotColours, starterType, type SGraph, type SurfaceType, typeFile, typeOf } from '../src/core/surftype';
import { sources } from '../src/link/protocol';

const type = (graph: SGraph): SurfaceType => ({ id: 't', name: 'T', tip: '', graph, weights: ['A', 'B', 'C'], masks: [], slots: ['0', '1', '2', '3', '4'] });
const node = (id: string, op: string, params: Record<string, any> = {}, ...ins: (string | null)[]) => ({ id, op, params: { ...SOPS[op].defaults, ...params }, in: SOPS[op].inputs.map((_x, k) => ins[k] ?? null) });

describe('surface types', () => {
  it('names the type of a look, also one saved before there were types', () => {
    expect(typeOf({ model: 'desert' }).id).toBe('desert');
    expect(typeOf({ model: 'sediment' }).id).toBe('sediment');
    expect(typeOf({ model: 'sediment', type: 'alpine' }).id).toBe('alpine');
    expect(typeOf({ model: 'desert', type: 'gone' }).id).toBe('desert'); // a type that no longer exists: the model's
    expect(typeOf(null).id).toBe('sediment');
    // a surface over the base keeps its own type when the base has another
    const old = normaliseLook({ model: 'desert' } as Partial<SurfaceSettings>);
    expect(typeOf({ ...DEFAULT_SURFACE, type: 'alpine', ...old }).id).toBe('desert');
    const look: Partial<SurfaceSettings> = { model: 'sediment' };
    setType(look, 'desert');
    expect([look.type, look.model]).toEqual(['desert', 'desert']);
    setType(look, 'alpine');
    expect([look.type, look.model]).toEqual(['alpine', 'desert']);
    for (const l of LOOKS) expect(SURFACE_TYPES.some(t => t.id === l.patch.type)).toBe(true);
  });

  it('gives the two old models the settings they always had', () => {
    for (const id of ['sediment', 'desert'] as const) {
      const t = typeOf({ model: id }), c = compileType(t), ctl = controlsOf(t);
      expect(c.models).toEqual([id]);
      expect(c.problems).toEqual([]);
      expect(c.uniforms).toEqual([]);
      expect(c.glsl).toContain(`${id}S(uv, col)`);
      expect(ctl.colours.map(x => x.store)).toEqual(['colors', 'colors', 'colors', 'colors', 'colors', 'tints', 'tints']);
      expect(ctl.sections.map(s => s.title)).toEqual(['Masks', 'Richness']);
      expect(ctl.sections[0].sliders.map(s => s.key)).toContain('siltAmt');
      expect(sliderValue(DEFAULT_SURFACE, ctl.sections[0].sliders[0])).toBe(DEFAULT_SURFACE.siltAmt);
      expect(colourValue(DEFAULT_SURFACE, ctl.colours[5])).toBe(DEFAULT_SURFACE.tints[0]);
    }
    expect(sources(typeOf({ model: 'desert' })).map(s => [s.id, s.label])).toEqual(sources('desert').map(s => [s.id, s.label]));
    expect(sources(typeOf({ model: 'sediment' })).map(s => [s.id, s.label])).toEqual(sources('sediment').map(s => [s.id, s.label]));
  });

  it('reads the settings of a type off its graph', () => {
    const t = typeOf({ model: 'sediment', type: 'alpine' }), ctl = controlsOf(t), c = compileType(t);
    expect(c.models).toEqual([]);
    expect(c.problems).toEqual([]);
    expect(ctl.colours.map(x => x.label)).toEqual(['Rock', 'Grass', 'Meadow', 'Scree', 'Snow']);
    expect(ctl.sections.map(s => s.title)).toEqual(['Vegetation', 'Rock', 'Snow']);
    // every setting is a uniform the shader reads, with the graph's value as its default
    const keys = [...ctl.colours.map(x => 'c' + x.key), ...ctl.sections.flatMap(s => s.sliders).map(x => 'f' + x.key)].sort();
    expect(c.uniforms.map(u => u.kind + u.key).sort()).toEqual(keys);
    expect(c.uniforms.find(u => u.key === 'snowLine')!.def).toBe(0.62);
    for (const u of c.uniforms) expect(c.glsl).toContain(`uniform ${u.kind === 'f' ? 'float' : 'vec3'} ${u.name};`);
    // values live in the look's params; a look without one has the default
    const look: Partial<SurfaceSettings> = { type: 'alpine' }, snow = ctl.sections[2].sliders[0], rock = ctl.colours[0];
    expect(sliderValue(look, snow)).toBe(0.62);
    setSlider(look, snow, 0.4); setColour(look, rock, '#112233');
    expect(look.params).toEqual({ snowLine: 0.4, rock: '#112233' });
    expect([sliderValue(look, snow), colourValue(look, rock)]).toEqual([0.4, '#112233']);
    expect(slotColours(t, look)[0]).toBe('#112233');
    // a copy of a look does not share its params
    const copy = lookOf(look);
    copy.params!.snowLine = 0.9;
    expect(look.params!.snowLine).toBe(0.4);
    expect(sources(t).filter(s => s.group === 'Weights').map(s => s.label)).toEqual(['Grass', 'Snow', 'Rock']);
    expect(sources(t).filter(s => s.group === 'Colour layers').map(s => s.label)).toEqual(['Rock', 'Grass', 'Meadow', 'Scree', 'Snow']);
  });

  it('compiles a graph to shader code, a number becoming a colour where one is wanted', () => {
    const g: SGraph = {
      out: 'o', nodes: [
        node('sl', 'slider', { key: 'a b', value: 0.3 }), node('c1', 'colour', { key: 'one', value: '#ff0000' }), node('d', 'data', { ch: 'slope' }),
        node('r', 'range', { from: 10, to: 30 }, 'd'), node('m', 'mix', {}, 'c1', 'sl', 'r'), node('dead', 'noise'),
        node('o', 'output', {}, null, 'm', 'r'),
      ],
    };
    const c = compileType(type(g));
    expect(c.problems).toEqual([]);
    expect(liveOrder(g).map(n => n.id)).toEqual(['c1', 'sl', 'd', 'r', 'm', 'o']);
    expect(c.glsl).toContain('uniform float uS_a_b;');
    expect(c.glsl).toContain('vec4 A = texture(uA, uv);');
    expect(c.glsl).not.toContain('texture(uB');
    expect(c.glsl).not.toContain('fbm('); // the unused noise is not compiled
    expect(c.glsl).toMatch(/vec3 n\d = mix\(n\d, vec3\(n\d\), clamp\(n\d, 0\., 1\.\)\);/);
    expect(c.glsl).toContain('rangeM(n2, 10., 30.)');
    expect(c.glsl).toContain('o.lin = max(');
    expect(c.glsl).toContain('o.w = vec3(');
    expect(c.glsl).not.toContain('o.idx ='); // the index was left open
    // the same graph again is the same code, so it shares its program
    expect(compileType(type(JSON.parse(JSON.stringify(g)))).key).toBe(c.key);
  });

  it('survives graphs that are not finished', () => {
    expect(compileType(type({ nodes: [], out: null })).problems.length).toBe(1);
    expect(compileType(type({ nodes: [], out: null })).glsl).toContain('Surf o = SURF0;');
    // a loop, an unknown node and a colour wired into a Surface input are left out
    const g: SGraph = {
      out: 'o', nodes: [
        { id: 'a', op: 'add', params: {}, in: ['b', null] }, { id: 'b', op: 'add', params: {}, in: ['a', null] },
        { id: 'x', op: 'nope', params: {}, in: [] }, node('c', 'colour'), node('o', 'output', {}, 'c', 'x', 'a'),
      ],
    };
    const c = compileType(type(g));
    expect(c.glsl).toContain('Surf o = SURF0;');
    expect(c.glsl).not.toContain('o.lin =');
    // a model with its colour changed on the way to the output
    const g2: SGraph = { out: 'o', nodes: [node('m', 'desert'), node('k', 'colourof', {}, 'm'), node('s', 'scale', { mul: 0.5 }, 'k'), node('o', 'output', {}, 'm', 's')] };
    const c2 = compileType(type(g2));
    expect(c2.models).toEqual(['desert']);
    expect(c2.glsl).toMatch(/Surf o = n0;/);
    expect(controlsOf(type(g2)).sections.map(s => s.title)).toEqual(['Masks', 'Richness']);
  });
});

describe('surface types of one\'s own', () => {
  it('starts a new type from a graph that compiles and has settings', () => {
    const t = starterType([]);
    const c = compileType(t);
    expect(c.problems).toEqual([]);
    expect(c.models).toEqual([]);
    expect(controlsOf(t).colours.map(x => x.key)).toEqual(['ground', 'rock']);
    expect(controlsOf(t).sections[0].sliders[0].key).toBe('rockSlope');
    expect(isBuiltIn(t.id)).toBe(false);
  });

  it('copies a type under an id and a name of its own', () => {
    const alpine = SURFACE_TYPES.find(t => t.id === 'alpine')!;
    const a = copyType(alpine, []), b = copyType(alpine, [a]);
    expect(a.id).not.toBe(alpine.id);
    expect(a.name).toBe('Alpine 2');
    expect(b.name).toBe('Alpine 3');
    expect(compileType(a).glsl).toBe(compileType(alpine).glsl);
    a.graph.nodes[0].params.value = '#000000';
    expect(alpine.graph.nodes[0].params.value).not.toBe('#000000');
  });

  it('goes to a file and back unchanged', () => {
    const t = starterType([]);
    expect(readTypeFile(typeFile(t))).toEqual(t);
    expect(readTypeFile(JSON.stringify({ kind: 'surface-look', settings: {} }))).toBeNull();
  });

  it('cleans up what a file claims to be a type', () => {
    expect(sanitiseType(null)).toBeNull();
    expect(sanitiseType({ graph: { nodes: [{ id: 1, op: 'data' }] } })).toBeNull();
    const t = sanitiseType({
      name: 7, weights: ['A'], slots: 'x', masks: [[2, 'Wet', ''], [9, 'bad', '']],
      graph: { out: 'gone', nodes: [
        { id: 'a', op: 'data', params: { ch: 'slope', evil: { x: 1 }, n: Infinity }, in: ['zzz'], x: 'left' },
        { id: 'o', op: 'output', in: ['a', 'a', 'o', 'nope'] },
        { id: 'q', op: 'from-the-future', in: ['a'] },
      ] },
    })!;
    expect(t.name).toBe('Surface type');
    expect(t.weights).toEqual(['A', 'Weight 2', 'Weight 3']);
    expect(t.slots).toEqual(['Slot 0', 'Slot 1', 'Slot 2', 'Slot 3', 'Slot 4']);
    expect(t.masks).toEqual([[2, 'Wet', '']]);
    expect(t.graph.out).toBe('o');
    expect(t.graph.nodes[0]).toEqual({ id: 'a', op: 'data', params: { ch: 'slope' }, in: [], x: 0, y: 0 });
    expect(t.graph.nodes[1].in).toEqual(['a', 'a', null, null, null, null]);
    expect(t.graph.nodes[2].in).toEqual(['a']);
    // a settings value can never reach the shader as code
    const bad = sanitiseType({ graph: { out: 'o', nodes: [{ id: 's', op: 'slider', params: { key: 'x; discard; //', value: '1.); discard; (' } }, { id: 'n', op: 'noise', params: { scale: '1.) + evil(' }, in: [] }, { id: 'o', op: 'output', in: [null, 's', 'n'] }] } })!;
    expect(compileType(bad).glsl).not.toMatch(/; discard|evil|__/);
    expect(compileType(bad).glsl).toContain('uniform float uS_x_discard;');
  });

  it('says what is wrong with a graph', () => {
    const t = starterType([]);
    const out = t.graph.nodes.find(n => n.op === 'output')!, colour = t.graph.nodes.find(n => n.op === 'colour')!;
    out.in[0] = colour.id; // a colour where a whole surface goes
    expect(compileType(t).problems.join(' ')).toMatch(/Surface cannot use/);
    out.in = out.in.map(() => null);
    expect(compileType(t).problems).toContain('Nothing is wired to the Surface output yet');
    t.graph.out = null;
    expect(compileType(t).problems).toContain('The graph has no Surface output');
  });
});

describe('built-in biomes', () => {
  it('all compile cleanly, with ids, names and settings of their own', () => {
    expect(new Set(SURFACE_TYPES.map(t => t.id)).size).toBe(SURFACE_TYPES.length);
    expect(new Set(SURFACE_TYPES.map(t => t.name)).size).toBe(SURFACE_TYPES.length);
    for (const t of SURFACE_TYPES) {
      const c = compileType(t), ctl = controlsOf(t);
      expect(c.problems, t.id).toEqual([]);
      expect(t.slots.length, t.id).toBe(5);
      expect(t.group, t.id).toBeTruthy();
      const keys = [...ctl.colours.map(x => `c${x.store}${x.key}`), ...ctl.sections.flatMap(s => s.sliders.map(x => `s${x.key}`))];
      expect(new Set(keys).size, t.id).toBe(keys.length);
      if (!c.models.length) { expect(ctl.colours.length, t.id).toBeGreaterThanOrEqual(4); expect(c.glsl, t.id).not.toMatch(/__/); }
    }
    expect(SURFACE_TYPES.length).toBeGreaterThanOrEqual(19);
  });
});
