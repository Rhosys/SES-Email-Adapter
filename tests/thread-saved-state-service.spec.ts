import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ok, err, dbError } from "../src/errors.js";
import { ThreadSavedStateService } from "../src/thread-saved-state-service.js";
import { createMockLogger } from "./helpers/mock-logger.js";
import type { AnySignal, Thread } from "../src/types/index.js";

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

function setup(opts: { signals?: AnySignal[]; accountRetention?: string } = {}) {
  const threadDb = {
    listAllThreadSignals: vi.fn().mockResolvedValue(ok(opts.signals ?? [inboundSignal(), draftSignal()])),
    setThreadSavedState: vi.fn().mockResolvedValue(ok(undefined)),
    setSignalSavedState: vi.fn().mockResolvedValue(ok(undefined)),
  };
  const accountDb = { getAccount: vi.fn().mockResolvedValue(ok({ retentionDuration: opts.accountRetention ?? "P1Y" })) };
  const contentStore = { setRetentionTag: vi.fn().mockResolvedValue(undefined) };
  const logger = createMockLogger();
  const service = new ThreadSavedStateService({ threadDb, accountDb: accountDb as never, contentStore, logger });
  return { service, threadDb, accountDb, contentStore, logger };
}

const trackCodes = (logger: ReturnType<typeof createMockLogger>) =>
  logger.calls.filter(c => c.method === "track").map(c => c.context?.code);

