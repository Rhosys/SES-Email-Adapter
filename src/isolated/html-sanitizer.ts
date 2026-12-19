import type { Window } from "happy-dom";
import DOMPurify from "dompurify";
import type { BodyHeightEstimate } from "../types/index.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SanitizeResult {
  html: string;
  /**
   * Rough rendered height of `html` in CSS pixels at each of ESTIMATE_WIDTHS_PX, or undefined
   * when it could not be estimated. happy-dom has no layout engine, so this is a heuristic
   * (see estimateBodyHeight) that clients must treat as a hint, never as truth.
   */
  estimatedHeights?: BodyHeightEstimate[];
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

  const estimatedHeights = estimateBodyHeights(doc.body as unknown as LayoutNode | null);
  return { html, ...(estimatedHeights !== undefined ? { estimatedHeights } : {}) };
}

/** Estimates the rendered height of an HTML fragment/document at each reference width. */
export function estimateHtmlHeights(html: string, window: Window): BodyHeightEstimate[] | undefined {
  const doc = new window.DOMParser().parseFromString(html, "text/html");
  return estimateBodyHeights(doc.body as unknown as LayoutNode | null);
}

// ---------------------------------------------------------------------------
// Height estimation
// ---------------------------------------------------------------------------
//
// The UI renders the sanitized body in a sandboxed iframe that cannot report its own
// content height (no scripts, no same-origin). happy-dom does no layout, so the height
// is approximated by walking the DOM: text wraps at an average glyph width, images use
// their declared size, tables split their width across cells and take the tallest cell
// per row. Stylesheet rules (<style> classes) are not evaluated; only inline styles and
// presentational attributes are. The result is deliberately a hint: the UI uses it only
// above its own minimum height and falls back to that minimum when it is absent.

interface LayoutNode {
  nodeType: number;
  tagName?: string;
  textContent: string | null;
  childNodes: ArrayLike<LayoutNode>;
  getAttribute?(name: string): string | null;
}

interface TypeState {
  font: number;
  lhPx: number | undefined;
  lhFactor: number | undefined;
}

type Sides = { t: number; r: number; b: number; l: number };

/**
 * Frame widths the body is estimated at. They follow the UI's CSS breakpoints (Tailwind
 * defaults: sm 640, md 768, lg 1024) plus a phone baseline, since the same email wraps to very
 * different heights on a phone and on a desktop. The client picks the largest width that
 * still fits its frame, so a mismatch errs toward extra space rather than a clipped email.
 */
export const ESTIMATE_WIDTHS_PX = [360, 640, 768, 1024] as const;
const EST_BODY_PADDING_PX = 16; // wrapEmailHtml (UI) gives <body> 1rem padding
const EST_BASE_FONT_PX = 16;
const EST_LINE_HEIGHT_FACTOR = 1.2; // browsers resolve `line-height: normal` to ~1.15-1.2 for common fonts
const EST_CHAR_WIDTH_EM = 0.5;
const EST_DEFAULT_IMAGE_HEIGHT_PX = 150;
const EST_IMAGE_ASPECT = 0.6;
const EST_MAX_DEPTH = 60;
/** Upper bound on any estimate; a runaway or hostile document must not produce a giant frame. */
export const MAX_ESTIMATED_HEIGHT_PX = 30_000;

const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "HEAD", "TITLE", "META", "LINK", "NOSCRIPT", "TEMPLATE"]);
const BLOCK_TAGS = new Set([
  "DIV", "P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "BLOCKQUOTE", "CENTER", "SECTION",
  "ARTICLE", "ASIDE", "HEADER", "FOOTER", "MAIN", "NAV", "PRE", "FIGURE", "FIGCAPTION", "DL", "DT", "DD",
  "ADDRESS", "FIELDSET", "DETAILS", "SUMMARY", "BODY", "HTML", "TBODY", "THEAD", "TFOOT", "TR", "TD", "TH", "CAPTION",
]);
const HEADING_EM: Record<string, number> = { H1: 2, H2: 1.5, H3: 1.17, H4: 1, H5: 0.83, H6: 0.67 };
const ROW_GROUP_TAGS = new Set(["TBODY", "THEAD", "TFOOT"]);

