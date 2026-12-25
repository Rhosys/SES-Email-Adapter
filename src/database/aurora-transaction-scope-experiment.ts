import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { getPrimaryThreadMatcherRegistry } from "../embedding/cluster-registry.js";
import { getDbForCluster, toAuroraQueryError } from "./thread-matcher.js";
import type { Logger } from "../logger.js";

/**
 * A one-week probe against the production Aurora cluster, run on every inbound email, because
 * there is no other cluster to try it on. Before production transactions switch from
 * `SET LOCAL app.current_account_id = '…'` to a parameterized `set_config` with a `lock_timeout`,
 * it confirms that Aurora through the Data API:
 *   1. applies a bound-parameter `set_config(…, true)` for the rest of the transaction, and
 *   2. fails a statement waiting behind another transaction's lock under `lock_timeout`, with an
 *      error our classifier reads as `table_locked`.
 * It touches no table: the lock is a transaction-scoped advisory lock on a random key, released
 * when its transaction ends. Remove it, and its call in create-handler, once the week is over.
 */
export const EXPERIMENT_ENDS_AT = new Date("2027-01-02T00:00:00Z").toISOString();

/** Contains a quote, so a value that survives unchanged proves it was bound, not interpolated. */
export const PROBE_ACCOUNT_ID = "acct-scope-probe'quote";
const PROBE_LOCK_TIMEOUT = "2s";

type ScopeCheck =
  | { outcome: "confirmed" | "mismatched"; expectedAccountId: string; observedAccountId: unknown; expectedLockTimeout: string; observedLockTimeout: unknown }
  | { outcome: "failed"; errorName: string | undefined; errorMessage: string; classifiedAs: string; error: unknown };

type LockCheck =
  | { outcome: "confirmed" | "failed_differently"; classifiedAs: string; errorName: string | undefined; errorMessage: string; waitedMs: number; error: unknown }
  | { outcome: "lock_acquired"; waitedMs: number }
  | { outcome: "failed"; errorName: string | undefined; errorMessage: string; classifiedAs: string; error: unknown };

interface ExperimentContext {
  sqsMessageId: string;
  receiveCount: number;
  /** The SES inbound message or the EMX inbound payload whose arrival ran the probe. */
  inbound: unknown;
}

function describeError(e: unknown, operation: string) {
  const classified = toAuroraQueryError(e, operation);
  // Drizzle wraps the Data API's error; the SDK error's name (e.g. BadRequestException) is on its cause.
  const sdkError = e instanceof Error && e.cause instanceof Error ? e.cause : e;
  return {
    errorName: sdkError instanceof Error ? sdkError.name : undefined,
    errorMessage: classified.message,
    classifiedAs: classified.kind === "aurora_error" ? classified.type : classified.kind,
    error: e,
  };
}

export class AuroraTransactionScopeExperiment {
  constructor(private readonly logger: Logger) {}

  /** Never throws and never fails the email: every outcome, including a failing cluster, is reported. */
  async runAndReport(context: ExperimentContext): Promise<void> {
    if (Date.now() >= new Date(EXPERIMENT_ENDS_AT).getTime()) return;
    const cluster = getPrimaryThreadMatcherRegistry();
    const scopeCheck = await this.checkParameterizedScope(cluster);
    const lockCheck = await this.checkLockTimeout(cluster);
    this.report({ ...context, registryId: cluster.registryId, experimentEndsAt: EXPERIMENT_ENDS_AT, scopeCheck, lockCheck });
  }

