import { describe, it, expect, vi } from "vitest";
import { mock, type MockProxy } from "vitest-mock-extended";
import { ok, err, dbError, bedrockError, auroraError, auroraSchemaMismatchError } from "../../src/errors.js";
import { IncomingEmailProcessor } from "../../src/processor/incoming-email-processor.js";
import type { InboundSignalMessage, ProcessInboundOptions, RuleEvaluator, ThreadMatcherPort, ReplySender } from "../../src/processor/incoming-email-processor.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ProcessingDatabase } from "../../src/database/processing-database.js";
import type { ResourceDatabase } from "../../src/resource/resource-database.js";
import type { ContentSanitizerClient, ContentSanitizeResponse } from "../../src/processor/content-sanitizer-client.js";
import type { UserCodeExecutorClient } from "../../src/processor/user-code-client.js";
import type { SignalClassifier, ClassificationOutput } from "../../src/classifier/classifier.js";
import { classificationError } from "../../src/classifier/classifier.js";
import type { EmbeddingGenerator } from "../../src/embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../../src/database/thread-matcher.js";
import type { Notifier } from "../../src/notifier/types.js";
import type { IForwardingService } from "../../src/forwarding/forwarding-service.js";
import type { DraftSendDispatch } from "../../src/processor/draft-send-dispatcher.js";
import { BillingHandler } from "../../src/billing/billing-handler.js";
import type { HandlerRegistry } from "../../src/workflow/registry.js";
import type { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
import type { SchedulerClient } from "../../src/scheduler/scheduler-client.js";
import type { EmailContentStore, ContentStore } from "../../src/content-store.js";
import type { AccessService } from "../../src/api/accountsApi.js";
import type { Account, Alias, AliasSender, Domain, EmailHeaderFields, Label, Rule, RuleAction, Signal, Thread, InboundEmailSignalData, Resource, UnknownSenderPolicy, SenderPolicy, CalendarMeetingData } from "../../src/types/index.js";
import { deriveThreadIdFromSignalId } from "../../src/utils/id.js";
import { buildCalendarSignalLookupId } from "../../src/processor/calendar/signal-lookup.js";
import { createMockLogger, type MockLogger } from "../helpers/mock-logger.js";
import { originalCalendar } from "../helpers/original-calendar.js";

const PRIMARY_MODEL = "amazon.titan-embed-text-v2:0";

vi.mock("../../src/email/one-click-unsubscribe.js", () => ({ sendOneClickUnsubscribe: vi.fn() }));
import { sendOneClickUnsubscribe } from "../../src/email/one-click-unsubscribe.js";

vi.mock("../../src/embedding/cluster-registry.js", () => {
  const cluster = Object.freeze({
    registryId: "cluster-primary",
    clusterArn: "arn:aws:rds:eu-central-1:111:cluster:cluster-primary",
    secretArn: "arn:aws:secretsmanager:eu-central-1:111:secret:cluster-primary",
    databaseName: "signals",
    modelId: "amazon.titan-embed-text-v2:0",
    dimensions: 1024,
    active: true,
  });
  return {
    CLUSTER_REGISTRY: Object.freeze([cluster]),
    getActiveClusters: () => [cluster],
    getSecondaryClusters: () => [],
    getRegistryById: (id: string) => (id === cluster.registryId ? cluster : null),
    getPrimaryThreadMatcherRegistry: () => cluster,
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ACCOUNT_ID = "acct-char";
const RECIPIENT = "user@example.com";
const SENDER = "sender@mail.sender.org";
const SENDER_ETLD1 = "sender.org";
const COMPOSITE_ID = "ses-msg-char-001";
const S3_KEY = "emails/msg-char-001";
const TIMESTAMP = "2024-01-15T10:00:00.000Z";
const IDEMPOTENCY_KEY = "sqs-msg-char-001";
const PROVIDER_MESSAGE_ID = "char-001";
const ENVELOPE_SENDER = "bounces@em.sender.org";
// An email is counted once, whichever delivery or reprocess counts it.
const STATS_KEY = `${COMPOSITE_ID}#incoming`;

function makeMessage(overrides: Partial<InboundSignalMessage> = {}): InboundSignalMessage {
  return {
    s3Key: S3_KEY,
    compositeMailMessageId: COMPOSITE_ID,
    idempotencyKey: IDEMPOTENCY_KEY,
    providerMessageId: PROVIDER_MESSAGE_ID,
    envelopeSender: ENVELOPE_SENDER,
    timestamp: TIMESTAMP,
    primaryRecipient: RECIPIENT,
    dkimVerdict: "PASS",
    dmarcVerdict: "PASS",
    ...overrides,
  };
}

function makeAlias(overrides: Partial<Alias> = {}): Alias {
  return {
    id: "alias-char",
    accountId: ACCOUNT_ID,
    aliasAddress: RECIPIENT,
    domain: "example.com",
    aliasName: "user",
    unknownSenderPolicy: "allow_all",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    accountId: ACCOUNT_ID,
    domain: "example.com",
    status: "active",
    receivingSetupComplete: true,
    senderSetupComplete: true,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: ACCOUNT_ID,
    name: "Characterization",
    timezone: "Europe/Zurich",
    retentionDuration: "P1Y",
    billingPlan: "Paid",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeSender(policy: SenderPolicy): AliasSender {
  return {
    accountId: ACCOUNT_ID,
    aliasAddress: RECIPIENT,
    domain: "example.com",
    aliasName: "user",
    senderDomain: SENDER_ETLD1,
    policy,
    addedAt: "2024-01-01T00:00:00Z",
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr-matched",
    accountId: ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "Earlier summary",
    lastSignalAt: "2024-01-01T00:00:00Z",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    sender: { address: SENDER },
    recipientAddress: RECIPIENT,
    subject: "Earlier subject",
    ...overrides,
  };
}

function makeSavedSignal(overrides: Partial<Signal<InboundEmailSignalData>> = {}): Signal<InboundEmailSignalData> {
  return {
    id: "sgn-saved",
    signalLookupId: COMPOSITE_ID,
    threadId: "thr-saved",
    accountId: ACCOUNT_ID,
    source: "email",
    type: "email",
    status: "active",
    labels: [],
    createdAt: TIMESTAMP,
    data: {
      receivedAt: TIMESTAMP,
      summary: "Saved",
      actions: [],
      from: { address: SENDER },
      to: [{ address: RECIPIENT }],
      cc: [],
      subject: "Saved subject",
      attachments: [],
      headers: {},
      ...NO_HEADER_FIELDS,
      recipientAddress: RECIPIENT,
      tags: [],
      s3Key: S3_KEY,
      providerMessageId: PROVIDER_MESSAGE_ID,
      envelopeSender: ENVELOPE_SENDER,
      verifiedDkimDomains: [],
      workflow: "conversation",
      workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
      embeddings: { [PRIMARY_MODEL]: [0.5, 0.5] },
    },
    ...overrides,
  };
}

type SanitizedParsed = ContentSanitizeResponse["parsed"];

const NO_HEADER_FIELDS: EmailHeaderFields = {
  messageId: null, inReplyTo: null, references: null, returnPath: null, autoSubmitted: null,
  listUnsubscribe: null, listUnsubscribePost: null, forwardedTo: null, contentLanguage: null, hopCount: null,
};

function makeParsed(overrides: Partial<SanitizedParsed> = {}): SanitizedParsed {
  return {
    from: { address: SENDER, name: "Sender" },
    to: [{ address: RECIPIENT }],
    cc: [],
    subject: "Characterization subject",
    textBody: "Hello world",
    htmlBody: "<p>Hello world</p>",
    attachments: [],
    headers: { "message-id": ["<origin-001@sender.org>"] },
    headerFields: { ...NO_HEADER_FIELDS, messageId: "<origin-001@sender.org>" },
    verifiedDkimDomains: [],
    ...overrides,
  };
}

function conversation(overrides: Partial<ClassificationOutput> = {}): ClassificationOutput {
  return {
    workflow: "conversation",
    workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false },
    tags: [],
    summary: "A conversation.",
    labels: [],
    actions: [],
    ...overrides,
  };
}

function notice(): ClassificationOutput {
  return {
    workflow: "notice",
    workflowData: { workflow: "notice", noticeType: "service_notice", provider: "sender.org", requiresAction: false },
    tags: [],
    summary: "A notice.",
    labels: [],
    actions: [],
  };
}

function makeRule(id: string, actions: RuleAction[]): Rule {
  return { id, accountId: ACCOUNT_ID, name: `Rule ${id}`, condition: "{}", actions, status: "enabled", priorityOrder: 1000, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" };
}

function makeIcs(eventDate = "20240120", method = "REQUEST"): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    `DTSTART:${eventDate}T100000Z`,
    `DTEND:${eventDate}T110000Z`,
    "SUMMARY:Team Standup",
    "UID:unique-event-char@test.com",
    "ORGANIZER;CN=Organizer:mailto:organizer@sender.org",
    "ATTENDEE;CN=User:mailto:user@example.com",
    "SEQUENCE:0",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

// ---------------------------------------------------------------------------
// Harness — every collaborator is a whole-instance mock with happy-path defaults.
// Each test overrides only the behaviour it characterizes.
// ---------------------------------------------------------------------------

interface Harness {
  processor: IncomingEmailProcessor;
  logger: MockLogger;
  threadDb: MockProxy<ThreadDatabase>;
  accountDb: MockProxy<AccountDatabase>;
  processingDb: MockProxy<ProcessingDatabase>;
  resourceDb: MockProxy<ResourceDatabase>;
  contentSanitizer: MockProxy<ContentSanitizerClient>;
  classifier: MockProxy<SignalClassifier>;
  embeddingGenerator: MockProxy<EmbeddingGenerator>;
  auroraWriter: MockProxy<MultiClusterAuroraWriter>;
  threadMatcher: MockProxy<ThreadMatcherPort>;
  ruleEvaluator: MockProxy<RuleEvaluator>;
  notifier: MockProxy<Notifier>;
  sqsDispatcher: SqsDispatcher;
  signalQueue: SignalQueue;
  schedulerClient: MockProxy<SchedulerClient>;
  emailContentStore: MockProxy<EmailContentStore>;
  contentStore: MockProxy<ContentStore>;
  calendarForwarder: MockProxy<CalendarForwarder>;
  handlerRegistry: MockProxy<HandlerRegistry>;
  accessService: MockProxy<Pick<AccessService, "listUsers" | "getUserProfile">>;
}

function makeHarness(): Harness {
  const logger = createMockLogger();
  const threadDb = mock<ThreadDatabase>();
  const accountDb = mock<AccountDatabase>();
  const processingDb = mock<ProcessingDatabase>();
  const resourceDb = mock<ResourceDatabase>();
  const contentSanitizer = mock<ContentSanitizerClient>();
  const classifier = mock<SignalClassifier>();
  const embeddingGenerator = mock<EmbeddingGenerator>();
  const auroraWriter = mock<MultiClusterAuroraWriter>();
  const threadMatcher = mock<ThreadMatcherPort>();
  const ruleEvaluator = mock<RuleEvaluator>();
  const notifier = mock<Notifier>();
  const sqsDispatcher = new SqsDispatcher(new SignalQueue(logger), logger);
  const signalQueue = new SignalQueue(logger);
  const schedulerClient = mock<SchedulerClient>();
  const emailContentStore = mock<EmailContentStore>();
  const contentStore = mock<ContentStore>();
  const calendarForwarder = mock<CalendarForwarder>();
  const handlerRegistry = mock<HandlerRegistry>();
  const accessService = mock<Pick<AccessService, "listUsers" | "getUserProfile">>();

  accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias()));
  accountDb.getDomainOwner.mockResolvedValue(ok(makeDomain()));
  accountDb.getAccount.mockResolvedValue(ok(makeAccount()));
  accountDb.ensureAlias.mockResolvedValue(ok({ alias: makeAlias(), created: true }));
  accountDb.incrementStatMetric.mockResolvedValue(ok(undefined));
  accountDb.getSender.mockResolvedValue(ok(null));
  accountDb.saveSender.mockResolvedValue(ok(undefined));
  accountDb.listLabels.mockResolvedValue(ok([]));
  accountDb.listDomains.mockResolvedValue(ok([]));
  accountDb.listEnabledRules.mockResolvedValue(ok([]));

  threadDb.getSignalByMessageId.mockResolvedValue(ok(null));
  threadDb.saveSignal.mockResolvedValue(ok(undefined));
  threadDb.saveCalendarEventSignal.mockResolvedValue(ok(undefined));
  threadDb.getThread.mockResolvedValue(ok(null));
  threadDb.findThreadByGroupingKey.mockResolvedValue(ok(null));
  threadDb.findSignalByEmailMessageId.mockResolvedValue(ok(null));
  threadDb.createThread.mockResolvedValue(ok(undefined));
  threadDb.updateThread.mockResolvedValue(ok(makeThread()));

  processingDb.updateGlobalReputation.mockResolvedValue(ok(undefined));
  processingDb.suppressAddress.mockResolvedValue(ok({ bounceCount: 1 }));

  resourceDb.saveResource.mockImplementation(async (params) => ok({
    accountId: params.accountId, threadId: params.threadId, workflow: params.workflow, resourceKey: params.resourceKey,
    status: "active", expectedResolutionDate: params.expectedResolutionDate, assets: params.assets ?? [],
    createdAt: TIMESTAMP, updatedAt: TIMESTAMP,
  } satisfies Resource));

  contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed() }));
  emailContentStore.createReadUrl.mockResolvedValue("https://presigned-get");
  contentStore.createContentUploadTicket.mockResolvedValue({ url: "https://presigned-post", fields: {} });
  contentStore.getContent.mockResolvedValue(new Uint8Array());

  classifier.classify.mockResolvedValue(ok(conversation()));
  embeddingGenerator.generateForModel.mockResolvedValue(ok({ modelId: PRIMARY_MODEL, vector: [0.1, 0.2], dimensions: 2 }));
  embeddingGenerator.generateForSecondaryClusters.mockResolvedValue([]);
  auroraWriter.upsertEmbedding.mockResolvedValue(ok(undefined));
  threadMatcher.findMatch.mockResolvedValue(ok(null));
  ruleEvaluator.evaluate.mockResolvedValue({ matched: false, dynamicActions: [], warnings: [] });
  notifier.notifySignal.mockResolvedValue(ok(undefined));
  handlerRegistry.dispatch.mockResolvedValue(ok(undefined));
  accessService.listUsers.mockResolvedValue(ok([]));
  vi.spyOn(sqsDispatcher, "sendMessage").mockResolvedValue(ok(undefined));
  vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
  schedulerClient.createFollowupSchedule.mockResolvedValue(ok(undefined));
  schedulerClient.createCalendarReminderSchedule.mockResolvedValue(ok(undefined));

  const processor = new IncomingEmailProcessor({
    threadDb,
    accountDb,
    processingDb,
    resourceDb,
    contentSanitizer,
    userCodeExecutor: mock<UserCodeExecutorClient>(),
    classifier,
    embeddingGenerator,
    auroraWriter,
    threadMatcher,
    ruleEvaluator,
    logger,
    notifier,
    forwardingService: mock<IForwardingService>(),
    replySender: mock<ReplySender>(),
    sqsDispatcher,
    signalQueue,
    draftSendDispatcher: mock<DraftSendDispatch>(),
    billingHandler: new BillingHandler(),
    handlerRegistry,
    calendarForwarder,
    schedulerClient,
    emailContentStore,
    contentStore,
    accessService,
    platformTenantName: "test-platform",
  });

  return { processor, logger, threadDb, accountDb, processingDb, resourceDb, contentSanitizer, classifier, embeddingGenerator, auroraWriter, threadMatcher, ruleEvaluator, notifier, sqsDispatcher, signalQueue, schedulerClient, emailContentStore, contentStore, calendarForwarder, handlerRegistry, accessService };
}

function run(h: Harness, msg: InboundSignalMessage = makeMessage(), receiveCount = 1, opts?: ProcessInboundOptions) {
  return h.processor.processInbound(msg, receiveCount, opts);
}

function logCodes(h: Harness, method?: string): string[] {
  return h.logger.calls
    .filter(c => method === undefined || c.method === method)
    .map(c => c.context?.["code"])
    .filter((c): c is string => typeof c === "string");
}

function savedEmailSignals(h: Harness): Signal<InboundEmailSignalData>[] {
  return h.threadDb.saveSignal.mock.calls
    .map(c => c[0])
    .filter((s): s is Signal<InboundEmailSignalData> => s.type === "email");
}

function onlySavedEmailSignal(h: Harness): Signal<InboundEmailSignalData> {
  const saved = savedEmailSignals(h);
  expect(saved).toHaveLength(1);
  return saved[0]!;
}

function useRules(h: Harness, rules: Array<{ rule: Rule; matched: boolean; dynamicActions?: RuleAction[]; warnings?: string[] }>): void {
  h.accountDb.listEnabledRules.mockResolvedValue(ok(rules.map(r => r.rule)));
  h.ruleEvaluator.evaluate.mockImplementation(async (rule) => {
    const entry = rules.find(r => r.rule.id === rule.id);
    return { matched: entry?.matched ?? false, dynamicActions: entry?.dynamicActions ?? [], warnings: entry?.warnings ?? [] };
  });
}

function expectNoIngestBeyondSave(h: Harness): void {
  expect(h.threadDb.createThread).not.toHaveBeenCalled();
  expect(h.threadDb.updateThread).not.toHaveBeenCalled();
  expect(h.auroraWriter.upsertEmbedding).not.toHaveBeenCalled();
  expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
}

// ===========================================================================
// 0. Recipient → account resolution
// ===========================================================================

describe("processInbound — recipient resolution", () => {
  it("returns the alias lookup error without consulting the domain owner", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(err(dbError("alias lookup down")));
    const result = await run(h);
    expect(result.isErr() && result.error.kind).toBe("db_error");
    expect(h.accountDb.getDomainOwner).not.toHaveBeenCalled();
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it("uses the alias's account and never looks up the domain owner when an alias matches", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ accountId: "acct-from-alias" })));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.accountDb.getDomainOwner).not.toHaveBeenCalled();
    expect(h.accountDb.getAccount).toHaveBeenCalledWith("acct-from-alias");
  });

  it("looks up the domain owner by the recipient's domain when no alias matches", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getDomainOwner.mockResolvedValue(ok(makeDomain({ accountId: "acct-from-domain" })));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.accountDb.getDomainOwner).toHaveBeenCalledWith("example.com");
    expect(h.accountDb.getAccount).toHaveBeenCalledWith("acct-from-domain");
  });

  it("returns the domain owner lookup error", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getDomainOwner.mockResolvedValue(err(dbError("owner lookup down")));
    const result = await run(h);
    expect(result.isErr() && result.error.kind).toBe("db_error");
  });

  it.each([
    { label: "no domain owner", owner: null },
    { label: "soft-deleted domain owner", owner: makeDomain({ status: "deleted" }) },
  ])("drops the message as no_account_for_recipient when there is $label", async ({ owner }) => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getDomainOwner.mockResolvedValue(ok(owner));
    const result = await run(h, makeMessage({ expectedAccountId: "acct-expected" }));
    expect(result.isErr() && result.error.kind).toBe("no_account_for_recipient");
    expect(logCodes(h, "track")).toContain("processor.no_account_for_recipient");
    expect(h.threadDb.getSignalByMessageId).not.toHaveBeenCalled();
  });

  it("tracks a mismatch and proceeds with the derived account when expectedAccountId disagrees", async () => {
    const h = makeHarness();
    const result = await run(h, makeMessage({ expectedAccountId: "acct-other" }));
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "track")).toContain("processor.account_id_mismatch");
    expect(h.accountDb.getAccount).toHaveBeenCalledWith(ACCOUNT_ID);
  });

  it("does not track a mismatch when expectedAccountId agrees", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ expectedAccountId: ACCOUNT_ID }));
    expect(logCodes(h)).not.toContain("processor.account_id_mismatch");
  });

  it("converts an exception thrown by a collaborator into a db_error and warns", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockRejectedValue(new Error("socket hang up"));
    const result = await run(h);
    expect(result.isErr() && result.error.kind).toBe("db_error");
    expect(logCodes(h, "warn")).toContain("processor.unhandled_exception");
  });
});

