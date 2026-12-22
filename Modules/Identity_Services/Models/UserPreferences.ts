import { Schema, model } from 'mongoose';
import { LANGUAGES, READING_DIRECTIONS, READING_MODES, THEMES } from '../../../common/constants';
import { ref, tableOptions, uuidId } from './shared';

export const DEFAULT_NOTIFICATIONS = {
  new_episodes: true,
  new_chapters: true,
  community_replies: true,
  shop_updates: true,
  marketing: false,
};

/** The website's welcome tours: for fans, and for shop owners. */
export const TOURS = ['fan', 'shop'] as const;

export interface IUserPreferences {
  _id: string;
  user_id: string;
  language: string;
  timezone: string;
  theme: 'LIGHT' | 'DARK' | 'SYSTEM';
  reading_mode: 'VERTICAL' | 'PAGED' | 'CONTINUOUS';
  reading_direction: 'RTL' | 'LTR';
  auto_next_chapter: boolean;
  preload_pages: number;
  notification_preferences: Record<string, boolean>;
  /** Tours this person has seen (or skipped), so no device shows them again. */
  tours_seen: string[];
  created_at: Date;
  updated_at: Date;
}

/** 2.6 user_preferences */
const userPreferencesSchema = new Schema<IUserPreferences>(
  {
    _id: uuidId,
    user_id: { ...ref('User'), unique: true },
    language: { type: String, enum: LANGUAGES, required: true, default: 'ar' },
    timezone: { type: String, maxlength: 100, required: true, default: 'Africa/Cairo' },
    theme: { type: String, enum: THEMES, required: true, default: 'SYSTEM' },
    reading_mode: { type: String, enum: READING_MODES, required: true, default: 'PAGED' },
    reading_direction: { type: String, enum: READING_DIRECTIONS, required: true, default: 'RTL' },
    auto_next_chapter: { type: Boolean, required: true, default: true },
    preload_pages: { type: Number, required: true, min: 0, max: 20, default: 3 },
    notification_preferences: { type: Schema.Types.Mixed, required: true, default: () => ({ ...DEFAULT_NOTIFICATIONS }) },
    tours_seen: { type: [String], enum: TOURS, default: [] },
  },
  tableOptions('user_preferences'),
);

export type UserPreferencesDoc = IUserPreferences;
export const UserPreferences = model<IUserPreferences>('UserPreferences', userPreferencesSchema);
