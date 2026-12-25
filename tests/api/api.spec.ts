import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Thread, Signal, View, Label, Rule, Domain, DnsRecord, Account, Alias, ForwardingTarget, EmailTemplate, InboundEmailSignalData } from "../../src/types/index.js";
import { createApp } from "../../src/api/app.js";
import { makeAppDeps, rawEmailUrlStub } from "../helpers/app-deps.js";
import type { AuthService, AccessService, AccountUser, IForwardingService } from "../../src/api/app.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { AuditDatabase } from "../../src/database/audit-database.js";
import { ok, err } from "neverthrow";
import type { EmailService } from "../../src/email/email-service.js";
import type { CalendarForwarder } from "../../src/processor/calendar/calendar-forwarder.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { authError, dbError } from "../../src/errors.js";
import { BillingHandler } from "../../src/billing/billing-handler.js";
import type { DraftSendDispatcher } from "../../src/processor/draft-send-dispatcher.js";
import type { UserCodeExecutorClient } from "../../src/processor/user-code-client.js";
import { astValidationError } from "../../src/processor/user-code-client.js";

vi.mock("../../src/dns/mx-validator.js", () => ({
  validateRecipientMx: vi.fn().mockResolvedValue({ isOk: () => true, isErr: () => false, _unsafeUnwrap: () => undefined }),
}));

vi.mock("../../src/embedding/cluster-registry.js", () => ({
  getPrimaryThreadMatcherRegistry: vi.fn().mockReturnValue({ modelId: "amazon.titan-embed-text-v2:0" }),
}));

vi.mock("../../src/email/template-renderer.js", () => ({
  renderTemplate: vi.fn().mockResolvedValue("<html>mock</html>"),
}));

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const TEST_ACCOUNT_ID = "acct-test-001";
const TEST_USER_ID = "user-test-001";
const A = `/accounts/${TEST_ACCOUNT_ID}`;

const validAuth = { userId: TEST_USER_ID };

function makeAuth(ctx: { userId: string } = validAuth): AuthService {
  return { verify: vi.fn().mockReturnValue(Promise.resolve(ok(ctx))) };
}

function makeAccess(): AccessService {
  return {
    listUsers: vi.fn().mockReturnValue(Promise.resolve(ok([]))),
    getUserProfile: vi.fn().mockReturnValue(Promise.resolve(ok({}))),
    listAccountsForUser: vi.fn().mockReturnValue(Promise.resolve(ok([]))),
    addUser: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    updateUserRole: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    removeUser: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    checkAccess: vi.fn().mockResolvedValue(undefined),
    createInvite: vi.fn().mockReturnValue(Promise.resolve(ok({ inviteId: "inv-test" }))),
    getLinkedIdentity: vi.fn().mockResolvedValue(ok({ connectionUserId: "google-sub-12345" })),
  };
}

function makeThreadDb() {
  return {
    listThreads: vi.fn().mockResolvedValue(ok({ items: [] })),
    getThread: vi.fn().mockResolvedValue(ok(null)),
    updateThread: vi.fn().mockResolvedValue(ok(makeThread())),
    listSignals: vi.fn().mockResolvedValue(ok({ items: [] })),
    getCalendarRsvps: vi.fn().mockResolvedValue(ok(new Map())),
    listPreThreadSignals: vi.fn().mockResolvedValue(ok({ items: [] })),
    updateSignalStatus: vi.fn().mockImplementation((_, id, status) => Promise.resolve(ok({ id, status }))),
    findThreadByGroupingKey: vi.fn().mockResolvedValue(ok(null)),
    getSignalById: vi.fn().mockResolvedValue(ok(null)),
    createSignal: vi.fn().mockImplementation((signal) => Promise.resolve(ok(signal))),
    updateSignal: vi.fn().mockResolvedValue(ok(makeSignal())),
    updateSignalSendStatus: vi.fn().mockResolvedValue(ok(makeSignal())),
    deleteSignal: vi.fn().mockResolvedValue(ok(undefined)),
    unblockSignal: vi.fn().mockResolvedValue(ok(undefined)),
    createThread: vi.fn().mockResolvedValue(ok(undefined)),
    batchGetThreads: vi.fn().mockResolvedValue(ok([])),
  };
}

