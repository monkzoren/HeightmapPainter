// The node editor on a surface type: the graph that turns the analysis of the terrain into a
// colour, weights, masks and an index (core/surftype.ts). It is the same editor as a node graph
// layer's (ui/nodes.ts) with another set of nodes. Every change is compiled into the surface
// shader at once, so the terrain shows it, and every Slider and Colour node is a setting in the
// Surface panel.

import type { App } from '../app';
import { tidy, type NodeGraph } from '../core/nodegraph';
import { CHANNELS, SOPS, compileType, freeName, type SurfaceType } from '../core/surftype';
import { esc } from './dom';
import { openGraphEditor, type GraphDoc, type NodeDef } from './nodes';

const text = (k: string, label: string, tip?: string) => ({ k, label, kind: 'text' as const, tip });
const number = (k: string, label: string, tip?: string) => ({ k, label, kind: 'number' as const, tip });

/** What a node's settings are, beyond what core/surftype.ts says of it. */
const EXTRA: Record<string, Partial<NodeDef>> = {
  maskof: { selects: [{ k: 'ch', label: 'Which', options: [['0', 'Mask 1'], ['1', 'Mask 2'], ['2', 'Mask 3'], ['3', 'Mask 4'], ['4', 'Weight 1'], ['5', 'Weight 2'], ['6', 'Weight 3'], ['7', 'Index']] }] },
  data: { selects: [{ k: 'ch', label: 'Read', options: CHANNELS.map(c => [c.id, c.label]) }] },
  noise: { fields: [number('scale', 'Scale (m)', 'How large its features are, in metres'), number('seed', 'Seed')] },
  value: { fields: [number('value', 'Value')] },
  slider: {
    fields: [
      text('label', 'Label', 'What the artist sees next to the slider'), text('section', 'Section', 'The fold of the Surface panel it is in'),
      number('min', 'From'), number('max', 'To'), number('step', 'Step'), number('value', 'Starts at'),
      text('tip', 'Tip', 'Shown when the pointer rests on the slider'), text('key', 'Key', 'What a look stores its value under. Two sliders with the same key are one setting'),
    ],
  },
  colour: { fields: [text('label', 'Label', 'What the artist sees under the swatch'), { k: 'value', label: 'Starts as', kind: 'color' }, text('key', 'Key', 'What a look stores its value under')] },
  scale: { fields: [number('mul', 'Times'), number('add', 'Plus')] },
  range: { fields: [number('from', 'From', 'Used when nothing is wired to From'), number('to', 'To', 'Used when nothing is wired to To')] },
  output: { hidden: true },
};

/** The nodes of a surface type, as the editor wants them. */
export const SURFACE_NODE_DEFS: Record<string, NodeDef> = Object.fromEntries(Object.values(SOPS).map(op => [op.id, {
  label: op.label, group: op.group, tip: op.tip, inputs: op.inputs.map(i => i.name), sliders: [], defaults: { ...op.defaults },
  inTypes: op.inputs.map(i => i.type), outType: op.out, ...EXTRA[op.id],
} as NodeDef]));

const field = (key: string, label: string, value: string, tip = '') =>
  `<label class="ne-irow" title="${esc(tip || label)}"><span>${label}</span><input type="text" value="${esc(value)}" data-meta="${key}" spellcheck="false" aria-label="${label}"></label>`;

/** Lays a graph made in code out in columns, with room for each node's settings. */
export function layoutType(type: SurfaceType) {
  const rows = (op: string) => { const d = SURFACE_NODE_DEFS[op]; return d ? d.inputs.length + (d.selects?.length ?? 0) + (d.fields?.length ?? 0) : 2; };
  type.graph = tidy(type.graph as NodeGraph, n => ({ w: 204, h: 34 + 22 * rows(n.op) }));
}