function styleMap(el: LayoutNode): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = el.getAttribute?.("style");
  if (!raw) return out;
  for (const decl of raw.split(";")) {
    const i = decl.indexOf(":");
    if (i <= 0) continue;
    out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).replace(/!important/i, "").trim().toLowerCase();
  }
  return out;
}

/** Parses a CSS/HTML length to px. `base` resolves em and %; bare numbers are px (HTML attributes). */
function lengthPx(value: string | null | undefined, base: number): number | undefined {
  if (!value) return undefined;
  const m = /^(-?\d*\.?\d+)(px|pt|em|rem|%)?$/.exec(value.trim().toLowerCase());
  if (!m) return undefined;
  const n = Number(m[1]);
  switch (m[2]) {
    case "pt": return n * (4 / 3);
    case "em": return n * base;
    case "rem": return n * EST_BASE_FONT_PX;
    case "%": return (n / 100) * base;
    default: return n;
  }
}

function sides(style: Record<string, string>, prop: "padding" | "margin"): Sides {
  const out: Sides = { t: 0, r: 0, b: 0, l: 0 };
  const parts = (style[prop] ?? "").split(/\s+/).filter(Boolean).map(v => lengthPx(v, 0) ?? 0);
  if (parts.length > 0) {
    const [a, b = a, c = a, d = b] = parts as [number, number?, number?, number?];
    Object.assign(out, { t: a, r: b, b: c, l: d });
  }
  for (const [key, side] of [["top", "t"], ["right", "r"], ["bottom", "b"], ["left", "l"]] as const) {
    const v = lengthPx(style[`${prop}-${key}`], 0);
    if (v !== undefined) out[side] = v;
  }
  for (const side of ["t", "r", "b", "l"] as const) out[side] = Math.max(0, out[side]);
  return out;
}

function nextType(el: LayoutNode, style: Record<string, string>, parent: TypeState): TypeState {
  let { font, lhPx, lhFactor } = parent;
  const headingEm = HEADING_EM[el.tagName ?? ""];
  if (headingEm !== undefined) font = EST_BASE_FONT_PX * headingEm;
  const fs = lengthPx(style["font-size"], parent.font);
  if (fs !== undefined && fs >= 0) font = fs;
  const lh = style["line-height"];
  if (lh) {
    if (/^\d*\.?\d+$/.test(lh)) { lhFactor = Number(lh); lhPx = undefined; }
    else if (lh.endsWith("%")) { lhFactor = parseFloat(lh) / 100; lhPx = undefined; }
    else {
      const px = lengthPx(lh, font);
      if (px !== undefined) { lhPx = px; lhFactor = undefined; }
    }
  }
  return { font, lhPx, lhFactor };
}

function lineHeightPx(t: TypeState): number {
  return t.lhPx ?? t.font * (t.lhFactor ?? EST_LINE_HEIGHT_FACTOR);
}

// Only these elements treat a `width`/`height` attribute as presentational. On any other
// element (e.g. the `<div width="1">` mailing-list trackers) browsers ignore it.
const SIZED_ATTR_TAGS = new Set(["TABLE", "TD", "TH", "TR", "IMG", "COL", "COLGROUP"]);

function sizeAttr(el: LayoutNode, name: "width" | "height"): string | null | undefined {
  return SIZED_ATTR_TAGS.has(el.tagName ?? "") ? el.getAttribute?.(name) : undefined;
}

/** Explicit width of an element in px (style wins over the width attribute), if declared. */
function declaredWidth(el: LayoutNode, style: Record<string, string>, avail: number): number | undefined {
  return lengthPx(style["width"], avail) ?? lengthPx(sizeAttr(el, "width"), avail);
}

