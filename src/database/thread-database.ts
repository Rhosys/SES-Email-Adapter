import { BatchGetCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DateTime } from "luxon";
import { dynamo, SIGNALS_TABLE, encodeCursor, decodeCursor, gsi1Key, takeGsi1Page } from "./shared.js";
import { ok, err, dbError, threadIdCollisionError } from "../errors.js";
import type { DbError, Result, ThreadIdCollisionError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { ListThreadsParams } from "../api/app.js";
import type { Thread, Signal, AnySignal, OutboundEmailSignalData, Page, PageParams, ThreadStatus, ThreadUrgency, Workflow } from "../types/index.js";
import type { CalendarEventData, CalendarMeetingData, CalendarRsvpData, CalendarRsvpResponse } from "../types/calendar.js";
import { isCalendarMeetingSignal, isCalendarRsvpSignal } from "../types/calendar.js";
import { NO_EMAIL_HEADER_FIELDS, isEmailSignal, isInboundEmailSignalData } from "../types/index.js";
import { calendarEventSortKey, rsvpSortKey } from "../processor/calendar/signal-lookup.js";
import { generateId } from "../utils/id.js";
import { retentionTtl } from "../retention.js";
import { buildSignalGsi3pk } from "../processor/message-id.js";

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

const threadPk  = (accountId: string, id: string) => `ACCT#${accountId}#ARC#${id}`;
const sigPk  = (accountId: string, signalLookupId: string) => `ACCT#${accountId}#SIG#${signalLookupId}`;
const ITEM_SK = "#";
const buildThreadGsi3pk = (accountId: string, groupingKey: string) => `ACCT#${accountId}#GKEY#${groupingKey}`;

// ---------------------------------------------------------------------------
// UpdateThreadFields — optional fields bag for updateThread
// ---------------------------------------------------------------------------

export interface UpdateThreadFields {
  urgency?: ThreadUrgency;
  labels?: string[];
  summary?: string;
  workflow?: Workflow;
  retentionDuration?: string;
  sentMessageIds?: string[];
  sender?: { address: string; name?: string | undefined };
  recipientAddress?: string;
  subject?: string;
  followupAt?: string;
}

/**
 * A save/unsave applied to a thread or signal item. `retention` accompanies an unsave that restores
 * a retention policy: the resolved duration and the ttl derived from it (undefined ⇒ infinite).
 */
export type SavedStateUpdate =
  | { saved: true }
  | { saved: false; retention?: { retentionDuration: string; ttl: number | undefined } };

function savedStateExpression(update: SavedStateUpdate): { UpdateExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> } {
  if (update.saved) {
    return {
      UpdateExpression: "SET saved = :saved REMOVE #ttl",
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: { ":saved": true },
    };
  }
  if (!update.retention) return { UpdateExpression: "REMOVE saved" };
  const { retentionDuration, ttl } = update.retention;
  return {
    UpdateExpression: ttl === undefined
      ? "SET retentionDuration = :rd REMOVE saved, #ttl"
      : "SET retentionDuration = :rd, #ttl = :ttl REMOVE saved",
    ExpressionAttributeNames: { "#ttl": "ttl" },
    ExpressionAttributeValues: { ":rd": retentionDuration, ...(ttl === undefined ? {} : { ":ttl": ttl }) },
  };
}

/**
 * Narrow projection returned by findSignalByEmailMessageId — a Message-ID lookup resolves to the
 * thread a reply belongs on, so callers only need the signal's threading identity, not its body.
 */
export type ThreadedSignalRef = Pick<Signal, "id" | "signalLookupId" | "threadId" | "accountId" | "status" | "source" | "type">;

// ---------------------------------------------------------------------------
// Stale pending_send coercion — read-time only, DynamoDB record is NOT mutated
// ---------------------------------------------------------------------------

export const PENDING_SEND_STALE_HOURS = 4;

export function coerceStaleStatus<T extends Signal | AnySignal>(signal: T): T {
  if (signal.status !== "pending_send") return signal;
  const sendInitiatedAt = (signal.data as { sendInitiatedAt?: string }).sendInitiatedAt;
  if (!sendInitiatedAt) return { ...signal, status: "draft" };
  const elapsed = DateTime.utc().diff(DateTime.fromISO(sendInitiatedAt), "hours").hours;
  if (elapsed > PENDING_SEND_STALE_HOURS) return { ...signal, status: "draft" };
  return signal;
}

// ---------------------------------------------------------------------------
// Persistence boundary — threadId-only write + universal read fallback
// ---------------------------------------------------------------------------

/** Resolve the thread identifier from a DDB record. */
function resolveThreadId(record: Record<string, unknown>): string | undefined {
  return record.threadId as string | undefined;
}

function hydrateThreadObject(record: Omit<Thread, "threadId"> & { threadId?: string }): Thread {
  const r = record as Record<string, unknown>;
  const threadId = resolveThreadId(r);
  // Migrate legacy senderAddress → sender object at read time
  const sender = (r.sender as Thread["sender"] | undefined) ?? (r.senderAddress ? { address: r.senderAddress as string } : undefined);
  return { ...record, threadId, ...(sender ? { sender } : {}) } as Thread;
}

// Threads with a stale/placeholder lastSignalAt (e.g. never-updated legacy records) don't
// represent real activity — excluded from every read path that returns threads to a caller.
function signalSortKey(signal: AnySignal): string {
  if (isCalendarRsvpSignal(signal)) return rsvpSortKey(signal.data);
  if (isCalendarMeetingSignal(signal)) return calendarEventSortKey(signal.data);
  return ITEM_SK;
}

function signalItem(signal: AnySignal): Record<string, unknown> {
  let gsi1pk: string;
  if (signal.threadId) {
    gsi1pk = threadPk(signal.accountId, signal.threadId);
  } else if (signal.status === "quarantine_visible" || signal.status === "quarantine_hidden") {
    gsi1pk = `ACCT#${signal.accountId}#QUARANTINED`;
  } else {
    gsi1pk = `ACCT#${signal.accountId}#BLOCKED`;
  }
  // TTL is derived state: always createdAt + retentionDuration. Compute it here at the write
  // boundary and assign it last so it is authoritative. Absent/infinite retention → no ttl
  // attribute → the item never expires. A saved (pinned) signal never expires either.
  const ttl = signal.saved ? undefined : retentionTtl(signal.retentionDuration, signal.createdAt);
  return {
    ...signal,
    pk: sigPk(signal.accountId, signal.signalLookupId),
    sk: signalSortKey(signal),
    gsi1pk,
    gsi1sk: signal.id,
    ttl, // authoritative — undefined omits the attribute (DynamoDB drops undefined values)
  };
}

const LISTED_THREAD_STATUSES = ["active", "archived", "deleted"] as const;
type EveryStatusCursor = Partial<Record<ThreadStatus, Record<string, unknown>>>;
const threadListPrefix = (status: ThreadStatus) => `LASTACT#${status}#`;

const MIN_LAST_SIGNAL_AT = "2000-01-01T00:00:00.000Z";
function hasRecentSignal(thread: Thread): boolean {
  return thread.lastSignalAt >= MIN_LAST_SIGNAL_AT;
}

// ---------------------------------------------------------------------------
// hydrateSignal — defaults fields that may be absent on legacy DDB items
// ---------------------------------------------------------------------------

/**
 * Rows written before `threadId` was always set omit the attribute; they read as `threadId: null`.
 * Email signals stored before every header occurrence was kept hold one string per header and no
 * header fields; those read as one-item lists and null header fields.
 */
function hydrateSignal<T extends AnySignal>(item: T): T {
  const signal = { ...item, labels: item.labels ?? [], threadId: item.threadId ?? null };
  if (!isEmailSignal(signal)) return signal;
  const storedHeaders: Record<string, string | string[]> = signal.data.headers ?? {};
  const headers = Object.fromEntries(Object.entries(storedHeaders).map(([name, value]) => [name, typeof value === "string" ? [value] : value]));
  const data = isInboundEmailSignalData(signal.data) ? { ...NO_EMAIL_HEADER_FIELDS, ...signal.data, headers } : { ...signal.data, headers };
  return { ...signal, data } as T;
}

// ---------------------------------------------------------------------------
// ThreadDatabase
// Owns: Threads and Signals in SIGNALS_TABLE (DynamoDB)
// ---------------------------------------------------------------------------

export class ThreadDatabase {
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  // ---------------------------------------------------------------------------
  // Signals
  // ---------------------------------------------------------------------------

  async getSignalById(accountId: string, signalId: string, threadId: string): Promise<Result<AnySignal | null, DbError>> {
    try {
      const gsi1pk = threadId === "QUARANTINED" ? `ACCT#${accountId}#QUARANTINED`
        : threadId === "BLOCKED" ? `ACCT#${accountId}#BLOCKED`
        : threadPk(accountId, threadId);

      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk AND gsi1sk = :sk",
        ExpressionAttributeValues: { ":pk": gsi1pk, ":sk": signalId },
      }));
      const items = res.Items ?? [];
      if (items.length > 1) {
        this.logger.error("Signal id is supposed to be unique within a thread but more than one record was found. Returning the first, but this indicates a data integrity bug.", { code: "thread_database.signal_not_unique", accountId, signalId, threadId, count: items.length });
      }
      return ok(items[0] ? coerceStaleStatus(hydrateSignal(items[0] as AnySignal)) : null);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async getSignalByMessageId(accountId: string, signalLookupId: string): Promise<Result<Signal | null, DbError>> {
    try {
      const res = await dynamo.send(new GetCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
      }));
      return ok(res.Item ? coerceStaleStatus(hydrateSignal(res.Item as Signal)) : null);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async findSignalByEmailMessageId(gsi3pk: string): Promise<Result<ThreadedSignalRef | null, DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi3",
        KeyConditionExpression: "gsi3pk = :val",
        ExpressionAttributeValues: { ":val": gsi3pk },
      }));
      const items = res.Items ?? [];
      if (items.length === 0) return ok(null);
      // GSI3 has no sort key, so DynamoDB returns matches in arbitrary partition order. When a Message-ID
      // collides across multiple signals we must pick deterministically: choose the oldest by createdAt —
      // the thread the Message-ID was first associated with — so retries always resolve the same way.
      const ordered = [...items].sort((a, b) => String((a as Partial<Signal>).createdAt ?? "").localeCompare(String((b as Partial<Signal>).createdAt ?? "")));
      // Signals with a nullish threadId are blocked/quarantined — they aren't threaded yet, so they are
      // not up for reply-threading validation and cannot be a consequential collision. Exclude them entirely.
      const threaded = ordered.filter(i => (i as Partial<Signal>).threadId != null);
      if (threaded.length > 1) {
        // A Message-ID is supposed to be globally unique, so GSI3 should hold at most one threaded signal per
        // key. Compare the colliding signals to decide whether the duplicate is consequential: if every match
        // resolves to the same threadId, the threading outcome is identical no matter which we pick, so it
        // is benign. Only differing threadIds change where a reply lands — that is the real integrity bug.
        const collisions = threaded.map(i => {
          const s = i as Partial<Signal>;
          return { id: s.id, signalLookupId: s.signalLookupId, threadId: s.threadId, status: s.status, source: s.source, type: s.type, createdAt: s.createdAt };
        });
        const distinctThreadIds = new Set(collisions.map(c => c.threadId));
        const sameThread = distinctThreadIds.size <= 1;
        const context = { code: "thread_database.email_message_id_not_unique", gsi3pk, count: threaded.length, sameThread, collisions };
        if (sameThread) {
          // Benign: all matches point at the same thread. Log for visibility, no developer action required.
          this.logger.warn("Multiple signal records share one Message-ID but resolve to the same thread — threading is unaffected. Logged for visibility; no developer action required.", context);
        } else {
          // Consequential: the matches point at different threads, so which one wins changes the thread a reply
          // is attached to. We deterministically take the oldest by createdAt. DEVELOPER REVIEW REQUIRED.
          this.logger.error("DEVELOPER REVIEW REQUIRED: multiple signal records share one Message-ID but resolve to DIFFERENT threads — the oldest by createdAt was chosen, but this indicates a data integrity bug that must be investigated.", context);
        }
      }
      return ok(ordered[0] as ThreadedSignalRef);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async saveSignal(signal: AnySignal): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new PutCommand({ TableName: SIGNALS_TABLE, Item: signalItem(signal) }));
      return ok(undefined);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /**
   * Store one calendar event signal in its meeting's partition. Two messages with the same SEQUENCE
   * and METHOD share an item, and the one with the later DTSTAMP is kept (RFC 5546 §2.1.5); a
   * message without a DTSTAMP never replaces a stored one, so a redelivery writes nothing.
   */
  async saveCalendarEventSignal(signal: Signal<CalendarMeetingData>): Promise<Result<void, DbError>> {
    const dtstamp = signal.data.dtstamp;
    try {
      await dynamo.send(new PutCommand({
        TableName: SIGNALS_TABLE,
        Item: signalItem(signal),
        ...(dtstamp
          ? {
            ConditionExpression: "attribute_not_exists(pk) OR attribute_not_exists(#data.dtstamp) OR #data.dtstamp < :dtstamp",
            ExpressionAttributeNames: { "#data": "data" },
            ExpressionAttributeValues: { ":dtstamp": dtstamp },
          }
          : { ConditionExpression: "attribute_not_exists(pk)" }),
      }));
      return ok(undefined);
    } catch (e) {
      if (e instanceof Error && e.name === "ConditionalCheckFailedException") return ok(undefined);
      return err(dbError(e));
    }
  }

  /** Every calendar event signal of one meeting (its messages and its RSVPs), across all threads it was matched to. */
  async listCalendarEventSignals(accountId: string, signalLookupId: string): Promise<Result<Signal<CalendarEventData>[], DbError>> {
    try {
      const items: Signal<CalendarEventData>[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await dynamo.send(new QueryCommand({
          TableName: SIGNALS_TABLE,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": sigPk(accountId, signalLookupId) },
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }));
        items.push(...(page.Items ?? []).map(item => hydrateSignal(item as Signal<CalendarEventData>)));
        exclusiveStartKey = page.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return ok(items);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /**
   * Record the account's RSVP to one REQUEST (callers pass the meeting's winner) as its own
   * calendar event signal next to that REQUEST. A later RSVP to the same REQUEST overwrites it.
   *
   * When the RSVP was actually relayed to the organizer, `sentRsvp` carries the outbound SES
   * messageId and its amazonses.com Message-ID form. Both are persisted so a later bounce of that
   * reply — arriving as an inbound DSN whose In-Reply-To is the Message-ID form — resolves to this
   * RSVP via gsi3pk, instead of being misclassified as untrusted inbound mail.
   */
  async setCalendarEventRsvp(
    accountId: string,
    answered: Signal<CalendarMeetingData>,
    rsvpResponse: CalendarRsvpResponse,
    sentRsvp?: { sesMessageId: string; outboundMsgId: string },
  ): Promise<Result<Signal<CalendarRsvpData>, DbError>> {
    const rsvpId = generateId("sgn-");
    const rsvpSignal: Signal<CalendarRsvpData> = {
      id: rsvpId,
      signalLookupId: answered.signalLookupId,
      threadId: answered.threadId ?? null,
      accountId,
      source: "user",
      type: "calendar_event",
      status: "active",
      labels: [],
      createdAt: rsvpResponse.respondedAt,
      ...(answered.retentionDuration !== undefined ? { retentionDuration: answered.retentionDuration } : {}),
      ...(sentRsvp ? { gsi3pk: buildSignalGsi3pk(accountId, sentRsvp.outboundMsgId) } : {}),
      data: {
        method: "RSVP",
        veventUid: answered.data.veventUid,
        ...(answered.data.recurrenceId !== undefined ? { recurrenceId: answered.data.recurrenceId } : {}),
        sequence: answered.data.sequence,
        rsvpResponse,
        ...(sentRsvp ? { sesMessageId: sentRsvp.sesMessageId } : {}),
      },
    };
    try {
      await dynamo.send(new PutCommand({ TableName: SIGNALS_TABLE, Item: signalItem(rsvpSignal) }));
      return ok(rsvpSignal);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /** The RSVP recorded for each given REQUEST, keyed by the REQUEST's signal id; unanswered ones are absent. */
  async getCalendarRsvps(accountId: string, answerable: Signal<CalendarMeetingData>[]): Promise<Result<Map<string, CalendarRsvpResponse>, DbError>> {
    const rsvps = new Map<string, CalendarRsvpResponse>();
    if (answerable.length === 0) return ok(rsvps);
    const signalIdByKey = new Map(answerable.map(s => [`${sigPk(accountId, s.signalLookupId)}|${rsvpSortKey(s.data)}`, s.id]));
    const BATCH_GET_LIMIT = 100;
    try {
      const keys = answerable.map(s => ({ pk: sigPk(accountId, s.signalLookupId), sk: rsvpSortKey(s.data) }));
      for (let start = 0; start < keys.length; start += BATCH_GET_LIMIT) {
        let pending: Record<string, unknown>[] = keys.slice(start, start + BATCH_GET_LIMIT);
        while (pending.length > 0) {
          const res = await dynamo.send(new BatchGetCommand({ RequestItems: { [SIGNALS_TABLE]: { Keys: pending } } }));
          for (const item of res.Responses?.[SIGNALS_TABLE] ?? []) {
            const signalId = signalIdByKey.get(`${String(item["pk"])}|${String(item["sk"])}`);
            const rsvp = (item["data"] as CalendarRsvpData | undefined)?.rsvpResponse;
            if (signalId && rsvp) rsvps.set(signalId, rsvp);
          }
          pending = res.UnprocessedKeys?.[SIGNALS_TABLE]?.Keys ?? [];
        }
      }
      return ok(rsvps);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async createSignal(signal: Signal): Promise<Result<Signal, DbError>> {
    const saveResult = await this.saveSignal(signal);
    if (saveResult.isErr()) return err(saveResult.error);
    return ok(signal);
  }

  async listSignals(accountId: string, threadId: string, params: PageParams): Promise<Result<Page<AnySignal>, DbError>> {
    const limit = Math.min(params.limit ?? 20, 100);
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": threadPk(accountId, threadId) },
        ScanIndexForward: false,
        Limit: limit + 1,
        ...(params.cursor ? { ExclusiveStartKey: decodeCursor(params.cursor) } : {}),
      }));
      const { rows, nextCursor } = takeGsi1Page(res.Items ?? [], limit, res.LastEvaluatedKey);
      return ok({ items: rows.map(i => hydrateSignal(i as unknown as AnySignal)), ...(nextCursor ? { nextCursor } : {}) });
    } catch (e) {
      return err(dbError(e));
    }
  }

  async listPreThreadSignals(accountId: string, partition: "quarantined" | "blocked", params: PageParams): Promise<Result<Page<Signal>, DbError>> {
    const limit = Math.min(params.limit ?? 20, 100);
    const gsi1pk = partition === "blocked" ? `ACCT#${accountId}#BLOCKED` : `ACCT#${accountId}#QUARANTINED`;
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": gsi1pk },
        ScanIndexForward: false,
        Limit: limit + 1,
        ...(params.cursor ? { ExclusiveStartKey: decodeCursor(params.cursor) } : {}),
      }));
      const { rows, nextCursor } = takeGsi1Page(res.Items ?? [], limit, res.LastEvaluatedKey);
      return ok({ items: rows.map(i => hydrateSignal(i as unknown as Signal)), ...(nextCursor ? { nextCursor } : {}) } as Page<Signal>);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async updateSignalStatus(accountId: string, signalLookupId: string, status: "block_hidden" | "block_reject" | "report_violation"): Promise<Result<Signal, DbError>> {
    try {
      const result = await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        UpdateExpression: "SET #status = :status, gsi1pk = :gsi1pk",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": status,
          ":gsi1pk": `ACCT#${accountId}#BLOCKED`,
        },
        ReturnValues: "ALL_NEW",
      }));
      return ok(hydrateSignal(result.Attributes as Signal));
    } catch (e) {
      return err(dbError(e));
    }
  }

  async unblockSignal(accountId: string, signalLookupId: string, threadId: string): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        UpdateExpression: "SET threadId = :threadId, #status = :status, gsi1pk = :gsi1pk",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":threadId": threadId,
          ":status": "active",
          ":gsi1pk": threadPk(accountId, threadId),
        },
      }));
      return ok(undefined);
    } catch (e) {
      return err(dbError(e));
    }
  }

  // ---------------------------------------------------------------------------
  // Threads
  // ---------------------------------------------------------------------------

  async getThread(accountId: string, id: string): Promise<Result<Thread | null, DbError>> {
    try {
      const res = await dynamo.send(new GetCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: threadPk(accountId, id), sk: ITEM_SK },
      }));
      return ok(res.Item ? hydrateThreadObject(res.Item as Thread) : null);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async findThreadByGroupingKey(accountId: string, key: string): Promise<Result<Thread | null, DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi3",
        KeyConditionExpression: "gsi3pk = :val",
        ExpressionAttributeValues: { ":val": buildThreadGsi3pk(accountId, key) },
      }));
      const items = res.Items ?? [];
      if (items.length === 0) return ok(null);
      if (items.length > 1) {
        this.logger.error("Thread grouping key is supposed to be unique per account but more than one thread record was found. Returning the first, but this indicates a data integrity bug.", { code: "thread_database.grouping_key_not_unique", accountId, key, count: items.length });
      }
      return ok(hydrateThreadObject(items[0] as Thread));
    } catch (e) {
      return err(dbError(e));
    }
  }

  private buildThreadItem(thread: Thread): Record<string, unknown> {
    // TTL is derived state, computed here from the thread's retention. Per the product invariant it
    // is set once at creation and never refreshed (updateThread deliberately leaves it untouched) —
    // the one exception is a save/unsave, which setThreadSavedState applies. A saved thread has no ttl.
    const ttl = thread.saved ? undefined : retentionTtl(thread.retentionDuration, thread.createdAt);
    const item: Record<string, unknown> = {
      ...thread,
      threadId: thread.id,
      pk: threadPk(thread.accountId, thread.id),
      sk: ITEM_SK,
      gsi1pk: `ACCT#${thread.accountId}`,
      gsi1sk: `LASTACT#${thread.status}#${thread.lastSignalAt}#${thread.id}`,
      ttl, // authoritative — undefined omits the attribute (removeUndefinedValues)
    };
    if (thread.groupingKey) {
      item.gsi3pk = buildThreadGsi3pk(thread.accountId, thread.groupingKey);
    }
    return item;
  }

  async saveThread(thread: Thread): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new PutCommand({
        TableName: SIGNALS_TABLE,
        Item: this.buildThreadItem(thread),
      }));
      return ok(undefined);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /**
   * Create a thread, failing closed if its id is already taken, then reconciling instead of
   * clobbering. Thread ids are derived deterministically from the creating signal (see
   * deriveThreadIdFromSignalId), so reprocessing a quarantined signal re-runs ingest against the
   * same id. A prior partial run (e.g. a 504 after the thread write but before the signal write)
   * leaves that exact thread already present; reusing it reclaims the orphan rather than minting a
   * new vacant thread. The existing row is accepted as the same conversation only when its sender
   * and recipient match what we were about to write — any divergence is a genuine id collision
   * (astronomically improbable given UUIDv7 + checksum) and is surfaced as an error.
   */
  async createThread(thread: Thread): Promise<Result<void, DbError | ThreadIdCollisionError>> {
    try {
      await dynamo.send(new PutCommand({
        TableName: SIGNALS_TABLE,
        Item: this.buildThreadItem(thread),
        ConditionExpression: "attribute_not_exists(pk)",
      }));
      return ok(undefined);
    } catch (e) {
      if (!(e instanceof Error && e.name === "ConditionalCheckFailedException")) return err(dbError(e));

      const existingResult = await this.getThread(thread.accountId, thread.id);
      if (existingResult.isErr()) return err(existingResult.error);
      const existing = existingResult.value;
      if (!existing) return err(dbError(e));

      const sameConversation = existing.sender.address === thread.sender.address && existing.recipientAddress === thread.recipientAddress;
      if (!sameConversation) {
        const collision = threadIdCollisionError(thread.id, { sender: existing.sender.address, recipientAddress: existing.recipientAddress }, { sender: thread.sender.address, recipientAddress: thread.recipientAddress });
        this.logger.error("Derived thread id already exists for a different conversation.", { code: "thread_database.thread_id_collision", accountId: thread.accountId, threadId: thread.id, existing: collision.existing, attempted: collision.attempted });
        return err(collision);
      }

      this.logger.trackPoint("thread_reclaimed", { threadId: thread.id, accountId: thread.accountId });
      return ok(undefined);
    }
  }

  async updateThread(accountId: string, id: string, status: ThreadStatus, lastSignalAt: string, update: UpdateThreadFields): Promise<Result<Thread, DbError>> {
    const now = DateTime.utc().toISO()!;
    const setParts: string[] = [
      "updatedAt = :now",
      "#status = :status",
      "lastSignalAt = :lastSignalAt",
      "gsi1sk = :gsi1sk",
      "threadId = :threadId",
    ];
    const exprValues: Record<string, unknown> = {
      ":now": now,
      ":status": status,
      ":lastSignalAt": lastSignalAt,
      ":gsi1sk": `LASTACT#${status}#${lastSignalAt}#${id}`,
      ":threadId": id,
    };
    const exprNames: Record<string, string> = { "#status": "status" };

    if (update.labels !== undefined) { setParts.push("labels = :labels"); exprValues[":labels"] = update.labels; }
    if (update.urgency !== undefined) { setParts.push("urgency = :urgency"); exprValues[":urgency"] = update.urgency; }
    if (update.summary !== undefined) { setParts.push("summary = :summary"); exprValues[":summary"] = update.summary; }
    if (update.workflow !== undefined) { setParts.push("workflow = :workflow"); exprValues[":workflow"] = update.workflow; }
    if (update.retentionDuration !== undefined) { setParts.push("retentionDuration = :rd"); exprValues[":rd"] = update.retentionDuration; }
    if (update.sentMessageIds !== undefined) { setParts.push("sentMessageIds = :smids"); exprValues[":smids"] = update.sentMessageIds; }
    if (update.sender !== undefined) { setParts.push("sender = :sender"); exprValues[":sender"] = update.sender; }
    if (update.recipientAddress !== undefined) { setParts.push("recipientAddress = :recipientAddress"); exprValues[":recipientAddress"] = update.recipientAddress; }
    if (update.subject !== undefined) { setParts.push("#subject = :subject"); exprValues[":subject"] = update.subject; exprNames["#subject"] = "subject"; }
    if (update.followupAt !== undefined) { setParts.push("followupAt = :followupAt"); exprValues[":followupAt"] = update.followupAt; }

    try {
      const result = await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: threadPk(accountId, id), sk: ITEM_SK },
        UpdateExpression: `SET ${setParts.join(", ")}`,
        ExpressionAttributeValues: exprValues,
        ExpressionAttributeNames: exprNames,
        ReturnValues: "ALL_NEW",
      }));
      return ok(hydrateThreadObject(result.Attributes as Thread));
    } catch (e) {
      return err(dbError(e));
    }
  }

  /**
   * Gives a thread a bounded sweep TTL when it has none — used when a thread is emptied by reprocess
   * so an infinite-retention orphan doesn't linger forever. if_not_exists keeps any existing
   * retention-derived ttl untouched, so the caller never reads the DB-internal ttl to decide.
   *
   * The attribute_exists(pk) guard is load-bearing: without it a bare UpdateItem VIVIFIES a partial
   * thread item (pk/sk/ttl, no status), which a later getThread reads back with an undefined status —
   * exactly the state that made updateThread emit an UpdateExpression referencing an undefined :status.
   * A vanished thread needs no TTL, so the conditional miss is a benign no-op.
   */
  async setThreadTtlFallback(accountId: string, threadId: string, fallbackTtl: number): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: threadPk(accountId, threadId), sk: ITEM_SK },
        UpdateExpression: "SET #ttl = if_not_exists(#ttl, :fallback)",
        // A saved thread is also ttl-less, but deliberately — it must never be given a sweep ttl.
        ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(saved)",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: { ":fallback": fallbackTtl },
      }));
      return ok(undefined);
    } catch (e) {
      if (e instanceof Error && e.name === "ConditionalCheckFailedException") return ok(undefined);
      return err(dbError(e));
    }
  }

  /**
   * Every signal under a thread, following DynamoDB's own pagination to the end. Unlike listSignals
   * (a user-facing page with a limit+1 cursor), a caller that must touch ALL signals cannot afford a
   * page boundary that skips an item.
   */
  async listAllThreadSignals(accountId: string, threadId: string): Promise<Result<AnySignal[], DbError>> {
    const signals: AnySignal[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    try {
      do {
        const res = await dynamo.send(new QueryCommand({
          TableName: SIGNALS_TABLE,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :pk",
          ExpressionAttributeValues: { ":pk": threadPk(accountId, threadId) },
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }));
        for (const item of res.Items ?? []) signals.push(hydrateSignal(item as AnySignal));
        exclusiveStartKey = res.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return ok(signals);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /**
   * Applies a save/unsave to the thread item. Saving pins it (no ttl). Unsaving restores retention:
   * the caller supplies the resolved retentionDuration and the ttl it derives (undefined ⇒ the resolved
   * retention is infinite, so there is still no ttl). `saved` is removed rather than set false —
   * absent means not saved. Conditioned on the thread existing so a vanished thread is never vivified.
   */
  async setThreadSavedState(accountId: string, threadId: string, update: SavedStateUpdate): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: threadPk(accountId, threadId), sk: ITEM_SK },
        ConditionExpression: "attribute_exists(pk)",
        ...savedStateExpression(update),
      }));
      return ok(undefined);
    } catch (e) {
      if (e instanceof Error && e.name === "ConditionalCheckFailedException") return ok(undefined);
      return err(dbError(e));
    }
  }

  /** Signal counterpart of setThreadSavedState. An unsave without `retention` only clears `saved` — used for signals that carry no retention (e.g. drafts) and so never had a ttl. */
  async setSignalSavedState(accountId: string, signalLookupId: string, update: SavedStateUpdate): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        ConditionExpression: "attribute_exists(pk)",
        ...savedStateExpression(update),
      }));
      return ok(undefined);
    } catch (e) {
      if (e instanceof Error && e.name === "ConditionalCheckFailedException") return ok(undefined);
      return err(dbError(e));
    }
  }

  async updateSignal(accountId: string, signalLookupId: string, update: Partial<Pick<OutboundEmailSignalData, "subject" | "textBody" | "from" | "to" | "cc" | "bcc">>): Promise<Result<Signal, DbError>> {
    const now = DateTime.utc().toISO()!;
    const setParts: string[] = ["updatedAt = :now"];
    const exprValues: Record<string, unknown> = { ":now": now };
    const exprNames: Record<string, string> = {};

    if (update.subject !== undefined) { setParts.push("#data.#subject = :subject"); exprValues[":subject"] = update.subject; exprNames["#subject"] = "subject"; exprNames["#data"] = "data"; }
    if (update.textBody !== undefined) { setParts.push("#data.textBody = :textBody"); exprValues[":textBody"] = update.textBody; exprNames["#data"] = "data"; }
    if (update.from !== undefined) { setParts.push("#data.#from = :from"); exprValues[":from"] = update.from; exprNames["#from"] = "from"; exprNames["#data"] = "data"; }
    if (update.to !== undefined) { setParts.push("#data.#to = :to"); exprValues[":to"] = update.to; exprNames["#to"] = "to"; exprNames["#data"] = "data"; }
    if (update.cc !== undefined) { setParts.push("#data.#cc = :cc"); exprValues[":cc"] = update.cc; exprNames["#cc"] = "cc"; exprNames["#data"] = "data"; }
    if (update.bcc !== undefined) { setParts.push("#data.bcc = :bcc"); exprValues[":bcc"] = update.bcc; exprNames["#data"] = "data"; }

    try {
      const result = await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        UpdateExpression: `SET ${setParts.join(", ")}`,
        ExpressionAttributeValues: exprValues,
        ...(Object.keys(exprNames).length ? { ExpressionAttributeNames: exprNames } : {}),
        ReturnValues: "ALL_NEW",
      }));
      return ok(hydrateSignal(result.Attributes as Signal));
    } catch (e) {
      return err(dbError(e));
    }
  }

  async updateSignalSendStatus(
    accountId: string,
    signalLookupId: string,
    update: {
      status: "pending_send" | "sent" | "draft";
      sendInitiatedAt?: string | null;
      sentAt?: string;
      sesMessageId?: string;
      sendFailureReason?: string;
      gsi3pk?: string;
      threadId?: string;
    },
  ): Promise<Result<Signal, DbError>> {
    const setParts: string[] = ["#status = :status", "updatedAt = :now"];
    const exprValues: Record<string, unknown> = { ":status": update.status, ":now": DateTime.utc().toISO()! };
    const exprNames: Record<string, string> = { "#status": "status", "#data": "data" };
    const removeParts: string[] = [];

    if (update.sendInitiatedAt === null) {
      removeParts.push("#data.sendInitiatedAt");
    } else if (update.sendInitiatedAt !== undefined) {
      setParts.push("#data.sendInitiatedAt = :sia");
      exprValues[":sia"] = update.sendInitiatedAt;
    }

    if (update.sentAt !== undefined) { setParts.push("#data.sentAt = :sentAt"); exprValues[":sentAt"] = update.sentAt; }
    if (update.sesMessageId !== undefined) { setParts.push("#data.sesMessageId = :smid"); exprValues[":smid"] = update.sesMessageId; }
    if (update.sendFailureReason !== undefined) { setParts.push("#data.sendFailureReason = :sfr"); exprValues[":sfr"] = update.sendFailureReason; }
    if (update.gsi3pk !== undefined) { setParts.push("gsi3pk = :gsi3pk"); exprValues[":gsi3pk"] = update.gsi3pk; }
    if (update.threadId !== undefined) { setParts.push("threadId = :threadId"); exprValues[":threadId"] = update.threadId; }

    let updateExpr = `SET ${setParts.join(", ")}`;
    if (removeParts.length > 0) updateExpr += ` REMOVE ${removeParts.join(", ")}`;

    try {
      const result = await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        UpdateExpression: updateExpr,
        ExpressionAttributeValues: exprValues,
        ExpressionAttributeNames: exprNames,
        ReturnValues: "ALL_NEW",
      }));
      return ok(hydrateSignal(result.Attributes as Signal));
    } catch (e) {
      return err(dbError(e));
    }
  }

  async deleteSignal(accountId: string, signalLookupId: string): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new DeleteCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
      }));
      return ok(undefined);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async listThreads(accountId: string, params: ListThreadsParams): Promise<Result<Page<Thread>, DbError>> {
    const limit = Math.min(params.limit ?? 20, 100);
    const start = params.cursor ? decodeCursor(params.cursor) : undefined;

    try {
      const { rows, nextCursor } = params.status
        ? await this.readThreadPage(accountId, params.status, limit, start)
        : await this.readThreadPageOfEveryStatus(accountId, limit, start as EveryStatusCursor | undefined);

      // Filtered after paging: a page can hold fewer threads than `limit` and still have a next one.
      let items = rows.map(r => hydrateThreadObject(r as unknown as Thread));
      if (params.workflow) items = items.filter((a) => a.workflow === params.workflow);
      if (params.label) items = items.filter((a) => a.labels.includes(params.label!));
      return ok({ items, ...(nextCursor ? { nextCursor } : {}) });
    } catch (e) {
      return err(dbError(e));
    }
  }

  private async readThreadPage(accountId: string, status: ThreadStatus, limit: number, start: Record<string, unknown> | undefined) {
    const res = await dynamo.send(new QueryCommand({
      TableName: SIGNALS_TABLE,
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `ACCT#${accountId}`, ":prefix": threadListPrefix(status) },
      ScanIndexForward: false,
      Limit: limit + 1,
      ...(start ? { ExclusiveStartKey: start } : {}),
    }));
    const read = res.Items ?? [];
    const recent = read.filter(r => hasRecentSignal(r as Thread));
    // Newest first, so a placeholder date means everything after it is one too: the list ends there.
    return takeGsi1Page(recent, limit, recent.length < read.length ? undefined : res.LastEvaluatedKey);
  }

  /**
   * gsi1 orders threads within one status, so a page across statuses merges one query per status.
   * The cursor keeps a position for each: the last thread of that status returned so far.
   */
  private async readThreadPageOfEveryStatus(accountId: string, limit: number, cursor: EveryStatusCursor = {}) {
    const lists = await Promise.all(LISTED_THREAD_STATUSES.map(async status => (
      { status, ...await this.readThreadPage(accountId, status, limit, cursor[status]) }
    )));
    // The part of gsi1sk after the status, so each status's rows keep the order they were read in.
    const position = (row: Record<string, unknown>, status: ThreadStatus) => (row["gsi1sk"] as string).slice(threadListPrefix(status).length);
    const merged = lists
      .flatMap(({ status, rows }) => rows.map(row => ({ status, row, position: position(row, status) })))
      .sort((a, b) => (a.position < b.position ? 1 : a.position > b.position ? -1 : 0));

    const page = merged.slice(0, limit);
    const next = { ...cursor };
    for (const { status, row } of page) next[status] = gsi1Key(row);
    const hasMore = merged.length > limit || lists.some(l => l.nextCursor);
    return { rows: page.map(m => m.row), ...(hasMore ? { nextCursor: encodeCursor(next) } : {}) };
  }

  async listActiveThreadsBefore(accountId: string, beforeDate: string): Promise<Result<Thread[], DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk AND gsi1sk BETWEEN :start AND :end",
        ExpressionAttributeValues: {
          ":pk": `ACCT#${accountId}`,
          ":start": "LASTACT#active#",
          ":end": `LASTACT#active#${beforeDate}#`,
        },
        ScanIndexForward: true,
      }));
      return ok((res.Items ?? []).map(i => hydrateThreadObject(i as Thread)));
    } catch (e) {
      return err(dbError(e));
    }
  }

  /** List active threads created on or after `sinceDate` (ISO date string, e.g. "2026-07-28"), newest first. */
  async listActiveThreadsSince(accountId: string, sinceDate: string): Promise<Result<Thread[], DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk AND gsi1sk >= :start",
        ExpressionAttributeValues: {
          ":pk": `ACCT#${accountId}`,
          ":start": `LASTACT#active#${sinceDate}`,
        },
        ScanIndexForward: false,
      }));
      return ok((res.Items ?? []).map(i => hydrateThreadObject(i as Thread)));
    } catch (e) {
      return err(dbError(e));
    }
  }

  // ---------------------------------------------------------------------------
  // Embedding Cache (DynamoDB partial update for backfill/reindex)
  // ---------------------------------------------------------------------------

  async addEmbeddingToCache(
    accountId: string,
    signalLookupId: string,
    modelId: string,
    vector: number[],
  ): Promise<Result<void, DbError>> {
    try {
      await dynamo.send(new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: { pk: sigPk(accountId, signalLookupId), sk: ITEM_SK },
        UpdateExpression: "SET #data.embeddings.#mid = :v",
        ExpressionAttributeNames: { "#data": "data", "#mid": modelId },
        ExpressionAttributeValues: { ":v": vector },
      }));
      return ok(undefined);
    } catch (e) {
      return err(dbError(e));
    }
  }

  // ---------------------------------------------------------------------------
  // Onboarding — check if account has received at least one signal
  // ---------------------------------------------------------------------------

  async hasSignals(accountId: string): Promise<Result<boolean, DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": `ACCT#${accountId}` },
        Limit: 1,
        Select: "COUNT",
      }));
      return ok((res.Count ?? 0) > 0);
    } catch (e) {
      return err(dbError(e));
    }
  }

  /** Every meeting calendar event signal on a thread that was created from the given email signal. */
  async listLinkedCalendarSignals(accountId: string, threadId: string, emailSignalId: string): Promise<Result<Signal<CalendarMeetingData>[], DbError>> {
    try {
      const linked: Signal<CalendarMeetingData>[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await dynamo.send(new QueryCommand({
          TableName: SIGNALS_TABLE,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :pk",
          ExpressionAttributeValues: { ":pk": threadPk(accountId, threadId) },
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }));
        for (const item of page.Items ?? []) {
          const signal = hydrateSignal(item as AnySignal);
          if (isCalendarMeetingSignal(signal) && signal.data.linkedSignalId === emailSignalId) linked.push(signal);
        }
        exclusiveStartKey = page.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return ok(linked);
    } catch (e) {
      return err(dbError(e));
    }
  }

  async listActiveThreads(accountId: string, limit: number): Promise<Result<Thread[], DbError>> {
    try {
      const res = await dynamo.send(new QueryCommand({
        TableName: SIGNALS_TABLE,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :prefix)",
        ExpressionAttributeValues: { ":pk": `ACCT#${accountId}`, ":prefix": "LASTACT#active#" },
        ScanIndexForward: false,
        Limit: limit,
      }));
      return ok((res.Items ?? []).map(i => hydrateThreadObject(i as Thread)).filter(hasRecentSignal));
    } catch (e) {
      return err(dbError(e));
    }
  }

  async batchGetThreads(accountId: string, threadIds: string[]): Promise<Result<Thread[], DbError>> {
    if (threadIds.length === 0) return ok([]);
    try {
      const keys = threadIds.map(id => ({ pk: threadPk(accountId, id), sk: ITEM_SK }));
      const res = await dynamo.send(new BatchGetCommand({
        RequestItems: { [SIGNALS_TABLE]: { Keys: keys } },
      }));
      const items = (res.Responses?.[SIGNALS_TABLE] ?? []) as Thread[];
      return ok(items.map(hydrateThreadObject).filter(hasRecentSignal));
    } catch (e) {
      return err(dbError(e));
    }
  }

}
