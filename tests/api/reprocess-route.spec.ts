import { describe, it, expect, vi } from "vitest";
import { ok } from "../../src/errors.js";
import { createApp } from "../../src/api/app.js";
import { makeAppDeps } from "../helpers/app-deps.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import type { AnySignal, InvalidRuleFunctionData, Signal } from "../../src/types/index.js";

const ACCOUNT_ID = "acct-reprocess";
const PATH = `/accounts/${ACCOUNT_ID}/threads/thr-1/signals/sgn-1/reprocess`;

function inboundEmail(): Signal {
  return {
    id: "sgn-1", signalLookupId: "ses-msg-1", threadId: "thr-1", accountId: ACCOUNT_ID, source: "email", type: "email", status: "active", labels: [], createdAt: "2024-01-15T10:00:00Z",
    data: {
      receivedAt: "2024-01-15T10:00:00Z", summary: "", actions: [], from: { address: "a@sender.org" }, to: [], cc: [], subject: "Hi", attachments: [], headers: {}, ...NO_EMAIL_HEADER_FIELDS,
      recipientAddress: "user@example.com", tags: [], s3Key: "emails/msg-1", workflow: "conversation",
      workflowData: { workflow: "conversation", sentiment: "neutral", requiresReply: false }, providerMessageId: "msg-1", envelopeSender: "a@sender.org", verifiedDkimDomains: [],
    },
  };
}

function setup(signal: AnySignal) {
  const reprocessSignal = vi.fn().mockResolvedValue(ok(signal));
  const app = createApp(makeAppDeps({
    threadDb: { getSignalById: vi.fn().mockResolvedValue(ok(signal)) } as never,
    auth: { verify: vi.fn().mockResolvedValue(ok({ userId: "admin-1" })) },
    logger: createMockLogger(),
    signalReprocessor: { reprocessSignal },
  }));
  const post = () => app.fetch(new Request(`http://localhost${PATH}`, { method: "POST", headers: { Authorization: "Bearer valid" } }));
  return { post, reprocessSignal };
}

// Reprocess runs an email through the inbound pipeline again, so only an email we received can be
// reprocessed. A user's own draft or sent message, or a non-email signal, is refused at the route.
describe("POST …/signals/{id}/reprocess — only inbound email", () => {
  it("passes an inbound email signal to the reprocessor", async () => {
    const signal = inboundEmail();
    const { post, reprocessSignal } = setup(signal);
    const res = await post();
    expect(res.status).toBe(200);
    expect(reprocessSignal).toHaveBeenCalledWith(signal);
  });

  it.each([
    { label: "a user's draft (outbound email)", signal: { ...inboundEmail(), source: "user", status: "draft", data: { receivedAt: "", summary: "", actions: [], from: { address: "user@example.com" }, to: [], cc: [], bcc: [], subject: "Draft", attachments: [], headers: {}, recipientAddress: "user@example.com", tags: [], s3Key: "" } } as Signal },
    { label: "a non-email signal", signal: { id: "sgn-1", signalLookupId: "sgn-1", threadId: "thr-1", accountId: ACCOUNT_ID, source: "email", type: "invalid_rule_function", status: "active", labels: [], createdAt: "2024-01-15T10:00:00Z", data: { resourceName: "Rule r", issue: "bad action" } } satisfies Signal<InvalidRuleFunctionData> },
  ] as { label: string; signal: AnySignal }[])("returns 400 for $label without reprocessing it", async ({ signal }) => {
    const { post, reprocessSignal } = setup(signal);
    const res = await post();
    expect(res.status).toBe(400);
    expect(reprocessSignal).not.toHaveBeenCalled();
  });
});
