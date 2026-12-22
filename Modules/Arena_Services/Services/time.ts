// Days, weeks and seasons in Egypt's time, whatever zone the server runs in.
const ZONE = 'Africa/Cairo';
const DAY_MS = 86_400_000;
const parts = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });

function local(at: Date) {
  const p = Object.fromEntries(parts.formatToParts(at).map((x) => [x.type, Number(x.value)])) as Record<string, number>;
  return { y: p.year!, m: p.month!, d: p.day!, asUtc: Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) };
}
/** Midnight in Egypt on this date (month 1–12; days may run over the month's end). */
function midnight(y: number, m: number, d: number) {
  const wall = Date.UTC(y, m - 1, d);
  // Two steps, because the clock may change that night.
  let t = wall;
  for (let i = 0; i < 2; i++) t = wall - (local(new Date(t)).asUtc - Math.floor(t / 1000) * 1000);
  return new Date(t);
}

export function dayKey(at: Date) {
  const { y, m, d } = local(at);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export interface Period {
  key: string;
  start: Date;
  /** Exclusive. */
  end: Date;
}

export function dayOf(at: Date): Period {
  const { y, m, d } = local(at);
  return { key: dayKey(at), start: midnight(y, m, d), end: midnight(y, m, d + 1) };
}

/** Monday to Sunday. `back`: this many weeks earlier. */
export function weekOf(at: Date, back = 0): Period {
  const { y, m, d } = local(at);
  const monday = d - ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) - back * 7;
  const start = midnight(y, m, monday);
  return { key: dayKey(start), start, end: midnight(y, m, monday + 7) };
}

export type SeasonName = 'winter' | 'spring' | 'summer' | 'autumn';
/** Winter = Dec–Feb, spring = Mar–May… named after the year it starts in. */
export function seasonOf(at: Date): Period & { name: SeasonName } {
  const { y, m } = local(at);
  const name: SeasonName = m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 8 ? 'summer' : 'autumn';
  const month = { winter: 12, spring: 3, summer: 6, autumn: 9 }[name];
  const year = name === 'winter' && m !== 12 ? y - 1 : y;
  return { name, key: `${name}-${year}`, start: midnight(year, month, 1), end: midnight(year, month + 3, 1) };
}

/** Days in a row, from day keys. The current run may end yesterday: today is still open. */
export function streakOf(days: string[], today: string) {
  const n = (k: string) => Math.round(Date.parse(`${k}T00:00:00Z`) / DAY_MS);
  const sorted = [...new Set(days)].map(n).sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  let last = -10;
  for (const d of sorted) {
    run = d === last + 1 ? run + 1 : 1;
    last = d;
    best = Math.max(best, run);
  }
  const t = n(today);
  return { current: last >= t - 1 ? run : 0, best, today: last === t };
}
