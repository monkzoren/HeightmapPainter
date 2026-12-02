// Promise wrapper around a worker, with progress reporting and cancel
// (cancel terminates the worker; a fresh one is started for the next job).

export type Progress = (label: string, f: number) => void;

export class JobRunner<J> {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; prog?: Progress }>();
  busy = 0;

  constructor(private make: () => Worker) {
    this.worker = this.start();
  }

  private start() {
    const w = this.make();
    w.onmessage = (e: MessageEvent) => {
      const m = e.data, p = this.pending.get(m.jobId);
      if (!p) return;
      if (m.type === 'progress') { p.prog?.(m.label, m.f); return; }
      this.pending.delete(m.jobId);
      this.busy--;
      if (m.type === 'done') p.res(m.data);
      else p.rej(new Error(m.message));
    };
    w.onerror = e => {
      for (const p of this.pending.values()) p.rej(new Error(e.message || 'Worker crashed'));
      this.pending.clear();
      this.busy = 0;
    };
    return w;
  }

  run<T>(job: J, transfer: Transferable[] = [], prog?: Progress): Promise<T> {
    const jobId = ++this.seq;
    this.busy++;
    return new Promise<T>((res, rej) => {
      this.pending.set(jobId, { res, rej, prog });
      this.worker.postMessage({ jobId, job }, transfer);
    });
  }

  cancel() {
    this.worker.terminate();
    for (const p of this.pending.values()) p.rej(new Error('cancelled'));
    this.pending.clear();
    this.busy = 0;
    this.worker = this.start();
  }
}

export const isCancel = (e: unknown) => e instanceof Error && e.message === 'cancelled';
