import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { buildCalendarSignalLookupId } from "../../src/processor/calendar/signal-lookup.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Signal } from "../../src/types/index.js";
import type { CalendarEventData } from "../../src/types/calendar.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

// ---------------------------------------------------------------------------
// Every calendar event signal of one meeting is an item in the meeting's partition
// (pk = signalLookupId, sk = {sequence}#{METHOD}#~). Two messages with the same SEQUENCE and METHOD
// share an item: the later DTSTAMP is kept. Nothing is read or carried from other items.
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

  it("writes the item at {sequence}#{METHOD}#~ in the meeting's partition, on the message's thread", async () => {
    ddbMock.on(PutCommand).resolves({});

    const result = await db.saveCalendarEventSignal(calendarEvent());

    expect(result.isOk()).toBe(true);
    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000001#REQUEST#~", gsi1pk: "ACCT#acct-1#ARC#thr-1", gsi1sk: "sgn-cal-2" });
  });

  it("reads nothing before writing: no RSVP or other data is carried from the meeting's other items", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent());

    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("writes exactly the incoming message's data: an rsvpResponse on the incoming calendar event signal is not written", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { rsvpResponse: RSVP } }));

    expect((putInput().Item?.["data"] as { rsvpResponse?: unknown }).rsvpResponse).toBeUndefined();
  });

  it("with a DTSTAMP, replaces a stored item only when the stored one has no DTSTAMP or an earlier one", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { dtstamp: "2025-03-16T08:00:00.000Z" } }));

    expect(putInput()).toMatchObject({
      ConditionExpression: "attribute_not_exists(pk) OR attribute_not_exists(#data.dtstamp) OR #data.dtstamp < :dtstamp",
      ExpressionAttributeNames: { "#data": "data" },
      ExpressionAttributeValues: { ":dtstamp": "2025-03-16T08:00:00.000Z" },
    });
  });

  it("without a DTSTAMP, never replaces a stored item", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent());

    expect(putInput().ConditionExpression).toBe("attribute_not_exists(pk)");
    expect(putInput().ExpressionAttributeValues).toBeUndefined();
  });

  it("when the stored item is kept (same or later DTSTAMP, or a redelivery), succeeds without retrying", async () => {
    ddbMock.on(PutCommand).rejects(conditionalCheckFailed());

    const result = await db.saveCalendarEventSignal(calendarEvent({ data: { dtstamp: "2025-03-16T08:00:00.000Z" } }));

    expect(result.isOk()).toBe(true);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  it("returns the error for any other DynamoDB failure", async () => {
    ddbMock.on(PutCommand).rejects(new Error("throttled"));

    const result = await db.saveCalendarEventSignal(calendarEvent());

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });

  it.each([
    { label: "an update with a higher sequence", data: { sequence: 2 }, sk: "000002#REQUEST#~" },
    { label: "a CANCEL at the same sequence as the REQUEST", data: { method: "CANCEL" }, sk: "000001#CANCEL#~" },
    { label: "a PUBLISH", data: { method: "PUBLISH", sequence: 0 }, sk: "000000#PUBLISH#~" },
  ] as const)("stores $label as its own item in the same partition", async ({ data, sk }) => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data }));

    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk });
  });

  it("keeps the partition when the same meeting is matched to a different thread", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ threadId: "thr-2" }));

    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, gsi1pk: "ACCT#acct-1#ARC#thr-2" });
  });
});

// ---------------------------------------------------------------------------
// The case in question: the user has answered 000001#REQUEST#~ (its rsvpResponse copy is on the
// stored item), then a same-sequence REQUEST with a later DTSTAMP arrives. DynamoDB PutItem
// "completely replaces the existing item" (PutItem API reference), so whatever the Put sends is
// the whole stored item afterwards.
// ---------------------------------------------------------------------------

describe("ThreadDatabase.saveCalendarEventSignal — a later same-sequence REQUEST after the user answered", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  it("sends a Put allowed to replace the answered item, at the answered item's key", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { dtstamp: "2025-03-16T08:00:00.000Z" } }));

    expect(putInput().Item).toMatchObject({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000001#REQUEST#~" });
    expect(putInput().ConditionExpression).toContain("#data.dtstamp < :dtstamp");
  });

  it("the replacing Put carries no rsvpResponse, so the answered item's copy is gone after the write", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { dtstamp: "2025-03-16T08:00:00.000Z" } }));

    expect(putInput().Item?.["data"]).not.toHaveProperty("rsvpResponse");
  });

  it("the RSVP item at {sequence}#{METHOD}#RSVP is not touched by the write", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.saveCalendarEventSignal(calendarEvent({ data: { dtstamp: "2025-03-16T08:00:00.000Z" } }));

    const writes = ddbMock.calls().map(c => c.args[0].input as { Item?: { sk?: string }; Key?: { sk?: string } });
    expect(writes.map(w => w.Item?.sk ?? w.Key?.sk)).toEqual(["000001#REQUEST#~"]);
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
    expect(update.Key).toEqual({ pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000003#REQUEST#~" });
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
      .resolvesOnce({ Items: [first], LastEvaluatedKey: { pk: "p", sk: "000000#REQUEST#~" } })
      .resolvesOnce({ Items: [second] });

    const result = await db.listCalendarEventSignals("acct-1", LOOKUP_ID);

    expect(result._unsafeUnwrap().map(s => s.id)).toEqual(["sgn-a", "sgn-b"]);
    const queries = ddbMock.commandCalls(QueryCommand).map(c => c.args[0].input);
    expect(queries[0]).toMatchObject({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `ACCT#acct-1#SIG#${LOOKUP_ID}` } });
    expect(queries[1]).toMatchObject({ ExclusiveStartKey: { pk: "p", sk: "000000#REQUEST#~" } });
  });

  it("returns the error when the query fails", async () => {
    ddbMock.on(QueryCommand).rejects(new Error("throttled"));

    const result = await db.listCalendarEventSignals("acct-1", LOOKUP_ID);

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });
});
