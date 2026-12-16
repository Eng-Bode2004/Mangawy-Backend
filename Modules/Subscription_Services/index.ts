// 11. Subscription module (the part content access needs): plans, their
// features, and subscriptions. Payments/invoices arrive with a payment provider.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../Identity_Services/Models/shared';

export const BILLING_INTERVALS = ['MONTHLY', 'QUARTERLY', 'YEARLY'] as const;
export const SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED'] as const;
/** Statuses that unlock premium content (PAST_DUE keeps access during the provider's retry window). */
export const ENTITLED_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

export interface ISubscriptionPlan {
  _id: string;
  name: string;
  description: string | null;
  billing_interval: (typeof BILLING_INTERVALS)[number];
  price_amount_minor: number;
  currency_code: string;
  trial_days: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

/** 11.1 subscription_plans */
const planSchema = new Schema<ISubscriptionPlan>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, maxlength: 100, unique: true },
    description: { type: String, maxlength: 2000, default: null },
    billing_interval: { type: String, enum: BILLING_INTERVALS, required: true },
    price_amount_minor: { type: Number, required: true, min: 0 },
    currency_code: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
    trial_days: { type: Number, min: 0, max: 365, default: 0 },
    is_active: { type: Boolean, required: true, default: true },
  },
  tableOptions('subscription_plans'),
);
export const SubscriptionPlan = model<ISubscriptionPlan>('SubscriptionPlan', planSchema);

/** 11.2 plan_features. Feature `tier` (number) orders plans for minimum_plan_id checks. */
const planFeatureSchema = new Schema(
  {
    _id: uuidId,
    plan_id: ref('SubscriptionPlan'),
    feature_key: { type: String, required: true, maxlength: 100 },
    feature_value: { type: Schema.Types.Mixed, required: true },
  },
  tableOptions('plan_features', 'created'),
);
planFeatureSchema.index({ plan_id: 1, feature_key: 1 }, { unique: true });
export const PlanFeature = model('PlanFeature', planFeatureSchema);

export interface ISubscription {
  _id: string;
  user_id: string;
  plan_id: string;
  status: (typeof SUBSCRIPTION_STATUSES)[number];
  provider: string;
  provider_subscription_id: string | null;
  starts_at: Date;
  current_period_start: Date;
  current_period_end: Date;
  cancel_at_period_end: boolean;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** 11.3 subscriptions */
const subscriptionSchema = new Schema<ISubscription>(
  {
    _id: uuidId,
    user_id: ref('User'),
    plan_id: ref('SubscriptionPlan'),
    status: { type: String, enum: SUBSCRIPTION_STATUSES, required: true },
    provider: { type: String, required: true, maxlength: 50 },
    provider_subscription_id: { type: String, maxlength: 255, default: null },
    starts_at: { type: Date, required: true },
    current_period_start: { type: Date, required: true },
    current_period_end: { type: Date, required: true },
    cancel_at_period_end: { type: Boolean, default: false },
    cancelled_at: { type: Date, default: null },
  },
  tableOptions('subscriptions'),
);
subscriptionSchema.index({ user_id: 1, status: 1, current_period_end: -1 });
export const Subscription = model<ISubscription>('Subscription', subscriptionSchema);

async function tierOf(planId: string): Promise<number> {
  const f = await PlanFeature.findOne({ plan_id: planId, feature_key: 'tier' }).lean();
  const v = Number((f as { feature_value?: unknown } | null)?.feature_value ?? 0);
  return Number.isFinite(v) ? v : 0;
}

/**
 * The subscription that entitles `userId` to content needing `minimumPlanId`
 * (any entitled plan when null), or null.
 */
export async function entitledSubscription(userId: string, minimumPlanId: string | null, now = new Date()) {
  const subs = await Subscription.find({ user_id: userId, status: { $in: ENTITLED_STATUSES }, current_period_end: { $gt: now }, starts_at: { $lte: now } })
    .sort({ current_period_end: -1 })
    .lean();
  if (!subs.length) return null;
  if (!minimumPlanId) return subs[0]!;
  const need = await tierOf(minimumPlanId);
  for (const s of subs) if (s.plan_id === minimumPlanId || (await tierOf(s.plan_id)) >= need) return s;
  return null;
}

export const subscriptionModels = [SubscriptionPlan, PlanFeature, Subscription];
