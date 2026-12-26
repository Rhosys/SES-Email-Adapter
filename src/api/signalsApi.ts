import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { DateTime } from "luxon";
import { getDomain } from "tldts";
import { zParse } from "./validate.js";
import { toApiThread, SignalTransformer } from "./signal-transforms.js";
import { isEmailSignal, isInboundEmailSignalData, resolveEffectiveSenderPolicy } from "../types/index.js";
import type { InboundEmailSignalData } from "../types/index.js";
import type { Result } from "neverthrow";
import type { Signal, MatchedRuleResult, PageParams } from "../types/index.js";
import type { Pagination } from "../types/index.js";
import type { ThreadDatabase } from "../database/thread-database.js";
import type { AccountDatabase } from "../database/account-database.js";
import type { Logger } from "../logger.js";
import type { ProcessorError, ThreadIdCollisionError } from "../errors.js";
import { QuarantineResponse } from "./requests.js";
import { ListSignalsResponse } from "./schemas.js";
import type * as Api from "./schemas.js";
import type { AppEnv, RouteHelpers } from "./route-helpers.js";

export interface SignalReprocessor {
  reprocessSignal(signal: Signal<InboundEmailSignalData>, opts?: { skipNotify?: boolean; skipAllMatchedRuleStatusActions?: boolean; resumeFromIngestedSignal?: boolean }): Promise<Result<Signal, ProcessorError | ThreadIdCollisionError>>;
}

function page<K extends string, T>(key: K, items: T[], nextCursor?: string): Record<K, T[]> & { pagination: Pagination } {
  return { [key]: items, pagination: { cursor: nextCursor ?? null } } as Record<K, T[]> & { pagination: Pagination };
}

export class SignalsApi {
  constructor(
    private readonly threadDb: ThreadDatabase,
    private readonly accountDb: AccountDatabase,
    private readonly logger: Logger,
    private readonly contentCdnBaseUrl: string,
    private readonly signalReprocessor: SignalReprocessor,
  ) {}

