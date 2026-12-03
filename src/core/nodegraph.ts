// A node graph the user wires up, kept on a layer: the layer's result is whatever the graph
// makes of the terrain below it. This is the editable form; core/ops.ts turns it into evaluator
// nodes when the layer stack is built.

/** One node. `op` is an operator id from core/ops.ts, or 'below' (the terrain under this layer). */
export interface UNode {
  id: string;
  op: string;
  params: Record<string, any>;
  /** The node feeding each input, or null. */
  in: (string | null)[];
  /** Position in the editor. */
  x: number; y: number;
}
export interface NodeGraph { nodes: UNode[]; /** The node whose result is the layer's result. */ out: string | null }

export const BELOW = 'below';

let seq = 0;
export const nodeId = () => `n${Date.now().toString(36)}${(seq++).toString(36)}`;

/** True if feeding `from` into `to` would make a loop (`from` already depends on `to`). */
export function wouldLoop(g: NodeGraph, from: string, to: string): boolean {
  const seen = new Set<string>(), walk = (id: string): boolean => {
    if (id === to) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (g.nodes.find(n => n.id === id)?.in ?? []).some(i => !!i && walk(i));
  };
  return walk(from);
}

/** The graph with `from` connected to input `port` of `to`, or null if that would make a loop. `from` null disconnects. */
export function connect(g: NodeGraph, from: string | null, to: string, port: number): NodeGraph | null {
  if (from && (from === to || wouldLoop(g, from, to))) return null;
  return { ...g, nodes: g.nodes.map(n => (n.id === to ? { ...n, in: n.in.map((v, k) => (k === port ? from : v)) } : n)) };
}

/** The graph without a node; whatever it fed is left unconnected. */
export function removeNode(g: NodeGraph, id: string): NodeGraph {
  return {
    out: g.out === id ? null : g.out,
    nodes: g.nodes.filter(n => n.id !== id).map(n => (n.in.includes(id) ? { ...n, in: n.in.map(v => (v === id ? null : v)) } : n)),
  };
}

/** The nodes the result depends on (the rest are not evaluated). */
export function liveNodes(g: NodeGraph): Set<string> {
  const live = new Set<string>(), walk = (id: string | null) => {
    if (!id || live.has(id)) return;
    const n = g.nodes.find(x => x.id === id);
    if (!n) return;
    live.add(id);
    n.in.forEach(walk);
  };
  walk(g.out);
  return live;
}

/** A first graph that shows what the system is for: terraces, but only on the slopes. */
export function starterGraph(): NodeGraph {
  const below = nodeId(), terrace = nodeId(), slope = nodeId(), mix = nodeId();
  return {
    out: mix,
    nodes: [
      { id: below, op: BELOW, params: {}, in: [], x: 20, y: 90 },
      { id: terrace, op: 'terrace', params: { steps: 12, sharpness: 0.7, offset: 0 }, in: [below], x: 230, y: 20 },
      { id: slope, op: 'slopemask', params: { lo: 8, hi: 25 }, in: [below], x: 230, y: 190 },
      { id: mix, op: 'mix', params: { opacity: 1 }, in: [below, terrace, slope], x: 460, y: 90 },
    ],
  };
}
