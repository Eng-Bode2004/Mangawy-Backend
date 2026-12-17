import { Schema, model } from 'mongoose';
import { PROFILE_VISIBILITIES } from '../../../common/constants';
import { ref, tableOptions, uuidId } from './shared';

export interface IUserProfile {
  _id: string;
  user_id: string;
  display_name: string;
  avatar_media_id: string | null;
  bio: string;
  date_of_birth: Date | null;
  country_code: string | null;
  profile_visibility: 'PUBLIC' | 'PRIVATE';
  website_url: string | null;
  gender: 'MALE' | 'FEMALE' | 'UNSPECIFIED' | null;
  /** Favourite language to watch / read in (ISO 639-1, e.g. "ja"). */
  favorite_language: string | null;
  created_at: Date;
  updated_at: Date;
}

/** 2.3 user_profiles */
const userProfileSchema = new Schema<IUserProfile>(
  {
    _id: uuidId,
    user_id: { ...ref('User'), unique: true },
    display_name: { type: String, required: true, trim: true, minlength: 1, maxlength: 50 },
    /** media_assets id (Media module). Not checked here until that module exists. */
    avatar_media_id: { type: String, default: null },
    bio: { type: String, trim: true, maxlength: 500, default: '' },
    date_of_birth: { type: Date, default: null },
    country_code: { type: String, uppercase: true, match: /^[A-Z]{2}$/, default: null },
    profile_visibility: { type: String, enum: PROFILE_VISIBILITIES, required: true, default: 'PUBLIC' },
    website_url: { type: String, trim: true, maxlength: 255, default: null },
    gender: { type: String, enum: ['MALE', 'FEMALE', 'UNSPECIFIED', null], default: null },
    favorite_language: { type: String, lowercase: true, match: /^[a-z]{2}$/, default: null },
  },
  tableOptions('user_profiles'),
);

export type UserProfileDoc = IUserProfile;
export const UserProfile = model<IUserProfile>('UserProfile', userProfileSchema);
