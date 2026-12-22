import { describe, it, expect, vi, afterEach } from "vitest";
import { handler } from "../../src/isolated/content-sanitizer.js";

// Every header line reaches `parsed.headers`, including the ones mailparser's parsed map turns into
// structured values (Return-Path, References, List-*) or collapses (repeated headers).

function mockFetchForRawMime(raw: string) {
  const buf = Buffer.from(raw, "utf-8");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function parse(headerLines: string[]) {
  const raw = [
    "From: sender@example.com",
    "To: recipient@example.com",
    ...headerLines,
    "Content-Type: text/plain; charset=\"utf-8\"",
    "MIME-Version: 1.0",
    "",
    "Body text",
    "",
  ].join("\r\n");
  mockFetchForRawMime(raw);
  const result = await handler({
    presignedGetUrl: "https://example.com/get",
    presignedPost: { url: "https://example.com/post", fields: {} },
    accountId: "acct-test",
    senderEtld1: "example.com",
    keyPrefix: "emails/msg-001/",
    retentionTag: null, verifyNewestArcSeal: false,
  });
  if (!result.success) throw new Error("expected successful parse");
  return result.parsed;
}

describe("content-sanitizer — every header line reaches parsed.headers", () => {
  it.each([
    { label: "two Received lines, topmost first", lines: ["Received: from a.example by b.example", "Received: from c.example by a.example"], key: "received", values: ["from a.example by b.example", "from c.example by a.example"] },
    { label: "two DKIM-Signature lines", lines: ["DKIM-Signature: v=1; d=a.example; s=s1; b=x", "DKIM-Signature: v=1; d=b.example; s=s2; b=y"], key: "dkim-signature", values: ["v=1; d=a.example; s=s1; b=x", "v=1; d=b.example; s=s2; b=y"] },
    { label: "a Return-Path line", lines: ["Return-Path: <bounces@em.sender.org>"], key: "return-path", values: ["<bounces@em.sender.org>"] },
    { label: "a null Return-Path line", lines: ["Return-Path: <>"], key: "return-path", values: ["<>"] },
    { label: "a List-Unsubscribe line", lines: ["List-Unsubscribe: <https://list.example/u>"], key: "list-unsubscribe", values: ["<https://list.example/u>"] },
    { label: "a References line with two ids", lines: ["References: <a@example.com> <b@example.com>"], key: "references", values: ["<a@example.com> <b@example.com>"] },
    { label: "Message-ID", lines: ["Message-ID: <m1@example.com>"], key: "message-id", values: ["<m1@example.com>"] },
  ])("keeps $label", async ({ lines, key, values }) => {
    const parsed = await parse(lines);
    expect(parsed.headers[key]).toEqual(values);
  });

  it("derives the header fields the processor relies on", async () => {
    const parsed = await parse([
      "Return-Path: <>",
      "Message-ID: <m1@example.com>",
      "References: <a@example.com> <b@example.com>",
      "List-Unsubscribe: <https://list.example/u>",
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
      "Auto-Submitted: auto-replied",
    ]);
    expect(parsed.headerFields).toEqual({
      messageId: "<m1@example.com>",
      inReplyTo: null,
      references: ["<a@example.com>", "<b@example.com>"],
      returnPath: "<>",
      autoSubmitted: "auto-replied",
      listUnsubscribe: "<https://list.example/u>",
      listUnsubscribePost: "List-Unsubscribe=One-Click",
      forwardedTo: null,
      contentLanguage: null,
      hopCount: null,
    });
  });
});
