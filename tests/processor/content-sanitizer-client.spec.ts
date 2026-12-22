import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { LambdaClient as AwsLambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { LambdaContentSanitizer } from "../../src/processor/content-sanitizer-client.js";
import type { ContentSanitizeRequest } from "../../src/processor/content-sanitizer-client.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const lambdaMock = mockClient(AwsLambdaClient);

const FUNCTION_ARN = "arn:aws:lambda:eu-central-1:123456789012:function:content-sanitizer";

const REQUEST: ContentSanitizeRequest = {
  presignedGetUrl: "https://example.com/get",
  presignedPost: { url: "https://example.com/post", fields: {} },
  accountId: "acc-123",
  senderEtld1: "example.com",
  keyPrefix: "prefix/",
  retentionTag: "365",
  verifyNewestArcSeal: false,
};

// InvokeCommandOutput's Payload is typed as IUint8ArrayBlobAdapter (adds transformToString());
// the client under test only ever calls TextDecoder().decode() on it, so a plain Uint8Array
// with a stub transformToString satisfies both the runtime and compile-time contract.
function payloadFrom(obj: unknown): Uint8Array & { transformToString(): string } {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  return Object.assign(bytes, { transformToString: () => JSON.stringify(obj) });
}

describe("LambdaContentSanitizer", () => {
  let client: LambdaContentSanitizer;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    lambdaMock.reset();
    logger = createMockLogger();
    client = new LambdaContentSanitizer(new AwsLambdaClient({}), FUNCTION_ARN, logger);
  });

  afterEach(() => {
    lambdaMock.restore();
  });

  it("moves the per-invocation RequestId out of the message and into a structured field", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      FunctionError: "Unhandled",
      Payload: payloadFrom({
        errorType: "Sandbox.Timedout",
        errorMessage: "RequestId: 0fdb18b6-f166-4949-b101-e5e2e495fe54 Error: Task timed out after 10.00 seconds",
      }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe("Content Sanitizer Lambda error (vunknown): Unhandled — Sandbox.Timedout: Error: Task timed out after 10.00 seconds");
      expect(result.error.message).not.toContain("0fdb18b6-f166-4949-b101-e5e2e495fe54");
      expect(result.error.lambdaRequestId).toBe("0fdb18b6-f166-4949-b101-e5e2e495fe54");
    }
  });

  it("passes through an errorMessage with no embedded RequestId unchanged", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      FunctionError: "Unhandled",
      Payload: payloadFrom({
        errorType: "Error",
        errorMessage: "Something went wrong",
      }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe("Content Sanitizer Lambda error (vunknown): Unhandled — Error: Something went wrong");
      expect(result.error.lambdaRequestId).toBeUndefined();
    }
  });

  it("logs an immediate ERROR when the sanitizer runs out of memory", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      FunctionError: "Unhandled",
      ExecutedVersion: "$LATEST",
      Payload: payloadFrom({
        errorType: "Runtime.OutOfMemory",
        errorMessage: "RequestId: 0fdb18b6-f166-4949-b101-e5e2e495fe54 Error: Runtime exited with error: signal: killed",
      }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe("Content Sanitizer ran out of memory while processing this email (v$LATEST) — the SQS message will be redelivered and will most likely fail the same way again.");
      expect(result.error.lambdaRequestId).toBe("0fdb18b6-f166-4949-b101-e5e2e495fe54");
    }
    const errors = logger.calls.filter(c => c.method === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("ran out of memory");
    expect(errors[0]!.context).toMatchObject({ code: "content_sanitizer.out_of_memory", accountId: "acc-123", lambdaRequestId: "0fdb18b6-f166-4949-b101-e5e2e495fe54" });
  });

  it("does not log an out-of-memory ERROR for other unhandled errors", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      FunctionError: "Unhandled",
      Payload: payloadFrom({ errorType: "Error", errorMessage: "Something went wrong" }),
    });

    await client.invoke(REQUEST);

    expect(logger.calls.filter(c => c.method === "error")).toHaveLength(0);
  });

  it("WARNs when reported memory usage is above 60% of the limit", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} }, memory: { maxRssMb: 160, limitMb: 256 } }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isOk()).toBe(true);
    const warns = logger.calls.filter(c => c.method === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.message).toContain("160MB");
    expect(warns[0]!.context).toMatchObject({ code: "content_sanitizer.high_memory_usage", maxRssMb: 160, limitMb: 256 });
  });

  it("WARNs on high memory usage even when the sanitizer returns a handled error", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: false, error: { message: "bad", type: "parse_error" }, memory: { maxRssMb: 200, limitMb: 256 } }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isErr()).toBe(true);
    expect(logger.calls.filter(c => c.method === "warn")[0]?.context).toMatchObject({ code: "content_sanitizer.high_memory_usage" });
  });

  it("does not WARN when memory usage is at or below 60% of the limit", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} }, memory: { maxRssMb: 150, limitMb: 256 } }),
    });

    await client.invoke(REQUEST);

    expect(logger.calls.filter(c => c.method === "warn")).toHaveLength(0);
  });

  it("logs a TRACK when the sanitizer reports QR scan issues", async () => {
    const qrScanIssues = [{ source: "attachment", reason: "over_megapixel_cap", filename: "big.png", width: 5000, height: 5000 }];
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, qrScanIssues, parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} } }),
    });

    const result = await client.invoke(REQUEST);

    expect(result.isOk()).toBe(true);
    const tracks = logger.calls.filter(c => c.method === "track");
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.message).toContain("over_megapixel_cap");
    expect(tracks[0]!.context).toMatchObject({ code: "content_sanitizer.qr_scan_issues", accountId: "acc-123", qrScanIssues });
  });

  it("logs over-limit QR skips under their own code, separate from real scan failures", async () => {
    const overLimit = { source: "attachment", reason: "over_image_count_limit", filename: "thumb.png", detail: "only the first 5 are scanned" };
    const failed = { source: "attachment", reason: "decode_failed", filename: "bad.png" };
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, qrScanIssues: [overLimit, failed], parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} } }),
    });

    await client.invoke(REQUEST);

    const tracks = logger.calls.filter(c => c.method === "track");
    expect(tracks.map(t => t.context?.code)).toEqual(["content_sanitizer.qr_scan_image_limit", "content_sanitizer.qr_scan_issues"]);
    expect(tracks[0]!.context).toMatchObject({ qrScanIssues: [overLimit] });
    expect(tracks[1]!.context).toMatchObject({ qrScanIssues: [failed] });
    expect(tracks[1]!.message).not.toContain("over_image_count_limit");
  });

  it("does not log the generic QR scan TRACK when the only issues are over-limit skips", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, qrScanIssues: [{ source: "attachment", reason: "over_image_count_limit", detail: "only the first 5 are scanned" }], parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} } }),
    });

    await client.invoke(REQUEST);

    const tracks = logger.calls.filter(c => c.method === "track");
    expect(tracks.map(t => t.context?.code)).toEqual(["content_sanitizer.qr_scan_image_limit"]);
  });

  it("does not log a QR scan TRACK when there are no issues", async () => {
    lambdaMock.on(InvokeCommand).resolves({
      Payload: payloadFrom({ success: true, parsed: { from: { address: "a@b.c" }, to: [], cc: [], subject: "", attachments: [], headers: {} } }),
    });

    await client.invoke(REQUEST);

    expect(logger.calls.filter(c => c.method === "track")).toHaveLength(0);
  });
});
