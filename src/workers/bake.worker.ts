// A bake worker: runs jobs for the world engine (world/pool.ts). The page starts several and
// hands each one a port whose other end the engine holds. Erosion runs on the graphics card
// where the worker can have one (world/gpuerode.ts), and on the processor otherwise.

import { runJob, type Eroder, type Job } from '../world/job';
import { GpuEroder } from '../world/gpuerode';

let soft = false, gpu: GpuEroder | null = null, failures = 0;
const erode: Eroder = (h, c, p) => {
  if (!gpu || p.radius > 4) return null;
  try { return gpu.erode(h, c, p); } catch {
    // a lost context comes back as a new eroder; one that keeps failing is given up
    gpu = ++failures < 3 ? GpuEroder.create(soft) : null;
    return null;
  }
};

const me = self as unknown as { onmessage: (e: MessageEvent) => void; postMessage: (m: unknown) => void };
me.onmessage = e => {
  const port = e.data.port as MessagePort;
  soft = !!e.data.software;
  gpu = GpuEroder.create(soft);
  me.postMessage({ gpu: !!gpu });
  port.onmessage = (m: MessageEvent<Job>) => {
    try {
      const data = runJob(m.data, erode);
      port.postMessage({ data }, [data.buffer as ArrayBuffer]);
    } catch (err: any) { port.postMessage({ error: String(err?.message ?? err) }); }
  };
};
