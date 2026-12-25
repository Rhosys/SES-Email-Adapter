import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { DateTime } from "luxon";
import { generateId } from "../utils/id.js";
import { getDomain } from "tldts";
import { isValidEmail } from "../email/validate-email.js";
import { sendOneClickUnsubscribe } from "../email/one-click-unsubscribe.js";
import { computeUndoWindowSeconds } from "./undo-window.js";
import { zParse } from "./validate.js";
import { toApiThread, SignalTransformer } from "./signal-transforms.js";
import { collapseCalendarSignals } from "./calendar-collapse.js";
import type * as Api from "./schemas.js";
import { buildCalendarScheduleName } from "../scheduler/schedule-name.js";
import { calendarEventSortKey, calendarMeetingKey } from "../processor/calendar/signal-lookup.js";
import { durationToSeconds } from "../retention.js";
import { isCalendarMeetingSignal, isCalendarRsvpSignal, isEmailSignal, isInboundEmailSignalData } from "../types/index.js";
import type { InboundEmailSignalData } from "../types/index.js";
import type { AnySignal } from "../types/index.js";
import type { EmailContentStore } from "./content-store.js";
import type { Signal, PageParams, ThreadStatus, Workflow, OutboundEmailSignalData } from "../types/index.js";
import type { DomainMisconfigurationData, Pagination } from "../types/index.js";
import type { UpdateThreadFields, ThreadDatabase } from "../database/thread-database.js";
import type { AccountDatabase } from "../database/account-database.js";
import type { Logger } from "../logger.js";
import type { DraftSendDispatcher } from "../processor/draft-send-dispatcher.js";
import type { ThreadSavedStateService } from "../thread-saved-state-service.js";
import type { EmailService } from "../email/email-service.js";
import type { CalendarForwarder } from "../processor/calendar/calendar-forwarder.js";
import type { SchedulerClient } from "../scheduler/scheduler-client.js";
import { getPrimaryThreadMatcherRegistry } from "../embedding/cluster-registry.js";
import type { EmbeddingGenerator } from "../embedding/embedding-generator.js";
import type { ThreadMatcher } from "../database/thread-matcher.js";
import type { SignalQueue } from "../messaging/signal-queue.js";
import type { ProcessorError, ThreadIdCollisionError } from "../errors.js";
import type { Result } from "neverthrow";
import { ok as okResult, err as errResult } from "neverthrow";
import {
  UpdateThreadRequest, ReplaceDraftSignalRequest,
  CreateDraftSignalRequest, RsvpRequest, UpdateSignalRequest,
} from "./requests.js";
import {
  Thread as ThreadSchema, Signal as SignalSchema,
  ListThreadsResponse, ListSignalsResponse,
} from "./schemas.js";
import type { AppEnv, RouteHelpers } from "./route-helpers.js";

export interface SignalReprocessor {
  reprocessSignal(signal: Signal<InboundEmailSignalData>, opts?: { skipNotify?: boolean; skipAllMatchedRuleStatusActions?: boolean }): Promise<Result<Signal, ProcessorError | ThreadIdCollisionError>>;
}

export interface ListThreadsParams extends PageParams {
  workflow?: Workflow;
  label?: string;
  status?: ThreadStatus;
}

function page<K extends string, T>(key: K, items: T[], nextCursor?: string): Record<K, T[]> & { pagination: Pagination } {
  return { [key]: items, pagination: { cursor: nextCursor ?? null } } as Record<K, T[]> & { pagination: Pagination };
}

/** The largest page listSignals returns. */
const THREAD_SIGNALS_PAGE_SIZE = 100;
/** Above this, a meeting's versions may start to fall on different pages; tracked to see how often that happens. */
const MANY_THREAD_SIGNALS = 80;

export class ThreadsApi {
  constructor(
    private readonly threadDb: ThreadDatabase,
    private readonly accountDb: AccountDatabase,
    private readonly logger: Logger,
    private readonly draftSendDispatcher: DraftSendDispatcher,
    private readonly schedulerClient: SchedulerClient,
    private readonly emailService: EmailService,
    private readonly calendarForwarder: CalendarForwarder,
    private readonly signalReprocessor: SignalReprocessor,
    private readonly emailContentStore: EmailContentStore,
    private readonly contentCdnBaseUrl: string,
    private readonly embeddingGenerator: EmbeddingGenerator,
    private readonly threadMatcher: ThreadMatcher,
    private readonly signalQueue: SignalQueue,
    private readonly threadSavedState: ThreadSavedStateService,
  ) {}

