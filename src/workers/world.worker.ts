// The world engine off the UI thread. Files are read and written by the page (the backend bridge
// only exists there), so those calls are passed back to it.

import { WorldHost, type ToHost, type FromHost } from '../world/host';
import { PortPool } from '../world/pool';

const ctx = self as unknown as { postMessage(m: any, t?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null };
let seq = 0;
const waiting = new Map<number, (v: any) => void>();
const call = (op: 'read' | 'write', name: string, bytes?: Uint8Array) => new Promise<any>(res => {
  const id = ++seq;
  waiting.set(id, res);
  ctx.postMessage({ io: op, id, name, bytes }, bytes ? [bytes.buffer as ArrayBuffer] : []);
});

// a turn of the event loop without the 4 ms a nested timer costs
const ch = new MessageChannel(), ticks: (() => void)[] = [];
ch.port1.onmessage = () => ticks.shift()?.();

const host = new WorldHost({
  read: name => call('read', name),
  write: (name, bytes) => call('write', name, bytes),
  post: (m: FromHost, t) => ctx.postMessage({ host: m }, t ?? []),
  tick: () => new Promise<void>(res => { ticks.push(res); ch.port2.postMessage(0); }),
});

ctx.onmessage = (e: MessageEvent) => {
  const d = e.data;
  if (d.pool) host.setPool(new PortPool(d.pool as MessagePort[]));
  else if (d.reply) { waiting.get(d.reply)?.(d.value); waiting.delete(d.reply); }
  else void host.handle(d as ToHost);
};
