// ---------------------------------------------------------------------------
// Shared calendar-attachment extraction: fetches every calendar attachment on
// a signal, parses all VEVENTs out of each, and collapses them by event
// identity into the CalendarEventData snapshots that should become
// calendar_event signals. Used by initial ingest, which quarantine approval also
// goes through (reprocessSignal replays the full pipeline).
// ---------------------------------------------------------------------------

import type { Attachment } from "../../types/index.js";
import type { Logger } from "../../logger.js";
import { IcsParser, parseIcsEvents } from "./ics-parser.js";
import type { CalendarEventRecord, CollapsedCalendarEvent, IcsParseError } from "./ics-parser.js";
import { ok, err } from "../../errors.js";
import type { Result } from "../../errors.js";

export interface ContentFetcher {
  getContent(s3Key: string): Promise<Uint8Array>;
}

export interface InvalidCalendarAttachment {
  attachment: Attachment;
  error: IcsParseError;
}

/** A calendar attachment's stored bytes could not be read. Unexpected: the attachment was written by the content sanitizer. */
export interface CalendarAttachmentReadError {
  kind: "calendar_attachment_read_failed";
  attachment: Attachment;
  message: string;
  cause: Error;
}

export interface CalendarAttachmentExtractionResult {
  validEvents: CollapsedCalendarEvent[];
  invalidAttachments: InvalidCalendarAttachment[];
}

/**
 * Fetches and parses every calendar attachment on a signal, then collapses the
 * resulting VEVENTs into one snapshot per distinct event. The content store
 * and logger are constructor collaborators — callers say "extract these
 * attachments", never how to fetch or where to log.
 */
export class CalendarExtractor {
  private readonly icsParser: IcsParser;

  constructor(
    private readonly contentStore: ContentFetcher,
    private readonly logger: Logger,
  ) {
    this.icsParser = new IcsParser(logger);
  }

  /**
   * Returns null when the signal has no calendar attachments at all — callers
   * use that to skip calendar processing entirely.
   */
  /** `aliasAddress` is the alias the email arrived at: the user, whose attendee line is always kept. */
  async extract(attachments: Attachment[], aliasAddress: string): Promise<Result<CalendarAttachmentExtractionResult | null, CalendarAttachmentReadError>> {
    const calendarAttachments = this.icsParser.findCalendarAttachments(attachments);
    if (calendarAttachments.length === 0) return ok(null);

    const records: CalendarEventRecord[] = [];
    const invalidAttachments: InvalidCalendarAttachment[] = [];

    for (const attachment of calendarAttachments) {
      this.logger.trackPoint("calendar_attachment_found", { filename: attachment.filename, mimeType: attachment.mimeType });

      let icsBytes: Uint8Array;
      try {
        icsBytes = await this.contentStore.getContent(attachment.s3Key);
      } catch (e) {
        const cause = e instanceof Error ? e : new Error(String(e));
        return err({ kind: "calendar_attachment_read_failed", attachment, message: cause.message, cause });
      }
      const parseResult = parseIcsEvents(new Uint8Array(icsBytes), { aliasAddress });

      if (parseResult.isErr()) {
        invalidAttachments.push({ attachment, error: parseResult.error });
        continue;
      }

      for (const untracked of parseResult.value.untrackedProperties) {
        this.logger.warn(`iCalendar property ${untracked.property} on ${untracked.component} is not tracked; it is not kept or forwarded.`, {
          code: "ics_parser.untracked_property",
          levelThreshold: 20,
          untracked,
          attachment,
          calendarEvents: parseResult.value.events,
        });
      }

      for (const event of parseResult.value.events) {
        records.push({ event, rawIcsContent: parseResult.value.rawIcsContent });
      }
    }

    const { collapsed } = this.icsParser.collapseCalendarEvents(records);
    return ok({ validEvents: collapsed, invalidAttachments });
  }
}
