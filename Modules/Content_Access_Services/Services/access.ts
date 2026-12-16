// Content access decisions: is this person allowed to watch this episode
// (access rule / subscription / grant), and does a provider hold an active,
// in-territory streaming license for it right now?
import type { Request } from 'express';
import { env } from '../../../config/env';
import { entitledSubscription } from '../../Subscription_Services';
import {
  ContentAccessGrant,
  ContentAccessRule,
  ContentLicense,
  type AccessType,
  type IContentLicense,
  type IContentProvider,
} from '../Models';

export type DenyReason =
  | 'NO_ACCESS_RULE'
  | 'NOT_YET_AVAILABLE'
  | 'NO_LONGER_AVAILABLE'
  | 'SUBSCRIPTION_REQUIRED'
  | 'PURCHASE_REQUIRED'
  | 'RESTRICTED';

export type AccessDecision =
  | { allowed: true; accessType: AccessType; ruleId: string | null; grantId: string | null; subscriptionId: string | null; minimumPlanId: string | null }
  | { allowed: false; reason: DenyReason; accessType: AccessType | null; minimumPlanId: string | null; message: string };

const MESSAGES: Record<DenyReason, string> = {
  NO_ACCESS_RULE: 'This episode is not open for viewing yet.',
  NOT_YET_AVAILABLE: 'This episode is not available yet.',
  NO_LONGER_AVAILABLE: 'This episode is no longer available.',
  SUBSCRIPTION_REQUIRED: 'This episode needs a Mangawy Premium subscription.',
  PURCHASE_REQUIRED: 'This episode needs to be purchased.',
  RESTRICTED: 'This episode is restricted.',
};

const deny = (reason: DenyReason, accessType: AccessType | null = null, minimumPlanId: string | null = null): AccessDecision => ({
  allowed: false,
  reason,
  accessType,
  minimumPlanId,
  message: MESSAGES[reason],
});

/** Episode rules override title rules. */
export async function evaluateAccess(userId: string, episodeId: string, animeId: string, now = new Date()): Promise<AccessDecision> {
  const targets = [
    { content_type: 'EPISODE' as const, content_id: episodeId },
    { content_type: 'ANIME' as const, content_id: animeId },
  ];
  const [rules, grant] = await Promise.all([
    ContentAccessRule.find({ $or: targets, is_active: true }).sort({ updated_at: -1 }).lean(),
    ContentAccessGrant.findOne({ user_id: userId, $or: targets, starts_at: { $lte: now }, $and: [{ $or: [{ expires_at: null }, { expires_at: { $gt: now } }] }] }).lean(),
  ]);
  const rule = rules.find((r) => r.content_type === 'EPISODE') ?? rules.find((r) => r.content_type === 'ANIME');
  if (!rule) return grant ? { allowed: true, accessType: 'RESTRICTED', ruleId: null, grantId: grant._id, subscriptionId: null, minimumPlanId: null } : deny('NO_ACCESS_RULE');
  if (rule.available_from && rule.available_from > now) return deny('NOT_YET_AVAILABLE', rule.access_type);
  if (rule.available_until && rule.available_until <= now) return deny('NO_LONGER_AVAILABLE', rule.access_type);

  const ok = (extra: { grantId?: string | null; subscriptionId?: string | null } = {}): AccessDecision => ({
    allowed: true,
    accessType: rule.access_type,
    ruleId: rule._id,
    grantId: extra.grantId ?? null,
    subscriptionId: extra.subscriptionId ?? null,
    minimumPlanId: rule.minimum_plan_id,
  });

  if (grant) return ok({ grantId: grant._id });
  switch (rule.access_type) {
    case 'FREE':
      return ok();
    case 'PREMIUM': {
      const sub = await entitledSubscription(userId, rule.minimum_plan_id, now);
      return sub ? ok({ subscriptionId: sub._id }) : deny('SUBSCRIPTION_REQUIRED', 'PREMIUM', rule.minimum_plan_id);
    }
    case 'PURCHASE':
      return deny('PURCHASE_REQUIRED', 'PURCHASE');
    default:
      return deny('RESTRICTED', 'RESTRICTED');
  }
}

export type LicenseProblem = 'AGREEMENT_MISSING' | 'AGREEMENT_EXPIRED' | 'AGREEMENT_SCOPE' | 'NO_LICENSE' | 'LICENSE_NOT_STARTED' | 'LICENSE_EXPIRED' | 'TERRITORY' | 'COUNTRY_UNKNOWN';

export type LicenseCheck = { ok: true; license: IContentLicense } | { ok: false; problem: LicenseProblem };

const covers = (territories: string[], country: string | null) => territories.includes('WW') || (!!country && territories.includes(country));

/** Is the provider's distribution agreement verified, current and covering commercial streaming here? */
export function agreementProblem(p: IContentProvider, country: string | null, now = new Date()): LicenseProblem | null {
  const a = p.agreement;
  if (!a || !a.verified_at || !a.reference) return 'AGREEMENT_MISSING';
  if (a.starts_at > now || a.expires_at <= now) return 'AGREEMENT_EXPIRED';
  if (!a.commercial_use || !a.distribution_types.includes('STREAMING')) return 'AGREEMENT_SCOPE';
  if (!covers(a.territories, country)) return country ? 'TERRITORY' : 'COUNTRY_UNKNOWN';
  return null;
}

/**
 * The active STREAMING license from `provider` covering this episode (or its
 * title) in `country` now. Licenses past their end date are marked EXPIRED.
 */
export async function licenseFor(provider: IContentProvider, episodeId: string, animeId: string, country: string | null, now = new Date()): Promise<LicenseCheck> {
  const agreement = agreementProblem(provider, country, now);
  if (agreement) return { ok: false, problem: agreement };
  const licenses = await ContentLicense.find({
    provider_id: provider._id,
    distribution_type: 'STREAMING',
    status: 'ACTIVE',
    $or: [
      { content_type: 'EPISODE', content_id: episodeId },
      { content_type: 'ANIME', content_id: animeId },
    ],
  }).lean();
  if (!licenses.length) return { ok: false, problem: 'NO_LICENSE' };
  const expired = licenses.filter((l) => l.ends_at <= now).map((l) => l._id);
  if (expired.length) await ContentLicense.updateMany({ _id: { $in: expired } }, { status: 'EXPIRED' });
  const current = licenses.filter((l) => l.ends_at > now);
  if (!current.length) return { ok: false, problem: 'LICENSE_EXPIRED' };
  const started = current.filter((l) => l.starts_at <= now);
  if (!started.length) return { ok: false, problem: 'LICENSE_NOT_STARTED' };
  const inTerritory = started.filter((l) => covers(l.territory_codes, country));
  if (!inTerritory.length) return { ok: false, problem: country ? 'TERRITORY' : 'COUNTRY_UNKNOWN' };
  // Prefer episode-level licenses, then the one lasting longest.
  inTerritory.sort((a, b) => (a.content_type === 'EPISODE' ? -1 : 0) - (b.content_type === 'EPISODE' ? -1 : 0) || b.ends_at.getTime() - a.ends_at.getTime());
  return { ok: true, license: inTerritory[0]! };
}

/** Viewer country from the trusted geo header (set by Cloudflare / the CDN), else the dev default. */
export function countryOf(req: Request): string | null {
  const raw = String(req.get(env.streaming.countryHeader) ?? '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(raw) && !['XX', 'T1'].includes(raw)) return raw;
  return env.streaming.defaultCountry || null;
}
