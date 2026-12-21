# Design Document: Inbound Sender Bounce

## Overview

```
SES inbound ─► S3 + SNS ─► signals queue ─► main Lambda ─► create-handler (providerMessageId, envelopeSender)
EMX inbound ─────────────► signals queue ─► main Lambda ─► emx-inbound-worker (providerMessageId, envelopeSender)
                                                             │
                                                             ▼
                                                Processor ── content sanitizer (+ verifiedDkimDomains)
                                                             │ receipt-time block path → continueProcessingInboundSignal  
                                                             │ shouldBounceDSNFailureBeSentToEnvelopeSender(...)
                                                             ▼
                                     report-dsn-failure queue ─► main Lambda (own ESM) ─► ReportDSNFailureToEnvelopeSenderWorker
                                                                                          ├─ circuit breaker
                                                                                          ├─ 24h cap claim
                                                                                          └─ resolveBounceAdapter(alias) .reportDSNFailureToEnvelopeSender
                                                                                               ├─ no emxId / exchange inactive: SesExchange → SendBounce
                                                                                               └─ active exchange: adapters[emx.platform] → report_dsn_failure_unsupported
```

SES has already answered 250 before any of this runs; the DSN is the only refusal channel. No receipt-rule changes.

## Threat model

| Sender | Envelope_Sender | Verified DKIM `d=` matches envelope org? | Bounce |
|---|---|---|---|
| Type II via provider default (SES, SendGrid, Postmark) | provider bounce address | yes — providers sign with their own domain | yes |
| Type II via provider with custom MAIL FROM | `em123.spammer.com` | yes — `d=spammer.com` | yes |
| Type II on own infrastructure | own domain | yes if they sign | yes |
| Type II with forged envelope | victim address | no | no — indistinguishable from type I |
| Type I | victim address | no (any `d=victim` signature fails verification) | no |

### Why SES verdicts are not enough

`dkimVerdict: PASS` means at least one valid signature aligned with the header `From:` domain (`GRAY` = "not signed, or From and signature domain do not match"). It does not name the domain, does not mean every signature passed, and says nothing about the envelope. A type I message with a valid `d=spammer.com` signature plus a forged `d=bank.com` signature gets `PASS`; reading `d=` tags from headers would wrongly authenticate `victim@bank.com`. Only per-signature verification distinguishes them.

### Why not `Authentication-Results`

Sender-controlled text. AWS's own receipt-notification example contains no SES `Authentication-Results` header, so we cannot rely on its existence, and if present its trust would rest only on header position.

## Components

### 1. Adapter model — `src/external-exchanges/provider-adapter.ts`

`EMX_PLATFORMS` is unchanged (`gmail`, `outlook`, `imap`, `jmap`). SES is not a platform value: it is selected by a branch in `resolveBounceAdapter`, exactly as `resolveRoute` selects the SES send route.

```ts
/** What every inbound source can do with a message it delivered to us. */
export interface InboundExchangeAdapter {
  reportDSNFailureToEnvelopeSender(req: DSNEnvelopeSenderReportMessage): Promise<Result<ResponseFromEnvelopeSender, ReportSendingFailureError>>;
}

/** A user-connected mailbox: the inbound capabilities plus the connection lifecycle and sending. */
export interface ProviderAdapter extends InboundExchangeAdapter { /* activate, renew, deactivate, fetchMessage, sendMessage — unchanged */ }

export interface DSNEnvelopeSenderReportMessage {
  providerMessageId: string;
  recipient: string;
  bounceSender: string;
  status: "block_reject" | "report_violation";
}
export interface ResponseFromEnvelopeSender { sesDeliveryConfirmationMessageId: string }

export type ReportSendingFailureError =
  | { kind: "report_dsn_failure_unsupported" }
  | { kind: "report_dsn_failure_throttled"; cause: unknown }
  | { kind: "report_dsn_failure_rejected"; cause: unknown }
  | { kind: "report_dsn_failure_failed"; cause: unknown };
```

