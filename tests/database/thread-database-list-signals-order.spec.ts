import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { generateId } from "../../src/utils/id.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

describe("thread signal list order", () => {
  beforeEach(() => ddbMock.reset());
  afterEach(() => vi.useRealTimers());

  it("a signal id created later sorts after one created earlier, so gsi1sk (the id) orders by creation time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const earlier = generateId("sgn-");
    vi.setSystemTime(new Date("2026-01-01T00:00:01Z"));
    const later = generateId("sgn-");

    expect([later, earlier].sort()).toEqual([earlier, later]);
  });

  it("listSignals reads the thread newest first, a page at a time", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await new ThreadDatabase(createMockLogger()).listSignals("acct-1", "thr-1", { limit: 50 });

    expect(ddbMock.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :pk",
      ScanIndexForward: false,
      Limit: 51,
    });
  });
});

describe("thread signal hydration", () => {
  beforeEach(() => ddbMock.reset());

  it("a stored signal with no threadId attribute reads as threadId: null", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ id: "sgn-old", signalLookupId: "sgn-old", accountId: "acct-1", type: "deliverability", labels: [] }] });

    const result = await new ThreadDatabase(createMockLogger()).listSignals("acct-1", "thr-1", { limit: 100 });

    expect(result._unsafeUnwrap().items[0]!.threadId).toBeNull();
  });
});