describe("ThreadSavedStateService", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  describe("save", () => {
    const unsaved = () => makeThread();

    it("pins every signal and then the thread, without consulting the account", async () => {
      const { service, threadDb, accountDb } = setup();

      const result = await service.apply(unsaved(), true);

      expect(result.isOk()).toBe(true);
      expect(accountDb.getAccount).not.toHaveBeenCalled();
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "ses-1", { saved: true });
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "sgn-draft", { saved: true });
      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, { saved: true });
    });

    it("does attachments first, then signals, and writes the thread LAST", async () => {
      const { service, threadDb, contentStore } = setup();
      const order: string[] = [];
      contentStore.setRetentionTag.mockImplementation(async () => { order.push("attachment"); });
      threadDb.setSignalSavedState.mockImplementation(async () => { order.push("signal"); return ok(undefined); });
      threadDb.setThreadSavedState.mockImplementation(async () => { order.push("thread"); return ok(undefined); });

      await service.apply(unsaved(), true);

      expect(order).toEqual(["attachment", "attachment", "attachment", "signal", "signal", "thread"]);
    });

    it("strips the retention tag from attachments, inline images and the sanitized display copy", async () => {
      const { service, contentStore } = setup();

      await service.apply(unsaved(), true);

      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/att-1", null);
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/inline-1", null);
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith(`content/accounts/${ACCOUNT_ID}/extracted/ses-1/raw-display.eml`, null);
      // The user's own draft never went through the sanitizer, so it has no display copy.
      expect(contentStore.setRetentionTag).toHaveBeenCalledTimes(3);
    });
  });

  describe("unsave", () => {
    const saved = (overrides: Partial<Thread> = {}) => makeThread({ saved: true, ...overrides });

    it("restores the account's CURRENT retention on the thread and every retention-governed signal", async () => {
      const { service, threadDb, accountDb } = setup({ accountRetention: "P2Y" });

      const result = await service.apply(saved(), false);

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
      const { service, threadDb } = setup({ signals: [early, late], accountRetention: "P1Y" });

      await service.apply(saved(), false);

      const ttlFor = (lookupId: string) => (threadDb.setSignalSavedState.mock.calls.find(c => c[1] === lookupId)![2] as { retention: { ttl: number } }).retention.ttl;
      const year = 365 * 24 * 60 * 60;
      expect(ttlFor("early")).toBe(Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000) + year);
      expect(ttlFor("late")).toBe(Math.floor(Date.parse("2026-05-20T00:00:00Z") / 1000) + year);
    });

    it("lengthens the retention to whole months when the restored window already lapsed, so at least a month remains", async () => {
      const created = "2020-01-01T00:00:00Z";
      const { service, threadDb } = setup({ signals: [inboundSignal({ createdAt: created })], accountRetention: "P1Y" });

      await service.apply(saved({ createdAt: created }), false);

      const monthSeconds = 30 * 24 * 60 * 60;
      const createdSeconds = Math.floor(Date.parse(created) / 1000);
      const months = Math.ceil((NOW_SECONDS + THIRTY_DAYS - createdSeconds) / monthSeconds);
      const expected = { saved: false, retention: { retentionDuration: `P${months}M`, ttl: createdSeconds + months * monthSeconds } };
      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, expected);
      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "ses-1", expected);
    });

    it("restores an infinite account retention as no ttl at all", async () => {
      const { service, threadDb } = setup({ accountRetention: "Infinity" });

      await service.apply(saved(), false);

      expect(threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, { saved: false, retention: { retentionDuration: "Infinity", ttl: undefined } });
    });

    it("only clears the flag on signals that carry no retention (drafts never had a ttl)", async () => {
      const { service, threadDb } = setup();

      await service.apply(saved(), false);

      expect(threadDb.setSignalSavedState).toHaveBeenCalledWith(ACCOUNT_ID, "sgn-draft", { saved: false });
    });

    it("re-tags extracted content with the same system-default tier the processor uploads it with", async () => {
      // Extracted content is tagged at upload from resolveRetention({}) (P3M → "365"), independent of account config.
      const { service, contentStore } = setup({ accountRetention: "P5Y" });

      await service.apply(saved(), false);

      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/att-1", "365");
      expect(contentStore.setRetentionTag).toHaveBeenCalledWith("content/inline-1", "365");
    });
  });

  describe("when the thread is already in the requested state", () => {
    it.each([
      ["saved", makeThread({ saved: true }), true],
      ["unsaved", makeThread(), false],
    ])("does nothing for an already-%s thread", async (_label, thread, target) => {
      const { service, threadDb, contentStore, accountDb } = setup();

      const result = await service.apply(thread, target);

      expect(result.isOk()).toBe(true);
      expect(threadDb.listAllThreadSignals).not.toHaveBeenCalled();
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
      expect(threadDb.setSignalSavedState).not.toHaveBeenCalled();
      expect(contentStore.setRetentionTag).not.toHaveBeenCalled();
      expect(accountDb.getAccount).not.toHaveBeenCalled();
    });
  });

  describe("large threads", () => {
    const manySignals = (n: number) => Array.from({ length: n }, (_, i) => inboundSignal({ signalLookupId: `ses-${i}`, id: `sgn-${i}` }));

    it("logs a TRACK once when a thread has more than 3 signals, saying the cascade must move to async", async () => {
      const { service, logger } = setup({ signals: manySignals(4) });

      await service.apply(makeThread(), true);

      expect(trackCodes(logger)).toEqual(["thread_saved_state.inline_cascade_large"]);
      const call = logger.calls.find(c => c.method === "track")!;
      expect(call.message).toContain("async");
      expect(call.context).toMatchObject({ accountId: ACCOUNT_ID, threadId: THREAD_ID, signalCount: 4 });
    });

    it("also warns on an unsave of a large thread", async () => {
      const { service, logger } = setup({ signals: manySignals(10) });

      await service.apply(makeThread({ saved: true }), false);

      expect(trackCodes(logger)).toEqual(["thread_saved_state.inline_cascade_large"]);
    });

    it.each([1, 3])("does not log for a thread with %i signals", async (n) => {
      const { service, logger } = setup({ signals: manySignals(n) });

      await service.apply(makeThread(), true);

      expect(trackCodes(logger)).toEqual([]);
    });
  });

  describe("failures leave the thread untouched, so a retry redoes the job", () => {
    it("when the signals cannot be listed", async () => {
      const { service, threadDb } = setup();
      threadDb.listAllThreadSignals.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await service.apply(makeThread(), true);

      expect(result.isErr()).toBe(true);
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
    });

    it("when re-tagging an S3 object fails", async () => {
      const { service, threadDb, contentStore } = setup();
      contentStore.setRetentionTag.mockRejectedValue(new Error("s3 throttled"));

      const result = await service.apply(makeThread(), true);

      expect(result.isErr()).toBe(true);
      expect(threadDb.setSignalSavedState).not.toHaveBeenCalled();
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
    });

    it("when a signal write fails", async () => {
      const { service, threadDb } = setup();
      threadDb.setSignalSavedState.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await service.apply(makeThread(), true);

      expect(result.isErr()).toBe(true);
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
    });

    it("when the account cannot be loaded for an unsave", async () => {
      const { service, accountDb, threadDb } = setup();
      accountDb.getAccount.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await service.apply(makeThread({ saved: true }), false);

      expect(result.isErr()).toBe(true);
      expect(threadDb.setThreadSavedState).not.toHaveBeenCalled();
    });

    it("surfaces a failure of the final thread write", async () => {
      const { service, threadDb } = setup();
      threadDb.setThreadSavedState.mockResolvedValue(err(dbError(new Error("ddb down"))));

      const result = await service.apply(makeThread(), true);

      expect(result.isErr()).toBe(true);
    });
  });
});
