import type { Result } from "neverthrow";
import { ok, err } from "neverthrow";

// --- Standalone error types (no composite unions) ---

export type DbError = { kind: "db_error"; message: string; cause: Error; lambdaRequestId?: string; operation?: string };
/** What Aurora (RDS Data API) reported. Says what happened only; each caller decides how to treat it. */
export type AuroraErrorType = "statement_timeout" | "table_locked" | "throttled" | "service_unavailable" | "connection_lost" | "cluster_resuming" | "request_rejected" | "unrecognized";
export type AuroraError = { kind: "aurora_error"; type: AuroraErrorType; message: string; cause: Error; operation: string };
/** The cluster's tables do not match the code: the applied migrations are behind `src/database/schema.ts`, or one failed to apply. */
export type AuroraSchemaMismatchError = { kind: "aurora_schema_mismatch"; message: string; cause: Error; operation: string };
export type AuroraQueryError = AuroraError | AuroraSchemaMismatchError;
export type NotFoundError = { kind: "not_found"; resource: string; id: string };
export type InvalidResponseError = { kind: "invalid_response" };
export type AuthressServiceError = { kind: "authress_service_error"; message: string; cause: Error };
export type BedrockError = { kind: "bedrock_error"; message: string; modelId: string; cause: Error };
export type AuthError = { kind: "auth_error"; message: string; cause: Error };
export type ProcessorError = { kind: "processor_error"; message: string; cause: Error };
export type NoAccountError = { kind: "no_account_for_recipient"; recipientAddress: string; compositeMailMessageId: string; expectedAccountId: string | undefined };
export type TransientSesError = { kind: "transient_ses_error"; errorName: string; httpStatus: number; cause: unknown };
export type PermanentSesError = { kind: "permanent_ses_error"; errorName: string; httpStatus: number; message: string; cause: unknown };
export type InvalidArgumentError = { kind: "invalid_argument"; argument: string; message: string };
export type UnknownSignalTypeError = { kind: "unknown_signal_type"; message: string; signalType: string; signalId: string };

export type ReindexSegmentProcessingError = { kind: "reindex_segment_processing_error"; segment: number; failureCount: number; failures: Array<{ signalId: string; cause: unknown }> };
export type ThreadIdCollisionError = { kind: "thread_id_collision"; message: string; threadId: string; existing: { sender: string; recipientAddress: string }; attempted: { sender: string; recipientAddress: string } };

// --- Constructor helpers ---

function toError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  if (typeof cause === "string") return new Error(cause);
  if (cause && typeof cause === "object" && "message" in cause && typeof (cause as { message: unknown }).message === "string") {
    return new Error((cause as { message: string }).message);
  }
  return new Error(JSON.stringify(cause));
}


/**
 * Best-effort human-readable message for any of our error kinds (all of which carry a
 * `message: string` field), a raw Error, or an arbitrary thrown value. Prefer this over
 * `instanceof Error` checks when logging a Result's `.error` — our error kinds are plain
 * objects, not Error instances, so `instanceof Error` always falls through to
 * JSON.stringify() for them, which loses the message behind a non-enumerable `cause`.
 */
const SIBLING_SEPARATOR = " —— ";

/** The human-readable token a single error node contributes, ignoring its children. */
function ownToken(e: unknown): string | undefined {
  if (e instanceof Error) return e.message || undefined;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    if (typeof o.message === "string" && o.message.length > 0) return o.message;
    // Error kinds that generate a known explanation carry it in `reason` (see the cause-vs-reason
    // convention) rather than `message`.
    if (typeof o.reason === "string" && o.reason.length > 0) return o.reason;
    // SES error kinds carry `errorName` instead of a top-level `message`.
    if (typeof o.errorName === "string" && o.errorName.length > 0) return o.errorName;
  }
  return undefined;
}

/** Child error nodes to descend into: an AggregateError's / `.errors` list, then `.cause`. */
function childErrors(e: unknown): unknown[] {
  if (e instanceof AggregateError) return e.errors;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    if (Array.isArray(o.errors)) return o.errors;
    if (o.cause !== undefined && o.cause !== null) return [o.cause];
  }
  return [];
}

/**
 * Walk an error tree collecting every human-readable message, joined into a single
 * path (outer → inner via ": ", sibling branches via " —— "). Never JSON.stringifies
 * a whole error object — the full structured error always belongs in the log's context
 * field, so the summary only needs the readable strings. Guards against cycles.
 *
 * `parentToken` is the own-token of the node above; a node whose own-token repeats it
 * (e.g. a ProcessorError wrapping an AggregateError with the same message) contributes
 * no duplicate text but still descends into its children.
 */
