import { describe, it, expect, vi } from "vitest";
import { CalendarForwarder } from "../../../src/processor/calendar/calendar-forwarder.js";
import type { ForwardInviteOpts } from "../../../src/processor/calendar/calendar-forwarder.js";
import type { EmailService } from "../../../src/email/email-service.js";
import type { CalendarMeetingData } from "../../../src/types/calendar.js";
import type { Signal } from "../../../src/types/index.js";
import type { Logger } from "../../../src/logger.js";
import { ok, err } from "../../../src/errors.js";
import { createMockLogger } from "../../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Injected deterministic HMAC generator — no real KMS.
// ---------------------------------------------------------------------------

import { makeHmacGeneratorFake } from "../../helpers/hmac-generator-fake.js";
import { originalCalendar } from "../../helpers/original-calendar.js";
import { mimeCalendarPart, mimeLeafParts, mimeTopHeaders } from "../../helpers/mime.js";
import type { AccountDatabase } from "../../../src/database/account-database.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLogger(): Logger {
  return {
    startInvocation: vi.fn(),
    getInvocationId: vi.fn(() => "inv-001"),
    trackPoint: vi.fn(),
    info: vi.fn(),
    reportToDevTeam: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    critical: vi.fn(),
  } as unknown as Logger;
}

const PLATFORM_TENANT = "platform-tenant";

const PLATFORM_FROM = "invites@platform.email.rhosys.cloud";

function makeEmailService(overrides: Partial<EmailService> = {}): EmailService {
  return {
    send: vi.fn(),
    sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-msg-001" })),
    platformTenant: PLATFORM_TENANT,
    platformFrom: PLATFORM_FROM,
    ...overrides,
  } as unknown as EmailService;
}

/** Decode a raw MIME message's body and headers for assertions. */
function parseRawSend(emailService: EmailService): { headerBlock: string; icsContent: string } {
  const rawData: Uint8Array = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0].rawData;
  const calendarPart = mimeCalendarPart(rawData);
  // Top-level headers plus the calendar part's own headers, so assertions on either keep working.
  return { headerBlock: `${mimeTopHeaders(rawData)}\r\n${calendarPart.headers}`, icsContent: calendarPart.body };
}

function makeCalendarSignal(method: string): Signal<CalendarMeetingData> {
  return {
    id: "sgn-cal-001",
    signalLookupId: "cal-alice@example.com-uid-123",
    accountId: "acc-abc123",
    threadId: "arc-def456",
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: "2025-03-15T09:00:00Z",
    data: {
      title: "Team Standup",
      startTime: "2025-03-15T10:00:00Z",
      endTime: "2025-03-15T11:00:00Z",
      organizer: "alice@example.com",
      organizerCn: "Alice Smith",
      attendees: [],
      veventUid: "uid-123",
      originalVeventUid: "uid-123",
      method,
      sequence: 1,
      linkedSignalId: "sgn-email-001",
      original: originalCalendar(),
    },
  } as Signal<CalendarMeetingData>;
}

function makeForwarder(emailService?: EmailService): CalendarForwarder {
  return new CalendarForwarder({
    emailService: emailService ?? makeEmailService(),
    serviceDomain: "platform.email.rhosys.cloud",
    hmac: makeHmacGeneratorFake(),
  });
}

function makeOpts(overrides: Partial<ForwardInviteOpts> = {}): ForwardInviteOpts {
  return {
    calendarSignal: makeCalendarSignal("REQUEST"),
    calendarForwardingAddress: "user@gmail.com",
    accountId: "acc-abc123",
    threadId: "arc-def456",
    aliasAddress: "alias@domain.com",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Property 8: All calendar methods are forwarded without filtering
// Validates: Requirements 10.7
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — all METHOD values forwarded", () => {
  it.each([
    { method: "REQUEST", reason: "standard invite forwarded" },
    { method: "CANCEL", reason: "cancellation forwarded" },
    { method: "COUNTER", reason: "counter-proposal forwarded" },
    { method: "REPLY", reason: "reply forwarded" },
    { method: "ADD", reason: "add forwarded" },
  ])("$reason (METHOD=$method)", async ({ method }) => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const opts = makeOpts({ calendarSignal: makeCalendarSignal(method) });
    const logger = makeLogger();

    const result = await forwarder.forwardInvite(opts, logger);

    expect(result.isOk()).toBe(true);
    expect(emailService.sendRaw).toHaveBeenCalledTimes(1);
    // The invite goes out as a text/calendar part carrying the METHOD — never text/plain.
    const { headerBlock } = parseRawSend(emailService);
    expect(headerBlock).toContain(`Content-Type: text/calendar; method=${method}; charset=UTF-8`);
  });
});

