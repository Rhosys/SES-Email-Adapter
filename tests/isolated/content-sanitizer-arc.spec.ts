import { describe, it, expect, vi, afterEach } from "vitest";
import { handler } from "../../src/isolated/content-sanitizer.js";

const RAW = "From: sender@example.com\r\nTo: recipient@example.com\r\nSubject: Hi\r\nContent-Type: text/plain\r\nMIME-Version: 1.0\r\n\r\nBody\r\n";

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

async function sanitize(verifyNewestArcSeal: boolean) {
  mockFetchForRawMime(RAW);
  const result = await handler({
    presignedGetUrl: "https://example.com/get",
    presignedPost: { url: "https://example.com/post", fields: {} },
    accountId: "acct-test",
    senderEtld1: "example.com",
    keyPrefix: "emails/msg-001/",
    retentionTag: null,
    verifyNewestArcSeal,
  });
  if (!result.success) throw new Error("expected successful parse");
  return result.parsed;
}

describe("content-sanitizer — newest ARC seal", () => {
  it("verifies the newest ARC seal when asked", async () => {
    expect((await sanitize(true)).newestArcSeal).toEqual({ result: "none" });
  });

  it("does not verify it when not asked", async () => {
    expect(await sanitize(false)).not.toHaveProperty("newestArcSeal");
  });
});
