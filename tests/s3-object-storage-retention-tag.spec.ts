import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { S3Client, HeadObjectCommand, PutObjectTaggingCommand } from "@aws-sdk/client-s3";
import { S3ObjectStorage, isObjectMissingError } from "../src/s3-object-storage.js";
import { ContentStore } from "../src/content-store.js";

const s3Mock = mockClient(S3Client);

function named(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

describe("S3ObjectStorage.setRetentionTag", () => {
  let storage: S3ObjectStorage;
  beforeEach(() => {
    s3Mock.reset();
    storage = new S3ObjectStorage(s3Mock as unknown as S3Client, "content-bucket");
  });

  it("replaces the tag set with the given retention tier", async () => {
    s3Mock.on(PutObjectTaggingCommand).resolves({});

    await storage.setRetentionTag("content/a.pdf", "365");

    const input = s3Mock.commandCalls(PutObjectTaggingCommand)[0]!.args[0].input;
    expect(input).toMatchObject({ Bucket: "content-bucket", Key: "content/a.pdf", Tagging: { TagSet: [{ Key: "retention", Value: "365" }] } });
  });

  it("leaves the object untagged (the bucket's never-expires state) when given a null tier", async () => {
    s3Mock.on(PutObjectTaggingCommand).resolves({});

    await storage.setRetentionTag("content/a.pdf", null);

    expect(s3Mock.commandCalls(PutObjectTaggingCommand)[0]!.args[0].input.Tagging).toEqual({ TagSet: [] });
  });

  it("ignores an object that is already gone", async () => {
    s3Mock.on(PutObjectTaggingCommand).rejects(named("NoSuchKey"));

    await expect(storage.setRetentionTag("content/gone.pdf", null)).resolves.toBeUndefined();
  });

  it("propagates any other failure so the caller retries", async () => {
    s3Mock.on(PutObjectTaggingCommand).rejects(named("AccessDenied"));

    await expect(storage.setRetentionTag("content/a.pdf", null)).rejects.toThrow("AccessDenied");
  });

  it("is exposed on ContentStore against the content bucket", async () => {
    s3Mock.on(PutObjectTaggingCommand).resolves({});

    await new ContentStore(s3Mock as unknown as S3Client, "content-bucket").setRetentionTag("content/a.pdf", "365");

    expect(s3Mock.commandCalls(PutObjectTaggingCommand)[0]!.args[0].input).toMatchObject({ Bucket: "content-bucket", Key: "content/a.pdf" });
  });
});

describe("S3ObjectStorage.objectExists", () => {
  let storage: S3ObjectStorage;
  beforeEach(() => {
    s3Mock.reset();
    storage = new S3ObjectStorage(s3Mock as unknown as S3Client, "emails-bucket");
  });

  it("is true when the object is there", async () => {
    s3Mock.on(HeadObjectCommand).resolves({});
    expect(await storage.objectExists("emails/a")).toBe(true);
  });

  it("is false when the object has expired", async () => {
    s3Mock.on(HeadObjectCommand).rejects(named("NotFound"));
    expect(await storage.objectExists("emails/a")).toBe(false);
  });
});

describe("isObjectMissingError", () => {
  it.each(["NoSuchKey", "NotFound"])("recognises %s", (name) => {
    expect(isObjectMissingError(named(name))).toBe(true);
  });

  it.each([named("AccessDenied"), "NoSuchKey", undefined, null])("rejects %s", (value) => {
    expect(isObjectMissingError(value)).toBe(false);
  });
});
