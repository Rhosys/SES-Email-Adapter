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

  it("next to the logo, says it is a calendar invite forwarded by Numaeel, linking to the thread", async () => {
    const html = await render({ domain: "email.rhosys.cloud", threadUrl: "https://email.rhosys.cloud/a/threads/arc-1" });
    // Mustache entity-encodes "/" in the href; mail clients decode it back.
    expect(html).toMatch(/favicon\.svg"[^]*?<a href="https:&#x2F;&#x2F;email\.rhosys\.cloud&#x2F;a&#x2F;threads&#x2F;arc-1"[^>]*>Calendar invite forwarded by Numaeel<\/a>[^]*?Event card/);
  });

  it("HTML-escapes the description once, so an &amp; the organizer wrote shows as the text &amp;", async () => {
    expect(await render({ description: "Welcome &amp; Coffee \\| Highlights\\, Announcements" })).toContain("Welcome &amp;amp; Coffee \\| Highlights\\, Announcements");
  });
});
