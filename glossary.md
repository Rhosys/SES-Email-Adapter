# Glossary

Every technical, business, or product concept used in code review, specs, decision logs, and conversation about this repository is defined here. A term not defined here may only be used if it is the name used by a public service's documentation (AWS, Google, Microsoft) or a library this repository depends on, with that meaning. Each entry names the code that carries the concept.

Entries marked **(decided, not implemented)** describe agreed designs in `.kiro/specs/inbound-pipeline-restructure/decisions.md` that the code does not yet have.

---

## Accounts and addresses

- **Account** — A customer of the product. `Account` in `src/types/index.ts`; id format `acc-` + 13 characters (`generateAccountId`, `src/utils/id.ts`).
- **Alias** — An email address that receives mail for an account. `Alias` (`aliasAddress`, `unknownSenderPolicy`) in `src/types/index.ts`.
- **Recipient** — The alias address a message was delivered to. `InboundSignalMessage.primaryRecipient`; stored as `signal.data.recipientAddress`.
- **Sender** — The header `From:` address of an inbound message (`signal.data.from.address`).
- **Envelope sender** — The SMTP `MAIL FROM` address of an inbound message (SES `mail.source`), distinct from the sender.
- **Sender organization** — The eTLD+1 of an address (`getETLD1`, library `tldts`).
- **Sender record** — A stored per-alias decision about one sender organization. `AliasSender` (`senderDomain`, `policy`), read by `accountDb.getSender`, written by `accountDb.saveSender`.
- **Sender policy** — The `policy` on a sender record: `allow`, `block_hidden`, `block_reject`, `report_violation` (`SENDER_POLICIES`).
- **Unknown sender policy** — What happens to mail from a sender with no sender record: `allow_all`, `quarantine_visible`, `quarantine_hidden`, `block_hidden`, `block_reject`, `report_violation` (`UNKNOWN_SENDER_POLICIES`). Set on the alias, defaulted by the account, finally `DEFAULT_UNKNOWN_SENDER_POLICY` (`quarantine_visible`).

## Signals and threads

- **Signal** — One stored item representing something that happened: an inbound email, a calendar event, a delivery failure, a rule-function error. `Signal<T>` / `AnySignal` in `src/types/index.ts`. Type is `SignalType` (`SIGNAL_TYPES`), origin is `SignalSource` (`email`, `user`, `ses_feedback`, `signal`).
- **Signal id** — `signal.id`, format `sgn-` + base58 UUIDv7 + 3 check characters (`generateId("sgn-")`). Time-ordered; used as `gsi1sk`.
- **Signal lookup id** — `signal.signalLookupId`, the DynamoDB partition key suffix (`pk = ACCT#{accountId}#SIG#{signalLookupId}`, `sigPk` in `src/database/thread-database.ts`). For inbound email it is the composite mail message id.
- **Composite mail message id** — `InboundSignalMessage.compositeMailMessageId`, the stable identity of one inbound message; the inbound email signal's signal lookup id.
- **Email signal** — A signal with `type: "email"`. Inbound email signals carry `InboundEmailSignalData` (workflow, matched rules, attachments).
- **Signal status** — `SignalStatus` (`SIGNAL_STATUSES`). For inbound mail:
  - **Active** — `active`: delivered onto a thread.
  - **Blocked** — `block_hidden`, `block_reject`, or `report_violation`: stored, never on a thread.
  - **Quarantined** — `quarantine_visible` or `quarantine_hidden`: stored, never on a thread, waiting for the user to approve or reject.
