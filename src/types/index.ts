// ---------------------------------------------------------------------------
// Workflows (the kind of email this is — drives display, UX, and actions)
// ---------------------------------------------------------------------------

// NOTE: spam is NOT a workflow. It is expressed via Signal.data.tags (e.g. ["phishing", "credential-harvest"]).
// A phishing email pretending to be a bank login is workflow:"auth" + tags:["phishing","credential-harvest"].
// The processor quarantines tagged signals; the workflow captures what kind of
// email it is (or is pretending to be), which is more actionable than just "spam".
import type { Workflow } from "./workflow-registry.js";
import { PRODUCT_NAME } from "../constants.js";
export { WORKFLOWS } from "./workflow-registry.js";
export type { Workflow } from "./workflow-registry.js";

// ---------------------------------------------------------------------------
// SQS message types — discriminator for routing in the Lambda handler
// ---------------------------------------------------------------------------

export const SQS_MESSAGE_TYPES = ["reindex", "side_effect", "draft_send", "signal_followup", "rsvp_reminder", "digest_dispatch", "digest_send", "emx_inbound", "emx_dispatch", "emx_idle", "calendar_day_of_reminder", "report_dsn_failure_to_envelope_sender"] as const;
export type SqsMessageType = (typeof SQS_MESSAGE_TYPES)[number];

/** A refused inbound email whose authenticated envelope sender is to be told, by DSN, that it was not delivered. */
export interface ReportDSNFailureToEnvelopeSenderPayload {
  accountId: string;
  providerMessageId: string;
  recipient: string;
  status: "block_reject" | "report_violation";
  /** Only used to classify an SES rejection as the bounce window having expired. */
  receivedAt: string;
}

export type WorkflowData =
  | AuthData
  | ConversationData
  | CrmData
  | PackageData
  | TravelData
  | PaymentsData
  | ContentData
  | NoticeData
  | HealthcareData
  | JobData
  | SupportData
  | EventsData
  | HealthcheckData
  | TestData
  | UnspecifiedData;

// ---------------------------------------------------------------------------
// Workflow data shapes
// ---------------------------------------------------------------------------

export interface AuthData {
  workflow: "auth";
  authType: "verification" | "password_reset" | "two_factor" | "security_alert" | "other";
  code?: string;
  actionUrl?: string;
  expiresInMinutes?: string;
  service: string;
}

export interface ConversationData {
  workflow: "conversation";
  sentiment: "positive" | "neutral" | "negative" | "urgent";
  requiresReply: boolean;
  muteUrl?: string;
}

export interface CrmData {
  workflow: "crm";
  senderCompany?: string;
  senderRole?: string;
}

export interface PackageData {
  workflow: "package";
  packageType: "confirmation" | "shipping" | "out_for_delivery" | "delivered" | "return" | "refund" | "cancellation";
  retailer: string;
  orderNumber?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  estimatedDelivery?: string;
  /** UTC instant derived from estimatedDelivery at classification time (internal; not in API schema). */
  estimatedDeliveryInstant?: string;
  items?: Array<{ name: string; quantity: string; price?: string }>;
  totalAmount?: string;
  currency?: string;
}

export interface TravelData {
  workflow: "travel";
  travelType: "flight" | "hotel" | "car_rental" | "train" | "cruise" | "activity" | "itinerary" | "check_in_reminder" | "boarding_pass";
  provider: string;
  confirmationNumber?: string;
  departureDate?: string;
  /** UTC instant derived from departureDate at classification time (internal; not in API schema). */
  departureDateInstant?: string;
  returnDate?: string;
  /** UTC instant derived from returnDate at classification time (internal; not in API schema). */
  returnDateInstant?: string;
  origin?: string;
  destination?: string;
  passengers?: Array<{ name: string }>;
  totalAmount?: string;
  currency?: string;
  flightNumber?: string;
  seatNumber?: string;
  boardingTime?: string;
  /** UTC instant derived from boardingTime at classification time (internal; not in API schema). */
  boardingTimeInstant?: string;
}



export interface PaymentsData {
  workflow: "payments";
  // money flows both ways: invoice = owed to someone, receipt = already paid, subscription = recurring
  paymentType: "invoice" | "receipt" | "subscription_renewal" | "payment_failed" | "plan_changed" | "tax" | "wire_transfer" | "refund" | "statement" | "other";
  vendor: string;
  date: string;
  /** UTC instant derived from date at classification time (internal; not in API schema). */
  dateInstant?: string;
  amount?: string;
  currency?: string;
  dueDate?: string;
  /** UTC instant derived from dueDate at classification time (internal; not in API schema). */
  dueDateInstant?: string;
  invoiceNumber?: string;
  accountLastFour?: string;
  downloadUrl?: string;
  managementUrl?: string;
  paymentUrl?: string;
}

export interface ContentData {
  workflow: "content";
  contentType: "newsletter" | "promotion" | "social_digest" | "product_update" | "announcement";
  publisher: string;
  topics?: string[];
  discountCode?: string;
  discountAmount?: string;
  expiryDate?: string;
  /** UTC instant derived from expiryDate at classification time (internal; not in API schema). */
  expiryDateInstant?: string;
}

export interface OnboardingData {
  workflow: "onboarding";
  onboardingType: "welcome" | "verification" | "getting_started" | "trial_started" | "other";
  service: string;
}

