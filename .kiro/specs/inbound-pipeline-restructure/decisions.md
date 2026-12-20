# Inbound Pipeline Restructure — Decision Log

Prerequisite for `inbound-sender-bounce`. Records every decision made during the review, in order. Each section is **Decided** or **Open**. Nothing here is implemented yet. Terms are defined in `glossary.md` at the repository root.

Safety net: `tests/processor/process-inbound.characterization.spec.ts` (commit `af7f8cf`) pins current `processInbound` behaviour, including known bugs by name. Tests that encode a bug are expected to be rewritten to the correct behaviour as part of the fix.

## Process rules

- **Decided** — Every change is test-first: write unit tests for the **correct** behaviour (not the current behaviour), confirm they fail, then change code until they pass. `npm test` must pass before each commit.
- **Decided** — Each item is reviewed and approved individually before moving to the next.
- Never switch existing behaviour without asking the user first. "Decided" entries in this file
  are written by the agent and are not permission to change existing code.

---

## 1. Retry-resume structure (`_processInboundUnsafe`)

- **Decided (user)** — After `getSignalByMessageId`, only "not found" differs: `createSignal(...)` runs everything up to and including `saveSignal` and returns `{ signal, resourceAssets }`. Everything after runs identically whether the signal was found or just created; every step is independent, always reruns, and itself decides whether a repeat is safe (a step that must not repeat first checks whether it already ran).
- **Decided (user)** — `thread` is `Thread | null` after the signal fetch and is looked up only when `signal.threadId` is set. Every step checks it. The `!existing.threadId` guard is removed: blocked and quarantined signals are saved threadless by design.
- **Decided (user)** — An `active` signal with no thread is a terminal ERROR (`processor.active_signal_without_thread`, full context) and the message is acknowledged: the thread is always written before an active signal (pinned by "saves the active signal after the thread…" and "returns the $label error without saving the signal"), so it cannot heal.
- **Decided (user)** — Auto-unsubscribe reruns too, with no guard: the worst case is a redelivery of the first qualifying email sending the one-click unsubscribe one email early, to a sender the user already blocked. Simplicity wins.
- Done: `0111c28` (found-or-created structure), auto-unsubscribe moved into `continueProcessingInboundSignal`.
- **Decided (user)** — Post-save steps on every status rerun: auto-unsubscribe (explicit sender block), resource upsert (ERROR and continue), quarantine notify, global reputation, stats (deduped by idempotency key), and, with a thread, calendar → Aurora → dispatch. Inputs come from the saved signal and the SQS message (`deriveOutcome(signal.data.matchedRules)` for urgency/`suppressNotification`).
- **Decided (user)** — Resource assets travel in `createSignal`'s result, never on the signal, and the sanitizer is never re-run (it must run on the original email). A found signal upserts its resource with no assets; `saveResource` only `list_append`s when assets are given, so the first delivery's assets stay.
- Superseded by the entries above where they differ:

- **Decided** — The signal save is the commit point of ingest. Structure:

  ```ts
  let saved = opts?.force ? null : (await getSignalByMessageId(accountId, compositeMailMessageId)).value;
  if (!saved) saved = await ingestAndSave(...);          // everything up to and including saveSignal
  return continueProcessingInboundSignal(saved, ...);                 // dispatches on saved.status; safe to repeat
  ```

