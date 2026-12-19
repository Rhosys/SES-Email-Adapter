import { describe, it, expect, afterAll } from "vitest";
import { Window } from "happy-dom";
import { sanitizeHtml, estimateHtmlHeight, MAX_ESTIMATED_HEIGHT_PX } from "../../src/isolated/html-sanitizer.js";

const testWindow = new Window({ url: "about:blank" });
afterAll(() => testWindow.happyDOM.close());

const height = (html: string): number => {
  const h = sanitizeHtml(html, testWindow).estimatedHeightPx;
  expect(h).toBeDefined();
  return h as number;
};

describe("html-sanitizer height estimate", () => {
  it("is returned with the sanitized html", () => {
    expect(sanitizeHtml("<p>Hello</p>", testWindow).estimatedHeightPx).toBeGreaterThan(0);
  });

  it("grows with the amount of text", () => {
    const short = height("<p>Hello</p>");
    const long = height(`<p>${"word ".repeat(2000)}</p>`);
    expect(long).toBeGreaterThan(short * 20);
  });

  it("uses declared image dimensions", () => {
    const small = height('<img src="a.png" width="100" height="50">');
    const tall = height('<img src="a.png" width="100" height="1000">');
    expect(tall - small).toBeGreaterThanOrEqual(940);
    expect(tall - small).toBeLessThanOrEqual(960);
  });

  it("scales an oversized image to the available width", () => {
    const h = height('<img src="a.png" width="1200" height="600">');
    expect(h).toBeLessThan(600);
  });

  it("takes the tallest cell per table row, not the sum", () => {
    const side = height('<table><tr><td height="300">a</td><td height="100">b</td></tr></table>');
    const stacked = height('<table><tr><td height="300">a</td></tr><tr><td height="100">b</td></tr></table>');
    expect(stacked - side).toBeGreaterThanOrEqual(90);
  });

  it("honours explicit heights on spacer cells", () => {
    const base = height("<table><tr><td>x</td></tr></table>");
    const spaced = height('<table><tr><td style="height:200px;line-height:200px">&nbsp;</td></tr><tr><td>x</td></tr></table>');
    expect(spaced - base).toBeGreaterThanOrEqual(190);
  });

  it("counts each line of preformatted text", () => {
    const one = height('<pre style="white-space:pre-wrap">a</pre>');
    const many = height(`<pre style="white-space:pre-wrap">${"a\n".repeat(50)}</pre>`);
    expect(many).toBeGreaterThan(one + 40 * 16);
  });

  it("ignores hidden content that the sanitizer removes", () => {
    const visible = height("<p>x</p>");
    const withHidden = height('<p>x</p><div style="display:none">' + "text ".repeat(5000) + "</div>");
    expect(withHidden).toBe(visible);
  });

  it("ignores width/height attributes on elements that don't support them", () => {
    // Mailing-list trackers like <div width="1"> must not squeeze their text to one char per line.
    const plain = height("<div>_._,_._,_</div>");
    const withAttr = height('<div width="1" height="1">_._,_._,_</div>');
    expect(withAttr).toBe(plain);
  });

  it("never exceeds the cap", () => {
    const h = height(`<table><tr><td height="999999">x</td></tr></table>`);
    expect(h).toBe(MAX_ESTIMATED_HEIGHT_PX);
  });

  it("survives pathologically deep nesting", () => {
    const h = height("<div>".repeat(500) + "deep" + "</div>".repeat(500));
    expect(Number.isFinite(h)).toBe(true);
  });

  it("estimateHtmlHeight works on a plain-text fallback body", () => {
    const h = estimateHtmlHeight(`<pre style="white-space:pre-wrap;">${"line\n".repeat(30)}</pre>`, testWindow);
    expect(h).toBeGreaterThan(30 * 16);
  });
});