Unsupported is a returned failure, never an absent method — the existing `provider-adapter.ts` convention ("never as an absent method").

Adapter record: the existing `Record<EmxPlatform, ProviderAdapter>` (`composite-root.ts:211`), also injected into the ReportDSNFailureToEnvelopeSenderWorker. The ReportDSNFailureToEnvelopeSenderWorker receives `SesExchange` directly.

The adapter for a bounce is resolved the way `ReplySenderService.resolveRoute` (`reply-sender.ts:187`) already resolves the send route — from the recipient's alias, not from a field on the message:

```ts
private async resolveBounceAdapter(accountId: string, recipient: string): Promise<Result<InboundExchangeAdapter, DbError>> {
  const aliasResult = await this.accountDb.getAlias(accountId, recipient);
  if (aliasResult.isErr()) return err(aliasResult.error);
  const emxId = aliasResult.value?.emxId;
  if (!emxId) return ok(this.sesExchange);

  const emxResult = await this.exchangesDb.getExternalExchange(accountId, emxId);
  if (emxResult.isErr()) return err(emxResult.error);
  const emx = emxResult.value;
  if (!emx || emx.status !== "active") return ok(this.sesExchange);
  return ok(this.adapters[emx.platform]);
}
```

Same branches as `resolveRoute`: no `emxId` → SES; exchange missing or not active → SES; active exchange → `adapters[emx.platform]`. When the alias and the actual delivery path disagree, the result is a missed bounce (`unsupported`, or an SES `MessageRejected` for an id SES never received) — never a bounce to the wrong address.

### 2. `SesExchange` — `src/external-exchanges/ses-exchange.ts`

```ts
export class SesExchange implements InboundExchangeAdapter {
  async reportDSNFailureToEnvelopeSender(req: DSNEnvelopeSenderReportMessage): Promise<Result<ResponseFromEnvelopeSender, ReportSendingFailureError>> {
    try {
      const result = await this.ses.send(new SendBounceCommand({
        OriginalMessageId: req.providerMessageId,
        BounceSender: req.bounceSender,
        Explanation: EXPLANATIONS[req.status],
        BouncedRecipientInfoList: [{
          Recipient: req.recipient,
          RecipientDsnFields: { Action: "failed", Status: "5.7.1", DiagnosticCode: "smtp; 550 5.7.1 Message refused by recipient policy" },
        }],
      }));
      return ok({ sesDeliveryConfirmationMessageId: result.MessageId ?? "" });
    } catch (e) {
      if (isThrottling(e)) return err({ kind: "report_dsn_failure_throttled", cause: e });
      if (isMessageRejected(e)) return err({ kind: "report_dsn_failure_rejected", cause: e });
      return err({ kind: "report_dsn_failure_failed", cause: e });
    }
  }
}
```

SES v1 client: add pinned `@aws-sdk/client-ses`; `new SESClient({})` in `composite-root.ts` (Lambda default region = SES receiving region).

### 3. Message plumbing and persistence

Required strings on both the in-memory message and the persisted signal:

```ts
interface InboundSignalMessage {
  // ...existing fields
  providerMessageId: string;
  envelopeSender: string;
}

interface InboundEmailSignalData extends EmailSignalDataBase {
  // ...existing fields
  providerMessageId: string;
  envelopeSender: string;
}
```

Producers:

- `create-handler.ts:396`: `providerMessageId: ses.mail.messageId`, `envelopeSender: ses.mail.source`.
- `emx-inbound-worker.ts:89`: `providerMessageId` (already in scope from the payload), `envelopeSender: topmostReturnPath(fetchResult.value.rawMime)`.
- `reprocessSignal` (`incoming-email-processor.ts:2189`): `providerMessageId: existing.data.providerMessageId`, `envelopeSender: existing.data.envelopeSender`.

Persistence: every inbound-email signal built in `processInbound` copies both fields from `msg` into `data` — `buildSignal` (via `buildArgs`), the sender-policy pre-classify literal (`:1277`), and the Spoof block literal (`:1121`).

