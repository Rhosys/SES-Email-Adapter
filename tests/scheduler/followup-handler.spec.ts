import { describe, it, expect, vi } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import { FollowupHandler } from "../../src/scheduler/followup-handler.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Thread, ThreadStatus } from "../../src/types/index.js";
import type { Notifier } from "../../src/notifier/types.js";
import type { FollowupMessage } from "../../src/scheduler/followup-handler.js";
import { mock } from "vitest-mock-extended";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ACCOUNT_ID = "acc-test-001";
const ARC_ID = "arc-test-001";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ARC_ID,
    accountId: ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "Test arc",
    lastSignalAt: "2024-06-01T12:00:00Z",
    createdAt: "2024-06-01T12:00:00Z",
    updatedAt: "2024-06-01T12:00:00Z",
    followupAt: "2024-06-02T09:00:00Z",
    sender: { address: "sender@example.com" },
    recipientAddress: "user@example.com",
    subject: "Test email",
    ...overrides,
  };
}

const MESSAGE: FollowupMessage = { sqsMessageAttributeMessageType: "signal_followup", accountId: ACCOUNT_ID, threadId: ARC_ID, followupAt: "2024-06-02T09:00:00Z" };

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

function setup() {
  const threadDb = { getThread: vi.fn(), updateThread: vi.fn() };
  const notifier = mock<Notifier>();
  const logger = createMockLogger();

  const handler = new FollowupHandler({ threadDb: threadDb, notifier, logger });

  return { handler, threadDb, notifier, logger };
}

// ---------------------------------------------------------------------------
// Unit Tests: Arc State Handling
// ---------------------------------------------------------------------------

