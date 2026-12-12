import { describe, it, expect } from "vitest";
import { retentionAfterUnsave, retentionTtl, durationToSeconds } from "../src/retention.js";

const NOW = new Date("2026-06-01T00:00:00Z");
const MONTH = 30 * 24 * 60 * 60;
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("retentionAfterUnsave", () => {
  it("keeps the account's retention untouched when a month or more would remain", () => {
    const result = retentionAfterUnsave("P1Y", "2026-05-01T00:00:00Z", NOW);

    expect(result.retentionDuration).toBe("P1Y");
    expect(result.ttl).toBe(seconds("2026-05-01T00:00:00Z") + 365 * 24 * 60 * 60);
  });

  it("falls back to the system default when the account has no retention", () => {
    expect(retentionAfterUnsave(undefined, "2026-05-01T00:00:00Z", NOW).retentionDuration).toBe("P3M");
  });

  it("lengthens a lapsed window to whole months so at least a month remains", () => {
    const created = "2025-01-01T00:00:00Z";

    const { retentionDuration, ttl } = retentionAfterUnsave("P3M", created, NOW);

    expect(retentionDuration).toMatch(/^P\d+M$/);
    expect(ttl).toBeGreaterThanOrEqual(seconds(NOW.toISOString()) + MONTH);
    expect(ttl).toBeLessThan(seconds(NOW.toISOString()) + 2 * MONTH);
  });

  it("holds the invariant ttl = createdAt + retentionDuration for every lengthened result", () => {
    for (const created of ["2020-02-29T12:34:56Z", "2024-12-31T23:59:59Z", "2026-03-01T00:00:00Z"]) {
      const { retentionDuration, ttl } = retentionAfterUnsave("P1M", created, NOW);
      expect(ttl).toBe(retentionTtl(retentionDuration, created));
      expect(ttl! - seconds(created)).toBe(durationToSeconds(retentionDuration));
    }
  });

  it("rounds up, never down, so the month is never cut short", () => {
    // created exactly 100 days before now, P1M lapsed → earliest expiry is now + 30d = 130 days after creation → 5 months (150d).
    const created = new Date(NOW.getTime() - 100 * 24 * 60 * 60 * 1000).toISOString();

    const { retentionDuration, ttl } = retentionAfterUnsave("P1M", created, NOW);

    expect(retentionDuration).toBe("P5M");
    expect(ttl).toBe(seconds(created) + 5 * MONTH);
  });

  it("leaves an infinite retention infinite, with no ttl", () => {
    expect(retentionAfterUnsave("Infinity", "2020-01-01T00:00:00Z", NOW)).toEqual({ retentionDuration: "Infinity", ttl: undefined });
  });
});
