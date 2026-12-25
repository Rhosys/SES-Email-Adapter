// ---------------------------------------------------------------------------
// ThreadMatcher — single owner for all pgvector/Aurora operations.
// Implements both ThreadMatcherPort (processor reads) and MultiClusterAuroraWriter
// (processor + reindex writes). Uses Drizzle ORM for type-safe queries.
// ---------------------------------------------------------------------------

import { RDSDataClient } from "@aws-sdk/client-rds-data";
import { drizzle } from "drizzle-orm/aws-data-api/pg";
import { eq, and, sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { getRegistryById, getPrimaryThreadMatcherRegistry, type ClusterRegistryEntry } from "../embedding/cluster-registry.js";
import { threadEmbeddings } from "./schema.js";
import { dynamo, SIGNALS_TABLE } from "./shared.js";
import { ok, err, dbError, auroraError, auroraSchemaMismatchError } from "../errors.js";
import type { AuroraQueryError, DbError, Result } from "../errors.js";
import type { ThreadMatcherPort } from "../processor/incoming-email-processor.js";
import type { Thread } from "../types/index.js";
import { retentionTtl } from "../retention.js";
import { isSameSenderOrganization } from "../sender-organization.js";
import type { RetentionDuration } from "../retention.js";
import type { AwsDataApiPgDatabase } from "drizzle-orm/aws-data-api/pg";
import type { Logger } from "../logger.js";

// ---------------------------------------------------------------------------
// Vector literal helper — RDS Data API cannot implicitly cast text → vector.
// All embedding values MUST go through this function. See static-analysis test.
// ---------------------------------------------------------------------------

/** Serialize number[] into a pg vector literal with explicit ::vector cast. */
// toVector:
export function toVector(embedding: number[]) {
  return sql`${`[${embedding.join(",")}]`}::vector`;
}

// ---------------------------------------------------------------------------
// Interface — re-exported so existing imports keep working
// ---------------------------------------------------------------------------

export interface MultiClusterAuroraWriter {
  upsertEmbedding(opts: {
    registryId: string;
    threadId: string;
    accountId: string;
    recipientAddress: string;
    embedding: number[];
    signalId: string;
    senderOrganization?: string;
    retentionDuration?: RetentionDuration;
    createdAt?: string;
  }): Promise<Result<void, AuroraQueryError | DbError>>;

  findMatch(opts: {
    registryId: string;
    accountId: string;
    recipientAddress: string;
    embedding: number[];
    senderOrganization?: string;
  }): Promise<Result<{ threadId: string } | null, AuroraQueryError | DbError>>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const THREAD_MATCH_THRESHOLD = 0.5;
// Nearest candidates fetched per match so a vetoed nearest row (different sender organization)
// does not hide a valid next-nearest one.
const MATCH_CANDIDATE_LIMIT = 5;
const SEARCH_THRESHOLD = 0.75;
const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 1000;

// Aurora auto-pause resume retry: exponential backoff up to 60s total
const RESUME_MAX_ATTEMPTS = 8;
const RESUME_BASE_DELAY_MS = 2000;

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

const threadPk = (accountId: string, id: string) => `ACCT#${accountId}#ARC#${id}`;
const ITEM_SK = "#";

// ---------------------------------------------------------------------------
// Drizzle error unwrapping — DrizzleQueryError wraps SDK errors, replacing
// .message with the SQL text. Classification must inspect .cause to reach
// the original SDK error's .name, .message, and .$metadata.
// ---------------------------------------------------------------------------

type ClassifiableError = { name?: string; message?: string; code?: string; $metadata?: { httpStatusCode?: number } };

function classifiableError(e: unknown): ClassifiableError {
  if (e instanceof DrizzleQueryError && e.cause) return e.cause as ClassifiableError;
  return e as ClassifiableError;
}

// ---------------------------------------------------------------------------
// Aurora error classification
// ---------------------------------------------------------------------------

// The RDS Data API reports a missing column/table/type as a BadRequestException whose only
// distinguishing detail is the Postgres message text (no structured SQLSTATE), so a schema
// mismatch can only be recognised by matching the message.
const SCHEMA_MISMATCH_PATTERNS = [
  /column .* does not exist/i,
  /relation .* does not exist/i,
  /type .* does not exist/i,
  /(undefined|unknown) (column|table)/i,
];

const REQUEST_REJECTED_ERROR_NAMES = ["BadRequestException", "ValidationException", "AccessDeniedException", "ForbiddenException", "NotFoundException"];

export function toAuroraQueryError(e: unknown, operation: string): AuroraQueryError {
  const error = classifiableError(e);
  const cause = e instanceof Error ? e : new Error(errorReason(e));
  const message = errorReason(e);
  const status = error?.$metadata?.httpStatusCode;

  if (SCHEMA_MISMATCH_PATTERNS.some(pattern => pattern.test(message))) return auroraSchemaMismatchError(cause, operation, message);
  if (error?.name === "StatementTimeoutException") return auroraError("statement_timeout", cause, operation, message);
  // Postgres SQLSTATE 55P03 surfaces only in the message text, as a BadRequestException.
  if (/lock timeout/i.test(message)) return auroraError("table_locked", cause, operation, message);
  if (error?.name === "ThrottlingException" || error?.code === "ThrottlingException" || status === 429) return auroraError("throttled", cause, operation, message);
  if (error?.name === "ServiceUnavailableError" || error?.name === "InternalServerErrorException" || (status != null && status >= 500)) return auroraError("service_unavailable", cause, operation, message);
  if (error?.name === "NetworkingError" || message.includes("Connection reset")) return auroraError("connection_lost", cause, operation, message);
  if (message.includes("resuming after being auto-paused")) return auroraError("cluster_resuming", cause, operation, message);
  if ((error?.name != null && REQUEST_REJECTED_ERROR_NAMES.includes(error.name)) || (status != null && status >= 400)) return auroraError("request_rejected", cause, operation, message);
  return auroraError("unrecognized", cause, operation, message);
}

function shouldRetryInline(failure: AuroraQueryError): boolean {
  switch (failure.kind) {
    case "aurora_schema_mismatch":
      return false;
    case "aurora_error":
      switch (failure.type) {
        case "statement_timeout":
        case "table_locked":
        case "throttled":
        case "service_unavailable":
        case "connection_lost":
        case "cluster_resuming":
          return true;
        case "request_rejected":
        case "unrecognized":
          return false;
        default:
          return failure.type satisfies never;
      }
    default:
      return failure satisfies never;
  }
}

// DrizzleQueryError's own .message is "Failed query: <sql> params: <values>" — useful for
// debugging but it embeds bound parameter values (e.g. thread IDs), which don't belong in a
// log title. The unwrapped cause's .message carries the actual driver/SDK failure reason
// without the query dump, so prefer that for anything meant to be read as a short "why".
// The full error (query text included) still reaches the log via the `error` context field.
function errorReason(e: unknown): string {
  const error = classifiableError(e);
  if (error != null && typeof error === "object" && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  return e instanceof Error ? e.message : String(e);
}

const LOCK_TIMEOUT = "2s";

/**
 * Starts every Aurora transaction: scopes it to the account for row-level security, and bounds how
 * long a statement waits for a lock. A migration holding the table makes the statement fail as
 * table_locked after LOCK_TIMEOUT (and be retried) instead of queueing every later query behind it.
 */
async function scopeTransaction(tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> }, accountId: string): Promise<void> {
  await tx.execute(sql`SELECT set_config('app.current_account_id', ${accountId}, true), set_config('lock_timeout', ${sql.raw(`'${LOCK_TIMEOUT}'`)}, true)`);
}

// ---------------------------------------------------------------------------
// Retry helper
// ---------------------------------------------------------------------------

// Never throws — every terminal failure comes back as an err(AuroraQueryError) carrying the
// operation name, so callers get context without having to wrap this in their own
// try/catch. The retry decision and retry counts stay internal — callers only see what happened.
async function withRetry<T>(fn: () => Promise<T>, logger: Logger, operation: string): Promise<Result<T, AuroraQueryError>> {
  let maxAttempts = MAX_ATTEMPTS;
  let baseDelay = BASE_DELAY_MS;

  for (let attempt = 0; ; attempt++) {
    try {
      return ok(await fn());
    } catch (e) {
      const failure = toAuroraQueryError(e, operation);
      const isResuming = failure.kind === "aurora_error" && failure.type === "cluster_resuming";

      if (isResuming && maxAttempts === MAX_ATTEMPTS) {
        maxAttempts = RESUME_MAX_ATTEMPTS;
        baseDelay = RESUME_BASE_DELAY_MS;
        logger.info("Aurora cluster is resuming from auto-pause — switching to extended retry budget", { code: "aurora.resume_detected", operation, attempt });
      }

      if (!shouldRetryInline(failure)) {
        logger.error(`Aurora query failed with non-transient error — no retry: ${failure.message}`, { code: "aurora.non_transient", operation, attempt, error: e });
        return err(failure);
      }

      if (attempt >= maxAttempts - 1) {
        logger.warn(`Aurora query failed after all retry attempts exhausted: ${failure.message}`, { code: "aurora.retries_exhausted", operation, attempts: maxAttempts, error: e });
        return err(failure);
      }

      const delayMs = Math.min(baseDelay * Math.pow(2, attempt), 8000);
      const retryContext = { code: "aurora.retry", operation, attempt, maxAttempts, nextDelayMs: delayMs, error: e };
      if (isResuming) {
        // Expected and self-resolving — nothing actionable, so this doesn't warrant a WARN.
        // The one-time "aurora.resume_detected" info log above already flags the transition.
        logger.info(`Aurora query retrying while cluster resumes from auto-pause: ${failure.message}`, retryContext);
      } else {
        logger.warn(`Aurora query failed — retrying: ${failure.message}`, retryContext);
      }
      await sleep(delayMs);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Per-cluster Drizzle db instance cache
// ---------------------------------------------------------------------------

const dbCache = new Map<string, AwsDataApiPgDatabase>();

function getDbForCluster(cluster: ClusterRegistryEntry): AwsDataApiPgDatabase {
  let db = dbCache.get(cluster.registryId);
  if (!db) {
    const client = new RDSDataClient({});
    db = drizzle(client, {
      database: cluster.databaseName,
      secretArn: cluster.secretArn,
      resourceArn: cluster.clusterArn,
    });
    dbCache.set(cluster.registryId, db);
  }
  return db;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class ThreadMatcher implements ThreadMatcherPort, MultiClusterAuroraWriter {
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  // ---------------------------------------------------------------------------
  // ThreadMatcherPort — processor reads (uses primary cluster, returns full Thread)
  // ---------------------------------------------------------------------------

  async findMatch(accountId: string, recipientAddress: string, embedding: number[], senderOrganization?: string): Promise<Result<Thread | null, AuroraQueryError | DbError>>;
  async findMatch(opts: { registryId: string; accountId: string; recipientAddress: string; embedding: number[]; senderOrganization?: string }): Promise<Result<{ threadId: string } | null, AuroraQueryError | DbError>>;
  async findMatch(
    accountIdOrOpts: string | { registryId: string; accountId: string; recipientAddress: string; embedding: number[]; senderOrganization?: string },
    recipientAddress?: string,
    embedding?: number[],
    senderOrganization?: string,
  ): Promise<Result<Thread | null, AuroraQueryError | DbError> | Result<{ threadId: string } | null, AuroraQueryError | DbError>> {
    if (typeof accountIdOrOpts === "string") {
      return this.findMatchForThreadMatcher(accountIdOrOpts, recipientAddress!, embedding!, senderOrganization);
    }
    return this.findMatchForCluster(accountIdOrOpts);
  }

  /**
   * Picks the nearest candidate whose sender organization does not veto the match. The veto fails
   * open — it only rejects when both sides carry an organization and they clearly differ — so
   * candidates without one (older rows, personal email) still match on similarity alone.
   */
  private selectNonVetoedCandidate(
    candidates: Array<{ threadId: string; senderOrganization: string | null }>,
    senderOrganization: string | undefined,
    context: { accountId: string; recipientAddress: string },
  ): string | null {
    for (const candidate of candidates) {
      if (isSameSenderOrganization(candidate.senderOrganization, senderOrganization)) return candidate.threadId;
      this.logger.info("Similarity candidate vetoed — sender organization differs.", {
        code: "thread_matcher.sender_organization_veto",
        accountId: context.accountId,
        recipientAddress: context.recipientAddress,
        candidateThreadId: candidate.threadId,
        candidateSenderOrganization: candidate.senderOrganization,
        senderOrganization,
      });
    }
    return null;
  }

  private async findMatchForThreadMatcher(accountId: string, recipientAddress: string, embedding: number[], senderOrganization?: string): Promise<Result<Thread | null, AuroraQueryError | DbError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const threadIdResult = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await scopeTransaction(tx, accountId);

        return tx
          .select({ threadId: threadEmbeddings.threadId, senderOrganization: threadEmbeddings.senderOrganization })
          .from(threadEmbeddings)
          .where(and(
            eq(threadEmbeddings.accountId, accountId),
            eq(threadEmbeddings.recipientAddress, recipientAddress),
            sql`${threadEmbeddings.embedding} <=> ${toVector(embedding)} < ${THREAD_MATCH_THRESHOLD}`,
          ))
          .orderBy(sql`${threadEmbeddings.embedding} <=> ${toVector(embedding)}`)
          .limit(MATCH_CANDIDATE_LIMIT);
      });
    }, this.logger, "findMatch");
    if (threadIdResult.isErr()) return err(threadIdResult.error);
    const threadId = this.selectNonVetoedCandidate(threadIdResult.value, senderOrganization, { accountId, recipientAddress });

    if (!threadId) return ok(null);

    try {
      const threadResult = await dynamo.send(new GetCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: threadPk(accountId, threadId), sk: ITEM_SK },
      }));

      if (!threadResult.Item) {
        this.logger.warn(`Aurora matched threadId but DDB thread is missing — orphaned embedding. Treating as no match. accountId=${accountId}`, { code: "thread_matcher.ghost_thread", levelThreshold: 2, threadId, accountId, recipientAddress, matchedData: { threadId, accountId, recipientAddress } });

        // Prune orphaned embeddings so this ghost thread never matches again — best-effort,
        // not fatal to the lookup: on failure it just retries the next time this thread matches.
        const pruneResult = await withRetry(async () => {
          await db.transaction(async (tx) => {
            await scopeTransaction(tx, accountId);
            await tx.delete(threadEmbeddings).where(and(
              eq(threadEmbeddings.threadId, threadId),
              eq(threadEmbeddings.accountId, accountId),
            ));
          });
        }, this.logger, "deleteGhostEmbeddings");
        if (pruneResult.isErr()) {
          this.logger.warn("Failed to delete orphaned embeddings — will retry on next match.", { code: "thread_matcher.ghost_thread_prune_failed", threadId, accountId, error: pruneResult.error });
        } else {
          this.logger.info("Deleted orphaned embeddings for ghost thread.", { code: "thread_matcher.ghost_thread_pruned", threadId, accountId });
        }

        return ok(null);
      }

      return ok(threadResult.Item as Thread);
    } catch (e) {
      return err(dbError(e, { operation: "findMatch.getThread" }));
    }
  }

  private async findMatchForCluster(opts: {
    registryId: string;
    accountId: string;
    recipientAddress: string;
    embedding: number[];
    senderOrganization?: string;
  }): Promise<Result<{ threadId: string } | null, AuroraQueryError | DbError>> {
    const cluster = getRegistryById(opts.registryId);
    if (!cluster) return err(dbError(`Cluster "${opts.registryId}" not found in CLUSTER_REGISTRY`));
    const db = getDbForCluster(cluster);

    const result = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await scopeTransaction(tx, opts.accountId);

        return tx
          .select({ threadId: threadEmbeddings.threadId, senderOrganization: threadEmbeddings.senderOrganization })
          .from(threadEmbeddings)
          .where(and(
            eq(threadEmbeddings.accountId, opts.accountId),
            eq(threadEmbeddings.recipientAddress, opts.recipientAddress),
            sql`${threadEmbeddings.embedding} <=> ${toVector(opts.embedding)} < ${THREAD_MATCH_THRESHOLD}`,
          ))
          .orderBy(sql`${threadEmbeddings.embedding} <=> ${toVector(opts.embedding)}`)
          .limit(MATCH_CANDIDATE_LIMIT);
      });
    }, this.logger, "findMatchForCluster");
    if (result.isErr()) return err(result.error);
    const threadId = this.selectNonVetoedCandidate(result.value, opts.senderOrganization, opts);
    return ok(threadId ? { threadId } : null);
  }

  // ---------------------------------------------------------------------------
  // Vector search — account-scoped cosine similarity returning top-N threadIds
  // ---------------------------------------------------------------------------

  async searchByVector(accountId: string, embedding: number[], limit: number): Promise<Result<string[], AuroraQueryError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const rowsResult = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await scopeTransaction(tx, accountId);

        // With multi-row embeddings (one per signal), DISTINCT ON deduplicates at DB level:
        // inner query picks closest embedding per thread, outer sorts by global distance.
        const result = await tx.execute(sql`
          SELECT thread_id FROM (
            SELECT DISTINCT ON (thread_id) thread_id, embedding <=> ${toVector(embedding)} AS dist
            FROM thread_embeddings
            WHERE account_id = ${accountId}
              AND embedding <=> ${toVector(embedding)} < ${SEARCH_THRESHOLD}
            ORDER BY thread_id, embedding <=> ${toVector(embedding)}
          ) sub
          ORDER BY dist
          LIMIT ${limit}
        `);
        return result.rows as Array<{ thread_id: string }>;
      });
    }, this.logger, "searchByVector");
    if (rowsResult.isErr()) return err(rowsResult.error);

    return ok(rowsResult.value.map(r => r.thread_id));
  }

  /** Threads that arrived at any of these alias addresses, most recently embedded first. Exact matches only, so the (account_id, recipient_address) index serves the lookup. */
  async searchByRecipientAddresses(accountId: string, recipientAddresses: string[], limit: number): Promise<Result<string[], AuroraQueryError>> {
    if (recipientAddresses.length === 0) return ok([]);
    const db = getDbForCluster(getPrimaryThreadMatcherRegistry());

    const rowsResult = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await scopeTransaction(tx, accountId);
        const result = await tx.execute(sql`
          SELECT thread_id FROM thread_embeddings
          WHERE account_id = ${accountId}
            AND recipient_address IN (${sql.join(recipientAddresses.map(address => sql`${address}`), sql`, `)})
          GROUP BY thread_id
          ORDER BY MAX(updated_at) DESC
          LIMIT ${limit}
        `);
        return result.rows as Array<{ thread_id: string }>;
      });
    }, this.logger, "searchByRecipientAddresses");
    if (rowsResult.isErr()) return err(rowsResult.error);

    return ok(rowsResult.value.map(r => r.thread_id));
  }

  // ---------------------------------------------------------------------------
  // Embedding existence check — used by healthcheck validation
  // ---------------------------------------------------------------------------

  async hasEmbedding(threadId: string): Promise<Result<boolean, AuroraQueryError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const rowsResult = await withRetry(async () => {
      return db
        .select({ threadId: threadEmbeddings.threadId })
        .from(threadEmbeddings)
        .where(eq(threadEmbeddings.threadId, threadId))
        .limit(1);
    }, this.logger, "hasEmbedding");
    if (rowsResult.isErr()) return err(rowsResult.error);
    return ok(rowsResult.value.length > 0);
  }

  // ---------------------------------------------------------------------------
  // MultiClusterAuroraWriter — upserts
  // ---------------------------------------------------------------------------

  async upsertEmbedding(threadId: string, embedding: number[], accountId: string, recipientAddress: string, signalId: string): Promise<Result<void, AuroraQueryError | DbError>>;
  async upsertEmbedding(opts: { registryId: string; threadId: string; accountId: string; recipientAddress: string; embedding: number[]; signalId: string; senderOrganization?: string; retentionDuration?: RetentionDuration; createdAt?: string }): Promise<Result<void, AuroraQueryError | DbError>>;
  async upsertEmbedding(
    threadIdOrOpts: string | { registryId: string; threadId: string; accountId: string; recipientAddress: string; embedding: number[]; signalId: string; senderOrganization?: string; retentionDuration?: RetentionDuration; createdAt?: string },
    embedding?: number[],
    accountId?: string,
    recipientAddress?: string,
    signalId?: string,
  ): Promise<Result<void, AuroraQueryError | DbError>> {
    if (typeof threadIdOrOpts === "string") {
      const cluster = getPrimaryThreadMatcherRegistry();
      return this.upsertToCluster({
        registryId: cluster.registryId,
        threadId: threadIdOrOpts,
        accountId: accountId!,
        recipientAddress: recipientAddress!,
        embedding: embedding!,
        signalId: signalId!,
      });
    }
    return this.upsertToCluster(threadIdOrOpts);
  }

  private async upsertToCluster(opts: {
    registryId: string;
    threadId: string;
    accountId: string;
    recipientAddress: string;
    embedding: number[];
    signalId: string;
    senderOrganization?: string;
    retentionDuration?: RetentionDuration;
    createdAt?: string;
  }): Promise<Result<void, AuroraQueryError | DbError>> {
    const cluster = getRegistryById(opts.registryId);
    if (!cluster) return err(dbError(`Cluster "${opts.registryId}" not found in CLUSTER_REGISTRY`));
    const db = getDbForCluster(cluster);

    // Derive the embedding-row expiry from retention at the write boundary — same rule as the DDB
    // ttl. When retention is absent/infinite (retentionTtl → undefined), Aurora keeps its own
    // bounded default (2 years); the search index is not the system of record, so vectors need not
    // outlive that even for infinite-retention signals.
    const ttl = opts.retentionDuration != null && opts.createdAt != null
      ? retentionTtl(opts.retentionDuration, opts.createdAt)
      : undefined;
    const expiresAt = ttl != null ? sql`to_timestamp(${ttl})` : sql`now() + interval '2 years'`;

    const result = await withRetry(async () => {
      await db.transaction(async (tx) => {
        await scopeTransaction(tx, opts.accountId);

        await tx
          .insert(threadEmbeddings)
          .values({
            signalId: opts.signalId,
            threadId: opts.threadId,
            accountId: opts.accountId,
            recipientAddress: opts.recipientAddress,
            senderOrganization: opts.senderOrganization ?? null,
            embedding: toVector(opts.embedding),
            updatedAt: sql`now()`,
            expiresAt,
          })
          .onConflictDoUpdate({
            target: [threadEmbeddings.signalId, threadEmbeddings.threadId, threadEmbeddings.accountId, threadEmbeddings.recipientAddress],
            set: {
              senderOrganization: opts.senderOrganization ?? null,
              embedding: toVector(opts.embedding),
              updatedAt: sql`now()`,
              expiresAt,
            },
          });
      });
    }, this.logger, "upsertEmbedding");
    if (result.isErr()) return err(result.error);
    return ok(undefined);
  }

  // ---------------------------------------------------------------------------
  // Delete all embeddings for a thread — used when reprocessing empties a thread
  // ---------------------------------------------------------------------------

  async deleteEmbeddingsForThread(accountId: string, threadId: string): Promise<Result<void, AuroraQueryError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const result = await withRetry(async () => {
      await db.transaction(async (tx) => {
        await scopeTransaction(tx, accountId);
        await tx.delete(threadEmbeddings).where(and(
          eq(threadEmbeddings.threadId, threadId),
          eq(threadEmbeddings.accountId, accountId),
        ));
      });
    }, this.logger, "deleteEmbeddingsForThread");
    if (result.isErr()) return err(result.error);
    return ok(undefined);
  }
}

// ---------------------------------------------------------------------------
// Factory export — handler provides the logger
// ---------------------------------------------------------------------------

export function createSearchDatabase(logger: Logger): ThreadMatcher {
  return new ThreadMatcher(logger);
}
