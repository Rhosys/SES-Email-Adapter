/**
 * Regression test for handler.ts processSqsRecord's SNS envelope routing.
 *
 * Bug 1: SES "Delivery" notifications (sent to the same SNS topic as Bounce/Complaint
 * feedback) were not matched by the Bounce/Complaint check, so they fell through to the
 * inbound-receipt unwrap path which assumes `receipt.action.objectKey` exists. Delivery
 * notifications have no `receipt` field at all, so `receipt.action` threw:
 *   TypeError: Cannot read properties of undefined (reading 'action')
 *
 * Bug 2: the sending configuration set's feedback destination is wired via
 * aws_sesv2_configuration_set_event_destination (deploy/email_routing.tf), which is
 * AWS's "event publishing" API — those messages carry the type in an `eventType` field,
 * not `notificationType`. `notificationType` is only correct for SES's own inbound
 * receiving notifications ("Received") and the older identity-level notification format.
 * A real Bounce/Complaint from this deployment's config set would therefore never have
 * matched a `notificationType === "Bounce"` check either, and would have fallen into
 * the same crash as Delivery above.
 *
 * Fix (final shape): handler.ts only knows about the one type it itself needs to act on
 * — "Received", the inbound-receipt notification. Every other notificationType/eventType
 * — known feedback types, or anything else — is delegated unconditionally to
 * SesFeedbackProcessor, which owns the full SES event vocabulary (see
 * ses-feedback-processor-bounce.test.ts for how it resolves eventType vs notificationType
 * and handles known-but-unactioned / genuinely-unrecognised types). The handler itself
 * never needs to enumerate SES event types.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Context } from "aws-lambda";
import { sesBounceEvent, sesDeliveryEvent, sesEventOfType, asIdentityNotification } from "./fixtures/ses-feedback.js";

// Env vars required by handler.ts at module load time
process.env["MAIL_DOMAIN"] = "platform.email.rhosys.cloud";
process.env["SES_CONFIGURATION_SET_ARN"] = "arn:aws:ses:eu-west-1:123456789012:configuration-set/test-config-set";

// ---------------------------------------------------------------------------
// Mock heavy dependencies so the handler module can load without real AWS SDK
// ---------------------------------------------------------------------------

vi.mock("../src/onboarding/onboarding-task-handler.js", () => ({
  OnboardingTaskHandler: vi.fn().mockImplementation(() => ({
    handleFollowup: vi.fn(),
    handleCleanup: vi.fn(),
    handleTrialCheck: vi.fn(),
  })),
}));

vi.mock("../src/onboarding/account-creation-starter.js", () => ({
  SfnAccountCreationStarter: vi.fn().mockImplementation(() => ({ start: vi.fn() })),
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: vi.fn().mockImplementation(() => ({})),
  GetObjectCommand: vi.fn(),
}));

vi.mock("@aws-sdk/client-sfn", () => ({
  SFNClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: vi.fn().mockImplementation(() => ({ send: vi.fn() })),
  SendEmailCommand: vi.fn(),
}));

vi.mock("@aws-sdk/client-apigatewaymanagementapi", () => ({
  ApiGatewayManagementApiClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/classifier/classifier.js", () => ({
  SignalClassifier: vi.fn().mockImplementation(() => ({})),
}));

const mockProcessRecord = vi.fn().mockResolvedValue({ isOk: () => true, isErr: () => false, value: undefined });
vi.mock("../src/processor/incoming-email-processor.js", () => ({
  IncomingEmailProcessor: vi.fn().mockImplementation(() => ({
    processInbound: mockProcessRecord,
  })),
}));

vi.mock("../src/processor/sqs-dispatcher.js", () => ({
  SqsDispatcher: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/processor/mime.js", () => ({
  MailparserMimeParser: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/processor/rule-evaluator.js", () => ({
  JsonLogicRuleEvaluator: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/database/account-database.js", () => ({
  AccountDatabase: vi.fn().mockImplementation(() => ({
    getAccount: vi.fn(),
    updateAccount: vi.fn(),
    listDomains: vi.fn(),
  })),
}));

vi.mock("../src/database/thread-database.js", () => ({
  ThreadDatabase: vi.fn().mockImplementation(() => ({
    hasSignals: vi.fn(),
  })),
}));

vi.mock("../src/database/processing-database.js", () => ({
  ProcessingDatabase: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/database/audit-database.js", () => ({
  AuditDatabase: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/notifier/device-notifier.js", () => ({
  DeviceNotifier: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/notifier/ws-deliverer.js", () => ({
  WsDeliverer: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/notifier/fcm-deliverer.js", () => ({
  FcmDeliverer: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/notifier/fcm-client.js", () => ({
  HttpFcmClient: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/notifier/device-store.js", () => ({
  DynamoDeviceStore: vi.fn().mockImplementation(() => ({
    saveDevice: vi.fn(),
    deleteDevice: vi.fn(),
  })),
}));

const mockProcessNotification = vi.fn().mockResolvedValue({ isOk: () => true, isErr: () => false, value: undefined });
vi.mock("../src/notifier/ses-feedback-processor.js", () => ({
  SesFeedbackProcessor: vi.fn().mockImplementation(() => ({
    processNotification: mockProcessNotification,
  })),
}));

vi.mock("../src/jobs/domain-health-job.js", () => ({
  DomainHealthJob: vi.fn().mockImplementation(() => ({ run: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock("../src/jobs/healthcheck-job.js", () => ({
  HealthcheckJob: vi.fn().mockImplementation(() => ({ run: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock("../src/embedding/embedding-generator.js", () => ({
  BedrockEmbeddingGenerator: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/database/thread-matcher.js", () => ({
  createSearchDatabase: () => ({ upsertEmbedding: vi.fn().mockResolvedValue({ isOk: () => true, value: undefined }) }),
}));

const mockEmxProcess = vi.fn().mockResolvedValue({ isOk: () => true, isErr: () => false, value: undefined });
vi.mock("../src/external-exchanges/emx-inbound-worker.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/external-exchanges/emx-inbound-worker.js")>(),
  EmxInboundWorker: vi.fn().mockImplementation(() => ({ process: mockEmxProcess })),
}));

const mockRunExperiment = vi.fn().mockResolvedValue(undefined);
vi.mock("../src/database/aurora-transaction-scope-experiment.js", () => ({
  AuroraTransactionScopeExperiment: vi.fn().mockImplementation(() => ({ runAndReport: mockRunExperiment })),
}));

vi.mock("../src/jobs/reindex/reindex-worker.js", () => ({
  ReindexWorker: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/jobs/reindex/reindex-dispatcher.js", () => ({
  ReindexDispatcher: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/api/authress-auth.js", () => ({
  AuthressAuthService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/api/authress-access.js", () => ({
  AuthressAccessService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/api/app.js", () => ({
  createApp: vi.fn().mockReturnValue({ fetch: vi.fn() }),
}));

const mockLogger = {
  startInvocation: vi.fn(),
  getInvocationId: vi.fn().mockReturnValue("test-invocation-id"),
  trackPoint: vi.fn(),
  info: vi.fn(),
  reportToDevTeam: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  critical: vi.fn(),
};

vi.mock("../src/logger.js", () => ({
  RequestLogger: vi.fn().mockImplementation(() => mockLogger),
}));

// ---------------------------------------------------------------------------
// Import handler AFTER mocks are set up
// ---------------------------------------------------------------------------

const { handler } = await import("../src/handler.js");

const dummyContext: Context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: "test",
  functionVersion: "1",
  invokedFunctionArn: "arn:aws:lambda:eu-central-1:123:function:test",
  memoryLimitInMB: "128",
  awsRequestId: "req-1",
  logGroupName: "/aws/lambda/test",
  logStreamName: "stream",
  getRemainingTimeInMillis: () => 30000,
  done: () => {},
  fail: () => {},
  succeed: () => {},
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSqsEvent(snsMessage: unknown) {
  return {
    Records: [{
      messageId: "msg-1",
      receiptHandle: "handle",
      // Real SNS → SQS envelope (raw message delivery disabled).
      body: JSON.stringify({
        Type: "Notification",
        MessageId: "2f649c06-7be9-5fb7-b0c3-ff904c3ec3fa",
        TopicArn: "arn:aws:sns:eu-central-1:123:SES-Email-Adapter-ses-feedback",
        Subject: "Amazon SES Email Event Notification",
        Message: JSON.stringify(snsMessage),
        Timestamp: "2026-12-11T17:40:39.687Z",
        SignatureVersion: "1",
        Signature: "c2lnbmF0dXJl",
        SigningCertURL: "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-example.pem",
        UnsubscribeURL: "https://sns.eu-central-1.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=arn:aws:sns:eu-central-1:123:SES-Email-Adapter-ses-feedback:sub",
      }),
      attributes: {
        ApproximateReceiveCount: "1",
        SentTimestamp: "1797010839717",
        SenderId: "AROAEXAMPLE:AWS-CLOUDCAST",
        ApproximateFirstReceiveTimestamp: "1797010839723",
      } as Record<string, string>,
      messageAttributes: {},
      md5OfBody: "abc",
      eventSource: "aws:sqs",
      eventSourceARN: "arn:aws:sqs:eu-central-1:123:queue",
      awsRegion: "eu-central-1",
    }],
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Handler: SQS/SNS envelope routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("inbound Received notification → routed to processor.processInbound, not delegated", async () => {
    const event = makeSqsEvent({
      notificationType: "Received",
      mail: { messageId: "ses-msg-3", timestamp: "2026-07-11T00:00:00Z", destination: ["dest@example.com"] },
      receipt: {
        recipients: ["dest@example.com"],
        dkimVerdict: { status: "PASS" },
        dmarcVerdict: { status: "PASS" },
        action: { objectKey: "inbound/ses-msg-3" },
      },
    });

    const result = await handler(event, dummyContext);

    expect(mockProcessRecord).toHaveBeenCalledTimes(1);
    expect(mockProcessNotification).not.toHaveBeenCalled();
    expect(result).toEqual({ batchItemFailures: [] });
  });

  it("every inbound email runs the Aurora transaction-scope experiment once, after it is processed", async () => {
    const event = makeSqsEvent({
      notificationType: "Received",
      mail: { messageId: "ses-msg-exp", timestamp: "2026-07-11T00:00:00Z", destination: ["dest@example.com"] },
      receipt: { recipients: ["dest@example.com"], dkimVerdict: { status: "PASS" }, dmarcVerdict: { status: "PASS" }, action: { objectKey: "inbound/ses-msg-exp" } },
    });

    await handler(event, dummyContext);

    expect(mockRunExperiment).toHaveBeenCalledTimes(1);
    expect(mockRunExperiment).toHaveBeenCalledWith();
    expect(mockRunExperiment.mock.invocationCallOrder[0]).toBeGreaterThan(mockProcessRecord.mock.invocationCallOrder[0]!);
  });

  it("every email from an EMX mailbox runs the experiment once, after the EMX inbound worker processed it", async () => {
    const payload = { source: "gmail", providerMessageId: "m-1", emxId: "emx-1", accountId: "acct-1" };
    const event = { Records: [{ ...makeSqsEvent({}).Records[0]!, body: JSON.stringify(payload), messageAttributes: { messageType: { stringValue: "emx_inbound", dataType: "String" } } }] };

    await handler(event, dummyContext);

    expect(mockEmxProcess).toHaveBeenCalledWith(payload, "msg-1", 1);
    expect(mockRunExperiment).toHaveBeenCalledTimes(1);
    expect(mockRunExperiment.mock.invocationCallOrder[0]).toBeGreaterThan(mockEmxProcess.mock.invocationCallOrder[0]!);
  });

  it("an SES feedback notification does not run the experiment", async () => {
    await handler(makeSqsEvent(sesDeliveryEvent()), dummyContext);
    expect(mockRunExperiment).not.toHaveBeenCalled();
  });

  it("routes on receipt.recipients (envelope) not mail.destination (headers) — picks the matched address even when headers list a different To", async () => {
    const event = makeSqsEvent({
      notificationType: "Received",
      // Header To is some unrelated address; the envelope recipient SES matched for us is ours.
      mail: { messageId: "ses-msg-4", timestamp: "2026-07-11T00:00:00Z", destination: ["someone-else@other.com"] },
      receipt: {
        recipients: ["alias@customer.com"],
        dkimVerdict: { status: "PASS" },
        dmarcVerdict: { status: "PASS" },
        action: { objectKey: "inbound/ses-msg-4" },
      },
    });

    await handler(event, dummyContext);

    expect(mockProcessRecord).toHaveBeenCalledTimes(1);
    expect(mockProcessRecord.mock.calls[0]![0]).toMatchObject({ primaryRecipient: "alias@customer.com" });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  // A bounce is a DSN to the envelope sender for the message SES received, so the SES message id
  // and the SMTP MAIL FROM travel with the message from the receipt notification.
  it("carries the SES message id and the envelope MAIL FROM onto the inbound message", async () => {
    const event = makeSqsEvent({
      notificationType: "Received",
      mail: { messageId: "ses-msg-6", timestamp: "2026-07-11T00:00:00Z", destination: ["alias@customer.com"], source: "bounces+123@em.sender.org" },
      receipt: {
        recipients: ["alias@customer.com"],
        dkimVerdict: { status: "PASS" },
        dmarcVerdict: { status: "PASS" },
        action: { objectKey: "inbound/ses-msg-6" },
      },
    });

    await handler(event, dummyContext);

    expect(mockProcessRecord.mock.calls[0]![0]).toMatchObject({ providerMessageId: "ses-msg-6", envelopeSender: "bounces+123@em.sender.org" });
  });

  it("more than one matched recipient on one envelope → logs ERROR naming the ambiguity, still processes the first", async () => {
    const event = makeSqsEvent({
      notificationType: "Received",
      mail: { messageId: "ses-msg-5", timestamp: "2026-07-11T00:00:00Z", destination: ["a@cust-one.com", "b@cust-two.com"] },
      receipt: {
        recipients: ["a@cust-one.com", "b@cust-two.com"],
        dkimVerdict: { status: "PASS" },
        dmarcVerdict: { status: "PASS" },
        action: { objectKey: "inbound/ses-msg-5" },
      },
    });

    await handler(event, dummyContext);

    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    const [, context] = mockLogger.error.mock.calls[0]!;
    expect(context).toMatchObject({
      code: "handler.sqs.multiple_matched_recipients",
      matchedRecipients: ["a@cust-one.com", "b@cust-two.com"],
      primaryRecipient: "a@cust-one.com",
    });
    // Full SES payload attached per logging discipline, not cherry-picked scalars.
    expect(context.ses).toBeDefined();

    // Ambiguous, but we still process the first rather than dropping everything.
    expect(mockProcessRecord).toHaveBeenCalledTimes(1);
    expect(mockProcessRecord.mock.calls[0]![0]).toMatchObject({ primaryRecipient: "a@cust-one.com" });
  });

  it("Received notification missing receipt.action → delegated to sesFeedbackProcessor (structural routing)", async () => {
    const payload = { notificationType: "Received" };
    const event = makeSqsEvent(payload);

    const result = await handler(event, dummyContext);

    expect(mockProcessRecord).not.toHaveBeenCalled();
    expect(mockProcessNotification).toHaveBeenCalledTimes(1);
    expect(mockProcessNotification).toHaveBeenCalledWith(payload);
    expect(result).toEqual({ batchItemFailures: [] });
  });

  // The handler doesn't inspect or enumerate SES event types at all — anything that
  // isn't notificationType: "Received" is unconditionally handed to sesFeedbackProcessor,
  // which is the one place that knows the SES event vocabulary. Covers both the classic
  // `notificationType` shape and the real production `eventType` shape (see Bug 2 above),
  // known-but-unactioned types, and even a made-up type — the handler treats them all
  // identically.
  it.each([
    {
      label: "Delivery (notificationType shape — the original crash)",
      payload: asIdentityNotification(sesDeliveryEvent()) as unknown,
    },
    {
      label: "Bounce (notificationType shape)",
      payload: asIdentityNotification(sesBounceEvent()) as unknown,
    },
    {
      label: "Bounce (real eventType shape from the SESv2 configuration-set destination)",
      payload: sesBounceEvent() as unknown,
    },
    {
      label: "Subscription (a known-but-unactioned SES event type)",
      payload: sesEventOfType("Subscription"),
    },
    {
      label: "a wholly made-up type the handler has never heard of",
      payload: { notificationType: "SomeFutureSesEventType" } as unknown,
    },
  ])("$label → delegated to sesFeedbackProcessor.processNotification, no crash", async ({ payload }) => {
    const event = makeSqsEvent(payload);

    const result = await handler(event, dummyContext);

    expect(mockProcessNotification).toHaveBeenCalledTimes(1);
    expect(mockProcessNotification).toHaveBeenCalledWith(payload);
    expect(mockProcessRecord).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(result).toEqual({ batchItemFailures: [] });
  });
});

// The SES account's bounce-rate alarm publishes to the same SNS topic as SES feedback. A CloudWatch
// alarm notification is told apart by its AlarmArn, which no SES event carries.
describe("Handler: SES reputation alarm on the SES feedback topic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const alarm = (NewStateValue: "ALARM" | "OK") => ({
    AlarmName: "SES-Email-Adapter-ses-bounce-rate",
    AlarmDescription: null,
    AWSAccountId: "342695602194",
    NewStateValue,
    NewStateReason: "Threshold Crossed: 1 datapoint [0.012 (21/12/26 10:00:00)] was greater than or equal to the threshold (0.01).",
    StateChangeTime: "2026-12-21T10:05:00.000+0000",
    Region: "EU (Frankfurt)",
    AlarmArn: "arn:aws:cloudwatch:eu-central-1:342695602194:alarm:SES-Email-Adapter-ses-bounce-rate",
    OldStateValue: NewStateValue === "ALARM" ? "OK" : "ALARM",
    Trigger: { MetricName: "Reputation.BounceRate", Namespace: "AWS/SES", Statistic: "AVERAGE", Period: 3600, EvaluationPeriods: 1, ComparisonOperator: "GreaterThanOrEqualToThreshold", Threshold: 0.01 },
  });

  it.each([
    { state: "ALARM" as const },
    { state: "OK" as const },
  ])("a $state alarm notification is TRACKed with the whole alarm, not handed to the SES feedback processor", async ({ state }) => {
    const payload = alarm(state);
    const result = await handler(makeSqsEvent(payload), dummyContext);
    expect(mockProcessNotification).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.reportToDevTeam).toHaveBeenCalledWith(expect.stringContaining(state), expect.objectContaining({ code: "handler.ses_reputation_alarm", alarm: payload }));
    expect(result).toEqual({ batchItemFailures: [] });
  });
});
