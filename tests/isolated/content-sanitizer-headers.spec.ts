import { describe, it, expect, vi, afterEach } from "vitest";
import { handler } from "../../src/isolated/content-sanitizer.js";

// Pins which header lines survive into `parsed.headers` today. mailparser turns some headers into
// structured values (address objects, Message-ID arrays, a merged `list` object), and the
// sanitizer keeps only values that are still plain strings.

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

async function parseHeaders(headerLines: string[]) {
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
    retentionTag: null,
  });
  if (!result.success) throw new Error("expected successful parse");
  return result.parsed.headers;
}

describe("content-sanitizer — which headers survive into parsed.headers today", () => {
  it.each([
    { label: "two Received lines", lines: ["Received: from a.example by b.example", "Received: from c.example by a.example"], key: "received" },
    { label: "two DKIM-Signature lines", lines: ["DKIM-Signature: v=1; d=a.example; s=s1; b=x", "DKIM-Signature: v=1; d=b.example; s=s2; b=y"], key: "dkim-signature" },
    { label: "a Return-Path line (parsed into an address object)", lines: ["Return-Path: <bounces@em.sender.org>"], key: "return-path" },
    { label: "a null Return-Path line", lines: ["Return-Path: <>"], key: "return-path" },
    { label: "a List-Unsubscribe line (merged into a `list` object)", lines: ["List-Unsubscribe: <https://list.example/u>"], key: "list-unsubscribe" },
    { label: "a References line with two ids (parsed into an array)", lines: ["References: <a@example.com> <b@example.com>"], key: "references" },
  ])("drops $label", async ({ lines, key }) => {
    const headers = await parseHeaders(lines);
    expect(headers[key]).toBeUndefined();
  });

  it.each([
    { label: "a single Received line", lines: ["Received: from a.example by b.example"], key: "received", value: "from a.example by b.example" },
    { label: "Message-ID", lines: ["Message-ID: <m1@example.com>"], key: "message-id", value: "<m1@example.com>" },
    { label: "In-Reply-To", lines: ["In-Reply-To: <p1@example.com>"], key: "in-reply-to", value: "<p1@example.com>" },
    { label: "a References line with one id", lines: ["References: <a@example.com>"], key: "references", value: "<a@example.com>" },
    { label: "Auto-Submitted", lines: ["Auto-Submitted: auto-replied"], key: "auto-submitted", value: "auto-replied" },
  ])("keeps $label as a string", async ({ lines, key, value }) => {
    const headers = await parseHeaders(lines);
    expect(headers[key]).toBe(value);
  });
});
