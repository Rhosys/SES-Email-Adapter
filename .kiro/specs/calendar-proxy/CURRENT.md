# Calendar proxy — how it works now

This overrides `requirements.md`, `design.md` and `tasks.md` wherever they disagree. The decision
history is in `.kiro/specs/inbound-pipeline-restructure/decisions.md`; terms are in `glossary.md`.

## Storage

- One DynamoDB partition per meeting: `signalLookupId` = `buildCalendarSignalLookupId(from, organizer, veventUid, recurrenceId)` (not `cal-{organizer}-{veventUid}`).
- Sort key `{sequence}#{METHOD}#~` per message; a same-key message keeps the later DTSTAMP.
- Stored methods: REQUEST, CANCEL, PUBLISH. Any other METHOD is logged and dropped.
- A meeting is `calendarMeetingKey(veventUid, recurrenceId)`: a recurring master and each RECURRENCE-ID occurrence are separate meetings.
- The RSVP is its own calendar event signal (`CalendarRsvpData`, sort key `{sequence}#REQUEST#RSVP`). There is no `calendar_response` signal (stored items of that type are skipped silently) and no `calendar_invite_invalid` signal.
- `CalendarMeetingData.original` keeps the organizer's iCalendar values as sent: every tracked property as `IcalLine { value, xParameters? }` (one entry per line for properties that may repeat), untracked X- properties whole, VCALENDAR X-WR-* and every VTIMEZONE.

## Parsing

- A broken `.ics` is logged (WARN per parser rejection type) and ignored; the user is never told. A failed attachment read is ERROR and the message is retried.
- A standard property we neither store nor ignore logs WARN `ics_parser.untracked_property` (levelThreshold 20). Nothing X- ever WARNs.
- Attendees: the user is the alias the invite arrived at. More than 20 attendees → only the user's line is kept. The user is always listed (added with no parameters when missing). On a CANCEL the user's line never carries RSVP=TRUE.

## Forward

- A rewrite, not a mask: it exists so the user's calendar never replies to the organizer. Everything is forwarded as sent except the UID (proxy UID), the ORGANIZER address (proxy address) and the user's ATTENDEE address (forwarding address). Every parameter on ORGANIZER and ATTENDEE, SENT-BY and PARTSTAT included, is kept.
- Times keep their TZID or DATE; RRULE, EXDATE, RDATE, RECURRENCE-ID and the VTIMEZONEs are forwarded. CANCEL forces STATUS:CANCELLED.
- PRODID is `-//Numaeel//Calendar Proxy {releaseDate}//EN`; VERSION is 2.0.
- One forward per calendar event signal of the email.

## RSVP

- The card is the winner of the meeting's calendar event signals on the thread (sequence, then DTSTAMP, then CANCEL, then createdAt). `rsvpable` is false for a cancelled or non-REQUEST winner, and the card matches the forward.
- The RSVP route and the inbound REPLY both match the answered meeting by `calendarMeetingKey`; the REPLY's RECURRENCE-ID picks the occurrence. The REPLY sent to the organizer carries RECURRENCE-ID as the organizer sent it.
- The thread signals endpoint reads 100 signals per page and collapses within the page; more than 80 logs TRACK `api.thread.many_signals`.

## Reminders

- Each calendar event signal gets its own schedules (REQUEST: day-of and RSVP reminder; PUBLISH: day-of; CANCEL: none). At fire time the scheduled signal must still be the winner, not cancelled, not started, and (RSVP reminder) unanswered.