  register(app: OpenAPIHono<AppEnv>, { authz, err, route }: RouteHelpers): void {
    const { threadDb, accountDb, logger, contentCdnBaseUrl, signalReprocessor } = this;
    const signalTransformer = new SignalTransformer(logger);

    // -------------------------------------------------------------------------
    // 1. GET /accounts/{accountId}/signals — list quarantined signals
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "get",
      path: "/accounts/{accountId}/signals",
      tags: ["Signals"],
      request: {
        params: z.object({ accountId: z.string() }),
        query: z.object({ status: z.string(), cursor: z.string().optional(), limit: z.string().optional() }),
      },
      middleware: [authz("signals:read", c => `accounts/${c.req.param("accountId")!}/signals`)] as const,
      responses: { 200: { content: { "application/json": { schema: ListSignalsResponse } }, description: "List quarantined signals" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const query = c.req.query();
      const status = query["status"];
      const validStatuses = ["quarantined", "quarantine_visible", "quarantine_hidden", "blocked", "block_hidden", "block_reject"] as const;
      if (!validStatuses.includes(status as typeof validStatuses[number])) {
        return err(c, 400, "status query param must be one of: quarantined, quarantine_visible, quarantine_hidden, blocked, block_hidden, block_reject", "INVALID_STATUS");
      }
      const params: PageParams = {
        ...(query["cursor"] ? { cursor: query["cursor"] } : {}),
        ...(query["limit"] ? { limit: parseInt(query["limit"], 10) } : {}),
      };
      const partition = (status === "blocked" || status === "block_hidden" || status === "block_reject") ? "blocked" : "quarantined";
      const result = await threadDb.listPreThreadSignals(accountId, partition, params);
      if (result.isErr()) { logger.error("Failed to list signals.", { code: "api.signals.list_failed", error: result.error }); return err(c, 500, "Internal Server Error"); }
      let items = (status === "quarantine_visible" || status === "quarantine_hidden" || status === "block_hidden" || status === "block_reject")
        ? result.value.items.filter(s => s.status === status)
        : result.value.items;

      // Hard cap: never return blocked/violation signals older than 30 days
      if (partition === "blocked") {
        const thirtyDaysAgo = DateTime.utc().minus({ days: 30 }).toISO()!;
        items = items.filter(s => s.createdAt >= thirtyDaysAgo);
      }

      // Apply after/before/sender filters (post-query — GSI sort key is signal.id, not a date)
      const afterParam = query["after"];
      const beforeParam = query["before"];
      const senderParam = query["sender"];
      if (afterParam) {
        items = items.filter(s => s.createdAt >= afterParam);
      }
      if (beforeParam) {
        items = items.filter(s => s.createdAt <= beforeParam);
      }
      if (senderParam) {
        const senderLower = senderParam.toLowerCase();
        items = items.filter(s => isEmailSignal(s) && s.data.from.address.toLowerCase().includes(senderLower));
      }

      const apiSignals: Api.Signal[] = [];
      for (const s of items) {
        const apiSignalResult = signalTransformer.toApiSignal(s, contentCdnBaseUrl);
        if (apiSignalResult.isErr()) continue;
        apiSignals.push(apiSignalResult.value);
      }
      return c.json(page("signals", apiSignals, result.value.nextCursor), 200);
    });

    // -------------------------------------------------------------------------
    // 2. POST /accounts/{accountId}/signals/{id}/quarantineResponse
    // -------------------------------------------------------------------------
    app.openapi(route({
      method: "post",
      path: "/accounts/{accountId}/signals/{id}/quarantineResponse",
      tags: ["Signals"],
      request: { params: z.object({ accountId: z.string(), id: z.string() }) },
      middleware: [authz("signals:write", c => `accounts/${c.req.param("accountId")!}/signals/${c.req.param("id")!}`)] as const,
      responses: { 200: { content: { "application/json": { schema: z.object({}) } }, description: "Quarantine response" } },
    }), async (c) => {
      const accountId = c.req.param("accountId")!;
      const signalId = c.req.param("id")!;
      logger.info("Processing quarantine response", { code: "api.signals.quarantine_response", accountId, signalId });

      // Signal is quarantined or blocked — try both partitions
      let signalResult = await threadDb.getSignalById(accountId, signalId, "QUARANTINED");
      if (signalResult.isErr()) { logger.error("Failed to get quarantined signal.", { code: "api.quarantine_response.get_signal_failed", error: signalResult.error }); return err(c, 500, "Internal Server Error"); }
      if (!signalResult.value) {
        signalResult = await threadDb.getSignalById(accountId, signalId, "BLOCKED");
        if (signalResult.isErr()) { logger.error("Failed to get blocked signal.", { code: "api.quarantine_response.get_signal_failed", error: signalResult.error }); return err(c, 500, "Internal Server Error"); }
      }

      const signal = signalResult.value;
      if (!signal) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      if (signal.status !== "quarantine_visible" && signal.status !== "quarantine_hidden") {
        return err(c, 422, "Only quarantined signals can have their status updated", "SIGNAL_NOT_REVIEWABLE");
      }
      // Quarantined signals are always inbound received email — narrow so workflow/workflowData
      // (inbound-only classification) are accessible for grouping-key derivation below.
      if (!isEmailSignal(signal) || !isInboundEmailSignalData(signal.data)) {
        return err(c, 400, "Only inbound email signals can be reviewed from quarantine", "SIGNAL_NOT_REVIEWABLE");
      }

      const body = await zParse(QuarantineResponse, c.req.raw);
      // Reaching this handler means the signal is quarantined, so the user is making an explicit
      // sender decision — always record it. The alias record is guaranteed to exist (created as an
      // invariant during ingest), so there is nothing to ensure and no rule-evaluation to consult.
      const senderDomain = signal.data.from.address.includes("@") ? signal.data.from.address.split("@").pop()! : signal.data.from.address;
      const senderETLD1 = getDomain(senderDomain) ?? senderDomain;
      const recipientAddress = signal.data.recipientAddress;

      // Enumerate the OTHER quarantine_visible signals this same decision must cascade to: same
      // alias + same sender eTLD+1, inbound email, excluding the primary. The user made one decision
      // about a sender; every visible quarantined message from that sender to that alias inherits it.
      // One page (limit 100) of the account-wide quarantine partition only. More than one page is
      // tracked so we can see how often older siblings are left for a later action. Best-effort: a
      // failure to enumerate must not fail the primary decision, so on error we log and cascade to nothing.
      const collectSiblings = async (): Promise<Signal<InboundEmailSignalData>[]> => {
        const listResult = await threadDb.listPreThreadSignals(accountId, "quarantined", { limit: 100 });
        if (listResult.isErr()) {
          logger.warn("Failed to enumerate sibling quarantined signals — cascading to primary only.", { code: "api.quarantine_response.sibling_list_failed", accountId, signalId, error: listResult.error });
          return [];
        }
        if (listResult.value.nextCursor) {
          logger.reportToDevTeam("Quarantine partition has more than one page — siblings beyond the first page were not cascaded.", { code: "api.quarantine_response.sibling_list_multiple_pages", accountId, signalId });
        }
        return listResult.value.items.flatMap((s): Signal<InboundEmailSignalData>[] => {
          if (s.signalLookupId === signal.signalLookupId) return [];
          if (s.status !== "quarantine_visible") return [];
          if (!isEmailSignal(s) || !isInboundEmailSignalData(s.data)) return [];
          if (s.data.recipientAddress !== recipientAddress) return [];
          const sSenderDomain = s.data.from.address.includes("@") ? s.data.from.address.split("@").pop()! : s.data.from.address;
          return (getDomain(sSenderDomain) ?? sSenderDomain) === senderETLD1 ? [{ ...s, data: s.data }] : [];
        });
      };

      if (body.status === "dismiss") {
        // Dismiss carries no sender opinion, so unlike a real block/reject/violation it would otherwise
        // leave no trace of why the signal ended up in the blocked partition. Record a synthetic
        // matchedRules entry under the same SR-00 id the processor already uses for rule-less
        // explanations, rather than minting a new id. matchedRules is an append-only trace, and the
        // API layer collapses same-id entries down to the last one on read (see collapseMatchedRules
        // in signal-transforms.ts) — so fold the prior SR-00 explanation (why it was quarantined) into
        // this one's text (that the user then dismissed it), and the collapsed view reads as a single
        // coherent story instead of the dismiss silently replacing the original reason.
        const dismiss = (s: Signal): Signal => {
          const priorSR00Text = s.data.matchedRules?.find(r => r.ruleId === "SR-00")?.text;
          const dismissText = priorSR00Text ? `${priorSR00Text} — dismissed by user from quarantine` : "Dismissed by user from quarantine";
          const dismissRule: MatchedRuleResult = { ruleId: "SR-00", actions: [{ type: "block_hidden" }], labelsAdded: [], statusChange: "block_hidden", text: dismissText };
          return { ...s, status: "block_hidden", data: { ...s.data, matchedRules: [...(s.data.matchedRules ?? []), dismissRule] } };
        };

        const dismissedSignal = dismiss(signal);
        const saveResult = await threadDb.saveSignal(dismissedSignal);
        if (saveResult.isErr()) { logger.error("Failed to dismiss signal.", { code: "api.quarantine_response.block_failed", error: saveResult.error }); return err(c, 500, "Internal Server Error"); }

        // Dismiss carries no sender opinion, so there is no saveSender to repeat — just fold each
        // sibling into the blocked partition too. Best-effort per sibling: log and continue.
        for (const sibling of await collectSiblings()) {
          const siblingSaveResult = await threadDb.saveSignal(dismiss(sibling));
          if (siblingSaveResult.isErr()) logger.warn("Failed to dismiss sibling quarantined signal — skipping.", { code: "api.quarantine_response.sibling_dismiss_failed", accountId, siblingSignalId: sibling.id, error: siblingSaveResult.error });
        }

        logger.info("Signal blocked", { code: "api.signals.blocked", accountId, signalId, decision: "block_hidden" });
        return c.json(dismissedSignal, 200);
      }

      if (body.status === "block_hidden" || body.status === "block_reject" || body.status === "report_violation") {
        const blockResult = await threadDb.updateSignalStatus(accountId, signal.signalLookupId, body.status);
        if (blockResult.isErr()) { logger.error("Failed to block signal.", { code: "api.quarantine_response.block_failed", error: blockResult.error }); return err(c, 500, "Internal Server Error"); }

        // Record the sender disposition ONCE — it is keyed by (alias, sender), so repeating it per
        // sibling would be a meaningless rewrite of the identical record. Blocking writes no Aurora
        // embedding, so there is no serial dependency: a plain status flip per sibling suffices.
        const saveSenderResult = await accountDb.saveSender(accountId, recipientAddress, senderETLD1, body.status);
        if (saveSenderResult.isErr()) { logger.error("Failed to save sender disposition.", { code: "api.quarantine_response.save_sender_failed", error: saveSenderResult.error }); return err(c, 500, "Internal Server Error"); }

        for (const sibling of await collectSiblings()) {
          const siblingBlockResult = await threadDb.updateSignalStatus(accountId, sibling.signalLookupId, body.status);
          if (siblingBlockResult.isErr()) logger.warn("Failed to block sibling quarantined signal — skipping.", { code: "api.quarantine_response.sibling_block_failed", accountId, siblingSignalId: sibling.id, error: siblingBlockResult.error });
        }

        logger.info("Signal blocked", { code: "api.signals.blocked", accountId, signalId, decision: body.status });
        return c.json(blockResult.value, 200);
      }

      // allow_sender / allow_signal: the user is explicitly approving THIS signal, so it must end up active on a
      // thread no matter what. Two independent things can hold a signal in quarantine: (a) the sender being
      // untrusted, and (b) a content rule (e.g. SR-02 onboarding) that quarantines regardless of sender
      // trust. Approving fixes (a) but never (b), so the two are handled separately below. Replay through
      // the full ingest pipeline (reprocessSignal) — not a bespoke thread build — because ingest is where
      // the embedding is generated, the Aurora thread match runs, and the embedding is persisted to Aurora.

      // 1. Resolve the disposition that governs this sender. If it's a fallback default (no explicit
      //    per-sender record) that isn't already allow, the sender is the cause of the quarantine, so
      //    approve it — writing `allow` before any replay is what lets siblings resolve to active. If the
      //    user already set an explicit record, leave it untouched: their decision stands, and the primary
      //    is forced active below regardless. allow_all needs no record (it already trusts everyone).
      const aliasResult = await accountDb.getAlias(accountId, recipientAddress);
      if (aliasResult.isErr()) { logger.error("Failed to load alias for sender-policy resolution.", { code: "api.quarantine_response.get_alias_failed", accountId, signalId, error: aliasResult.error }); return err(c, 500, "Internal Server Error"); }
      const explicitSenderResult = await accountDb.getSender(accountId, recipientAddress, senderETLD1);
      if (explicitSenderResult.isErr()) { logger.error("Failed to load sender for sender-policy resolution.", { code: "api.quarantine_response.get_sender_failed", accountId, signalId, error: explicitSenderResult.error }); return err(c, 500, "Internal Server Error"); }
      const filteringResult = await accountDb.getAccountFilteringConfig(accountId);
      if (filteringResult.isErr()) { logger.error("Failed to load account filtering config for sender-policy resolution.", { code: "api.quarantine_response.get_filtering_failed", accountId, signalId, error: filteringResult.error }); return err(c, 500, "Internal Server Error"); }

      const { policy: effectiveSenderPolicy, hasExplicitSenderRecord } = resolveEffectiveSenderPolicy(aliasResult.value, explicitSenderResult.value, filteringResult.value);
      const senderApproved = body.status !== "allow_signal" && !hasExplicitSenderRecord && effectiveSenderPolicy !== "allow" && effectiveSenderPolicy !== "allow_all";
      if (senderApproved) {
        const saveSenderResult = await accountDb.saveSender(accountId, recipientAddress, senderETLD1, "allow");
        if (saveSenderResult.isErr()) { logger.error("Failed to save sender approval.", { code: "api.quarantine_response.save_sender_failed", error: saveSenderResult.error }); return err(c, 500, "Internal Server Error"); }
      }

      // 2. Force the PRIMARY active. skipAllMatchedRuleStatusActions overrides any content rule that would
      //    re-quarantine it — the explicit approval is the instruction to surface this one. This guarantees
      //    a threaded, embedded active signal, so the threadId check below is a true invariant, not a symptom.
      //    skipNotify: the user is live in-app and does not want a notification for their own action.
      // resumeFromIngestedSignal: its arrival already sanitized, classified and embedded it.
      const primaryResult = await signalReprocessor.reprocessSignal({ ...signal, data: signal.data }, { skipNotify: true, skipAllMatchedRuleStatusActions: true, resumeFromIngestedSignal: true });
      if (primaryResult.isErr() && primaryResult.error.kind === "thread_id_collision") { logger.error("Thread-id collision while activating quarantined signal.", { code: "api.quarantine_response.thread_id_collision", accountId, signalId, error: primaryResult.error }); return err(c, 409, "The thread for this signal conflicts with an existing conversation", "THREAD_ID_COLLISION"); }
      if (primaryResult.isErr()) { logger.error("Failed to reprocess primary signal on quarantine approval.", { code: "api.quarantine_response.reprocess_primary_failed", accountId, signalId, error: primaryResult.error }); return err(c, 500, "Internal Server Error"); }
      const activatedSignal = primaryResult.value;
      if (!activatedSignal.threadId) { logger.error(`Primary reprocess of signal ${signalId} was forced active but assigned no threadId, so the quarantine-approval response has no thread to return.`, { code: "api.quarantine_response.reprocess_no_thread", accountId, signalId, signal: activatedSignal }); return err(c, 500, "Internal Server Error"); }

      // 3. Cascade to siblings ONLY when we just approved the sender — the approval is the shared decision
      //    that can activate them. They are reprocessed WITHOUT the force flag: a sibling a content rule
      //    still quarantines correctly stays quarantined. In series (never Promise.all): each iteration's
      //    Aurora upsert must be visible to the next iteration's similarity search. Best-effort per sibling.
      if (senderApproved) {
        for (const sibling of await collectSiblings()) {
          const siblingResult = await signalReprocessor.reprocessSignal(sibling, { skipNotify: true, resumeFromIngestedSignal: true });
          if (siblingResult.isErr()) logger.warn("Failed to reprocess sibling quarantined signal on approval — skipping.", { code: "api.quarantine_response.reprocess_sibling_failed", accountId, siblingSignalId: sibling.id, error: siblingResult.error });
        }
      }

      // 4. Response derives from the primary only. Fetch the thread it landed on for the client's
      //    navigation target.
      const threadResult = await threadDb.getThread(accountId, activatedSignal.threadId);
      if (threadResult.isErr() || !threadResult.value) { logger.error("Failed to load thread after primary reprocess.", { code: "api.quarantine_response.get_thread_failed", accountId, signalId, threadId: activatedSignal.threadId, error: threadResult.isErr() ? threadResult.error : undefined }); return err(c, 500, "Internal Server Error"); }

      logger.info("Signal activated", { code: "api.signals.activated", accountId, signalId, threadId: activatedSignal.threadId });
      const activatedApi = signalTransformer.toApiSignal(activatedSignal, contentCdnBaseUrl);
      if (activatedApi.isErr()) return err(c, 404, "Signal not found", "SIGNAL_NOT_FOUND");
      return c.json({ thread: toApiThread(threadResult.value), signal: activatedApi.value }, 200);
    });
  }
}
