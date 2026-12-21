/**
 * Shared test helpers for processor tests.
 * Provides mock factories for the ContentSanitizerClient and related dependencies.
 */
import { vi } from "vitest";
import { NO_EMAIL_HEADER_FIELDS } from "../../src/types/index.js";
import { ok } from "neverthrow";
import type { ContentSanitizerClient } from "../../src/processor/content-sanitizer-client.js";
import type { UserCodeExecutorClient } from "../../src/processor/user-code-client.js";

export function makeContentSanitizer(overrides?: Partial<{ parsed: Record<string, unknown>; urlMapping: Record<string, string> }>): ContentSanitizerClient {
  return {
    invoke: vi.fn().mockReturnValue(Promise.resolve(ok({
      success: true as const,
      parsed: {
        from: { address: "sender@example.com", name: "Sender" },
        to: [{ address: "user@example.com" }],
        cc: [],
        subject: "Test email",
        textBody: "Hello world",
        htmlBody: "<p>Hello world</p>",
        attachments: [],
        headers: { "authentication-results": ["spf=pass dkim=pass"] }, headerFields: NO_EMAIL_HEADER_FIELDS,
        sentAt: "2024-01-15T09:00:00Z",
        ...overrides?.parsed,
      },
      urlMapping: overrides?.urlMapping ?? {},
    }))),
  };
}

export function makeUserCodeExecutor(): UserCodeExecutorClient {
  return {
    invoke: vi.fn().mockReturnValue(Promise.resolve(ok({ value: true }))),
    validateAst: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
    validateAstBatch: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))),
  };
}

/** No-op store stub for annotateRuleError — used when tests don't exercise JS rules */
export const stubAnnotateRuleError = vi.fn().mockReturnValue(Promise.resolve(ok(undefined)));

/** No-op store stub for annotateTemplateError — used when tests don't exercise template functions */
export const stubAnnotateTemplateError = vi.fn().mockReturnValue(Promise.resolve(ok(undefined)));

/** Minimal RuleAnnotationStore mock for tests that don't exercise JS rule paths */
export function makeRuleAnnotationStore() {
  return { annotateRuleError: vi.fn().mockReturnValue(Promise.resolve(ok(undefined))) };
}

/** Stub ContentStore — presign/S3 operations are mocked at module level so this is never called */
export const stubContentStore = {
  createReadUrl: vi.fn().mockResolvedValue("https://signed-url"),
  getContent: vi.fn().mockResolvedValue(new Uint8Array()),
  saveRawEmail: vi.fn().mockResolvedValue(undefined),
  createContentUploadTicket: vi.fn().mockResolvedValue({ url: "https://post-url", fields: {} }),
  getRawEmailUrl: vi.fn().mockResolvedValue("https://signed-url"),
} as never;

/** Default processor options for the new fields */
export const DEFAULT_PROCESSOR_EXTRAS = {
  userCodeExecutor: { invoke: vi.fn().mockReturnValue(Promise.resolve({ success: true, purpose: "template_function", result: "mock" })), validateAst: vi.fn().mockReturnValue(Promise.resolve({ success: true, purpose: "validate_ast", result: { valid: true } })), validateAstBatch: vi.fn().mockReturnValue(Promise.resolve({ success: true, purpose: "validate_ast_batch", results: [] })) } as UserCodeExecutorClient,
  emailContentStore: stubContentStore,
  contentStore: stubContentStore,
} as const;
