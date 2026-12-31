import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, UpdateCommand, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ResourceDatabase } from "../../src/resource/resource-database.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

describe("ResourceDatabase.saveResource", () => {
  let db: ResourceDatabase;

  beforeEach(() => {
    ddbMock.reset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-06-15T10:30:00.000Z"));
    db = new ResourceDatabase();
  });

  afterEach(() => {
    vi.useRealTimers();
    ddbMock.restore();
  });

  it("writes to a deterministic key (THREAD#threadId / workflow#resourceKey) — no read-before-write", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    const calls = ddbMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]!.args[0].input;
    expect(input.Key).toEqual({ pk: "ACCT#acct-1#THREAD#thr-001", sk: "package#123-456" });
  });

  it("status/gsi1pk are if_not_exists-guarded — only apply on first creation", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toContain("#status = if_not_exists(#status, :defaultStatus)");
    expect(input.UpdateExpression).toContain("gsi1pk = if_not_exists(gsi1pk, :defaultGsi1pk)");
    expect(input.ExpressionAttributeValues![":defaultStatus"]).toBe("active");
    expect(input.ExpressionAttributeValues![":defaultGsi1pk"]).toBe("ACCT#acct-1#STATUS#active");
  });

  it("creates the resource with the given initialStatus", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      accountId: "acct-1", threadId: "thr-001", workflow: "events", initialStatus: "suggested",
      resourceKey: "Concert", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":defaultStatus"]).toBe("suggested");
    expect(input.ExpressionAttributeValues![":defaultGsi1pk"]).toBe("ACCT#acct-1#STATUS#suggested");
  });

  it("never touches resolvedAt — that's owned entirely by setResourceStatus", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).not.toContain("resolvedAt");
  });

  it("gsi1sk is the expectedResolutionDate, enabling a native date-range query", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "events",
      resourceKey: "TIX-1", expectedResolutionDate: "2024-08-01T20:00:00Z",
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":erd"]).toBe("2024-08-01T20:00:00Z");
    expect(input.UpdateExpression).toContain("gsi1sk = :erd");
  });

  it("sets ttl when provided, omits it when undefined", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z", ttl: 1735689600,
    });
    let input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":ttl"]).toBe(1735689600);
    expect(input.UpdateExpression).toContain("#ttl = :ttl");

    ddbMock.resetHistory();
    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });
    input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":ttl"]).toBeUndefined();
    expect(input.UpdateExpression).not.toContain("#ttl");
  });

  it("appends assets via list_append when provided", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    const assets = [{
      type: "qr_code" as const, label: "Event entry", rawValue: "https://example.com/ticket/123",
      sourceSignalId: "sgn-001", extractedAt: "2024-06-15T10:30:00.000Z",
    }];

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "events",
      resourceKey: "TIX-1", expectedResolutionDate: "2024-08-01T20:00:00Z", assets,
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toContain("assets = list_append(if_not_exists(assets, :emptyList), :newAssets)");
    expect(input.ExpressionAttributeValues![":emptyList"]).toEqual([]);
    expect(input.ExpressionAttributeValues![":newAssets"]).toEqual(assets);
  });

  it("omits list_append when assets is undefined", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z",
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).not.toContain("list_append");
    expect(input.ExpressionAttributeValues![":newAssets"]).toBeUndefined();
  });

  it("omits list_append when assets is an empty array", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "package",
      resourceKey: "123-456", expectedResolutionDate: "2024-07-01T00:00:00Z", assets: [],
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).not.toContain("list_append");
    expect(input.ExpressionAttributeValues![":newAssets"]).toBeUndefined();
  });

  it("includes s3Key on pkpass assets for Apple Wallet export", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    const assets = [{
      type: "pkpass" as const, label: "Boarding pass", rawValue: "M1DOE/JOHN...",
      sourceSignalId: "sgn-002", s3Key: "content/accounts/acct-1/extracted/sgn-002/0",
      extractedAt: "2024-06-15T10:30:00.000Z",
    }];

    await db.saveResource({
      initialStatus: "active",
      accountId: "acct-1", threadId: "thr-001", workflow: "travel",
      resourceKey: "UA123", expectedResolutionDate: "2024-08-01T00:00:00Z", assets,
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":newAssets"]![0].s3Key).toBe("content/accounts/acct-1/extracted/sgn-002/0");
  });
});

