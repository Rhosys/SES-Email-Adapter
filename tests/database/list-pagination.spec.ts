import { describe, it, expect, beforeEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { QueryCommandInput } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { AuditDatabase } from "../../src/database/audit-database.js";
import { ResourceDatabase } from "../../src/resource/resource-database.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Page } from "../../src/types/index.js";
import type { DbError, Result } from "../../src/errors.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

type Row = { pk: string; sk: string; gsi1pk: string; gsi1sk: string } & Record<string, unknown>;

/**
 * Answers gsi1 queries as DynamoDB does: rows ordered by gsi1sk, reading starts strictly AFTER
 * ExclusiveStartKey, and LastEvaluatedKey is the key of the last row read — not of the next row.
 */
function serveFromGsi1(rows: Row[], maxRowsPerQuery = Infinity) {
  ddbMock.on(QueryCommand).callsFake((input: QueryCommandInput) => {
    const values = input.ExpressionAttributeValues as Record<string, string>;
    const direction = input.ScanIndexForward === false ? -1 : 1;
    const position = (r: Row) => `${r.gsi1sk}|${r.pk}|${r.sk}`;
    const compare = (a: Row, b: Row) => (position(a) < position(b) ? -1 : position(a) > position(b) ? 1 : 0) * direction;
    const start = input.ExclusiveStartKey as Row | undefined;
    const prefix = values[":prefix"] ?? "";
    if (start && !(start.gsi1pk === values[":pk"] && start.gsi1sk.startsWith(prefix))) {
      const e = new Error("The provided starting key is outside query boundaries based on provided conditions");
      e.name = "ValidationException";
      throw e;
    }
    const matching = rows
      .filter(r => r.gsi1pk === values[":pk"] && r.gsi1sk.startsWith(prefix))
      .sort(compare)
      .filter(r => !start || compare(r, start) > 0);
    const max = Math.min(input.Limit ?? Infinity, maxRowsPerQuery);
    const read = matching.slice(0, max);
    const last = read.at(-1);
    return {
      Items: read,
      ...(last && read.length === max ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk, gsi1pk: last.gsi1pk, gsi1sk: last.gsi1sk } } : {}),
    };
  });
}

async function readAllPages<T>(list: (cursor?: string) => Promise<Result<Page<T>, DbError>>): Promise<T[][]> {
  const pages: T[][] = [];
  let cursor: string | undefined;
  do {
    const page = (await list(cursor))._unsafeUnwrap();
    pages.push(page.items);
    cursor = page.nextCursor;
  } while (cursor && pages.length < 50);
  return pages;
}

const minute = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
const id = (prefix: string, i: number) => `${prefix}-${String(i).padStart(3, "0")}`;

function threadRow(i: number, status = "active", overrides: Record<string, unknown> = {}): Row {
  const lastSignalAt = (overrides.lastSignalAt as string | undefined) ?? minute(i);
  return {
    pk: `ACCT#acct-1#THREAD#${id("thr", i)}`, sk: "#", gsi1pk: "ACCT#acct-1", gsi1sk: `LASTACT#${status}#${lastSignalAt}#${id("thr", i)}`,
    id: id("thr", i), threadId: id("thr", i), accountId: "acct-1", status, lastSignalAt, labels: [], workflow: "conversation",
    sender: { address: "a@example.com" }, ...overrides,
  };
}

const newestFirst = (count: number) => Array.from({ length: count }, (_, i) => id("thr", count - 1 - i));

