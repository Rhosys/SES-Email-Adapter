import type { EmailAddress, Attachment, EmailHeaderFields, InlineImageRef, BodyHeightEstimate } from "../types/index.js";
import type { DbError, Result } from "../errors.js";

export interface ParsedMime {
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  textBody?: string;
  htmlBody?: string | null;
  /** Estimated rendered height (px) of htmlBody at several frame widths, computed by the content sanitizer. */
  htmlBodyHeights?: BodyHeightEstimate[];
  attachments: Attachment[];
  headers: Record<string, string[]>;
  headerFields: EmailHeaderFields;
  sentAt?: string;
  inlineImages?: InlineImageRef[];
}

export interface MimeParser {
  parse(s3Key: string): Promise<Result<ParsedMime, DbError>>;
}

// MailparserMimeParser moved to src/mime-parser.ts (ADR 011: content parsing outside src/processor/)
export { MailparserMimeParser } from "../mime-parser.js";
