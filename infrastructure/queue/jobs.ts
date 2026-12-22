// Background jobs, stored in MongoDB so they survive restarts and can be
// watched from the admin dashboard. Used for catalogue sync and licensed
// video acquisition.
//
// - A job is claimed atomically and holds a lease that the worker renews
//   while it runs. A job whose lease runs out (process crashed) is put back
//   in the queue, so nothing is lost.
// - Retries back off exponentially up to max_attempts. Handlers throw
//   NonRetryableJobError for failures a retry cannot fix.
// - dedupe_key: while a job with that key is QUEUED or RUNNING, enqueueing
//   the same key returns the existing job instead of a duplicate.
// - Handlers report progress and can save a checkpoint (resumable crawls).
// - Per-type concurrency limits (e.g. one download at a time).
import { hostname } from 'node:os';
import { Schema, model } from 'mongoose';
import { logger, metrics } from '../observability';
import { tableOptions, uuidId, whenString } from '../../Modules/Identity_Services/Models/shared';

const log = logger('jobs');

export const JOB_STATES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobProgress {
  current: number;
  total: number | null;
  message: string | null;
}

export interface IBackgroundJob {
  _id: string;
  type: string;
  status: JobState;
  payload: Record<string, unknown>;
  /** Saved by the handler so a retried job resumes instead of starting over. */
  checkpoint: Record<string, unknown> | null;
  dedupe_key: string | null;
  /** Equals dedupe_key while the job is QUEUED or RUNNING (unique), null otherwise. */
  active_key: string | null;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_after: Date;
  locked_by: string | null;
  lease_until: Date | null;
  cancel_requested: boolean;
  progress: JobProgress;
  result: Record<string, unknown> | null;
  error: string | null;
  created_by: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const jobSchema = new Schema<IBackgroundJob>(
  {
    _id: uuidId,
    type: { type: String, required: true, maxlength: 100 },
    status: { type: String, enum: JOB_STATES, required: true, default: 'QUEUED' },
    payload: { type: Schema.Types.Mixed, default: {} },
    checkpoint: { type: Schema.Types.Mixed, default: null },
    dedupe_key: { type: String, maxlength: 300, default: null },
    active_key: { type: String, maxlength: 300, default: null },
    priority: { type: Number, default: 0 },
    attempts: { type: Number, default: 0 },
    max_attempts: { type: Number, default: 3 },
    run_after: { type: Date, required: true, default: () => new Date() },
    locked_by: { type: String, default: null },
    lease_until: { type: Date, default: null },
    cancel_requested: { type: Boolean, default: false },
    progress: { current: { type: Number, default: 0 }, total: { type: Number, default: null }, message: { type: String, maxlength: 500, default: null } },
    result: { type: Schema.Types.Mixed, default: null },
    error: { type: String, maxlength: 4000, default: null },
    created_by: { type: String, default: null },
    started_at: { type: Date, default: null },
    finished_at: { type: Date, default: null },
  },
  { ...tableOptions('background_jobs'), minimize: false },
);
jobSchema.index({ status: 1, priority: -1, run_after: 1 });
jobSchema.index({ type: 1, created_at: -1 });
jobSchema.index({ active_key: 1 }, { unique: true, ...whenString('active_key') });
jobSchema.index({ status: 1, lease_until: 1 });
jobSchema.index({ dedupe_key: 1 }, whenString('dedupe_key'));
export const BackgroundJob = model<IBackgroundJob>('BackgroundJob', jobSchema);

/** A failure a retry cannot fix (bad input, rights missing, file rejected). */
export class NonRetryableJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableJobError';
  }
}

/** Nothing is wrong with the job, it only has to wait: it runs again after `delayMs`, and this run does not count as an attempt. */
export class RetryLaterError extends Error {
  constructor(message: string, readonly delayMs: number) {
    super(message);
    this.name = 'RetryLaterError';
  }
}

