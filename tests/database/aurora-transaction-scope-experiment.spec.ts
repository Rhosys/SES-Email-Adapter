import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { RDSDataClient, BeginTransactionCommand, ExecuteStatementCommand, CommitTransactionCommand, RollbackTransactionCommand } from "@aws-sdk/client-rds-data";
import { AuroraTransactionScopeExperiment, EXPERIMENT_ENDS_AT, PROBE_ACCOUNT_ID } from "../../src/database/aurora-transaction-scope-experiment.js";
import { createMockLogger } from "../helpers/mock-logger.js";

vi.mock("../../src/embedding/cluster-registry.js", () => {
  const cluster = { registryId: "test-cluster-1", clusterArn: "arn:aws:rds:eu-central-1:111111111111:cluster:test-cluster-1", secretArn: "arn:aws:secretsmanager:eu-central-1:111111111111:secret:test-1", databaseName: "testdb", modelId: "amazon.titan-embed-text-v2:0", dimensions: 1024, active: true };
  return { CLUSTER_REGISTRY: [cluster], getActiveClusters: () => [cluster], getRegistryById: () => cluster, getPrimaryThreadMatcherRegistry: () => cluster };
});

// Before production transactions switch from SET LOCAL to a parameterized set_config with a
// lock_timeout, every inbound email for one week runs this probe against the real cluster, and
// reports what Aurora actually did.

const rdsMock = mockClient(RDSDataClient);
const LOCK_TIMEOUT_ERROR = Object.assign(new Error("ERROR: canceling statement due to lock timeout; SQLState: 55P03"), { name: "BadRequestException" });
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Input = { sql?: string; transactionId?: string; parameters?: Array<{ name?: string; value: { stringValue?: string; longValue?: number } }> };

function stubAurora(opts: { observedAccountId?: string; observedLockTimeout?: string; waiterError?: Error } = {}) {
  let transactions = 0;
  let advisoryLocks = 0;
  rdsMock
    .on(BeginTransactionCommand).callsFake(() => ({ transactionId: `txn-${++transactions}` }))
    .on(CommitTransactionCommand).resolves({})
    .on(RollbackTransactionCommand).resolves({})
    .on(ExecuteStatementCommand).callsFake((input: Input) => {
      if (input.sql?.includes("current_setting")) {
        return { columnMetadata: [{ name: "account_id" }, { name: "lock_timeout" }], records: [[{ stringValue: opts.observedAccountId ?? PROBE_ACCOUNT_ID }, { stringValue: opts.observedLockTimeout ?? "2s" }]] };
      }
      // Each run takes the lock twice: first the holder, then the waiter, which is the one that fails.
      if (input.sql?.includes("pg_advisory_xact_lock") && ++advisoryLocks % 2 === 0 && opts.waiterError) throw opts.waiterError;
      return { records: [] };
    });
}

const calls = () => rdsMock.commandCalls(ExecuteStatementCommand).map(call => call.args[0].input as Input);

