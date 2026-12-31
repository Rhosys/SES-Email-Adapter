import type { EmailContentStore, ContentStore } from "../content-store.js";
import type { Address } from "../email/address.js";
import { DateTime } from "luxon";
import { createHash } from "node:crypto";
import { generateId } from "../utils/id.js";
import type { Logger } from "../logger.js";
import type { Result } from "neverthrow";
import type { IForwardingService } from "../forwarding/forwarding-service.js";
import { ok, err, dbError, processorError, noAccountError, errorMessage } from "../errors.js";
import type { AuroraQueryError, DbError, InvalidResponseError, ProcessorError, NoAccountError, AuthressServiceError, ThreadIdCollisionError } from "../errors.js";
import type { AccessService } from "../api/accountsApi.js";
import type { EmailServiceError } from "../email/email-service.js";
import type { ProviderSendError } from "../external-exchanges/provider-adapter.js";
import type { Signal, SignalStatus, Thread, Rule, Workflow, WorkflowData, Alias, AliasSender, ThreadUrgency, MatchedRuleResult, InvalidRuleFunctionData, UnsubscribeInfo, InboundEmailSignalData, HealthcheckData } from "../types/index.js";
import { deriveGroupingKey } from "../grouping-key.js";
import { DEFAULT_UNKNOWN_SENDER_POLICY, NO_EMAIL_HEADER_FIELDS, resolveUnknownSenderPolicy, isEmailSignal, isInboundEmailSignalData, THREAD_URGENCIES } from "../types/index.js";
import type { Account, EmailHeaderFields, ResourceStatus, SuppressionReason } from "../types/index.js";
import type { ParsedMime } from "./mime.js";
import type { ContentSanitizerClient, ContentSanitizeResponse, BounceInfo, ExtractedAsset } from "./content-sanitizer-client.js";
import type { UserCodeExecutorClient, TemplateParameterResult } from "./user-code-client.js";
import type { RuleEvalResult } from "./interpret-rule-result.js";
import { buildEmbedText } from "../embedding/embed-text.js";
import type { SignalClassifier, ClassificationOutput } from "../classifier/classifier.js";
import type { EmbeddingGenerator } from "../embedding/embedding-generator.js";
import type { MultiClusterAuroraWriter } from "../database/thread-matcher.js";
import type { ThreadDatabase, UpdateThreadFields, ThreadedSignalRef } from "../database/thread-database.js";
import type { AccountDatabase } from "../database/account-database.js";
import type { ProcessingDatabase } from "../database/processing-database.js";
import type { ResourceDatabase } from "../resource/resource-database.js";
import { isSameResource } from "../resource/resource-collapse.js";
import { deriveResourceInfo } from "../resource/resource-info.js";
import type { ResourceInfo } from "../resource/resource-info.js";
import { resolveRetention, retentionToS3Tag } from "./retention.js";
import type { RetentionDuration } from "./retention.js";
import { buildActiveThread } from "./thread-factory.js";
import { getPrimaryThreadMatcherRegistry, getActiveClusters } from "../embedding/cluster-registry.js";
import { getETLD1, assignSystemLabels } from "./filter.js";
import { isSystemAccount } from "../database/system-account-db.js";
import type { EmailSendType } from "../email/ses-tags.js";
import { sendOneClickUnsubscribe } from "../email/one-click-unsubscribe.js";
import { toRuleSignalContext, toRuleThreadContext } from "./rule-context.js";
import { BounceHandler } from "../notifier/bounce-handler.js";
import type { Notifier } from "../notifier/types.js";
import { statusToMetric } from "../database/stats-writer.js";
import type { DraftSendDispatch } from "./draft-send-dispatcher.js";
import type { SqsDispatcher } from "./sqs-dispatcher.js";
import type { SignalQueue } from "../messaging/signal-queue.js";
import { isReplyTargetSafe } from "./reply-target-validator.js";
import { BillingHandler } from "../billing/billing-handler.js";
import type { HandlerRegistry } from "../workflow/registry.js";
import { CalendarExtractor } from "./calendar/calendar-event-extraction.js";
import type { CalendarAttachmentExtractionResult, CalendarAttachmentReadError } from "./calendar/calendar-event-extraction.js";
import { buildCalendarSignalLookupId, calendarEventSortKey } from "./calendar/signal-lookup.js";
import { CalendarForwarder } from "./calendar/calendar-forwarder.js";
import type { CalendarMeetingData } from "../types/calendar.js";
import type { SchedulerClient } from "../scheduler/scheduler-client.js";
import { RSVP_REMINDER_HOURS_BEFORE } from "../scheduler/calendar-reminder.js";
import type { CalendarReminderPurpose } from "../scheduler/calendar-reminder.js";
import { extractMsgId, buildSignalGsi3pk, extractFirstInReplyTo, extractReferencedOutboundMsgId } from "./message-id.js";

const EPOCH = new Date(0).toISOString(); // 1970-01-01T00:00:00.000Z

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

export type ProcessorMessageType = "inbound_signal" | "side_effect";

export interface SideEffectPayload {
  signal: Signal;
  thread: Thread;
  /**
   * Suppress the notify side-effect for this dispatch. Set for user-initiated bulk reprocessing
   * (approving a sender from quarantine while the user is live in-app). Carried on the payload
   * rather than baked into signal.data.matchedRules so it does not pollute the signal's permanent
   * audit trail — it is a property of THIS dispatch, not a standing rule outcome on the signal.
   */
  skipNotify?: boolean;
}

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface ThreadMatcherPort {
  findMatch(accountId: string, recipientAddress: string, embedding: number[], senderOrganization?: string): Promise<Result<Thread | null, AuroraQueryError | DbError>>;
  upsertEmbedding(threadId: string, embedding: number[], accountId: string, recipientAddress: string, signalId: string): Promise<Result<void, AuroraQueryError | DbError>>;
  deleteEmbeddingsForThread(accountId: string, threadId: string): Promise<Result<void, AuroraQueryError>>;
}

export interface RuleEvaluator {
  evaluate(rule: Rule, context: { signal: Signal; thread: Thread; isMatchedThread: boolean }): Promise<RuleEvalResult>;
}

/**
 * Failure modes of an outbound send, across both routes: SES rejections, provider-side
 * rejections (Gmail/Graph), and the database reads that decide which route to take.
 */
export type ReplySendError =
  | EmailServiceError
  | ProviderSendError
  | DbError
  | { kind: "loop_guard_tripped"; hopCount: number }
  // The from-address has no DMARC-aligned way to leave: it is not backed by a capable exchange,
  // its domain is not verified for SES, and platform fallback was not permitted for this send.
  // This is a routing refusal decided before any provider or SES call — distinct from a provider
  // rejecting a message it received. `reason` explains which routing precondition failed.
  | { kind: "from_address_unsendable"; reason: string };

export interface ReplySender {
  sendReply(opts: {
    /** What kind of outbound this is (draft-send, pong, reply) — threaded to EmailService as the send-type tag. */
    sendType: EmailSendType;
    /** Recipients — display name carried through to the outbound To: header when present. */
    to: Address[];
    /** Cc recipients, same shape as `to`. Omit when there are none. */
    cc?: Address[];
    /** Bcc recipients, same shape as `to`. Omit when there are none — never carried in a MIME header for an SES send. */
    bcc?: Address[];
    /** Sender — display name carried through to the outbound From: header when present. */
    from: Address;
    subject: string;
    body: string;
    /** Resolved attachment bytes to include on the outbound message. Omit when there are none. */
    attachments?: Array<{ filename: string; mimeType: string; content: Uint8Array }>;
    /** RFC 5322 Message-ID of the specific message being replied to. Omit when there isn't one. */
    inReplyTo?: string;
    /** Absent for platform-originated mail, which sends under the platform tenant. */
    accountId?: string;
    signalId?: string;
    threadId?: string;
    /** Hop count off the message being replied to — see ReplySenderService.sendReply. */
    hopCount?: number;
    /** RFC 3834 — set for pongs/auto-replies, never for a user's own draft send. */
    autoSubmitted?: boolean;
    /**
     * Whether this send may degrade to a platform-domain send when the from-address cannot send
     * as itself (no capable exchange AND unverified domain). True for pongs, false for user draft
     * sends. Provider send *failures* are always errors regardless of this flag.
     */
    allowFallbackToPlatformSending: boolean;
  }): Promise<Result<{
    messageId: string;
    /**
     * RFC 5322 Message-ID of what was sent, for keying the GSI3 lookup that matches an
     * inbound reply's In-Reply-To back to this signal. Absent when the send route could not
     * determine it — threading then falls back to subject/participant matching.
     */
    outboundMsgId?: string;
  }, ReplySendError>>;
}

import type { SESReceiptStatus } from "aws-lambda";
import { isRsvpRequested } from "./calendar/rsvp-request.js";

/** Re-exported for external consumers that need the verdict status type. */
export type SesVerdictStatus = SESReceiptStatus["status"];

// Retention for system-generated notice signals (invalid rule/template function, auto-send blocked).
// Expressed as a duration so saveSignal derives the ttl — the signal never carries a raw ttl.
const SYSTEM_SIGNAL_RETENTION: RetentionDuration = "P90D";

// Blocked/quarantined mail is never subject to the account's (possibly infinite) retention. The
// user did not choose to keep it, so it is held only long enough for review/appeal, then expires.
const SPAM_QUARANTINE_RETENTION: RetentionDuration = "P3M";

const UNCLASSIFIED_BLOCKED_SENDER: ClassificationOutput = {
  workflow: "notice",
  workflowData: { workflow: "notice", noticeType: "other", provider: "", requiresAction: false },
  tags: [],
  summary: "",
  labels: [],
  actions: [],
};

export interface InboundSignalMessage {
  /**
   * Optional sanity-check value. The pipeline always re-derives the owning accountId
   * from the recipient address; if this is set and disagrees with the derived value,
   * a track event is emitted and the derived value wins. Never used to skip the lookup.
   */
  expectedAccountId?: string;
  s3Key: string;
  /** Full composite lookup key including source prefix (e.g. "ses-abc123", "gmail-xyz"). */
  compositeMailMessageId: string;
  idempotencyKey: string;
  timestamp: string;
  /** Claimed sender (header From, falling back to envelope MAIL FROM). Unverified — for logging only. */
  sender?: string;
  /**
   * The single owning recipient — resolved once at the inbound boundary from the SES
   * envelope recipients SES matched for us (receipt.recipients[0]), never the sender's
   * header To/Cc. The array→single coercion happens exactly once at the boundary; every
   * consumer reads this value directly and never re-derives it from a list.
   */
  primaryRecipient: string;
  dkimVerdict: SESReceiptStatus["status"];
  dmarcVerdict: SESReceiptStatus["status"];
  /** The delivering provider's id for this message (SES mail.messageId, or the EMX exchange's id). A bounce names it. */
  providerMessageId: string;
  /** The SMTP MAIL FROM the message was delivered with — where a bounce goes. Empty when unknown. */
  envelopeSender: string;
}

export interface ReprocessSignalOptions {
  skipNotify?: boolean;
  skipAllMatchedRuleStatusActions?: boolean;
  resumeFromIngestedSignal?: boolean;
}

export interface ProcessInboundOptions {
  /** Skip the dedup/retry lookup and always run the full pipeline (reprocess). */
  force?: boolean;
  /** Bypass the DKIM/DMARC spoof block (reprocess of an already-accepted signal). */
  unsafeSkipDmarc?: boolean;
  /** Reuse this exact signal id instead of minting a new one (reprocess in place). */
  forceSignalId?: string;
  /**
   * Place an email already received once (a quarantined email being approved) using the sanitized
   * content, classification and vectors its arrival saved, instead of sanitizing, classifying and
   * embedding it again. Like force, it skips the duplicate-delivery lookup and never bounces.
   */
  resumeFromIngestedSignal?: Signal<InboundEmailSignalData>;
  /**
   * Suppress the notify side-effect for this run. Set when a user-initiated bulk action
   * (e.g. approving a sender from quarantine, which reprocesses sibling signals) is happening
   * while the user is live in-app — they are watching the result and do not want a notification
   * per reprocessed signal. Applied by forcing outcome.suppressNotification before dispatch, so
   * the notify effect is never enqueued (it does not enter the SQS side-effect payload at all).
   */
  skipNotify?: boolean;
  /**
   * Force the signal onto the active path regardless of any status-changing rule action or the
   * untrusted-sender filter fallback. Set when a user explicitly approves a quarantined signal: the
   * approval is a direct instruction to surface THIS message, so a content rule (e.g. SR-02 onboarding)
   * that would otherwise re-quarantine it must not win. Neutralizes only status dispositions — labels,
   * workflow, urgency, forwarding still apply. An explicit per-sender block never reaches here (that
   * path short-circuits before rule evaluation), so this deliberately does not touch it.
   */
  skipAllMatchedRuleStatusActions?: boolean;
}

/**
 * RFC 3834 §5: true when a message is itself automated — a non-"no" Auto-Submitted header, or a
 * null Return-Path (the bounce/MDN convention). Used to suppress any automated response to it
 * (pong, auto-send) — answering an automated message is exactly how two automated systems end up
 * replying to each other forever.
 */
function isAutomatedMessage(headerFields: Pick<EmailHeaderFields, "autoSubmitted" | "returnPath">): boolean {
  const autoSubmitted = headerFields.autoSubmitted?.toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  return headerFields.returnPath === "<>";
}

/**
 * Whether a signature we verified proves the envelope sender's organizational domain. A DSN goes
 * to the envelope sender, so without this proof the envelope may be a forged victim address.
 */
export function isEnvelopeAuthenticated(envelopeSender: string, verifiedDkimDomains: string[]): boolean {
  if (!envelopeSender || envelopeSender === "<>") return false;
  const envelopeOrg = getETLD1(envelopeSender.split("@")[1] ?? "");
  return !!envelopeOrg && verifiedDkimDomains.some((d) => getETLD1(d) === envelopeOrg);
}

/** Whether a saved inbound email is refused with a DSN to its sender — see inbound-sender-bounce Requirement 3. */
export function shouldBounceDSNFailureBeSentToEnvelopeSender(input: {
  status: SignalStatus;
  accountId: string;
  headerFields: Pick<EmailHeaderFields, "autoSubmitted" | "returnPath">;
  envelopeSender: string;
  verifiedDkimDomains: string[];
  opts?: ProcessInboundOptions;
}): boolean {
  return (input.status === "block_reject" || input.status === "report_violation")
    && !isSystemAccount(input.accountId)
    && !isAutomatedMessage(input.headerFields)
    && !isRerun(input.opts)
    && isEnvelopeAuthenticated(input.envelopeSender, input.verifiedDkimDomains);
}

/**
 * Whether a bounce is permanent (should stop future sends) vs. transient (should be retried).
 * The Status field's class digit (RFC 3463: 5.x.x permanent, 4.x.x transient) is the primary
 * signal — it's what the MTA actually computed the failure severity as. The Action field
 * ("delayed" vs "failed") is only a fallback for a DSN with no Status, because in practice the
 * two can disagree: an MTA's final "giving up" report can carry Action: delayed alongside a
 * permanent 5.x.x status left over from the last delivery attempt, so trusting Action alone can
 * misclassify an unmistakably permanent failure (e.g. "does not exist") as transient.
 */
function isPermanentBounce(bounceInfo: BounceInfo): boolean {
  const statusClass = bounceInfo.status?.trim().charAt(0);
  if (statusClass === "5") return true;
  if (statusClass === "4") return false;
  return bounceInfo.action !== "delayed";
}

// ---------------------------------------------------------------------------
// Processing outcome
// ---------------------------------------------------------------------------

/**
 * An email's saved signal and what its post-save steps need. `thread` is null for a signal saved
 * without one (blocked and quarantined mail). `resourceAssets` are the sanitizer's extracted assets,
 * known only while the original email is ingested, so a signal found already saved carries none.
 */
interface SavedInboundSignal {
  signal: Signal;
  thread: Thread | null;
  resourceAssets: ExtractedAsset[];
  calendarExtraction: CalendarAttachmentExtractionResult | null;
}

interface ProcessingOutcome {
  blockDisposition: "block_hidden" | "block_reject" | "report_violation" | null;
  quarantine: boolean;
  quarantineHidden: boolean;  // true → quarantine_hidden status; false → quarantine_visible
  approveSender: boolean;
  approveSignal: boolean;
  archive: boolean;
  urgency?: ThreadUrgency;
  suppressNotification: boolean;
  forwardAddresses: string[];
  additionalLabels: string[];
}

/**
 * Builds a human-readable reason summary for the dropped-attachments log title — not
 * just the payload. Reasons carrying a `detail` (currently only "upload_failed") are
 * listed individually with their full detail text, since that's the actual "why" and
 * different attachments can fail for different reasons; reasons with no further detail
 * (e.g. "too_large") are collapsed into a single count.
 */
function summarizeDroppedReasons(dropped: { reason: string; detail?: string }[]): string {
  const parts: string[] = [];
  const countsByReason = new Map<string, number>();
  for (const d of dropped) {
    if (d.detail) {
      parts.push(`${d.reason}: ${d.detail}`);
    } else {
      countsByReason.set(d.reason, (countsByReason.get(d.reason) ?? 0) + 1);
    }
  }
  for (const [reason, count] of countsByReason) parts.push(`${count} ${reason}`);
  return parts.join("; ");
}

function emptyOutcome(): ProcessingOutcome {
  return {
    blockDisposition: null,
    quarantine: false,
    quarantineHidden: false,
    approveSender: false,
    approveSignal: false,
    archive: false,
    suppressNotification: false,
    forwardAddresses: [],
    additionalLabels: [],
  };
}

