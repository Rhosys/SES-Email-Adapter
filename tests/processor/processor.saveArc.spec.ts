import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import { mock } from "vitest-mock-extended";
import type { Notifier } from "../../src/notifier/types.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
import { describe, it, expect, vi } from "vitest";
import { ok } from "../../src/errors.js";
import { IncomingEmailProcessor, SYSTEM_RULES } from "../../src/processor/incoming-email-processor.js";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { makeSharedNewDeps, makeRuleEvaluator3 } from "./_shared-new-deps.js";
import { makeThreadDbMock, makeAccountDbMock, makeProcessingDbMock } from "./_helpers.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { SignalClassifier, ClassificationOutput } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator, EmbeddingResult } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { ThreadMatcherPort } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import type { Thread, Alias, EmailTemplate, Rule } from "../../src/types/index.js";
import type { InboundSignalMessage, ReplySender } from "../../src/processor/incoming-email-processor.js";
import type { EmailService } from "../../src/email/email-service.js";
import { createMockLogger } from "../helpers/mock-logger.js";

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


describe("Single createThread call with complete mutations", () => {
  const TEST_ACCOUNT_ID = "acct-savearc";

  function makeMessage(messageId: string, recipientEmail: string): InboundSignalMessage {
    return {
      s3Key: `emails/${messageId}`,
      compositeMailMessageId: `ses-${messageId}`,
      idempotencyKey: "test-idempotency-key",
      timestamp: "2024-01-15T10:00:00Z",
      primaryRecipient: recipientEmail,
      dkimVerdict: "PASS",
      dmarcVerdict: "PASS",
      providerMessageId: "test-provider-msg",
      envelopeSender: "sender@example.com",
    };
  }

  interface TestCase {
    label: string;
    workflow: "conversation" | "test";
    additionalLabels: string[];
    hasRetention: boolean;
  }

  const cases: TestCase[] = [
    { label: "conversation workflow, no extras", workflow: "conversation", additionalLabels: [], hasRetention: false },
    { label: "conversation workflow with user labels", workflow: "conversation", additionalLabels: ["urgent", "finance"], hasRetention: false },
    { label: "conversation workflow with retention", workflow: "conversation", additionalLabels: [], hasRetention: true },
    { label: "test workflow", workflow: "test", additionalLabels: [], hasRetention: false },
    { label: "all features combined", workflow: "test", additionalLabels: ["important"], hasRetention: true },
  ];

  it.each(cases)("$label — createThread called exactly once with accumulated mutations", async (testCase) => {
    const recipientEmail = "user@testdomain.com";
    const senderEmail = "sender@external.com";
    const recipientDomain = "testdomain.com";

    const classification: ClassificationOutput = {
      workflow: testCase.workflow,
      workflowData: testCase.workflow === "test"
        ? { workflow: "test" }
        : { workflow: "conversation", sentiment: "neutral", requiresReply: false },
      tags: [],
      summary: "Test signal.",
      labels: [],
      actions: [],
    };

    const userRules: Rule[] = testCase.additionalLabels.map((label, i) => ({
      id: `user-rule-label-${i}`,
      accountId: TEST_ACCOUNT_ID,
      name: `Add label ${label}`,
      condition: "true",
      actions: [{ type: "assign_label" as const, value: label }],
      status: "enabled" as const,
      priorityOrder: 200 + i,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    }));

    let createThreadCallCount = 0;
    let savedArc: Thread | null = null;

    const threadDb = {
      ...makeThreadDbMock(),
      createThread: vi.fn().mockImplementation((arc: Thread) => {
        createThreadCallCount++;
        savedArc = arc;
        return Promise.resolve(ok(undefined));
      }),
    } as unknown as ThreadDatabase;
    const accountDb = {
      ...makeAccountDbMock(TEST_ACCOUNT_ID),
      listEnabledRules: vi.fn().mockReturnValue(Promise.resolve(ok([...SYSTEM_RULES, ...userRules]))),
      // Recipient resolves to an allow_all alias for this account.
      getAliasByGlobalAddress: vi.fn().mockReturnValue(Promise.resolve(ok({
        id: "cfg-001", accountId: TEST_ACCOUNT_ID, aliasAddress: `user@${recipientDomain}`, domain: recipientDomain, aliasName: "user",
        unknownSenderPolicy: "allow_all", createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
      } satisfies Alias))),
      getSender: vi.fn().mockReturnValue(Promise.resolve(ok({
        accountId: TEST_ACCOUNT_ID, domain: recipientDomain,
        aliasName: "user", senderDomain: "external.com", policy: "allow", addedAt: "2024-01-01T00:00:00Z",
      }))),
      getTemplate: vi.fn().mockImplementation((_accountId: string, id: string) =>
        Promise.resolve(ok({
          id, accountId: TEST_ACCOUNT_ID, name: `Template ${id}`,
          subject: "Re: {{signal.subject}}", body: "Auto-reply body",
          createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
        } satisfies EmailTemplate)),
      ),
      getDomainByName: vi.fn().mockReturnValue(Promise.resolve(ok({
        id: recipientDomain, accountId: TEST_ACCOUNT_ID, domain: recipientDomain,
        receivingSetupComplete: true, senderSetupComplete: true,
        createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
      }))),
    } as unknown as AccountDatabase;
    const processingDb = makeProcessingDbMock();

    const contentSanitizer: ContentSanitizerClient = {
      invoke: vi.fn().mockReturnValue(Promise.resolve(ok({
        success: true as const,
        parsed: {
          from: { address: senderEmail, name: "Sender" },
          to: [{ address: recipientEmail }],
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

    const embeddingGenerator: EmbeddingGenerator = {
      generateForModel: vi.fn().mockResolvedValue(
        ok({ modelId: "amazon.titan-embed-text-v2:0", vector: new Array(1024).fill(0.1), dimensions: 1024 }),
      ),
      generateForSecondaryClusters: vi.fn().mockResolvedValue([]),
    };

    const auroraWriter: MultiClusterAuroraWriter = {
      upsertEmbedding: vi.fn().mockResolvedValue(ok(undefined)),
      findMatch: vi.fn().mockResolvedValue(ok(null)),
    };

    const threadMatcher: ThreadMatcherPort = {
      findMatch: vi.fn().mockReturnValue(Promise.resolve(ok(null))),
      upsertEmbedding: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
      deleteEmbeddingsForThread: vi.fn().mockResolvedValue(ok(undefined)),
    };

    const replySender: ReplySender = {
      sendReply: vi.fn().mockResolvedValue(ok({ messageId: "pong-msg-001" })),
    };

    const mockLogger = createMockLogger();
    const sqsDispatcher = new SqsDispatcher(new SignalQueue(mockLogger), mockLogger);
    const signalQueue = new SignalQueue(mockLogger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
    const processor = new IncomingEmailProcessor({ resourceDb: { saveResource: async () => ok(undefined) } as never, ...makeSharedNewDeps(),
      threadDb, accountDb, processingDb,
      contentSanitizer, emailContentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never, contentStore: { createReadUrl: vi.fn().mockResolvedValue("https://presigned-get"), getContent: vi.fn().mockResolvedValue(new Uint8Array()), saveRawEmail: vi.fn().mockResolvedValue(undefined), createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://presigned-post", fields: {} }), getRawEmailUrl: vi.fn().mockResolvedValue("https://presigned-get") } as never,
      classifier: { classify: vi.fn().mockResolvedValue(ok(classification)) },
      embeddingGenerator,
      auroraWriter,
      threadMatcher,
      ruleEvaluator: makeRuleEvaluator3(mockLogger),
      replySender,
      sqsDispatcher,
      signalQueue,
      logger: mockLogger,
      notifier: mock<Notifier>(),
      forwardingService: { forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), sendVerification: vi.fn().mockResolvedValue(ok(undefined)) },
      draftSendDispatcher: { dispatch: () => Promise.resolve(ok(undefined)) } as never,
      calendarForwarder: new CalendarForwarder({ emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })) } as unknown as EmailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake() }),
    });

    await processor.processInbound(makeMessage("test-ses-id", recipientEmail), 1);

    expect(createThreadCallCount).toBe(1);
    expect(savedArc).not.toBeNull();

    const arc = savedArc!;
    expect(arc.status).toBe("active");

    for (const label of testCase.additionalLabels) {
      expect(arc.labels).toContain(label);
    }

    if (testCase.hasRetention) {
      // ttl is derived at the write boundary from retentionDuration — the domain object carries the
      // duration, not the epoch ttl.
      expect(arc.retentionDuration).toBeDefined();
    }
  });
});
