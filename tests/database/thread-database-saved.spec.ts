import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { AnySignal, Thread } from "../../src/types/index.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr-1",
    accountId: "acct-1",
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "s",
    lastSignalAt: "2026-05-01T00:00:00Z",
    createdAt: "2026-05-01T00:00:00Z",
    updatedAt: "2026-05-01T00:00:00Z",
    retentionDuration: "P1Y",
    sender: { address: "a@example.com" },
    recipientAddress: "me@example.com",
    subject: "hi",
    ...overrides,
  };
}

function signal(overrides: Record<string, unknown> = {}): AnySignal {
  return {
    id: "sgn-1",
    signalLookupId: "ses-1",
    threadId: "thr-1",
    accountId: "acct-1",
    source: "email",
    type: "email",
    status: "active",
    labels: [],
    createdAt: "2026-05-01T00:00:00Z",
    retentionDuration: "P1Y",
    data: {},
    ...overrides,
  } as unknown as AnySignal;
}

function conditionalCheckFailed(): Error {
  const e = new Error("The conditional request failed");
  e.name = "ConditionalCheckFailedException";
  return e;
}

describe("ThreadDatabase saved state", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  describe("write boundary", () => {
    it("derives a ttl for an unsaved signal", async () => {
      ddbMock.on(PutCommand).resolves({});

      await db.saveSignal(signal());

      const item = ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item!;
      expect(item["ttl"]).toBe(Math.floor(Date.parse("2026-05-01T00:00:00Z") / 1000) + 365 * 24 * 60 * 60);
    });

    it("omits the ttl for a saved signal even though it still has a retentionDuration", async () => {
      ddbMock.on(PutCommand).resolves({});

      await db.saveSignal(signal({ saved: true }));

      const item = ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item!;
      expect(item["ttl"]).toBeUndefined();
      expect(item["saved"]).toBe(true);
      expect(item["retentionDuration"]).toBe("P1Y");
    });

    it("omits the ttl for a saved thread", async () => {
      ddbMock.on(PutCommand).resolves({});

      await db.saveThread(thread({ saved: true }));

      const item = ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item!;
      expect(item["ttl"]).toBeUndefined();
      expect(item["saved"]).toBe(true);
    });

    it("still derives a ttl for an unsaved thread", async () => {
      ddbMock.on(PutCommand).resolves({});

      await db.saveThread(thread());

      expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item!["ttl"]).toBeDefined();
    });
  });

  describe.each([
    ["setThreadSavedState", (d: ThreadDatabase, u: Parameters<ThreadDatabase["setThreadSavedState"]>[2]) => d.setThreadSavedState("acct-1", "thr-1", u)],
    ["setSignalSavedState", (d: ThreadDatabase, u: Parameters<ThreadDatabase["setSignalSavedState"]>[2]) => d.setSignalSavedState("acct-1", "ses-1", u)],
  ])("%s", (_name, apply) => {
    const lastInput = () => ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;

    it("save sets the flag and removes the ttl", async () => {
      ddbMock.on(UpdateCommand).resolves({});

      const result = await apply(db, { saved: true });

      expect(result.isOk()).toBe(true);
      expect(lastInput().UpdateExpression).toBe("SET saved = :saved REMOVE #ttl");
      expect(lastInput().ExpressionAttributeValues).toEqual({ ":saved": true });
      expect(lastInput().ConditionExpression).toBe("attribute_exists(pk)");
    });

    it("unsave with a finite retention restores the duration and ttl and removes the flag", async () => {
      ddbMock.on(UpdateCommand).resolves({});

      await apply(db, { saved: false, retention: { retentionDuration: "P1Y", ttl: 1_800_000_000 } });

      expect(lastInput().UpdateExpression).toBe("SET retentionDuration = :rd, #ttl = :ttl REMOVE saved");
      expect(lastInput().ExpressionAttributeValues).toEqual({ ":rd": "P1Y", ":ttl": 1_800_000_000 });
    });

    it("unsave with an infinite retention restores the duration and leaves no ttl", async () => {
      ddbMock.on(UpdateCommand).resolves({});

      await apply(db, { saved: false, retention: { retentionDuration: "Infinity", ttl: undefined } });

      expect(lastInput().UpdateExpression).toBe("SET retentionDuration = :rd REMOVE saved, #ttl");
      expect(lastInput().ExpressionAttributeValues).toEqual({ ":rd": "Infinity" });
    });

    it("unsave without retention only clears the flag", async () => {
      ddbMock.on(UpdateCommand).resolves({});

      await apply(db, { saved: false });

      expect(lastInput().UpdateExpression).toBe("REMOVE saved");
      expect(lastInput().ExpressionAttributeValues).toBeUndefined();
    });

    it("treats a vanished item as a no-op instead of vivifying it", async () => {
      ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed());

      const result = await apply(db, { saved: true });

      expect(result.isOk()).toBe(true);
    });

    it("surfaces any other failure", async () => {
      ddbMock.on(UpdateCommand).rejects(new Error("throttled"));

      const result = await apply(db, { saved: true });

      expect(result.isErr()).toBe(true);
    });
  });

  describe("setThreadTtlFallback", () => {
    it("never gives a saved thread a sweep ttl", async () => {
      ddbMock.on(UpdateCommand).resolves({});

      await db.setThreadTtlFallback("acct-1", "thr-1", 1_900_000_000);

      expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input.ConditionExpression).toBe("attribute_exists(pk) AND attribute_not_exists(saved)");
    });
  });

  describe("listAllThreadSignals", () => {
    it("follows DynamoDB pagination to the end instead of stopping at one page", async () => {
      const lastKey = { pk: "p", sk: "#", gsi1pk: "g", gsi1sk: "sgn-2" };
      ddbMock.on(QueryCommand)
        .resolvesOnce({ Items: [signal({ id: "sgn-1" }), signal({ id: "sgn-2" })], LastEvaluatedKey: lastKey })
        .resolvesOnce({ Items: [signal({ id: "sgn-3" })] });

      const result = await db.listAllThreadSignals("acct-1", "thr-1");

      expect(result._unsafeUnwrap().map(s => s.id)).toEqual(["sgn-1", "sgn-2", "sgn-3"]);
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.args[0].input.ExclusiveStartKey).toBeUndefined();
      expect(calls[1]!.args[0].input.ExclusiveStartKey).toEqual(lastKey);
      expect(calls[0]!.args[0].input.ExpressionAttributeValues).toEqual({ ":pk": "ACCT#acct-1#ARC#thr-1" });
    });

    it("returns the error when a page fails", async () => {
      ddbMock.on(QueryCommand).rejects(new Error("throttled"));

      const result = await db.listAllThreadSignals("acct-1", "thr-1");

      expect(result.isErr()).toBe(true);
    });
  });
});
