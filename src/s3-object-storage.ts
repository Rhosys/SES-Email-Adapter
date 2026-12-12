import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, PutObjectTaggingCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { ok, err, type Result } from "./errors.js";

// ---------------------------------------------------------------------------
// S3ObjectStorage — the single owner of all S3 dialect.
//
// Everything S3-specific lives here: policy Condition tuples, form-field names
// (key, Content-Type, x-amz-tagging), the createPresignedPost call, and the
// fetch-based multipart upload. Business layers (ContentStore, EmailContentStore)
// depend on this class and speak only domain vocabulary — they never construct a
// Condition or name an S3 form field.
//
// Both runtime halves live on one class on purpose: generatePresignedPost (needs
// the AWS SDK, runs in the processor) and upload (SDK-free fetch, runs in the
// sandboxed content-sanitizer isolate). The AWS SDK is marked external in the
// esbuild config, so importing this class into the isolate does not inline the
// SDK into that bundle.
// ---------------------------------------------------------------------------

/**
 * A signed browser-POST upload ticket. `TField` is the exact union of form-field names the
 * policy conditions allow — a phantom carried statically so the uploader can only set fields
 * the policy sanctioned. S3 rejects any form field its policy did not condition ("Extra input
 * fields: <name>"), so the union is the compile-time guard against that class of failure.
 * `fields` holds the form values to submit: the SDK's fixed values (policy, signature,
 * credentials, tagging), each pinned by an exact-match policy condition, plus a default for
 * every `starts-with` field (key, Content-Type, Content-Disposition) that the uploader
 * overwrites per object.
 */
export interface PresignedPost<TField extends string> {
  url: string;
  fields: Partial<Record<TField, string>>;
}

/**
 * Domain-level description of an upload ticket to sign. No S3 vocabulary — the
 * caller states intent (where keys may land, how big, how to tag) and this class
 * translates it into policy Conditions and default Fields. Both the Conditions array and
 * the allowed field-name union are derived from this one spec, so they cannot drift.
 */
export interface UploadTicketSpec {
  /** All uploaded object keys must start with this prefix. */
  keyPrefix: string;
  /** Maximum object size in bytes. */
  maxBytes: number;
  /** Lifecycle retention tag value, or null for no tag (live forever). */
  retentionTag: string | null;
}

/**
 * The form fields the uploader injects itself at upload time. Content-Disposition is always
 * written (empty string when a caller passes none): the policy conditions the field with a
 * permissive `starts-with ""`, and S3 rejects a POST that omits a conditioned field, so the
 * field must be present on every upload. A real value gives the browser's inline/attachment
 * behavior; an empty one simply satisfies the condition.
 */
type UploaderInjectedField = "key" | "Content-Type" | "Content-Disposition" | "file";

/** The optional, policy-dependent fields a ticket may additionally carry. */
type TaggingField = "x-amz-tagging";

/** The complete union of fields any ticket in this system can carry. */
export type UploadField = UploaderInjectedField | TaggingField;

export type S3UploadError = { kind: "s3_upload_failed"; reason: string };

const uploadError = (reason: string): S3UploadError => ({ kind: "s3_upload_failed", reason });

/** True when an S3 error means the object does not exist (GetObject → NoSuchKey, HeadObject → NotFound), e.g. expired by its lifecycle rule. */
export function isObjectMissingError(e: unknown): boolean {
  return e instanceof Error && (e.name === "NoSuchKey" || e.name === "NotFound");
}

export class S3ObjectStorage {
  constructor(
    private readonly s3Client: S3Client,
    private readonly bucket: string,
  ) {}

  /** Read an object's bytes. */
  async getObject(key: string): Promise<Uint8Array> {
    const res = await this.s3Client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.Body!.transformToByteArray();
  }

  /** Whether the object still exists. Any failure other than "missing" propagates. */
  async objectExists(key: string): Promise<boolean> {
    try {
      await this.s3Client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (e) {
      if (isObjectMissingError(e)) return false;
      throw e;
    }
  }

  /** A short-lived (30s) presigned GET URL for reading a single object. */
  async createReadUrl(key: string): Promise<string> {
    return getSignedUrl(this.s3Client as unknown as Parameters<typeof getSignedUrl>[0], new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: 30,
    });
  }

  /**
   * Replace an existing object's `retention` lifecycle tag after upload. A null tag leaves the
   * object untagged — the state the bucket's lifecycle rules treat as "never expires". An object
   * that is already gone is not an error.
   */
  async setRetentionTag(key: string, retentionTag: string | null): Promise<void> {
    try {
      await this.s3Client.send(new PutObjectTaggingCommand({
        Bucket: this.bucket,
        Key: key,
        Tagging: { TagSet: retentionTag ? [{ Key: "retention", Value: retentionTag }] : [] },
      }));
    } catch (e) {
      if (!isObjectMissingError(e)) throw e;
    }
  }

