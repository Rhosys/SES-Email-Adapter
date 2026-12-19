import { describe, it, expect } from "vitest";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { attachDynamoValidationErrorLogging } from "../../src/database/shared.js";
import { createMockLogger } from "../helpers/mock-logger.js";

function makeClient(error: Error): DynamoDBDocumentClient {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "eu-central-1", credentials: { accessKeyId: "x", secretAccessKey: "x" } }));
  // Short-circuit the network: fail every request at the serialize step with the given error.
  client.middlewareStack.add(() => () => Promise.reject(error), { step: "serialize", name: "fail", priority: "low" });
  return client;
}

const input = { TableName: "t", IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :pk AND gsi1sk = :sk", ExpressionAttributeValues: { ":pk": "p", ":sk": ["sgn-1"] } };

describe("attachDynamoValidationErrorLogging", () => {
  it("logs a ValidationException at ERROR with the command params and full error, then rethrows", async () => {
    const error = Object.assign(new Error("One or more parameter values were invalid: Condition parameter type does not match schema type"), { name: "ValidationException" });
    const client = makeClient(error);
    const logger = createMockLogger();
    attachDynamoValidationErrorLogging(logger, client);

    await expect(client.send(new QueryCommand(input))).rejects.toBe(error);

    const log = logger.calls.find(c => (c.context as Record<string, unknown>)?.code === "dynamodb.validation_exception");
    expect(log?.method).toBe("error");
    const ctx = log!.context as Record<string, unknown>;
    expect(ctx.commandName).toBe("QueryCommand");
    expect(ctx.error).toBe(error);
    expect(JSON.stringify(ctx.params)).toContain("sgn-1");
    expect(JSON.stringify(ctx.params)).toContain("gsi1sk = :sk");
  });

  it("does not log other errors", async () => {
    const error = Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" });
    const client = makeClient(error);
    const logger = createMockLogger();
    attachDynamoValidationErrorLogging(logger, client);

    await expect(client.send(new QueryCommand(input))).rejects.toBe(error);
    expect(logger.calls.some(c => (c.context as Record<string, unknown>)?.code === "dynamodb.validation_exception")).toBe(false);
  });
});
