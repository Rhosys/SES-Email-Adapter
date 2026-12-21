import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import { mock } from "vitest-mock-extended";
import type { Notifier } from "../../src/notifier/types.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ok, err } from "../../src/errors.js";
import { IncomingEmailProcessor } from "../../src/processor/incoming-email-processor.js";
import type { ThreadMatcherPort, InboundSignalMessage } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { makeSharedNewDeps, makeRuleEvaluator3 } from "./_shared-new-deps.js";
import { makeThreadDbMock, makeAccountDbMock, makeProcessingDbMock, mockRecipientAlias } from "./_helpers.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import type { EmailService } from "../../src/email/email-service.js";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { SignalClassifier, ClassificationOutput } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { Alias, Thread } from "../../src/types/index.js";
import { dbError } from "../../src/errors.js";
import { createMockLogger, type MockLogger } from "../helpers/mock-logger.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";

vi.mock("../../src/embedding/cluster-registry.js", () => {
  const clusterA = Object.freeze({
    registryId: "cluster-a",
    clusterArn: "arn:aws:rds:eu-central-1:111:cluster:cluster-a",
    secretArn: "arn:aws:secretsmanager:eu-central-1:111:secret:cluster-a",
    databaseName: "signals",
    modelId: "amazon.titan-embed-text-v2:0",
    dimensions: 1024,
    active: true,
  });
  const clusterB = Object.freeze({
    registryId: "cluster-b",
    clusterArn: "arn:aws:rds:eu-central-1:111:cluster:cluster-b",
    secretArn: "arn:aws:secretsmanager:eu-central-1:111:secret:cluster-b",
    databaseName: "signals",
    modelId: "amazon.titan-embed-text-v3:0",
    dimensions: 1536,
    active: true,
  });
  return {
    CLUSTER_REGISTRY: Object.freeze([clusterA, clusterB]),
    getActiveClusters: () => [clusterA, clusterB],
    getRegistryById: (id: string) => {
      if (id === "cluster-a") return clusterA;
      if (id === "cluster-b") return clusterB;
      return null;
    },
    getPrimaryThreadMatcherRegistry: () => clusterA,
    getSecondaryClusters: () => [clusterB],
  };
});


