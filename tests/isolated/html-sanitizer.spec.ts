import { describe, it, expect, afterAll } from "vitest";
import { Window } from "happy-dom";
import { sanitizeHtml } from "../../src/isolated/html-sanitizer.js";
import { simpleParser } from "mailparser";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const testWindow = new Window({ url: "about:blank" });
afterAll(() => testWindow.happyDOM.close());

describe("html-sanitizer", () => {
  describe("script removal", () => {
    it("strips inline script elements", () => {
      const input = `<div>Hello</div><script>alert('xss')</script><p>World</p>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("<script");
      expect(result.html).not.toContain("alert");
      expect(result.html).toContain("Hello");
      expect(result.html).toContain("World");
    });

    it("strips script elements with src attribute", () => {
      const input = `<p>Safe</p><script src="https://evil.com/xss.js"></script>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("<script");
      expect(result.html).not.toContain("evil.com");
      expect(result.html).toContain("Safe");
    });
  });

  describe("event handler removal", () => {
    it("strips onclick handler", () => {
      const input = `<div onclick="alert('xss')">Click me</div>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("onclick");
      expect(result.html).not.toContain("alert");
      expect(result.html).toContain("Click me");
    });

    it("strips onerror handler on img", () => {
      const input = `<img src="https://example.com/img.png" onerror="alert('xss')">`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("onerror");
      expect(result.html).not.toContain("alert");
    });

    it("strips onload handler", () => {
      const input = `<body onload="stealCookies()"><p>Content</p></body>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("onload");
      expect(result.html).not.toContain("stealCookies");
      expect(result.html).toContain("Content");
    });

    it("strips onmouseover handler", () => {
      const input = `<a onmouseover="track()">Link</a>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("onmouseover");
      expect(result.html).toContain("Link");
    });
  });

  describe("CSS url() removal", () => {
    it("removes external HTTP url() from inline styles", () => {
      const input = `<div style="background: url('https://tracker.com/pixel.gif') no-repeat;">Content</div>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("tracker.com");
      expect(result.html).toContain("Content");
    });

    it("removes external HTTPS url() from inline styles", () => {
      const input = `<td style="background-image: url(https://evil.com/bg.png);">Cell</td>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("evil.com");
      expect(result.html).toContain("Cell");
    });

    it("removes external url() from style elements", () => {
      const input = `<style>.header { background: url('https://tracker.com/track.gif'); }</style><div class="header">Hi</div>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("tracker.com");
      expect(result.html).toContain("Hi");
    });
  });

  describe("hidden text removal", () => {
    it("does not leave hidden preheader text behind when its divs sit directly inside a table", () => {
      const input = `<html><body><table width="100%"><div style="display: none; max-height: 0px; overflow: hidden;">Save your group</div><div style="display: none; max-height: 0px; overflow: hidden;">&nbsp;&zwnj;&nbsp;</div><tbody><tr><td>Real content</td></tr></tbody></table></body></html>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Save your group");
      expect(result.html).toContain("Real content");
    });

    it("removes elements with display:none", () => {
      const input = `<p>Visible</p><span style="display:none">Hidden tracking text</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Hidden tracking text");
      expect(result.html).toContain("Visible");
    });

    it("removes elements with visibility:hidden", () => {
      const input = `<p>Visible</p><div style="visibility:hidden">Invisible</div>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Invisible");
      expect(result.html).toContain("Visible");
    });

    it("removes elements with opacity:0", () => {
      const input = `<p>Visible</p><span style="opacity:0">Transparent text</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Transparent text");
      expect(result.html).toContain("Visible");
    });

    it("removes near-invisible opacity with a leading-dot value (opacity:.00000001)", () => {
      const input = `<p>Visible</p><span style="opacity:.00000001">Hidden from human shown to LLM</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Hidden from human shown to LLM");
      expect(result.html).toContain("Visible");
    });

    it("removes scientific-notation opacity (opacity:1e-7)", () => {
      const input = `<p>Visible</p><span style="opacity:1e-7">Exfil scaffolding</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Exfil scaffolding");
      expect(result.html).toContain("Visible");
    });

    it("removes low but non-zero opacity below the 0.25 legibility floor (opacity:0.1)", () => {
      const input = `<p>Visible</p><span style="opacity:0.1">Barely visible</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Barely visible");
      expect(result.html).toContain("Visible");
    });

    it("removes opacity just under the threshold (opacity:0.24)", () => {
      const input = `<p>Visible</p><span style="opacity:0.24">Just under</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Just under");
      expect(result.html).toContain("Visible");
    });

    it("preserves opacity at the threshold (opacity:0.25)", () => {
      const input = `<p>Visible</p><span style="opacity:0.25">At the floor</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).toContain("At the floor");
      expect(result.html).toContain("Visible");
    });

    it("preserves legible reduced opacity (opacity:0.6)", () => {
      const input = `<p>Visible</p><span style="opacity:0.6">Dimmed caption</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).toContain("Dimmed caption");
      expect(result.html).toContain("Visible");
    });

    it("removes low opacity carrying !important", () => {
      const input = `<p>Visible</p><span style="opacity:0.01 !important">Important hidden</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Important hidden");
      expect(result.html).toContain("Visible");
    });

    it("removes leaf elements with font-size:0", () => {
      const input = `<p>Visible</p><span style="font-size:0">Zero size text</span>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Zero size text");
      expect(result.html).toContain("Visible");
    });

    it("preserves font-size:0 container elements with children (MJML pattern)", () => {
      const input = `<td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;"><div class="mj-column-per-100" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;"><table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%"><tbody><tr><td style="vertical-align:top;padding-bottom:32px;"><p>Saved search content</p></td></tr></tbody></table></div></td>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).toContain("Saved search content");
    });

    it("removes zero-height overflow-hidden elements", () => {
      const input = `<p>Visible</p><div style="height:0;overflow:hidden">Collapsed</div>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("Collapsed");
      expect(result.html).toContain("Visible");
    });
  });

  describe("form removal", () => {
    it("strips form elements", () => {
      const input = `<form action="https://evil.com/steal"><input type="text"><button>Submit</button></form><p>Safe</p>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("<form");
      expect(result.html).not.toContain("evil.com");
      expect(result.html).toContain("Safe");
    });
  });

  describe("MJML email end-to-end (mailparser → sanitizeHtml)", () => {
    it("preserves Engel & Völkers property listing content through full pipeline", async () => {
      const fixturePath = resolve(import.meta.dirname, "fixtures/engel-voelkers-mjml.eml");
      const raw = readFileSync(fixturePath);
      const parsed = await simpleParser(raw);

      const htmlInput = typeof parsed.html === "string" ? parsed.html : "";
      const result = sanitizeHtml(htmlInput, testWindow);

      // Primary content — property listing
      expect(result.html).toContain("Saved search");
      expect(result.html).toContain("New property");
      expect(result.html).toContain("Buy a home in Winterthur, Zurich");
      expect(result.html).toContain("Zell, Zurich, Switzerland");
      expect(result.html).toContain("Charming single-family home in a quiet, natural setting");
      expect(result.html).toContain("1,302,558 €");
      expect(result.html).toContain("4 rooms");
      expect(result.html).toContain("See details");
      expect(result.html).toContain("View all matching properties");

      // Secondary content — CTA and footer
      expect(result.html).toContain("Did not find the perfect properties?");
      expect(result.html).toContain("Manage saved searches");
      expect(result.html).toContain("Engel &amp; Völkers GmbH");
      expect(result.html).toContain("Imprint");
      expect(result.html).toContain("Privacy policy");
      expect(result.html).toContain("Unsubscribe");

      // Security — scripts and event handlers absent
      expect(result.html).not.toContain("<script");
      expect(result.html).not.toContain("onclick");
      expect(result.html).not.toContain("onerror");
    });
  });

  describe("whole-document output", () => {
    const doc = `<!DOCTYPE html><html style="font-family:helvetica, sans-serif;"><head>
      <style>.content-card { background-color: #FFFFFF; } @media only screen and (max-width:600px) { h3 { font-size: 20px; } }</style>
      <script>alert('head-xss')</script>
    </head><body><table class="content-card"><tr><td>Card</td></tr></table></body></html>`;

    it("keeps head <style> blocks so class-based email layout still renders", () => {
      const result = sanitizeHtml(doc, testWindow);
      expect(result.html).toMatch(/<head>[\s\S]*<style>[\s\S]*\.content-card/);
      expect(result.html).toContain("@media only screen and (max-width:600px)");
      expect(result.html).toContain("Card");
    });

    it("keeps attributes on the <html> element", () => {
      const result = sanitizeHtml(doc, testWindow);
      expect(result.html).toMatch(/<html[^>]*style="font-family:helvetica, sans-serif;"/);
    });

    it("returns a complete document", () => {
      const result = sanitizeHtml(doc, testWindow);
      expect(result.html.startsWith("<!DOCTYPE html><html")).toBe(true);
      expect(result.html).toContain("</body></html>");
    });

    it("still strips scripts from the head", () => {
      const result = sanitizeHtml(doc, testWindow);
      expect(result.html).not.toContain("<script");
      expect(result.html).not.toContain("head-xss");
    });

    it("still strips external url() from head <style> blocks", () => {
      const input = `<html><head><style>.h { background: url('https://tracker.com/t.gif'); }</style></head><body><div class="h">Hi</div></body></html>`;
      const result = sanitizeHtml(input, testWindow);
      expect(result.html).not.toContain("tracker.com");
      expect(result.html).toContain("Hi");
    });
  });
});