  register(app: OpenAPIHono<AppEnv>, { authz, err, route }: RouteHelpers): void {
    const { threadDb, accountDb, logger, draftSendDispatcher, schedulerClient, emailService, calendarForwarder, signalReprocessor, emailContentStore, contentCdnBaseUrl, embeddingGenerator, threadMatcher, signalQueue, threadSavedState } = this;
    const signalTransformer = new SignalTransformer(logger);

    // A single-signal endpoint cannot represent a signal whose type has no API transform, so it
    // reports 404 (the resource is not renderable); the transformer logs the offending type.
    const transformSignal = (signal: AnySignal): Result<Api.Signal, "unknown_type"> => {
      const apiSignalResult = signalTransformer.toApiSignal(signal, contentCdnBaseUrl);
      if (apiSignalResult.isErr()) return errResult("unknown_type");
      return okResult(apiSignalResult.value);
    };

    // -------------------------------------------------------------------------
    // 1. GET /accounts/{accountId}/threads — list threads
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/threads",
      tags: ["Threads"],
      request: {
        params: z.object({ accountId: z.string() }),
        query: z.object({ workflow: z.string().optional(), label: z.string().optional(), status: z.string().optional(), cursor: z.string().optional(), limit: z.string().optional(), q: z.string().optional(), refresh: z.string().optional() }),
      },
      middleware: [authz("threads:read", c => `accounts/${c.req.param("accountId")!}/threads`)] as const,
      responses: { 200: { content: { "application/json": { schema: ListThreadsResponse } }, description: "List threads" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const query = c.req.query();

      // When refresh param is present (ISO8601 datetime, used as cache-buster), trigger EMX idle listener
      if (query["refresh"]) {
        const idleResult = await signalQueue.sendToLongPoller("emx_idle", { accountId });
        if (idleResult.isErr()) {
          logger.warn("Failed to enqueue emx_idle for refresh", { code: "api.threads.idle_enqueue_failed", accountId, error: idleResult.error });
        }
      }

      const q = query["q"];
      if (q) {
        if (q.length < 3 || q.length > 64) {
          return err(c, 400, "Query must be between 3 and 64 characters");
        }

        // The thread content often never names the alias ("meetup@…" for Meetup mail), so an alias
        // containing the query finds threads the vector search misses.
        const aliasesResult = await accountDb.listAliases(accountId);
        if (aliasesResult.isErr()) {
          logger.error(`Failed to list aliases for search: ${aliasesResult.error.message}`, { code: "api.threads.search_aliases_failed", accountId, q, error: aliasesResult.error });
          return err(c, 500, "Internal Server Error");
        }
        const queryLower = q.toLowerCase();
        const matchingAliases = aliasesResult.value.map(alias => alias.aliasAddress).filter(address => address.toLowerCase().includes(queryLower));
        const aliasThreadIdsResult = await threadMatcher.searchByRecipientAddresses(accountId, matchingAliases, 10);
        if (aliasThreadIdsResult.isErr()) {
          logger.error(`Alias search failed: ${aliasThreadIdsResult.error.message}`, { code: "api.threads.search_alias_failed", accountId, q, matchingAliases, error: aliasThreadIdsResult.error });
          return err(c, 503, "Search temporarily unavailable");
        }

        const embeddingResult = await embeddingGenerator.generateForModel(
          q, getPrimaryThreadMatcherRegistry().modelId
        );
        if (embeddingResult.isErr()) {
          logger.error(`Embedding generation failed for search: ${embeddingResult.error.message}`, { code: "api.threads.search_embed_failed", error: embeddingResult.error });
          return err(c, 503, "Search temporarily unavailable");
        }

        const threadIdsResult = await threadMatcher.searchByVector(
          accountId, embeddingResult.value.vector, 10
        );
        if (threadIdsResult.isErr()) {
          logger.error(`Vector search failed: ${threadIdsResult.error.message}`, { code: "api.threads.search_vector_failed", error: threadIdsResult.error });
          return err(c, 503, "Search temporarily unavailable");
        }

        const threadIds = [...new Set([...aliasThreadIdsResult.value, ...threadIdsResult.value])];
        if (threadIds.length === 0) {
          return c.json(page("threads", [], undefined), 200);
        }

        const threadsResult = await threadDb.batchGetThreads(accountId, threadIds);
        if (threadsResult.isErr()) {
          logger.error(`Failed to hydrate search results: ${threadsResult.error.message}`, { code: "api.threads.search_hydrate_failed", error: threadsResult.error });
          return err(c, 500, "Internal Server Error");
        }

        const rank = new Map(threadIds.map((id, index) => [id, index]));
        const ranked = [...threadsResult.value].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
        return c.json(page("threads", ranked.map(toApiThread), undefined), 200);
      }
      const params: ListThreadsParams = {
        ...(query["workflow"] ? { workflow: query["workflow"] as Workflow } : {}),
        ...(query["label"] ? { label: query["label"] } : {}),
        ...(query["status"] ? { status: query["status"] as ThreadStatus } : {}),
        ...(query["cursor"] ? { cursor: query["cursor"] } : {}),
        ...(query["limit"] ? { limit: parseInt(query["limit"], 10) } : {}),
      };
      const result = await threadDb.listThreads(accountId, params);
      if (result.isErr()) {
        logger.error(`Failed to list threads: ${result.error.message}`, { code: "api.threads.list_failed", error: result.error });
        return err(c, 500, "Internal Server Error");
      }
      return c.json(page("threads", result.value.items.map(toApiThread), result.value.nextCursor), 200);
    });

    // -------------------------------------------------------------------------
    // 2. GET /accounts/{accountId}/threads/{threadId} — get thread
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/threads/{threadId}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string() }) },
      middleware: [authz("threads:read", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: ThreadSchema } }, description: "Get thread" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread: ${threadResult.error.message}`, { code: "api.thread.get_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");
      return c.json(toApiThread(thread), 200);
    });

    // -------------------------------------------------------------------------
    // 3. PATCH /accounts/{accountId}/threads/{threadId} — update thread
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "patch",
      path: "/accounts/{accountId}/threads/{threadId}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string() }) },
      middleware: [authz("threads:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: ThreadSchema } }, description: "Update thread" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      logger.info("Updating thread", { code: "api.threads.patch", accountId, threadId });
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for update: ${threadResult.error.message}`, { code: "api.thread.patch_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");
      // The client sends the last signal time it showed the user, so a change made without seeing a
      // newer signal (archiving a thread that just got a reply) is refused rather than applied.
      const ifUnmodifiedSince = c.req.header("If-Unmodified-Since");
      if (ifUnmodifiedSince !== undefined) {
        const shownUntil = DateTime.fromISO(ifUnmodifiedSince);
        if (!shownUntil.isValid) return err(c, 400, "If-Unmodified-Since must be an ISO 8601 timestamp");
        if (DateTime.fromISO(thread.lastSignalAt) > shownUntil) {
          return err(c, 412, "The thread has signals newer than If-Unmodified-Since", "THREAD_HAS_NEWER_SIGNALS", { lastSignalAt: thread.lastSignalAt });
        }
      }
      const body = await zParse(UpdateThreadRequest, c.req.raw);

      if (body.status === "report_violation") {
        const signalsResult = await threadDb.listSignals(accountId, thread.id, { limit: 1 });
        if (signalsResult.isErr()) {
          logger.error(`Failed to list signals for report violation: ${signalsResult.error.message}`, { code: "api.thread.report_violation.list_signals_failed", error: signalsResult.error });
          return err(c, 500, "Internal Server Error");
        }
        const signal = signalsResult.value.items[0];
        if (signal && isEmailSignal(signal)) {
          const senderDomain = signal.data.from.address.includes("@") ? signal.data.from.address.split("@").pop()! : signal.data.from.address;
          const senderETLD1 = getDomain(senderDomain) ?? senderDomain;
          const recipientAddress = signal.data.recipientAddress;
          const saveSenderResult = await accountDb.saveSender(accountId, recipientAddress, senderETLD1, "report_violation");
          if (saveSenderResult.isErr()) {
            logger.error(`Failed to save sender for report violation: ${saveSenderResult.error.message}`, { code: "api.thread.report_violation.save_sender_failed", error: saveSenderResult.error });
            return err(c, 500, "Internal Server Error");
          }
          logger.reportToDevTeam("Thread reported as GDPR violation. Sender domain blocked with report_violation policy and thread deleted.", {
            code: "api.thread.report_violation", signal, thread, senderDomain: senderETLD1,
          });
        }
        const updateResult = await threadDb.updateThread(accountId, thread.id, "deleted", thread.lastSignalAt, {});
        if (updateResult.isErr()) {
          logger.error(`Failed to update thread for report violation: ${updateResult.error.message}`, { code: "api.thread.report_violation.update_failed", error: updateResult.error });
          return err(c, 500, "Internal Server Error");
        }
        return c.json(toApiThread(updateResult.value), 200);
      }

      const fields: UpdateThreadFields = {};
      if (body.urgency !== undefined) fields.urgency = body.urgency;
      if (body.labels !== undefined) fields.labels = body.labels;
      if (body.followupAt !== undefined) fields.followupAt = body.followupAt;
      // A followup (snooze) implies the thread should leave the active list. Unless the caller
      // explicitly sets a status, setting a future followupAt archives the thread; the followup
      // wake-up reactivates it when it fires.
      const status = body.status ?? (body.followupAt ? "archived" : thread.status);
      const lastSignalAt = body.lastSignalAt ?? thread.lastSignalAt;

      if (body.followupAt) {
        const followupTime = new Date(body.followupAt).getTime();
        const now = Date.now();
        if (followupTime < now) return err(c, 400, "followupAt must be in the future");
        if (thread.retentionDuration) {
          const retentionSeconds = durationToSeconds(thread.retentionDuration);
          if (retentionSeconds != null) {
            const expiresAt = new Date(thread.createdAt).getTime() + retentionSeconds * 1000;
            if (followupTime > expiresAt) return err(c, 400, "followupAt exceeds thread retention expiration");
          }
        }
      }

      const statusChanged = status !== thread.status;

      if (body.followupAt) {
        const followupTime = new Date(body.followupAt).getTime();
        const now = Date.now();
        const deltaMs = followupTime - now;

        // SQS DelaySeconds max is 900s (15 min) — use direct SQS for near-future followups,
        // EventBridge Scheduler for anything beyond that threshold.
        if (deltaMs <= 900_000) {
          const delaySeconds = Math.max(0, Math.ceil(deltaMs / 1000));
          const sqsResult = await signalQueue.send("signal_followup", { sqsMessageAttributeMessageType: "signal_followup", accountId, threadId: thread.id, followupAt: body.followupAt }, { delaySeconds });
          if (sqsResult.isErr()) {
            logger.error(`Failed to enqueue near-future followup: ${sqsResult.error.message}`, { code: "api.thread.followup_sqs_failed", error: sqsResult.error });
            return err(c, 500, "Failed to schedule followup");
          }
        } else {
          const scheduleResult = await schedulerClient.createFollowupSchedule({
            accountId, threadId: thread.id, scheduleKeyId: thread.id, fireAt: body.followupAt,
            suffix: "followup",
          });
          if (scheduleResult.isErr()) {
            logger.error(`Failed to create followup schedule: ${scheduleResult.error.message}`, { code: "api.thread.followup_schedule_failed", error: scheduleResult.error });
            return err(c, 500, "Failed to create followup schedule");
          }
        }
      }

      const updateResult = await threadDb.updateThread(accountId, thread.id, status, lastSignalAt, fields);
      if (updateResult.isErr()) {
        logger.error(`Failed to update thread: ${updateResult.error.message}`, { code: "api.thread.update_failed", error: updateResult.error });
        return err(c, 500, "Internal Server Error");
      }

      let updatedThread = updateResult.value;
      if (body.saved !== undefined) {
        // Runs inline, after every other field is written: attachments, then signals, then the thread's
        // own `saved` last. A failure leaves the thread's flag unchanged, so the client's retry redoes it.
        const savedResult = await threadSavedState.apply(thread, body.saved);
        if (savedResult.isErr()) {
          logger.error(`Failed to apply thread saved state: ${savedResult.error.message}`, { code: "api.thread.saved_state_failed", accountId, threadId, saved: body.saved, error: savedResult.error });
          return err(c, 500, "Failed to update saved state");
        }
        // Respond with the real final state (saved, and the restored retention on an unsave).
        const refreshed = await threadDb.getThread(accountId, thread.id);
        if (refreshed.isOk() && refreshed.value) updatedThread = refreshed.value;
      }

      const changedFields = Object.keys(fields).concat(statusChanged ? ["status"] : [], body.saved !== undefined ? ["saved"] : []);
      logger.info("Thread updated", { code: "api.threads.patched", accountId, threadId, changedFields });
      return c.json(toApiThread(updatedThread), 200);
    });

    // -------------------------------------------------------------------------
    // 4. GET /accounts/{accountId}/threads/{threadId}/signals — list signals
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/threads/{threadId}/signals",
      tags: ["Threads"],
      request: {
        params: z.object({ accountId: z.string(), threadId: z.string() }),
        query: z.object({ cursor: z.string().optional() }),
      },
      middleware: [authz("signals:read", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals`)] as const,
      responses: { 200: { content: { "application/json": { schema: ListSignalsResponse } }, description: "List signals for thread" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for listing signals: ${threadResult.error.message}`, { code: "api.thread.list_signals_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");
      const query = c.req.query();
      // Calendar cards are collapsed per page, so the page is as large as listSignals allows: a
      // meeting's versions then land on the same page and its card shows its current state.
      const params: PageParams = {
        ...(query["cursor"] ? { cursor: query["cursor"] } : {}),
        limit: THREAD_SIGNALS_PAGE_SIZE,
      };
      const result = await threadDb.listSignals(accountId, thread.id, params);
      if (result.isErr()) {
        logger.error(`Failed to list signals: ${result.error.message}`, { code: "api.thread.list_signals_failed", error: result.error });
        return err(c, 500, "Internal Server Error");
      }
      if (result.value.items.length > MANY_THREAD_SIGNALS) {
        logger.reportToDevTeam(`Thread has more than ${MANY_THREAD_SIGNALS} signals; calendar cards are collapsed within each page of ${THREAD_SIGNALS_PAGE_SIZE}.`, {
          code: "api.thread.many_signals",
          levelThreshold: 20,
          accountId,
          threadId: thread.id,
          count: result.value.items.length,
          hasMore: result.value.nextCursor !== undefined,
        });
      }

      const signals = result.value.items;
      const calendarMeetingSignals = signals.filter(isCalendarMeetingSignal);

      // Collapse each event's invite/update/cancellation signals into one card. Superseded
      // snapshots are dropped; the winner carries derived cancelledAt/previousValues.
      const collapse = collapseCalendarSignals(calendarMeetingSignals);
      const winners = calendarMeetingSignals.filter(s => collapse.winners.has(s.id));
      const rsvpsResult = await threadDb.getCalendarRsvps(accountId, winners);
      if (rsvpsResult.isErr()) {
        logger.error(`Failed to read calendar RSVPs for thread signals: ${rsvpsResult.error.message}`, { code: "api.thread.list_signals_rsvp_failed", accountId, threadId: thread.id, error: rsvpsResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const rsvps = rsvpsResult.value;
      for (const orphan of collapse.orphans) {
        logger.warn("Calendar update/cancellation has no prior invite in the loaded thread signals; returning best-effort card without a previous-values diff.", {
          code: "api.thread.calendar_collapse_orphan",
          levelThreshold: 2,
          accountId, threadId: thread.id, calendarEvent: orphan.calendarEvent, reason: orphan.reason,
        });
      }

      const enrichedSignals: Api.Signal[] = [];
      for (const signal of signals) {
        // An RSVP is shown on the card of the meeting message it answers, never on its own.
        if (isCalendarRsvpSignal(signal)) continue;
        const apiSignalResult = signalTransformer.toApiSignal(signal, contentCdnBaseUrl);
        if (apiSignalResult.isErr()) continue;
        if (isCalendarMeetingSignal(signal)) {
          // Drop snapshots that lost to a later invite/cancellation in their event group.
          if (collapse.superseded.has(signal.id)) continue;
          const apiSignal = apiSignalResult.value as Extract<Api.Signal, { type: "calendar_event" }>;
          const calendarEnrichment = collapse.winners.get(signal.id) ?? {};
          const rsvpResponse = rsvps.get(signal.id);
          enrichedSignals.push({ ...apiSignal, data: { ...apiSignal.data, ...calendarEnrichment, ...(rsvpResponse ? { rsvpResponse } : {}) } });
          continue;
        }
        enrichedSignals.push(apiSignalResult.value);
      }

      return c.json(page("signals", enrichedSignals, result.value.nextCursor), 200);
    });

    // -------------------------------------------------------------------------
    // 5. POST /accounts/{accountId}/threads/{threadId}/signals — create draft
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/threads/{threadId}/signals",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals`)] as const,
      responses: { 201: { content: { "application/json": { schema: SignalSchema } }, description: "Create draft signal" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      logger.info("Creating draft signal", { code: "api.threads.create_signal", accountId, threadId });
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for creating signal: ${threadResult.error.message}`, { code: "api.thread.create_signal_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread || thread.status === "deleted") return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");
      const body = await zParse(CreateDraftSignalRequest, c.req.raw);
      // linkedSignalId is not validated here — a lookup now would only prove the signal exists
      // at creation time, not at send time (arbitrarily later), which is the point it actually
      // matters. DraftSendWorker resolves it when sending and handles it being gone by then.
      const now = DateTime.utc().toISO()!;
      const id = generateId("sgn-");
      const signal: Signal = {
        id,
        signalLookupId: id,
        threadId: thread.id,
        accountId,
        source: "user",
        type: "email",
        status: "draft",
        labels: [],
        createdAt: now,
        data: {
          receivedAt: now,
          from: body.from as OutboundEmailSignalData["from"],
          to: body.to as OutboundEmailSignalData["to"],
          cc: (body.cc ?? []) as OutboundEmailSignalData["cc"],
          bcc: (body.bcc ?? []) as OutboundEmailSignalData["bcc"],
          subject: body.subject,
          ...(body.body != null ? { textBody: body.body } : {}),
          ...(body.linkedSignalId != null ? { linkedSignalId: body.linkedSignalId } : {}),
          attachments: [],
          headers: {},
          recipientAddress: body.from.address,
          actions: [],
          tags: [],
          summary: "",
          s3Key: "",
        },
      };
      const createResult = await threadDb.createSignal(signal);
      if (createResult.isErr()) {
        logger.error(`Failed to create draft signal: ${createResult.error.message}`, { code: "api.thread.create_signal_failed", error: createResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const draftThreadUpdateResult = await threadDb.updateThread(accountId, thread.id, thread.status, now, {});
      if (draftThreadUpdateResult.isErr()) { logger.warn("Failed to update thread recency after draft creation", { code: "api.thread.create_signal.update_thread_failed", accountId, threadId, error: draftThreadUpdateResult.error }); }
      logger.info("Draft signal created", { code: "api.threads.signal_created", accountId, threadId, signalId: id });
      const createdApi = transformSignal(createResult.value);
      if (createdApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json(createdApi.value, 201);
    });

    // -------------------------------------------------------------------------
    // 6. PUT /accounts/{accountId}/threads/{threadId}/signals/{id} — replace draft
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "put",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: SignalSchema } }, description: "Replace draft signal" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalId = c.req.param("id")!;
      logger.info("Replacing draft signal", { code: "api.threads.replace_signal", accountId, threadId, signalId });
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for replacing signal: ${threadResult.error.message}`, { code: "api.signal.update_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");
      const signalResult = await threadDb.getSignalById(accountId, signalId, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for replacement: ${signalResult.error.message}`, { code: "api.signal.get_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (signal.threadId !== thread.id) return err(c, 400, "Signal does not belong to this thread", "SIGNAL_THREAD_MISMATCH");
      if (signal.status === "sent") return err(c, 400, "Signal already sent", "SIGNAL_ALREADY_SENT");
      if (signal.status !== "draft") return err(c, 400, "Only draft signals can be replaced", "SIGNAL_NOT_DRAFT");
      const body = await zParse(ReplaceDraftSignalRequest, c.req.raw);
      const updateResult = await threadDb.updateSignal(accountId, signal.signalLookupId, {
        from: body.from as OutboundEmailSignalData["from"],
        to: body.to as OutboundEmailSignalData["to"],
        cc: (body.cc ?? []) as OutboundEmailSignalData["cc"],
        bcc: (body.bcc ?? []) as OutboundEmailSignalData["bcc"],
        subject: body.subject,
        ...(body.body != null ? { textBody: body.body } : {}),
      });
      if (updateResult.isErr()) {
        logger.error(`Failed to replace draft signal: ${updateResult.error.message}`, { code: "api.signal.update_failed", error: updateResult.error });
        return err(c, 500, "Internal Server Error");
      }
      logger.info("Draft signal replaced", { code: "api.threads.signal_replaced", accountId, threadId, signalId });
      const replacedApi = transformSignal(updateResult.value);
      if (replacedApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json(replacedApi.value, 200);
    });

    // -------------------------------------------------------------------------
    // 7. POST /accounts/{accountId}/threads/{threadId}/signals/{id}/send
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}/send",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: z.object({}) } }, description: "Send draft signal" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalId = c.req.param("id")!;
      logger.info("Sending draft signal", { code: "api.threads.send", accountId, threadId, signalId });

      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for signal send: ${threadResult.error.message}`, { code: "api.signal_send.get_thread_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");

      const signalResult = await threadDb.getSignalById(accountId, signalId, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for send: ${signalResult.error.message}`, { code: "api.signal_send.get_signal_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (!isEmailSignal(signal)) return err(c, 400, "Only email signals can be sent", "SIGNAL_NOT_DRAFT");
      if (signal.threadId !== thread.id) return err(c, 400, "Signal does not belong to this thread", "SIGNAL_THREAD_MISMATCH");
      if (signal.status !== "draft") return err(c, 400, "Only draft signals can be sent", "SIGNAL_NOT_DRAFT");

      // Re-validate address format (cheap, in-process) at the point the draft actually goes out
      // — schema validation at create/replace/patch time covers the common path, but this
      // catches drafts written before that validation existed and any other way an address could
      // still be malformed. Same syntax check SES itself would apply ("Illegal address"). MX/DNS
      // validation is a real network lookup per domain — too expensive for this request/response
      // cycle — so it runs in DraftSendWorker, off the request path, right before the SES call.
      const invalidAddresses = [signal.data.from.address, ...signal.data.to.map(r => r.address)]
        .filter(address => !isValidEmail(address, logger));
      if (invalidAddresses.length > 0) {
        return err(c, 400, "Invalid recipient or sender address", "INVALID_EMAIL", { invalidAddresses });
      }

      if (signal.data.from.address !== thread.recipientAddress) {
        logger.reportToDevTeam("Draft send: from address does not match thread alias — rejecting.", {
          code: "draft_send.from_address_mismatch", signal, thread,
          fromAddress: signal.data.from.address, threadRecipientAddress: thread.recipientAddress,
        });
        return err(c, 422, "From address does not match thread alias");
      }

      // ── Undo-send mechanism ──────────────────────────────────────────────
      // SQS delay = undo window. If user cancels (PATCHes back to draft),
      // the delayed SQS message fires but DraftSendWorker discards it.
      const undoWindowSeconds = computeUndoWindowSeconds("textBody" in signal.data ? signal.data.textBody : undefined);
      const sendInitiatedAt = DateTime.utc().toISO()!;
      const undoExpiresAt = DateTime.utc().plus({ seconds: undoWindowSeconds }).toISO()!;

      if (!draftSendDispatcher) {
        logger.error("Service dependency not configured at runtime — this indicates a missing environment variable or initialization failure.", { code: "api.signal_send.not_configured" });
        return err(c, 501, "Send not configured");
      }
      const sqsResult = await draftSendDispatcher.dispatch({ signalId: signal.id, accountId, threadId, sendInitiatedAt }, undoWindowSeconds);
      if (sqsResult.isErr()) {
        logger.error(`Failed to dispatch draft send: ${sqsResult.error.message}`, { code: "api.signal_send.dispatch_failed", error: sqsResult.error });
        return err(c, 500, "Internal Server Error");
      }

      const updateResult = await threadDb.updateSignalSendStatus(accountId, signal.signalLookupId, { status: "pending_send", sendInitiatedAt });
      if (updateResult.isErr()) {
        logger.error(`Failed to update signal send status: ${updateResult.error.message}`, { code: "api.signal_send.status_update_failed", error: updateResult.error });
        return err(c, 500, "Internal Server Error");
      }

      logger.info("Draft queued for send", { code: "api.threads.signal_send_queued", accountId, threadId, signalId });
      const sentApi = transformSignal(updateResult.value);
      if (sentApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json({ ...sentApi.value, undoExpiresAt }, 200);
    });

    // -------------------------------------------------------------------------
    // 8. POST /accounts/{accountId}/threads/{threadId}/unsubscribe
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/threads/{threadId}/unsubscribe",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}`)] as const,
      responses: {
        200: { content: { "application/json": { schema: z.object({ status: z.string(), url: z.string().optional() }) } }, description: "Unsubscribe initiated and thread archived" },
      },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      logger.info("Unsubscribing from thread", { code: "api.threads.unsubscribe", accountId, threadId });
      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for unsubscribe: ${threadResult.error.message}`, { code: "api.unsubscribe.get_thread_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");

      const signalsResult = await threadDb.listSignals(accountId, thread.id, { limit: 20 });
      if (signalsResult.isErr()) {
        logger.error(`Failed to list signals for unsubscribe: ${signalsResult.error.message}`, { code: "api.unsubscribe.list_signals_failed", error: signalsResult.error });
        return err(c, 500, "Internal Server Error");
      }

      const emailSignal = signalsResult.value.items.find(
        (s): s is Signal => s.type === "email" && s.source === "email" && Boolean((s.data as Signal["data"]).unsubscribe),
      );
      if (!emailSignal) return err(c, 400, "No unsubscribe info available for this thread");

      const unsubscribe = emailSignal.data.unsubscribe!;

      if (unsubscribe.type === "server") {
        const unsubscribeResult = await sendOneClickUnsubscribe(unsubscribe.url);
        if (unsubscribeResult.isErr()) {
          if (unsubscribeResult.error.kind === "http_error") {
            logger.warn("Unsubscribe POST returned non-2xx.", {
              code: "unsubscribe.post_failed", signal: emailSignal, thread, url: unsubscribe.url, statusCode: unsubscribeResult.error.statusCode,
            });
            return err(c, 503, "Unsubscribe endpoint returned an error");
          }
          logger.warn("Unsubscribe POST failed — network error or timeout.", {
            code: "unsubscribe.post_error", signal: emailSignal, thread, url: unsubscribe.url, error: unsubscribeResult.error.cause,
          });
          return err(c, 503, "Failed to reach unsubscribe endpoint");
        }
      }

      if (unsubscribe.type === "mailto") {
        logger.reportToDevTeam("Unsubscribe via mailto — user must complete externally.", {
          code: "unsubscribe.mailto_pending", signal: emailSignal, thread, url: unsubscribe.url,
        });
      }

      const archiveResult = await threadDb.updateThread(accountId, thread.id, "archived", thread.lastSignalAt, {});
      if (archiveResult.isErr()) {
        logger.error(`Failed to archive thread after unsubscribe: ${archiveResult.error.message}`, { code: "api.unsubscribe.archive_failed", error: archiveResult.error });
        return err(c, 500, "Internal Server Error");
      }

      const responseUrl = unsubscribe.type !== "server" ? unsubscribe.url : undefined;
      logger.info("Thread unsubscribed and archived", { code: "api.threads.unsubscribed", accountId, threadId, unsubscribeType: unsubscribe.type });
      return c.json({ status: "unsubscribed", ...(responseUrl ? { url: responseUrl } : {}) }, 200);
    });

    // -------------------------------------------------------------------------
    // 9. POST /accounts/{accountId}/threads/{threadId}/signals/{id}/rsvp
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}/rsvp",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: SignalSchema } }, description: "RSVP to calendar invite" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalId = c.req.param("id")!;
      logger.info("Processing RSVP", { code: "api.threads.rsvp", accountId, threadId, signalId });
      if (!emailService || !calendarForwarder) {
        logger.error("Service dependency not configured at runtime — this indicates a missing environment variable or initialization failure.", { code: "api.rsvp.not_configured" });
        return err(c, 501, "RSVP not configured");
      }

      const threadResult = await threadDb.getThread(accountId, threadId);
      if (threadResult.isErr()) {
        logger.error(`Failed to get thread for RSVP: ${threadResult.error.message}`, { code: "api.rsvp.get_thread_failed", error: threadResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const thread = threadResult.value;
      if (!thread) return err(c, 404, "Thread not found", "THREAD_NOT_FOUND");

      const signalResult = await threadDb.getSignalById(accountId, signalId, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for RSVP: ${signalResult.error.message}`, { code: "api.rsvp.get_signal_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (signal.threadId !== thread.id) return err(c, 400, "Signal does not belong to this thread", "SIGNAL_THREAD_MISMATCH");
      if (!isCalendarMeetingSignal(signal)) return err(c, 400, "Signal is not a calendar event", "NOT_CALENDAR_EVENT");

      const calendarData = signal.data;
      const body = await zParse(RsvpRequest, c.req.raw);

      const emailSignalResult = await threadDb.getSignalById(accountId, calendarData.linkedSignalId, thread.id);
      const emailSignal = emailSignalResult.isOk() ? emailSignalResult.value : null;
      const recipientAddress = emailSignal?.data && "recipientAddress" in emailSignal.data ? (emailSignal.data as { recipientAddress: string }).recipientAddress : "";

      if (!recipientAddress) return err(c, 400, "Cannot determine alias address for RSVP", "NO_ALIAS_ADDRESS");

      const aliasDomain = recipientAddress.split("@")[1] ?? "";
      const domainResult = await accountDb.getDomainByName(accountId, aliasDomain);
      if (domainResult.isErr()) {
        logger.error(`Failed to get domain for RSVP: ${domainResult.error.message}`, { code: "api.rsvp.get_domain_failed", error: domainResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const domain = domainResult.value;

      if (!domain?.senderSetupComplete) {
        const now = DateTime.utc().toISO()!;
        const misconfigSignalId = generateId("sgn-");
        const misconfigSignal: Signal<DomainMisconfigurationData> = {
          id: misconfigSignalId,
          signalLookupId: misconfigSignalId,
          threadId: thread.id,
          accountId,
          source: "signal",
          type: "domain_misconfiguration",
          status: "active",
          labels: [],
          createdAt: now,
          data: {
            reason: "DKIM + SPF not configured for alias domain",
            linkedSignalId: signal.id,
            aliasAddress: recipientAddress,
            domain: aliasDomain,
          },
        };
        const misconfigSaveResult = await threadDb.saveSignal(misconfigSignal);
        if (misconfigSaveResult.isErr()) { logger.warn("Failed to save domain misconfiguration signal", { code: "api.rsvp.save_misconfig_failed", accountId, error: misconfigSaveResult.error }); }
        return err(c, 422, "Domain misconfiguration", "DOMAIN_MISCONFIGURATION", { domain: aliasDomain, reason: "DKIM + SPF not configured for alias domain" });
      }

      // Determine the invite's cancellation state from its latest COLLAPSED state, not the single
      // stored signal: a later CANCEL (or a CANCEL since reinstated by a newer REQUEST) is only
      // visible across the whole event group. sendRsvpToOrganizer validates the rest of RSVP
      // eligibility (schedulable REQUEST, organizer present) from the invite itself; `cancelled`
      // is the one fact it cannot derive from a single record, so we compute it here and pass it.
      const groupResult = await threadDb.listSignals(accountId, thread.id, { limit: 100 });
      if (groupResult.isErr()) {
        logger.error(`Failed to load calendar group for RSVP eligibility: ${groupResult.error.message}`, { code: "api.rsvp.load_group_failed", error: groupResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const groupSignals = groupResult.value.items
        .filter(isCalendarMeetingSignal)
        .filter(s => calendarMeetingKey(s.data) === calendarMeetingKey(calendarData));
      // All groupSignals are one meeting, so collapse yields exactly one winner. We respond to
      // — and record against — the WINNER (the event's current state), not whichever signal the
      // request URL happened to name; a superseded invite must still resolve to the live event.
      const collapse = collapseCalendarSignals(groupSignals);
      const [winnerId, winnerEnrichment] = [...collapse.winners.entries()][0] ?? [signal.id, undefined];
      const winnerSignal = groupSignals.find(s => s.id === winnerId) ?? signal;
      const winnerInvite = winnerSignal.data;
      const inviteCancelled = winnerEnrichment?.cancelledAt !== undefined;

      const rsvpResult = await calendarForwarder.sendRsvpToOrganizer(
        {
          decision: body.decision,
          originalCalendarMeetingInvite: winnerInvite,
          cancelled: inviteCancelled,
          aliasAddress: recipientAddress,
          fromAddress: recipientAddress,
          accountId,
          calendarSignalId: winnerSignal.id,
          threadId,
        },
        logger,
      );

      if (rsvpResult.isErr()) return err(c, 422, "Failed to send RSVP", "RSVP_SEND_FAILED");

      // Recorded against the winner — the event's current state, which is what the reply responded to.
      // When the reply was actually relayed, persist its outbound SES messageId + gsi3pk so a later
      // bounce (arriving as an inbound DSN) resolves back to this event instead of being blocked.
      const rsvpResponse = { decision: body.decision, respondedAt: DateTime.utc().toISO()! };
      const sentRsvpMessageId = rsvpResult.value.messageId;
      const recordResult = await threadDb.setCalendarEventRsvp(
        accountId,
        winnerSignal,
        rsvpResponse,
        sentRsvpMessageId ? { sesMessageId: sentRsvpMessageId, outboundMsgId: rsvpResult.value.outboundMsgId } : undefined,
      );
      if (recordResult.isErr()) {
        logger.error(`Failed to save RSVP on calendar event: ${recordResult.error.message}`, { code: "api.rsvp.save_failed", error: recordResult.error });
        return err(c, 500, "Internal Server Error");
      }

      // The fire-time check already drops an answered RSVP reminder; deleting it saves the wasted fire.
      if (schedulerClient && DateTime.fromISO(winnerInvite.startTime, { zone: "utc" }) > DateTime.utc()) {
        const scheduleName = buildCalendarScheduleName(accountId, winnerSignal.signalLookupId, calendarEventSortKey(winnerInvite), "rsvp_reminder");
        const deleteResult = await schedulerClient.deleteFollowup(scheduleName);
        if (deleteResult.isErr()) {
          logger.warn("Failed to delete RSVP reminder schedule — fire-time check will handle.", { code: "rsvp.cancel.delete_failed", winnerSignal, thread, scheduleName, error: deleteResult.error });
        }
      }

      logger.info("RSVP sent", { code: "api.threads.rsvp_sent", accountId, threadId, signalId, decision: body.decision, calendarEvent: winnerSignal });
      const apiEventResult = transformSignal(winnerSignal);
      if (apiEventResult.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      const apiEvent = apiEventResult.value as Extract<Api.Signal, { type: "calendar_event" }>;
      return c.json({ ...apiEvent, data: { ...apiEvent.data, ...(winnerEnrichment ?? {}), rsvpResponse } }, 200);
    });

    // -------------------------------------------------------------------------
    // 10. GET /accounts/{accountId}/threads/{threadId}/signals/{id} — get single signal
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:read", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: SignalSchema } }, description: "Get signal" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalResult = await threadDb.getSignalById(accountId, c.req.param("id")!, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal: ${signalResult.error.message}`, { code: "api.signal.get_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      const getApi = transformSignal(signal);
      if (getApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json(getApi.value, 200);
    });

    // -------------------------------------------------------------------------
    // 11. GET /accounts/{accountId}/threads/{threadId}/signals/{id}/raw — raw email redirect
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}/raw",
      tags: ["Threads"],
      request: {
        params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }),
        // `display` (default): the sanitized, size-bounded copy for on-screen viewing.
        // `original`: the true, unmodified raw email for download.
        query: z.object({ type: z.enum(["display", "original"]).optional() }),
      },
      middleware: [authz("signals:read", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 307: { description: "Redirect to the raw email (CDN for display, presigned S3 for original)" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const type = c.req.query("type") === "original" ? "original" : "display";
      const signalResult = await threadDb.getSignalById(accountId, c.req.param("id")!, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for raw email: ${signalResult.error.message}`, { code: "api.signal.get_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (!isEmailSignal(signal)) return err(c, 400, "Signal is not an email", "SIGNAL_NOT_FOUND");
      if (!signal.data.s3Key) return err(c, 404, "Raw email not available", "SIGNAL_NOT_FOUND");

      // Download: the true, unmodified original at signal.data.s3Key (email bucket, which has
      // no CDN route) via a short-lived presigned S3 URL. This is the ONLY path that exposes
      // the original — viewing never does.
      if (type === "original") {
        const url = await emailContentStore.getRawEmailUrl(signal);
        if (!url) return err(c, 404, "Raw email not available", "SIGNAL_NOT_FOUND");
        return c.redirect(url, 307);
      }

      // Display: the sanitized copy (attachments stripped, small inline images kept — built by
      // the content sanitizer, see raw-email-display.ts), served through the content CDN. Its key
      // is deterministic — the sanitizer uploads it under the same content prefix used for
      // extracted assets — so we reconstruct it here rather than persisting it on the signal. We
      // never fall back to the original; that would leak unsanitized bytes and the full-size
      // original through a viewing path. If the sanitizer failed to produce the copy the CDN
      // returns 404 and the client renders an "unavailable" notice.
      const displayRawS3Key = `content/accounts/${accountId}/extracted/${signal.signalLookupId}/raw-display.eml`;
      return c.redirect(`${contentCdnBaseUrl}/${displayRawS3Key}`, 307);
    });

    // -------------------------------------------------------------------------
    // 12. PATCH /accounts/{accountId}/threads/{threadId}/signals/{id} — update signal
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "patch",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: SignalSchema } }, description: "Update signal" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalId = c.req.param("id")!;
      logger.info("Updating signal", { code: "api.threads.patch_signal", accountId, threadId, signalId });
      const signalResult = await threadDb.getSignalById(accountId, signalId, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for update: ${signalResult.error.message}`, { code: "api.signal.get_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (signal.status === "sent") return err(c, 400, "Signal already sent", "SIGNAL_ALREADY_SENT");
      if (signal.status !== "draft" && signal.status !== "pending_send") return err(c, 400, "Only draft or pending signals can be updated", "SIGNAL_NOT_EDITABLE");

      const body = await zParse(UpdateSignalRequest, c.req.raw);

      // If pending_send, only status change to "draft" is allowed
      if (signal.status === "pending_send") {
        const hasContentFields = body.subject !== undefined || body.body !== undefined || body.from !== undefined || body.to !== undefined;
        if (hasContentFields && body.status !== "draft") return err(c, 400, "Pending signals can only be reverted to draft", "INVALID_STATUS_TRANSITION");
        if (body.status !== "draft") return err(c, 400, "Pending signals can only be reverted to draft", "INVALID_STATUS_TRANSITION");
        const updateResult = await threadDb.updateSignalSendStatus(accountId, signal.signalLookupId, { status: "draft", sendInitiatedAt: null });
        if (updateResult.isErr()) {
          logger.error(`Failed to revert signal to draft: ${updateResult.error.message}`, { code: "api.signal.update_failed", error: updateResult.error });
          return err(c, 500, "Internal Server Error");
        }
        logger.info("Signal reverted to draft", { code: "api.threads.signal_patched", accountId, threadId, signalId, statusTransition: "pending_send→draft" });
        const revertedApi = transformSignal(updateResult.value);
        if (revertedApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
        return c.json(revertedApi.value, 200);
      }

      // Normal draft edit (subject, body, from, to). The API contract uses `body`; the DB stores
      // the markdown source as `textBody` — map across the boundary here.
      const { body: draftBody, ...restBody } = body;
      const signalUpdate = { ...restBody, ...(draftBody != null ? { textBody: draftBody } : {}) };
      const updateResult = await threadDb.updateSignal(accountId, signal.signalLookupId, signalUpdate as Parameters<typeof threadDb.updateSignal>[2]);
      if (updateResult.isErr()) {
        logger.error(`Failed to update signal: ${updateResult.error.message}`, { code: "api.signal.update_failed", error: updateResult.error });
        return err(c, 500, "Internal Server Error");
      }
      logger.info("Signal updated", { code: "api.threads.signal_patched", accountId, threadId, signalId });
      const updatedApi = transformSignal(updateResult.value);
      if (updatedApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json(updatedApi.value, 200);
    });

    // -------------------------------------------------------------------------
    // 13. DELETE /accounts/{accountId}/threads/{threadId}/signals/{id} — delete signal
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "delete",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}",
      tags: ["Threads"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/threads/${c.req.param("threadId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 204: { description: "Signal deleted" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const signalId = c.req.param("id")!;
      logger.info("Deleting signal", { code: "api.threads.delete_signal", accountId, threadId, signalId });
      const signalResult = await threadDb.getSignalById(accountId, signalId, threadId);
      if (signalResult.isErr()) {
        logger.error(`Failed to get signal for deletion: ${signalResult.error.message}`, { code: "api.signal.delete_failed", error: signalResult.error });
        return err(c, 500, "Internal Server Error");
      }
      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (signal.status === "sent") return err(c, 400, "Signal already sent", "SIGNAL_ALREADY_SENT");
      if (signal.status !== "draft") return err(c, 400, "Only draft signals can be deleted", "SIGNAL_NOT_DRAFT");
      const deleteResult = await threadDb.deleteSignal(accountId, signal.signalLookupId);
      if (deleteResult.isErr()) {
        logger.error(`Failed to delete signal: ${deleteResult.error.message}`, { code: "api.signal.delete_failed", error: deleteResult.error });
        return err(c, 500, "Internal Server Error");
      }
      logger.info("Signal deleted", { code: "api.threads.signal_deleted", accountId, threadId, signalId });
      return new Response(null, { status: 204 });
    });

    // -------------------------------------------------------------------------
    // 14. POST /accounts/{accountId}/threads/{threadId}/signals/{id}/reprocess
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/threads/{threadId}/signals/{id}/reprocess",
      tags: ["Admin"],
      request: { params: z.object({ accountId: z.string(), threadId: z.string(), id: z.string() }) },
      middleware: [authz("management:write", "reindex")] as const,
      responses: { 200: { content: { "application/json": { schema: SignalSchema } }, description: "Signal reprocessed" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const threadId = c.req.param("threadId")!;
      const id = c.req.param("id")!;
      logger.info("Reprocessing signal", { code: "api.threads.reprocess", accountId, threadId, signalId: id });
      const lookupResult = await threadDb.getSignalById(accountId, id, threadId);
      if (lookupResult.isErr()) { logger.error(`Failed to load signal for reprocess: ${lookupResult.error.message}`, { code: "api.reprocess.get_signal_failed", accountId, signalId: id, threadId, error: lookupResult.error }); return err(c, 500, "Internal Server Error"); }
      if (!lookupResult.value) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      const signal = lookupResult.value;
      if (!isEmailSignal(signal) || !isInboundEmailSignalData(signal.data)) return err(c, 400, "Only received email signals can be reprocessed");
      const result = await signalReprocessor.reprocessSignal({ ...signal, data: signal.data });
      if (result.isErr()) {
        const { error } = result;
        if (error.kind === "thread_id_collision") { logger.error("Thread-id collision while reprocessing signal.", { code: "api.reprocess.thread_id_collision", accountId, signalId: id, threadId, error }); return err(c, 409, "The thread for this signal conflicts with an existing conversation", "THREAD_ID_COLLISION"); }
        if (error.message === "Signal has no s3Key — cannot reprocess") {
          return err(c, 400, error.message);
        }
        logger.error(`Signal reprocess failed with an unexpected processor error: ${error.message}`, { code: "api.reprocess.failed", accountId, signalId: id, threadId, error });
        return err(c, 500, "Reprocess failed", undefined, error.message);
      }
      logger.info("Signal reprocessed", { code: "api.threads.reprocessed", accountId, threadId, signalId: id });
      const reprocessedApi = transformSignal(result.value);
      if (reprocessedApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json(reprocessedApi.value, 200);
    });
  }
}