// ===========================================================================
// 1. Dedup / retry-resume (current behaviour)
// ===========================================================================

describe("processInbound — dedup and retry-resume", () => {
  it("returns the signal lookup error", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(err(dbError("lookup down")));
    const result = await run(h);
    expect(result.isErr() && result.error.kind).toBe("db_error");
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it("looks up the existing signal by account and compositeMailMessageId", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.threadDb.getSignalByMessageId).toHaveBeenCalledWith(ACCOUNT_ID, COMPOSITE_ID);
  });

  it("skips the lookup entirely under force and runs the full pipeline", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
    const result = await run(h, makeMessage(), 1, { force: true });
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.getSignalByMessageId).not.toHaveBeenCalled();
    expect(h.contentSanitizer.invoke).toHaveBeenCalledTimes(1);
  });

  // A first delivery that finds its signal already saved is a duplicate of a delivery that may
  // have stopped anywhere after the save, so it completes the signal exactly as a redelivery does.
  it("on a duplicate first delivery of a saved active signal, completes it like a redelivery without re-ingesting", async () => {
    const h = makeHarness();
    const saved = makeSavedSignal();
    const thread = makeThread({ id: "thr-saved" });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    h.threadDb.getThread.mockResolvedValue(ok(thread));
    const result = await run(h, makeMessage(), 1);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).not.toContain("processor.dedup_skip");
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledWith({ signal: saved, thread });
  });

  it.each([2, 31])("on redelivery %i of a saved active signal, resumes Aurora and dispatch without re-ingesting", async (receiveCount) => {
    const h = makeHarness();
    const saved = makeSavedSignal();
    const thread = makeThread({ id: "thr-saved" });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    h.threadDb.getThread.mockResolvedValue(ok(thread));
    const result = await run(h, makeMessage(), receiveCount);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "info")).toContain("processor.retry_signal_found");
    expect(h.threadDb.getThread).toHaveBeenCalledWith(ACCOUNT_ID, "thr-saved");
    expect(h.auroraWriter.upsertEmbedding).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-saved", signalId: "sgn-saved", embedding: [0.5, 0.5] }));
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledWith({ signal: saved, thread });
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(h.classifier.classify).not.toHaveBeenCalled();
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  // Every step after the save reruns: a delivery may have stopped after any of them. Stats are
  // deduplicated by the email's own stats key, so a repeat does not double count.
  it("on redelivery, re-runs stats with the email's stats key", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-saved" })));
    await run(h, makeMessage(), 2);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "allowed", 1, STATS_KEY);
  });

  // The sanitizer's extracted assets exist only while the original email is being ingested, and
  // the sanitizer must run on the original email, never on the signal. A redelivery therefore
  // upserts the resource without assets; saveResource leaves stored assets untouched when given none.
  it("on redelivery, re-runs the resource upsert without assets", async () => {
    const h = makeHarness();
    const saved = makeSavedSignal({ data: { ...makeSavedSignal().data, workflow: "package", workflowData: { workflow: "package", packageType: "shipping", retailer: "Shop", orderNumber: "ORD-1", estimatedDelivery: "2024-02-01", estimatedDeliveryInstant: "2024-02-01T12:00:00Z" } } });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-saved" })));
    await run(h, makeMessage(), 2);
    const params = h.resourceDb.saveResource.mock.calls[0]![0];
    expect(params).toMatchObject({ accountId: ACCOUNT_ID, threadId: "thr-saved", workflow: "package", resourceKey: "ORD-1" });
    expect(params).not.toHaveProperty("assets");
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it("on redelivery, carries skipNotify onto the dispatched side-effect payload", async () => {
    const h = makeHarness();
    const saved = makeSavedSignal();
    const thread = makeThread({ id: "thr-saved" });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    h.threadDb.getThread.mockResolvedValue(ok(thread));
    await run(h, makeMessage(), 2, { skipNotify: true });
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledWith({ signal: saved, thread, skipNotify: true });
  });

  // Blocked and quarantined signals are saved with threadId: null by design, so the thread is looked
  // up only when the signal names one. Their own post-save steps still rerun: the dashboard counts
  // them, and a quarantined email's notification is how the user learns it is waiting for review.
  it.each([
    { status: "block_hidden" as const, metric: "blocked" },
    { status: "block_reject" as const, metric: "blocked" },
    { status: "report_violation" as const, metric: "reported" },
  ])("on redelivery of a saved $status signal, looks up no thread and re-runs reputation and stats", async ({ status, metric }) => {
    const h = makeHarness();
    const threadless: Signal<InboundEmailSignalData> = { ...makeSavedSignal({ status }), threadId: null };
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(threadless));
    const result = await run(h, makeMessage(), 2);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.getThread).not.toHaveBeenCalled();
    expect(h.processingDb.updateGlobalReputation).toHaveBeenCalledWith(SENDER_ETLD1, status);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, metric, 1, STATS_KEY);
    expect(h.notifier.notifySignal).not.toHaveBeenCalled();
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it.each(["quarantine_visible", "quarantine_hidden"] as const)("on redelivery of a saved %s signal, looks up no thread and re-runs the notification, reputation and stats", async (status) => {
    const h = makeHarness();
    const threadless: Signal<InboundEmailSignalData> = { ...makeSavedSignal({ status }), threadId: null };
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(threadless));
    const result = await run(h, makeMessage(), 2);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.getThread).not.toHaveBeenCalled();
    expect(h.notifier.notifySignal).toHaveBeenCalledWith(ACCOUNT_ID, null, threadless, "normal", "new_signal");
    expect(h.processingDb.updateGlobalReputation).toHaveBeenCalledWith(SENDER_ETLD1, status);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "quarantined", 1, STATS_KEY);
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
  });

  it("on redelivery of a saved quarantined signal, notifies with the urgency its rules set and not at all when a rule suppressed it", async () => {
    const h = makeHarness();
    const urgent: Signal<InboundEmailSignalData> = { ...makeSavedSignal({ status: "quarantine_visible" }), threadId: null, data: { ...makeSavedSignal().data, matchedRules: [{ ruleId: "r-u", actions: [{ type: "set_urgency", value: "high" }], labelsAdded: [] }] } };
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(urgent));
    await run(h, makeMessage(), 2);
    expect(h.notifier.notifySignal).toHaveBeenCalledWith(ACCOUNT_ID, null, urgent, "high", "new_signal");

    const quiet = makeHarness();
    const suppressed: Signal<InboundEmailSignalData> = { ...urgent, data: { ...urgent.data, matchedRules: [{ ruleId: "r-s", actions: [{ type: "suppress_notification" }], labelsAdded: [] }] } };
    quiet.threadDb.getSignalByMessageId.mockResolvedValue(ok(suppressed));
    await run(quiet, makeMessage(), 2);
    expect(quiet.notifier.notifySignal).not.toHaveBeenCalled();
  });

  // The thread is always written before an active signal is saved, so an active signal without its
  // thread can never heal: retrying would fail forever. It is logged once with everything needed to
  // repair it, and the message is acknowledged.
  it.each([
    { label: "has threadId null", threadId: null, thread: null },
    { label: "names a thread that does not exist", threadId: "thr-gone", thread: null },
  ])("on redelivery of a saved active signal that $label, logs a terminal ERROR and acknowledges the message", async ({ threadId, thread }) => {
    const h = makeHarness();
    const orphan: Signal<InboundEmailSignalData> = { ...makeSavedSignal(), threadId };
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(orphan));
    h.threadDb.getThread.mockResolvedValue(ok(thread));
    const result = await run(h, makeMessage(), 2);
    expect(result.isOk()).toBe(true);
    const logged = h.logger.calls.find(c => c.context?.["code"] === "processor.active_signal_without_thread");
    expect(logged?.method).toBe("error");
    expect(logged?.context).toMatchObject({ signal: orphan, receiveCount: 2 });
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
  });

  it("on redelivery, returns the thread lookup error", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
    h.threadDb.getThread.mockResolvedValue(err(dbError("thread lookup down")));
    const result = await run(h, makeMessage(), 2);
    expect(result.isErr() && result.error.kind).toBe("db_error");
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
  });

  it("on redelivery, still dispatches when the Aurora upsert fails", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-saved" })));
    h.auroraWriter.upsertEmbedding.mockResolvedValue(err(auroraError("service_unavailable", new Error("aurora down"), "upsertEmbedding")));
    const result = await run(h, makeMessage(), 2);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.aurora_upsert_failed");
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("on redelivery, fails when the side-effect dispatch fails", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-saved" })));
    vi.mocked(h.sqsDispatcher.sendMessage).mockResolvedValue(err(dbError("sqs down")));
    const result = await run(h, makeMessage(), 2);
    expect(result.isErr()).toBe(true);
    expect(logCodes(h, "error")).toContain("processor.side_effect_dispatch_failed");
  });

});

// ===========================================================================
// 1b. DKIM / DMARC spoof block
// ===========================================================================

describe("processInbound — DKIM/DMARC spoof block", () => {
  it.each([
    { label: "DKIM FAIL", dkimVerdict: "FAIL" as const, dmarcVerdict: "PASS" as const },
    { label: "DMARC FAIL", dkimVerdict: "PASS" as const, dmarcVerdict: "FAIL" as const },
    { label: "both FAIL", dkimVerdict: "FAIL" as const, dmarcVerdict: "FAIL" as const },
  ])("on $label, saves a block_reject stub and stops before the sanitizer", async ({ dkimVerdict, dmarcVerdict }) => {
    const h = makeHarness();
    const result = await run(h, makeMessage({ dkimVerdict, dmarcVerdict }));
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal).toMatchObject({
      signalLookupId: COMPOSITE_ID,
      accountId: ACCOUNT_ID,
      status: "block_reject",
      retentionDuration: "P3M",
      data: { s3Key: S3_KEY, recipientAddress: RECIPIENT, receivedAt: TIMESTAMP, from: { address: "" }, subject: "", headers: {} },
    });
    expect(signal.threadId).toBeNull();
    expect(logCodes(h, "warn")).toContain("processor.dkim_dmarc_block");
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "blocked", 1, STATS_KEY);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(h.accountDb.getAccount).not.toHaveBeenCalled();
    expectNoIngestBeyondSave(h);
  });

  it("does not update global reputation for a spoof block", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(h.processingDb.updateGlobalReputation).not.toHaveBeenCalled();
  });

  it("does not auto-create the alias for a spoof block", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(h.accountDb.ensureAlias).not.toHaveBeenCalled();
  });

  it.each([
    { label: "GRAY", verdict: "GRAY" as const },
    { label: "PROCESSING_FAILED", verdict: "PROCESSING_FAILED" as const },
  ])("treats a $label verdict as not spoofed and continues", async ({ verdict }) => {
    const h = makeHarness();
    const result = await run(h, makeMessage({ dkimVerdict: verdict, dmarcVerdict: verdict }));
    expect(result.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).toHaveBeenCalledTimes(1);
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("warns, naming the sender domain, when the sender's DMARC verdict is GRAY", async () => {
    const h = makeHarness();
    const msg = makeMessage({ dmarcVerdict: "GRAY" });
    await run(h, msg);
    const warning = h.logger.calls.find((c) => c.context?.["code"] === "processor.sender_dmarc_unverified");
    expect(warning).toEqual({ method: "warn", message: expect.stringContaining(SENDER_ETLD1), context: expect.objectContaining({ code: "processor.sender_dmarc_unverified", levelThreshold: 10, senderETLD1: SENDER_ETLD1, dkimVerdict: "PASS", dmarcVerdict: "GRAY", msg }) });
  });

  it.each([
    { label: "PASS", verdict: "PASS" as const },
    { label: "PROCESSING_FAILED", verdict: "PROCESSING_FAILED" as const },
  ])("does not warn about the sender when the DMARC verdict is $label", async ({ verdict }) => {
    const h = makeHarness();
    await run(h, makeMessage({ dmarcVerdict: verdict }));
    expect(logCodes(h)).not.toContain("processor.sender_dmarc_unverified");
  });

  it("bypasses the spoof block under unsafeSkipDmarc", async () => {
    const h = makeHarness();
    const result = await run(h, makeMessage({ dkimVerdict: "FAIL" }), 1, { unsafeSkipDmarc: true });
    expect(result.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).toHaveBeenCalledTimes(1);
    expect(logCodes(h)).not.toContain("processor.dkim_dmarc_block");
  });

  it("returns the save error and does not count stats", async () => {
    const h = makeHarness();
    h.threadDb.saveSignal.mockResolvedValue(err(dbError("save down")));
    const result = await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(result.isErr()).toBe(true);
    expect(h.accountDb.incrementStatMetric).not.toHaveBeenCalled();
  });

  it("warns and still succeeds when the stats increment fails", async () => {
    const h = makeHarness();
    h.accountDb.incrementStatMetric.mockResolvedValue(err(dbError("stats down")));
    const result = await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.stats_increment_failed");
  });

  it("logs an ERROR for the SYSTEM healthcheck account and still blocks", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ accountId: "SYSTEM" })));
    const result = await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "error")).toContain("processor.healthcheck_dkim_failure");
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
  });
});

// ===========================================================================
// 2. Account load, alias invariant, sanitizer invocation
// ===========================================================================

