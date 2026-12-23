import { describe, it, expect, vi, beforeEach } from "vitest";
import { ok } from "../../src/errors.js";
import type { EmailContentStore } from "../../src/content-store.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ExchangesDatabase } from "../../src/database/exchanges-database.js";
import type { ExternalMailExchange } from "../../src/types/index.js";
import type { NewestArcSeal } from "../../src/external-exchanges/arc-verifier.js";
import { makeMockAdapter, makeMockAdapters } from "../helpers/provider-adapters.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const { verifyNewestArcSeal, verifyDkimDomains } = vi.hoisted(() => ({ verifyNewestArcSeal: vi.fn(), verifyDkimDomains: vi.fn() }));
vi.mock("../../src/external-exchanges/arc-verifier.js", () => ({ verifyNewestArcSeal }));
vi.mock("../../src/isolated/dkim-verifier.js", () => ({ verifyDkimDomains }));

const { EmxInboundWorker } = await import("../../src/external-exchanges/emx-inbound-worker.js");

// The processor spoof-blocks an email whose DKIM or DMARC verdict is FAIL, processes GRAY as normal
// mail, and auto-unsubscribes only on a DMARC PASS. An EMX exchange email's verdicts come from a
// DKIM signature we verify ourselves, else from the results its mail server sealed into a trusted
// ARC set, else GRAY.

const GMAIL_EMX: ExternalMailExchange = {
  id: "emx-1", accountId: "acct-1", platform: "gmail", emailAddress: "user@gmail.com", status: "active",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const IMAP_EMX: ExternalMailExchange = {
  ...GMAIL_EMX, platform: "imap", emailAddress: "user@fastmail.example",
  imapConfig: { host: "imap.fastmail.example", tlsConfig: "TLS", username: "user", encryptedPassword: "x" },
};
const googleSeal = (authenticationResults: string, sealDomain = "google.com", result: "pass" | "fail" = "pass"): NewestArcSeal => ({ result, instance: 1, sealDomain, authenticationResults });

async function verdictsFor(emx: ExternalMailExchange, opts: { from?: string; verifiedDkimDomains?: string[]; seal?: NewestArcSeal }) {
  verifyDkimDomains.mockResolvedValue(opts.verifiedDkimDomains ?? []);
  verifyNewestArcSeal.mockResolvedValue(opts.seal ?? { result: "none" });
  const rawMime = new TextEncoder().encode(`From: ${opts.from ?? "\"Billing\" <billing@sender.org>"}\r\nTo: user@gmail.com\r\n\r\nBody`);
  const processInbound = vi.fn().mockResolvedValue(ok(undefined));
  const worker = new EmxInboundWorker({
    logger: createMockLogger(),
    emailContentStore: { saveRawEmail: vi.fn().mockResolvedValue(undefined) } as unknown as EmailContentStore,
    adapters: makeMockAdapters({ [emx.platform]: makeMockAdapter({ fetchMessage: vi.fn().mockResolvedValue(ok({ rawMime, receivedAt: "2026-01-02T00:00:00Z" })) }) }),
    accountDb: {} as AccountDatabase,
    exchangesDb: { getExternalExchange: vi.fn().mockResolvedValue(ok(emx)) } as unknown as ExchangesDatabase,
    processor: { processInbound },
  });
  await worker.process({ source: emx.platform, providerMessageId: "m-1", emxId: emx.id, accountId: emx.accountId }, "sqs-1", 1);
  const { dkimVerdict, dmarcVerdict } = processInbound.mock.calls[0]![0];
  return { dkimVerdict, dmarcVerdict };
}

describe("EmxInboundWorker — DKIM and DMARC verdicts", () => {
  beforeEach(() => {
    verifyNewestArcSeal.mockReset();
    verifyDkimDomains.mockReset();
  });

  it.each([
    { label: "the From domain", verifiedDkimDomains: ["sender.org"] },
    { label: "a subdomain of the From domain's organisation", verifiedDkimDomains: ["mail.sender.org"] },
  ])("a DKIM signature we verify by $label passes both, whatever the mail server", async ({ verifiedDkimDomains }) => {
    expect(await verdictsFor(IMAP_EMX, { verifiedDkimDomains })).toEqual({ dkimVerdict: "PASS", dmarcVerdict: "PASS" });
  });

  it("without an aligned DKIM signature, a Gmail email takes the results google.com sealed", async () => {
    const seal = googleSeal("i=1; mx.google.com; dkim=pass header.i=@esp.example header.s=s1; spf=pass smtp.mailfrom=sender.org; dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=sender.org");
    expect(await verdictsFor(GMAIL_EMX, { verifiedDkimDomains: ["esp.example"], seal })).toEqual({ dkimVerdict: "PASS", dmarcVerdict: "PASS" });
  });

  it("a Gmail email google.com sealed as failing DKIM and DMARC fails both", async () => {
    const seal = googleSeal("i=1; mx.google.com; dkim=fail header.i=@sender.org; spf=fail smtp.mailfrom=sender.org; dmarc=fail (p=REJECT sp=REJECT dis=QUARANTINE) header.from=sender.org");
    expect(await verdictsFor(GMAIL_EMX, { seal })).toEqual({ dkimVerdict: "FAIL", dmarcVerdict: "FAIL" });
  });

  it("a sealed result that is neither pass nor fail is GRAY", async () => {
    const seal = googleSeal("i=1; mx.google.com; spf=pass smtp.mailfrom=sender.org; dmarc=none header.from=sender.org");
    expect(await verdictsFor(GMAIL_EMX, { seal })).toEqual({ dkimVerdict: "GRAY", dmarcVerdict: "GRAY" });
  });

  it("text inside a parenthesised comment is not read as a result", async () => {
    const seal = googleSeal("i=1; mx.google.com; dkim=fail (dkim=pass was claimed) header.i=@sender.org; dmarc=fail (dmarc=pass) header.from=sender.org");
    expect(await verdictsFor(GMAIL_EMX, { seal })).toEqual({ dkimVerdict: "FAIL", dmarcVerdict: "FAIL" });
  });

  it("one passing DKIM result among several passes DKIM", async () => {
    const seal = googleSeal("i=1; mx.google.com; dkim=fail header.i=@sender.org; dkim=pass header.i=@esp.example; dmarc=pass header.from=sender.org");
    expect((await verdictsFor(GMAIL_EMX, { seal })).dkimVerdict).toBe("PASS");
  });

  it.each([
    { label: "sealed by a domain not listed for the mail server", emx: GMAIL_EMX, seal: googleSeal("i=1; mx.google.com; dkim=pass; dmarc=pass header.from=sender.org", "google-mail-security.example") },
    { label: "sealed by the listed domain but not verified", emx: GMAIL_EMX, seal: googleSeal("i=1; mx.google.com; dkim=pass; dmarc=pass header.from=sender.org", "google.com", "fail") },
    { label: "through a mail server not in the list", emx: IMAP_EMX, seal: googleSeal("i=1; mx.fastmail.example; dkim=pass; dmarc=pass header.from=sender.org", "fastmail.example") },
    { label: "with no ARC set", emx: GMAIL_EMX, seal: { result: "none" as const } },
  ])("without an aligned DKIM signature, an email $label is GRAY, since nothing it carries is trusted", async ({ emx, seal }) => {
    expect(await verdictsFor(emx, { seal })).toEqual({ dkimVerdict: "GRAY", dmarcVerdict: "GRAY" });
  });
});
