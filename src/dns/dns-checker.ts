import dns from "dns/promises";
import type { DnsRecord, Domain } from "../types/index.js";

const DKIM_SELECTOR = "mail";
const MAIL_DOMAIN = process.env["MAIL_DOMAIN"] ?? "platform.email.rhosys.cloud";

async function resolveMx(name: string): Promise<string | undefined> {
  try {
    const first = [...await dns.resolveMx(name)].sort((a, b) => a.priority - b.priority)[0];
    return first ? `${first.priority} ${first.exchange}` : undefined;
  } catch {
    return undefined;
  }
}

async function resolveCname(name: string): Promise<string | undefined> {
  try {
    return (await dns.resolveCname(name))[0];
  } catch {
    return undefined;
  }
}

async function resolveTxt(name: string): Promise<string | undefined> {
  try {
    return (await dns.resolveTxt(name))[0]?.join("");
  } catch {
    return undefined;
  }
}

function normalize(v: string): string {
  return v.trim().toLowerCase().replace(/\.+$/, "");
}

function matches(expected: string, current: string): boolean {
  return normalize(expected) === normalize(current);
}

/** MX match: ignore priority number, compare exchange hostname only */
function mxMatches(expected: string, current: string): boolean {
  const expectedExchange = normalize(expected).replace(/^\d+\s+/, "");
  const currentExchange = normalize(current).replace(/^\d+\s+/, "");
  return expectedExchange === currentExchange;
}

function toRecord(name: string, type: DnsRecord["type"], value: string, current: string | undefined): DnsRecord {
  if (current === undefined) return { name, type, value, status: "pending" };
  const isMatch = type === "MX" ? mxMatches(value, current) : matches(value, current);
  return { name, type, value, currentValue: current, status: isMatch ? "verified" : "failing" };
}

// Customers may own their DMARC policy, so any CNAME or TXT at _dmarc satisfies the requirement.
function toDmarcRecord(name: string, value: string, current: string | undefined): DnsRecord {
  return current === undefined
    ? { name, type: "CNAME", value, status: "pending" }
    : { name, type: "CNAME", value, currentValue: current, status: "verified" };
}

export async function checkDomain(domain: Domain): Promise<DnsRecord[]> {
  const d = domain.domain;
  const mxName = d;
  const dkimName = `${DKIM_SELECTOR}._domainkey.${d}`;
  const spfName = `bounce.${d}`;
  const dmarcName = `_dmarc.${d}`;

  const expectedMx = `10 mx.${MAIL_DOMAIN}`;
  const expectedDkim = `${DKIM_SELECTOR}._domainkey.${MAIL_DOMAIN}`;
  const expectedSpf = `bounce.${MAIL_DOMAIN}`;
  const expectedDmarc = `_dmarc.${MAIL_DOMAIN}`;

  const [mx, dkim, spf, dmarcCname, dmarcTxt] = await Promise.all([
    resolveMx(mxName),
    resolveCname(dkimName),
    resolveCname(spfName),
    resolveCname(dmarcName),
    resolveTxt(dmarcName),
  ]);

  return [
    toRecord(mxName,   "MX",    expectedMx,   mx),
    toRecord(dkimName, "CNAME", expectedDkim,  dkim),
    toRecord(spfName,  "CNAME", expectedSpf,   spf),
    toDmarcRecord(dmarcName, expectedDmarc, dmarcCname ?? dmarcTxt),
  ];
}
