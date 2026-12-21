// 6. Content Access module: who distributes what, where, until when, to whom.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId, whenString } from '../../Identity_Services/Models/shared';

export const CONTENT_PROVIDER_TYPES = ['STREAMING', 'PUBLISHER', 'DISTRIBUTOR', 'INTERNAL'] as const;
/** How the streaming engine reaches a provider's video. */
/** PARTNER_EMBED: the partner's own web player, shown inside Mangawy (official embed). */
export const PROVIDER_ADAPTERS = ['MANGAWY_STORAGE', 'LICENSED_ORIGIN', 'PARTNER_EMBED'] as const;
export type ProviderAdapterKey = (typeof PROVIDER_ADAPTERS)[number];
export const CONTENT_TYPES = ['ANIME', 'EPISODE', 'MANGA', 'VOLUME', 'CHAPTER'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];
export const DISTRIBUTION_TYPES = ['STREAMING', 'DOWNLOAD', 'READING'] as const;
export const LICENSE_STATUSES = ['PENDING', 'ACTIVE', 'EXPIRED', 'REVOKED'] as const;
export const ACCESS_TYPES = ['FREE', 'PREMIUM', 'PURCHASE', 'RESTRICTED'] as const;
export type AccessType = (typeof ACCESS_TYPES)[number];
export const GRANT_TYPES = ['PURCHASE', 'PROMOTION', 'ADMIN', 'SUBSCRIPTION'] as const;
/** EMBED: a partner's web player page, not a video file. */
export const STREAM_PROTOCOLS = ['HLS', 'DASH', 'MP4', 'EMBED', 'OTHER'] as const;
export type StreamProtocol = (typeof STREAM_PROTOCOLS)[number];
export const SUBTITLE_FORMATS = ['SRT', 'VTT', 'ASS'] as const;
export const STREAM_SESSION_STATUSES = ['ACTIVE', 'ENDED', 'EXPIRED', 'REVOKED'] as const;
export const HEALTH_STATUSES = ['UNKNOWN', 'HEALTHY', 'DEGRADED', 'DOWN'] as const;

export interface ProviderAgreement {
    /** Contract number / reference of the signed distribution agreement. */
    reference: string;
    /** ISO 3166-1 alpha-2 codes, or WW for worldwide. */
    territories: string[];
    distribution_types: (typeof DISTRIBUTION_TYPES)[number][];
    commercial_use: boolean;
    starts_at: Date;
    expires_at: Date;
    verified_at: Date;
    verified_by: string;
    notes: string | null;
}

export interface ProviderConfiguration {
    /** LICENSED_ORIGIN: HTTPS base the provider serves manifests from. */
    origin_base_url?: string;
    /** Hosts playback and health URLs may point at (informational; no longer gates playback). */
    allowed_hosts?: string[];
    /** Optional URL checked by health checks. */
    health_url?: string;
    /** NONE, or HMAC_QUERY: append expires + token = HMAC-SHA256(secret, path:expires). */
    url_signing?: 'NONE' | 'HMAC_QUERY';
    /** Name of the environment variable holding the signing secret (never the secret itself). */
    secret_env?: string;
    /** Audio languages and protocols the provider delivers (capability reporting). */
    languages?: string[];
    protocols?: StreamProtocol[];
}

export interface IContentProvider {
    _id: string;
    name: string;
    provider_type: (typeof CONTENT_PROVIDER_TYPES)[number];
    website_url: string | null;
    contact_email: string | null;
    is_active: boolean;
    adapter: ProviderAdapterKey;
    agreement: ProviderAgreement | null;
    configuration: ProviderConfiguration;
    timeout_ms: number;
    max_concurrency: number;
    /** Higher wins when two sources are otherwise equal. */
    priority: number;
    health: { status: (typeof HEALTH_STATUSES)[number]; checked_at: Date | null; latency_ms: number | null; message: string | null };
    external_source_id: string | null;
    created_at: Date;
    updated_at: Date;
}

const agreementSchema = new Schema<ProviderAgreement>(
    {
        reference: { type: String, required: true, trim: true, maxlength: 255 },
        territories: { type: [String], required: true },
        distribution_types: { type: [String], enum: DISTRIBUTION_TYPES, required: true },
        commercial_use: { type: Boolean, required: true },
        starts_at: { type: Date, required: true },
        expires_at: { type: Date, required: true },
        verified_at: { type: Date, required: true },
        verified_by: { type: String, required: true },
        notes: { type: String, maxlength: 2000, default: null },
    },
    { _id: false },
);

