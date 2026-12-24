import { describe, it, expect } from "vitest";
import { authenticate } from "mailauth";

// RFC 8601 fixes the shape of an Authentication-Results entry: `authserv-id; method=result
// ptype.property=value`, with `dmarc` a registered method. RFC 9989 registers `policy.dmarc` for the
// policy the receiver evaluated. Anything in parentheses is a free-text comment each provider words
// its own way (e.g. Gmail's "(p=REJECT sp=REJECT dis=NONE)"). mailauth writes the standard form.

const resolver = async (name: string, rrtype: string): Promise<string[][]> => {
  if (rrtype === "TXT" && name.toLowerCase() === "_dmarc.bank.example") return [["v=DMARC1; p=reject"]];
  if (rrtype === "TXT" && name.toLowerCase() === "bank.example") return [["v=spf1 ip4:203.0.113.0/24 -all"]];
  throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
};

const FORGED = "From: billing@bank.example\r\nTo: user@example.com\r\nSubject: Your account\r\nDate: Mon, 15 Jan 2024 10:00:00 +0000\r\nMessage-ID: <m1@bank.example>\r\n\r\nPlease log in.\r\n";

describe("Authentication-Results carries the DMARC result and evaluated policy in standard fields", () => {
  it("an unsigned message from an unauthorised IP reads dmarc=fail with policy.dmarc=reject", async () => {
    const { headers } = await authenticate(FORGED, { resolver, ip: "198.51.100.9", sender: "billing@bank.example", helo: "x", mta: "mx.test", disableArc: true, disableBimi: true });
    const authenticationResults = headers.split(/\r?\n(?=\S)/).find((h) => h.startsWith("Authentication-Results:"))!.replace(/\r?\n[ \t]+/g, " ");
    expect(authenticationResults).toMatch(/^Authentication-Results: mx\.test;/);
    expect(authenticationResults).toMatch(/\bspf=fail\b/);
    expect(authenticationResults).toMatch(/\bdmarc=fail\b/);
    expect(authenticationResults).toMatch(/\bpolicy\.dmarc=reject\b/);
  });
});