describe("AuroraTransactionScopeExperiment", () => {
  beforeEach(() => {
    rdsMock.reset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sets the account and lock_timeout with one parameterized set_config, then reads them back in the same transaction", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });

    await new AuroraTransactionScopeExperiment(createMockLogger()).runAndReport();

    const [scope, readBack] = calls();
    expect(scope).toMatchObject({ sql: "SELECT set_config('app.current_account_id', :1, true), set_config('lock_timeout', '2s', true)", transactionId: "txn-1" });
    expect(scope!.parameters?.[0]?.value.stringValue).toBe(PROBE_ACCOUNT_ID);
    expect(readBack).toMatchObject({ transactionId: "txn-1" });
    expect(readBack!.sql).toContain("current_setting('app.current_account_id', true)");
  });

  it("holds a random advisory lock in one transaction while a second transaction, under a 100ms lock_timeout and 1s statement_timeout, waits for it", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });

    await new AuroraTransactionScopeExperiment(createMockLogger()).runAndReport();

    const lockCalls = calls().filter(input => input.sql?.includes("pg_advisory_xact_lock"));
    expect(lockCalls.map(input => input.transactionId)).toEqual(["txn-2", "txn-3"]);
    expect(lockCalls[0]!.parameters?.[0]?.value.longValue).toEqual(expect.any(Number));
    expect(lockCalls[0]!.parameters?.[0]?.value.longValue).toBe(lockCalls[1]!.parameters?.[0]?.value.longValue);
    const waiterScope = calls().find(input => input.transactionId === "txn-3" && input.sql?.includes("set_config"));
    expect(waiterScope?.sql).toBe("SELECT set_config('lock_timeout', '100ms', true), set_config('statement_timeout', '1s', true)");
  });

  it("reports both checks confirmed when the settings read back and the waiter fails as table_locked", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport();

    const track = logger.calls.find(c => c.method === "track" && c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message.replace(/after \d+ms/, "after Nms")).toMatch(new RegExp("^" + escapeRegExp(
      "Aurora transaction-scope experiment on test-cluster-1."
      + " Check 1, a bound-parameter set_config(…, true) inside a Data API transaction: CONFIRMED. Aurora kept the bound account ID (which contains a quote) and lock_timeout = 2s for the rest of the transaction, so scopeTransaction can set the account with a bound parameter instead of interpolating it into SET LOCAL."
      + " Check 2, a statement waiting under lock_timeout = 100ms on an advisory lock another transaction holds: CONFIRMED. It failed after Nms with an error our classifier reads as table_locked, so with lock_timeout set, a migration's lock makes Aurora statements fail fast and retry instead of queueing traffic behind it."
      + " This report supports switching scopeTransaction to set_config with lock_timeout."
      + " The experiment is NOT over: it runs after every inbound email until 2027-01-02T00:00:00.000Z. After then, delete src/database/aurora-transaction-scope-experiment.ts and its two calls in create-handler, and switch scopeTransaction only if every report of the week supported it."
      + " Why reported: ",
    )));
    expect(track?.context).toEqual({
      code: "aurora.transaction_scope_experiment",
      registryId: "test-cluster-1",
      experimentEndsAt: EXPERIMENT_ENDS_AT,
      scopeCheck: { outcome: "confirmed", expectedAccountId: PROBE_ACCOUNT_ID, observedAccountId: PROBE_ACCOUNT_ID, expectedLockTimeout: "2s", observedLockTimeout: "2s" },
      lockCheck: { outcome: "confirmed", classifiedAs: "table_locked", errorName: "BadRequestException", errorMessage: LOCK_TIMEOUT_ERROR.message, waitedMs: expect.any(Number) },
    });
  });

  it("nothing in the report differs per email except the results: two runs report identical text and context", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });
    const logger = createMockLogger();
    const experiment = new AuroraTransactionScopeExperiment(logger);

    await experiment.runAndReport();
    await experiment.runAndReport();

    const [first, second] = logger.calls.filter(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(second!.message).toBe(first!.message);
    expect(second!.context).toEqual(first!.context);
  });

  it("reports a mismatch when the setting does not read back as set", async () => {
    stubAurora({ observedAccountId: "", waiterError: LOCK_TIMEOUT_ERROR });
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport();

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message).toContain('MISMATCHED. Aurora read back app.current_account_id = "" and lock_timeout = "2s" instead of the bound values, so scopeTransaction must keep SET LOCAL');
    expect(track?.message).toContain("This report blocks switching scopeTransaction: keep SET LOCAL.");
    expect(track?.context?.["scopeCheck"]).toMatchObject({ outcome: "mismatched", observedAccountId: "" });
  });

  it("reports the actual error when the waiter fails some other way, such as the statement timeout", async () => {
    const statementTimeout = Object.assign(new Error("ERROR: canceling statement due to statement timeout; SQLState: 57014"), { name: "BadRequestException" });
    stubAurora({ waiterError: statementTimeout });
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport();

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message).toMatch(/FAILED DIFFERENTLY\. It failed after \d+ms as request_rejected \(BadRequestException: ERROR: canceling statement due to statement timeout; SQLState: 57014\), not table_locked/);
    expect(track?.message).toContain("This report blocks switching scopeTransaction: keep SET LOCAL.");
    expect(track?.context?.["lockCheck"]).toMatchObject({ outcome: "failed_differently", classifiedAs: "request_rejected", errorMessage: statementTimeout.message });
  });

  it("reports when the waiter got the lock it should never have got", async () => {
    stubAurora();
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport();

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.context?.["lockCheck"]).toMatchObject({ outcome: "lock_acquired" });
    expect(track?.message).toMatch(/LOCK ACQUIRED after \d+ms\. The waiter got a lock another transaction held/);
  });

  it("never throws: a failing cluster is reported as a failed check", async () => {
    rdsMock.on(BeginTransactionCommand).rejects(new Error("Connection refused"));
    const logger = createMockLogger();

    await expect(new AuroraTransactionScopeExperiment(logger).runAndReport()).resolves.toBeUndefined();

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.context).toMatchObject({ scopeCheck: { outcome: "failed" }, lockCheck: { outcome: "failed" } });
  });

  it("does nothing at or after the end of the experiment week", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });
    vi.setSystemTime(new Date(EXPERIMENT_ENDS_AT));
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport();

    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
    expect(logger.calls).toHaveLength(0);
  });

  it("ends one week after it started", () => {
    expect(EXPERIMENT_ENDS_AT).toBe("2027-01-02T00:00:00.000Z");
  });
});
