import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import { mock } from "vitest-mock-extended";
import type { Notifier } from "../../src/notifier/types.js";
import { describe, it, expect, vi } from "vitest";
import { ok } from "../../src/errors.js";
import { IncomingEmailProcessor, SYSTEM_RULES } from "../../src/processor/incoming-email-processor.js";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { makeSharedNewDeps, makeRuleEvaluator3 } from "./_shared-new-deps.js";
import type { InboundSignalMessage, ThreadMatcherPort } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { makeThreadDbMock, makeAccountDbMock, makeProcessingDbMock, applyCtx } from "./_helpers.js";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { SignalClassifier, ClassificationOutput } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator, EmbeddingResult } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { Alias, AliasSender, Rule, UnknownSenderPolicy, Workflow } from "../../src/types/index.js";
import type { EmailService } from "../../src/email/email-service.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";

vi.mock("../../src/embedding/cluster-registry.js", () => {
  const entry = Object.freeze({
    registryId: "aurora-prod-titan-v2",
    clusterArn: "arn:aws:rds:eu-central-1:123456789012:cluster:aurora-prod-titan-v2",
    secretArn: "arn:aws:secretsmanager:eu-central-1:123456789012:secret:aurora-prod-titan-v2-xxxxxx",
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
  };
});


describe("Blocked/quarantined signals never trigger saveArc", () => {
  const TEST_ACCOUNT_ID = "acct-prop2";

  function makeStore() {
    const threadDb = makeThreadDbMock();
    const accountDb = makeAccountDbMock(TEST_ACCOUNT_ID);
    const processingDb = makeProcessingDbMock();
    return { threadDb, accountDb, processingDb };
  }

  function makeContentSanitizer(fromDomain: string): ContentSanitizerClient {
    return {
      invoke: vi.fn().mockReturnValue(Promise.resolve(ok({
        success: true as const,
        parsed: {
          from: { address: `sender@${fromDomain}`, name: "Sender" },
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

  function makeClassifier(overrides: Partial<ClassificationOutput> = {}): Pick<SignalClassifier, "classify"> {
    return {
      classify: vi.fn().mockResolvedValue(ok({
        workflow: "conversation" as Workflow,
        workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
        tags: [],
        summary: "A test email.",
        labels: [],
        ...overrides,
      })),
    };
  }

  function makeEmbeddingGenerator(): EmbeddingGenerator {
    return {
      generateForModel: vi.fn().mockResolvedValue(
        ok({ modelId: "amazon.titan-embed-text-v2:0", vector: new Array(1024).fill(0.1), dimensions: 1024 }),
      ),
      generateForSecondaryClusters: vi.fn().mockResolvedValue([]),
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

  interface BlockStrategy {
    label: string;
    classifier: Pick<SignalClassifier, "classify">;
    contentSanitizer: ContentSanitizerClient;
    unknownSenderPolicy: UnknownSenderPolicy;
    aliasSenderConfig: AliasSender | null;
    rules: Rule[];
  }

  const strategies: BlockStrategy[] = [
    {
      label: "onboarding workflow → SR-02 blocks",
      classifier: makeClassifier({ workflow: "onboarding" as import("../../src/types/index.js").Workflow, workflowData: { workflow: "onboarding", service: "acme.com", onboardingType: "welcome" } as unknown as import("../../src/types/index.js").WorkflowData }),
      contentSanitizer: makeContentSanitizer("acme.com"),
      unknownSenderPolicy: "quarantine_visible",
      aliasSenderConfig: { accountId: TEST_ACCOUNT_ID, aliasAddress: "user@example.com", domain: "example.com", aliasName: "user", senderDomain: "acme.com", policy: "allow", addedAt: "2024-01-01T00:00:00Z" },
      rules: SYSTEM_RULES,
    },
    {
      label: "notice workflow → SR-03 blocks",
      classifier: makeClassifier({ workflow: "notice", workflowData: { workflow: "notice", noticeType: "terms_update", provider: "gov.uk", requiresAction: false } }),
      contentSanitizer: makeContentSanitizer("gov.uk"),
      unknownSenderPolicy: "quarantine_visible",
      aliasSenderConfig: { accountId: TEST_ACCOUNT_ID, aliasAddress: "user@example.com", domain: "example.com", aliasName: "user", senderDomain: "gov.uk", policy: "allow", addedAt: "2024-01-01T00:00:00Z" },
      rules: SYSTEM_RULES,
    },
    {
      label: "untrusted sender + block_hidden filter mode",
      classifier: makeClassifier({ workflow: "conversation" }),
      contentSanitizer: makeContentSanitizer("unknown-sender.com"),
      unknownSenderPolicy: "block_hidden",
      aliasSenderConfig: null,
      rules: SYSTEM_RULES,
    },
    {
      label: "untrusted sender + quarantine filter mode",
      classifier: makeClassifier({ workflow: "conversation" }),
      contentSanitizer: makeContentSanitizer("unknown-sender.com"),
      unknownSenderPolicy: "quarantine_visible",
      aliasSenderConfig: null,
      rules: SYSTEM_RULES,
    },
    {
      label: "custom block rule",
      classifier: makeClassifier({ workflow: "conversation" }),
      contentSanitizer: makeContentSanitizer("example.com"),
      unknownSenderPolicy: "allow_all",
      aliasSenderConfig: { accountId: TEST_ACCOUNT_ID, aliasAddress: "user@example.com", domain: "example.com", aliasName: "user", senderDomain: "example.com", policy: "allow", addedAt: "2024-01-01T00:00:00Z" },
      rules: [{
        id: "custom-block", accountId: TEST_ACCOUNT_ID, name: "Block all",
        condition: "true", actions: [{ type: "block_hidden" }], status: "enabled",
        priorityOrder: 0, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
      }],
    },
    {
      label: "custom quarantine rule",
      classifier: makeClassifier({ workflow: "conversation" }),
      contentSanitizer: makeContentSanitizer("example.com"),
      unknownSenderPolicy: "allow_all",
      aliasSenderConfig: { accountId: TEST_ACCOUNT_ID, aliasAddress: "user@example.com", domain: "example.com", aliasName: "user", senderDomain: "example.com", policy: "allow", addedAt: "2024-01-01T00:00:00Z" },
      rules: [{
        id: "custom-quarantine", accountId: TEST_ACCOUNT_ID, name: "Quarantine all",
        condition: "true", actions: [{ type: "quarantine_visible" }], status: "enabled",
        priorityOrder: 0, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
      }],
    },
  ];

  it.each(strategies)("$label — saveArc is never called", async (strategy) => {
    const mockLogger = createMockLogger();
    const { threadDb, accountDb, processingDb } = makeStore();

    const aliasConfig: Alias = {
      id: "cfg-prop2",
      accountId: TEST_ACCOUNT_ID,
      aliasAddress: "user@example.com",
      domain: "example.com",
      aliasName: "user",
      unknownSenderPolicy: strategy.unknownSenderPolicy,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };

    applyCtx(accountDb, {
      retentionDuration: "P3M",
      filtering: null,
      aliasConfig,
      registeredDomains: [],
      userEmails: [],
      billingPlan: "Paid" as const,
    });
    (accountDb.getSender as ReturnType<typeof vi.fn>).mockReturnValue(Promise.resolve(ok(strategy.aliasSenderConfig)));
    (accountDb.listEnabledRules as ReturnType<typeof vi.fn>).mockReturnValue(Promise.resolve(ok(strategy.rules)));

    const sqsDispatcher = new SqsDispatcher(new SignalQueue(mockLogger), mockLogger);
    const signalQueue = new SignalQueue(mockLogger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
    const processor = new IncomingEmailProcessor({ resourceDb: { saveResource: async () => ok(undefined) } as never, ...makeSharedNewDeps(),
      threadDb,
      accountDb,
      processingDb,
      contentSanitizer: strategy.contentSanitizer, emailContentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never, contentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      classifier: strategy.classifier,
      embeddingGenerator: makeEmbeddingGenerator(),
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

    await processor.processInbound(makeMessage("msg-blocked-test"), 1);

    expect(threadDb.createThread).not.toHaveBeenCalled();
  });
});