- **Thread** — A conversation grouping of signals. `Thread` in `src/types/index.ts`; id `thr-…`, derived from the signal that created it (`deriveThreadIdFromSignalId`). Status `ThreadStatus`: `active`, `archived`, `deleted`, `report_violation`.
- **Thread matching** — Choosing an existing thread for a new signal: grouping key, then In-Reply-To (GSI3), then embedding similarity (`threadMatcher.findMatch`).
- **Workflow** — The classifier's category for an inbound email (`Workflow`, `signal.data.workflow`, `signal.data.workflowData`).
- **Label** — A string on a signal or thread (`labels`). `system:`-prefixed labels are set by the product (e.g. `system:calendar`, `system:sender:untrusted`).
- **Urgency** — `critical`, `high`, `normal`, `low`, `silent`; on a thread (`thread.urgency`) and on a signal (`signal.data.urgency`).

## Rules

- **Rule** — A user or system condition with actions, evaluated per inbound email. `Rule`, evaluated by `RuleEvaluator.evaluate`.
- **System rule** — A rule shipped with the product, id `SR-NN`, in `SYSTEM_RULES` (`src/processor/system-rules.ts`). Example: SR-16 forwards calendar invites.
- **Matched rules** — `signal.data.matchedRules`: the rules that matched and their actions, persisted on the email signal.
- **Rule action** — `RuleAction`: e.g. `block_reject`, `quarantine_visible`, `approve_sender`, `archive`, `set_urgency`, `assign_label`, `forwardCalendarInvite`, `auto_draft`.

## Inbound pipeline

- **Inbound pipeline** — `IncomingEmailProcessor.processInbound`: everything from an SQS `InboundSignalMessage` to a saved signal and a dispatched side effect.
- **Content sanitizer** — The isolated Lambda that decodes MIME bodies and attachments (`ContentSanitizerClient`; ADR 011).
- **Signal save** — `threadDb.saveSignal` for the inbound email signal. The point after which the message is considered received.
- **Post-save step** — Any step `processInbound` runs after the signal save: stats, calendar processing, S3 retention, Aurora upsert, side-effect dispatch.
- **Delivery** — One SQS receipt of a message. `receiveCount` is its number (1 = first delivery).
- **Redelivery** — A delivery with `receiveCount > 1`, caused by an earlier delivery failing.
- **Retry-resume path** — The branch in `processInbound` that, on a redelivery whose signal was already saved, runs the post-save steps again without re-classifying.
- **Fatal step** — A step whose failure fails the delivery so SQS redelivers the message.
- **Best-effort step** — A step whose failure is logged and skipped; the delivery continues.
- **Side effect** — Work done after the inbound pipeline from a separate SQS message (`SideEffectPayload`, `processSideEffect`): forward, notify, pong, workflow dispatch, auto-draft, calendar forward.
- **Side-effect dispatch** — Sending the `SideEffectPayload` to SQS (`dispatchSideEffects`).
- **Pong** — The automatic reply confirming a test email reached the account (`shouldPong`).
- **Characterization suite** — `tests/processor/process-inbound.characterization.spec.ts`: unit tests pinning `processInbound` behaviour, including known bugs by name.

## Aurora

- **Embedding** — The vector for a signal, per model (`signal.data.embeddings`).
- **Aurora upsert** — Writing a signal's embedding to every active Aurora cluster (`executeAuroraUpserts` → `auroraWriter.upsertEmbedding`).
- **`withRetry`** — The in-call retry wrapper around every Aurora query in `src/database/thread-matcher.ts`.
- **`AuroraError`** — An Aurora query failure with `type: AuroraErrorType` (`statement_timeout`, `throttled`, `service_unavailable`, `connection_lost`, `cluster_resuming`, `request_rejected`, `unrecognized`). `src/errors.ts`.
- **`AuroraSchemaMismatchError`** — An Aurora query failure because the cluster's tables do not match `src/database/schema.ts`. `kind: "aurora_schema_mismatch"`.

## Calendar