export interface JobContext<P = Record<string, unknown>> {
  jobId: string;
  payload: P;
  attempt: number;
  checkpoint: Record<string, unknown> | null;
  /** Aborted when the job is cancelled or the worker stops. */
  signal: AbortSignal;
  progress(p: Partial<JobProgress>): Promise<void>;
  saveCheckpoint(data: Record<string, unknown>): Promise<void>;
}

export interface JobHandler<P = Record<string, unknown>> {
  run(ctx: JobContext<P>): Promise<Record<string, unknown> | void>;
  /** Jobs of this type running at once in this process (default: worker concurrency). */
  concurrency?: number;
  /** Delay before retry n (1-based). Default 30s, 2m, 8m… capped at 1h. */
  backoffMs?: (attempt: number) => number;
}

const handlers = new Map<string, JobHandler<never>>();

export function registerJobHandler<P>(type: string, handler: JobHandler<P>) {
  handlers.set(type, handler as JobHandler<never>);
}

export interface EnqueueOptions {
  dedupeKey?: string;
  priority?: number;
  maxAttempts?: number;
  runAfter?: Date;
  createdBy?: string | null;
}

/** Queues a job. With a dedupeKey that is already active, returns that job ({ created: false }). */
export async function enqueueJob(type: string, payload: Record<string, unknown> = {}, opts: EnqueueOptions = {}) {
  const key = opts.dedupeKey ?? null;
  if (key) {
    const existing = await BackgroundJob.findOne({ active_key: key }).lean();
    if (existing) return { job: existing, created: false };
  }
  try {
    const job = await BackgroundJob.create({
      type,
      payload,
      dedupe_key: key,
      active_key: key,
      priority: opts.priority ?? 0,
      max_attempts: opts.maxAttempts ?? 3,
      run_after: opts.runAfter ?? new Date(),
      created_by: opts.createdBy ?? null,
    });
    metrics.inc('jobs_enqueued_total', { type });
    worker?.poke();
    return { job: job.toObject(), created: true };
  } catch (e) {
    if ((e as { code?: number }).code === 11000 && key) {
      const existing = await BackgroundJob.findOne({ active_key: key }).lean();
      if (existing) return { job: existing, created: false };
    }
    throw e;
  }
}

export async function retryJob(id: string) {
  const job = await BackgroundJob.findOneAndUpdate(
    { _id: id, status: { $in: ['FAILED', 'CANCELLED'] } },
    { $set: { status: 'QUEUED', attempts: 0, error: null, run_after: new Date(), cancel_requested: false, finished_at: null, locked_by: null, lease_until: null }, $currentDate: { updated_at: true } },
    { returnDocument: 'after' },
  ).lean();
  if (!job) return null;
  // Re-activate the dedupe key unless another active job holds it now.
  if (job.dedupe_key) {
    const ok = await BackgroundJob.updateOne({ _id: id }, { active_key: job.dedupe_key }).catch(() => null);
    if (!ok) {
      await BackgroundJob.updateOne({ _id: id }, { status: 'CANCELLED', error: 'An identical job is already queued', finished_at: new Date() });
      return BackgroundJob.findById(id).lean();
    }
  }
  worker?.poke();
  return job;
}

export async function cancelJob(id: string) {
  const queued = await BackgroundJob.findOneAndUpdate({ _id: id, status: 'QUEUED' }, { status: 'CANCELLED', active_key: null, finished_at: new Date() }, { returnDocument: 'after' }).lean();
  if (queued) return queued;
  const running = await BackgroundJob.findOneAndUpdate({ _id: id, status: 'RUNNING' }, { cancel_requested: true }, { returnDocument: 'after' }).lean();
  if (running) worker?.cancelLocal(id);
  return running;
}

