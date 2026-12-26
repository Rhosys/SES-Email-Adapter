import { describe, it, expect } from "vitest";
import { isEnvelopeAuthenticated, shouldBounceDSNFailureBeSentToEnvelopeSender } from "../../src/processor/incoming-email-processor.js";
import { SYSTEM_ACCOUNT_ID } from "../../src/database/system-account-db.js";

// A DSN goes to the envelope sender. It is sent only when a signature we verified proves the
// envelope sender's organizational domain; otherwise the envelope may be forged and the DSN would
// land on an innocent third party (backscatter).
describe("isEnvelopeAuthenticated", () => {
  it.each([
    { label: "a provider bounce subdomain signed by its organizational domain", envelope: "bounces+123@em.sender.org", domains: ["sender.org"] },
    { label: "the envelope domain itself signed", envelope: "bounce@sender.org", domains: ["sender.org"] },
    { label: "a signature on a subdomain of the envelope's organization", envelope: "bounce@sender.org", domains: ["mail.sender.org"] },
    { label: "one matching signature among several", envelope: "x@amazonses.com", domains: ["spammer.example", "amazonses.com"] },
  ])("is true for $label", ({ envelope, domains }) => {
    expect(isEnvelopeAuthenticated(envelope, domains)).toBe(true);
  });

  it.each([
    { label: "an envelope whose organization no verified signature proves (a forged victim address)", envelope: "victim@bank.example", domains: ["spammer.example"] },
    { label: "no verified signatures", envelope: "bounce@sender.org", domains: [] },
    { label: "an empty envelope sender", envelope: "", domains: ["sender.org"] },
    { label: "the null reverse-path <>", envelope: "<>", domains: ["sender.org"] },
    { label: "an envelope sender with no domain", envelope: "bounce", domains: ["sender.org"] },
  ])("is false for $label", ({ envelope, domains }) => {
    expect(isEnvelopeAuthenticated(envelope, domains)).toBe(false);
  });
});

describe("shouldBounceDSNFailureBeSentToEnvelopeSender", () => {
  const eligible = {
    status: "block_reject" as const,
    accountId: "acct-1",
    headerFields: { autoSubmitted: null, returnPath: null },
    envelopeSender: "bounces@em.sender.org",
    verifiedDkimDomains: ["sender.org"],
  };

  it.each(["block_reject", "report_violation"] as const)("bounces a %s email from an authenticated envelope sender", (status) => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, status })).toBe(true);
  });

  // block_hidden exists precisely so the sender is not told; quarantine and active mail is not refused.
  it.each(["block_hidden", "quarantine_visible", "quarantine_hidden", "active"] as const)("never bounces a %s email", (status) => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, status })).toBe(false);
  });

  it("never bounces mail on the SYSTEM account, which only receives our own healthcheck", () => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, accountId: SYSTEM_ACCOUNT_ID })).toBe(false);
  });

  it.each([
    { label: "Auto-Submitted: auto-replied", headerFields: { autoSubmitted: "auto-replied", returnPath: null } },
    { label: "a null Return-Path", headerFields: { autoSubmitted: null, returnPath: "<>" } },
  ])("never bounces an automated message ($label), so two automated systems cannot answer each other forever", ({ headerFields }) => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, headerFields })).toBe(false);
  });

  it("never bounces on a reprocess (force), because the original delivery already decided", () => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, opts: { force: true } })).toBe(false);
  });
  it("never bounces when resuming from the saved email, because the original delivery already decided", () => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, opts: { resumeFromIngestedSignal: {} as never } })).toBe(false);
  });

  it("never bounces when the envelope sender is not authenticated", () => {
    expect(shouldBounceDSNFailureBeSentToEnvelopeSender({ ...eligible, envelopeSender: "victim@bank.example" })).toBe(false);
  });
});
