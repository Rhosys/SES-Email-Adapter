import { describe, it, expect, vi } from "vitest";
import { ok } from "../../src/errors.js";
import { EmxInboundWorker } from "../../src/external-exchanges/emx-inbound-worker.js";
import type { EmailContentStore } from "../../src/content-store.js";
import type { AccountDatabase } from "../../src/database/account-database.js";
import type { ExchangesDatabase } from "../../src/database/exchanges-database.js";
import type { ExternalMailExchange } from "../../src/types/index.js";
import { makeMockAdapter, makeMockAdapters } from "../helpers/provider-adapters.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const EMX: ExternalMailExchange = {
  id: "emx-1", accountId: "acct-1", platform: "gmail", emailAddress: "user@example.com", status: "active",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

describe("EmxInboundWorker — inbound message", () => {
  // A connected mailbox gives us no SMTP envelope, so the envelope sender is the topmost
  // Return-Path the delivering provider prepended to the raw message.
  it("sets providerMessageId from the payload and envelopeSender from the topmost Return-Path of the fetched message", async () => {
    const rawMime = new TextEncoder().encode("Return-Path: <bounces@em.sender.org>\r\nFrom: a@sender.org\r\n\r\nBody");
    const processInbound = vi.fn().mockResolvedValue(ok(undefined));
    const worker = new EmxInboundWorker({
      logger: createMockLogger(),
      emailContentStore: { saveRawEmail: vi.fn().mockResolvedValue(undefined) } as unknown as EmailContentStore,
      adapters: makeMockAdapters({ gmail: makeMockAdapter({ fetchMessage: vi.fn().mockResolvedValue(ok({ rawMime, receivedAt: "2026-01-02T00:00:00Z" })) }) }),
      accountDb: {} as AccountDatabase,
      exchangesDb: { getExternalExchange: vi.fn().mockResolvedValue(ok(EMX)) } as unknown as ExchangesDatabase,
      processor: { processInbound },
    });

    await worker.process({ source: "gmail", providerMessageId: "gm-123", emxId: "emx-1", accountId: "acct-1" }, "sqs-1", 1);

    expect(processInbound.mock.calls[0]![0]).toMatchObject({ providerMessageId: "gm-123", envelopeSender: "bounces@em.sender.org" });
  });

  it("names the connected-mailbox platform the message was fetched from", async () => {
    const rawMime = new TextEncoder().encode("From: a@sender.org\r\n\r\nBody");
    const processInbound = vi.fn().mockResolvedValue(ok(undefined));
    const worker = new EmxInboundWorker({
      logger: createMockLogger(),
      emailContentStore: { saveRawEmail: vi.fn().mockResolvedValue(undefined) } as unknown as EmailContentStore,
      adapters: makeMockAdapters({ gmail: makeMockAdapter({ fetchMessage: vi.fn().mockResolvedValue(ok({ rawMime, receivedAt: "2026-01-02T00:00:00Z" })) }) }),
      accountDb: {} as AccountDatabase,
      exchangesDb: { getExternalExchange: vi.fn().mockResolvedValue(ok(EMX)) } as unknown as ExchangesDatabase,
      processor: { processInbound },
    });

    await worker.process({ source: "gmail", providerMessageId: "gm-123", emxId: "emx-1", accountId: "acct-1" }, "sqs-1", 1);

    expect(processInbound.mock.calls[0]![0]).toMatchObject({ connectedMailboxPlatform: "gmail" });
  });
});
