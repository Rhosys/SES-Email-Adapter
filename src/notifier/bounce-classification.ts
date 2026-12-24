export type BounceLogLevel = "info" | "reportToDevTeam" | "warn" | "error";

/**
 * What a specific SES bounce type/subtype pair means for us. Exists because SES reuses the
 * Bounce notification for outcomes that are not a failing recipient address (an out-of-office
 * auto-reply, an oversized message, SES's own suppression gates), and treating all of them as a
 * soft or hard bounce suppresses healthy addresses and tells users their mail failed when it did not.
 */
export interface BounceDisposition {
  code: string;
  logLevel: BounceLogLevel;
  levelThreshold?: number;
  explanation: string;
  /** False when SES delivered the message and the "bounce" is an automatic response: nothing to suppress or surface. */
  actionable: boolean;
  /** False when the recipient address is not at fault, so suppressing it would block healthy mail. */
  suppressRecipients: boolean;
  /** True when the SMTP status says nothing the user can act on but the subtype does (e.g. MessageTooLarge). */
  reasonFromSubType: boolean;
}

const MESSAGE_CONTENT_PROBLEM: BounceDisposition = {
  code: "feedback.bounce_message_content_problem",
  logLevel: "reportToDevTeam",
  explanation: "The recipient's provider rejected the message itself, not the address. Not suppressing the recipient.",
  actionable: true,
  suppressRecipients: false,
  reasonFromSubType: true,
};

const BLOCKED_BY_OUR_SES_SUPPRESSION_LIST: BounceDisposition = {
  code: "feedback.bounce_on_ses_suppression_list",
  logLevel: "info",
  explanation: "SES blocked the send because the address is on our SES suppression list, which SES fills from our own bounces and complaints. Recording it in our own suppression list so the two converge.",
  actionable: true,
  suppressRecipients: true,
  reasonFromSubType: false,
};

const DISPOSITIONS: Record<string, BounceDisposition> = {
  "Permanent/OnAccountSuppressionList": BLOCKED_BY_OUR_SES_SUPPRESSION_LIST,
  "Permanent/OnTenantSuppressionList": BLOCKED_BY_OUR_SES_SUPPRESSION_LIST,
  "Transient/AutoReply": {
    code: "feedback.bounce_auto_reply",
    logLevel: "info",
    explanation: "The recipient auto-replied (for example out of office), so the message was delivered. Ignoring.",
    actionable: false,
    suppressRecipients: false,
    reasonFromSubType: false,
  },
  "Transient/MessageTooLarge": MESSAGE_CONTENT_PROBLEM,
  "Transient/ContentRejected": MESSAGE_CONTENT_PROBLEM,
  "Transient/AttachmentRejected": MESSAGE_CONTENT_PROBLEM,
  "Permanent/EmailValidationSuppressed": {
    code: "feedback.bounce_email_validation_suppressed",
    logLevel: "warn",
    explanation: "SES blocked the send because the address failed our email validation settings. The address did not bounce, so not writing a hard-bounce suppression.",
    actionable: true,
    suppressRecipients: false,
    reasonFromSubType: false,
  },
  "Permanent/Suppressed": {
    code: "feedback.bounce_sent_to_ses_suppressed_address",
    logLevel: "warn",
    explanation: "SES refused to send to an address on its global suppression list, which we cannot see or change. Recording it in our own suppression list so future sends are blocked before SES.",
    actionable: true,
    suppressRecipients: true,
    reasonFromSubType: false,
  },
  "Permanent/NoEmail": {
    code: "feedback.bounce_no_email",
    logLevel: "error",
    explanation: "SES could not extract the recipient address from the bounce, so the recipients listed are unreliable and are not being suppressed.",
    actionable: true,
    suppressRecipients: false,
    reasonFromSubType: false,
  },
  "Undetermined/Undetermined": {
    code: "feedback.bounce_undetermined",
    logLevel: "warn",
    levelThreshold: 1,
    explanation: "SES could not determine why the message bounced. Treating it as a soft bounce.",
    actionable: true,
    suppressRecipients: true,
    reasonFromSubType: false,
  },
};

/** Returns undefined for pairs with no dedicated policy, which keep the generic hard/soft bounce handling. */
export function classifyBounce(bounceType: string, bounceSubType: string): BounceDisposition | undefined {
  return DISPOSITIONS[`${bounceType}/${bounceSubType}`];
}
