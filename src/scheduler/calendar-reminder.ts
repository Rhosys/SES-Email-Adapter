/** Hours before event start to fire the RSVP reminder. */
export const RSVP_REMINDER_HOURS_BEFORE = 24;

/** Why a calendar reminder schedule exists; also its SQS message type and its notification reason. */
export type CalendarReminderPurpose = "rsvp_reminder" | "calendar_day_of_reminder";

/**
 * Sent by a calendar reminder schedule. Names the calendar event signal the schedule was created
 * for by its DynamoDB keys, never its `id`: a redelivery regenerates the `id`, the keys stay.
 */
export interface CalendarReminderMessage {
  sqsMessageAttributeMessageType: CalendarReminderPurpose;
  accountId: string;
  threadId: string;
  signalLookupId: string;
  sortKey: string;
}
