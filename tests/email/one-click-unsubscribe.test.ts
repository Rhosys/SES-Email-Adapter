import { describe, it, expect, vi, afterEach } from "vitest";
import { sendOneClickUnsubscribe } from "../../src/email/one-click-unsubscribe.js";

afterEach(() => { vi.unstubAllGlobals(); });

describe("sendOneClickUnsubscribe", () => {
  it("POSTs the RFC 8058 one-click body and returns ok on 2xx", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendOneClickUnsubscribe("https://list.example.com/unsub");
    expect(result.isOk()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("https://list.example.com/unsub", expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    }));
  });

  it("returns http_error with the status on non-2xx", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    const result = await sendOneClickUnsubscribe("https://list.example.com/unsub");
    expect(result._unsafeUnwrapErr()).toEqual({ kind: "http_error", statusCode: 503 });
  });

  it("returns network_error when fetch throws", async () => {
    const cause = new Error("ECONNRESET");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(cause));
    const result = await sendOneClickUnsubscribe("https://list.example.com/unsub");
    expect(result._unsafeUnwrapErr()).toEqual({ kind: "network_error", cause });
  });
});