// ---------------------------------------------------------------------------
// Verify X-Numaeel-Calendar-Signal-Id header inclusion
// Validates: Requirements 10.9
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — X-Numaeel-Calendar-Signal-Id header", () => {
  it("includes the calendar signal ID as a header on the forwarded email", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const signal = makeCalendarSignal("REQUEST");
    const opts = makeOpts({ calendarSignal: signal });
    const logger = makeLogger();

    await forwarder.forwardInvite(opts, logger);

    // The signal ID rides as a MIME header inside the raw message so it survives to the recipient,
    // and is mirrored as an SES tag for feedback correlation.
    const { headerBlock } = parseRawSend(emailService);
    expect(headerBlock).toContain("X-Numaeel-Calendar-Signal-Id: sgn-cal-001");
    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const signalIdTag = sendCall.tags.find(
      (t: { Name: string; Value: string }) => t.Name === "X-Numaeel-Calendar-Signal-Id",
    );
    expect(signalIdTag).toBeDefined();
    expect(signalIdTag.Value).toBe("sgn-cal-001");
  });
});

// ---------------------------------------------------------------------------
// Verify no-op when calendarForwardingAddress missing
// Validates: Requirements 10.7 (no-op path)
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — no-op when calendarForwardingAddress missing", () => {
  it("does not send email and returns ok when calendarForwardingAddress is empty string", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const opts = makeOpts({ calendarForwardingAddress: "" });
    const logger = makeLogger();

    const result = await forwarder.forwardInvite(opts, logger);

    expect(result.isOk()).toBe(true);
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(logger.reportToDevTeam).toHaveBeenCalledWith(
      expect.stringContaining("no calendarForwardingAddress"),
      expect.objectContaining({ code: "processor.calendar_forwarder.no_forwarding_address" }),
    );
  });
});


// ---------------------------------------------------------------------------
// Sender identity: forwarded invites are sent under the PLATFORM tenant
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — sends under the platform tenant", () => {
  it("sends under the platform tenant, not the customer account, so concentrating all sends on the platform domain builds our sending-domain reputation instead of fragmenting it across unverified customer domains", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    // Customer account on the opts — the send must NOT use this as the SES tenant.
    const opts = makeOpts({ accountId: "acc-abc123" });
    const logger = makeLogger();

    const result = await forwarder.forwardInvite(opts, logger);

    expect(result.isOk()).toBe(true);
    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.accountId).toBe(PLATFORM_TENANT);
    expect(sendCall.accountId).not.toBe("acc-abc123");
    // The From is the proxy organizer address (a platform subdomain), not the platform sender.
    expect(sendCall.fromSender).not.toBe(PLATFORM_FROM);
  });
});

describe("CalendarForwarder.forwardInvite — proxy organizer address", () => {
  // WHY: identity rides the HMAC proxy UID, so the address only routes. The alias local part
  // keeps it readable, and using it as both ORGANIZER and From shows one sender everywhere.
  const PROXY = "alias@acc-abc123.platform.email.rhosys.cloud";

  it("uses {aliasLocalPart}@{accountId}.{serviceDomain} as ORGANIZER and From, named after the organizer", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);

    await forwarder.forwardInvite(makeOpts(), makeLogger());

    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.fromSender).toBe(`"Alice Smith via alias@domain.com" <${PROXY}>`);
    const { headerBlock, icsContent } = parseRawSend(emailService);
    expect(headerBlock).toContain(`From: "Alice Smith via alias@domain.com" <${PROXY}>`);
    const organizerLine = icsContent.replace(/\r\n[ \t]/g, "").split("\r\n").find(l => l.startsWith("ORGANIZER"));
    expect(organizerLine).toMatch(/CN="?Alice Smith"?/);
    expect(organizerLine).toContain(`:mailto:${PROXY}`);
  });

  it("falls back to the organizer's email address as the display name when it has no name", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const signal = makeCalendarSignal("REQUEST");
    delete signal.data.organizerCn;

    await forwarder.forwardInvite(makeOpts({ calendarSignal: signal }), makeLogger());

    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.fromSender).toBe(`"alice@example.com via alias@domain.com" <${PROXY}>`);
  });
});

