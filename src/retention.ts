// ---------------------------------------------------------------------------
// Retention model for extracted content bucket
//
// This module handles retention for the extracted content S3 bucket (images,
// attachments). It uses S3 lifecycle tags to control object expiration:
//   - "365"  → 1 year lifecycle rule
//   - "3650" → 10 year lifecycle rule
//   - null   → no tag, object lives forever
//
// Separate from embedding/retention-tier.ts which handles the email inbox bucket.
// ---------------------------------------------------------------------------

import { Duration } from "luxon";

/**
 * Any valid ISO 8601 duration string, or "Infinity" for no expiration.
 * The API schema (src/api/schemas.ts) has its own zod enum for validation —
 * this internal type is intentionally open to support any parseable duration.
 */
export type RetentionDuration = string;

/**
 * S3 lifecycle tag value for the extracted content bucket.
 * - "365"  → expires after 365 days
 * - "3650" → expires after 3650 days
 * - null   → no lifecycle rule applies (forever)
 */
export type S3RetentionTag = "365" | "3650" | null;

/**
 * Converts a retention duration to seconds (for computing DynamoDB TTL).
 * Returns null for "Infinity" or unparseable durations (item lives forever, no TTL set).
 */
export function durationToSeconds(duration: RetentionDuration): number | null {
  if (duration === "Infinity") return null;
  const d = Duration.fromISO(duration);
  if (!d.isValid) return null;
  return Math.floor(d.as("seconds"));
}

/**
 * Derives the DynamoDB/Aurora TTL (epoch seconds) for a record from its retention duration and
 * creation time: createdAt + retentionDuration. Returns undefined when retention is absent or
 * infinite/unparseable — the record then has no expiry and lives forever.
 *
 * This is the single source of truth for turning retention into an expiry timestamp. TTL is never
 * stored on domain types; every write boundary (saveSignal, saveThread) and every consumer that
 * needs an expiry (Aurora embeddings) derives it here from retentionDuration + createdAt.
 */
export function retentionTtl(retentionDuration: RetentionDuration | undefined, createdAt: string): number | undefined {
  if (retentionDuration == null) return undefined;
  const seconds = durationToSeconds(retentionDuration);
  if (seconds == null) return undefined;
  return Math.floor(new Date(createdAt).getTime() / 1000) + seconds;
}

/**
 * Maps a retention duration to the appropriate S3 lifecycle tag.
 * Durations ≤ 1 year get the 365-day tag, 2–10 years get the 3650-day tag,
 * and >10 years or Infinity get no tag (live forever).
 */
export function retentionToS3Tag(duration: RetentionDuration): S3RetentionTag {
  if (duration === "Infinity") return null;
  const seconds = durationToSeconds(duration);
  if (seconds === null) return null;
  const oneYear = 365 * 24 * 60 * 60;
  const tenYears = 10 * oneYear;
  if (seconds <= oneYear) return "365";
  if (seconds <= tenYears) return "3650";
  return null;
}

/**
 * Context needed to resolve retention.
 */
export interface RetentionAccountContext {
  /** Account-level default retention, if configured */
  retentionDuration?: RetentionDuration;
}

/**
 * Email/alias config relevant to retention resolution.
 */
export interface RetentionEmailConfig {
  /** Alias-level retention override, if configured */
  retentionDuration?: RetentionDuration;
}

/**
 * Resolves the effective retention duration using priority:
 *   1. Rule action override (explicit per-signal)
 *   2. Alias-level retention (per receiving address)
 *   3. Account-level default
 *   4. System default: P3M
 */
export function resolveRetention(
  accountCtx: RetentionAccountContext,
  aliasConfig: RetentionEmailConfig | null,
  ruleOverride?: RetentionDuration,
): RetentionDuration {
  if (ruleOverride) return ruleOverride;
  if (aliasConfig?.retentionDuration) return aliasConfig.retentionDuration;
  if (accountCtx.retentionDuration) return accountCtx.retentionDuration;
  return "P3M";
}

/** Luxon (and the UI) count a month as 30 days when converting a duration to seconds. */
const MONTH_SECONDS = 30 * 24 * 60 * 60;

/** An unsaved thread never lands closer than this to expiry. */
const MINIMUM_REMAINING_AFTER_UNSAVE_SECONDS = MONTH_SECONDS;

/**
 * The retention an item gets when it is unsaved: the account's CURRENT retention (not whatever the item last
 * recorded — a saved item is exactly the kind that stopped receiving mail, so its stored value may be long
 * stale), lengthened if needed so at least a month remains. A thread that sat saved for years would otherwise
 * come back with an expiry already in the past and be swept almost immediately.
 *
 * The floor is expressed as a longer retentionDuration (whole months, rounded up) rather than a separate
 * ttl, so `ttl = createdAt + retentionDuration` still holds for the item — the UI and Aurora both derive
 * expiry from exactly that. A retention that already leaves a month is returned untouched.
 */
export function retentionAfterUnsave(
  accountRetention: RetentionDuration | undefined,
  createdAt: string,
  now: Date = new Date(),
): { retentionDuration: RetentionDuration; ttl: number | undefined } {
  const resolved = resolveRetention({ ...(accountRetention ? { retentionDuration: accountRetention } : {}) }, null);
  const seconds = durationToSeconds(resolved);
  if (seconds === null) return { retentionDuration: resolved, ttl: undefined };

  const createdMs = new Date(createdAt).getTime();
  const naturalExpiryMs = createdMs + seconds * 1000;
  const earliestExpiryMs = now.getTime() + MINIMUM_REMAINING_AFTER_UNSAVE_SECONDS * 1000;
  if (naturalExpiryMs >= earliestExpiryMs) return { retentionDuration: resolved, ttl: retentionTtl(resolved, createdAt) };

  const months = Math.ceil((earliestExpiryMs - createdMs) / (MONTH_SECONDS * 1000));
  const retentionDuration = `P${months}M`;
  return { retentionDuration, ttl: retentionTtl(retentionDuration, createdAt) };
}
