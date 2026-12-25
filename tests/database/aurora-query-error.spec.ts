import { describe, it, expect } from "vitest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { toAuroraQueryError } from "../../src/database/thread-matcher.js";
import type { AuroraErrorType } from "../../src/errors.js";

function sdkError(message: string, fields: { name?: string; code?: string; httpStatusCode?: number } = {}): Error {
  return Object.assign(new Error(message), {
    ...(fields.name !== undefined ? { name: fields.name } : {}),
    ...(fields.code !== undefined ? { code: fields.code } : {}),
    ...(fields.httpStatusCode !== undefined ? { $metadata: { httpStatusCode: fields.httpStatusCode } } : {}),
  });
}

describe("toAuroraQueryError", () => {
  it.each<[string, AuroraErrorType, Error]>([
    ["StatementTimeoutException", "statement_timeout", sdkError("timed out", { name: "StatementTimeoutException" })],
    ["ThrottlingException by name", "throttled", sdkError("slow down", { name: "ThrottlingException" })],
    ["ThrottlingException by code", "throttled", sdkError("slow down", { code: "ThrottlingException" })],
    ["HTTP 429", "throttled", sdkError("too many", { httpStatusCode: 429 })],
    ["ServiceUnavailableError", "service_unavailable", sdkError("unavailable", { name: "ServiceUnavailableError" })],
    ["InternalServerErrorException", "service_unavailable", sdkError("internal", { name: "InternalServerErrorException" })],
    ["HTTP 503", "service_unavailable", sdkError("unavailable", { httpStatusCode: 503 })],
    ["NetworkingError", "connection_lost", sdkError("socket hang up", { name: "NetworkingError" })],
    ["Connection reset", "connection_lost", new Error("Connection reset by peer")],
    ["cluster resuming from auto-pause", "cluster_resuming", new Error("The database is resuming after being auto-paused")],
    ["a statement that hit lock_timeout behind a migration's table lock", "table_locked", sdkError("ERROR: canceling statement due to lock timeout; SQLState: 55P03", { name: "BadRequestException", httpStatusCode: 400 })],
    ["BadRequestException", "request_rejected", sdkError("invalid input syntax for type vector", { name: "BadRequestException" })],
    ["ValidationException", "request_rejected", sdkError("bad parameter", { name: "ValidationException" })],
    ["AccessDeniedException", "request_rejected", sdkError("not authorized", { name: "AccessDeniedException" })],
    ["NotFoundException", "request_rejected", sdkError("secret not found", { name: "NotFoundException" })],
    ["HTTP 400", "request_rejected", sdkError("bad request", { httpStatusCode: 400 })],
    ["a not-null violation", "request_rejected", sdkError('null value in column "signal_id" violates not-null constraint', { name: "BadRequestException" })],
    ["an error with nothing to classify", "unrecognized", new Error("boom")],
  ])("classifies %s as aurora_error type %s", (_label, type, cause) => {
    expect(toAuroraQueryError(cause, "upsertEmbedding")).toEqual({ kind: "aurora_error", type, message: cause.message, cause, operation: "upsertEmbedding" });
  });

  it.each([
    'ERROR: column "signal_id" of relation "thread_embeddings" does not exist',
    'relation "thread_embeddings" does not exist',
    'type "vector" does not exist',
    "unknown column sender_organization",
  ])("classifies '%s' as aurora_schema_mismatch, even when the SDK reports it as a BadRequestException", (message) => {
    const cause = sdkError(message, { name: "BadRequestException", httpStatusCode: 400 });
    expect(toAuroraQueryError(cause, "hasEmbedding")).toEqual({ kind: "aurora_schema_mismatch", message, cause, operation: "hasEmbedding" });
  });

  it("classifies the SDK error wrapped inside a DrizzleQueryError, keeping the wrapper as the cause", () => {
    const sdk = sdkError("slow down", { name: "ThrottlingException" });
    const wrapped = new DrizzleQueryError("select 1", [], sdk);
    expect(toAuroraQueryError(wrapped, "findMatch")).toEqual({ kind: "aurora_error", type: "throttled", message: "slow down", cause: wrapped, operation: "findMatch" });
  });
});