// ---------------------------------------------------------------------------
// Permanent SES error handling
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — permanent SES error", () => {
  it("returns ok and logs WARN on permanent SES error — no retry", async () => {
    const emailService = makeEmailService();
    vi.mocked(emailService.sendRaw as ReturnType<typeof vi.fn>).mockResolvedValueOnce(err({ kind: "permanent_ses_error", errorName: "MessageRejected", httpStatus: 400, message: "Email address is not verified", cause: new Error("test") }));
    const forwarder = makeForwarder(emailService);
    const opts = makeOpts();
    const logger = createMockLogger();

    const result = await forwarder.forwardInvite(opts, logger);

    expect(result.isOk()).toBe(true);
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "calendar_forwarder.send_permanent")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// sendReply — the universal backstop that lives in the forwarder (RSVP *eligibility* — is
// this a rsvpable REQUEST, is the event cancelled — is enforced at the call site, since the
// relay path legitimately carries a REPLY-method source). The one gate here: a reply with no
// organizer has nowhere to go, so it is dropped with ERROR without building a MIME or calling
// SES. A normal reply with an organizer is sent.
// ---------------------------------------------------------------------------

function makeReplyCalendarData(overrides: Partial<CalendarMeetingData> = {}): CalendarMeetingData {
  return {
    title: "Reservation at tibits Winterthur",
    startTime: "2026-09-25T12:15:00Z",
    organizer: "organizer@example.com",
    attendees: [],
    veventUid: "6aa3dd28a1eae",
    originalVeventUid: "6aa3dd28a1eae",
    method: "REQUEST",
    sequence: 0,
    linkedSignalId: "sgn-email-001",
    original: originalCalendar(),
    ...overrides,
  };
}

describe("CalendarForwarder.sendRsvpToOrganizer — eligibility validation", () => {
  it("drops a cancelled invite with INFO and never calls SES", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const logger = createMockLogger();

    const result = await forwarder.sendRsvpToOrganizer({
      decision: "accepted",
      originalCalendarMeetingInvite: makeReplyCalendarData({ method: "REQUEST", organizer: "organizer@example.com" }),
      cancelled: true,
      aliasAddress: "alias@customer.com",
      fromAddress: "alias@customer.com",
      accountId: "acc-abc123",
      calendarSignalId: "sgn-cal-1",
      threadId: "thr-1",
    }, logger);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().messageId).toBe("");
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "info" && c.context?.code === "rsvp.invite_cancelled")).toBe(true);
  });

  it("drops a non-REQUEST (PUBLISH) invite with INFO and never calls SES", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const logger = createMockLogger();

    const result = await forwarder.sendRsvpToOrganizer({
      decision: "accepted",
      originalCalendarMeetingInvite: makeReplyCalendarData({ method: "PUBLISH", organizer: "" }),
      cancelled: false,
      aliasAddress: "alias@customer.com",
      fromAddress: "alias@customer.com",
      accountId: "acc-abc123",
      calendarSignalId: "sgn-cal-1",
      threadId: "thr-1",
    }, logger);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().messageId).toBe("");
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "info" && c.context?.code === "rsvp.not_rsvpable_method")).toBe(true);
  });

  it("drops a REQUEST with an empty organizer with ERROR and never calls SES", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const logger = createMockLogger();

    const result = await forwarder.sendRsvpToOrganizer({
      decision: "accepted",
      originalCalendarMeetingInvite: makeReplyCalendarData({ method: "REQUEST", organizer: "" }),
      cancelled: false,
      aliasAddress: "alias@customer.com",
      fromAddress: "alias@customer.com",
      accountId: "acc-abc123",
      calendarSignalId: "sgn-cal-1",
      threadId: "thr-1",
    }, logger);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().messageId).toBe("");
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "error" && c.context?.code === "rsvp.no_organizer_address")).toBe(true);
  });

  it("sends normally for a non-cancelled REQUEST with an organizer", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);
    const logger = createMockLogger();

    const result = await forwarder.sendRsvpToOrganizer({
      decision: "accepted",
      originalCalendarMeetingInvite: makeReplyCalendarData({ method: "REQUEST", organizer: "organizer@example.com" }),
      cancelled: false,
      aliasAddress: "alias@customer.com",
      fromAddress: "alias@customer.com",
      accountId: "acc-abc123",
      calendarSignalId: "sgn-cal-1",
      threadId: "thr-1",
    }, logger);

    expect(result.isOk()).toBe(true);
    expect(emailService.sendRaw).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Forward sender identity + human-readable body
