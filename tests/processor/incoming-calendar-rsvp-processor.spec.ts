import { describe, it, expect, vi } from "vitest";
import { IncomingCalendarRsvpProcessor } from "../../src/processor/incoming-calendar-rsvp-processor.js";
import type { RsvpThreadStore } from "../../src/processor/incoming-calendar-rsvp-processor.js";
import { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
import type { InboundSignalMessage } from "../../src/processor/incoming-email-processor.js";
import type { EmailContentStore } from "../../src/content-store.js";
import type { EmailService } from "../../src/email/email-service.js";
import { buildProxyUid as buildProxyUidRaw } from "../../src/processor/calendar/proxy-uid.js";
import { generateId, generateAccountId } from "../../src/utils/id.js";
import { makeHmacGeneratorFake } from "../helpers/hmac-generator-fake.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { ok, err, dbError } from "../../src/errors.js";
import type { Signal, AnySignal } from "../../src/types/index.js";
import type { CalendarMeetingData } from "../../src/types/calendar.js";
import { originalCalendar } from "../helpers/original-calendar.js";

// ---------------------------------------------------------------------------
// IncomingCalendarRsvpProcessor — the lifecycle half of the inbound calendar
// loop. Owns S3 fetch, MIME/.ics extraction, thread lookup, reply relay, and the
// RSVP write onto the event's calendar_event. Delegates stateless validation to a real
// CalendarForwarder (fed a deterministic HMAC fake). Every non-success path must
// resolve to ok(undefined) with a WARN and write no signal.
// ---------------------------------------------------------------------------

const hmac = makeHmacGeneratorFake();
const SERVICE_DOMAIN = "platform.email.rhosys.cloud";
const VALID_ARC_ID = generateId("thr-");
const VALID_ACC_ID = generateAccountId();
const ORIGINAL_UID = "uid-original-123";
const ORGANIZER = "alice@example.com";
const RECIPIENT = `${VALID_ARC_ID}@${VALID_ACC_ID}.${SERVICE_DOMAIN}`;
const S3_KEY = "emails/rsvp.eml";
const ALIAS_ADDRESS = "me@acme.example.com";

const buildProxyUid = (opts: Omit<Parameters<typeof buildProxyUidRaw>[0], "hmac">) =>
  buildProxyUidRaw({ ...opts, hmac });

/** A real RSVP email: multipart/mixed with the REPLY .ics as an attachment part. */
function rawRsvpEmail(opts: { proxyUid: string; method?: string; partstat?: string; recurrenceId?: string }): Uint8Array {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    `METHOD:${opts.method ?? "REPLY"}`,
    "BEGIN:VEVENT",
    `UID:${opts.proxyUid}`,
    ...(opts.recurrenceId ? [`RECURRENCE-ID:${opts.recurrenceId}`] : []),
    "SEQUENCE:1",
    "DTSTART:20250315T100000Z",
    "DTEND:20250315T110000Z",
    "SUMMARY:Team Standup",
    `ORGANIZER;CN=Alice Smith:mailto:${ORGANIZER}`,
    `ATTENDEE;PARTSTAT=${opts.partstat ?? "ACCEPTED"}:mailto:${RECIPIENT}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const boundary = "mixed_boundary_001";
  const message = [
    `From: ${ORGANIZER}`,
    `To: ${RECIPIENT}`,
    "Subject: Re: Team Standup",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "Alice has accepted.",
    "",
    `--${boundary}`,
    'Content-Type: text/calendar; method=REPLY; charset=UTF-8; name="invite.ics"',
    "Content-Transfer-Encoding: 7bit",
    'Content-Disposition: attachment; filename="invite.ics"',
    "",
    ics,
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return new Uint8Array(Buffer.from(message, "utf8"));
}

/**
 * A forwarded digest: two independent REPLY .ics attachments on one message (e.g. an
 * assistant relaying two attendees' RSVPs together). Each is a full, independently
 * valid multipart calendar part with its own proxy UID.
 */
function rawMultiRsvpEmail(opts: { proxyUidA: string; proxyUidB: string }): Uint8Array {
  const buildIcsPart = (proxyUid: string, partstat: string) => [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${proxyUid}`,
    "SEQUENCE:1",
    "DTSTART:20250315T100000Z",
    "DTEND:20250315T110000Z",
    "SUMMARY:Team Standup",
    `ORGANIZER;CN=Alice Smith:mailto:${ORGANIZER}`,
    `ATTENDEE;PARTSTAT=${partstat}:mailto:${RECIPIENT}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const boundary = "mixed_boundary_multi";
  const message = [
    `From: ${ORGANIZER}`,
    `To: ${RECIPIENT}`,
    "Subject: Re: Team Standup (forwarded replies)",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "Forwarding both replies.",
    "",
    `--${boundary}`,
    'Content-Type: text/calendar; method=REPLY; charset=UTF-8; name="reply-a.ics"',
    "Content-Transfer-Encoding: 7bit",
    'Content-Disposition: attachment; filename="reply-a.ics"',
    "",
    buildIcsPart(opts.proxyUidA, "ACCEPTED"),
    "",
    `--${boundary}`,
    'Content-Type: text/calendar; method=REPLY; charset=UTF-8; name="reply-b.ics"',
    "Content-Transfer-Encoding: 7bit",
    'Content-Disposition: attachment; filename="reply-b.ics"',
    "",
    buildIcsPart(opts.proxyUidB, "DECLINED"),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return new Uint8Array(Buffer.from(message, "utf8"));
}

/** A message with no calendar part at all. */
function rawPlainEmail(opts: { inReplyTo?: string } = {}): Uint8Array {
  const message = [
    `From: ${ORGANIZER}`,
    `To: ${RECIPIENT}`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${opts.inReplyTo}`] : []),
    "Subject: Just a note",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "No calendar here.",
    "",
  ].join("\r\n");
  return new Uint8Array(Buffer.from(message, "utf8"));
}

