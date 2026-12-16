import { Schema, model } from 'mongoose';
import { tableOptions, uuidId } from './shared';

export interface IRole {
  _id: string;
  name: string;
  description: string;
  is_system: boolean;
  is_active: boolean;
  created_at: Date;
}

/** 2.7 roles */
const roleSchema = new Schema<IRole>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, uppercase: true, maxlength: 50, match: /^[A-Z][A-Z0-9_]*$/ },
    description: { type: String, default: '' },
    /** Built-in: cannot be renamed or deleted. */
    is_system: { type: Boolean, required: true, default: false },
    is_active: { type: Boolean, required: true, default: true },
  },
  tableOptions('roles', 'created'),
);
roleSchema.index({ name: 1 }, { unique: true });

export type RoleDoc = IRole;
export const Role = model<IRole>('Role', roleSchema);