/**
 * 6.1 content_providers. `agreement` stays on the model for record-keeping but
 * is no longer required by the playback path: a pasted link plays as soon as
 * the asset is active.
 */
const contentProviderSchema = new Schema<IContentProvider>(
    {
        _id: uuidId,
        name: { type: String, required: true, trim: true, maxlength: 255, unique: true },
        provider_type: { type: String, enum: CONTENT_PROVIDER_TYPES, required: true },
        website_url: { type: String, maxlength: 255, default: null },
        contact_email: { type: String, maxlength: 255, default: null },
        is_active: { type: Boolean, required: true, default: false },
        adapter: { type: String, enum: PROVIDER_ADAPTERS, required: true },
        agreement: { type: agreementSchema, default: null },
        configuration: { type: Schema.Types.Mixed, default: {} },
        timeout_ms: { type: Number, min: 500, max: 60_000, default: 5000 },
        max_concurrency: { type: Number, min: 1, max: 500, default: 20 },
        priority: { type: Number, min: 0, max: 100, default: 50 },
        health: {
            status: { type: String, enum: HEALTH_STATUSES, default: 'UNKNOWN' },
            checked_at: { type: Date, default: null },
            latency_ms: { type: Number, default: null },
            message: { type: String, maxlength: 500, default: null },
        },
        external_source_id: ref('ExternalSource', false),
    },
    tableOptions('content_providers'),
);
export const ContentProvider = model<IContentProvider>('ContentProvider', contentProviderSchema);

export interface IContentLicense {
    _id: string;
    provider_id: string;
    content_type: ContentType;
    content_id: string;
    territory_codes: string[];
    distribution_type: (typeof DISTRIBUTION_TYPES)[number];
    starts_at: Date;
    ends_at: Date;
    license_reference: string;
    status: (typeof LICENSE_STATUSES)[number];
    created_at: Date;
    updated_at: Date;
}

/** 6.2 content_licenses. content_id is checked in the service layer (it can point at several tables). */
const contentLicenseSchema = new Schema<IContentLicense>(
    {
        _id: uuidId,
        provider_id: ref('ContentProvider'),
        content_type: { type: String, enum: CONTENT_TYPES, required: true },
        content_id: { type: String, required: true },
        territory_codes: { type: [String], required: true, validate: (v: string[]) => v.length > 0 },
        distribution_type: { type: String, enum: DISTRIBUTION_TYPES, required: true },
        starts_at: { type: Date, required: true },
        ends_at: { type: Date, required: true },
        license_reference: { type: String, required: true, trim: true, maxlength: 255 },
        status: { type: String, enum: LICENSE_STATUSES, required: true, default: 'PENDING' },
    },
    tableOptions('content_licenses'),
);
contentLicenseSchema.index({ content_type: 1, content_id: 1, status: 1 });
contentLicenseSchema.index({ status: 1, ends_at: 1 });
export const ContentLicense = model<IContentLicense>('ContentLicense', contentLicenseSchema);

export interface IContentAccessRule {
    _id: string;
    content_type: ContentType;
    content_id: string;
    access_type: AccessType;
    minimum_plan_id: string | null;
    available_from: Date | null;
    available_until: Date | null;
    is_active: boolean;
    created_at: Date;
    updated_at: Date;
}

/** 6.3 content_access_rules */
const accessRuleSchema = new Schema<IContentAccessRule>(
    {
        _id: uuidId,
        content_type: { type: String, enum: CONTENT_TYPES, required: true },
        content_id: { type: String, required: true },
        access_type: { type: String, enum: ACCESS_TYPES, required: true },
        minimum_plan_id: ref('SubscriptionPlan', false),
        available_from: { type: Date, default: null },
        available_until: { type: Date, default: null },
        is_active: { type: Boolean, required: true, default: true },
    },
    tableOptions('content_access_rules'),
);
accessRuleSchema.index({ content_type: 1, content_id: 1, is_active: 1 });
export const ContentAccessRule = model<IContentAccessRule>('ContentAccessRule', accessRuleSchema);

export interface IContentAccessGrant {
    _id: string;
    user_id: string;
    content_type: ContentType;
    content_id: string;
    grant_type: (typeof GRANT_TYPES)[number];
    starts_at: Date;
    expires_at: Date | null;
    created_at: Date;
}

