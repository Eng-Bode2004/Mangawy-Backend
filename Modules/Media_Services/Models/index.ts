// 5. Media module: file metadata. The bytes live in object storage (or the
// LOCAL provider's folder), never in the database.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

export const STORAGE_PROVIDER_TYPES = ['S3', 'R2', 'LOCAL', 'OTHER'] as const;
export const MEDIA_TYPES = ['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'ARCHIVE'] as const;
export const PROCESSING_STATUSES = ['PENDING', 'PROCESSING', 'READY', 'FAILED'] as const;
export const VISIBILITIES = ['PUBLIC', 'PRIVATE', 'RESTRICTED'] as const;
export const JOB_STATUSES = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED'] as const;

export interface IStorageProvider {
  _id: string;
  name: string;
  provider_type: (typeof STORAGE_PROVIDER_TYPES)[number];
  bucket_name: string | null;
  region: string | null;
  endpoint_url: string | null;
  /**
   * Non-secret settings only. `public_base_url`: HTTPS base for PUBLIC files
   * (CDN/custom domain). Access keys never go here.
   */
  configuration: { public_base_url?: string };
  is_active: boolean;
  created_at: Date;
}

/** 5.3 storage_providers */
const storageProviderSchema = new Schema<IStorageProvider>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, maxlength: 100, unique: true },
    provider_type: { type: String, enum: STORAGE_PROVIDER_TYPES, required: true },
    bucket_name: { type: String, maxlength: 255, default: null },
    region: { type: String, maxlength: 100, default: null },
    endpoint_url: { type: String, default: null },
    configuration: { type: Schema.Types.Mixed, default: {} },
    is_active: { type: Boolean, required: true, default: true },
  },
  tableOptions('storage_providers', 'created'),
);
export const StorageProvider = model<IStorageProvider>('StorageProvider', storageProviderSchema);

export interface IMediaAsset {
  _id: string;
  storage_provider_id: string;
  storage_key: string;
  original_filename: string | null;
  file_name: string;
  mime_type: string;
  file_extension: string;
  file_size_bytes: number;
  media_type: (typeof MEDIA_TYPES)[number];
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  checksum_sha256: string | null;
  processing_status: (typeof PROCESSING_STATUSES)[number];
  visibility: (typeof VISIBILITIES)[number];
  uploaded_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * 5.1 media_assets. For an HLS/DASH package the asset is its manifest
 * (master.m3u8 / manifest.mpd); renditions and segments sit beside it under
 * the same key prefix.
 */
const mediaAssetSchema = new Schema<IMediaAsset>(
  {
    _id: uuidId,
    storage_provider_id: ref('StorageProvider'),
    storage_key: { type: String, required: true, unique: true, maxlength: 1024 },
    original_filename: { type: String, maxlength: 255, default: null },
    file_name: { type: String, required: true, maxlength: 255 },
    mime_type: { type: String, required: true, maxlength: 100 },
    file_extension: { type: String, required: true, maxlength: 20 },
    file_size_bytes: { type: Number, required: true, min: 0 },
    media_type: { type: String, enum: MEDIA_TYPES, required: true },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    duration_seconds: { type: Number, default: null },
    checksum_sha256: { type: String, maxlength: 64, default: null },
    processing_status: { type: String, enum: PROCESSING_STATUSES, required: true, default: 'PENDING' },
    visibility: { type: String, enum: VISIBILITIES, required: true, default: 'RESTRICTED' },
    uploaded_by: ref('User', false),
  },
  tableOptions('media_assets'),
);
export const MediaAsset = model<IMediaAsset>('MediaAsset', mediaAssetSchema);

export interface IMediaProcessingJob {
  _id: string;
  media_asset_id: string;
  job_type: string;
  status: (typeof JOB_STATUSES)[number];
  attempt_count: number;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

/** 5.4 media_processing_jobs */
const processingJobSchema = new Schema<IMediaProcessingJob>(
  {
    _id: uuidId,
    media_asset_id: ref('MediaAsset'),
    job_type: { type: String, required: true, maxlength: 50 },
    status: { type: String, enum: JOB_STATUSES, required: true, default: 'PENDING' },
    attempt_count: { type: Number, required: true, default: 0 },
    error_message: { type: String, maxlength: 4000, default: null },
    started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
  },
  tableOptions('media_processing_jobs', 'created'),
);
export const MediaProcessingJob = model<IMediaProcessingJob>('MediaProcessingJob', processingJobSchema);

export const mediaModels = [StorageProvider, MediaAsset, MediaProcessingJob];