describe("ResourceDatabase.setResourceStatus", () => {
  let db: ResourceDatabase;

  beforeEach(() => {
    ddbMock.reset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-06-15T10:30:00.000Z"));
    db = new ResourceDatabase();
  });

  afterEach(() => {
    vi.useRealTimers();
    ddbMock.restore();
  });

  it("unconditionally sets status + gsi1pk, no if_not_exists guard — always wins", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "complete");

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.Key).toEqual({ pk: "ACCT#acct-1#THREAD#thr-001", sk: "package#123-456" });
    expect(input.UpdateExpression).toContain("#status = :status");
    expect(input.UpdateExpression).not.toContain("if_not_exists");
    expect(input.ExpressionAttributeValues![":status"]).toBe("complete");
    expect(input.ExpressionAttributeValues![":gsi1pk"]).toBe("ACCT#acct-1#STATUS#complete");
  });

  it("gsi1pk is scoped by accountId+status only — same value regardless of the resource's workflow", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.setResourceStatus("acct-1", "thr-001", "events#TIX-1", "active");

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues![":gsi1pk"]).toBe("ACCT#acct-1#STATUS#active");
  });

  it("setting complete sets resolvedAt", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "complete");

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toContain("resolvedAt = :now");
    expect(input.UpdateExpression).not.toContain("REMOVE resolvedAt");
  });

  it("setting active removes resolvedAt (reopen)", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "active");

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toContain("REMOVE resolvedAt");
    expect(input.UpdateExpression).not.toContain("resolvedAt = :now");
  });

  it("guards the write with attribute_exists(pk) — never recreates a deleted row", async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: {} });

    await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "complete");

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.ConditionExpression).toBe("attribute_exists(pk)");
  });

  it("returns ok(null) — not an error — when the conditional check fails (row is gone)", async () => {
    const conditionalCheckFailed = Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
    ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed);

    const result = await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "complete");

    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value).toBeNull();
  });

  it("still returns a DbError for any other failure", async () => {
    ddbMock.on(UpdateCommand).rejects(new Error("ProvisionedThroughputExceededException"));

    const result = await db.setResourceStatus("acct-1", "thr-001", "package#123-456", "complete");

    expect(result.isErr()).toBe(true);
  });
});

describe("ResourceDatabase.getResource", () => {
  let db: ResourceDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ResourceDatabase();
  });

  it("does a direct GetItem keyed by accountId/threadId/sk — no query", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { accountId: "acct-1", threadId: "thr-001" } });

    const result = await db.getResource("acct-1", "thr-001", "package#123-456");

    expect(result.isOk()).toBe(true);
    const calls = ddbMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input.Key).toEqual({ pk: "ACCT#acct-1#THREAD#thr-001", sk: "package#123-456" });
  });

  it("returns null when the item does not exist", async () => {
    ddbMock.on(GetCommand).resolves({});
    const result = await db.getResource("acct-1", "thr-001", "package#123-456");
    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value).toBeNull();
  });
});

describe("ResourceDatabase.listResources", () => {
  let db: ResourceDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ResourceDatabase();
  });

  it("queries gsi1 scoped to accountId+status only — spans every workflow, no date range by default", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await db.listResources("acct-1", "active", {});

    const calls = ddbMock.commandCalls(QueryCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]!.args[0].input;
    expect(input.IndexName).toBe("gsi1");
    expect(input.KeyConditionExpression).toBe("gsi1pk = :pk");
    expect(input.ExpressionAttributeValues).toEqual({ ":pk": "ACCT#acct-1#STATUS#active" });
  });

  it("adds a native gsi1sk BETWEEN range condition when dateFrom/dateTo are given", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await db.listResources("acct-1", "active", { dateFrom: "2024-07-01", dateTo: "2024-07-04" });

    const input = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(input.KeyConditionExpression).toBe("gsi1pk = :pk AND gsi1sk BETWEEN :from AND :to");
    expect(input.ExpressionAttributeValues).toEqual({
      ":pk": "ACCT#acct-1#STATUS#active",
      ":from": "2024-07-01",
      ":to": "2024-07-04",
    });
  });
});