function makeForwarder(emailService?: EmailService): CalendarForwarder {
  return new CalendarForwarder({
    emailService: emailService ?? ({ sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService),
    serviceDomain: SERVICE_DOMAIN,
    hmac,
  });
}

/** The ORIGINAL stored invite (METHOD:REQUEST) the relay path loads and relays off. */
function storedInvite(overrides: Partial<CalendarMeetingData> = {}): Signal<CalendarMeetingData> {
  return {
    id: "sgn-cal-invite-001",
    signalLookupId: `cal-${ORGANIZER}-${ORIGINAL_UID}`,
    threadId: VALID_ARC_ID,
    accountId: VALID_ACC_ID,
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: "2025-03-15T09:00:00Z",
    data: {
      title: "Team Standup",
      startTime: "2025-03-15T10:00:00Z",
      endTime: "2025-03-15T11:00:00Z",
      organizer: ORGANIZER,
      attendees: [],
      veventUid: ORIGINAL_UID,
      originalVeventUid: ORIGINAL_UID,
      method: "REQUEST",
      sequence: 0,
      linkedSignalId: "sgn-email-001",
      original: originalCalendar(),
      ...overrides,
    },
  };
}

/** The email that carried the invite — its envelope recipient is the alias we reply from. */
function inviteEmail(): AnySignal {
  return { id: "sgn-email-001", type: "email", data: { recipientAddress: ALIAS_ADDRESS } } as unknown as AnySignal;
}

function makeThreadStore(overrides: Partial<RsvpThreadStore> = {}): RsvpThreadStore {
  return {
    getThread: vi.fn().mockResolvedValue(ok({
      id: VALID_ARC_ID,
      accountId: VALID_ACC_ID,
      status: "active",
      labels: [],
      summary: "Team Standup",
      workflow: "conversation",
      lastSignalAt: "2025-03-15T10:00:00Z",
      createdAt: "2025-03-15T09:00:00Z",
    })),
    setCalendarEventRsvp: vi.fn().mockResolvedValue(ok(true)),
    listSignals: vi.fn().mockResolvedValue(ok({ items: [storedInvite()] })),
    getSignalById: vi.fn().mockResolvedValue(ok(inviteEmail())),
    ...overrides,
  };
}

function makeContentStore(raw: Uint8Array): EmailContentStore {
  return { getRawEmail: vi.fn().mockResolvedValue(raw) } as unknown as EmailContentStore;
}

function makeMessage(): InboundSignalMessage {
  return {
    s3Key: S3_KEY,
    compositeMailMessageId: "ses-rsvp-001",
    idempotencyKey: "idem-001",
    timestamp: "2025-03-15T11:00:00Z",
    primaryRecipient: RECIPIENT,
    dkimVerdict: "PASS",
    dmarcVerdict: "PASS",
    providerMessageId: "test-provider-msg",
    envelopeSender: "sender@example.com",
  };
}

function makeProcessor(opts: { raw: Uint8Array; threadStore?: RsvpThreadStore; forwarder?: CalendarForwarder }) {
  const logger = createMockLogger();
  const threadStore = opts.threadStore ?? makeThreadStore();
  const forwarder = opts.forwarder ?? makeForwarder();
  const processor = new IncomingCalendarRsvpProcessor({
    emailContentStore: makeContentStore(opts.raw),
    calendarForwarder: forwarder,
    threadStore,
    logger,
  });
  return { processor, logger, threadStore, forwarder };
}

describe("IncomingCalendarRsvpProcessor — happy path", () => {
  it("relays the RSVP to the organizer and records it on the calendar event", async () => {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService;
    const { processor, threadStore } = makeProcessor({ raw: rawRsvpEmail({ proxyUid, partstat: "ACCEPTED" }), forwarder: makeForwarder(emailService) });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);

    // Reply was relayed to the organizer from the alias that received the invite, not the proxy address.
    const sendCall = (emailService.sendRaw as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(sendCall.to).toEqual([ORGANIZER]);
    expect(sendCall.fromSender).toBe(ALIAS_ADDRESS);
    expect(threadStore.getSignalById).toHaveBeenCalledWith(VALID_ACC_ID, "sgn-email-001", VALID_ARC_ID);

    // RSVP recorded on the stored invite row, keyed to the HMAC-authenticated identity.
    const [accountId, calendarSignal, rsvp] = (threadStore.setCalendarEventRsvp as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(accountId).toBe(VALID_ACC_ID);
    expect(calendarSignal.signalLookupId).toBe(storedInvite().signalLookupId);
    expect(rsvp.decision).toBe("accepted");
    expect(typeof rsvp.respondedAt).toBe("string");
  });

  it("reports every successfully relayed and recorded RSVP to the dev team as a TRACK", async () => {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const { processor, logger } = makeProcessor({ raw: rawRsvpEmail({ proxyUid, partstat: "ACCEPTED" }) });

    await processor.process(makeMessage());

    const success = logger.calls.filter(c => c.context?.code === "processor.calendar_response.success");
    expect(success.map(c => ({ method: c.method, message: c.message }))).toEqual([{ method: "track", message: "Calendar RSVP processed successfully." }]);
  });

  it("records a second, separate RSVP-reply email for the same event as a new decision (a changed mind, not a duplicate)", async () => {
    // Two DISTINCT inbound emails (their own S3 key / SQS message in production) for the SAME
    // event and attendee — e.g. the user accepted, then later declined from their calendar app.
    // Each is its own process() call; there is no per-event idempotency that would drop the
    // second because "we already have a response for this event"; each overwrites the event's
    // RSVP, so the later decision is the one left on the row.
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService;
    const threadStore = makeThreadStore();
    const forwarder = makeForwarder(emailService);
    const logger = createMockLogger();
    const processor = new IncomingCalendarRsvpProcessor({
      emailContentStore: makeContentStore(rawRsvpEmail({ proxyUid, partstat: "ACCEPTED" })),
      calendarForwarder: forwarder,
      threadStore,
      logger,
    });

    const firstResult = await processor.process(makeMessage());
    expect(firstResult.isOk()).toBe(true);

    // A later, separate email arrives changing the decision — same event, same attendee.
    const laterProcessor = new IncomingCalendarRsvpProcessor({
      emailContentStore: makeContentStore(rawRsvpEmail({ proxyUid, partstat: "DECLINED" })),
      calendarForwarder: forwarder,
      threadStore,
      logger,
    });
    const secondResult = await laterProcessor.process(makeMessage());
    expect(secondResult.isOk()).toBe(true);

    // Both were relayed to the organizer and both were recorded — nothing was dropped as a dupe.
    expect(emailService.sendRaw).toHaveBeenCalledTimes(2);
    const saveCalls = (threadStore.setCalendarEventRsvp as ReturnType<typeof vi.fn>).mock.calls;
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls.map((call) => call[2].decision)).toEqual(["accepted", "declined"]);
    // Both target the same event row.
    expect(saveCalls.every((call) => call[1].signalLookupId === storedInvite().signalLookupId)).toBe(true);
  });

  it("processes every calendar attachment on a message that bundles multiple replies", async () => {
    const proxyUidA = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const proxyUidB = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService;
    const { processor, threadStore } = makeProcessor({
      raw: rawMultiRsvpEmail({ proxyUidA, proxyUidB }),
      forwarder: makeForwarder(emailService),
    });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(emailService.sendRaw).toHaveBeenCalledTimes(2);

    const saveCalls = (threadStore.setCalendarEventRsvp as ReturnType<typeof vi.fn>).mock.calls;
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls.map((call) => call[2].decision)).toEqual(["accepted", "declined"]);
  });

  it("still attempts every attachment when an earlier one hits an infra error, surfacing the error only at the end", async () => {
    const proxyUidA = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const proxyUidB = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService;
    const setCalendarEventRsvp = vi.fn()
      .mockResolvedValueOnce(err(dbError(new Error("write failed"))))
      .mockResolvedValueOnce(ok(true));
    const threadStore = makeThreadStore({ setCalendarEventRsvp });
    const { processor } = makeProcessor({
      raw: rawMultiRsvpEmail({ proxyUidA, proxyUidB }),
      forwarder: makeForwarder(emailService),
      threadStore,
    });

    const result = await processor.process(makeMessage());

    // Both attachments were relayed and both attempted to save, even though the first failed.
    expect(emailService.sendRaw).toHaveBeenCalledTimes(2);
    expect(setCalendarEventRsvp).toHaveBeenCalledTimes(2);
    // The (first) error is only surfaced once every attachment has been attempted.
    expect(result.isErr()).toBe(true);
  });

  it("logs every failed attachment, not only the one surfaced as the returned error", async () => {
    const proxyUidA = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const proxyUidB = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn().mockResolvedValue(ok({ messageId: "ses-reply-001" })) } as unknown as EmailService;
    // BOTH attachments fail to save — only returning the first error must not mean the
    // second failure goes unlogged and silently disappears.
    const setCalendarEventRsvp = vi.fn()
      .mockResolvedValueOnce(err(dbError(new Error("write failed A"))))
      .mockResolvedValueOnce(err(dbError(new Error("write failed B"))));
    const threadStore = makeThreadStore({ setCalendarEventRsvp });
    const { processor, logger } = makeProcessor({
      raw: rawMultiRsvpEmail({ proxyUidA, proxyUidB }),
      forwarder: makeForwarder(emailService),
      threadStore,
    });

    const result = await processor.process(makeMessage());

    expect(result.isErr()).toBe(true);
    const failureLogs = logger.calls.filter(c => c.method === "error" && c.context?.code === "processor.calendar_response.attachment_failed");
    expect(failureLogs).toHaveLength(2);
  });
});

