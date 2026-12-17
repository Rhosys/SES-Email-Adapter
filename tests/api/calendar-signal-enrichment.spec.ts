import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Signal } from "../../src/types/index.js";
import type { CalendarMeetingData, CalendarRsvpData } from "../../src/types/calendar.js";
import { err, dbError } from "../../src/errors.js";
import { createApp } from "../../src/api/app.js";
import { makeAppDeps } from "../helpers/app-deps.js";
import type { AuthService, AccessService, IForwardingService } from "../../src/api/app.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { AuditDatabase } from "../../src/database/audit-database.js";
import { ok } from "neverthrow";
import type { EmailService } from "../../src/email/email-service.js";
import type { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { BillingHandler } from "../../src/billing/billing-handler.js";
import { originalCalendar } from "../helpers/original-calendar.js";

vi.mock("../../src/dns/mx-validator.js", () => ({
  validateRecipientMx: vi.fn().mockResolvedValue({ isOk: () => true, isErr: () => false, _unsafeUnwrap: () => undefined }),
}));

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const TEST_ACCOUNT_ID = "acct-test-001";
const A = `/accounts/${TEST_ACCOUNT_ID}`;

function makeAuth(): AuthService {
  return { verify: vi.fn().mockReturnValue(Promise.resolve(ok({ userId: "user-001" }))) };
}

function makeAccess(): AccessService {
  return {
    listUsers: vi.fn().mockReturnValue(Promise.resolve(ok([]))),
    listAccountsForUser: vi.fn().mockReturnValue(Promise.resolve(ok([]))),
    addUser: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    updateUserRole: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    removeUser: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    checkAccess: vi.fn().mockResolvedValue(undefined),
    createInvite: vi.fn().mockReturnValue(Promise.resolve(ok({ inviteId: "inv-test" }))),
    getLinkedIdentity: vi.fn().mockResolvedValue(ok({ connectionUserId: "google-sub-12345" })),
    getUserProfile: vi.fn().mockReturnValue(Promise.resolve(ok({}))),
    
  };
}

function makeThreadDb() {
  return {
    listThreads: vi.fn().mockResolvedValue(ok({ items: [] })),
    getThread: vi.fn().mockResolvedValue(ok(null)),
    updateThread: vi.fn().mockResolvedValue(ok(null)),
    listSignals: vi.fn().mockResolvedValue(ok({ items: [] })),
    listPreArcSignals: vi.fn().mockResolvedValue(ok({ items: [] })),
    updateSignalStatus: vi.fn().mockResolvedValue(ok(null)),
    fastFindArcByAlternativeLookupKey: vi.fn().mockResolvedValue(ok(null)),
    getSignalById: vi.fn().mockResolvedValue(ok(null)),
    createSignal: vi.fn().mockImplementation((signal: unknown) => Promise.resolve(ok(signal))),
    updateSignal: vi.fn().mockResolvedValue(ok(null)),
    updateSignalSendStatus: vi.fn().mockResolvedValue(ok(null)),
    deleteSignal: vi.fn().mockResolvedValue(ok(undefined)),
    unblockSignal: vi.fn().mockResolvedValue(ok(undefined)),
    createArc: vi.fn().mockResolvedValue(ok(undefined)),
    searchArcs: vi.fn().mockResolvedValue(ok({ items: [] })),
    saveSignal: vi.fn().mockResolvedValue(ok(undefined)),
    getCalendarRsvps: vi.fn().mockResolvedValue(ok(new Map())),
    listCalendarEventSignals: vi.fn().mockResolvedValue(ok([])),
  };
}

function makeAccountDb() {
  return {
    listViews: vi.fn().mockResolvedValue(ok([])),
    getView: vi.fn().mockResolvedValue(ok(null)),
    createView: vi.fn().mockResolvedValue(ok(null)),
    updateView: vi.fn().mockResolvedValue(ok(null)),
    deleteView: vi.fn().mockResolvedValue(ok(undefined)),
    listLabels: vi.fn().mockResolvedValue(ok([])),
    createLabel: vi.fn().mockResolvedValue(ok(null)),
    updateLabel: vi.fn().mockResolvedValue(ok(null)),
    deleteLabel: vi.fn().mockResolvedValue(ok(undefined)),
    listRules: vi.fn().mockResolvedValue(ok([])),
    createRule: vi.fn().mockResolvedValue(ok(null)),
    updateRule: vi.fn().mockResolvedValue(ok(null)),
    deleteRule: vi.fn().mockResolvedValue(ok(undefined)),
    listDomains: vi.fn().mockResolvedValue(ok([])),
    getDomain: vi.fn().mockResolvedValue(ok(null)),
    getDomainByName: vi.fn().mockResolvedValue(ok(null)),
    createDomain: vi.fn().mockResolvedValue(ok(null)),
    deleteDomain: vi.fn().mockResolvedValue(ok(undefined)),
    getAccount: vi.fn().mockResolvedValue(ok(null)),
    updateAccount: vi.fn().mockResolvedValue(ok(null)),
    listAliases: vi.fn().mockResolvedValue(ok([])),
    getAlias: vi.fn().mockResolvedValue(ok(null)),
    createAlias: vi.fn().mockResolvedValue(ok(null)),
    updateAlias: vi.fn().mockResolvedValue(ok(null)),
    deleteAlias: vi.fn().mockResolvedValue(ok(undefined)),
    listSenders: vi.fn().mockResolvedValue(ok([])),
    setSender: vi.fn().mockResolvedValue(ok(undefined)),
    deleteSender: vi.fn().mockResolvedValue(ok(undefined)),
    listForwardingAddresses: vi.fn().mockResolvedValue(ok([])),
    getForwardingAddress: vi.fn().mockResolvedValue(ok(null)),
    getForwardingAddressByToken: vi.fn().mockResolvedValue(ok(null)),
    createForwardingAddress: vi.fn().mockResolvedValue(ok(null)),
    verifyForwardingAddress: vi.fn().mockResolvedValue(ok(null)),
    deleteForwardingAddress: vi.fn().mockResolvedValue(ok(undefined)),
    createTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    getTemplate: vi.fn().mockResolvedValue(ok(null)),
    updateTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    deleteTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    listTemplates: vi.fn().mockResolvedValue(ok([])),
    getStats: vi.fn().mockResolvedValue(ok(null)),
  };
}

function makeAuditDb() {
  return {
    listAuditEvents: vi.fn().mockResolvedValue(ok({ items: [] })),
    saveAuditEvent: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

function makeCalendarEventSignal(overrides: Partial<Signal<CalendarMeetingData>> = {}): Signal<CalendarMeetingData> {
  return {
    id: "sgn-cal-001",
    signalLookupId: "cal-alice@example.com-uid-123",
    threadId: "arc-001",
    accountId: TEST_ACCOUNT_ID,
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: "2025-03-15T09:00:00Z",
    data: {
      title: "Team Standup",
      startTime: "2025-03-15T10:00:00Z",
      endTime: "2025-03-15T10:30:00Z",
      organizer: "alice@example.com",
      attendees: [{ address: "bob@example.com", partstat: "NEEDS-ACTION" }],
      veventUid: "uid-123",
      originalVeventUid: "uid-123",
      method: "REQUEST",
      sequence: 0,
      linkedSignalId: "sgn-email-001",
      original: originalCalendar(),
    },
    ...overrides,
  };
}

async function req(app: ReturnType<typeof createApp>, method: string, path: string) {
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: "Bearer valid-token" },
  }));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GET /accounts/:accountId/threads/:threadId/signals — calendar signal enrichment", () => {
  let threadDb: ReturnType<typeof makeThreadDb>;
  let app: ReturnType<typeof createApp>;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    vi.clearAllMocks();
    threadDb = makeThreadDb();
    logger = createMockLogger();
    const accountDb = makeAccountDb();
    const auditDb = makeAuditDb();
    const forwardingService: IForwardingService = { sendVerification: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))) };
    app = createApp(makeAppDeps({
      threadDb: threadDb as unknown as ThreadDatabase,
      accountDb: accountDb as unknown as AccountDatabase,
      auditDb: auditDb as unknown as AuditDatabase,
      auth: makeAuth(),
      access: makeAccess(),
      logger,
      forwardingService,
      jobDispatcher: { dispatchReindex: vi.fn(), dispatchSegment: vi.fn() } as never,
      draftSendDispatcher: { dispatch: vi.fn().mockResolvedValue(ok(undefined)) } as never,
      accountCreationStarter: { start: vi.fn() },
      contentCdnBaseUrl: "https://cdn.test",
      astValidator: { validateAstBatch: vi.fn().mockResolvedValue({ success: true, purpose: "validate_ast_batch", results: [] }) } as never,
      billingHandler: new BillingHandler(),
      emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn() } as unknown as EmailService,
      domainIdentityService: { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) },
      calendarForwarder: { forwardInvite: vi.fn().mockResolvedValue(ok(undefined)), sendReply: vi.fn().mockResolvedValue(ok({ messageId: "stub" })) } as unknown as CalendarForwarder,
      schedulerClient: { scheduleMessage: vi.fn().mockResolvedValue(ok(undefined)), deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)) } as never,
    }));
  });

  const THREAD = { id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" };
  const emailSignals = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `sgn-email-${i}`, signalLookupId: `sgn-email-${i}`, threadId: "arc-001", accountId: TEST_ACCOUNT_ID, source: "signal", type: "draft", status: "active", labels: [], createdAt: "2025-03-15T09:00:00Z", data: {} }));

  it("reads the newest 100 signals whatever limit the client asks for, keeping the cursor", async () => {
    threadDb.getThread.mockResolvedValueOnce(ok(THREAD));

    await req(app, "GET", `${A}/threads/arc-001/signals?limit=50&cursor=abc`);

    expect(threadDb.listSignals).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "arc-001", { cursor: "abc", limit: 100 });
  });

  it("a REQUEST stored after its CANCEL, both among the newest 100, shows one cancelled card", async () => {
    const cancel = makeCalendarEventSignal({ id: "sgn-cal-cancel", createdAt: "2025-03-16T09:00:00Z", data: { ...makeCalendarEventSignal().data, method: "CANCEL", sequence: 1 } });
    const lateRequest = makeCalendarEventSignal({ id: "sgn-cal-request", createdAt: "2025-03-17T09:00:00Z", data: { ...makeCalendarEventSignal().data, sequence: 0 } });
    threadDb.getThread.mockResolvedValueOnce(ok(THREAD));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [lateRequest, ...emailSignals(60), cancel] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);

    const body = await res.json() as { signals: Array<{ signalId: string; type: string; data: { rsvpable?: boolean; cancelledAt?: string } }> };
    expect(body.signals.filter(s => s.type === "calendar_event")).toEqual([
      expect.objectContaining({ signalId: "sgn-cal-cancel", data: expect.objectContaining({ rsvpable: false, cancelledAt: "2025-03-16T09:00:00Z" }) }),
    ]);
  });

  it("logs TRACK when the thread has more than 80 signals", async () => {
    threadDb.getThread.mockResolvedValueOnce(ok(THREAD));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: emailSignals(81), nextCursor: "next" }));

    await req(app, "GET", `${A}/threads/arc-001/signals`);

    const track = logger.calls.find(c => c.method === "track" && c.context?.["code"] === "api.thread.many_signals");
    expect(track?.context).toMatchObject({ accountId: TEST_ACCOUNT_ID, threadId: "arc-001", count: 81, hasMore: true });
  });

  it("logs no TRACK at 80 signals", async () => {
    threadDb.getThread.mockResolvedValueOnce(ok(THREAD));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: emailSignals(80) }));

    await req(app, "GET", `${A}/threads/arc-001/signals`);

    expect(logger.calls.filter(c => c.context?.["code"] === "api.thread.many_signals")).toEqual([]);
  });

  it("includes CalendarData on calendar_event signal responses", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ data: { title: string; organizer: string; linkedSignalId: string } }> };
    expect(body.signals).toHaveLength(1);
    // CalendarData is included in the response (data field with title, organizer, etc.)
    expect(body.signals[0]!.data.title).toBe("Team Standup");
    expect(body.signals[0]!.data.organizer).toBe("alice@example.com");
    expect(body.signals[0]!.data.linkedSignalId).toBe("sgn-email-001");
  });

  it("marks a REQUEST-with-organizer calendar signal rsvpable in the DTO", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ data: { rsvpable: boolean } }> };
    expect(body.signals[0]!.data.rsvpable).toBe(true);
  });

  it("marks a PUBLISH (informational) calendar signal non-rsvpable in the DTO", async () => {
    const calSignal = makeCalendarEventSignal({ data: { ...makeCalendarEventSignal().data, method: "PUBLISH", organizer: "" } });
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ data: { rsvpable: boolean } }> };
    expect(body.signals[0]!.data.rsvpable).toBe(false);
  });

  it("returns the RSVP recorded for the winner on its card", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));
    threadDb.getCalendarRsvps.mockResolvedValueOnce(ok(new Map([[calSignal.id, { decision: "accepted", respondedAt: "2025-03-15T11:00:00Z" }]])));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ data: { rsvpResponse?: { decision: string; respondedAt: string } } }> };
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]!.data.rsvpResponse).toEqual({ decision: "accepted", respondedAt: "2025-03-15T11:00:00Z" });
  });

  it("reads RSVPs only for the winners on the page", async () => {
    const invite = makeCalendarEventSignal({ id: "sgn-cal-001", data: { ...makeCalendarEventSignal().data, sequence: 0 } });
    const update = makeCalendarEventSignal({ id: "sgn-cal-002", createdAt: "2025-03-16T09:00:00Z", data: { ...makeCalendarEventSignal().data, sequence: 1 } });
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [invite, update] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);

    expect(res.status).toBe(200);
    expect(threadDb.getCalendarRsvps).toHaveBeenCalledWith(TEST_ACCOUNT_ID, [update]);
  });

  it("does not return RSVP items as signals of their own", async () => {
    const calSignal = makeCalendarEventSignal();
    const rsvpItem: Signal<CalendarRsvpData> = {
      id: "sgn-rsvp-001", signalLookupId: calSignal.signalLookupId, threadId: "arc-001", accountId: TEST_ACCOUNT_ID,
      source: "user", type: "calendar_event", status: "active", labels: [], createdAt: "2025-03-15T11:00:00Z",
      data: { method: "RSVP", veventUid: "uid-123", sequence: 0, rsvpResponse: { decision: "accepted", respondedAt: "2025-03-15T11:00:00Z" } },
    };
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [rsvpItem, calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);

    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ signalId: string }> };
    expect(body.signals.map(s => s.signalId)).toEqual([calSignal.id]);
  });

  it("fails the request when the RSVP read fails", async () => {
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [makeCalendarEventSignal()] }));
    threadDb.getCalendarRsvps.mockResolvedValueOnce(err(dbError("throttled")));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);

    expect(res.status).toBe(500);
  });

  it("does not include rsvpResponse when the user has not responded", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ data: { rsvpResponse?: unknown } }> };
    expect(body.signals[0]!.data.rsvpResponse).toBeUndefined();
  });

  it("renders calendar card from calendar signal (source: system), not email signal", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    const body = await res.json() as { signals: Array<{ source: string; type: string; data: { startTime: string; endTime: string } }> };
    // The calendar signal has source: "system" and type: "calendar_event"
    // UI uses this to render the calendar card (not the email signal)
    expect(body.signals[0]!.source).toBe("system");
    expect(body.signals[0]!.type).toBe("calendar_event");
    expect(body.signals[0]!.data.startTime).toBe("2025-03-15T10:00:00Z");
    expect(body.signals[0]!.data.endTime).toBe("2025-03-15T10:30:00Z");
  });

  it("calendar_event type is preserved so UI can identify calendar signals", async () => {
    const cancelSignal = makeCalendarEventSignal({ data: { ...makeCalendarEventSignal().data, method: "CANCEL", status: "CANCELLED" } });
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [cancelSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    const body = await res.json() as { signals: Array<{ type: string; data: { title: string } }> };
    expect(body.signals[0]!.type).toBe("calendar_event");
    expect(body.signals[0]!.data.title).toBe("Team Standup");
  });

  it("calendar signal appears as distinct card type linked via linkedSignalId", async () => {
    const calSignal = makeCalendarEventSignal();
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [calSignal] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    const body = await res.json() as { signals: Array<{ type: string; data: { linkedSignalId: string } }> };
    // linkedSignalId links back to the originating email signal
    expect(body.signals[0]!.data.linkedSignalId).toBe("sgn-email-001");
    // type distinguishes it as a calendar card
    expect(body.signals[0]!.type).toBe("calendar_event");
  });

  it("collapses an invite + update for the same event into one card carrying previousValues", async () => {
    const inviteData = makeCalendarEventSignal().data;
    const invite = makeCalendarEventSignal({ id: "sgn-cal-001", createdAt: "2025-03-15T09:00:00Z" });
    const update = makeCalendarEventSignal({
      id: "sgn-cal-002",
      createdAt: "2025-03-16T09:00:00Z",
      data: { ...inviteData, sequence: 1, startTime: "2025-03-15T14:00:00Z" },
    });
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-16T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-16T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [invite, update] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ signalId: string; data: { startTime: string; previousValues?: { changedAt: string; startTime?: string } } }> };
    // Only one calendar card — the superseded invite is dropped.
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]!.signalId).toBe("sgn-cal-002");
    expect(body.signals[0]!.data.startTime).toBe("2025-03-15T14:00:00Z");
    expect(body.signals[0]!.data.previousValues).toEqual({ changedAt: "2025-03-16T09:00:00Z", startTime: "2025-03-15T10:00:00Z" });
  });

  it("collapses an invite + cancellation into one card carrying cancelledAt, retaining the event fields", async () => {
    const inviteData = makeCalendarEventSignal().data;
    const invite = makeCalendarEventSignal({ id: "sgn-cal-001", createdAt: "2025-03-15T09:00:00Z" });
    const cancel = makeCalendarEventSignal({
      id: "sgn-cal-002",
      createdAt: "2025-03-16T09:00:00Z",
      data: { ...inviteData, method: "CANCEL", status: "CANCELLED", sequence: 1 },
    });
    threadDb.getThread.mockResolvedValueOnce(ok({ id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-16T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-16T09:00:00Z" }));
    threadDb.listSignals.mockResolvedValueOnce(ok({ items: [invite, cancel] }));

    const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
    expect(res.status).toBe(200);
    const body = await res.json() as { signals: Array<{ signalId: string; data: { title: string; cancelledAt?: string } }> };
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]!.signalId).toBe("sgn-cal-002");
    expect(body.signals[0]!.data.cancelledAt).toBe("2025-03-16T09:00:00Z");
    // Fields retained so the client can render them struck-through, not blank.
    expect(body.signals[0]!.data.title).toBe("Team Standup");
  });
});

