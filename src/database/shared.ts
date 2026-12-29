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


type Gsi1Key = { pk: string; sk: string; gsi1pk: string; gsi1sk: string };

/** The position of a row in gsi1, as an ExclusiveStartKey: a query given it starts at the row after. */
export function gsi1Key(row: Record<string, unknown>): Gsi1Key {
  const { pk, sk, gsi1pk, gsi1sk } = row as Gsi1Key;
  return { pk, sk, gsi1pk, gsi1sk };
}

/**
 * Cuts one page out of the rows of a gsi1 query that asked for `limit + 1`. The extra row only shows
 * that there is a next page. DynamoDB starts AFTER the key it is given, so the cursor is the last row
 * returned here; LastEvaluatedKey is the extra row, and starting after that would skip it. DynamoDB
 * can also stop early (1 MB read), in which case only LastEvaluatedKey says there is more.
 */
export function takeGsi1Page(rows: Array<Record<string, unknown>>, limit: number, lastEvaluatedKey: Record<string, unknown> | undefined): { rows: Array<Record<string, unknown>>; nextCursor?: string } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const hasMore = rows.length > limit || !!lastEvaluatedKey;
  return { rows: page, ...(last && hasMore ? { nextCursor: encodeCursor(gsi1Key(last)) } : {}) };
}

export function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString("base64url");
}

export function decodeCursor(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8")) as Record<string, unknown>;
}