function walkErrorMessages(e: unknown, seen: WeakSet<object>, parentToken?: string): string {
  if (e && typeof e === "object") {
    if (seen.has(e)) return "";
    seen.add(e);
  }
  const rawOwn = ownToken(e);
  const own = rawOwn === parentToken ? undefined : rawOwn;
  const childText = childErrors(e)
    .map((child) => walkErrorMessages(child, seen, rawOwn ?? parentToken))
    .filter((s) => s.length > 0)
    .join(SIBLING_SEPARATOR);
  if (own && childText) return `${own}: ${childText}`;
  return own ?? childText;
}

/**
 * Best-effort human-readable summary for any of our error kinds, a raw Error, an
 * AggregateError, or an arbitrary thrown value. Walks the whole error tree (including
 * nested `cause` chains and AggregateError children) and joins the readable messages.
 * Prefer this over `instanceof Error` checks when logging a Result's `.error`.
 */
export function errorMessage(e: unknown): string {
  const walked = walkErrorMessages(e, new WeakSet(), undefined);
  if (walked.length > 0) return walked;
  // Nothing readable anywhere in the tree — fall back to the kind, never a raw dump.
  if (e && typeof e === "object" && "kind" in e && typeof (e as { kind: unknown }).kind === "string") {
    return (e as { kind: string }).kind;
  }
  return "unknown error";
}

export const dbError = (cause: unknown, extra?: { lambdaRequestId?: string; operation?: string }): DbError => {
  const error = toError(cause);
  const result: DbError = { kind: "db_error", message: error.message, cause: error };
  if (extra?.lambdaRequestId !== undefined) result.lambdaRequestId = extra.lambdaRequestId;
  if (extra?.operation !== undefined) result.operation = extra.operation;
  return result;
};
export const auroraError = (type: AuroraErrorType, cause: Error, operation: string, message: string = cause.message): AuroraError => ({ kind: "aurora_error", type, message, cause, operation });
export const auroraSchemaMismatchError = (cause: Error, operation: string, message: string = cause.message): AuroraSchemaMismatchError => ({ kind: "aurora_schema_mismatch", message, cause, operation });
export const notFoundError = (resource: string, id: string): NotFoundError => ({ kind: "not_found", resource, id });
export const invalidResponseError = (): InvalidResponseError => ({ kind: "invalid_response" });
export const authressServiceError = (cause: unknown): AuthressServiceError => {
  const error = toError(cause);
  return { kind: "authress_service_error", message: error.message, cause: error };
};
export const bedrockError = (modelId: string, cause: unknown): BedrockError => {
  const error = toError(cause);
  return { kind: "bedrock_error", message: error.message, modelId, cause: error };
};
export const authError = (cause: unknown): AuthError => {
  const error = toError(cause);
  return { kind: "auth_error", message: error.message, cause: error };
};
export const processorError = (cause: unknown): ProcessorError => {
  const error = toError(cause);
  // `message` stays the top-level summary only. The full sub-error detail lives in
  // `cause` (walked by errorMessage() at log time) and in the log's structured
  // context — never flattened into this string via JSON.stringify.
  return { kind: "processor_error", message: error.message, cause: error };
};
export const noAccountError = (recipientAddress: string, compositeMailMessageId: string, expectedAccountId?: string): NoAccountError => ({ kind: "no_account_for_recipient", recipientAddress, compositeMailMessageId, expectedAccountId });
export const reindexSegmentProcessingError = (segment: number, failures: Array<{ signalId: string; cause: unknown }>): ReindexSegmentProcessingError => ({ kind: "reindex_segment_processing_error", segment, failureCount: failures.length, failures });
export const threadIdCollisionError = (threadId: string, existing: { sender: string; recipientAddress: string }, attempted: { sender: string; recipientAddress: string }): ThreadIdCollisionError => ({ kind: "thread_id_collision", message: `Derived thread id ${threadId} already exists for a different conversation`, threadId, existing, attempted });
export const invalidArgumentError = (argument: string, message: string): InvalidArgumentError => ({ kind: "invalid_argument", argument, message });
export const unknownSignalTypeError = (signalType: string, signalId: string): UnknownSignalTypeError => ({ kind: "unknown_signal_type", message: `No API transform exists for signal type "${signalType}"`, signalType, signalId });
export const permanentSesError = (errorName: string, httpStatus: number, message: string, cause: unknown): PermanentSesError => ({ kind: "permanent_ses_error", errorName, httpStatus, message, cause });

// Re-export neverthrow primitives for convenience
export { ok, err };
export type { Result };
