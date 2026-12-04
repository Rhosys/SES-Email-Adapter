import { describe, it, expect, vi, beforeEach } from "vitest";
import dns from "dns/promises";
import { checkDomain } from "../../src/dns/dns-checker.js";
import type { Domain } from "../../src/types/index.js";

vi.mock("dns/promises");

const mockedDns = vi.mocked(dns);

function makeDomain(domain: string): Domain {
  return {
    accountId: "acc_test",
    domain,
    receivingSetupComplete: false,
    senderSetupComplete: false,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("checkDomain", () => {
  describe("MX matching ignores priority number", () => {
    it("marks MX as verified when exchange matches but priority differs (vortex.link scenario)", async () => {
      // vortex.link has MX priority 1 pointing to our server, plus a stale priority 10 record
      mockedDns.resolveMx.mockResolvedValue([
        { priority: 10, exchange: "inbound-smtp.us-east-1.amazonaws.com." },
        { priority: 1, exchange: "mx.platform.email.rhosys.cloud." },
      ]);
      mockedDns.resolveCname.mockResolvedValue(["placeholder.example.com"]);

      const records = await checkDomain(makeDomain("non-existent.example.domain"));
      const mx = records.find((r) => r.type === "MX");

      expect(mx).toBeDefined();
      expect(mx!.status).toBe("verified");
      expect(mx!.currentValue).toBe("1 mx.platform.email.rhosys.cloud.");
    });

    it("marks MX as verified when priority matches exactly", async () => {
      mockedDns.resolveMx.mockResolvedValue([
        { priority: 10, exchange: "mx.platform.email.rhosys.cloud." },
      ]);
      mockedDns.resolveCname.mockResolvedValue(["placeholder.example.com"]);

      const records = await checkDomain(makeDomain("example.com"));
      const mx = records.find((r) => r.type === "MX");

      expect(mx!.status).toBe("verified");
    });

    it("marks MX as failing when exchange hostname does not match", async () => {
      mockedDns.resolveMx.mockResolvedValue([
        { priority: 10, exchange: "mail.someother.com." },
      ]);
      mockedDns.resolveCname.mockResolvedValue(["placeholder.example.com"]);

      const records = await checkDomain(makeDomain("example.com"));
      const mx = records.find((r) => r.type === "MX");

      expect(mx!.status).toBe("failing");
      expect(mx!.currentValue).toBe("10 mail.someother.com.");
    });

    it("marks MX as pending when no MX records exist", async () => {
      mockedDns.resolveMx.mockRejectedValue(new Error("ENOTFOUND"));
      mockedDns.resolveCname.mockRejectedValue(new Error("ENOTFOUND"));

      const records = await checkDomain(makeDomain("nodns.example"));
      const mx = records.find((r) => r.type === "MX");

      expect(mx!.status).toBe("pending");
      expect(mx!.currentValue).toBeUndefined();
    });
  });
});

function dnsError(code: string): Error {
  return Object.assign(new Error(`query failed: ${code}`), { code });
}

interface Zone {
  mx?: { priority: number; exchange: string }[] | Error;
  cname?: Record<string, string | Error>;
  txt?: Record<string, string[][] | Error>;
}

function serveZone(zone: Zone): void {
  mockedDns.resolveMx.mockImplementation(async () => {
    if (zone.mx instanceof Error) throw zone.mx;
    if (!zone.mx) throw dnsError("ENODATA");
    return zone.mx;
  });
  mockedDns.resolveCname.mockImplementation((async (name: string) => {
    const answer = zone.cname?.[name];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw dnsError("ENODATA");
    return [answer];
  }) as unknown as typeof dns.resolveCname);
  mockedDns.resolveTxt.mockImplementation((async (name: string) => {
    const answer = zone.txt?.[name];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw dnsError("ENODATA");
    return answer;
  }) as unknown as typeof dns.resolveTxt);
}

const PLATFORM = "platform.email.rhosys.cloud";
const GOOD_MX = [{ priority: 10, exchange: `mx.${PLATFORM}` }];

function goodZone(domain: string, overrides: Zone = {}): Zone {
  return {
    mx: GOOD_MX,
    cname: {
      [`mail._domainkey.${domain}`]: `mail._domainkey.${PLATFORM}`,
      [`bounce.${domain}`]: `bounce.${PLATFORM}`,
      [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
    },
    ...overrides,
  };
}

function statusOf(records: Awaited<ReturnType<typeof checkDomain>>, name: string) {
  return records.find((r) => r.name === name)?.status;
}

describe("checkDomain record status", () => {
  const domain = "customer.example";

  it("verifies every record when the customer configured everything as instructed", async () => {
    serveZone(goodZone(domain));

    const records = await checkDomain(makeDomain(domain));

    expect(records.map((r) => r.status)).toEqual(["verified", "verified", "verified", "verified"]);
  });

  describe("DKIM and bounce CNAMEs must point exactly at the platform", () => {
    it("fails DKIM when it points somewhere else, and reports what it found", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: "other.example.com",
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));

      const records = await checkDomain(makeDomain(domain));
      const dkim = records.find((r) => r.name === `mail._domainkey.${domain}`);

      expect(dkim!.status).toBe("failing");
      expect(dkim!.currentValue).toBe("other.example.com");
    });

    it("fails bounce when it points somewhere else", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: `mail._domainkey.${PLATFORM}`,
        [`bounce.${domain}`]: "feedback-smtp.us-east-1.amazonses.com",
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, `bounce.${domain}`)).toBe("failing");
    });

    it("ignores case and trailing dot differences in the CNAME target", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: `MAIL._domainkey.${PLATFORM.toUpperCase()}.`,
        [`bounce.${domain}`]: `bounce.${PLATFORM}.`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, `mail._domainkey.${domain}`)).toBe("verified");
      expect(statusOf(records, `bounce.${domain}`)).toBe("verified");
    });
  });

  describe("a record that does not exist is failing, with no current value to show", () => {
    it.each(["ENODATA", "ENOTFOUND"])("fails DKIM when the lookup answers %s", async (code) => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: dnsError(code),
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));

      const records = await checkDomain(makeDomain(domain));
      const dkim = records.find((r) => r.name === `mail._domainkey.${domain}`);

      expect(dkim!.status).toBe("failing");
      expect(dkim!.currentValue).toBeUndefined();
    });

    it("fails MX when the domain has no MX records at all", async () => {
      serveZone(goodZone(domain, { mx: dnsError("ENODATA") }));

      const records = await checkDomain(makeDomain(domain));

      expect(records.find((r) => r.type === "MX")!.status).toBe("failing");
    });

    it("fails every record for a domain that has no DNS at all", async () => {
      serveZone({ mx: dnsError("ENOTFOUND"), cname: {}, txt: {} });

      const records = await checkDomain(makeDomain(domain));

      expect(records.map((r) => r.status)).toEqual(["failing", "failing", "failing", "failing"]);
    });

    it("fails a record that was verified last time but has since been removed", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: dnsError("ENODATA"),
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));
      const previouslyVerified = { name: `mail._domainkey.${domain}`, type: "CNAME" as const, value: `mail._domainkey.${PLATFORM}`, currentValue: `mail._domainkey.${PLATFORM}`, status: "verified" as const };

      const records = await checkDomain({ ...makeDomain(domain), records: [previouslyVerified] });

      expect(statusOf(records, `mail._domainkey.${domain}`)).toBe("failing");
    });
  });

  describe("a lookup that could not be answered keeps the last stored status for that record", () => {
    it("keeps a previously verified DKIM record verified when the resolver times out", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: dnsError("ETIMEOUT"),
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));
      const previouslyVerified = { name: `mail._domainkey.${domain}`, type: "CNAME" as const, value: `mail._domainkey.${PLATFORM}`, currentValue: `mail._domainkey.${PLATFORM}`, status: "verified" as const };

      const records = await checkDomain({ ...makeDomain(domain), records: [previouslyVerified] });

      expect(records.find((r) => r.name === `mail._domainkey.${domain}`)).toEqual(previouslyVerified);
    });

    it("keeps a previously failing MX record failing, with its stored current value, when the resolver fails", async () => {
      serveZone(goodZone(domain, { mx: dnsError("ESERVFAIL") }));
      const previouslyFailing = { name: domain, type: "MX" as const, value: `10 mx.${PLATFORM}`, currentValue: "10 mail.other.example", status: "failing" as const };

      const records = await checkDomain({ ...makeDomain(domain), records: [previouslyFailing] });

      expect(records.find((r) => r.type === "MX")).toEqual(previouslyFailing);
    });

    it("keeps a previously verified DMARC record verified when both its lookups go unanswered", async () => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: `mail._domainkey.${PLATFORM}`,
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: dnsError("ETIMEOUT"),
      }, txt: { [`_dmarc.${domain}`]: dnsError("ETIMEOUT") } }));
      const previouslyVerified = { name: `_dmarc.${domain}`, type: "CNAME" as const, value: `_dmarc.${PLATFORM}`, currentValue: "v=DMARC1; p=none", status: "verified" as const };

      const records = await checkDomain({ ...makeDomain(domain), records: [previouslyVerified] });

      expect(statusOf(records, `_dmarc.${domain}`)).toBe("verified");
    });
  });

  describe("a lookup that could not be answered for a never-checked record is pending", () => {
    it.each(["ESERVFAIL", "ETIMEOUT", "ECONNREFUSED", "EAI_AGAIN"])("leaves DKIM pending on %s", async (code) => {
      serveZone(goodZone(domain, { cname: {
        [`mail._domainkey.${domain}`]: dnsError(code),
        [`bounce.${domain}`]: `bounce.${PLATFORM}`,
        [`_dmarc.${domain}`]: `_dmarc.${PLATFORM}`,
      } }));

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, `mail._domainkey.${domain}`)).toBe("pending");
    });

    it("leaves MX pending when the resolver times out", async () => {
      serveZone(goodZone(domain, { mx: dnsError("ETIMEOUT") }));

      const records = await checkDomain(makeDomain(domain));

      expect(records.find((r) => r.type === "MX")!.status).toBe("pending");
    });
  });

  describe("DMARC is the customer's to own, so any CNAME or TXT at _dmarc satisfies it", () => {
    const dmarcName = `_dmarc.${domain}`;
    const cnameZoneWithoutDmarc = (): Record<string, string | Error> => ({
      [`mail._domainkey.${domain}`]: `mail._domainkey.${PLATFORM}`,
      [`bounce.${domain}`]: `bounce.${PLATFORM}`,
    });

    it("verifies a customer-owned DMARC TXT policy", async () => {
      serveZone({ mx: GOOD_MX, cname: cnameZoneWithoutDmarc(), txt: { [dmarcName]: [["v=DMARC1; p=reject; rua=mailto:d@customer.example"]] } });

      const records = await checkDomain(makeDomain(domain));
      const dmarc = records.find((r) => r.name === dmarcName);

      expect(dmarc!.status).toBe("verified");
      expect(dmarc!.currentValue).toBe("v=DMARC1; p=reject; rua=mailto:d@customer.example");
    });

    it("verifies a DMARC TXT policy split across multiple strings", async () => {
      serveZone({ mx: GOOD_MX, cname: cnameZoneWithoutDmarc(), txt: { [dmarcName]: [["v=DMARC1; p=none; ", "rua=mailto:d@customer.example"]] } });

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, dmarcName)).toBe("verified");
    });

    it("verifies a DMARC CNAME regardless of where it points", async () => {
      serveZone({ mx: GOOD_MX, cname: { ...cnameZoneWithoutDmarc(), [dmarcName]: "dmarc.vendor.example.net" } });

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, dmarcName)).toBe("verified");
    });

    it("fails DMARC when neither a CNAME nor a TXT exists", async () => {
      serveZone({ mx: GOOD_MX, cname: cnameZoneWithoutDmarc() });

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, dmarcName)).toBe("failing");
    });

    it("leaves DMARC pending when the lookups error and nothing was found", async () => {
      serveZone({ mx: GOOD_MX, cname: { ...cnameZoneWithoutDmarc(), [dmarcName]: dnsError("ESERVFAIL") }, txt: { [dmarcName]: dnsError("ESERVFAIL") } });

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, dmarcName)).toBe("pending");
    });

    it("still verifies DMARC when only the TXT lookup errored but the CNAME exists", async () => {
      serveZone({ mx: GOOD_MX, cname: { ...cnameZoneWithoutDmarc(), [dmarcName]: `_dmarc.${PLATFORM}` }, txt: { [dmarcName]: dnsError("ETIMEOUT") } });

      const records = await checkDomain(makeDomain(domain));

      expect(statusOf(records, dmarcName)).toBe("verified");
    });
  });
});
