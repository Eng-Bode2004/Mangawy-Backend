// Structured logs (one JSON line per event) and in-process metrics.
// Metrics are per server instance; scrape /admin/streaming/metrics or ship
// the log lines to your log platform for fleet-wide numbers.

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[(process.env.LOG_LEVEL as Level) ?? (process.env.NODE_ENV === 'test' ? 'warn' : 'info')] ?? 20;

function write(level: Level, scope: string, msg: string, fields?: Record<string, unknown>) {
  if (LEVELS[level] < minLevel) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, scope, msg, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export const logger = (scope: string): Logger => ({
  debug: (m, f) => write('debug', scope, m, f),
  info: (m, f) => write('info', scope, m, f),
  warn: (m, f) => write('warn', scope, m, f),
  error: (m, f) => write('error', scope, m, f),
});

interface Series {
  count: number;
  sum: number;
  max: number;
}

/** Counters and timings keyed by name + labels. */
class Metrics {
  private counters = new Map<string, number>();
  private timings = new Map<string, Series>();

  private key(name: string, labels?: Record<string, string>) {
    if (!labels) return name;
    return `${name}{${Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(',')}}`;
  }

  inc(name: string, labels?: Record<string, string>, by = 1) {
    const k = this.key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }

  observe(name: string, ms: number, labels?: Record<string, string>) {
    const k = this.key(name, labels);
    const s = this.timings.get(k) ?? { count: 0, sum: 0, max: 0 };
    s.count += 1;
    s.sum += ms;
    s.max = Math.max(s.max, ms);
    this.timings.set(k, s);
  }

  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      timings: Object.fromEntries([...this.timings].map(([k, s]) => [k, { count: s.count, avgMs: Math.round(s.sum / s.count), maxMs: Math.round(s.max) }])),
    };
  }

  reset() {
    this.counters.clear();
    this.timings.clear();
  }
}

export const metrics = new Metrics();
