import dns from "dns/promises";
import type { DnsRecord, Domain } from "../types/index.js";

const DKIM_SELECTOR = "mail";
const MAIL_DOMAIN = process.env["MAIL_DOMAIN"] ?? "platform.email.rhosys.cloud";

type Lookup =
  | { kind: "found"; value: string }
  | { kind: "absent" }
  | { kind: "error" };

const ABSENT_CODES = new Set(["ENODATA", "ENOTFOUND"]);

function toLookupFailure(e: unknown): Lookup {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && ABSENT_CODES.has(code) ? { kind: "absent" } : { kind: "error" };
}

async function resolveMx(name: string): Promise<Lookup> {
  try {
    const first = [...await dns.resolveMx(name)].sort((a, b) => a.priority - b.priority)[0];
    return first ? { kind: "found", value: `${first.priority} ${first.exchange}` } : { kind: "absent" };
  } catch (e) {
    return toLookupFailure(e);
  }
}

async function resolveCname(name: string): Promise<Lookup> {
  try {
    const first = (await dns.resolveCname(name))[0];
    return first ? { kind: "found", value: first } : { kind: "absent" };
  } catch (e) {
    return toLookupFailure(e);
  }
}

async function resolveTxt(name: string): Promise<Lookup> {
  try {
    const first = (await dns.resolveTxt(name))[0];
    return first ? { kind: "found", value: first.join("") } : { kind: "absent" };
  } catch (e) {
    return toLookupFailure(e);
  }
}

function normalize(v: string): string {
  return v.trim().toLowerCase().replace(/\.+$/, "");
}

/** MX match: ignore priority number, compare exchange hostname only */
function mxMatches(expected: string, current: string): boolean {
  return normalize(expected).replace(/^\d+\s+/, "") === normalize(current).replace(/^\d+\s+/, "");
}

class RecordResolver {
  private readonly previous: Map<string, DnsRecord>;

  constructor(domain: Domain) {
    this.previous = new Map((domain.records ?? []).map((r) => [r.name, r]));
  }

  /** A lookup that could not be answered says nothing about the customer's DNS, so the last known status stands. */
  unanswered(name: string, type: DnsRecord["type"], value: string): DnsRecord {
    return this.previous.get(name) ?? { name, type, value, status: "pending" };
  }

  exact(name: string, type: DnsRecord["type"], value: string, lookup: Lookup): DnsRecord {
    if (lookup.kind === "error") return this.unanswered(name, type, value);
    if (lookup.kind === "absent") return { name, type, value, status: "failing" };
    const isMatch = type === "MX" ? mxMatches(value, lookup.value) : normalize(value) === normalize(lookup.value);
    return { name, type, value, currentValue: lookup.value, status: isMatch ? "verified" : "failing" };
  }

  /** Customers may own their DMARC policy, so any CNAME or TXT at _dmarc satisfies the requirement. */
  anyPresent(name: string, value: string, lookups: Lookup[]): DnsRecord {
    const found = lookups.find((l): l is { kind: "found"; value: string } => l.kind === "found");
    if (found) return { name, type: "CNAME", value, currentValue: found.value, status: "verified" };
    if (lookups.some((l) => l.kind === "error")) return this.unanswered(name, "CNAME", value);
    return { name, type: "CNAME", value, status: "failing" };
  }
}

/** The records to store for a domain after checking DNS now, carrying forward any record whose lookup went unanswered. */
export async function checkDomain(domain: Domain): Promise<DnsRecord[]> {
  const d = domain.domain;
  const mxName = d;
  const dkimName = `${DKIM_SELECTOR}._domainkey.${d}`;
  const spfName = `bounce.${d}`;
  const dmarcName = `_dmarc.${d}`;

  const [mx, dkim, spf, dmarcCname, dmarcTxt] = await Promise.all([
    resolveMx(mxName),
    resolveCname(dkimName),
    resolveCname(spfName),
    resolveCname(dmarcName),
    resolveTxt(dmarcName),
  ]);

  const resolver = new RecordResolver(domain);
  return [
    resolver.exact(mxName,   "MX",    `10 mx.${MAIL_DOMAIN}`,                     mx),
    resolver.exact(dkimName, "CNAME", `${DKIM_SELECTOR}._domainkey.${MAIL_DOMAIN}`, dkim),
    resolver.exact(spfName,  "CNAME", `bounce.${MAIL_DOMAIN}`,                     spf),
    resolver.anyPresent(dmarcName, `_dmarc.${MAIL_DOMAIN}`, [dmarcCname, dmarcTxt]),
  ];
}