- **Decided** — Remove the `receiveCount > 1` branch, the `!existing.threadId` guard (current bug: every redelivery of a blocked/quarantined signal fails for 14 days), and the first-delivery dedup skip. A duplicate delivery re-runs only the post-save steps.
- **Decided** — Post-save steps read only persisted state (the saved signal, the thread loaded by `saved.threadId`, the account re-read for `billingPlan`). Never in-memory ingest variables.
- **Decided** — `continueProcessingInboundSignal` dispatches on `saved.status`: `active` → `completeActiveSignal`; `block_*`/`report_violation` → `completeBlockedSignal`; `quarantine_*` → `completeQuarantinedSignal`. First attempt and redelivery call the same method.
- **Decided (user)** — An email is counted once. The stats key is `${compositeMailMessageId}#incoming` for every delivery and reprocess, so a quarantine approval does not add an `allowed` count to the `quarantined` one (within the same day's stats item; dedup is per day). Done.
- **Decided** — Duplicate global-reputation increments and duplicate quarantine notifications on redelivery are acceptable (rare); no dedupe.
- **Decided** — Quarantine approval (`reprocessSignal`, `force: true`) never reaches the resume path; unchanged.
- **Decided (user)** — `verifiedDkimDomains` is stored on the signal (`InboundEmailSignalData.verifiedDkimDomains`) so the bounce decision in `continueProcessingInboundSignal` runs the same on a redelivery as on the first delivery (it cannot be recomputed from stored headers: DKIM needs the raw body and exact header bytes, and the sanitizer runs only on the original email). Built as part of `inbound-sender-bounce`.

## 2. Calendar event storage

### Problem

`processCalendarAttachment` and `post-approval-handler.ts` mint `generateId("sgn-")` per run, while the row is keyed per event (`cal-{organizer}-{uid}[-{recurrenceId}]`, `sk = "#"`). Each run overwrites the one row with a new `id`, `createdAt`, `threadId`; schedules and the `.ics` copy are keyed on the new random id. The read side (`collapseCalendarSignals`) was designed for many calendar event signals generated from the incoming signals per event, so in production it never sees a prior calendar event signal generated from the incoming signal (no diff, no `cancelledAt`). An update matched to a different thread moves the event off the original thread.

### Decided layout

```
pk = ACCT#{accountId}#SIG#{eventLookupId}
     eventLookupId = "sgn-" + base58(sha256(from \0 organizer \0 veventUid \0 recurrenceId ?? "")) + checkChars
sk = {sequence, zero-padded to 6}#{method}      // one immutable calendar event signal generated from the incoming signal per (sequence, method)
```

- `from` = header `From:` address (`parsed.from.address`, lowercased) — the same sender the sender policies and DMARC use. Not the envelope sender (per-message VERP for Google/Microsoft invites).
- `\0` separators are required: streamed `hash.update()` calls concatenate, so field boundaries would otherwise collide (verified with an executed test, then removed).
- `recurrenceId` is in the PK: a RECURRENCE-ID exception is its own event (own RSVP, own reminders).
- `method` is in the SK: a CANCEL may share a sequence with the REQUEST it cancels.
- `sk` is derived in `signalItem` from `data.sequence` / `data.method`; no new field on `Signal`.
- `eventLookupId` uses the `sgn-` prefix with check chars (passes `validateId`). Calendar events are signals.
- The calendar event signal generated from the incoming signal keeps `id` = `generateId("sgn-")` (UUIDv7), so `gsi1sk = id` keeps thread time ordering. Hash-derived ids are rejected because they break that ordering; DynamoDB cannot sort the thread by `createdAt`.
- Writing a calendar event signal generated from the incoming signal: `PutItem` with `attribute_not_exists(pk)`; `ConditionalCheckFailed` = already stored = success (retry is a no-op).
- **Decided (replaces "no event head item" and the RSVP carry-over) — the meeting's RSVP is its own item** in the meeting's partition (sort key below), holding only the RSVP. `setCalendarEventRsvp` writes only that item; calendar event signals never carry `rsvpResponse`; readers read the RSVP item. The RSVP item is a calendar event signal (`type: "calendar_event"`) with `data.method = "RSVP"`, same `signalLookupId` as the meeting's other calendar event signals and its own `id`; it is returned by `listCalendarEventSignals`. It carries `sesMessageId` and `gsi3pk` (the RSVP reply is sent from it); an inbound DSN matching that `gsi3pk` resolves to the RSVP item, and the handler uses its `signalLookupId` to load the rest of the meeting. `CalendarEventData` becomes a union discriminated by `method`: `CalendarMeetingData` (`REQUEST` / `CANCEL` / `PUBLISH`, today's fields) | `CalendarRsvpData` (`{ method: "RSVP"; veventUid; recurrenceId?; rsvpResponse; sesMessageId? }`), so every reader must narrow on `method`. The RSVP item's `threadId` is the winner's thread at RSVP time, and it is written to gsi1 like every other signal (test required), so `findSignalByEmailMessageId` finds it. An RSVP answers one calendar event signal: the winner when the user answered. There is one RSVP item per answered calendar event signal (a meeting can have many). `rsvpResponse` exists only on the RSVP item (`CalendarRsvpData`); it is removed from the meeting type (`CalendarMeetingData`) and never copied onto a calendar event signal. Every reader gets the RSVP from the RSVP item; the API still returns it on the calendar card so the UI is unchanged. The RSVP item's sort key is `{sequence zero-padded to 6}#{METHOD}#RSVP` (no DTSTAMP): an RSVP answers a sequence, so a same-sequence update (RFC 5546 §3.2.2.2: "an update of the event details, but not a rescheduling") keeps it, and only a new SEQUENCE asks again. Readers look it up by key from the winner (`GetItem`/`BatchGetItem`, or find it in `listCalendarEventSignals`). A REQUEST with a new SEQUENCE after the RSVP is unanswered: the card asks again and its RSVP reminder fires. Nothing is carried from one calendar event signal to the next, so there is no read-then-write to interleave with an RSVP. Sort keys: a calendar event signal is `{sequence zero-padded to 6}#{METHOD}#~`; the RSVP to it is `{sequence zero-padded to 6}#{METHOD}#RSVP`, so the RSVP sorts directly before the calendar event signal it answers (DynamoDB compares sort keys by UTF-8 bytes; `R` 0x52 < `~` 0x7E).

### Decided — methods

