import { describe, it, expect } from "vitest";
import { buildMimeMessage } from "../../src/email/mime-builder.js";
import { mimeLeafParts, mimeTopHeaders } from "../helpers/mime.js";

function build(overrides: Partial<Parameters<typeof buildMimeMessage>[0]> = {}): string {
  return Buffer.from(buildMimeMessage({
    from: "sender@example.com",
    to: "recipient@example.com",
    subject: "Hello",
    textBody: "Body text",
    date: new Date("2026-08-06T12:00:00Z"),
    ...overrides,
  })).toString("utf8");
}

function bodyOf(message: string): string {
  return Buffer.from(message.split("\r\n\r\n").slice(1).join("\r\n\r\n").trim(), "base64").toString("utf8");
}

describe("buildMimeMessage", () => {
  it("emits the standard headers followed by a blank line and the body", () => {
    const message = build();
    expect(message).toContain("From: sender@example.com\r\n");
    expect(message).toContain("To: recipient@example.com\r\n");
    expect(message).toContain("Subject: Hello\r\n");
    expect(message).toContain("Date: Thu, 06 Aug 2026 12:00:00 +0000\r\n");
    expect(message).toContain("MIME-Version: 1.0\r\n");
    expect(message).toContain("Content-Type: text/plain; charset=UTF-8\r\n");
    expect(message).toContain("Content-Transfer-Encoding: base64\r\n");
    expect(bodyOf(message)).toBe("Body text");
  });

  it("round-trips a non-ASCII body through base64", () => {
    const message = build({ textBody: "Grüße — 日本語 🎉" });
    expect(bodyOf(message)).toBe("Grüße — 日本語 🎉");
  });

  it("wraps long base64 bodies at 76 characters", () => {
    const message = build({ textBody: "x".repeat(500) });
    const bodyLines = message.split("\r\n\r\n").slice(1).join("\r\n\r\n").trim().split("\r\n");
    expect(bodyLines.length).toBeGreaterThan(1);
    for (const line of bodyLines) expect(line.length).toBeLessThanOrEqual(76);
    expect(bodyOf(message)).toBe("x".repeat(500));
  });

  it("RFC 2047-encodes a non-ASCII subject", () => {
    const message = build({ subject: "Grüße" });
    expect(message).toContain(`Subject: =?UTF-8?B?${Buffer.from("Grüße", "utf8").toString("base64")}?=`);
  });

  it("leaves an ASCII subject unencoded", () => {
    expect(build({ subject: "Plain subject" })).toContain("Subject: Plain subject\r\n");
  });

  it("encodes a non-ASCII display name but leaves the address alone", () => {
    const message = build({ from: "Jörg Müller <jorg@example.com>" });
    expect(message).toMatch(/From: =\?UTF-8\?B\?[^?]+\?= <jorg@example\.com>/);
  });

  // Multiple recipients where one display name contains a comma AND the whole To value has a
  // non-ASCII character somewhere (forcing the RFC 2047 encode path) — this is what a naive
  // `.split(",")` on the address list would have cut in half, wrongly turning `"Doe, Jane"
  // <jane@x.com>` into two entries instead of one.
  it("does not split a comma inside a quoted display name when encoding a multi-recipient list", () => {
    const message = build({ to: '"Doe, Jane" <jane@example.com>, "Müller, Jörg" <jorg@example.com>' });
    // Jane's all-ASCII name is a naive-split casualty if the list is ever cut on every comma —
    // it must survive as one recipient with its comma intact. Jörg's name is non-ASCII, so it
    // additionally gets RFC 2047-encoded (the reason this whole header hits the encode path).
    const jorgEncoded = `=?UTF-8?B?${Buffer.from("Müller, Jörg", "utf8").toString("base64")}?=`;
    expect(message).toContain(`To: "Doe, Jane" <jane@example.com>, ${jorgEncoded} <jorg@example.com>\r\n`);
  });

  it("passes extra headers through", () => {
    const message = build({ headers: [{ Name: "In-Reply-To", Value: "<abc@x.com>" }, { Name: "References", Value: "<abc@x.com>" }] });
    expect(message).toContain("In-Reply-To: <abc@x.com>\r\n");
    expect(message).toContain("References: <abc@x.com>\r\n");
  });

  it("drops a caller-supplied header that would duplicate one it emits itself", () => {
    const message = build({ headers: [{ Name: "Subject", Value: "Injected subject" }] });
    expect(message).not.toContain("Injected subject");
    expect(message.match(/^Subject:/gm)).toHaveLength(1);
  });

  // Header injection: a newline in any user-controlled header value would otherwise let the
  // remainder be read as its own header — a forged Bcc, or a second body.
  it("strips CRLF from a subject so it cannot inject headers", () => {
    const message = build({ subject: "Hi\r\nBcc: attacker@evil.com" });
    // The text survives, folded into the subject — what must not survive is it starting a line.
    expect(message).not.toMatch(/^Bcc:/m);
    expect(message).toContain("Subject: Hi Bcc: attacker@evil.com\r\n");
  });

  it("strips CRLF from extra header values", () => {
    const message = build({ headers: [{ Name: "In-Reply-To", Value: "<a@b>\r\nBcc: attacker@evil.com" }] });
    expect(message).not.toContain("\r\nBcc:");
  });

  it("strips CRLF from the From address", () => {
    const message = build({ from: "sender@example.com\r\nBcc: attacker@evil.com" });
    expect(message).not.toContain("\r\nBcc:");
  });
});

