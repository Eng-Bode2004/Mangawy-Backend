// Small building blocks for talking to things that can fail: timeouts with
// cancellation, retries with exponential backoff, a circuit breaker, a
// concurrency limit and a TTL cache. No dependencies, in-process only.

export class TimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`Timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Runs `fn` with an AbortSignal that fires after `ms` or when `parent` aborts.
 * The work is cancelled, not just ignored.
 */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const ctrl = new AbortController();
  const onParent = () => ctrl.abort(parent?.reason);
  if (parent?.aborted) ctrl.abort(parent.reason);
  parent?.addEventListener('abort', onParent, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new TimeoutError(ms);
      ctrl.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(ctrl.signal), timeout]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParent);
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/** Retries transient failures: base, base*2, base*4 … plus jitter. */
export async function retry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: { retries: number; baseMs?: number; maxMs?: number; isRetryable?: (e: unknown) => boolean; signal?: AbortSignal },
): Promise<T> {
  const base = opts.baseMs ?? 200;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= opts.retries || opts.signal?.aborted || (opts.isRetryable && !opts.isRetryable(e))) throw e;
      const delay = Math.min(opts.maxMs ?? 5000, base * 2 ** attempt) * (0.75 + Math.random() * 0.5);
      await sleep(delay, opts.signal);
    }
  }
}

export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitOpenError extends Error {
  constructor(readonly retryAt: number) {
    super('Circuit open');
    this.name = 'CircuitOpenError';
  }
}

/**
 * After `threshold` consecutive failures the breaker opens for `cooldownMs`;
 * then one trial call is let through (half-open) and decides.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  state: BreakerState = 'CLOSED';

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  private refresh() {
    if (this.state === 'OPEN' && this.now() - this.openedAt >= this.cooldownMs) this.state = 'HALF_OPEN';
  }

  snapshot() {
    this.refresh();
    return { state: this.state, consecutiveFailures: this.failures, retryAt: this.state === 'OPEN' ? this.openedAt + this.cooldownMs : null };
  }

  async run<T>(fn: () => Promise<T>, countsAsFailure: (e: unknown) => boolean = () => true): Promise<T> {
    this.refresh();
    if (this.state === 'OPEN') throw new CircuitOpenError(this.openedAt + this.cooldownMs);
    if (this.state === 'HALF_OPEN') {
      if (this.trialInFlight) throw new CircuitOpenError(this.now() + 1000);
      this.trialInFlight = true;
    }
    try {
      const out = await fn();
      this.failures = 0;
      this.state = 'CLOSED';
      return out;
    } catch (e) {
      if (countsAsFailure(e)) {
        this.failures += 1;
        if (this.state === 'HALF_OPEN' || this.failures >= this.threshold) {
          this.state = 'OPEN';
          this.openedAt = this.now();
        }
      }
      throw e;
    } finally {
      this.trialInFlight = false;
    }
  }

  reset() {
    this.failures = 0;
    this.state = 'CLOSED';
  }
}

/** At most `max` calls at once; the rest wait in order (or give up when their signal aborts). */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private max: number) {}

  setMax(max: number) {
    this.max = Math.max(1, max);
  }

  get pending() {
    return this.queue.length;
  }

  async use<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const go = () => resolve();
        this.queue.push(go);
        signal?.addEventListener(
          'abort',
          () => {
            const i = this.queue.indexOf(go);
            if (i >= 0) this.queue.splice(i, 1);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}

/** Map with per-entry expiry and a size cap (oldest entries go first). */
export class TtlCache<V> {
  private readonly map = new Map<string, { value: V; expiresAt: number }>();
  constructor(
    private readonly maxEntries = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V, ttlMs: number) {
    if (ttlMs <= 0) return;
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value as string);
  }

  delete(key: string) {
    this.map.delete(key);
  }

  deletePrefix(prefix: string) {
    for (const k of this.map.keys()) if (k.startsWith(prefix)) this.map.delete(k);
  }

  clear() {
    this.map.clear();
  }

  async wrap(key: string, ttlMs: number, load: () => Promise<V>): Promise<V> {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const value = await load();
    this.set(key, value, ttlMs);
    return value;
  }
}
