# Implementation Plan: Inbound Sender Bounce

## Overview

Bounce type II senders at their authenticated envelope sender when inbound mail is dispositioned `block_reject` or `report_violation` at receipt time, never to a forged envelope. Bottom-up: adapter model → plumbing → DKIM verification → eligibility → persistence refactor → queue → worker → infra.

## Tasks

- [x] 1. Adapter model
  - [x] 1.1 Split `InboundExchangeAdapter` out of `ProviderAdapter`; add `DSNEnvelopeSenderReportMessage`, `ResponseFromEnvelopeSender`, `ReportSendingFailureError`
  - [x] 1.2 `reportDSNFailureToEnvelopeSender` on Gmail/Outlook/IMAP/JMAP returns `report_dsn_failure_unsupported`
  - [x] 1.3 Tests: each EMX exchange adapter returns unsupported
  - _Requirements: 1.1, 1.2, 1.4_

- [x] 2. Message plumbing and persistence
  - [x] 2.1 Add required `providerMessageId`, `envelopeSender` to `InboundSignalMessage` and `InboundEmailSignalData`
  - [x] 2.2 Populate in `create-handler.ts` and `emx-inbound-worker.ts`; implement `topmostReturnPath(rawMime)` for the EMX `envelopeSender`
  - [x] 2.3 Persist both fields on every inbound-email signal (`buildSignal`/`buildArgs`, pre-classify block literal, Spoof block literal); `reprocessSignal` reads them back from `existing.data`
  - [x] 2.4 Tests: both producers set both fields; every signal path persists them; reprocess passes them through; `topmostReturnPath` — single header, provider header above a sender-supplied one (topmost wins), angle brackets, absent (`""`), `Return-Path` in the body ignored
  - _Requirements: 1.5–1.8, 1.10_

- [x] 3. DKIM verification
  - [x] 3.1 Add pinned `mailauth`; implement `verifyDkimDomains(rawMime)` in the content sanitizer
  - [x] 3.2 Return `verifiedDkimDomains` through `content-sanitizer-client.ts`
  - [x] 3.3 Fixture tests per design §Testing
  - _Requirements: 2.1–2.4_

- [x] 4. Eligibility
  - [x] 4.1 Implement `isEnvelopeAuthenticated` and `shouldBounceDSNFailureBeSentToEnvelopeSender`
  - [x] 4.2 `it.each` tests covering every gate
  - _Requirements: 3.1–3.6_

- [x] 5. Checkpoint — `npm test` passes

- [x] 6. Store `verifiedDkimDomains` on the signal from `createSignal` (every sanitized path; the Spoof block stores `[]`)
  - _Requirements: 4.1_

- [x] 7. Enqueue
  - [x] 7.1 Add `"report_dsn_failure_to_envelope_sender"` to `SQS_MESSAGE_TYPES`; add `SignalQueue.sendToReportDSNFailureQueue` (`REPORT_DSN_FAILURE_QUEUE_URL`); inject `SignalQueue` into the processor
  - [x] 7.2 Call `signalQueue.sendToReportDSNFailureQueue` from `continueProcessingInboundSignal` when `shouldBounceDSNFailureBeSentToEnvelopeSender(...)` with the stored signal's fields; return `err` on enqueue failure
  - [x] 7.3 Tests: each receipt-time path enqueues once when eligible; `block_hidden` and the Spoof block never enqueue
  - _Requirements: 3.2, 3.3, 4.2, 4.3, 6.1_

- [x] 8. SES exchange
  - [x] 8.1 Add pinned `@aws-sdk/client-ses`; implement `SesExchange.reportDSNFailureToEnvelopeSender`
  - [x] 8.2 Construct `SesExchange` in `composite-root.ts` and inject it with the existing `emxAdapters` record into the ReportDSNFailureToEnvelopeSenderWorker (done with task 9, which creates the worker)
  - [x] 8.3 Tests: error mapping
  - _Requirements: 1.3, 5.1, 5.3, 5.4_


- [x] 9. ReportDSNFailureToEnvelopeSenderWorker
  - [x] 9.1 Implement `src/processor/report-dsn-failure-to-envelope-sender-worker.ts` per design §7, including `resolveInboundExchangeAdapter` (mirrors `resolveRoute`); Bounce_Sender is `MAILER-DAEMON@{recipient domain}`
  - [x] 9.2 Route `report_dsn_failure_to_envelope_sender` in `processSqsRecord` before the SNS fallback
  - [x] 9.3 Tests per design §Testing
  - _Requirements: 1.9, 5.2, 6.3, 7.1–7.7_

- [x] 10. Infrastructure
  - [x] 10.1 `aws_sqs_queue.report_dsn_failure` + `aws_lambda_event_source_mapping.report_dsn_failure` (same alias, `maximum_concurrency = 2`), with an OpenTofu comment explaining why the queue is dedicated
  - [x] 10.2 IAM: `ses:SendBounce`; report-dsn-failure queue in `SQSSend` / `SQSConsume`
  - [x] 10.3 `REPORT_DSN_FAILURE_QUEUE_URL` env var
  - _Requirements: 6.1, 6.2_

- [x] 11. Final checkpoint — `npm test` passes

## Follow-ups (after this spec is complete)

- [x] Track the SES account's bounce rate: `aws_cloudwatch_metric_alarm.ses_bounce_rate` (`deploy/email_routing.tf`, ≥ 1%) publishes ALARM and OK to `aws_sns_topic.ses_feedback`; `create-handler.ts` TRACKs it as `handler.ses_reputation_alarm`, told apart from SES feedback by `AlarmArn`. Separate from DSN reporting: DSNs are not gated on it.
- [x] Track the SES account's complaint rate: `aws_cloudwatch_metric_alarm.ses_complaint_rate` (≥ 0.1%) on the same topic and route.
