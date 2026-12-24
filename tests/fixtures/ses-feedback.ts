import type { MessageTag } from "@aws-sdk/client-sesv2";
import type { SesBounceFeedback, SesComplaintFeedback, SesEventType, SesFeedback, SesFeedbackDiscriminator, SesMail, SesUnactionedFeedback } from "../../src/types/index.js";

/**
 * Real SES event-publishing payloads (SNS `Message` of a configuration-set event destination),
 * modelled on a production Bounce notification. Tests pass the `EmailTags` we send with
 * (`MessageTag[]`, the SESv2 SendEmail DTO) and get back exactly what SES publishes for them:
 * every tag value becomes an ARRAY, merged with SES's own `ses:*` system tags.
 *
 * Every builder JSON round-trips its output so it is indistinguishable from a parsed SNS message.
 */

export interface SesMailOptions {
  messageTags?: MessageTag[];
  messageId?: string;
  source?: string;
  destination?: string[];
  subject?: string;
}

/** The `mail.tags` SES publishes for a send made with `messageTags`. */
export function sesPublishedTags(messageTags: MessageTag[] = [], source = "sender@example.net"): Record<string, string[]> {
  const domain = source.split("@")[1] ?? "example.net";
  const tags: Record<string, string[]> = {
    "ses:source-tls-version": ["TLSv1.3"],
    "ses:tenant": ["acc-t8cmlkkck3vtm"],
    "ses:operation": ["SendRawEmail"],
    "ses:configuration-set": ["SES-Email-Adapter-sending"],
    "ses:source-ip": ["3.123.229.233"],
    "ses:from-domain": [domain],
    "ses:caller-identity": ["SES-Email-Adapter-lambda"],
  };
  for (const tag of messageTags) {
    if (tag.Name !== undefined && tag.Value !== undefined) tags[tag.Name] = [tag.Value];
  }
  return tags;
}

function sesMail(opts: SesMailOptions): SesMail {
  const source = opts.source ?? "sender@example.net";
  const destination = opts.destination ?? ["recipient@example.com"];
  const messageId = opts.messageId ?? "010701a2663156e5-8f02f6e2-e859-4f5c-8135-584ca0bddbff-000000";
  const subject = opts.subject ?? "Re: Rust and Robotics";
  const date = "Fri, 11 Dec 2026 17:40:39 +0000";
  return {
    timestamp: "2026-12-11T17:40:39.269Z",
    source,
    sourceArn: `arn:aws:ses:eu-central-1:123456789012:identity/${source.split("@")[1] ?? "example.net"}`,
    sendingAccountId: "123456789012",
    tenant: { tenantName: "acc-t8cmlkkck3vtm", tenantId: "tn-bbc1348f70700d71139a67b84dadf" },
    messageId,
    destination,
    headersTruncated: false,
    headers: [
      { name: "From", value: source },
      { name: "To", value: destination.join(", ") },
      { name: "Subject", value: subject },
      { name: "Date", value: date },
      { name: "MIME-Version", value: "1.0" },
      { name: "Content-Type", value: "text/plain; charset=UTF-8" },
    ],
    commonHeaders: { from: [source], date, to: destination, messageId, subject },
    tags: sesPublishedTags(opts.messageTags, source),
  };
}

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export interface SesBounceOptions extends SesMailOptions {
  bounceType?: "Permanent" | "Transient" | "Undetermined";
  bounceSubType?: string;
  bouncedRecipients?: Array<{ emailAddress: string; status?: string; diagnosticCode?: string }>;
}

/** The configuration-set event-publishing shape, which carries its type in `eventType`. */
type EventPublished<F extends SesFeedback> = Extract<F, { eventType: SesEventType }>;

export function sesBounceEvent(opts: SesBounceOptions = {}): EventPublished<SesBounceFeedback> {
  const bounceType = opts.bounceType ?? "Permanent";
  const recipients = opts.bouncedRecipients ?? [{ emailAddress: "recipient@example.com", status: "5.1.1" }];
  return roundTrip<EventPublished<SesBounceFeedback>>({
    eventType: "Bounce",
    bounce: {
      feedbackId: "010701a2663157ef-ce8a8bf8-1186-4637-acce-0180daae4cb9-000000",
      bounceType,
      bounceSubType: opts.bounceSubType ?? "General",
      bouncedRecipients: recipients.map(r => ({
        emailAddress: r.emailAddress,
        action: "failed",
        ...(r.status ? { status: r.status } : {}),
        diagnosticCode: r.diagnosticCode ?? `smtp; 550 ${r.status ?? "5.1.1"} ${r.emailAddress}: Recipient address rejected`,
      })),
      timestamp: "2026-12-11T17:40:39.476Z",
      reportingMTA: "dns; amazonses.com",
    },
    mail: sesMail({ destination: recipients.map(r => r.emailAddress), ...opts }),
  });
}

export interface SesComplaintOptions extends SesMailOptions {
  complainedRecipients?: string[];
}

export function sesComplaintEvent(opts: SesComplaintOptions = {}): EventPublished<SesComplaintFeedback> {
  const recipients = opts.complainedRecipients ?? ["recipient@example.com"];
  return roundTrip<EventPublished<SesComplaintFeedback>>({
    eventType: "Complaint",
    complaint: {
      feedbackId: "010701a2663157ef-11111111-2222-3333-4444-555555555555-000000",
      complaintSubType: null,
      complainedRecipients: recipients.map(emailAddress => ({ emailAddress })),
      timestamp: "2026-12-11T17:45:00.000Z",
      userAgent: "Mozilla/5.0",
      complaintFeedbackType: "abuse",
      arrivalDate: "2026-12-11T17:44:58.000Z",
    },
    mail: sesMail({ destination: recipients, ...opts }),
  });
}

export function sesDeliveryEvent(opts: SesMailOptions = {}): EventPublished<SesUnactionedFeedback> {
  const destination = opts.destination ?? ["recipient@example.com"];
  return roundTrip({
    eventType: "Delivery" as const,
    delivery: {
      timestamp: "2026-12-11T17:40:40.123Z",
      processingTimeMillis: 854,
      recipients: destination,
      smtpResponse: "250 2.0.0 OK",
      reportingMTA: "a7-12.smtp-out.eu-central-1.amazonses.com",
    },
    mail: sesMail({ destination, ...opts }),
  });
}

/** An SES event of a type this codebase may not know about (e.g. a future SES event). */
export function sesEventOfType(eventType: string, opts: SesMailOptions = {}): unknown {
  return roundTrip({ eventType, mail: sesMail(opts) });
}

/** Older identity-notification format: same body, discriminator in `notificationType`. */
export function asIdentityNotification<T extends SesEventType, F extends { eventType: T; mail: SesMail }>(event: F): Omit<F, "eventType"> & SesFeedbackDiscriminator<T> {
  const { eventType, ...rest } = event;
  return roundTrip({ ...rest, notificationType: eventType });
}
