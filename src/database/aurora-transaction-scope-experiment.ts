import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { getPrimaryThreadMatcherRegistry } from "../embedding/cluster-registry.js";
import { getDbForCluster, toAuroraQueryError } from "./thread-matcher.js";
import type { Logger } from "../logger.js";

/**
 * A one-week probe against the production Aurora cluster, run after every inbound email, because
 * there is no other cluster to try it on. Before production transactions switch from
 * `SET LOCAL app.current_account_id = '…'` to a parameterized `set_config` with a `lock_timeout`,
 * it confirms that Aurora through the Data API:
 *   1. applies a bound-parameter `set_config(…, true)` for the rest of the transaction, and
 *   2. fails a statement waiting behind another transaction's lock under `lock_timeout`, with an
 *      error our classifier reads as `table_locked`.
 * It touches no table: the lock is a transaction-scoped advisory lock on a random key, released
 * when its transaction ends. Remove it, and its calls in create-handler, once the week is over.
 */
export const EXPERIMENT_ENDS_AT = new Date("2027-01-02T00:00:00Z").toISOString();

/** Contains a quote, so a value that survives unchanged proves it was bound, not interpolated. */
export const PROBE_ACCOUNT_ID = "acct-scope-probe'quote";
const PROBE_LOCK_TIMEOUT = "2s";
const WAITER_LOCK_TIMEOUT = "100ms";

/** The error, without anything that differs per call (request ids, stack traces). */
type ErrorResult = { errorName: string | undefined; errorMessage: string; classifiedAs: string };

type ScopeCheck =
  | { outcome: "confirmed" | "mismatched"; expectedAccountId: string; observedAccountId: unknown; expectedLockTimeout: string; observedLockTimeout: unknown }
  | ({ outcome: "failed" } & ErrorResult);

type LockCheck =
  | ({ outcome: "confirmed" | "failed_differently"; waitedMs: number } & ErrorResult)
  | { outcome: "lock_acquired"; waitedMs: number }
  | ({ outcome: "failed" } & ErrorResult);

function describeError(e: unknown, operation: string): ErrorResult {
  const classified = toAuroraQueryError(e, operation);
  // Drizzle wraps the Data API's error; the SDK error's name (e.g. BadRequestException) is on its cause.
  const sdkError = e instanceof Error && e.cause instanceof Error ? e.cause : e;
  return {
    errorName: sdkError instanceof Error ? sdkError.name : undefined,
    errorMessage: classified.message,
    classifiedAs: classified.kind === "aurora_error" ? classified.type : classified.kind,
  };
}

function describeScopeCheck(check: ScopeCheck): string {
  const subject = "Check 1, a bound-parameter set_config(…, true) inside a Data API transaction:";
  switch (check.outcome) {
    case "confirmed":
      return `${subject} CONFIRMED. Aurora kept the bound account ID (which contains a quote) and lock_timeout = ${check.expectedLockTimeout} for the rest of the transaction, so scopeTransaction can set the account with a bound parameter instead of interpolating it into SET LOCAL.`;
    case "mismatched":
      return `${subject} MISMATCHED. Aurora read back app.current_account_id = ${JSON.stringify(check.observedAccountId)} and lock_timeout = ${JSON.stringify(check.observedLockTimeout)} instead of the bound values, so scopeTransaction must keep SET LOCAL: switching would scope queries to the wrong account, or to none.`;
    case "failed":
      return `${subject} COULD NOT RUN (${check.classifiedAs}: ${check.errorMessage}). It proves nothing either way.`;
  }
}

function describeLockCheck(check: LockCheck): string {
  const subject = `Check 2, a statement waiting under lock_timeout = ${WAITER_LOCK_TIMEOUT} on an advisory lock another transaction holds:`;
  switch (check.outcome) {
    case "confirmed":
      return `${subject} CONFIRMED. It failed after ${check.waitedMs}ms with an error our classifier reads as table_locked, so with lock_timeout set, a migration's lock makes Aurora statements fail fast and retry instead of queueing traffic behind it.`;
    case "failed_differently":
      return `${subject} FAILED DIFFERENTLY. It failed after ${check.waitedMs}ms as ${check.classifiedAs} (${check.errorName}: ${check.errorMessage}), not table_locked, so a lock would not be retried as a lock; the classifier or the lock_timeout design must change before the switch.`;
    case "lock_acquired":
      return `${subject} LOCK ACQUIRED after ${check.waitedMs}ms. The waiter got a lock another transaction held, so the two Data API transactions did not exclude each other as expected and lock_timeout's effect is unproven.`;
    case "failed":
      return `${subject} COULD NOT RUN (${check.classifiedAs}: ${check.errorMessage}). It proves nothing either way.`;
  }
}

export class AuroraTransactionScopeExperiment {
  constructor(private readonly logger: Logger) {}

  /** Never throws and never fails the email: every outcome, including a failing cluster, is reported. */
  async runAndReport(): Promise<void> {
    if (Date.now() >= new Date(EXPERIMENT_ENDS_AT).getTime()) return;
    const cluster = getPrimaryThreadMatcherRegistry();
    const scopeCheck = await this.checkParameterizedScope(cluster);
    const lockCheck = await this.checkLockTimeout(cluster);
    this.report({ registryId: cluster.registryId, experimentEndsAt: EXPERIMENT_ENDS_AT, scopeCheck, lockCheck });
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
            await waiter.execute(sql`SELECT set_config('lock_timeout', ${sql.raw(`'${WAITER_LOCK_TIMEOUT}'`)}, true), set_config('statement_timeout', '1s', true)`);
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

  /** Only the experiment's results go in: nothing about the email whose arrival ran it. */
  private report(result: { registryId: string; experimentEndsAt: string; scopeCheck: ScopeCheck; lockCheck: LockCheck }): void {
    const supportsSwitch = result.scopeCheck.outcome === "confirmed" && result.lockCheck.outcome === "confirmed";
    const verdict = supportsSwitch
      ? "This report supports switching scopeTransaction to set_config with lock_timeout."
      : "This report blocks switching scopeTransaction: keep SET LOCAL.";
    this.logger.reportToDevTeam(
      `Aurora transaction-scope experiment on ${result.registryId}. ${describeScopeCheck(result.scopeCheck)} ${describeLockCheck(result.lockCheck)} ${verdict}`
      + ` The experiment is NOT over: it runs after every inbound email until ${result.experimentEndsAt}. After then, delete src/database/aurora-transaction-scope-experiment.ts and its two calls in create-handler, and switch scopeTransaction only if every report of the week supported it.`
      + " Why reported: production Aurora transactions scope the account with SET LOCAL and set no lock_timeout, so a migration's lock queues traffic instead of failing fast; the parameterized set_config replacement can only be proven on the production cluster, because there is no other."
      + " Research: whether every report of the week has both checks CONFIRMED; any other outcome names what Aurora actually did."
      + " Action: none until the experiment is over; then switch or not as above, and remove the experiment."
      + " Assumptions: statements sharing a Data API transactionId run on one connection; a transaction-scoped advisory lock on a random key touches no table and is released when its transaction ends; lock_timeout applies to advisory-lock waits."
      + " Why this TRACK exists: there is no dev cluster, so production traffic is the only place to verify the Data API's behaviour before production transactions depend on it.",
      { code: "aurora.transaction_scope_experiment", ...result },
    );
  }
}