  private async checkParameterizedScope(cluster: ReturnType<typeof getPrimaryThreadMatcherRegistry>): Promise<ScopeCheck> {
    try {
      const db = getDbForCluster(cluster);
      const row = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.current_account_id', ${PROBE_ACCOUNT_ID}, true), set_config('lock_timeout', ${sql.raw(`'${PROBE_LOCK_TIMEOUT}'`)}, true)`);
        const result = await tx.execute(sql`SELECT current_setting('app.current_account_id', true) AS account_id, current_setting('lock_timeout') AS lock_timeout`);
        return (result.rows as Array<{ account_id?: unknown; lock_timeout?: unknown }>)[0];
      });
      const observed = { observedAccountId: row?.account_id, observedLockTimeout: row?.lock_timeout };
      const matched = observed.observedAccountId === PROBE_ACCOUNT_ID && observed.observedLockTimeout === PROBE_LOCK_TIMEOUT;
      return { outcome: matched ? "confirmed" : "mismatched", expectedAccountId: PROBE_ACCOUNT_ID, expectedLockTimeout: PROBE_LOCK_TIMEOUT, ...observed };
    } catch (e) {
      return { outcome: "failed", ...describeError(e, "transactionScopeExperiment.scope") };
    }
  }

  private async checkLockTimeout(cluster: ReturnType<typeof getPrimaryThreadMatcherRegistry>): Promise<LockCheck> {
    const key = randomInt(1, 2 ** 47);
    try {
      const db = getDbForCluster(cluster);
      return await db.transaction(async (holder) => {
        await holder.execute(sql`SELECT pg_advisory_xact_lock(${key}::bigint)`);
        const startedAt = Date.now();
        try {
          await db.transaction(async (waiter) => {
            // statement_timeout bounds the wait if lock_timeout turns out not to apply.
            await waiter.execute(sql`SELECT set_config('lock_timeout', '100ms', true), set_config('statement_timeout', '1s', true)`);
            await waiter.execute(sql`SELECT pg_advisory_xact_lock(${key}::bigint)`);
          });
          return { outcome: "lock_acquired" as const, waitedMs: Date.now() - startedAt };
        } catch (e) {
          const described = describeError(e, "transactionScopeExperiment.lock");
          return { outcome: described.classifiedAs === "table_locked" ? "confirmed" as const : "failed_differently" as const, waitedMs: Date.now() - startedAt, ...described };
        }
      });
    } catch (e) {
      return { outcome: "failed", ...describeError(e, "transactionScopeExperiment.lock") };
    }
  }

  private report(result: ExperimentContext & { registryId: string; experimentEndsAt: string; scopeCheck: ScopeCheck; lockCheck: LockCheck }): void {
    const { scopeCheck, lockCheck } = result;
    const lockSummary = lockCheck.outcome === "confirmed" ? `confirmed (${lockCheck.classifiedAs})`
      : lockCheck.outcome === "failed_differently" ? `failed differently (${lockCheck.classifiedAs})`
      : lockCheck.outcome === "failed" ? `could not run (${lockCheck.classifiedAs})`
      : "did not time out (the waiter got the lock)";
    const scopeSummary = scopeCheck.outcome === "failed" ? `could not run (${scopeCheck.classifiedAs})` : scopeCheck.outcome;
    this.logger.reportToDevTeam(
      `Aurora transaction-scope experiment on ${result.registryId}: parameterized set_config ${scopeSummary}; lock_timeout ${lockSummary}.`
      + " Why reported: production Aurora transactions still scope the account with SET LOCAL and set no lock_timeout. We want to replace that with one parameterized set_config that also sets lock_timeout, so a migration's lock makes a statement fail fast as table_locked instead of queueing traffic; there is no other cluster to prove it on, so every inbound email probes it here until " + result.experimentEndsAt + "."
      + " Research: across the week's reports, whether the set_config check is always confirmed (the bound value, which contains a quote, reads back unchanged) and the lock check is always confirmed (the waiter failed as table_locked after about 100ms). Any mismatched, failed-differently or lock-acquired report means the switch is not safe as designed; its errorMessage shows what Aurora actually did."
      + " Action: once a week of reports are all confirmed, switch scopeTransaction in thread-matcher.ts to the set_config form and delete this experiment and its call in create-handler; if any report is not confirmed, adjust the design to what the reports show first."
      + " Assumptions: statements sharing a Data API transactionId run on one connection; a transaction-scoped advisory lock on a random key touches no table and is released when its transaction ends; lock_timeout applies to advisory-lock waits."
      + " Why this TRACK exists: there is no dev cluster, so production traffic is the only place to verify the Data API's behaviour before production transactions depend on it.",
      { code: "aurora.transaction_scope_experiment", ...result },
    );
  }
}