  /** Write an object directly (SDK PutObject). */
  async putObject(key: string, body: Uint8Array | Buffer, contentType: string): Promise<void> {
    await this.s3Client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  /**
   * Sign a browser-POST upload ticket from a domain spec. The SDK turns every `Fields`
   * entry into an exact-match policy condition, so `Fields` holds only values that are fixed
   * for the whole ticket. Per-object fields get a `starts-with` condition instead, and their
   * defaults are added to the returned ticket after signing, so every conditioned field has
   * a form value (S3 rejects a POST that omits a conditioned field).
   */
  async generatePresignedPost(spec: UploadTicketSpec): Promise<PresignedPost<UploadField>> {
    const post = await createPresignedPost(this.s3Client, {
      Bucket: this.bucket,
      Key: `${spec.keyPrefix}\${filename}`,
      Conditions: [
        ["starts-with", "$key", spec.keyPrefix],
        // The uploader sets Content-Type per object (message/rfc822, image/png, …). Without
        // this condition S3 rejects the form with "Extra input fields: content-type", since a
        // POST policy sanctions only the fields it explicitly lists.
        ["starts-with", "$Content-Type", ""],
        // The uploader sets Content-Disposition per object (e.g. `inline; filename="invoice.pdf"`)
        // so the browser renders PDFs/images in the dashboard's preview iframe and downloads land
        // with a real filename.
        ["starts-with", "$Content-Disposition", ""],
        ["content-length-range", 0, spec.maxBytes],
        ...(spec.retentionTag ? [{ "x-amz-tagging": `retention=${spec.retentionTag}` } as const] : []),
      ],
      // Every entry here becomes an exact-match condition in the signed policy — never put
      // a per-object field (Content-Type, Content-Disposition) in it.
      Fields: {
        ...(spec.retentionTag ? { "x-amz-tagging": `retention=${spec.retentionTag}` } : {}),
      },
      Expires: 30,
    });

    // Defaults for the starts-with fields, added after signing so they stay out of the
    // policy. The SDK already supplies the `key` default; `upload` overwrites all three.
    return { url: post.url, fields: { "Content-Type": "", "Content-Disposition": "", ...post.fields } };
  }

  /**
   * Upload a single object to a signed ticket. SDK-free — a plain multipart POST that
   * touches no S3 client, so it is `static`: the content-sanitizer isolate (which holds
   * no AWS credentials) calls it with only the ticket it was handed. The ticket's allowed
   * field-name union must cover every field this method injects (key, Content-Type,
   * Content-Disposition, file), so a ticket whose policy did not condition those is a compile
   * error.
   *
   * `contentDisposition` is stored on the object and returned by the CDN as the
   * `Content-Disposition` header — this is what makes the browser render a PDF/image inline
   * (in the dashboard preview iframe) rather than force a download, and gives downloads a real
   * filename. It is always written to the form (empty string when the caller passes none):
   * the policy conditions this field, and S3 rejects a POST that omits a conditioned field, so
   * it must be present on every upload. generatePresignedPost also seeds an empty default for
   * it in the ticket's Fields; the always-write here is the authoritative guarantee and
   * overwrites that default per object.
   */
  static async upload(
    ticket: PresignedPost<UploadField>,
    key: string,
    content: Uint8Array | Buffer,
    contentType: string,
    contentDisposition = "",
  ): Promise<Result<void, S3UploadError>> {
    const form = new FormData();

    // Seed the form with the ticket's default field values (policy, signature, credentials,
    // and the empty Content-Type/Content-Disposition defaults from generatePresignedPost).
    // Every write goes through setField so the field name is checked against the allowed
    // field-name union. set() (not append()): S3's exact-match conditions reject a field that
    // appears twice, so the real per-object writes below replace these defaults in place.
    for (const [field, value] of Object.entries(ticket.fields)) {
      setField(form, field as UploadField, value as string);
    }
    setField(form, "key", key);
    setField(form, "Content-Type", contentType);
    setField(form, "Content-Disposition", contentDisposition);
    // The file must be the last field.
    setField(form, "file", new Blob([Buffer.from(content)], { type: contentType }));

    try {
      const response = await fetch(ticket.url, { method: "POST", body: form });
      if (response.ok || response.status === 204) return ok(undefined);
      // A presigned POST failure is almost always an expired/mismatched policy (clock
      // skew, a key/condition no longer matching what the URL was signed for) — the body
      // carries the actual S3 error code, worth surfacing.
      let body = "";
      try {
        body = await response.text();
      } catch {
        // best-effort — fall back to the status alone below
      }
      return err(uploadError(`HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`));
    } catch (e) {
      return err(uploadError(e instanceof Error ? e.message : "unknown fetch error"));
    }
  }
}

/**
 * The only path that writes a field onto an upload form. `name` is constrained to the
 * allowed field-name union (the names the policy conditions permit), so a stray or mistyped
 * field name (e.g. lowercase "content-type") is a compile error instead of a runtime S3
 * "Extra input fields" rejection.
 */
function setField(form: FormData, name: UploadField, value: string | Blob): void {
  form.set(name, value);
}
