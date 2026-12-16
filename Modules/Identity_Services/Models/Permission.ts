import { Schema, model } from 'mongoose';
import { tableOptions, uuidId } from './shared';

export interface IPermission {
  _id: string;
  name: string;
  resource: string;
  action: string;
  description: string;
}

/** 2.8 permissions: "resource:action", e.g. "users:update_status". */
const permissionSchema = new Schema<IPermission>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, maxlength: 100 },
    resource: { type: String, required: true, maxlength: 100 },
    action: { type: String, required: true, maxlength: 50 },
    description: { type: String, default: '' },
  },
  tableOptions('permissions', 'none'),
);
permissionSchema.index({ name: 1 }, { unique: true });

export type PermissionDoc = IPermission;
export const Permission = model<IPermission>('Permission', permissionSchema);