describe("IncomingCalendarRsvpProcessor — recurring meeting", () => {
  const master = { ...storedInvite({ original: originalCalendar({ rrule: [{ value: "FREQ=WEEKLY" }] }) }), id: "sgn-cal-master" };
  const occurrence = { ...storedInvite({ recurrenceId: "2025-03-22T10:00:00.000Z", sequence: 1 }), id: "sgn-cal-occurrence", signalLookupId: "cal-occurrence" };

  async function answeredSignalId(recurrenceId?: string): Promise<string> {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const threadStore = makeThreadStore({ listSignals: vi.fn().mockResolvedValue(ok({ items: [occurrence, master] })) });
    const { processor } = makeProcessor({ raw: rawRsvpEmail({ proxyUid, ...(recurrenceId ? { recurrenceId } : {}) }), threadStore });

    await processor.process(makeMessage());

    return (threadStore.setCalendarEventRsvp as ReturnType<typeof vi.fn>).mock.calls[0]![1].id;
  }

  it("a REPLY with RECURRENCE-ID records the RSVP on that occurrence", async () => {
    expect(await answeredSignalId("20250322T100000Z")).toBe("sgn-cal-occurrence");
  });

  it("a REPLY without RECURRENCE-ID records the RSVP on the master", async () => {
    expect(await answeredSignalId()).toBe("sgn-cal-master");
  });
});

