import { describe, it, expect, vi, beforeEach } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import type { DnsRecord, Domain } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const mockCheckDomain = vi.fn();
vi.mock("../../src/dns/dns-checker.js", () => ({
  checkDomain: (...args: unknown[]) => mockCheckDomain(...args),
}));

const { DnsDomainVerifier } = await import("../../src/dns/domain-verifier.js");

const PLATFORM = "platform.email.rhosys.cloud";

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    accountId: "acc-1",
    domain: "customer.example",
    receivingSetupComplete: false,
    senderSetupComplete: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function records(dkimStatus: DnsRecord["status"], others: DnsRecord["status"] = "verified"): DnsRecord[] {
  return [
    { name: "customer.example", type: "MX", value: `10 mx.${PLATFORM}`, status: others },
    { name: "mail._domainkey.customer.example", type: "CNAME", value: `mail._domainkey.${PLATFORM}`, status: dkimStatus },
    { name: "bounce.customer.example", type: "CNAME", value: `bounce.${PLATFORM}`, status: others },
    { name: "_dmarc.customer.example", type: "CNAME", value: `_dmarc.${PLATFORM}`, status: others },
  ];
}

let accountDb: { updateDomainHealth: ReturnType<typeof vi.fn> };
let identity: { ensure: ReturnType<typeof vi.fn>; deregister: ReturnType<typeof vi.fn> };
let logger: ReturnType<typeof createMockLogger>;

beforeEach(() => {
  mockCheckDomain.mockReset();
  accountDb = { updateDomainHealth: vi.fn().mockImplementation((_a: string, _d: string, h: { records: DnsRecord[] }) => Promise.resolve(ok(makeDomain({ records: h.records })))) };
  identity = { ensure: vi.fn().mockResolvedValue(ok({ repairs: [] })), deregister: vi.fn() };
  logger = createMockLogger();
});

describe("DnsDomainVerifier.verify", () => {
  it("stores the checked records and returns the domain as stored", async () => {
    mockCheckDomain.mockResolvedValue(records("verified"));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    const result = await verifier.verify(makeDomain());

    expect(result._unsafeUnwrap().records).toEqual(records("verified"));
    expect(accountDb.updateDomainHealth).toHaveBeenCalledWith("acc-1", "customer.example", expect.objectContaining({ records: records("verified") }));
  });

  it("marks the domain healthy only when every record verified", async () => {
    mockCheckDomain.mockResolvedValueOnce(records("verified")).mockResolvedValueOnce(records("failing"));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain());
    await verifier.verify(makeDomain());

    expect(accountDb.updateDomainHealth.mock.calls[0]![2]).toHaveProperty("lastHealthyAt");
    expect(accountDb.updateDomainHealth.mock.calls[1]![2]).not.toHaveProperty("lastHealthyAt");
  });

  it.each([
    ["verified", true],
    ["failing", false],
    ["pending", false],
  ] as const)("tells the SES ensure step the DKIM record is verified only when DNS shows it (%s)", async (dkimStatus, expected) => {
    mockCheckDomain.mockResolvedValue(records(dkimStatus));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain());

    expect(identity.ensure).toHaveBeenCalledWith("customer.example", "acc-1", { dkimRecordVerified: expected, bounceRecordVerified: true });
  });

  it("tells the SES ensure step the bounce record is not verified when DNS does not show it", async () => {
    const withBounceMissing = records("verified").map((r) => (r.name === "bounce.customer.example" ? { ...r, status: "failing" as const } : r));
    mockCheckDomain.mockResolvedValue(withBounceMissing);
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain());

    expect(identity.ensure).toHaveBeenCalledWith("customer.example", "acc-1", { dkimRecordVerified: true, bounceRecordVerified: false });
  });

  it("checks DNS before touching SES", async () => {
    const order: string[] = [];
    mockCheckDomain.mockImplementation(async () => { order.push("dns"); return records("verified"); });
    identity.ensure.mockImplementation(async () => { order.push("ses"); return ok({ repairs: [] }); });
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain());

    expect(order).toEqual(["dns", "ses"]);
  });

  it("never touches SES for platform domains, which Terraform owns", async () => {
    mockCheckDomain.mockResolvedValue(records("verified"));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain({ accountId: "SYSTEM", domain: PLATFORM }));

    expect(identity.ensure).not.toHaveBeenCalled();
    expect(accountDb.updateDomainHealth).toHaveBeenCalled();
  });

  it("still stores the DNS result as verified and logs an error when the SES ensure step fails, since the records exist", async () => {
    mockCheckDomain.mockResolvedValue(records("verified"));
    identity.ensure.mockResolvedValue(err(dbError(new Error("ses throttled"))));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    const result = await verifier.verify(makeDomain());

    expect(result.isOk()).toBe(true);
    expect(accountDb.updateDomainHealth).toHaveBeenCalled();
    expect(logger.calls.some((c) => c.method === "error" && c.context?.["code"] === "domain_verifier.ses_ensure_failed")).toBe(true);
  });

  it("records which SES repairs were made", async () => {
    mockCheckDomain.mockResolvedValue(records("verified"));
    identity.ensure.mockResolvedValue(ok({ repairs: ["identity_recreated"] }));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    await verifier.verify(makeDomain());

    const repaired = logger.calls.find((c) => c.context?.["code"] === "domain_verifier.ses_repaired");
    expect(repaired?.context).toMatchObject({ domain: "customer.example", repairs: ["identity_recreated"] });
  });

  it("returns the storage error when the result cannot be saved", async () => {
    mockCheckDomain.mockResolvedValue(records("verified"));
    accountDb.updateDomainHealth.mockResolvedValue(err(dbError(new Error("ddb down"))));
    const verifier = new DnsDomainVerifier(accountDb, identity, logger);

    const result = await verifier.verify(makeDomain());

    expect(result.isErr()).toBe(true);
  });
});
