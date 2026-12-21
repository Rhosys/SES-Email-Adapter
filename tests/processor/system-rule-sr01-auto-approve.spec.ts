import { describe, it, expect, vi } from "vitest";
import { ok } from "neverthrow";
import { JsonLogicRuleEvaluator } from "../../src/processor/rule-evaluator.js";
import { SYSTEM_RULES } from "../../src/processor/system-rules.js";
import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { Signal, Thread, Workflow } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const sr01 = SYSTEM_RULES.find(r => r.id === "SR-01")!;

function inboundEmail(opts: { workflow: Workflow; labels: string[] }): Signal {
  return {
    id: "sgn-1",
    signalLookupId: "ses-1",
    threadId: "thr-1",
    accountId: "acc_123",
    source: "email",
    type: "email",
    status: "active",
    labels: opts.labels,
    createdAt: "2024-01-15T10:00:00Z",
    data: {
      receivedAt: "2024-01-15T10:00:00Z",
      from: { address: "new.person@example.com" },
      to: [{ address: "user@acme.example" }],
      cc: [],
      subject: "Re: our project",
      attachments: [],
      headers: {},
      ...NO_EMAIL_HEADER_FIELDS,
      recipientAddress: "user@acme.example",
      providerMessageId: "test-provider-msg",
      envelopeSender: "sender@example.com",
      verifiedDkimDomains: [],
      workflow: opts.workflow,
      workflowData: opts.workflow === "conversation"
        ? { workflow: "conversation", isReply: true, sentiment: "neutral", requiresReply: true }
        : { workflow: "notice", noticeType: "other", provider: "", requiresAction: false },
      actions: [],
      tags: [],
      summary: "",
      s3Key: "emails/1.eml",
    },
  } as Signal;
}

async function evaluateSr01(opts: { workflow?: Workflow; emailLabels: string[]; threadLabels?: string[]; isMatchedThread?: boolean }) {
  const evaluator = new JsonLogicRuleEvaluator(createMockLogger(), { invoke: vi.fn(), validateAst: vi.fn(), validateAstBatch: vi.fn() }, { annotateRuleError: vi.fn().mockResolvedValue(ok(undefined)) });
  const thread = { id: "thr-1", accountId: "acc_123", workflow: "conversation", labels: opts.threadLabels ?? [], status: "active" } as unknown as Thread;
  return evaluator.evaluate(sr01, {
    signal: inboundEmail({ workflow: opts.workflow ?? "conversation", labels: opts.emailLabels }),
    thread,
    isMatchedThread: opts.isMatchedThread ?? true,
  });
}

/**
 * SR-01 lets a person the account has never approved join a conversation the user is already
 * having. Example: the user emails someone new (or someone new is CC'd), and that person replies.
 * The reply's sender has no sender record, so the alias's unknown sender policy would quarantine
 * it; but the reply is part of an existing thread, so SR-01 approves the reply instead and it
 * reaches the inbox like the rest of the conversation.
 */
describe("SR-01 auto-approve sender on matched conversation", () => {
  it("approves an unapproved sender who replies in a conversation the user already has", async () => {
    expect((await evaluateSr01({ emailLabels: ["system:sender:untrusted"] })).matched).toBe(true);
  });

  it("approves only the reply with approve_signal, not the sender with approve_sender, because joining one conversation is no reason to let that person's future emails on new threads skip review", () => {
    expect(sr01.actions).toEqual([{ type: "approve_signal" }]);
  });

  it("does nothing for an already-approved sender, even if an earlier email left the thread marked untrusted, because there is nothing left to approve", async () => {
    expect((await evaluateSr01({ emailLabels: [], threadLabels: ["system:sender:untrusted"] })).matched).toBe(false);
  });

  it("does not approve an unapproved sender who starts a new thread, because there is no conversation for them to be part of", async () => {
    expect((await evaluateSr01({ emailLabels: ["system:sender:untrusted"], isMatchedThread: false })).matched).toBe(false);
  });

  it("does not approve an unapproved sender whose email is not a conversation (e.g. a notice), because only people in a conversation are let in", async () => {
    expect((await evaluateSr01({ workflow: "notice", emailLabels: ["system:sender:untrusted"] })).matched).toBe(false);
  });
});
