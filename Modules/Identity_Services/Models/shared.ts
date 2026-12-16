/** UUID primary key (the spec's `id UUID PK`), stored as `_id`. */
export const uuidId = { type: String, default: () => crypto.randomUUID() } as const;

/** Reference to another collection's UUID (`FK →`). */
export const ref = (model: string, required = true) => ({ type: String, ref: model, required, index: true }) as const;

/** Collection name from the spec plus created_at / updated_at timestamps. */
type Timestamps = false | { createdAt: 'created_at'; updatedAt: 'updated_at' | false };

export function tableOptions(collection: string, timestamps: 'both' | 'created' | 'none' = 'both') {
  const ts: Timestamps =
    timestamps === 'both'
      ? { createdAt: 'created_at', updatedAt: 'updated_at' }
      : timestamps === 'created'
        ? { createdAt: 'created_at', updatedAt: false }
        : false;
  return { collection, versionKey: false as const, id: false as const, timestamps: ts };
}

/** Unique only when the field holds a string (Postgres partial unique index equivalent). */
export const whenString = (field: string) => ({ partialFilterExpression: { [field]: { $type: 'string' } } });
