import { describe, it, expect } from "vitest";
import { topmostReturnPath } from "../../src/external-exchanges/emx-inbound-worker.js";

const mime = (text: string) => new TextEncoder().encode(text);

// The final delivering MTA prepends Return-Path from MAIL FROM (RFC 5321 §4.4), so the topmost
// one is the provider's; a copy the sender wrote into their own headers sits below it.
describe("topmostReturnPath", () => {
  it("returns the address of the only Return-Path header, angle brackets stripped", () => {
    expect(topmostReturnPath(mime("Return-Path: <bounces@em.sender.org>\r\nFrom: a@sender.org\r\n\r\nBody"))).toBe("bounces@em.sender.org");
  });

  it("returns the topmost Return-Path when the sender supplied another one below it", () => {
    expect(topmostReturnPath(mime("Return-Path: <provider@mta.example>\r\nReceived: x\r\nReturn-Path: <forged@victim.example>\r\n\r\nBody"))).toBe("provider@mta.example");
  });

  it("accepts a Return-Path without angle brackets and any header-name case", () => {
    expect(topmostReturnPath(mime("return-path: plain@sender.org\r\n\r\nBody"))).toBe("plain@sender.org");
  });

  it("returns an empty string when there is no Return-Path header", () => {
    expect(topmostReturnPath(mime("From: a@sender.org\r\nSubject: Hi\r\n\r\nBody"))).toBe("");
  });

  it("ignores a Return-Path line in the body, because only the header block is the delivery's", () => {
    expect(topmostReturnPath(mime("From: a@sender.org\r\n\r\nReturn-Path: <body@sender.org>\r\n"))).toBe("");
  });

  it("returns an empty string for the null reverse-path <>", () => {
    expect(topmostReturnPath(mime("Return-Path: <>\r\n\r\nBody"))).toBe("");
  });
});
