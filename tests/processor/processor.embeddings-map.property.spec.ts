import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import { mock } from "vitest-mock-extended";
import type { Notifier } from "../../src/notifier/types.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
// Feature: split-embedding-pipeline, Property 4: Embeddings map composition
//
// **Validates: Requirements 2.4**
//
// For any set of secondary embedding results (mix of Ok and Err), `signal.embeddings`
// SHALL contain exactly the primary cluster's vector plus the vectors from all successful
// secondary results — no more, no less.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ok, err } from "../../src/errors.js";
import { IncomingEmailProcessor, SYSTEM_RULES } from "../../src/processor/incoming-email-processor.js";
import type { ThreadMatcherPort, InboundSignalMessage } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { makeSharedNewDeps, makeRuleEvaluator3 } from "./_shared-new-deps.js";
import { makeThreadDbMock, makeAccountDbMock, makeProcessingDbMock, applyCtx } from "./_helpers.js";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { ClassificationOutput } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator, EmbeddingResult } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { Alias, AliasSender, Signal } from "../../src/types/index.js";
import type { EmailService } from "../../src/email/email-service.js";
import { bedrockError } from "../../src/errors.js";
import type { Result } from "../../src/errors.js";
import type { BedrockError } from "../../src/errors.js";
import { createMockLogger, type MockLogger } from "../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Mock cluster registry — primary cluster only (secondaries are mocked via
// generateForSecondaryClusters return value)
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
// Constants
// ---------------------------------------------------------------------------

const TEST_ACCOUNT_ID = "acct-prop4";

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

const CLASSIFICATION: ClassificationOutput = {
  workflow: "conversation",
  workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
  tags: [],
  summary: "Test email.",
  labels: [],
  actions: [],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContentSanitizer(): ContentSanitizerClient {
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
        headers: { "authentication-results": ["spf=pass dkim=pass"] }, headerFields: NO_EMAIL_HEADER_FIELDS,
        sentAt: "2024-01-15T09:00:00Z",
      },
      urlMapping: {},
    }))),
  };
}

function makeStore() {
  const accountDb = makeAccountDbMock(TEST_ACCOUNT_ID);
  applyCtx(accountDb, DEFAULT_CTX);
  return { threadDb: makeThreadDbMock(), accountDb, processingDb: makeProcessingDbMock() };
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
// Static test cases: distinct embeddings map compositions
// ---------------------------------------------------------------------------

interface SecondaryInput {
  modelId: string;
  outcome: "ok" | "err";
  vector: number[];
}

function buildSecondaryResults(secondaries: SecondaryInput[]): Result<EmbeddingResult, BedrockError>[] {
  return secondaries.map((s) => {
    if (s.outcome === "ok") {
      return ok({ modelId: s.modelId, vector: s.vector, dimensions: s.vector.length });
    }
    return err(bedrockError(s.modelId, new Error("simulated failure")));
  });
}

const PRIMARY_MODEL_ID = "amazon.titan-embed-text-v2:0";
const PRIMARY_VECTOR = [0.1, 0.2, 0.3, 0.4];

const cases = [
  {
    scenario: "1 secondary, all succeed → embeddings has primary + 1 secondary",
    secondaries: [
      { modelId: "cohere-embed-v3", outcome: "ok" as const, vector: [0.5, 0.6, 0.7, 0.8] },
    ],
    expectedKeys: [PRIMARY_MODEL_ID, "cohere-embed-v3"],
  },
  {
    scenario: "3 secondaries, all succeed → embeddings has primary + 3",
    secondaries: [
      { modelId: "cohere-embed-v3", outcome: "ok" as const, vector: [0.5, 0.6, 0.7, 0.8] },
      { modelId: "titan-embed-g1", outcome: "ok" as const, vector: [0.9, 1.0, 1.1, 1.2] },
      { modelId: "bge-large-en", outcome: "ok" as const, vector: [1.3, 1.4, 1.5, 1.6] },
    ],
    expectedKeys: [PRIMARY_MODEL_ID, "cohere-embed-v3", "titan-embed-g1", "bge-large-en"],
  },
  {
    scenario: "3 secondaries, 1 fails → embeddings has primary + 2 (the successful ones)",
    secondaries: [
      { modelId: "cohere-embed-v3", outcome: "ok" as const, vector: [0.5, 0.6, 0.7, 0.8] },
      { modelId: "titan-embed-g1", outcome: "err" as const, vector: [0.9, 1.0, 1.1, 1.2] },
      { modelId: "bge-large-en", outcome: "ok" as const, vector: [1.3, 1.4, 1.5, 1.6] },
    ],
    expectedKeys: [PRIMARY_MODEL_ID, "cohere-embed-v3", "bge-large-en"],
  },
  {
    scenario: "0 secondaries → embeddings has only primary",
    secondaries: [],
    expectedKeys: [PRIMARY_MODEL_ID],
  },
];

// ---------------------------------------------------------------------------
// Property 4: Embeddings map composition
// ---------------------------------------------------------------------------

describe("Feature: split-embedding-pipeline, Property 4: Embeddings map composition", () => {
  let mockLogger: MockLogger;
  beforeEach(() => { mockLogger = createMockLogger(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(cases)("$scenario", async ({ secondaries, expectedKeys }) => {
    const secondaryResults = buildSecondaryResults(secondaries);

    const embeddingGenerator: EmbeddingGenerator = {
      generateForModel: vi.fn().mockResolvedValue(
        ok({ modelId: PRIMARY_MODEL_ID, vector: PRIMARY_VECTOR, dimensions: PRIMARY_VECTOR.length }),
      ),
      generateForSecondaryClusters: vi.fn().mockResolvedValue(secondaryResults),
    };

    const { threadDb, accountDb, processingDb } = makeStore();

    const sqsDispatcher = new SqsDispatcher(new SignalQueue(mockLogger), mockLogger);
    const signalQueue = new SignalQueue(mockLogger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
    const processor = new IncomingEmailProcessor({ resourceDb: { saveResource: async () => ok(undefined) } as never, ...makeSharedNewDeps(),
threadDb, accountDb, processingDb,
      contentSanitizer: makeContentSanitizer(), emailContentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never, contentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      classifier: { classify: vi.fn().mockResolvedValue(ok({ ...CLASSIFICATION })) },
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

    const result = await processor.processInbound(makeMessage("ses-prop4-test"), 1);

    // Processing should succeed (no batch item failures)
    expect(result.isOk()).toBe(true);

    // Extract signal.embeddings from the saveSignal call
    expect(threadDb.saveSignal).toHaveBeenCalledOnce();
    const savedSignal = (threadDb.saveSignal as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Signal;
    const embeddings = savedSignal.data.embeddings;

    expect(embeddings).toBeDefined();

    // Build expected embeddings map
    const expected: Record<string, number[]> = { [PRIMARY_MODEL_ID]: PRIMARY_VECTOR };
    for (const s of secondaries) {
      if (s.outcome === "ok") {
        expected[s.modelId] = s.vector;
      }
    }

    // Assert: exact key set — no more, no less
    const actualKeys = Object.keys(embeddings!).sort();
    expect(actualKeys).toEqual([...expectedKeys].sort());

    // Assert: each vector matches exactly
    for (const [modelId, expectedVector] of Object.entries(expected)) {
      expect(embeddings![modelId]).toEqual(expectedVector);
    }
  });
});
