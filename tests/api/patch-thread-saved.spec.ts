import { describe, it, expect, vi, beforeEach } from "vitest";
import { ok, err } from "neverthrow";
import type { Thread } from "../../src/types/index.js";
import { createApp } from "../../src/api/app.js";
import { makeAppDeps } from "../helpers/app-deps.js";
import type { AuthService } from "../../src/api/app.js";
import type { ThreadDatabase } from "../../src/database/thread-database.js";
import { dbError } from "../../src/errors.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const ACCOUNT_ID = "acct-saved-001";
const THREAD_ID = "arc-saved-001";
const PATH = `/accounts/${ACCOUNT_ID}/threads/${THREAD_ID}`;

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: THREAD_ID,
    accountId: ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "Test thread",
    lastSignalAt: "2024-06-01T12:00:00Z",
    createdAt: "2024-06-01T12:00:00Z",
    updatedAt: "2024-06-01T12:00:00Z",
    retentionDuration: "P1Y",
    sender: { address: "sender@example.com" },
    recipientAddress: "user@example.com",
    subject: "Test email",
    ...overrides,
  };
}

function setup() {
  const threadDb = {
    getThread: vi.fn().mockResolvedValue(ok(makeThread())),
    updateThread: vi.fn().mockImplementation((_a, _t, status, _l, _f) => Promise.resolve(ok(makeThread({ status })))),
    setThreadSavedState: vi.fn().mockResolvedValue(ok(undefined)),
  };
  const accountDb = { getAccount: vi.fn().mockResolvedValue(ok({ retentionDuration: "P2Y" })) };
  const signalQueue = { send: vi.fn().mockResolvedValue(ok(undefined)), sendBatch: vi.fn(), sendToLongPoller: vi.fn() };
  const auth: AuthService = { verify: vi.fn().mockResolvedValue(ok({ userId: "user-001" })) };
  const app = createApp(makeAppDeps({
    threadDb: threadDb as unknown as ThreadDatabase,
    accountDb: accountDb as never,
    auth,
    logger: createMockLogger(),
    signalQueue: signalQueue as never,
  }));
  const patch = (body: unknown) => app.fetch(new Request(`http://localhost${PATH}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: "Bearer valid-token" },
    body: JSON.stringify(body),
  }));
  return { threadDb, accountDb, signalQueue, patch };
}

describe("PATCH /accounts/:accountId/threads/:threadId — saved", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(); });

  it("saved: true pins the thread now and enqueues the signal/attachment cascade", async () => {
    ctx.threadDb.updateThread.mockResolvedValue(ok(makeThread({ saved: true })));

    const res = await ctx.patch({ saved: true });

    expect(res.status).toBe(200);
    expect(ctx.threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, { saved: true });
    expect(ctx.signalQueue.send).toHaveBeenCalledWith("thread_saved_state", { accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: true });
    expect(((await res.json()) as { saved: boolean }).saved).toBe(true);
  });

  it("saved: false restores the thread's retention now (so the response is current) and enqueues the cascade", async () => {
    ctx.threadDb.getThread.mockResolvedValue(ok(makeThread({ saved: true, createdAt: new Date().toISOString() })));

    const res = await ctx.patch({ saved: false });

    expect(res.status).toBe(200);
    expect(ctx.accountDb.getAccount).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(ctx.threadDb.setThreadSavedState).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, {
      saved: false,
      retention: { retentionDuration: "P2Y", ttl: expect.any(Number) },
    });
    expect(ctx.signalQueue.send).toHaveBeenCalledWith("thread_saved_state", { accountId: ACCOUNT_ID, threadId: THREAD_ID, saved: false });
    expect(((await res.json()) as { saved: boolean }).saved).toBe(false);
  });

  it("a saved thread's response carries no retentionDuration", async () => {
    ctx.threadDb.updateThread.mockResolvedValue(ok(makeThread({ saved: true, retentionDuration: "P1Y" })));

    const body = (await (await ctx.patch({ saved: true })).json()) as Record<string, unknown>;

    expect(body["saved"]).toBe(true);
    expect(body).not.toHaveProperty("retentionDuration");
  });

  it("an unsaved thread's response keeps its retentionDuration", async () => {
    const body = (await (await ctx.patch({ labels: [] })).json()) as Record<string, unknown>;

    expect(body["retentionDuration"]).toBe("P1Y");
  });

  it("returns 500 and writes nothing when the account cannot be loaded for an unsave", async () => {
    ctx.accountDb.getAccount.mockResolvedValue(err(dbError(new Error("boom"))));

    const res = await ctx.patch({ saved: false });

    expect(res.status).toBe(500);
    expect(ctx.threadDb.setThreadSavedState).not.toHaveBeenCalled();
    expect(ctx.signalQueue.send).not.toHaveBeenCalled();
  });

  it("re-enqueues even when the thread is already in the requested state, so a failed enqueue can be retried", async () => {
    ctx.threadDb.getThread.mockResolvedValue(ok(makeThread({ saved: true })));

    const res = await ctx.patch({ saved: true });

    expect(res.status).toBe(200);
    expect(ctx.signalQueue.send).toHaveBeenCalledOnce();
  });

  it("does not touch saved state when the request omits it", async () => {
    const res = await ctx.patch({ labels: ["billing"] });

    expect(res.status).toBe(200);
    expect(ctx.threadDb.setThreadSavedState).not.toHaveBeenCalled();
    expect(ctx.signalQueue.send).not.toHaveBeenCalled();
  });

  it("reports an unsaved thread as saved: false", async () => {
    const res = await ctx.patch({ labels: [] });

    expect(((await res.json()) as { saved: boolean }).saved).toBe(false);
  });

  it("returns 500 and enqueues nothing when the thread write fails", async () => {
    ctx.threadDb.setThreadSavedState.mockResolvedValue(err(dbError(new Error("boom"))));

    const res = await ctx.patch({ saved: true });

    expect(res.status).toBe(500);
    expect(ctx.signalQueue.send).not.toHaveBeenCalled();
  });

  it("returns 500 when the cascade cannot be enqueued", async () => {
    ctx.signalQueue.send.mockResolvedValue(err(dbError(new Error("sqs down"))));

    const res = await ctx.patch({ saved: true });

    expect(res.status).toBe(500);
  });
});