/** 6.4 content_access_grants */
const accessGrantSchema = new Schema<IContentAccessGrant>(
    {
        _id: uuidId,
        user_id: ref('User'),
        content_type: { type: String, enum: CONTENT_TYPES, required: true },
        content_id: { type: String, required: true },
        grant_type: { type: String, enum: GRANT_TYPES, required: true },
        starts_at: { type: Date, required: true, default: () => new Date() },
        expires_at: { type: Date, default: null },
    },
    tableOptions('content_access_grants', 'created'),
);
accessGrantSchema.index({ user_id: 1, content_type: 1, content_id: 1 });
export const ContentAccessGrant = model<IContentAccessGrant>('ContentAccessGrant', accessGrantSchema);

export interface QualityLevel {
    label: string;
    height: number | null;
    width: number | null;
    bandwidth: number | null;
}

export interface IStreamingAsset {
    _id: string;
    episode_id: string;
    provider_id: string;
    media_asset_id: string | null;
    external_asset_reference: string | null;
    protocol: StreamProtocol;
    resolution: string | null;
    language_code: string;
    is_active: boolean;
    /** Renditions found when the package was probed. */
    qualities: QualityLevel[];
    /** Every audio language inside the package (language_code is the primary one). */
    audio_languages: string[];
    availability: 'UNKNOWN' | 'AVAILABLE' | 'UNAVAILABLE';
    last_checked_at: Date | null;
    consecutive_failures: number;
    priority: number;
    /** Official embeds only: the last check of the partner's page and who it lets show the player. Informational. */
    embed_check: IEmbedCheck | null;
    created_at: Date;
}

export const EMBED_STATUSES = ['AUTHORIZED', 'AWAITING_PARTNER', 'NOT_EMBEDDABLE', 'UNREACHABLE', 'INVALID_PAGE'] as const;
export type EmbedStatus = (typeof EMBED_STATUSES)[number];

export interface IEmbedCheck {
    checked_at: Date;
    /** What the partner's page answered (null when it could not be reached). */
    http_status: number | null;
    /** The link opens an HTML player page (null: the page could not be read). */
    url_valid: boolean | null;
    /** Where the partner states who may show its player. */
    policy_source: 'CSP' | 'X_FRAME_OPTIONS' | 'NONE' | null;
    /** The partner's allowed sites, as it states them ('*' = any site, empty = none). */
    allowed_domains: string[];
    /** Mangawy's website address in each configured environment, and whether the partner allows it. */
    origins: { environment: string; origin: string; allowed: boolean }[];
    status: EmbedStatus;
    message: string | null;
}

/** 6.5 streaming_assets (+ probe results and availability tracking). */
const streamingAssetSchema = new Schema<IStreamingAsset>(
    {
        _id: uuidId,
        episode_id: ref('AnimeEpisode'),
        provider_id: ref('ContentProvider'),
        // Unique (partial) index below; no plain index.
        media_asset_id: { type: String, ref: 'MediaAsset', default: null },
        // Path + query of the source URL (or a full URL for pasted links); signed links carry long tokens.
        external_asset_reference: { type: String, maxlength: 2048, default: null },
        protocol: { type: String, enum: STREAM_PROTOCOLS, required: true },
        resolution: { type: String, maxlength: 20, default: null },
        language_code: { type: String, required: true, lowercase: true, maxlength: 10 },
        is_active: { type: Boolean, required: true, default: true },
        qualities: {
            type: [{ _id: false, label: String, height: Number, width: Number, bandwidth: Number }],
            default: [],
        },
        audio_languages: { type: [String], default: [] },
        availability: { type: String, enum: ['UNKNOWN', 'AVAILABLE', 'UNAVAILABLE'], default: 'UNKNOWN' },
        last_checked_at: { type: Date, default: null },
        consecutive_failures: { type: Number, default: 0 },
        priority: { type: Number, min: 0, max: 100, default: 50 },
        embed_check: {
            type: new Schema<IEmbedCheck>(
                {
                    checked_at: { type: Date, required: true },
                    http_status: { type: Number, default: null },
                    url_valid: { type: Boolean, default: null },
                    policy_source: { type: String, enum: ['CSP', 'X_FRAME_OPTIONS', 'NONE', null], default: null },
                    allowed_domains: { type: [String], default: [] },
                    origins: { type: [{ _id: false, environment: String, origin: String, allowed: Boolean }], default: [] },
                    status: { type: String, enum: EMBED_STATUSES, required: true },
                    message: { type: String, default: null },
                },
                { _id: false },
            ),
            default: null,
        },
    },
    tableOptions('streaming_assets', 'created'),
);
streamingAssetSchema.index({ episode_id: 1, is_active: 1 });
streamingAssetSchema.index({ media_asset_id: 1 }, { unique: true, ...whenString('media_asset_id') });
// Once per episode: one link may serve many episodes of a series (Services/links.ts
// refuses a link that another title already uses).
streamingAssetSchema.index(
    { provider_id: 1, external_asset_reference: 1, episode_id: 1 },
    { unique: true, ...whenString('external_asset_reference') },
);
export const StreamingAsset = model<IStreamingAsset>('StreamingAsset', streamingAssetSchema);

