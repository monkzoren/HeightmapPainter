// Heavy terrain jobs off the UI thread: generators and whole-map processes.

import { generate, type GenParams } from '../core/generate';
import type * as F from '../core/filters';
import { runWhole } from '../core/ops';

export type FilterId = 'hydraulic' | 'thermal' | 'smooth' | 'terrace' | 'levels' | 'noise' | 'falloff' | 'invert' | 'normalize';

export type TerrainJob =
  | { cmd: 'generate'; w: number; h: number; params: GenParams }
  | { cmd: 'filter'; id: FilterId; data: Float32Array; ctx: F.Ctx; params: any }
  /** Any operator on whole-field inputs (a heavy node of the terrain's graph). */
  | { cmd: 'op'; id: string; inputs: Float32Array[]; ctx: F.Ctx; params: any };

const post = (m: any, t: Transferable[] = []) => (self as any).postMessage(m, t);

self.onmessage = (e: MessageEvent<{ jobId: number; job: TerrainJob }>) => {
  const { jobId, job } = e.data;
  const prog = (label: string, f: number) => post({ jobId, type: 'progress', label, f });
  try {
    let out: Float32Array;
    if (job.cmd === 'generate') {
      out = generate(job.w, job.h, job.params, f => prog('Generating terrain', f));
    } else {
      out = runWhole(job.id, job.cmd === 'op' ? job.inputs : [job.data], job.ctx, job.params, prog);
    }
    post({ jobId, type: 'done', data: out }, [out.buffer]);
  } catch (err: any) {
    post({ jobId, type: 'error', message: String(err?.message ?? err) });
  }
};