function declaredHeight(el: LayoutNode, style: Record<string, string>): number {
  const h = lengthPx(style["height"], 0) ?? lengthPx(sizeAttr(el, "height"), 0) ?? 0;
  return Math.max(h, lengthPx(style["min-height"], 0) ?? 0);
}

function imageHeight(el: LayoutNode, avail: number): number {
  const style = styleMap(el);
  const w = declaredWidth(el, style, avail);
  const h = lengthPx(style["height"], 0) ?? lengthPx(el.getAttribute?.("height"), 0);
  if (w !== undefined && h !== undefined) return w > avail && w > 0 ? h * (avail / w) : h;
  if (h !== undefined) return h;
  if (w !== undefined) return Math.min(w, avail) * EST_IMAGE_ASPECT;
  return EST_DEFAULT_IMAGE_HEIGHT_PX;
}

/** Splits `avail` across columns: declared widths are honoured, the remainder is shared equally. */
function columnWidths(declared: Array<number | undefined>, weights: number[], avail: number): number[] {
  const fixed = declared.reduce<number>((sum, w) => sum + (w ?? 0), 0);
  const flexWeight = declared.reduce<number>((sum, w, i) => sum + (w === undefined ? (weights[i] ?? 1) : 0), 0);
  const share = flexWeight > 0 ? Math.max(0, avail - fixed) / flexWeight : 0;
  return declared.map((w, i) => Math.max(1, w ?? share * (weights[i] ?? 1)));
}

function children(el: LayoutNode): LayoutNode[] {
  return Array.from(el.childNodes);
}

function isElement(n: LayoutNode): boolean {
  return n.nodeType === 1;
}

function tableHeight(table: LayoutNode, avail: number, parent: TypeState, depth: number): number {
  const style = styleMap(table);
  const t = nextType(table, style, parent);
  const width = Math.min(avail, declaredWidth(table, style, avail) ?? avail);
  const pad = Number(table.getAttribute?.("cellpadding") ?? 1) || 0;

  const rows: LayoutNode[] = [];
  const collect = (node: LayoutNode): void => {
    for (const child of children(node)) {
      if (!isElement(child)) continue;
      if (child.tagName === "TR") rows.push(child);
      else if (ROW_GROUP_TAGS.has(child.tagName ?? "")) collect(child);
    }
  };
  collect(table);

  let total = 0;
  for (const row of rows) {
    const rowStyle = styleMap(row);
    const rt = nextType(row, rowStyle, t);
    const cells = children(row).filter(c => isElement(c) && (c.tagName === "TD" || c.tagName === "TH"));
    const cellStyles = cells.map(styleMap);
    const spans = cells.map(c => Math.max(1, Number(c.getAttribute?.("colspan") ?? 1) || 1));
    const widths = columnWidths(cells.map((c, i) => declaredWidth(c, cellStyles[i] ?? {}, width)), spans, width);
    let rowHeight = 0;
    cells.forEach((cell, i) => {
      const cs = cellStyles[i] ?? {};
      const ct = nextType(cell, cs, rt);
      const cp = sides(cs, "padding");
      const innerW = Math.max(1, (widths[i] ?? width) - cp.l - cp.r - 2 * pad);
      const content = flowChildren(cell, innerW, ct, depth + 1);
      rowHeight = Math.max(rowHeight, Math.max(content, declaredHeight(cell, cs)) + cp.t + cp.b + 2 * pad);
    });
    total += Math.max(rowHeight, declaredHeight(row, rowStyle));
  }
  return Math.max(total, declaredHeight(table, style));
}