describe("FollowupHandler", () => {
  describe("arc state: null → discard", () => {
    it("discards message when arc is not found", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(null));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("logs TRACK when arc is null", async () => {
      const { handler, threadDb, logger } = setup();
      threadDb.getThread.mockResolvedValue(ok(null));

      await handler.process(MESSAGE);

      const trackCalls = logger.calls.filter((c) => c.method === "track");
      expect(trackCalls).toHaveLength(1);
      expect(trackCalls[0]!.context).toMatchObject({ code: "followup.stale_fire", reason: "missing" });
    });
  });

  describe("arc state: deleted → discard", () => {
    it("discards message when thread status is deleted", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "deleted" })));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("logs TRACK with reason deleted", async () => {
      const { handler, threadDb, logger } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "deleted" })));

      await handler.process(MESSAGE);

      const trackCalls = logger.calls.filter((c) => c.method === "track");
      expect(trackCalls).toHaveLength(1);
      expect(trackCalls[0]!.context).toMatchObject({ code: "followup.stale_fire", reason: "deleted" });
    });
  });

  describe("arc state: active → notify only", () => {
    it("sends notification without changing thread status", async () => {
      const { handler, threadDb, notifier } = setup();
      const arc = makeThread({ status: "active", urgency: "high" });
      threadDb.getThread.mockResolvedValue(ok(arc));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.updateThread).not.toHaveBeenCalled();
      expect(notifier.notifyThread).toHaveBeenCalledOnce();
    });

    it("passes reason: followup to notifier", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "active" })));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      await handler.process(MESSAGE);

      expect(notifier.notifyThread).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ status: "active" }),
        expect.any(String),
        "followup",
      );
    });
  });

  describe("arc state: archived → reactivate + notify", () => {
    it("updates thread status to active and sends notification", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "archived" })));
      threadDb.updateThread.mockResolvedValue(ok(makeThread({ status: "active" })));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.updateThread).toHaveBeenCalledWith(
        ACCOUNT_ID, ARC_ID, "active", expect.any(String), {},
      );
      expect(notifier.notifyThread).toHaveBeenCalledOnce();
    });

    it("passes reason: followup to notifier after reactivation", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "archived" })));
      threadDb.updateThread.mockResolvedValue(ok(makeThread({ status: "active" })));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      await handler.process(MESSAGE);

      expect(notifier.notifyThread).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ status: "active" }),
        expect.any(String),
        "followup",
      );
    });

    it("returns error if updateArc fails", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "archived" })));
      threadDb.updateThread.mockResolvedValue(err(dbError("DynamoDB timeout")));

      const result = await handler.process(MESSAGE);

      expect(result.isErr()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Error propagation
  // ---------------------------------------------------------------------------

  describe("error propagation", () => {
    it("returns error when getArc fails (triggers SQS retry)", async () => {
      const { handler, threadDb } = setup();
      threadDb.getThread.mockResolvedValue(err(dbError("Connection refused")));

      const result = await handler.process(MESSAGE);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().kind).toBe("db_error");
    });
  });

  // ---------------------------------------------------------------------------
  // Reason: "followup" in all notification cases
  // ---------------------------------------------------------------------------

  describe("reason: followup in all notification paths", () => {
    it("active arc → reason is followup", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "active" })));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      await handler.process(MESSAGE);

      const reason = vi.mocked(notifier.notifyThread).mock.calls[0]![3];
      expect(reason).toBe("followup");
    });

    it("archived arc → reason is followup", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "archived" })));
      threadDb.updateThread.mockResolvedValue(ok(makeThread({ status: "active" })));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      await handler.process(MESSAGE);

      const reason = vi.mocked(notifier.notifyThread).mock.calls[0]![3];
      expect(reason).toBe("followup");
    });
  });

  // ---------------------------------------------------------------------------
  // Property 3: Stale-fire only reactivates archived arcs
  // (Deterministic boundary enumeration — all arc states)
  // ---------------------------------------------------------------------------

  describe("Property 3: Stale-fire only reactivates archived arcs", () => {
    /**
     * Validates: Requirements 3.2, 3.3
     *
     * For any signal_followup message referencing an arc, the handler SHALL set
     * the arc to active if and only if the arc exists and its current status is
     * archived. For all other states (null, deleted, active), the handler SHALL
     * discard the message without modification.
     */

    const arcStates: Array<{ label: string; arc: Thread | null; shouldReactivate: boolean; shouldNotify: boolean }> = [
      { label: "null (missing)", arc: null, shouldReactivate: false, shouldNotify: false },
      { label: "deleted", arc: makeThread({ status: "deleted" }), shouldReactivate: false, shouldNotify: false },
      { label: "active", arc: makeThread({ status: "active" }), shouldReactivate: false, shouldNotify: true },
      { label: "archived", arc: makeThread({ status: "archived" }), shouldReactivate: true, shouldNotify: true },
    ];

    it.each(arcStates)(
      "arc state=$label → reactivate=$shouldReactivate, notify=$shouldNotify",
      async ({ arc, shouldReactivate, shouldNotify }) => {
        const { handler, threadDb, notifier } = setup();
        threadDb.getThread.mockResolvedValue(ok(arc));
        threadDb.updateThread.mockResolvedValue(ok(makeThread({ status: "active" })));
        vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

        const result = await handler.process(MESSAGE);

        expect(result.isOk()).toBe(true);

        if (shouldReactivate) {
          expect(threadDb.updateThread).toHaveBeenCalledWith(
            ACCOUNT_ID, ARC_ID, "active", expect.any(String), {},
          );
        } else {
          expect(threadDb.updateThread).not.toHaveBeenCalled();
        }

        if (shouldNotify) {
          expect(notifier.notifyThread).toHaveBeenCalledOnce();
          // Verify reason is always "followup" when notification is sent
          const reason = vi.mocked(notifier.notifyThread).mock.calls[0]![3];
          expect(reason).toBe("followup");
        } else {
          expect(notifier.notifyThread).not.toHaveBeenCalled();
        }
      },
    );

    it("report_violation status → discard without modification", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getThread.mockResolvedValue(ok(makeThread({ status: "report_violation" as ThreadStatus })));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.updateThread).not.toHaveBeenCalled();
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });
  });
});

describe("FollowupHandler — fire-time check after the snooze is cleared", () => {
  it.each(["active", "archived"] as const)("a %s thread with no followupAt is neither reactivated nor notified", async (status) => {
    const { handler, threadDb, notifier, logger } = setup();
    const { followupAt: _cleared, ...unsnoozed } = makeThread({ status });
    threadDb.getThread.mockResolvedValue(ok(unsnoozed));

    const result = await handler.process(MESSAGE);

    expect(result.isOk()).toBe(true);
    expect(threadDb.updateThread).not.toHaveBeenCalled();
    expect(notifier.notifyThread).not.toHaveBeenCalled();
    expect(logger.calls.map(c => c.context?.["code"])).toContain("followup.already_reactivated");
  });

  it.each(["active", "archived"] as const)("a %s thread re-snoozed to another time ignores the earlier fire", async (status) => {
    const { handler, threadDb, notifier, logger } = setup();
    threadDb.getThread.mockResolvedValue(ok(makeThread({ status, followupAt: "2099-01-01T00:00:00Z" })));

    const result = await handler.process(MESSAGE);

    expect(result.isOk()).toBe(true);
    expect(threadDb.updateThread).not.toHaveBeenCalled();
    expect(notifier.notifyThread).not.toHaveBeenCalled();
    expect(logger.calls.map(c => c.context?.["code"])).toContain("followup.superseded");
  });
});
