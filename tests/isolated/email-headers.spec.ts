import { describe, it, expect } from "vitest";
import { parseHeaderLines, toEmailHeaderFields } from "../../src/isolated/email-headers.js";

const line = (raw: string) => ({ key: raw.slice(0, raw.indexOf(":")).trim().toLowerCase(), line: raw });

describe("parseHeaderLines — every raw header line, nothing dropped", () => {
  it("keeps every occurrence of a repeated header, topmost first", () => {
    const headers = parseHeaderLines([
      line("Received: from a.example by b.example"),
      line("Received: from c.example by a.example"),
    ]);
    expect(headers).toEqual({ received: ["from a.example by b.example", "from c.example by a.example"] });
  });

  it("lowercases the name and keeps the value's own case", () => {
    expect(parseHeaderLines([line("Message-ID: <M1@Example.com>")])).toEqual({ "message-id": ["<M1@Example.com>"] });
  });

  it("unfolds a folded header onto one line", () => {
    const headers = parseHeaderLines([line("DKIM-Signature: v=1; d=a.example;\r\n\ts=s1; b=abc")]);
    expect(headers["dkim-signature"]).toEqual(["v=1; d=a.example; s=s1; b=abc"]);
  });

  it("keeps headers mailparser turns into structured values", () => {
    const headers = parseHeaderLines([
      line("Return-Path: <>"),
      line("List-Unsubscribe: <https://list.example/u>"),
      line("References: <a@example.com> <b@example.com>"),
    ]);
    expect(headers).toEqual({
      "return-path": ["<>"],
      "list-unsubscribe": ["<https://list.example/u>"],
      references: ["<a@example.com> <b@example.com>"],
    });
  });

  it("keeps an empty header as an empty string", () => {
    expect(parseHeaderLines([line("X-Empty:")])).toEqual({ "x-empty": [""] });
  });
});

describe("toEmailHeaderFields — the headers the processor relies on", () => {
  const NONE = {
    messageId: null, inReplyTo: null, references: null, returnPath: null, autoSubmitted: null,
    listUnsubscribe: null, listUnsubscribePost: null, forwardedTo: null, contentLanguage: null, hopCount: null,
  };

  it("every field is null for a message carrying none of them", () => {
    expect(toEmailHeaderFields({ subject: ["hi"] })).toEqual(NONE);
  });

  it("reads each single-valued header", () => {
    expect(toEmailHeaderFields({
      "message-id": ["<m1@example.com>"],
      "in-reply-to": ["<p1@example.com>"],
      "auto-submitted": ["auto-replied"],
      "list-unsubscribe": ["<https://list.example/u>"],
      "list-unsubscribe-post": ["List-Unsubscribe=One-Click"],
      "content-language": ["de"],
    })).toEqual({
      ...NONE,
      messageId: "<m1@example.com>",
      inReplyTo: "<p1@example.com>",
      autoSubmitted: "auto-replied",
      listUnsubscribe: "<https://list.example/u>",
      listUnsubscribePost: "List-Unsubscribe=One-Click",
      contentLanguage: "de",
    });
  });

  it("splits References into every msg-id, oldest first", () => {
    expect(toEmailHeaderFields({ references: ["<a@example.com>\t<b@example.com> <c@example.com>"] }).references)
      .toEqual(["<a@example.com>", "<b@example.com>", "<c@example.com>"]);
  });

  it("a References header with no msg-id reads as null", () => {
    expect(toEmailHeaderFields({ references: ["garbage"] }).references).toBeNull();
  });

  it.each([
    { label: "the topmost Return-Path, which the final delivering MTA prepends", headers: { "return-path": ["<bounces@em.sender.org>", "<forged@victim.example>"] }, expected: "<bounces@em.sender.org>" },
    { label: "a null reverse-path", headers: { "return-path": ["<>"] }, expected: "<>" },
  ])("returnPath is $label", ({ headers, expected }) => {
    expect(toEmailHeaderFields(headers).returnPath).toBe(expected);
  });

  it.each([
    { label: "X-Forwarded-To first", headers: { "x-forwarded-to": ["a@example.com"], "x-original-to": ["b@example.com"], "resent-to": ["c@example.com"] }, expected: "a@example.com" },
    { label: "X-Original-To when there is no X-Forwarded-To", headers: { "x-original-to": ["b@example.com"], "resent-to": ["c@example.com"] }, expected: "b@example.com" },
    { label: "Resent-To last", headers: { "resent-to": ["c@example.com"] }, expected: "c@example.com" },
  ])("forwardedTo takes $label", ({ headers, expected }) => {
    expect(toEmailHeaderFields(headers).forwardedTo).toBe(expected);
  });

  it.each([
    { value: "3", expected: 3 },
    { value: " 0 ", expected: 0 },
    { value: "-1", expected: null },
    { value: "many", expected: null },
  ])("hopCount '$value' reads as $expected", ({ value, expected }) => {
    expect(toEmailHeaderFields({ "x-numaeel-hop-count": [value] }).hopCount).toBe(expected);
  });

  it("an empty header value reads as null", () => {
    expect(toEmailHeaderFields({ "message-id": [""], "auto-submitted": ["  "] })).toEqual(NONE);
  });
});
