// ---------------------------------------------------------------------------
// Unit tests for staleness integration in domain-health-job
// Validates: Requirements 2.1, 2.2, 3.4
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import type { Thread, Domain, Account } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { MockLogger } from "../helpers/mock-logger.js";

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const mockScanAllDomains = vi.fn();
const mockGetAccount = vi.fn();
const mockUpdateDomainHealth = vi.fn();
const mockGetStats = vi.fn();
const mockWriteSnapshot = vi.fn();

vi.mock("../../src/database/account-database.js", () => ({
  AccountDatabase: vi.fn().mockImplementation(() => ({
    scanAllDomains: mockScanAllDomains,
    getAccount: mockGetAccount,
    updateDomainHealth: mockUpdateDomainHealth,
    getStats: mockGetStats,
    writeSnapshot: mockWriteSnapshot,
  })),
}));

const mockListActiveThreadsBefore = vi.fn();

vi.mock("../../src/database/thread-database.js", () => ({
  ThreadDatabase: vi.fn().mockImplementation(() => ({
    listActiveThreadsBefore: mockListActiveThreadsBefore,
  })),
}));

const mockCheckDomain = vi.fn().mockResolvedValue([]);

vi.mock("../../src/dns/dns-checker.js", () => ({
  checkDomain: (...args: unknown[]) => mockCheckDomain(...args),
}));

const mockSesSend = vi.fn().mockResolvedValue({});

vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: vi.fn().mockImplementation(() => ({
    send: mockSesSend,
  })),
  SendEmailCommand: vi.fn(),
}));

// Import DomainHealthJob after mocks are set up
let DomainHealthJob: typeof import("../../src/jobs/domain-health-job.js").DomainHealthJob;
let DnsDomainVerifier: typeof import("../../src/dns/domain-verifier.js").DnsDomainVerifier;
beforeAll(async () => {
  const mod = await import("../../src/jobs/domain-health-job.js");
  DomainHealthJob = mod.DomainHealthJob;
  DnsDomainVerifier = (await import("../../src/dns/domain-verifier.js")).DnsDomainVerifier;
});

const noopDomainIdentityService = { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn().mockResolvedValue(ok(undefined)) };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "arc-1",
    accountId: "acct-1",
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "Test arc",
    lastSignalAt: "2025-04-01T00:00:00.000Z",
    createdAt: "2025-03-01T00:00:00.000Z",
    updatedAt: "2025-04-01T00:00:00.000Z",
    urgency: "normal",
    sender: { address: "sender@example.com" },
    recipientAddress: "user@example.com",
    subject: "Test email",
    ...overrides,
  };
}

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    accountId: "acct-1",
    domain: "example.com",
    receivingSetupComplete: true,
    senderSetupComplete: true,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function setupDefaultMocks() {
  mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "acct-1", name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));
  mockUpdateDomainHealth.mockImplementation((accountId: string, domain: string) => Promise.resolve(ok(makeDomain({ accountId, domain }))));
  mockGetStats.mockReturnValue(Promise.resolve(ok([])));
  mockWriteSnapshot.mockReturnValue(Promise.resolve(ok(undefined)));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Requirement 9.4: DomainHealthJob calls checkDomain on healthcheck subdomain
// ---------------------------------------------------------------------------

describe("domain-health-job SYSTEM domain iteration", () => {
  let mockLogger: MockLogger;
  let job: InstanceType<typeof DomainHealthJob>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-05-11T16:00:00.000Z"));
    mockCheckDomain.mockResolvedValue([
      { name: "test", type: "MX", value: "10 mx.platform.email.rhosys.cloud", status: "verified" },
    ]);
    mockUpdateDomainHealth.mockImplementation((accountId: string, domain: string) => Promise.resolve(ok(makeDomain({ accountId, domain }))));
    mockGetStats.mockReturnValue(Promise.resolve(ok([])));
    mockWriteSnapshot.mockReturnValue(Promise.resolve(ok(undefined)));

    mockLogger = createMockLogger();
    const { AccountDatabase } = await import("../../src/database/account-database.js");
    const { ThreadDatabase } = await import("../../src/database/thread-database.js");
    const accountDb = new AccountDatabase(mockLogger) as any;
    job = new DomainHealthJob(accountDb, new ThreadDatabase(mockLogger) as any, new DnsDomainVerifier(accountDb, noopDomainIdentityService, mockLogger), mockLogger);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockScanAllDomains.mockReset();
    mockGetAccount.mockReset();
    mockUpdateDomainHealth.mockReset();
    mockListActiveThreadsBefore.mockReset();
    mockCheckDomain.mockReset();
    mockGetStats.mockReset();
    mockWriteSnapshot.mockReset();
  });

  it("calls checkDomain on both SYSTEM domains including healthcheck subdomain", async () => {
    const platformDomain = makeDomain({ accountId: "SYSTEM", domain: "platform.email.rhosys.cloud" });
    const healthcheckDomain = makeDomain({ accountId: "SYSTEM", domain: "healthcheck.platform.email.rhosys.cloud" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([
      { accountId: "SYSTEM", domains: [platformDomain, healthcheckDomain] },
    ])));
    mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "SYSTEM", name: "System", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(ok([])));
    mockCheckDomain.mockResolvedValue([
      { name: "test", type: "MX", value: "10 mx.platform.email.rhosys.cloud", status: "verified" },
    ]);

    await job.run();

    expect(mockCheckDomain).toHaveBeenCalledTimes(2);
    expect(mockCheckDomain).toHaveBeenCalledWith(expect.objectContaining({ domain: "platform.email.rhosys.cloud" }));
    expect(mockCheckDomain).toHaveBeenCalledWith(expect.objectContaining({ domain: "healthcheck.platform.email.rhosys.cloud" }));
  });
});