// ---------------------------------------------------------------------------
// Parallel arc matching — Tier 1 In-Reply-To / Tier 2 grouping key / Tier 3 similarity selection & discrepancy
// **Validates: Requirements R3, R4, R7**
// ---------------------------------------------------------------------------
describe("Feature: in-reply-to-arc-threading, Parallel arc matching tier selection", () => {
  let mockLogger: MockLogger;
  beforeEach(() => { mockLogger = createMockLogger(); });
  afterEach(() => { vi.restoreAllMocks(); });

  const TEST_ACCOUNT_ID = "acct-arc-match";

  const DEFAULT_EMAIL_CONFIG: Alias = {
    id: "cfg-default",
    accountId: TEST_ACCOUNT_ID,
    aliasAddress: "user@example.com",
    domain: "example.com",
    aliasName: "user",
    unknownSenderPolicy: "allow_all",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };

  const SHARED_ARC_FIELDS = {
    accountId: TEST_ACCOUNT_ID,
    labels: [] as string[],
    status: "active" as const,
    summary: "Test arc",
    lastSignalAt: "2024-01-01T00:00:00Z",
    sender: { address: "sender@external.com" },
    recipientAddress: "user@example.com",
    subject: "Re: test",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };

  const TIER1_ARC: Thread = { id: "arc-tier1", workflow: "notice", ...SHARED_ARC_FIELDS };
  const TIER15_ARC: Thread = { id: "arc-tier15", workflow: "conversation", ...SHARED_ARC_FIELDS };
  const TIER2_ARC: Thread = { id: "arc-tier2", workflow: "conversation", ...SHARED_ARC_FIELDS };
  const SAME_ARC: Thread = { id: "arc-same", workflow: "notice", ...SHARED_ARC_FIELDS };

  /** Content sanitizer returning headers with in-reply-to */
  function makeContentSanitizer(opts?: { inReplyTo?: string | null }): ContentSanitizerClient {
    const headers: Record<string, string[]> = { "authentication-results": ["spf=pass dkim=pass"] };
    let inReplyTo: string | null = null;
    if (opts?.inReplyTo !== null) {
      inReplyTo = opts?.inReplyTo ?? "<parent-msg@example.com>";
      headers["in-reply-to"] = [inReplyTo];
    }
    return {
      invoke: vi.fn().mockReturnValue(Promise.resolve(ok({
        success: true as const,
        parsed: {
          from: { address: "sender@external.com", name: "Sender" },
          to: [{ address: "user@example.com" }],
          cc: [],
          subject: "Test email",
          textBody: "Hello world",
          htmlBody: "<p>Hello world</p>",
          attachments: [],
          headers,
          headerFields: { ...NO_EMAIL_HEADER_FIELDS, inReplyTo },
          sentAt: "2024-01-15T09:00:00Z",
        },
        urlMapping: {},
      }))),
    };
  }

  /** Classifier returning "notice" workflow (produces a grouping key for Tier 1) */
  function makeNoticeClassifier(): Pick<SignalClassifier, "classify"> {
    const output: ClassificationOutput = {
      workflow: "notice",
      workflowData: { workflow: "notice", noticeType: "service_notice", provider: "google.com", requiresAction: false },
      tags: [],
      summary: "Auth code notice",
      labels: [],
      actions: [],
    };
    return { classify: vi.fn().mockResolvedValue(ok(output)) };
  }

  /** Classifier returning "conversation" workflow (no grouping key → Tier 1 misses) */
  function makeConversationClassifier(): Pick<SignalClassifier, "classify"> {
    const output: ClassificationOutput = {
      workflow: "conversation",
      workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
      tags: [],
      summary: "A reply email",
      labels: [],
      actions: [],
    };
    return { classify: vi.fn().mockResolvedValue(ok(output)) };
  }

  function makeEmbeddingGenerator(): EmbeddingGenerator {
    return {
      generateForModel: vi.fn().mockResolvedValue(ok({ modelId: "amazon.titan-embed-text-v2:0", vector: [0.1, -0.9], dimensions: 1024 })),
      generateForSecondaryClusters: vi.fn().mockResolvedValue([ok({ modelId: "amazon.titan-embed-text-v3:0", vector: [0.2, 0.8], dimensions: 1536 })]),
    };
  }

  function makeAuroraWriter(matchArc?: Thread | null): MultiClusterAuroraWriter {
    return {
      upsertEmbedding: vi.fn().mockResolvedValue(ok(undefined)),
      findMatch: vi.fn().mockResolvedValue(ok(matchArc ?? null)),
    };
  }

  function makeMessage(messageId: string): InboundSignalMessage {
    return {
      s3Key: `emails/${messageId}`,
      compositeMailMessageId: `ses-${messageId}`,
      idempotencyKey: "test-idempotency-key",
      timestamp: "2024-01-15T10:00:00Z",
      primaryRecipient: "user@example.com",
      dkimVerdict: "PASS",
      dmarcVerdict: "PASS",
      providerMessageId: "test-provider-msg",
      envelopeSender: "sender@example.com",
    };
  }

  function buildProcessor(overrides: {
    threadDb?: unknown;
    classifier?: Pick<SignalClassifier, "classify">;
    contentSanitizer?: ContentSanitizerClient;
    auroraWriter?: MultiClusterAuroraWriter;
    threadMatcher?: ThreadMatcherPort;
  }) {
    const threadDb = (overrides.threadDb ?? makeThreadDbMock()) as ThreadDatabase;
    const accountDb = makeAccountDbMock(TEST_ACCOUNT_ID);
    mockRecipientAlias(accountDb, DEFAULT_EMAIL_CONFIG);
    const processingDb = makeProcessingDbMock();
    const sqsDispatcher = new SqsDispatcher(new SignalQueue(mockLogger), mockLogger);
    const signalQueue = new SignalQueue(mockLogger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
    return new IncomingEmailProcessor({ resourceDb: { saveResource: async () => ok(undefined) } as never,
      ...makeSharedNewDeps(),
      threadDb,
      accountDb,
      processingDb,
      contentSanitizer: overrides.contentSanitizer ?? makeContentSanitizer(),
      emailContentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      contentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      classifier: overrides.classifier ?? makeConversationClassifier(),
      embeddingGenerator: makeEmbeddingGenerator(),
      auroraWriter: overrides.auroraWriter ?? makeAuroraWriter(),
      threadMatcher: overrides.threadMatcher ?? { findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(null))), upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)) } as ThreadMatcherPort,
      ruleEvaluator: makeRuleEvaluator3(mockLogger),
      logger: mockLogger,
      notifier: mock<Notifier>(),
      forwardingService: { forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), sendVerification: vi.fn().mockResolvedValue(ok(undefined)) },
      replySender: { sendReply: vi.fn().mockResolvedValue(ok({ messageId: "mock-reply-id" })) },
      sqsDispatcher,
      signalQueue,
      draftSendDispatcher: { dispatch: () => Promise.resolve(ok(undefined)) } as never,
      calendarForwarder: new CalendarForwarder({ emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })) } as unknown as EmailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake() }),
    });
  }

  // -------------------------------------------------------------------------
  // 1. All three tiers agree on same arc → no discrepancy log, arc used
  // -------------------------------------------------------------------------
  it("all three tiers agree on same arc → no discrepancy log, arc used", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findThreadByGroupingKey: vi.fn().mockReturnValue(Promise.resolve(ok(SAME_ARC))),
      findSignalByEmailMessageId: vi.fn().mockReturnValue(Promise.resolve(ok({ threadId: SAME_ARC.id, id: "sgn-1", signalLookupId: "ses-1", accountId: TEST_ACCOUNT_ID, status: "active", source: "email", type: "email" }))),
      getThread: vi.fn().mockReturnValue(Promise.resolve(ok(SAME_ARC))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeNoticeClassifier(),
      contentSanitizer: makeContentSanitizer(),
      threadMatcher: { findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(SAME_ARC))), upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)) } as ThreadMatcherPort,
    });

    const result = await processor.processInbound(makeMessage("msg-all-agree"), 1);
    expect(result.isOk()).toBe(true);

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.context?.code === "processor.thread_match_discrepancy");
    expect(trackCalls).toHaveLength(0);

    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog).toBeDefined();
    expect(matchLog!.context!.threadId).toBe(SAME_ARC.id);
  });

  // -------------------------------------------------------------------------
  // 2. In-Reply-To and grouping key disagree → In-Reply-To wins, no discrepancy log
  // Product decision: In-Reply-To names the exact message being answered, so it is authoritative
  // over the derived grouping key; other tiers disagreeing with it is expected, not a signal.
  // -------------------------------------------------------------------------
  it("In-Reply-To and grouping key disagree → In-Reply-To arc selected, no discrepancy log", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findThreadByGroupingKey: vi.fn().mockReturnValue(Promise.resolve(ok(TIER1_ARC))),
      findSignalByEmailMessageId: vi.fn().mockReturnValue(Promise.resolve(ok({ threadId: TIER15_ARC.id, id: "sgn-2", signalLookupId: "ses-2", accountId: TEST_ACCOUNT_ID, status: "active", source: "email", type: "email" }))),
      getThread: vi.fn().mockReturnValue(Promise.resolve(ok(TIER15_ARC))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeNoticeClassifier(),
      contentSanitizer: makeContentSanitizer(),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-irt-vs-gk"), 1);
    expect(result.isOk()).toBe(true);

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.context?.code === "processor.thread_match_discrepancy");
    expect(trackCalls).toHaveLength(0);

    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog!.context!.threadId).toBe(TIER15_ARC.id);
    expect(matchLog!.context!.matchMethod).toBe("inReplyTo");
  });

  // -------------------------------------------------------------------------
  // 2b. No In-Reply-To; grouping key and similarity disagree → TRACK logged, grouping key wins
  // -------------------------------------------------------------------------
  it("no In-Reply-To match, grouping key and similarity disagree → TRACK logged, grouping key arc selected", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findThreadByGroupingKey: vi.fn().mockReturnValue(Promise.resolve(ok(TIER1_ARC))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeNoticeClassifier(),
      contentSanitizer: makeContentSanitizer({ inReplyTo: null }),
      threadMatcher: { findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(TIER2_ARC))), upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)) } as ThreadMatcherPort,
    });

    const result = await processor.processInbound(makeMessage("msg-gk-vs-sim"), 1);
    expect(result.isOk()).toBe(true);

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.context?.code === "processor.thread_match_discrepancy");
    expect(trackCalls).toHaveLength(1);
    expect(trackCalls[0]!.context!.groupingKeyThreadId).toBe(TIER1_ARC.id);
    expect(trackCalls[0]!.context!.similarityThreadId).toBe(TIER2_ARC.id);
    expect(trackCalls[0]!.context!.selectedTier).toBe("groupingKey");

    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog!.context!.threadId).toBe(TIER1_ARC.id);
  });

  // -------------------------------------------------------------------------
  // 3. Only Tier 1.5 matches → that arc used, no discrepancy
  // -------------------------------------------------------------------------
  it("only Tier 1.5 matches → that arc used, no discrepancy", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findSignalByEmailMessageId: vi.fn().mockReturnValue(Promise.resolve(ok({ threadId: TIER15_ARC.id, id: "sgn-3", signalLookupId: "ses-3", accountId: TEST_ACCOUNT_ID, status: "active", source: "email", type: "email" }))),
      getThread: vi.fn().mockReturnValue(Promise.resolve(ok(TIER15_ARC))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer(),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-tier15-only"), 1);
    expect(result.isOk()).toBe(true);

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.context?.code === "processor.thread_match_discrepancy");
    expect(trackCalls).toHaveLength(0);

    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog).toBeDefined();
    expect(matchLog!.context!.threadId).toBe(TIER15_ARC.id);
    expect(matchLog!.context!.matchMethod).toBe("inReplyTo");
  });

  // -------------------------------------------------------------------------
  // 4. Only Tier 2 matches → that arc used
  // -------------------------------------------------------------------------
  it("only Tier 2 matches → that arc used", async () => {
    const processor = buildProcessor({
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer({ inReplyTo: null }),
      threadMatcher: { findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(TIER2_ARC))), upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)) } as ThreadMatcherPort,
    });

    const result = await processor.processInbound(makeMessage("msg-tier2-only"), 1);
    expect(result.isOk()).toBe(true);

    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog).toBeDefined();
    expect(matchLog!.context!.threadId).toBe(TIER2_ARC.id);
    expect(matchLog!.context!.matchMethod).toBe("similarity");
  });

  // -------------------------------------------------------------------------
  // 5. No tier matches → new arc created
  // -------------------------------------------------------------------------
  it("no tier matches → new arc created", async () => {
    const threadDb = makeThreadDbMock();

    const processor = buildProcessor({
      threadDb,
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer({ inReplyTo: null }),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-no-match"), 1);
    expect(result.isOk()).toBe(true);

    // New arc was saved (createThread called)
    expect((threadDb as unknown as { createThread: ReturnType<typeof vi.fn> }).createThread).toHaveBeenCalled();

    // No "arc_matched" info log — instead a new arc is created
    const matchLog = mockLogger.calls.find(c => c.context?.code === "processor.thread_matched");
    expect(matchLog).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 6. Tier 1.5 returns signal without threadId → treated as miss
  // -------------------------------------------------------------------------
  it("Tier 1.5 returns signal without threadId → treated as miss", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findSignalByEmailMessageId: vi.fn().mockReturnValue(Promise.resolve(ok({ id: "sgn-quarantined", signalLookupId: "ses-q", accountId: TEST_ACCOUNT_ID, status: "quarantined", source: "email", type: "email" }))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer(),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-no-arcid"), 1);
    expect(result.isOk()).toBe(true);

    // getThread should NOT have been called since the signal had no threadId
    expect((threadDb as unknown as { getThread: ReturnType<typeof vi.fn> }).getThread).not.toHaveBeenCalled();

    // New arc created (no tier matched)
    expect((threadDb as unknown as { createThread: ReturnType<typeof vi.fn> }).createThread).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 7. Tier 1.5 GSI3 query throws → treated as miss, falls through
  // -------------------------------------------------------------------------
  it("Tier 1.5 GSI3 query throws → treated as miss, falls through", async () => {
    const threadDb = {
      ...makeThreadDbMock(),
      findSignalByEmailMessageId: vi.fn().mockReturnValue(Promise.resolve(err(dbError(new Error("DynamoDB timeout"))))),
    };

    const processor = buildProcessor({
      threadDb,
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer(),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-gsi2-error"), 1);
    expect(result.isOk()).toBe(true);

    // Warn logged about the GSI3 failure
    const warnLogs = mockLogger.calls.filter(c => c.method === "warn" && c.context?.code === "processor.in_reply_to.gsi3_error");
    expect(warnLogs).toHaveLength(1);

    // Fell through → new arc created (no other tiers matched)
    expect((threadDb as unknown as { createThread: ReturnType<typeof vi.fn> }).createThread).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 8. In-Reply-To header absent → Tier 1.5 result is null, no query made
  // -------------------------------------------------------------------------
  it("In-Reply-To header absent → Tier 1.5 result is null, no query made", async () => {
    const threadDb = makeThreadDbMock();

    const processor = buildProcessor({
      threadDb,
      classifier: makeConversationClassifier(),
      contentSanitizer: makeContentSanitizer({ inReplyTo: null }),
      auroraWriter: makeAuroraWriter(null),
    });

    const result = await processor.processInbound(makeMessage("msg-no-irt-header"), 1);
    expect(result.isOk()).toBe(true);

    // findSignalByEmailMessageId should NOT have been called
    expect((threadDb as unknown as { findSignalByEmailMessageId: ReturnType<typeof vi.fn> }).findSignalByEmailMessageId).not.toHaveBeenCalled();
  });
});
