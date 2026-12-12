import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Context } from "aws-lambda";
import { ok, err, dbError } from "../src/errors.js";

// Env vars required by handler.ts at module load time
process.env["MAIL_DOMAIN"] = "platform.email.rhosys.cloud";
process.env["SES_CONFIGURATION_SET_ARN"] = "arn:aws:ses:eu-west-1:123456789012:configuration-set/test-config-set";

// ---------------------------------------------------------------------------
// Mock heavy dependencies so the handler module can load without real AWS SDK
// ---------------------------------------------------------------------------

const mockSavedStateProcess = vi.fn();

vi.mock("../src/processor/thread-saved-state-worker.js", () => ({
  ThreadSavedStateWorker: vi.fn().mockImplementation(() => ({
    process: mockSavedStateProcess,
  })),
}));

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

vi.mock("../src/processor/incoming-email-processor.js", () => ({
  IncomingEmailProcessor: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/processor/sqs-dispatcher.js", () => ({
  SqsDispatcherImpl: vi.fn().mockImplementation(() => ({})),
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
    getSignalById: vi.fn(),
    getSignalByMessageId: vi.fn(),
    saveSignal: vi.fn(),
    updateSignalSendStatus: vi.fn(),
    getArc: vi.fn(),
    updateArc: vi.fn(),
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

vi.mock("../src/notifier/ses-feedback-processor.js", () => ({
  SesFeedbackProcessor: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/jobs/domain-health-job.js", () => ({
  DomainHealthJob: vi.fn().mockImplementation(() => ({ run: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock("../src/embedding/embedding-generator.js", () => ({
  BedrockEmbeddingGenerator: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/database/thread-matcher.js", () => ({
  createSearchDatabase: () => ({ upsertEmbedding: vi.fn().mockResolvedValue({ isOk: () => true, value: undefined }) }),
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
  track: vi.fn(),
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

function makeSqsRecord(body: unknown, messageType?: string) {
  return {
    messageId: "msg-saved-state-1",
    receiptHandle: "handle",
    body: JSON.stringify(body),
    attributes: { ApproximateReceiveCount: "1" } as Record<string, string>,
    messageAttributes: messageType
      ? { messageType: { stringValue: messageType, dataType: "String" } }
      : {},
    md5OfBody: "abc",
    eventSource: "aws:sqs" as const,
    eventSourceARN: "arn:aws:sqs:eu-central-1:123:signals",
    awsRegion: "eu-central-1",
  };
}

function makeSqsEvent(records: ReturnType<typeof makeSqsRecord>[]) {
  return { Records: records };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Handler: thread_saved_state SQS routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([true, false])("routes messageType thread_saved_state (saved: %s) to ThreadSavedStateWorker.process()", async (saved) => {
    const body = { accountId: "acc-123", threadId: "arc-789", saved };
    mockSavedStateProcess.mockResolvedValue(ok(undefined));

    const result = await handler(makeSqsEvent([makeSqsRecord(body, "thread_saved_state")]), dummyContext) as { batchItemFailures: Array<{ itemIdentifier: string }> };

    expect(mockSavedStateProcess).toHaveBeenCalledOnce();
    expect(mockSavedStateProcess).toHaveBeenCalledWith(body);
    expect(result.batchItemFailures).toHaveLength(0);
  });

  it.each([
    ["missing threadId", { accountId: "acc-123", saved: true }],
    ["missing accountId", { threadId: "arc-789", saved: true }],
    ["missing saved", { accountId: "acc-123", threadId: "arc-789" }],
    ["saved is not a boolean", { accountId: "acc-123", threadId: "arc-789", saved: "yes" }],
  ])("malformed body (%s) is discarded without a retry", async (_label, body) => {
    const result = await handler(makeSqsEvent([makeSqsRecord(body, "thread_saved_state")]), dummyContext) as { batchItemFailures: Array<{ itemIdentifier: string }> };

    expect(mockSavedStateProcess).not.toHaveBeenCalled();
    expect(result.batchItemFailures).toHaveLength(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("Malformed thread_saved_state"),
      expect.objectContaining({ code: "handler.sqs.malformed_thread_saved_state" }),
    );
  });

  it("a worker error adds the message to batchItemFailures for retry", async () => {
    mockSavedStateProcess.mockResolvedValue(err(dbError("DynamoDB timeout")));

    const result = await handler(makeSqsEvent([makeSqsRecord({ accountId: "acc-123", threadId: "arc-789", saved: true }, "thread_saved_state")]), dummyContext) as { batchItemFailures: Array<{ itemIdentifier: string }> };

    expect(mockSavedStateProcess).toHaveBeenCalledOnce();
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0]!.itemIdentifier).toBe("msg-saved-state-1");
  });
});
