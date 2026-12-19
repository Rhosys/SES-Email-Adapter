import { describe, it, expect, vi, beforeEach } from "vitest";
import { ok } from "../src/errors.js";
import { SesFeedbackProcessor } from "../src/notifier/ses-feedback-processor.js";
import type { FeedbackSignalStore } from "../src/notifier/ses-feedback-processor.js";
import type { ProcessingDatabase } from "../src/database/processing-database.js";
import type { AccountDatabase } from "../src/database/account-database.js";
import type { DeliverabilitySignalData, Signal } from "../src/types/index.js";
import { createMockLogger } from "./helpers/mock-logger.js";
import type { MessageTag } from "@aws-sdk/client-sesv2";
import { sesBounceEvent } from "./fixtures/ses-feedback.js";
import { TAG_ACCOUNT_ID, TAG_TYPE, TAG_SIGNAL_ID, TAG_THREAD_ID } from "../src/email/ses-tags.js";

const tag = (Name: string, Value: string): MessageTag => ({ Name, Value });
const USER_SEND_TAGS = [tag(TAG_TYPE, "draft-send"), tag(TAG_ACCOUNT_ID, "acct-001"), tag(TAG_SIGNAL_ID, "sgn-signal001"), tag(TAG_THREAD_ID, "arc-001")];

function makeSentSignal(): Signal {
  return {
    id: "sgn-signal001",
    signalLookupId: "sgn-signal001",
    threadId: "arc-001",
    accountId: "acct-001",
    source: "user",
    type: "email",
    status: "sent",
    createdAt: "2024-06-01T12:00:00.000Z",
    data: {
      sesMessageId: "ses-msg-abc",
      from: { address: "me@example.com" },
      to: [{ address: "recipient@example.com" }],
      cc: [],
      subject: "Hello",
      textBody: "Hi there",
      attachments: [],
      headers: {},
      recipientAddress: "me@example.com",
      workflow: "conversation",
      workflowData: { workflow: "conversation", isReply: false, sentiment: "neutral", requiresReply: false },
      tags: [],
      summary: "",
      s3Key: "",
      receivedAt: "2024-06-01T12:00:00.000Z",
    },
  } as unknown as Signal;
}

function userSendBounce(bounceType: "Permanent" | "Transient" | "Undetermined", bounceSubType: string, status = "5.1.1") {
  return sesBounceEvent({
    source: "me@example.com",
    messageTags: USER_SEND_TAGS,
    bounceType,
    bounceSubType,
    bouncedRecipients: [{ emailAddress: "recipient@example.com", status }],
  });
}

