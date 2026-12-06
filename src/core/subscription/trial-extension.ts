import { addCalendarMonths } from "./packages.js";
import type { SubscriptionData } from "./subscription.repository.js";

/** History event and audit action written when an operator extends trials in bulk. */
export const TRIAL_EXTENSION_EVENT = "trial_extended";
export const TRIAL_EXTENSION_AUDIT_ACTION = "subscription.trial_extended";

export enum TrialExtensionCategory {
  /** Never paid and the trial end is still ahead. */
  OnTrial = "on_trial",
  /** Never paid and the trial end has passed (including the grace period), or no end was recorded. */
  LapsedTrial = "lapsed_trial",
  /** Never paid and status was set to expired: provisioned with a zero-day trial or revoked by an operator. */
  Revoked = "revoked",
  /** Has a paid period: access follows current_period_end_at, so the trial does not apply. */
  Paid = "paid",
}

export type TrialExtensionOptions = { months: number; includeRevoked?: boolean; now?: Date };

export function trialExtensionCategory(current: SubscriptionData, now = new Date()): TrialExtensionCategory {
  if (current.current_period_end_at) return TrialExtensionCategory.Paid;
  if (current.status === "expired") return TrialExtensionCategory.Revoked;
  const end = current.trial_ends_at ? new Date(current.trial_ends_at) : null;
  return end && !Number.isNaN(end.getTime()) && end > now ? TrialExtensionCategory.OnTrial : TrialExtensionCategory.LapsedTrial;
}

export function isTrialExtensionEligible(category: TrialExtensionCategory, includeRevoked = false) {
  return category === TrialExtensionCategory.OnTrial || category === TrialExtensionCategory.LapsedTrial
    || (includeRevoked && category === TrialExtensionCategory.Revoked);
}

/**
 * Running trials move from their current end; lapsed or revoked trials restart from now.
 * Returns null when the subscription is not a trial this extension applies to.
 */
export function extendTrial(current: SubscriptionData, options: TrialExtensionOptions): SubscriptionData | null {
  const now = options.now ?? new Date();
  const months = Math.floor(options.months);
  if (!Number.isSafeInteger(months) || months < 1) throw new Error("Trial extension must be at least one whole month");
  if (!isTrialExtensionEligible(trialExtensionCategory(current, now), options.includeRevoked)) return null;
  const end = current.trial_ends_at ? new Date(current.trial_ends_at) : null;
  const base = end && !Number.isNaN(end.getTime()) && end > now ? end : now;
  return {
    ...current,
    status: current.status === "expired" ? "trial" : current.status,
    trial_starts_at: current.trial_starts_at ?? now.toISOString(),
    trial_ends_at: addCalendarMonths(base, months).toISOString(),
    updated_at: now.toISOString(),
  };
}
