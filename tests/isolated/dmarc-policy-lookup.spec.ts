import { describe, it, expect } from "vitest";
import getDmarcRecord from "mailauth/lib/dmarc/get-dmarc-record";

// The DMARC policy a sender publishes is a DNS TXT record at _dmarc.<From domain> (or its
// organisational domain), so we can read it ourselves instead of trusting what a header says it
// was. Only DNS is stubbed; the tree walk and parsing are mailauth's.

const records: Record<string, string> = {
  "_dmarc.bank.example": "v=DMARC1; p=reject; sp=quarantine; adkim=s",
};
const resolver = async (name: string, rrtype: string): Promise<string[][]> => {
  const record = rrtype === "TXT" ? records[name.toLowerCase()] : undefined;
  if (!record) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  return [[record]];
};

describe("the From domain's DMARC policy can be read from DNS", () => {
  it("reads the policy the domain publishes", async () => {
    expect(await getDmarcRecord("bank.example", resolver)).toMatchObject({ p: "reject", sp: "quarantine", adkim: "s", recordDomain: "bank.example" });
  });

  it("a subdomain without its own record inherits the organisational domain's", async () => {
    expect(await getDmarcRecord("mail.bank.example", resolver)).toMatchObject({ p: "reject", sp: "quarantine", isOrgRecord: true, recordDomain: "bank.example" });
  });

  it("a domain that publishes no record has no policy", async () => {
    expect(await getDmarcRecord("no-dmarc.example", resolver)).toBe(false);
  });
});
