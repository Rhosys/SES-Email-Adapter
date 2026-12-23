import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { sealMessage } from "mailauth";
import { verifyNewestArcSeal } from "../../src/external-exchanges/arc-verifier.js";

// Real RSA keys and real ARC seals; only DNS is stubbed, serving google.com's public key.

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
const AUTH_RESULTS = "mx.google.com; spf=pass smtp.mailfrom=bank.example; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example";

async function sealedBy(privateKey: string): Promise<Buffer> {
  const headers = await sealMessage(MESSAGE, { signingDomain: "google.com", selector: "arc-20240605", privateKey, authResults: AUTH_RESULTS, cv: "none" });
  return Buffer.from(headers.toString() + MESSAGE);
}

describe("verifyNewestArcSeal", () => {
  it("a message with no ARC set has none", async () => {
    expect(await verifyNewestArcSeal(Buffer.from(MESSAGE), resolver)).toEqual({ result: "none" });
  });

  it("a seal the signing domain's key verifies passes, with its signing domain and the results it carries", async () => {
    expect(await verifyNewestArcSeal(await sealedBy(google.privateKey), resolver)).toEqual({
      result: "pass",
      instance: 1,
      sealDomain: "google.com",
      authenticationResults: `i=1; ${AUTH_RESULTS}`,
    });
  });

  it("a seal claiming google.com that google.com's key does not verify fails, keeping what it claimed", async () => {
    expect(await verifyNewestArcSeal(await sealedBy(forger.privateKey), resolver)).toMatchObject({
      result: "fail",
      instance: 1,
      sealDomain: "google.com",
    });
  });
});
