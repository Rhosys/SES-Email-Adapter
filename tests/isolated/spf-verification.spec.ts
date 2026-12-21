import { describe, it, expect } from "vitest";
import { spf } from "mailauth";

// SPF answers one question: is the IP address that connected to the receiving server allowed, by
// the envelope (MAIL FROM) domain's DNS TXT record, to send that domain's mail? Only DNS is
// stubbed here; the evaluation is mailauth's real code.

const published: Record<string, string> = {
  "em.sender.org": "v=spf1 ip4:203.0.113.0/24 -all",
};
const resolver = async (name: string, rrtype: string): Promise<string[][]> => {
  const record = rrtype === "TXT" ? published[name.toLowerCase()] : undefined;
  if (!record) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  return [[record]];
};

describe("SPF needs the connecting IP and the envelope sender", () => {
  it("passes when the connecting IP is one the envelope domain publishes", async () => {
    const result = await spf({ sender: "bounces@em.sender.org", ip: "203.0.113.5", helo: "mail.sender.org", mta: "mx.test", resolver });
    expect(result.status.result).toBe("pass");
  });

  it("fails when the connecting IP is not one the envelope domain publishes", async () => {
    const result = await spf({ sender: "bounces@em.sender.org", ip: "198.51.100.9", helo: "mail.sender.org", mta: "mx.test", resolver });
    expect(result.status.result).toBe("fail");
  });

  it("has no answer when the envelope domain publishes no SPF record", async () => {
    const result = await spf({ sender: "someone@no-spf.example", ip: "203.0.113.5", helo: "mail.no-spf.example", mta: "mx.test", resolver });
    expect(result.status.result).toBe("none");
  });

  it("the same message gives opposite answers for different IPs, so SPF cannot be checked without the IP", async () => {
    const from = (ip: string) => spf({ sender: "bounces@em.sender.org", ip, helo: "mail.sender.org", mta: "mx.test", resolver });
    expect([(await from("203.0.113.5")).status.result, (await from("198.51.100.9")).status.result]).toEqual(["pass", "fail"]);
  });
});
