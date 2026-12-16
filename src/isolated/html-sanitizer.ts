import type { Window } from "happy-dom";
import DOMPurify from "dompurify";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SanitizeResult {
  html: string;
}

// ---------------------------------------------------------------------------
// DOMPurify configuration
// ---------------------------------------------------------------------------

const FORBIDDEN_TAGS = ["script", "form", "object", "embed", "applet", "iframe"];
const FORBIDDEN_ATTRS = [
  "onerror", "onload", "onclick", "onmouseover", "onmouseout", "onmouseenter",
  "onmouseleave", "onfocus", "onblur", "onsubmit", "onreset", "onchange",
  "oninput", "onkeydown", "onkeyup", "onkeypress", "ondblclick", "oncontextmenu",
  "ondrag", "ondragend", "ondragenter", "ondragleave", "ondragover", "ondragstart",
  "ondrop", "onscroll", "onwheel", "oncopy", "oncut", "onpaste", "onanimationend",
  "onanimationiteration", "onanimationstart", "ontransitionend", "onpointerdown",
  "onpointerup", "onpointermove",
];

// ---------------------------------------------------------------------------
// CSS url() removal
// ---------------------------------------------------------------------------

/**
 * Removes CSS `url()` declarations that reference external HTTP(S) resources.
 * Preserves data: URIs and relative paths.
 */
function stripExternalCssUrls(css: string): string {
  return css.replace(/url\(\s*['"]?(https?:\/\/[^'")]+)['"]?\s*\)/gi, "url()");
}

// ---------------------------------------------------------------------------
// Hidden element removal
// ---------------------------------------------------------------------------

// Below this computed opacity an element is treated as hidden-from-human: the
// text is there for a machine/attacker (hide-from-human, show-to-LLM; or
// near-invisible exfil scaffolding) but a reader cannot perceive it. A literal
// `opacity:0` substring check misses every form that renders invisible without
// being exactly "0" (e.g. `opacity:.00000001`, `opacity:0.01`), so the value is
// parsed and compared numerically instead. 0.25 is the floor for legible text.
const MIN_VISIBLE_OPACITY = 0.25;

/**
 * Pulls the opacity value out of a whitespace-stripped inline style and returns it
 * as a number, or null when the property is absent or unparseable. Matches the
 * numeric token after the last `opacity:` (integer, decimal with or without a
 * leading zero, or scientific notation) so that `opacity:.00000001` and
 * `opacity:1e-7` are caught the same as `opacity:0`. The `!important` suffix and a
 * trailing `;` are tolerated by stopping the capture at the first non-numeric char.
 */
function parseOpacity(strippedStyle: string): number | null {
  const match = /opacity:(-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?)/i.exec(strippedStyle);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isNaN(value) ? null : value;
}

/**
 * Removes elements that are visually hidden via inline styles.
 * Targets: display:none, visibility:hidden, opacity below MIN_VISIBLE_OPACITY,
 * font-size:0 (leaf only), height:0/width:0.
 *
 * font-size:0 is only treated as hidden when the element has no child elements.
 * MJML-based emails use font-size:0 on container elements (td, div) to prevent
 * inline-block gaps — children override with their own font-size. Removing
 * containers destroys legitimate content.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function removeHiddenElements(doc: any): void {
  const allElements = doc.querySelectorAll("[style]");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const el of allElements as Iterable<any>) {
    const style: string = el.getAttribute("style") ?? "";
    const lower = style.toLowerCase().replace(/\s/g, "");
    const opacity = parseOpacity(lower);
    if (
      lower.includes("display:none") ||
      lower.includes("visibility:hidden") ||
      (opacity !== null && opacity < MIN_VISIBLE_OPACITY) ||
      (lower.includes("font-size:0") && el.children.length === 0) ||
      (lower.includes("height:0") && lower.includes("overflow:hidden")) ||
      (lower.includes("width:0") && lower.includes("overflow:hidden"))
    ) {
      el.remove();
    }
  }
}

// ---------------------------------------------------------------------------
// Main sanitize function
// ---------------------------------------------------------------------------

// The caller owns `window` and must close it (window.happyDOM.close()) — happy-dom
// Windows hold timers/DOM state that is not released by GC alone. Reusing one Window per
// sanitizer invocation also avoids building several full DOM environments per email.
export function sanitizeHtml(rawHtml: string, window: Window): SanitizeResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const purify = DOMPurify(window as any);

  // Leaf elements hidden with an inline style (preheader text) are removed from the raw
  // markup, before parsing. Senders often put these <div>s directly inside a <table>
  // (invalid HTML); happy-dom hoists the empty div out of the table but leaves its text
  // behind as loose table content, which browsers then render visibly above the table.
  // Only leaf elements (no nested tags) are matched, so nothing with real content is lost.
  const preparedHtml = rawHtml.replace(
    /<(div|span|p)\b[^>]*\sstyle\s*=\s*(["'])[^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*\2[^>]*>[^<]*<\/\1>/gi,
    "",
  );

  // Configure DOMPurify to strip dangerous elements. WHOLE_DOCUMENT keeps <html>, <head>
  // and the head's <style> blocks: email builders put most of their layout there (fonts,
  // card/button classes, responsive media queries), so returning only the body contents
  // renders the message unstyled.
  const clean = purify.sanitize(preparedHtml, {
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTRS,
    ALLOW_DATA_ATTR: false,
    WHOLE_DOCUMENT: true,
  });

  // Parse the sanitized document for post-processing
  const doc = new window.DOMParser().parseFromString(clean, "text/html");

  // Remove hidden elements
  removeHiddenElements(doc);

  // Strip external CSS url() references from style attributes
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const el of doc.querySelectorAll("[style]") as Iterable<any>) {
    const style: string = el.getAttribute("style") ?? "";
    if (/url\(/i.test(style)) {
      el.setAttribute("style", stripExternalCssUrls(style));
    }
  }

  // Strip external CSS url() references from <style> elements
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const styleEl of doc.querySelectorAll("style") as Iterable<any>) {
    if (styleEl.textContent && /url\(/i.test(styleEl.textContent)) {
      styleEl.textContent = stripExternalCssUrls(styleEl.textContent);
    }
  }

  const html = `<!DOCTYPE html>${doc.documentElement.outerHTML as string}`;

  return { html };
}
