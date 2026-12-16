// The contract every streaming provider adapter implements. The engine only
// talks to providers through this interface.
import type { IMediaAsset } from '../../../Media_Services/Models';
import type { IContentProvider, IStreamingAsset, ProviderAdapterKey, QualityLevel, StreamProtocol } from '../../Models';

export type StreamErrorKind =
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'UNAUTHORIZED'
  | 'INVALID_ASSET'
  | 'RATE_LIMITED'
  | 'CIRCUIT_OPEN'
  | 'MISCONFIGURED'
  | 'UNSAFE_URL'
  | 'CANCELLED'
  | 'UPSTREAM_ERROR';

const RETRYABLE: StreamErrorKind[] = ['TIMEOUT', 'UNAVAILABLE', 'RATE_LIMITED', 'UPSTREAM_ERROR'];
/** Kinds that say something about the provider's health (feed the circuit breaker). */
const PROVIDER_FAULTS: StreamErrorKind[] = ['TIMEOUT', 'UNAVAILABLE', 'RATE_LIMITED', 'UPSTREAM_ERROR'];

export class StreamError extends Error {
  constructor(
    readonly kind: StreamErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'StreamError';
  }
  get retryable() {
    return RETRYABLE.includes(this.kind);
  }
  get providerFault() {
    return PROVIDER_FAULTS.includes(this.kind);
  }
}

/** What a provider really supports. Adapters must not claim more than they implement. */
export interface ProviderCapabilities {
  search: boolean;
  details: boolean;
  seasons: boolean;
  episodes: boolean;
  sources: boolean;
  resolve: boolean;
  subtitles: boolean;
  qualities: boolean;
  skipTimes: boolean;
  health: boolean;
  languages: string[];
  protocols: StreamProtocol[];
}

export interface AdapterContext {
  provider: IContentProvider;
  signal: AbortSignal;
  now: Date;
}

export interface SourceProbe {
  protocol: StreamProtocol;
  qualities: QualityLevel[];
  audioLanguages: string[];
  /** Subtitle languages carried inside the manifest itself. */
  manifestSubtitleLanguages: string[];
}

export interface ResolveRequest {
  sessionId: string;
  /** The playback URL must stop working at this time. */
  expiresAt: Date;
  /** Absolute API origin for URLs Mangawy serves itself. */
  apiBase: string;
}

export interface ResolvedStream {
  url: string;
  protocol: StreamProtocol;
  mimeType: string;
  expiresAt: Date;
}

export interface HealthResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface StreamingProviderAdapter {
  readonly key: ProviderAdapterKey;
  capabilities(provider: IContentProvider): ProviderCapabilities;
  /** Configuration problems that block activation (empty = fine). */
  validateConfig(provider: IContentProvider): string[];
  health(ctx: AdapterContext): Promise<HealthResult>;
  /** Confirms the asset is there and really is a stream; reads qualities and audio languages. */
  probe(ctx: AdapterContext, asset: IStreamingAsset, media: IMediaAsset | null): Promise<SourceProbe>;
  /** A playable URL valid until `req.expiresAt` (never longer). */
  resolve(ctx: AdapterContext, asset: IStreamingAsset, media: IMediaAsset | null, req: ResolveRequest): Promise<ResolvedStream>;
}

/** Maps low-level failures to a StreamError kind. */
export function classify(e: unknown): StreamError {
  if (e instanceof StreamError) return e;
  const err = e as { name?: string; status?: number; message?: string; code?: string };
  const msg = err?.message ?? String(e);
  if (err?.name === 'TimeoutError') return new StreamError('TIMEOUT', msg);
  if (err?.name === 'CircuitOpenError') return new StreamError('CIRCUIT_OPEN', 'Provider temporarily disabled after repeated failures');
  if (err?.name === 'AbortError') return new StreamError('CANCELLED', 'Request cancelled');
  if (err?.name === 'UnsafeUrlError') return new StreamError('UNSAFE_URL', msg);
  if (err?.name === 'NotAManifestError') return new StreamError('INVALID_ASSET', msg);
  if (err?.name === 'HttpStatusError') {
    const s = err.status ?? 0;
    if (s === 404 || s === 410) return new StreamError('NOT_FOUND', msg);
    if (s === 401 || s === 403) return new StreamError('UNAUTHORIZED', msg);
    if (s === 429) return new StreamError('RATE_LIMITED', msg);
    if (s >= 500) return new StreamError('UNAVAILABLE', msg);
    return new StreamError('UPSTREAM_ERROR', msg);
  }
  if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET' || err?.code === 'ENOTFOUND' || /fetch failed|Unable to connect/i.test(msg)) {
    return new StreamError('UNAVAILABLE', msg);
  }
  return new StreamError('UPSTREAM_ERROR', msg);
}
