import { describe, it, expect, vi } from "vitest";

const { sqsSend } = vi.hoisted(() => {
  process.env["REPORT_DSN_FAILURE_QUEUE_URL"] = "https://sqs.eu-central-1.amazonaws.com/123456789012/report-dsn-failure";
  return { sqsSend: vi.fn() };
});

vi.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: vi.fn().mockImplementation(() => ({ send: sqsSend })),
  SendMessageCommand: vi.fn().mockImplementation((input: unknown) => ({ input })),
  SendMessageBatchCommand: vi.fn().mockImplementation((input: unknown) => ({ input })),
}));

import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const PAYLOAD = { accountId: "acct-1", providerMessageId: "ses-1", recipient: "user@example.com", senderETLD1: "sender.org", status: "block_reject" as const, receivedAt: "2026-12-01T00:00:00.000Z" };

describe("SignalQueue.sendToReportDSNFailureQueue", () => {
  it("sends to the dedicated report-dsn-failure queue with its message type", async () => {
    sqsSend.mockResolvedValueOnce({});
    const result = await new SignalQueue(createMockLogger()).sendToReportDSNFailureQueue(PAYLOAD);

    expect(result.isOk()).toBe(true);
    expect(sqsSend).toHaveBeenCalledWith({ input: {
      QueueUrl: "https://sqs.eu-central-1.amazonaws.com/123456789012/report-dsn-failure",
      MessageBody: JSON.stringify(PAYLOAD),
      MessageAttributes: { messageType: { DataType: "String", StringValue: "report_dsn_failure_to_envelope_sender" } },
    } });
  });

  it("returns the SQS failure", async () => {
    sqsSend.mockRejectedValueOnce(new Error("sqs down"));
    const result = await new SignalQueue(createMockLogger()).sendToReportDSNFailureQueue(PAYLOAD);

    expect(result.isErr()).toBe(true);
  });
});