Existing signals are treated as having both fields from a type standpoint; there is no fallback, date cutoff, or optional handling. Reprocess never reads them for a decision — `shouldBounceDSNFailureBeSentToEnvelopeSender` returns false under `opts.force` before reading `envelopeSender`.

`topmostReturnPath` scans the raw header block (up to the first empty line) and returns the address from the first `Return-Path:` line, angle brackets stripped, or `""` when absent. RFC 5321 §4.4 has the final delivering MTA (the provider) prepend this header from `MAIL FROM`, so the topmost one is the provider's; any sender-supplied copy sits below it. It scans the header block directly in the worker because the field is set before `processInbound` runs; a header-line scan is outside the sanitizer boundary, which contains body decoding only (ADR 011). The value never decides a bounce — connected-mailbox adapters return `report_dsn_failure_unsupported`.

### 4. DKIM verification — isolated content sanitizer

The sanitizer is the only component that parses raw MIME, and DKIM verification needs the raw body (body hash). It runs outside a VPC, so DNS TXT lookups for `{s}._domainkey.{d}` are available.

```ts
// result.parsed.verifiedDkimDomains
const verifiedDkimDomains = await verifyDkimDomains(rawMime); // mailauth dkimVerify → results where status.result === "pass" → signingDomain
```

Library: `mailauth` (pinned). Returned through `content-sanitizer-client.ts` alongside the existing parsed output.

### 5. Eligibility — `src/processor/incoming-email-processor.ts`

```ts
export function isEnvelopeAuthenticated(envelopeSender: string, verifiedDkimDomains: string[]): boolean {
  if (!envelopeSender || envelopeSender === "<>") return false;
  const envelopeOrg = getETLD1(envelopeSender.split("@")[1] ?? "");
  return !!envelopeOrg && verifiedDkimDomains.some((d) => getETLD1(d) === envelopeOrg);
}

export function shouldBounceDSNFailureBeSentToEnvelopeSender(input: {
  status: SignalStatus;
  accountId: string;
  headers: Record<string, string>;
  envelopeSender: string;          // signal.data.envelopeSender, so a redelivery decides the same
  verifiedDkimDomains: string[];   // signal.data.verifiedDkimDomains
  opts?: ProcessInboundOptions;
}): boolean {
  return (input.status === "block_reject" || input.status === "report_violation")
    && !isSystemAccount(input.accountId)
    && !isAutomatedMessage(input.headers)
    && !input.opts?.force
    && isEnvelopeAuthenticated(input.envelopeSender, input.verifiedDkimDomains);
}
```

### 6. Bounce request in `continueProcessingInboundSignal`
`createSignal` stores `verifiedDkimDomains` on the signal. `continueProcessingInboundSignal` runs for a created signal and for one found on a redelivery: reputation → stats → (if `shouldBounceDSNFailureBeSentToEnvelopeSender` with `signal.data.verifiedDkimDomains`) `signalQueue.sendToReportDSNFailureQueue(payload)`. The Spoof block stores no sender and never bounces.


```ts
// src/types/index.ts
interface ReportDSNFailureToEnvelopeSenderPayload {
  accountId: string;
  providerMessageId: string;
  recipient: string;
  senderETLD1: string;     // header From org domain — cap key, same key sender policies use
  status: "block_reject" | "report_violation";
  receivedAt: string;      // only to classify a rejection as window_expired
}
```

`SignalQueue.sendToReportDSNFailureQueue` mirrors `sendToLongPoller`, reads `REPORT_DSN_FAILURE_QUEUE_URL`, `messageType: "report_dsn_failure_to_envelope_sender"` (added to `SQS_MESSAGE_TYPES`).

### 7. ReportDSNFailureToEnvelopeSenderWorker — `src/processor/report-dsn-failure-to-envelope-sender-worker.ts`

