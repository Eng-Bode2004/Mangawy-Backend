// Runtime configuration. Every value can come from the environment (.env is
// loaded by Bun automatically); development gets safe defaults, production
// refuses to start without real secrets.

const isProd = process.env.NODE_ENV === 'production';

function required(name: string, devDefault: string): string {
  const v = process.env[name];
  if (v) return v;
  if (isProd) throw new Error(`Missing required environment variable ${name}`);
  return devDefault;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * TRUST_PROXY as Express wants it, forgiving how it was typed in a dashboard:
 * "1" / " 1 " / '"1"' → 1 (proxy hops), "true"/"false" → boolean,
 * anything else (e.g. "loopback, uniquelocal" or an IP range) → that text.
 */
function trustProxyOf(raw: string | undefined): number | boolean | string {
  const v = (raw ?? '').trim().replace(/^["']|["']$/g, '').trim();
  if (!v) return 0;
  if (/^\d+$/.test(v)) return Number(v);
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  return v;
}

/** Mangawy's own deployed website and admin: always let in, so a typing slip in CORS_ORIGINS cannot lock everyone out. */
const OWN_SITES = ['https://mangawy.cloud.thalmet.com', 'https://mangawy-admin-mangawy.cloud.thalmet.com'];

/**
 * The web addresses whose pages may call the API: CORS_ORIGINS, forgiving how it was typed in a
 * dashboard (quotes, spaces or lines between addresses, a "/" or a path at the end), and our own sites.
 */
export function corsOriginsOf(raw: string | undefined, appUrl?: string): string[] {
  const typed = `${raw ?? ''} ${appUrl ?? ''}`.match(/https?:\/\/[^\s,;"'/]+/gi) ?? [];
  return [...new Set([...typed.map((o) => o.toLowerCase()), ...OWN_SITES])];
}

export const SITE_ENVIRONMENTS = ['development', 'staging', 'production'] as const;
export type SiteEnvironment = (typeof SITE_ENVIRONMENTS)[number];

/** `https://mangawy.com/path` → `https://mangawy.com`; empty or invalid → null (invalid is reported at start-up). */
function originOf(name: string, raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not http(s)');
    return u.origin;
  } catch {
    console.warn(`[env] ${name} is not a valid site address (${raw}); it is ignored`);
    return null;
  }
}

function siteEnvironment(): SiteEnvironment {
  const v = (process.env.SITE_ENVIRONMENT ?? '').trim().toLowerCase();
  if ((SITE_ENVIRONMENTS as readonly string[]).includes(v)) return v as SiteEnvironment;
  if (v) console.warn(`[env] SITE_ENVIRONMENT must be development, staging or production (got ${v})`);
  return isProd ? 'production' : 'development';
}

export const env = {
  isProd,
  isTest: process.env.NODE_ENV === 'test',
  port: Number(process.env.PORT ?? 4000),
  mongoUri: required('MONGODB_URI', 'mongodb://127.0.0.1:27017/mangawy'),
  /** Public URL of the website, used in email links. */
  appUrl: process.env.APP_URL ?? 'http://localhost:5181',
  /**
   * The website's address in each environment. Partners that limit which sites
   * may show their player (CSP frame-ancestors) are checked against these; the
   * current deployment plays an official embed only when its own address is allowed.
   */
  site: {
    environment: siteEnvironment(),
    origins: {
      development: originOf('SITE_ORIGIN_DEVELOPMENT', process.env.SITE_ORIGIN_DEVELOPMENT ?? 'http://localhost:5181'),
      staging: originOf('SITE_ORIGIN_STAGING', process.env.SITE_ORIGIN_STAGING),
      // Production falls back to APP_URL so an existing deployment keeps its address.
      production: originOf('SITE_ORIGIN_PRODUCTION', process.env.SITE_ORIGIN_PRODUCTION ?? (isProd ? process.env.APP_URL : undefined)),
    } satisfies Record<SiteEnvironment, string | null>,
  },
  corsOrigins: corsOriginsOf(process.env.CORS_ORIGINS ?? 'http://localhost:5181,http://localhost:4173,http://localhost:5190', process.env.APP_URL),
  /** Trust X-Forwarded-For from this many proxies (for client IPs in sessions). */
  trustProxy: trustProxyOf(process.env.TRUST_PROXY),
  /** Recovery switch: true turns the admin IP allow-list off (if you locked yourself out). */
  adminIpAllowlistOff: process.env.ADMIN_IP_ALLOWLIST_OFF === 'true',

  jwtSecret: required('JWT_SECRET', 'dev-only-jwt-secret-change-me-0123456789abcdef'),
  accessTokenTtlSeconds: Number(process.env.ACCESS_TOKEN_TTL_SECONDS ?? 15 * 60),
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 30),
  /** 32-byte key, base64, for encrypting 2FA secrets at rest. */
  encryptionKey: required('ENCRYPTION_KEY', 'ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM='),

  /** Login lockout: this many failures in a row locks the account for lockMinutes. */
  maxFailedLogins: Number(process.env.MAX_FAILED_LOGINS ?? 5),
  lockMinutes: Number(process.env.LOCK_MINUTES ?? 15),

  /** Outgoing email (SMTP). Without SMTP_HOST, emails are only printed to the console. */
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? 465),
    /** true for port 465 (TLS from the start), false for 587 (STARTTLS). */
    secure: (process.env.SMTP_SECURE ?? (Number(process.env.SMTP_PORT ?? 465) === 465 ? 'true' : 'false')) === 'true',
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
  },
  /** Sender shown to people, e.g. "Mangawy <mangawy.app@gmail.com>". */
  mailFrom: process.env.MAIL_FROM ?? process.env.SMTP_USER ?? 'Mangawy <no-reply@mangawy.local>',

  /** One-time email codes (OTP). The mobile app's code screen has 5 boxes. */
  otpLength: Number(process.env.OTP_LENGTH ?? 5),
  otpTtlMinutes: Number(process.env.OTP_TTL_MINUTES ?? 10),
  otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS ?? 5),
  otpResendSeconds: Number(process.env.OTP_RESEND_SECONDS ?? 60),

  /**
   * Admin dashboard owners. The first sign-in with one of these emails sets
   * its password (after the emailed code is confirmed) and makes it ADMIN.
   */
  adminEmails: list(process.env.ADMIN_EMAILS ?? 'mangawyplatform@gmail.com').map((e) => e.toLowerCase()),

  /** Streaming, media storage and content access. */
  streaming: {
    /** Folder holding LOCAL storage provider files (HLS/DASH packages, subtitles). */
    mediaRoot: process.env.MEDIA_ROOT ?? './media',
    /** Absolute API origin put in playback URLs; derived from the request when empty. */
    publicApiUrl: (process.env.PUBLIC_API_URL ?? '').replace(/\/+$/, ''),
    /** A playback session dies this long after its last refresh (the player refreshes every few minutes). */
    sessionTtlSeconds: Number(process.env.PLAYBACK_SESSION_TTL_SECONDS ?? 600),
    /** Hard cap on one playback URL; after it the player asks for a fresh session. */
    urlMaxAgeSeconds: Number(process.env.PLAYBACK_URL_MAX_AGE_SECONDS ?? 6 * 3600),
    /** Simultaneous playback sessions per account; the oldest ends when exceeded. */
    maxSessionsPerUser: Number(process.env.MAX_PLAYBACK_SESSIONS_PER_USER ?? 3),
    /** Header a trusted proxy/CDN sets to the viewer's country (Cloudflare: cf-ipcountry). */
    countryHeader: (process.env.GEO_COUNTRY_HEADER ?? 'cf-ipcountry').toLowerCase(),
    /** Country used when the header is missing (development only; leave empty in production). */
    defaultCountry: (process.env.GEO_DEFAULT_COUNTRY ?? '').toUpperCase(),
    /** Lets licensed origins live on private/loopback addresses (tests only). */
    allowPrivateOrigins: process.env.ALLOW_PRIVATE_ORIGINS === '1',
  },

  /**
   * Object storage (S3 or S3-compatible) for processed videos, subtitles and
   * thumbnails. Credentials come only from the environment, never the database.
   * When unset, media stays in MEDIA_ROOT on the server.
   */
  storage: {
    bucket: process.env.STORAGE_BUCKET?.trim() ?? '',
    region: process.env.STORAGE_REGION?.trim() || 'us-east-1',
    /** Empty for AWS (derived from the region); set for R2, MinIO, etc. */
    endpoint: process.env.STORAGE_ENDPOINT?.trim().replace(/\/+$/, '') ?? '',
    accessKeyId: process.env.STORAGE_ACCESS_KEY_ID?.trim() ?? '',
    secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY?.trim() ?? '',
    /** Public URL of the bucket's public/ folder (covers, thumbnails). */
    publicUrl: process.env.STORAGE_PUBLIC_URL?.trim() ?? '',
    /**
     * How players get video segments: 'proxy' streams them through the API
     * (works everywhere); 'redirect' sends players to short-lived signed S3
     * URLs (less API traffic; the bucket needs a CORS rule for the website).
     */
    delivery: process.env.STORAGE_DELIVERY === 'redirect' ? ('redirect' as const) : ('proxy' as const),
  },

  /** Background jobs: catalogue sync and upload processing. */
  jobs: {
    /** Run the job worker in this process ('0' = enqueue only, e.g. API-only replicas). */
    workerEnabled: process.env.JOB_WORKER !== '0',
    /** Jobs run at the same time by this process. */
    concurrency: Number(process.env.JOB_CONCURRENCY ?? 3),
    /** Video processing jobs (ffmpeg) at the same time. */
    processingConcurrency: Number(process.env.VIDEO_PROCESSING_CONCURRENCY ?? 1),
    /** Recurring catalogue sync (airing episodes, refresh, discovery, audit). */
    scheduleEnabled: process.env.SYNC_SCHEDULE !== '0',
    /** AniList requests per minute (AniList allows 30 at present). */
    aniListRequestsPerMinute: Number(process.env.ANILIST_REQUESTS_PER_MINUTE ?? 25),
  },

  /** Catalogue built from AniList. */
  catalog: {
    /** Publish discovered titles and their episode records straight away (episodes show as missing video). */
    autoPublish: process.env.CATALOG_AUTO_PUBLISH !== '0',
    /** Include 18+ titles in discovery. */
    includeAdult: process.env.CATALOG_INCLUDE_ADULT === '1',
  },

  /** Admin video uploads. */
  uploads: {
    /** Largest single video file. */
    maxFileBytes: Number(process.env.UPLOAD_MAX_FILE_BYTES ?? 20 * 1024 ** 3),
    /** Chunk size the dashboard sends (bytes). */
    chunkBytes: Number(process.env.UPLOAD_CHUNK_BYTES ?? 8 * 1024 ** 2),
    /** Unfinished uploads are deleted after this many hours without activity. */
    staleHours: Number(process.env.UPLOAD_STALE_HOURS ?? 72),
    /** A failed upload's received file is deleted after this many days (it can be retried until then). */
    failedKeepDays: Number(process.env.UPLOAD_FAILED_KEEP_DAYS || 3),
    /** Streaming formats produced from each upload. */
    protocols: (process.env.UPLOAD_PROTOCOLS ?? 'HLS,MP4').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) as ('HLS' | 'DASH' | 'MP4')[],
    /**
     * Where a received video waits until it is converted. auto: in the storage
     * bucket when the server's disk is too small for it, else on the disk.
     * storage / disk force one of them (storage needs the bucket configured).
     */
    staging: (process.env.UPLOAD_STAGING ?? 'auto').toLowerCase() as 'auto' | 'storage' | 'disk',
    /** Access type given to an uploaded episode's title when it has no access rule yet. */
    defaultAccess: (process.env.UPLOAD_DEFAULT_ACCESS ?? 'FREE').toUpperCase() as 'FREE' | 'PREMIUM',
  },

  creators: {
    /** Storage for one creator's videos, unless an admin gives them another allowance. */
    quotaBytes: Number(process.env.CREATOR_QUOTA_GB || 5) * 1024 ** 3,
    /** Largest video a creator can upload. */
    maxFileBytes: Number(process.env.CREATOR_MAX_FILE_GB || 2) * 1024 ** 3,
  },

  googleClientIds: list(process.env.GOOGLE_CLIENT_IDS),
  appleClientIds: list(process.env.APPLE_CLIENT_IDS),
} as const;
