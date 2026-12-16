import { Schema, model } from 'mongoose';
import { ACCOUNT_STATUSES, type AccountStatus } from '../../../common/constants';
import { tableOptions, uuidId } from './shared';

/** One role given to a user (the spec's user_roles row, kept inside the user). */
export interface IUserRoleGrant {
  role_id: string;
  assigned_by: string | null;
  assigned_at: Date;
  expires_at: Date | null;
}

export interface IUser {
  _id: string;
  username: string;
  /** Missing (not null) when the account has no email, so the sparse index skips it. */
  email?: string | null;
  /** One user, many roles: e.g. USER (anime otaku) and MERCHANT (shop owner). */
  roles: IUserRoleGrant[];
  account_status: AccountStatus;
  email_verified: boolean;
  email_verified_at: Date | null;
  last_login_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const roleGrantSchema = new Schema<IUserRoleGrant>(
  {
    role_id: {
        type: String,
        ref: 'Role',
        required: true
    },

    assigned_by: {
        type: String,
        ref: 'User',
        default: null
    },

    assigned_at: {
        type: Date,
        required: true,
        default: () => new Date()
    },

    expires_at: {
        type: Date,
        default: null
    },
  },
  { _id: false },
);

/** 2.1 users */
const userSchema = new Schema<IUser>(
  {
    _id: uuidId,

    username: {
      type: String,
      required: true, // every account has one
      unique: true,
      trim: true,
      lowercase: true,
      minlength: 3,
      maxlength: 30,
      match: /^[a-z0-9_.]+$/,
    },


    email: {
        type: String,
        unique: true, // no two accounts share an email
        sparse: true, // accounts without an email (some Google / Apple sign-ups) are skipped by the unique index
        trim: true,
        lowercase: true,
        maxlength: 255,
    },

    roles: {
        type: [roleGrantSchema],
        default: [],
        validate: {
            validator: (grants: IUserRoleGrant[]) => new Set(grants.map((g) => g.role_id)).size === grants.length,
            message: 'A role can only be given once.',
        },
    },

    account_status: {
        type: String,
        enum: ACCOUNT_STATUSES,
        required: true,
        default: 'PENDING'
    },


    email_verified: {
        type: Boolean,
        required: true,
        default: false
    },


    email_verified_at: {
        type: Date,
        default: null

    },


    last_login_at: {
        type: Date,
        default: null

    },

    deleted_at: {
        type: Date,
        default: null

    },
  },
  tableOptions('users'),
);

userSchema.index({ 'roles.role_id': 1 });
userSchema.index({ account_status: 1, created_at: -1 });

export type UserDoc = IUser;
export const User = model<IUser>('User', userSchema);