export interface NoticeData {
  workflow: "notice";
  noticeType:
    | "terms_update" | "privacy_policy" | "data_processor" | "cookie_policy" | "compliance"
    | "service_notice" | "government" | "account_notification" | "security_awareness" | "bounce" | "enforcement_action" | "other";
  provider: string;
  effectiveDate?: string;
  /** UTC instant derived from effectiveDate at classification time (internal; not in API schema). */
  effectiveDateInstant?: string;
  referenceNumber?: string;
  documentUrl?: string;
  /** True when the user must act to avoid a consequence. Signals stored before this field existed lack it — treat missing as false. */
  requiresAction: boolean;
  /** Deadline for the required action — populated only when requiresAction is true. */
  actionDeadline?: string;
  /** UTC instant derived from actionDeadline at classification time (internal; not in API schema). */
  actionDeadlineInstant?: string;
  actionUrl?: string;
  /** Populated only when noticeType is "bounce" — the address the bounce reports as undeliverable. */
  failedAddress?: string;
  /** Populated only when noticeType is "bounce" — the DSN's raw failure reason (diagnostic code or status). */
  bounceReason?: string;
}

export interface HealthcareData {
  workflow: "healthcare";
  eventType: "appointment_reminder" | "appointment_confirmation" | "test_results" | "prescription" | "insurance_update" | "billing" | "referral";
  provider?: string;
  appointmentDate?: string;
  /** UTC instant derived from appointmentDate at classification time (internal; not in API schema). */
  appointmentDateInstant?: string;
  location?: string;
  requiresAction: boolean;
  portalUrl?: string;
  patientName?: string;
}

export interface JobData {
  workflow: "job";
  jobType: "application_status" | "recruiter_outreach" | "interview_request" | "offer" | "rejection" | "job_posting";
  company?: string;
  role?: string;
  location?: string;
  salary?: string;
  interviewDate?: string;
  /** UTC instant derived from interviewDate at classification time (internal; not in API schema). */
  interviewDateInstant?: string;
  applicationStatus?: "submitted" | "reviewing" | "interview" | "offer" | "rejected";
  contactName?: string;
  contactEmail?: string;
  actionUrl?: string;
}

export interface SupportData {
  workflow: "support";
  eventType: "ticket_opened" | "ticket_updated" | "ticket_resolved" | "ticket_closed" | "awaiting_response" | "status_update";
  ticketId?: string;
  service: string;
  priority?: "low" | "normal" | "high" | "urgent";
  agentName?: string;
  responseUrl?: string;
}

export interface EventsData {
  workflow: "events";
  eventType: "save_the_date" | "ticket_confirmation" | "reminder" | "update" | "cancellation" | "venue_change";
  eventName: string;
  venueName?: string;
  venueAddress?: string;
  eventDate?: string;
  /** UTC instant derived from eventDate at classification time (internal; not in API schema). */
  eventDateInstant?: string;
  eventStartDatetime?: string;
  /** UTC instant derived from eventStartDatetime at classification time (internal; not in API schema). */
  eventStartDatetimeInstant?: string;
  /** Date-only end of a multi-day event whose end carries no time — counterpart to eventDate. */
  eventEndDate?: string;
  /** UTC instant derived from eventEndDate at classification time (internal; not in API schema). */
  eventEndDateInstant?: string;
  eventEndDatetime?: string;
  /** UTC instant derived from eventEndDatetime at classification time (internal; not in API schema). */
  eventEndDatetimeInstant?: string;
  description?: string;
  performer?: string;
  ticketReference?: string;
  seatDetails?: string;
  ticketCount?: string;
  ticketUrl?: string;
  eventUrl?: string;
  totalAmount?: string;
  currency?: string;
}

export interface HealthcheckData {
  workflow: "healthcheck";
}

export interface TestData {
  workflow: "test";
}

export interface UnspecifiedData {
  workflow: "unspecified";
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

// Default disposition for emails from unknown senders, applied after rules run
export const UNKNOWN_SENDER_POLICIES = ["allow_all", "quarantine_visible", "quarantine_hidden", "block_hidden", "block_reject", "report_violation"] as const;
export type UnknownSenderPolicy = (typeof UNKNOWN_SENDER_POLICIES)[number];

// The policy applied when an account has never explicitly configured AccountFilteringConfig.defaultUnknownSenderPolicy.
// Every place that resolves this "unset" case (processor disposition, alias auto-creation, the API response) must
// agree on this value — divergence here lets a brand-new alias's first email bypass the account's intended default.
export const DEFAULT_UNKNOWN_SENDER_POLICY: UnknownSenderPolicy = "quarantine_visible";

// active = visible in inbox; quarantine_visible = surfaced in review queue; quarantine_hidden = stored but not shown in queue; block_hidden = accepted, silently discarded; block_reject = bounced; report_violation = bounced + reported; draft = user-authored, unsent; pending_send = send initiated, within undo window; sent = delivered via SES
export const SIGNAL_STATUSES = ["active", "block_hidden", "block_reject", "report_violation", "quarantine_visible", "quarantine_hidden", "draft", "pending_send", "sent"] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

export const STATS_CATEGORIES = ["allowed", "blocked", "quarantined", "reported"] as const;
export type StatsCategory = (typeof STATS_CATEGORIES)[number];

// "email" = inbound SES email; "user" = user-created; "ses_feedback" = bounce/delivery notification
export const SIGNAL_SOURCES = ["email", "user", "ses_feedback", "signal"] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

export const SIGNAL_TYPES = ["email", "deliverability", "invalid_rule_function", "invalid_template_function", "auto_send_blocked", "calendar_event", "domain_misconfiguration"] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];

// interrupt = push notification popup; ambient = badge only; silent = no push
export const PUSH_PRIORITIES = ["interrupt", "ambient", "silent"] as const;
export type PushPriority = (typeof PUSH_PRIORITIES)[number];

export const THREAD_URGENCIES = ["critical", "high", "normal", "low", "silent"] as const;
export type ThreadUrgency = (typeof THREAD_URGENCIES)[number];



// ---------------------------------------------------------------------------
// Key types for DynamoDB hierarchical schema
// ---------------------------------------------------------------------------

/** Identifies an alias within the ALIAS#{domain}#{aliasAddress} hierarchy */
export interface AliasKey {
  domain: string;      // Full domain, e.g. "acme.com"
  aliasName: string;   // Local part before @, e.g. "me"
}

