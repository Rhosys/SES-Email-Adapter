import { describe, it, expect } from "vitest";
import { mapThreadToCard } from "../../src/digest/digest-data-mapper.js";
import { getEmailTheme } from "../../src/email/email-theme.js";
import type { Thread } from "../../src/types/index.js";

const thread = {
  id: "thr-1", accountId: "acct-1", workflow: "conversation", labels: [], status: "active", summary: "Hello",
  lastSignalAt: "2026-12-01T00:00:00Z", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  sender: { address: "a@example.com" }, recipientAddress: "me@example.com", subject: "Hello",
} as Thread;

describe("mapThreadToCard — the digest's link to a thread", () => {
  it("links the site's thread route, /a/threads/{id}", () => {
    expect(mapThreadToCard({ thread, latestSignal: null, appBaseUrl: "https://email.rhosys.cloud", theme: getEmailTheme() }).threadUrl).toBe("https://email.rhosys.cloud/a/threads/thr-1");
  });
});
