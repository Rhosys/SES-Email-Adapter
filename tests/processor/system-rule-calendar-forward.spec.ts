import { describe, it, expect, vi } from "vitest";
import { ok } from "neverthrow";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { SYSTEM_RULES } from "../../src/processor/system-rules.js";
import type { Signal, Thread, Attachment } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const calendarForwardRule = SYSTEM_RULES.find(r => r.id === "SR-16")!;

function signalWithAttachments(attachments: Attachment[]): Signal {
  return {
    id: "sgn-1",
    accountId: "acc_123",
    source: "inbound",
    type: "email",
    status: "active",
    createdAt: "2024-01-15T10:00:00Z",
    data: {
      receivedAt: "2024-01-15T10:00:00Z",
      from: { address: "sender@example.com" },
      to: [{ address: "user@example.com" }],
      cc: [],
      subject: "Invite",
      attachments,
      headers: {},
      recipientAddress: "user@example.com",
      workflow: "conversation",
      workflowData: { workflow: "conversation", isReply: false, sentiment: "neutral", requiresReply: false },
      tags: [],
      s3Key: "emails/1.eml",
      embeddings: {},
    },
  } as unknown as Signal;
}

const thread = { id: "thr-1", accountId: "acc_123", workflow: "conversation", labels: [], status: "active" } as unknown as Thread;

async function evaluate(attachments: Attachment[]) {
  const evaluator = new JsonLogicRuleEvaluator(createMockLogger(), { invoke: vi.fn(), validateAst: vi.fn(), validateAstBatch: vi.fn() }, { annotateRuleError: vi.fn().mockResolvedValue(ok(undefined)) });
  return evaluator.evaluate(calendarForwardRule, { signal: signalWithAttachments(attachments), thread, isMatchedThread: false });
}

describe("SR-01 auto-approve sender on matched conversation", () => {
  const sr01 = SYSTEM_RULES.find(r => r.id === "SR-01")!;
  const evaluateSr01 = (signalLabels: string[], threadLabels: string[]) => {
    const evaluator = new JsonLogicRuleEvaluator(createMockLogger(), { invoke: vi.fn(), validateAst: vi.fn(), validateAstBatch: vi.fn() }, { annotateRuleError: vi.fn().mockResolvedValue(ok(undefined)) });
    const signal = { ...signalWithAttachments([]), labels: signalLabels } as Signal;
    return evaluator.evaluate(sr01, { signal, thread: { ...thread, labels: threadLabels } as Thread, isMatchedThread: true });
  };

  it("matches when this message's sender is untrusted", async () => {
    expect((await evaluateSr01(["system:sender:untrusted"], [])).matched).toBe(true);
  });

  it("does not match a trusted sender on a thread that carries a stale untrusted label", async () => {
    expect((await evaluateSr01([], ["system:sender:untrusted"])).matched).toBe(false);
  });
});

describe("SR-16 forward calendar invite", () => {
  it("matches a text/calendar attachment and requests forwardCalendarInvite", async () => {
    const result = await evaluate([{ filename: "invite.ics", mimeType: "text/calendar; method=REQUEST", sizeBytes: 10, s3Key: "c/1" }]);
    expect(result.matched).toBe(true);
    expect(calendarForwardRule.actions).toEqual([{ type: "forwardCalendarInvite" }]);
  });

  it("matches an .ics filename delivered as application/octet-stream", async () => {
    const result = await evaluate([{ filename: "invite.ics", mimeType: "application/octet-stream", sizeBytes: 10, s3Key: "c/1" }]);
    expect(result.matched).toBe(true);
  });

  it("does not match a non-calendar attachment", async () => {
    const result = await evaluate([{ filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 10, s3Key: "c/1" }]);
    expect(result.matched).toBe(false);
  });

  it("does not match a message without attachments", async () => {
    const result = await evaluate([]);
    expect(result.matched).toBe(false);
  });
});