- **Calendar invite** — An `.ics` attachment (`text/calendar`, or an `.ics` filename) on an inbound email (`hasCalendarAttachment`).
- **Calendar event signal** — A signal with `type: "calendar_event"` carrying `CalendarEventData` (`src/types/calendar.ts`), linked to its email signal by `data.linkedSignalId`.
- **Method** — The iCalendar `METHOD` of an invite (`data.method`). Stored: `REQUEST`, `CANCEL`, `PUBLISH` (`CALENDAR_MEETING_METHODS`); our own RSVP item is `RSVP`. Any other METHOD is not stored.
- **Sequence** — The iCalendar `SEQUENCE` of an invite (`data.sequence`).
- **Calendar event** — One meeting as the user sees it: the calendar event signals on a thread with the same `calendarMeetingKey(veventUid, recurrenceId)` (`src/processor/calendar/signal-lookup.ts`), collapsed by `collapseCalendarSignals`.
- **Winner** — The calendar event signal that represents the calendar event: highest sequence, then latest DTSTAMP, then CANCEL, then latest `createdAt` (`orderInGroup`, `src/api/calendar-collapse.ts`).
- **Superseded** — Any calendar event signal of a calendar event that is not the winner (`collapseCalendarSignals` → `superseded`).
- **RSVP** — The user's answer to a calendar invite: `accepted`, `declined`, `tentative` (`CalendarRsvpResponse`), stored as its own calendar event signal next to the REQUEST it answers (`CalendarRsvpData`, sort key `rsvpSortKey`).
- **Calendar forward** — Sending the invite to the user's own calendar address (`calendarForwarder.forwardInvite`), triggered by the `forwardCalendarInvite` rule action.
- **Original values** — The organizer's iCalendar values kept as sent so the forward reproduces the meeting: `CalendarMeetingData.original` (`vevent`, `vcalendar`, `vtimezones`), each property an `IcalLine { value, xParameters? }`, one entry per line for a property that may repeat.
- **Untracked property** — A standard (non-X-) iCalendar property neither stored nor ignored; logs WARN `ics_parser.untracked_property` and is not forwarded.

## Schedules

- **Schedule** — An Amazon EventBridge Scheduler one-time schedule that sends a message to the signals SQS queue at a time (`SchedulerClient`, `src/scheduler/scheduler-client.ts`).
- **Schedule name** — The Amazon EventBridge Scheduler `Name` of a schedule (1–64 characters, `[0-9a-zA-Z-_.]+`); its identity. Built by `buildScheduleName(accountId, scheduleKeyId, suffix)` (`src/scheduler/schedule-name.ts`). Creating a schedule whose name exists updates it in place.
- **Schedule suffix** — The third argument to `buildScheduleName`, naming the purpose of the schedule: `followup`, `calendar.{yyyyMMdd}`, `rsvp.{yyyyMMdd}`.
- **Follow-up** — A user-set reminder on a thread (`thread.followupAt`), delivered as a `signal_followup` message to `FollowupHandler`.
- **Day-of reminder** — The schedule created for a calendar event at 08:00 UTC on its start date (`createFollowupSchedule`, suffix `calendar.{yyyyMMdd}`).
- **RSVP reminder** — The schedule created 24 hours before a `REQUEST` calendar event starts (`createRsvpReminderSchedule`, suffix `rsvp.{yyyyMMdd}`), delivered as `rsvp_reminder` to `RsvpReminderHandler`.

## Delivery failures and bouncing

- **DSN** — Delivery Status Notification (RFC 3464): the message a mail server sends back when it cannot deliver.
- **Inbound DSN** — A DSN received by an alias, matched to one of our sends by Message-ID (`findSignalByEmailMessageId`, GSI3).
- **Bounce (sender bounce)** — Sending a DSN to the envelope sender of an inbound message with Amazon SES `SendBounce` (`inbound-sender-bounce` spec).
- **Backscatter** — A DSN sent to an address that did not send the original message (a forged envelope sender).
- **Verified DKIM domain** — A domain whose DKIM signature on the inbound message we verified ourselves in the content sanitizer (`verifiedDkimDomains`).
