// Administration of providers, agreements, licenses, assets, subtitles,
// access rules, grants, ID mappings and plans.
import { AppError, notFound } from '../../../common/errors';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { ApplicationError } from '../../Audit_Services';
import { ExternalContentId, ExternalSource, MAPPED_CONTENT_TYPES } from '../../Integrations_Services/Models';
import { PlanFeature, Subscription, SubscriptionPlan } from '../../Subscription_Services';
import { User } from '../../Identity_Services/Models';
import {
  ContentAccessGrant,
  ContentAccessRule,
  ContentLicense,
  ContentProvider,
  StreamingAsset,
  Subtitle,
  type ContentType,
  type IContentProvider,
  type ProviderAgreement,
  type ProviderConfiguration,
} from '../Models';
import { agreementProblem } from './access';
import { adapterFor, checkProviderHealth, clearStreamingCaches, providerRuntime, resetProviderRuntime } from './engine';
import { assetUrl } from './providers/licensedOrigin';

// ── Providers ────────────────────────────────────────────────────────────

function describeProvider(p: IContentProvider, counts: { assets: number; licenses: number }) {
  const adapter = adapterFor(p.adapter);
  const agreementIssue = agreementProblem(p, 'WW');
  return {
    id: p._id,
    name: p.name,
    providerType: p.provider_type,
    adapter: p.adapter,
    isActive: p.is_active,
    websiteUrl: p.website_url,
    contactEmail: p.contact_email,
    agreement: p.agreement,
    // TERRITORY just means "not worldwide" here; it is fine.
    agreementStatus: !agreementIssue || agreementIssue === 'TERRITORY' ? 'VERIFIED' : agreementIssue,
    configuration: p.configuration,
    configurationProblems: adapter.validateConfig(p),
    capabilities: adapter.capabilities(p),
    timeoutMs: p.timeout_ms,
    maxConcurrency: p.max_concurrency,
    priority: p.priority,
    health: p.health,
    runtime: providerRuntime(p),
    assets: counts.assets,
    activeLicenses: counts.licenses,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

export async function listProviders() {
  const providers = await ContentProvider.find().sort({ name: 1 }).lean();
  const [assets, licenses] = await Promise.all([
    StreamingAsset.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$provider_id', n: { $sum: 1 } } }]),
    ContentLicense.aggregate<{ _id: string; n: number }>([{ $match: { status: 'ACTIVE', ends_at: { $gt: new Date() } } }, { $group: { _id: '$provider_id', n: { $sum: 1 } } }]),
  ]);
  const a = new Map(assets.map((x) => [x._id, x.n]));
  const l = new Map(licenses.map((x) => [x._id, x.n]));
  return providers.map((p) => describeProvider(p, { assets: a.get(p._id) ?? 0, licenses: l.get(p._id) ?? 0 }));
}

export async function getProvider(id: string) {
  const p = await ContentProvider.findById(id).lean();
  if (!p) throw notFound('Content provider');
  const [assets, licenses] = await Promise.all([StreamingAsset.countDocuments({ provider_id: id }), ContentLicense.countDocuments({ provider_id: id, status: 'ACTIVE', ends_at: { $gt: new Date() } })]);
  return describeProvider(p, { assets, licenses });
}

export interface ProviderInput {
  name: string;
  provider_type: IContentProvider['provider_type'];
  adapter: IContentProvider['adapter'];
  website_url?: string | null;
  contact_email?: string | null;
  configuration?: ProviderConfiguration;
  timeout_ms?: number;
  max_concurrency?: number;
  priority?: number;
}

export async function createProvider(input: ProviderInput) {
  // Every content provider gets an external source, so its catalogue IDs can be mapped.
  const source = await ExternalSource.findOneAndUpdate(
    { name: `provider:${input.name}` },
    { $setOnInsert: { name: `provider:${input.name}`, source_type: 'CONTENT', base_url: input.configuration?.origin_base_url ?? input.website_url ?? 'https://mangawy.app', configuration: {}, is_active: true } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  const p = await ContentProvider.create({ ...input, is_active: false, external_source_id: source._id });
  return getProvider(p._id);
}

export async function updateProvider(id: string, input: Partial<ProviderInput>) {
  const p = await ContentProvider.findById(id);
  if (!p) throw notFound('Content provider');
  const before = p.toObject();
  p.set(input);
  if (p.is_active) {
    const problems = adapterFor(p.adapter).validateConfig(p.toObject());
    if (problems.length) throw new AppError('VALIDATION_FAILED', `Fix the configuration first: ${problems.join('; ')}`, { details: { problems } });
  }
  await p.save();
  resetProviderRuntime(p._id);
  return { before, after: await getProvider(p._id) };
}

export async function recordAgreement(id: string, input: Omit<ProviderAgreement, 'verified_at' | 'verified_by'>, adminId: string) {
  const p = await ContentProvider.findById(id);
  if (!p) throw notFound('Content provider');
  if (input.expires_at <= input.starts_at) throw new AppError('VALIDATION_FAILED', 'The agreement must end after it starts.', { field: 'expires_at' });
  const before = p.agreement;
  p.agreement = { ...input, verified_at: new Date(), verified_by: adminId };
  await p.save();
  // An agreement that no longer allows commercial streaming switches the provider off.
  const problem = agreementProblem(p.toObject(), 'WW');
  if (p.is_active && problem && problem !== 'TERRITORY') {
    p.is_active = false;
    await p.save();
  }
  clearStreamingCaches();
  return { before, after: await getProvider(p._id) };
}

export async function setProviderActive(id: string, active: boolean) {
  const p = await ContentProvider.findById(id);
  if (!p) throw notFound('Content provider');
  if (active) {
    const problem = agreementProblem(p.toObject(), 'WW');
    if (problem && problem !== 'TERRITORY') {
      throw new AppError('FORBIDDEN', 'This provider has no verified, current distribution agreement covering commercial streaming. Record it first.', { details: { reason: problem } });
    }
    const problems = adapterFor(p.adapter).validateConfig(p.toObject());
    if (problems.length) throw new AppError('VALIDATION_FAILED', `Fix the configuration first: ${problems.join('; ')}`, { details: { problems } });
  }
  p.is_active = active;
  await p.save();
  resetProviderRuntime(p._id);
  clearStreamingCaches();
  const health = active ? await checkProviderHealth(p._id) : null;
  return { provider: await getProvider(p._id), health };
}

export async function providerFailures(q: { providerId?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = { service_name: 'streaming' };
  if (q.providerId) filter['metadata.provider_id'] = q.providerId;
  const [total, rows] = await Promise.all([ApplicationError.countDocuments(filter), ApplicationError.find(filter).sort({ occurred_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean()]);
  return {
    items: rows.map((r) => ({ id: r._id, code: r.error_code, message: r.message, providerId: r.metadata?.provider_id ?? null, providerName: r.metadata?.provider_name ?? null, operation: r.metadata?.op ?? null, assetId: r.metadata?.asset_id ?? null, episodeId: r.metadata?.episode_id ?? null, occurredAt: r.occurred_at })),
    page: q.page,
    limit: q.limit,
    total,
  };
}

// ── Licenses ─────────────────────────────────────────────────────────────

async function assertContent(type: ContentType, id: string) {
  const exists = type === 'ANIME' ? await Anime.exists({ _id: id }) : type === 'EPISODE' ? await AnimeEpisode.exists({ _id: id }) : null;
  if (type !== 'ANIME' && type !== 'EPISODE') throw new AppError('VALIDATION_FAILED', 'Only ANIME and EPISODE licenses exist until the manga module ships.', { field: 'content_type' });
  if (!exists) throw new AppError('VALIDATION_FAILED', `No ${type.toLowerCase()} with that id.`, { field: 'content_id' });
}

export interface LicenseInput {
  provider_id: string;
  content_type: ContentType;
  content_id: string;
  territory_codes: string[];
  distribution_type: 'STREAMING' | 'DOWNLOAD' | 'READING';
  starts_at: Date;
  ends_at: Date;
  license_reference: string;
  status?: 'PENDING' | 'ACTIVE';
}

export async function createLicense(input: LicenseInput) {
  if (!(await ContentProvider.exists({ _id: input.provider_id }))) throw new AppError('VALIDATION_FAILED', 'Unknown provider.', { field: 'provider_id' });
  await assertContent(input.content_type, input.content_id);
  if (input.ends_at <= input.starts_at) throw new AppError('VALIDATION_FAILED', 'The license must end after it starts.', { field: 'ends_at' });
  const l = await ContentLicense.create({ ...input, status: input.status ?? 'ACTIVE' });
  clearStreamingCaches();
  return l.toObject();
}

export async function updateLicense(id: string, input: Partial<Omit<LicenseInput, 'provider_id' | 'content_type' | 'content_id' | 'status'>> & { status?: 'PENDING' | 'ACTIVE' | 'EXPIRED' | 'REVOKED' }) {
  const l = await ContentLicense.findById(id);
  if (!l) throw notFound('License');
  const before = l.toObject();
  l.set(input);
  if (l.ends_at <= l.starts_at) throw new AppError('VALIDATION_FAILED', 'The license must end after it starts.', { field: 'ends_at' });
  await l.save();
  clearStreamingCaches();
  return { before, after: l.toObject() };
}

export async function listLicenses(q: { providerId?: string; contentId?: string; status?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.providerId) filter.provider_id = q.providerId;
  if (q.contentId) filter.content_id = q.contentId;
  if (q.status) filter.status = q.status;
  const [total, rows] = await Promise.all([ContentLicense.countDocuments(filter), ContentLicense.find(filter).sort({ ends_at: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean()]);
  const providers = new Map((await ContentProvider.find({ _id: { $in: rows.map((r) => r.provider_id) } }, { name: 1 }).lean()).map((p) => [p._id, p.name]));
  const now = Date.now();
  return {
    items: rows.map((r) => ({ ...r, providerName: providers.get(r.provider_id) ?? null, daysLeft: Math.ceil((r.ends_at.getTime() - now) / 86_400_000) })),
    page: q.page,
    limit: q.limit,
    total,
  };
}

/** Per-episode coverage of one title: assets, licenses, access rules. */
export async function licensingStatus(animeId: string) {
  const anime = await Anime.findById(animeId).lean();
  if (!anime) throw notFound('Anime');
  const episodes = await AnimeEpisode.find({ anime_id: animeId }).sort({ episode_number: 1 }).lean();
  const ids = episodes.map((e) => e._id);
  const [assets, licenses, rules, providers] = await Promise.all([
    StreamingAsset.find({ episode_id: { $in: ids } }).lean(),
    ContentLicense.find({ $or: [{ content_type: 'ANIME', content_id: animeId }, { content_type: 'EPISODE', content_id: { $in: ids } }] }).lean(),
    ContentAccessRule.find({ $or: [{ content_type: 'ANIME', content_id: animeId }, { content_type: 'EPISODE', content_id: { $in: ids } }] }).lean(),
    ContentProvider.find().lean(),
  ]);
  const prov = new Map(providers.map((p) => [p._id, p]));
  const now = new Date();
  const live = (l: (typeof licenses)[number]) => l.status === 'ACTIVE' && l.starts_at <= now && l.ends_at > now && l.distribution_type === 'STREAMING';
  return {
    anime: { id: anime._id, title: anime.title, isPublished: anime.is_published },
    titleLicenses: licenses.filter((l) => l.content_type === 'ANIME'),
    titleRule: rules.find((r) => r.content_type === 'ANIME' && r.is_active) ?? null,
    episodes: episodes.map((e) => {
      const epAssets = assets.filter((a) => a.episode_id === e._id);
      const epLicenses = licenses.filter((l) => l.content_type === 'EPISODE' && l.content_id === e._id);
      const playable = epAssets.filter((a) => {
        const p = prov.get(a.provider_id);
        return a.is_active && p?.is_active && licenses.some((l) => l.provider_id === a.provider_id && live(l) && (l.content_id === e._id || l.content_id === animeId));
      });
      return {
        id: e._id,
        number: e.episode_number,
        title: e.title,
        isPublished: e.is_published,
        rule: rules.find((r) => r.content_type === 'EPISODE' && r.content_id === e._id && r.is_active) ?? null,
        licenses: epLicenses,
        assets: epAssets.map((a) => ({ id: a._id, providerId: a.provider_id, providerName: prov.get(a.provider_id)?.name ?? null, protocol: a.protocol, isActive: a.is_active, availability: a.availability, languages: a.audio_languages, qualities: a.qualities.map((q) => q.label) })),
        playableSources: playable.length,
      };
    }),
  };
}

// ── Streaming assets and subtitles ───────────────────────────────────────

export async function listAssets(episodeId: string) {
  const [assets, subtitles] = await Promise.all([StreamingAsset.find({ episode_id: episodeId }).lean(), Subtitle.find({ episode_id: episodeId }).lean()]);
  return { assets, subtitles };
}

export async function createExternalAsset(input: { episode_id: string; provider_id: string; external_asset_reference: string; protocol: 'HLS' | 'DASH' | 'MP4' | 'EMBED'; language_code: string; resolution?: string | null; priority?: number }) {
  const [p, ep] = await Promise.all([ContentProvider.findById(input.provider_id).lean(), AnimeEpisode.exists({ _id: input.episode_id })]);
  if (!p) throw new AppError('VALIDATION_FAILED', 'Unknown provider.', { field: 'provider_id' });
  if (!ep) throw new AppError('VALIDATION_FAILED', 'Unknown episode.', { field: 'episode_id' });
  if (p.adapter === 'MANGAWY_STORAGE') throw new AppError('VALIDATION_FAILED', 'Files for Mangawy storage are added with the ingest command, not by reference.', { field: 'provider_id' });
  if ((p.adapter === 'PARTNER_EMBED') !== (input.protocol === 'EMBED')) {
    throw new AppError('VALIDATION_FAILED', p.adapter === 'PARTNER_EMBED' ? 'Official embed partners only take EMBED assets.' : 'EMBED assets belong to an official embed partner.', { field: 'protocol' });
  }
  try {
    assetUrl(p, input.external_asset_reference);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', (e as Error).message, { field: 'external_asset_reference' });
  }
  const a = await StreamingAsset.create({ ...input, language_code: input.language_code.toLowerCase(), audio_languages: [input.language_code.toLowerCase()], is_active: true });
  clearStreamingCaches();
  return a.toObject();
}

export async function updateAsset(id: string, input: { is_active?: boolean; priority?: number }) {
  const a = await StreamingAsset.findById(id);
  if (!a) throw notFound('Streaming asset');
  const before = a.toObject();
  a.set(input);
  if (input.is_active) {
    a.availability = 'UNKNOWN';
    a.consecutive_failures = 0;
  }
  await a.save();
  clearStreamingCaches();
  return { before, after: a.toObject() };
}

export async function deleteSubtitle(id: string) {
  const s = await Subtitle.findByIdAndDelete(id).lean();
  if (!s) throw notFound('Subtitle');
  return s;
}

// ── Access rules and grants ──────────────────────────────────────────────

export async function listRules(contentId?: string) {
  return ContentAccessRule.find(contentId ? { content_id: contentId } : {}).sort({ updated_at: -1 }).limit(500).lean();
}

export async function createRule(input: { content_type: ContentType; content_id: string; access_type: 'FREE' | 'PREMIUM' | 'PURCHASE' | 'RESTRICTED'; minimum_plan_id?: string | null; available_from?: Date | null; available_until?: Date | null }) {
  await assertContent(input.content_type, input.content_id);
  if (input.minimum_plan_id && !(await SubscriptionPlan.exists({ _id: input.minimum_plan_id }))) throw new AppError('VALIDATION_FAILED', 'Unknown plan.', { field: 'minimum_plan_id' });
  // One active rule per content: the new one replaces the old.
  await ContentAccessRule.updateMany({ content_type: input.content_type, content_id: input.content_id, is_active: true }, { is_active: false });
  const r = await ContentAccessRule.create({ ...input, is_active: true });
  return r.toObject();
}

export async function updateRule(id: string, input: { is_active?: boolean; available_from?: Date | null; available_until?: Date | null; minimum_plan_id?: string | null }) {
  const r = await ContentAccessRule.findById(id);
  if (!r) throw notFound('Access rule');
  const before = r.toObject();
  r.set(input);
  await r.save();
  return { before, after: r.toObject() };
}

export async function createGrant(input: { user_id: string; content_type: ContentType; content_id: string; grant_type: 'PURCHASE' | 'PROMOTION' | 'ADMIN' | 'SUBSCRIPTION'; expires_at?: Date | null }) {
  if (!(await User.exists({ _id: input.user_id }))) throw new AppError('VALIDATION_FAILED', 'Unknown user.', { field: 'user_id' });
  await assertContent(input.content_type, input.content_id);
  return (await ContentAccessGrant.create({ ...input, starts_at: new Date() })).toObject();
}

export async function revokeGrant(id: string) {
  const g = await ContentAccessGrant.findByIdAndUpdate(id, { expires_at: new Date() }, { returnDocument: 'after' }).lean();
  if (!g) throw notFound('Grant');
  return g;
}

// ── Content ID mappings ──────────────────────────────────────────────────

export async function listMappings(q: { internalId?: string; sourceId?: string }) {
  const filter: Record<string, unknown> = {};
  if (q.internalId) filter.internal_content_id = q.internalId;
  if (q.sourceId) filter.source_id = q.sourceId;
  const [rows, sources] = await Promise.all([ExternalContentId.find(filter).sort({ created_at: -1 }).limit(500).lean(), ExternalSource.find().lean()]);
  const names = new Map(sources.map((s) => [s._id, s.name]));
  return { items: rows.map((r) => ({ ...r, sourceName: names.get(r.source_id) ?? null })), sources };
}

export async function createMapping(input: { source_id: string; content_type: (typeof MAPPED_CONTENT_TYPES)[number]; internal_content_id: string; external_id: string; external_url?: string | null }) {
  if (!(await ExternalSource.exists({ _id: input.source_id }))) throw new AppError('VALIDATION_FAILED', 'Unknown source.', { field: 'source_id' });
  if (input.content_type === 'ANIME' || input.content_type === 'EPISODE') await assertContent(input.content_type, input.internal_content_id);
  return (await ExternalContentId.create({ ...input, last_synced_at: null })).toObject();
}

export async function deleteMapping(id: string) {
  const m = await ExternalContentId.findByIdAndDelete(id).lean();
  if (!m) throw notFound('Mapping');
  return m;
}

// ── Plans and subscriptions (manual, until a payment provider is connected) ──

export async function listPlans() {
  const plans = await SubscriptionPlan.find().sort({ price_amount_minor: 1 }).lean();
  const features = await PlanFeature.find({ plan_id: { $in: plans.map((p) => p._id) } }).lean();
  return plans.map((p) => ({ ...p, features: Object.fromEntries(features.filter((f) => f.plan_id === p._id).map((f) => [f.feature_key as string, f.feature_value])) }));
}

export async function createPlan(input: { name: string; description?: string | null; billing_interval: 'MONTHLY' | 'QUARTERLY' | 'YEARLY'; price_amount_minor: number; currency_code: string; trial_days?: number; tier: number }) {
  const { tier, ...fields } = input;
  const plan = await SubscriptionPlan.create(fields);
  await PlanFeature.create({ plan_id: plan._id, feature_key: 'tier', feature_value: tier });
  return plan.toObject();
}

/** Complimentary/manual subscription (provider MANUAL). Paid ones come from the payment webhook. */
export async function grantSubscription(input: { user_id: string; plan_id: string; days: number }) {
  if (!(await User.exists({ _id: input.user_id }))) throw new AppError('VALIDATION_FAILED', 'Unknown user.', { field: 'user_id' });
  if (!(await SubscriptionPlan.exists({ _id: input.plan_id, is_active: true }))) throw new AppError('VALIDATION_FAILED', 'Unknown or inactive plan.', { field: 'plan_id' });
  const now = new Date();
  return (
    await Subscription.create({ user_id: input.user_id, plan_id: input.plan_id, status: 'ACTIVE', provider: 'MANUAL', starts_at: now, current_period_start: now, current_period_end: new Date(now.getTime() + input.days * 86_400_000) })
  ).toObject();
}

export async function cancelSubscription(id: string) {
  const s = await Subscription.findByIdAndUpdate(id, { status: 'CANCELLED', cancelled_at: new Date(), current_period_end: new Date() }, { returnDocument: 'after' }).lean();
  if (!s) throw notFound('Subscription');
  return s;
}
