import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import { ThreadSavedStateWorker } from "../../src/processor/thread-saved-state-worker.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { AnySignal, Thread } from "../../src/types/index.js";

const ACCOUNT_ID = "acct-1";
const THREAD_ID = "thr-1";
const NOW = new Date("2026-06-01T00:00:00Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const THIRTY_DAYS = 30 * 24 * 60 * 60;

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: THREAD_ID,
    accountId: ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "s",
    lastSignalAt: "2026-05-01T00:00:00Z",
    createdAt: "2026-05-01T00:00:00Z",
    updatedAt: "2026-05-01T00:00:00Z",
    retentionDuration: "P1Y",
    saved: true,
    sender: { address: "a@example.com" },
    recipientAddress: "me@example.com",
    subject: "hi",
    ...overrides,
  };
}

function inboundSignal(overrides: Record<string, unknown> = {}): AnySignal {
  return {
    id: "sgn-1",
    signalLookupId: "ses-1",
    threadId: THREAD_ID,
    accountId: ACCOUNT_ID,
    source: "email",
    type: "email",
    status: "active",
    labels: [],
    createdAt: "2026-05-01T00:00:00Z",
    retentionDuration: "P3M",
    data: {
      attachments: [{ filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 1, s3Key: "content/att-1" }],
      inlineImages: [{ contentId: "c1", mimeType: "image/png", sizeBytes: 1, s3Key: "content/inline-1" }],
      s3Key: "emails/ses-1",
    },
    ...overrides,
  } as unknown as AnySignal;
}

function draftSignal(): AnySignal {
  return {
    id: "sgn-draft",
    signalLookupId: "sgn-draft",
    threadId: THREAD_ID,
    accountId: ACCOUNT_ID,
    source: "user",
    type: "email",
    status: "draft",
    labels: [],
    createdAt: "2026-05-02T00:00:00Z",
    data: { attachments: [] },
  } as unknown as AnySignal;
}

function setup(opts: { thread?: Thread | null; signals?: AnySignal[]; accountRetention?: string } = {}) {
  const threadDb = {
    getThread: vi.fn().mockResolvedValue(ok(opts.thread === undefined ? makeThread() : opts.thread)),
    listAllThreadSignals: vi.fn().mockResolvedValue(ok(opts.signals ?? [inboundSignal(), draftSignal()])),
    setThreadSavedState: vi.fn().mockResolvedValue(ok(undefined)),
    setSignalSavedState: vi.fn().mockResolvedValue(ok(undefined)),
  };
  const accountDb = { getAccount: vi.fn().mockResolvedValue(ok({ retentionDuration: opts.accountRetention ?? "P1Y" })) };
  const contentStore = { setRetentionTag: vi.fn().mockResolvedValue(undefined) };
  const worker = new ThreadSavedStateWorker({ threadDb, accountDb: accountDb as never, contentStore, logger: createMockLogger() });
  return { worker, threadDb, accountDb, contentStore };
}

