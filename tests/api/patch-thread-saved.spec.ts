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
  };
  const threadSavedState = { apply: vi.fn().mockResolvedValue(ok(undefined)) };
  const signalQueue = { send: vi.fn().mockResolvedValue(ok(undefined)), sendBatch: vi.fn(), sendToLongPoller: vi.fn() };
  const auth: AuthService = { verify: vi.fn().mockResolvedValue(ok({ userId: "user-001" })) };
  const app = createApp(makeAppDeps({
    threadDb: threadDb as unknown as ThreadDatabase,
    threadSavedState: threadSavedState as never,
    auth,
    logger: createMockLogger(),
    signalQueue: signalQueue as never,
  }));
  const patch = (body: unknown) => app.fetch(new Request(`http://localhost${PATH}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: "Bearer valid-token" },
    body: JSON.stringify(body),
  }));
  return { threadDb, threadSavedState, signalQueue, patch };
}

describe("PATCH /accounts/:accountId/threads/:threadId — saved (inline)", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(); });

  it.each([true, false])("saved: %s runs the cascade inline against the loaded thread, with no queue involved", async (saved) => {
    const thread = makeThread({ ...(saved ? {} : { saved: true }) });
    ctx.threadDb.getThread.mockResolvedValueOnce(ok(thread));

    const res = await ctx.patch({ saved });

    expect(res.status).toBe(200);
    expect(ctx.threadSavedState.apply).toHaveBeenCalledWith(thread, saved);
    expect(ctx.signalQueue.send).not.toHaveBeenCalled();
  });

  it("writes every other field first, then applies the saved state", async () => {
    const order: string[] = [];
    ctx.threadDb.updateThread.mockImplementation(async (_a, _t, status) => { order.push("updateThread"); return ok(makeThread({ status })); });
    ctx.threadSavedState.apply.mockImplementation(async () => { order.push("apply"); return ok(undefined); });

    await ctx.patch({ saved: true, labels: ["billing"] });

    expect(order).toEqual(["updateThread", "apply"]);
    expect(ctx.threadDb.updateThread).toHaveBeenCalledWith(ACCOUNT_ID, THREAD_ID, "active", expect.any(String), { labels: ["billing"] });
  });

  it("responds with the real final state, re-read after the cascade", async () => {
    ctx.threadDb.getThread
      .mockResolvedValueOnce(ok(makeThread()))
      .mockResolvedValueOnce(ok(makeThread({ saved: true, retentionDuration: "P1Y" })));

    const body = (await (await ctx.patch({ saved: true })).json()) as Record<string, unknown>;

    expect(body["saved"]).toBe(true);
    // A saved thread carries no retention for clients.
    expect(body).not.toHaveProperty("retentionDuration");
  });

  it("after an unsave the response carries the restored retention", async () => {
    ctx.threadDb.getThread
      .mockResolvedValueOnce(ok(makeThread({ saved: true })))
      .mockResolvedValueOnce(ok(makeThread({ retentionDuration: "P27M" })));

    const body = (await (await ctx.patch({ saved: false })).json()) as Record<string, unknown>;

    expect(body["saved"]).toBe(false);
    expect(body["retentionDuration"]).toBe("P27M");
  });

  it("applies the saved state even when the thread already looks to be in it, leaving the idempotence to the service", async () => {
    ctx.threadDb.getThread.mockResolvedValue(ok(makeThread({ saved: true })));

    await ctx.patch({ saved: true });

    expect(ctx.threadSavedState.apply).toHaveBeenCalledOnce();
  });

  it("does not touch saved state when the request omits it", async () => {
    const res = await ctx.patch({ labels: ["billing"] });

    expect(res.status).toBe(200);
    expect(ctx.threadSavedState.apply).not.toHaveBeenCalled();
  });

  it("reports an unsaved thread as saved: false and keeps its retentionDuration", async () => {
    const body = (await (await ctx.patch({ labels: [] })).json()) as Record<string, unknown>;

    expect(body["saved"]).toBe(false);
    expect(body["retentionDuration"]).toBe("P1Y");
  });

  it("returns 500 when the cascade fails, so the client can roll back and retry", async () => {
    ctx.threadSavedState.apply.mockResolvedValue(err(dbError(new Error("s3 throttled"))));

    const res = await ctx.patch({ saved: true });

    expect(res.status).toBe(500);
  });
});
