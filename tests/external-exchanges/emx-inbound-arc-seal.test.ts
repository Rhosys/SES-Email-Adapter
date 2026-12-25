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

  it.each([
    { label: "sealed by another domain", seal: sealBy("google-mail-security.example") },
    { label: "sealed by google.com but not verified", seal: sealBy("google.com", "fail") },
    { label: "not sealed at all", seal: { result: "none" as const } },
  ])("a Gmail email $label is a mismatch TRACK", async ({ seal }) => {
    const logger = await run(BASE_EMX, seal);
    expect(arcLogs(logger)).toEqual([{ method: "track", message: expect.any(String), context: expect.objectContaining({ code: "emx.inbound.arc_seal.mismatch", mailServer: { kind: "platform", value: "gmail" }, expectedSealDomain: "google.com", newestArcSeal: seal, emx: BASE_EMX }) }]);
  });

  it("an IMAP server not in the list is a TRACK asking for it to be added, naming the server and what sealed the email", async () => {
    const logger = await run(IMAP_EMX, sealBy("fastmail.example"));
    expect(arcLogs(logger)).toEqual([{ method: "track", message: expect.stringContaining("[Action Required]"), context: expect.objectContaining({ code: "emx.inbound.arc_seal.unmapped_mail_server", mailServer: { kind: "host", value: "imap.fastmail.example" }, newestArcSeal: sealBy("fastmail.example"), emx: IMAP_EMX }) }]);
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

  it("matched", async () => {
    expect(await messageOf(BASE_EMX, sealBy("google.com"))).toBe("EMX exchange email sealed and verified by google.com, as listed for gmail.");
  });

  it("mismatch: sealed by another domain", async () => {
    expect(await messageOf(BASE_EMX, sealBy("google-mail-security.example"))).toBe("EMX exchange email's newest ARC seal does not match google.com, listed for gmail: pass by google-mail-security.example. Either the email did not come through that mail server as sealed, or the mail server changed its sealing domain and ARC_SEAL_DOMAINS needs updating.");
  });

  it("mismatch: sealed by the listed domain but not verified", async () => {
    expect(await messageOf(BASE_EMX, sealBy("google.com", "fail"))).toBe("EMX exchange email's newest ARC seal does not match google.com, listed for gmail: fail by google.com. Either the email did not come through that mail server as sealed, or the mail server changed its sealing domain and ARC_SEAL_DOMAINS needs updating.");
  });

  it("mismatch: not sealed", async () => {
    expect(await messageOf(BASE_EMX, { result: "none" })).toBe("EMX exchange email's newest ARC seal does not match google.com, listed for gmail: it has no seal. Either the email did not come through that mail server as sealed, or the mail server changed its sealing domain and ARC_SEAL_DOMAINS needs updating.");
  });

  it("unmapped mail server, sealed", async () => {
    expect(await messageOf(IMAP_EMX, sealBy("fastmail.example"))).toBe("EMX exchange mail server imap.fastmail.example (host) has no listed ARC sealing domain; this email's newest seal is pass by fastmail.example. [Action Required] Add the mail server's sealing domain to ARC_SEAL_DOMAINS once the seals it sends confirm it.");
  });

  it("unmapped mail server, not sealed", async () => {
    expect(await messageOf(IMAP_EMX, { result: "none" })).toBe("EMX exchange mail server imap.fastmail.example (host) has no listed ARC sealing domain; this email's newest seal is absent. [Action Required] Add the mail server's sealing domain to ARC_SEAL_DOMAINS once the seals it sends confirm it.");
  });
});