/** Identifies a sender entry within the SENDER#{domain}#{aliasAddress}#{senderDomain} hierarchy */
export interface SenderKey extends AliasKey {
  senderDomain: string; // eTLD+1 of sender, e.g. "github.com"
}

/** Compute full email address from alias key */
export function aliasAddress(key: AliasKey): string {
  return `${key.aliasName}@${key.domain}`;
}

/** Parse a full email address into an AliasKey */
export function parseAliasAddress(address: string): AliasKey {
  const atIdx = address.lastIndexOf("@");
  if (atIdx < 1) throw new Error(`Invalid email address: ${address}`);
  return { aliasName: address.slice(0, atIdx), domain: address.slice(atIdx + 1) };
}

// Per-recipient-address configuration (an "alias" is any address on a custom domain routed into the system)
export interface Alias {
  id: string;
  accountId: string;
  aliasAddress: string;         // The full recipient address, e.g. me@mydomain.com
  domain: string;               // Full domain, e.g. "acme.com"
  aliasName: string;            // Local part before @, e.g. "me"
  unknownSenderPolicy: UnknownSenderPolicy;
  // Display name used as the sender name when sending mail from this alias, e.g. "Alice Smith"
  name?: string;
  // eTLD+1 of the site this alias was created for (set by the extension on alias generation)
  createdForOrigin?: string;
  // Set when this alias is backed by an external mailbox (Gmail/Outlook/IMAP/JMAP). Outbound
  // mail from this address must be sent through that provider, not SES — SES is not an
  // authorized sender for e.g. gmail.com, so a SES send would fail DMARC at the recipient.
  emxId?: string;
  createdAt: string;
  updatedAt: string;
}

// Platform-level senders: not stored in the DB (not user-owned aliases), just hardcoded
// local-part + display name pairs used to build a "Name <local@MAIL_DOMAIN>" From address.
export const PLATFORM_ALIASES = {
  notifications: { localPart: "noreply", name: PRODUCT_NAME },
  digest: { localPart: "digest", name: `${PRODUCT_NAME} Digest` },
} as const;

export function platformFromAddress(key: keyof typeof PLATFORM_ALIASES, domain: string): string {
  const { localPart, name } = PLATFORM_ALIASES[key];
  return `"${name}" <${localPart}@${domain}>`;
}

// Approved/blocked sender domain per alias — stored as individual DynamoDB items
export const SENDER_POLICIES = ["allow", "block_hidden", "block_reject", "report_violation"] as const;
export type SenderPolicy = (typeof SENDER_POLICIES)[number];

export interface AliasSender {
  accountId: string;
  aliasAddress: string;   // Full alias email address (e.g. "me@acme.com")
  domain: string;         // Alias's domain (e.g. "acme.com")
  aliasName: string;      // Alias's local part (e.g. "me")
  senderDomain: string;   // eTLD+1 of sender (e.g. "github.com")
  policy: SenderPolicy;
  addedAt: string;
  // Blocked-sender auto-unsubscribe: first qualifying blocked email seen, then one-click POST succeeded.
  unsubscribeSeenAt?: string;
  unsubscribedAt?: string;
}

// Email template for auto_draft rule actions
export interface TemplateFunction {
  name: string;      // placeholder name used in subject/body as {{fn.name}}
  code: string;      // user-authored JS: (signal, thread) => string
  lastError?: string; // annotation written when execution fails
}

export interface EmailTemplate {
  id: string;
  accountId: string;
  name: string;
  subject: string;   // supports {{signal.subject}}, {{sender.name}}, {{sender.address}}, {{thread.workflow}}
  body: string;      // same interpolation; unrecognised tokens render as ""
  functions?: TemplateFunction[]; // user-authored JS functions for dynamic template values
  createdAt: string;
  updatedAt: string;
}

// Active API Gateway WebSocket connection for an account
export interface WsConnection {
  connectionId: string;
  accountId: string;
  connectedAt: string;
  ttl?: number;
}

// Account-level filtering defaults
export interface AccountFilteringConfig {
  defaultUnknownSenderPolicy: UnknownSenderPolicy;
}

/**
 * The fallback disposition for a sender with no explicit per-sender record: the alias's unknown-sender
 * policy, else the account default, else the system default. This is the precedence the ingest processor
 * applies to untrusted senders and that the API must match — the single source of truth for both.
 */
export function resolveUnknownSenderPolicy(
  alias: Alias | null,
  accountFiltering: AccountFilteringConfig | null,
): UnknownSenderPolicy {
  if (alias) return alias.unknownSenderPolicy;
  return accountFiltering?.defaultUnknownSenderPolicy ?? DEFAULT_UNKNOWN_SENDER_POLICY;
}

/**
 * The disposition that governs mail from a given sender to a given alias, resolved from values the
 * caller already holds (no I/O). An explicit per-sender record wins; otherwise the unknown-sender
 * fallback. The explicit record counts only when the alias exists — a sender record for a non-existent
 * alias is inert. `hasExplicitSenderRecord` lets the quarantine-approval flow distinguish "the user
 * deliberately set this sender" (leave it) from "this is a fallback default" (approving writes an allow record).
 */
export function resolveEffectiveSenderPolicy(
  alias: Alias | null,
  explicitSender: AliasSender | null,
  accountFiltering: AccountFilteringConfig | null,
): { policy: SenderPolicy | UnknownSenderPolicy; hasExplicitSenderRecord: boolean } {
  const effectiveSender = alias ? explicitSender : null;
  if (effectiveSender) return { policy: effectiveSender.policy, hasExplicitSenderRecord: true };
  return { policy: resolveUnknownSenderPolicy(alias, accountFiltering), hasExplicitSenderRecord: false };
}