describe("paged lists return every row exactly once, in order", () => {
  beforeEach(() => ddbMock.reset());

  const threads = new ThreadDatabase(createMockLogger());
  const listThreads = (params: Record<string, unknown>) => (cursor?: string) =>
    threads.listThreads("acct-1", { ...params, ...(cursor ? { cursor } : {}) });
  const ids = (pages: Array<Array<{ id: string }>>) => pages.flat().map(t => t.id);

  it("threads of one status", async () => {
    serveFromGsi1(Array.from({ length: 12 }, (_, i) => threadRow(i)));

    const pages = await readAllPages(listThreads({ status: "active", limit: 5 }));

    expect(ids(pages)).toEqual(newestFirst(12));
    expect(pages.map(p => p.length)).toEqual([5, 5, 2]);
  });

  it("a list that exactly fills its pages has no extra empty page", async () => {
    serveFromGsi1(Array.from({ length: 10 }, (_, i) => threadRow(i)));

    const pages = await readAllPages(listThreads({ status: "active", limit: 5 }));

    expect(pages.map(p => p.length)).toEqual([5, 5]);
  });

  it("threads of every status, merged newest first", async () => {
    // Uneven runs per status, so a page can hold none of one status
    const statuses = ["active", "archived", "active", "active", "active", "active", "active", "archived", "deleted", "archived", "archived", "active"];
    serveFromGsi1(statuses.map((status, i) => threadRow(i, status)));

    const pages = await readAllPages(listThreads({ limit: 3 }));

    expect(ids(pages)).toEqual(newestFirst(12));
    expect(pages.map(p => p.length)).toEqual([3, 3, 3, 3]);
  });

  it("filtered threads, when matches are spread over several pages", async () => {
    serveFromGsi1(Array.from({ length: 12 }, (_, i) => threadRow(i, "active", { labels: i % 6 === 0 ? ["work"] : [] })));

    const pages = await readAllPages(listThreads({ status: "active", label: "work", limit: 5 }));

    expect(ids(pages)).toEqual(["thr-006", "thr-000"]);
  });

  it("stops before threads with a placeholder lastSignalAt", async () => {
    const placeholder = "1970-01-01T00:00:00.000Z";
    serveFromGsi1([threadRow(9), threadRow(8), ...Array.from({ length: 4 }, (_, i) => threadRow(i, "active", { lastSignalAt: placeholder }))]);

    const pages = await readAllPages(listThreads({ status: "active", limit: 2 }));

    expect(pages.map(p => p.map(t => t.id))).toEqual([["thr-009", "thr-008"]]);
  });

  it("continues when DynamoDB returns fewer rows than asked for because of its 1 MB read limit", async () => {
    serveFromGsi1(Array.from({ length: 7 }, (_, i) => threadRow(i)), 3);

    const pages = await readAllPages(listThreads({ status: "active", limit: 5 }));

    expect(ids(pages)).toEqual(newestFirst(7));
  });

  it("signals of a thread, and quarantined signals", async () => {
    const signalRow = (gsi1pk: string) => (_: unknown, i: number): Row => ({
      pk: `ACCT#acct-1#SIGNAL#${i}`, sk: "#", gsi1pk, gsi1sk: id("sgn", i), id: id("sgn", i), signalLookupId: id("sgn", i),
      accountId: "acct-1", threadId: null, type: "deliverability", labels: [],
    });
    const expected = Array.from({ length: 12 }, (_, i) => id("sgn", 11 - i));

    serveFromGsi1(Array.from({ length: 12 }, signalRow("ACCT#acct-1#QUARANTINED")));
    const quarantined = await readAllPages(cursor => threads.listPreThreadSignals("acct-1", "quarantined", { limit: 5, ...(cursor ? { cursor } : {}) }));
    expect(ids(quarantined)).toEqual(expected);

    // The thread partition key is private to ThreadDatabase: take it from the query it sends
    ddbMock.reset();
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    await threads.listSignals("acct-1", "thr-1", {});
    const threadPartition = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input.ExpressionAttributeValues![":pk"] as string;
    ddbMock.reset();
    serveFromGsi1(Array.from({ length: 12 }, signalRow(threadPartition)));
    const signals = await readAllPages(cursor => threads.listSignals("acct-1", "thr-1", { limit: 5, ...(cursor ? { cursor } : {}) }));
    expect(ids(signals)).toEqual(expected);
  });

  it("audit events", async () => {
    serveFromGsi1(Array.from({ length: 12 }, (_, i) => ({
      pk: "AUDIT#acct-1", sk: `rule#r#${minute(i)}#${id("aud", i)}`, gsi1pk: "AUDIT#acct-1", gsi1sk: `${minute(i)}#${id("aud", i)}`, eventId: id("aud", i),
    })));

    const pages = await readAllPages(cursor => new AuditDatabase().listAuditEvents("acct-1", { limit: 5, ...(cursor ? { cursor } : {}) }));

    expect(pages.flat().map(e => e.eventId)).toEqual(Array.from({ length: 12 }, (_, i) => id("aud", 11 - i)));
  });

  it("resources", async () => {
    serveFromGsi1(Array.from({ length: 12 }, (_, i) => ({
      pk: `ACCT#acct-1#THREAD#${id("thr", i)}`, sk: "package#x", gsi1pk: "ACCT#acct-1#STATUS#active", gsi1sk: minute(i), resourceKey: id("res", i),
    })));

    const pages = await readAllPages(cursor => new ResourceDatabase().listResources("acct-1", "active", { limit: 5, ...(cursor ? { cursor } : {}) }));

    expect(pages.flat().map(r => r.resourceKey)).toEqual(Array.from({ length: 12 }, (_, i) => id("res", i)));
  });
});