async function applyRules(
  rules: Rule[],
  context: { signal: Signal; thread: Thread; isMatchedThread: boolean },
  evaluator: RuleEvaluator,
  logger: Logger,
  saveSignal: (signal: Signal<InvalidRuleFunctionData>) => Promise<Result<void, DbError>>,
): Promise<MatchedRuleResult[]> {
  const matchedRules: MatchedRuleResult[] = [];
  for (const rule of rules) {
    const evalResult = await evaluator.evaluate(rule, context);
    if (!evalResult.matched) continue;

    // Log warnings for invalid dynamic actions (failed Zod validation)
    if (evalResult.warnings.length > 0) {
      logger.warn("Rule returned invalid dynamic actions — discarded entries that failed Zod validation.", {
        code: "processor.rule.invalid_dynamic_actions",
        signal: context.signal, thread: context.thread,
        ruleId: rule.id,
        ruleName: rule.name,
        accountId: rule.accountId,
        warnings: evalResult.warnings,
      });
      const id = generateId("sgn-");
      const timestamp = DateTime.utc().toISO()!;
      const result = await saveSignal({
        id, signalLookupId: id, threadId: context.thread.id, accountId: rule.accountId,
        source: "email", type: "invalid_rule_function", status: "active",
        labels: [],
        createdAt: timestamp, retentionDuration: SYSTEM_SIGNAL_RETENTION,
        data: { resourceName: rule.name, issue: evalResult.warnings.join("; ") },
      });
      if (result.isErr()) {
        logger.warn("Failed to save invalid_rule_function signal.", { code: "system_signal.write_failed", signal: context.signal, thread: context.thread, accountId: rule.accountId, type: "invalid_rule_function", error: result.error });
      }
    }

    const staticActions = rule.actions.map(({ type, value }) => ({ type, ...(value !== undefined ? { value } : {}) }));
    const dynamicActions = evalResult.dynamicActions.map(({ type, value }) => ({ type, ...(value !== undefined ? { value } : {}) }));
    const actions = [...staticActions, ...dynamicActions];
    const labelsAdded = actions.filter((a) => a.type === "assign_label" && a.value).map((a) => a.value!);
    const statusChange: MatchedRuleResult["statusChange"] = (
      actions.some((a) => a.type === "block_reject")      ? "block_reject"      :
      actions.some((a) => a.type === "block_hidden")      ? "block_hidden"      :
      actions.some((a) => a.type === "quarantine_hidden") ? "quarantine_hidden"  :
      actions.some((a) => a.type === "quarantine_visible") ? "quarantine_visible" :
      actions.some((a) => a.type === "archive")           ? "archived"           :
      undefined
    );

    // If a prior rule already set the status and this rule's only contribution is a
    // redundant status change (no labels, no workflow, no other side-effect actions),
    // treat it as unmatched — don't pollute matchedRules with noise.
    const statusAlreadySet = matchedRules.some((r) => r.statusChange && r.statusChange !== "archived");
    if (statusAlreadySet && statusChange && labelsAdded.length === 0) {
      const STATUS_ACTION_TYPES = new Set(["block_reject", "block_hidden", "quarantine_hidden", "quarantine_visible", "archive"]);
      const hasNonStatusAction = actions.some((a) => !STATUS_ACTION_TYPES.has(a.type));
      if (!hasNonStatusAction) continue;
    }

    matchedRules.push({ ruleId: rule.id, actions, labelsAdded, ...(statusChange ? { statusChange } : {}) });
    // assign_workflow mutates the thread so subsequent rules evaluate against the updated workflow
    const workflowAction = actions.find((a) => a.type === "assign_workflow");
    if (workflowAction?.value) context.thread.workflow = workflowAction.value as Workflow;
  }
  return matchedRules;
}

