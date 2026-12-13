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
import { ok, err, dbError } from "../errors.js";
import type { DbError, Result } from "../errors.js";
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
  }): Promise<Result<void, DbError>>;

  findMatch(opts: {
    registryId: string;
    accountId: string;
    recipientAddress: string;
    embedding: number[];
    senderOrganization?: string;
  }): Promise<Result<{ threadId: string } | null, DbError>>;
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
// Transient error detection
// ---------------------------------------------------------------------------

function isTransientError(e: unknown): boolean {
  const error = classifiableError(e);
  if (error == null || typeof error !== "object") return false;

  if (error.name === "StatementTimeoutException") return true;
  if (error.name === "ServiceUnavailableError") return true;
  if (error.name === "InternalServerErrorException") return true;
  if (error.code === "ThrottlingException") return true;
  if (error.name === "ThrottlingException") return true;

  const status = error.$metadata?.httpStatusCode;
  if (status != null && (status >= 500 || status === 429)) return true;

  if (error.name === "NetworkingError") return true;
  if (error.message?.includes("Connection reset")) return true;
  if (error.message?.includes("resuming after being auto-paused")) return true;

  return false;
}

function isAuroraResuming(e: unknown): boolean {
  const error = classifiableError(e);
  if (error == null || typeof error !== "object") return false;
  return error.message?.includes("resuming after being auto-paused") === true;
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

// ---------------------------------------------------------------------------
// Retry helper
// ---------------------------------------------------------------------------

// Never throws — every terminal failure comes back as an err(DbError) carrying the
// operation name, so callers get context without having to wrap this in their own
// try/catch. Retry counts stay internal to this function — nothing outside it acts on them.
async function withRetry<T>(fn: () => Promise<T>, logger: Logger, operation: string): Promise<Result<T, DbError>> {
  let lastError: unknown;
  let maxAttempts = MAX_ATTEMPTS;
  let baseDelay = BASE_DELAY_MS;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return ok(await fn());
    } catch (e) {
      lastError = e;

      if (isAuroraResuming(e) && maxAttempts === MAX_ATTEMPTS) {
        maxAttempts = RESUME_MAX_ATTEMPTS;
        baseDelay = RESUME_BASE_DELAY_MS;
        logger.info("Aurora cluster is resuming from auto-pause — switching to extended retry budget", { code: "aurora.resume_detected", operation, attempt });
      }

      if (!isTransientError(e)) {
        logger.error(`Aurora query failed with non-transient error — no retry: ${errorReason(e)}`, { code: "aurora.non_transient", operation, attempt, error: e });
        return err(dbError(e, { operation }));
      }

      if (attempt === maxAttempts - 1) {
        logger.warn(`Aurora query failed after all retry attempts exhausted: ${errorReason(e)}`, { code: "aurora.retries_exhausted", operation, attempts: maxAttempts, error: e });
        return err(dbError(e, { operation, transient: true }));
      }

      const delayMs = Math.min(baseDelay * Math.pow(2, attempt), 8000);
      const retryContext = { code: "aurora.retry", operation, attempt, maxAttempts, nextDelayMs: delayMs, error: e };
      if (isAuroraResuming(e)) {
        // Expected and self-resolving — nothing actionable, so this doesn't warrant a WARN.
        // The one-time "aurora.resume_detected" info log above already flags the transition.
        logger.info(`Aurora query retrying while cluster resumes from auto-pause: ${errorReason(e)}`, retryContext);
      } else {
        logger.warn(`Aurora query failed — retrying: ${errorReason(e)}`, retryContext);
      }
      await sleep(delayMs);
    }
  }
  return err(dbError(lastError, { operation }));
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

  async findMatch(accountId: string, recipientAddress: string, embedding: number[], senderOrganization?: string): Promise<Result<Thread | null, DbError>>;
  async findMatch(opts: { registryId: string; accountId: string; recipientAddress: string; embedding: number[]; senderOrganization?: string }): Promise<Result<{ threadId: string } | null, DbError>>;
  async findMatch(
    accountIdOrOpts: string | { registryId: string; accountId: string; recipientAddress: string; embedding: number[]; senderOrganization?: string },
    recipientAddress?: string,
    embedding?: number[],
    senderOrganization?: string,
  ): Promise<Result<Thread | null, DbError> | Result<{ threadId: string } | null, DbError>> {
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

  private async findMatchForThreadMatcher(accountId: string, recipientAddress: string, embedding: number[], senderOrganization?: string): Promise<Result<Thread | null, DbError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const threadIdResult = await withRetry(async () => {
      return db.transaction(async (tx) => {
        // SET LOCAL does not support parameterized values in PostgreSQL —
        // accountId is an internal value from DDB (not user input), safe to interpolate.
        await tx.execute(sql.raw(`SET LOCAL app.current_account_id = '${accountId.replace(/'/g, "''")}'`));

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
          await db.delete(threadEmbeddings).where(and(
            eq(threadEmbeddings.threadId, threadId),
            eq(threadEmbeddings.accountId, accountId),
          ));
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
  }): Promise<Result<{ threadId: string } | null, DbError>> {
    const cluster = getRegistryById(opts.registryId);
    if (!cluster) return err(dbError(`Cluster "${opts.registryId}" not found in CLUSTER_REGISTRY`));
    const db = getDbForCluster(cluster);

    const result = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL app.current_account_id = '${opts.accountId.replace(/'/g, "''")}'`));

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

  async searchByVector(accountId: string, embedding: number[], limit: number): Promise<Result<string[], DbError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const rowsResult = await withRetry(async () => {
      return db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL app.current_account_id = '${accountId.replace(/'/g, "''")}'`));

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

  // ---------------------------------------------------------------------------
  // Embedding existence check — used by healthcheck validation
  // ---------------------------------------------------------------------------

  async hasEmbedding(threadId: string): Promise<Result<boolean, DbError>> {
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

  async upsertEmbedding(threadId: string, embedding: number[], accountId: string, recipientAddress: string, signalId: string): Promise<Result<void, DbError>>;
  async upsertEmbedding(opts: { registryId: string; threadId: string; accountId: string; recipientAddress: string; embedding: number[]; signalId: string; senderOrganization?: string; retentionDuration?: RetentionDuration; createdAt?: string }): Promise<Result<void, DbError>>;
  async upsertEmbedding(
    threadIdOrOpts: string | { registryId: string; threadId: string; accountId: string; recipientAddress: string; embedding: number[]; signalId: string; senderOrganization?: string; retentionDuration?: RetentionDuration; createdAt?: string },
    embedding?: number[],
    accountId?: string,
    recipientAddress?: string,
    signalId?: string,
  ): Promise<Result<void, DbError>> {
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
  }): Promise<Result<void, DbError>> {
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
        await tx.execute(sql.raw(`SET LOCAL app.current_account_id = '${opts.accountId.replace(/'/g, "''")}'`));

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

  async deleteEmbeddingsForThread(accountId: string, threadId: string): Promise<Result<void, DbError>> {
    const cluster = getPrimaryThreadMatcherRegistry();
    const db = getDbForCluster(cluster);

    const result = await withRetry(async () => {
      await db.delete(threadEmbeddings).where(and(
        eq(threadEmbeddings.threadId, threadId),
        eq(threadEmbeddings.accountId, accountId),
      ));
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