// ---------------------------------------------------------------------------

describe("CalendarForwarder.forwardInvite — sender identity", () => {
  const PROXY = "alias@acc-abc123.platform.email.rhosys.cloud";
  function forwarderWithDomain(emailService: EmailService, domain: { senderSetupComplete: boolean } | null) {
    const getDomainByName = vi.fn().mockResolvedValue(ok(domain));
    const forwarder = new CalendarForwarder({
      emailService,
      serviceDomain: "platform.email.rhosys.cloud",
      hmac: makeHmacGeneratorFake(),
      accountDb: { getDomainByName } as unknown as AccountDatabase,
    });
    return { forwarder, getDomainByName };
  }

  it("sends as the alias under the customer tenant when the alias domain is verified for sending", async () => {
    const emailService = makeEmailService();
    const { forwarder, getDomainByName } = forwarderWithDomain(emailService, { senderSetupComplete: true });

    await forwarder.forwardInvite(makeOpts(), makeLogger());

    expect(getDomainByName).toHaveBeenCalledWith("acc-abc123", "domain.com");
    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.fromSender).toBe(`"Alice Smith via alias@domain.com" <alias@domain.com>`);
    expect(sendCall.accountId).toBe("acc-abc123");
    // The ORGANIZER stays the proxy address so RSVPs still route back to us.
    expect(parseRawSend(emailService).icsContent.replace(/\r\n[ \t]/g, "")).toContain(`mailto:${PROXY}`);
  });

  it.each([
    { name: "domain not verified for sending", domain: { senderSetupComplete: false } },
    { name: "alias on a domain the account does not own (platform alias)", domain: null },
  ])("falls back to the platform proxy address when $name", async ({ domain }) => {
    const emailService = makeEmailService();
    const { forwarder } = forwarderWithDomain(emailService, domain);

    await forwarder.forwardInvite(makeOpts(), makeLogger());

    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.fromSender).toBe(`"Alice Smith via alias@domain.com" <${PROXY}>`);
    expect(sendCall.accountId).toBe(PLATFORM_TENANT);
  });

  it("returns the error (so the forward is retried) when the domain lookup fails", async () => {
    const emailService = makeEmailService();
    const forwarder = new CalendarForwarder({
      emailService,
      serviceDomain: "platform.email.rhosys.cloud",
      hmac: makeHmacGeneratorFake(),
      accountDb: { getDomainByName: vi.fn().mockResolvedValue(err({ kind: "db_error", message: "boom" })) } as unknown as AccountDatabase,
    });

    const result = await forwarder.forwardInvite(makeOpts(), makeLogger());

    expect(result.isErr()).toBe(true);
    expect(emailService.sendRaw).not.toHaveBeenCalled();
  });
});