function blockHeight(el: LayoutNode, avail: number, parent: TypeState, depth: number): number {
  const style = styleMap(el);
  const t = nextType(el, style, parent);
  const pad = sides(style, "padding");
  const mar = sides(style, "margin");
  const tag = el.tagName ?? "";
  const declared = declaredWidth(el, style, avail);
  const width = declared !== undefined ? Math.min(avail, declared) : avail;
  const innerW = Math.max(1, width - pad.l - pad.r - (tag === "UL" || tag === "OL" ? 40 : 0));
  const content = flowChildren(el, innerW, t, depth + 1);
  let verticalMargin = mar.t + mar.b;
  if (verticalMargin === 0 && style["margin"] === undefined && (tag === "P" || tag === "UL" || tag === "OL" || tag === "PRE" || tag === "BLOCKQUOTE" || tag in HEADING_EM)) {
    verticalMargin = t.font * (tag in HEADING_EM ? 0.67 : 1);
  }
  const hrHeight = tag === "HR" ? 10 : 0;
  return Math.max(content, declaredHeight(el, style)) + pad.t + pad.b + verticalMargin + hrHeight;
}

/** Height of the in-flow children of `el` laid out in a box `width` px wide. */
function flowChildren(el: LayoutNode, width: number, t: TypeState, depth: number): number {
  if (depth > EST_MAX_DEPTH) return 0;
  let height = 0;
  let chars = 0;
  const lineH = lineHeightPx(t);
  const preformatted = el.tagName === "PRE" || /^pre/.test(styleMap(el)["white-space"] ?? "");
  const charsPerLine = (font: number): number => Math.max(1, Math.floor(width / (font * EST_CHAR_WIDTH_EM)));

  const flush = (): void => {
    if (chars > 0) height += Math.ceil(chars / charsPerLine(t.font)) * lineH;
    chars = 0;
  };

  const walk = (node: LayoutNode, inherited: TypeState, d: number): void => {
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      if (preformatted) {
        flush();
        const per = charsPerLine(inherited.font);
        for (const line of text.replace(/\n$/, "").split("\n")) {
          height += Math.max(1, Math.ceil(line.length / per)) * lineHeightPx(inherited);
        }
        return;
      }
      const collapsed = text.replace(/\s+/g, " ");
      if (collapsed === " " && chars === 0) return;
      chars += collapsed.length;
      return;
    }
    if (!isElement(node)) return;
    const tag = node.tagName ?? "";
    if (SKIPPED_TAGS.has(tag) || node.getAttribute?.("hidden") != null) return;
    if (tag === "BR") {
      if (chars > 0) flush();
      else height += lineHeightPx(inherited);
      return;
    }
    if (tag === "IMG") {
      flush();
      height += imageHeight(node, width);
      return;
    }
    const style = styleMap(node);
    const display = style["display"];
    if (tag === "TABLE") {
      flush();
      height += tableHeight(node, width, inherited, d + 1);
      return;
    }
    if (BLOCK_TAGS.has(tag) || tag === "HR" || display === "block" || display === "inline-block" || display === "flex" || display === "list-item") {
      flush();
      height += blockHeight(node, width, inherited, d + 1);
      return;
    }
    // Inline element: its text and images join the surrounding line run.
    const it = nextType(node, style, inherited);
    for (const child of children(node)) walk(child, it, d + 1);
  };

  for (const child of children(el)) walk(child, t, depth);
  flush();
  return height;
}

/**
 * Estimates the rendered height (px) of a parsed document body at every ESTIMATE_WIDTHS_PX.
 * Widths whose estimate is not a usable number are left out; returns undefined when none are.
 */
function estimateBodyHeights(body: LayoutNode | null): BodyHeightEstimate[] | undefined {
  if (!body) return undefined;
  const base: TypeState = { font: EST_BASE_FONT_PX, lhPx: undefined, lhFactor: undefined };
  const type = nextType(body, styleMap(body), base);
  const estimates: BodyHeightEstimate[] = [];
  for (const width of ESTIMATE_WIDTHS_PX) {
    const content = flowChildren(body, width - 2 * EST_BODY_PADDING_PX, type, 0);
    const total = Math.round(content + 2 * EST_BODY_PADDING_PX);
    if (Number.isFinite(total) && total > 0) estimates.push({ width, height: Math.min(total, MAX_ESTIMATED_HEIGHT_PX) });
  }
  return estimates.length > 0 ? estimates : undefined;
}