describe("buildMimeMessage — multipart/alternative (htmlBody)", () => {
  function part(message: string, contentType: string): string {
    const boundaryMatch = /boundary="([^"]+)"/.exec(message);
    if (!boundaryMatch) throw new Error("no boundary found");
    const boundary = boundaryMatch[1]!;
    const sections = message.split(`--${boundary}`);
    const section = sections.find(s => s.includes(`Content-Type: ${contentType}`));
    if (!section) throw new Error(`no ${contentType} part found`);
    const b64 = section.split("\r\n\r\n").slice(1).join("\r\n\r\n").trim();
    return Buffer.from(b64, "base64").toString("utf8");
  }

  it("emits a single top-level Content-Type: multipart/alternative header with a boundary", () => {
    const message = build({ htmlBody: "<p>Body text</p>" });
    expect(message).toMatch(/Content-Type: multipart\/alternative; boundary="[^"]+"\r\n/);
    // No top-level text/plain header — that only appears inside a part now.
    expect(message.split("\r\n\r\n")[0]).not.toContain("Content-Type: text/plain");
  });

  it("carries the plain-text part first and the HTML part second", () => {
    const message = build({ textBody: "Plain version", htmlBody: "<p>HTML version</p>" });
    const plainIndex = message.indexOf("Content-Type: text/plain");
    const htmlIndex = message.indexOf("Content-Type: text/html");
    expect(plainIndex).toBeGreaterThan(-1);
    expect(htmlIndex).toBeGreaterThan(plainIndex);
    expect(part(message, "text/plain; charset=UTF-8")).toBe("Plain version");
    expect(part(message, "text/html; charset=UTF-8")).toBe("<p>HTML version</p>");
  });

  it("closes the multipart body with a final boundary delimiter", () => {
    const message = build({ htmlBody: "<p>x</p>" });
    const boundary = /boundary="([^"]+)"/.exec(message)![1]!;
    expect(message.trimEnd()).toMatch(new RegExp(`--${boundary}--$`));
  });

  it("falls back to a single text/plain part when htmlBody is absent, unchanged from before", () => {
    const message = build();
    expect(message).not.toContain("multipart/alternative");
    expect(message).toContain("Content-Type: text/plain; charset=UTF-8\r\n");
  });
});

describe("buildMimeMessage — text/calendar (calendar)", () => {
  const ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR";

  it("emits a single text/calendar part carrying the METHOD, with the .ics as the base64 body", () => {
    const message = build({ textBody: ICS, calendar: { method: "REQUEST" } });
    expect(message).toContain("Content-Type: text/calendar; method=REQUEST; charset=UTF-8\r\n");
    expect(message).toContain("Content-Transfer-Encoding: base64\r\n");
    expect(message).not.toContain("multipart/alternative");
    expect(bodyOf(message)).toBe(ICS);
  });

  it.each(["REQUEST", "CANCEL", "REPLY", "COUNTER", "ADD"])(
    "echoes METHOD=%s into the Content-Type",
    (method) => {
      const message = build({ textBody: ICS, calendar: { method } });
      expect(message).toContain(`Content-Type: text/calendar; method=${method}; charset=UTF-8\r\n`);
    },
  );

  it("normalizes an untrusted METHOD to a bare uppercase token so it cannot split the header", () => {
    const message = build({ textBody: ICS, calendar: { method: "request\r\nBcc: attacker@evil.com" } });
    expect(message).toContain("Content-Type: text/calendar; method=REQUEST; charset=UTF-8\r\n");
    expect(message).not.toMatch(/^Bcc:/m);
  });

  it("ignores htmlBody when a calendar payload is present — calendar wins", () => {
    const message = build({ textBody: ICS, htmlBody: "<p>ignored</p>", calendar: { method: "REPLY" } });
    expect(message).not.toContain("multipart/alternative");
    expect(message).not.toContain("text/html");
    expect(bodyOf(message)).toBe(ICS);
  });
});

