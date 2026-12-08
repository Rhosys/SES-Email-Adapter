import { describe, it, expect } from "vitest";
import { isSameSenderOrganization, normalizeSenderOrganization } from "../src/sender-organization.js";

describe("normalizeSenderOrganization", () => {
  it("lowercases and strips accents, punctuation and emoji", () => {
    expect(normalizeSenderOrganization("✨Zürich Weekends & Hiking!")).toBe("zurich weekends hiking");
    expect(normalizeSenderOrganization("DEFCON Switzerland [DC4131]")).toBe("defcon switzerland dc4131");
  });
});

describe("isSameSenderOrganization", () => {
  it.each([
    ["Zürich weekends and hiking", "DEFCON Switzerland [DC4131]"],
    ["Zürich weekends and hiking", "Zürich AI Developers Group"],
    ["DEFCON Switzerland [DC4131]", "Zürich AI Developers Group"],
    ["Amazon", "Audible"],
    ["Stripe", "Shopify"],
  ])("treats %s and %s as different organizations", (a, b) => {
    expect(isSameSenderOrganization(a, b)).toBe(false);
  });

  it.each([
    ["Mindstone", "Mindstone event"],
    ["DEFCON Switzerland [DC4131]", "DEFCON Switzerland"],
    ["Zurich Weekends & Hiking", "Zürich weekends and hiking"],
    ["Zürich AI Developers", "Zurich AI Developer Group"],
    ["東京テックミートアップ", "東京テックミートアップ"],
  ])("treats %s and %s as the same organization", (a, b) => {
    expect(isSameSenderOrganization(a, b)).toBe(true);
  });

  it("never vetoes when either side is missing or empty", () => {
    expect(isSameSenderOrganization(undefined, "Mindstone")).toBe(true);
    expect(isSameSenderOrganization("Mindstone", null)).toBe(true);
    expect(isSameSenderOrganization("🎉", "Mindstone")).toBe(true);
  });
});
