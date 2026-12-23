// 5. Media module: file metadata. The bytes live in object storage (or the
// LOCAL provider's folder); only small pictures storage refused are in the database.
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
  configuration: { public_base_url?: string | null; bucket?: string; region?: string; endpoint?: string | null };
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


export const UPLOAD_STATUSES = ['UPLOADING', 'UPLOADED', 'INSPECTING', 'NEEDS_REVIEW', 'QUEUED', 'PROCESSING', 'READY', 'FAILED', 'DUPLICATE', 'CANCELLED', 'EXPIRED'] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];
export const MATCH_STATUSES = ['AUTO', 'SUGGESTED', 'MANUAL', 'UNMATCHED'] as const;

export interface UploadMatchCandidate {
  anime_id: string;
  title: string;
  format: string | null;
  season_year: number | null;
  score: number;
}

export interface UploadMatch {
  status: (typeof MATCH_STATUSES)[number];
  confidence: number;
  anime_id: string | null;
  episode_id: string | null;
  season_number: number | null;
  episode_number: number | null;
  /** What the file name and folders said. */
  parsed: { title: string | null; season: number | null; episode: number | null; special: string | null; year: number | null; resolution: string | null; group: string | null; version: number | null };
  candidates: UploadMatchCandidate[];
  /** Why it is not AUTO (shown in the review list). */
  reasons: string[];
  matched_at: Date | null;
  matched_by: string | null;
}

export interface UploadProbe {
  duration_seconds: number;
  width: number;
  height: number;
  container: string;
  video_codec: string;
  frame_rate: number | null;
  bitrate: number | null;
  audio: { index: number; codec: string; language: string; channels: number | null; title: string | null }[];
  subtitles: { index: number; codec: string; language: string; title: string | null; isText: boolean; isDefault: boolean; isForced: boolean }[];
}

export interface IVideoUpload {
  _id: string;
  /** Files uploaded together (one folder or one drop). */
  batch_id: string;
  status: UploadStatus;
  original_filename: string;
  /** Path inside the dropped folder ("Frieren/Season 1/01.mkv"); used for matching. */
  relative_path: string;
  size_bytes: number;
  mime_type: string | null;
  /** Browser-side identity (name + size + modified time) so a re-dropped file resumes. */
  fingerprint: string;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  bytes_received: number;
  sha256: string | null;
  duplicate_of: string | null;
  match: UploadMatch;
  probe: UploadProbe | null;
  /** Subtitle files dropped next to the video ("01.ar.srt"). */
  sidecar_subtitles: { language: string; filename: string; temp_name: string; is_default: boolean }[];
  replace_existing: boolean;
  /** Pipeline stages finished, so a retry resumes where it failed. */
  stages_done: string[];
  stage: string | null;
  error: string | null;
  attempts: number;
  job_id: string | null;
  streaming_asset_ids: string[];
  /** Set when the server fetched the file itself (Import from MEGA, or Upload MP4). The link can open the file: never returned by the API. */
  remote_source: { kind: 'MEGA'; url: string } | { kind: 'MP4'; url: string; /** Tells whether the file changed between two attempts. */ etag: string | null } | null;
  /** Where the received file is kept until it is processed: the server's disk, or the storage bucket (in chunks). */
  staging: 'DISK' | 'STORAGE';
  /** The import waits for MEGA's download limit and continues by itself at this time. */
  resume_at: Date | null;
  subtitle_languages: string[];
  thumbnail_media_id: string | null;
  uploaded_by: string | null;
  last_activity_at: Date;
  /** The whole file had arrived. */
  uploaded_at: Date | null;
  /** The latest conversion run began. */
  processing_started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const matchSchema = new Schema<UploadMatch>(
  {
    status: { type: String, enum: MATCH_STATUSES, required: true, default: 'UNMATCHED' },
    confidence: { type: Number, default: 0 },
    anime_id: { type: String, default: null },
    episode_id: { type: String, default: null },
    season_number: { type: Number, default: null },
    episode_number: { type: Number, default: null },
    parsed: { type: Schema.Types.Mixed, default: {} },
    candidates: { type: Schema.Types.Mixed, default: () => [] },
    reasons: { type: [String], default: [] },
    matched_at: { type: Date, default: null },
    matched_by: { type: String, default: null },
  },
  { _id: false },
);

/** 5.5 video_uploads: admin uploads of episode files, from first chunk to streamable episode. */
const videoUploadSchema = new Schema<IVideoUpload>(
  {
    _id: uuidId,
    batch_id: { type: String, required: true, index: true },
    status: { type: String, enum: UPLOAD_STATUSES, required: true, default: 'UPLOADING' },
    original_filename: { type: String, required: true, maxlength: 255 },
    relative_path: { type: String, required: true, maxlength: 1024 },
    size_bytes: { type: Number, required: true, min: 1 },
    mime_type: { type: String, maxlength: 100, default: null },
    fingerprint: { type: String, required: true, maxlength: 128 },
    chunk_size: { type: Number, required: true },
    total_chunks: { type: Number, required: true },
    received_chunks: { type: [Number], default: [] },
    bytes_received: { type: Number, default: 0 },
    sha256: { type: String, maxlength: 64, default: null },
    duplicate_of: { type: String, default: null },
    match: { type: matchSchema, required: true, default: () => ({}) },
    probe: { type: Schema.Types.Mixed, default: null },
    sidecar_subtitles: { type: Schema.Types.Mixed, default: () => [] },
    replace_existing: { type: Boolean, default: false },
    stages_done: { type: [String], default: [] },
    stage: { type: String, default: null },
    error: { type: String, maxlength: 4000, default: null },
    attempts: { type: Number, default: 0 },
    job_id: { type: String, default: null },
    streaming_asset_ids: { type: [String], default: [] },
    remote_source: { type: Schema.Types.Mixed, default: null },
    staging: { type: String, enum: ['DISK', 'STORAGE'], default: 'DISK' },
    resume_at: { type: Date, default: null },
    subtitle_languages: { type: [String], default: [] },
    thumbnail_media_id: { type: String, default: null },
    uploaded_by: ref('User', false),
    last_activity_at: { type: Date, required: true, default: () => new Date() },
    uploaded_at: { type: Date, default: null },
    processing_started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
  },
  { ...tableOptions('video_uploads'), minimize: false },
);
videoUploadSchema.index({ status: 1, updated_at: -1 });
videoUploadSchema.index({ 'match.episode_id': 1 });
videoUploadSchema.index({ sha256: 1 }, { partialFilterExpression: { sha256: { $type: 'string' } } });
videoUploadSchema.index({ uploaded_by: 1, fingerprint: 1, status: 1 });
videoUploadSchema.index({ created_at: -1 });
export const VideoUpload = model<IVideoUpload>('VideoUpload', videoUploadSchema);

/** image_blobs: small pictures kept here only when storage could not take them (see Services/smallImages.ts). `_id` is the media asset's. */
const imageBlobSchema = new Schema<{ _id: string; bytes: Buffer; created_at: Date }>({ _id: { type: String, required: true }, bytes: { type: Buffer, required: true } }, tableOptions('image_blobs', 'created'));
export const ImageBlob = model('ImageBlob', imageBlobSchema);

export const mediaModels = [StorageProvider, MediaAsset, ImageBlob, MediaProcessingJob, VideoUpload];
