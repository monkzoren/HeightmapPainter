// A bake worker: runs jobs for the world engine (world/pool.ts). The page starts several and
// hands each one a port whose other end the engine holds.

import { runJob, type Job } from '../world/job';

(self as unknown as { onmessage: (e: MessageEvent) => void }).onmessage = e => {
  const port = e.data.port as MessagePort;
  port.onmessage = (m: MessageEvent<Job>) => {
    try {
      const data = runJob(m.data);
      port.postMessage({ data }, [data.buffer as ArrayBuffer]);
    } catch (err: any) { port.postMessage({ error: String(err?.message ?? err) }); }
  };
};