function deriveOutcome(matchedRules: MatchedRuleResult[]): ProcessingOutcome {
  const outcome = emptyOutcome();
  let statusSet = false;   // first-rule-wins: the first status-changing action determines fate
  let urgencySet = false;  // first-rule-wins: the first set_urgency action determines urgency
  for (const { actions } of matchedRules) {
    for (const action of actions) {
      switch (action.type) {
        case "block_hidden":
          if (!statusSet) { outcome.blockDisposition = "block_hidden"; statusSet = true; }
          break;
        case "block_reject":
          if (!statusSet) { outcome.blockDisposition = "block_reject"; statusSet = true; }
          break;
        case "quarantine_visible":
          if (!statusSet) { outcome.quarantine = true; statusSet = true; }
          break;
        case "quarantine_hidden":
          if (!statusSet) { outcome.quarantine = true; outcome.quarantineHidden = true; statusSet = true; }
          break;
        case "archive":               outcome.archive = true; break;
        case "approve_sender":        outcome.approveSender = true; break;
        case "approve_signal":        outcome.approveSignal = true; break;
        case "suppress_notification": outcome.suppressNotification = true; break;
        case "set_urgency":           if (!urgencySet && action.value) { outcome.urgency = action.value as ThreadUrgency; urgencySet = true; } break;
        case "assign_label":          if (action.value) outcome.additionalLabels.push(action.value); break;
        case "forward":               if (action.value) outcome.forwardAddresses.push(action.value); break;
      }
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// System rules — re-exported from system-rules.ts
// ---------------------------------------------------------------------------

export { SYSTEM_RULES } from "./system-rules.js";

// ---------------------------------------------------------------------------
// Processor
// ---------------------------------------------------------------------------

interface IncomingEmailProcessorOptions {
  threadDb: ThreadDatabase;
  accountDb: AccountDatabase;
  processingDb: ProcessingDatabase;
  resourceDb: ResourceDatabase;
  contentSanitizer: ContentSanitizerClient;
  userCodeExecutor: UserCodeExecutorClient;
  classifier: Pick<SignalClassifier, "classify">;
  embeddingGenerator: EmbeddingGenerator;
  auroraWriter: MultiClusterAuroraWriter;
  threadMatcher: ThreadMatcherPort;
  ruleEvaluator: RuleEvaluator;
  logger: Logger;
  notifier: Notifier;
  forwardingService: IForwardingService;
  replySender: ReplySender;
  sqsDispatcher: SqsDispatcher;
  signalQueue: SignalQueue;
  draftSendDispatcher: DraftSendDispatch;
  billingHandler: BillingHandler;
  handlerRegistry: HandlerRegistry;
  calendarForwarder: CalendarForwarder;
  schedulerClient: SchedulerClient;
  emailContentStore: EmailContentStore;
  contentStore: ContentStore;
  accessService: Pick<AccessService, "listUsers" | "getUserProfile">;
  platformTenantName: string;
}

export class IncomingEmailProcessor {
  private readonly threadDb: ThreadDatabase;
  private readonly accountDb: AccountDatabase;
  private readonly processingDb: ProcessingDatabase;
  private readonly resourceDb: ResourceDatabase;
  private readonly contentSanitizer: ContentSanitizerClient;
  private readonly userCodeExecutor: UserCodeExecutorClient;
  private readonly classifier: Pick<SignalClassifier, "classify">;
  private readonly embeddingGenerator: EmbeddingGenerator;
  private readonly auroraWriter: MultiClusterAuroraWriter;
  private readonly threadMatcher: ThreadMatcherPort;
  private readonly ruleEvaluator: RuleEvaluator;
  private readonly logger: Logger;
  private readonly notifier: Notifier;
  private readonly forwardingService: IForwardingService;
  private readonly replySender: ReplySender;
  private readonly sqsDispatcher: SqsDispatcher;
  private readonly signalQueue: SignalQueue;
  private readonly draftSendDispatcher: DraftSendDispatch;
  private readonly billingHandler: BillingHandler;
  private readonly handlerRegistry: HandlerRegistry;
  private readonly calendarForwarder: CalendarForwarder;
  private readonly schedulerClient: SchedulerClient;
  private readonly emailContentStore: EmailContentStore;
  private readonly contentStore: ContentStore;
  private readonly accessService: Pick<AccessService, "listUsers" | "getUserProfile">;
  private readonly platformTenantName: string;
  private readonly bounceHandler: BounceHandler;

  constructor(opts: IncomingEmailProcessorOptions) {
    this.threadDb = opts.threadDb;
    this.accountDb = opts.accountDb;
    this.processingDb = opts.processingDb;
    this.resourceDb = opts.resourceDb;
    this.contentSanitizer = opts.contentSanitizer;
    this.userCodeExecutor = opts.userCodeExecutor;
    this.classifier = opts.classifier;
    this.embeddingGenerator = opts.embeddingGenerator;
    this.auroraWriter = opts.auroraWriter;
    this.threadMatcher = opts.threadMatcher;
    this.ruleEvaluator = opts.ruleEvaluator;
    this.logger = opts.logger;
    this.notifier = opts.notifier;
    this.forwardingService = opts.forwardingService;
    this.replySender = opts.replySender;
    this.sqsDispatcher = opts.sqsDispatcher;
    this.signalQueue = opts.signalQueue;
    this.draftSendDispatcher = opts.draftSendDispatcher;
    this.billingHandler = opts.billingHandler;
    this.handlerRegistry = opts.handlerRegistry;
    this.calendarForwarder = opts.calendarForwarder;
    this.schedulerClient = opts.schedulerClient;
    this.emailContentStore = opts.emailContentStore;
    this.contentStore = opts.contentStore;
    this.accessService = opts.accessService;
    this.platformTenantName = opts.platformTenantName;
    this.bounceHandler = new BounceHandler(opts.threadDb, opts.processingDb, opts.accountDb, opts.logger);
  }

  /**
   * Blocked-sender auto-unsubscribe. Only reached from the explicit per-sender block path, so the block
   * is a user action (rule and unknown-sender-policy blocks never get here). The first qualifying email
   * only records unsubscribeSeenAt — a single probe (e.g. validating a bought address) never gets an
   * unsubscribe back; a later one fires the RFC 8058 one-click POST and records unsubscribedAt on success.
   * Best-effort: failures are logged and never fail the email, and an unrecorded failure retries next email.
   */
  private async autoUnsubscribeBlockedSender(sender: AliasSender, signal: Signal<InboundEmailSignalData>): Promise<void> {
    if (sender.unsubscribedAt) return;
    const unsubscribe = parseUnsubscribeHeaders(signal.data);
    if (unsubscribe?.type !== "server") return;
    const { accountId, aliasAddress, senderDomain } = sender;

    if (!sender.unsubscribeSeenAt) {
      const seenResult = await this.accountDb.markSenderUnsubscribe(accountId, aliasAddress, senderDomain, "unsubscribeSeenAt");
      if (seenResult.isErr()) this.logger.warn("Failed to record first blocked email for sender auto-unsubscribe.", { code: "processor.sender_unsubscribe_seen_failed", signal, senderDomain, error: seenResult.error });
      return;
    }

    const unsubscribeResult = await sendOneClickUnsubscribe(unsubscribe.url);
    if (unsubscribeResult.isErr()) {
      this.logger.warn("Auto-unsubscribe from blocked sender failed — will retry on the next blocked email.", { code: "processor.sender_unsubscribe_failed", signal, senderDomain, url: unsubscribe.url, error: unsubscribeResult.error });
      return;
    }
    const doneResult = await this.accountDb.markSenderUnsubscribe(accountId, aliasAddress, senderDomain, "unsubscribedAt");
    if (doneResult.isErr()) this.logger.warn("Auto-unsubscribed from blocked sender but failed to record it.", { code: "processor.sender_unsubscribe_record_failed", signal, senderDomain, error: doneResult.error });
    this.logger.reportToDevTeam("Auto-unsubscribed from user-blocked sender.", { code: "processor.sender_unsubscribed", signal, senderDomain, url: unsubscribe.url });
  }

  /**
   * Resolve which account owns a recipient address, plus the alias config if one exists.
   * Alias match wins (single GSI read returns the full Alias via the ALL projection);
   * otherwise falls back to the domain owner, with `aliasConfig: null`. Returns `null`
   * when no active account owns the address (no alias and no non-deleted domain owner) —
   * the caller drops the message.
   */
  private async resolveAccountIdAndAlias(recipientAddress: string): Promise<Result<{ accountId: string; aliasConfig: Alias | null } | null, DbError>> {
    const aliasResult = await this.accountDb.getAliasByGlobalAddress(recipientAddress);
    if (aliasResult.isErr()) return err(aliasResult.error);
    if (aliasResult.value) return ok({ accountId: aliasResult.value.accountId, aliasConfig: aliasResult.value });

    const domain = recipientAddress.split("@")[1] ?? "";
    const ownerResult = await this.accountDb.getDomainOwner(domain);
    if (ownerResult.isErr()) return err(ownerResult.error);
    const owner = ownerResult.value;
    if (!owner || owner.status === "deleted") return ok(null);
    return ok({ accountId: owner.accountId, aliasConfig: null });
  }

  /**
   * Handles a bounce/DSN that arrived as inbound mail (the content sanitizer flagged it — see
   * BounceInfo), rather than through SES's own send-time feedback loop (SesFeedbackProcessor). This
   * covers out-of-band rejections an MTA sends after accepting the message (e.g. Google Groups
   * checking posting permission). The DSN carries no provenance except the standard In-Reply-To /
   * References, which echo the amazonses.com Message-ID we sent under; resolving that against GSI3
   * is the only way to attribute the bounce.
   *
   * Terminal in every branch (the caller returns right after), so a bounce never reaches rule
   * evaluation and SR-04's blanket notice block:
   *   - resolves to a calendar_event we sent → suppress the dead address, drop silently (machine
   *     traffic the user never composed; the SES feedback path owns the real outcome).
   *   - resolves to a user-composed send → suppress + surface a user-facing deliverability signal,
   *     mirroring the SES feedback path (both channels may fire; de-dup is a read-time concern).
   *   - resolves to nothing → suppress the dead address and TRACK with full context, then drop.
   *     Origin is unknowable without a match; promote to WARN if this becomes frequent.
   */
  private async processDSNBounceReportFromRecipientInboxProvider(bounceInfo: BounceInfo, from: string, headerFields: Pick<EmailHeaderFields, "inReplyTo" | "references">, accountId: string, compositeMailMessageId: string): Promise<Result<void, DbError>> {
    const failedAddress = bounceInfo.originalRecipient ?? bounceInfo.finalRecipient;
    const isPermanent = isPermanentBounce(bounceInfo);
    const bouncedRecipients = failedAddress
      ? [{ address: failedAddress, bounceType: isPermanent ? "permanent" as const : "transient" as const, ...(bounceInfo.status ? { reason: bounceInfo.status } : {}) }]
      : [];
    const suppressionReason: SuppressionReason = "external_bounce";
    const logContext = { accountId, from, failedAddress, action: bounceInfo.action, status: bounceInfo.status, diagnosticCode: bounceInfo.diagnosticCode, isPermanent, compositeMailMessageId };

    const referencedMsgId = extractReferencedOutboundMsgId(headerFields);
    let matched: ThreadedSignalRef | null = null;
    if (referencedMsgId) {
      const matchResult = await this.threadDb.findSignalByEmailMessageId(buildSignalGsi3pk(accountId, referencedMsgId));
      if (matchResult.isErr()) return err(matchResult.error);
      matched = matchResult.value;
    }

    if (matched && matched.type === "calendar_event") {
      this.logger.info("Inbound DSN bounces one of our own calendar RSVPs — suppressing the organizer address and dropping; not surfaced to the user.", { code: "processor.dsn_bounce_report_from_recipient_inbox_provider.calendar_rsvp_dropped", ...logContext, linkedSignalId: matched.id, threadId: matched.threadId });
      return this.bounceHandler.handleBounce({ accountId, bouncedRecipients, isPermanent, suppressionReason, suppressRecipients: true, revertToDraft: false, disableForwardingRules: false, feedback: bounceInfo });
    }

    if (matched && matched.source === "user" && matched.type === "email") {
      this.logger.info("Inbound DSN bounces a user-composed send — recording a deliverability signal and suppressing the address.", { code: "processor.dsn_bounce_report_from_recipient_inbox_provider.user_send", ...logContext, linkedSignalId: matched.id, threadId: matched.threadId });
      // A single DSN reports one recipient, so "all recipients bounced" is never knowable here — the
      // draft is never reverted from this channel (the SES feedback path, which sees the full
      // recipient set, owns that decision).
      return this.bounceHandler.handleBounce({
        accountId, bouncedRecipients, isPermanent, suppressionReason, suppressRecipients: true,
        linkedSend: { linkedSignalId: matched.id, signalLookupId: matched.signalLookupId, ...(matched.threadId ? { threadId: matched.threadId } : {}) },
        revertToDraft: false, disableForwardingRules: false, feedback: bounceInfo,
      });
    }

    // No match: we cannot know what this DSN was for. Suppress the dead address anyway (anti-spam),
    // TRACK with full context, drop. Promote to WARN if this becomes frequent.
    this.logger.reportToDevTeam("Inbound DSN did not resolve to any send of ours — suppressing the failed address and dropping. Origin is unknowable without a Message-ID match; promote to WARN if frequent.", { code: "processor.dsn_bounce_report_from_recipient_inbox_provider.unmatched", ...logContext, referencedMsgId });
    return this.bounceHandler.handleBounce({ accountId, bouncedRecipients, isPermanent, suppressionReason, suppressRecipients: true, revertToDraft: false, disableForwardingRules: false, feedback: bounceInfo });
  }

  /**
   * A pong (test auto-reply) is sent only when the sender belongs to the account AND the moment
   * is a "test" moment. Sender ownership is proven by either:
   *   • the from-address eTLD+1 matching one of the account's registered domains (domain-based
   *     onboarding — the owner emails from an address on a domain they verified with us), or
   *   • the from-address exactly matching (case-insensitive) the email of a user on the account.
   *     This covers IMAP/JMAP onboarding: the test lands on an alias whose domain the account
   *     never registered, but the sender is the owner's own personal address. The user lookup
   *     goes to Authress, so it is done only after the cheap domain check misses.
   * Test moment: the classifier tagged it "test", OR the account is fresh (created within 4 weeks)
   * and has no threads yet, OR onboarding has not yet recorded a test email. The thread lookup is
   * gated behind the cheap createdAt check so mature accounts skip it.
   */
  private async shouldPong(accountId: string, signal: Signal): Promise<Result<boolean, DbError | AuthressServiceError>> {
    // Emailing your own alias has no separate sender to confirm anything to — this is also what
    // made the SYSTEM account's healthcheck loop unconditional (its "sender" and "recipient" are
    // the same address), so it doubles as a general, DB-independent version of that guard.
    if (signal.data.from.address.toLowerCase() === signal.data.recipientAddress.toLowerCase()) return ok(false);

    // The SYSTEM account only ever receives the daily healthcheck email, which it also sends —
    // sender and account domain are the same, so without this guard shouldPong would fire a
    // pong back to the healthcheck sender every time, which the pipeline re-ingests as a new
    // signal and pongs again: an immediate, self-sustaining reply loop.
    if (isSystemAccount(accountId)) return ok(false);

    // RFC 3834 §5: never auto-respond to a message that is itself automated (another system's
    // auto-reply, bounce, or notification) — doing so is exactly how two auto-responders end up
    // answering each other forever.
    if (isInboundEmailSignalData(signal.data) && isAutomatedMessage(signal.data)) return ok(false);

    const domainsResult = await this.accountDb.listDomains(accountId);
    if (domainsResult.isErr()) return err(domainsResult.error);

    const fromAddress = signal.data.from.address;
    const fromETLD1 = getETLD1(fromAddress);
    let senderBelongsToAccount = domainsResult.value.some(d => getETLD1(d.domain) === fromETLD1);

    if (!senderBelongsToAccount) {
      const ownedByUserResult = await this.senderMatchesAccountUser(accountId, fromAddress);
      if (ownedByUserResult.isErr()) return err(ownedByUserResult.error);
      senderBelongsToAccount = ownedByUserResult.value;
    }
    if (!senderBelongsToAccount) return ok(false);

    if (isInboundEmailSignalData(signal.data) && signal.data.workflow === "test") return ok(true);

    const accountResult = await this.accountDb.getAccount(accountId);
    if (accountResult.isErr()) return err(accountResult.error);
    const account = accountResult.value;

    if (account?.onboarding?.testEmailReceived !== true) return ok(true);

    const recentlyCreated = !!account?.createdAt &&
      DateTime.fromISO(account.createdAt) > DateTime.utc().minus({ weeks: 4 });
    if (!recentlyCreated) return ok(false);

    const threadsResult = await this.threadDb.listActiveThreads(accountId, 1);
    if (threadsResult.isErr()) return err(threadsResult.error);
    return ok(threadsResult.value.length === 0);
  }

  /**
   * True when the sender address exactly matches (case-insensitive) the email of any user on the
   * account. Ownership signal for pong eligibility when the sender is not on a registered domain.
   * Reads user list + profiles from Authress; an Authress failure is surfaced as an error so the
   * caller can decide (it tracks and skips the pong — never a fatal, never a retry).
   */
  private async senderMatchesAccountUser(accountId: string, fromAddress: string): Promise<Result<boolean, AuthressServiceError>> {
    const usersResult = await this.accessService.listUsers(accountId);
    if (usersResult.isErr()) return err(usersResult.error);
    const users = usersResult.value;
    if (users.length === 0) return ok(false);

    const target = fromAddress.trim().toLowerCase();
    const profileResults = await Promise.all(users.map(u => this.accessService.getUserProfile(u.userId)));
    for (const profileResult of profileResults) {
      if (profileResult.isErr()) return err(profileResult.error);
      const email = profileResult.value.email?.trim().toLowerCase();
      if (email && email === target) return ok(true);
    }
    return ok(false);
  }

  /** Record that the account has received its first test email (onboarding milestone). No-op if already completed. */
  private async markTestEmailReceived(accountId: string): Promise<void> {
    const accountResult = await this.accountDb.getAccount(accountId);
    if (accountResult.isErr()) {
      this.logger.warn("Failed to load account for onboarding testEmailReceived mark.", { code: "processor.onboarding_mark_load_failed", accountId, error: accountResult.error });
      return;
    }
    if (accountResult.value?.onboarding?.completed) return;
    if (accountResult.value?.onboarding?.testEmailReceived === true) return;

    const updateResult = await this.accountDb.updateAccount(accountId, {
      onboarding: { completed: false, testEmailReceived: true, testEmailReceivedAt: DateTime.utc().toISO()! },
    });
    if (updateResult.isErr()) {
      this.logger.warn("Failed to mark onboarding testEmailReceived.", { code: "processor.onboarding_mark_failed", accountId, error: updateResult.error });
    }
  }

  async processSideEffect(payload: SideEffectPayload, receiveCount = 1): Promise<Result<void, ProcessorError>> {
    const { signal, thread: payloadThread } = payload;
    const accountId = signal.accountId;

    // On retries the payload thread snapshot may be stale — refetch from DDB
    let thread: Thread;
    if (receiveCount > 1) {
      const threadResult = await this.threadDb.getThread(accountId, payloadThread.id);
      if (threadResult.isErr()) return err(processorError(threadResult.error));
      thread = threadResult.value ?? payloadThread;
    } else {
      thread = payloadThread;
    }

    // Re-derive outcome from persisted matchedRules
    const outcome = deriveOutcome(signal.data.matchedRules ?? []);

    this.logger.trackPoint("side_effect_received");

    // Determine which effect types will execute
    const autoDraftActions = (signal.data.matchedRules ?? []).flatMap(r => r.actions.filter(a => a.type === "auto_draft" && a.value));
    const effectTypes: string[] = [];
    if (outcome.forwardAddresses.length > 0) effectTypes.push("forward");
    if (!outcome.suppressNotification && !payload.skipNotify) effectTypes.push("notify");
    if (autoDraftActions.length > 0) effectTypes.push("auto_draft");
    this.logger.info("Outcome derived from matchedRules — executing side-effects.", { code: "processor.side_effect.outcome_derived", accountId, signalId: signal.id, threadId: thread.id, effectTypes });

    // Critical side-effects (forward, pong) force retry on failure.
    // Best-effort side-effects (notify, auto-send) are logged and swallowed.
    const criticalFailures: unknown[] = [];

    // Forward (critical — recipient loses the email if this fails)
    if (outcome.forwardAddresses.length > 0) {
      for (const toAddress of outcome.forwardAddresses) {
        try {
          this.logger.trackPoint("side_effect_forward_start");
          const forwardResult = await this.forwardingService.forward(toAddress, signal, thread);
          if (forwardResult.isErr()) {
            this.logger.reportToDevTeam(`Side-effect forward failed — will force retry: ${"message" in forwardResult.error ? forwardResult.error.message : "errorName" in forwardResult.error ? forwardResult.error.errorName : forwardResult.error.kind}`, { code: "processor.side_effect.forward_failed", signal, thread, payload, toAddress, error: forwardResult.error, receiveCount });
            criticalFailures.push(forwardResult.error);
          } else {
            this.logger.trackPoint("side_effect_forward_complete");
          }
        } catch (e) {
          this.logger.reportToDevTeam(`Side-effect forward threw unexpectedly — will force retry: ${e instanceof Error ? e.message : e}`, { code: "processor.side_effect.forward_error", signal, thread, payload, toAddress, error: e, receiveCount });
          criticalFailures.push(e);
        }
      }
    }

    // Notify — skipped when the dispatch opted out (user-initiated bulk reprocess, in-app).
    if (!outcome.suppressNotification && !payload.skipNotify) {
      try {
        this.logger.trackPoint("side_effect_notify_start");
        const notifyResult = await this.notifier.notifySignal(accountId, thread, signal, signal.data.urgency ?? "normal");
        if (notifyResult.isErr()) {
          this.logger.reportToDevTeam(`Side-effect notification failed: ${notifyResult.error.message}`, { code: "processor.side_effect.notify_failed", signal, thread, payload, error: notifyResult.error, receiveCount });
        }
        this.logger.trackPoint("side_effect_notify_complete");
      } catch (e) {
        this.logger.error(`Side-effect notification threw unexpectedly: ${e instanceof Error ? e.message : e}`, { code: "processor.side_effect.notify_error", signal, thread, payload, error: e, receiveCount });
      }
    }

    // Workflow dispatch (critical — handler decides retriability)
    this.logger.trackPoint("side_effect_workflow_start");
    const dispatchResult = await this.handlerRegistry.dispatch(signal, thread, accountId);
    this.logger.trackPoint("side_effect_workflow_complete");
    if (dispatchResult.isErr()) {
      this.logger.reportToDevTeam(`Side-effect workflow dispatch failed — will force retry: ${dispatchResult.error.message}`, { code: "processor.side_effect.workflow_dispatch_failed", signal, thread, payload, error: dispatchResult.error, receiveCount });
      criticalFailures.push(dispatchResult.error);
    }

    // Pong (critical — the test confirmation is the product's first impression).
    // Whether to pong is computed here from account state, not carried as a rule action:
    // the sender must belong to the account AND this must be a test moment (classifier said
    // "test", or the account is new with no threads yet, or onboarding hasn't seen a test).
    const pongResult = await this.shouldPong(accountId, signal);
    if (pongResult.isErr()) {
      this.logger.reportToDevTeam(`Failed to evaluate pong eligibility (${pongResult.error.kind}) — skipping pong: ${errorMessage(pongResult.error)}`, { code: "processor.side_effect.pong_eligibility_failed", accountId, signalId: signal.id, error: pongResult.error, receiveCount });
    }
    if (pongResult.isOk() && pongResult.value) {
      try {
        this.logger.trackPoint("side_effect_pong_start");
        // Send as the alias the test landed on, under the real account. The reply sender owns
        // routing: it sends through the alias's exchange (Gmail/Graph) or an aligned SES domain,
        // and — because a pong is worth sending even off the platform domain — degrades to a
        // platform-domain send when the alias can't send as itself (e.g. IMAP/JMAP, or a domain
        // the account never verified). allowFallbackToPlatformSending makes that degrade explicit.
        const { hopCount, messageId } = isInboundEmailSignalData(signal.data) ? signal.data : NO_EMAIL_HEADER_FIELDS;
        const sendResult = await this.replySender.sendReply({
          sendType: "pong",
          to: [signal.data.from],
          from: { address: signal.data.recipientAddress },
          subject: signal.data.subject ?? "",
          body: "textBody" in signal.data ? (signal.data.textBody ?? "") : "",
          ...(messageId ? { inReplyTo: messageId } : {}),
          accountId,
          signalId: signal.id,
          threadId: thread.id,
          ...(hopCount !== null ? { hopCount } : {}),
          autoSubmitted: true,
          allowFallbackToPlatformSending: true,
        });
        if (sendResult.isErr() && sendResult.error.kind === "loop_guard_tripped") {
          // Already logged an ERROR with full context inside sendReply — retrying would hit
          // the exact same hop count again and never succeed, so this is handled, not failed.
        } else if (sendResult.isErr()) {
          this.logger.reportToDevTeam(`Side-effect pong failed — will force retry: ${"message" in sendResult.error ? sendResult.error.message : sendResult.error.kind}`, { code: "processor.side_effect.pong_failed", signal, thread, payload, error: sendResult.error, receiveCount });
          criticalFailures.push(sendResult.error);
        } else {
          this.logger.trackPoint("side_effect_pong_complete");
          await this.markTestEmailReceived(accountId);
        }
      } catch (e) {
        this.logger.reportToDevTeam(`Side-effect pong failed — will force retry: ${e instanceof Error ? e.message : e}`, { code: "processor.side_effect.pong_failed", signal, thread, payload, error: e, receiveCount });
        criticalFailures.push(e);
      }
    }

    // Auto-draft (unified: creates draft, optionally dispatches for auto-send)
    if (autoDraftActions.length > 0) {
      try {
        this.logger.trackPoint("side_effect_auto_draft_start");
        const now = DateTime.utc().toISO()!;
        const recipientDomain = signal.data.recipientAddress.split("@")[1] ?? "";
        const domainResult = await this.accountDb.getDomainByName(accountId, recipientDomain);
        const senderSetupComplete = domainResult.isOk() && !!domainResult.value?.senderSetupComplete;

        const vars: Record<string, string> = {
          "signal.subject": signal.data.subject ?? "",
          "sender.name": signal.data.from.name ?? "",
          "sender.address": signal.data.from.address,
          "thread.workflow": thread.workflow ?? "",
        };

        for (const action of autoDraftActions) {
          const parsed = parseAutoDraftValue(action.value!);
          if (!parsed) continue;
          const { templateId, autoSend } = parsed;

          const tmplResult = await this.accountDb.getTemplate(accountId, templateId);
          if (tmplResult.isErr() || !tmplResult.value) continue;
          const tmpl = tmplResult.value;

          // Resolve template functions via User Code Executor
          let preventAutoSend = false;
          const actionVars = { ...vars };
          if (tmpl.functions && tmpl.functions.length > 0) {
            for (const fn of tmpl.functions) {
              const response = await this.userCodeExecutor.invoke({
                tenantId: accountId,
                purpose: "template_function",
                functionCode: fn.code,
                executionContext: {
                  signal: toRuleSignalContext(signal),
                  thread: toRuleThreadContext(thread),
                },
              });
              if (response.isErr()) {
                // Execution error (timeout, runtime_error, sandbox_violation)
                const issue = `[${response.error.errorType}] ${response.error.message}`;
                await this.annotateTemplateError(accountId, tmpl.id, fn.name, response.error);
                this.logger.warn("Template function execution failed.", {
                  code: "processor.template_function.error",
                  signal, thread, payload,
                  templateName: tmpl.name,
                  functionName: fn.name,
                  error: response.error,
                  receiveCount,
                });
                {
                  const sigId = generateId("sgn-");
                  const sigTs = DateTime.utc().toISO()!;
                  const invalidFnResult = await this.threadDb.saveSignal({ id: sigId, signalLookupId: sigId, threadId: thread.id, accountId, source: "email", type: "invalid_template_function", status: "active", labels: [], createdAt: sigTs, retentionDuration: SYSTEM_SIGNAL_RETENTION, data: { resourceName: tmpl.name, functionName: fn.name, issue } });
                  if (invalidFnResult.isErr()) { this.logger.warn("Failed to save invalid_template_function signal", { code: "processor.save_invalid_fn_signal_failed", accountId, threadId: thread.id, error: invalidFnResult.error, receiveCount }); }
                }
                actionVars[`fn.${fn.name}`] = "";
                preventAutoSend = true;
              } else {
                const result = (response.value as TemplateParameterResult).value;
                if (result == null || typeof result !== "string") {
                  // Non-string or null return — treat as failure
                  const issue = result == null
                    ? "Function returned no value"
                    : `Function returned non-string value (type: ${typeof result})`;
                  await this.annotateTemplateError(accountId, tmpl.id, fn.name, null);
                  this.logger.warn("Template function returned invalid value.", {
                    code: "processor.template_function.invalid_return",
                    signal, thread, payload,
                    templateName: tmpl.name,
                    functionName: fn.name,
                    issue,
                    receiveCount,
                  });
                  {
                    const sigId = generateId("sgn-");
                    const sigTs = DateTime.utc().toISO()!;
                    const invalidReturnResult = await this.threadDb.saveSignal({ id: sigId, signalLookupId: sigId, threadId: thread.id, accountId, source: "email", type: "invalid_template_function", status: "active", labels: [], createdAt: sigTs, retentionDuration: SYSTEM_SIGNAL_RETENTION, data: { resourceName: tmpl.name, functionName: fn.name, issue } });
                    if (invalidReturnResult.isErr()) { this.logger.warn("Failed to save invalid_template_function signal", { code: "processor.save_invalid_fn_signal_failed", accountId, threadId: thread.id, error: invalidReturnResult.error, receiveCount }); }
                  }
                  actionVars[`fn.${fn.name}`] = "";
                  preventAutoSend = true;
                } else {
                  actionVars[`fn.${fn.name}`] = result;
                }
              }
            }
          }

          let shouldAutoSend = autoSend && senderSetupComplete && !preventAutoSend;

          // Reply-To safety gate — suppress auto-send if Reply-To domain is untrusted
          if (shouldAutoSend && signal.data.replyTo) {
            const replyToETLD1 = getETLD1(signal.data.replyTo.address);
            const senderResult = await this.accountDb.getSender(accountId, signal.data.recipientAddress, replyToETLD1);
            const approvedDomains = senderResult.isOk() && senderResult.value?.policy === "allow"
              ? [senderResult.value.senderDomain]
              : [];
            const replyTargetResult = isReplyTargetSafe(signal, approvedDomains);
            if (!replyTargetResult.safe) {
              shouldAutoSend = false;
              this.logger.reportToDevTeam("Auto-send suppressed — Reply-To domain mismatch.", {
                code: "processor.side_effect.reply_target_suppressed",
                signal, thread, payload,
                fromAddress: signal.data.from.address,
                replyToAddress: signal.data.replyTo.address,
                recipientAddress: signal.data.recipientAddress,
                receiveCount,
              });
              {
                const sigId = generateId("sgn-");
                const sigTs = DateTime.utc().toISO()!;
                const autoSendBlockedResult = await this.threadDb.saveSignal({ id: sigId, signalLookupId: sigId, threadId: thread.id, accountId, source: "email", type: "auto_send_blocked", status: "active", labels: [], createdAt: sigTs, retentionDuration: SYSTEM_SIGNAL_RETENTION, data: { recipientAddress: signal.data.recipientAddress } });
                if (autoSendBlockedResult.isErr()) { this.logger.warn("Failed to save auto_send_blocked signal", { code: "processor.save_auto_send_blocked_failed", accountId, threadId: thread.id, error: autoSendBlockedResult.error, receiveCount }); }
              }
            }
          }

          // RFC 3834 §5 gate — never auto-send in response to a message that is itself automated
          // (see isAutomatedMessage / shouldPong). Otherwise an auto-draft-and-send rule fires
          // right back at whatever auto-responder sent the triggering message, unbounded except
          // by ReplySenderService's hop-count cap.
          if (shouldAutoSend && isInboundEmailSignalData(signal.data) && isAutomatedMessage(signal.data)) {
            shouldAutoSend = false;
            this.logger.reportToDevTeam("Auto-send suppressed — inbound message is itself automated (Auto-Submitted/null Return-Path).", {
              code: "processor.side_effect.auto_send_suppressed_automated",
              signal, thread, payload,
              fromAddress: signal.data.from.address,
              recipientAddress: signal.data.recipientAddress,
              receiveCount,
            });
            const sigId = generateId("sgn-");
            const sigTs = DateTime.utc().toISO()!;
            const autoSendBlockedResult = await this.threadDb.saveSignal({ id: sigId, signalLookupId: sigId, threadId: thread.id, accountId, source: "email", type: "auto_send_blocked", status: "active", labels: [], createdAt: sigTs, retentionDuration: SYSTEM_SIGNAL_RETENTION, data: { recipientAddress: signal.data.recipientAddress } });
            if (autoSendBlockedResult.isErr()) { this.logger.warn("Failed to save auto_send_blocked signal", { code: "processor.save_auto_send_blocked_failed", accountId, threadId: thread.id, error: autoSendBlockedResult.error, receiveCount }); }
          }

          const sendInitiatedAt = shouldAutoSend ? now : undefined;

          const draftId = generateId("sgn-");
          const draft: Signal = {
            id: draftId,
            signalLookupId: draftId,
            threadId: thread.id,
            accountId,
            source: "user",
            type: "email",
            status: shouldAutoSend ? "pending_send" : "draft",
            labels: [],
            createdAt: now,
            data: {
              receivedAt: now,
              from: { address: signal.data.recipientAddress },
              to: [signal.data.from],
              cc: [],
              bcc: [],
              subject: renderTemplate(tmpl.subject, actionVars),
              textBody: renderTemplate(tmpl.body, actionVars),
              attachments: [],
              headers: {},
              recipientAddress: signal.data.from.address,
              actions: [],
              tags: [],
              summary: "",
              s3Key: "",
              ...(sendInitiatedAt ? { sendInitiatedAt } : {}),
            },
          };

          const draftSaveResult = await this.threadDb.saveSignal(draft);
          if (draftSaveResult.isErr()) {
            this.logger.reportToDevTeam(`Side-effect auto-draft save failed — will force retry: ${draftSaveResult.error.message}`, { code: "processor.side_effect.auto_draft_failed", signal, thread, payload, error: draftSaveResult.error, receiveCount });
            criticalFailures.push(draftSaveResult.error);
            continue;
          }

          // Dispatch to SQS for delayed send (5 min undo window)
          if (shouldAutoSend) {
            const dispatchResult = await this.draftSendDispatcher.dispatch(
              { signalId: draft.id, accountId, threadId: thread.id, sendInitiatedAt: sendInitiatedAt! },
              300,
            );
            if (dispatchResult.isErr()) {
              this.logger.reportToDevTeam(`Side-effect auto-draft SQS dispatch failed — draft remains pending_send, will not send automatically: ${dispatchResult.error.message}`, { code: "processor.side_effect.auto_draft_dispatch_failed", signal, thread, payload, signalId: draft.id, error: dispatchResult.error, receiveCount });
            }
          }

          if (preventAutoSend && autoSend) {
            this.logger.info("Auto-send skipped — template function returned null or errored.", { code: "processor.side_effect.auto_draft_prevent_send", accountId, signalId: signal.id, threadId: thread.id, templateId });
          }
        }
        this.logger.trackPoint("side_effect_auto_draft_complete");
      } catch (e) {
        this.logger.reportToDevTeam(`Side-effect auto-draft threw unexpectedly: ${e instanceof Error ? e.message : e}`, { code: "processor.side_effect.auto_draft_error", signal, thread, payload, error: e, receiveCount });
      }
    }

    // Calendar forwarding (critical — user expects invite in their calendar)
    const calendarForwardActions = (signal.data.matchedRules ?? [])
      .flatMap(r => r.actions.filter(a => a.type === "forwardCalendarInvite"));
    if (calendarForwardActions.length > 0) {
      try {
        this.logger.trackPoint("side_effect_calendar_forward_start");

        // Resolve calendarForwardingAddress from account config
        const accountResult = await this.accountDb.getAccount(accountId);
        const calendarForwardingAddress = accountResult.isOk() ? accountResult.value?.defaultCalendarInviteForwardingTargetId ?? "" : "";
        const accountTimezone = accountResult.isOk() ? accountResult.value?.timezone : undefined;

        // Every calendar event signal this email created gets its own forward
        const calendarSignalsResult = await this.threadDb.listLinkedCalendarSignals(accountId, thread.id, signal.id);
        if (calendarSignalsResult.isErr()) {
          this.logger.reportToDevTeam(`Calendar forward failed — linked calendar signal lookup errored, will force retry: ${calendarSignalsResult.error.message}`, { code: "processor.side_effect.calendar_forward_lookup_failed", signal, thread, payload, error: calendarSignalsResult.error, receiveCount });
          criticalFailures.push(calendarSignalsResult.error);
        } else if (calendarSignalsResult.value.length === 0) {
          this.logger.reportToDevTeam("Calendar forward skipped — no linked calendar signal found.", { code: "processor.side_effect.calendar_forward_no_signal", signal, thread, payload, receiveCount });
        } else {
          for (const calendarSignal of calendarSignalsResult.value) {
            const forwardResult = await this.calendarForwarder.forwardInvite(
              {
                calendarSignal,
                calendarForwardingAddress,
                accountId,
                threadId: thread.id,
                aliasAddress: signal.data.recipientAddress,
                ...(accountTimezone ? { timezone: accountTimezone } : {}),
              },
              this.logger,
            );
            if (forwardResult.isErr()) {
              this.logger.reportToDevTeam(`Calendar forward failed — will force retry: ${"message" in forwardResult.error ? forwardResult.error.message : forwardResult.error.errorName}`, { code: "processor.side_effect.calendar_forward_failed", signal, thread, payload, calendarSignal, error: forwardResult.error, receiveCount });
              criticalFailures.push(forwardResult.error);
            } else {
              this.logger.trackPoint("side_effect_calendar_forward_complete", { calendarSignalId: calendarSignal.id });
            }
          }
        }
      } catch (e) {
        this.logger.reportToDevTeam(`Calendar forward threw unexpectedly — will force retry: ${e instanceof Error ? e.message : e}`, { code: "processor.side_effect.calendar_forward_error", signal, thread, payload, error: e, receiveCount });
        criticalFailures.push(e);
      }
    }

    this.logger.trackPoint("side_effect_all_complete");
    if (criticalFailures.length > 0) {
      const count = criticalFailures.length;
      const message = `${count} critical side-effect failure${count > 1 ? "s" : ""}`;
      return err(processorError(new AggregateError(criticalFailures, message)));
    }
    this.logger.info("Side-effects complete", { code: "processor.side_effect.complete", accountId, signalId: signal.id, threadId: thread.id });
    return ok(undefined);
  }

  async processInbound(msg: InboundSignalMessage, receiveCount: number, opts?: ProcessInboundOptions): Promise<Result<void, DbError | InvalidResponseError | NoAccountError | ThreadIdCollisionError>> {
    try {
      return await this._processInboundUnsafe(msg, receiveCount, opts);
    } catch (e) {
      this.logger.warn(`processInbound threw an unhandled exception — the message will be retried: ${e instanceof Error ? e.message : e}`, { code: "processor.unhandled_exception", error: e, compositeMailMessageId: msg.compositeMailMessageId, msg, receiveCount, opts });
      return err(dbError(e));
    }
  }

  private async _processInboundUnsafe(msg: InboundSignalMessage, receiveCount: number, opts?: ProcessInboundOptions): Promise<Result<void, DbError | InvalidResponseError | NoAccountError | ThreadIdCollisionError>> {
    const recipientAddress = msg.primaryRecipient;

    // 0. Resolve the owning account + alias from the recipient address. Single source of
    // truth for accountId — always re-derived, never trusted from the message.
    const resolved = await this.resolveAccountIdAndAlias(recipientAddress);
    if (resolved.isErr()) return err(resolved.error);
    if (!resolved.value) {
      this.logger.reportToDevTeam(`No account owns the recipient address ${recipientAddress || "(none)"} — dropping message.`, { code: "processor.no_account_for_recipient", recipientAddress, compositeMailMessageId: msg.compositeMailMessageId, msg, receiveCount, opts });
      return err(noAccountError(recipientAddress, msg.compositeMailMessageId, msg.expectedAccountId));
    }
    const { accountId, aliasConfig } = resolved.value;
    if (msg.expectedAccountId !== undefined && msg.expectedAccountId !== accountId) {
      this.logger.reportToDevTeam("Derived accountId does not match expectedAccountId on the message — proceeding with the derived value.", { code: "processor.account_id_mismatch", expectedAccountId: msg.expectedAccountId, derivedAccountId: accountId, recipientAddress, compositeMailMessageId: msg.compositeMailMessageId, msg, receiveCount, opts });
    }

    // 1. A signal already saved for this message (a redelivery, or a duplicate first delivery) is
    // completed, never created again. On force (reprocess) the lookup is skipped and it is recreated.
    const existingResult = isRerun(opts) ? ok(null) : await this.threadDb.getSignalByMessageId(accountId, msg.compositeMailMessageId);
    if (existingResult.isErr()) return err(existingResult.error);
    this.logger.trackPoint("signal_dedup_lookup");
    const existing = existingResult.value;
    let saved: SavedInboundSignal;
    if (existing) {
      this.logger.info("Signal already saved for this message — completing it without re-ingesting.", { code: "processor.retry_signal_found", signalId: existing.id, threadId: existing.threadId, accountId, compositeMailMessageId: msg.compositeMailMessageId, receiveCount });
      let thread: Thread | null = null;
      if (existing.threadId) {
        const threadResult = await this.threadDb.getThread(accountId, existing.threadId);
        if (threadResult.isErr()) return err(threadResult.error);
        this.logger.trackPoint("retry_thread_lookup");
        thread = threadResult.value;
      }
      // Calendar invites are re-read from the stored attachments; only a signal on a thread has any.
      let calendarExtraction: CalendarAttachmentExtractionResult | null = null;
      if (thread && isEmailSignal(existing) && isInboundEmailSignalData(existing.data)) {
        const extractionResult = await new CalendarExtractor(this.contentStore, this.logger).extract(existing.data.attachments ?? [], existing.data.recipientAddress);
        if (extractionResult.isErr()) {
          this.logCalendarAttachmentReadFailure(extractionResult.error, { signal: existing, thread, msg, receiveCount, opts });
          return err(dbError(extractionResult.error.cause));
        }
        calendarExtraction = extractionResult.value;
      }
      saved = { signal: existing, thread, resourceAssets: [], calendarExtraction };
    } else {
      const createResult = await this.createSignal(msg, receiveCount, opts, accountId, aliasConfig);
      if (createResult.isErr()) return err(createResult.error);
      if (!createResult.value) return ok(undefined);
      saved = createResult.value;
    }
    return this.continueProcessingInboundSignal(saved, msg, receiveCount, opts);
  }

  /**
   * Runs the content sanitizer on the raw email. Returns null when the email is a bounce report,
   * which is handled here and produces no signal.
   */
  private async sanitizeContent(msg: InboundSignalMessage, receiveCount: number, opts: ProcessInboundOptions | undefined, accountId: string): Promise<Result<SanitizedContent | null, DbError | InvalidResponseError>> {
    // S3 lifecycle tagging for extracted content is independent of account/DDB retention config.
    const s3Tag = retentionToS3Tag(resolveRetention({}, null));
    const keyPrefix = `content/accounts/${accountId}/extracted/${msg.compositeMailMessageId}/`;

    const [presignedGet, presignedPost] = await Promise.all([
      this.emailContentStore.createReadUrl(msg.s3Key),
      this.contentStore.createContentUploadTicket(keyPrefix, s3Tag),
    ]);

    const sanitizeResult = await this.contentSanitizer.invoke({
      presignedGetUrl: presignedGet,
      presignedPost,
      accountId,
      senderEtld1: "",
      keyPrefix,
      retentionTag: s3Tag,
    });
    if (sanitizeResult.isErr()) return err(sanitizeResult.error);
    const { parsed: sanitizedParsed } = sanitizeResult.value;

    // 2a. External bounce/DSN detection — see processDSNBounceReportFromRecipientInboxProvider for what this covers and why.
    const bounceInfo = sanitizedParsed.bounce;
    if (bounceInfo) {
      const bounceResult = await this.processDSNBounceReportFromRecipientInboxProvider(bounceInfo, sanitizedParsed.from.address, sanitizedParsed.headerFields, accountId, msg.compositeMailMessageId);
      if (bounceResult.isErr()) return err(bounceResult.error);
      // A detected bounce is always terminal here — it never falls through to classify/rules.
      // Reaching SR-04 (block all notices) with a notice/bounce would mean bounce handling leaked.
      return ok(null);
    }

    if (sanitizedParsed.droppedAttachments && sanitizedParsed.droppedAttachments.length > 0) {
      const reasonSummary = summarizeDroppedReasons(sanitizedParsed.droppedAttachments);
      this.logger.warn(`Message had attachment(s) dropped by content sanitizer: ${reasonSummary}`, {
        code: "processor.attachments_dropped",
        accountId,
        droppedCount: sanitizedParsed.droppedAttachments.length,
        dropped: sanitizedParsed.droppedAttachments.map(d => ({ mimeType: d.mimeType, sizeBytes: d.sizeBytes, reason: d.reason, detail: d.detail })),
        msg,
        receiveCount,
        opts,
      });
    }

    const parsed: ParsedMime = {
      from: sanitizedParsed.from,
      to: sanitizedParsed.to,
      cc: sanitizedParsed.cc,
      subject: sanitizedParsed.subject,
      attachments: sanitizedParsed.attachments.map(a => ({
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        s3Key: a.s3Key,
      })),
      headers: sanitizedParsed.headers,
      headerFields: sanitizedParsed.headerFields,
      ...(sanitizedParsed.replyTo ? { replyTo: sanitizedParsed.replyTo } : {}),
      ...(sanitizedParsed.textBody !== undefined ? { textBody: sanitizedParsed.textBody } : {}),
      ...(sanitizedParsed.htmlBody !== undefined ? { htmlBody: sanitizedParsed.htmlBody } : {}),
      ...(sanitizedParsed.htmlBodyHeights !== undefined ? { htmlBodyHeights: sanitizedParsed.htmlBodyHeights } : {}),
      ...(sanitizedParsed.sentAt !== undefined ? { sentAt: sanitizedParsed.sentAt } : {}),
      ...(sanitizedParsed.inlineImages ? { inlineImages: sanitizedParsed.inlineImages } : {}),
    };
    return ok({ parsed, verifiedDkimDomains: sanitizedParsed.verifiedDkimDomains, assets: sanitizedParsed.assets ?? [], links: sanitizedParsed.links ?? [] });
  }

  /** Classifies the sanitized email; a failed classification falls back to workflow "unspecified". */
  private async classify(ingested: SanitizedContent, msg: InboundSignalMessage, receiveCount: number, opts: ProcessInboundOptions | undefined, accountId: string, account: Account | null): Promise<ClassificationOutput> {
    const { parsed } = ingested;
    // Account labels for closed-set label selection
    const labelsResult = await this.accountDb.listLabels(accountId);
    const allowedLabels = labelsResult.isOk() ? labelsResult.value.map(l => l.name) : [];
    const labelInstructions: Record<string, string> = {};
    if (labelsResult.isOk()) {
      for (const label of labelsResult.value) {
        labelInstructions[label.name] = label.applyInstruction;
      }
    }

    const classificationHeaders: Record<string, string> = {};
    if (parsed.headerFields.contentLanguage) classificationHeaders["content-language"] = parsed.headerFields.contentLanguage;
    // Extract <html lang="..."> attribute from raw HTML as an additional locale signal
    if (parsed.htmlBody) {
      const htmlLangMatch = parsed.htmlBody.match(/<html[^>]*\slang=["']([^"']+)["']/i);
      if (htmlLangMatch?.[1]) {
        classificationHeaders["x-html-lang"] = htmlLangMatch[1];
      }
    }
    const classification = await this.classifier.classify({
      from: parsed.from.address,
      to: parsed.to.map((a) => a.address),
      subject: parsed.subject,
      body: parsed.htmlBody != null ? stripHtmlForClassifier(parsed.htmlBody) : (parsed.textBody ?? ""),
      headers: classificationHeaders,
      receivedAt: msg.timestamp,
      allowedLabels,
      labelInstructions,
      extractedLinks: ingested.links,
      signalId: msg.compositeMailMessageId,
      accountId,
      accountTimezone: account?.timezone ?? "UTC",
      ambiguousDateFormat: account?.ambiguousDateFormat ?? "skip",
    });

    if (classification.isErr()) {
      const cause = classification.error.cause;
      const reason = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unknown cause";
      this.logger.warn(`Classification failed [${reason}] — proceeding with workflow:none fallback.`, { code: "processor.classification_fallback", accountId, compositeMailMessageId: msg.compositeMailMessageId, error: classification.error, msg, receiveCount, opts });
      return { workflow: "unspecified", workflowData: { workflow: "unspecified" }, tags: [], summary: "", labels: [], actions: [] };
    }
    return classification.value;
  }

  /**
   * Ingests an email that has no saved signal yet: everything up to and including saving its
   * signal. Returns null when the email produces no signal (an inbound bounce, handled there).
   */
  private async createSignal(msg: InboundSignalMessage, receiveCount: number, opts: ProcessInboundOptions | undefined, accountId: string, aliasConfig: Alias | null): Promise<Result<SavedInboundSignal | null, DbError | InvalidResponseError | NoAccountError | ThreadIdCollisionError>> {
    const { s3Key, idempotencyKey, timestamp, primaryRecipient } = msg;
    const recipientAddress = primaryRecipient;

    // 1b. Block emails that fail DKIM or DMARC — spoofed sender, reject immediately
    if (!opts?.unsafeSkipDmarc && (msg.dkimVerdict === "FAIL" || msg.dmarcVerdict === "FAIL")) {
      if (isSystemAccount(accountId)) {
        this.logger.error("SYSTEM healthcheck email failed DKIM/DMARC on inbound — our sending DKIM configuration is broken.", {
          code: "processor.healthcheck_dkim_failure",
          dkimVerdict: msg.dkimVerdict,
          dmarcVerdict: msg.dmarcVerdict,
          recipientAddress,
          compositeMailMessageId: msg.compositeMailMessageId,
          msg,
          receiveCount,
          opts,
        });
      }
      const signalId = generateId("sgn-");
      const signal: Signal<InboundEmailSignalData> = {
        id: signalId,
        signalLookupId: msg.compositeMailMessageId,
        threadId: null,
        accountId,
        status: "block_reject",
        source: "email",
        type: "email",
        labels: [],
        createdAt: DateTime.utc().toISO()!,
        retentionDuration: SPAM_QUARANTINE_RETENTION,
        data: {
          s3Key,
          providerMessageId: msg.providerMessageId,
          envelopeSender: msg.envelopeSender,
          verifiedDkimDomains: [],
          recipientAddress,
          receivedAt: timestamp,
          from: { address: "" },
          to: [],
          cc: [],
          subject: "",
          attachments: [],
          headers: {},
          ...NO_EMAIL_HEADER_FIELDS,
          workflow: "notice",
          workflowData: { workflow: "notice", noticeType: "other", provider: "", requiresAction: false } as const,
          actions: [],
          tags: [],
          summary: "",
        },
      };
      const saveResult = await this.threadDb.saveSignal(signal);
      if (saveResult.isErr()) return err(saveResult.error);
      this.logger.warn(`Blocked email from ${msg.sender ?? "unknown sender"} — DKIM or DMARC verification failed.`, { code: "processor.dkim_dmarc_block", signal, dkimVerdict: msg.dkimVerdict, dmarcVerdict: msg.dmarcVerdict, msg, receiveCount, opts });
      return ok({ signal, thread: null, resourceAssets: [], calendarExtraction: null });
    }

    // 2. Content Sanitizer — fetch, parse, sanitize, extract

    // Fetch the account early (needed for retention resolution before content sanitizer).
    const accountResult = await this.accountDb.getAccount(accountId);
    if (accountResult.isErr()) return err(accountResult.error);
    const account = accountResult.value;
    const configuredRetentionDuration = account?.retentionDuration ?? "P3M";
    const filtering = account?.filtering ?? null;

    // Alias invariant: any accepted inbound email is addressed to a real address on a registered
    // domain, so its alias record must exist regardless of the disposition (active / quarantine /
    // block). aliasConfig (resolved at the top of the pipeline) is null exactly when no alias
    // exists yet, so create it only then — cheaply, with no extra read. This is what makes an
    // unknown-sender quarantine appear in the alias list.
    if (!aliasConfig) {
      const defaultPolicy = filtering?.defaultUnknownSenderPolicy ?? DEFAULT_UNKNOWN_SENDER_POLICY;
      const ensureResult = await this.accountDb.ensureAlias(accountId, recipientAddress, defaultPolicy, null);
      if (ensureResult.isErr()) return err(ensureResult.error);
      if (ensureResult.value.created) {
        const aliasStatResult = await this.accountDb.incrementStatMetric(accountId, "totalAliases", 1, idempotencyKey + ".alias");
        if (aliasStatResult.isErr()) { this.logger.warn("Failed to increment totalAliases stat after auto-create", { code: "processor.stats_alias_increment_failed", accountId, error: aliasStatResult.error, msg, receiveCount, opts }); }
      }
    }

    const resumedSignal = opts?.resumeFromIngestedSignal;
    let ingested: SanitizedContent;
    if (resumedSignal) {
      ingested = sanitizedContentOf(resumedSignal);
    } else {
      const sanitizeResult = await this.sanitizeContent(msg, receiveCount, opts, accountId);
      if (sanitizeResult.isErr()) return err(sanitizeResult.error);
      if (!sanitizeResult.value) return ok(null);
      ingested = sanitizeResult.value;
    }
    const { parsed } = ingested;
    this.logger.trackPoint("email_parsed");

    // Extract Message-ID for GSI3 threading index (used by In-Reply-To thread matching)
    const rawMessageId = parsed.headerFields.messageId;
    const msgId = rawMessageId ? extractMsgId(rawMessageId) : null;
    const gsi3pk = msgId ? buildSignalGsi3pk(accountId, msgId) : undefined;

    const senderETLD1 = getETLD1(parsed.from.address);
    if (msg.dmarcVerdict === "GRAY") {
      this.logger.warn(`Sender ${senderETLD1} is not DMARC-verified (GRAY): the email is processed, but its sender is never trusted for auto-unsubscribe.`, { code: "processor.sender_dmarc_unverified", levelThreshold: 10, senderETLD1, dkimVerdict: msg.dkimVerdict, dmarcVerdict: msg.dmarcVerdict, msg, receiveCount, opts });
    }

    // 2b. Early sender block — skip classify/embed when sender is explicitly blocked for this alias
    // (aliasConfig comes from the recipient resolution at the top of this method)
    const aliasSenderResult = await this.accountDb.getSender(accountId, recipientAddress, senderETLD1);
    if (aliasSenderResult.isErr()) return err(aliasSenderResult.error);
    const aliasSenderConfig = aliasSenderResult.value;
    const effectiveAliasSenderConfig = aliasConfig ? aliasSenderConfig : null;

    if (effectiveAliasSenderConfig && effectiveAliasSenderConfig.policy !== "allow") {
      const blockStatus = effectiveAliasSenderConfig.policy; // block_hidden | block_reject | report_violation
      // An explicitly blocked sender is never classified (no Bedrock call), so the signal carries a
      // placeholder classification. Blocked mail is held only for review/appeal, never for the
      // account's (possibly infinite) retention; saveSignal derives the ttl from this duration.
      const signal = buildSignal({
        status: blockStatus,
        accountId,
        compositeMailMessageId: msg.compositeMailMessageId,
        providerMessageId: msg.providerMessageId,
        envelopeSender: msg.envelopeSender,
        verifiedDkimDomains: ingested.verifiedDkimDomains,
        recipientAddress,
        parsed,
        classification: UNCLASSIFIED_BLOCKED_SENDER,
        s3Key,
        receivedAt: timestamp,
        now: DateTime.utc().toISO()!,
        retentionDuration: SPAM_QUARANTINE_RETENTION,
        ...(gsi3pk !== undefined ? { gsi3pk } : {}),
      }, this.logger);
      const saveResult = await this.threadDb.saveSignal(signal);
      if (saveResult.isErr()) return err(saveResult.error);
      this.logger.warn(`Blocked email — sender explicitly blocked for this alias (pre-classify fast path). ${recipientAddress}`, { code: "processor.sender_block_early", signal, alias: recipientAddress, sender: parsed.from.address, senderETLD1, policy: blockStatus, msg, receiveCount, opts });
      return ok({ signal, thread: null, resourceAssets: [], calendarExtraction: null });
    }

    // 3–4. Classify email (must complete before embedding — sequential dependency)
    const classificationOutput: ClassificationOutput = resumedSignal
      ? classificationOf(resumedSignal)
      : await this.classify(ingested, msg, receiveCount, opts, accountId, account);

    // A detected bounce was already handled terminally at step 2a and returned before here, so no
    // bounce reaches classification: there is no notice/bounce override and no bounce can flow into
    // rule evaluation (SR-04). Any notice reaching the rules is therefore a genuine notice.

    // 4b. requiresReply override — if the alias is not a direct recipient (only CC/BCC),
    // the email is not addressed to the user so a reply is not expected.
    if (classificationOutput.workflow === "conversation" && classificationOutput.workflowData.workflow === "conversation" && classificationOutput.workflowData.requiresReply) {
      const isDirectRecipient = parsed.to.some(addr => addr.address.toLowerCase() === recipientAddress.toLowerCase());
      if (!isDirectRecipient) {
        classificationOutput.workflowData = { ...classificationOutput.workflowData, requiresReply: false };
      }
    }

    // 5. Build embed text from classification output (attacker-free content)
    const senderDomain = parsed.from.address.split("@").pop() ?? "";
    const embedText = buildEmbedText(senderDomain, classificationOutput, parsed.subject);

    // Phase 1: Primary embedding (fail-hard on arrival) — thread matching needs it. A resumed email
    // keeps the vectors its arrival saved; one saved for another model cannot be compared with the
    // primary cluster's, so similarity matching is skipped for it.
    const readCluster = getPrimaryThreadMatcherRegistry();
    let primaryEmbeddings: Record<string, number[]>;
    if (resumedSignal) {
      primaryEmbeddings = resumedSignal.data.embeddings ?? {};
    } else {
      const primaryResult = await this.embeddingGenerator.generateForModel(embedText, readCluster.modelId);
      if (primaryResult.isErr()) {
        this.logger.error(`Primary embedding generation failed — thread matching cannot proceed, message will be retried: ${primaryResult.error.message}`, { code: "embedding.primary_failed", modelId: readCluster.modelId, error: primaryResult.error, msg, receiveCount, opts });
        return err(dbError(primaryResult.error));
      }
      primaryEmbeddings = { [primaryResult.value.modelId]: primaryResult.value.vector };
    }
    const embedding = primaryEmbeddings[readCluster.modelId] ?? null;
    this.logger.trackPoint("email_processed");

    const now = DateTime.utc().toISO()!;

    const effectiveRetentionForTtl = resolveRetention({ retentionDuration: configuredRetentionDuration }, null);

    // 5. SYSTEM account override — healthcheck emails always get workflow "healthcheck"
    // regardless of classifier output.
    if (isSystemAccount(accountId)) {
      classificationOutput.workflow = "healthcheck" as Workflow;
      classificationOutput.workflowData = { workflow: "healthcheck" } satisfies HealthcheckData;
    }

    // 6. Thread matching (parallel tiers)
    const groupingKey = deriveGroupingKey(classificationOutput.workflow, classificationOutput.workflowData, recipientAddress, senderETLD1);
    this.logger.trackPoint("thread_matcher_values_generated");
    this.logger.trackPoint("thread_match_search");

    // Tier 1: In-Reply-To GSI3 lookup — the email names the exact message it answers, so when that
    // message is already on one of this account's threads, that thread wins over any derived guess.
    // Held in an object so the closure's write is visible to the discrepancy log below.
    const inReplyToLookup: { messageId: string | null } = { messageId: null };
    const inReplyToPromise = (async (): Promise<Thread | null> => {
      const inReplyToHeader = parsed.headerFields.inReplyTo;
      if (!inReplyToHeader) return null;
      const firstMsgId = extractFirstInReplyTo(inReplyToHeader);
      if (!firstMsgId) return null;
      inReplyToLookup.messageId = firstMsgId;
      const lookupKey = buildSignalGsi3pk(accountId, firstMsgId);
      const signalResult = await this.threadDb.findSignalByEmailMessageId(lookupKey);
      if (signalResult.isErr()) {
        this.logger.warn("GSI3 In-Reply-To lookup failed — treating as miss.", { code: "processor.in_reply_to.gsi3_error", accountId, compositeMailMessageId: msg.compositeMailMessageId, error: signalResult.error, msg, receiveCount, opts });
        return null;
      }
      const foundSignal = signalResult.value;
      if (!foundSignal || !foundSignal.threadId) return null;
      const threadResult = await this.threadDb.getThread(accountId, foundSignal.threadId);
      if (threadResult.isErr()) {
        this.logger.warn("In-Reply-To thread fetch failed — treating as miss.", { code: "processor.in_reply_to.thread_fetch_error", accountId, compositeMailMessageId: msg.compositeMailMessageId, error: threadResult.error, msg, receiveCount, opts });
        return null;
      }
      return threadResult.value;
    })();

    // Tier 2: Grouping key lookup — a coarse bucket (recipient + workflow + sender domain / order / ticket)
    const groupingKeyPromise = (async (): Promise<Thread | null> => {
      if (!groupingKey) return null;
      this.logger.trackPoint("thread_matcher_grouping_key_lookup");
      const gkResult = await this.threadDb.findThreadByGroupingKey(accountId, groupingKey);
      if (gkResult.isErr()) return null;
      return gkResult.value;
    })();

    // Tier 3: Similarity search
    const similarityPromise = (async (): Promise<Thread | null> => {
      if (!embedding) return null;
      this.logger.trackPoint("thread_matcher_similarity_search");
      const matchResult = await this.threadMatcher.findMatch(accountId, recipientAddress, embedding, classificationOutput.senderOrganizationName);
      if (matchResult.isErr()) {
        this.logger.warn("Similarity search failed — treating as miss.", { code: "processor.thread_matcher.similarity_search_failed", accountId, compositeMailMessageId: msg.compositeMailMessageId, error: matchResult.error, msg, receiveCount, opts });
        return null;
      }
      return matchResult.value;
    })();

    const [inReplyToThread, groupingKeyThread, similarityThread] = await Promise.all([inReplyToPromise, groupingKeyPromise, similarityPromise]);

    // The inbound signal's id is resolved before the thread shell so a brand-new thread can derive
    // its id from it (see deriveThreadIdFromSignalId) — making thread creation idempotent across
    // reprocess retries. On reprocess forceSignalId carries the original id; otherwise mint one now
    // and reuse it for buildSignal below so the thread id and signal id stay in lockstep.
    const inboundSignalId = opts?.forceSignalId ?? generateId("sgn-");

    // Select by priority: Tier 1 inReplyTo > Tier 2 groupingKey > Tier 3 similarity
    const matchedThread = inReplyToThread ?? groupingKeyThread ?? similarityThread;
    const matchMethod: "inReplyTo" | "groupingKey" | "similarity" | "none" =
      inReplyToThread ? "inReplyTo" : groupingKeyThread ? "groupingKey" : similarityThread ? "similarity" : "none";

    // Discrepancy detection — only when the heuristic tiers (groupingKey, similarity) decided and
    // disagree. An In-Reply-To match is authoritative, so other tiers disagreeing with it is expected.
    if (!inReplyToThread && groupingKeyThread && similarityThread && groupingKeyThread.id !== similarityThread.id) {
      this.logger.reportToDevTeam(`Thread match discrepancy — the grouping key and similarity tiers picked different threads for signal ${inboundSignalId} (${classificationOutput.workflow} email "${parsed.subject}" from ${parsed.from.address}). Tier 1 inReplyTo -> no match (${inReplyToLookup.messageId ? `In-Reply-To "${inReplyToLookup.messageId}" is not a message on any thread` : "no In-Reply-To header"}); Tier 2 groupingKey (key derived from recipient + workflow + sender domain / order / ticket) -> thread ${groupingKeyThread.id} "${groupingKeyThread.subject}" (grouping key "${groupingKey}"); Tier 3 similarity (nearest embedding for this recipient above the threshold with a compatible sender organization) -> thread ${similarityThread.id} "${similarityThread.subject}". The lowest-numbered tier that matched wins, so the email was placed on the groupingKey thread. Action: compare the two thread subjects and decide which is correct. If the groupingKey thread is wrong, the grouping key for the "${classificationOutput.workflow}" workflow is too broad for this sender. If it is right, similarity is matching loosely and can be ignored.`, {
        code: "processor.thread_match_discrepancy",
        accountId,
        compositeMailMessageId: msg.compositeMailMessageId,
        signalId: inboundSignalId,
        groupingKey,
        groupingKeyThreadId: groupingKeyThread.id,
        similarityThreadId: similarityThread.id,
        selectedTier: matchMethod,
        msg,
        receiveCount,
        opts,
      });
    }

    const isMatchedThread = matchedThread !== null;

    // 7. Build thread shell (lastSignalAt applied after rules — archive outcome suppresses it on existing threads)
    let thread: Thread;
    if (matchedThread) {
      thread = {
        ...matchedThread,
        workflow: classificationOutput.workflow,
        summary: classificationOutput.summary,
        sender: { address: parsed.from.address, ...(parsed.from.name ? { name: parsed.from.name } : {}) },
        recipientAddress,
        subject: parsed.subject,
        updatedAt: now,
        // Thread retention reflects the most recently received signal's retention,
        // so it tracks current account/alias config rather than sticking to a stale value.
        retentionDuration: effectiveRetentionForTtl,
      };
      this.logger.info("Existing thread matched.", { code: "processor.thread_matched", threadId: thread.id, matchMethod, accountId, compositeMailMessageId: msg.compositeMailMessageId });
    } else {
      thread = buildActiveThread({
        accountId,
        signalId: inboundSignalId,
        workflow: classificationOutput.workflow,
        summary: classificationOutput.summary,
        lastSignalAt: timestamp,
        sender: { address: parsed.from.address, ...(parsed.from.name ? { name: parsed.from.name } : {}) },
        recipientAddress,
        subject: parsed.subject,
        retentionDuration: effectiveRetentionForTtl,
        groupingKey: groupingKey ?? undefined,
      });
    }

    // 8. Assign system labels and merge classifier labels
    const effectiveFilterMode = resolveUnknownSenderPolicy(aliasConfig, filtering ?? null);

    const systemLabels = assignSystemLabels({
      workflow: classificationOutput.workflow,
      workflowData: classificationOutput.workflowData,
      actions: classificationOutput.actions,
      senderETLD1,
      aliasSenderConfig: effectiveAliasSenderConfig,
      unknownSenderPolicy: effectiveFilterMode,
      hasSentMessages: (thread.sentMessageIds?.length ?? 0) > 0,
    });

    for (const label of [...systemLabels, ...classificationOutput.labels]) {
      if (!thread.labels.includes(label)) thread.labels = [...thread.labels, label];
    }
    // Sender trust belongs to this message: the thread keeps every past message's labels and never
    // drops one, so a sender approved after their first email would still read as untrusted there.
    const senderTrustLabels = systemLabels.filter(label => label === "system:sender:untrusted");

    // Forwarded email detection — attach original:* label when forwarding headers are present
    const forwardedAddress = extractForwardedAddress(parsed.headerFields.forwardedTo);
    if (forwardedAddress) {
      const forwardLabel = `original:${forwardedAddress}`;
      if (!thread.labels.includes(forwardLabel)) {
        thread.labels = [...thread.labels, forwardLabel];
      }
    }

    // 9. Build signal shell
    const signalShell = buildSignal({
      threadId: thread.id,
      status: "active",
      accountId,
      compositeMailMessageId: msg.compositeMailMessageId,
      providerMessageId: msg.providerMessageId,
      envelopeSender: msg.envelopeSender,
      verifiedDkimDomains: ingested.verifiedDkimDomains,
      recipientAddress,
      parsed,
      classification: classificationOutput,
      s3Key,
      receivedAt: timestamp,
      now,
      retentionDuration: effectiveRetentionForTtl,
      ...(gsi3pk !== undefined ? { gsi3pk } : {}),
      forceSignalId: inboundSignalId,
      labels: senderTrustLabels,
    }, this.logger);

    // 10. Evaluate all rules (system rules seeded at low position numbers, user rules at higher positions)
    const rulesResult = await this.accountDb.listEnabledRules(accountId);
    if (rulesResult.isErr()) return err(rulesResult.error);
    const rules = rulesResult.value;
    const matchedRules = await applyRules(rules, { signal: signalShell, thread, isMatchedThread }, this.ruleEvaluator, this.logger, (s) => this.threadDb.saveSignal(s));
    const outcome = deriveOutcome(matchedRules);
    if (opts?.skipAllMatchedRuleStatusActions) {
      outcome.blockDisposition = null;
      outcome.quarantine = false;
      outcome.quarantineHidden = false;
      outcome.archive = false;
    }
    this.logger.trackPoint("rules_evaluated", { matchedRuleCount: matchedRules.length });
    if (outcome.blockDisposition) {
      this.logger.reportToDevTeam(`Blocked email — rule matched with block disposition. accountId=${accountId}, alias=${recipientAddress}, subject="${parsed.subject}", sender=${parsed.from.address}`, { code: "processor.rule_block", disposition: outcome.blockDisposition, matchedRules: matchedRules.map(r => r.ruleId), msg, receiveCount, opts });
    }

    // Propagate assign_workflow to signal data — the signal should reflect the final workflow after all rules
    const finalWorkflowAction = matchedRules
      .flatMap(r => r.actions)
      .slice().reverse().find(a => a.type === "assign_workflow" && a.value);
    if (finalWorkflowAction?.value) {
      signalShell.data.workflow = finalWorkflowAction.value as Workflow;
      signalShell.data.workflowData = { workflow: finalWorkflowAction.value } as WorkflowData;
    }

    // Fallback: if no rule set a status and this sender is not approved, apply the unknown-sender
    // policy. An approved sender (stored allow record, or an approve_sender rule) or an approved
    // email (an approve_signal rule) is never subject to the alias or account policy.
    const hasStatusOutcome = outcome.blockDisposition !== null || outcome.quarantine;
    const senderApproved = effectiveAliasSenderConfig?.policy === "allow" || outcome.approveSender || outcome.approveSignal;
    if (!hasStatusOutcome && !opts?.skipAllMatchedRuleStatusActions && !senderApproved) {
      switch (effectiveFilterMode) {
        case "block_hidden":       outcome.blockDisposition = "block_hidden"; break;
        case "block_reject":       outcome.blockDisposition = "block_reject"; break;
        case "report_violation":     outcome.blockDisposition = "report_violation"; break;
        case "quarantine_hidden":  outcome.quarantine = true; outcome.quarantineHidden = true; break;
        case "quarantine_visible": outcome.quarantine = true; break;
        // "allow_all": signal proceeds as active
      }
      // SR-00: synthetic rule explaining why the unknown sender policy triggered
      if (effectiveFilterMode !== "allow_all") {
        const policySource = aliasConfig ? `alias ${recipientAddress}` : "account default";
        // report_violation has no rule action type — omit the action; statusChange and text carry it.
        const ACTION_MAP = { quarantine_visible: "quarantine_visible", quarantine_hidden: "quarantine_hidden", block_hidden: "block_hidden", block_reject: "block_reject", report_violation: null } as const;
        const sr00ActionType = ACTION_MAP[effectiveFilterMode as keyof typeof ACTION_MAP];
        const sr00StatusChange = outcome.quarantineHidden ? "quarantine_hidden" as const : outcome.quarantine ? "quarantine_visible" as const : outcome.blockDisposition;
        matchedRules.push({
          ruleId: "SR-00",
          actions: sr00ActionType ? [{ type: sr00ActionType }] : [],
          labelsAdded: [],
          ...(sr00StatusChange ? { statusChange: sr00StatusChange } : {}),
          text: `Sender ${senderETLD1} is not in approved senders (${policySource} policy: ${effectiveFilterMode})`,
        });
      }
    }

    const buildArgs = { accountId, compositeMailMessageId: msg.compositeMailMessageId, providerMessageId: msg.providerMessageId, envelopeSender: msg.envelopeSender, verifiedDkimDomains: ingested.verifiedDkimDomains, recipientAddress, parsed, classification: classificationOutput, s3Key, receivedAt: timestamp, now, retentionDuration: effectiveRetentionForTtl, labels: senderTrustLabels, ...(gsi3pk !== undefined ? { gsi3pk } : {}), ...(opts?.forceSignalId !== undefined ? { forceSignalId: opts.forceSignalId } : {}) };

    // Blocked/quarantined mail is never subject to the account's (possibly infinite) retention —
    // the user did not choose to keep it, so it is held only long enough for review/appeal. Spread
    // after buildArgs to override retentionDuration; saveSignal derives the ttl from it.
    const spamRetentionArgs = { retentionDuration: SPAM_QUARANTINE_RETENTION };

    if (outcome.blockDisposition) {
      const blockBase = buildSignal({ status: outcome.blockDisposition, ...buildArgs, ...spamRetentionArgs }, this.logger);
      const blockSignal: Signal<InboundEmailSignalData> = { ...blockBase, data: { ...blockBase.data, matchedRules } };
      const saveResult = await this.threadDb.saveSignal(blockSignal);
      if (saveResult.isErr()) return err(saveResult.error);
      return ok({ signal: blockSignal, thread: null, resourceAssets: [], calendarExtraction: null });
    }

    // approveSender/approveSignal override quarantine — SR-01 (auto-approve on matched conversation) fires before SR-03/SR-04
    if (outcome.quarantine && !outcome.approveSender && !outcome.approveSignal) {
      const quarantineStatus = outcome.quarantineHidden ? "quarantine_hidden" : "quarantine_visible";
      const quarantineBase = buildSignal({ status: quarantineStatus, ...buildArgs, ...spamRetentionArgs }, this.logger);
      // The vectors are kept so approving the email can place it on a thread without embedding it again.
      const quarantinedSignal: Signal<InboundEmailSignalData> = { ...quarantineBase, data: { ...quarantineBase.data, matchedRules, embeddings: primaryEmbeddings } };
      const saveResult = await this.threadDb.saveSignal(quarantinedSignal);
      if (saveResult.isErr()) return err(saveResult.error);
      this.logger.info("Quarantined email — rule or sender filter matched.", { code: "processor.quarantine", accountId, threadId: thread.id, signalId: quarantinedSignal.id, status: quarantineStatus, matchedRules: matchedRules.map(r => r.ruleId) });
      return ok({ signal: quarantinedSignal, thread: null, resourceAssets: [], calendarExtraction: null });
    }

    // Auto-approve: record the sender allow when approve_sender fires or allow_all mode is active,
    // but ONLY when the sender has no per-sender policy of its own. Sender policy overrides alias
    // and account policy — never the reverse — so an existing record (allow OR block_*) is a
    // deliberate decision and must not be clobbered by propagating the alias's allow_all here.
    // A null record (effectiveAliasSenderConfig, already loaded above via getSender) is the only
    // case where writing allow is correct; this also skips the redundant write on re-delivery of an
    // already-allowed sender. The alias itself is guaranteed to exist by the invariant near the top.
    if ((outcome.approveSender || effectiveFilterMode === "allow_all") && !effectiveAliasSenderConfig) {
      const approveResult = await this.accountDb.saveSender(accountId, recipientAddress, senderETLD1, "allow");
      if (approveResult.isErr()) return err(approveResult.error);
    }

    // 11. Apply outcome to thread
    // Always set lastSignalAt — reactivation semantics (a new signal always updates recency)
    thread.lastSignalAt = timestamp;

    for (const label of outcome.additionalLabels) {
      if (!thread.labels.includes(label)) thread.labels = [...thread.labels, label];
    }

    // Detect calendar attachments now (before the single thread write below) so the
    // system:calendar label — if this signal turns out to carry one — lands in the SAME
    // write as every other label/field change, instead of a second updateThread call to
    // the same item right after. Deferred until past the block/quarantine short-circuits
    // above so a message that never reaches the thread never pays for the S3 fetch + parse.
    const calendarExtractionResult = await new CalendarExtractor(this.contentStore, this.logger).extract(signalShell.data.attachments ?? [], signalShell.data.recipientAddress);
    if (calendarExtractionResult.isErr()) {
      this.logCalendarAttachmentReadFailure(calendarExtractionResult.error, { signal: signalShell, thread, msg, receiveCount, opts });
      return err(dbError(calendarExtractionResult.error.cause));
    }
    const calendarExtraction = calendarExtractionResult.value;
    if (calendarExtraction && calendarExtraction.validEvents.length > 0 && !thread.labels.includes("system:calendar")) {
      thread.labels = [...thread.labels, "system:calendar"];
    }

    const signalUrgency = outcome.urgency ?? thread.urgency ?? "normal";
    if (!matchedThread) thread.urgency = signalUrgency;
    // THREAD_URGENCIES is ordered most urgent first.
    if (matchedThread && outcome.urgency && THREAD_URGENCIES.indexOf(outcome.urgency) < THREAD_URGENCIES.indexOf(thread.urgency ?? "normal")) thread.urgency = outcome.urgency;

    // A signal joining a saved thread is saved too: saveSignal then omits its ttl, so DynamoDB can't
    // expire it out from under a thread the user pinned.
    const signal: Signal<InboundEmailSignalData> = { ...signalShell, threadId: thread.id, ...(matchedThread?.saved ? { saved: true } : {}), data: { ...signalShell.data, matchedRules, urgency: signalUrgency } };
    this.logger.trackPoint("thread_updated", { threadId: thread.id });

    // 12. Pong — handled entirely in side-effect SQS handler (processSideEffect)

    // Phase 2: Secondary embeddings (warn-only) — best-effort population of write-ahead indexes.
    // A resumed email keeps only the vectors its arrival saved; the Aurora upsert skips any cluster
    // whose model has none.
    const embeddings: Record<string, number[]> = { ...primaryEmbeddings };
    if (!resumedSignal) {
      const secondaryResults = await this.embeddingGenerator.generateForSecondaryClusters(embedText);
      for (const result of secondaryResults) {
        if (result.isErr()) {
          this.logger.warn("Secondary embedding generation failed. We will run the full re-index anyway before switching over — revalidate all WARNINGS to check for failures in generating Aurora embeddings.", { code: "embedding.secondary_failed", signal, thread, modelId: result.error.modelId, error: result.error, msg, receiveCount, opts });
        }
      }
      for (const result of secondaryResults) {
        if (result.isOk()) embeddings[result.value.modelId] = result.value.vector;
      }
    }
    // Set on the signal BEFORE save so the DynamoDB cache is populated regardless of whether
    // subsequent Aurora writes succeed or fail.
    signal.data.embeddings = embeddings;

    // Save thread (leaf node) before signal (dependent node) — guarantees thread exists whenever signal exists
    if (matchedThread) {
      // Reactivate — a new signal always brings the thread back to active (unless a rule archives it)
      thread.status = "active";
      if (outcome.archive) thread.status = "archived";

      // Compute optional field delta
      const fields: UpdateThreadFields = {};
      if (thread.summary !== matchedThread.summary) fields.summary = thread.summary;
      if (thread.workflow !== matchedThread.workflow) fields.workflow = thread.workflow;
      if (thread.urgency !== undefined && thread.urgency !== matchedThread.urgency) fields.urgency = thread.urgency;
      if (thread.retentionDuration !== undefined && thread.retentionDuration !== matchedThread.retentionDuration) fields.retentionDuration = thread.retentionDuration;
      if (JSON.stringify(thread.labels) !== JSON.stringify(matchedThread.labels)) fields.labels = thread.labels;
      if (thread.sentMessageIds !== undefined && JSON.stringify(thread.sentMessageIds) !== JSON.stringify(matchedThread.sentMessageIds)) fields.sentMessageIds = thread.sentMessageIds;
      // Always update denormalized display fields from the latest inbound signal
      if (thread.sender !== undefined) fields.sender = thread.sender;
      if (thread.recipientAddress !== undefined) fields.recipientAddress = thread.recipientAddress;
      if (thread.subject !== undefined) fields.subject = thread.subject;

      // Clear followupAt when reactivating — signals the snooze was cancelled by new mail
      if (matchedThread.status === "archived" && thread.status === "active" && matchedThread.followupAt) {
        fields.followupAt = "";
      }

      const updateResult = await this.threadDb.updateThread(accountId, thread.id, thread.status, thread.lastSignalAt, fields);
      if (updateResult.isErr()) return err(updateResult.error);
    } else {
      if (outcome.archive) thread.status = "archived";
      const saveThreadResult = await this.threadDb.createThread(thread);
      if (saveThreadResult.isErr()) return err(saveThreadResult.error);
      this.logger.info("New thread created.", { code: "processor.thread_created", threadId: thread.id, accountId, signalId: signal.id, compositeMailMessageId: msg.compositeMailMessageId, ...(groupingKey ? { groupingKey } : {}) });
    }
    this.logger.trackPoint("thread_saved", { threadId: thread.id });

    const saveSignalResult = await this.threadDb.saveSignal(signal);
    if (saveSignalResult.isErr()) return err(saveSignalResult.error);
    this.logger.trackPoint("signal_saved", { signalId: signal.id, threadId: thread.id });
    return ok({ signal, thread, resourceAssets: ingested.assets, calendarExtraction });
  }

  /**
   * Everything after an email's signal is saved, run the same way for a signal just created and
   * for one found already saved (a redelivery, or a duplicate first delivery that may have stopped
   * anywhere after the save). Every step reruns; each one tolerates or guards its own repeat.
   */
  private async continueProcessingInboundSignal(saved: SavedInboundSignal, msg: InboundSignalMessage, receiveCount: number, opts?: ProcessInboundOptions): Promise<Result<void, DbError>> {
    const { signal, thread, resourceAssets } = saved;
    const accountId = signal.accountId;

    // The thread is always written before an active signal is saved, so an active signal without
    // its thread cannot heal; retrying would fail forever.
    if (signal.status === "active" && !thread) {
      this.logger.error(`Active signal ${signal.id} has no thread (threadId ${signal.threadId ?? "null"}) — the thread is written before an active signal is saved, so this cannot heal; the message is acknowledged without completing it.`, { code: "processor.active_signal_without_thread", signal, msg, receiveCount, opts });
      return ok(undefined);
    }

    const inbound = isEmailSignal(signal) && isInboundEmailSignalData(signal.data) ? { ...signal, data: signal.data } : null;
    if (inbound && thread) {
      await this.upsertResource(inbound, thread, resourceAssets, msg, receiveCount, opts);
    }

    if (inbound && (signal.status === "quarantine_visible" || signal.status === "quarantine_hidden")) {
      await this.notifyQuarantined(inbound, msg, receiveCount, opts);
    }

    // Reputation is keyed on the sender's domain; a DKIM/DMARC spoof block stores no sender, so it has none.
    const senderETLD1 = inbound ? getETLD1(inbound.data.from.address) : "";

    const isBlocked = signal.status === "block_hidden" || signal.status === "block_reject" || signal.status === "report_violation";
    if (inbound && isBlocked && senderETLD1 && !opts?.force && !opts?.forceSignalId && !isSystemAccount(accountId) && msg.dmarcVerdict === "PASS") {
      const senderResult = await this.accountDb.getSender(accountId, inbound.data.recipientAddress, senderETLD1);
      if (senderResult.isErr()) {
        this.logger.warn("Failed to load the blocked sender's record — skipping auto-unsubscribe.", { code: "processor.sender_unsubscribe_lookup_failed", signal, error: senderResult.error, msg, receiveCount, opts });
      }
      const sender = senderResult.isOk() ? senderResult.value : null;
      if (sender && sender.policy !== "allow") await this.autoUnsubscribeBlockedSender(sender, inbound);
    }
    if ((signal.status === "block_hidden" || signal.status === "block_reject" || signal.status === "report_violation" || signal.status === "quarantine_visible" || signal.status === "quarantine_hidden") && senderETLD1) {
      const repResult = await this.processingDb.updateGlobalReputation(senderETLD1, signal.status);
      if (repResult.isErr()) {
        this.logger.warn("Failed to update global sender reputation after signal processing. The DynamoDB update returned an error. Reputation data may be stale for this domain.", { code: "processor.reputation_update_failed", signal, thread, error: repResult.error, msg, receiveCount, opts });
      }
    }

    const statsCat = statusToMetric(signal.status);
    if (statsCat) {
      // An email is counted once: every delivery and reprocess of it shares this key.
      const statsResult = await this.accountDb.incrementStatMetric(accountId, statsCat, 1, `${msg.compositeMailMessageId}#incoming`);
      if (statsResult.isErr()) {
        this.logger.warn("Stats increment failed — dashboard may be slightly behind.", { code: "processor.stats_increment_failed", signal, thread, error: statsResult.error, msg, receiveCount, opts });
      }
    }

    if (inbound && (inbound.status === "block_reject" || inbound.status === "report_violation") && shouldBounceDSNFailureBeSentToEnvelopeSender({ status: inbound.status, accountId, headerFields: inbound.data, envelopeSender: inbound.data.envelopeSender, verifiedDkimDomains: inbound.data.verifiedDkimDomains, ...(opts ? { opts } : {}) })) {
      const reportResult = await this.signalQueue.sendToReportDSNFailureQueue({ accountId, providerMessageId: inbound.data.providerMessageId, recipient: inbound.data.recipientAddress, status: inbound.status, receivedAt: inbound.data.receivedAt });
      if (reportResult.isErr()) {
        this.logger.warn("Failed to enqueue the DSN failure report to the envelope sender — the inbound email will be redelivered.", { code: "processor.report_dsn_failure_enqueue_failed", signal, error: reportResult.error, msg, receiveCount, opts });
        return err(reportResult.error);
      }
    }

    if (!thread) return ok(undefined);

    // 12b. Calendar attachment processing — detect .ics, parse, create calendar signal
    // Unexpected exceptions propagate to the caller (SQS retry). Only IcsParseError is caught.
    if (inbound) {
      const calendarResult = await this.processCalendarAttachment(inbound, thread, accountId, saved.calendarExtraction, signal.retentionDuration);
      if (calendarResult.isErr()) return err(calendarResult.error);
    }

    // 14. Aurora upserts. The embedding only serves thread matching and search; a failure is logged
    // per cluster and never holds back the email's delivery and side-effects. The vectors stay on
    // the signal in DynamoDB, so a reindex can still write them.
    await this.executeAuroraUpserts(signal, thread);

    // Dispatch side-effects via SQS after Aurora succeeds
    const dispatchResult = await this.dispatchSideEffects(signal, thread, opts?.skipNotify ?? false);
    if (dispatchResult.isErr()) return err(dbError(new Error("Side-effect dispatch failed")));

    // Side-effects (forward, auto-reply, auto-draft, notify) are handled by processSideEffect via SQS dispatch.
    return ok(undefined);
  }

  /**
   * A quarantined signal is never attached to a persisted thread, so it is notified with a null
   * thread — the client surfaces it from the signal alone. Urgency and suppression come from the
   * signal's own matched rules so a redelivery decides exactly as the first delivery did.
   */
  private async notifyQuarantined(signal: Signal<InboundEmailSignalData>, msg: InboundSignalMessage, receiveCount: number, opts?: ProcessInboundOptions): Promise<void> {
    const outcome = deriveOutcome(signal.data.matchedRules ?? []);
    if (outcome.suppressNotification || (opts?.skipNotify ?? false)) return;
    const notifyUrgency = outcome.urgency ?? "normal";
    try {
      const notifyResult = await this.notifier.notifySignal(signal.accountId, null, signal, notifyUrgency, "new_signal");
      if (notifyResult.isErr()) {
        this.logger.warn(`Quarantine notification failed: ${notifyResult.error.message}`, { code: "processor.quarantine.notify_failed", signal, accountId: signal.accountId, urgency: notifyUrgency, error: notifyResult.error, msg, receiveCount, opts });
      }
    } catch (e) {
      this.logger.warn(`Quarantine notification threw unexpectedly: ${e instanceof Error ? e.message : e}`, { code: "processor.quarantine.notify_error", signal, accountId: signal.accountId, urgency: notifyUrgency, error: e, msg, receiveCount, opts });
    }
  }

  /**
   * Resource upsert — best-effort, derived read-model only. A failure is logged and never fails
   * the message. Sanitizer assets exist only while the original email is ingested, so a signal
   * found already saved upserts with none and the stored assets are left as they are.
   */
  private async upsertResource(signal: Signal<InboundEmailSignalData>, thread: Thread, sanitizerAssets: ExtractedAsset[], msg: InboundSignalMessage, receiveCount: number, opts?: ProcessInboundOptions): Promise<void> {
    const accountId = signal.accountId;
    const resourceInfoResult = deriveResourceInfo(signal.data.workflow, signal.data.workflowData);
    if ((resourceInfoResult.isErr() || resourceInfoResult.value === null) && sanitizerAssets.length > 0) {
      const reasonText = resourceInfoResult.isErr()
        ? `workflow "${signal.data.workflow}" is missing ${resourceInfoResult.error.fields.join(", ")}`
        : `workflow "${signal.data.workflow}" produces no resource for this email`;
      // A 2FA QR code's rawValue is the TOTP secret, so only its scheme, length and hash are logged.
      const assets = sanitizerAssets.map(a => ({
        type: a.type, label: a.label, ...(a.s3Key ? { s3Key: a.s3Key } : {}),
        rawValue: { scheme: URL.canParse(a.rawValue) ? new URL(a.rawValue).protocol : null, length: a.rawValue.length, sha256: createHash("sha256").update(a.rawValue).digest("hex") },
      }));
      this.logger.reportToDevTeam(`Assets extracted but no resource derived: ${reasonText}.`, { code: "processor.assets_without_resource", signal, thread, msg, receiveCount, opts, workflow: signal.data.workflow, workflowData: signal.data.workflowData, ...(resourceInfoResult.isErr() ? { error: resourceInfoResult.error } : {}), assets });
    }
    if (resourceInfoResult.isOk() && resourceInfoResult.value) {
      const resourceInfo = resourceInfoResult.value;
      const extractedAssets: import("../types/index.js").ResourceAsset[] = sanitizerAssets.map(a => ({
        type: a.type, label: a.label, rawValue: a.rawValue, sourceSignalId: signal.id,
        extractedAt: new Date().toISOString(),
        ...(a.s3Key ? { s3Key: a.s3Key } : {}),
      }));
      const allAssets = [...resourceInfo.assets, ...extractedAssets];
      // Resource TTL is always expectedResolutionDate + 1 year — a resource lives one year past its
      // own due date, independent of the signal's retention (the signal may live longer, forever,
      // or have no retention at all; none of that should change when the resource expires).
      const resourceTtl = Math.floor(DateTime.fromISO(resourceInfo.expectedResolutionDate).toSeconds()) + 365 * 24 * 60 * 60;
      const resourceResult = await this.resourceDb.saveResource({
        accountId,
        threadId: thread.id,
        workflow: signal.data.workflow,
        resourceKey: resourceInfo.resourceKey,
        initialStatus: await this.initialResourceStatus(signal, thread, resourceInfo),
        expectedResolutionDate: resourceInfo.expectedResolutionDate,
        displayDate: resourceInfo.displayDate,
        ...(resourceInfo.displayDateEnd !== undefined ? { displayDateEnd: resourceInfo.displayDateEnd } : {}),
        ...(resourceInfo.title !== undefined ? { title: resourceInfo.title } : {}),
        ...(resourceInfo.description !== undefined ? { description: resourceInfo.description } : {}),
        ttl: resourceTtl,
        ...(allAssets.length > 0 ? { assets: allAssets } : {}),
      });
      if (resourceResult.isErr()) {
        this.logger.error(`Resource save failed: ${resourceResult.error.message}`, { code: "processor.resource_save_failed", threadId: thread.id, workflow: signal.data.workflow, error: resourceResult.error, msg, receiveCount, opts });
      }
      this.logger.trackPoint("resource_saved", { threadId: thread.id, workflow: signal.data.workflow, status: resourceResult.isOk() ? resourceResult.value.status : null });
    }
  }

  /**
   * Events are only suggested until the user chooses to track them, because most event emails announce
   * something the user never signed up for. When the user already tracks the same event under another
   * resourceKey (the name drifted, or a ticket reference arrived), the new resource is tracked too, so
   * its updates and ticket assets reach the account-wide list.
   */
  private async initialResourceStatus(signal: Signal<InboundEmailSignalData>, thread: Thread, resourceInfo: ResourceInfo): Promise<ResourceStatus> {
    if (signal.data.workflow !== "events") return "active";
    const existing = await this.resourceDb.listResourcesByThread(signal.accountId, thread.id);
    if (existing.isErr()) {
      this.logger.warn(`Failed to check whether the event is already tracked: ${existing.error.message}. A new event resource is saved as a suggestion, which the user can still track from the thread.`, { code: "processor.resource_tracked_lookup_failed", signal, threadId: thread.id, error: existing.error });
      return "suggested";
    }
    return existing.value.some(r => r.workflow === "events" && r.status === "active" && isSameResource(r, resourceInfo)) ? "active" : "suggested";
  }

  /**
   * Execute Aurora inserts for all active clusters in parallel; each cluster's failure is logged and
   * leaves the signal without an embedding there.
   * Inserts one row per signal per cluster — duplicates are prevented by the composite PK including signalId.
   */
  async executeAuroraUpserts(signal: Signal, thread: Thread): Promise<void> {
    const activeClusters = getActiveClusters();
    this.logger.trackPoint("aurora_upsert_start", { clusterCount: activeClusters.length });

    const failures = (await Promise.all(
      activeClusters.map(async (cluster) => {
        const embedding = signal.data.embeddings?.[cluster.modelId];
        if (!embedding) {
          this.logger.info("Aurora upsert skipped for cluster — no embedding available for the cluster's model. This is expected when the embedding generator did not produce a vector for this model (e.g. Bedrock failure for that model).", { code: "processor.aurora_upsert_skipped", accountId: signal.accountId, signalId: signal.id, threadId: thread.id, registryId: cluster.registryId, modelId: cluster.modelId });
          return null;
        }

        const upsertResult = await this.auroraWriter.upsertEmbedding({
          registryId: cluster.registryId,
          threadId: thread.id,
          accountId: signal.accountId,
          recipientAddress: signal.data.recipientAddress,
          embedding,
          signalId: signal.id,
          ...("senderOrganizationName" in signal.data && signal.data.senderOrganizationName != null ? { senderOrganization: signal.data.senderOrganizationName } : {}),
          ...(signal.retentionDuration != null ? { retentionDuration: signal.retentionDuration } : {}),
          createdAt: signal.createdAt,
        });
        if (upsertResult.isErr()) return { registryId: cluster.registryId, error: upsertResult.error };
        this.logger.trackPoint("aurora_upsert_cluster_complete", { registryId: cluster.registryId });
        return null;
      }),
    )).filter(failure => failure !== null);

    for (const { registryId, error } of failures) {
      this.logAuroraUpsertFailure(error, { signal, thread, registryId });
    }
    if (failures.length === 0) this.logger.trackPoint("aurora_upsert_all_complete");
  }

  /** The signal is delivered either way, without an embedding on that cluster. Infrastructure faults are transient (WARN on the first occurrence); everything else needs a developer to change the request, the code or the schema (ERROR). */
  private logAuroraUpsertFailure(error: AuroraQueryError | DbError, context: { signal: Signal; thread: Thread; registryId: string }): void {
    const logContext = { ...context, dbMessage: error.message, error };
    switch (error.kind) {
      case "aurora_schema_mismatch":
        this.logger.error(`Failed to upsert embedding to Aurora cluster — schema mismatch. The cluster is healthy but its table shape does not match the code: ${error.message}. This is a migration problem, not a cluster-health problem — the applied migrations in src/migrations are behind src/database/schema.ts, or a migration failed to apply. The email was delivered without an embedding on this cluster; its vectors stay on the signal in DynamoDB for a reindex once a developer applies the migration.`, { code: "processor.aurora_upsert_schema_mismatch", ...logContext });
        return;
      case "aurora_error":
        switch (error.type) {
          case "statement_timeout":
          case "table_locked":
          case "throttled":
          case "service_unavailable":
          case "connection_lost":
          case "cluster_resuming":
            this.logger.warn(`Failed to upsert embedding to Aurora cluster (${error.type}): ${error.message}. The email was delivered without an embedding on that cluster, so it is not thread-matched or vector-searchable there until a reindex. Check Aurora cluster health in the AWS console.`, { code: "processor.aurora_upsert_failed", levelThreshold: 1, ...logContext });
            return;
          case "request_rejected":
          case "unrecognized":
            this.logger.error(`Failed to upsert embedding to Aurora cluster (${error.type}): ${error.message}. Not an infrastructure fault — the email was delivered without an embedding on this cluster; a developer must fix the request or the code, then reindex.`, { code: "processor.aurora_upsert_failed", ...logContext });
            return;
          default:
            error.type satisfies never;
            return;
        }
      case "db_error":
        this.logger.error(`Failed to upsert embedding to Aurora cluster: ${error.message}. The email was delivered without an embedding on this cluster; a developer must fix the cluster configuration, then reindex.`, { code: "processor.aurora_upsert_failed", ...logContext });
        return;
      default:
        error satisfies never;
    }
  }

  /**
   * Dispatch side-effects as a separate SQS message after Aurora upserts succeed.
   * If the SQS send fails, returns err — this causes a batchItemFailure so the
   * message is retried (Aurora succeeded but side-effects won't fire without dispatch).
   */
  async dispatchSideEffects(signal: Signal, thread: Thread, skipNotify = false): Promise<Result<void, DbError>> {
    this.logger.trackPoint("side_effect_dispatch_start");
    const payload: SideEffectPayload = { signal, thread, ...(skipNotify ? { skipNotify: true } : {}) };
    const sendResult = await this.sqsDispatcher.sendMessage(payload);
    if (sendResult.isErr()) {
      this.logger.error(`Failed to dispatch side-effect SQS message — side-effects won't fire until retry succeeds: ${sendResult.error.message}`, { code: "processor.side_effect_dispatch_failed", signal, thread, error: sendResult.error });
      return err(sendResult.error);
    }

    this.logger.info("Side-effect SQS message dispatched.", { code: "processor.side_effect_dispatched", signalId: signal.id, threadId: thread.id, accountId: signal.accountId });
    this.logger.trackPoint("side_effect_dispatch_complete");
    return ok(undefined);
  }

  /**
   * Detect and process calendar (.ics) attachments on an email signal.
   *
   * Takes the extraction the caller already ran (before the thread's single write, so the
   * system:calendar label could be folded into that one write instead of a second update
   * to the same item) and turns it into signals: creates one calendar signal per distinct
   * event (source: "signal", type: "calendar_event"), each with its own raw .ics stored as
   * an S3 attachment. An attachment the parser rejects is logged and otherwise ignored: the user
   * is never told about a broken invite, since there is nothing they can do about it.
   *
   * On unexpected crash: does NOT catch — lets the exception propagate so SQS retries naturally.
   */
  /**
   * Every calendar event signal gets its own reminders; none is ever rescheduled or deleted, the
   * fire-time check in CalendarReminderHandler drops any whose calendar event signal stopped being
   * the winner. A CANCEL gets none: it can only win as a cancelled meeting. A lost reminder is not
   * worth retrying the message for, so failures are logged and skipped.
   */
  private async scheduleCalendarReminders(signal: Signal<InboundEmailSignalData>, thread: Thread, calendarSignal: Signal<CalendarMeetingData>): Promise<void> {
    const calendarData = calendarSignal.data;
    const eventStart = DateTime.fromISO(calendarData.startTime, { zone: "utc" });
    if (!eventStart.isValid) {
      this.logger.warn("Calendar event has no valid startTime — skipping its reminders.", { code: "processor.calendar.invalid_start_time", signal, thread, calendarSignal });
      return;
    }
    const now = DateTime.utc();
    const reminders: Array<{ purpose: CalendarReminderPurpose; fireAt: DateTime }> = [];
    if (calendarData.method !== "CANCEL") reminders.push({ purpose: "calendar_day_of_reminder", fireAt: eventStart.startOf("day").set({ hour: 8 }) });
    if (calendarData.method === "REQUEST") reminders.push({ purpose: "rsvp_reminder", fireAt: eventStart.minus({ hours: RSVP_REMINDER_HOURS_BEFORE }) });

    for (const { purpose, fireAt } of reminders) {
      if (eventStart <= now || (purpose === "rsvp_reminder" && fireAt <= now)) continue;
      const fireAtIso = fireAt.toISO()!;
      const scheduleResult = await this.schedulerClient.createCalendarReminderSchedule({
        purpose,
        accountId: calendarSignal.accountId,
        threadId: thread.id,
        signalLookupId: calendarSignal.signalLookupId,
        sortKey: calendarEventSortKey(calendarData),
        fireAt: fireAtIso,
      });
      if (scheduleResult.isErr()) {
        this.logger.warn(`Failed to create ${purpose} schedule: ${scheduleResult.error.message}`, { code: "processor.calendar.schedule_failed", purpose, signal, thread, calendarSignal, fireAt: fireAtIso, error: scheduleResult.error });
      }
    }
  }

  /** The content sanitizer wrote this attachment, so failing to read it back is unexpected; the message is retried. */
  private logCalendarAttachmentReadFailure(error: CalendarAttachmentReadError, context: Record<string, unknown>): void {
    this.logger.error(`Calendar attachment could not be read (${error.kind}): ${error.message}`, { code: "processor.calendar.attachment_read_failed", ...context, attachment: error.attachment, error });
  }

  private async processCalendarAttachment(signal: Signal<InboundEmailSignalData>, thread: Thread, accountId: string, extraction: CalendarAttachmentExtractionResult | null, retentionDuration?: RetentionDuration): Promise<Result<void, DbError>> {
    if (!extraction) return ok(undefined);

    for (const invalid of extraction.invalidAttachments) {
      this.logger.warn(`Calendar attachment rejected by ICS parser (${invalid.error.type}): ${invalid.error.message}`, { code: "processor.calendar.parse_rejected", signal, thread, accountId, attachment: invalid.attachment, error: invalid.error });
    }

    for (const { data: calendarData } of extraction.validEvents) {
      const calendarSignalId = generateId("sgn-");
      const calendarTimestamp = DateTime.utc().toISO()!;
      const signalLookupId = buildCalendarSignalLookupId({ from: signal.data.from.address, organizer: calendarData.organizer, veventUid: calendarData.veventUid, ...(calendarData.recurrenceId !== undefined ? { recurrenceId: calendarData.recurrenceId } : {}) });

      // The .ics ORGANIZER is optional and many transactional invites (reservations,
      // ticket confirmations) omit it, leaving both organizer and organizerCn blank so
      // the card has no name to show. When the email was classified as an event, fall
      // back to the extracted event name as the display organizer. This is display-only:
      // signalLookupId above still keys on the real (possibly empty) .ics organizer, so
      // event-group keying stays stable across invite/update/cancel snapshots.
      const eventNameFallback =
        signal.data.workflowData.workflow === "events" ? signal.data.workflowData.eventName : undefined;
      const organizerCn = calendarData.organizerCn ?? (calendarData.organizer ? undefined : eventNameFallback);

      // Build calendar signal with linkedSignalId pointing to the email signal
      const calendarSignal: Signal<CalendarMeetingData> = {
        id: calendarSignalId,
        signalLookupId,
        threadId: thread.id,
        accountId,
        source: "signal",
        type: "calendar_event",
        status: "active",
        labels: [],
        createdAt: calendarTimestamp,
        // Inherits the parent email's retention (and saved pin); saveSignal derives the ttl from them.
        ...(retentionDuration !== undefined ? { retentionDuration } : {}),
        ...(signal.saved ? { saved: true } : {}),
        data: {
          ...calendarData,
          ...(organizerCn !== undefined ? { organizerCn } : {}),
          rsvpRequested: isRsvpRequested(calendarData, signal.data.recipientAddress),
          linkedSignalId: signal.id,
        },
      };

      const saveCalResult = await this.threadDb.saveCalendarEventSignal(calendarSignal);
      if (saveCalResult.isErr()) {
        this.logger.warn("Failed to save calendar_event signal — failing so the message is retried.", { code: "system_signal.write_failed", signal, thread, accountId, type: "calendar_event", error: saveCalResult.error });
        return err(saveCalResult.error);
      }

      // system:calendar was already folded into the thread's single write by the caller
      // (see the calendarExtraction computation above the updateThread/saveThread call) —
      // nothing to apply here.

      await this.scheduleCalendarReminders(signal, thread, calendarSignal);

      this.logger.info("Calendar signal created from .ics attachment.", { code: "processor.calendar.signal_created", accountId, threadId: thread.id, signalId: signal.id, calendarSignal });
      this.logger.trackPoint("calendar_signal_created", { calendarSignalId });
    }
    return ok(undefined);
  }


  // ---------------------------------------------------------------------------
  // Reprocess — thin wrapper that calls processMessage with force flags
  // ---------------------------------------------------------------------------

  /**
   * Runs an email we received through the inbound pipeline again, as its original signal. With
   * resumeFromIngestedSignal it reuses the email's saved content, classification and vectors
   * (quarantine approval); without it, every step runs again.
   */
  async reprocessSignal(existing: Signal<InboundEmailSignalData>, opts?: ReprocessSignalOptions): Promise<Result<Signal, ProcessorError | ThreadIdCollisionError>> {
    const accountId = existing.accountId;
    const inboundData = existing.data;

    const s3Key = existing.data.s3Key;
    if (!s3Key) return err(processorError("Signal has no s3Key — cannot reprocess"));

    const compositeMailMessageId = existing.signalLookupId;
    const recipientAddress = existing.data.recipientAddress;
    const timestamp = existing.data.receivedAt ?? existing.createdAt;

    // The signal's real source thread. Nullish for quarantined/blocked signals — those were never
    // attached to a thread, so there is nothing to clean up or repair. Thread mutation below is
    // gated on this being a real id.
    const sourceThreadId = existing.threadId;

    // Pre-process cleanup: if this is the only signal on the source thread, the thread
    // will be empty after reprocessing moves it. Delete embeddings from Aurora (prevents
    // future vector matches to an empty thread) and set a 5-year TTL if absent.
    if (sourceThreadId != null) {
      const otherSignalsResult = await this.threadDb.listSignals(accountId, sourceThreadId, { limit: 2 });
      if (otherSignalsResult.isErr()) {
        this.logger.warn("Failed to list source-thread signals before reprocess — skipping emptied-thread cleanup.", { code: "processor.reprocess.pre_list_failed", accountId, threadId: sourceThreadId, signalId: existing.id, error: otherSignalsResult.error });
      }
      if (otherSignalsResult.isOk()) {
        const otherSignals = otherSignalsResult.value.items.filter(s => s.id !== existing.id);
        if (otherSignals.length === 0) {
          const deleteEmbResult = await this.threadMatcher.deleteEmbeddingsForThread(accountId, sourceThreadId);
          if (deleteEmbResult.isErr()) {
            this.logger.warn("Failed to delete embeddings for thread being emptied by reprocess.", { code: "processor.reprocess.pre_embedding_cleanup_failed", accountId, threadId: sourceThreadId, error: deleteEmbResult.error });
          }

          // Give the emptied thread a 5-year sweep TTL only if it has none yet (infinite-retention
          // orphan). if_not_exists in setThreadTtlFallback keeps any existing retention-derived ttl,
          // so no read of the persisted ttl is needed here.
          const fiveYearsTtl = Math.floor(Date.now() / 1000) + (5 * 365 * 24 * 60 * 60);
          const ttlResult = await this.threadDb.setThreadTtlFallback(accountId, sourceThreadId, fiveYearsTtl);
          if (ttlResult.isErr()) {
            this.logger.warn("Failed to set 5-year TTL on thread being emptied by reprocess.", { code: "processor.reprocess.pre_ttl_set_failed", accountId, threadId: sourceThreadId, error: ttlResult.error });
          }
        }
      }
    }

    // Pass the admin-supplied accountId as expectedAccountId only — processMessage
    // re-derives the owning account from the recipient address (and tracks a mismatch).
    const msg: InboundSignalMessage = {
      expectedAccountId: accountId,
      s3Key,
      compositeMailMessageId,
      idempotencyKey: existing.id,
      timestamp,
      primaryRecipient: recipientAddress,
      dkimVerdict: "PASS",
      dmarcVerdict: "PASS",
      providerMessageId: inboundData.providerMessageId,
      envelopeSender: inboundData.envelopeSender,
    };

    const rerun = opts?.resumeFromIngestedSignal ? { resumeFromIngestedSignal: existing } : { force: true };
    const result = await this.processInbound(msg, 1, { ...rerun, unsafeSkipDmarc: true, forceSignalId: existing.id, ...(opts?.skipNotify ? { skipNotify: true } : {}), ...(opts?.skipAllMatchedRuleStatusActions ? { skipAllMatchedRuleStatusActions: true } : {}) });
    if (result.isErr()) {
      // Best-effort recency repair even on failure — a previous 504 may have saved the thread
      // with updated lastSignalAt while the signal save never completed.
      if (sourceThreadId != null) await this.repairThreadRecency(accountId, sourceThreadId);
      // A thread-id collision is a distinct, caller-actionable outcome (409), not a generic
      // processor fault — pass it through un-wrapped so the API can branch on its kind, mirroring
      // how no_account_for_recipient is special-cased at the handler boundary.
      if (result.error.kind === "thread_id_collision") return err(result.error);
      return err(processorError(result.error));
    }

    // Re-fetch by primary key — reprocessing may reassign the signal to a different
    // thread, so the gsi1-based getSignalById (scoped to the original threadId) would miss it.
    const freshResult = await this.threadDb.getSignalByMessageId(accountId, compositeMailMessageId);
    if (freshResult.isErr()) return err(processorError(freshResult.error));
    if (!freshResult.value) return err(processorError("Signal not found after reprocess"));

    // Always repair the source thread's recency — even if the signal stayed on the same thread,
    // a partial prior invocation (504) may have left lastSignalAt pointing at stale data.
    if (sourceThreadId != null) await this.repairThreadRecency(accountId, sourceThreadId);

    return ok(freshResult.value);
  }

  /** Recompute a thread's lastSignalAt from its remaining signals (epoch if it has none left). */
  private async repairThreadRecency(accountId: string, threadId: string): Promise<void> {
    const threadResult = await this.threadDb.getThread(accountId, threadId);
    if (threadResult.isErr() || !threadResult.value) {
      if (threadResult.isErr()) this.logger.warn("Could not load thread to repair recency after reprocess.", { code: "processor.reprocess.recency_thread_lookup_failed", accountId, threadId, error: threadResult.error });
      return;
    }
    const thread = threadResult.value;

    // Signals are ordered newest-first (gsi1sk = time-sortable UUIDv7 id); take the max
    // receivedAt over a page to stay correct even if a reprocessed signal carries a backdated one.
    const signalsResult = await this.threadDb.listSignals(accountId, threadId, { limit: 50 });
    if (signalsResult.isErr()) {
      this.logger.warn("Could not list signals to repair thread recency after reprocess.", { code: "processor.reprocess.recency_list_failed", accountId, threadId, error: signalsResult.error });
      return;
    }
    const newLastSignalAt = signalsResult.value.items.reduce<string>((max, s) => {
      const t = (isEmailSignal(s) ? s.data.receivedAt : undefined) ?? s.createdAt;
      return t > max ? t : max;
    }, "") || EPOCH;

    if (newLastSignalAt === thread.lastSignalAt) return;

    const updateResult = await this.threadDb.updateThread(accountId, threadId, thread.status, newLastSignalAt, {});
    if (updateResult.isErr()) {
      this.logger.warn("Could not update thread recency after reprocess.", { code: "processor.reprocess.recency_update_failed", accountId, threadId, newLastSignalAt, error: updateResult.error });
      return;
    }
    this.logger.info("Repaired thread recency after reprocess moved a signal off it.", { code: "processor.reprocess.recency_repaired", accountId, threadId, newLastSignalAt, emptied: signalsResult.value.items.length === 0 });
  }

  private async annotateTemplateError(accountId: string, templateId: string, functionName: string, error: { message: string; errorType: string } | null): Promise<void> {
    const errorMessage = error
      ? `[${error.errorType}] ${error.message}`
      : "Function returned no value";
    try {
      const annotateResult = await this.accountDb.annotateTemplateError(accountId, templateId, functionName, errorMessage);
      if (annotateResult.isErr()) { this.logger.warn("Failed to annotate template function error", { code: "processor.annotate_template_failed", accountId, templateId, functionName, error: annotateResult.error }); }
    } catch {
      // Best-effort — don't fail draft generation if annotation fails
      this.logger.reportToDevTeam("Failed to annotate template function error.", { code: "processor.annotate_template_failed", accountId, templateId, functionName });
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => vars[key.trim()] ?? "");
}

function parseAutoDraftValue(value: string): { templateId: string; autoSend: boolean } | null {
  try {
    const parsed = JSON.parse(value) as { templateId?: string; autoSend?: boolean };
    if (!parsed.templateId) return null;
    return { templateId: parsed.templateId, autoSend: parsed.autoSend ?? false };
  } catch {
    // Legacy format: bare template ID string (no autoSend)
    return { templateId: value, autoSend: false };
  }
}

// Derive unsubscribe info from RFC 2369 List-Unsubscribe and RFC 8058 List-Unsubscribe-Post headers
function parseUnsubscribeHeaders(headerFields: Pick<EmailHeaderFields, "listUnsubscribe" | "listUnsubscribePost">): UnsubscribeInfo | undefined {
  const listUnsubscribe = headerFields.listUnsubscribe;
  if (!listUnsubscribe) return undefined;

  const hasPost = Boolean(headerFields.listUnsubscribePost);

  // Extract URLs from angle-bracket delimited list: <https://...>, <mailto:...>
  const urls: string[] = [];
  for (const match of listUnsubscribe.matchAll(/<([^>]+)>/g)) {
    if (match[1]) urls.push(match[1]);
  }

  const httpsUrl = urls.find(u => u.startsWith("https://"));
  const mailtoUrl = urls.find(u => u.startsWith("mailto:"));

  if (hasPost && httpsUrl) {
    return { type: "server", url: httpsUrl };
  }
  if (httpsUrl) {
    return { type: "website", url: httpsUrl };
  }
  if (mailtoUrl) {
    return { type: "mailto", url: mailtoUrl };
  }
  return undefined;
}

// Fallback: scan HTML body for an <a> element whose visible text or href contains
// "unsubscribe" (case-insensitive). Returns the least-trusted tier: type "website".
function parseUnsubscribeFromBody(htmlBody: string | null | undefined): UnsubscribeInfo | undefined {
  if (!htmlBody) return undefined;

  // Match <a href="...">...</a> — non-greedy, case-insensitive
  const anchorPattern = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(htmlBody)) !== null) {
    const href = match[1] ?? "";
    const text = (match[2] ?? "").replace(/<[^>]+>/g, "").trim();

    // Check if either the link text or the URL path contains "unsubscribe"
    const combined = (text + " " + href).toLowerCase();
    if (!combined.includes("unsubscribe")) continue;

    // Validate it's a real HTTPS URL
    try {
      const url = new URL(href);
      if (url.protocol === "https:" || url.protocol === "http:") {
        return { type: "website", url: href };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// HTML truncation — cuts at closed block-level tags to preserve valid markup.
// Full content always recoverable from S3 via s3Key.
// ---------------------------------------------------------------------------
const MAX_HTML_BODY_BYTES = 300_000; // 300 KB — leaves ~100 KB headroom for rest of DDB item

function truncateHtml(html: string, maxBytes: number): { html: string; truncated: boolean } {
  const encoded = Buffer.byteLength(html, "utf-8");
  if (encoded <= maxBytes) return { html, truncated: false };

  // Find the last block-level close tag that ends within the byte budget
  const blockClosePattern = /<\/(div|tr|p|table|section|article|li|td|th|blockquote|header|footer)>/gi;
  let lastSafeCut = 0;
  let match: RegExpExecArray | null;
  while ((match = blockClosePattern.exec(html)) !== null) {
    const endPos = match.index + match[0].length;
    if (Buffer.byteLength(html.slice(0, endPos), "utf-8") <= maxBytes) {
      lastSafeCut = endPos;
    } else {
      break;
    }
  }

  // Fallback: if no block-level tag found within budget, cut at last '>' within estimated char boundary
  if (lastSafeCut === 0) {
    const estimatedCharPos = (html.length * (maxBytes / encoded)) | 0;
    lastSafeCut = html.lastIndexOf(">", estimatedCharPos);
    if (lastSafeCut <= 0) lastSafeCut = estimatedCharPos;
  }

  return { html: html.slice(0, lastSafeCut), truncated: true };
}

/** What the content sanitizer produced for an email, and what a resumed email carries of it. */
interface SanitizedContent {
  parsed: ParsedMime;
  verifiedDkimDomains: string[];
  /** Assets the sanitizer extracted (QR codes, passes); not kept on a saved email. */
  assets: ExtractedAsset[];
  /** Links the sanitizer extracted, only used to classify. */
  links: NonNullable<ContentSanitizeResponse["parsed"]["links"]>;
}

/** The email has been received before: the duplicate lookup and the bounce were decided then. */
function isRerun(opts: ProcessInboundOptions | undefined): boolean {
  return opts?.force === true || opts?.resumeFromIngestedSignal !== undefined;
}

function sanitizedContentOf(signal: Signal<InboundEmailSignalData>): SanitizedContent {
  const { data } = signal;
  const headerFields: EmailHeaderFields = {
    messageId: data.messageId, inReplyTo: data.inReplyTo, references: data.references, returnPath: data.returnPath, autoSubmitted: data.autoSubmitted,
    listUnsubscribe: data.listUnsubscribe, listUnsubscribePost: data.listUnsubscribePost, forwardedTo: data.forwardedTo, contentLanguage: data.contentLanguage, hopCount: data.hopCount,
  };
  const parsed: ParsedMime = {
    from: data.from,
    to: data.to,
    cc: data.cc,
    subject: data.subject,
    attachments: data.attachments,
    headers: data.headers,
    headerFields,
    ...(data.replyTo ? { replyTo: data.replyTo } : {}),
    ...(data.htmlBody !== undefined ? { htmlBody: data.htmlBody } : {}),
    ...(data.htmlBodyHeights !== undefined ? { htmlBodyHeights: data.htmlBodyHeights } : {}),
    ...(data.sentAt !== undefined ? { sentAt: data.sentAt } : {}),
    ...(data.inlineImages ? { inlineImages: data.inlineImages } : {}),
  };
  return { parsed, verifiedDkimDomains: data.verifiedDkimDomains, assets: [], links: [] };
}

function classificationOf(signal: Signal<InboundEmailSignalData>): ClassificationOutput {
  const { data } = signal;
  return {
    workflow: data.workflow,
    workflowData: data.workflowData,
    tags: data.tags,
    summary: data.summary,
    labels: [],
    actions: data.actions,
    ...(data.senderOrganizationName !== undefined ? { senderOrganizationName: data.senderOrganizationName } : {}),
  };
}

function buildSignal(opts: {
  threadId?: string;
  status: Signal["status"];
  accountId: string;
  compositeMailMessageId: string;
  providerMessageId: string;
  envelopeSender: string;
  verifiedDkimDomains: string[];
  recipientAddress: string;
  parsed: ParsedMime;
  classification: ClassificationOutput;
  s3Key: string;
  receivedAt: string;
  now: string;
  retentionDuration?: RetentionDuration;
  gsi3pk?: string;
  forceSignalId?: string;
  labels?: string[];
}, logger?: Logger): Signal<InboundEmailSignalData> {
  const { threadId, status, accountId, compositeMailMessageId, providerMessageId, envelopeSender, verifiedDkimDomains, recipientAddress, parsed, classification, s3Key, receivedAt, now, retentionDuration, gsi3pk, forceSignalId, labels } = opts;
  const signalId = forceSignalId ?? generateId("sgn-");

  // Extract unsubscribe info from List-Unsubscribe / List-Unsubscribe-Post headers,
  // falling back to scanning the HTML body for an unsubscribe link.
  const unsubscribe = parseUnsubscribeHeaders(parsed.headerFields) ?? parseUnsubscribeFromBody(parsed.htmlBody);

  // Truncate HTML body if it exceeds DDB item headroom
  let htmlBody = parsed.htmlBody ?? undefined;
  let htmlBodyTruncated = false;
  if (htmlBody != null) {
    const result = truncateHtml(htmlBody, MAX_HTML_BODY_BYTES);
    if (result.truncated) {
      const originalBytes = Buffer.byteLength(htmlBody, "utf-8");
      htmlBody = result.html;
      htmlBodyTruncated = true;
      logger?.reportToDevTeam("HTML body truncated before DynamoDB storage — full content in S3.", {
        code: "processor.html_body_truncated",
        signalId,
        originalBytes,
        storedBytes: Buffer.byteLength(htmlBody, "utf-8"),
        s3Key,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Link overlap validation & dedup — ensure no URL appears in multiple classification buckets.
  // Priority: unsubscribe > workflowData URL fields > actions.
  // Lower-priority buckets have duplicates stripped; overlaps are logged as TRACK.
  // ---------------------------------------------------------------------------
  const classifiedUrls = new Map<string, string>(); // url → first bucket that claimed it
  if (unsubscribe) {
    classifiedUrls.set(unsubscribe.url, "unsubscribe");
  }

  const workflowDataUrlFields = ["trackingUrl", "downloadUrl", "managementUrl", "paymentUrl", "documentUrl", "portalUrl", "responseUrl", "ticketUrl", "actionUrl", "muteUrl"] as const;
  const workflowDataByField = new Map(Object.entries(classification.workflowData));
  for (const field of workflowDataUrlFields) {
    const value = workflowDataByField.get(field);
    if (typeof value !== "string") continue;
    const existing = classifiedUrls.get(value);
    if (existing) {
      logger?.warn(`Link overlap: URL already in ${existing}, also claimed by workflowData.${field}`, {
        code: "processor.link_overlap",
        levelThreshold: 2,
        url: value,
        existingBucket: existing,
        duplicateBucket: `workflowData.${field}`,
        signalId,
        accountId,
      });
    } else {
      classifiedUrls.set(value, `workflowData.${field}`);
    }
  }

  // Deduplicate actions — strip URLs already claimed by a higher-priority bucket
  const dedupedActions: typeof classification.actions = [];
  for (const action of classification.actions) {
    const existing = classifiedUrls.get(action.url);
    if (existing) {
      logger?.warn(`Link overlap: URL already in ${existing}, stripped from actions`, {
        code: "processor.link_overlap",
        levelThreshold: 2,
        url: action.url,
        existingBucket: existing,
        duplicateBucket: "actions",
        signalId,
        accountId,
      });
    } else {
      classifiedUrls.set(action.url, "actions");
      dedupedActions.push(action);
    }
  }

  const signal: Signal<InboundEmailSignalData> = {
    id: signalId,
    signalLookupId: compositeMailMessageId,
    threadId: threadId ?? null,
    accountId,
    source: "email",
    type: "email",
    status,
    labels: labels ?? [],
    createdAt: now,
    data: {
      receivedAt,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      subject: parsed.subject,
      attachments: parsed.attachments,
      headers: parsed.headers,
      ...parsed.headerFields,
      recipientAddress,
      workflow: classification.workflow,
      workflowData: classification.workflowData,
      actions: dedupedActions,
      tags: classification.tags.slice(0, 50),
      summary: classification.summary,
      s3Key,
      providerMessageId,
      envelopeSender,
      verifiedDkimDomains,
      ...(classification.senderOrganizationName !== undefined ? { senderOrganizationName: classification.senderOrganizationName } : {}),
      ...(parsed.replyTo !== undefined ? { replyTo: parsed.replyTo } : {}),
      ...(htmlBody !== undefined ? { htmlBody } : {}),
      ...(htmlBodyTruncated ? { htmlBodyTruncated: true } : {}),
      // The estimates describe the full body; once truncated they no longer match what is stored.
      ...(parsed.htmlBodyHeights !== undefined && !htmlBodyTruncated ? { htmlBodyHeights: parsed.htmlBodyHeights } : {}),
      ...(parsed.sentAt !== undefined ? { sentAt: parsed.sentAt } : {}),
      ...(unsubscribe !== undefined ? { unsubscribe } : {}),
      ...(parsed.inlineImages && parsed.inlineImages.length > 0 ? { inlineImages: parsed.inlineImages } : {}),
    },
  };

  if (retentionDuration !== undefined) signal.retentionDuration = retentionDuration;
  if (gsi3pk !== undefined) signal.gsi3pk = gsi3pk;

  return signal;
}

// TODO: task 6.1 — move to shared utility once processor body-resolution is refactored
function stripHtmlForClassifier(html: string): string {
  return html
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Extracts the original recipient address from forwarding headers, in priority order.
// Header values may be bare addresses or RFC 2822 "Name <addr>" form.
export function extractForwardedAddress(forwardedTo: string | null): string | null {
  if (!forwardedTo) return null;
  const match = forwardedTo.match(/<([^>]+)>/) ?? forwardedTo.match(/([^\s,;]+@[^\s,;]+)/);
  return match?.[1]?.trim() ?? null;
}