describe("processInbound — account, alias invariant, and sanitizer", () => {
  it("returns the account lookup error before invoking the sanitizer", async () => {
    const h = makeHarness();
    h.accountDb.getAccount.mockResolvedValue(err(dbError("account down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it("does not call ensureAlias when the alias already exists", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.accountDb.ensureAlias).not.toHaveBeenCalled();
  });

  it.each([
    { label: "no account filtering → system default", filtering: undefined, expected: "quarantine_visible" as UnknownSenderPolicy },
    { label: "account default policy", filtering: { defaultUnknownSenderPolicy: "block_hidden" as UnknownSenderPolicy }, expected: "block_hidden" as UnknownSenderPolicy },
  ])("auto-creates the missing alias with $label", async ({ filtering, expected }) => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount(filtering ? { filtering } : {})));
    await run(h);
    expect(h.accountDb.ensureAlias).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, expected, null);
  });

  it("counts totalAliases with the '.alias' idempotency suffix when the alias is newly created", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    await run(h);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "totalAliases", 1, `${IDEMPOTENCY_KEY}.alias`);
  });

  it("does not count totalAliases when ensureAlias found an existing alias", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.ensureAlias.mockResolvedValue(ok({ alias: makeAlias(), created: false }));
    await run(h);
    expect(h.accountDb.incrementStatMetric).not.toHaveBeenCalledWith(ACCOUNT_ID, "totalAliases", 1, expect.anything());
  });

  it("returns the ensureAlias error before invoking the sanitizer", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.ensureAlias.mockResolvedValue(err(dbError("alias write down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
  });

  it("warns and continues when the totalAliases stat fails", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.incrementStatMetric.mockImplementation(async (_a, metric) => metric === "totalAliases" ? err(dbError("stats down")) : ok(undefined));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.stats_alias_increment_failed");
  });

  it("proceeds with defaults when the account record is missing", async () => {
    const h = makeHarness();
    h.accountDb.getAccount.mockResolvedValue(ok(null));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.classifier.classify).toHaveBeenCalledWith(expect.objectContaining({ accountTimezone: "UTC", ambiguousDateFormat: "skip" }));
  });

  it("presigns the raw email read and the extracted-content upload under the account and message prefix", async () => {
    const h = makeHarness();
    await run(h);
    const keyPrefix = `content/accounts/${ACCOUNT_ID}/extracted/${COMPOSITE_ID}/`;
    expect(h.emailContentStore.createReadUrl).toHaveBeenCalledWith(S3_KEY);
    expect(h.contentStore.createContentUploadTicket).toHaveBeenCalledWith(keyPrefix, expect.anything());
    expect(h.contentSanitizer.invoke).toHaveBeenCalledWith(expect.objectContaining({
      presignedGetUrl: "https://presigned-get",
      presignedPost: { url: "https://presigned-post", fields: {} },
      accountId: ACCOUNT_ID,
      senderEtld1: "",
      keyPrefix,
    }));
  });

  it("returns the sanitizer error before classification", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(err(dbError("sanitizer down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.classifier.classify).not.toHaveBeenCalled();
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("warns with a reason summary when the sanitizer dropped attachments", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ droppedAttachments: [
      { filename: "huge.zip", mimeType: "application/zip", sizeBytes: 50_000_000, reason: "too_large" },
      { filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 10, reason: "upload_failed", detail: "HTTP 403" },
    ] }) }));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const warn = h.logger.calls.find(c => c.context?.["code"] === "processor.attachments_dropped");
    expect(warn?.message).toContain("upload_failed: HTTP 403");
    expect(warn?.message).toContain("1 too_large");
  });
});

// ===========================================================================
// 2a. Inbound DSN (bounce) handling
// ===========================================================================

describe("processInbound — inbound DSN", () => {
  const BOUNCE = { action: "failed", status: "5.1.1", finalRecipient: "dead@remote.org" };

  function withBounce(h: Harness, mail: { headers?: Record<string, string[]>; headerFields?: Partial<EmailHeaderFields> }, bounce: Record<string, string> = BOUNCE): void {
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: mail.headers ?? {}, headerFields: { ...NO_HEADER_FIELDS, ...mail.headerFields }, bounce }) }));
  }

  it("resolving to our calendar RSVP: suppresses the address and drops without saving any signal", async () => {
    const h = makeHarness();
    withBounce(h, { headers: { "in-reply-to": ["<out-001@eu-central-1.amazonses.com>"] }, headerFields: { inReplyTo: "<out-001@eu-central-1.amazonses.com>" } });
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-cal", signalLookupId: "cal-1", threadId: "thr-1", accountId: ACCOUNT_ID, status: "active", source: "signal", type: "calendar_event" }));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.findSignalByEmailMessageId).toHaveBeenCalledWith(`ACCT#${ACCOUNT_ID}#MSGID#out-001@eu-central-1.amazonses.com`);
    expect(h.processingDb.suppressAddress).toHaveBeenCalledWith(expect.objectContaining({ address: "dead@remote.org" }));
    expect(logCodes(h, "info")).toContain("processor.dsn_bounce_report_from_recipient_inbox_provider.calendar_rsvp_dropped");
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
    expect(h.classifier.classify).not.toHaveBeenCalled();
  });

  it("resolving to a user-composed send: suppresses and saves a deliverability signal", async () => {
    const h = makeHarness();
    withBounce(h, { headers: { "in-reply-to": ["<out-002@eu-central-1.amazonses.com>"] }, headerFields: { inReplyTo: "<out-002@eu-central-1.amazonses.com>" } });
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-sent", signalLookupId: "sgn-sent", threadId: "thr-2", accountId: ACCOUNT_ID, status: "sent", source: "user", type: "email" }));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "info")).toContain("processor.dsn_bounce_report_from_recipient_inbox_provider.user_send");
    const saved = h.threadDb.saveSignal.mock.calls.map(c => c[0]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ type: "deliverability", threadId: "thr-2", data: { linkedSignalId: "sgn-sent" } });
    expect(h.classifier.classify).not.toHaveBeenCalled();
  });

  it("resolving to nothing: suppresses, tracks unmatched, and drops", async () => {
    const h = makeHarness();
    withBounce(h, { headers: { references: ["<a@x> <out-003@eu-central-1.amazonses.com>"] }, headerFields: { references: ["<a@x>", "<out-003@eu-central-1.amazonses.com>"] } });
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.findSignalByEmailMessageId).toHaveBeenCalledWith(`ACCT#${ACCOUNT_ID}#MSGID#out-003@eu-central-1.amazonses.com`);
    expect(logCodes(h, "track")).toContain("processor.dsn_bounce_report_from_recipient_inbox_provider.unmatched");
    expect(h.processingDb.suppressAddress).toHaveBeenCalledTimes(1);
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("with no In-Reply-To or References, skips the GSI3 lookup and drops as unmatched", async () => {
    const h = makeHarness();
    withBounce(h, {});
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.findSignalByEmailMessageId).not.toHaveBeenCalled();
    expect(logCodes(h, "track")).toContain("processor.dsn_bounce_report_from_recipient_inbox_provider.unmatched");
  });

  it("with no failed recipient in the DSN, suppresses nothing", async () => {
    const h = makeHarness();
    withBounce(h, {}, { action: "failed", status: "5.0.0" });
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.processingDb.suppressAddress).not.toHaveBeenCalled();
  });

  it("prefers originalRecipient over finalRecipient as the suppressed address", async () => {
    const h = makeHarness();
    withBounce(h, {}, { action: "failed", status: "5.1.1", originalRecipient: "orig@remote.org", finalRecipient: "final@remote.org" });
    await run(h);
    expect(h.processingDb.suppressAddress).toHaveBeenCalledWith(expect.objectContaining({ address: "orig@remote.org" }));
  });

  it("returns the GSI3 lookup error", async () => {
    const h = makeHarness();
    withBounce(h, { headers: { "in-reply-to": ["<out-004@eu-central-1.amazonses.com>"] }, headerFields: { inReplyTo: "<out-004@eu-central-1.amazonses.com>" } });
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(err(dbError("gsi3 down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.processingDb.suppressAddress).not.toHaveBeenCalled();
  });

  it("returns the suppression error", async () => {
    const h = makeHarness();
    withBounce(h, {});
    h.processingDb.suppressAddress.mockResolvedValue(err(dbError("suppress down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
  });
});

// ===========================================================================
// 2b. Explicit per-sender policy — pre-classify fast path
// ===========================================================================

describe("processInbound — explicit sender policy (pre-classify)", () => {
  it("looks up the sender by the alias and the From address's eTLD+1", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.accountDb.getSender).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1);
  });

  it("returns the sender lookup error before classification", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(err(dbError("sender down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.classifier.classify).not.toHaveBeenCalled();
  });

  it.each([
    { policy: "block_hidden" as const, metric: "blocked" },
    { policy: "block_reject" as const, metric: "blocked" },
    { policy: "report_violation" as const, metric: "reported" },
  ])("a $policy sender is saved as $policy, counted as $metric, and never classified", async ({ policy, metric }) => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender(policy)));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal).toMatchObject({
      signalLookupId: COMPOSITE_ID,
      status: policy,
      retentionDuration: "P3M",
      gsi3pk: `ACCT#${ACCOUNT_ID}#MSGID#origin-001@sender.org`,
      data: { from: { address: SENDER, name: "Sender" }, subject: "Characterization subject", s3Key: S3_KEY, recipientAddress: RECIPIENT },
    });
    expect(signal.threadId).toBeNull();
    expect(logCodes(h, "warn")).toContain("processor.sender_block_early");
    expect(h.processingDb.updateGlobalReputation).toHaveBeenCalledWith(SENDER_ETLD1, policy);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, metric, 1, STATS_KEY);
    expect(h.classifier.classify).not.toHaveBeenCalled();
    expect(h.embeddingGenerator.generateForModel).not.toHaveBeenCalled();
    expectNoIngestBeyondSave(h);
  });

  it("a blocked sender's signal keeps the body, Reply-To, send time and unsubscribe link, with the placeholder classification", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({
      htmlBody: '<p>Hi</p><a href="https://sender.org/unsubscribe">unsubscribe</a>',
      replyTo: { address: "replies@sender.org" },
      sentAt: "2026-01-01T09:00:00.000Z",
      headers: { "message-id": ["<origin-001@sender.org>"], "list-unsubscribe": ["<https://sender.org/unsubscribe>"] },
      headerFields: { ...NO_HEADER_FIELDS, messageId: "<origin-001@sender.org>", listUnsubscribe: "<https://sender.org/unsubscribe>" },
    }) }));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_hidden")));

    await run(h);

    expect(onlySavedEmailSignal(h).data).toMatchObject({
      htmlBody: '<p>Hi</p><a href="https://sender.org/unsubscribe">unsubscribe</a>',
      replyTo: { address: "replies@sender.org" },
      sentAt: "2026-01-01T09:00:00.000Z",
      unsubscribe: expect.objectContaining({ url: "https://sender.org/unsubscribe" }),
      workflow: "notice",
      workflowData: { workflow: "notice", noticeType: "other", provider: "", requiresAction: false },
      actions: [], tags: [], summary: "",
    });
  });

  it("omits gsi3pk on the blocked signal when the message has no Message-ID header", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: {}, headerFields: NO_HEADER_FIELDS }) }));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject")));
    await run(h);
    expect(onlySavedEmailSignal(h).gsi3pk).toBeUndefined();
  });

  it("an 'allow' sender is not blocked and proceeds to classification", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.classifier.classify).toHaveBeenCalledTimes(1);
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("ignores a sender record when the recipient had no alias (record is inert)", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount({ filtering: { defaultUnknownSenderPolicy: "allow_all" } })));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("returns the save error without updating reputation", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject")));
    h.threadDb.saveSignal.mockResolvedValue(err(dbError("save down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.processingDb.updateGlobalReputation).not.toHaveBeenCalled();
    expect(h.accountDb.incrementStatMetric).not.toHaveBeenCalledWith(ACCOUNT_ID, "blocked", 1, STATS_KEY);
  });

  it("warns and still succeeds when the reputation update fails", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject")));
    h.processingDb.updateGlobalReputation.mockResolvedValue(err(dbError("reputation down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.reputation_update_failed");
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "blocked", 1, STATS_KEY);
  });

  it("warns and still succeeds when the stats increment fails", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject")));
    h.accountDb.incrementStatMetric.mockResolvedValue(err(dbError("stats down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.stats_increment_failed");
  });
});

// A blocked or quarantined email has nothing after its signal save that asks for a redelivery:
// reputation, stats and the quarantine notification all warn and continue. So a redelivery that
// finds such a signal saved can only follow a crash or timeout after the save.
describe("processInbound — nothing after a blocked or quarantined signal's save fails the message", () => {
  it.each([
    { policy: "block_hidden" as const },
    { policy: "quarantine_visible" as const },
  ])("an email the alias policy sends to $policy is acknowledged even when reputation, stats and notify all fail after its save", async ({ policy }) => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: policy })));
    h.processingDb.updateGlobalReputation.mockResolvedValue(err(dbError("reputation down")));
    h.accountDb.incrementStatMetric.mockResolvedValue(err(dbError("stats down")));
    h.notifier.notifySignal.mockResolvedValue(err(dbError("notify down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(onlySavedEmailSignal(h).status).toBe(policy);
    expect(onlySavedEmailSignal(h).threadId).toBeNull();
  });
});

// A bounce is requested from the saved signal, possibly on a redelivery long after the inbound
// message is gone, so every inbound email signal keeps the provider's message id and the envelope
// sender it was delivered with.
describe("processInbound — every inbound email signal stores providerMessageId and envelopeSender", () => {
  const stored = (h: Harness) => onlySavedEmailSignal(h).data;

  it("an active email stores both", async () => {
    const h = makeHarness();
    await run(h);
    expect(stored(h)).toMatchObject({ providerMessageId: PROVIDER_MESSAGE_ID, envelopeSender: ENVELOPE_SENDER });
  });

  it.each([
    { label: "quarantined by the alias policy", setup: (h: Harness) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" }))) },
    { label: "blocked by a rule", setup: (h: Harness) => useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]) },
    { label: "blocked by the sender's own policy", setup: (h: Harness) => h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject"))) },
  ])("an email $label stores both", async ({ setup }) => {
    const h = makeHarness();
    setup(h);
    await run(h);
    expect(stored(h)).toMatchObject({ providerMessageId: PROVIDER_MESSAGE_ID, envelopeSender: ENVELOPE_SENDER });
  });

  it("a DKIM/DMARC spoof block stores both", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(stored(h)).toMatchObject({ providerMessageId: PROVIDER_MESSAGE_ID, envelopeSender: ENVELOPE_SENDER });
  });

  // The bounce decision may run on a redelivery that never re-runs the sanitizer, so the domains
  // the sanitizer verified on the original email are stored with the signal.
  it.each([
    { label: "an active email", setup: (_h: Harness) => undefined },
    { label: "an email quarantined by the alias policy", setup: (h: Harness) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" }))) },
    { label: "an email blocked by a rule", setup: (h: Harness) => useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]) },
    { label: "an email blocked by the sender's own policy", setup: (h: Harness) => h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject"))) },
  ])("$label stores the sanitizer's verifiedDkimDomains", async ({ setup }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ verifiedDkimDomains: ["sender.org"] }) }));
    setup(h);
    await run(h);
    expect(stored(h).verifiedDkimDomains).toEqual(["sender.org"]);
  });

  it.each([
    { label: "an active email", setup: (_h: Harness) => undefined },
    { label: "an email quarantined by the alias policy", setup: (h: Harness) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" }))) },
    { label: "an email blocked by the sender's own policy", setup: (h: Harness) => h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject"))) },
  ])("$label stores every header line and the sanitizer's header fields", async ({ setup }) => {
    const h = makeHarness();
    const headers = { received: ["from a.example", "from b.example"], "return-path": ["<bounces@em.sender.org>"] };
    const headerFields = { ...NO_HEADER_FIELDS, returnPath: "<bounces@em.sender.org>", contentLanguage: "de" };
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers, headerFields }) }));
    setup(h);
    await run(h);
    expect(stored(h)).toMatchObject({ headers, ...headerFields });
  });

  it("a DKIM/DMARC spoof block stores no headers and every header field as null", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(stored(h)).toMatchObject({ headers: {}, ...NO_HEADER_FIELDS });
  });

  it("a DKIM/DMARC spoof block, which never reaches the sanitizer, stores no verified domains", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(stored(h).verifiedDkimDomains).toEqual([]);
  });

  it("a reprocess passes the stored values through unchanged", async () => {
    const h = makeHarness();
    const saved = makeSavedSignal({ status: "quarantine_visible", threadId: null, data: { ...makeSavedSignal().data, providerMessageId: "orig-id", envelopeSender: "orig@em.sender.org" } });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok({ ...saved, status: "active", threadId: "thr-landed" }));
    await h.processor.reprocessSignal(saved, { skipNotify: true, skipAllMatchedRuleStatusActions: true });
    expect(stored(h)).toMatchObject({ providerMessageId: "orig-id", envelopeSender: "orig@em.sender.org" });
  });
});

