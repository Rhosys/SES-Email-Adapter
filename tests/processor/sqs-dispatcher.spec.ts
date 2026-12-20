import { describe, it, expect, vi } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import { SqsDispatcher } from "../../src/processor/sqs-dispatcher.js";
import { SignalQueue } from "../../src/messaging/signal-queue.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const PAYLOAD = { accountId: "acct-1", providerMessageId: "ses-1", recipient: "user@example.com", senderETLD1: "sender.org", status: "report_violation" as const, receivedAt: "2026-12-01T00:00:00.000Z" };

describe("SqsDispatcher.sendReportDSNFailure", () => {
  it("sends the payload to the report-dsn-failure queue", async () => {
    const logger = createMockLogger();
    const signalQueue = new SignalQueue(logger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(ok(undefined));
    const result = await new SqsDispatcher(signalQueue, logger).sendReportDSNFailure(PAYLOAD);

    expect(result.isOk()).toBe(true);
    expect(signalQueue.sendToReportDSNFailureQueue).toHaveBeenCalledWith(PAYLOAD);
  });

  it("returns the queue failure", async () => {
    const logger = createMockLogger();
    const signalQueue = new SignalQueue(logger);
    vi.spyOn(signalQueue, "sendToReportDSNFailureQueue").mockResolvedValue(err(dbError("sqs down")));
    const result = await new SqsDispatcher(signalQueue, logger).sendReportDSNFailure(PAYLOAD);

    expect(result.isErr()).toBe(true);
  });
});
