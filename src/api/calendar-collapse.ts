/**
 * Read-time collapse of a thread's calendar_event signals into one card per event.
 *
 * A single real-world event produces multiple stored calendar_event signals over its
 * lifetime: the original invite (METHOD:REQUEST, SEQUENCE 0), zero or more updates
 * (METHOD:REQUEST, SEQUENCE > 0), and possibly a cancellation (METHOD:CANCEL). They all
 * share a veventUid and recurrenceId. The client should see ONE card that reflects the latest state, with
 * a cancellation badge or previous->current diff as appropriate — never one card per
 * stored signal.
 *
 * This module is a pure function over the internal signals (which still carry method /
 * sequence / status / veventUid). The API transform layer strips those fields, so the
 * derivation must happen here, before toApiSignal, and the result is attached to the
 * winning signal's API DTO by the caller.
 */
import type { Signal } from "../types/index.js";
import type { CalendarMeetingData } from "../types/calendar.js";
import { calendarMeetingKey } from "../processor/calendar/signal-lookup.js";

// The changed-field snapshot the client renders as "previous -> current" arrows. Only the
// fields that actually differ from the prior invite are present. `changedAt` is when the
// updating invite arrived (the winning signal's createdAt).
export interface CalendarPreviousValues {
  changedAt: string;
  title?: string;
  description?: string;
  startTime?: string;
  endTime?: string;
  location?: string;
}

// Fields the client displays and therefore diffs across an update. organizer/attendees are
// deliberately excluded — an organizer change is effectively a new event, and attendee
// churn is noise for a "what changed" summary.
const DIFFED_FIELDS = ["title", "description", "startTime", "endTime", "location"] as const;

export interface CalendarEnrichment {
  cancelledAt?: string;
  previousValues?: CalendarPreviousValues;
  // Whether the collapsed (latest) state of this event solicits an RSVP from the user.
  // True only when the winning signal is a scheduling REQUEST carrying an ORGANIZER to
  // reply to, and the invite asked our alias to respond (rsvpRequested). A PUBLISH (informational), a CANCEL (withdrawn), a REPLY/COUNTER, or a
  // REQUEST with no organizer are all non-rsvpable. This is the single authoritative
  // eligibility signal the client renders its RSVP control from — the client never sees
  // `method` and never reasons about iTIP semantics.
  rsvpable: boolean;
}

export interface CalendarCollapseResult {
  // The signal id chosen to represent each event group (the latest snapshot). Only these
  // calendar_event signals are emitted; the rest are superseded.
  winners: Map<string, CalendarEnrichment>;
  // calendar_event signal ids that lost to a winner in their group and must be dropped.
  superseded: Set<string>;
  // An update/cancellation whose group has no earlier snapshot to diff against — the caller
  // logs a TRACK for each, since it means correlation data is missing from the loaded set.
  orphans: OrphanReport[];
}

export interface OrphanReport {
  calendarEvent: Signal<CalendarMeetingData>;
  reason: "update_without_prior" | "cancellation_without_prior";
}

// Order within an event group, latest last. RFC 5546 §2.1.5: the highest SEQUENCE wins, and the
// latest DTSTAMP breaks a SEQUENCE tie. When DTSTAMP cannot decide, a CANCEL wins: email delivery
// order is not send order, so a delayed REQUEST must not revive a meeting cancelled at the same
// sequence. createdAt (processing order) is the last resort.
function orderInGroup(a: Signal<CalendarMeetingData>, b: Signal<CalendarMeetingData>): number {
  if (a.data.sequence !== b.data.sequence) return a.data.sequence - b.data.sequence;
  if (a.data.dtstamp && b.data.dtstamp && a.data.dtstamp !== b.data.dtstamp) return a.data.dtstamp.localeCompare(b.data.dtstamp);
  const aIsCancel = a.data.method.toUpperCase() === "CANCEL";
  const bIsCancel = b.data.method.toUpperCase() === "CANCEL";
  if (aIsCancel !== bIsCancel) return aIsCancel ? 1 : -1;
  return a.createdAt.localeCompare(b.createdAt);
}

function diffPreviousValues(
  prior: CalendarMeetingData,
  current: CalendarMeetingData,
  changedAt: string,
): CalendarPreviousValues | undefined {
  const previous: CalendarPreviousValues = { changedAt };
  let changed = false;
  for (const field of DIFFED_FIELDS) {
    const priorValue = prior[field];
    if (priorValue !== undefined && priorValue !== current[field]) {
      previous[field] = priorValue;
      changed = true;
    }
  }
  return changed ? previous : undefined;
}

/**
 * Collapse the calendar_event signals of a single thread into one winner per meeting (calendarMeetingKey).
 *
 * `calendarSignals` must be exactly the thread's calendar_event signals (already filtered).
 * The caller supplies the full loaded set; anything not in a group is left untouched.
 */
export function collapseCalendarSignals(calendarSignals: Signal<CalendarMeetingData>[]): CalendarCollapseResult {
  const groups = new Map<string, Signal<CalendarMeetingData>[]>();
  for (const signal of calendarSignals) {
    const meetingKey = calendarMeetingKey(signal.data);
    const group = groups.get(meetingKey);
    if (group) {
      group.push(signal);
      continue;
    }
    groups.set(meetingKey, [signal]);
  }

  const winners = new Map<string, CalendarEnrichment>();
  const superseded = new Set<string>();
  const orphans: OrphanReport[] = [];

  for (const group of groups.values()) {
    const ordered = [...group].sort(orderInGroup);
    const winner = ordered[ordered.length - 1]!;
    const prior = ordered.length > 1 ? ordered[ordered.length - 2]! : undefined;

    for (const signal of ordered) {
      if (signal.id !== winner.id) superseded.add(signal.id);
    }

    // Cancellation is a property of the WINNER, not of "does a CANCEL exist somewhere in
    // the group". A CANCEL followed by a later REQUEST (higher SEQUENCE, or same SEQUENCE
    // with a later createdAt) reinstates the event — RFC 5546 requires SEQUENCE to increment
    // on each revision, so orderInGroup ranks the reinstating REQUEST as the winner. The
    // event is cancelled only when the latest state itself is a CANCEL. The winner keeps its
    // display fields so the client can strike them through rather than blank them.
    const winnerIsCancel = winner.data.method === "CANCEL";
    // rsvpable is the single eligibility rule: the latest state must be a scheduling REQUEST
    // with an organizer to reply to, that asked our alias to respond. A cancelled winner is a CANCEL, so it is never rsvpable.
    const enrichment: CalendarEnrichment = {
      rsvpable: winner.data.method.toUpperCase() === "REQUEST" && !!winner.data.organizer && winner.data.rsvpRequested !== false,
    };

    if (winnerIsCancel) {
      enrichment.cancelledAt = winner.createdAt;
      if (!prior) {
        orphans.push({ calendarEvent: winner, reason: "cancellation_without_prior" });
      }
    }

    // Update diff: only when the winner is an update (sequence > 0) and not a cancellation.
    // A prior snapshot in the loaded set is required to compute the diff; its absence is an
    // orphan (best-effort: emit the current values with no arrows).
    if (!winnerIsCancel && winner.data.sequence > 0) {
      if (prior) {
        const previousValues = diffPreviousValues(prior.data, winner.data, winner.createdAt);
        if (previousValues) enrichment.previousValues = previousValues;
      } else {
        orphans.push({ calendarEvent: winner, reason: "update_without_prior" });
      }
    }

    winners.set(winner.id, enrichment);
  }

  return { winners, superseded, orphans };
}