describe("processInbound — reports the DSN failure to an authenticated envelope sender", () => {
  const ALIGNED_DKIM_DOMAINS = ["sender.org"];

  function expectedPayload(status: "block_reject" | "report_violation") {
    return { accountId: ACCOUNT_ID, providerMessageId: PROVIDER_MESSAGE_ID, recipient: RECIPIENT, status, receivedAt: TIMESTAMP };
  }

  function withAlignedDkim(h: Harness): void {
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ verifiedDkimDomains: ALIGNED_DKIM_DOMAINS }) }));
  }

  it.each([
    { label: "a block_reject rule", status: "block_reject" as const, setup: (h: Harness) => useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]) },
    { label: "the sender's block_reject policy", status: "block_reject" as const, setup: (h: Harness) => h.accountDb.getSender.mockResolvedValue(ok(makeSender("block_reject"))) },
    { label: "the sender's report_violation policy", status: "report_violation" as const, setup: (h: Harness) => h.accountDb.getSender.mockResolvedValue(ok(makeSender("report_violation"))) },
    { label: "the alias's block_reject unknown-sender policy", status: "block_reject" as const, setup: (h: Harness) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "block_reject" }))) },
    { label: "the alias's report_violation unknown-sender policy", status: "report_violation" as const, setup: (h: Harness) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "report_violation" }))) },
  ])("an email refused by $label enqueues one report", async ({ status, setup }) => {
    const h = makeHarness();
    withAlignedDkim(h);
    setup(h);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(onlySavedEmailSignal(h).status).toBe(status);
    expect(h.signalQueue.sendToReportDSNFailureQueue).toHaveBeenCalledTimes(1);
    expect(h.signalQueue.sendToReportDSNFailureQueue).toHaveBeenCalledWith(expectedPayload(status));
  });

  it("a redelivery of a refused email found already saved enqueues the report from the stored signal", async () => {
    const h = makeHarness();
    const saved = makeSavedSignal({ status: "block_reject", threadId: null, data: { ...makeSavedSignal().data, verifiedDkimDomains: ALIGNED_DKIM_DOMAINS } });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    const result = await run(h, makeMessage(), 2);
    expect(result.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(h.signalQueue.sendToReportDSNFailureQueue).toHaveBeenCalledWith(expectedPayload("block_reject"));
  });

  it("an email hidden by a block_hidden rule enqueues nothing", async () => {
    const h = makeHarness();
    withAlignedDkim(h);
    useRules(h, [{ rule: makeRule("r-hide", [{ type: "block_hidden" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("block_hidden");
    expect(h.signalQueue.sendToReportDSNFailureQueue).not.toHaveBeenCalled();
  });

  it("a DKIM/DMARC spoof block enqueues nothing", async () => {
    const h = makeHarness();
    await run(h, makeMessage({ dkimVerdict: "FAIL" }));
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
    expect(h.signalQueue.sendToReportDSNFailureQueue).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a null Return-Path", headerFields: { ...NO_HEADER_FIELDS, returnPath: "<>" } },
    { label: "an Auto-Submitted header", headerFields: { ...NO_HEADER_FIELDS, autoSubmitted: "auto-replied" } },
  ])("a refused email with $label is automated mail and enqueues nothing", async ({ headerFields }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ verifiedDkimDomains: ALIGNED_DKIM_DOMAINS, headerFields }) }));
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
    expect(h.signalQueue.sendToReportDSNFailureQueue).not.toHaveBeenCalled();
  });

  it("a refused email whose envelope sender no verified DKIM signature covers enqueues nothing", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
    expect(h.signalQueue.sendToReportDSNFailureQueue).not.toHaveBeenCalled();
  });

  it("returns the enqueue failure so SQS redelivers the inbound email", async () => {
    const h = makeHarness();
    withAlignedDkim(h);
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    vi.mocked(h.signalQueue.sendToReportDSNFailureQueue).mockResolvedValue(err(dbError("sqs down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
  });
});

// ===========================================================================
// 2c. Auto-unsubscribe from user-blocked senders (sender fast path only)
// ===========================================================================

describe("processInbound — blocked-sender auto-unsubscribe", () => {
  const UNSUB_URL = "https://list.sender.org/unsub?u=1";
  const ONE_CLICK_HEADERS = { "message-id": ["<origin-001@sender.org>"], "list-unsubscribe": [`<${UNSUB_URL}>`], "list-unsubscribe-post": ["List-Unsubscribe=One-Click"] };
  const ONE_CLICK_HEADER_FIELDS: EmailHeaderFields = { ...NO_HEADER_FIELDS, messageId: "<origin-001@sender.org>", listUnsubscribe: `<${UNSUB_URL}>`, listUnsubscribePost: "List-Unsubscribe=One-Click" };
  const ONE_CLICK = { headers: ONE_CLICK_HEADERS, headerFields: ONE_CLICK_HEADER_FIELDS };

  function setup(sender: Partial<AliasSender> & { policy: SenderPolicy }, mail: { headers: Record<string, string[]>; headerFields: EmailHeaderFields } = ONE_CLICK): Harness {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed(mail) }));
    h.accountDb.getSender.mockResolvedValue(ok({ ...makeSender(sender.policy), ...sender }));
    h.accountDb.markSenderUnsubscribe.mockResolvedValue(ok(undefined));
    vi.mocked(sendOneClickUnsubscribe).mockReset().mockResolvedValue(ok(undefined));
    return h;
  }

  it.each(["block_hidden", "block_reject", "report_violation"] as const)("first qualifying %s email only records unsubscribeSeenAt", async (policy) => {
    const h = setup({ policy });
    expect((await run(h)).isOk()).toBe(true);
    expect(h.accountDb.markSenderUnsubscribe).toHaveBeenCalledOnce();
    expect(h.accountDb.markSenderUnsubscribe).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "unsubscribeSeenAt");
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
  });

  it("a later qualifying email unsubscribes and records unsubscribedAt", async () => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP });
    expect((await run(h)).isOk()).toBe(true);
    expect(sendOneClickUnsubscribe).toHaveBeenCalledOnce();
    expect(sendOneClickUnsubscribe).toHaveBeenCalledWith(UNSUB_URL);
    expect(h.accountDb.markSenderUnsubscribe).toHaveBeenCalledOnce();
    expect(h.accountDb.markSenderUnsubscribe).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "unsubscribedAt");
    expect(logCodes(h, "track")).toContain("processor.sender_unsubscribed");
  });

  it("a failed unsubscribe writes nothing, warns, and still blocks the email", async () => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP });
    vi.mocked(sendOneClickUnsubscribe).mockResolvedValue(err({ kind: "http_error", statusCode: 500 }));
    expect((await run(h)).isOk()).toBe(true);
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
    expect(logCodes(h, "warn")).toContain("processor.sender_unsubscribe_failed");
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
  });

  it("does nothing once the sender is already unsubscribed", async () => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP, unsubscribedAt: TIMESTAMP });
    await run(h);
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
  });

  it.each([
    { label: "website List-Unsubscribe (no List-Unsubscribe-Post)", headers: { "list-unsubscribe": [`<${UNSUB_URL}>`] }, headerFields: { ...NO_HEADER_FIELDS, listUnsubscribe: `<${UNSUB_URL}>` } },
    { label: "mailto List-Unsubscribe", headers: { "list-unsubscribe": ["<mailto:unsub@sender.org>"], "list-unsubscribe-post": ["List-Unsubscribe=One-Click"] }, headerFields: { ...NO_HEADER_FIELDS, listUnsubscribe: "<mailto:unsub@sender.org>", listUnsubscribePost: "List-Unsubscribe=One-Click" } },
    { label: "no List-Unsubscribe header", headers: {}, headerFields: NO_HEADER_FIELDS },
  ])("ignores $label", async ({ headers, headerFields }) => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP }, { headers, headerFields });
    await run(h);
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
  });

  it.each(["GRAY", "PROCESSING_FAILED", "DISABLED"] as const)("ignores emails whose DMARC verdict is %s", async (dmarcVerdict) => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP });
    await run(h, makeMessage({ dmarcVerdict }));
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
  });

  it.each([
    { label: "force", opts: { force: true } },
    { label: "forceSignalId", opts: { forceSignalId: "sgn-existing" } },
  ])("never counts or unsubscribes on a reprocess ($label)", async ({ opts }) => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP });
    await run(h, makeMessage(), 1, opts);
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
  });

  it("never fires for a rule block (no sender record)", async () => {
    const h = setup({ policy: "block_reject" });
    h.accountDb.getSender.mockResolvedValue(ok(null));
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("block_reject");
    expect(sendOneClickUnsubscribe).not.toHaveBeenCalled();
    expect(h.accountDb.markSenderUnsubscribe).not.toHaveBeenCalled();
  });

  // Auto-unsubscribe reruns with every other post-save step. A redelivery of the email that first
  // recorded unsubscribeSeenAt may then unsubscribe after one email instead of two; that only sends a
  // one-click unsubscribe to a sender the user already blocked, so simplicity wins over guarding it.
  it("re-runs on a redelivery of a saved blocked signal, reading the sender record and the stored headers", async () => {
    const h = setup({ policy: "block_reject", unsubscribeSeenAt: TIMESTAMP });
    const saved: Signal<InboundEmailSignalData> = { ...makeSavedSignal({ status: "block_reject" }), threadId: null, data: { ...makeSavedSignal().data, ...ONE_CLICK_HEADER_FIELDS, headers: ONE_CLICK_HEADERS } };
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(saved));
    expect((await run(h, makeMessage(), 2)).isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(sendOneClickUnsubscribe).toHaveBeenCalledWith(UNSUB_URL);
    expect(h.accountDb.markSenderUnsubscribe).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "unsubscribedAt");
  });
});

// ===========================================================================
// 3–4. Classification inputs and fallbacks
// ===========================================================================

describe("processInbound — classification", () => {
  it("passes account labels and their apply instructions to the classifier", async () => {
    const h = makeHarness();
    const labels: Label[] = [
      { id: "l1", accountId: ACCOUNT_ID, name: "billing", applyInstruction: "invoices", createdAt: TIMESTAMP },
      { id: "l2", accountId: ACCOUNT_ID, name: "travel", applyInstruction: "flights", createdAt: TIMESTAMP },
    ];
    h.accountDb.listLabels.mockResolvedValue(ok(labels));
    await run(h);
    expect(h.classifier.classify).toHaveBeenCalledWith(expect.objectContaining({
      allowedLabels: ["billing", "travel"],
      labelInstructions: { billing: "invoices", travel: "flights" },
    }));
  });

  it("classifies with no labels when the label lookup fails", async () => {
    const h = makeHarness();
    h.accountDb.listLabels.mockResolvedValue(err(dbError("labels down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.classifier.classify).toHaveBeenCalledWith(expect.objectContaining({ allowedLabels: [], labelInstructions: {} }));
  });

  it("passes only relevant headers plus the <html lang> as x-html-lang", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({
      headers: { "content-language": ["de"], "x-mailer": ["spam-cannon"], "message-id": ["<m@x>"] },
      headerFields: { ...NO_HEADER_FIELDS, contentLanguage: "de", messageId: "<m@x>" },
      htmlBody: `<html lang="de-CH"><body><p>Hallo</p></body></html>`,
    }) }));
    await run(h);
    const input = h.classifier.classify.mock.calls[0]![0];
    expect(input.headers).toEqual({ "content-language": "de", "x-html-lang": "de-CH" });
  });

  it("passes the message identity, sender, recipients, timestamp and account settings", async () => {
    const h = makeHarness();
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount({ ambiguousDateFormat: "day_then_month" })));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ links: [{ url: "https://x.example/a", text: "a" }] }) }));
    await run(h);
    expect(h.classifier.classify).toHaveBeenCalledWith(expect.objectContaining({
      from: SENDER,
      to: [RECIPIENT],
      subject: "Characterization subject",
      receivedAt: TIMESTAMP,
      signalId: COMPOSITE_ID,
      accountId: ACCOUNT_ID,
      accountTimezone: "Europe/Zurich",
      ambiguousDateFormat: "day_then_month",
      extractedLinks: [{ url: "https://x.example/a", text: "a" }],
    }));
  });

  it("classifies the HTML-stripped body when an HTML body exists", async () => {
    const h = makeHarness();
    await run(h);
    const input = h.classifier.classify.mock.calls[0]![0];
    expect(input.body).not.toContain("<p>");
    expect(input.body).toContain("Hello world");
  });

  it("classifies the text body when there is no HTML body", async () => {
    const h = makeHarness();
    const { htmlBody: _omitted, ...textOnly } = makeParsed({ textBody: "Plain only" });
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: textOnly }));
    await run(h);
    expect(h.classifier.classify.mock.calls[0]![0].body).toBe("Plain only");
  });

  it("falls back to the 'unspecified' workflow when classification fails", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(err(classificationError(new Error("bedrock throttled"))));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const warn = h.logger.calls.find(c => c.context?.["code"] === "processor.classification_fallback");
    expect(warn?.message).toContain("bedrock throttled");
    expect(onlySavedEmailSignal(h).data.workflow).toBe("unspecified");
  });

  it.each([
    { label: "alias only in CC", to: [{ address: "other@remote.org" }], cc: [{ address: RECIPIENT }], expected: false },
    { label: "alias in To", to: [{ address: RECIPIENT }], cc: [], expected: true },
    { label: "alias in To with different case", to: [{ address: "USER@Example.com" }], cc: [], expected: true },
  ])("requiresReply on a conversation is $expected when $label", async ({ to, cc, expected }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ to, cc }) }));
    h.classifier.classify.mockResolvedValue(ok(conversation({ workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: true } })));
    await run(h);
    expect(onlySavedEmailSignal(h).data.workflowData).toMatchObject({ requiresReply: expected });
  });
});

// ===========================================================================
// 5. Embeddings and the SYSTEM override
// ===========================================================================

describe("processInbound — embeddings", () => {
  it("generates the primary embedding with the primary cluster's model", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.embeddingGenerator.generateForModel).toHaveBeenCalledWith(expect.any(String), PRIMARY_MODEL);
  });

  it("fails hard with an ERROR when the primary embedding fails, before thread matching", async () => {
    const h = makeHarness();
    h.embeddingGenerator.generateForModel.mockResolvedValue(err(bedrockError(PRIMARY_MODEL, new Error("bedrock down"))));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(logCodes(h, "error")).toContain("embedding.primary_failed");
    expect(h.threadMatcher.findMatch).not.toHaveBeenCalled();
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("stores only the primary vector when there are no secondary clusters", async () => {
    const h = makeHarness();
    await run(h);
    expect(onlySavedEmailSignal(h).data.embeddings).toEqual({ [PRIMARY_MODEL]: [0.1, 0.2] });
  });

  it("stores successful secondary vectors and warns for failed ones", async () => {
    const h = makeHarness();
    h.embeddingGenerator.generateForSecondaryClusters.mockResolvedValue([
      ok({ modelId: "secondary-ok", vector: [0.9], dimensions: 1 }),
      err(bedrockError("secondary-bad", new Error("throttled"))),
    ]);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(onlySavedEmailSignal(h).data.embeddings).toEqual({ [PRIMARY_MODEL]: [0.1, 0.2], "secondary-ok": [0.9] });
    expect(logCodes(h, "warn")).toContain("embedding.secondary_failed");
  });

  it("forces the healthcheck workflow for the SYSTEM account and skips S3 retention", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ accountId: "SYSTEM" })));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal.data.workflow).toBe("healthcheck");
    expect(signal.data.workflowData).toEqual({ workflow: "healthcheck" });
  });
});

// ===========================================================================
// 6. Thread matching tiers
// ===========================================================================

