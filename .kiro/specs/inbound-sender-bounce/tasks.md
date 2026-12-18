# Implementation Plan: Inbound Sender Bounce

## Overview

Bounce type II senders at their authenticated envelope sender when inbound mail is dispositioned `block_reject` or `report_violation` at receipt time, never to a forged envelope. Bottom-up: adapter model → plumbing → DKIM verification → eligibility → persistence refactor → queue → worker → infra.

## Tasks

- [ ] 1. Adapter model
  - [ ] 1.1 Split `InboundExchangeAdapter` out of `ProviderAdapter`; add `BounceRequest`, `BounceResult`, `ProviderBounceError`
  - [ ] 1.2 `bounceMessage` on Gmail/Outlook/IMAP/JMAP returns `provider_bounce_unsupported`
  - [ ] 1.3 Tests: each connected-mailbox adapter returns unsupported
  - _Requirements: 1.1, 1.2, 1.4_

- [ ] 2. Message plumbing and persistence
  - [ ] 2.1 Add required `providerMessageId`, `envelopeSender` to `InboundSignalMessage` and `InboundEmailSignalData`
  - [ ] 2.2 Populate in `create-handler.ts` and `emx-inbound-worker.ts`; implement `topmostReturnPath(rawMime)` for the EMX `envelopeSender`
  - [ ] 2.3 Persist both fields on every inbound-email signal (`buildSignal`/`buildArgs`, pre-classify block literal, Spoof block literal); `reprocessSignal` reads them back from `existing.data`
  - [ ] 2.4 Tests: both producers set both fields; every signal path persists them; reprocess passes them through; `topmostReturnPath` — single header, provider header above a sender-supplied one (topmost wins), angle brackets, absent (`""`), `Return-Path` in the body ignored
  - _Requirements: 1.5–1.8, 1.10_

- [ ] 3. DKIM verification
  - [ ] 3.1 Add pinned `mailauth`; implement `verifyDkimDomains(rawMime)` in the content sanitizer
  - [ ] 3.2 Return `verifiedDkimDomains` through `content-sanitizer-client.ts`
  - [ ] 3.3 Fixture tests per design §Testing
  - _Requirements: 2.1–2.4_

- [ ] 4. Eligibility
  - [ ] 4.1 Implement `isEnvelopeAuthenticated` and `shouldBounce`
  - [ ] 4.2 `it.each` tests covering every gate
  - _Requirements: 3.1–3.6_

- [ ] 5. Checkpoint — `npm test` passes

- [ ] 6. Extract `persistBlockedSignal`
  - [ ] 6.1 Move save → reputation → stats from `:1270`, `:1530`, `:1647`; keep each TRACK log at its call site
  - [ ] 6.2 Existing blocked-path tests pass unchanged
  - _Requirements: 4.1_

- [ ] 7. Enqueue
  - [ ] 7.1 Add `"inbound_bounce"` to `SQS_MESSAGE_TYPES`; add `SignalQueue.sendToBounceQueue` (`BOUNCE_QUEUE_URL`)
  - [ ] 7.2 Call from `persistBlockedSignal` when `shouldBounce`; return `err` on enqueue failure
  - [ ] 7.3 Tests: each receipt-time path enqueues once when eligible; `block_hidden` and the Spoof block never enqueue
  - _Requirements: 3.2, 3.3, 4.2, 4.3, 6.1_

- [ ] 8. SES exchange
  - [ ] 8.1 Add pinned `@aws-sdk/client-ses`; implement `SesExchange.bounceMessage`
  - [ ] 8.2 Construct `SesExchange` in `composite-root.ts` and inject it with the existing `emxAdapters` record into the Bounce_Worker
  - [ ] 8.3 Tests: error mapping
  - _Requirements: 1.3, 5.1, 5.3, 5.4_

- [ ] 9. Cap and circuit breaker
  - [ ] 9.1 `ProcessingDatabase.claimBounceSlot` / `releaseBounceSlot` (conditional put, 24h TTL)
  - [ ] 9.2 `reputationGuard` (cached `Reputation.BounceRate`); resolve design §Open items 1
  - [ ] 9.3 Tests: claim/already_claimed/release; breaker open/closed/cached
  - _Requirements: 6.3, 6.4_

- [ ] 10. Bounce_Worker
  - [ ] 10.1 Implement `src/processor/inbound-bounce-worker.ts` per design §7, including `resolveBounceAdapter` (mirrors `resolveRoute`) and `resolveBounceSender`
  - [ ] 10.2 Route `inbound_bounce` in `processSqsRecord` before the SNS fallback
  - [ ] 10.3 Tests per design §Testing
  - _Requirements: 1.9, 5.2, 6.5, 7.1–7.9_

- [ ] 11. Infrastructure
  - [ ] 11.1 `aws_sqs_queue.bounces` + `aws_lambda_event_source_mapping.bounces` (same alias, `maximum_concurrency = 2`)
  - [ ] 11.2 IAM: `ses:SendBounce`, `cloudwatch:GetMetricData`; bounces queue in `SQSSend` / `SQSConsume`
  - [ ] 11.3 `BOUNCE_QUEUE_URL` env var
  - [ ] 11.4 Integration infra transform handles the new resources
  - _Requirements: 6.1, 6.2_

- [ ] 12. Final checkpoint — `npm test` passes