- Handled methods: `REQUEST`, `CANCEL`, `PUBLISH` (also the default when `METHOD` is absent), and our own `RSVP`. Every other method — `REPLY`, `COUNTER`, `ADD`, `REFRESH`, `DECLINECOUNTER`, or anything else — is not stored and logs TRACK with the method in the title. This removes today's merge of REPLY/COUNTER attendee `partstat` into a REQUEST in the same `.ics` (`REPLY_LIKE_METHODS`, `ics-parser.ts`).

### Decided — writing a calendar event signal whose sort key already exists

- Two messages with the same SEQUENCE and METHOD share a sort key. On write, keep whichever has the later `DTSTAMP`; if only one has a `DTSTAMP`, keep that one; if neither does, or they are equal, keep the stored one (a redelivery). Implemented as one conditional `PutItem`: `attribute_not_exists(pk) OR attribute_not_exists(#data.dtstamp) OR #data.dtstamp < :dtstamp` when the new message has a `DTSTAMP`, `attribute_not_exists(pk)` when it has none; `ConditionalCheckFailed` = the stored one is kept = success. This replaces the 995e2d5 behaviour, where a same-sequence REQUEST with a later `DTSTAMP` was silently dropped. This removes the case where an RSVP recorded between `saveCalendarEventSignal`'s read and write was missing from the new winner (and the reverse, an RSVP written onto an item that had just stopped being the winner).
- **Decided — no legacy data.** No calendar invites or RSVPs exist in production, so there is no migration, backfill, or read fallback for old-shape `cal-…` / `sk = "#"` rows, and no compatibility for pre-existing RSVP reminder schedules.

### Decided — RSVP behaviour carries through unchanged

- Collapse (`collapseCalendarSignals`), grouping, winner selection, `cancelledAt`, `previousValues`, display: unchanged.
- RSVP still recorded on the winner. `setCalendarEventRsvp` callers pass `winnerSignal` (key needs its sk) instead of `winnerSignal.signalLookupId`.
- `gsi3pk` stays on the calendar event signal generated from the incoming signal that recorded the RSVP; inbound DSN handling only checks `type === "calendar_event"`.

### Decided — RSVP reminders

- Superseded by "calendar schedules" below.
- The RSVP route's `deleteFollowup` becomes an optimisation, not a correctness requirement.

### Decided — calendar schedules (day-of reminder and RSVP reminder)

- Purpose: both schedules serve the calendar event (the meeting), not one calendar event signal. The day-of reminder notifies on the morning of the winner's start date; the RSVP reminder prompts 24 hours before a `REQUEST` winner starts if there is no `rsvpResponse`.
- Every calendar event signal generated from the incoming signal creates its own day-of reminder and RSVP reminder. A moved meeting is never rescheduled in place and a CANCEL deletes nothing; the old schedules fire and are dropped by the fire-time check.
- Fire-time check: the handler loads all calendar event signals of the calendar event, runs `collapseCalendarSignals`, and acts only if the calendar event signal the schedule was created for is the winner, the winner is not cancelled, and (RSVP reminder) the winner has no `rsvpResponse`. Otherwise drop with a specific log code.
- Schedule name: `{accountId}.{base64url(sha256(signalLookupId \0 sk \0 purpose))}` (17 + 1 + 43 = 61 characters), from the calendar event signal's `signalLookupId` (the event lookup id) and `sk` (`{sequence zero-padded to 6}#{method}`). Both are deterministic, so a redelivery rebuilds the same name and `createSchedule` updates it in place (`ConflictException` → `UpdateScheduleCommand`). The calendar event signal's `id` is not used: it is regenerated on every delivery.

- Which calendar event signals create schedules: the day-of reminder for `REQUEST` and `PUBLISH` (a future `startTime` is required); the RSVP reminder for `REQUEST` only. `CANCEL` creates none: a CANCEL is only ever the winner of a cancelled meeting, so the fire-time check would always drop it. `REPLY`/`COUNTER` never become calendar event signals (`REPLY_LIKE_METHODS`, `ics-parser.ts`).

- The day-of reminder gets its own SQS message type (`calendar_day_of_reminder` in `SQS_MESSAGE_TYPES`) and its own handler running the same winner check. Today it is sent as `signal_followup` to `FollowupHandler`, which discards it because the calendar path never sets `thread.followupAt`, so it never notifies.

### Decided — winner tie-break for the same sequence

- `collapseCalendarSignals` orders a calendar event's calendar event signals by `sequence`, then by `DTSTAMP` (RFC 5546 §2.1.5 rule 4: same UID, RECURRENCE-ID and SEQUENCE → latest DTSTAMP wins), then a `CANCEL` wins when `DTSTAMP` is missing or equal, then `createdAt`. Replaces today's `sequence` → `createdAt` order, where a REQUEST delivered after a same-sequence CANCEL wrongly un-cancels the meeting.
- The ICS parser keeps `DTSTAMP` as `CalendarEventData.dtstamp` (today it is discarded).

### Decided — calendar attachments that fail to parse

