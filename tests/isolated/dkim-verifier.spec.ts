import { describe, it, expect, vi, afterEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";
import { verifyDkimDomains } from "../../src/isolated/dkim-verifier.js";
import { handler } from "../../src/isolated/content-sanitizer.js";

// Real RSA keys and real signatures; only DNS is replaced, by a resolver that serves the public
// key for each selector record we publish here.
function makeKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), dnsRecord: `v=DKIM1; k=rsa; p=${der}` };
}

const sender = makeKey();
const victim = makeKey();
const MESSAGE = "From: a@sender.org\r\nTo: user@example.com\r\nSubject: Hi\r\nDate: Mon, 15 Jan 2024 10:00:00 +0000\r\nMessage-ID: <m1@sender.org>\r\n\r\nHello there.\r\n";

async function sign(message: string, signingDomain: string, privateKey: string): Promise<string> {
  const { signatures } = await dkimSign(message, { signatureData: [{ signingDomain, selector: "s1", privateKey }] });
  return signatures + message;
}

const published: Record<string, string> = { "s1._domainkey.sender.org": sender.dnsRecord };
const resolver = async (name: string, rrtype: string): Promise<string[][]> => {
  // DNS names are case-insensitive.
  const record = rrtype === "TXT" ? published[name.toLowerCase()] : undefined;
  if (!record) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  return [[record]];
};

describe("content sanitizer — verifiedDkimDomains", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns verifiedDkimDomains alongside the parse, empty for an unsigned message", async () => {
    const buf = Buffer.from(MESSAGE);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }));
    const result = await handler({ presignedGetUrl: "https://example.com/get", presignedPost: { url: "https://example.com/post", fields: {} }, accountId: "acct-test", senderEtld1: "sender.org", keyPrefix: "emails/m1/", retentionTag: null, verifyNewestArcSeal: false });
    expect(result.success && result.parsed.verifiedDkimDomains).toEqual([]);
  });
});

describe("verifyDkimDomains", () => {
  it("returns the d= domain of a signature that verifies against its published key", async () => {
    expect(await verifyDkimDomains(Buffer.from(await sign(MESSAGE, "sender.org", sender.privateKey)), resolver)).toEqual(["sender.org"]);
  });

  // A forged second signature in the headers is exactly how a reader of d= tags would wrongly
  // authenticate a victim's domain; only cryptographic verification tells them apart.
  it("returns only the domain whose signature verifies when a second signature claims another domain", async () => {
    const signed = await sign(MESSAGE, "sender.org", sender.privateKey);
    const forged = await sign(signed, "victim.example", victim.privateKey);
    expect(await verifyDkimDomains(Buffer.from(forged), resolver)).toEqual(["sender.org"]);
  });

  it("returns nothing when the body was modified after signing", async () => {
    const tampered = (await sign(MESSAGE, "sender.org", sender.privateKey)).replace("Hello there.", "Pay this invoice.");
    expect(await verifyDkimDomains(Buffer.from(tampered), resolver)).toEqual([]);
  });

  it("returns nothing when the signing key cannot be looked up in DNS", async () => {
    const failingResolver = async (): Promise<string[][]> => { throw Object.assign(new Error("queryTxt ESERVFAIL"), { code: "ESERVFAIL" }); };
    expect(await verifyDkimDomains(Buffer.from(await sign(MESSAGE, "sender.org", sender.privateKey)), failingResolver)).toEqual([]);
  });

  it("returns nothing for a signature whose x= expiry has passed", async () => {
    const { signatures } = await dkimSign(MESSAGE, { signatureData: [{ signingDomain: "sender.org", selector: "s1", privateKey: sender.privateKey }], signTime: new Date("2020-01-01T00:00:00Z"), expires: new Date("2020-01-02T00:00:00Z") });
    expect(await verifyDkimDomains(Buffer.from(signatures + MESSAGE), resolver)).toEqual([]);
  });

  it("returns nothing for an unsigned message", async () => {
    expect(await verifyDkimDomains(Buffer.from(MESSAGE), resolver)).toEqual([]);
  });

  it("returns the signing domain lowercased", async () => {
    published["s1._domainkey.mixed.example"] = sender.dnsRecord;
    expect(await verifyDkimDomains(Buffer.from(await sign(MESSAGE, "Mixed.Example", sender.privateKey)), resolver)).toEqual(["mixed.example"]);
  });
});
