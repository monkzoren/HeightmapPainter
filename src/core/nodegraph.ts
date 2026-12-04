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

/** The graph without some nodes; whatever they fed is left unconnected. */
export function removeNodes(g: NodeGraph, ids: Iterable<string>): NodeGraph {
  const gone = new Set(ids);
  return {
    out: g.out && gone.has(g.out) ? null : g.out,
    nodes: g.nodes.filter(n => !gone.has(n.id)).map(n => (n.in.some(v => v && gone.has(v)) ? { ...n, in: n.in.map(v => (v && gone.has(v) ? null : v)) } : n)),
  };
}

/** Every input fed by a node. */
export function consumers(g: NodeGraph, id: string): { id: string; port: number }[] {
  return g.nodes.flatMap(n => n.in.flatMap((v, port) => (v === id ? [{ id: n.id, port }] : [])));
}

/** The graph with every wire into and out of some nodes taken off; wires between two of them stay. */
export function isolate(g: NodeGraph, ids: Iterable<string>): NodeGraph {
  const set = new Set(ids);
  return { ...g, nodes: g.nodes.map(n => ({ ...n, in: n.in.map(v => (v && set.has(v) !== set.has(n.id) ? null : v)) })) };
}

/**
 * Copies of some nodes under new ids, moved by (dx, dy). Wires between the copies are kept;
 * a wire from a node that was not copied is kept only if `keep` says that node is still there.
 */
export function cloneNodes(nodes: UNode[], dx: number, dy: number, keep: (id: string) => boolean = () => true): UNode[] {
  const ids = new Map(nodes.map(n => [n.id, nodeId()]));
  return nodes.map(n => ({
    ...n, id: ids.get(n.id)!, params: structuredClone(n.params), x: n.x + dx, y: n.y + dy,
    in: n.in.map(v => (v === null ? null : ids.get(v) ?? (keep(v) ? v : null))),
  }));
}

/** The graph with a new node put on the wire into input `port` of `to`: the wire's source feeds the node's first input. */
export function insertOnWire(g: NodeGraph, node: UNode, to: string, port: number): NodeGraph {
  const src = g.nodes.find(n => n.id === to)?.in[port] ?? null;
  const placed = { ...node, in: node.in.map((v, k) => (k === 0 ? src : v)) };
  return { ...g, nodes: [...g.nodes.map(n => (n.id === to ? { ...n, in: n.in.map((v, k) => (k === port ? node.id : v)) } : n)), placed] };
}

/** The graph without a node, wired as if it had never been there: whatever it fed is fed by its first input instead. */
export function dissolveNode(g: NodeGraph, id: string): NodeGraph {
  const src = g.nodes.find(n => n.id === id)?.in[0] ?? null;
  return {
    out: g.out === id ? src : g.out,
    nodes: g.nodes.filter(n => n.id !== id).map(n => (n.in.includes(id) ? { ...n, in: n.in.map(v => (v === id ? src : v)) } : n)),
  };
}

/**
 * The graph laid out in columns, left to right in the order things are worked out: a node sits
 * one column after the last of its inputs. The top-left corner of the whole stays where it was.
 */
export function tidy(g: NodeGraph, size: (n: UNode) => { w: number; h: number }, gapX = 60, gapY = 24): NodeGraph {
  if (!g.nodes.length) return g;
  const byId = new Map(g.nodes.map(n => [n.id, n])), depth = new Map<string, number>();
  const depthOf = (n: UNode, seen: Set<string>): number => {
    const known = depth.get(n.id);
    if (known !== undefined) return known;
    if (seen.has(n.id)) return 0; // a loop cannot be made in the editor; never hang on one from a file
    seen.add(n.id);
    let d = 0;
    for (const v of n.in) { const s = v ? byId.get(v) : undefined; if (s) d = Math.max(d, depthOf(s, seen) + 1); }
    depth.set(n.id, d);
    return d;
  };
  const cols: UNode[][] = [];
  for (const n of g.nodes) (cols[depthOf(n, new Set())] ??= []).push(n);
  const x0 = Math.min(...g.nodes.map(n => n.x)), y0 = Math.min(...g.nodes.map(n => n.y));
  const heights = cols.map(c => c.reduce((s, n) => s + size(n).h, 0) + gapY * (c.length - 1)), tallest = Math.max(...heights);
  const pos = new Map<string, { x: number; y: number }>(), mid = (n: UNode) => (pos.get(n.id)?.y ?? n.y) + size(n).h / 2;
  let x = x0;
  cols.forEach((col, c) => {
    // fewest crossings: order a column by where its inputs ended up
    const key = (n: UNode) => { const ins = n.in.map(v => (v ? byId.get(v) : undefined)).filter((s): s is UNode => !!s); return ins.length ? ins.reduce((s, i) => s + mid(i), 0) / ins.length : n.y; };
    const keys = new Map(col.map(n => [n.id, key(n)]));
    let y = y0 + (tallest - heights[c]) / 2;
    for (const n of [...col].sort((a, b) => keys.get(a.id)! - keys.get(b.id)! || a.y - b.y)) { pos.set(n.id, { x: Math.round(x), y: Math.round(y) }); y += size(n).h + gapY; }
    x += Math.max(...col.map(n => size(n).w)) + gapX;
  });
  return { ...g, nodes: g.nodes.map(n => ({ ...n, ...pos.get(n.id)! })) };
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
      { id: below, op: BELOW, params: {}, in: [], x: 20, y: 150 },
      { id: terrace, op: 'terrace', params: { steps: 12, sharpness: 0.7, offset: 0 }, in: [below], x: 250, y: 20 },
      { id: slope, op: 'slopemask', params: { lo: 8, hi: 25 }, in: [below], x: 250, y: 290 },
      { id: mix, op: 'mix', params: { opacity: 1 }, in: [below, terrace, slope], x: 500, y: 130 },
    ],
  };
}