export async function listJobs(q: { status?: JobState; type?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.type) filter.type = q.type;
  const [items, total] = await Promise.all([
    BackgroundJob.find(filter)
      .sort({ created_at: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    BackgroundJob.countDocuments(filter),
  ]);
  return { items, total, page: q.page, limit: q.limit };
}

export async function jobStats() {
  const rows = await BackgroundJob.aggregate<{ _id: { type: string; status: JobState }; n: number }>([{ $group: { _id: { type: '$type', status: '$status' }, n: { $sum: 1 } } }]);
  const byStatus: Record<string, number> = Object.fromEntries(JOB_STATES.map((s) => [s, 0]));
  const byType: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    byStatus[r._id.status] = (byStatus[r._id.status] ?? 0) + r.n;
    (byType[r._id.type] ??= {})[r._id.status] = r.n;
  }
  return { byStatus, byType, worker: worker ? worker.state() : { running: false } };
}

// ── Worker ──────────────────────────────────────────────────────────────

const LEASE_MS = 90_000;
const HEARTBEAT_MS = 20_000;
const POLL_MS = 1_000;

const defaultBackoff = (attempt: number) => Math.min(3600_000, 30_000 * 4 ** (attempt - 1));

class Worker {
  private readonly id = `${hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  private readonly running = new Map<string, { type: string; ctrl: AbortController; done: Promise<void> }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private polling = false;
  private lastRecovery = 0;

  constructor(private readonly concurrency: number) {}

  start() {
    this.stopped = false;
    this.schedule(0);
    log.info('Job worker started', { worker: this.id, concurrency: this.concurrency, types: [...handlers.keys()] });
  }

  state() {
    return { running: !this.stopped, workerId: this.id, concurrency: this.concurrency, active: [...this.running.entries()].map(([id, r]) => ({ id, type: r.type })) };
  }

  poke() {
    if (!this.stopped && !this.polling) this.schedule(0);
  }

  cancelLocal(id: string) {
    this.running.get(id)?.ctrl.abort(new DOMException('Job cancelled', 'AbortError'));
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const r of this.running.values()) r.ctrl.abort(new DOMException('Worker stopping', 'AbortError'));
    await Promise.allSettled([...this.running.values()].map((r) => r.done));
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private countOf(type: string) {
    let n = 0;
    for (const r of this.running.values()) if (r.type === type) n++;
    return n;
  }

  private async poll() {
    if (this.stopped) return;
    this.polling = true;
    try {
      if (Date.now() - this.lastRecovery > 30_000) {
        this.lastRecovery = Date.now();
        await recoverExpiredLeases();
      }
      while (!this.stopped && this.running.size < this.concurrency) {
        const types = [...handlers.entries()].filter(([type, h]) => this.countOf(type) < (h.concurrency ?? this.concurrency)).map(([type]) => type);
        if (!types.length) break;
        const now = new Date();
        const job = await BackgroundJob.findOneAndUpdate(
          { status: 'QUEUED', run_after: { $lte: now }, type: { $in: types } },
          { $set: { status: 'RUNNING', locked_by: this.id, lease_until: new Date(now.getTime() + LEASE_MS), started_at: now, error: null }, $inc: { attempts: 1 } },
          { sort: { priority: -1, run_after: 1 }, returnDocument: 'after' },
        ).lean();
        if (!job) break;
        this.launch(job);
      }
    } catch (e) {
      log.error('Job poll failed', { error: (e as Error).message });
    } finally {
      this.polling = false;
      if (!this.stopped) this.schedule(POLL_MS);
    }
  }

  private launch(job: IBackgroundJob) {
    const handler = handlers.get(job.type)!;
    const ctrl = new AbortController();
    const started = performance.now();
    const heartbeat = setInterval(async () => {
      try {
        const cur = await BackgroundJob.findOneAndUpdate({ _id: job._id, locked_by: this.id, status: 'RUNNING' }, { lease_until: new Date(Date.now() + LEASE_MS) }, { returnDocument: 'after', projection: { cancel_requested: 1 } }).lean();
        if (!cur) ctrl.abort(new DOMException('Lease lost', 'AbortError'));
        else if (cur.cancel_requested) ctrl.abort(new DOMException('Job cancelled', 'AbortError'));
      } catch {
        /* next beat retries */
      }
    }, HEARTBEAT_MS);
    let lastProgressWrite = 0;
    const ctx: JobContext<never> = {
      jobId: job._id,
      payload: job.payload as never,
      attempt: job.attempts,
      checkpoint: job.checkpoint,
      signal: ctrl.signal,
      progress: async (p) => {
        // Throttled: progress is for humans watching the dashboard.
        const now = Date.now();
        if (now - lastProgressWrite < 1000 && p.total === undefined) return;
        lastProgressWrite = now;
        const set: Record<string, unknown> = {};
        if (p.current !== undefined) set['progress.current'] = p.current;
        if (p.total !== undefined) set['progress.total'] = p.total;
        if (p.message !== undefined) set['progress.message'] = p.message?.slice(0, 500) ?? null;
        await BackgroundJob.updateOne({ _id: job._id, locked_by: this.id }, { $set: set });
      },
      saveCheckpoint: async (data) => {
        await BackgroundJob.updateOne({ _id: job._id, locked_by: this.id }, { $set: { checkpoint: data } });
      },
    };
    const done = (async () => {
      try {
        const result = (await handler.run(ctx)) ?? {};
        await BackgroundJob.updateOne(
          { _id: job._id, locked_by: this.id },
          { status: 'COMPLETED', result, active_key: null, finished_at: new Date(), lease_until: null, locked_by: null },
        );
        metrics.inc('jobs_finished_total', { type: job.type, outcome: 'completed' });
      } catch (e) {
        await this.fail(job, handler, e as Error, ctrl.signal);
      } finally {
        clearInterval(heartbeat);
        metrics.observe('job_ms', performance.now() - started);
        this.running.delete(job._id);
        this.poke();
      }
    })();
    this.running.set(job._id, { type: job.type, ctrl, done });
  }

  private async fail(job: IBackgroundJob, handler: JobHandler<never>, e: Error, signal: AbortSignal) {
    const message = (e?.message ?? String(e)).slice(0, 4000);
    const reason = signal.aborted ? String((signal.reason as Error)?.message ?? '') : '';
    if (reason === 'Worker stopping' || reason === 'Lease lost') {
      // Not the job's fault: hand it back untouched (the attempt is refunded).
      await BackgroundJob.updateOne({ _id: job._id, locked_by: this.id }, { status: 'QUEUED', locked_by: null, lease_until: null, $inc: { attempts: -1 } });
      return;
    }
    const cancelled = reason === 'Job cancelled';
    if (!cancelled && e instanceof RetryLaterError) {
      await BackgroundJob.updateOne({ _id: job._id, locked_by: this.id }, { $set: { status: 'QUEUED', error: message, run_after: new Date(Date.now() + e.delayMs), lease_until: null, locked_by: null }, $inc: { attempts: -1 } });
      log.info('Job waits', { id: job._id, type: job.type, inMs: e.delayMs, reason: message });
      return;
    }
    const final = cancelled || e instanceof NonRetryableJobError || job.attempts >= job.max_attempts;
    if (final) {
      await BackgroundJob.updateOne(
        { _id: job._id, locked_by: this.id },
        { status: cancelled ? 'CANCELLED' : 'FAILED', error: cancelled ? 'Cancelled by an admin' : message, active_key: null, finished_at: new Date(), lease_until: null, locked_by: null },
      );
      metrics.inc('jobs_finished_total', { type: job.type, outcome: cancelled ? 'cancelled' : 'failed' });
      if (!cancelled) log.warn('Job failed', { id: job._id, type: job.type, attempts: job.attempts, error: message });
    } else {
      const delay = (handler.backoffMs ?? defaultBackoff)(job.attempts);
      await BackgroundJob.updateOne({ _id: job._id, locked_by: this.id }, { status: 'QUEUED', error: message, run_after: new Date(Date.now() + delay), lease_until: null, locked_by: null });
      metrics.inc('jobs_retried_total', { type: job.type });
      log.info('Job will retry', { id: job._id, type: job.type, attempt: job.attempts, inMs: delay, error: message });
    }
  }
}

/** Jobs whose worker vanished (lease expired) go back to the queue. */
export async function recoverExpiredLeases() {
  const r = await BackgroundJob.updateMany({ status: 'RUNNING', lease_until: { $lt: new Date() } }, { status: 'QUEUED', locked_by: null, lease_until: null });
  if (r.modifiedCount) log.warn('Recovered jobs from a stopped worker', { count: r.modifiedCount });
  return r.modifiedCount;
}

let worker: Worker | null = null;

export function startJobWorker(opts: { concurrency: number }) {
  if (worker) return worker;
  worker = new Worker(Math.max(1, opts.concurrency));
  worker.start();
  return worker;
}

export async function stopJobWorker() {
  const w = worker;
  worker = null;
  await w?.stop();
}

/** Waits until no job is QUEUED (due) or RUNNING (tests and scripts). */
export async function drainJobs(timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    // Jobs waiting out a retry backoff count too, unless they are due after the deadline.
    const busy = await BackgroundJob.countDocuments({ $or: [{ status: 'RUNNING' }, { status: 'QUEUED', run_after: { $lte: new Date(until) } }] });
    if (!busy) return;
    if (Date.now() > until) throw new Error(`Jobs still running after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ── Recurring schedule ──────────────────────────────────────────────────

export interface RecurringJob {
  type: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  /** Skip the window while another job of this type is still queued or running. */
  exclusive?: boolean;
}

interface Recurring {
  name: string;
  everyMs: number;
  make: () => RecurringJob;
}
const recurring: Recurring[] = [];
let scheduleTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Queues the job once per `everyMs` window. The window is remembered in the
 * job's dedupe_key (kept after it finishes), so restarts and several API
 * instances never queue the same window twice.
 */
export function scheduleRecurring(name: string, everyMs: number, make: () => RecurringJob) {
  recurring.push({ name, everyMs, make });
}

async function tickRecurring(r: Recurring) {
  const key = `schedule:${r.name}:${Math.floor(Date.now() / r.everyMs)}`;
  if (await BackgroundJob.exists({ dedupe_key: key })) return;
  const job = r.make();
  if (job.exclusive && (await BackgroundJob.exists({ type: job.type, status: { $in: ['QUEUED', 'RUNNING'] } }))) return;
  await enqueueJob(job.type, job.payload, { dedupeKey: key, maxAttempts: job.maxAttempts });
}

/** Whether this API instance is queueing the recurring jobs. */
export const schedulerRunning = () => scheduleTimer !== null;

export const scheduledJobs = () => recurring.map((r) => ({ name: r.name, everyMinutes: Math.round(r.everyMs / 60_000) }));

/** Queues due recurring jobs every `tickMs`; the first check waits `firstTickMs` so a fresh start stays light. */
export function startScheduler(tickMs = 60_000, firstTickMs = tickMs) {
  if (scheduleTimer) return;
  const tick = async () => {
    for (const r of recurring) await tickRecurring(r).catch((e: Error) => log.warn('Scheduled enqueue failed', { name: r.name, error: e.message }));
  };
  scheduleTimer = setTimeout(() => {
    void tick();
    scheduleTimer = setInterval(() => void tick(), tickMs);
  }, firstTickMs);
  log.info('Sync schedule started', { jobs: recurring.map((r) => `${r.name}/${Math.round(r.everyMs / 60_000)}m`) });
}

export function stopScheduler() {
  if (scheduleTimer) clearTimeout(scheduleTimer);
  scheduleTimer = null;
}
