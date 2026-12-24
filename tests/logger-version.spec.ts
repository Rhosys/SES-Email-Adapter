import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RequestLogger } from "../src/logger.js";

const TEST_BUILD_VERSION = { releaseDate: "2026-01-01T00:00:00.000Z", buildNumber: "test", buildRef: "test", buildCommit: "test" };

describe("RequestLogger — build version on every entry", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("writes the bundled build version on a normal entry", () => {
    const logger = new RequestLogger({ containerId: "test1234" });
    logger.startInvocation("test-invocation");
    logger.info("test.entry");

    expect((logSpy.mock.calls[0]![0] as Record<string, unknown>).version).toEqual(TEST_BUILD_VERSION);
  });

  it("a context property named version cannot replace the build version", () => {
    const logger = new RequestLogger({ containerId: "test1234" });
    logger.startInvocation("test-invocation");
    logger.info("test.entry", { version: "spoofed" });

    expect((logSpy.mock.calls[0]![0] as Record<string, unknown>).version).toEqual(TEST_BUILD_VERSION);
  });

  it("writes the build version on the truncation warning and the truncated entry", () => {
    const logger = new RequestLogger({ containerId: "test1234" });
    logger.startInvocation("test-invocation");
    logger.info("test.large.payload", { data: "x".repeat(270_000) });

    expect((warnSpy.mock.calls[0]![0] as Record<string, unknown>).version).toEqual(TEST_BUILD_VERSION);
    expect((logSpy.mock.calls[0]![0] as Record<string, unknown>).version).toEqual(TEST_BUILD_VERSION);
  });
});