describe("processInbound — thread matching", () => {
  it("creates a new thread whose id is derived from the signal id when no tier matches", async () => {
    const h = makeHarness();
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    const created = h.threadDb.createThread.mock.calls[0]![0];
    expect(created.id).toBe(deriveThreadIdFromSignalId(signal.id));
    expect(signal.threadId).toBe(created.id);
    expect(created).toMatchObject({ accountId: ACCOUNT_ID, status: "active", lastSignalAt: TIMESTAMP, recipientAddress: RECIPIENT, sender: { address: SENDER, name: "Sender" }, subject: "Characterization subject", urgency: "normal", retentionDuration: "P1Y" });
    expect(h.threadDb.updateThread).not.toHaveBeenCalled();
    expect(logCodes(h, "info")).toContain("processor.thread_created");
  });

  it("uses forceSignalId as the signal id and derives the thread id from it", async () => {
    const h = makeHarness();
    const forced = "sgn-0000000000000000000000abc";
    await run(h, makeMessage(), 1, { force: true, forceSignalId: forced });
    const signal = onlySavedEmailSignal(h);
    expect(signal.id).toBe(forced);
    expect(h.threadDb.createThread.mock.calls[0]![0].id).toBe(deriveThreadIdFromSignalId(forced));
  });

  it("does not look up a grouping key for a workflow without one (conversation)", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.threadDb.findThreadByGroupingKey).not.toHaveBeenCalled();
  });

  it("matches by grouping key for a keyed workflow and updates that thread", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    const matched = makeThread({ id: "thr-gk", workflow: "notice" });
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(ok(matched));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.findThreadByGroupingKey).toHaveBeenCalledWith(ACCOUNT_ID, `${RECIPIENT}:notice:${SENDER_ETLD1}`);
    expect(h.threadDb.createThread).not.toHaveBeenCalled();
    expect(h.threadDb.updateThread).toHaveBeenCalledWith(ACCOUNT_ID, "thr-gk", "active", TIMESTAMP, expect.anything());
    expect(onlySavedEmailSignal(h).threadId).toBe("thr-gk");
  });

  it("stores the grouping key on a newly created keyed thread", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].groupingKey).toBe(`${RECIPIENT}:notice:${SENDER_ETLD1}`);
  });

  it("treats a grouping key lookup error as a miss", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(err(dbError("gk down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.createThread).toHaveBeenCalledTimes(1);
  });

  it("matches by In-Reply-To through GSI3 and the referenced signal's thread", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["<parent-1@remote.org> <other@remote.org>"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "<parent-1@remote.org> <other@remote.org>" } }) }));
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-parent", signalLookupId: "ses-parent", threadId: "thr-irt", accountId: ACCOUNT_ID, status: "active", source: "email", type: "email" }));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-irt" })));
    await run(h);
    expect(h.threadDb.findSignalByEmailMessageId).toHaveBeenCalledWith(`ACCT#${ACCOUNT_ID}#MSGID#parent-1@remote.org`);
    expect(h.threadDb.getThread).toHaveBeenCalledWith(ACCOUNT_ID, "thr-irt");
    expect(onlySavedEmailSignal(h).threadId).toBe("thr-irt");
  });

  it("skips the In-Reply-To lookup when the header has no <msg-id>", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["garbage"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "garbage" } }) }));
    await run(h);
    expect(h.threadDb.findSignalByEmailMessageId).not.toHaveBeenCalled();
  });

  it("treats a referenced signal with no thread as an In-Reply-To miss", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["<parent-2@remote.org>"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "<parent-2@remote.org>" } }) }));
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-q", signalLookupId: "ses-q", threadId: null, accountId: ACCOUNT_ID, status: "quarantine_visible", source: "email", type: "email" }));
    await run(h);
    expect(h.threadDb.getThread).not.toHaveBeenCalled();
    expect(h.threadDb.createThread).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "GSI3 lookup error", code: "processor.in_reply_to.gsi3_error", gsi3Fails: true },
    { label: "thread fetch error", code: "processor.in_reply_to.thread_fetch_error", gsi3Fails: false },
  ])("warns and treats an In-Reply-To $label as a miss", async ({ code, gsi3Fails }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["<parent-3@remote.org>"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "<parent-3@remote.org>" } }) }));
    if (gsi3Fails) {
      h.threadDb.findSignalByEmailMessageId.mockResolvedValue(err(dbError("gsi3 down")));
    } else {
      h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-p", signalLookupId: "ses-p", threadId: "thr-p", accountId: ACCOUNT_ID, status: "active", source: "email", type: "email" }));
      h.threadDb.getThread.mockResolvedValue(err(dbError("thread down")));
    }
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain(code);
    expect(h.threadDb.createThread).toHaveBeenCalledTimes(1);
  });

  it("searches similarity with the account, recipient, and primary vector, and updates the matched thread", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-sim" })));
    await run(h);
    expect(h.threadMatcher.findMatch).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, [0.1, 0.2], undefined);
    expect(h.threadDb.updateThread).toHaveBeenCalledWith(ACCOUNT_ID, "thr-sim", "active", TIMESTAMP, expect.anything());
  });

  it("warns and treats a similarity search error as a miss", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(err(auroraError("service_unavailable", new Error("aurora down"), "findMatch")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.thread_matcher.similarity_search_failed");
    expect(h.threadDb.createThread).toHaveBeenCalledTimes(1);
  });

  // Product decision: an In-Reply-To match names the exact message being answered, so it is
  // authoritative and beats the derived grouping key and the similarity guess. The grouping key in
  // turn beats similarity. The lowest-numbered tier that matched wins.
  it.each([
    { label: "In-Reply-To beats grouping key and similarity", gk: "thr-a", irt: "thr-b", sim: "thr-c", expected: "thr-b" },
    { label: "In-Reply-To beats grouping key", gk: "thr-a", irt: "thr-b", sim: null, expected: "thr-b" },
    { label: "In-Reply-To beats similarity", gk: null, irt: "thr-b", sim: "thr-c", expected: "thr-b" },
    { label: "grouping key beats similarity", gk: "thr-a", irt: null, sim: "thr-c", expected: "thr-a" },
  ])("selects by tier priority: $label", async ({ gk, irt, sim, expected }) => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["<parent-4@remote.org>"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "<parent-4@remote.org>" } }) }));
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(ok(gk ? makeThread({ id: gk }) : null));
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok(irt ? { id: "sgn-p", signalLookupId: "ses-p", threadId: irt, accountId: ACCOUNT_ID, status: "active", source: "email", type: "email" } : null));
    if (irt) h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: irt })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(sim ? makeThread({ id: sim }) : null));
    await run(h);
    expect(onlySavedEmailSignal(h).threadId).toBe(expected);
  });

  it("does not track a discrepancy when In-Reply-To wins, even if the other tiers disagree with it", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { "in-reply-to": ["<parent-5@remote.org>"] }, headerFields: { ...NO_HEADER_FIELDS, inReplyTo: "<parent-5@remote.org>" } }) }));
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(ok(makeThread({ id: "thr-a" })));
    h.threadDb.findSignalByEmailMessageId.mockResolvedValue(ok({ id: "sgn-p", signalLookupId: "ses-p", threadId: "thr-b", accountId: ACCOUNT_ID, status: "active", source: "email", type: "email" }));
    h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-b" })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-c" })));
    await run(h);
    expect(onlySavedEmailSignal(h).threadId).toBe("thr-b");
    expect(logCodes(h)).not.toContain("processor.thread_match_discrepancy");
  });

  it("tracks a discrepancy when In-Reply-To misses and grouping key and similarity disagree", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(ok(makeThread({ id: "thr-a" })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-c" })));
    await run(h);
    expect(onlySavedEmailSignal(h).threadId).toBe("thr-a");
    expect(logCodes(h, "track")).toContain("processor.thread_match_discrepancy");
  });

  it("does not track a discrepancy when every matching tier agrees", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(notice()));
    h.threadDb.findThreadByGroupingKey.mockResolvedValue(ok(makeThread({ id: "thr-same" })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-same" })));
    await run(h);
    expect(logCodes(h)).not.toContain("processor.thread_match_discrepancy");
  });
});

// ===========================================================================
// 7–8. Thread shell labels
// ===========================================================================

describe("processInbound — thread labels", () => {
  it("adds system:sender:untrusted when the sender is neither allowed nor covered by allow_all", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [{ rule: makeRule("r-approve", [{ type: "approve_sender" }]), matched: true }]);
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("system:sender:untrusted");
  });

  it("does not add system:sender:untrusted for an explicitly allowed sender", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).not.toContain("system:sender:untrusted");
  });

  it("merges classifier labels into the thread", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(conversation({ labels: ["billing"] })));
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("billing");
  });

  it.each([
    { header: "x-forwarded-to", value: "Original <orig@forward.org>" },
    { header: "X-Original-To", value: "orig@forward.org" },
    { header: "resent-to", value: "orig@forward.org, other@x.org" },
  ])("labels a forwarded message original:<address> from $header", async ({ header, value }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ headers: { [header.toLowerCase()]: [value] }, headerFields: { ...NO_HEADER_FIELDS, forwardedTo: value } }) }));
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("original:orig@forward.org");
  });

  it("adds system:replied when the matched thread has sent messages", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-sent", sentMessageIds: ["<sent-1@x>"] })));
    await run(h);
    expect(h.threadDb.updateThread.mock.calls[0]![4].labels).toContain("system:replied");
  });

  it("keeps labels already on the matched thread without duplicating them", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(conversation({ labels: ["billing"] })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-l", labels: ["billing", "custom"] })));
    await run(h);
    const fields = h.threadDb.updateThread.mock.calls[0]![4];
    expect(fields.labels ?? ["billing", "custom"]).toEqual(["billing", "custom"]);
  });
});

// ===========================================================================
// 10. Rules → outcome
// ===========================================================================

describe("processInbound — rules and outcome", () => {
  it("returns the rule listing error", async () => {
    const h = makeHarness();
    h.accountDb.listEnabledRules.mockResolvedValue(err(dbError("rules down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("evaluates every enabled rule against the signal shell and thread", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r1", [{ type: "assign_label", value: "one" }]), matched: false },
      { rule: makeRule("r2", [{ type: "assign_label", value: "two" }]), matched: false },
    ]);
    await run(h);
    expect(h.ruleEvaluator.evaluate).toHaveBeenCalledTimes(2);
    expect(h.ruleEvaluator.evaluate.mock.calls[0]![1]).toMatchObject({ isMatchedThread: false, signal: { status: "active" } });
  });

  it.each([
    { action: "block_reject" as const, metric: "blocked" },
    { action: "block_hidden" as const, metric: "blocked" },
  ])("a matched $action rule saves a blocked signal with its matchedRules and creates no thread", async ({ action, metric }) => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-block", [{ type: action }]), matched: true }]);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal).toMatchObject({ status: action, retentionDuration: "P3M", data: { matchedRules: [{ ruleId: "r-block", statusChange: action }] } });
    expect(signal.threadId).toBeNull();
    expect(logCodes(h, "track")).toContain("processor.rule_block");
    expect(h.processingDb.updateGlobalReputation).toHaveBeenCalledWith(SENDER_ETLD1, action);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, metric, 1, STATS_KEY);
    expectNoIngestBeyondSave(h);
  });

  it("the first status-changing rule wins", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r-hide", [{ type: "block_hidden" }]), matched: true },
      { rule: makeRule("r-reject", [{ type: "block_reject" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("block_hidden");
  });

  it("drops a later rule whose only contribution is a redundant status change from matchedRules", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r-hide", [{ type: "block_hidden" }]), matched: true },
      { rule: makeRule("r-reject", [{ type: "block_reject" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).data.matchedRules?.map(r => r.ruleId)).toEqual(["r-hide"]);
  });

  it("returns the blocked-signal save error", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    h.threadDb.saveSignal.mockResolvedValue(err(dbError("save down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.processingDb.updateGlobalReputation).not.toHaveBeenCalled();
  });

  it("skipAllMatchedRuleStatusActions neutralizes a block rule and the signal goes active", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-block", [{ type: "block_reject" }]), matched: true }]);
    await run(h, makeMessage(), 1, { force: true, skipAllMatchedRuleStatusActions: true });
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe("active");
    expect(h.threadDb.createThread).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: "quarantine_visible" as const },
    { action: "quarantine_hidden" as const },
  ])("a matched $action rule saves a quarantined signal, notifies with a null thread, and creates no thread", async ({ action }) => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", [{ type: action }]), matched: true }]);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal).toMatchObject({ status: action, retentionDuration: "P3M", data: { matchedRules: [{ ruleId: "r-q" }] } });
    expect(signal.threadId).toBeNull();
    expect(h.notifier.notifySignal).toHaveBeenCalledWith(ACCOUNT_ID, null, signal, "normal", "new_signal");
    expect(logCodes(h, "info")).toContain("processor.quarantine");
    expect(h.processingDb.updateGlobalReputation).toHaveBeenCalledWith(SENDER_ETLD1, action);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "quarantined", 1, STATS_KEY);
    expectNoIngestBeyondSave(h);
  });

  it("notifies a quarantined signal with the rule-set urgency", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", [{ type: "quarantine_visible" }, { type: "set_urgency", value: "high" }]), matched: true }]);
    await run(h);
    expect(h.notifier.notifySignal).toHaveBeenCalledWith(ACCOUNT_ID, null, expect.anything(), "high", "new_signal");
  });

  it.each([
    { label: "a suppress_notification rule", actions: [{ type: "quarantine_visible" }, { type: "suppress_notification" }] as RuleAction[], opts: undefined },
    { label: "opts.skipNotify", actions: [{ type: "quarantine_visible" }] as RuleAction[], opts: { skipNotify: true } },
  ])("does not notify a quarantined signal under $label", async ({ actions, opts }) => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", actions), matched: true }]);
    await run(h, makeMessage(), 1, opts);
    expect(h.notifier.notifySignal).not.toHaveBeenCalled();
  });

  it("warns and still succeeds when the quarantine notification returns an error", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true }]);
    h.notifier.notifySignal.mockResolvedValue(err(dbError("push down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.quarantine.notify_failed");
    expect(h.logger.calls.find(c => c.context?.["code"] === "processor.quarantine.notify_failed")?.context).toMatchObject({ accountId: ACCOUNT_ID, urgency: "normal", receiveCount: 1 });
  });

  it("warns and still succeeds when the quarantine notification throws", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true }]);
    h.notifier.notifySignal.mockRejectedValue(new Error("boom"));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.quarantine.notify_error");
    expect(logCodes(h, "error")).not.toContain("processor.quarantine.notify_error");
  });

  it("returns the quarantined-signal save error and does not notify", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true }]);
    h.threadDb.saveSignal.mockResolvedValue(err(dbError("save down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.notifier.notifySignal).not.toHaveBeenCalled();
  });

  it("approve_sender overrides quarantine: the signal goes active and the sender is saved as allow", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [
      { rule: makeRule("r-approve", [{ type: "approve_sender" }]), matched: true },
      { rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.accountDb.saveSender).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "allow");
    expect(h.notifier.notifySignal).not.toHaveBeenCalled();
  });

  it("an archive rule creates the new thread as archived", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-archive", [{ type: "archive" }]), matched: true }]);
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].status).toBe("archived");
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("an archive rule archives a matched thread", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-archive", [{ type: "archive" }]), matched: true }]);
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-arch" })));
    await run(h);
    expect(h.threadDb.updateThread).toHaveBeenCalledWith(ACCOUNT_ID, "thr-arch", "archived", TIMESTAMP, expect.anything());
  });

  it("assign_label rules add their labels to the thread", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-label", [{ type: "assign_label", value: "vip" }]), matched: true }]);
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("vip");
    expect(onlySavedEmailSignal(h).data.matchedRules?.[0]).toMatchObject({ ruleId: "r-label", labelsAdded: ["vip"] });
  });

  it("dynamic actions returned by the evaluator are applied alongside static ones", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-dyn", []), matched: true, dynamicActions: [{ type: "assign_label", value: "dynamic" }] }]);
    await run(h);
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("dynamic");
  });

  it("the first set_urgency rule wins and sets both the signal and a new thread's urgency", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r-high", [{ type: "set_urgency", value: "high" }]), matched: true },
      { rule: makeRule("r-low", [{ type: "set_urgency", value: "low" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).data.urgency).toBe("high");
    expect(h.threadDb.createThread.mock.calls[0]![0].urgency).toBe("high");
  });

  // A rule's urgency says how much this email matters. It may raise a matched thread's urgency so
  // the thread reflects its most urgent email, but never lower it: the thread's urgency may have
  // been set by the user, and one less urgent email does not make the conversation less urgent.
  it("a set_urgency rule raises a matched thread's urgency when the rule's urgency is higher", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-high", [{ type: "set_urgency", value: "high" }]), matched: true }]);
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-u", urgency: "low" })));
    await run(h);
    expect(onlySavedEmailSignal(h).data.urgency).toBe("high");
    expect(h.threadDb.updateThread.mock.calls[0]![4].urgency).toBe("high");
  });

  it("a set_urgency rule never lowers a matched thread's urgency, but the email itself keeps the rule's urgency", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-low", [{ type: "set_urgency", value: "low" }]), matched: true }]);
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-u", urgency: "high" })));
    await run(h);
    expect(onlySavedEmailSignal(h).data.urgency).toBe("low");
    expect(h.threadDb.updateThread.mock.calls[0]![4].urgency).toBeUndefined();
  });

  it("a set_urgency rule below normal does not change a matched thread with no urgency, because a thread with no urgency is normal", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-low", [{ type: "set_urgency", value: "low" }]), matched: true }]);
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-u" })));
    await run(h);
    expect(h.threadDb.updateThread.mock.calls[0]![4].urgency).toBeUndefined();
  });

  it("an email on a matched thread with no set_urgency rule never changes the thread's urgency", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-u", urgency: "low" })));
    await run(h);
    expect(h.threadDb.updateThread.mock.calls[0]![4].urgency).toBeUndefined();
  });

  it("a signal on a matched thread with no urgency rule inherits the thread's urgency", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-u", urgency: "critical" })));
    await run(h);
    expect(onlySavedEmailSignal(h).data.urgency).toBe("critical");
  });

  it("the last assign_workflow rule sets the saved signal's workflow", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r-w1", [{ type: "assign_workflow", value: "crm" }]), matched: true },
      { rule: makeRule("r-w2", [{ type: "assign_workflow", value: "content" }]), matched: true },
    ]);
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(signal.data.workflow).toBe("content");
    expect(signal.data.workflowData).toEqual({ workflow: "content" });
  });

  it("saves an invalid_rule_function signal and warns when the evaluator reports warnings", async () => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule("r-warn", [{ type: "assign_label", value: "x" }]), matched: true, warnings: ["bad action"] }]);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.rule.invalid_dynamic_actions");
    const invalid = h.threadDb.saveSignal.mock.calls.map(c => c[0]).find(s => s.type === "invalid_rule_function");
    expect(invalid).toMatchObject({ retentionDuration: "P90D", data: { resourceName: "Rule r-warn", issue: "bad action" } });
  });
});