- The user is never told that a calendar attachment failed to parse. `calendar-proxy` Requirement 18 is wrong and is struck; the `calendar_invite_invalid` signal type is deleted (backend `SIGNAL_TYPES`, API schema, `signal-transforms.ts`, site `SystemAlertCard.vue` / `signal-guards.ts` / `types/server.ts`).
- A calendar attachment that fails to parse stays in the email signal's `data.attachments` (the API already hides every `.ics`, `toApiAttachments`). It is never forwarded: the calendar forward sends an `.ics` built from each calendar event signal (`buildForwardIcs`), and a failed parse creates none, so the side effect exits at `processor.side_effect.calendar_forward_no_signal`. SR-16 may still appear in `matchedRules`; that is accepted.
- Logging: every expected parser failure (today's `IcsParseError` reasons) logs WARN; any unexpected failure (a throw from `contentStore.getContent` or the parser) logs ERROR and stays fatal (D5). The log title names the failure type; the context carries the full details (signal, thread, attachment, failure). `IcsParseError.reason` (free text) becomes an explicit error type, one value per failure (`018-ARCH` §Error type precision). **Implemented** (`6aa0008`, site `7674ed0`): `IcsParseError { kind: "ics_parse_error"; type: IcsParseErrorType; message }` with `file_too_large | malformed_ical | no_vevent | excessive_nesting | vtimezone_bomb | parse_timeout | parsed_data_too_large`; a failed attachment read is `CalendarAttachmentReadError` (ERROR `processor.calendar.attachment_read_failed`, fatal).

### Decided — forwarding every calendar event signal of an email

- Today one side-effect SQS message per email signal loads one calendar event signal (`getLinkedCalendarSignal` → `signals.find(...)`), so an email with several calendar event signals forwards only the first.
- `getLinkedCalendarSignal` becomes `listLinkedCalendarSignals` (all calendar event signals with `data.linkedSignalId` = the email signal id), and `processSideEffect` calls `forwardInvite` once per calendar event signal. Any failed send fails the message; a retry re-sends the ones that already succeeded (accepted).

### Decided — other calendar items

- Same changes apply to `post-approval-handler.ts`; unify the `.ics` S3 prefix (`content/accounts/…` vs `accounts/…` today).
- Fix the stale doc on `buildCalendarSignalLookupId` ("distinct SKs").

### Decided — tests first

TDD suite written as correct behaviour before any change: multiple emails for one event, different senders reusing a UID, multiple sequences and methods, CANCEL, reinstatement after CANCEL, same-sequence CANCEL, RECURRENCE-ID exceptions, RSVP recording and carry-over, reminders (winner / superseded / cancelled / answered / cross-thread), retries, cross-thread updates.

### Open (queued)


- CANCEL does not delete pending schedules.
- `post-approval-handler.ts` saves calendar rows without `retentionDuration` (no ttl).
- Another sender reusing a UID on the same thread still merges in `collapseCalendarSignals`. A meeting whose emails land on different threads is treated as different meetings; not solved here.

### Decided — a meeting is `veventUid` + `recurrenceId`

- Every place that identifies a meeting uses `calendarMeetingKey(veventUid, recurrenceId)`: collapse, the RSVP route, the inbound REPLY (its RECURRENCE-ID, not covered by the HMAC; the master and occurrences share one proxy UID). The REPLY `.ics` carries RECURRENCE-ID. Done: `59d9b1e`, `7c70f5f`, `4385504`, `00b9375`.
- Logs carry the full calendar event (or RSVP data); otherwise every parameter in context. Done: `74456a8`.

### Decided — forwarding the original iCalendar values

- PRODID = `-//${PRODUCT_NAME}//Calendar Proxy ${BUILD_VERSION.releaseDate}//EN`; VERSION stays `2.0` (the iCalendar version). `BUILD_VERSION` is the site's `VERSION_INFO` shape, written by esbuild `define`, and is on every log entry. Done: `68e1546`, `2e374b6`, `dd436d0`.
- `CalendarMeetingData.original = { vevent: OriginalVevent; vcalendar: OriginalVcalendar; vtimezones: OriginalVtimezone[] }`: typed nested objects, never untyped arrays. Times are `IcalTime { value, tzid? }`; the value's format carries DATE vs DATE-TIME vs UTC. `startTime`/`endTime` stay UTC for our own use.
- Forwarded: DTSTART/DTEND with TZID or DATE, DURATION, RRULE, RECURRENCE-ID, EXDATE, RDATE, URL, TRANSP, CREATED, LAST-MODIFIED, CLASS, PRIORITY, CATEGORIES, GEO, RESOURCES, CONTACT, COMMENT, tracked X- properties, VCALENDAR X-WR-*, VTIMEZONE.
- Ignored with reason: PRODID/VERSION (describe the producer), CALSCALE (GREGORIAN only), EXRULE (removed from RFC 5545), ATTACH (outside URL sanitizing; the email carries attachments), RELATED-TO (other UIDs, replaced by our proxy UID), REQUEST-STATUS (REPLY only), VALARM (organizer must not set alarms on the user's devices), non-VEVENT properties of ical.js's list.
- `keyof OriginalVevent` is the tracked set, mapped to iCalendar names by `VEVENT_PROPERTY_NAMES`; a test compares tracked + read-elsewhere + ignored against `ICAL.design.icalendar.property`.
- Any property on VCALENDAR, VEVENT or VTIMEZONE not tracked or ignored, X- included, logs WARN `ics_parser.untracked_property` with `levelThreshold: 20`, and is not forwarded.
- Done: `3603f7b` (read + WARN), `b3649cb` (forward), `8fa0fe2` (REPLY RECURRENCE-ID keeps TZID/DATE).
- The forward is a rewrite/redirect, not a mask: it exists so the user's calendar never replies to the organizer. ORGANIZER and ATTENDEE are forwarded with every parameter as sent (SENT-BY, PARTSTAT included); only the ORGANIZER address (→ proxy) and the user's ATTENDEE address (alias → forwarding address) change. CN falls back to the organizer name when absent.
- Attendees (`attendeesForUser`, applied at parse time so the card matches the forward): more than 20 → only the user's line; the user is always listed (added with no parameters when missing; found among any number of attendees); on a CANCEL the user's line never carries RSVP=TRUE. The UI's `rsvpable` is already false for a cancelled winner. Done: `3d89831`.
- Thread signals endpoint (problem #2): every page is the newest 100 (the client's `limit` is ignored; the cursor still loads older pages, each collapsed on its own). A page with more than 80 signals logs TRACK `api.thread.many_signals`. Thread signals sort by our creation time (UUIDv7 id), not by the organizer's order.
- Stored `calendar_response` items (type removed in 896973b) are omitted without the TRACK. Done: `c2a22d5`.
- Every X- parameter on every VEVENT and VCALENDAR property is forwarded (`veventXParameters`/`vcalendarXParameters`, no WARN); every untracked X- property is forwarded as sent (`veventXProperties`/`vcalendarXProperties`). Done: `a99ca53`.
- Nothing X- (property or parameter, anywhere) ever logs the untracked WARN; only standard properties we do not account for do. Done: `bdd8289`.
- Every tracked property is an `IcalLine<T> { value, xParameters? }`; a property RFC 5545 allows more than once (RRULE, EXDATE, RDATE, CATEGORIES, RESOURCES, CONTACT, COMMENT, TZNAME, …) is an array with one entry per line. Untracked X- properties live as `xProperties` on VCALENDAR, VEVENT, VTIMEZONE and each STANDARD/DAYLIGHT rule; X- parameters of properties stored in their own `CalendarMeetingData` field are `vevent.otherXParameters`. All of it is forwarded unchanged.

## 3. Sanitizer assets and resources

- **Decided (user)** — The resource upsert stays after `saveSignal`. It is not the most critical step: a failure logs ERROR `processor.resource_save_failed` and continues, with no retry. A redelivery that resumes past the signal save does not re-run it.
- **Decided** — Assets are not persisted on the signal.
- **Decided** — When assets were extracted but no resource was derived, log TRACK `processor.assets_without_resource`. Title states the exact reason (`workflow "X" never produces a resource` / `workflow "X" is missing <fields>`). Context: signal, thread, msg, receiveCount, opts, workflow, workflowData, missing fields, assets with `rawValue` redacted (scheme/prefix + length + sha256) — a 2FA QR `rawValue` is the TOTP secret. `deriveResourceInfo` returns the missing reason instead of bare `null`. Done: `deriveResourceInfo` returns `Result<ResourceInfo | null, MissingResourceFieldsError>`. A workflow with no resource (including a `notice` with no required action) is `ok(null)`, not an error; only a resource workflow missing fields is `err`. Titles: `workflow "X" produces no resource for this email` / `workflow "X" is missing <fields>`.

## 4. Existing problems found by the characterization suite

1. **Decided** — Post-classify sender block (`:1526-1552`) is unreachable: same condition as the pre-classify block (`:1270`), which returns first; `effectiveAliasSenderConfig` is a `const`. It was orphaned when the fast path was added in `a727baa`. **Delete it.** The pre-classify fast path stays (no Bedrock classify/embed, no thread matching for explicitly blocked senders) but builds its signal with `buildSignal` instead of the hand-built literal, passing the placeholder classification it uses today (`workflow: "notice"`, `noticeType: "other"`, empty summary/tags/actions) and `gsi3pk`. Gains `htmlBody` (+ truncation), `unsubscribe`, `replyTo`, `sentAt`, `inlineImages`, link de-duplication, and `threadId: null`. Rules never run for an explicitly blocked sender (sender policy beats rules) — unchanged. Done.
2. **Decided** — A matched thread's stale `system:sender:untrusted` label quarantines/blocks an explicitly allowed sender (the label is never removed; the unknown-sender fallback at `:1614` reads `thread.labels`). Trust is per sender/message, not per thread. Changes:
   1. `system:sender:untrusted` is computed from **this message's** sender trust and put on `signal.labels`; it is still merged into `thread.labels` for display.
   2. Add `labels` to `RuleSignalContext` / `toRuleSignalContext` (the allowlist has no labels today).
   3. SR-01 checks `signal.labels` instead of `thread.labels` (its `conversation` + `isMatchedThread` conditions unchanged).
   4. **Struck (not requested).** Writing the `allow_all` sender record before rules run was never asked for. Kept as is: under `allow_all` an `allow` sender record is written only when the email reaches the inbox. A sender whose email a rule quarantined or blocked is not approved, because under `allow_all` the record changes nothing for this email; it would only list the sender as approved and keep them approved after a later switch off `allow_all`, and their email was not delivered. Approving such a quarantined email writes no sender record either. Pinned by tests in `process-inbound.characterization.spec.ts` and `quarantine-cascade.spec.ts`.
   5. The unknown-sender fallback reads no label. Principle: **if the sender is approved, the alias and account policy do not matter.**

      ```ts
      const senderApproved = senderConfig?.policy === "allow" || outcome.approveSender;
      if (!hasStatusOutcome && !opts?.skipAllMatchedRuleStatusActions && !senderApproved) { /* policy switch unchanged; allow_all case unreachable */ }
      ```

      Fixes the inconsistency where `approve_sender` overrode a policy quarantine but not a policy block.
   6. **Rule outcomes are never persisted to the stored sender config.** `approve_sender` becomes per-message (exempts this message from the unknown-sender policy, stores nothing).
   - Unchanged: rule-set statuses still apply to approved senders; `approve_sender` still overrides rule-set quarantine (existing `outcome.quarantine && !outcome.approveSender` check); explicitly blocked senders never reach this code. Existing `allow` records written by past rule matches stay.
   - User rules checking `thread.labels` for this label keep working but see accumulated thread history.
   - Done (1, 2, 3, 5): `d60534b`. 4 struck. 6 replaced by 4.6.2 (`approve_signal`).
3. **Decided** — A `set_urgency` rule never updates a matched thread's urgency. Deliberate since `b881f91` ("existing arcs are never mutated for urgency; arc.urgency is user-settable via the API after creation"), but the active side-effect notify (`:724`) uses `thread.urgency`, so a rule's urgency has no effect on the push for a message on a matched thread, while the quarantine notify (`:1680`) uses the rule's urgency. Changes:
   1. **Escalate upward only.** When a rule set an urgency (`outcome.urgency`) that ranks higher than the matched thread's (`thread.urgency ?? "normal"`), raise the thread to it. Never lower it; an urgency inherited from the thread (no rule) never changes it. Rank: `critical > high > normal > low > silent`. The existing matched-thread field delta (`fields.urgency` when it differs) carries the write.
   2. **Active notify uses the signal's urgency.** `processSideEffect` notifies with `signal.data.urgency ?? "normal"` (already `rule ?? thread ?? "normal"`), matching the quarantine path.
   - Done (1, 2). Pinned by `process-inbound.characterization.spec.ts` (set_urgency on a matched thread; `processSideEffect — notify`) and `device-notifier.integration.spec.ts`.
4. **Decided** — `threadId: null` (rule/fallback block and quarantine paths via `buildSignal`) vs absent (spoof block, `deliverability` signals). No functional effect today: `signalItem` partitions on truthiness and every reader uses truthiness or `!= null`. Principle: **`null` means "no value" and is written explicitly — prefer `null` over absent everywhere.** Changes:
   1. `Signal.threadId` becomes required `string | null` (`types/index.ts:595`) so the compiler rejects any path that omits it.
   2. The spoof block (`:1107`) and `deliverability` signals (`bounce-handler.ts`) set `threadId: null`. `buildSignal` already does; its comment stays.
   3. Hydration on read normalizes a stored row with no `threadId` attribute to `threadId: null`.
   4. API responses (`signal-transforms.ts:189`) and webhook payloads (`webhook.ts:26`) already emit `null` — unchanged.
   5. API PATCH endpoints: `null` means "clear this field".
   Done (1–3): `threadId: string | null` is required; the spoof block, the pre-classify block, `buildSignal` and `deliverability` signals write it; `hydrateSignal` reads a missing attribute as `null`. 5 is not yet applied.
5. **Decided (found while reviewing 2)** — An `archive` rule lets an unapproved sender through: `archive` counts as a status outcome (`hasStatusOutcome`), so the unknown-sender fallback is skipped and the signal is saved active on an archived thread (embedded, side effects run). Only user rules archive; no system rule does. Principle: **only mail that would become active may be archived; blocked or quarantined mail is never archived — the user deals with it first.** Changes:
   1. `deriveOutcome`: `archive` no longer takes the first-status-wins slot. It sets `outcome.archive` independently, so a later block/quarantine rule still applies.
   2. The fallback gate counts only block/quarantine: `hasStatusOutcome = outcome.blockDisposition !== null || outcome.quarantine`. An unapproved sender gets the policy even when an archive rule matched.
   3. `outcome.archive` is applied only on the active path (thread `status: "archived"`), as today; the block/quarantine branches ignore it.
   4. Quarantine approval (`skipAllMatchedRuleStatusActions`) still clears `archive` — approval surfaces the message (unchanged).
   5. `applyRules`: an earlier archive rule no longer counts as "status already set", so a later rule whose only action is a block/quarantine is kept in `matchedRules` and applies.
   - Done (1–5). Pinned by `process-inbound.characterization.spec.ts` "an archive rule never lets an unapproved sender through".
6. **Decided (user)** — One rule action list. Every action is valid for system rules, user rules, the API and the site, and every place reuses `RULE_ACTION_TYPES` (backend `src/types/index.ts`, site copy in `src/types/server.ts`). Changes are additions of missing entries or migrations of wrong ones; nothing is removed.
   1. **`pong` is not a rule action.** No rule has used it since `01c9a19` removed SR-15 and the action type; `shouldPong` in `processSideEffect` decides a pong. The site's `pong` entries (`RuleActionType`, `ACTION_META`, `ACTION_LABELS`, `ACTION_COLORS`, the `rule_user_4` mock) are stale and are migrated away. Pinned by `tests/api/rule-action-pong.spec.ts`.
   2. **`approve_signal` (new).** Exempts only this email from the unknown-sender policy and stores nothing. SR-01 uses `approve_signal`. `approve_sender` keeps writing the `allow` sender record. Replaces 4.2 part 6.
   3. **Quarantine allow is explicit (user).** `QuarantineResponse.status` accepts `allow_sender` (write the `allow` sender record for the alias, release matching quarantined siblings) and `allow_signal` (release only this signal, no sender record, no siblings). `active` stays accepted and means `allow_sender`, so a deployed site keeps working. No extra request property. The site sends `allow_sender` from **Allow Sender** and `allow_signal` from **Allow This Email**.
   - Done: backend API schemas reuse `RULE_ACTION_TYPES` (`a10cacf`); site tables keyed on `RULE_ACTION_TYPES` (site `98c2dca`); `approve_signal` (`2f5cca2`, site `49e9307`); quarantine allow (`bbfae06`, site `5937a89`).

## 5. Refactor plan

- **Decided** — Calendar processing stays after `saveSignal`. Principle: **every post-save step is idempotent**, which is why "signal already exists" short-circuits ingest on redelivery. `completeActiveSignal` recomputes the calendar extraction from the persisted `signal.data.attachments` (not the in-memory `calendarExtraction`) and writes the calendar event signals generated from the incoming signals and their schedules (idempotent after 2/6a).
- **Decided** — `matchedRules` is immutable after rule evaluation. **Delete the `forwardCalendarInvite` injection** in `processCalendarAttachment` (`:2016`, `:2120-2129`, `hasCalendarForward`; id "SR-19" does not exist). It is a leftover from when the forwarding rule matched on the `system:calendar` thread label, which is applied after rules run. Since `3183409` the rule is SR-16 (`signal.hasCalendarInvite`, computed from the message's attachments), which matches on every message carrying an invite, including a thread's first. Forwarding then comes only from rules that actually matched; a user who disabled SR-16 no longer gets invites forwarded anyway. Known difference: SR-16 matches any `.ics`/`text/calendar` attachment, so an unparseable invite still dispatches the forward, which logs `processor.side_effect.calendar_forward_no_signal` (same as today when SR-16 matches).
- **Post-save failure policy** — which post-save steps return `err` to force a top-level retry. Any uncaught throw is already fatal (the `processInbound` wrapper converts it to `err`). Decided one step at a time:
  - **D1 Stats increments — Decided: log and continue.** All paths (active, blocked, quarantined, spoof) plus the `totalAliases` stat. A lost increment is a useless state, not worth holding the message.
  - **D2 Global reputation (blocked, quarantined) — Decided: log and continue.** Warn on failure, as today; duplicates on redelivery accepted.
  - **D3 S3 retention (active) — Decided: log and continue, not retried.** Rationale is documented on `attemptS3Retention`: the `retention-tier` tag only shortens an object's life, so a miss over-retains and never loses data. **Exception:** `copyToSaved` (Premium/Internal/Enterprise) increases retention — a missed copy leaves the email only under `emails/`, which expires at 1825 days (`storage.tf`), with nothing retrying it. The failure log carries `billingPlan` and the `retention` config. A failed copy-to-saved logs **ERROR** titled `[ACTION REQUIRED]` (names the key and the 1825-day deadline); the tag path stays WARN. Implemented and tested (`process-inbound.characterization.spec.ts`).
  - **D4 Quarantine notify — Decided: log WARN and continue.** A returned error (was TRACK) and a throw (was ERROR) both log WARN now, codes unchanged (`processor.quarantine.notify_failed` / `notify_error`), with urgency, msg, receiveCount and opts in the context. The item is still in the quarantine queue; only the push is lost. Duplicate pushes on redelivery accepted. Implemented and tested.
  - **D5 Calendar S3 access.** **The `.ics` copy write is deleted** (`saveIcsContentAsCalendar` and both write sites). Spec requirement: store the raw `.ics` on the calendar signal "(S3 key reference)" (calendar-proxy requirement 5), but the key held the random signal id and no record stored it, so nothing could read it; the original `.ics` is already the email signal's attachment and in the raw email; the calendar forward is rebuilt from `CalendarData`, never from either copy. In processing it was the only uncaught call after the signal save (a failure lost the calendar work); in the post-approval handler a failed write `continue`d past the forward and the event save. Calendar-proxy spec text amended. **Remaining D5 item: the `.ics` extraction read (`CalendarExtractor` → `contentStore.getContent`) — Decided: stays fatal.** For an invite message the attachment is the point of the signal; failing to read it must retry, not silently drop the calendar work.
  - **Found while tracing D5 — Decided: deleted.** `handlePostApprovalCalendar` was never called from `src/`; only tests called it. It was the hand-built approval flow's calendar step (calendar-proxy requirement 16: approving a sender also delivers their pending invite). `d269aef` (2026-09-22) replaced that flow with `reprocessSignal` (full pipeline replay), which creates the calendar rows, label, schedules and (via SR-16) the forward, but left the handler, its `PostApprovalCalendarHandlerDeps` plumbing (`composite-root` → `app.ts` → `ThreadsApi`) and its tests. **Deleted** the handler, its spec, the deps plumbing, and its scenario test. Replaced by two unit tests (an HTTP integration test was tried and rejected as too heavy): (a) `process-inbound.characterization.spec.ts` "approving a quarantined invite creates the calendar event on the new thread and forwards the invite to the user's calendar" — `reprocessSignal` with both pieces mocked and asserted in one test: calendar event saved on the new thread with `system:calendar`, then the dispatched side effect reaches `calendarForwarder.forwardInvite`, no notify; (b) `system-rule-calendar-forward.spec.ts` — real SR-16 matches `.ics` by mime type and by filename, not other attachments. Mutation-checked (forward action check broken; label broken). **Step 6c shrinks accordingly:** no post-approval handler to update.
  - **D6 Calendar rows (`calendar_event` calendar event signal generated from the incoming signal; `calendar_invite_invalid` since deleted) — Decided: fatal, with a WARN.** A failed write logs WARN (`system_signal.write_failed`, `type` = row type) and fails the message so SQS retries. The retry-resume path now re-runs calendar processing from the persisted `signal.data.attachments` (it used to skip it, so a failed write was never repaired). Tested: both write failures, plus a two-delivery test where delivery 1 fails the calendar write and delivery 2 writes the event and dispatches. **Known gap until 6a/6b:** ids and schedule names are still random, so a retry after a *successful* calendar write (e.g. Aurora failing later) re-creates the row with a new id and orphans its schedules; deterministic ids/schedules make that retry idempotent.
  - **D7 Calendar schedules (day-of, RSVP reminder) — Decided: log WARN and continue, no retry.** Reminders are non-critical; the WARN carries the scheduler error, `calendarSignalId` and `fireAt` so the cause is visible (`processor.calendar.schedule_failed` / `rsvp_schedule_failed`). Level changed from ERROR to WARN; pinned by a test for both schedules (the other schedule is still attempted, the message completes and dispatches).
  - **D8 Aurora upsert — Decided: every failure is fatal and retried; the level says who must act.** A failed upsert fails the message, nothing dispatches, and the retry-resume path re-runs the upsert (tested end to end: delivery 1 fails, delivery 2 upserts and dispatches). Aurora calls return explicit error types: `AuroraSchemaMismatchError` (`kind: aurora_schema_mismatch`) or `AuroraError` with `type: AuroraErrorType`; nothing labels an error transient. The processor switches on them in `logAuroraUpsertFailure`: WARN for `statement_timeout`, `throttled`, `service_unavailable`, `connection_lost`, `cluster_resuming`; ERROR for `aurora_schema_mismatch`, `request_rejected`, `unrecognized`, and a cluster missing from the registry (`db_error`). `withRetry` keeps its inline-retry decision internal; exhausted retries log WARN.
  - **D9 Side-effect dispatch — Decided: stays fatal, ERROR, retried.** A failed SQS send fails the message (`processor.side_effect_dispatch_failed`, ERROR) and the retry-resume path re-sends it. Already the behavior and pinned by tests on both the first-delivery and redelivery paths. Side-effect handler idempotency on a re-sent dispatch is not verified.
  - **D10 Bounce enqueue — Decided earlier: log ERROR, not fatal.**
- **Open** — Commit order (proposed: 4.4 → 4.1 → 4.2+4.5 → 4.3 → 3 → 2 (6a/6b/6c) → 1 → bounce spec).