describe("buildMimeMessage — attachments (multipart/mixed)", () => {
  const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"

  /** Pulls the base64 body of the first part whose header block contains `marker`, then decodes it. */
  function partBody(message: string, marker: string): string {
    const idx = message.indexOf(marker);
    if (idx === -1) throw new Error(`no part matching ${marker}`);
    const afterHeaders = message.slice(idx).split("\r\n\r\n")[1] ?? "";
    const b64 = afterHeaders.split("\r\n--")[0]!.replace(/\r\n/g, "");
    return Buffer.from(b64, "base64").toString("utf8");
  }

  it("wraps the body in multipart/mixed and appends the attachment as a base64 part", () => {
    const message = build({
      attachments: [{ filename: "report.pdf", mimeType: "application/pdf", content: PDF }],
    });
    expect(message).toMatch(/Content-Type: multipart\/mixed; boundary="[^"]+"\r\n/);
    expect(message).toContain("Content-Type: application/pdf; name=\"report.pdf\"\r\n");
    expect(message).toContain("Content-Disposition: attachment; filename=\"report.pdf\"\r\n");
    // The attachment bytes round-trip.
    expect(partBody(message, "application/pdf")).toBe("%PDF");
  });

  it("keeps the text body as the first part inside the mixed wrapper", () => {
    const message = build({
      textBody: "See attached",
      attachments: [{ filename: "a.txt", mimeType: "text/plain", content: new Uint8Array([65]) }],
    });
    // The message-level type is mixed; the text body is a nested text/plain part.
    expect(message).toMatch(/Content-Type: multipart\/mixed; boundary="[^"]+"\r\n/);
    expect(partBody(message, "Content-Type: text/plain; charset=UTF-8")).toBe("See attached");
  });

  it("carries an htmlBody as a multipart/alternative first part alongside the attachment", () => {
    const message = build({
      textBody: "plain",
      htmlBody: "<p>rich</p>",
      attachments: [{ filename: "a.bin", mimeType: "application/octet-stream", content: new Uint8Array([1]) }],
    });
    expect(message).toContain("Content-Type: multipart/mixed;");
    expect(message).toContain("Content-Type: multipart/alternative;");
    expect(message).toContain("Content-Type: text/html; charset=UTF-8\r\n");
  });

  it("closes the mixed body with a final boundary delimiter", () => {
    const message = build({ attachments: [{ filename: "a.bin", mimeType: "application/octet-stream", content: new Uint8Array([1]) }] });
    const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(message)![1]!;
    expect(message.trimEnd()).toMatch(new RegExp(`--${boundary}--$`));
  });

  it("is byte-identical to a no-attachment build when attachments is empty", () => {
    const withEmpty = build({ attachments: [] });
    const without = build();
    expect(withEmpty).toBe(without);
  });

  it("ignores attachments for a calendar send — the iMIP body stays a single actionable part", () => {
    const message = build({
      textBody: "BEGIN:VCALENDAR\r\nEND:VCALENDAR",
      calendar: { method: "REPLY" },
      attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: PDF }],
    });
    expect(message).not.toContain("multipart/mixed");
    expect(message).toContain("Content-Type: text/calendar; method=REPLY; charset=UTF-8\r\n");
  });

  it("defaults a blank mime type to application/octet-stream", () => {
    const message = build({ attachments: [{ filename: "x", mimeType: "", content: new Uint8Array([1]) }] });
    expect(message).toContain("Content-Type: application/octet-stream; name=\"x\"\r\n");
  });
});

describe("buildMimeMessage — calendar with a human-readable body", () => {
  const ics = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR\r\n";

  it("nests text, html and the calendar part in multipart/alternative, plus an invite.ics attachment", () => {
    const raw = buildMimeMessage({
      from: "a@example.com", to: "b@example.com", subject: "Invitation: X",
      textBody: "plain", htmlBody: "<p>html</p>", calendar: { method: "REQUEST", ics },
    });
    const top = mimeTopHeaders(raw);
    expect(top).toMatch(/^Content-Type: multipart\/mixed; boundary="/m);
    const parts = mimeLeafParts(raw);
    expect(parts.map((p) => /Content-Type: ([^;\r\n]+)/.exec(p.headers)![1])).toEqual(["text/plain", "text/html", "text/calendar", "application/ics"]);
    expect(parts[0]!.body).toBe("plain");
    expect(parts[1]!.body).toBe("<p>html</p>");
    expect(parts[2]!.headers).toContain("text/calendar; method=REQUEST; charset=UTF-8");
    expect(parts[2]!.body).toBe(ics);
    expect(parts[3]!.headers).toContain('Content-Disposition: attachment; filename="invite.ics"');
    expect(parts[3]!.body).toBe(ics);
  });

  it("omits the html alternative when no htmlBody is given", () => {
    const raw = buildMimeMessage({ from: "a@example.com", to: "b@example.com", subject: "s", textBody: "plain", calendar: { method: "CANCEL", ics } });
    expect(mimeLeafParts(raw).map((p) => /Content-Type: ([^;\r\n]+)/.exec(p.headers)![1])).toEqual(["text/plain", "text/calendar", "application/ics"]);
  });

  it("sanitizes the METHOD so it cannot break the Content-Type header", () => {
    const raw = buildMimeMessage({ from: "a@example.com", to: "b@example.com", subject: "s", textBody: "t", calendar: { method: "REQUEST\r\nBcc: evil@x.com", ics } });
    const text = Buffer.from(raw).toString("utf8");
    expect(text).not.toContain("Bcc: evil@x.com");
    expect(text).toContain("text/calendar; method=REQUEST; charset=UTF-8");
  });
});