// ===========================================================================
// 10b. Unknown-sender fallback (applies only to system:sender:untrusted threads with no rule status)
// ===========================================================================

describe("processInbound — unknown-sender fallback", () => {
  it.each([
    { policy: "block_hidden" as const, status: "block_hidden", sr00Actions: [{ type: "block_hidden" }] },
    { policy: "block_reject" as const, status: "block_reject", sr00Actions: [{ type: "block_reject" }] },
    { policy: "report_violation" as const, status: "report_violation", sr00Actions: [] },
    { policy: "quarantine_visible" as const, status: "quarantine_visible", sr00Actions: [{ type: "quarantine_visible" }] },
    { policy: "quarantine_hidden" as const, status: "quarantine_hidden", sr00Actions: [{ type: "quarantine_hidden" }] },
  ])("alias policy $policy dispositions an untrusted sender as $status with SR-00 actions $sr00Actions", async ({ policy, status, sr00Actions }) => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: policy })));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe(status);
    expect(signal.data.matchedRules).toEqual([expect.objectContaining({ ruleId: "SR-00", actions: sr00Actions, statusChange: status })]);
    expect(signal.data.matchedRules?.[0]?.text).toContain(`alias ${RECIPIENT} policy: ${policy}`);
    expect(h.threadDb.createThread).not.toHaveBeenCalled();
    // The policy fallback is not a matched rule — the rule-block log must not fire for it.
    expect(logCodes(h, "track")).not.toContain("processor.rule_block");
  });

  it("uses the account default when there is no alias, and labels SR-00 as the account default", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount({ filtering: { defaultUnknownSenderPolicy: "quarantine_hidden" } })));
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe("quarantine_hidden");
    expect(signal.data.matchedRules?.[0]?.text).toContain("account default policy: quarantine_hidden");
  });

  it("falls back to the system default (quarantine_visible) with no alias and no account default", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(null));
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("quarantine_visible");
  });

  it("does not apply the fallback when a rule already set a status", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "block_reject" })));
    useRules(h, [{ rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true }]);
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe("quarantine_visible");
    expect(signal.data.matchedRules?.map(r => r.ruleId)).toEqual(["r-q"]);
  });

  it("does not apply the fallback under skipAllMatchedRuleStatusActions", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "block_reject" })));
    await run(h, makeMessage(), 1, { force: true, skipAllMatchedRuleStatusActions: true });
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("allow_all admits the sender and records an allow sender entry", async () => {
    const h = makeHarness();
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.accountDb.saveSender).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "allow");
  });

  // Under allow_all the alias already lets every sender in, so an allow sender record changes
  // nothing about how this email is handled. Its only effects are listing the sender as approved
  // and keeping them approved if the alias is later switched off allow_all. A sender whose email a
  // rule quarantined or blocked has given the user no reason to approve them, so none is written.
  it.each([
    { rule: "SR-03", action: "quarantine_hidden" as const },
    { rule: "r-quarantine", action: "quarantine_visible" as const },
    { rule: "r-block", action: "block_hidden" as const },
  ])("allow_all: a new sender whose email the rule $rule sends to $action is not approved, because their email was not delivered", async ({ rule, action }) => {
    const h = makeHarness();
    useRules(h, [{ rule: makeRule(rule, [{ type: action }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe(action);
    expect(h.accountDb.saveSender).not.toHaveBeenCalled();
  });
  it("allow_all: a new sender whose email reaches the inbox is approved with an allow sender record", async () => {
    const h = makeHarness();
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.accountDb.saveSender).toHaveBeenCalledWith(ACCOUNT_ID, RECIPIENT, SENDER_ETLD1, "allow");
  });
  it("after the alias is switched from allow_all to quarantine, a sender with no sender record is quarantined and a sender with an allow record reaches the inbox", async () => {
    const noRecord = makeHarness();
    noRecord.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    await run(noRecord);
    expect(onlySavedEmailSignal(noRecord).status).toBe("quarantine_visible");

    const allowRecord = makeHarness();
    allowRecord.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    allowRecord.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    await run(allowRecord);
    expect(onlySavedEmailSignal(allowRecord).status).toBe("active");
  });
  it("allow_all does not overwrite an existing sender record", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    await run(h);
    expect(h.accountDb.saveSender).not.toHaveBeenCalled();
  });

  it("returns the sender-approval save error before saving the thread", async () => {
    const h = makeHarness();
    h.accountDb.saveSender.mockResolvedValue(err(dbError("sender write down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.threadDb.createThread).not.toHaveBeenCalled();
  });

  it("an approved sender's reply reaches the inbox even though the thread is still marked untrusted from their first, pre-approval email, because the user's approval of the sender decides", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-stale", labels: ["system:sender:untrusted"] })));
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe("active");
    expect(signal.data.matchedRules?.map(r => r.ruleId) ?? []).not.toContain("SR-00");
  });
});

// A thread keeps the labels of every email it ever received and never drops one, so it cannot say
// whether the sender of THIS email is approved. Only the sender record of this email's sender can.
describe("processInbound — sender trust is decided by this message's sender, not the thread", () => {
  it("an unapproved sender is still quarantined when they write on a thread that is not marked untrusted, so moving the check off the thread lets no one through", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-clean", labels: [] })));
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("quarantine_visible");
  });

  it("an unapproved sender's email is itself labelled system:sender:untrusted, so rules such as SR-01 can see that this email's sender is unapproved", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    await run(h);
    expect(onlySavedEmailSignal(h).labels).toContain("system:sender:untrusted");
  });

  it("an approved sender's email is not labelled untrusted even when its thread is, because the label describes this email's sender and is not copied from the thread", async () => {
    const h = makeHarness();
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-stale", labels: ["system:sender:untrusted"] })));
    await run(h);
    expect(onlySavedEmailSignal(h).labels).not.toContain("system:sender:untrusted");
  });

  it("an email whose sender a rule approves reaches the inbox even when the alias blocks unknown senders, because an approved sender is never subject to the alias's unknown sender policy, whether that policy blocks or quarantines", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "block_hidden" })));
    useRules(h, [{ rule: makeRule("r-approve", [{ type: "approve_sender" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });
});

// approve_sender approves the sender: it writes an allow sender record, so every later email from
// them skips the unknown sender policy too. approve_signal approves only this email: SR-01 lets a
// new person's reply into a conversation the user already has, which says nothing about the next
// email that person sends on a new thread.
describe("processInbound — approve_signal approves only this email", () => {
  it.each([
    { policy: "quarantine_visible" as const },
    { policy: "block_hidden" as const },
  ])("an email a rule approves with approve_signal reaches the inbox even though the alias policy is $policy, because an approved email is not subject to the unknown sender policy", async ({ policy }) => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: policy })));
    useRules(h, [{ rule: makeRule("r-approve-signal", [{ type: "approve_signal" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
  });

  it("approve_signal writes no sender record, so the sender's next email on a new thread is still held by the unknown sender policy", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [{ rule: makeRule("r-approve-signal", [{ type: "approve_signal" }]), matched: true }]);
    await run(h);
    expect(h.accountDb.saveSender).not.toHaveBeenCalled();
  });

  it("approve_signal overrides a rule quarantine the same way approve_sender does, because SR-01 runs before the quarantine system rules", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [
      { rule: makeRule("r-approve-signal", [{ type: "approve_signal" }]), matched: true },
      { rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.accountDb.saveSender).not.toHaveBeenCalled();
  });
});

// An archive rule files mail the user wants kept out of the inbox. Only mail that would reach the
// inbox may be archived: blocked or quarantined mail is never archived, because the user has to
// deal with it first.
describe("processInbound — an archive rule never lets an unapproved sender through", () => {
  it("an unapproved sender's email that an archive rule matches is still quarantined by the alias's unknown sender policy, because archiving is not approving the sender", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [{ rule: makeRule("r-archive", [{ type: "archive" }]), matched: true }]);
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(signal.status).toBe("quarantine_visible");
    expect(signal.data.matchedRules?.map(r => r.ruleId)).toContain("SR-00");
    expect(h.threadDb.createThread).not.toHaveBeenCalled();
  });

  it("a quarantine rule that matches after an archive rule still quarantines the email, because the archive rule does not decide whether the email reaches the inbox", async () => {
    const h = makeHarness();
    useRules(h, [
      { rule: makeRule("r-archive", [{ type: "archive" }]), matched: true },
      { rule: makeRule("r-q", [{ type: "quarantine_visible" }]), matched: true },
    ]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("quarantine_visible");
    expect(h.threadDb.createThread).not.toHaveBeenCalled();
  });

  it("an approved sender's email that an archive rule matches is archived, because it would otherwise reach the inbox", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    h.accountDb.getSender.mockResolvedValue(ok(makeSender("allow")));
    useRules(h, [{ rule: makeRule("r-archive", [{ type: "archive" }]), matched: true }]);
    await run(h);
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.threadDb.createThread.mock.calls[0]![0].status).toBe("archived");
  });

  it("an email the user approves from quarantine is not archived by an archive rule, because approving it is the instruction to surface it", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    useRules(h, [{ rule: makeRule("r-archive", [{ type: "archive" }]), matched: true }]);
    await run(h, makeMessage(), 1, { force: true, skipAllMatchedRuleStatusActions: true });
    expect(onlySavedEmailSignal(h).status).toBe("active");
    expect(h.threadDb.createThread.mock.calls[0]![0].status).toBe("active");
  });
});

// ===========================================================================
// 11. Active persistence — thread write then signal write
// ===========================================================================

