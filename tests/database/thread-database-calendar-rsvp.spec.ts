import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { buildCalendarSignalLookupId } from "../../src/processor/calendar/signal-lookup.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Signal } from "../../src/types/index.js";
import type { CalendarEventData } from "../../src/types/calendar.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

// ---------------------------------------------------------------------------
// Every calendar event signal of one meeting is its own item in the meeting's partition
// (pk = signalLookupId, sk = {sequence}#{method}) and is never overwritten. The RSVP is carried
// from the latest item in the partition to each new one.
// ---------------------------------------------------------------------------

const RSVP = { decision: "accepted" as const, respondedAt: "2025-03-15T11:00:00Z" };
const LOOKUP_ID = buildCalendarSignalLookupId({ from: "alice@example.com", organizer: "alice@example.com", veventUid: "uid-1" });

function calendarEvent(overrides: { id?: string; threadId?: string; signalLookupId?: string; data?: Partial<CalendarEventData> } = {}): Signal<CalendarEventData> {
  return {
    id: overrides.id ?? "sgn-cal-2",
    signalLookupId: overrides.signalLookupId ?? LOOKUP_ID,
    threadId: overrides.threadId ?? "thr-1",
    accountId: "acct-1",
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: "2025-03-16T09:00:00Z",
    data: {
      title: "Standup (moved)",
      startTime: "2025-03-20T10:00:00Z",
      organizer: "alice@example.com",
      attendees: [],
      veventUid: "uid-1",
      originalVeventUid: "uid-1",
      method: "REQUEST",
      sequence: 1,
      linkedSignalId: "sgn-email-2",
      ...overrides.data,
    },
  };
}

function conditionalCheckFailed(): Error {
  const e = new Error("The conditional request failed");
  e.name = "ConditionalCheckFailedException";
  return e;
}

function putInput() {
  return ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
}

describe("ThreadDatabase.saveCalendarEventSignal", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  it("writes a new item keyed by the meeting and its sequence and method, only if none exists", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});

    const result = await db.saveCalendarEventSignal(calendarEvent());

    expect(result.isOk()).toBe(true);
    expect(putInput()).toMatchObject({
      Item: { pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000001#REQUEST", gsi1pk: "ACCT#acct-1#ARC#thr-1", gsi1sk: "sgn-cal-2" },
      ConditionExpression: "attribute_not_exists(pk)",
    });
  });

  it("reads the latest item of the meeting's partition to carry the RSVP", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent());

    expect(ddbMock.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `ACCT#acct-1#SIG#${LOOKUP_ID}` },
      ScanIndexForward: false,
      Limit: 1,
    });
  });

  it("carries the RSVP from the latest existing item onto the new one", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ sk: "000000#REQUEST", data: { title: "Standup", rsvpResponse: RSVP } }] });
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent());

    expect(putInput().Item?.["data"]).toMatchObject({ title: "Standup (moved)", rsvpResponse: RSVP });
  });

  it("writes no RSVP for the first message about a meeting", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { rsvpResponse: RSVP } }));

    expect((putInput().Item?.["data"] as { rsvpResponse?: unknown }).rsvpResponse).toBeUndefined();
  });

  it("treats an item already stored at the same key as success (redelivery is a no-op)", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).rejects(conditionalCheckFailed());

    const result = await db.saveCalendarEventSignal(calendarEvent());

    expect(result.isOk()).toBe(true);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  it("returns the error for any other DynamoDB failure", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).rejects(new Error("throttled"));

    const result = await db.saveCalendarEventSignal(calendarEvent());

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });

  it.each([
    { label: "an update with a higher sequence", data: { sequence: 2 }, sk: "000002#REQUEST" },
    { label: "a CANCEL at the same sequence as the REQUEST", data: { method: "CANCEL" }, sk: "000001#CANCEL" },
    { label: "a PUBLISH", data: { method: "PUBLISH", sequence: 0 }, sk: "000000#PUBLISH" },
  ])("stores $label as its own item in the same partition", async ({ data, sk }) => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data }));

    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk });
  });

  it("keeps the partition when the same meeting is matched to a different thread", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ threadId: "thr-2" }));

    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, gsi1pk: "ACCT#acct-1#ARC#thr-2" });
  });
});

describe("ThreadDatabase.setCalendarEventRsvp", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  it("sets the RSVP on the given calendar event signal's item", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    const result = await db.setCalendarEventRsvp("acct-1", calendarEvent({ data: { sequence: 3, method: "REQUEST" } }), RSVP);

    expect(result._unsafeUnwrap()).toBe(true);
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(update.Key).toEqual({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000003#REQUEST" });
    expect(update.ConditionExpression).toBe("attribute_exists(pk)");
  });

  it("returns false when the item no longer exists", async () => {
    ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed());

    const result = await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);

    expect(result._unsafeUnwrap()).toBe(false);
  });
});

describe("ThreadDatabase.listCalendarEventSignals", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  it("returns every calendar event signal in the meeting's partition, across pages", async () => {
    const first = calendarEvent({ id: "sgn-a", data: { sequence: 0 } });
    const second = calendarEvent({ id: "sgn-b", threadId: "thr-2", data: { sequence: 1 } });
    ddbMock.on(QueryCommand)
      .resolvesOnce({ Items: [first], LastEvaluatedKey: { pk: "p", sk: "000000#REQUEST" } })
      .resolvesOnce({ Items: [second] });

    const result = await db.listCalendarEventSignals("acct-1", LOOKUP_ID);

    expect(result._unsafeUnwrap().map(s => s.id)).toEqual(["sgn-a", "sgn-b"]);
    const queries = ddbMock.commandCalls(QueryCommand).map(c => c.args[0].input);
    expect(queries[0]).toMatchObject({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `ACCT#acct-1#SIG#${LOOKUP_ID}` } });
    expect(queries[1]).toMatchObject({ ExclusiveStartKey: { pk: "p", sk: "000000#REQUEST" } });
  });

  it("returns the error when the query fails", async () => {
    ddbMock.on(QueryCommand).rejects(new Error("throttled"));

    const result = await db.listCalendarEventSignals("acct-1", LOOKUP_ID);

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });
});