describe("IncomingCalendarRsvpProcessor — drop paths (ok, no signal, WARN)", () => {
  it("drops a message with no calendar attachment", async () => {
    const { processor, logger, threadStore } = makeProcessor({ raw: rawPlainEmail() });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(threadStore.getThread).not.toHaveBeenCalled();
    expect(threadStore.setCalendarEventRsvp).not.toHaveBeenCalled();
    const tracked = logger.calls.find(c => c.method === "track" && c.context?.code === "processor.calendar_response.no_ics");
    expect(tracked?.context?.inReplyToOurMessage).toBe(false);
  });

  it("tracks a plain reply to an invite we forwarded (In-Reply-To one of our SES messages)", async () => {
    const { processor, logger } = makeProcessor({ raw: rawPlainEmail({ inReplyTo: "<0102abc@eu-central-1.amazonses.com>" }) });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    const tracked = logger.calls.find(c => c.method === "track" && c.context?.code === "processor.calendar_response.no_ics");
    expect(tracked?.context?.inReplyToOurMessage).toBe(true);
  });

  it("drops a forged proxy UID (HMAC mismatch) before any I/O", async () => {
    const forgedUid = `${VALID_ACC_ID}.${VALID_ARC_ID}.${ORIGINAL_UID}.AAAAAAAAAAAAAAAA@${SERVICE_DOMAIN}`;
    const { processor, logger, threadStore, forwarder } = makeProcessor({ raw: rawRsvpEmail({ proxyUid: forgedUid }) });
    const sendReplySpy = vi.spyOn(forwarder, "sendRsvpToOrganizer");

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(threadStore.getThread).not.toHaveBeenCalled();
    expect(threadStore.setCalendarEventRsvp).not.toHaveBeenCalled();
    expect(sendReplySpy).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "processor.calendar_response.hmac_failed")).toBe(true);
  });

  it("drops a non-REPLY method message", async () => {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const { processor, logger, threadStore } = makeProcessor({ raw: rawRsvpEmail({ proxyUid, method: "REQUEST" }) });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(threadStore.setCalendarEventRsvp).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "processor.calendar_response.no_reply_method")).toBe(true);
  });

  it("drops when the thread is not found, after HMAC passes", async () => {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const threadStore = makeThreadStore({ getThread: vi.fn().mockResolvedValue(ok(null)) });
    const { processor, logger } = makeProcessor({ raw: rawRsvpEmail({ proxyUid }), threadStore });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(threadStore.getThread).toHaveBeenCalledWith(VALID_ACC_ID, VALID_ARC_ID);
    expect(threadStore.setCalendarEventRsvp).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "processor.calendar_response.thread_not_found")).toBe(true);
  });

  it("drops (WARN) without replying when the email that carried the invite cannot be found", async () => {
    const proxyUid = await buildProxyUid({ accountId: VALID_ACC_ID, threadId: VALID_ARC_ID, originalVeventUid: ORIGINAL_UID, serviceDomain: SERVICE_DOMAIN });
    const emailService = { sendRaw: vi.fn() } as unknown as EmailService;
    const threadStore = makeThreadStore({ getSignalById: vi.fn().mockResolvedValue(ok(null)) });
    const { processor, logger } = makeProcessor({ raw: rawRsvpEmail({ proxyUid }), threadStore, forwarder: makeForwarder(emailService) });

    const result = await processor.process(makeMessage());

    expect(result.isOk()).toBe(true);
    expect(emailService.sendRaw).not.toHaveBeenCalled();
    expect(threadStore.setCalendarEventRsvp).not.toHaveBeenCalled();
    expect(logger.calls.some(c => c.method === "warn" && c.context?.code === "processor.calendar_response.alias_not_found")).toBe(true);
  });
});