// Global sender reputation — aggregated across all accounts, keyed by eTLD+1
export interface GlobalSenderReputation {
  domain: string;             // eTLD+1
  verdict?: "allow" | "deny"; // explicit admin override
  verdictReason?: string;
  signalCount: number;        // total signals seen from this domain
  spamCount: number;          // signals classified as spam
  blockCount: number;         // times blocked by any account
  lastSeenAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Core email primitives
// ---------------------------------------------------------------------------

export interface EmailAddress {
  address: string;
  name?: string;
}

export interface Attachment {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  s3Key: string;
}

// A CID-referenced inline image too large (or too numerous — see MAX_INLINE_DATA_URI_COUNT
// in the content sanitizer) to embed as a base64 data URI in htmlBody without risking the
// DynamoDB 400KB item cap. Uploaded to S3 like a regular Attachment instead; only the s3Key
// is stored, never the bytes. Its `cid:{contentId}` reference is left unresolved in htmlBody
// at write time and swapped for a CDN url at API read time (see toApiSignal in
// src/api/signal-transforms.ts), mirroring how an attachment's CDN url is computed from s3Key.
export interface InlineImageRef {
  contentId: string;
  mimeType: string;
  sizeBytes: number;
  s3Key: string;
  /**
   * Display name for the image, carried so an inline image that turns out not to be
   * referenced by the rendered body can be surfaced as a downloadable attachment with a
   * meaningful, extension-bearing name (see the content sanitizer's body-or-attachments
   * reclassification). Optional for backward compatibility with already-stored signals.
   */
  filename?: string;
}

// ---------------------------------------------------------------------------
// MatchedRuleResult — per-rule trace written to Signal.matchedRules
// ---------------------------------------------------------------------------

export interface MatchedRuleResult {
  ruleId: string;
  actions: Array<Pick<RuleAction, "type" | "value">>;
  labelsAdded: string[];
  statusChange?: "block_hidden" | "block_reject" | "report_violation" | "quarantine_visible" | "quarantine_hidden" | "archived" | "deleted";
  /** Human-readable explanation — used for synthetic rules (e.g. SR-00) where no DB rule record exists. */
  text?: string;
}

// ---------------------------------------------------------------------------
// Signal data payload interfaces
// ---------------------------------------------------------------------------

export interface SignalAction {
  url: string;
  text: string | null;
}

export type UnsubscribeMethod = "server" | "website" | "mailto";

export interface UnsubscribeInfo {
  type: UnsubscribeMethod;
  url: string;
}

/**
 * The headers an inbound email's processing relies on, read once from its raw header lines.
 * Null when the email carries no such header (and on signals stored before these were kept).
 */
export interface EmailHeaderFields {
  messageId: string | null;
  inReplyTo: string | null;
  /** Every msg-id in References, oldest first. */
  references: string[] | null;
  /** The topmost Return-Path, which the final delivering MTA prepends; "<>" for a null sender. */
  returnPath: string | null;
  autoSubmitted: string | null;
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
  /** X-Forwarded-To, else X-Original-To, else Resent-To. */
  forwardedTo: string | null;
  contentLanguage: string | null;
  hopCount: number | null;
}

/**
 * The newest ARC set on a message: the one the last handler, for connected-mailbox mail the
 * mailbox provider, added. `pass` proves only that whoever controls `sealDomain`'s DNS signed it;
 * whether that domain is the provider is for the caller to decide.
 */
export type NewestArcSeal =
  | { result: "none" }
  | { result: "pass" | "fail"; instance: number; sealDomain: string | null; authenticationResults: string | null };

export const NO_EMAIL_HEADER_FIELDS: EmailHeaderFields = {
  messageId: null, inReplyTo: null, references: null, returnPath: null, autoSubmitted: null,
  listUnsubscribe: null, listUnsubscribePost: null, forwardedTo: null, contentLanguage: null, hopCount: null,
};

// ---------------------------------------------------------------------------
// Shared fields across inbound and outbound email signals
// ---------------------------------------------------------------------------
interface EmailSignalDataBase {
  receivedAt: string;      // ISO datetime
  summary: string;
  urgency?: ThreadUrgency;
  actions: SignalAction[];
  // Embedding cache, keyed by Bedrock model ID
  // Absent on quarantined/blocked signals (no Aurora write happened).
  // Partially populated if individual Bedrock calls failed (logged at WARN level).
  embeddings?: Record<string, number[]>;
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  sentAt?: string;
  attachments: Attachment[];
  /** Every header line, name lowercased, values in the order they appear (topmost first). */
  headers: Record<string, string[]>;
  // Envelope recipient — the address that actually received this email
  recipientAddress: string;
  tags: string[];
  s3Key: string;
  matchedRules?: MatchedRuleResult[];
  // Unsubscribe info derived from List-Unsubscribe / List-Unsubscribe-Post headers
  unsubscribe?: UnsubscribeInfo;
}

// ---------------------------------------------------------------------------
// Inbound email signal (source: "email") — no textBody, htmlBody stored with truncation guard
// ---------------------------------------------------------------------------
export interface InboundEmailSignalData extends EmailSignalDataBase, EmailHeaderFields {
  workflow: Workflow;
  workflowData: WorkflowData;
  /** Classifier-extracted organization really behind the email (not the delivering platform). Feeds the thread-matching veto. */
  senderOrganizationName?: string;
  htmlBody?: string;
  /** Set to true when htmlBody was truncated before storage. Full content recoverable from S3 via s3Key. */
  htmlBodyTruncated?: boolean;
  /** Estimated rendered height (px) of htmlBody from the content sanitizer. A layout-free heuristic; absent when truncated. */
  htmlBodyHeight?: number;
  /** Inline CID images stored via S3 (not embedded as data URIs) — see InlineImageRef. */
  inlineImages?: InlineImageRef[];
  /** The delivering provider's id for this message, kept so a bounce can name it after the inbound message is gone. */
  providerMessageId: string;
  /** The SMTP MAIL FROM the message was delivered with — where a bounce goes. Empty when unknown. */
  envelopeSender: string;
  /**
   * Domains whose DKIM signatures the sanitizer verified on the original email. Stored because
   * the sanitizer runs only on the original email, and the bounce decision may run on a redelivery.
   */
  verifiedDkimDomains: string[];
}

// ---------------------------------------------------------------------------
// Outbound email signal (source: "user") — user-composed drafts and sent messages
// ---------------------------------------------------------------------------
export interface OutboundEmailSignalData extends EmailSignalDataBase {
  /** SES message ID assigned after successful delivery via SES. */
  sesMessageId?: string;
  bcc: EmailAddress[];
  textBody?: string;
  htmlBody?: string;
  sendInitiatedAt?: string;    // ISO 8601 — when POST /send was called
  sendFailureReason?: string;  // "all_recipients_bounced" | "ses_permanent_failure"
  // The specific inbound signal this draft is a reply to, set explicitly when the UI opens the
  // reply composer from a signal card (not inferred from the thread). Source of truth for the
  // In-Reply-To/References headers at send time — see DraftSendWorker. Absent for a draft not
  // composed as a reply to any particular message (e.g. a pong or a thread-level compose).
  linkedSignalId?: string;
}

// Union — used where either inbound or outbound email signals are accepted
export type EmailSignalData = InboundEmailSignalData | OutboundEmailSignalData;

export interface DeliverabilitySignalData {
  linkedSignalId: string;
  bouncedRecipients: Array<{
    address: string;
    bounceType: "permanent" | "transient";
    reason?: string;
  }>;
  subject: string;
}

export interface InvalidRuleFunctionData {
  resourceName: string;
  issue: string;
}

export interface InvalidTemplateFunctionData {
  resourceName: string;
  functionName: string;
  issue: string;
}

export interface AutoSendBlockedData {
  recipientAddress: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Signal (immutable inbound event — generic over data payload)
// ---------------------------------------------------------------------------

export type UserDisplayedRetention = '1 year' | '5 years' | 'forever';

export interface SignalBase {
  // External-facing ID — always a `sgn-` prefixed ID (e.g. "sgn-mRk3oCMDhFXGF7CzHBt22Xabc")
  id: string;
  // Internal storage key used as the DynamoDB table PK suffix.
  // Inbound (SES) signals: "ses-{sesMessageId}" — enables O(1) dedup lookup.
  // User/system signals: same as `id` (the sgn- prefixed ID).
  signalLookupId: string;
  /** `null` while the signal belongs to no thread (quarantined, blocked, a delivery failure): always written explicitly, never omitted. */
  threadId: string | null;
  gsi3pk?: string;       // GSI3 key for In-Reply-To lookup (ACCT#{accountId}#MSGID#{msgId})
  accountId: string;
  source: SignalSource;
  type: SignalType;
  status: SignalStatus;
  labels: string[];      // Full resolved label set (system + classifier + rule-assigned)
  createdAt: string;
  // ISO 8601 retention duration — the ONLY retention field stored in DynamoDB.
  // The DynamoDB TTL attribute is derived from this at write time (saveSignal) and is NEVER part
  // of the domain type. It also drives S3 lifecycle tagging.
  // userDisplayedRetention is NEVER stored — derived at API response time via getUserDisplayedRetention().
  retentionDuration?: import("../processor/retention.js").RetentionDuration;
  // Mirrors the parent Thread's `saved` pin. When true the signal never expires: saveSignal omits
  // the DynamoDB ttl regardless of retentionDuration. Absent = normal retention.
  saved?: boolean;
}

export type Signal<T = EmailSignalData> = SignalBase & { data: T };

export type AnySignal =
  | Signal<EmailSignalData>
  | Signal<DeliverabilitySignalData>
  | Signal<InvalidRuleFunctionData>
  | Signal<InvalidTemplateFunctionData>
  | Signal<AutoSendBlockedData>
  | Signal<import("./calendar.js").CalendarEventData>
  | Signal<import("./calendar.js").DomainMisconfigurationData>;

// Type guard functions for narrowing AnySignal by type field
export function isEmailSignal(signal: AnySignal): signal is Signal<EmailSignalData> {
  return signal.type === "email";
}

// Narrows an email signal's data to the inbound (received) shape. Inbound signals carry the
// workflow classification (workflow / workflowData); outbound (user-composed) drafts do not.
export function isInboundEmailSignalData(data: EmailSignalData): data is InboundEmailSignalData {
  return "workflow" in data;
}

export function isDeliverabilitySignal(signal: AnySignal): signal is Signal<DeliverabilitySignalData> {
  return signal.type === "deliverability";
}

export function isInvalidRuleFunctionSignal(signal: AnySignal): signal is Signal<InvalidRuleFunctionData> {
  return signal.type === "invalid_rule_function";
}

export function isInvalidTemplateFunctionSignal(signal: AnySignal): signal is Signal<InvalidTemplateFunctionData> {
  return signal.type === "invalid_template_function";
}

export function isAutoSendBlockedSignal(signal: AnySignal): signal is Signal<AutoSendBlockedData> {
  return signal.type === "auto_send_blocked";
}

// ---------------------------------------------------------------------------
// Thread (materialized aggregate of related Signals)
// ---------------------------------------------------------------------------

export const THREAD_STATUSES = ["active", "archived", "deleted", "report_violation"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];



export interface Thread {
  id: string;
  accountId: string;
  groupingKey?: string;     // deterministic lookup key; absent = vector-matched thread
  workflow: Workflow;
  labels: string[];
  status: ThreadStatus;
  summary: string;
  lastSignalAt: string;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
  // ISO 8601 retention duration — from the most recently received signal in the thread.
  // The DynamoDB TTL attribute is derived from this at write time (thread-factory/saveThread) and
  // is NEVER part of the domain type.
  retentionDuration?: import("../processor/retention.js").RetentionDuration;
  // User-pinned: the thread and every signal under it are exempt from retention expiry (no ttl),
  // independent of retentionDuration, which keeps reflecting the resolved retention policy.
  // Absent = not saved.
  saved?: boolean;
  // Message-IDs of emails the user sent on this thread
  sentMessageIds?: string[];
  urgency?: ThreadUrgency;
  // ISO 8601 datetime — when the user wants to be reminded about this thread
  followupAt?: string;
  // Denormalized from the latest inbound signal — used for thread list display
  sender: { address: string; name?: string | undefined };
  recipientAddress: string;
  subject: string;
}

// ---------------------------------------------------------------------------
// Resource (time-based aggregate — "something that resolves on a date",
// derived from signals across the workflows whose WorkflowData carries a
// forward-looking date field)
// ---------------------------------------------------------------------------

export const RESOURCE_STATUSES = ["active", "complete"] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

// The only workflows whose WorkflowData carries a forward-looking date field.
// The other WORKFLOWS values never produce a Resource.
export const RESOURCE_WORKFLOWS = ["package", "travel", "payments", "healthcare", "job", "events", "notice"] as const;
export type ResourceWorkflow = (typeof RESOURCE_WORKFLOWS)[number];

export const RESOURCE_ASSET_TYPES = ["qr_code", "barcode", "pkpass"] as const;
export type ResourceAssetType = (typeof RESOURCE_ASSET_TYPES)[number];

export interface ResourceAsset {
  type: ResourceAssetType;
  label: string;
  rawValue: string;
  sourceSignalId: string;
  s3Key?: string;
  extractedAt: string;
}

export interface Resource {
  accountId: string;
  threadId: string;
  workflow: Workflow;
  // Per-workflow natural identifier extracted from workflowData (e.g. package's
  // orderNumber) — distinguishes multiple resources of the same workflow on one
  // thread (e.g. an outbound flight vs. a return flight, both "travel").
  resourceKey: string;
  status: ResourceStatus;
  expectedResolutionDate: string;
  displayDate?: string;
  // Display end date for a span (e.g. a multi-day event) — passthrough from workflowData, when stated.
  displayDateEnd?: string;
  // Human-readable label/detail passed through from the originating workflowData
  // (e.g. events' eventName/description) — not derived or reformatted here.
  title?: string;
  description?: string;
  resolvedAt?: string;
  assets: ResourceAsset[];
  createdAt: string;
  updatedAt: string;
  ttl?: number;   // max(threadTtl, epoch(expectedResolutionDate) + 1 year)
}



// ---------------------------------------------------------------------------
// View (configured filter over Threads — replaces Tab)
// ---------------------------------------------------------------------------

export const SORT_FIELDS = ["lastSignalAt", "createdAt"] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export const SORT_DIRECTIONS = ["asc", "desc"] as const;
export type SortDirection = (typeof SORT_DIRECTIONS)[number];

export interface View {
  id: string;
  accountId: string;
  name: string;
  icon?: string;
  color?: string;
  workflow?: Workflow;    // undefined = all workflows
  labels: string[];      // Thread must have ALL of these labels
  sortField: SortField;
  sortDirection: SortDirection;
  position: number;
  layout?: unknown[];    // LayoutNode[] — opaque JSON blob, validated by the frontend
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Label (account-scoped tag)
// ---------------------------------------------------------------------------

export interface Label {
  id: string;
  accountId: string;
  name: string;
  color?: string;
  icon?: string;
  applyInstruction: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Rule (JSONLogic-based automation)
// ---------------------------------------------------------------------------

export const RULE_ACTION_TYPES = [
  "assign_label", "assign_workflow", "archive", "forward",
  "block_hidden", "block_reject", "quarantine_visible", "quarantine_hidden",
  "set_urgency", "suppress_notification", "approve_sender",
  "auto_draft", "forwardCalendarInvite", "approve_signal",
] as const;
export type RuleActionType = (typeof RULE_ACTION_TYPES)[number];

// System-assigned labels. Return type of assignSystemLabels() — adding here requires explicit approval.
// The compile-time gate: assignSystemLabels() returns SystemLabel[], so any unlisted label is a type error.
export type SystemLabel =
  | "system:sender:untrusted"
  | "system:replied"
  | "system:auth:security_alert"
  | "system:action"
  | "system:calendar";

export interface RuleAction {
  type: RuleActionType;
  value?: string;
}

// ---------------------------------------------------------------------------
// Forwarding targets
// ---------------------------------------------------------------------------

export const FORWARDING_TARGET_TYPES = ["email", "webhook"] as const;
export type ForwardingTargetType = (typeof FORWARDING_TARGET_TYPES)[number];

export const FORWARDING_TARGET_STATUSES = ["pending", "verified", "disabled"] as const;
export type ForwardingTargetStatus = (typeof FORWARDING_TARGET_STATUSES)[number];

export interface ForwardingTarget {
  id: string;
  accountId: string;
  target: string;
  type: ForwardingTargetType;
  status: ForwardingTargetStatus;
  token: string;       // verification token sent to the target
  createdAt: string;
  verifiedAt?: string;
}

// ---------------------------------------------------------------------------
// External Mail Exchange (EMX) — connected external provider accounts
// ---------------------------------------------------------------------------

export const EMX_PLATFORMS = ["gmail", "outlook", "imap", "jmap"] as const;
export type EmxPlatform = (typeof EMX_PLATFORMS)[number];

export const EMX_STATUSES = ["active", "activation_failed"] as const;
export type EmxStatus = (typeof EMX_STATUSES)[number];

export interface ExternalMailExchange {
  id: string;                      // emx_{base58-UUIDv7}{3 check chars}
  accountId: string;
  platform: EmxPlatform;
  emailAddress: string;            // the external mailbox being watched
  status: EmxStatus;
  syncCursor?: string;             // Gmail: historyId; Outlook: full deltaLink URL; JMAP: queryState;
                                    // IMAP: human-readable "{uidvalidity}:{lastUid}" (see syncState below).
  // Structured per-platform sync-progress state, saved alongside syncCursor for platforms whose
  // progress isn't a single opaque provider-issued token. IMAP: { uidvalidity: number; lastUid:
  // number } — the field IMAP code actually reads back (see resolveImapSyncState), so a stray or
  // truncated syncCursor can never break parsing. syncCursor keeps being written in parallel as a
  // human-readable value for the API response / debugging — it is not being phased out.
  syncState?: Record<string, unknown>;
  expiresAt?: string;              // ISO datetime — when watch/subscription lapses
  lastSyncAt?: string;             // ISO datetime — last successful sync completion
  providerSubscriptionId?: string; // Graph subscription UUID or "watch" for Gmail
  // ── Linked-identity coordinates (gmail/outlook only) ──────────────────────
  // Together these are everything needed to fetch provider credentials later:
  //   GET /v1/connections/{connectionId}/users/{userId}/credentials
  // All three are captured when the mailbox is connected and read back verbatim on every
  // later use. Nothing downstream derives them from the platform.

