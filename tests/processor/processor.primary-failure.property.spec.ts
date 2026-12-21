import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import { mock } from "vitest-mock-extended";
import type { Notifier } from "../../src/notifier/types.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
// Feature: split-embedding-pipeline, Property 1: Primary failure causes batch item failure
// **Validates: Requirements 1.2**
//
// For any BedrockError returned by generateForModel for the primary cluster, the processor
// SHALL return a batch item failure for that message and log an ERROR with code
// `embedding.primary_failed`.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { err, ok } from "../../src/errors.js";
import { IncomingEmailProcessor, SYSTEM_RULES } from "../../src/processor/incoming-email-processor.js";
import type { ThreadMatcherPort, InboundSignalMessage } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { makeSharedNewDeps, makeRuleEvaluator3 } from "./_shared-new-deps.js";
import { makeThreadDbMock, makeAccountDbMock, makeProcessingDbMock } from "./_helpers.js";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { SignalClassifier, ClassificationOutput } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { Alias, AliasSender } from "../../src/types/index.js";
import type { EmailService } from "../../src/email/email-service.js";
import { bedrockError } from "../../src/errors.js";
import { createMockLogger, type MockLogger } from "../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Mock cluster-registry
// ---------------------------------------------------------------------------

vi.mock("../../src/embedding/cluster-registry.js", () => {
  const entry = Object.freeze({
    registryId: "aurora-prod-titan-v2",
    clusterArn: "arn:aws:rds:eu-west-1:123456789012:cluster:aurora-prod-titan-v2",
    secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:aurora-prod-titan-v2-xxxxxx",
    databaseName: "signals",
    modelId: "amazon.titan-embed-text-v2:0",
    dimensions: 1024,
    active: true,
  });
  return {
    CLUSTER_REGISTRY: Object.freeze([entry]),
    getActiveClusters: () => [entry],
    getRegistryById: (id: string) => (id === entry.registryId ? entry : null),
    getPrimaryThreadMatcherRegistry: () => entry,
    getSecondaryClusters: () => [],
  };
});


// ---------------------------------------------------------------------------
// Constants and helpers
// ---------------------------------------------------------------------------

const TEST_ACCOUNT_ID = "acct-primary-fail";

const DEFAULT_ALIAS: Alias = {
  id: "cfg-default",
  accountId: TEST_ACCOUNT_ID,
  aliasAddress: "user@example.com",
  domain: "example.com",
  aliasName: "user",
  unknownSenderPolicy: "allow_all",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const DEFAULT_SENDER_ENTRY: AliasSender = {
  accountId: TEST_ACCOUNT_ID,
  aliasAddress: "user@example.com",
  domain: "example.com",
  aliasName: "user",
  senderDomain: "example.com",
  policy: "allow",
  addedAt: "2024-01-01T00:00:00Z",
};

const DEFAULT_CTX = {
  retentionDuration: "P3M",
  filtering: null,
  aliasConfig: DEFAULT_ALIAS,
  registeredDomains: [],
  userEmails: [],
  billingPlan: "Paid" as const,
};

const validClassification: ClassificationOutput = {
  workflow: "conversation",
  workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
  tags: [],
  summary: "A test email.",
  labels: [],
  actions: [],
};

function makeStore() {
  return { threadDb: makeThreadDbMock(), accountDb: makeAccountDbMock(TEST_ACCOUNT_ID), processingDb: makeProcessingDbMock() };
}

function makeContentSanitizer(): ContentSanitizerClient {
  return {
    invoke: vi.fn().mockReturnValue(Promise.resolve(ok({
      success: true as const,
      parsed: {
        from: { address: "sender@example.com", name: "Sender" },
        to: [{ address: "user@example.com" }],
        cc: [],
        subject: "Test email",
        textBody: "Hello world",
        htmlBody: "<p>Hello world</p>",
        attachments: [],
        headers: { "authentication-results": ["spf=pass dkim=pass"] }, headerFields: NO_EMAIL_HEADER_FIELDS,
        sentAt: "2024-01-15T09:00:00Z",
      },
      urlMapping: {},
    }))),
  };
}

function makeArcMatcher(): ThreadMatcherPort {
  return {
    findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(null))),
    upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

function makeAuroraWriter(): MultiClusterAuroraWriter {
  return {
    upsertEmbedding: vi.fn().mockResolvedValue(ok(undefined)),
    findMatch: vi.fn().mockResolvedValue(ok(null)),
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

// ---------------------------------------------------------------------------
// Static test cases: distinct error scenarios
// ---------------------------------------------------------------------------

const cases = [
  {
    scenario: "short model ID + short error message",
    modelId: "titan-v2",
    cause: "timeout",
  },
  {
    scenario: "long model ID + error with special characters",
    modelId: "us-east-1.amazon.titan-embed-text-v2:0/provisioned-throughput/abc123",
    cause: 'ThrottlingException: Rate exceeded; retry after 30s — "quota_id": <xQ9!@#$%>',
  },
  {
    scenario: "empty-string model ID (edge case)",
    modelId: "",
    cause: "ValidationException: model ID must not be empty",
  },
] as const;

// ---------------------------------------------------------------------------
// Property 1: Primary failure causes batch item failure
// ---------------------------------------------------------------------------

describe("Property 1: Primary failure causes batch item failure", () => {
  let mockLogger: MockLogger;
  beforeEach(() => { mockLogger = createMockLogger(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(cases)("$scenario", async ({ modelId, cause }) => {
    const embeddingGenerator: EmbeddingGenerator = {
      generateForModel: vi.fn().mockResolvedValue(
        err(bedrockError(modelId, new Error(cause))),
      ),
      generateForSecondaryClusters: vi.fn().mockResolvedValue([]),
    };

    const sqsDispatcher = new SqsDispatcher(new SignalQueue(mockLogger), mockLogger);
    const signalQueue = new SignalQueue(mockLogger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
    const processor = new IncomingEmailProcessor({ resourceDb: { saveResource: async () => ok(undefined) } as never, ...makeSharedNewDeps(),
      ...makeStore(),
      contentSanitizer: makeContentSanitizer(), emailContentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never, contentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      classifier: { classify: vi.fn().mockResolvedValue(ok({ ...validClassification })) },
      embeddingGenerator,
      auroraWriter: makeAuroraWriter(),
      threadMatcher: makeArcMatcher(),
      ruleEvaluator: makeRuleEvaluator3(mockLogger),
      logger: mockLogger,
      notifier: mock<Notifier>(),
      forwardingService: { forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), sendVerification: vi.fn().mockResolvedValue(ok(undefined)) },
      replySender: { sendReply: vi.fn().mockResolvedValue(ok({ messageId: "reply-msg-id" })) },
      sqsDispatcher,
      signalQueue,
      draftSendDispatcher: { dispatch: () => Promise.resolve(ok(undefined)) } as never,
      calendarForwarder: new CalendarForwarder({ emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })) } as unknown as EmailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake() }),
    });

    const result = await processor.processInbound(makeMessage("test-msg-primary-fail"), 1);

    // Assert: batch item failure returned
    expect(result.isErr()).toBe(true);

    // Assert: ERROR logged with code embedding.primary_failed
    const errorCalls = mockLogger.calls.filter(
      (c) => c.method === "error" && c.context?.code === "embedding.primary_failed",
    );
    expect(errorCalls.length).toBeGreaterThanOrEqual(1);
  });
});
