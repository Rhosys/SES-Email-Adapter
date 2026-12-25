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
const CONTEXT = { sqsMessageId: "sqs-1", receiveCount: 1, inbound: { compositeMailMessageId: "ses-1" } };

type Input = { sql?: string; transactionId?: string; parameters?: Array<{ name?: string; value: { stringValue?: string; longValue?: number } }> };

function stubAurora(opts: { observedAccountId?: string; observedLockTimeout?: string; waiterError?: Error } = {}) {
  let transactions = 0;
  rdsMock
    .on(BeginTransactionCommand).callsFake(() => ({ transactionId: `txn-${++transactions}` }))
    .on(CommitTransactionCommand).resolves({})
    .on(RollbackTransactionCommand).resolves({})
    .on(ExecuteStatementCommand).callsFake((input: Input) => {
      if (input.sql?.includes("current_setting")) {
        return { columnMetadata: [{ name: "account_id" }, { name: "lock_timeout" }], records: [[{ stringValue: opts.observedAccountId ?? PROBE_ACCOUNT_ID }, { stringValue: opts.observedLockTimeout ?? "2s" }]] };
      }
      if (input.sql?.includes("pg_advisory_xact_lock") && input.transactionId === "txn-3") {
        if (opts.waiterError) throw opts.waiterError;
      }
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

    await new AuroraTransactionScopeExperiment(createMockLogger()).runAndReport(CONTEXT);

    const [scope, readBack] = calls();
    expect(scope).toMatchObject({ sql: "SELECT set_config('app.current_account_id', :1, true), set_config('lock_timeout', '2s', true)", transactionId: "txn-1" });
    expect(scope!.parameters?.[0]?.value.stringValue).toBe(PROBE_ACCOUNT_ID);
    expect(readBack).toMatchObject({ transactionId: "txn-1" });
    expect(readBack!.sql).toContain("current_setting('app.current_account_id', true)");
  });

  it("holds a random advisory lock in one transaction while a second transaction, under a 100ms lock_timeout and 1s statement_timeout, waits for it", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });

    await new AuroraTransactionScopeExperiment(createMockLogger()).runAndReport(CONTEXT);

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

    await new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT);

    const track = logger.calls.find(c => c.method === "track" && c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message).toMatch(/^Aurora transaction-scope experiment on test-cluster-1: parameterized set_config confirmed; lock_timeout confirmed \(table_locked\)\. Why reported: /);
    expect(track?.context).toMatchObject({
      ...CONTEXT,
      registryId: "test-cluster-1",
      experimentEndsAt: EXPERIMENT_ENDS_AT,
      scopeCheck: { outcome: "confirmed", expectedAccountId: PROBE_ACCOUNT_ID, observedAccountId: PROBE_ACCOUNT_ID, expectedLockTimeout: "2s", observedLockTimeout: "2s" },
      lockCheck: { outcome: "confirmed", classifiedAs: "table_locked", errorName: "BadRequestException", errorMessage: LOCK_TIMEOUT_ERROR.message },
    });
  });

  it("reports a mismatch when the setting does not read back as set", async () => {
    stubAurora({ observedAccountId: "", waiterError: LOCK_TIMEOUT_ERROR });
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT);

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message).toContain("parameterized set_config mismatched");
    expect(track?.context?.["scopeCheck"]).toMatchObject({ outcome: "mismatched", observedAccountId: "" });
  });

  it("reports the actual error when the waiter fails some other way, such as the statement timeout", async () => {
    const statementTimeout = Object.assign(new Error("ERROR: canceling statement due to statement timeout; SQLState: 57014"), { name: "BadRequestException" });
    stubAurora({ waiterError: statementTimeout });
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT);

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.message).toContain("lock_timeout failed differently (request_rejected)");
    expect(track?.context?.["lockCheck"]).toMatchObject({ outcome: "failed_differently", classifiedAs: "request_rejected", errorMessage: statementTimeout.message });
  });

  it("reports when the waiter got the lock it should never have got", async () => {
    stubAurora();
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT);

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.context?.["lockCheck"]).toMatchObject({ outcome: "lock_acquired" });
  });

  it("never throws: a failing cluster is reported as a failed check", async () => {
    rdsMock.on(BeginTransactionCommand).rejects(new Error("Connection refused"));
    const logger = createMockLogger();

    await expect(new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT)).resolves.toBeUndefined();

    const track = logger.calls.find(c => c.context?.["code"] === "aurora.transaction_scope_experiment");
    expect(track?.context).toMatchObject({ scopeCheck: { outcome: "failed" }, lockCheck: { outcome: "failed" } });
  });

  it("does nothing at or after the end of the experiment week", async () => {
    stubAurora({ waiterError: LOCK_TIMEOUT_ERROR });
    vi.setSystemTime(new Date(EXPERIMENT_ENDS_AT));
    const logger = createMockLogger();

    await new AuroraTransactionScopeExperiment(logger).runAndReport(CONTEXT);

    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
    expect(logger.calls).toHaveLength(0);
  });

  it("ends one week after it started", () => {
    expect(EXPERIMENT_ENDS_AT).toBe("2027-01-02T00:00:00.000Z");
  });
});