/** Opens the node editor on one of the project's own surface types. */
export function openSurfaceEditor(app: App, type: SurfaceType) {
  // a graph made in code or by another program may have no places for its nodes
  type.graph.nodes.forEach((n, i) => { n.x = Number.isFinite(n.x) ? n.x : 40 + (i % 6) * 230; n.y = Number.isFinite(n.y) ? n.y : 40 + Math.floor(i / 6) * 140; });
  const doc: GraphDoc = {
    id: `type:${type.id}`, defs: SURFACE_NODE_DEFS, fixedOut: true,
    title: () => `Surface type · ${type.name}`, name: () => type.name,
    alive: a => a.types.includes(type),
    graph: () => type.graph as NodeGraph,
    edit: next => { type.graph = next; app.typeChanged(); },
    commit: (before, label) => {
      const after = type.graph;
      if (after === before) return;
      app.pushTypeOp(label, () => { type.graph = before; }, () => { type.graph = after; });
    },
    move: (next, before, undoLabel) => {
      type.graph = next;
      if (undoLabel) app.pushTypeOp(undoLabel, () => { type.graph = before; }, () => { type.graph = next; });
      app.scheduleSave();
    },
    problems: () => [...compileType(type).problems, ...(app.r.typeBroken(type) ? ['The graphics driver refused the shader this graph makes: the surface is drawn with the Sediment type until the graph changes'] : [])],
    refuse: (g, from, to, port) => {
      const src = g.nodes.find(n => n.id === from), dst = g.nodes.find(n => n.id === to);
      const want = dst && SOPS[dst.op]?.inputs[port];
      return want?.type === 's' && src && SOPS[src.op]?.out !== 's' ? `${want.name} takes a whole surface: wire a model node to it, and a colour or a number to the other inputs` : '';
    },
    panel: () => `
      <h4>Surface type</h4>
      ${field('name', 'Name', type.name)}
      ${field('tip', 'About', type.tip, 'What kind of ground this is: shown where the type is picked')}
      <h4>Weights</h4>
      ${[0, 1, 2].map(i => field(`w${i}`, i < 2 ? `Weight ${i + 1}` : 'The rest', type.weights[i], i < 2 ? `What the Output's Weight ${i + 1} is: the name it is exported and sent under` : 'What is left where the first two weights are not: the third weight')).join('')}
      ${field('mask', 'Extra mask', type.masks.find(m => m[0] === 2)?.[1] ?? '', 'What the Output\'s Extra mask is. Leave empty if the graph has none')}
      <h4>Index slots</h4>
      ${type.slots.map((s, i) => field(`s${i}`, `Slot ${i}`, s, `What slot ${i} of the index map is`)).join('')}
      <p class="muted small">Sliders and colours are nodes: add a Slider or a Colour node and it shows up in the Surface panel.</p>`,
    meta: (key, value) => {
      const v = value.trim().slice(0, key === 'tip' ? 300 : 40), before = { name: type.name, tip: type.tip, weights: type.weights.slice(), masks: type.masks.map(m => m.slice()), slots: type.slots.slice() };
      const k = Number(key.slice(1));
      if (key === 'name') type.name = v && v !== type.name ? freeName(v, app.types.filter(t => t !== type)) : type.name;
      else if (key === 'tip') type.tip = v;
      else if (key === 'mask') type.masks = [...type.masks.filter(m => m[0] !== 2), ...(v ? [[2, v, ''] as [number, string, string]] : [])];
      else if (key[0] === 'w' && k < 3) type.weights[k] = v || `Weight ${k + 1}`;
      else if (key[0] === 's' && k < 5) type.slots[k] = v || `Slot ${k}`;
      const after = { name: type.name, tip: type.tip, weights: type.weights.slice(), masks: type.masks.map(m => m.slice()), slots: type.slots.slice() };
      if (JSON.stringify(after) === JSON.stringify(before)) { app.refreshPanels(); return; }
      app.pushTypeOp('Surface type names', () => Object.assign(type, structuredClone(before)), () => Object.assign(type, structuredClone(after)));
      app.typeChanged();
    },
  };
  openGraphEditor(app, doc);
}
