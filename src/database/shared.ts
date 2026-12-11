import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Logger } from "../logger.js";

export const ACCOUNTS_TABLE = process.env["ACCOUNTS_TABLE"] ?? "ses-accounts";
export const SIGNALS_TABLE = process.env["SIGNALS_TABLE"] ?? "ses-signals";
export const PROCESSING_TABLE = process.env["PROCESSING_TABLE"] ?? "ses-processing";
export const AUDIT_TABLE = process.env["AUDIT_TABLE"] ?? "ses-audit";
export const RESOURCES_TABLE = process.env["RESOURCES_TABLE"] ?? "ses-resources";

export const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const VALIDATION_ERROR_LOGGER_MIDDLEWARE = "logDynamoValidationErrors";

/**
 * A DynamoDB ValidationException is always a code bug (wrong attribute type, malformed
 * expression, key-schema mismatch) — retrying can never fix it. Log every one at ERROR,
 * at the point of failure, with the exact command params and the full SDK error, so the
 * failing expression is identifiable from the log alone instead of only surfacing as a
 * bare message several layers up. The error is rethrown unchanged.
 */
export function attachDynamoValidationErrorLogging(logger: Logger, client: { middlewareStack: DynamoDBDocumentClient["middlewareStack"] } = dynamo): void {
  client.middlewareStack.remove(VALIDATION_ERROR_LOGGER_MIDDLEWARE);
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (e) {
        if (e instanceof Error && e.name === "ValidationException") {
          logger.error(`DynamoDB ${context.commandName ?? "command"} rejected with ValidationException: ${e.message}`, {
            code: "dynamodb.validation_exception",
            commandName: context.commandName,
            params: args.input,
            error: e,
          });
        }
        throw e;
      }
    },
    { step: "initialize", name: VALIDATION_ERROR_LOGGER_MIDDLEWARE, priority: "high" },
  );
}


export function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString("base64url");
}

export function decodeCursor(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8")) as Record<string, unknown>;
}
