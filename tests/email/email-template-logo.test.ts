import { describe, it, expect } from "vitest";
import { readdir, readFile } from "node:fs/promises";

// Gmail and Outlook do not display SVG images in email, and the site serves its assets under /a/,
// so every email's logo is the site's PNG icon.
const templates = (await readdir("email-templates")).filter(file => file.endsWith(".mjml") && !file.startsWith("_"));

describe("email template logo", () => {
  it.each(templates)("%s shows the site's PNG icon", async (file) => {
    const mjml = await readFile(`email-templates/${file}`, "utf-8");
    expect(mjml).toContain('src="https://{{domain}}/a/pwa-192x192.png"');
    expect(mjml).not.toContain("favicon.svg");
  });

  it("the shared footer names the sender organization and its logo for mail clients that read schema.org markup", async () => {
    const footer = await readFile("email-templates/_footer.mjml", "utf-8");
    expect(footer).toContain('<div itemscope="" itemtype="http://schema.org/Organization">');
    expect(footer).toContain('<meta itemprop="name" content="Numaeel">');
    expect(footer).toContain('<meta itemprop="logo" content="https://{{domain}}/a/pwa-512x512.png">');
  });
});
