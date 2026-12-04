// Baking on several threads.
//
// The engine stays single: one place owns the document, the sculpted tiles and the caches, so
// every result is shared. What it hands out are jobs (job.ts). Its code stays straight-line:
// asking for a job's result either returns it or throws Pending after starting the job, and
// the caller tries again when a job has finished. Whatever was worked out in the meantime is
// cached, so a retry only walks back to where it stopped. Callers that need several results
// ask for all of them before giving up, which is what puts several jobs in the air at once.
//
// Retries happen often (every finished job wakes everything that waits), so the walk back has
// to cost next to nothing: a job is only put together once, when it is started, and asking
// for one that is in the air does no work at all.

import { isHeavy, runJob, type Job } from './job';

/** Thrown when a result is being worked out on another thread. */
export class Pending extends Error { constructor() { super('baking'); } }

/** Something that runs jobs: a set of bake workers. */
export interface BakePool { size: number; run(job: Job): Promise<Float32Array> }

/** Runs each of `fns`; if any is Pending, throws Pending once all were tried. */
export function gather<R>(fns: (() => R)[]): R[] {
  let pending = false;
  const out: R[] = [];
  for (const f of fns) {
    try { out.push(f()); } catch (e) { if (e instanceof Pending) pending = true; else throw e; }
  }
  if (pending) throw new Pending();
  return out;
}

export class Jobs {
  private done = new Map<string, Float32Array>();
  private failed = new Map<string, unknown>();
  private flying = new Set<string>();
  private waiters: (() => void)[] = [];
  /** Jobs started (for tests and the status line). */
  started = 0;
  /** Most jobs in the air at once so far. */
  peak = 0;

  constructor(public pool: BakePool, private keep = 512) {}

  get busy() { return this.flying.size; }

  /**
   * The result of a job, by a key that names its contents. Throws Pending until it is there.
   * `make` puts the job together; it runs once, and may itself throw Pending (the job then
   * starts on a later try). A job too light to be worth sending is done in place.
   */
  get(key: string, make: () => Job): Float32Array {
    const hit = this.done.get(key);
    if (hit) return hit;
    if (this.flying.has(key)) throw new Pending();
    if (this.failed.has(key)) { const e = this.failed.get(key); this.failed.delete(key); throw e; }
    const job = make();
    if (!isHeavy(job)) return runJob(job);
    this.flying.add(key);
    this.started++;
    this.peak = Math.max(this.peak, this.flying.size);
    this.pool.run(job).then(r => {
      this.done.set(key, r);
      if (this.done.size > this.keep) this.done.delete(this.done.keys().next().value!);
    }, e => { this.failed.set(key, e); }).finally(() => {
      this.flying.delete(key);
      for (const w of this.waiters.splice(0)) w();
    });
    throw new Pending();
  }

  /** Settles when a job finishes (at once if none is running). */
  wait(): Promise<void> { return this.flying.size ? new Promise(res => this.waiters.push(res)) : Promise.resolve(); }
}

/** A pool over message ports, each with a bake worker (workers/bake.worker.ts) at the other end. */
export class PortPool implements BakePool {
  private idle: MessagePort[];
  private queue: { job: Job; res: (v: Float32Array) => void; rej: (e: Error) => void }[] = [];
  readonly size: number;

  constructor(ports: MessagePort[]) { this.idle = [...ports]; this.size = ports.length; }

  run(job: Job): Promise<Float32Array> {
    return new Promise((res, rej) => { this.queue.push({ job, res, rej }); this.next(); });
  }

  private next() {
    while (this.idle.length && this.queue.length) {
      const port = this.idle.pop()!, q = this.queue.shift()!;
      port.onmessage = (e: MessageEvent) => {
        port.onmessage = null;
        this.idle.push(port);
        if (e.data.error) q.rej(new Error(e.data.error)); else q.res(e.data.data);
        this.next();
      };
      port.postMessage(q.job);
    }
  }
}