describe("ThreadSavedStateWorker", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  describe("save", () => {
    it("pins the thread and every signal without consulting the account", async () => {
      const { worker, threadDb, accountDb } = setup();

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(result.isOk()).toBe(true);
      expect(accountDb.getAccount).not.toHaveBeenCalled();
      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, { saved: true });
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "ses-1", { saved: true });
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "sgn-draft", { saved: true });
    });

    it("strips the retention tag from attachments, inline images and the sanitized display copy", async () => {
      const { worker, contentStore } = setup();

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/att-1", null);
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/inline-1", null);
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith(`content/accounts/${ACCOUNT_ID}/extracted/ses-1/raw-display.eml`, null);
      // The user's own draft never went through the sanitizer, so it has no display copy.
      expect(contentStore.setRetentionTag).toHaveBeenCalledTimes(3);
    });
  });

  describe("unsave", () => {
    const unsaved = () => makeThread({ saved: false });

    it("restores the account's CURRENT retention on the thread and every retention-governed signal", async () => {
      const { worker, threadDb, accountDb } = setup({ thread: unsaved(), accountRetention: "P2Y" });

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      expect(result.isOk()).toBe(true);
      expect(accountDb.getAccount).toHaveBeenCalledWith(ACCOUNT_ID);
      const twoYears = 2 * 365 * 24 * 60 * 60;
      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, {
        saved: false,
        retention: { retentionDuration: "P2Y", ttl: Math.floor(Date.parse("2026-05-01T00:00:00Z") / 1000) + twoYears },
      });
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "ses-1", expect.objectContaining({ saved: false, retention: expect.objectContaining({ retentionDuration: "P2Y" }) }));
    });

    it("anchors each signal's ttl to its own createdAt", async () => {
      const early = inboundSignal({ signalLookupId: "early", createdAt: "2026-04-01T00:00:00Z" });
      const late = inboundSignal({ signalLookupId: "late", createdAt: "2026-05-20T00:00:00Z" });
      const { worker, threadDb } = setup({ thread: unsaved(), signals: [early, late], accountRetention: "P1Y" });

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      const ttlFor = (lookupId: string) => (threadDb.setSignalSavedState.mock.calls.find(c => c[1] === lookupId)![2] as { retention: { ttl: number } }).retention.ttl;
      const year = 365 * 24 * 60 * 60;
      expect(ttlFor("early")).toBe(Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000) + year);
      expect(ttlFor("late")).toBe(Math.floor(Date.parse("2026-05-20T00:00:00Z") / 1000) + year);
    });

    it("lengthens the retention to whole months when the restored window already lapsed, so at least a month remains", async () => {
      const created = "2020-01-01T00:00:00Z";
      const ancient = inboundSignal({ createdAt: created });
      const { worker, threadDb } = setup({ thread: makeThread({ saved: false, createdAt: created }), signals: [ancient], accountRetention: "P1Y" });

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      const monthSeconds = 30 * 24 * 60 * 60;
      const createdSeconds = Math.floor(Date.parse(created) / 1000);
      const months = Math.ceil((NOW_SECONDS + THIRTY_DAYS - createdSeconds) / monthSeconds);
      const expected = { saved: false, retention: { retentionDuration: `P${months}M`, ttl: createdSeconds + months * monthSeconds } };
      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, expected);
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "ses-1", expected);
      // The invariant the UI and Aurora rely on: the expiry is the created time plus the stored duration.
      expect(expected.retention.ttl).toBeGreaterThanOrEqual(NOW_SECONDS + THIRTY_DAYS);
      expect(expected.retention.ttl).toBeLessThan(NOW_SECONDS + 2 * THIRTY_DAYS);
    });

    it("restores an infinite account retention as no ttl at all", async () => {
      const { worker, threadDb } = setup({ thread: unsaved(), accountRetention: "Infinity" });

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, { saved: false, retention: { retentionDuration: "Infinity", ttl: undefined } });
    });

    it("only clears the flag on signals that carry no retention (drafts never had a ttl)", async () => {
      const { worker, threadDb } = setup({ thread: unsaved() });

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "sgn-draft", { saved: false });
    });

    it("re-tags extracted content with the same system-default tier the processor uploads it with", async () => {
      // Extracted content is tagged at upload from resolveRetention({}) (P3M → "365"), independent of account config.
      const { worker, contentStore } = setup({ thread: unsaved(), accountRetention: "P5Y" });

      await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/att-1", "365");
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/inline-1", "365");
    });
  });

  describe("guards and failures", () => {
    it("discards the message when the thread is gone", async () => {
      const { worker, threadDb } = setup({ thread: null });

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(result.isOk()).toBe(true);
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
    });

    it("discards a stale message that a later toggle has already superseded", async () => {
      const { worker, threadDb } = setup({ thread: makeThread({ saved: false }) });

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(result.isOk()).toBe(true);
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
      expect(threadDb.setSignalSavedState).not.toHaveBeenCalled();
    });

    it("returns the error (so SQS retries) when a signal write fails", async () => {
      const { worker, threadDb } = setup();
      threadDb.setSignalSavedState.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(result.isErr()).toBe(true);
    });

    it("returns the error when the signals cannot be listed", async () => {
      const { worker, threadDb } = setup();
      threadDb.listAllThreadSignals.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });

      expect(result.isErr()).toBe(true);
    });

    it("returns the error when the account cannot be loaded for an unsave", async () => {
      const { worker, accountDb } = setup({ thread: makeThread({ saved: false }) });
      accountDb.getAccount.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await worker.process({ accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });

      expect(result.isErr()).toBe(true);
    });
  });
});
