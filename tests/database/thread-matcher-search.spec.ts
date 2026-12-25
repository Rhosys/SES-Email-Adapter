import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  CommitTransactionCommand,
  RollbackTransactionCommand,
} from "@aws-sdk/client-rds-data";
import { ThreadMatcher } from "../../src/database/thread-matcher.js";
import { createMockLogger } from "../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Mock cluster registry — same pattern as multi-cluster-aurora-writer.test.ts
// ---------------------------------------------------------------------------

vi.mock("../../src/embedding/cluster-registry.js", () => ({
  CLUSTER_REGISTRY: Object.freeze([
    Object.freeze({
      registryId: "test-cluster-1",
      clusterArn: "arn:aws:rds:eu-central-1:111111111111:cluster:test-cluster-1",
      secretArn: "arn:aws:secretsmanager:eu-central-1:111111111111:secret:test-1",
      databaseName: "testdb",
      modelId: "amazon.titan-embed-text-v2:0",
      dimensions: 1024,
      active: true,
    }),
  ]),
  getActiveClusters: () => [
    {
      registryId: "test-cluster-1",
      clusterArn: "arn:aws:rds:eu-central-1:111111111111:cluster:test-cluster-1",
      secretArn: "arn:aws:secretsmanager:eu-central-1:111111111111:secret:test-1",
      databaseName: "testdb",
      modelId: "amazon.titan-embed-text-v2:0",
      dimensions: 1024,
      active: true,
    },
  ],
  getRegistryById: (id: string) => {
    if (id === "test-cluster-1") {
      return {
        registryId: "test-cluster-1",
        clusterArn: "arn:aws:rds:eu-central-1:111111111111:cluster:test-cluster-1",
        secretArn: "arn:aws:secretsmanager:eu-central-1:111111111111:secret:test-1",
        databaseName: "testdb",
        modelId: "amazon.titan-embed-text-v2:0",
        dimensions: 1024,
        active: true,
      };
    }
    return null;
  },
  getPrimaryThreadMatcherRegistry: () => ({
    registryId: "test-cluster-1",
    clusterArn: "arn:aws:rds:eu-central-1:111111111111:cluster:test-cluster-1",
    secretArn: "arn:aws:secretsmanager:eu-central-1:111111111111:secret:test-1",
    databaseName: "testdb",
    modelId: "amazon.titan-embed-text-v2:0",
    dimensions: 1024,
    active: true,
  }),
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const rdsMock = mockClient(RDSDataClient);

describe("ThreadMatcher — a table locked by a migration", () => {
  let matcher: ThreadMatcher;

  beforeEach(() => {
    rdsMock.reset();
    matcher = new ThreadMatcher(createMockLogger());
  });

  it("every transaction gives up waiting for a lock after 2s, so it never queues traffic behind a migration", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-lock" })
      .on(ExecuteStatementCommand).resolves({ records: [] })
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_1", [0.1], 10);
    await matcher.upsertEmbedding("thr_1", [0.1], "acct_1", "me@example.com", "sgn_1");
    await matcher.deleteEmbeddingsForThread("acct_1", "thr_1");

    const scopes = rdsMock.commandCalls(ExecuteStatementCommand)
      .map(call => call.args[0].input as { sql?: string; transactionId?: string })
      .filter(input => input.sql?.includes("set_config('lock_timeout'"));
    expect(scopes).toHaveLength(3);
    for (const scope of scopes) {
      expect(scope.sql).toBe("SELECT set_config('app.current_account_id', :1, true), set_config('lock_timeout', '2s', true)");
      expect(scope.transactionId).toBe("txn-lock");
    }
  });

  it("a statement that hit the lock timeout is retried, and succeeds once the lock is released", async () => {
    vi.useFakeTimers();
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-lock" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({})
        .rejectsOnce(Object.assign(new Error("ERROR: canceling statement due to lock timeout; SQLState: 55P03"), { name: "BadRequestException" }))
        .resolves({ records: [] })
      .on(CommitTransactionCommand).resolves({})
      .on(RollbackTransactionCommand).resolves({});

    const pending = matcher.upsertEmbedding("thr_1", [0.1], "acct_1", "me@example.com", "sgn_1");
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect((await pending).isOk()).toBe(true);
  });
});

describe("ThreadMatcher.searchByRecipientAddresses — threads that arrived at one of the account's aliases", () => {
  let matcher: ThreadMatcher;

  beforeEach(() => {
    rdsMock.reset();
    matcher = new ThreadMatcher(createMockLogger());
  });

  function stubQuery(records: Array<Array<{ stringValue: string }>>) {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-alias" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({})
        .resolvesOnce({ columnMetadata: [{ name: "thread_id" }], records })
      .on(CommitTransactionCommand).resolves({});
  }

  it("filters by account and the exact alias addresses, so the (account_id, recipient_address) index serves it", async () => {
    stubQuery([]);

    await matcher.searchByRecipientAddresses("acct_1", ["meetup@warrenparad.net", "meetups@warrenparad.net"], 10);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    expect((execCalls[0]!.args[0].input as { sql?: string }).sql).toBe("SELECT set_config('app.current_account_id', :1, true), set_config('lock_timeout', '2s', true)");
    const select = execCalls[1]!.args[0].input as { sql?: string; parameters?: Array<{ value: { stringValue?: string; longValue?: number } }> };
    expect(select.sql).toMatch(/WHERE account_id = :\d+\s+AND recipient_address IN \(:\d+, :\d+\)/);
    expect(select.sql).not.toMatch(/LIKE/i);
    expect(select.parameters?.map(p => p.value.stringValue ?? p.value.longValue)).toEqual(expect.arrayContaining(["acct_1", "meetup@warrenparad.net", "meetups@warrenparad.net", 10]));
  });

  it("returns each thread once, most recently embedded first", async () => {
    stubQuery([[{ stringValue: "thr_new" }], [{ stringValue: "thr_old" }]]);

    const result = await matcher.searchByRecipientAddresses("acct_1", ["meetup@warrenparad.net"], 10);

    expect(result._unsafeUnwrap()).toEqual(["thr_new", "thr_old"]);
    const select = rdsMock.commandCalls(ExecuteStatementCommand)[1]!.args[0].input as { sql?: string };
    expect(select.sql).toMatch(/GROUP BY thread_id\s+ORDER BY MAX\(updated_at\) DESC\s+LIMIT/);
  });

  it("queries nothing when no alias matched", async () => {
    const result = await matcher.searchByRecipientAddresses("acct_1", [], 10);

    expect(result._unsafeUnwrap()).toEqual([]);
    expect(rdsMock.commandCalls(ExecuteStatementCommand)).toHaveLength(0);
  });
});

describe("ThreadMatcher.searchByVector", () => {
  let matcher: ThreadMatcher;

  beforeEach(() => {
    rdsMock.reset();
    matcher = new ThreadMatcher(createMockLogger());
  });

  it("scopes the transaction to the accountId for RLS", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-1" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_search_1", [0.1, 0.2, 0.3], 10);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const setLocalInput = execCalls[0]!.args[0].input as { sql?: string; transactionId?: string };
    expect(setLocalInput.sql).toBe("SELECT set_config('app.current_account_id', :1, true), set_config('lock_timeout', '2s', true)");
    expect((setLocalInput as { parameters?: Array<{ value: { stringValue?: string } }> }).parameters?.[0]?.value.stringValue).toBe("acct_search_1");
    expect(setLocalInput.transactionId).toBe("txn-search-1");
  });

  it("queries thread_embeddings with accountId filter and cosine distance", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-2" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_42", [0.5, 0.6], 5);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const selectInput = execCalls[1]!.args[0].input as { sql?: string; parameters?: unknown[] };

    // Verify the query references thread_embeddings, uses cosine distance, and includes accountId
    expect(selectInput.sql).toContain("thread_embeddings");
    expect(selectInput.sql).toContain("<=>");
    // accountId appears as a parameter binding
    expect(selectInput.sql).toContain("account_id");
  });

  it("orders results by cosine distance ascending", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-3" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_1", [0.1], 10);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const selectInput = execCalls[1]!.args[0].input as { sql?: string };

    // ORDER BY uses cosine distance operator
    expect(selectInput.sql).toContain("<=>");
    // The query should contain "order by" somewhere (case-insensitive check via lowercase)
    expect(selectInput.sql!.toLowerCase()).toContain("order by");
  });

  it("applies the limit parameter", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-4" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_1", [0.1, 0.2], 7);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const selectInput = execCalls[1]!.args[0].input as { sql?: string };

    // Drizzle should include the limit in the query
    expect(selectInput.sql!.toLowerCase()).toContain("limit");
  });

  it("uses SEARCH_THRESHOLD (0.75) in the distance filter", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-5" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct_1", [0.1], 10);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const selectInput = execCalls[1]!.args[0].input as { sql?: string; parameters?: Array<{ name: string; value: { doubleValue?: number; stringValue?: string } }> };

    // SEARCH_THRESHOLD = 0.75 — passed as a parameterized value
    // The SQL uses <=> :N < :M pattern, where the threshold is one of the parameters
    expect(selectInput.sql).toContain("<");
    const thresholdParam = selectInput.parameters?.find(
      p => p.value.doubleValue === 0.75 || p.value.stringValue === "0.75",
    );
    expect(thresholdParam).toBeDefined();
  });

  it("returns ok with threadId array on success", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-6" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({
          columnMetadata: [{ name: "thread_id" }],
          records: [
            [{ stringValue: "arc_thread_1" }],
            [{ stringValue: "arc_thread_2" }],
            [{ stringValue: "arc_thread_3" }],
          ],
        })
      .on(CommitTransactionCommand).resolves({});

    const result = await matcher.searchByVector("acct_1", [0.1, 0.2, 0.3], 10);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual(["arc_thread_1", "arc_thread_2", "arc_thread_3"]);
  });

  it("returns ok with empty array when no matches found", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-7" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // SET LOCAL
        .resolvesOnce({ records: [] }) // SELECT — no results
      .on(CommitTransactionCommand).resolves({});

    const result = await matcher.searchByVector("acct_1", [0.1], 10);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual([]);
  });

  it("returns err(AuroraError) when the transaction throws", async () => {
    rdsMock
      .on(BeginTransactionCommand).rejects(new Error("Connection refused"));

    const result = await matcher.searchByVector("acct_1", [0.1, 0.2], 10);

    expect(result.isErr()).toBe(true);
    const error = result._unsafeUnwrapErr();
    expect(error).toMatchObject({ kind: "aurora_error", type: "unrecognized", operation: "searchByVector" });
    expect(error.message).toContain("Connection refused");
  });

  it("passes the accountId as a bound parameter, never inside the SQL text", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-search-8" })
      .on(ExecuteStatementCommand)
        .resolvesOnce({}) // scope
        .resolvesOnce({ records: [] }) // SELECT
      .on(CommitTransactionCommand).resolves({});

    await matcher.searchByVector("acct'injection", [0.1], 10);

    const execCalls = rdsMock.commandCalls(ExecuteStatementCommand);
    const scopeInput = execCalls[0]!.args[0].input as { sql?: string; parameters?: Array<{ value: { stringValue?: string } }> };
    expect(scopeInput.sql).not.toContain("acct");
    expect(scopeInput.parameters?.[0]?.value.stringValue).toBe("acct'injection");
  });
});