  // Authress userId of the user who linked this mailbox. NOT the provider-side identity id —
  // Authress returns no credentials for a third-party user id. Accounts are multi-user, so
  // the accountId cannot stand in for it either.
  userId?: string;
  // The user's id *at the provider* (Google's numeric subject, Microsoft's oid), as reported
  // by the linked identity. Not used to fetch credentials; it identifies which of a user's
  // linked identities backs this mailbox, and is the handle Authress' unlinkIdentity takes.
  connectionUserId?: string;
  // The Authress identity-connection id ("google", "microsoft", or whatever the connection is
  // named in the management portal). Stored rather than derived from `platform`: connection
  // ids are configuration, not a property of the mail platform, and a renamed or duplicated
  // connection silently breaks a derivation.
  connectionId?: string;
  encryptionCertificateId?: string; // which RSA key was used (for Outlook subscriptions)
  errorReason?: string;            // human-readable failure reason (only when activation_failed)
  imapConfig?: {
    host: string;
    tlsConfig: "TLS" | "DISABLED";
    username: string;
    encryptedPassword: string;     // base64(iv || authTag || ciphertext) from EncryptionManager
  };
  jmapConfig?: {
    sessionUrl: string;
    username: string;
    encryptedPassword: string;     // base64(iv || authTag || ciphertext) from EncryptionManager
    apiUrl: string;                // from Session object, refreshed on each sync
    downloadUrl: string;           // from Session object, template with {accountId}/{blobId}/{name}
    jmapAccountId: string;         // from primaryAccounts["urn:ietf:params:jmap:mail"]
    inboxId: string;               // from Mailbox/query role=inbox, discovered during activation
  };
  pushSubscriptionId?: string;     // JMAP PushSubscription ID when registered (R5)
  nextSyncTime?: string;           // ISO datetime — when dispatcher should next process (IMAP/JMAP)
  consecutiveFailures?: number;    // Track auth failures for 3-strike rule
  createdAt: string;
  updatedAt: string;
}

export const RULE_STATUSES = ["enabled", "disabled"] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];

export interface Rule {
  id: string;
  accountId: string;
  name: string;
  condition: string;     // JSONLogic expression (json_logic) or JS function body (js)
  conditionType?: "json_logic" | "js";  // default: json_logic
  actions: RuleAction[];
  status: RuleStatus;
  priorityOrder: number;
  tags?: Record<string, string>;
  lastError?: string;    // Error comment from last failed execution
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export interface AccountOnboarding {
  completed: boolean;
  completedAt?: string;
  testEmailReceived?: boolean;
  testEmailReceivedAt?: string;
}

/**
 * How to interpret slash-separated numeric dates (e.g. "03/02/2027") when the
 * classifier extracts one and the component order is genuinely ambiguous (both
 * values ≤ 12). When one component is > 12 it is unambiguously the day and this
 * setting is ignored.
 * - month_then_day: interpret as M/d/yyyy (US-style)
 * - day_then_month: interpret as d/M/yyyy (rest-of-world)
 * - skip: do not parse ambiguous slash dates — nullify them (default)
 */
export const AMBIGUOUS_DATE_FORMATS = ["month_then_day", "day_then_month", "skip"] as const;
export type AmbiguousDateFormat = (typeof AMBIGUOUS_DATE_FORMATS)[number];
export const DEFAULT_AMBIGUOUS_DATE_FORMAT: AmbiguousDateFormat = "skip";

export interface Account {
  id: string;
  name: string;
  timezone: string;
  ambiguousDateFormat?: AmbiguousDateFormat;
  retentionDuration?: import("../processor/retention.js").RetentionDuration;
  digest?: { frequency: "daily" | "weekly" | "monthly"; forwardingTargetId: string } | null;
  filtering?: AccountFilteringConfig;
  onboarding?: AccountOnboarding;
  billingPlan?: import("../embedding/retention-tier.js").BillingPlan;
  defaultCalendarInviteForwardingTargetId?: string;
  gsi1pk?: string;
  gsi1sk?: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// User Configuration (per-user, global — not account-scoped)
// ---------------------------------------------------------------------------

export const POST_SEND_VIEWS = ["return_to_inbox", "stay_on_thread"] as const;
export type PostSendView = (typeof POST_SEND_VIEWS)[number];

export interface IUserConfiguration {
  postSendView: PostSendView;
}

export const USER_CONFIGURATION_DEFAULTS: IUserConfiguration = {
  postSendView: "return_to_inbox",
};

// ---------------------------------------------------------------------------
// Domain
// ---------------------------------------------------------------------------

export interface DnsRecord {
  name: string;
  type: "CNAME" | "MX" | "TXT";
  value: string;          // expected value to set in DNS
  currentValue?: string;  // resolved value at last health check (absent = not yet checked)
  status: "verified" | "failing" | "pending";
}

export interface Domain {
  accountId: string;
  domain: string;
  // Absent or "active" == live; "deleted" == soft-deleted (hidden from reads, still
  // blocks other accounts from claiming it, and can be revived by the same account).
  status?: "active" | "deleted";
  /** Derived on read from `records`: the MX record is verified, so mail for this domain reaches us. */
  receivingSetupComplete: boolean;
  /** Derived on read from `records`: DKIM, bounce and DMARC are verified, so we may send as this domain. */
  senderSetupComplete: boolean;
  records?: DnsRecord[];
  lastCheckedAt?: string;
  lastHealthyAt?: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export interface PageParams {
  cursor?: string;
  limit?: number;
}

// Internal DB page type — API layer maps this to named collection envelopes
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

// Pagination sub-object used in all collection response envelopes
export interface Pagination {
  cursor: string | null;
}

// Error body returned by all API error responses (status code is in the HTTP header)
export interface ApiErrorBody {
  title: string;
  errorCode?: string;
  details?: unknown;
}

// ---------------------------------------------------------------------------
// Suppression list
// ---------------------------------------------------------------------------

export const SUPPRESSION_REASONS = ["hard_bounce", "soft_bounce", "complaint", "manual", "external_bounce"] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export interface SuppressedAddress {
  address: string;
  reason: SuppressionReason;
  suppressedAt: string;
  ttl?: number;
  bounceCount?: number;
  feedback?: unknown;
  linkedSignalId?: string;
  sesMessageId?: string;
}

// ---------------------------------------------------------------------------
// SES feedback (bounce/complaint notifications from SNS)
// ---------------------------------------------------------------------------

// Every event type SES can publish for a *sending* configuration set (matches AWS's
// "event publishing" vocabulary). Our terraform only wires up BOUNCE/COMPLAINT today
// (see aws_sesv2_configuration_set_event_destination.feedback), but the full list is
// enumerated here so an unrecognised type is always a genuine anomaly rather than
// something that quietly falls into the wrong code path.
export const SES_EVENT_TYPES = ["Bounce", "Complaint", "Delivery", "Send", "Reject", "Open", "Click", "RenderingFailure", "DeliveryDelay", "Subscription"] as const;
export type SesEventType = (typeof SES_EVENT_TYPES)[number];

/**
 * SESv2 configuration-set event publishing (what this deployment uses — see
 * aws_sesv2_configuration_set_event_destination) puts the discriminator in `eventType`. The older
 * identity-level notification format (SetIdentityNotificationTopic) puts it in `notificationType`
 * instead. Exactly one of the two is present, so a message is recognised regardless of which SNS
 * destination style produced it.
 */
export type SesFeedbackDiscriminator<T extends SesEventType> =
  | { eventType: T; notificationType?: never }
  | { notificationType: T; eventType?: never };

export interface SesBounce {
  bounceType: "Permanent" | "Transient" | "Undetermined";
  bounceSubType: string;
  bouncedRecipients: Array<{ emailAddress: string; status?: string; action?: string; diagnosticCode?: string }>;
  timestamp: string;
  feedbackId?: string;
  reportingMTA?: string;
  remoteMtaIp?: string;
}

export interface SesComplaint {
  complainedRecipients: Array<{ emailAddress: string }>;
  complaintFeedbackType?: string;
  complaintSubType?: string | null;
  timestamp: string;
  feedbackId?: string;
  userAgent?: string;
  arrivalDate?: string;
}

export type SesUnactionedEventType = Exclude<SesEventType, "Bounce" | "Complaint">;

export type SesBounceFeedback = SesFeedbackDiscriminator<"Bounce"> & { bounce: SesBounce; mail: SesMail };
export type SesComplaintFeedback = SesFeedbackDiscriminator<"Complaint"> & { complaint: SesComplaint; mail: SesMail };
export type SesUnactionedFeedback = SesFeedbackDiscriminator<SesUnactionedEventType> & { mail: SesMail };
export type SesFeedback = SesBounceFeedback | SesComplaintFeedback | SesUnactionedFeedback;

export function isSesFeedbackOfType<T extends SesEventType>(feedback: SesFeedback, type: T): feedback is Extract<SesFeedback, SesFeedbackDiscriminator<T>> {
  return (feedback.eventType ?? feedback.notificationType) === type;
}

export interface SesMail {
  messageId: string;
  source: string;
  timestamp?: string;
  sourceArn?: string;
  sendingAccountId?: string;
  tenant?: { tenantName: string; tenantId: string };
  destination?: string[];
  headersTruncated?: boolean;
  headers?: Array<{ name: string; value: string }>;
  commonHeaders?: { from?: string[]; to?: string[]; date?: string; messageId?: string; subject?: string };
  // SES event publishing delivers every message tag as an ARRAY of values (e.g.
  // `"X-Numaeel-SignalId": ["sgn-…"]`), never a bare string.
  tags?: Record<string, string[]>;
}

// ---------------------------------------------------------------------------
// Calendar signal types (re-exported from calendar.ts)
// ---------------------------------------------------------------------------

export type {
  CalendarEventData,
  CalendarMeetingData,
  CalendarRsvpData,
  CalendarAttendee,
  CalendarRsvpResponse,
  DomainMisconfigurationData,
} from "./calendar.js";

export {
  isCalendarEventSignal,
  isCalendarMeetingSignal,
  isCalendarRsvpSignal,
  isDomainMisconfigurationSignal,
} from "./calendar.js";
