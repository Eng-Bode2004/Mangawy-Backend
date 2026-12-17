import { isIP } from 'node:net';
import type { Request } from 'express';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';
import { AdminIpRule } from '../Models';

/**
 * What the backend received about the caller's address, so an admin can see why
 * "your IP" is wrong (TRUST_PROXY missing, or the proxy uses another header).
 */
export function networkInfo(req: Request) {
  const h = (name: string) => req.get(name)?.slice(0, 300) ?? null;
  return {
    trustProxy: env.trustProxy,
    socketIp: req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? null,
    headers: {
      'x-forwarded-for': h('x-forwarded-for'),
      'x-real-ip': h('x-real-ip'),
      forwarded: h('forwarded'),
      'cf-connecting-ip': h('cf-connecting-ip'),
      'true-client-ip': h('true-client-ip'),
    },
  };
}

/** The caller's IP as Mangawy sees it (needs TRUST_PROXY behind a proxy or load balancer). */
export const clientIp = (req: Request) => (req.ip ?? '').replace(/^::ffff:/, '') || null;

/** Normalises an entry: trims, lower-cases IPv6, checks IPv4 CIDR. Returns null when it is not valid. */
export function normaliseRule(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  const [addr, bits, extra] = value.split('/');
  if (extra !== undefined || !addr) return null;
  const kind = isIP(addr);
  if (!kind) return null;
  if (bits === undefined) return addr;
  if (kind !== 4 || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) return null;
  return `${addr}/${Number(bits)}`;
}

const v4 = (ip: string) => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;

/** Does this IP match one entry (exact address, or inside an IPv4 CIDR range)? */
export function ruleMatches(rule: string, ip: string): boolean {
  const addr = ip.replace(/^::ffff:/, '').toLowerCase();
  const [base, bits] = rule.split('/');
  if (bits === undefined) return base === addr;
  if (isIP(addr) !== 4) return false;
  const n = Number(bits);
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return (v4(base!) & mask) === (v4(addr) & mask);
}

// The list is read on every admin request: keep it in memory for a short time.
let cache: { rules: string[]; at: number } | null = null;
const CACHE_MS = 15_000;

export async function allowedRules(): Promise<string[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rules;
  const rules = (await AdminIpRule.find({}, { value: 1 }).lean()).map((r) => r.value);
  cache = { rules, at: Date.now() };
  return rules;
}

export const forgetCachedRules = () => {
  cache = null;
};

/** An empty list (or the ADMIN_IP_ALLOWLIST_OFF switch) means every IP may use the admin dashboard. */
export async function isAdminIpAllowed(ip: string | null): Promise<boolean> {
  if (env.adminIpAllowlistOff) return true;
  const rules = await allowedRules();
  if (!rules.length) return true;
  return !!ip && rules.some((r) => ruleMatches(r, ip));
}

export async function assertAdminIpAllowed(req: Request) {
  const ip = clientIp(req);
  if (await isAdminIpAllowed(ip)) return;
  throw new AppError('FORBIDDEN', `The admin dashboard can't be used from this network (${ip ?? 'unknown IP'}).`, {
    details: { reason: 'ADMIN_IP_NOT_ALLOWED', ip },
  });
}

export async function listRules() {
  const rows = await AdminIpRule.find().sort({ created_at: 1 }).lean();
  return rows.map((r) => ({ id: r._id, value: r.value, label: r.label, createdAt: r.created_at }));
}

/**
 * Replaces the whole list. Refuses a list that would lock out the admin who is
 * saving it: their current IP must be in it (unless the list is empty).
 */
export async function replaceRules(entries: { value: string; label?: string | null }[], ip: string | null, actorId: string) {
  const seen = new Set<string>();
  const clean: { value: string; label: string | null }[] = [];
  for (const [i, e] of entries.entries()) {
    const value = normaliseRule(e.value);
    if (!value) throw new AppError('VALIDATION_FAILED', `“${e.value}” is not an IP address (use e.g. 41.33.12.7 or 41.33.12.0/24).`, { field: `ips.${i}.value` });
    if (seen.has(value)) continue;
    seen.add(value);
    clean.push({ value, label: e.label?.trim() || null });
  }
  if (clean.length && !(ip && clean.some((c) => ruleMatches(c.value, ip)))) {
    throw new AppError('VALIDATION_FAILED', `Your current IP (${ip ?? 'unknown'}) is not in the list. Add it first, or you would lock yourself out of the admin dashboard.`, {
      field: 'ips',
      details: { reason: 'WOULD_LOCK_OUT', ip },
    });
  }
  await AdminIpRule.deleteMany({});
  if (clean.length) await AdminIpRule.insertMany(clean.map((c) => ({ ...c, created_by: actorId })));
  forgetCachedRules();
  return listRules();
}