describe("processInbound — active thread and signal persistence", () => {
  it("saves the active signal after the thread, with threadId, matchedRules, urgency and embeddings", async () => {
    const h = makeHarness();
    const order: string[] = [];
    h.threadDb.createThread.mockImplementation(async () => { order.push("thread"); return ok(undefined); });
    h.threadDb.saveSignal.mockImplementation(async () => { order.push("signal"); return ok(undefined); });
    await run(h);
    expect(order).toEqual(["thread", "signal"]);
    const signal = onlySavedEmailSignal(h);
    expect(signal).toMatchObject({
      signalLookupId: COMPOSITE_ID,
      accountId: ACCOUNT_ID,
      status: "active",
      source: "email",
      type: "email",
      retentionDuration: "P1Y",
      gsi3pk: `ACCT#${ACCOUNT_ID}#MSGID#origin-001@sender.org`,
      data: { s3Key: S3_KEY, recipientAddress: RECIPIENT, receivedAt: TIMESTAMP, urgency: "normal", matchedRules: [], workflow: "conversation" },
    });
  });

  it("on a matched thread, reactivates it and sends the changed and denormalized fields", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(conversation({ summary: "New summary", labels: ["billing"] })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-m", status: "archived", workflow: "crm", retentionDuration: "P3M" })));
    await run(h);
    const [accountId, id, status, lastSignalAt, fields] = h.threadDb.updateThread.mock.calls[0]!;
    expect([accountId, id, status, lastSignalAt]).toEqual([ACCOUNT_ID, "thr-m", "active", TIMESTAMP]);
    expect(fields).toMatchObject({
      summary: "New summary",
      workflow: "conversation",
      retentionDuration: "P1Y",
      labels: ["billing"],
      sender: { address: SENDER, name: "Sender" },
      recipientAddress: RECIPIENT,
      subject: "Characterization subject",
    });
    expect(fields.followupAt).toBeUndefined();
  });

  it("omits unchanged fields from the matched-thread update", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(conversation({ summary: "Earlier summary" })));
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-m", retentionDuration: "P1Y" })));
    await run(h);
    const fields = h.threadDb.updateThread.mock.calls[0]![4];
    expect(fields.summary).toBeUndefined();
    expect(fields.workflow).toBeUndefined();
    expect(fields.retentionDuration).toBeUndefined();
    expect(fields.labels).toBeUndefined();
  });

  it("clears followupAt when new mail reactivates a snoozed (archived) thread", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-snz", status: "archived", followupAt: "2030-01-01T00:00:00Z" })));
    await run(h);
    expect(h.threadDb.updateThread.mock.calls[0]![4].followupAt).toBe("");
  });

  it("does not clear followupAt on an already-active thread", async () => {
    const h = makeHarness();
    h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread({ id: "thr-fa", status: "active", followupAt: "2030-01-01T00:00:00Z" })));
    await run(h);
    expect(h.threadDb.updateThread.mock.calls[0]![4].followupAt).toBeUndefined();
  });

  it.each([
    { label: "createThread", matched: false },
    { label: "updateThread", matched: true },
  ])("returns the $label error without saving the signal", async ({ matched }) => {
    const h = makeHarness();
    if (matched) {
      h.threadMatcher.findMatch.mockResolvedValue(ok(makeThread()));
      h.threadDb.updateThread.mockResolvedValue(err(dbError("thread write down")));
    } else {
      h.threadDb.createThread.mockResolvedValue(err(dbError("thread write down")));
    }
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("returns the signal save error before stats, retention, Aurora and dispatch", async () => {
    const h = makeHarness();
    h.threadDb.saveSignal.mockResolvedValue(err(dbError("signal write down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(h.accountDb.incrementStatMetric).not.toHaveBeenCalledWith(ACCOUNT_ID, "allowed", 1, STATS_KEY);
    expect(h.auroraWriter.upsertEmbedding).not.toHaveBeenCalled();
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// 12–14. Active post-save steps
// ===========================================================================

describe("processInbound — active post-save steps", () => {
  function packageClassification(): ClassificationOutput {
    return {
      workflow: "package",
      workflowData: { workflow: "package", packageType: "shipping", retailer: "Shop", orderNumber: "ORD-1", estimatedDelivery: "2024-02-01", estimatedDeliveryInstant: "2024-02-01T12:00:00Z" },
      tags: [], summary: "Shipped.", labels: [], actions: [],
    };
  }

  it("counts the active signal as allowed with the message idempotency key", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.accountDb.incrementStatMetric).toHaveBeenCalledWith(ACCOUNT_ID, "allowed", 1, STATS_KEY);
  });

  it("warns and continues when the allowed stat fails", async () => {
    const h = makeHarness();
    h.accountDb.incrementStatMetric.mockResolvedValue(err(dbError("stats down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "warn")).toContain("processor.stats_increment_failed");
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("does not upsert a resource for a workflow without one", async () => {
    const h = makeHarness();
    await run(h);
    expect(h.resourceDb.saveResource).not.toHaveBeenCalled();
  });

  it("upserts a resource with sanitizer-extracted assets for a resource workflow", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(packageClassification()));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ assets: [{ type: "qr_code", label: "Pickup", rawValue: "QR-123", s3Key: "content/qr.png" }] }) }));
    await run(h);
    const signal = onlySavedEmailSignal(h);
    const params = h.resourceDb.saveResource.mock.calls[0]![0];
    expect(params).toMatchObject({
      accountId: ACCOUNT_ID,
      threadId: signal.threadId,
      workflow: "package",
      resourceKey: "ORD-1",
      expectedResolutionDate: "2024-02-01T12:00:00Z",
      displayDate: "2024-02-01",
      ttl: Math.floor(Date.parse("2024-02-01T12:00:00Z") / 1000) + 365 * 24 * 60 * 60,
    });
    expect(params.assets).toEqual([expect.objectContaining({ type: "qr_code", label: "Pickup", rawValue: "QR-123", s3Key: "content/qr.png", sourceSignalId: signal.id })]);
  });

  // Sanitizer assets are kept only on a resource. When no resource is derived they are dropped, so
  // the drop is tracked with the exact reason. A 2FA QR code's rawValue is the TOTP secret, so the
  // log carries only its scheme, length and sha256, never the value itself.
  describe("assets extracted but no resource derived", () => {
    const totpQr = { type: "qr_code" as const, label: "2FA", rawValue: "otpauth://totp/acme?secret=JBSWY3DPEHPK3PXP", s3Key: "content/qr.png" };

    it("tracks that the workflow produced no resource for this email and redacts the asset's rawValue", async () => {
      const h = makeHarness();
      h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ assets: [totpQr] }) }));
      await run(h);
      const tracked = h.logger.calls.find(c => c.context?.["code"] === "processor.assets_without_resource");
      expect(tracked?.method).toBe("track");
      expect(tracked?.message).toBe('Assets extracted but no resource derived: workflow "conversation" produces no resource for this email.');
      expect(tracked?.context).toMatchObject({
        workflow: "conversation",
        assets: [{ type: "qr_code", label: "2FA", s3Key: "content/qr.png", rawValue: { scheme: "otpauth:", length: totpQr.rawValue.length, sha256: "e1825015e37bae02ad2fe829c521ef0cbeaa3434991db26d0c66da73a4d68ba1" } }],
      });
      expect(JSON.stringify(tracked?.context)).not.toContain("JBSWY3DPEHPK3PXP");
    });

    it("tracks the missing fields when the workflow produces resources but this email lacks them", async () => {
      const h = makeHarness();
      const classification = packageClassification();
      h.classifier.classify.mockResolvedValue(ok({ ...classification, workflowData: { workflow: "package", packageType: "shipping", retailer: "Shop", estimatedDelivery: "2024-02-01", estimatedDeliveryInstant: "2024-02-01T12:00:00Z" } }));
      h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ assets: [{ type: "qr_code", label: "Pickup", rawValue: "QR-123" }] }) }));
      await run(h);
      const tracked = h.logger.calls.find(c => c.context?.["code"] === "processor.assets_without_resource");
      expect(tracked?.message).toBe('Assets extracted but no resource derived: workflow "package" is missing orderNumber.');
      expect(tracked?.context).toMatchObject({ error: { kind: "missing_resource_fields", workflow: "package", fields: ["orderNumber"] } });
      expect(h.resourceDb.saveResource).not.toHaveBeenCalled();
    });

    it("tracks nothing when no assets were extracted, because nothing was dropped", async () => {
      const h = makeHarness();
      await run(h);
      expect(logCodes(h, "track")).not.toContain("processor.assets_without_resource");
    });
  });

  it("logs an ERROR and continues when the resource upsert fails", async () => {
    const h = makeHarness();
    h.classifier.classify.mockResolvedValue(ok(packageClassification()));
    h.resourceDb.saveResource.mockResolvedValue(err(dbError("resource down")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, "error")).toContain("processor.resource_save_failed");
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("upserts the embedding to Aurora for the saved signal and its thread", async () => {
    const h = makeHarness();
    await run(h);
    const signal = onlySavedEmailSignal(h);
    expect(h.auroraWriter.upsertEmbedding).toHaveBeenCalledWith({
      registryId: "cluster-primary",
      threadId: signal.threadId,
      accountId: ACCOUNT_ID,
      recipientAddress: RECIPIENT,
      embedding: [0.1, 0.2],
      signalId: signal.id,
      retentionDuration: "P1Y",
      createdAt: signal.createdAt,
    });
  });

  it("skips the Aurora upsert (info) when the primary vector came from a different model", async () => {
    const h = makeHarness();
    h.embeddingGenerator.generateForModel.mockResolvedValue(ok({ modelId: "other-model", vector: [0.3], dimensions: 1 }));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.auroraWriter.upsertEmbedding).not.toHaveBeenCalled();
    expect(logCodes(h, "info")).toContain("processor.aurora_upsert_skipped");
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...(["statement_timeout", "throttled", "service_unavailable", "connection_lost", "cluster_resuming"] as const).map(type => (
      { label: `an Aurora infrastructure fault (${type})`, error: auroraError(type, new Error("aurora fault"), "upsertEmbedding"), code: "processor.aurora_upsert_failed", level: "warn" as const })),
    ...(["request_rejected", "unrecognized"] as const).map(type => (
      { label: `an Aurora fault a developer must fix (${type})`, error: auroraError(type, new Error("aurora fault"), "upsertEmbedding"), code: "processor.aurora_upsert_failed", level: "error" as const })),
    { label: "a schema mismatch", error: auroraSchemaMismatchError(new Error('column "signal_id" does not exist'), "upsertEmbedding"), code: "processor.aurora_upsert_schema_mismatch", level: "error" as const },
    { label: "a cluster missing from the registry", error: dbError('Cluster "cluster-x" not found in CLUSTER_REGISTRY'), code: "processor.aurora_upsert_failed", level: "error" as const },
  ])("still processes and dispatches the email when the Aurora upsert hits $label, logging at $level", async ({ error, code, level }) => {
    const h = makeHarness();
    h.auroraWriter.upsertEmbedding.mockResolvedValue(err(error));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(logCodes(h, level)).toContain(code);
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["statement_timeout", "table_locked", "throttled", "service_unavailable", "connection_lost", "cluster_resuming"] as const)("an Aurora infrastructure fault (%s) leaves the signal without an embedding: a WARN on the first occurrence", async (type) => {
    const h = makeHarness();
    h.auroraWriter.upsertEmbedding.mockResolvedValue(err(auroraError(type, new Error("aurora fault"), "upsertEmbedding")));
    await run(h);
    const warn = h.logger.calls.find(c => c.method === "warn" && c.context?.["code"] === "processor.aurora_upsert_failed");
    expect(warn?.context).toMatchObject({ levelThreshold: 1 });
  });

  it("dispatches the side-effect payload with the saved signal and thread", async () => {
    const h = makeHarness();
    await run(h);
    const signal = onlySavedEmailSignal(h);
    const thread = h.threadDb.createThread.mock.calls[0]![0];
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledWith({ signal, thread });
    expect(logCodes(h, "info")).toContain("processor.side_effect_dispatched");
  });

  it("carries skipNotify onto the dispatched payload", async () => {
    const h = makeHarness();
    await run(h, makeMessage(), 1, { skipNotify: true });
    expect(vi.mocked(h.sqsDispatcher.sendMessage).mock.calls[0]![0].skipNotify).toBe(true);
  });

  it("fails when the side-effect dispatch fails", async () => {
    const h = makeHarness();
    vi.mocked(h.sqsDispatcher.sendMessage).mockResolvedValue(err(dbError("sqs down")));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    expect(logCodes(h, "error")).toContain("processor.side_effect_dispatch_failed");
  });

  it("runs the post-save steps in order: stats, Aurora, dispatch", async () => {
    const h = makeHarness();
    const order: string[] = [];
    h.accountDb.incrementStatMetric.mockImplementation(async () => { order.push("stats"); return ok(undefined); });
    h.auroraWriter.upsertEmbedding.mockImplementation(async () => { order.push("aurora"); return ok(undefined); });
    vi.mocked(h.sqsDispatcher.sendMessage).mockImplementation(async () => { order.push("dispatch"); return ok(undefined); });
    await run(h);
    expect(order).toEqual(["stats", "aurora", "dispatch"]);
  });
});

// ===========================================================================
// 12b. Calendar attachments
// ===========================================================================

describe("processInbound — calendar attachments", () => {
  const ICS_ATTACHMENT = { filename: "invite.ics", mimeType: "text/calendar; method=REQUEST", sizeBytes: 512, s3Key: "content/invite.ics" };

  it("does not read attachments or add system:calendar when there is no calendar attachment", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [{ filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 10, s3Key: "content/a.pdf" }] }) }));
    await run(h);
    expect(h.contentStore.getContent).not.toHaveBeenCalled();
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).not.toContain("system:calendar");
    expect(h.threadDb.saveCalendarEventSignal).not.toHaveBeenCalled();
  });

  it("labels the thread system:calendar and saves a calendar_event signal linked to the email", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs()));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.contentStore.getContent).toHaveBeenCalledWith("content/invite.ics");
    const thread = h.threadDb.createThread.mock.calls[0]![0];
    expect(thread.labels).toContain("system:calendar");
    const email = onlySavedEmailSignal(h);
    const calendar = h.threadDb.saveCalendarEventSignal.mock.calls[0]![0];
    expect(calendar).toMatchObject({ type: "calendar_event", threadId: thread.id, data: { linkedSignalId: email.id } });
  });

  it("keys the calendar event signal by the email's sender, the organizer and the UID, and its sequence and method", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT], from: { address: SENDER.toUpperCase(), name: "Sender" } }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs()));
    await run(h);
    const calendar = h.threadDb.saveCalendarEventSignal.mock.calls[0]![0];
    expect(calendar.signalLookupId).toBe(buildCalendarSignalLookupId({ from: SENDER, organizer: "organizer@sender.org", veventUid: "unique-event-char@test.com" }));
    expect(calendar.data).toMatchObject({ sequence: 0, method: "REQUEST" });
  });

  it("on an attachment the parser rejects, logs a WARN naming the failure type with full context, stores nothing for it, and completes", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode("not an ics file"));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.saveSignal.mock.calls.map(c => c[0].type)).toEqual(["email"]);
    expect(h.threadDb.saveCalendarEventSignal).not.toHaveBeenCalled();
    const warning = h.logger.calls.find(c => c.method === "warn" && c.context?.["code"] === "processor.calendar.parse_rejected");
    expect(warning?.message).toContain("malformed_ical");
    expect(warning?.context).toMatchObject({ attachment: ICS_ATTACHMENT, error: { kind: "ics_parse_error", type: "malformed_ical" } });
    expect(warning?.context).toHaveProperty("signal");
    expect(warning?.context).toHaveProperty("thread");
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).not.toContain("system:calendar");
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("when an attachment cannot be read, logs an ERROR naming the failure with full context and fails the message", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockRejectedValue(new Error("NoSuchKey"));
    const result = await run(h);
    expect(result.isErr()).toBe(true);
    const failure = h.logger.calls.find(c => c.method === "error" && c.context?.["code"] === "processor.calendar.attachment_read_failed");
    expect(failure?.message).toContain("NoSuchKey");
    expect(failure?.context).toMatchObject({ attachment: ICS_ATTACHMENT });
    expect(failure?.context).toHaveProperty("error");
    expect(h.threadDb.saveSignal).not.toHaveBeenCalled();
  });

  it("fails with a WARN and stops before Aurora and dispatch when the calendar_event save fails", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs()));
    h.threadDb.saveCalendarEventSignal.mockResolvedValue(err(dbError("calendar table down")));
    const result = await run(h);
    expect(result.isErr() && result.error.kind).toBe("db_error");
    const warning = h.logger.calls.find(c => c.method === "warn" && c.context?.["code"] === "system_signal.write_failed");
    expect(warning?.context).toMatchObject({ type: "calendar_event", accountId: ACCOUNT_ID });
    expect(h.auroraWriter.upsertEmbedding).not.toHaveBeenCalled();
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["calendar_day_of_reminder", "rsvp_reminder"] as const)("logs a WARN with the cause and still completes when the %s schedule cannot be created", async (failingPurpose) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20990120")));
    h.schedulerClient.createCalendarReminderSchedule.mockImplementation(async (params) => params.purpose === failingPurpose ? err(dbError("scheduler throttled")) : ok(undefined));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.schedulerClient.createCalendarReminderSchedule.mock.calls.map(c => c[0].purpose).sort()).toEqual(["calendar_day_of_reminder", "rsvp_reminder"]);
    const calendar = h.threadDb.saveCalendarEventSignal.mock.calls[0]![0];
    const failure = h.logger.calls.find(c => c.method === "warn" && c.context?.["code"] === "processor.calendar.schedule_failed");
    expect(failure?.message).toContain(failingPurpose);
    expect(failure?.message).toContain("scheduler throttled");
    expect(failure?.context).toMatchObject({ purpose: failingPurpose, calendarSignal: calendar, fireAt: expect.any(String), error: expect.objectContaining({ message: "scheduler throttled" }) });
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { method: "REQUEST", purposes: ["calendar_day_of_reminder", "rsvp_reminder"] },
    { method: "PUBLISH", purposes: ["calendar_day_of_reminder"] },
    { method: "CANCEL", purposes: [] },
  ])("a future $method creates the $purposes reminder schedules, keyed by the calendar event signal's DynamoDB keys", async ({ method, purposes }) => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20990120", method)));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const calendar = h.threadDb.saveCalendarEventSignal.mock.calls[0]![0];
    const calls = h.schedulerClient.createCalendarReminderSchedule.mock.calls.map(c => c[0]);
    expect(calls.map(c => c.purpose).sort()).toEqual(purposes);
    for (const call of calls) {
      expect(call).toMatchObject({ accountId: ACCOUNT_ID, threadId: calendar.threadId, signalLookupId: calendar.signalLookupId, sortKey: `000000#${method}#~` });
    }
  });

  it("fires the day-of reminder at 08:00 UTC on the start date and the RSVP reminder 24 hours before the start", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20990120")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const fireAtByPurpose = Object.fromEntries(h.schedulerClient.createCalendarReminderSchedule.mock.calls.map(c => [c[0].purpose, c[0].fireAt]));
    expect(fireAtByPurpose).toEqual({ calendar_day_of_reminder: "2099-01-20T08:00:00.000Z", rsvp_reminder: "2099-01-19T10:00:00.000Z" });
  });

  it("calendar processing never adds a forward: with no rule asking for one, the dispatched email has no forwardCalendarInvite", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20990120")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.threadDb.saveCalendarEventSignal).toHaveBeenCalledTimes(1);
    const dispatched = vi.mocked(h.sqsDispatcher.sendMessage).mock.calls[0]![0].signal as Signal<InboundEmailSignalData>;
    expect(dispatched.data.matchedRules?.flatMap(r => r.actions.map(a => a.type)) ?? []).not.toContain("forwardCalendarInvite");
  });

  it("the forward comes only from the rule that matched (SR-16), once", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20990120")));
    useRules(h, [{ rule: makeRule("SR-16", [{ type: "forwardCalendarInvite" }]), matched: true }]);
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    const dispatched = vi.mocked(h.sqsDispatcher.sendMessage).mock.calls[0]![0].signal as Signal<InboundEmailSignalData>;
    const forwardingRules = (dispatched.data.matchedRules ?? []).filter(r => r.actions.some(a => a.type === "forwardCalendarInvite")).map(r => r.ruleId);
    expect(forwardingRules).toEqual(["SR-16"]);
  });

  it("creates no reminder schedule for a meeting that has already started", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs("20200120")));
    const result = await run(h);
    expect(result.isOk()).toBe(true);
    expect(h.schedulerClient.createCalendarReminderSchedule).not.toHaveBeenCalled();
  });

  it("on retry after a failed calendar_event save, writes the calendar event for the already-saved email and completes", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs()));
    h.threadDb.saveCalendarEventSignal.mockResolvedValueOnce(err(dbError("calendar table down")));

    const first = await run(h);
    expect(first.isErr()).toBe(true);
    expect(h.sqsDispatcher.sendMessage).not.toHaveBeenCalled();

    const savedEmail = onlySavedEmailSignal(h);
    const savedThread = h.threadDb.createThread.mock.calls[0]![0];
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok(savedEmail));
    h.threadDb.getThread.mockResolvedValue(ok(savedThread));
    h.threadDb.saveCalendarEventSignal.mockClear();

    const retry = await run(h, makeMessage(), 2);

    expect(retry.isOk()).toBe(true);
    expect(h.threadDb.saveCalendarEventSignal).toHaveBeenCalledTimes(1);
    expect(h.threadDb.saveCalendarEventSignal.mock.calls[0]![0]).toMatchObject({ type: "calendar_event", threadId: savedThread.id, data: { linkedSignalId: savedEmail.id } });
    expect(h.sqsDispatcher.sendMessage).toHaveBeenCalledTimes(1);
  });

  // An email is counted once. Approving it from quarantine reprocesses it, and that reprocess uses
  // the same stats key as its arrival, so the day's stats item drops the second count.
  it("approving a quarantined email reuses the stats key its quarantined count used, so the email is counted once", async () => {
    const arrival = makeHarness();
    arrival.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    await run(arrival);
    const [, arrivalMetric, , arrivalKey] = arrival.accountDb.incrementStatMetric.mock.calls.find(c => c[1] === "quarantined")!;
    expect(arrivalMetric).toBe("quarantined");

    const approval = makeHarness();
    const quarantined = makeSavedSignal({ status: "quarantine_visible", threadId: null });
    approval.threadDb.getSignalByMessageId.mockResolvedValue(ok({ ...quarantined, status: "active", threadId: "thr-landed" }));
    await approval.processor.reprocessSignal(quarantined, { skipNotify: true, skipAllMatchedRuleStatusActions: true });
    const [, approvalMetric, , approvalKey] = approval.accountDb.incrementStatMetric.mock.calls.find(c => c[1] === "allowed")!;
    expect(approvalMetric).toBe("allowed");
    expect(arrivalKey).toBe(STATS_KEY);
    expect(approvalKey).toBe(arrivalKey);
  });

  it("a quarantined email is saved with its sanitized content, classification and the embedding its arrival generated", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));

    const result = await run(h);

    expect(result.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).toHaveBeenCalledTimes(1);
    expect(h.classifier.classify).toHaveBeenCalledTimes(1);
    expect(h.embeddingGenerator.generateForModel).toHaveBeenCalledTimes(1);
    const quarantined = onlySavedEmailSignal(h);
    expect(quarantined.status).toBe("quarantine_visible");
    expect(quarantined.data).toMatchObject({ workflow: "conversation", summary: "A conversation.", subject: expect.any(String), s3Key: expect.any(String) });
    expect(quarantined.data.embeddings).toEqual({ [PRIMARY_MODEL]: [0.1, 0.2] });
  });

  it("a full reprocess of a quarantined email re-runs the content sanitizer, the classifier and the embedding", async () => {
    const h = makeHarness();
    const quarantined = makeSavedSignal({ status: "quarantine_visible", threadId: null });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok({ ...quarantined, status: "active", threadId: "thr-landed" }));

    const reprocessed = await h.processor.reprocessSignal(quarantined, { skipNotify: true, skipAllMatchedRuleStatusActions: true });

    expect(reprocessed.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).toHaveBeenCalledTimes(1);
    expect(h.classifier.classify).toHaveBeenCalledTimes(1);
    expect(h.embeddingGenerator.generateForModel).toHaveBeenCalledTimes(1);
    expect(h.threadMatcher.findMatch).toHaveBeenCalledTimes(1);
  });

  it("approving a quarantined invite creates the calendar event on the new thread and forwards the invite to the user's calendar", async () => {
    const h = makeHarness();
    const quarantined = makeSavedSignal({ status: "quarantine_visible", threadId: null, data: { ...makeSavedSignal().data, attachments: [ICS_ATTACHMENT] } });
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok({ ...quarantined, status: "active", threadId: "thr-landed" }));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    h.contentStore.getContent.mockResolvedValue(new TextEncoder().encode(makeIcs()));
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount({ defaultCalendarInviteForwardingTargetId: "me@gmail.com" })));
    const calendarRule = makeRule("SR-16", [{ type: "forwardCalendarInvite" }]);
    h.accountDb.listEnabledRules.mockResolvedValue(ok([calendarRule]));
    h.ruleEvaluator.evaluate.mockImplementation(async (rule) => ({ matched: rule.id === "SR-16", dynamicActions: [], warnings: [] }));
    h.calendarForwarder.forwardInvite.mockResolvedValue(ok(undefined));

    const reprocessed = await h.processor.reprocessSignal(quarantined, { skipNotify: true, skipAllMatchedRuleStatusActions: true });
    expect(reprocessed.isOk()).toBe(true);

    const thread = h.threadDb.createThread.mock.calls[0]![0];
    expect(thread.labels).toContain("system:calendar");
    const email = onlySavedEmailSignal(h);
    expect(h.threadDb.saveCalendarEventSignal.mock.calls[0]![0]).toMatchObject({ type: "calendar_event", threadId: thread.id, data: { linkedSignalId: email.id } });
    expect(email.data.matchedRules?.flatMap(r => r.actions.map(a => a.type))).toContain("forwardCalendarInvite");

    const calendarSignal = h.threadDb.saveCalendarEventSignal.mock.calls[0]![0];
    h.threadDb.listLinkedCalendarSignals.mockResolvedValue(ok([calendarSignal]));
    const dispatched = vi.mocked(h.sqsDispatcher.sendMessage).mock.calls[0]![0] as unknown as Parameters<typeof h.processor.processSideEffect>[0];
    const sideEffect = await h.processor.processSideEffect(dispatched);

    expect(sideEffect.isOk()).toBe(true);
    expect(h.calendarForwarder.forwardInvite).toHaveBeenCalledWith(
      expect.objectContaining({ calendarSignal, calendarForwardingAddress: "me@gmail.com", accountId: ACCOUNT_ID, threadId: thread.id, aliasAddress: RECIPIENT }),
      expect.anything(),
    );
    expect(h.notifier.notifySignal).not.toHaveBeenCalled();
  });

  it("does not read calendar attachments for a blocked or quarantined message", async () => {
    const h = makeHarness();
    h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" })));
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ attachments: [ICS_ATTACHMENT] }) }));
    await run(h);
    expect(h.contentStore.getContent).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// processSideEffect — calendar forward
