import type { Result } from "../errors.js"
import type { ExternalMailExchange } from "../types/index.js"

// ---------------------------------------------------------------------------
// Polling interval — how far in the future the next sync is scheduled.
// Force-loads on page open/refresh bypass this; it only governs background polling.
// ---------------------------------------------------------------------------
export const POLL_INTERVAL_MINUTES = 60;

// ---------------------------------------------------------------------------
// Provider adapter errors — discriminated by `kind` field
// ---------------------------------------------------------------------------

export type ProviderActivationError = { kind: "provider_activation_failed"; cause: unknown }
// provider_connection_refused: the provider refused the connection (ECONNREFUSED) after in-call retries — the next sweep retries it.
export type ProviderRenewalError =
  | { kind: "provider_renewal_failed"; cause: unknown }
  | { kind: "provider_connection_refused"; cause: unknown }
export type ProviderDeactivationError = { kind: "provider_deactivation_failed"; cause: unknown }
export type ProviderFetchError =
  | { kind: "provider_fetch_failed"; cause: unknown }
  | { kind: "provider_message_not_found" }
  | { kind: "provider_token_expired" }

export type ProviderSendError =
  | { kind: "provider_send_failed"; cause: unknown }
  | { kind: "provider_token_expired" }
  // The connection was linked without the provider's send scope (gmail.send / Mail.Send).
  // Not retryable — the user has to re-link the identity and re-consent.
  | { kind: "provider_send_scope_missing"; cause: unknown }
  // The message was rejected on its own terms (bad recipient, size, provider policy).
  // Retrying the identical payload will fail identically.
  | { kind: "provider_send_rejected"; cause: unknown }

export type ReportSendingFailureError =
  // The source delivered the message without an SMTP session of ours to refuse (a connected mailbox).
  | { kind: "report_dsn_failure_unsupported" }
  | { kind: "report_dsn_failure_throttled"; cause: unknown }
  // The provider refused to bounce this message (e.g. SES past its 24-hour window, or an id it never received).
  | { kind: "report_dsn_failure_rejected"; cause: unknown }
  | { kind: "report_dsn_failure_failed"; cause: unknown }

// ---------------------------------------------------------------------------
// Provider adapter result types
// ---------------------------------------------------------------------------

export interface DSNEnvelopeSenderReportMessage {
  providerMessageId: string
  recipient: string
  bounceSender: string
  status: "block_reject" | "report_violation"
}

export interface ResponseFromEnvelopeSender {
  sesDeliveryConfirmationMessageId: string
}

export interface ActivationResult {
  /** Opaque provider-issued cursor (Gmail historyId, Outlook deltaLink, JMAP queryState). */
  syncCursor?: string
  /** Structured sync-progress state for platforms whose cursor isn't a single opaque token (IMAP). */
  syncState?: Record<string, unknown>
  expiresAt: string
  providerSubscriptionId: string
  /**
   * The mailbox address, verified by the adapter itself — resolved from the provider for
   * OAuth platforms (Gmail, Outlook), read off the caller-supplied config for IMAP/JMAP. Never
   * trust a caller-supplied address instead: for OAuth in particular, the only mailbox
   * identifier available to a browser is the linked identity's provider-side user id (a
   * numeric subject for Google), and accepting a claimed address would let a caller point an
   * exchange — and the alias that routes its outbound mail — at a mailbox it does not own.
   */
  emailAddress: string
}

/**
 * Coordinates needed to obtain provider credentials for a *new* connection, before an
 * exchange record exists to read them back from. Only OAuth adapters (Gmail, Outlook) use
 * this; IMAP/JMAP authenticate with the config the caller supplied directly.
 */
export interface ActivationIdentity {
  userId: string
  connectionId: string
  connectionUserId: string
}

export interface RawMimeResult {
  rawMime: Uint8Array
  receivedAt: string
}

export interface SendResult {
  /** Provider-assigned id for the sent message (Gmail message id, Graph request id). */
  providerMessageId: string
  /** RFC 5322 Message-ID of the sent message, when the provider discloses it. */
  messageId?: string
}

// ---------------------------------------------------------------------------
// Provider adapter interface
// ---------------------------------------------------------------------------

/** What every inbound source (SES and each connected-mailbox platform) can do with a message it delivered to us. */
export interface InboundExchangeAdapter {
  /**
   * Refuses the message with an RFC 3464 DSN to its envelope sender. A source that cannot bounce
   * returns `report_dsn_failure_unsupported` — never an absent method.
   */
  reportDSNFailureToEnvelopeSender(req: DSNEnvelopeSenderReportMessage): Promise<Result<ResponseFromEnvelopeSender, ReportSendingFailureError>>
}

/** A user-connected mailbox: the inbound capabilities plus the connection lifecycle and sending. */
export interface ProviderAdapter extends InboundExchangeAdapter {
  /**
   * Verifies the mailbox is reachable and returns what the exchange record needs to store.
   *
   * Credential resolution is the adapter's job, not the caller's: this is the same call every
   * later renew/fetch/send makes, so it is the honest test of whether the connection will
   * work. `identity` supplies the coordinates for that first credential fetch — the exchange
   * doesn't exist yet, so there is nothing on it to read them back from. IMAP/JMAP ignore it;
   * they authenticate from the config already on `emx`.
   */
  activate(emx: ExternalMailExchange, identity?: ActivationIdentity): Promise<Result<ActivationResult, ProviderActivationError>>
  /**
   * Every method past `activate` resolves its own credentials from `emx` internally.
   *
   * `includeOverlap` (IMAP only; other adapters ignore it) asks the adapter to also re-check a
   * small window of already-seen UIDs, not just search strictly forward of the stored cursor.
   * Only meaningful right after a UI-driven config change re-points the connection at what may
   * be a different mailbox state — routine polling never sets it.
   */
  renew(emx: ExternalMailExchange, opts?: { includeOverlap?: boolean }): Promise<Result<void, ProviderRenewalError>>
  deactivate(emx: ExternalMailExchange): Promise<Result<void, ProviderDeactivationError>>
  fetchMessage(providerMessageId: string, emx: ExternalMailExchange): Promise<Result<RawMimeResult, ProviderFetchError>>
  /**
   * Sends a fully-formed RFC 5322 message through the provider on the mailbox owner's behalf:
   * Gmail/Outlook via their OAuth send APIs, IMAP via SMTP submission on the same
   * host/credentials, JMAP via EmailSubmission (RFC 8621) on the same session. A server that
   * turns out not to support sending surfaces as a `provider_send_*` failure returned from
   * here — never as an absent method. Every platform can send, so the router never needs to
   * ask whether an adapter has this capability.
   */
  sendMessage(rawMime: Uint8Array, emx: ExternalMailExchange): Promise<Result<SendResult, ProviderSendError>>
}
