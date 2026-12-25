import { describe, it, expect, vi, beforeEach } from "vitest";
import { ok } from "../../src/errors.js";
import type { EmailContentStore } from "../../src/content-store.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ExchangesDatabase } from "../../src/database/exchanges-database.js";
import type { ExternalMailExchange } from "../../src/types/index.js";
import type { NewestArcSeal } from "../../src/external-exchanges/arc-verifier.js";
import { makeMockAdapter, makeMockAdapters } from "../helpers/provider-adapters.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const { verifyNewestArcSeal } = vi.hoisted(() => ({ verifyNewestArcSeal: vi.fn() }));
vi.mock("../../src/external-exchanges/arc-verifier.js", () => ({ verifyNewestArcSeal }));

const { EmxInboundWorker, expectedArcSealDomain } = await import("../../src/external-exchanges/emx-inbound-worker.js");

// The mail server an EMX exchange receives through seals what it checked into an ARC set signed
// with a domain of its own. Nothing maps a mail server to that domain, so each one we know is listed
// by hand. Every email shows whether its newest seal matches the list, so the list can be kept right.

const BASE_EMX: ExternalMailExchange = {
  id: "emx-1", accountId: "acct-1", platform: "gmail", emailAddress: "user@gmail.com", status: "active",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const IMAP_EMX: ExternalMailExchange = {
  ...BASE_EMX, platform: "imap", emailAddress: "user@fastmail.example",
  imapConfig: { host: "imap.fastmail.example", tlsConfig: "TLS", username: "user", encryptedPassword: "x" },
};
const sealBy = (sealDomain: string, result: "pass" | "fail" = "pass"): NewestArcSeal => ({ result, instance: 1, sealDomain, authenticationResults: `i=1; mx.${sealDomain}; spf=pass` });

async function run(emx: ExternalMailExchange, newestArcSeal: NewestArcSeal) {
  verifyNewestArcSeal.mockResolvedValue(newestArcSeal);
  const logger = createMockLogger();
  const rawMime = new TextEncoder().encode("From: a@sender.org\r\n\r\nBody");
  const fetchMessage = vi.fn().mockResolvedValue(ok({ rawMime, receivedAt: "2026-01-02T00:00:00Z" }));
  const worker = new EmxInboundWorker({
    logger,
    emailContentStore: { saveRawEmail: vi.fn().mockResolvedValue(undefined) } as unknown as EmailContentStore,
    adapters: makeMockAdapters({ [emx.platform]: makeMockAdapter({ fetchMessage }) }),
    accountDb: {} as AccountDatabase,
    exchangesDb: { getExternalExchange: vi.fn().mockResolvedValue(ok(emx)) } as unknown as ExchangesDatabase,
    processor: { processInbound: vi.fn().mockResolvedValue(ok(undefined)) },
  });
  await worker.process({ source: emx.platform, providerMessageId: "m-1", emxId: emx.id, accountId: emx.accountId }, "sqs-1", 1);
  return logger;
}

const arcLogs = (logger: ReturnType<typeof createMockLogger>) =>
  logger.calls.filter((c) => String(c.context?.["code"]).startsWith("emx.inbound.arc_seal"));

describe("EmxInboundWorker — the newest ARC seal against the known sealing domain of the mailbox's mail server", () => {
  beforeEach(() => {
    verifyNewestArcSeal.mockReset();
  });

  it("a Gmail email sealed and verified by google.com matches, logged at info", async () => {
    const logger = await run(BASE_EMX, sealBy("google.com"));
    expect(arcLogs(logger)).toEqual([{ method: "info", message: expect.any(String), context: expect.objectContaining({ code: "emx.inbound.arc_seal.matched", mailServer: { kind: "platform", value: "gmail" }, expectedSealDomain: "google.com", newestArcSeal: sealBy("google.com") }) }]);
  });

  it("an Outlook email sealed and verified by microsoft.com matches", async () => {
    const logger = await run({ ...BASE_EMX, platform: "outlook", emailAddress: "user@outlook.com" }, sealBy("microsoft.com"));
    expect(arcLogs(logger).map((c) => c.context?.["code"])).toEqual(["emx.inbound.arc_seal.matched"]);
  });

  const fullContext = (emx: ExternalMailExchange, seal: NewestArcSeal, expectedSealDomain: string | null) => ({
    source: emx.platform, accountId: emx.accountId, emxId: emx.id, providerMessageId: "m-1", sqsMessageId: "sqs-1", receiveCount: 1,
    s3Key: expect.any(String), compositeMailMessageId: expect.any(String), emx, newestArcSeal: seal, expectedSealDomain,
    dkimVerdict: "GRAY", dmarcVerdict: "GRAY",
  });

  it("a Gmail email sealed by another domain, even verified, is a mismatch TRACK with the full context", async () => {
    const seal = sealBy("google-mail-security.example");
    const logger = await run(BASE_EMX, seal);
    expect(arcLogs(logger)).toEqual([{ method: "track", message: expect.any(String), context: expect.objectContaining({ code: "emx.inbound.arc_seal.mismatch", mailServer: { kind: "platform", value: "gmail" }, ...fullContext(BASE_EMX, seal, "google.com") }) }]);
  });

  it.each([
    { label: "sealed by google.com but not verified", seal: sealBy("google.com", "fail") },
    { label: "sealed by another domain and not verified", seal: sealBy("google-mail-security.example", "fail") },
    { label: "not sealed at all", seal: { result: "none" as const } },
  ])("a Gmail email $label did not arrive sealed: an unsealed TRACK with the full context", async ({ seal }) => {
    const logger = await run(BASE_EMX, seal);
    expect(arcLogs(logger)).toEqual([{ method: "track", message: expect.any(String), context: expect.objectContaining({ code: "emx.inbound.arc_seal.unsealed", mailServer: { kind: "platform", value: "gmail" }, ...fullContext(BASE_EMX, seal, "google.com") }) }]);
  });

  it("an IMAP server not in the list is an [ACTION REQUIRED] TRACK with the full context", async () => {
    const seal = sealBy("fastmail.example");
    const logger = await run(IMAP_EMX, seal);
    expect(arcLogs(logger)).toEqual([{ method: "track", message: expect.stringMatching(/^\[ACTION REQUIRED\] /), context: expect.objectContaining({ code: "emx.inbound.arc_seal.unmapped_mail_server", mailServer: { kind: "host", value: "imap.fastmail.example" }, ...fullContext(IMAP_EMX, seal, null) }) }]);
  });

  it("a JMAP server is identified by the host of its session URL", async () => {
    const jmapEmx: ExternalMailExchange = {
      ...BASE_EMX, platform: "jmap", emailAddress: "user@fastmail.example",
      jmapConfig: { sessionUrl: "https://api.fastmail.example/jmap/session", username: "user", encryptedPassword: "x", apiUrl: "", downloadUrl: "", jmapAccountId: "", inboxId: "" },
    };
    const logger = await run(jmapEmx, { result: "none" });
    expect(arcLogs(logger)[0]?.context).toMatchObject({ code: "emx.inbound.arc_seal.unmapped_mail_server", mailServer: { kind: "host", value: "api.fastmail.example" } });
  });
});

describe("expectedArcSealDomain — which mail server a mailbox receives through, and its listed sealing domain", () => {
  const LIST = {
    byMailboxDomain: { "acme-workspace.example": "acme-workspace.example" },
    byPlatform: { gmail: "google.com", outlook: "microsoft.com" },
    byHost: { "imap.fastmail.example": "messagingengine.com" },
  };

  it("an entry for the mailbox address's domain takes precedence over the platform's", () => {
    expect(expectedArcSealDomain({ ...BASE_EMX, emailAddress: "user@ACME-Workspace.example" }, LIST)).toEqual({ mailServer: { kind: "mailbox_domain", value: "acme-workspace.example" }, expectedSealDomain: "acme-workspace.example" });
  });

  it("a Gmail mailbox without its own entry uses the platform's", () => {
    expect(expectedArcSealDomain({ ...BASE_EMX, emailAddress: "user@other-workspace.example" }, LIST)).toEqual({ mailServer: { kind: "platform", value: "gmail" }, expectedSealDomain: "google.com" });
  });

  it("an IMAP mailbox uses its configured host", () => {
    expect(expectedArcSealDomain(IMAP_EMX, LIST)).toEqual({ mailServer: { kind: "host", value: "imap.fastmail.example" }, expectedSealDomain: "messagingengine.com" });
  });

  it("a mail server with no entry has no expected sealing domain", () => {
    expect(expectedArcSealDomain({ ...IMAP_EMX, imapConfig: { ...IMAP_EMX.imapConfig!, host: "mail.unknown.example" } }, LIST)).toEqual({ mailServer: { kind: "host", value: "mail.unknown.example" }, expectedSealDomain: null });
  });
});

describe("EmxInboundWorker — the exact ARC seal log messages", () => {
  beforeEach(() => {
    verifyNewestArcSeal.mockReset();
  });

  const messageOf = async (emx: ExternalMailExchange, seal: NewestArcSeal) => arcLogs(await run(emx, seal))[0]?.message;
  const ARC_PURPOSE = (platform: string) => `the email reached us through ${platform}, not SES, so the mail server's ARC seal is the only record of the SPF, DKIM and DMARC checks it made on arrival.`;
  const GRAY_OUTCOME = "the email's verdicts are DKIM GRAY, DMARC GRAY. It is processed, but its sender is never trusted for auto-unsubscribe.";

  it("matched", async () => {
    expect(await messageOf(BASE_EMX, sealBy("google.com"))).toBe("EMX exchange email sealed and verified by google.com, as listed for gmail.");
  });

  it("mismatch: sealed and verified by another domain", async () => {
    expect(await messageOf(BASE_EMX, sealBy("google-mail-security.example"))).toBe(
      "EMX gmail email (mail server gmail, mailbox domain gmail.com) was sealed and verified by google-mail-security.example, not by its pinned ARC sealing domain google.com; sealed results: spf=pass."
      + ` Why reported: ${ARC_PURPOSE("gmail")} A verified seal proves only that whoever controls the sealing domain's DNS signed it, and anyone can seal with a domain they own, which is why a seal is trusted only from the domain pinned for that mail server. This seal was ignored, so ${GRAY_OUTCOME}`
      + " Research: whether google-mail-security.example is the sealing domain of gmail (the provider's documentation, who owns the domain, and whether other emails from gmail carry the same seal) or belongs to a relay or forwarder in between."
      + " Action: if it is, change the ARC_SEAL_DOMAINS entry for gmail to google-mail-security.example and cite that evidence in the entry; the research is done when the entry cites it, and this TRACK stops once that is deployed. If it is not, change nothing."
      + " Assumptions: each mail server seals with one stable domain, and the newest seal on the email is the one the mail server added."
      + " Why this TRACK exists: to notice a mail server changing its sealing domain, which would otherwise silently turn every email from it GRAY.",
    );
  });

  it.each([
    { label: "not sealed", seal: { result: "none" as const }, newest: "no seal", results: "none" },
    { label: "sealed by the pinned domain but not verified", seal: sealBy("google.com", "fail"), newest: "fail by google.com", results: "spf=pass" },
  ])("unsealed: $label", async ({ seal, newest, results }) => {
    expect(await messageOf(BASE_EMX, seal)).toBe(
      `EMX gmail email (mail server gmail, mailbox domain gmail.com) arrived without a verified ARC seal from its pinned sealing domain google.com; newest seal: ${newest}; sealed results: ${results}.`
      + ` Why reported: ${ARC_PURPOSE("gmail")} Without it, ${GRAY_OUTCOME}`
      + " Research: whether gmail still seals the email it receives with google.com, and whether this email reached the mailbox without passing through the receiving server of gmail (imported, moved in from another mailbox, or sent from the mailbox itself) or was altered after it was sealed."
      + " Action: none if the email never passed through the receiving server of gmail; if gmail no longer seals with google.com, change or remove its ARC_SEAL_DOMAINS entry and cite the evidence in the entry."
      + " Assumptions: every email gmail receives carries its seal by google.com, and the raw MIME we fetch is the same bytes it sealed."
      + " Why this TRACK exists: to notice a pinned mail server stop sealing, which would otherwise silently turn every email from it GRAY.",
    );
  });

  it.each([
    { label: "sealed", seal: sealBy("fastmail.example"), newest: "pass by fastmail.example", results: "spf=pass" },
    { label: "not sealed", seal: { result: "none" as const }, newest: "no seal", results: "none" },
  ])("unmapped mail server, $label", async ({ seal, newest, results }) => {
    expect(await messageOf(IMAP_EMX, seal)).toBe(
      `[ACTION REQUIRED] EMX imap email (mail server host imap.fastmail.example, mailbox domain fastmail.example) has no pinned ARC sealing domain; newest seal: ${newest}; sealed results: ${results}.`
      + ` Why reported: ${ARC_PURPOSE("imap")} A seal is trusted only from the domain pinned for that mail server, so with none pinned this seal was ignored, and ${GRAY_OUTCOME} The same is true of every email from this mail server until it is pinned.`
      + " Research: the domain this mail server seals with, from the provider's documentation or the newest seal on several emails from it, and that the domain belongs to the provider."
      + " Action: add it to ARC_SEAL_DOMAINS (byHost for an IMAP or JMAP host, byMailboxDomain for a hosted tenant) and cite that evidence in the entry; the research is done when the entry cites it, and this TRACK stops once that is deployed."
      + " Assumptions: the mail server ARC-seals the email it receives with a domain it controls, and nothing publishes which domain that is."
      + " Why this TRACK exists: pinning is added by hand, and this TRACK is how we learn which mail servers still need an entry.",
    );
  });
});