function makeAccountDb() {
  const getAlias = vi.fn().mockResolvedValue(ok(null));
  const saveAlias = vi.fn().mockResolvedValue(ok(makeAlias()));
  const ensureAlias = vi.fn().mockImplementation(async (accountId: string, aliasAddress: string, defaultUnknownSenderPolicy: string, existing?: unknown) => {
    let alias = existing;
    if (alias === undefined) {
      const existingResult = await getAlias(accountId, aliasAddress);
      if (existingResult.isErr()) return existingResult;
      alias = existingResult.value;
    }
    if (alias) return ok(alias);
    return saveAlias({ id: aliasAddress, accountId, aliasAddress, domain: aliasAddress.split("@")[1], aliasName: aliasAddress.split("@")[0], unknownSenderPolicy: defaultUnknownSenderPolicy, createdAt: "", updatedAt: "" });
  });
  return {
    listViews: vi.fn().mockResolvedValue(ok([])),
    getView: vi.fn().mockResolvedValue(ok(null)),
    createView: vi.fn().mockResolvedValue(ok(makeView())),
    updateView: vi.fn().mockResolvedValue(ok(makeView())),
    deleteView: vi.fn().mockResolvedValue(ok(undefined)),
    listLabels: vi.fn().mockResolvedValue(ok([])),
    createLabel: vi.fn().mockResolvedValue(ok(makeLabel())),
    updateLabel: vi.fn().mockResolvedValue(ok(makeLabel())),
    deleteLabel: vi.fn().mockResolvedValue(ok(undefined)),
    listRules: vi.fn().mockResolvedValue(ok([])),
    createRule: vi.fn().mockResolvedValue(ok(makeRule())),
    updateRule: vi.fn().mockResolvedValue(ok(makeRule())),
    deleteRule: vi.fn().mockResolvedValue(ok(undefined)),
    upsertSystemRuleOverride: vi.fn().mockResolvedValue(ok(undefined)),
    listDomains: vi.fn().mockResolvedValue(ok([])),
    getDomain: vi.fn().mockResolvedValue(ok(null)),
    createDomain: vi.fn().mockResolvedValue(ok(makeDomain())),
    resolveAccountForDomain: vi.fn().mockResolvedValue(ok(null)),
    deleteDomain: vi.fn().mockResolvedValue(ok(undefined)),
    getAccount: vi.fn().mockResolvedValue(ok(null)),
    createAccount: vi.fn().mockImplementation((a) => Promise.resolve(ok(a))),
    updateAccount: vi.fn().mockResolvedValue(ok(makeAccount())),
    listAliases: vi.fn().mockResolvedValue(ok([])),
    listAliasesForDomain: vi.fn().mockResolvedValue(ok([])),
    getAlias,
    createAlias: vi.fn().mockResolvedValue(ok(makeAlias())),
    saveAlias,
    ensureAlias,
    upsertAlias: vi.fn().mockResolvedValue(ok(makeAlias())),
    deleteAlias: vi.fn().mockResolvedValue(ok(undefined)),
    getAccountFilteringConfig: vi.fn().mockResolvedValue(ok(null)),
    listForwardingTargets: vi.fn().mockResolvedValue(ok([])),
    getForwardingTarget: vi.fn().mockResolvedValue(ok(null)),
    saveForwardingTarget: vi.fn().mockResolvedValue(ok(undefined)),
    deleteForwardingTarget: vi.fn().mockResolvedValue(ok(undefined)),
    updateDomainHealth: vi.fn().mockResolvedValue(ok(undefined)),
    saveSender: vi.fn().mockResolvedValue(ok(undefined)),
    removeSender: vi.fn().mockResolvedValue(ok(undefined)),
    listSenders: vi.fn().mockResolvedValue(ok([])),
    createTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    getTemplate: vi.fn().mockResolvedValue(ok(null)),
    updateTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    deleteTemplate: vi.fn().mockResolvedValue(ok(undefined)),
    listTemplates: vi.fn().mockResolvedValue(ok([])),
    getStats: vi.fn().mockResolvedValue(ok([])),
    incrementStatMetric: vi.fn().mockResolvedValue(ok(undefined)),
    writeSnapshot: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

function makeAuditDb() {
  return {
    listAuditEvents: vi.fn().mockResolvedValue(ok({ items: [] })),
    saveAuditEvent: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

function makeForwardingTarget(overrides: Partial<ForwardingTarget> = {}): ForwardingTarget {
  return {
    id: "fwdaddr-001",
    accountId: TEST_ACCOUNT_ID,
    target: "backup@personal.com",
    type: "email",
    status: "verified",
    token: "tok-abc123",
    createdAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeAlias(overrides: Partial<Alias> = {}): Alias {
  return {
    id: "user@example.com",
    accountId: TEST_ACCOUNT_ID,
    aliasAddress: "user@example.com",
    domain: "example.com",
    aliasName: "user",
    unknownSenderPolicy: "quarantine_visible",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: TEST_ACCOUNT_ID,
    name: "Test Account",
    timezone: "Europe/London",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "arc-001",
    accountId: TEST_ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "A test arc.",
    lastSignalAt: "2024-01-15T10:00:00Z",
    createdAt: "2024-01-15T10:00:00Z",
    updatedAt: "2024-01-15T10:00:00Z",
    sender: { address: "sender@example.com" },
    recipientAddress: "user@example.com",
    subject: "Test email",
    ...overrides,
  };
}

function makeSignal(overrides: Partial<Omit<Signal, "data">> & { data?: Partial<Signal["data"]> } = {}): Signal {
  const { data: dataOverrides, ...baseOverrides } = overrides;
  return {
    id: "SES#msg-001",
    signalLookupId: "SES#msg-001",
    threadId: "arc-001",
    accountId: TEST_ACCOUNT_ID,
    source: "email" as const,
    type: "email",
    status: "active",
    createdAt: "2024-01-15T10:00:00Z",
    ...baseOverrides,
    data: {
      receivedAt: "2024-01-15T10:00:00Z",
      from: { address: "sender@example.com", name: "Sender" },
      to: [{ address: "user@example.com" }],
      cc: [],
      subject: "Test email",
      attachments: [],
      headers: {},
      recipientAddress: "user@example.com",
      workflow: "conversation",
      workflowData: { workflow: "conversation", isReply: false, sentiment: "neutral", requiresReply: false },
      tags: [],
      summary: "A test signal.",
      s3Key: "emails/msg-001",
      ...dataOverrides,
    },
  } as Signal;
}

function makeView(overrides: Partial<View> = {}): View {
  return {
    id: "view-001",
    accountId: TEST_ACCOUNT_ID,
    name: "Personal",
    labels: [],
    sortField: "lastSignalAt",
    sortDirection: "desc",
    position: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeLabel(overrides: Partial<Label> = {}): Label {
  return {
    id: "label-001",
    accountId: TEST_ACCOUNT_ID,
    name: "billing",
    color: "#ff0000",
    applyInstruction: "Apply to emails about billing, invoices, and payment receipts",
    createdAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: "rule-001",
    accountId: TEST_ACCOUNT_ID,
    name: "Archive newsletters",
    condition: '{"==": [{"var": "arc.category"}, "newsletter"]}',
    actions: [{ type: "archive" }],
    status: "enabled",
    priorityOrder: 100,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    accountId: TEST_ACCOUNT_ID,
    domain: "example.com",
    receivingSetupComplete: false,
    senderSetupComplete: false,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  };
}

async function req(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<Response> {
  const { body, token = "valid-token" } = options;
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("API", () => {
  let threadDb: ReturnType<typeof makeThreadDb>;
  let accountDb: ReturnType<typeof makeAccountDb>;
  let auditDb: ReturnType<typeof makeAuditDb>;
  let auth: AuthService;
  let access: AccessService;
  let forwardingService: IForwardingService;
  let draftSendDispatcher: DraftSendDispatcher;
  let astValidator: UserCodeExecutorClient;
  let domainVerifier: { verify: ReturnType<typeof vi.fn> };
  let domainIdentityService: { ensure: ReturnType<typeof vi.fn>; deregister: ReturnType<typeof vi.fn> };
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    domainVerifier = { verify: vi.fn().mockImplementation((domain: Domain) => Promise.resolve(ok(domain))) };
    domainIdentityService = { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) };
    threadDb = makeThreadDb();
    accountDb = makeAccountDb();
    auditDb = makeAuditDb();
    auth = makeAuth();
    access = makeAccess();
    forwardingService = { sendVerification: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))) };
    draftSendDispatcher = { dispatch: vi.fn().mockResolvedValue(ok(undefined)) } as unknown as DraftSendDispatcher;
    astValidator = {
      invoke: vi.fn().mockResolvedValue(ok({ value: true })),
      validateAst: vi.fn().mockResolvedValue(ok(undefined)),
      validateAstBatch: vi.fn().mockResolvedValue(ok(undefined)),
    };
    app = createApp(makeAppDeps({ threadDb: threadDb as unknown as ThreadDatabase, accountDb: accountDb as unknown as AccountDatabase, auditDb: auditDb as unknown as AuditDatabase, auth, access, logger: createMockLogger(), forwardingService, jobDispatcher: { dispatchReindex: vi.fn(), dispatchSegment: vi.fn() } as never, draftSendDispatcher, accountCreationStarter: { start: vi.fn() }, contentCdnBaseUrl: "https://cdn.test", astValidator, billingHandler: new BillingHandler(), emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn() } as unknown as EmailService, domainIdentityService, domainVerifier, calendarForwarder: { forwardInvite: vi.fn().mockResolvedValue(ok(undefined)), sendReply: vi.fn().mockResolvedValue(ok({ messageId: "stub" })) } as unknown as CalendarForwarder, schedulerClient: { scheduleMessage: vi.fn().mockResolvedValue(ok(undefined)), deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)) } as never }));
  });

  // -------------------------------------------------------------------------
  // Authentication & account authorization
  // -------------------------------------------------------------------------

  describe("authentication", () => {
    it("returns 401 when Authorization header is missing", async () => {
      const res = await req(app, "GET", `${A}/threads`, { token: "" });
      expect(res.status).toBe(401);
    });

    it("returns 401 when token is invalid", async () => {
      vi.mocked(auth.verify).mockReturnValueOnce(Promise.resolve(err(authError(new Error("Invalid token")))));
      const res = await req(app, "GET", `${A}/threads`, { token: "bad-token" });
      expect(res.status).toBe(401);
    });

    it("returns 403 when authorization check fails", async () => {
      // The authorize() middleware calls access.checkAccess which rejects with 403
      vi.mocked(access.checkAccess).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
      const res = await req(app, "GET", `${A}/threads`);
      expect(res.status).toBe(403);
    });

    it("extracts accountId from URL path into auth context", async () => {
      await req(app, "GET", `${A}/threads`);
      // The auth.verify was called (authentication happened)
      expect(auth.verify).toHaveBeenCalledWith("valid-token");
    });
  });

  // -------------------------------------------------------------------------
  // Thread routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/threads", () => {
    it("returns paginated Thread list in named envelope", async () => {
      vi.mocked(threadDb.listThreads).mockResolvedValueOnce(ok({ items: [makeThread()] }));
      const res = await req(app, "GET", `${A}/threads`);
      expect(res.status).toBe(200);
      const body = await res.json() as { threads: unknown[]; pagination: { cursor: string | null } };
      expect(body.threads).toHaveLength(1);
      expect(body.pagination).toEqual({ cursor: null });
    });

    it("passes workflow and label filters to the store", async () => {
      await req(app, "GET", `${A}/threads?workflow=payments&label=billing&limit=25`);
      expect(threadDb.listThreads).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ workflow: "payments", label: "billing", limit: 25 }),
      );
    });

    it("passes status filter to the store", async () => {
      await req(app, "GET", `${A}/threads?status=archived`);
      expect(threadDb.listThreads).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ status: "archived" }),
      );
    });

    it("passes cursor and limit pagination params to the store", async () => {
      await req(app, "GET", `${A}/threads?cursor=next-page-token&limit=10`);
      expect(threadDb.listThreads).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ cursor: "next-page-token", limit: 10 }),
      );
    });

    it("returns cursor in pagination envelope when store returns nextCursor", async () => {
      vi.mocked(threadDb.listThreads).mockResolvedValueOnce(ok({ items: [makeThread()], nextCursor: "cursor-abc" }));
      const res = await req(app, "GET", `${A}/threads`);
      const body = await res.json() as { pagination: { cursor: string } };
      expect(body.pagination.cursor).toBe("cursor-abc");
    });

  });

  describe("GET /accounts/:accountId/threads/:threadId", () => {
    it("returns Thread detail", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      const res = await req(app, "GET", `${A}/threads/arc-001`);
      expect(res.status).toBe(200);
      const body = await res.json() as { threadId: string };
      expect(body.threadId).toBe("arc-001");
    });

    it("returns 404 for unknown Thread", async () => {
      const res = await req(app, "GET", `${A}/threads/nonexistent`);
      expect(res.status).toBe(404);
    });
  });

  describe("PATCH /accounts/:accountId/threads/:threadId", () => {
    it("archives a Thread", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      const res = await req(app, "PATCH", `${A}/threads/arc-001`, { body: { status: "archived" } });
      expect(res.status).toBe(200);
      expect(threadDb.updateThread).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "arc-001", "archived", "2024-01-15T10:00:00Z", {},
      );
    });

    it("assigns labels to a Thread", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      const res = await req(app, "PATCH", `${A}/threads/arc-001`, { body: { labels: ["billing", "urgent"] } });
      expect(res.status).toBe(200);
      expect(threadDb.updateThread).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "arc-001", "active", "2024-01-15T10:00:00Z", { labels: ["billing", "urgent"] },
      );
    });

    it("returns 404 for unknown Thread", async () => {
      const res = await req(app, "PATCH", `${A}/threads/nonexistent`, { body: { status: "archived" } });
      expect(res.status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Signal routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/threads/:threadId/signals", () => {
    it("lists Signals for a Thread in named envelope", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      vi.mocked(threadDb.listSignals).mockResolvedValueOnce(ok({ items: [makeSignal()] }));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals`);
      expect(res.status).toBe(200);
      const body = await res.json() as { signals: unknown[]; pagination: { cursor: string | null } };
      expect(body.signals).toHaveLength(1);
      expect(body.pagination).toEqual({ cursor: null });
    });

    it("returns 404 when Thread does not exist", async () => {
      const res = await req(app, "GET", `${A}/threads/nonexistent/signals`);
      expect(res.status).toBe(404);
    });
  });

  describe("GET /accounts/:accountId/signals?status=", () => {
    it("returns quarantined signals (both visible and hidden) when status=quarantined", async () => {
      const s = makeSignal({ status: "quarantine_visible" });
      vi.mocked(threadDb.listPreThreadSignals).mockResolvedValueOnce(ok({ items: [s] }));
      const res = await req(app, "GET", `${A}/signals?status=quarantined`);
      expect(res.status).toBe(200);
      const body = await res.json() as { signals: Signal[]; pagination: { cursor: string | null } };
      expect(body.signals).toHaveLength(1);
      expect(threadDb.listPreThreadSignals).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "quarantined", expect.any(Object));
    });

    it("returns blocked signals when status=blocked", async () => {
      const s = makeSignal({ status: "block_hidden" });
      vi.mocked(threadDb.listPreThreadSignals).mockResolvedValueOnce(ok({ items: [s] }));
      const res = await req(app, "GET", `${A}/signals?status=blocked`);
      expect(res.status).toBe(200);
      expect(threadDb.listPreThreadSignals).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "blocked", expect.any(Object));
    });

    it("returns 400 when status param is missing", async () => {
      const res = await req(app, "GET", `${A}/signals`);
      expect(res.status).toBe(400);
    });

    it("returns 400 when status param is invalid", async () => {
      const res = await req(app, "GET", `${A}/signals?status=active`);
      expect(res.status).toBe(400);
    });
  });

  describe("PUT /accounts/:accountId/signals/:id/quarantineResponse", () => {
    it("blocks a quarantined signal", async () => {
      const s = makeSignal({ status: "quarantine_visible" });
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(s));
      const res = await req(app, "POST", `${A}/signals/SES%23msg-001/quarantineResponse`, { body: { status: "block_hidden" } });
      expect(res.status).toBe(200);
      expect(threadDb.updateSignalStatus).toHaveBeenCalledWith(TEST_ACCOUNT_ID, s.signalLookupId, "block_hidden");
    });

    it("records the block disposition (not the alias) when denying a quarantined signal", async () => {
      // The alias is created as an ingest invariant, so the handler only records the sender decision.
      const s = makeSignal({ status: "quarantine_visible" });
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(s));
      const res = await req(app, "POST", `${A}/signals/SES%23msg-001/quarantineResponse`, { body: { status: "block_hidden" } });
      expect(res.status).toBe(200);
      expect(accountDb.saveSender).toHaveBeenCalledWith(TEST_ACCOUNT_ID, s.data.recipientAddress, expect.any(String), "block_hidden");
      expect(accountDb.saveAlias).not.toHaveBeenCalled();
    });

    // Approve/reject/dismiss behavior — including the sender-disposition and alias invariants — is
    // covered end-to-end (handler + real processor) in quarantine-cascade.spec.ts. This suite mocks
    // the processor, so it no longer asserts the quarantine-approve path; only the pure request
    // validation (400/404) that lives entirely in the handler remains here.
    it("returns 422 when signal is already active", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "active" })));
      const res = await req(app, "POST", `${A}/signals/SES%23msg-001/quarantineResponse`, { body: { status: "active" } });
      expect(res.status).toBe(422);
    });

    it("returns 400 when body is missing status", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "quarantine_visible" })));
      const res = await req(app, "POST", `${A}/signals/SES%23msg-001/quarantineResponse`, { body: {} });
      expect(res.status).toBe(400);
    });

    it("returns 404 for unknown signal", async () => {
      const res = await req(app, "POST", `${A}/signals/nonexistent/quarantineResponse`, { body: { status: "active" } });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /accounts/:accountId/threads/:threadId/signals/:id", () => {
    it("returns full Signal detail", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ data: { htmlBody: "<p>Hello world</p>" } })));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001`);
      expect(res.status).toBe(200);
      const body = await res.json() as { signalId: string; data: { body?: string } };
      expect(body.signalId).toBe("SES#msg-001");
      expect(body.data.body).toBe("<p>Hello world</p>");
    });

    it("returns 404 for unknown Signal", async () => {
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/nonexistent`);
      expect(res.status).toBe(404);
    });
  });

  describe("GET /accounts/:accountId/threads/:threadId/signals/:id/raw", () => {
    it("type=display redirects (307) to the reconstructed content CDN display copy key", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal()));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001/raw?type=display`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("https://cdn.test/content/accounts/acct-test-001/extracted/SES#msg-001/raw-display.eml");
    });

    it("defaults to display when no type is given", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal()));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001/raw`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toContain("https://cdn.test/content/");
    });

    it("type=display always redirects — the key is reconstructed, never read from the signal", async () => {
      // The display copy key is deterministic; the backend redirects regardless of whether the
      // object exists. If the sanitizer never produced it, the CDN returns 404 to the client.
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal()));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001/raw?type=display`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("https://cdn.test/content/accounts/acct-test-001/extracted/SES#msg-001/raw-display.eml");
    });

    it("type=original redirects (307) to the presigned S3 URL of the true original", async () => {
      // type=original must serve the original from the email bucket, not the reconstructed display copy.
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal()));
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001/raw?type=original`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("https://signed.test/key");
    });

    it("type=original returns 404 'Raw email not available' once the original has expired from storage", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal()));
      rawEmailUrlStub.value = null;
      try {
        const res = await req(app, "GET", `${A}/threads/arc-001/signals/SES%23msg-001/raw?type=original`);
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ title: "Raw email not available", errorCode: "SIGNAL_NOT_FOUND" });
      } finally {
        rawEmailUrlStub.value = "https://signed.test/key";
      }
    });

    it("returns 404 for an unknown signal", async () => {
      const res = await req(app, "GET", `${A}/threads/arc-001/signals/nope/raw`);
      expect(res.status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------
  // Address format on the draft create/replace/patch routes — the app-side entry points for
  // to/from `{address, name?}`. `address` must be a bare addr-spec (a display name belongs in
  // the separate `name` field); these routes reject a decorated `"Name" <addr>` string in
  // `address` at 400 rather than letting it reach a draft, matching the ingest side's contract
  // that address and name are always split apart before storage.
  // ---------------------------------------------------------------------------

  describe("POST /accounts/:accountId/threads/:threadId/signals — create draft", () => {
    beforeEach(() => {
      vi.mocked(threadDb.getThread).mockResolvedValue(ok(makeThread()));
    });

    it("creates a draft with a bare to/from address and a separate display name", async () => {
      const res = await req(app, "POST", `${A}/threads/arc-001/signals`, {
        body: {
          from: { address: "me@example.com", name: "Me" },
          to: [{ address: "jane@example.com", name: "Jane Doe" }],
          subject: "Hello",
        },
      });
      expect(res.status).toBe(201);
      expect(threadDb.createSignal).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          from: { address: "me@example.com", name: "Me" },
          to: [{ address: "jane@example.com", name: "Jane Doe" }],
        }),
      }));
    });

    it("accepts a to/from address with no display name at all", async () => {
      const res = await req(app, "POST", `${A}/threads/arc-001/signals`, {
        body: { from: { address: "me@example.com" }, to: [{ address: "jane@example.com" }], subject: "Hello" },
      });
      expect(res.status).toBe(201);
    });

    it("rejects a display-name-decorated string in the from address field", async () => {
      const res = await req(app, "POST", `${A}/threads/arc-001/signals`, {
        body: { from: { address: "Me <me@example.com>" }, to: [{ address: "jane@example.com" }], subject: "Hello" },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVALID_REQUEST");
      expect(threadDb.createSignal).not.toHaveBeenCalled();
    });

    it("rejects a display-name-decorated string in a to address field", async () => {
      const res = await req(app, "POST", `${A}/threads/arc-001/signals`, {
        body: { from: { address: "me@example.com" }, to: [{ address: '"Doe, Jane" <jane@example.com>' }], subject: "Hello" },
      });
      expect(res.status).toBe(400);
      expect(threadDb.createSignal).not.toHaveBeenCalled();
    });

    it("rejects an empty to list", async () => {
      const res = await req(app, "POST", `${A}/threads/arc-001/signals`, {
        body: { from: { address: "me@example.com" }, to: [], subject: "Hello" },
      });
      expect(res.status).toBe(400);
    });

    it("returns 404 for an unknown thread", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(null));
      const res = await req(app, "POST", `${A}/threads/nope/signals`, {
        body: { from: { address: "me@example.com" }, to: [{ address: "jane@example.com" }], subject: "Hello" },
      });
      expect(res.status).toBe(404);
    });
  });

  describe("PUT /accounts/:accountId/threads/:threadId/signals/:id — replace draft", () => {
    beforeEach(() => {
      vi.mocked(threadDb.getThread).mockResolvedValue(ok(makeThread()));
      vi.mocked(threadDb.getSignalById).mockResolvedValue(ok(makeSignal({ status: "draft" })));
    });

    it("replaces a draft with a bare to/from address and a separate display name", async () => {
      const res = await req(app, "PUT", `${A}/threads/arc-001/signals/SES%23msg-001`, {
        body: {
          from: { address: "me@example.com", name: "Me" },
          to: [{ address: "jane@example.com", name: "Jane Doe" }],
          subject: "Hello",
        },
      });
      expect(res.status).toBe(200);
      expect(threadDb.updateSignal).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "SES#msg-001", expect.objectContaining({
        from: { address: "me@example.com", name: "Me" },
        to: [{ address: "jane@example.com", name: "Jane Doe" }],
      }));
    });

    it("rejects a display-name-decorated string in the from address field", async () => {
      const res = await req(app, "PUT", `${A}/threads/arc-001/signals/SES%23msg-001`, {
        body: { from: { address: '"Me" <me@example.com>' }, to: [{ address: "jane@example.com" }], subject: "Hello" },
      });
      expect(res.status).toBe(400);
      expect(threadDb.updateSignal).not.toHaveBeenCalled();
    });

    it("returns 400 when the signal is not a draft", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "active" })));
      const res = await req(app, "PUT", `${A}/threads/arc-001/signals/SES%23msg-001`, {
        body: { from: { address: "me@example.com" }, to: [{ address: "jane@example.com" }], subject: "Hello" },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("SIGNAL_NOT_DRAFT");
    });
  });

  describe("PATCH /accounts/:accountId/threads/:threadId/signals/:id — draft update", () => {
    it("updates a draft signal and returns 200 + full resource", async () => {
      const draft = makeSignal({ status: "draft" });
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(draft));
      vi.mocked(threadDb.updateSignal).mockResolvedValueOnce(ok({ ...draft, data: { ...draft.data, subject: "Updated subject" } }));
      const res = await req(app, "PATCH", `${A}/threads/arc-001/signals/SES%23msg-001`, { body: { subject: "Updated subject" } });
      expect(res.status).toBe(200);
      const body = await res.json() as Signal;
      expect(body.data.subject).toBe("Updated subject");
      expect(threadDb.updateSignal).toHaveBeenCalledWith(TEST_ACCOUNT_ID, draft.signalLookupId, expect.objectContaining({ subject: "Updated subject" }));
    });

    it("updates the to address list with a mix of named and bare recipients", async () => {
      const draft = makeSignal({ status: "draft" });
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(draft));
      const res = await req(app, "PATCH", `${A}/threads/arc-001/signals/SES%23msg-001`, {
        body: { to: [{ address: "jane@example.com", name: "Jane Doe" }, { address: "bob@example.com" }] },
      });
      expect(res.status).toBe(200);
      expect(threadDb.updateSignal).toHaveBeenCalledWith(TEST_ACCOUNT_ID, draft.signalLookupId, expect.objectContaining({
        to: [{ address: "jane@example.com", name: "Jane Doe" }, { address: "bob@example.com" }],
      }));
    });

    it("rejects a display-name-decorated string in a to address field", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "draft" })));
      const res = await req(app, "PATCH", `${A}/threads/arc-001/signals/SES%23msg-001`, {
        body: { to: [{ address: "Jane Doe <jane@example.com>" }] },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVALID_REQUEST");
      expect(threadDb.updateSignal).not.toHaveBeenCalled();
    });

    it("returns 400 when signal is not a draft", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "active" })));
      const res = await req(app, "PATCH", `${A}/threads/arc-001/signals/SES%23msg-001`, { body: { subject: "x" } });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("SIGNAL_NOT_EDITABLE");
    });

    it("returns 404 for unknown signal", async () => {
      const res = await req(app, "PATCH", `${A}/threads/arc-001/signals/nonexistent`, { body: { subject: "x" } });
      expect(res.status).toBe(404);
    });
  });

  describe("POST /accounts/:accountId/threads/:threadId/signals/:id/send — send draft", () => {
    it("sends a draft signal and returns 200 + updated signal", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "draft", data: { from: { address: "user@example.com" } } })));
      const res = await req(app, "POST", `${A}/threads/arc-001/signals/SES%23msg-001/send`);
      expect(res.status).toBe(200);
      expect(threadDb.updateSignalSendStatus).toHaveBeenCalledOnce();
    });

    it("returns 400 when signal is not a draft", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "active" })));
      const res = await req(app, "POST", `${A}/threads/arc-001/signals/SES%23msg-001/send`);
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("SIGNAL_NOT_DRAFT");
    });

    it("returns 404 for unknown signal", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread()));
      const res = await req(app, "POST", `${A}/threads/arc-001/signals/nonexistent/send`);
      expect(res.status).toBe(404);
    });

    // Defense-in-depth: create/replace/patch already reject a decorated address in `.address`,
    // but this re-checks at send time so a draft written before that validation existed (or
    // written any other way `.address` could end up malformed) still can't go out.
    it("returns 400 INVALID_EMAIL when a stored draft's address is display-name-decorated", async () => {
      vi.mocked(threadDb.getThread).mockResolvedValueOnce(ok(makeThread({ recipientAddress: "user@example.com" })));
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({
        status: "draft",
        data: { from: { address: "user@example.com" }, to: [{ address: '"Doe, Jane" <jane@example.com>' }] },
      })));
      const res = await req(app, "POST", `${A}/threads/arc-001/signals/SES%23msg-001/send`);
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVALID_EMAIL");
      expect(threadDb.updateSignalSendStatus).not.toHaveBeenCalled();
    });
  });

  describe("DELETE /accounts/:accountId/threads/:threadId/signals/:id — discard draft", () => {
    it("deletes a draft signal and returns 204", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "draft" })));
      const res = await req(app, "DELETE", `${A}/threads/arc-001/signals/SES%23msg-001`);
      expect(res.status).toBe(204);
      expect(threadDb.deleteSignal).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "SES#msg-001");
    });

    it("returns 400 when signal is not a draft", async () => {
      vi.mocked(threadDb.getSignalById).mockResolvedValueOnce(ok(makeSignal({ status: "active" })));
      const res = await req(app, "DELETE", `${A}/threads/arc-001/signals/SES%23msg-001`);
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("SIGNAL_NOT_DRAFT");
    });

    it("returns 404 for unknown signal", async () => {
      const res = await req(app, "DELETE", `${A}/threads/arc-001/signals/nonexistent`);
      expect(res.status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // View routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/views", () => {
    it("returns all Views in named envelope", async () => {
      vi.mocked(accountDb.listViews).mockResolvedValueOnce(ok([makeView(), makeView({ id: "view-002" })]));
      const res = await req(app, "GET", `${A}/views`);
      expect(res.status).toBe(200);
      const body = await res.json() as { views: View[] };
      expect(body.views).toHaveLength(2);
    });
  });

  describe("POST /accounts/:accountId/views", () => {
    it("creates a View and returns 201", async () => {
      vi.mocked(accountDb.createView).mockResolvedValueOnce(ok(makeView({ id: "view-new" }) as never));
      const res = await req(app, "POST", `${A}/views`, {
        body: { name: "Invoices", workflow: "payments", sortField: "lastSignalAt", sortDirection: "desc" },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createView).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, expect.objectContaining({ name: "Invoices", workflow: "payments" }),
      );
    });

    it("returns 400 when name is missing", async () => {
      const res = await req(app, "POST", `${A}/views`, { body: { workflow: "payments" } });
      expect(res.status).toBe(400);
    });

    it("returns 400 when workflow is invalid", async () => {
      const res = await req(app, "POST", `${A}/views`, { body: { name: "Bad", workflow: "not-a-workflow" } });
      expect(res.status).toBe(400);
    });
  });

  describe("PATCH /accounts/:accountId/views/:id", () => {
    it("updates View properties", async () => {
      vi.mocked(accountDb.getView).mockResolvedValueOnce(ok(makeView()));
      const res = await req(app, "PATCH", `${A}/views/view-001`, { body: { name: "Updated", color: "#00ff00" } });
      expect(res.status).toBe(200);
      expect(accountDb.updateView).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "view-001", expect.objectContaining({ name: "Updated" }),
      );
    });

    it("returns 404 for unknown View", async () => {
      const res = await req(app, "PATCH", `${A}/views/nonexistent`, { body: { name: "X" } });
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /accounts/:accountId/views/:id", () => {
    it("deletes the View", async () => {
      vi.mocked(accountDb.getView).mockResolvedValueOnce(ok(makeView()));
      const res = await req(app, "DELETE", `${A}/views/view-001`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteView).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "view-001");
    });
  });

  // -------------------------------------------------------------------------
  // Label routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/labels", () => {
    it("returns all Labels in named envelope", async () => {
      vi.mocked(accountDb.listLabels).mockResolvedValueOnce(ok([makeLabel()]));
      const res = await req(app, "GET", `${A}/labels`);
      expect(res.status).toBe(200);
      const body = await res.json() as { labels: Label[] };
      expect(body.labels).toHaveLength(1);
    });
  });

  describe("POST /accounts/:accountId/labels", () => {
    it("creates a Label and returns 201", async () => {
      vi.mocked(accountDb.createLabel).mockResolvedValueOnce(ok(makeLabel() as never));
      const res = await req(app, "POST", `${A}/labels`, { body: { name: "urgent", applyInstruction: "Apply to time-sensitive emails requiring immediate action", color: "#ff0000" } });
      expect(res.status).toBe(201);
      expect(accountDb.createLabel).toHaveBeenCalledWith(TEST_ACCOUNT_ID, expect.objectContaining({ name: "urgent" }));
    });

    it("returns 400 when name is missing", async () => {
      const res = await req(app, "POST", `${A}/labels`, { body: { applyInstruction: "test", color: "#ff0000" } });
      expect(res.status).toBe(400);
    });
  });

  describe("PATCH /accounts/:accountId/labels/:id", () => {
    it("updates Label", async () => {
      vi.mocked(accountDb.listLabels).mockResolvedValueOnce(ok([makeLabel()]));
      const res = await req(app, "PATCH", `${A}/labels/label-001`, { body: { name: "billing" } });
      expect(res.status).toBe(200);
      expect(accountDb.updateLabel).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "label-001", expect.objectContaining({ name: "billing" }),
      );
    });

    it("returns 404 for unknown Label", async () => {
      vi.mocked(accountDb.listLabels).mockResolvedValueOnce(ok([]));
      const res = await req(app, "PATCH", `${A}/labels/nonexistent`, { body: { name: "x" } });
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /accounts/:accountId/labels/:id", () => {
    it("deletes the Label", async () => {
      vi.mocked(accountDb.listLabels).mockResolvedValueOnce(ok([makeLabel()]));
      const res = await req(app, "DELETE", `${A}/labels/label-001`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteLabel).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "label-001");
    });
  });

  // -------------------------------------------------------------------------
  // Rule routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/rules", () => {
    it("returns all Rules in named envelope", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule()]));
      const res = await req(app, "GET", `${A}/rules`);
      expect(res.status).toBe(200);
      const body = await res.json() as { rules: Rule[] };
      expect(body.rules).toHaveLength(1);
    });
  });

  describe("POST /accounts/:accountId/rules", () => {
    it("creates a Rule and returns 201", async () => {
      vi.mocked(accountDb.createRule).mockResolvedValueOnce(ok(makeRule() as never));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Archive newsletters", condition: '{"==": []}', actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createRule).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, expect.objectContaining({ name: "Archive newsletters" }),
      );
    });

    it("returns 400 when name is missing", async () => {
      const res = await req(app, "POST", `${A}/rules`, { body: { condition: "{}", actions: [{ type: "archive" }] } });
      expect(res.status).toBe(400);
    });

    it("returns 400 when actions array is empty", async () => {
      const res = await req(app, "POST", `${A}/rules`, { body: { name: "Bad", condition: "{}", actions: [] } });
      expect(res.status).toBe(400);
    });
  });

  describe("PATCH /accounts/:accountId/rules/:id", () => {
    it("updates Rule properties", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule()]));
      const res = await req(app, "PATCH", `${A}/rules/rule-001`, { body: { name: "Updated rule" } });
      expect(res.status).toBe(200);
      expect(accountDb.updateRule).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "rule-001", expect.objectContaining({ name: "Updated rule" }),
      );
    });

    it("returns 404 for unknown Rule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([]));
      const res = await req(app, "PATCH", `${A}/rules/nonexistent`, { body: { name: "x" } });
      expect(res.status).toBe(404);
    });

    it("enables/disables a system rule via status without touching updateRule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM" })]));
      const res = await req(app, "PATCH", `${A}/rules/SR-02`, { body: { status: "disabled" } });
      expect(res.status).toBe(200);
      expect(accountDb.upsertSystemRuleOverride).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "SR-02", { status: "disabled", priorityOrder: undefined });
      expect(accountDb.updateRule).not.toHaveBeenCalled();
    });

    it("reorders a system rule via priorityOrder without touching updateRule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM", priorityOrder: 150 })]));
      const res = await req(app, "PATCH", `${A}/rules/SR-02`, { body: { priorityOrder: 1850 } });
      expect(res.status).toBe(200);
      expect(accountDb.upsertSystemRuleOverride).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "SR-02", { status: undefined, priorityOrder: 1850 });
      expect(accountDb.updateRule).not.toHaveBeenCalled();
      const body = await res.json() as Rule;
      expect(body.priorityOrder).toBe(1850);
    });

    it("allows status and priorityOrder together on a system rule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM", priorityOrder: 150 })]));
      const res = await req(app, "PATCH", `${A}/rules/SR-02`, { body: { status: "disabled", priorityOrder: 1850 } });
      expect(res.status).toBe(200);
      expect(accountDb.upsertSystemRuleOverride).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "SR-02", { status: "disabled", priorityOrder: 1850 });
    });

    it("rejects mutating a system rule's non-status/priorityOrder fields", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM" })]));
      const res = await req(app, "PATCH", `${A}/rules/SR-02`, { body: { name: "Hijacked" } });
      expect(res.status).toBe(403);
      const body = await res.json() as { errorCode?: string };
      expect(body.errorCode).toBe("SYSTEM_RULE_IMMUTABLE");
      expect(accountDb.upsertSystemRuleOverride).not.toHaveBeenCalled();
    });

    it("rejects a system rule PATCH with no recognized fields", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM" })]));
      const res = await req(app, "PATCH", `${A}/rules/SR-02`, { body: {} });
      expect(res.status).toBe(403);
      const body = await res.json() as { errorCode?: string };
      expect(body.errorCode).toBe("SYSTEM_RULE_IMMUTABLE");
    });
  });

  describe("DELETE /accounts/:accountId/rules/:id", () => {
    it("deletes the Rule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule()]));
      const res = await req(app, "DELETE", `${A}/rules/rule-001`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteRule).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "rule-001");
    });

    it("refuses to delete a system rule", async () => {
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([makeRule({ id: "SR-02", accountId: "SYSTEM" })]));
      const res = await req(app, "DELETE", `${A}/rules/SR-02`);
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode?: string };
      expect(body.errorCode).toBe("SYSTEM_RULE_IMMUTABLE");
      expect(accountDb.deleteRule).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Domain routes
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/domains", () => {
    it("returns all Domains in named envelope", async () => {
      vi.mocked(accountDb.listDomains).mockResolvedValueOnce(ok([makeDomain()]));
      const res = await req(app, "GET", `${A}/domains`);
      expect(res.status).toBe(200);
      const body = await res.json() as { domains: Domain[] };
      expect(body.domains).toHaveLength(1);
    });
  });

  describe("POST /accounts/:accountId/domains", () => {
    it("adds a Domain and returns 201", async () => {
      vi.mocked(accountDb.createDomain).mockResolvedValueOnce(ok(makeDomain() as never));
      const res = await req(app, "POST", `${A}/domains`, { body: { domain: "example.com" } });
      expect(res.status).toBe(201);
      expect(accountDb.createDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
    });

    it("runs the same verification as Re-check DNS on the stored domain and returns its records", async () => {
      const created = makeDomain({ domain: "example.com" });
      const records: DnsRecord[] = [{ name: "example.com", type: "MX", value: "10 mx.platform.email.rhosys.cloud", currentValue: "10 mx.platform.email.rhosys.cloud", status: "verified" }];
      vi.mocked(accountDb.createDomain).mockResolvedValueOnce(ok(created));
      domainVerifier.verify.mockResolvedValueOnce(ok({ ...created, records, receivingSetupComplete: true, senderSetupComplete: false }));

      const res = await req(app, "POST", `${A}/domains`, { body: { domain: "example.com" } });

      expect(domainVerifier.verify).toHaveBeenCalledWith(created);
      const body = await res.json() as { receivingSetupComplete: boolean; records: DnsRecord[] };
      expect(body.receivingSetupComplete).toBe(true);
      expect(body.records).toEqual(records);
    });

    it("re-adding a domain the account already has verifies the existing row again", async () => {
      const existing = makeDomain({ domain: "example.com", receivingSetupComplete: true, senderSetupComplete: true });
      vi.mocked(accountDb.resolveAccountForDomain).mockResolvedValueOnce(ok(TEST_ACCOUNT_ID));
      vi.mocked(accountDb.createDomain).mockResolvedValueOnce(ok(existing));

      const res = await req(app, "POST", `${A}/domains`, { body: { domain: "example.com" } });

      expect(res.status).toBe(201);
      expect(domainVerifier.verify).toHaveBeenCalledWith(existing);
    });

    it("returns 500 when the verification result cannot be stored", async () => {
      vi.mocked(accountDb.createDomain).mockResolvedValueOnce(ok(makeDomain()));
      domainVerifier.verify.mockResolvedValueOnce(err(dbError(new Error("ddb down"))));

      const res = await req(app, "POST", `${A}/domains`, { body: { domain: "example.com" } });

      expect(res.status).toBe(500);
    });

    it("does not verify a domain another account owns", async () => {
      vi.mocked(accountDb.resolveAccountForDomain).mockResolvedValueOnce(ok("someone-else"));

      const res = await req(app, "POST", `${A}/domains`, { body: { domain: "example.com" } });

      expect(res.status).toBe(409);
      expect(domainVerifier.verify).not.toHaveBeenCalled();
    });

    it("returns 400 when domain is missing", async () => {
      const res = await req(app, "POST", `${A}/domains`, { body: {} });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /accounts/:accountId/domains/:id — DNS records", () => {
    it("returns records array alongside domain data", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      const res = await req(app, "GET", `${A}/domains/example.com`);
      expect(res.status).toBe(200);
      const body = await res.json() as { records: Array<{ type: string; name: string; value: string; status: string }> };
      expect(Array.isArray(body.records)).toBe(true);
      expect(body.records.length).toBe(4); // MX, DKIM, SPF (CNAME), DMARC
      expect(body.records[0]).toHaveProperty("type");
      expect(body.records[0]).toHaveProperty("status");
    });

    it("returns exactly 4 records with correct types: MX, CNAME, CNAME, CNAME", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      const res = await req(app, "GET", `${A}/domains/example.com`);
      const body = await res.json() as { records: Array<{ type: string }> };
      expect(body.records.map((r) => r.type)).toEqual(["MX", "CNAME", "CNAME", "CNAME"]);
    });

    it("returns status=pending for every record when domain has never been health-checked", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain())); // no lastCheckedAt
      const res = await req(app, "GET", `${A}/domains/example.com`);
      const body = await res.json() as { records: Array<{ status: string }> };
      expect(body.records.every((r) => r.status === "pending")).toBe(true);
    });

    it("returns each record exactly as the last health check stored it, including pending and failing", async () => {
      const stored: DnsRecord[] = [
        { name: "example.com", type: "MX", value: "10 mx.platform.email.rhosys.cloud", currentValue: "10 mx.platform.email.rhosys.cloud", status: "verified" },
        { name: "mail._domainkey.example.com", type: "CNAME", value: "mail._domainkey.platform.email.rhosys.cloud", currentValue: "wrong.example.net", status: "failing" },
        { name: "bounce.example.com", type: "CNAME", value: "bounce.platform.email.rhosys.cloud", status: "pending" },
        { name: "_dmarc.example.com", type: "CNAME", value: "_dmarc.platform.email.rhosys.cloud", currentValue: "v=DMARC1; p=none", status: "verified" },
      ];
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(
        ok(makeDomain({ lastCheckedAt: "2024-01-15T00:00:00Z", records: stored })),
      );
      const res = await req(app, "GET", `${A}/domains/example.com`);
      const body = await res.json() as { records: DnsRecord[] };
      expect(body.records).toEqual(stored);
    });

    it("never reports a record the customer has not added as verified after a check", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(
        ok(makeDomain({
          lastCheckedAt: "2024-01-15T00:00:00Z",
          records: [{ name: "_dmarc.example.com", type: "CNAME", value: "_dmarc.platform.email.rhosys.cloud", status: "pending" }],
        })),
      );
      const res = await req(app, "GET", `${A}/domains/example.com`);
      const body = await res.json() as { records: DnsRecord[] };
      expect(body.records.find((r) => r.name === "_dmarc.example.com")!.status).toBe("pending");
    });

    it("records include correct name patterns for the registered domain", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(
        ok(makeDomain({ domain: "acme.io", lastCheckedAt: "2024-01-15T00:00:00Z" })),
      );
      const res = await req(app, "GET", `${A}/domains/acme.io`);
      const body = await res.json() as { records: Array<{ name: string; type: string }> };
      const names = body.records.map((r) => r.name);
      expect(names).toContain("acme.io");                        // MX
      expect(names).toContain("mail._domainkey.acme.io");        // DKIM CNAME
      expect(names).toContain("bounce.acme.io");                 // SPF CNAME
      expect(names).toContain("_dmarc.acme.io");                 // DMARC CNAME
    });
  });

  describe("PATCH /accounts/:accountId/domains/:id (Re-check DNS)", () => {
    it("runs the shared verifier on the stored domain and returns what it stored", async () => {
      const stored = makeDomain({ domain: "example.com" });
      const records: DnsRecord[] = [
        { name: "example.com", type: "MX", value: "10 mx.platform.email.rhosys.cloud", currentValue: "10 mx.platform.email.rhosys.cloud", status: "verified" },
        { name: "mail._domainkey.example.com", type: "CNAME", value: "mail._domainkey.platform.email.rhosys.cloud", status: "failing" },
        { name: "bounce.example.com", type: "CNAME", value: "bounce.platform.email.rhosys.cloud", currentValue: "bounce.platform.email.rhosys.cloud", status: "verified" },
        { name: "_dmarc.example.com", type: "CNAME", value: "_dmarc.platform.email.rhosys.cloud", currentValue: "v=DMARC1; p=none", status: "verified" },
      ];
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(stored));
      domainVerifier.verify.mockResolvedValueOnce(ok({ ...stored, records, receivingSetupComplete: true, senderSetupComplete: false }));

      const res = await req(app, "PATCH", `${A}/domains/example.com`);

      expect(res.status).toBe(200);
      expect(domainVerifier.verify).toHaveBeenCalledWith(stored);
      const body = await res.json() as { receivingSetupComplete: boolean; senderSetupComplete: boolean; records: DnsRecord[] };
      expect(body.receivingSetupComplete).toBe(true);
      expect(body.senderSetupComplete).toBe(false);
      expect(body.records).toEqual(records);
    });

    it("returns 404 without checking DNS when the domain is not registered to the account", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(null));

      const res = await req(app, "PATCH", `${A}/domains/unknown.example`);

      expect(res.status).toBe(404);
      expect(domainVerifier.verify).not.toHaveBeenCalled();
    });

    it("returns 500 when the verification result cannot be stored", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      domainVerifier.verify.mockResolvedValueOnce(err(dbError(new Error("ddb down"))));

      const res = await req(app, "PATCH", `${A}/domains/example.com`);

      expect(res.status).toBe(500);
    });
  });

  describe("DELETE /accounts/:accountId/domains/:id", () => {
    it("removes the Domain", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      const res = await req(app, "DELETE", `${A}/domains/example.com`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
    });

    it("removes the domain from SES before soft-deleting the row", async () => {
      const order: string[] = [];
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "example.com" })));
      domainIdentityService.deregister.mockImplementationOnce(async () => { order.push("ses"); return ok(undefined); });
      vi.mocked(accountDb.deleteDomain).mockImplementationOnce(async () => { order.push("db"); return ok(undefined); });

      await req(app, "DELETE", `${A}/domains/example.com`);

      expect(domainIdentityService.deregister).toHaveBeenCalledWith("example.com", TEST_ACCOUNT_ID);
      expect(order).toEqual(["ses", "db"]);
    });

    it("keeps the domain and returns 500 when it cannot be removed from SES", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      domainIdentityService.deregister.mockResolvedValueOnce(err(dbError(new Error("ses throttled"))));

      const res = await req(app, "DELETE", `${A}/domains/example.com`);

      expect(res.status).toBe(500);
      expect(accountDb.deleteDomain).not.toHaveBeenCalled();
    });

    it("cascades to delete every alias on the domain and audits both deletions", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      const aliasOne = makeAlias({ aliasAddress: "one@example.com", aliasName: "one" });
      const aliasTwo = makeAlias({ aliasAddress: "two@example.com", aliasName: "two" });
      vi.mocked(accountDb.listAliasesForDomain).mockResolvedValueOnce(ok([aliasOne, aliasTwo]));

      const res = await req(app, "DELETE", `${A}/domains/example.com`);

      expect(res.status).toBe(204);
      expect(accountDb.listAliasesForDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
      expect(accountDb.deleteAlias).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "one@example.com");
      expect(accountDb.deleteAlias).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "two@example.com");
      expect(accountDb.deleteDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID, action: "deleted", resourceType: "alias", resourceId: "one@example.com",
      }));
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID, action: "deleted", resourceType: "alias", resourceId: "two@example.com",
      }));
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID, action: "deleted", resourceType: "domain", resourceId: "example.com",
      }));
    });
  });

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Search (vector)
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/threads?q= (vector search)", () => {
    let embeddingGenerator: { generateForModel: ReturnType<typeof vi.fn> };
    let threadMatcherMock: { searchByVector: ReturnType<typeof vi.fn>; searchByRecipientAddresses: ReturnType<typeof vi.fn> };
    let searchApp: ReturnType<typeof createApp>;

    beforeEach(() => {
      embeddingGenerator = { generateForModel: vi.fn().mockResolvedValue(ok({ modelId: "amazon.titan-embed-text-v2:0", vector: [0.1, 0.2], dimensions: 1024 })) };
      threadMatcherMock = { searchByVector: vi.fn().mockResolvedValue(ok([])), searchByRecipientAddresses: vi.fn().mockResolvedValue(ok([])) };
      searchApp = createApp(makeAppDeps({ threadDb: threadDb as unknown as ThreadDatabase, accountDb: accountDb as unknown as AccountDatabase, auditDb: auditDb as unknown as AuditDatabase, auth, access, logger: createMockLogger(), forwardingService, jobDispatcher: { dispatchReindex: vi.fn(), dispatchSegment: vi.fn() } as never, draftSendDispatcher, accountCreationStarter: { start: vi.fn() }, contentCdnBaseUrl: "https://cdn.test", astValidator, billingHandler: new BillingHandler(), emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn() } as unknown as EmailService, domainIdentityService: { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) }, calendarForwarder: { forwardInvite: vi.fn().mockResolvedValue(ok(undefined)), sendReply: vi.fn().mockResolvedValue(ok({ messageId: "stub" })) } as unknown as CalendarForwarder, schedulerClient: { scheduleMessage: vi.fn().mockResolvedValue(ok(undefined)), deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)) } as never, embeddingGenerator: embeddingGenerator as never, threadMatcher: threadMatcherMock as never }));
    });

    it("returns 400 when query is shorter than 3 characters", async () => {
      const res = await req(searchApp, "GET", `${A}/threads?q=ab`);
      expect(res.status).toBe(400);
    });

    it("returns 400 when query is longer than 64 characters", async () => {
      const longQuery = "a".repeat(65);
      const res = await req(searchApp, "GET", `${A}/threads?q=${longQuery}`);
      expect(res.status).toBe(400);
    });

    it("returns 503 when embedding generation fails", async () => {
      embeddingGenerator.generateForModel.mockResolvedValueOnce(err({ kind: "bedrock_error", message: "timeout", modelId: "m", cause: new Error("timeout") }));
      const res = await req(searchApp, "GET", `${A}/threads?q=invoice+from+stripe`);
      expect(res.status).toBe(503);
    });

    it("returns 503 when vector search fails", async () => {
      threadMatcherMock.searchByVector.mockResolvedValueOnce(err({ kind: "db_error", message: "conn reset", cause: new Error("conn reset") }));
      const res = await req(searchApp, "GET", `${A}/threads?q=invoice+from+stripe`);
      expect(res.status).toBe(503);
    });

    it("returns 500 when batchGetThreads fails", async () => {
      threadMatcherMock.searchByVector.mockResolvedValueOnce(ok(["arc-001"]));
      vi.mocked(threadDb.batchGetThreads).mockResolvedValueOnce(err({ kind: "db_error", message: "dynamo error", cause: new Error("dynamo error") }));
      const res = await req(searchApp, "GET", `${A}/threads?q=invoice+from+stripe`);
      expect(res.status).toBe(500);
    });

    it("returns 200 with empty results when vector search finds nothing", async () => {
      threadMatcherMock.searchByVector.mockResolvedValueOnce(ok([]));
      const res = await req(searchApp, "GET", `${A}/threads?q=invoice+from+stripe`);
      expect(res.status).toBe(200);
      const body = await res.json() as { threads: unknown[]; pagination: { cursor: null } };
      expect(body.threads).toEqual([]);
      expect(body.pagination).toEqual({ cursor: null });
    });

    it("lists threads at an alias containing the query first, then the vector matches, each thread once", async () => {
      vi.mocked(accountDb.listAliases).mockResolvedValueOnce(ok([
        makeAlias({ aliasAddress: "meetup@warrenparad.net", aliasName: "meetup" }),
        makeAlias({ aliasAddress: "Meetups@other.example", aliasName: "Meetups" }),
        makeAlias({ aliasAddress: "bank@warrenparad.net", aliasName: "bank" }),
      ]));
      threadMatcherMock.searchByRecipientAddresses.mockResolvedValueOnce(ok(["arc-alias", "arc-both"]));
      threadMatcherMock.searchByVector.mockResolvedValueOnce(ok(["arc-both", "arc-vector"]));
      vi.mocked(threadDb.batchGetThreads).mockResolvedValueOnce(ok([makeThread({ id: "arc-vector" }), makeThread({ id: "arc-alias" }), makeThread({ id: "arc-both" })]));

      const res = await req(searchApp, "GET", `${A}/threads?q=MeetUp`);

      expect(res.status).toBe(200);
      expect(threadMatcherMock.searchByRecipientAddresses).toHaveBeenCalledWith(TEST_ACCOUNT_ID, ["meetup@warrenparad.net", "Meetups@other.example"], 10);
      expect(threadDb.batchGetThreads).toHaveBeenCalledWith(TEST_ACCOUNT_ID, ["arc-alias", "arc-both", "arc-vector"]);
      const body = await res.json() as { threads: Array<{ threadId: string }> };
      expect(body.threads.map(t => t.threadId)).toEqual(["arc-alias", "arc-both", "arc-vector"]);
    });

    it("returns 500 when the account's aliases cannot be read", async () => {
      vi.mocked(accountDb.listAliases).mockResolvedValueOnce(err({ kind: "db_error", message: "dynamo error", cause: new Error("dynamo error") }));
      const res = await req(searchApp, "GET", `${A}/threads?q=meetup`);
      expect(res.status).toBe(500);
    });

    it("returns 503 when the alias search fails", async () => {
      vi.mocked(accountDb.listAliases).mockResolvedValueOnce(ok([makeAlias({ aliasAddress: "meetup@warrenparad.net", aliasName: "meetup" })]));
      threadMatcherMock.searchByRecipientAddresses.mockResolvedValueOnce(err({ kind: "aurora_error", type: "unrecognized", operation: "searchByRecipientAddresses", message: "conn reset", cause: new Error("conn reset") }));
      const res = await req(searchApp, "GET", `${A}/threads?q=meetup`);
      expect(res.status).toBe(503);
    });

    it("returns 200 with hydrated results", async () => {
      threadMatcherMock.searchByVector.mockResolvedValueOnce(ok(["arc-001"]));
      vi.mocked(threadDb.batchGetThreads).mockResolvedValueOnce(ok([makeThread()]));
      const res = await req(searchApp, "GET", `${A}/threads?q=invoice+from+stripe`);
      expect(res.status).toBe(200);
      const body = await res.json() as { threads: unknown[]; pagination: { cursor: null } };
      expect(body.threads).toHaveLength(1);
      expect(body.pagination).toEqual({ cursor: null });
    });
  });

  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId", () => {
    it("returns the account config", async () => {
      vi.mocked(accountDb.getAccount).mockResolvedValueOnce(ok(makeAccount()));
      const res = await req(app, "GET", `${A}`);
      expect(res.status).toBe(200);
      const body = await res.json() as { accountId: string };
      expect(body.accountId).toBe(TEST_ACCOUNT_ID);
    });

    it("returns 404 when account does not exist yet", async () => {
      const res = await req(app, "GET", `${A}`);
      expect(res.status).toBe(404);
    });
  });

  describe("PATCH /accounts/:accountId", () => {
    it("updates digest settings when forwarding target is verified", async () => {
      vi.mocked(accountDb.getForwardingTarget).mockResolvedValueOnce(ok(makeForwardingTarget({ status: "verified" })));
      const res = await req(app, "PATCH", `${A}`, {
        body: { digest: { frequency: "daily", forwardingTargetId: "fwd-123" } },
      });
      expect(res.status).toBe(200);
      expect(accountDb.updateAccount).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ digest: { frequency: "daily", forwardingTargetId: "fwd-123" } }),
      );
    });

    it("updates retentionDuration", async () => {
      const res = await req(app, "PATCH", `${A}`, { body: { retentionDuration: "P3M" } });
      expect(res.status).toBe(200);
      expect(accountDb.updateAccount).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, expect.objectContaining({ retentionDuration: "P3M" }),
      );
    });

    it("updates account filtering config including blockOnboardingEmails", async () => {
      const res = await req(app, "PATCH", `${A}`, {
        body: { filtering: { defaultFilterMode: "block", blockOnboardingEmails: true } },
      });
      expect(res.status).toBe(200);
      expect(accountDb.updateAccount).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ filtering: { defaultFilterMode: "block", blockOnboardingEmails: true } }),
      );
    });

    it("accepts valid timezone from allowlist", async () => {
      const res = await req(app, "PATCH", `${A}`, { body: { timezone: "Europe/Zurich" } });
      expect(res.status).toBe(200);
      expect(accountDb.updateAccount).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID,
        expect.objectContaining({ timezone: "Europe/Zurich" }),
      );
    });

    it("rejects invalid timezone with 400", async () => {
      const res = await req(app, "PATCH", `${A}`, { body: { timezone: "Not/A_Timezone" } });
      expect(res.status).toBe(400);
      expect(accountDb.updateAccount).not.toHaveBeenCalled();
    });

    it("rejects timezone with wrong casing (case-sensitive)", async () => {
      const res = await req(app, "PATCH", `${A}`, { body: { timezone: "europe/london" } });
      expect(res.status).toBe(400);
      expect(accountDb.updateAccount).not.toHaveBeenCalled();
    });

  });

  // -------------------------------------------------------------------------
  // Account user management
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/users", () => {
    it("returns list of users in named envelope", async () => {
      const users: AccountUser[] = [
        { userId: "user-1", role: "admin" },
        { userId: "user-2", role: "member" },
      ];
      vi.mocked(access.listUsers).mockReturnValueOnce(Promise.resolve(ok(users)));
      const res = await req(app, "GET", `${A}/users`);
      expect(res.status).toBe(200);
      const body = await res.json() as { users: AccountUser[]; pagination: { cursor: null } };
      expect(body.users).toHaveLength(2);
      expect(body.pagination).toEqual({ cursor: null });
      expect(access.listUsers).toHaveBeenCalledWith(TEST_ACCOUNT_ID);
    });

    it("returns 501 when access service is not configured", async () => {
      app = createApp(makeAppDeps({ threadDb: threadDb as unknown as ThreadDatabase, accountDb: accountDb as unknown as AccountDatabase, auditDb: auditDb as unknown as AuditDatabase, auth, access: undefined as never, logger: createMockLogger(), forwardingService: { sendVerification: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))) }, jobDispatcher: { dispatchReindex: vi.fn(), dispatchSegment: vi.fn() } as never, draftSendDispatcher: { dispatch: vi.fn().mockResolvedValue(ok(undefined)) } as never, accountCreationStarter: { start: vi.fn() }, contentCdnBaseUrl: "https://cdn.test", astValidator: { validateAstBatch: vi.fn().mockResolvedValue(ok(undefined)) } as never, billingHandler: new BillingHandler(), emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn() } as unknown as EmailService, domainIdentityService: { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) }, calendarForwarder: { forwardInvite: vi.fn().mockResolvedValue(ok(undefined)), sendReply: vi.fn().mockResolvedValue(ok({ messageId: "stub" })) } as unknown as CalendarForwarder, schedulerClient: { scheduleMessage: vi.fn().mockResolvedValue(ok(undefined)), deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)) } as never }));
      const res = await req(app, "GET", `${A}/users`);
      expect(res.status).toBe(501);
    });
  });

  describe("POST /accounts/:accountId/users", () => {
    it("creates an invite and returns 201 for valid email and role", async () => {
      const res = await req(app, "POST", `${A}/users`, { body: { email: "new-user@example.com", role: "member" } });
      expect(res.status).toBe(201);
      expect(access.createInvite).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "new-user@example.com", "member");
    });

    it("returns 400 with INVALID_EMAIL when email fails validation", async () => {
      const res = await req(app, "POST", `${A}/users`, { body: { email: "not-an-email", role: "member" } });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVALID_EMAIL");
    });

    it("returns 400 when role is missing", async () => {
      const res = await req(app, "POST", `${A}/users`, { body: { email: "user@example.com" } });
      expect(res.status).toBe(400);
    });

    it("returns 400 when role is invalid", async () => {
      const res = await req(app, "POST", `${A}/users`, { body: { email: "u1@example.com", role: "superadmin" } });
      expect(res.status).toBe(400);
    });

    it("returns 422 with INVITE_CREATION_FAILED when Authress createInvite errors", async () => {
      vi.mocked(access.createInvite).mockReturnValueOnce(
        Promise.resolve(err({ kind: "authress_service_error", message: "mock error", cause: new Error("Authress API error") })),
      );
      const res = await req(app, "POST", `${A}/users`, { body: { email: "valid@example.com", role: "admin" } });
      expect(res.status).toBe(422);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVITE_CREATION_FAILED");
    });

    it("returns 501 when access service is not configured", async () => {
      app = createApp(makeAppDeps({ threadDb: threadDb as unknown as ThreadDatabase, accountDb: accountDb as unknown as AccountDatabase, auditDb: auditDb as unknown as AuditDatabase, auth, access: undefined as never, logger: createMockLogger(), forwardingService: { sendVerification: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))), forward: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))) }, jobDispatcher: { dispatchReindex: vi.fn(), dispatchSegment: vi.fn() } as never, draftSendDispatcher: { dispatch: vi.fn().mockResolvedValue(ok(undefined)) } as never, accountCreationStarter: { start: vi.fn() }, contentCdnBaseUrl: "https://cdn.test", astValidator: { validateAstBatch: vi.fn().mockResolvedValue(ok(undefined)) } as never, billingHandler: new BillingHandler(), emailService: { send: vi.fn().mockResolvedValue(ok({ messageId: "ses-cal-001" })), sendRaw: vi.fn() } as unknown as EmailService, domainIdentityService: { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) }, calendarForwarder: { forwardInvite: vi.fn().mockResolvedValue(ok(undefined)), sendReply: vi.fn().mockResolvedValue(ok({ messageId: "stub" })) } as unknown as CalendarForwarder, schedulerClient: { scheduleMessage: vi.fn().mockResolvedValue(ok(undefined)), deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)) } as never }));
      const res = await req(app, "POST", `${A}/users`, { body: { email: "user@example.com", role: "member" } });
      expect(res.status).toBe(501);
    });
  });

  describe("PATCH /accounts/:accountId/users/:userId", () => {
    it("updates a user's role", async () => {
      const res = await req(app, "PATCH", `${A}/users/user-2`, { body: { role: "admin" } });
      expect(res.status).toBe(200);
      expect(access.updateUserRole).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "user-2", "admin");
    });

    it("returns 400 when role is invalid", async () => {
      const res = await req(app, "PATCH", `${A}/users/user-2`, { body: { role: "unknown" } });
      expect(res.status).toBe(400);
    });
  });

  describe("DELETE /accounts/:accountId/users/:userId", () => {
    it("removes a user from the account and returns 204", async () => {
      const res = await req(app, "DELETE", `${A}/users/user-2`);
      expect(res.status).toBe(204);
      expect(access.removeUser).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "user-2");
    });
  });

  // -------------------------------------------------------------------------
  // Aliases
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/aliases", () => {
    it("returns all aliases in named envelope", async () => {
      vi.mocked(accountDb.listAliases).mockResolvedValueOnce(ok([makeAlias()]));
      const res = await req(app, "GET", `${A}/aliases`);
      expect(res.status).toBe(200);
      const body = await res.json() as { aliases: Array<{ alias: string }> };
      expect(body.aliases).toHaveLength(1);
      expect(body.aliases[0]!.alias).toBe("user@example.com");
    });
  });

  describe("GET /accounts/:accountId/aliases/:address", () => {
    it("returns alias for the given address", async () => {
      vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias()));
      const res = await req(app, "GET", `${A}/aliases/user%40example.com`);
      expect(res.status).toBe(200);
      const body = await res.json() as Alias;
      expect(body.unknownSenderPolicy).toBe("quarantine_visible");
    });

    it("returns 404 when no alias exists", async () => {
      const res = await req(app, "GET", `${A}/aliases/unknown%40example.com`);
      expect(res.status).toBe(404);
    });
  });

  describe("POST /accounts/:accountId/aliases", () => {
    it("creates an alias and returns 201 + full resource", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
      vi.mocked(accountDb.createAlias).mockResolvedValueOnce(ok(makeAlias({ id: "me@mydomain.com", domain: "mydomain.com", aliasName: "me", aliasAddress: "me@mydomain.com" })));
      const res = await req(app, "POST", `${A}/aliases`, {
        body: { address: "me@mydomain.com", unknownSenderPolicy: "block_hidden" },
      });
      expect(res.status).toBe(201);
      const body = await res.json() as { alias: string };
      expect(body.alias).toBe("me@mydomain.com");
      expect(accountDb.createAlias).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: TEST_ACCOUNT_ID, domain: "mydomain.com", aliasName: "me", unknownSenderPolicy: "block_hidden" }),
      );
    });

    // The API request's invocation id (CF + API Gateway + Lambda request ids, set by create-handler)
    // is the totalAliases stats key, so every HTTP request that creates an alias counts once.
    it("counts totalAliases +1 keyed on the request's invocation id", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
      vi.mocked(accountDb.createAlias).mockResolvedValueOnce(ok(makeAlias({ id: "me@mydomain.com" })));
      await req(app, "POST", `${A}/aliases`, { body: { address: "me@mydomain.com" } });
      expect(accountDb.incrementStatMetric).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "totalAliases", 1, "test-invocation-id");
    });

    it("returns 422 when the address domain is not registered for the account", async () => {
      const res = await req(app, "POST", `${A}/aliases`, { body: { address: "me@unregistered.com" } });
      expect(res.status).toBe(422);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("DOMAIN_NOT_REGISTERED");
    });

    it("returns 409 when alias already exists", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
      vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias()));
      const res = await req(app, "POST", `${A}/aliases`, { body: { address: "user@example.com" } });
      expect(res.status).toBe(409);
      const body = await res.json() as { title: string; errorCode: string };
      expect(body.errorCode).toBe("ALIAS_EXISTS");
    });

    it("returns 400 when address is missing", async () => {
      const res = await req(app, "POST", `${A}/aliases`, { body: { unknownSenderPolicy: "block_hidden" } });
      expect(res.status).toBe(400);
    });

    it("stores createdForOrigin when provided", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
      vi.mocked(accountDb.createAlias).mockResolvedValueOnce(ok(makeAlias()));
      await req(app, "POST", `${A}/aliases`, {
        body: { address: "me@mydomain.com", createdForOrigin: "github.com" },
      });
      expect(accountDb.createAlias).toHaveBeenCalledWith(
        expect.objectContaining({ createdForOrigin: "github.com" }),
      );
    });

    it("stores name when provided", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
      vi.mocked(accountDb.createAlias).mockResolvedValueOnce(ok(makeAlias({ name: "Support Team" })));
      const res = await req(app, "POST", `${A}/aliases`, {
        body: { address: "me@mydomain.com", name: "Support Team" },
      });
      expect(res.status).toBe(201);
      const body = await res.json() as { name?: string };
      expect(body.name).toBe("Support Team");
      expect(accountDb.createAlias).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Support Team" }),
      );
    });

    it("returns 400 when name contains control characters", async () => {
      vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
      const res = await req(app, "POST", `${A}/aliases`, {
        body: { address: "me@mydomain.com", name: "Evil\r\nBcc: attacker@evil.com" },
      });
      expect(res.status).toBe(400);
    });
  });

  describe("PATCH /accounts/:accountId/aliases/:address", () => {
    it("creates or updates an alias and returns 200 + full resource", async () => {
      vi.mocked(accountDb.upsertAlias).mockResolvedValueOnce(ok(makeAlias({ unknownSenderPolicy: "block_hidden" })));
      const res = await req(app, "PATCH", `${A}/aliases/me%40mydomain.com`, {
        body: { unknownSenderPolicy: "block_hidden" },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as Alias;
      expect(body.unknownSenderPolicy).toBe("block_hidden");
      expect(accountDb.upsertAlias).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: TEST_ACCOUNT_ID, domain: "mydomain.com", aliasName: "me", unknownSenderPolicy: "block_hidden" }),
      );
    });

    it("preserves id and createdAt when updating existing alias", async () => {
      vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias()));
      await req(app, "PATCH", `${A}/aliases/user%40example.com`, {
        body: { unknownSenderPolicy: "allow_all", approvedSenders: [] },
      });
      const saved = vi.mocked(accountDb.upsertAlias).mock.calls[0]![0] as Alias;
      expect(saved.id).toBe("user@example.com");
      expect(saved.unknownSenderPolicy).toBe("allow_all");
    });

    it("updates name and preserves it when patch omits it but alias already has one", async () => {
      vi.mocked(accountDb.upsertAlias).mockResolvedValueOnce(ok(makeAlias({ name: "Support Team" })));
      await req(app, "PATCH", `${A}/aliases/me%40mydomain.com`, {
        body: { name: "Support Team" },
      });
      expect(accountDb.upsertAlias).toHaveBeenCalledWith(expect.objectContaining({ name: "Support Team" }));

      vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias({ name: "Support Team" })));
      await req(app, "PATCH", `${A}/aliases/user%40example.com`, {
        body: { unknownSenderPolicy: "allow_all" },
      });
      expect(accountDb.upsertAlias).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Support Team" }));
    });

  });

  describe("DELETE /accounts/:accountId/aliases/:address", () => {
    beforeEach(() => {
      vi.mocked(accountDb.getAlias).mockResolvedValue(ok(makeAlias({ id: "me@mydomain.com", aliasAddress: "me@mydomain.com", domain: "mydomain.com", aliasName: "me" })));
      vi.mocked(accountDb.deleteAlias).mockResolvedValue(ok(true));
    });
    afterEach(() => {
      vi.mocked(accountDb.getAlias).mockResolvedValue(ok(null));
      vi.mocked(accountDb.deleteAlias).mockResolvedValue(ok(true));
    });

    it("deletes the alias and returns 204", async () => {
      const res = await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteAlias).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "me@mydomain.com");
    });

    // DELETE is idempotent: an alias that is already gone was deleted by an earlier request, which
    // already decremented totalAliases and wrote the audit event, so nothing is done again.
    it("returns 204 for an alias that does not exist, without deleting, decrementing totalAliases or auditing", async () => {
      vi.mocked(accountDb.getAlias).mockResolvedValue(ok(null));
      const res = await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteAlias).not.toHaveBeenCalled();
      expect(accountDb.incrementStatMetric).not.toHaveBeenCalledWith(TEST_ACCOUNT_ID, "totalAliases", -1, expect.anything());
      expect(auditDb.saveAuditEvent).not.toHaveBeenCalled();
    });

    // Two concurrent deletes both find the alias; the conditional delete lets only one remove it,
    // so only that request decrements totalAliases and audits.
    it("returns 204 without decrementing totalAliases or auditing when a concurrent request removed the alias first", async () => {
      vi.mocked(accountDb.deleteAlias).mockResolvedValue(ok(false));
      const res = await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(res.status).toBe(204);
      expect(accountDb.incrementStatMetric).not.toHaveBeenCalledWith(TEST_ACCOUNT_ID, "totalAliases", -1, expect.anything());
      expect(auditDb.saveAuditEvent).not.toHaveBeenCalled();
    });

    it("returns 500 when reading the alias fails", async () => {
      vi.mocked(accountDb.getAlias).mockResolvedValue(err(dbError("read down")));
      const res = await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(res.status).toBe(500);
      expect(accountDb.deleteAlias).not.toHaveBeenCalled();
    });

    it("counts totalAliases -1 keyed on the request's invocation id", async () => {
      await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(accountDb.incrementStatMetric).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "totalAliases", -1, "test-invocation-id");
    });

    it("records a deletion audit event", async () => {
      const res = await req(app, "DELETE", `${A}/aliases/me%40mydomain.com`);
      expect(res.status).toBe(204);
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID, action: "deleted", resourceType: "alias", resourceId: "me@mydomain.com",
      }));
    });
  });

  // -------------------------------------------------------------------------
  // Verified forwarding addresses  —  /accounts/:accountId/forwarding-addresses
  // -------------------------------------------------------------------------

  describe("GET /accounts/:accountId/forwarding-addresses", () => {
    it("returns forwarding addresses in named envelope", async () => {
      vi.mocked(accountDb.listForwardingTargets).mockResolvedValueOnce(ok([makeForwardingTarget()]));
      const res = await req(app, "GET", `${A}/forwarding-addresses`);
      expect(res.status).toBe(200);
      const body = await res.json() as { forwardingTargets: ForwardingTarget[] };
      expect(body.forwardingTargets).toHaveLength(1);
      expect(body.forwardingTargets[0]!.target).toBe("backup@personal.com");
    });
  });

  describe("POST /accounts/:accountId/forwarding-addresses", () => {
    it("returns 400 when address is missing", async () => {
      const res = await req(app, "POST", `${A}/forwarding-addresses`, { body: {} });
      expect(res.status).toBe(400);
    });

    it("creates a pending forwarding address and sends verification email", async () => {
      const res = await req(app, "POST", `${A}/forwarding-addresses`, { body: { target: "backup@personal.com", type: "email" } });
      expect(res.status).toBe(201);
      const body = await res.json() as { target: string; status: string };
      expect(body.target).toBe("backup@personal.com");
      expect(body.status).toBe("pending");
      expect(accountDb.saveForwardingTarget).toHaveBeenCalledOnce();
      expect(forwardingService.sendVerification).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, expect.objectContaining({ target: "backup@personal.com", type: "email" }),
      );
    });

    it("returns existing verified address without re-sending verification", async () => {
      vi.mocked(accountDb.getForwardingTarget).mockResolvedValueOnce(ok(makeForwardingTarget({ status: "verified" })));
      const res = await req(app, "POST", `${A}/forwarding-addresses`, { body: { target: "backup@personal.com", type: "email" } });
      expect(res.status).toBe(201);
      expect(forwardingService.sendVerification).not.toHaveBeenCalled();
    });
  });

  describe("POST /accounts/:accountId/forwarding-addresses/:address/verify", () => {
    it("returns 400 when token is missing", async () => {
      vi.mocked(accountDb.getForwardingTarget).mockResolvedValueOnce(ok(makeForwardingTarget({ status: "pending" })));
      const res = await req(app, "POST", `${A}/forwarding-addresses/backup%40personal.com/verify`, { body: {} });
      expect(res.status).toBe(400);
    });

    it("returns 404 when address does not exist", async () => {
      const res = await req(app, "POST", `${A}/forwarding-addresses/unknown%40example.com/verify`, { body: { token: "tok" } });
      expect(res.status).toBe(404);
    });

    it("returns 400 when token is wrong", async () => {
      vi.mocked(accountDb.getForwardingTarget).mockResolvedValueOnce(ok(makeForwardingTarget({ status: "pending", token: "correct-token" })));
      const res = await req(app, "POST", `${A}/forwarding-addresses/backup%40personal.com/verify`, { body: { token: "wrong-token" } });
      expect(res.status).toBe(400);
    });

    it("marks address as verified when token matches", async () => {
      vi.mocked(accountDb.getForwardingTarget).mockResolvedValueOnce(ok(makeForwardingTarget({ status: "pending", token: "tok-abc123" })));
      const res = await req(app, "POST", `${A}/forwarding-addresses/backup%40personal.com/verify`, { body: { token: "tok-abc123" } });
      expect(res.status).toBe(200);
      const body = await res.json() as ForwardingTarget;
      expect(body.status).toBe("verified");
      expect(body.verifiedAt).toBeTruthy();
      const saved = vi.mocked(accountDb.saveForwardingTarget).mock.calls[0]![0] as ForwardingTarget;
      expect(saved.status).toBe("verified");
    });
  });

  describe("DELETE /accounts/:accountId/forwarding-addresses/:address", () => {
    it("deletes the forwarding address and returns 204", async () => {
      const res = await req(app, "DELETE", `${A}/forwarding-addresses/backup%40personal.com`);
      expect(res.status).toBe(204);
      expect(accountDb.deleteForwardingTarget).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "backup@personal.com");
    });
  });

  // -------------------------------------------------------------------------
  // Input normalisation — domains, aliases, forwarding addresses
  // -------------------------------------------------------------------------

  describe("domain / alias / forwarding-address normalisation", () => {
    describe("POST /accounts/:accountId/domains — body domain normalisation", () => {
      it("lowercases and trims the domain before storing", async () => {
        vi.mocked(accountDb.createDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "example.com" }) as never));
        const res = await req(app, "POST", `${A}/domains`, { body: { domain: "  EXAMPLE.COM  " } });
        expect(res.status).toBe(201);
        expect(accountDb.createDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
      });
    });

    describe("GET /accounts/:accountId/domains/:id — path param normalisation", () => {
      it("lowercases the domain id path param before lookup", async () => {
        vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain()));
        const res = await req(app, "GET", `${A}/domains/EXAMPLE.COM`);
        expect(res.status).toBe(200);
        expect(accountDb.getDomain).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "example.com");
      });
    });

    describe("POST /accounts/:accountId/aliases — body address normalisation", () => {
      it("lowercases and trims the address before storing", async () => {
        vi.mocked(accountDb.getDomain).mockResolvedValueOnce(ok(makeDomain({ domain: "mydomain.com" })));
        vi.mocked(accountDb.createAlias).mockResolvedValueOnce(ok(makeAlias({ domain: "mydomain.com", aliasName: "me", aliasAddress: "me@mydomain.com" })));
        const res = await req(app, "POST", `${A}/aliases`, { body: { address: "  ME@MYDOMAIN.COM  " } });
        expect(res.status).toBe(201);
        expect(accountDb.createAlias).toHaveBeenCalledWith(
          expect.objectContaining({ aliasAddress: "me@mydomain.com", domain: "mydomain.com", aliasName: "me" }),
        );
      });

      it("returns 400 for an invalid email address", async () => {
        const res = await req(app, "POST", `${A}/aliases`, { body: { address: "not-an-email" } });
        expect(res.status).toBe(400);
      });

      it("returns 400 when address is missing", async () => {
        const res = await req(app, "POST", `${A}/aliases`, { body: {} });
        expect(res.status).toBe(400);
      });
    });

    describe("GET /accounts/:accountId/aliases/:address — path param normalisation", () => {
      it("lowercases the address path param before lookup", async () => {
        vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias()));
        const res = await req(app, "GET", `${A}/aliases/${encodeURIComponent("USER@EXAMPLE.COM")}`);
        expect(res.status).toBe(200);
        expect(accountDb.getAlias).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "user@example.com");
      });
    });

    describe("DELETE /accounts/:accountId/aliases/:address — path param normalisation", () => {
      it("lowercases the address path param before deletion", async () => {
        vi.mocked(accountDb.getAlias).mockResolvedValueOnce(ok(makeAlias()));
        const res = await req(app, "DELETE", `${A}/aliases/${encodeURIComponent("ME@MYDOMAIN.COM")}`);
        expect(res.status).toBe(204);
        expect(accountDb.deleteAlias).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "me@mydomain.com");
      });
    });

    describe("POST /accounts/:accountId/forwarding-addresses — body address normalisation", () => {
      it("lowercases and trims the forwarding address before storing", async () => {
        const res = await req(app, "POST", `${A}/forwarding-addresses`, { body: { target: "  BACKUP@PERSONAL.COM  ", type: "email" } });
        expect(res.status).toBe(201);
        const saved = vi.mocked(accountDb.saveForwardingTarget).mock.calls[0]![0] as ForwardingTarget;
        expect(saved.target).toBe("backup@personal.com");
        expect(saved.id).toBe("backup@personal.com");
      });

      it("returns 400 for an invalid forwarding address", async () => {
        const res = await req(app, "POST", `${A}/forwarding-addresses`, { body: { target: "not-valid", type: "email" } });
        expect(res.status).toBe(400);
      });
    });

    describe("DELETE /accounts/:accountId/forwarding-addresses/:address — path param normalisation", () => {
      it("lowercases the address path param before deletion", async () => {
        const res = await req(app, "DELETE", `${A}/forwarding-addresses/${encodeURIComponent("BACKUP@PERSONAL.COM")}`);
        expect(res.status).toBe(204);
        expect(accountDb.deleteForwardingTarget).toHaveBeenCalledWith(TEST_ACCOUNT_ID, "backup@personal.com");
      });
    });
  });

  // -------------------------------------------------------------------------
  // Account creation — billingPlan
  // -------------------------------------------------------------------------

  describe("POST /accounts — billingPlan assignment", () => {
    it.each([
      { label: "no billingPlan in body — gets Trial", body: { name: "My Account" } },
      { label: "billingPlan: Paid in body — ignored, gets Trial", body: { name: "My Account", billingPlan: "Paid" } },
    ])("new account: $label", async ({ body }) => {
      vi.mocked(access.listAccountsForUser).mockResolvedValueOnce(ok([]));
      const res = await req(app, "POST", "/accounts", { body });
      expect(res.status).toBe(201);
      const created = await res.json() as Account;
      expect(created.billingPlan).toBe("Trial");
    });

    it("409 (account exists) does not modify existing account billingPlan", async () => {
      vi.mocked(access.listAccountsForUser).mockResolvedValueOnce(ok(["existing-account"]));
      const res = await req(app, "POST", "/accounts");
      expect(res.status).toBe(409);
      expect(accountDb.createAccount).not.toHaveBeenCalled();
      expect(accountDb.updateAccount).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Rule forward target validation
  // -------------------------------------------------------------------------

  describe("POST /accounts/:accountId/rules — forward target validation", () => {
    it("rejects a rule with an unverified forward target", async () => {
      vi.mocked(accountDb.listForwardingTargets).mockResolvedValueOnce(ok([]));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Forward rule", actions: [{ type: "forward", value: "backup@personal.com" }] },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { title: string; errorCode: string };
      expect(body.title).toContain("backup@personal.com");
      expect(body.errorCode).toBe("UNVERIFIED_FORWARD_TARGET");
    });

    it("accepts a rule when forward target is verified", async () => {
      vi.mocked(accountDb.listForwardingTargets).mockResolvedValueOnce(ok([makeForwardingTarget({ status: "verified" })]));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Forward rule", actions: [{ type: "forward", value: "backup@personal.com" }] },
      });
      expect(res.status).toBe(201);
    });

    it("accepts a rule with no forward actions without checking verified addresses", async () => {
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Label rule", actions: [{ type: "assign_label", value: "important" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.listForwardingTargets).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Rule conditionType/code validation (Requirements 1.1, 1.3, 1.4, 2.1, 2.2, 2.3, 2.5, 12.2, 12.3)
  // -------------------------------------------------------------------------

  describe("POST /accounts/:accountId/rules — conditionType/code validation", () => {
    it("creates a JS rule with valid code and returns 201", async () => {
      vi.mocked(accountDb.createRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => signal.workflow === 'content'" }) as never));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Spam filter", conditionType: "js", condition: "(signal) => signal.workflow === 'content'", actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createRule).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, expect.objectContaining({ conditionType: "js", condition: "(signal) => signal.workflow === 'content'" }),
      );
    });

    it("returns 400 when conditionType is 'js' but code is missing", async () => {
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "No code", conditionType: "js", actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("MISSING_CODE");
    });

    it("returns 400 when code exceeds 10KB", async () => {
      const oversizedCode = `(signal) => { ${"x".repeat(10_241)} }`;
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Big code", conditionType: "js", condition: oversizedCode, actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 with error location when code contains eval call", async () => {
      vi.mocked(astValidator.validateAst).mockResolvedValueOnce(err(astValidationError("eval() calls are not allowed", { line: 1, column: 13 })));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Eval rule", conditionType: "js", condition: "(signal) => eval('1+1')", actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string; details?: { location: { line: number; column: number } } };
      expect(body.errorCode).toBe("INVALID_CODE");
      expect(body.details?.location).toBeDefined();
      expect(body.details!.location.line).toBeGreaterThanOrEqual(1);
    });

    it("succeeds without conditionType (backward compat — defaults to json_logic)", async () => {
      vi.mocked(accountDb.createRule).mockResolvedValueOnce(ok(makeRule() as never));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Legacy rule", condition: '{"==": [1, 1]}', actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(201);
    });
  });

  describe("PATCH /accounts/:accountId/rules/:id — code update clears lastError", () => {
    it("clears lastError when code is updated on a JS rule", async () => {
      const existingRule = makeRule({ conditionType: "js", condition: "(signal) => true", lastError: "timeout after 800ms" });
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([existingRule]));
      vi.mocked(accountDb.updateRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => false" })));
      const res = await req(app, "PATCH", `${A}/rules/rule-001`, {
        body: { condition: "(signal) => false" },
      });
      expect(res.status).toBe(200);
      expect(accountDb.updateRule).toHaveBeenCalledWith(
        TEST_ACCOUNT_ID, "rule-001", expect.objectContaining({ lastError: null }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Template functions validation (Requirements 7.1, 7.2, 7.3, 7.4, 12.4)
  // -------------------------------------------------------------------------

  describe("POST /accounts/:accountId/templates — functions validation", () => {
    it("creates a template with valid functions and returns 201", async () => {
      const template = { id: "tpl-001", accountId: TEST_ACCOUNT_ID, name: "Welcome", subject: "Hi", body: "Hello", functions: [{ name: "greeting", code: "(signal) => signal.from.name" }], createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" };
      vi.mocked(accountDb.createTemplate).mockResolvedValueOnce(ok(template));
      const res = await req(app, "POST", `${A}/templates`, {
        body: { name: "Welcome", subject: "Hi", body: "Hello", functions: [{ name: "greeting", code: "(signal) => signal.from.name" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ functions: [{ name: "greeting", code: "(signal) => signal.from.name" }] }),
      );
    });

    it("returns 400 when function name is not a valid JS identifier", async () => {
      const res = await req(app, "POST", `${A}/templates`, {
        body: { name: "Bad", subject: "Hi", body: "Hello", functions: [{ name: "123invalid", code: "(signal) => 'x'" }] },
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 when function code exceeds 10KB", async () => {
      const oversizedCode = `(signal) => { ${"x".repeat(10_241)} }`;
      const res = await req(app, "POST", `${A}/templates`, {
        body: { name: "Big", subject: "Hi", body: "Hello", functions: [{ name: "big", code: oversizedCode }] },
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 when function code has invalid AST (eval call)", async () => {
      vi.mocked(astValidator.validateAstBatch).mockResolvedValueOnce(err(astValidationError("eval() calls are not allowed", { line: 1, column: 13 })));
      const res = await req(app, "POST", `${A}/templates`, {
        body: { name: "Evil", subject: "Hi", body: "Hello", functions: [{ name: "bad", code: "(signal) => eval('x')" }] },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errorCode: string };
      expect(body.errorCode).toBe("INVALID_CODE");
    });
  });

  // -------------------------------------------------------------------------
  // Audit integration for code changes (Requirements 10.1, 10.2, 10.3, 10.4, 10.5)
  // -------------------------------------------------------------------------

  describe("POST /accounts/:accountId/rules — audit for JS rule creation", () => {
    it("calls saveAuditEvent before createRule (ordering verification)", async () => {
      const callOrder: string[] = [];
      vi.mocked(auditDb.saveAuditEvent).mockImplementation(async () => {
        callOrder.push("saveAuditEvent");
        return ok(undefined);
      });
      vi.mocked(accountDb.createRule).mockImplementation(async () => {
        callOrder.push("createRule");
        return ok(makeRule({ conditionType: "js", condition: "(signal) => true" }) as never);
      });
      await req(app, "POST", `${A}/rules`, {
        body: { name: "JS rule", conditionType: "js", condition: "(signal) => true", actions: [{ type: "archive" }] },
      });
      expect(callOrder).toEqual(["saveAuditEvent", "createRule"]);
    });

    it("audit event contains before: null and after with conditionType/code for creation", async () => {
      vi.mocked(accountDb.createRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => signal.workflow === 'content'" }) as never));
      await req(app, "POST", `${A}/rules`, {
        body: { name: "Spam rule", conditionType: "js", condition: "(signal) => signal.workflow === 'content'", actions: [{ type: "archive" }] },
      });
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID,
        userId: TEST_USER_ID,
        action: "created",
        resourceType: "rule",
        before: null,
        after: { conditionType: "js", condition: "(signal) => signal.workflow === 'content'" },
      }));
    });

    it("proceeds with rule creation when audit write fails", async () => {
      vi.mocked(auditDb.saveAuditEvent).mockResolvedValueOnce(err({ kind: "db_error", cause: new Error("DynamoDB timeout") }));
      vi.mocked(accountDb.createRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => true" }) as never));
      const res = await req(app, "POST", `${A}/rules`, {
        body: { name: "Audit fail rule", conditionType: "js", condition: "(signal) => true", actions: [{ type: "archive" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createRule).toHaveBeenCalledOnce();
    });
  });

  describe("PATCH /accounts/:accountId/rules/:id — audit for JS rule update", () => {
    it("audit event contains before/after code values when code is updated", async () => {
      const existingRule = makeRule({ conditionType: "js", condition: "(signal) => signal.workflow === 'content'" });
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([existingRule]));
      vi.mocked(accountDb.updateRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => signal.workflow === 'content'" })));
      await req(app, "PATCH", `${A}/rules/rule-001`, {
        body: { condition: "(signal) => signal.workflow === 'content'" },
      });
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID,
        userId: TEST_USER_ID,
        action: "updated",
        resourceType: "rule",
        resourceId: "rule-001",
        before: { conditionType: "js", condition: "(signal) => signal.workflow === 'content'" },
        after: { conditionType: "js", condition: "(signal) => signal.workflow === 'content'" },
      }));
    });

    it("proceeds with rule update when audit write fails", async () => {
      const existingRule = makeRule({ conditionType: "js", condition: "(signal) => true" });
      vi.mocked(accountDb.listRules).mockResolvedValueOnce(ok([existingRule]));
      vi.mocked(auditDb.saveAuditEvent).mockResolvedValueOnce(err({ kind: "db_error", cause: new Error("DynamoDB timeout") }));
      vi.mocked(accountDb.updateRule).mockResolvedValueOnce(ok(makeRule({ conditionType: "js", condition: "(signal) => false" })));
      const res = await req(app, "PATCH", `${A}/rules/rule-001`, {
        body: { condition: "(signal) => false" },
      });
      expect(res.status).toBe(200);
      expect(accountDb.updateRule).toHaveBeenCalledOnce();
    });
  });

  describe("POST /accounts/:accountId/templates — audit for template functions creation", () => {
    const makeTemplateResult = (overrides: Partial<EmailTemplate> = {}): EmailTemplate => ({
      id: "tpl-001", accountId: TEST_ACCOUNT_ID, name: "Tpl", subject: "Hi", body: "Hello",
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z", ...overrides,
    });

    it("calls saveAuditEvent before createTemplate when functions are provided", async () => {
      const callOrder: string[] = [];
      vi.mocked(auditDb.saveAuditEvent).mockImplementation(async () => {
        callOrder.push("saveAuditEvent");
        return ok(undefined);
      });
      vi.mocked(accountDb.createTemplate).mockImplementation(async (tpl) => {
        callOrder.push("createTemplate");
        return ok(tpl as EmailTemplate);
      });
      await req(app, "POST", `${A}/templates`, {
        body: { name: "Tpl", subject: "Hi", body: "Hello", functions: [{ name: "greet", code: "(signal) => signal.from.name" }] },
      });
      expect(callOrder).toEqual(["saveAuditEvent", "createTemplate"]);
    });

    it("audit event contains before: null and after with functions array for creation", async () => {
      vi.mocked(accountDb.createTemplate).mockResolvedValueOnce(ok(makeTemplateResult({ functions: [{ name: "greet", code: "(signal) => signal.from.name" }] })));
      const functions = [{ name: "greet", code: "(signal) => signal.from.name" }];
      await req(app, "POST", `${A}/templates`, {
        body: { name: "Tpl", subject: "Hi", body: "Hello", functions },
      });
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID,
        userId: TEST_USER_ID,
        action: "created",
        resourceType: "template",
        before: null,
        after: { functions },
      }));
    });

    it("proceeds with template creation when audit write fails", async () => {
      vi.mocked(auditDb.saveAuditEvent).mockResolvedValueOnce(err({ kind: "db_error", cause: new Error("DynamoDB timeout") }));
      vi.mocked(accountDb.createTemplate).mockResolvedValueOnce(ok(makeTemplateResult({ functions: [{ name: "greet", code: "(signal) => signal.from.name" }] })));
      const res = await req(app, "POST", `${A}/templates`, {
        body: { name: "Tpl", subject: "Hi", body: "Hello", functions: [{ name: "greet", code: "(signal) => signal.from.name" }] },
      });
      expect(res.status).toBe(201);
      expect(accountDb.createTemplate).toHaveBeenCalledOnce();
    });
  });

  describe("PATCH /accounts/:accountId/templates/:id — audit for template functions update", () => {
    const makeTemplateResult = (overrides: Partial<EmailTemplate> = {}): EmailTemplate => ({
      id: "tpl-001", accountId: TEST_ACCOUNT_ID, name: "Tpl", subject: "Hi", body: "Hello",
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z", ...overrides,
    });

    it("audit event contains before/after functions when functions are updated", async () => {
      const existingTemplate = makeTemplateResult({ functions: [{ name: "old", code: "(signal) => 'old'" }] });
      vi.mocked(accountDb.getTemplate).mockResolvedValueOnce(ok(existingTemplate));
      vi.mocked(accountDb.updateTemplate).mockResolvedValueOnce(ok(makeTemplateResult({ functions: [{ name: "updated", code: "(signal) => 'new'" }] })));
      const newFunctions = [{ name: "updated", code: "(signal) => 'new'" }];
      await req(app, "PATCH", `${A}/templates/tpl-001`, {
        body: { functions: newFunctions },
      });
      expect(auditDb.saveAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        accountId: TEST_ACCOUNT_ID,
        userId: TEST_USER_ID,
        action: "updated",
        resourceType: "template",
        resourceId: "tpl-001",
        before: { functions: [{ name: "old", code: "(signal) => 'old'" }] },
        after: { functions: newFunctions },
      }));
    });

    it("proceeds with template update when audit write fails", async () => {
      const existingTemplate = makeTemplateResult();
      vi.mocked(accountDb.getTemplate).mockResolvedValueOnce(ok(existingTemplate));
      vi.mocked(auditDb.saveAuditEvent).mockResolvedValueOnce(err({ kind: "db_error", cause: new Error("DynamoDB timeout") }));
      vi.mocked(accountDb.updateTemplate).mockResolvedValueOnce(ok(makeTemplateResult({ functions: [{ name: "fn", code: "(signal) => 'x'" }] })));
      const res = await req(app, "PATCH", `${A}/templates/tpl-001`, {
        body: { functions: [{ name: "fn", code: "(signal) => 'x'" }] },
      });
      expect(res.status).toBe(200);
      expect(accountDb.updateTemplate).toHaveBeenCalledOnce();
    });
  });

  // -------------------------------------------------------------------------
  // POST /reindex (admin)
  // -------------------------------------------------------------------------

  describe("POST /reindex", () => {
    it("returns 403 when user lacks accounts:write permission", async () => {
      vi.mocked(access.checkAccess).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
      const res = await req(app, "POST", "/reindex", { body: { targetRegistryId: "primary" } });
      expect(res.status).toBe(403);
    });
  });

  // -------------------------------------------------------------------------
  // POST /healthcheck/validate (admin)
  // -------------------------------------------------------------------------

  describe("GET /healthcheck", () => {
    it("returns 403 when user lacks management:write permission", async () => {
      vi.mocked(access.checkAccess).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
      const res = await req(app, "GET", "/healthcheck");
      expect(res.status).toBe(403);
    });

    it("returns 200 with the validation status and per-check list", async () => {
      const validateLatest = vi.fn().mockResolvedValue({
        status: "fail",
        checkedDate: "2026-07-08",
        checkedAt: "2026-07-09T00:00:00.000Z",
        rawChecks: { hasThreadId: true, workflowIsHealthcheck: true, hasEmbedding: false },
        checks: [
          { id: "thread-created", label: "Healthcheck thread created", status: "pass" },
          { id: "workflow-classified", label: "Classified as healthcheck workflow", status: "pass" },
          { id: "embedding-indexed", label: "Embedding indexed for search", status: "fail", detail: "No embedding found." },
        ],
      });
      const hcApp = createApp(makeAppDeps({
        threadDb: threadDb as unknown as ThreadDatabase,
        accountDb: accountDb as unknown as AccountDatabase,
        auditDb: auditDb as unknown as AuditDatabase,
        auth,
        access,
        logger: createMockLogger(),
        healthCheckValidator: { validateLatest } as never,
      }));

      const res = await req(hcApp, "GET", "/healthcheck");
      expect(res.status).toBe(200);
      const json = await res.json() as { status: string; checkedDate: string; checks: { id: string; status: string }[] };
      expect(json.status).toBe("fail");
      expect(json.checkedDate).toBe("2026-07-08");
      expect(json.checks).toHaveLength(3);
      expect(json.checks.find(c => c.id === "embedding-indexed")?.status).toBe("fail");
      // rawChecks is an internal field and must not leak in the API response
      expect((json as Record<string, unknown>).rawChecks).toBeUndefined();
      expect(validateLatest).toHaveBeenCalledOnce();
    });
  });
});
