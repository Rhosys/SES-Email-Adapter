import { describe, it, expect } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { sdkStreamMixin } from "@smithy/util-stream";
import { Readable } from "stream";
import { EmailSignalStore } from "../src/database/email-signal-store.js";
import { EmailContentStore } from "../src/content-store.js";

const s3Mock = mockClient(S3Client);

function named(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

describe("EmailSignalStore.getOriginalEmail", () => {
  it("returns the object bytes when present", async () => {
    s3Mock.reset();
    s3Mock.on(GetObjectCommand).resolves({ Body: sdkStreamMixin(Readable.from([Buffer.from("raw")])) });
    const store = new EmailSignalStore(s3Mock as unknown as S3Client, "bucket");
    const result = await store.getOriginalEmail("emails/a.eml");
    expect(result.isOk() && Buffer.from(result.value!).toString()).toBe("raw");
  });

  it("returns ok(null) when the object has expired (NoSuchKey)", async () => {
    s3Mock.reset();
    s3Mock.on(GetObjectCommand).rejects(named("NoSuchKey"));
    const store = new EmailSignalStore(s3Mock as unknown as S3Client, "bucket");
    const result = await store.getOriginalEmail("emails/a.eml");
    expect(result.isOk() && result.value).toBeNull();
  });

  it("still returns an error for any other S3 failure", async () => {
    s3Mock.reset();
    s3Mock.on(GetObjectCommand).rejects(named("AccessDenied"));
    const store = new EmailSignalStore(s3Mock as unknown as S3Client, "bucket");
    const result = await store.getOriginalEmail("emails/a.eml");
    expect(result.isErr()).toBe(true);
  });
});

describe("EmailContentStore.getRawEmailUrl", () => {
  const signal = { data: { s3Key: "emails/a.eml" } };

  it("returns null when the raw email object no longer exists", async () => {
    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).rejects(named("NotFound"));
    const store = new EmailContentStore(s3Mock as unknown as S3Client, "bucket");
    expect(await store.getRawEmailUrl(signal)).toBeNull();
  });

  it("propagates unexpected S3 errors instead of reporting the object missing", async () => {
    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).rejects(named("AccessDenied"));
    const store = new EmailContentStore(s3Mock as unknown as S3Client, "bucket");
    await expect(store.getRawEmailUrl(signal)).rejects.toThrow("AccessDenied");
  });
});
