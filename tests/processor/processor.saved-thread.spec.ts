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
// A signal that lands on a saved thread must be saved itself: saveSignal then drops its ttl,
// so DynamoDB cannot expire it out from under a thread the user pinned.
// ---------------------------------------------------------------------------
describe("Saved threads: signals joining a pinned thread are pinned too", () => {
  let mockLogger: MockLogger;
  beforeEach(() => { mockLogger = createMockLogger(); });
  afterEach(() => { vi.restoreAllMocks(); });

  const TEST_ACCOUNT_ID = "acct-saved-thread";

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

  const SAVED_ARC: Thread = { id: "arc-saved", workflow: "notice", ...SHARED_ARC_FIELDS };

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

  function threadDbMatching(thread: Thread): ThreadDatabase {
    const threadDb = makeThreadDbMock();
    vi.mocked(threadDb.findThreadByGroupingKey).mockResolvedValue(ok(thread));
    vi.mocked(threadDb.getThread).mockResolvedValue(ok(thread));
    return threadDb;
  }

  const savedSignalFlags = (threadDb: ThreadDatabase) => vi.mocked(threadDb.saveSignal).mock.calls.map(c => c[0].saved);

  it("a signal matched onto a saved thread is saved", async () => {
    const threadDb = threadDbMatching({ ...SAVED_ARC, saved: true });
    const processor = buildProcessor({ threadDb, classifier: makeNoticeClassifier() });

    const result = await processor.processInbound(makeMessage("msg-saved"), 1);

    expect(result.isOk()).toBe(true);
    expect(savedSignalFlags(threadDb)).toEqual([true]);
  });

  it("a signal matched onto an unsaved thread is not saved", async () => {
    const threadDb = threadDbMatching(SAVED_ARC);
    const processor = buildProcessor({ threadDb, classifier: makeNoticeClassifier() });

    const result = await processor.processInbound(makeMessage("msg-unsaved"), 1);

    expect(result.isOk()).toBe(true);
    expect(savedSignalFlags(threadDb)).toEqual([undefined]);
  });

  it("a signal that starts a new thread is not saved", async () => {
    const threadDb = makeThreadDbMock();
    const processor = buildProcessor({ threadDb, classifier: makeConversationClassifier() });

    const result = await processor.processInbound(makeMessage("msg-new"), 1);

    expect(result.isOk()).toBe(true);
    expect(savedSignalFlags(threadDb)).toEqual([undefined]);
  });

  it("matching onto a saved thread never writes saved or ttl through updateThread", async () => {
    const threadDb = threadDbMatching({ ...SAVED_ARC, saved: true });
    const processor = buildProcessor({ threadDb, classifier: makeNoticeClassifier() });

    await processor.processInbound(makeMessage("msg-saved-update"), 1);

    const fields = vi.mocked(threadDb.updateThread).mock.calls[0]![4];
    expect(fields).not.toHaveProperty("saved");
    expect(fields).not.toHaveProperty("ttl");
  });
});
