// 17. Integrations module: external sources, ID mappings and sync jobs.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

/** CONTENT = a licensed content provider's own catalogue IDs. */
export const SOURCE_TYPES = ['ANIME_METADATA', 'MANGA_METADATA', 'CONTENT', 'PAYMENT', 'STORAGE', 'EMAIL', 'AUTH'] as const;
export const MAPPED_CONTENT_TYPES = ['ANIME', 'EPISODE', 'MANGA', 'PERSON'] as const;
export const SYNC_STATUSES = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED'] as const;

export interface IExternalSource {
  _id: string;
  name: string;
  source_type: (typeof SOURCE_TYPES)[number];
  base_url: string;
  configuration: Record<string, unknown>;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

/** 17.1 external_sources (no secrets in configuration). */
const externalSourceSchema = new Schema<IExternalSource>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, maxlength: 100, unique: true },
    source_type: { type: String, enum: SOURCE_TYPES, required: true },
    base_url: { type: String, required: true },
    configuration: { type: Schema.Types.Mixed, default: {} },
    is_active: { type: Boolean, required: true, default: true },
  },
  tableOptions('external_sources'),
);
export const ExternalSource = model<IExternalSource>('ExternalSource', externalSourceSchema);

export interface IExternalContentId {
  _id: string;
  source_id: string;
  content_type: (typeof MAPPED_CONTENT_TYPES)[number];
  internal_content_id: string;
  external_id: string;
  external_url: string | null;
  last_synced_at: Date | null;
  created_at: Date;
}

/** 17.2 external_content_ids. Unique (source_id, content_type, external_id). */
const externalContentIdSchema = new Schema<IExternalContentId>(
  {
    _id: uuidId,
    source_id: ref('ExternalSource'),
    content_type: { type: String, enum: MAPPED_CONTENT_TYPES, required: true },
    internal_content_id: { type: String, required: true, index: true },
    external_id: { type: String, required: true, maxlength: 255 },
    external_url: { type: String, default: null },
    last_synced_at: { type: Date, default: null },
  },
  tableOptions('external_content_ids', 'created'),
);
externalContentIdSchema.index({ source_id: 1, content_type: 1, external_id: 1 }, { unique: true });
export const ExternalContentId = model<IExternalContentId>('ExternalContentId', externalContentIdSchema);

export interface IIntegrationSyncJob {
  _id: string;
  source_id: string;
  sync_type: string;
  status: (typeof SYNC_STATUSES)[number];
  records_processed: number;
  records_failed: number;
  started_at: Date | null;
  completed_at: Date | null;
  error_message: string | null;
  created_at: Date;
}

/** 17.3 integration_sync_jobs */
const syncJobSchema = new Schema<IIntegrationSyncJob>(
  {
    _id: uuidId,
    source_id: ref('ExternalSource'),
    sync_type: { type: String, required: true, maxlength: 100 },
    status: { type: String, enum: SYNC_STATUSES, required: true, default: 'PENDING' },
    records_processed: { type: Number, default: 0 },
    records_failed: { type: Number, default: 0 },
    started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
    error_message: { type: String, maxlength: 4000, default: null },
  },
  tableOptions('integration_sync_jobs', 'created'),
);
export const IntegrationSyncJob = model<IIntegrationSyncJob>('IntegrationSyncJob', syncJobSchema);

export const integrationModels = [ExternalSource, ExternalContentId, IntegrationSyncJob];
