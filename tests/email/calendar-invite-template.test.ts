import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import Mustache from "mustache";

// The template's Mustache placeholders survive MJML compilation unchanged, so rendering the
// MJML source shows what the forwarded calendar email carries for each field.
const render = async (data: Record<string, unknown>) =>
  Mustache.render(await readFile("email-templates/calendar-invite.mjml", "utf-8"), { theme: {}, ...data });

describe("calendar-invite template", () => {
  it("links the logo at the site root, not under the /a/ path the site is served from", async () => {
    expect(await render({ domain: "email.rhosys.cloud" })).toContain('src="https://email.rhosys.cloud/favicon.svg"');
  });

  it("HTML-escapes the description once, so an &amp; the organizer wrote shows as the text &amp;", async () => {
    expect(await render({ description: "Welcome &amp; Coffee \\| Highlights\\, Announcements" })).toContain("Welcome &amp;amp; Coffee \\| Highlights\\, Announcements");
  });
});
