import { describe, it, expect } from "vitest";
import { SignalTransformer } from "../../src/api/signal-transforms.js";
import type { AnySignal } from "../../src/types/index.js";
import { createMockLogger } from "../helpers/mock-logger.js";

function storedSignalOfType(type: string): AnySignal {
  return {
    id: "sgn-old-1", signalLookupId: "sgn-old-1", threadId: "thr-1", accountId: "acct-1",
    source: "user", type, status: "active", labels: [], createdAt: "2026-09-01T00:00:00Z", data: {},
  } as unknown as AnySignal;
}

describe("SignalTransformer — signal types with no API transform", () => {
  it("omits a stored calendar_response signal without logging TRACK", () => {
    const logger = createMockLogger();

    const result = new SignalTransformer(logger).toApiSignal(storedSignalOfType("calendar_response"), "https://cdn");

    expect(result.isErr()).toBe(true);
    expect(logger.calls.filter(c => c.method === "track")).toEqual([]);
  });

  it("logs TRACK for any other type with no API transform", () => {
    const logger = createMockLogger();

    const result = new SignalTransformer(logger).toApiSignal(storedSignalOfType("not_a_real_type"), "https://cdn");

    expect(result.isErr()).toBe(true);
    expect(logger.calls.filter(c => c.method === "track").map(c => c.context?.["code"])).toEqual(["api.unknown_signal_type"]);
  });
});
