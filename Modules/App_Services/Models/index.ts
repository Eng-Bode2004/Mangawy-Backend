// App updates: the APKs an admin puts out for the Android app.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

/** READY: uploaded and checked, but phones do not see it until it is PUBLISHED. */
export const RELEASE_STATUSES = ['UPLOADING', 'READY', 'PUBLISHED'] as const;

export interface IAppRelease {
  _id: string;
  status: (typeof RELEASE_STATUSES)[number];
  /** Read from the APK, never typed by hand. */
  version_name: string | null;
  /** Android's version code: a phone only installs a higher one. */
  build: number | null;
  /** Oldest Android (API level) it runs on. */
  min_sdk: number;
  /** SHA-256 of the signing certificate: phones refuse an update signed with another key. */
  cert_sha256: string | null;
  /** true: the app cannot be used until this update is installed. */
  forced: boolean;
  notes: string | null;
  notes_ar: string | null;
  file_name: string;
  size_bytes: number;
  /** Name, size and date of the file in the admin's browser: the same file again goes on where it stopped. */
  file_key: string;
  /** The file is kept in pieces of this size, in the storage it was uploaded to. */
  part_bytes: number;
  received_parts: number[];
  storage_provider_id: string;
  download_count: number;
  created_by: string;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
const releaseSchema = new Schema<IAppRelease>(
  {
    _id: uuidId,
    status: { type: String, enum: RELEASE_STATUSES, required: true, default: 'UPLOADING' },
    version_name: { type: String, maxlength: 100, default: null },
    build: { type: Number, min: 1, default: null },
    min_sdk: { type: Number, required: true, default: 1 },
    cert_sha256: { type: String, default: null },
    forced: { type: Boolean, required: true, default: false },
    notes: { type: String, trim: true, maxlength: 2000, default: null },
    notes_ar: { type: String, trim: true, maxlength: 2000, default: null },
    file_name: { type: String, required: true, maxlength: 255 },
    size_bytes: { type: Number, required: true, min: 1 },
    file_key: { type: String, required: true, maxlength: 400 },
    part_bytes: { type: Number, required: true, min: 1 },
    received_parts: { type: [Number], default: [] },
    storage_provider_id: ref('StorageProvider'),
    download_count: { type: Number, required: true, default: 0 },
    created_by: ref('User'),
    published_at: { type: Date, default: null },
  },
  tableOptions('app_releases'),
);
releaseSchema.index({ status: 1, build: -1 });
/** One release per build number. */
releaseSchema.index({ build: 1 }, { unique: true, partialFilterExpression: { build: { $type: 'number' } } });
export const AppRelease = model<IAppRelease>('AppRelease', releaseSchema);

export const appModels = [AppRelease];