export interface ISubtitle {
    _id: string;
    episode_id: string;
    media_asset_id: string;
    language_code: string;
    format: (typeof SUBTITLE_FORMATS)[number];
    is_default: boolean;
    is_official: boolean;
    created_at: Date;
}

/** 6.6 subtitles. One track per (episode, language, official flag). */
const subtitleSchema = new Schema<ISubtitle>(
    {
        _id: uuidId,
        episode_id: ref('AnimeEpisode'),
        media_asset_id: ref('MediaAsset'),
        language_code: { type: String, required: true, lowercase: true, maxlength: 10 },
        format: { type: String, enum: SUBTITLE_FORMATS, required: true },
        is_default: { type: Boolean, required: true, default: false },
        is_official: { type: Boolean, required: true, default: true },
    },
    tableOptions('subtitles', 'created'),
);
subtitleSchema.index({ episode_id: 1, language_code: 1, is_official: 1 }, { unique: true });
export const Subtitle = model<ISubtitle>('Subtitle', subtitleSchema);

export interface IStreamingSession {
    _id: string;
    user_id: string;
    episode_id: string;
    user_session_id: string;
    streaming_asset_id: string;
    started_at: Date;
    expires_at: Date;
    ended_at: Date | null;
    status: (typeof STREAM_SESSION_STATUSES)[number];
    /** Authorization record: why this playback was allowed. */
    provider_id: string;
    /** Null when the source is a pasted link with no license row. */
    license_id: string | null;
    access_type: AccessType;
    access_rule_id: string | null;
    grant_id: string | null;
    subscription_id: string | null;
    country_code: string | null;
    ip_address: string | null;
    user_agent: string | null;
    /** The playback URL stops working after this, whatever the session does. */
    url_expires_at: Date;
    refresh_count: number;
    end_reason: string | null;
}

/** 6.7 streaming_sessions, kept as the auditable record of each playback authorization. */
const streamingSessionSchema = new Schema<IStreamingSession>(
    {
        _id: uuidId,
        user_id: ref('User'),
        episode_id: ref('AnimeEpisode'),
        user_session_id: ref('UserSession'),
        streaming_asset_id: ref('StreamingAsset'),
        started_at: { type: Date, required: true, default: () => new Date() },
        expires_at: { type: Date, required: true },
        ended_at: { type: Date, default: null },
        status: { type: String, enum: STREAM_SESSION_STATUSES, required: true, default: 'ACTIVE' },
        provider_id: ref('ContentProvider'),
        license_id: ref('ContentLicense', false),
        access_type: { type: String, enum: ACCESS_TYPES, required: true },
        access_rule_id: ref('ContentAccessRule', false),
        grant_id: ref('ContentAccessGrant', false),
        subscription_id: ref('Subscription', false),
        country_code: { type: String, maxlength: 2, default: null },
        ip_address: { type: String, maxlength: 45, default: null },
        user_agent: { type: String, maxlength: 500, default: null },
        url_expires_at: { type: Date, required: true },
        refresh_count: { type: Number, default: 0 },
        end_reason: { type: String, maxlength: 100, default: null },
    },
    tableOptions('streaming_sessions', 'none'),
);
streamingSessionSchema.index({ user_id: 1, status: 1, started_at: -1 });
export const StreamingSession = model<IStreamingSession>('StreamingSession', streamingSessionSchema);

export const contentAccessModels = [ContentProvider, ContentLicense, ContentAccessRule, ContentAccessGrant, StreamingAsset, Subtitle, StreamingSession];