```ts
async process(p: ReportDSNFailureToEnvelopeSenderPayload): Promise<Result<void, unknown>> {
  const breaker = await this.reputationGuard.isBounceSendingAllowed();
  if (breaker.isErr()) return err(breaker.error);
  if (!breaker.value) { this.logger.track("Bounce suppressed — bounce-rate circuit breaker open.", { code: "report_dsn_failure_to_envelope_sender.circuit_open", payload: p }); return ok(undefined); }

  const claim = await this.processingDb.claimBounceSlot(p.accountId, p.recipient, p.senderETLD1);
  if (claim.isErr() && claim.error.kind === "already_claimed") { this.logger.info("Bounce skipped — already sent to this sender within 24h.", { code: "report_dsn_failure_to_envelope_sender.capped", payload: p }); return ok(undefined); }
  if (claim.isErr()) return err(claim.error);

  const adapter = await this.resolveBounceAdapter(p.accountId, p.recipient);
  if (adapter.isErr()) { await this.processingDb.releaseBounceSlot(p.accountId, p.recipient, p.senderETLD1); return err(adapter.error); }

  const bounceSender = await this.resolveBounceSender(p.accountId, p.recipient);
  if (bounceSender.isErr()) { await this.processingDb.releaseBounceSlot(p.accountId, p.recipient, p.senderETLD1); return err(bounceSender.error); }

  const result = await adapter.value.reportDSNFailureToEnvelopeSender({ providerMessageId: p.providerMessageId, recipient: p.recipient, bounceSender: bounceSender.value, status: p.status });
  if (result.isOk()) { this.logger.track("Bounce sent to authenticated envelope sender.", { code: "report_dsn_failure_to_envelope_sender.sent", payload: p, bounceSender: bounceSender.value, sesDeliveryConfirmationMessageId: result.value.sesDeliveryConfirmationMessageId }); return ok(undefined); }

  switch (result.error.kind) {
    case "report_dsn_failure_unsupported":
      await this.processingDb.releaseBounceSlot(p.accountId, p.recipient, p.senderETLD1);
      this.logger.info("Bounce not supported by this exchange platform.", { code: "report_dsn_failure_to_envelope_sender.unsupported", payload: p });
      return ok(undefined);
    case "report_dsn_failure_rejected":
      if (DateTime.fromISO(p.receivedAt).plus({ hours: 24 }) < DateTime.utc()) {
        this.logger.track(`Bounce not sent — SES bounce window expired: ${errorMessage(result.error.cause)}`, { code: "report_dsn_failure_to_envelope_sender.window_expired", payload: p, bounceSender: bounceSender.value, error: result.error });
      } else {
        this.logger.warn(`Bounce rejected by SES: ${errorMessage(result.error.cause)}`, { code: "report_dsn_failure_to_envelope_sender.rejected", payload: p, bounceSender: bounceSender.value, error: result.error });
      }
      return ok(undefined);
    case "report_dsn_failure_throttled":
    case "report_dsn_failure_failed":
      await this.processingDb.releaseBounceSlot(p.accountId, p.recipient, p.senderETLD1);
      return err(result.error);
  }
}
```

- `resolveBounceSender`: `getDomainByName(accountId, recipientDomain).senderSetupComplete` → `MAILER-DAEMON@{recipientDomain}`, else `MAILER-DAEMON@{MAIL_DOMAIN}` (same check as `reply-sender.ts:230`).
- Age is never a gate; it only labels an SES rejection.
- The cap claim is also the idempotency guard — SQS redelivery after a successful send hits `already_claimed`.
- Cap keyed on `senderETLD1`, not the envelope: provider envelopes share one domain across all their customers.

### 8. Cap — `src/database/processing-database.ts`

`claimBounceSlot`: `PutCommand` on the processing table, key `(accountId, recipient, senderETLD1)`, `ConditionExpression: attribute_not_exists(pk)`, `ttl = now + 24h`; `ConditionalCheckFailedException` → `{ kind: "already_claimed" }`. `releaseBounceSlot`: `DeleteCommand`. Exact key layout follows the processing table's existing conventions.

