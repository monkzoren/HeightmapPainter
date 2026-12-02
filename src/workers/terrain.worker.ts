// Heavy terrain jobs off the UI thread: generators and whole-map processes.

import { generate, type GenParams } from '../core/generate';
import * as F from '../core/filters';

export type FilterId = 'hydraulic' | 'thermal' | 'smooth' | 'terrace' | 'levels' | 'noise' | 'falloff' | 'invert' | 'normalize';

export type TerrainJob =
  | { cmd: 'generate'; w: number; h: number; params: GenParams }
  | { cmd: 'filter'; id: FilterId; data: Float32Array; ctx: F.Ctx; params: any };

const post = (m: any, t: Transferable[] = []) => (self as any).postMessage(m, t);

self.onmessage = (e: MessageEvent<{ jobId: number; job: TerrainJob }>) => {
  const { jobId, job } = e.data;
  const prog = (label: string, f: number) => post({ jobId, type: 'progress', label, f });
  try {
    let out: Float32Array;
    if (job.cmd === 'generate') {
      out = generate(job.w, job.h, job.params, f => prog('Generating terrain', f));
    } else {
      const { data: h, ctx: c, params: p } = job;
      switch (job.id) {
        case 'hydraulic': out = F.hydraulic(h, c, p, prog); break;
        case 'thermal': out = F.thermal(h, c, p, prog); break;
        case 'smooth': out = F.smooth(h, c, p); break;
        case 'terrace': out = F.terrace(h, c, p); break;
        case 'levels': out = F.levels(h, c, p); break;
        case 'noise': out = F.addNoise(h, c, p); break;
        case 'falloff': out = F.edgeFalloff(h, c, p); break;
        case 'invert': out = F.invert(h); break;
        case 'normalize': out = F.normalize(h); break;
        default: throw new Error('Unknown process');
      }
    }
    post({ jobId, type: 'done', data: out }, [out.buffer]);
  } catch (err: any) {
    post({ jobId, type: 'error', message: String(err?.message ?? err) });
  }
};
