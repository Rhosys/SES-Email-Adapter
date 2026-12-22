import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { authenticate, sealMessage } from "mailauth";
import { parseHeaderLines } from "../../src/isolated/email-headers.js";

// Whether the ARC set a provider adds can be found by its claimed signer (d=google.com) alone, or
// its seal has to be verified. Real RSA keys and real seals; only DNS is stubbed, serving Google's
// public key, which only Google's private key matches.

function makeKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), dnsRecord: `v=DKIM1; k=rsa; p=${der}` };
}
const google = makeKey();
const forger = makeKey();

const resolver = async (name: string, rrtype: string): Promise<string[][]> => {
  if (rrtype === "TXT" && name.toLowerCase() === "arc-20240605._domainkey.google.com") return [[google.dnsRecord]];
  throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
};

const MESSAGE = "From: billing@bank.example\r\nTo: user@gmail.com\r\nSubject: Your account\r\nDate: Mon, 15 Jan 2024 10:00:00 +0000\r\nMessage-ID: <m1@bank.example>\r\n\r\nPlease log in.\r\n";

async function sealedBy(privateKey: string, authResults: string): Promise<string> {
  const headers = await sealMessage(MESSAGE, { signingDomain: "google.com", selector: "arc-20240605", privateKey, authResults, cv: "none" });
  return headers.toString() + MESSAGE;
}

async function verifiedArc(message: string) {
  const { arc } = await authenticate(message, { resolver, disableDmarc: true, disableBimi: true, ip: "198.51.100.9", sender: "billing@bank.example", helo: "x", mta: "mx.test" });
  if (!arc) throw new Error("expected an ARC result");
  return arc;
}

function arcAuthenticationResults(message: string): string[] {
  const headerBlock = message.split("\r\n\r\n")[0]!;
  const lines = headerBlock.split("\r\n").map((line) => ({ key: line.slice(0, line.indexOf(":")).toLowerCase(), line }));
  return parseHeaderLines(lines)["arc-authentication-results"] ?? [];
}

describe("an ARC set claiming d=google.com", () => {
  it("can be written by anyone: a forged set reads exactly like Google's when only its text is read", async () => {
    const forged = await sealedBy(forger.privateKey, "mx.google.com; spf=pass smtp.mailfrom=bank.example; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example");
    expect(forged).toContain("d=google.com");
    expect(arcAuthenticationResults(forged)).toEqual([expect.stringContaining("spf=pass")]);
  });

  it("verifying the seal against google.com's key in DNS rejects the forged set", async () => {
    const forged = await sealedBy(forger.privateKey, "mx.google.com; spf=pass smtp.mailfrom=bank.example");
    expect((await verifiedArc(forged)).status.result).toBe("fail");
  });

  it("verifying the seal accepts the set Google really signed", async () => {
    const genuine = await sealedBy(google.privateKey, "mx.google.com; spf=fail smtp.mailfrom=bank.example");
    expect((await verifiedArc(genuine)).status.result).toBe("pass");
  });
});