// ===========================================================================

describe("processSideEffect — notify", () => {
  it("notifies with the email's urgency, not the thread's, so a set_urgency rule decides how loudly this email is announced", async () => {
    const h = makeHarness();
    const signal = makeSavedSignal({ data: { ...makeSavedSignal().data, urgency: "critical" } });
    const thread = makeThread({ id: "thr-saved", urgency: "low" });

    await h.processor.processSideEffect({ signal, thread });

    expect(h.notifier.notifySignal).toHaveBeenCalledWith(ACCOUNT_ID, thread, signal, "critical");
  });
});

describe("processSideEffect — calendar forward", () => {
  const emailWithForward = makeSavedSignal({ data: { ...makeSavedSignal().data, matchedRules: [{ ruleId: "SR-16", actions: [{ type: "forwardCalendarInvite" }], labelsAdded: [] }] } });
  const thread = makeThread({ id: "thr-saved" });

  function calendarSignal(id: string, veventUid: string): Signal<CalendarMeetingData> {
    return {
      id, signalLookupId: `sgn-meeting-${veventUid}`, threadId: thread.id, accountId: ACCOUNT_ID, source: "signal", type: "calendar_event", status: "active", labels: [], createdAt: TIMESTAMP,
      data: { title: veventUid, startTime: "2099-01-01T10:00:00.000Z", organizer: "organizer@sender.org", attendees: [], veventUid, originalVeventUid: veventUid, method: "REQUEST", sequence: 0, linkedSignalId: emailWithForward.id, original: originalCalendar() },
    };
  }

  function withForwardingTarget(h: Harness): void {
    h.accountDb.getAccount.mockResolvedValue(ok(makeAccount({ defaultCalendarInviteForwardingTargetId: "me@gmail.com" })));
  }

  it("forwards every calendar event signal the email created, each in its own forward", async () => {
    const h = makeHarness();
    withForwardingTarget(h);
    const first = calendarSignal("sgn-cal-a", "uid-a");
    const second = calendarSignal("sgn-cal-b", "uid-b");
    h.threadDb.listLinkedCalendarSignals.mockResolvedValue(ok([first, second]));
    h.calendarForwarder.forwardInvite.mockResolvedValue(ok(undefined));

    const result = await h.processor.processSideEffect({ signal: emailWithForward, thread });

    expect(result.isOk()).toBe(true);
    expect(h.threadDb.listLinkedCalendarSignals).toHaveBeenCalledWith(ACCOUNT_ID, thread.id, emailWithForward.id);
    expect(h.calendarForwarder.forwardInvite.mock.calls.map(c => c[0].calendarSignal.id)).toEqual(["sgn-cal-a", "sgn-cal-b"]);
    expect(h.calendarForwarder.forwardInvite).toHaveBeenCalledWith(expect.objectContaining({ calendarForwardingAddress: "me@gmail.com", accountId: ACCOUNT_ID, threadId: thread.id, aliasAddress: RECIPIENT }), expect.anything());
  });

  it("sends nothing and tracks calendar_forward_no_signal when the email created no calendar event signal", async () => {
    const h = makeHarness();
    withForwardingTarget(h);
    h.threadDb.listLinkedCalendarSignals.mockResolvedValue(ok([]));

    const result = await h.processor.processSideEffect({ signal: emailWithForward, thread });

    expect(result.isOk()).toBe(true);
    expect(h.calendarForwarder.forwardInvite).not.toHaveBeenCalled();
    expect(logCodes(h, "track")).toContain("processor.side_effect.calendar_forward_no_signal");
  });

  it("still forwards the rest when one forward fails, then fails the message so SQS retries", async () => {
    const h = makeHarness();
    withForwardingTarget(h);
    h.threadDb.listLinkedCalendarSignals.mockResolvedValue(ok([calendarSignal("sgn-cal-a", "uid-a"), calendarSignal("sgn-cal-b", "uid-b")]));
    h.calendarForwarder.forwardInvite
      .mockResolvedValueOnce(err({ kind: "transient_ses_error", errorName: "Throttling", httpStatus: 429, cause: new Error("slow down") }))
      .mockResolvedValueOnce(ok(undefined));

    const result = await h.processor.processSideEffect({ signal: emailWithForward, thread });

    expect(result.isErr()).toBe(true);
    expect(h.calendarForwarder.forwardInvite).toHaveBeenCalledTimes(2);
    expect(logCodes(h, "track")).toContain("processor.side_effect.calendar_forward_failed");
  });

  it("fails the message when the calendar event signals cannot be read", async () => {
    const h = makeHarness();
    withForwardingTarget(h);
    h.threadDb.listLinkedCalendarSignals.mockResolvedValue(err(dbError("throttled")));

    const result = await h.processor.processSideEffect({ signal: emailWithForward, thread });

    expect(result.isErr()).toBe(true);
    expect(h.calendarForwarder.forwardInvite).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Which pipeline steps run, for every way an email enters processInbound. Only the processor's own
// collaborators (databases, the sanitizer and classifier clients, the embedding generator, Aurora,
// SQS) are mocked, so this pins the pipeline's routing whatever changes inside it. Stats and the DSN
// failure report are deliberately not listed: whether a rerun repeats them does not matter.
// ---------------------------------------------------------------------------

const PIPELINE_STEPS = ["duplicateLookup", "sanitizer", "classifier", "embedding", "similaritySearch", "rules", "threadSave", "emailSave", "auroraUpsert", "sideEffectDispatch"] as const;
type PipelineStep = (typeof PIPELINE_STEPS)[number];

function stepsThatRan(h: Harness): PipelineStep[] {
  const ran: Record<PipelineStep, boolean> = {
    duplicateLookup: h.threadDb.getSignalByMessageId.mock.calls.length > 0,
    sanitizer: h.contentSanitizer.invoke.mock.calls.length > 0,
    classifier: h.classifier.classify.mock.calls.length > 0,
    embedding: h.embeddingGenerator.generateForModel.mock.calls.length > 0,
    similaritySearch: h.threadMatcher.findMatch.mock.calls.length > 0,
    rules: h.accountDb.listEnabledRules.mock.calls.length > 0,
    threadSave: h.threadDb.createThread.mock.calls.length + h.threadDb.updateThread.mock.calls.length > 0,
    emailSave: savedEmailSignals(h).length > 0,
    auroraUpsert: h.auroraWriter.upsertEmbedding.mock.calls.length > 0,
    sideEffectDispatch: vi.mocked(h.sqsDispatcher.sendMessage).mock.calls.length > 0,
  };
  return PIPELINE_STEPS.filter(step => ran[step]);
}

const allStepsExcept = (...skipped: PipelineStep[]) => PIPELINE_STEPS.filter(step => !skipped.includes(step));

/** A quarantined email as its arrival saved it: sanitized content, classification and its vectors. */
function quarantinedEmail(overrides: Partial<InboundEmailSignalData> = {}): Signal<InboundEmailSignalData> {
  return makeSavedSignal({ status: "quarantine_visible", threadId: null, data: { ...makeSavedSignal().data, ...overrides } });
}

function resume(signal: Signal<InboundEmailSignalData>): ProcessInboundOptions {
  return { resumeFromIngestedSignal: signal, forceSignalId: signal.id, unsafeSkipDmarc: true, skipNotify: true, skipAllMatchedRuleStatusActions: true };
}

describe("processInbound — the steps each way into the pipeline runs", () => {
  it.each<{ scenario: string; setup?: (h: Harness) => void; receiveCount?: number; opts?: () => ProcessInboundOptions; steps: PipelineStep[] }>([
    { scenario: "the first delivery of an accepted email", steps: [...PIPELINE_STEPS] },
    {
      scenario: "the first delivery of an email quarantined by the alias policy",
      setup: (h) => h.accountDb.getAliasByGlobalAddress.mockResolvedValue(ok(makeAlias({ unknownSenderPolicy: "quarantine_visible" }))),
      steps: allStepsExcept("threadSave", "auroraUpsert", "sideEffectDispatch"),
    },
    {
      scenario: "a redelivery of an email already saved on a thread",
      setup: (h) => {
        h.threadDb.getSignalByMessageId.mockResolvedValue(ok(makeSavedSignal()));
        h.threadDb.getThread.mockResolvedValue(ok(makeThread({ id: "thr-saved" })));
      },
      receiveCount: 2,
      steps: ["duplicateLookup", "auroraUpsert", "sideEffectDispatch"],
    },
    { scenario: "a full reprocess (force)", opts: () => ({ force: true, forceSignalId: "sgn-saved" }), steps: allStepsExcept("duplicateLookup") },
    {
      scenario: "a quarantine approval resuming from the saved email, whose vector is for the primary cluster's model",
      opts: () => resume(quarantinedEmail()),
      steps: allStepsExcept("duplicateLookup", "sanitizer", "classifier", "embedding"),
    },
    {
      scenario: "a quarantine approval resuming from the saved email, whose vector is for another model",
      opts: () => resume(quarantinedEmail({ embeddings: { "an.older-model:0": [0.5, 0.5] } })),
      steps: allStepsExcept("duplicateLookup", "sanitizer", "classifier", "embedding", "similaritySearch", "auroraUpsert"),
    },
    {
      scenario: "a quarantine approval resuming from an email quarantined before vectors were saved with it",
      opts: () => { const { embeddings: _embeddings, ...data } = quarantinedEmail().data; return resume(makeSavedSignal({ status: "quarantine_visible", threadId: null, data })); },
      steps: allStepsExcept("duplicateLookup", "sanitizer", "classifier", "embedding", "similaritySearch", "auroraUpsert"),
    },
  ])("$scenario", async ({ setup, receiveCount, opts, steps }) => {
    const h = makeHarness();
    setup?.(h);

    const result = await run(h, makeMessage(), receiveCount ?? 1, opts?.());

    expect(result.isOk()).toBe(true);
    expect(stepsThatRan(h)).toEqual(steps);
  });
});

describe("processInbound — what an accepted email's saved signal keeps for a later replay", () => {
  it("keeps neither the sanitizer's extracted assets nor the classifier's labels; the labels go on the thread only", async () => {
    const h = makeHarness();
    h.contentSanitizer.invoke.mockResolvedValue(ok({ parsed: makeParsed({ assets: [{ type: "qr_code", label: "Ticket", rawValue: "TICKET-1" }] }) }));
    h.classifier.classify.mockResolvedValue(ok(conversation({ labels: ["finance"] })));

    const result = await run(h);

    expect(result.isOk()).toBe(true);
    const saved = onlySavedEmailSignal(h);
    expect(Object.keys(saved.data)).not.toContain("assets");
    expect(saved.labels).not.toContain("finance");
    expect(h.threadDb.createThread.mock.calls[0]![0].labels).toContain("finance");
  });
});

describe("processInbound — resuming a quarantine approval from the saved email", () => {
  it("places the email on a thread with the classification and content its arrival saved, keeping its id", async () => {
    const h = makeHarness();
    const saved = quarantinedEmail({ summary: "Saved summary", subject: "Saved subject" });

    const result = await run(h, makeMessage(), 1, resume(saved));

    expect(result.isOk()).toBe(true);
    expect(h.threadDb.createThread.mock.calls[0]![0]).toMatchObject({ workflow: "conversation", summary: "Saved summary", subject: "Saved subject" });
    expect(onlySavedEmailSignal(h)).toMatchObject({ id: saved.id, status: "active", data: { summary: "Saved summary", subject: "Saved subject", s3Key: S3_KEY } });
  });

  it("matches threads and writes Aurora with the vector its arrival saved", async () => {
    const h = makeHarness();

    await run(h, makeMessage(), 1, resume(quarantinedEmail()));

    expect(h.threadMatcher.findMatch.mock.calls[0]![2]).toEqual([0.5, 0.5]);
    expect(h.auroraWriter.upsertEmbedding).toHaveBeenCalledWith(expect.objectContaining({ registryId: "cluster-primary", embedding: [0.5, 0.5] }));
    expect(onlySavedEmailSignal(h).data.embeddings).toEqual({ [PRIMARY_MODEL]: [0.5, 0.5] });
  });

  it("reprocessSignal resumes from the email it is given when asked, instead of re-running the sanitizer and classifier", async () => {
    const h = makeHarness();
    h.threadDb.getSignalByMessageId.mockResolvedValue(ok({ ...quarantinedEmail(), status: "active", threadId: "thr-landed" }));

    const reprocessed = await h.processor.reprocessSignal(quarantinedEmail(), { skipNotify: true, skipAllMatchedRuleStatusActions: true, resumeFromIngestedSignal: true });

    expect(reprocessed.isOk()).toBe(true);
    expect(h.contentSanitizer.invoke).not.toHaveBeenCalled();
    expect(h.classifier.classify).not.toHaveBeenCalled();
    expect(onlySavedEmailSignal(h)).toMatchObject({ id: "sgn-saved", status: "active" });
  });
});
