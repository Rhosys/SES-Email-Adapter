# Requirements Document

## Introduction

`SIGNAL_STATUSES` documents `block_reject` as "bounced" and `report_violation` as "bounced + reported", but no code sends a bounce today. SES accepts inbound mail (250) before any of our code runs, so the only refusal channel is an RFC 3464 DSN delivered to the envelope sender. SES v1 `SendBounce` generates that DSN for messages SES received.

The goal is that **senders who spam our recipients (type II) have the refusal registered at their envelope sender** — typically their sending provider (SES, SendGrid, Postmark, …), which attributes it to its customer. The constraint is that **we never send a DSN to an address the sender forged (type I / backscatter)**. The two are separated by one test: is the envelope sender's domain proven by a DKIM signature we verified ourselves. A type II sender with a forged envelope is indistinguishable from type I and is not bounced; its mail is still blocked.

The bounce is an exchange capability: every inbound exchange adapter (SES and each connected-mailbox platform) implements it, and the adapter is resolved from the recipient's alias the same way outbound sends are routed — never from a source check on the message.

## Glossary

- **Processor**: `IncomingEmailProcessor.processInbound` in `src/processor/incoming-email-processor.ts`.
- **Receipt-time block path**: a Processor branch that persists an inbound signal with a block status — sender policy pre-classify (`:1270`), sender policy post-classify (`:1530`), and the `outcome.blockDisposition` branch (`:1647`, fed by user rules and the unknown-sender fallback).
- **Spoof block**: the DKIM/DMARC FAIL branch (`:1107`).
- **Envelope_Sender**: the SMTP `MAIL FROM` address. The address a DSN is delivered to.
- **Connected-mailbox platform**: a member of `EMX_PLATFORMS` (unchanged: `gmail`, `outlook`, `imap`, `jmap`) — a user-connected mailbox with an `ExternalMailExchange` record.
- **Verified_DKIM_Domains**: the `d=` domains of the message's `DKIM-Signature` headers whose signatures we verified cryptographically against DNS. Never read from any results header.
- **Organizational domain**: the eTLD+1 of a domain (`getETLD1`).
- **Report_DSN_Failure_Queue**: a new SQS queue dedicated to bounce requests.
- **ReportDSNFailureToEnvelopeSenderWorker**: the SQS message handler that dispatches bounce requests to the exchange adapter.
- **Bounce_Sender**: the `From` address of the DSN; must be an SES-verified identity.
- **Bounceable_Status**: `block_reject` or `report_violation`.

## Requirements

### Requirement 1: Bounce as an inbound exchange capability

**User Story:** As a developer, I want bouncing dispatched through the exchange adapter that owns the recipient, so source-specific behaviour is never inferred from opaque ids.

#### Acceptance Criteria

1. `EMX_PLATFORMS` SHALL remain `["gmail", "outlook", "imap", "jmap"]`; SES is not a platform value.
2. Every adapter SHALL implement `InboundExchangeAdapter.reportDSNFailureToEnvelopeSender`. `ProviderAdapter` (connected-mailbox platforms) SHALL extend `InboundExchangeAdapter`.
3. A new `SesExchange` SHALL implement `InboundExchangeAdapter` only.
4. Connected-mailbox adapters SHALL return `{ kind: "report_dsn_failure_unsupported" }` from `reportDSNFailureToEnvelopeSender`.
5. `InboundSignalMessage` and `InboundEmailSignalData` SHALL both carry required `providerMessageId: string` and `envelopeSender: string`; `InboundEmailSignalData` SHALL also carry required `verifiedDkimDomains: string[]`, so the bounce decision runs the same on a redelivery.
6. `create-handler.ts` SHALL set `providerMessageId: ses.mail.messageId` and `envelopeSender: ses.mail.source`.
7. `emx-inbound-worker.ts` SHALL set `providerMessageId` from its payload and `envelopeSender` from the topmost `Return-Path` header of the fetched raw MIME (angle brackets stripped; empty string when absent).
8. Every inbound-email signal persisted by the Processor SHALL store both fields from the message; `reprocessSignal` SHALL pass the stored values through unchanged. Existing signals are assumed to have both fields; there SHALL be no fallback or date-based special case.
9. THE adapter for a bounce SHALL be resolved from the recipient's alias the same way `ReplySenderService.resolveRoute` resolves the send route: no `emxId`, or a missing/inactive exchange → `SesExchange`; an active exchange → the adapter for `emx.platform`.
10. No code SHALL derive the source or the provider id from `compositeMailMessageId` or `s3Key`.

### Requirement 2: DKIM signature verification

**User Story:** As the platform operator, I want to know which domains actually signed a message, so authentication decisions never depend on headers the sender controls.

#### Acceptance Criteria

1. THE content sanitizer SHALL verify every `DKIM-Signature` in the raw MIME and return `verifiedDkimDomains: string[]` — the lowercased `d=` of each signature that verified.
2. A signature that fails, cannot be verified (DNS error, malformed), or is expired SHALL NOT appear in `verifiedDkimDomains`.
3. `verifiedDkimDomains` SHALL NOT be derived from `Authentication-Results`, `ARC-*`, or any other results header.
4. IF verification throws, THEN THE sanitizer SHALL return an empty list and still return the rest of the parse.