### 9. Circuit breaker — `reputationGuard`

Reads CloudWatch `AWS/SES` `Reputation.BounceRate` via `GetMetricData`, cached per container for 5 minutes. Open when above the threshold (§Open items 1). Requires `cloudwatch:GetMetricData`.

## Infrastructure — `deploy/`

```hcl
# storage.tf
resource "aws_sqs_queue" "bounces" {
  name                       = "${var.service_name}-bounces"
  visibility_timeout_seconds = 120
  message_retention_seconds  = 86400
}

# compute.tf
resource "aws_lambda_event_source_mapping" "bounces" {
  event_source_arn        = aws_sqs_queue.bounces.arn
  function_name           = aws_lambda_alias.production.arn
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config { maximum_concurrency = 2 }
}
```

- `SESSend`: add `ses:SendBounce`.
- New statement: `cloudwatch:GetMetricData`.
- `SQSSend` / `SQSConsume`: add `aws_sqs_queue.bounces.arn`.
- Main Lambda env: `REPORT_DSN_FAILURE_QUEUE_URL`.
- `tests-integration/infrastructure/transform-tf.ts`: handle the new queue and ESM.

A second ESM on `signals` cannot be used: mappings on one queue compete for every message, and a mapping deletes messages that fail its filter criteria. `maximum_concurrency = 2` is the SQS ESM minimum; `SendBounce` is 1 TPS, and throttling is absorbed by SQS redelivery.

## Risks

- **Account reputation**: `SendBounce` has no tenant/configuration set; DSNs count against the account shared with all customer outbound mail. Mitigated by the envelope gate, the 24h cap, and the circuit breaker.
- **Bounce classification at the provider**: a `5.7.1` policy DSN may be classified as transient/content-rejected and not count toward the sender's hard-bounce rate. Not verified for SES or SendGrid.
- **1 TPS**: bursts above ~1/s queue up; anything still queued after 24h surfaces as `window_expired`.

## Open items

1. **Circuit-breaker threshold** — value not chosen; SES publication of `Reputation.BounceRate` for this account not verified.

## Related defects (out of scope)

- `content-sanitizer.ts:725` drops every header that occurs more than once (mailparser returns arrays; only strings are kept) — `Received`, `DKIM-Signature`, `Authentication-Results` are lost.
- `emx-inbound-worker.ts:96-98` hard-codes `dkimVerdict`/`dmarcVerdict` `PASS` for connected-mailbox mail.

## Testing

- `isEnvelopeAuthenticated` / `shouldBounceDSNFailureBeSentToEnvelopeSender` — `it.each` over status × envelope (empty, `<>`, aligned, subdomain-aligned, unaligned) × verified domains × system × automated × force.
- `verifyDkimDomains` — fixtures: valid single signature, valid + forged second signature (only valid domain returned), body-modified message (none), DNS failure (none).
- Processor — each receipt-time path enqueues once when eligible; `block_hidden` and the Spoof block never enqueue; enqueue failure returns `err`.
- `SesExchange` — error mapping (throttling, MessageRejected, other).
- Connected-mailbox adapters — `reportDSNFailureToEnvelopeSender` returns `report_dsn_failure_unsupported`.
- ReportDSNFailureToEnvelopeSenderWorker — sent, capped, circuit open, unsupported (slot released), window_expired TRACK, rejected WARN, throttled/failed (slot released, `err`), Bounce_Sender selection.
- `create-handler` — SES message carries `providerMessageId`, `envelopeSender`; `report_dsn_failure_to_envelope_sender` routed before the SNS fallback.
- Persistence — every inbound-email signal path (active, quarantine, each block path, Spoof block) persists `providerMessageId` and `envelopeSender`; `reprocessSignal` passes the stored values through.
- `resolveBounceAdapter` — no alias, alias without `emxId`, missing exchange, inactive exchange → SES; active exchange → `adapters[emx.platform]`.