describe("POST /accounts/:accountId/threads/:threadId/signals/:id/rsvp — recurring meeting", () => {
  const thread = { id: "arc-001", accountId: TEST_ACCOUNT_ID, workflow: "job", labels: [], status: "active", summary: "Test", lastSignalAt: "2025-03-15T09:00:00Z", createdAt: "2025-03-15T09:00:00Z", updatedAt: "2025-03-15T09:00:00Z" };
  const master = makeCalendarEventSignal({ id: "sgn-cal-master", data: { ...makeCalendarEventSignal().data, startTime: "2099-03-15T10:00:00Z", original: originalCalendar({ rrule: [{ value: "FREQ=WEEKLY" }] }) } });
  const occurrence = makeCalendarEventSignal({
    id: "sgn-cal-occurrence", signalLookupId: "cal-occurrence", createdAt: "2025-03-16T09:00:00Z",
    data: { ...makeCalendarEventSignal().data, startTime: "2099-03-22T13:00:00Z", sequence: 1, recurrenceId: "2099-03-22T10:00:00.000Z" },
  });
  const emailSignal = { id: "sgn-email-001", type: "email", data: { recipientAddress: "alias@example.com" } };

  async function answeredSignalIds(answered: Signal<CalendarMeetingData>): Promise<{ relayed: string; recorded: string }> {
    const threadDb = { ...makeThreadDb(), setCalendarEventRsvp: vi.fn().mockResolvedValue(ok(true)) };
    threadDb.getThread.mockResolvedValue(ok(thread));
    threadDb.getSignalById.mockImplementation((_accountId: string, id: string) => Promise.resolve(ok(id === emailSignal.id ? emailSignal : answered)));
    threadDb.listSignals.mockResolvedValue(ok({ items: [occurrence, master] }));
    const accountDb = { ...makeAccountDb(), getDomainByName: vi.fn().mockResolvedValue(ok({ senderSetupComplete: true })) };
    const sendRsvpToOrganizer = vi.fn().mockResolvedValue(ok({ messageId: "", outboundMsgId: "" }));
    const app = createApp(makeAppDeps({
      threadDb: threadDb as unknown as ThreadDatabase,
      accountDb: accountDb as unknown as AccountDatabase,
      auditDb: makeAuditDb() as unknown as AuditDatabase,
      auth: makeAuth(),
      access: makeAccess(),
      logger: createMockLogger(),
      calendarForwarder: { sendRsvpToOrganizer } as unknown as CalendarForwarder,
      schedulerClient: { deleteFollowup: vi.fn().mockResolvedValue(ok(undefined)) } as never,
    }));

    const res = await app.fetch(new Request(`http://localhost${A}/threads/arc-001/signals/${answered.id}/rsvp`, {
      method: "POST",
      headers: { Authorization: "Bearer valid-token", "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "accepted" }),
    }));
    expect(res.status).toBe(200);

    return { relayed: sendRsvpToOrganizer.mock.calls[0]![0].calendarSignalId, recorded: threadDb.setCalendarEventRsvp.mock.calls[0]![1].id };
  }

  it("answering the occurrence relays and records the occurrence", async () => {
    expect(await answeredSignalIds(occurrence)).toEqual({ relayed: "sgn-cal-occurrence", recorded: "sgn-cal-occurrence" });
  });

  it("answering the master relays and records the master, not the newer occurrence", async () => {
    expect(await answeredSignalIds(master)).toEqual({ relayed: "sgn-cal-master", recorded: "sgn-cal-master" });
  });
});
