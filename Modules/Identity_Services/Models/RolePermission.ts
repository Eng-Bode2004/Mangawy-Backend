import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from './shared';

export interface IRolePermission {
  _id: string;
  role_id: string;
  permission_id: string;
  created_at: Date;
}

/** 2.10 role_permissions */
const rolePermissionSchema = new Schema<IRolePermission>(
  {
    _id: uuidId,
    role_id: ref('Role'),
    permission_id: ref('Permission'),
  },
  tableOptions('role_permissions', 'created'),
);
rolePermissionSchema.index({ role_id: 1, permission_id: 1 }, { unique: true });

export type RolePermissionDoc = IRolePermission;
export const RolePermission = model<IRolePermission>('RolePermission', rolePermissionSchema);
