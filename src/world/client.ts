// The page's side of the world engine: starts the worker, passes messages, and does its file
// reads and writes through the backend bridge.

import type { Platform } from '../platform';
import type { ToHost, FromHost } from './host';

export class WorldClient {
  private worker: Worker;
  private bakers: Worker[] = [];
  /** Bake workers running beside the engine. */
  get workers() { return this.bakers.length; }
  /** Bake workers that erode on the graphics card. */
  gpu = 0;
  onGpu: () => void = () => {};
  onMessage: (m: FromHost) => void = () => {};
  private savedWaiters: (() => void)[] = [];

  constructor(private p: Platform, private id: string) {
    this.worker = new Worker(new URL('../workers/world.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent) => {
      const d = e.data;
      if (d.io) void this.io(d);
      else if (d.host) {
        if (d.host.t === 'saved') { for (const w of this.savedWaiters.splice(0)) w(); }
        this.onMessage(d.host as FromHost);
      }
    };
    // bake workers: the engine hands them its heavy pieces through a port each. Two cores are left
    // for the page and the engine itself.
    const n = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2)), ports: MessagePort[] = [];
    try {
      for (let i = 0; i < n; i++) {
        const b = new Worker(new URL('../workers/bake.worker.ts', import.meta.url), { type: 'module' }), ch = new MessageChannel();
        b.onmessage = (e: MessageEvent) => { if (e.data?.gpu) { this.gpu++; this.onGpu(); } };
        // ?gpu=software lets erosion run on an emulated graphics card too (for testing; it is slower than the processor)
        b.postMessage({ port: ch.port1, software: /[?&]gpu=software/.test(location.search) }, [ch.port1]);
        this.bakers.push(b);
        ports.push(ch.port2);
      }
      this.worker.postMessage({ pool: ports }, ports);
    } catch { /* no bake workers: the engine bakes by itself */ }
    this.worker.onerror = e => this.onMessage({ t: 'error', message: e.message || 'The world engine stopped' });
  }

  private async io(d: { io: 'read' | 'write'; id: number; name: string; bytes?: Uint8Array }) {
    let value: ArrayBuffer | null | boolean = null;
    try {
      if (d.io === 'read') value = await this.p.readProjectFile(this.id, d.name);
      else { await this.p.writeProjectFile(this.id, d.name, d.bytes!); value = true; }
    } catch { value = null; }
    this.worker.postMessage({ reply: d.id, value }, value instanceof ArrayBuffer ? [value] : []);
  }

  send(m: ToHost, transfer: Transferable[] = []) { this.worker.postMessage(m, transfer); }

  /** Writes the sculpted tiles that changed; settles when they are on disk. */
  flush(): Promise<void> {
    return new Promise(res => { this.savedWaiters.push(res); this.send({ t: 'flush' }); });
  }

  close() { this.worker.terminate(); for (const b of this.bakers) b.terminate(); }
}