describe("SesFeedbackProcessor — bounce subtype handling", () => {
  let processingDb: ProcessingDatabase;
  let signalStore: FeedbackSignalStore;
  let logger: ReturnType<typeof createMockLogger>;
  let processor: SesFeedbackProcessor;

  beforeEach(() => {
    processingDb = {
      suppressAddress: vi.fn().mockResolvedValue(ok({ bounceCount: 1 })),
    } as unknown as ProcessingDatabase;
    signalStore = {
      getSignalById: vi.fn().mockResolvedValue(ok(makeSentSignal())),
      saveSignal: vi.fn().mockResolvedValue(ok(undefined)),
      updateSignalSendStatus: vi.fn().mockResolvedValue(ok(makeSentSignal())),
    };
    logger = createMockLogger();
    processor = new SesFeedbackProcessor(processingDb, { disableRulesForwardingTo: vi.fn().mockResolvedValue(ok([])) } as unknown as AccountDatabase, logger, signalStore);
  });

  function findLog(code: string) {
    return logger.calls.find(c => c.context?.code === code);
  }

  describe("Transient/AutoReply", () => {
    it("logs at info with the subtype in the message", async () => {
      await processor.processNotification(userSendBounce("Transient", "AutoReply", "4.0.0"));

      const log = findLog("feedback.bounce_auto_reply");
      expect(log?.method).toBe("info");
      expect(log?.message).toContain("Transient/AutoReply");
    });

    it("does not suppress the recipient, surface a deliverability signal, or log above info", async () => {
      const result = await processor.processNotification(userSendBounce("Transient", "AutoReply", "4.0.0"));

      expect(result.isOk()).toBe(true);
      expect(processingDb.suppressAddress).not.toHaveBeenCalled();
      expect(signalStore.saveSignal).not.toHaveBeenCalled();
      expect(logger.calls.filter(c => c.method !== "info")).toEqual([]);
    });
  });

  describe.each(["MessageTooLarge", "ContentRejected", "AttachmentRejected"])("Transient/%s", (subType) => {
    it("reports to the dev team with the subtype in the message", async () => {
      await processor.processNotification(userSendBounce("Transient", subType, "5.2.3"));

      const log = findLog("feedback.bounce_message_content_problem");
      expect(log?.method).toBe("track");
      expect(log?.message).toContain(`Transient/${subType}`);
    });

    it("does not suppress the recipient because the address itself is fine", async () => {
      await processor.processNotification(userSendBounce("Transient", subType, "5.2.3"));

      expect(processingDb.suppressAddress).not.toHaveBeenCalled();
    });

    it("surfaces a deliverability signal whose reason is the subtype", async () => {
      await processor.processNotification(userSendBounce("Transient", subType, "5.2.3"));

      expect(signalStore.saveSignal).toHaveBeenCalledTimes(1);
      const data = vi.mocked(signalStore.saveSignal).mock.calls[0]![0].data as unknown as DeliverabilitySignalData;
      expect(data.bouncedRecipients).toEqual([{ address: "recipient@example.com", bounceType: "transient", reason: subType }]);
    });
  });

  describe("Permanent/EmailValidationSuppressed", () => {
    it("logs a warn with the subtype in the message", async () => {
      await processor.processNotification(userSendBounce("Permanent", "EmailValidationSuppressed"));

      const log = findLog("feedback.bounce_email_validation_suppressed");
      expect(log?.method).toBe("warn");
      expect(log?.message).toContain("Permanent/EmailValidationSuppressed");
    });

    it("does not write a hard-bounce suppression because the address never bounced", async () => {
      await processor.processNotification(userSendBounce("Permanent", "EmailValidationSuppressed"));

      expect(processingDb.suppressAddress).not.toHaveBeenCalled();
    });

    it("still surfaces the failed send to the user", async () => {
      await processor.processNotification(userSendBounce("Permanent", "EmailValidationSuppressed"));

      expect(signalStore.saveSignal).toHaveBeenCalledTimes(1);
    });
  });

  describe("Permanent/Suppressed", () => {
    it("reports to the dev team because our own suppression check should have blocked the send", async () => {
      await processor.processNotification(userSendBounce("Permanent", "Suppressed"));

      const log = findLog("feedback.bounce_sent_to_ses_suppressed_address");
      expect(log?.method).toBe("track");
      expect(log?.message).toContain("Permanent/Suppressed");
    });

    it("still records our own suppression so the next send is blocked before SES", async () => {
      await processor.processNotification(userSendBounce("Permanent", "Suppressed"));

      expect(processingDb.suppressAddress).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(["OnAccountSuppressionList", "OnTenantSuppressionList"])("Permanent/%s", (subType) => {
    it("logs at info with the subtype in the message, because nothing needs a developer", async () => {
      await processor.processNotification(userSendBounce("Permanent", subType));

      const log = findLog("feedback.bounce_on_ses_suppression_list");
      expect(log?.method).toBe("info");
      expect(log?.message).toContain(`Permanent/${subType}`);
      expect(logger.calls.filter(c => c.method !== "info")).toEqual([]);
    });

    it("records our own suppression so the two lists converge", async () => {
      await processor.processNotification(userSendBounce("Permanent", subType));

      expect(processingDb.suppressAddress).toHaveBeenCalledTimes(1);
    });

    it("still surfaces the failed send to the user", async () => {
      await processor.processNotification(userSendBounce("Permanent", subType));

      expect(signalStore.saveSignal).toHaveBeenCalledTimes(1);
    });
  });

  describe("Permanent/NoEmail", () => {
    it("logs an error with the subtype in the message", async () => {
      await processor.processNotification(userSendBounce("Permanent", "NoEmail"));

      const log = findLog("feedback.bounce_no_email");
      expect(log?.method).toBe("error");
      expect(log?.message).toContain("Permanent/NoEmail");
    });

    it("does not suppress addresses SES could not extract from the bounce", async () => {
      await processor.processNotification(userSendBounce("Permanent", "NoEmail"));

      expect(processingDb.suppressAddress).not.toHaveBeenCalled();
    });
  });

  describe("Undetermined/Undetermined", () => {
    it("logs a warn with levelThreshold 1 and the subtype in the message", async () => {
      await processor.processNotification(userSendBounce("Undetermined", "Undetermined", "4.4.7"));

      const log = findLog("feedback.bounce_undetermined");
      expect(log?.method).toBe("warn");
      expect(log?.message).toContain("Undetermined/Undetermined");
      expect(log?.context?.levelThreshold).toBe(1);
    });

    it("keeps the soft-bounce suppression", async () => {
      await processor.processNotification(userSendBounce("Undetermined", "Undetermined", "4.4.7"));

      expect(processingDb.suppressAddress).toHaveBeenCalledTimes(1);
      const entry = vi.mocked(processingDb.suppressAddress).mock.calls[0]![0];
      expect(entry.reason).toBe("soft_bounce");
      expect(entry.ttl).toBeGreaterThan(0);
    });
  });

  describe("subtypes without a dedicated policy", () => {
    it("keeps suppressing a Permanent/General bounce", async () => {
      await processor.processNotification(userSendBounce("Permanent", "General"));

      expect(processingDb.suppressAddress).toHaveBeenCalledTimes(1);
      expect(findLog("feedback.bounce")?.message).toContain("Permanent/General");
    });
  });
});
