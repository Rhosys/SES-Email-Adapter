import { describe, it, expect, vi } from "vitest";
import { ok, err } from "../../src/errors.js";
import { ForwardingService } from "../../src/forwarding/forwarding-service.js";
import type { IForwardingTargetStore } from "../../src/forwarding/forwarding-service.js";
import type { IEmailSignalStore } from "../../src/database/email-signal-store.js";
import type { EmailService } from "../../src/email/email-service.js";
import type { ForwardingTarget, Signal, Thread } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

vi.mock("../../src/email/template-renderer.js", () => ({
  renderTemplate: vi.fn().mockResolvedValue("<html>verify</html>"),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEmailService(): EmailService {
  return {
    send: vi.fn().mockResolvedValue(ok({ messageId: "ses-msg-001" })),
    sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-msg-002" })),
  } as unknown as EmailService;
}

function makeTarget(): ForwardingTarget {
  return {
    id: "user@example.com",
    accountId: "acct-test",
    target: "user@example.com",
    type: "email",
    status: "pending",
    token: "tok-abc",
    createdAt: "2025-01-01T00:00:00Z",
  };
}

// ---------------------------------------------------------------------------
// sendVerification — permanent SES error
// ---------------------------------------------------------------------------

describe("ForwardingService.sendVerification — permanent SES error", () => {
  it("returns verification_failed error and logs on permanent SES error", async () => {
    const emailService = makeEmailService();
    const logger = createMockLogger();
    vi.mocked(emailService.send as ReturnType<typeof vi.fn>).mockResolvedValueOnce(err({ kind: "permanent_ses_error", errorName: "MessageRejected", httpStatus: 400, message: "Email address is not verified", cause: new Error("test") }));
    const service = new ForwardingService(
      emailService,
      {} as IForwardingTargetStore,
      {} as IEmailSignalStore,
      "mail.test.com",
      logger,
    );

    const result = await service.sendVerification("acct-test", makeTarget());

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe("verification_failed");
      expect(result.error.reason).toContain("MessageRejected");
    }
    expect(logger.calls.some(c => c.method === "error" && c.context?.code === "forwarding.verify_send_permanent")).toBe(true);
  });
});

describe("ForwardingService.sendVerification — the verification link", () => {
  it("opens the site's settings route under /a/, where the token is verified", async () => {
    const { renderTemplate } = await import("../../src/email/template-renderer.js");
    vi.mocked(renderTemplate).mockClear();
    const emailService = { ...makeEmailService(), appBaseUrl: "https://email.rhosys.cloud", appDomain: "email.rhosys.cloud" } as unknown as EmailService;
    const service = new ForwardingService(emailService, {} as IForwardingTargetStore, {} as IEmailSignalStore, "mail.test.com", createMockLogger());

    await service.sendVerification("acct-test", makeTarget());

    expect(vi.mocked(renderTemplate).mock.calls[0]![1]["verifyUrl"]).toBe("https://email.rhosys.cloud/a/settings/email-forwarding?tab=forwarding&verifyAddress=user%40example.com&token=tok-abc&accountId=acct-test");
  });
});

// ---------------------------------------------------------------------------
// forward — original email expired from storage
// ---------------------------------------------------------------------------

describe("ForwardingService.forward — expired original email", () => {
  it("skips the email forward, warns, and returns ok when the original is gone from storage", async () => {
    const emailService = makeEmailService();
    const logger = createMockLogger();
    const target: ForwardingTarget = { ...makeTarget(), status: "verified" };
    const targetStore = { getForwardingTarget: vi.fn().mockResolvedValue(ok(target)) } as unknown as IForwardingTargetStore;
    const emailSignalStore = { getOriginalEmail: vi.fn().mockResolvedValue(ok(null)) } as IEmailSignalStore;
    const service = new ForwardingService(emailService, targetStore, emailSignalStore, "mail.test.com", logger);

    const signal = { id: "sig-1", createdAt: "2019-01-01T00:00:00Z", data: { s3Key: "emails/old.eml" } } as unknown as Signal;
    const thread = { id: "thr-1", accountId: "acct-test" } as unknown as Thread;

    const result = await service.forward(target.id, signal, thread);

    expect(result.isOk()).toBe(true);
    expect(emailSignalStore.getOriginalEmail).toHaveBeenCalledWith("emails/old.eml");
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "forwarding.original_email_expired")).toBe(true);
  });
});