describe("CalendarForwarder.forwardInvite — human-readable body", () => {
  function sentParts(emailService: EmailService) {
    const rawData: Uint8Array = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0].rawData;
    return { top: mimeTopHeaders(rawData), parts: mimeLeafParts(rawData) };
  }

  it("carries a text body, the rendered HTML, the calendar part and an invite.ics attachment", async () => {
    const emailService = makeEmailService();
    const renderTemplate = vi.fn().mockResolvedValue("<html>card</html>");
    const forwarder = new CalendarForwarder({ emailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake(), renderTemplate });
    const signal = makeCalendarSignal("REQUEST");
    signal.data.location = "Rämistrasse 101, Zürich";
    signal.data.url = "https://www.meetup.com/rust-zurich/events/1/";

    await forwarder.forwardInvite(makeOpts({ calendarSignal: signal, timezone: "Europe/Zurich" }), makeLogger());

    const { top, parts } = sentParts(emailService);
    expect(top).toContain("Subject: Invitation: Team Standup");
    expect(top).toContain("Content-Type: multipart/mixed");
    const text = parts.find((p) => p.headers.includes("text/plain"))!.body;
    expect(text).toContain("When: Sat, Mar 15, 2025, 11:00 AM – 12:00 PM (Europe/Zurich)");
    expect(text).toContain("Where: Rämistrasse 101, Zürich");
    expect(text).toContain("Organizer: Alice Smith");
    expect(text).toContain("alias alias@domain.com");
    expect(parts.find((p) => p.headers.includes("text/html"))!.body).toBe("<html>card</html>");
    expect(parts.find((p) => p.headers.includes("text/calendar; method=REQUEST"))!.body).toContain("BEGIN:VCALENDAR");
    expect(parts.find((p) => p.headers.includes('filename="invite.ics"'))!.body).toContain("BEGIN:VCALENDAR");
    expect(renderTemplate).toHaveBeenCalledWith("calendar-invite", expect.objectContaining({
      title: "Team Standup",
      url: "https://www.meetup.com/rust-zurich/events/1/",
      aliasAddress: "alias@domain.com",
      cancelled: false,
    }));
  });

  it("says it is a calendar invite forwarded by Numaeel, linking to the thread in the product", async () => {
    const emailService = makeEmailService({ appBaseUrl: "https://email.rhosys.cloud" } as Partial<EmailService>);
    const renderTemplate = vi.fn().mockResolvedValue("<html/>");
    const forwarder = new CalendarForwarder({ emailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake(), renderTemplate });

    await forwarder.forwardInvite(makeOpts({ threadId: "arc-def456" }), makeLogger());

    expect(renderTemplate).toHaveBeenCalledWith("calendar-invite", expect.objectContaining({ threadUrl: "https://email.rhosys.cloud/a/threads/arc-def456" }));
    const text = sentParts(emailService).parts.find((p) => p.headers.includes("text/plain"))!.body;
    expect(text.startsWith("Calendar invite forwarded by Numaeel: https://email.rhosys.cloud/a/threads/arc-def456\n")).toBe(true);
  });

  it("never links a non-http(s) event URL", async () => {
    const emailService = makeEmailService();
    const renderTemplate = vi.fn().mockResolvedValue("<html/>");
    const forwarder = new CalendarForwarder({ emailService, serviceDomain: "platform.email.rhosys.cloud", hmac: makeHmacGeneratorFake(), renderTemplate });
    const signal = makeCalendarSignal("REQUEST");
    signal.data.url = "javascript:alert(1)";

    await forwarder.forwardInvite(makeOpts({ calendarSignal: signal }), makeLogger());

    expect(renderTemplate.mock.calls[0]![1].url).toBeUndefined();
    expect(sentParts(emailService).parts.find((p) => p.headers.includes("text/plain"))!.body).not.toContain("javascript:");
  });

  it("marks a cancellation in the subject and body", async () => {
    const emailService = makeEmailService();
    const forwarder = makeForwarder(emailService);

    await forwarder.forwardInvite(makeOpts({ calendarSignal: makeCalendarSignal("CANCEL") }), makeLogger());

    const { top, parts } = sentParts(emailService);
    expect(top).toContain("Subject: Cancelled: Team Standup");
    const text = parts.find((p) => p.headers.includes("text/plain"))!.body;
    expect(text.split("\n")[2]).toBe("Cancelled: Team Standup");
    expect(text).not.toContain("RSVP");
  });
});