### Requirement 3: Eligibility

**User Story:** As a recipient, I want type II senders refused at their provider, without ever bouncing mail to a forged address or mail I only chose to hide.

#### Acceptance Criteria

1. A bounce SHALL be requested only when ALL hold:
   1. The persisted status is a Bounceable_Status.
   2. The owning account is not the SYSTEM account.
   3. `isAutomatedMessage(headers)` is false.
   4. `opts.force` is not set.
   5. The Envelope_Sender is non-empty, not `<>`, and its organizational domain equals the organizational domain of at least one entry of `verifiedDkimDomains`.
2. THE Processor SHALL NOT request a bounce for `block_hidden`, quarantine, `archived`, or `active` signals.
3. THE Spoof block SHALL NOT request a bounce.
4. THE API status changes (`signalsApi.ts` quarantine response, `threadsApi.ts` thread `report_violation`) SHALL NOT request a bounce.
5. Eligibility SHALL NOT inspect the delivering platform; platform support is decided by the resolved adapter (Req 1.4, 1.9).
6. WHEN eligibility fails, THE signal SHALL still be persisted with its block status.

### Requirement 4: Enqueue

#### Acceptance Criteria

1. THE Processor SHALL request the bounce from `continueProcessingInboundSignal`, which runs for every saved signal, newly created or found on a redelivery.
2. The bounce request SHALL be enqueued after the signal save succeeds.
3. IF the enqueue fails, THEN THE Processor SHALL return the error so SQS redelivers the inbound message.

### Requirement 5: Bounce content (SES)

**User Story:** As the sending provider, I want a standards-shaped DSN, so my bounce handling attributes the failure to my customer and suppresses the recipient.

#### Acceptance Criteria

1. `SesExchange.reportDSNFailureToEnvelopeSender` SHALL call SES v1 `SendBounce` with `OriginalMessageId = providerMessageId`.
2. WHEN the recipient's domain is registered on the account with `senderSetupComplete = true`, THE Bounce_Sender SHALL be `MAILER-DAEMON@{recipient domain}`; OTHERWISE `MAILER-DAEMON@{MAIL_DOMAIN}`.
3. THE DSN SHALL contain one `BouncedRecipientInfo` for the primary recipient with `RecipientDsnFields` `Action: failed`, `Status: 5.7.1`, `DiagnosticCode: smtp; 550 5.7.1 …`.
4. THE `Explanation` SHALL differ by status: `block_reject` → refused by recipient; `report_violation` → reported as a policy violation.

### Requirement 6: Delivery, rate, and abuse limits

**User Story:** As the platform operator, I want bounce sending isolated from inbound processing and bounded, so a spam wave cannot turn us into an amplifier or damage the SES account all customer outbound mail depends on.

#### Acceptance Criteria

1. Bounce requests SHALL go to a dedicated Report_DSN_Failure_Queue, not the shared `signals` queue.
2. THE Report_DSN_Failure_Queue SHALL be consumed by the existing main Lambda alias via its own event source mapping; no new Lambda function SHALL be created.
3. THE ReportDSNFailureToEnvelopeSenderWorker SHALL send at most one bounce per (accountId, recipient, sender organizational domain) per 24 hours, claimed by a conditional write before sending.
4. THE ReportDSNFailureToEnvelopeSenderWorker SHALL NOT send when the bounce circuit breaker is open (account bounce rate above threshold — design §Open items 1).
5. IF the adapter returns a retryable error, THEN THE ReportDSNFailureToEnvelopeSenderWorker SHALL release the claim and return an error so SQS redelivers.

### Requirement 7: Failure handling and observability

#### Acceptance Criteria

1. THE ReportDSNFailureToEnvelopeSenderWorker SHALL NOT pre-check message age; the 24-hour `SendBounce` window SHALL be enforced by SES.
2. WHEN SES rejects the bounce and the message was received more than 24 hours ago, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit TRACK `report_dsn_failure_to_envelope_sender.window_expired` and acknowledge.
3. WHEN SES rejects the bounce for any other reason, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit WARN `report_dsn_failure_to_envelope_sender.rejected` and acknowledge.
4. WHEN the adapter returns `report_dsn_failure_unsupported`, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit INFO `report_dsn_failure_to_envelope_sender.unsupported` and acknowledge.
5. WHEN throttled, THE ReportDSNFailureToEnvelopeSenderWorker SHALL return an error so SQS redelivers.
6. WHEN the cap is already claimed, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit INFO `report_dsn_failure_to_envelope_sender.capped` and acknowledge.
7. WHEN the circuit breaker is open, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit TRACK `report_dsn_failure_to_envelope_sender.circuit_open` and acknowledge.
8. WHEN sent, THE ReportDSNFailureToEnvelopeSenderWorker SHALL emit TRACK `report_dsn_failure_to_envelope_sender.sent` including the DSN `MessageId`.
9. Every TRACK/WARN log SHALL carry the full payload, Bounce_Sender, and error in scope (030-LOG).