describe("domain-health-job staleness integration", () => {
  let mockLogger: MockLogger;
  let job: InstanceType<typeof DomainHealthJob>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-05-11T16:00:00.000Z"));
    setupDefaultMocks();
    mockCheckDomain.mockResolvedValue([]);

    mockLogger = createMockLogger();
    const { AccountDatabase } = await import("../../src/database/account-database.js");
    const { ThreadDatabase } = await import("../../src/database/thread-database.js");
    const accountDb = new AccountDatabase(mockLogger) as any;
    job = new DomainHealthJob(accountDb, new ThreadDatabase(mockLogger) as any, new DnsDomainVerifier(accountDb, noopDomainIdentityService, mockLogger), mockLogger);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockScanAllDomains.mockReset();
    mockGetAccount.mockReset();
    mockUpdateDomainHealth.mockReset();
    mockListActiveThreadsBefore.mockReset();
    mockCheckDomain.mockReset();
    mockGetStats.mockReset();
    mockWriteSnapshot.mockReset();
    mockCheckDomain.mockResolvedValue([]);
  });

  // -------------------------------------------------------------------------
  // Requirement 2.1: TRACK log emitted for accounts with outstanding arcs
  // -------------------------------------------------------------------------

  it("emits TRACK log for accounts with outstanding arcs", async () => {
    const domain = makeDomain({ accountId: "acct-1" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([{ accountId: "acct-1", domains: [domain] }])));

    // 10 stale arcs: lastSignalAt is well before the 7-day cutoff (minimum threshold is 10)
    const staleArcs = Array.from({ length: 10 }, (_, i) => makeThread({
      id: `arc-stale-${i}`,
      accountId: "acct-1",
      status: "active",
      urgency: "normal",
      lastSignalAt: "2025-04-01T00:00:00.000Z",
    }));
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(ok(staleArcs)));

    await job.run();

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.message === "staleness_checker.outstanding_threads");

    expect(trackCalls).toHaveLength(1);
    expect(trackCalls[0]!.context).toMatchObject({
      accountId: "acct-1",
      outstandingThreadCount: 10,
      oldestThreadLastSignalAt: "2025-04-01T00:00:00.000Z",
    });
  });

  // -------------------------------------------------------------------------
  // Requirement 2.2: No log emitted for accounts with zero outstanding arcs
  // -------------------------------------------------------------------------

  it("does not emit TRACK log for accounts with zero outstanding arcs", async () => {
    const domain = makeDomain({ accountId: "acct-2" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([{ accountId: "acct-2", domains: [domain] }])));
    mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "acct-2", name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));

    // No stale arcs returned
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(ok([])));

    await job.run();

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.message === "staleness_checker.outstanding_threads");

    expect(trackCalls).toHaveLength(0);
  });

  it("does not emit TRACK log when arcs are returned but none qualify as outstanding", async () => {
    const domain = makeDomain({ accountId: "acct-3" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([{ accountId: "acct-3", domains: [domain] }])));
    mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "acct-3", name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));

    // Arc has urgency "silent" — should be filtered out by isOutstandingArc
    const silentArc = makeThread({
      id: "arc-silent",
      accountId: "acct-3",
      status: "active",
      urgency: "silent",
      lastSignalAt: "2025-04-01T00:00:00.000Z",
    });
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(ok([silentArc])));

    await job.run();

    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.message === "staleness_checker.outstanding_threads");

    expect(trackCalls).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Requirement 3.4: Error in one account does not prevent processing others
  // -------------------------------------------------------------------------

  it("continues processing remaining accounts when one account errors", async () => {
    const domain1 = makeDomain({ accountId: "acct-fail" });
    const domain2 = makeDomain({ accountId: "acct-ok" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([
      { accountId: "acct-fail", domains: [domain1] },
      { accountId: "acct-ok", domains: [domain2] },
    ])));
    mockGetAccount.mockImplementation((id: string) => Promise.resolve(ok({ id, name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));

    // First account returns error on staleness query
    mockListActiveThreadsBefore.mockImplementation((accountId: string) => {
      if (accountId === "acct-fail") return Promise.resolve(err(new Error("DynamoDB timeout")));
      return Promise.resolve(ok(Array.from({ length: 10 }, (_, i) => makeThread({ id: `arc-ok-${i}`, accountId: "acct-ok", status: "active", urgency: "high", lastSignalAt: "2025-04-01T00:00:00.000Z" }))));
    });

    await job.run();

    // Error logged for the failing account
    const errorCalls = mockLogger.calls.filter(c => c.method === "track" && c.context?.code === "staleness_checker.account_error");
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0]!.context).toMatchObject({
      accountId: "acct-fail",
    });

    // TRACK log still emitted for the successful account
    const trackCalls = mockLogger.calls.filter(c => c.method === "track" && c.message === "staleness_checker.outstanding_threads");
    expect(trackCalls).toHaveLength(1);
    expect(trackCalls[0]!.context).toMatchObject({
      accountId: "acct-ok",
      outstandingThreadCount: 10,
    });
  });

  // -------------------------------------------------------------------------
  // Requirement 2.3: Run-complete log always emitted with correct totals
  // -------------------------------------------------------------------------

  it("emits run-complete log with correct totals after all accounts processed", async () => {
    const domain1 = makeDomain({ accountId: "acct-a" });
    const domain2 = makeDomain({ accountId: "acct-b" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([
      { accountId: "acct-a", domains: [domain1] },
      { accountId: "acct-b", domains: [domain2] },
    ])));
    mockGetAccount.mockImplementation((id: string) => Promise.resolve(ok({ id, name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));

    mockListActiveThreadsBefore.mockImplementation((accountId: string) => {
      if (accountId === "acct-a") {
        return Promise.resolve(ok(Array.from({ length: 10 }, (_, i) => makeThread({
          id: `arc-a${i}`,
          accountId: "acct-a",
          status: "active",
          urgency: i === 0 ? "normal" : "high",
          lastSignalAt: i === 0 ? "2025-04-01T00:00:00.000Z" : "2025-04-02T00:00:00.000Z",
        }))));
      }
      return Promise.resolve(ok([]));
    });

    await job.run();

    const infoCalls = mockLogger.calls.filter(c => c.method === "info" && c.message === "staleness_checker.run_complete");

    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]!.context).toMatchObject({
      accountsWithOutstandingThreads: 1,
      totalOutstandingThreads: 10,
    });
    // durationMs should be present and non-negative
    expect((infoCalls[0]!.context as any).durationMs).toBeGreaterThanOrEqual(0);
  });

  it("emits run-complete log with zero counts when no accounts have outstanding arcs", async () => {
    const domain = makeDomain({ accountId: "acct-clean" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([{ accountId: "acct-clean", domains: [domain] }])));
    mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "acct-clean", name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(ok([])));

    await job.run();

    const infoCalls = mockLogger.calls.filter(c => c.method === "info" && c.message === "staleness_checker.run_complete");

    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]!.context).toMatchObject({
      accountsWithOutstandingThreads: 0,
      totalOutstandingThreads: 0,
    });
  });

  it("emits run-complete log even when all accounts error", async () => {
    const domain = makeDomain({ accountId: "acct-err" });
    mockScanAllDomains.mockReturnValue(Promise.resolve(ok([{ accountId: "acct-err", domains: [domain] }])));
    mockGetAccount.mockReturnValue(Promise.resolve(ok({ id: "acct-err", name: "Test", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" } as Account)));
    mockListActiveThreadsBefore.mockReturnValue(Promise.resolve(err(new Error("Total failure"))));

    await job.run();

    const infoCalls = mockLogger.calls.filter(c => c.method === "info" && c.message === "staleness_checker.run_complete");

    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]!.context).toMatchObject({
      accountsWithOutstandingThreads: 0,
      totalOutstandingThreads: 0,
    });
  });
});
