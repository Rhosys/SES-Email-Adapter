import { Duration } from 'luxon';

// ---------------------------------------------------------------------------
// Retention tiers
// ---------------------------------------------------------------------------

// ISO 8601 durations stored on DynamoDB Signal records
export type RetentionDuration = 'P1Y' | 'P5Y' | 'P1000Y';

// User-facing retention labels — NEVER stored, derived at API response time
export type UserDisplayedRetention = '1 year' | '5 years' | 'forever';

// ---------------------------------------------------------------------------
// Plan types
// ---------------------------------------------------------------------------

export type BillingPlan = 'Trial' | 'Free' | 'Beta' | 'Paid' | 'Lifetime' | 'Premium' | 'Internal' | 'Enterprise';

// ---------------------------------------------------------------------------
// RetentionForPlan — the new interface
// ---------------------------------------------------------------------------

export interface RetentionForPlan {
  retentionDuration: RetentionDuration;
}

// ---------------------------------------------------------------------------
// Plan → retention mapping
// ---------------------------------------------------------------------------

/**
 * Returns the retention configuration for a given billing plan.
 *
 * - Free/Beta: 1 year retention
 * - Paid/Lifetime: 5 year retention
 * - Premium/Internal: 1000 year retention (effectively forever)
 */
export function getRetentionForPlan(plan: BillingPlan): RetentionForPlan {
  switch (plan) {
    case 'Trial':
    case 'Free':
    case 'Beta':
      return { retentionDuration: 'P1Y' };
    case 'Paid':
    case 'Lifetime':
      return { retentionDuration: 'P5Y' };
    case 'Premium':
    case 'Internal':
    case 'Enterprise':
      return { retentionDuration: 'P1000Y' };
  }
}

/**
 * Derives the user-facing retention label from a stored retentionDuration.
 * This is NEVER stored — only computed at API response time.
 */
export function getUserDisplayedRetention(retentionDuration: RetentionDuration): UserDisplayedRetention {
  switch (retentionDuration) {
    case 'P1Y': return '1 year';
    case 'P5Y': return '5 years';
    case 'P1000Y': return 'forever';
  }
}

/**
 * Converts an ISO 8601 duration to seconds using luxon Duration parsing.
 */
export function retentionDurationToSeconds(duration: RetentionDuration): number {
  const d = Duration.fromISO(duration);
  if (!d.isValid) throw new Error(`Invalid ISO 8601 duration: ${duration}`);
  return Math.floor(d.as('seconds'));
}

// ---------------------------------------------------------------------------
// Tier ordering for plan limit validation
// ---------------------------------------------------------------------------

// Tier index mapping (higher index = more retention)
const TIER_INDEX: Record<RetentionDuration, number> = {
  'P1Y': 0,
  'P5Y': 1,
  'P1000Y': 2,
};

/**
 * Returns the numeric index for a retention duration.
 * Higher index = more retention.
 */
export function tierIndex(duration: RetentionDuration): number {
  return TIER_INDEX[duration];
}

/**
 * Plan max tiers (what each plan type allows)
 */
const PLAN_MAX_TIER: Record<BillingPlan, RetentionDuration> = {
  Trial: 'P1Y',
  Free: 'P1Y',
  Beta: 'P1Y',
  Paid: 'P5Y',
  Lifetime: 'P5Y',
  Premium: 'P1000Y',
  Internal: 'P1000Y',
  Enterprise: 'P1000Y',
};

/**
 * Checks if a requested retention duration is within the plan's limits.
 */
export function isWithinPlanLimit(requestedDuration: RetentionDuration, plan: BillingPlan): boolean {
  const maxDuration = PLAN_MAX_TIER[plan];
  return tierIndex(requestedDuration) <= tierIndex(maxDuration);
}
