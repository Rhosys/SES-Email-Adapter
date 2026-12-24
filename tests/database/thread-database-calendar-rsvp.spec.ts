import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ThreadDatabase } from "../../src/database/thread-database.js";
import { buildCalendarSignalLookupId } from "../../src/processor/calendar/signal-lookup.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Signal } from "../../src/types/index.js";
import type { CalendarMeetingData } from "../../src/types/calendar.js";
import { buildSignalGsi3pk } from "../../src/processor/message-id.js";
import { validateId } from "../../src/utils/id.js";
import { originalCalendar } from "../helpers/original-calendar.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

// ---------------------------------------------------------------------------
// Every calendar event signal of one meeting is an item in the meeting's partition
// (pk = signalLookupId, sk = {sequence}#{METHOD}#~). Two messages with the same SEQUENCE and METHOD
// share an item: the later DTSTAMP is kept. Nothing is read or carried from other items.
// ---------------------------------------------------------------------------

const RSVP = { decision: "accepted" as const, respondedAt: "2025-03-15T11:00:00Z" };
const LOOKUP_ID = buildCalendarSignalLookupId({ from: "alice@example.com", organizer: "alice@example.com", veventUid: "uid-1" });

function calendarEvent(overrides: { id?: string; threadId?: string; signalLookupId?: string; retentionDuration?: Signal["retentionDuration"]; data?: Partial<CalendarMeetingData> } = {}): Signal<CalendarMeetingData> {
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
    ...(overrides.retentionDuration ? { retentionDuration: overrides.retentionDuration } : {}),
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
      original: originalCalendar(),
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
// The user has answered 000001#REQUEST#~, then a same-sequence REQUEST with a later DTSTAMP arrives. The RSVP is its own item
// (000001#REQUEST#RSVP), so replacing the calendar event signal leaves it in place (RFC 5546
// §3.2.2.2: a same-sequence REQUEST is an update, not a rescheduling).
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

  it("the RSVP item at {sequence}#REQUEST#RSVP is not touched by the write, so the meeting stays answered", async () => {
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

  function rsvpPut() {
    return ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
  }

  it("writes the RSVP as its own calendar event signal at {sequence}#REQUEST#RSVP in the meeting's partition", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent({ data: { sequence: 3 } }), RSVP);

    expect(rsvpPut().Item).toMatchObject({
      pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`,
      sk: "000003#REQUEST#RSVP",
      signalLookupId: LOOKUP_ID,
      type: "calendar_event",
      data: { method: "RSVP", veventUid: "uid-1", sequence: 3, rsvpResponse: RSVP },
    });
  });

  it("gives the RSVP item its own signal id, on the answered calendar event signal's thread and in gsi1", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent({ id: "sgn-winner", threadId: "thr-7" }), RSVP);

    const item = rsvpPut().Item!;
    expect(item["id"]).not.toBe("sgn-winner");
    expect(validateId(item["id"] as string, "sgn-")).toBe(true);
    expect(item).toMatchObject({ threadId: "thr-7", gsi1pk: "ACCT#acct-1#ARC#thr-7", gsi1sk: item["id"] });
  });

  it("carries the answered calendar event signal's RECURRENCE-ID", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent({ data: { recurrenceId: "2025-04-01T10:00:00.000Z" } }), RSVP);

    expect(rsvpPut().Item?.["data"]).toMatchObject({ recurrenceId: "2025-04-01T10:00:00.000Z" });
  });

  it("expires with the meeting: inherits the answered calendar event signal's retention", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent({ retentionDuration: "P1Y" }), RSVP);

    expect(rsvpPut().Item).toMatchObject({ retentionDuration: "P1Y", ttl: expect.any(Number) });
  });

  it("stores the relayed reply's sesMessageId and gsi3pk on the RSVP item, so a bounce of the reply resolves to it", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP, { sesMessageId: "ses-1", outboundMsgId: "ses-1@eu-central-1.amazonses.com" });

    expect(rsvpPut().Item).toMatchObject({
      gsi3pk: buildSignalGsi3pk("acct-1", "ses-1@eu-central-1.amazonses.com"),
      data: { sesMessageId: "ses-1" },
    });
  });

  it("without a relayed reply, writes no gsi3pk or sesMessageId", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);

    expect(rsvpPut().Item).not.toHaveProperty("gsi3pk");
    expect(rsvpPut().Item?.["data"]).not.toHaveProperty("sesMessageId");
  });

  it("overwrites: a second RSVP to the same calendar event signal writes the same key, unconditionally", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);
    await db.setCalendarEventRsvp("acct-1", calendarEvent(), { decision: "declined", respondedAt: "2025-03-15T12:00:00Z" });

    const puts = ddbMock.commandCalls(PutCommand).map(c => c.args[0].input);
    expect(puts.map(p => p.Item?.["sk"])).toEqual(["000001#REQUEST#RSVP", "000001#REQUEST#RSVP"]);
    expect(puts.map(p => p.ConditionExpression)).toEqual([undefined, undefined]);
  });

  it("never writes to the answered calendar event signal itself", async () => {
    ddbMock.on(PutCommand).resolves({});

    await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  it("returns the RSVP item it wrote", async () => {
    ddbMock.on(PutCommand).resolves({});

    const result = await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);

    expect(result._unsafeUnwrap()).toMatchObject({ type: "calendar_event", signalLookupId: LOOKUP_ID, data: { method: "RSVP", rsvpResponse: RSVP } });
  });

  it("returns the error when the write fails", async () => {
    ddbMock.on(PutCommand).rejects(new Error("throttled"));

    const result = await db.setCalendarEventRsvp("acct-1", calendarEvent(), RSVP);

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });
});

describe("ThreadDatabase.getCalendarRsvps", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  function rsvpItem(sequence: number) {
    return { pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: `${String(sequence).padStart(6, "0")}#REQUEST#RSVP`, data: { method: "RSVP", veventUid: "uid-1", sequence, rsvpResponse: RSVP } };
  }

  it("reads each calendar event signal's RSVP item by key, whatever page or thread it is on", async () => {
    ddbMock.on(BatchGetCommand).resolves({ Responses: {} });

    await db.getCalendarRsvps("acct-1", [calendarEvent({ id: "sgn-a", data: { sequence: 0 } }), calendarEvent({ id: "sgn-b", signalLookupId: "sgn-other", data: { sequence: 2 } })]);

    const requestItems = ddbMock.commandCalls(BatchGetCommand)[0]!.args[0].input.RequestItems!;
    expect(Object.values(requestItems)[0]!.Keys).toEqual([
      { pk: `ACCT#acct-1#SIG#${LOOKUP_ID}`, sk: "000000#REQUEST#RSVP" },
      { pk: "ACCT#acct-1#SIG#sgn-other", sk: "000002#REQUEST#RSVP" },
    ]);
  });

  it("returns each answered calendar event signal's RSVP keyed by its signal id; unanswered ones are absent", async () => {
    ddbMock.on(BatchGetCommand).callsFake((input: { RequestItems: Record<string, unknown> }) => ({ Responses: { [Object.keys(input.RequestItems)[0]!]: [rsvpItem(0)] } }));

    const result = await db.getCalendarRsvps("acct-1", [calendarEvent({ id: "sgn-a", data: { sequence: 0 } }), calendarEvent({ id: "sgn-b", data: { sequence: 1 } })]);

    expect(result._unsafeUnwrap()).toEqual(new Map([["sgn-a", RSVP]]));
  });

  it("retries keys DynamoDB left unprocessed", async () => {
    ddbMock.on(BatchGetCommand)
      .callsFakeOnce((input: { RequestItems: Record<string, unknown> }) => ({ Responses: {}, UnprocessedKeys: input.RequestItems }))
      .callsFakeOnce((input: { RequestItems: Record<string, unknown> }) => ({ Responses: { [Object.keys(input.RequestItems)[0]!]: [rsvpItem(1)] } }));

    const result = await db.getCalendarRsvps("acct-1", [calendarEvent({ id: "sgn-a" })]);

    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(2);
    expect(result._unsafeUnwrap().get("sgn-a")).toEqual(RSVP);
  });

  it("makes no call for no calendar event signals", async () => {
    const result = await db.getCalendarRsvps("acct-1", []);

    expect(result._unsafeUnwrap().size).toBe(0);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it("returns the error when the read fails", async () => {
    ddbMock.on(BatchGetCommand).rejects(new Error("throttled"));

    const result = await db.getCalendarRsvps("acct-1", [calendarEvent()]);

    expect(result.isErr() && result.error.kind).toBe("db_error");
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

describe("ThreadDatabase.listLinkedCalendarSignals", () => {
  let db: ThreadDatabase;

  beforeEach(() => {
    ddbMock.reset();
    db = new ThreadDatabase(createMockLogger());
  });

  afterEach(() => {
    ddbMock.restore();
  });

  it("returns every meeting calendar event signal on the thread created from the given email", async () => {
    const first = calendarEvent({ id: "sgn-cal-a", data: { linkedSignalId: "sgn-email-1", veventUid: "uid-a" } });
    const second = calendarEvent({ id: "sgn-cal-b", data: { linkedSignalId: "sgn-email-1", veventUid: "uid-b" } });
    const otherEmail = calendarEvent({ id: "sgn-cal-c", data: { linkedSignalId: "sgn-email-2" } });
    const rsvp = { ...calendarEvent({ id: "sgn-rsvp" }), data: { method: "RSVP", veventUid: "uid-a", sequence: 1, rsvpResponse: RSVP } };
    const email = { id: "sgn-email-1", type: "email", data: {} };
    ddbMock.on(QueryCommand).resolves({ Items: [first, second, otherEmail, rsvp, email] });

    const result = await db.listLinkedCalendarSignals("acct-1", "thr-1", "sgn-email-1");

    expect(result._unsafeUnwrap().map(s => s.id)).toEqual(["sgn-cal-a", "sgn-cal-b"]);
    expect(ddbMock.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({ IndexName: "gsi1", ExpressionAttributeValues: { ":pk": "ACCT#acct-1#ARC#thr-1" } });
  });

  it("reads every page of the thread", async () => {
    ddbMock.on(QueryCommand)
      .resolvesOnce({ Items: [calendarEvent({ id: "sgn-cal-a", data: { linkedSignalId: "sgn-email-1" } })], LastEvaluatedKey: { pk: "p", sk: "s" } })
      .resolvesOnce({ Items: [calendarEvent({ id: "sgn-cal-b", data: { linkedSignalId: "sgn-email-1" } })] });

    const result = await db.listLinkedCalendarSignals("acct-1", "thr-1", "sgn-email-1");

    expect(result._unsafeUnwrap().map(s => s.id)).toEqual(["sgn-cal-a", "sgn-cal-b"]);
    expect(ddbMock.commandCalls(QueryCommand)[1]!.args[0].input).toMatchObject({ ExclusiveStartKey: { pk: "p", sk: "s" } });
  });

  it("returns an empty list when the email created no calendar event signal", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await db.listLinkedCalendarSignals("acct-1", "thr-1", "sgn-email-1");

    expect(result._unsafeUnwrap()).toEqual([]);
  });

  it("returns the error when the query fails", async () => {
    ddbMock.on(QueryCommand).rejects(new Error("throttled"));

    const result = await db.listLinkedCalendarSignals("acct-1", "thr-1", "sgn-email-1");

    expect(result.isErr() && result.error.kind).toBe("db_error");
  });
});
