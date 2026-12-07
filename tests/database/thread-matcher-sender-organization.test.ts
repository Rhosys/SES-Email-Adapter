import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  CommitTransactionCommand,
} from "@aws-sdk/client-rds-data";
import { ThreadMatcher } from "../../src/database/thread-matcher.js";
import { createMockLogger } from "../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Mock cluster registry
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
// Mock DynamoDB — hasEmbedding doesn't use it, but findMatch does
// ---------------------------------------------------------------------------

vi.mock("../../src/database/shared.js", () => ({
  dynamo: { send: vi.fn() },
  SIGNALS_TABLE: "signals-test",
}));

// ---------------------------------------------------------------------------
// Tests — sender organization veto on similarity matches

const rdsMock = mockClient(RDSDataClient);

const row = (threadId: string, senderOrganization: string | null) => [
  { stringValue: threadId },
  senderOrganization === null ? { isNull: true } : { stringValue: senderOrganization },
];

function mockCandidates(rows: ReturnType<typeof row>[]) {
  rdsMock
    .on(BeginTransactionCommand).resolves({ transactionId: "txn-veto" })
    .on(ExecuteStatementCommand)
      .resolvesOnce({}) // SET LOCAL
      .resolvesOnce({ records: rows })
    .on(CommitTransactionCommand).resolves({});
}

const findMatch = (matcher: ThreadMatcher, senderOrganization?: string) => matcher.findMatch({
  registryId: "test-cluster-1",
  accountId: "acct_1",
  recipientAddress: "meetup@example.com",
  embedding: [0.1, 0.2],
  ...(senderOrganization !== undefined ? { senderOrganization } : {}),
});

describe("ThreadMatcher — sender organization veto", () => {
  let matcher: ThreadMatcher;

  beforeEach(() => {
    rdsMock.reset();
    matcher = new ThreadMatcher(createMockLogger());
  });

  it("rejects the nearest candidate from a different organization on the same platform", async () => {
    mockCandidates([row("thr_defcon", "DEFCON Switzerland [DC4131]")]);
    const result = await findMatch(matcher, "Zürich weekends and hiking");
    expect(result._unsafeUnwrap()).toBeNull();
  }, { timeout: 5_000 });

  it("skips a vetoed nearest candidate and returns the next non-vetoed one", async () => {
    mockCandidates([
      row("thr_defcon", "DEFCON Switzerland [DC4131]"),
      row("thr_hiking", "Zürich Weekends & Hiking"),
    ]);
    const result = await findMatch(matcher, "Zürich weekends and hiking");
    expect(result._unsafeUnwrap()).toEqual({ threadId: "thr_hiking" });
  }, { timeout: 5_000 });

  it("matches slightly different names for the same organization", async () => {
    mockCandidates([row("thr_mindstone", "Mindstone event")]);
    const result = await findMatch(matcher, "Mindstone");
    expect(result._unsafeUnwrap()).toEqual({ threadId: "thr_mindstone" });
  }, { timeout: 5_000 });

  it("fails open when the candidate has no organization (rows written before the column existed)", async () => {
    mockCandidates([row("thr_legacy", null)]);
    const result = await findMatch(matcher, "Zürich weekends and hiking");
    expect(result._unsafeUnwrap()).toEqual({ threadId: "thr_legacy" });
  }, { timeout: 5_000 });

  it("fails open when the incoming signal has no organization", async () => {
    mockCandidates([row("thr_defcon", "DEFCON Switzerland [DC4131]")]);
    const result = await findMatch(matcher);
    expect(result._unsafeUnwrap()).toEqual({ threadId: "thr_defcon" });
  }, { timeout: 5_000 });

  it("selects sender_organization and fetches more than one candidate", async () => {
    mockCandidates([]);
    await findMatch(matcher, "Mindstone");
    const selectInput = rdsMock.commandCalls(ExecuteStatementCommand)[1]!.args[0].input as { sql?: string; parameters?: Array<{ name: string; value: { longValue?: number } }> };
    expect(selectInput.sql).toContain("sender_organization");
    expect(selectInput.sql!.toLowerCase()).toMatch(/limit/);
  }, { timeout: 5_000 });

  it("writes sender_organization on upsert", async () => {
    rdsMock
      .on(BeginTransactionCommand).resolves({ transactionId: "txn-upsert" })
      .on(ExecuteStatementCommand).resolves({})
      .on(CommitTransactionCommand).resolves({});
    const result = await matcher.upsertEmbedding({
      registryId: "test-cluster-1",
      threadId: "thr_1",
      accountId: "acct_1",
      recipientAddress: "meetup@example.com",
      embedding: [0.1, 0.2],
      signalId: "sgn_1",
      senderOrganization: "Zürich weekends and hiking",
    });
    expect(result.isOk()).toBe(true);
    const insert = rdsMock.commandCalls(ExecuteStatementCommand).map((c) => c.args[0].input as { sql?: string; parameters?: Array<{ value: { stringValue?: string } }> })
      .find((i) => i.sql?.toLowerCase().includes("insert"))!;
    expect(insert.sql).toContain("sender_organization");
    expect(insert.parameters!.some((p) => p.value.stringValue === "Zürich weekends and hiking")).toBe(true);
  }, { timeout: 5_000 });
});
