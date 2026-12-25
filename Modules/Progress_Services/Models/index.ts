// 8. Progress module (watching side).
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

export interface IWatchingProgress {
  _id: string;
  user_id: string;
  anime_id: string;
  episode_id: string | null;
  position_seconds: number;
  duration_seconds: number;
  completion_percentage: number;
  last_watched_at: Date;
  completed_at: Date | null;
  updated_at: Date;
}

/** 8.2 watching_progress: where the person is in each anime. Unique (user_id, anime_id). */
const watchingProgressSchema = new Schema<IWatchingProgress>(
  {
    _id: uuidId,
    user_id: ref('User'),
    anime_id: ref('Anime'),
    episode_id: ref('AnimeEpisode', false),
    position_seconds: { type: Number, required: true, min: 0, default: 0 },
    duration_seconds: { type: Number, required: true, min: 0, default: 0 },
    completion_percentage: { type: Number, required: true, min: 0, max: 100, default: 0 },
    last_watched_at: { type: Date, required: true, default: () => new Date() },
    completed_at: { type: Date, default: null },
  },
  { ...tableOptions('watching_progress', 'none'), timestamps: { createdAt: false, updatedAt: 'updated_at' } },
);
watchingProgressSchema.index({ user_id: 1, anime_id: 1 }, { unique: true });
watchingProgressSchema.index({ user_id: 1, last_watched_at: -1 });
export const WatchingProgress = model<IWatchingProgress>('WatchingProgress', watchingProgressSchema);

export interface IWatchingHistory {
  _id: string;
  user_id: string;
  anime_id: string;
  episode_id: string;
  started_at: Date;
  completed_at: Date | null;
  watched_seconds: number;
  completion_percentage: number;
  /** Where playback stopped (resume point for this episode). */
  last_position_seconds: number;
  duration_seconds: number;
  /** Newest device timestamp applied; older device updates are ignored. */
  client_updated_at: Date | null;
  created_at: Date;
}

/** 8.4 watching_history: one row per viewing of an episode. */
const watchingHistorySchema = new Schema<IWatchingHistory>(
  {
    _id: uuidId,
    user_id: ref('User'),
    anime_id: ref('Anime'),
    episode_id: ref('AnimeEpisode'),
    started_at: { type: Date, required: true, default: () => new Date() },
    completed_at: { type: Date, default: null },
    watched_seconds: { type: Number, required: true, min: 0, default: 0 },
    completion_percentage: { type: Number, required: true, min: 0, max: 100, default: 0 },
    last_position_seconds: { type: Number, required: true, min: 0, default: 0 },
    duration_seconds: { type: Number, required: true, min: 0, default: 0 },
    client_updated_at: { type: Date, default: null },
  },
  tableOptions('watching_history', 'created'),
);
watchingHistorySchema.index({ user_id: 1, episode_id: 1, started_at: -1 });
watchingHistorySchema.index({ user_id: 1, anime_id: 1, started_at: -1 });
watchingHistorySchema.index({ anime_id: 1, started_at: -1 });
export const WatchingHistory = model<IWatchingHistory>('WatchingHistory', watchingHistorySchema);

export const progressModels = [WatchingProgress, WatchingHistory];
